import { appRequestKind, userQuestionOf, createRuntimeRegistry, defaultRuntimes, promptAndWait } from '@botiverse/oar';
import type { Runtime, Event, AvailableInstallation } from '@botiverse/oar';
import type { Social, Capability, End, OutputImage, PublicEventBody, Question, QuestionMode } from '@aiclaw/host-adapter-sdk';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { validOutput } from './images.js';
import { openCodeEnd, openCodeEnvironment } from './opencode.js';
import { endRef, runKey, type LocalConfig, type LocalAdapter } from './execution.js';
import { previewLimits } from './run-preview.js';

export const oarVersion = '0.147.0';

// OAR projects a span from turnId in preference to turn.id, and maps even
// missing/unknown statuses to failure. Neither alone proves this turn stopped.
function codexEnd(type: string, native: unknown, thread: string, span: string) {
  const frame = native as { threadId?: unknown; turnId?: unknown; turn?: { id?: unknown; status?: unknown } } | null;
  if (type !== 'turn/completed' || frame?.threadId !== thread || frame.turn?.id !== span ||
      (Object.hasOwn(frame, 'turnId') && frame.turnId !== span)) return false;
  const status = frame.turn.status;
  return status === 'completed' || status === 'interrupted' || status === 'failed';
}

export function oarAdapter(extra: readonly Runtime[] = [], modes = new Map<Runtime, QuestionMode>(),
  questionsEnabled = false, imagesEnabled = false,
  bridges = new Map<Runtime, (sessionId: string, call: Social) => () => void>()): LocalAdapter {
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

  async function inspect(config: LocalConfig) {
    const runtime = registry.require(config.address.frameworkId);
    const installation = await runtime.installation?.({ timeoutMs: runtime.id === 'opencode' && !Object.hasOwn(config, 'permission') ? 15_000 : 4_000 });
    if (installation?.kind !== 'available') throw new Error('OAR installation unavailable');
    if (runtime.id === 'opencode' && Object.hasOwn(config, 'permission'))
      throw new Error('OpenCode full access has not been verified');
    if (runtime.id === 'opencode' && (extra.length || config.address.adapterId !== 'aiclaw.oar' ||
        installation.via !== 'executable' || installation.version !== '1.19.6' || config.persona))
      throw new Error('Unsupported OpenCode text configuration');
    const env = runtime.id === 'opencode' ? openCodeEnvironment(config.model) : undefined;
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
    return { runtime, env, installation: resolved, ready: {
      questionMode,
      ok: true as const, nativeVersion, installationId,
      capabilities: runtime.id === 'opencode' ? ['resume' as const] : framework.capabilities.filter(cap => (cap !== 'images' || declaration?.images === true) &&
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
      const { runtime, installation, ready, env } = await inspect(config);
      if (ready.installationId !== probe.installationId || ready.nativeVersion !== probe.nativeVersion)
        throw new Error('OAR installation changed');
      const selected = runtime.execution === 'process' ? runtime.withPlacement('isolated') : runtime;
      const session = await selected.session(installation, {
        cwd: config.cwd, model: config.model, ...(env ? { env } : {}),
        ...(questionsEnabled && ready.questionMode === 'same_run' ? { userQuestions: 'host' as const } : {}),
        ...(config.persona ? { systemPrompt: config.persona } : {}),
        ...(target.kind === 'resume' ? { resume: target.nativeRef } : {}),
      });
      if (session.placement !== 'isolated' && !(extra.includes(runtime) && session.placement === 'in_process')) {
        await session.dispose();
        throw new Error('Unverified OAR placement');
      }
      if (env && session.model().value !== config.model) {
        await session.dispose();
        throw Error('OpenCode model mismatch');
      }
      const questionMode = ready.questionMode === 'same_run' && (!questionsEnabled || typeof session.answerQuestion !== 'function')
        ? 'unverified' : ready.questionMode;
      const codex = runtime.id === 'codex';
      const nativeRef = session.id;
      type Held = { questions: Question[]; nativeIds: string[]; claimed?: boolean };
      type Attempt = {
        key: string; pending: Map<string, Held>; span?: string; cancelled: boolean; finished: boolean;
        declining?: string; invalidate: () => void;
      };
      let active: Attempt | undefined;
      return {
        questionMode,
        nativeRef,
        async answer(key, requestId, input) {
          const run = active;
          const held = run?.pending.get(requestId);
          if (!run || run.key !== runKey(key) || run.cancelled || run.finished ||
              !held || held.claimed || !session.answerQuestion) return 'rejected';
          if (codex && input.kind === 'declined') {
            // 0.147.0 publishes kernel.request synchronously before questions.hold.
            // Claim now, keeping the entry visible to withdrawals until the write.
            held.claimed = true;
            run.declining = requestId;
            const turn = run.span;
            await Promise.resolve();
            if (active !== run || run.cancelled || run.finished || run.key !== runKey(key) ||
                session.id !== nativeRef || !turn || run.span !== turn || run.pending.get(requestId) !== held)
              return 'rejected';
          }
          run.pending.delete(requestId);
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
          if (reply.response.sessionId !== nativeRef || reply.response.requestId !== requestId ||
              reply.response.body.kind !== 'answered') return 'unknown';
          if (run.declining === requestId) run.declining = undefined;
          return 'written';
        },
        capabilities: ready.capabilities.filter(cap => (cap !== 'images' || session.capabilities.images === true) &&
          (cap !== 'questions' || questionMode === 'same_run')),
        async run(key, input, emit, social): Promise<End> {
          if (env && (input.images.length || input.text.trimStart().startsWith('/'))) return { kind: 'failed', evidence: { ref: endRef(key) } };
          const unbind = social && bridges.get(runtime)?.(session.id, social);
          const ended: Extract<Event, { kind: 'turn_ended' }>[] = [];
          let requiresNewMessage = false;
          let output: OutputImage | undefined;
          let invalidImage = false;
          let seq = 0;
          let promptId: string | undefined;
          const nativeEnd = Promise.withResolvers<End>();
          let nativeText = '';
          let lastRecord = -1;
          const publish = (event: PublicEventBody) => emit({ seq: ++seq, ...event });
          const pending = new Map<string, Held>();
          const run: Attempt = {
            key: runKey(key), pending, cancelled: false, finished: false,
            invalidate() {
              pending.clear();
              // Retire the control's failure callback even when the write is already in flight.
              if (run.declining !== undefined) publish({ kind: 'question_closed', requestId: run.declining });
              run.declining = undefined;
            },
          };
          function withdraw(requestId: string) {
            if (!pending.delete(requestId)) return;
            if (run.declining === requestId) run.declining = undefined;
            publish({ kind: 'question_closed', requestId });
          }
          active?.invalidate();
          active = run;
          const offRecords = session.rawEvents(record => {
            if (active !== run || run.finished || record.sessionId !== nativeRef || record.agentPath.length ||
                record.seq <= lastRecord) return;
            lastRecord = record.seq;
            if (record.kind === 'request' && record.direction === 'toRuntime' &&
                record.body.kind === 'prompt') {
              if (record.body.inputId !== key.attempt || (codex && promptId !== undefined)) return;
              promptId = record.id;
              if (!codex) run.span = record.spanId;
            }
            // OAR 0.147.0 supplies no Codex prompt span. Only its matching accepted
            // response binds the native turn, never an unsolicited turn/started.
            if (codex && !run.span && promptId && record.kind === 'response' && record.requestId === promptId &&
                record.body.kind === 'accepted') {
              const turn = (record.body.native as { turn?: { id?: unknown } } | undefined)?.turn;
              if (typeof turn?.id === 'string' && turn.id.trim()) run.span = turn.id;
            }
            const { span } = run;
            if (!run.cancelled && record.kind === 'request' && record.direction === 'toApp' && record.body.kind === 'native') {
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
              if (codex && !items.length) return; // OAR refuses malformed questions itself.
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
              run.finished = true;
              for (const requestId of pending.keys()) withdraw(requestId);
              run.invalidate();
              nativeEnd.resolve({ kind: 'unknown' });
              return;
            }
            if (record.kind === 'response' && record.body.kind === 'answered') return withdraw(record.requestId);
            if (record.kind !== 'frame') return;
            for (const event of record.body.events) {
              if (event.kind === 'app_request_cancelled') withdraw(event.requestId);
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
                if (codex && !codexEnd(type, native, nativeRef, span)) continue;
                run.finished = true;
                run.invalidate();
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
              if (result.kind !== 'accepted' || result.requestId !== promptId || !run.span) return { kind: 'unknown' };
              return await nativeEnd.promise;
            }
            const outcome = await promptAndWait(session, input.text, options);
            if (outcome.kind !== 'ended') return { kind: 'unknown' };
            if (env) return openCodeEnd(session, key, promptId, outcome, ended, run.cancelled);
            const observed = ended.find(event => event.seq > outcome.result.seq &&
              (event.inputId === key.attempt || event.inputIds?.includes(key.attempt) ||
                (event.inputId === undefined && event.inputIds === undefined)));
            if (!observed || observed.outcome.kind !== outcome.outcome.kind) return { kind: 'unknown' };
            const evidence = { ref: JSON.stringify([key.executionId, key.attempt]), nativeTurnRef: observed.spanId };
            if (outcome.outcome.kind === 'completed') {
              if (invalidImage || (output && (observed.spanId !== run.span || observed.inputId !== key.attempt)))
                return { kind: 'failed', evidence };
              if (output) return { kind: 'completed', text: outcome.text ?? '', image: output, evidence };
              if (!outcome.text) return { kind: 'no_reply', evidence };
              return { kind: 'completed', text: outcome.text, evidence, requiresNewMessage };
            }
            return { kind: outcome.outcome.kind === 'aborted' ? 'aborted' : 'failed', evidence };
          } finally {
            unbind?.();
            if (active === run) active = undefined;
            run.invalidate();
            off?.();
            offRecords();
          }
        },
        async cancel(key) {
          if (!active || active.key !== runKey(key) || active.finished || active.cancelled) return 'not_active';
          active.cancelled = true;
          active.invalidate();
          return (await session.abort()).kind === 'accepted' ? 'requested' : 'unknown';
        },
        async close() {
          if (active) {
            active.cancelled = true;
            active.invalidate();
          }
          await session.dispose();
          if (session.placement === 'isolated' && !session.records().some(record =>
              record.sessionId === session.id && !record.agentPath.length &&
              record.kind === 'response' && record.body.kind === 'exited')) throw Error('Runtime exit unverified');
        },
      };
    },
  };
}
