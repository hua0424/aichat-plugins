import { appRequestKind, userQuestionOf, createRuntimeRegistry, defaultRuntimes, promptAndWait } from '@botiverse/oar';
import type { Runtime, Event, AvailableInstallation } from '@botiverse/oar';
import type { Social, Capability, Config, End, OutputImage, HostAdapter, PublicEventBody, Question, QuestionMode, RunKey } from '@aiclaw/host-adapter-sdk';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { validOutput } from './images.js';
import { runKey } from './execution.js';
import { previewLimits } from './run-preview.js';

export const oarVersion = '0.147.0';

export function oarAdapter(extra: readonly Runtime[] = [], modes = new Map<Runtime, QuestionMode>(),
  questionsEnabled = false, imagesEnabled = false,
  bridges = new Map<Runtime, (sessionId: string, call: Social) => () => void>()): HostAdapter {
  const registry = createRuntimeRegistry([...defaultRuntimes.list(), ...extra]);
  const frameworks = ['codex', 'opencode', ...extra.map(runtime => runtime.id)].map(id => {
    const runtime = registry.require(id);
    const questionMode = id === 'codex' ? 'same_run' : modes.get(runtime) ?? 'unverified';
    const capabilities: Capability[] = ['resume', 'textDelta', 'images'];
    if (extra.includes(runtime)) capabilities.push('thinkingSummary');
    if (id === 'codex' || extra.includes(runtime)) capabilities.push('tools');
    if (extra.includes(runtime) && bridges.has(runtime)) capabilities.push('social');
    if (questionMode === 'same_run') capabilities.push('questions');
    return { id, capabilities, questionMode };
  });

  async function inspect(config: Config) {
    const runtime = registry.require(config.address.frameworkId);
    const installation = await runtime.installation?.({ timeoutMs: 4_000 });
    if (installation?.kind !== 'available') throw new Error('OAR installation unavailable');
    if (runtime.id === 'opencode') throw new Error('OpenCode full access has not been verified');
    const declaration = runtime.sessionCapabilities?.(installation);
    if (config.persona && (declaration?.refusedSessionOptions?.systemPrompt ||
        runtime.resumedSessionOptions?.systemPrompt?.provided !== 'immediate')) {
      throw new Error('Persona cannot be applied to a resumed session');
    }
    const binary = installation.via === 'executable' ? await realpath(installation.command) : null;
    const hash = createHash('sha256');
    if (binary) {
      hash.update(binary);
      for await (const chunk of createReadStream(binary)) hash.update(chunk);
    }
    const nativeVersion = installation.via === 'executable' ? installation.version : oarVersion;
    if (!nativeVersion) throw new Error('Missing native version');
    const installationId = binary ? hash.digest('hex') : `bundled:${runtime.id}`;
    const resolved: AvailableInstallation = binary && installation.via === 'executable'
      ? { ...installation, command: binary } : installation;
    const framework = frameworks.find(item => item.id === runtime.id)!;
    const questionMode = framework.questionMode === 'same_run' && declaration?.refusedSessionOptions?.userQuestions
      ? 'unverified' : framework.questionMode;
    return { runtime, installation: resolved, ready: {
      questionMode,
      ok: true as const, nativeVersion, installationId,
      capabilities: framework.capabilities.filter(cap => (cap !== 'images' || declaration?.images === true) &&
        (cap !== 'questions' || questionMode === 'same_run')),
    } };
  }

  return {
    spiVersion: 1, id: 'aiclaw.oar', frameworks,
    async probe(config) {
      try { return (await inspect(config)).ready; }
      catch { return { ok: false, reason: 'OAR configuration or installation unavailable' }; }
    },
    async open(config, probe, target) {
      const { runtime, installation, ready } = await inspect(config);
      if (ready.installationId !== probe.installationId || ready.nativeVersion !== probe.nativeVersion)
        throw new Error('OAR installation changed');
      const selected = runtime.execution === 'process' ? runtime.withPlacement('isolated') : runtime;
      const session = await selected.session(installation, {
        cwd: config.cwd, model: config.model,
        ...(questionsEnabled && ready.questionMode === 'same_run' ? { userQuestions: 'host' as const } : {}),
        ...(config.persona ? { systemPrompt: config.persona } : {}),
        ...(target.kind === 'resume' ? { resume: target.nativeRef } : {}),
      });
      if (session.placement !== 'isolated' && !(extra.includes(runtime) && session.placement === 'in_process')) {
        await session.dispose();
        throw new Error('Unverified OAR placement');
      }
      const questionMode = ready.questionMode === 'same_run' && (!questionsEnabled || typeof session.answerQuestion !== 'function')
        ? 'unverified' : ready.questionMode;
      let active: RunKey | undefined;
      const codex = runtime.id === 'codex';
      const pending = new Map<string, { questions: Question[]; nativeIds: string[] }>();
      return {
        questionMode,
        nativeRef: session.id,
        async answer(key, requestId, input) {
          const held = pending.get(requestId);
          if (!active || runKey(active) !== runKey(key) || !held || !session.answerQuestion) return 'rejected';
          pending.delete(requestId);
          const answers = Object.create(null);
          if (input.kind === 'answered') {
            for (const [i, question] of held.questions.entries()) {
              const nativeId = held.nativeIds[i];
              const value = input.values[question.id];
              if (value?.selected) answers[nativeId] = {
                selected: value.selected.map(key => question.options!.find(option => option.value === key)!.label),
              };
              else if (value?.text) answers[nativeId] = { text: value.text };
            }
          }
          const reply = await session.answerQuestion(requestId, input.kind === 'declined' ? input : { kind: 'answered', answers });
          if (reply.requestId !== requestId) return 'unknown';
          if (reply.kind === 'rejected') return 'rejected';
          return reply.response.sessionId === session.id && reply.response.requestId === requestId &&
            reply.response.body.kind === 'answered' ? 'written' : 'unknown';
        },
        capabilities: ready.capabilities.filter(cap => (cap !== 'images' || session.capabilities.images === true) &&
          (cap !== 'questions' || questionMode === 'same_run')),
        async run(key, input, emit, social): Promise<End> {
          const unbind = social && bridges.get(runtime)?.(session.id, social);
          const ended: Extract<Event, { kind: 'turn_ended' }>[] = [];
          active = key;
          let requiresNewMessage = false;
          let output: OutputImage | undefined;
          let invalidImage = false;
          let seq = 0;
          let span: string | undefined;
          let promptId: string | undefined;
          const nativeEnd = Promise.withResolvers<End>();
          let nativeText = '';
          let lastRecord = -1;
          let finished = false;
          const publish = (event: PublicEventBody) => emit({ seq: ++seq, ...event });
          const offRecords = session.rawEvents(record => {
            if (finished || record.sessionId !== session.id || record.agentPath.length ||
                record.seq <= lastRecord) return;
            lastRecord = record.seq;
            if (record.kind === 'request' && record.direction === 'toRuntime' &&
                record.body.kind === 'prompt') {
              if (record.body.inputId !== key.attempt) return;
              promptId = record.id;
              if (!codex) span = record.spanId;
            }
            // OAR 0.147.0 supplies no Codex prompt span. Only its matching accepted
            // response binds the native turn, never an unsolicited turn/started.
            if (codex && record.kind === 'response' && record.requestId === promptId &&
                record.body.kind === 'accepted') {
              const turn = (record.body.native as { turn?: { id?: unknown } } | undefined)?.turn;
              if (typeof turn?.id === 'string') span = turn.id;
            }
            if (record.kind === 'request' && record.direction === 'toApp' && record.body.kind === 'native') {
              const { type, native } = record.body;
              const kind = appRequestKind(type, native);
              if (record.spanId !== undefined && record.spanId !== span) return;
              if (codex) {
                const scope = native as { threadId?: unknown; turnId?: unknown } | undefined;
                if ((scope?.threadId !== undefined && scope.threadId !== session.id) ||
                    (scope?.turnId !== undefined && scope.turnId !== span)) return;
                if (kind === 'question' && (questionMode !== 'same_run' || type !== 'item/tool/requestUserInput' ||
                    scope?.threadId !== session.id || scope.turnId !== span)) return;
              }
              if (kind === 'approval') return publish({ kind: 'approval' });
              if (!span || (!codex && record.spanId !== span) || kind !== 'question' || pending.has(record.id)) return;
              const items = userQuestionOf(type, native)?.questions ?? [];
              // Native keys can be arbitrary strings, including the question itself.
              const questions = items.map((item, index) => ({
                id: codex || type === 'can_use_tool' ? 'q' + (index + 1) : item.id,
                text: item.question, multiple: item.multiSelect, freeText: item.allowOther,
                secret: item.secret, options: item.options?.map(({ label }, i) => ({ value: String(i + 1), label })),
              }));
              pending.set(record.id, { questions, nativeIds: items.map(item => item.id) });
              return publish({ kind: 'question', requestId: record.id, questions });
            }
            // A withdrawal may carry only the request ID. Invalidate it before
            // considering preview attribution or budgets.
            if (record.kind === 'response' && (record.body.kind === 'exited' || record.body.kind === 'released')) {
              for (const requestId of pending.keys()) publish({ kind: 'question_closed', requestId });
              pending.clear();
              finished = true;
              nativeEnd.resolve({ kind: 'unknown' });
              return;
            }
            if (record.kind === 'response' && record.body.kind === 'answered' && pending.delete(record.requestId))
              return publish({ kind: 'question_closed', requestId: record.requestId });
            if (record.kind !== 'frame') return;
            for (const event of record.body.events) {
              if (event.kind === 'app_request_cancelled' && pending.delete(event.requestId))
                publish({ kind: 'question_closed', requestId: event.requestId });
            }
            if (!span || record.spanId !== span || record.body.elided) return;
            const { type, native } = record.body;
            if (imagesEnabled && extra.includes(runtime) && type === 'aiclaw/output-image.v1') {
              if (output || !validOutput(native, key.attempt)) invalidImage = true;
              else output = native;
            }
            if (questionMode === 'next_message' && type === 'aiclaw/next-message.v1') requiresNewMessage = true;
            // OAR's generic reasoning text loses provenance and can contain raw reasoning.
            if (seq <= previewLimits.events && extra.includes(runtime) && type === 'aiclaw/public-thinking-summary.v1' && native && typeof native === 'object' &&
                'visibility' in native && native.visibility === 'public' && 'summary' in native && typeof native.summary === 'string')
              publish({ kind: 'thinking_summary', visibility: 'public', text: native.summary });
            for (const event of record.body.events) {
              if (event.kind === 'turn_ended') {
                finished = true;
                if (codex) {
                  const evidence = { ref: JSON.stringify([key.executionId, key.attempt]), nativeTurnRef: span };
                  if (event.outcome.kind === 'completed')
                    nativeEnd.resolve(nativeText ? { kind: 'completed', text: nativeText, evidence } : { kind: 'no_reply', evidence });
                  else nativeEnd.resolve({ kind: event.outcome.kind === 'aborted' ? 'aborted' : 'failed', evidence });
                }
                break;
              }
              if (event.kind === 'text_delta' && (event.phase === undefined || event.phase === 'final_answer')) {
                if (codex) nativeText += event.text;
                if (seq <= previewLimits.events)
                  publish({ kind: 'text_delta', messageId: event.messageId ?? 'root', text: event.text });
              }
              if (seq > previewLimits.events) continue;
              if (event.kind === 'tool_call_started')
                publish({ kind: 'tool', callId: event.callId, label: '', phase: 'start' });
              else if (event.kind === 'tool_call_ended')
                publish({ kind: 'tool', callId: event.callId, label: '', phase: event.result === 'failed' ? 'failed' : 'end' });
            }
          });
          const off = codex ? undefined : session.events(event => {
            if (event.sessionId === session.id && !event.agentPath.length && event.kind === 'turn_ended')
              ended.push(event);
          });
          try {
            const options = {
              inputId: key.attempt,
              images: input.images.map(({path, mime}) => ({path, mediaType:mime})),
            };
            // promptAndWait merges root deltas and accepts the first root end,
            // even from a different Codex turn. Observe the bound span instead.
            if (codex) {
              const result = await session.prompt(input.text, options);
              if (result.kind !== 'accepted' || result.requestId !== promptId || !span) return { kind: 'unknown' };
              return await nativeEnd.promise;
            }
            const outcome = await promptAndWait(session, input.text, options);
            if (outcome.kind !== 'ended') return { kind: 'unknown' };
            const observed = ended.find(event => event.seq > outcome.result.seq &&
              (event.inputId === key.attempt || event.inputIds?.includes(key.attempt) ||
                (event.inputId === undefined && event.inputIds === undefined)));
            if (!observed || observed.outcome.kind !== outcome.outcome.kind) return { kind: 'unknown' };
            const evidence = { ref: JSON.stringify([key.executionId, key.attempt]), nativeTurnRef: observed.spanId };
            if (outcome.outcome.kind === 'completed') {
              if (invalidImage || (output && (observed.spanId !== span || observed.inputId !== key.attempt)))
                return { kind: 'failed', evidence };
              if (output) return { kind: 'completed', text: outcome.text ?? '', image: output, evidence };
              if (!outcome.text) return { kind: 'no_reply', evidence };
              return { kind: 'completed', text: outcome.text, evidence, requiresNewMessage };
            }
            return { kind: outcome.outcome.kind === 'aborted' ? 'aborted' : 'failed', evidence };
          } finally { unbind?.(); active = undefined; pending.clear(); off?.(); offRecords(); }
        },
        async cancel() { return (await session.abort()).kind === 'accepted' ? 'requested' : 'unknown'; },
        async close() {
          await session.dispose();
          if (session.placement === 'isolated' && !session.records().some(record =>
              record.sessionId === session.id && !record.agentPath.length &&
              record.kind === 'response' && record.body.kind === 'exited')) throw Error('Runtime exit unverified');
        },
      };
    },
  };
}
