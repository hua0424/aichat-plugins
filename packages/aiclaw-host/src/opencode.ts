import type { Event, PromptRun, Session } from '@botiverse/oar';
import type { End, RunKey } from '@aiclaw/host-adapter-sdk';
import { endRef } from './execution.js';

import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

function privateFile(path: string) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.uid !== process.getuid!() || (stat.mode & 0o077) || !stat.size)
    throw Error('Expected private OpenCode file');
}

// A native login always uses the bundled provider directory. Never combine
// its credentials with a configurable base URL. Custom providers must use
// their own native file reference. Neither secret travels via argv or env.
function providerFor(root: string, id: string, name: string) {
  const auth = join(root, '.local/share/opencode/auth.json');
  if (existsSync(auth)) {
    privateFile(auth);
    const login = JSON.parse(readFileSync(auth, 'utf8'));
    if (Object.keys(login).length !== 1 || login[id]?.type !== 'api' ||
        typeof login[id].key !== 'string' || !login[id].key.trim()) throw Error('Expected one matching API login');
    return { auth };
  }
  const dir = join(root, '.config/opencode');
  const local = JSON.parse(readFileSync(join(dir, 'opencode.json'), 'utf8'));
  const provider = local.provider?.[id];
  const { baseURL, apiKey } = provider?.options ?? {};
  const key = join(dir, id + '.key');
  if (provider?.npm !== '@ai-sdk/openai-compatible' || !Object.hasOwn(provider.models ?? {}, name) ||
      typeof baseURL !== 'string' || /[{}]/.test(baseURL + key) || apiKey !== '{file:' + key + '}')
    throw Error('Unsupported OpenCode provider');
  privateFile(key);
  const url = new URL(baseURL);
  if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname))))
    throw Error('Insecure OpenCode provider');
  return { provider: { [id]: { npm: provider.npm, name: id, options: { baseURL, apiKey },
    models: { [name]: { name, tool_call: false } } } } };
}

// OAR 0.147.0 automatically answers ACP permission requests. Never let a
// project, custom agent, plugin or managed overlay turn deny into ask/allow.
// Use a fresh HOME in this single-use executor. Only the native DB persists.
export function openCodeEnvironment(model: string) {
  if (process.platform !== 'linux' || existsSync('/etc/opencode') ||
      !/^[a-z0-9][a-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(model))
    throw Error('Unsupported OpenCode environment');
  const root = homedir();
  const id = model.slice(0, model.indexOf('/'));
  const { auth, provider } = providerFor(root, id, model.slice(id.length + 1));
  const data = join(root, '.local/share/aiclaw');
  mkdirSync(data, { recursive: true, mode: 0o700 });
  const home = mkdtempSync(join(tmpdir(), 'aiclaw-opencode-'));
  process.once('exit', () => rmSync(home, { recursive: true, force: true }));
  if (auth) {
    const dir = join(home, '.local/share/opencode');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    symlinkSync(auth, join(dir, 'auth.json'));
  }
  const permission = { '*': 'deny' };
  return {
    HOME: home, OPENCODE_DB: join(data, 'opencode.db'), OPENCODE_PURE: '1',
    OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_DISABLE_DEFAULT_PLUGINS: '1',
    OPENCODE_DISABLE_CLAUDE_CODE: '1', OPENCODE_DISABLE_EXTERNAL_SKILLS: '1',
    OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_DISABLE_LSP_DOWNLOAD: '1', OPENCODE_DISABLE_AUTOCOMPACT: '1',
    OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER: '1', DO_NOT_TRACK: '1',
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      enabled_providers: [id], model, snapshot: false, share: 'disabled', lsp: false, formatter: false,
      provider, permission, agent: { build: { permission }, title: { disable: true }, summary: { disable: true } },
    }),
  };
}

// 1.19.6 has no span. This isolated executor sends one prompt. Match its
// receipt and ordered root records; OAR also calls max_tokens completed.
export function openCodeEnd(session: Session, key: RunKey, promptId: string | undefined,
  run: Extract<PromptRun, { kind: 'ended' }>, ends: Extract<Event, { kind: 'turn_ended' }>[], cancelled: boolean): End {
  const unknown = { kind: 'unknown' } as const;
  const { result, outcome } = run;
  const [end] = ends;
  if (!promptId || result.kind !== 'accepted' || result.requestId !== promptId || ends.length !== 1 ||
      end.elided || end.spanId !== undefined || end.outcome.kind !== outcome.kind ||
      (end.inputId !== undefined && end.inputId !== key.attempt) ||
      (end.inputIds !== undefined && (end.inputIds.length !== 1 || end.inputIds[0] !== key.attempt))) return unknown;
  const records = session.records().filter(r => r.seq >= result.seq);
  const [request, response, ...frames] = records;
  if (records.some((r, i) => r.sessionId !== session.id || r.agentPath.length || r.spanId !== undefined ||
      r.seq !== result.seq + i) ||
      request?.kind !== 'request' || request.direction !== 'toRuntime' || request.id !== promptId ||
      request.body.kind !== 'prompt' || request.body.inputId !== key.attempt ||
      response?.kind !== 'response' || response.requestId !== promptId || response.seq !== result.response.seq ||
      response.body.kind !== 'accepted' || response.body.queued) return unknown;
  const last = frames.pop();
  if (last?.kind !== 'frame' || last.seq !== end.seq || last.body.elided) return unknown;
  let text = '';
  for (const record of frames) {
    if (cancelled && (record.kind === 'request' && record.body.kind === 'abort' ||
        record.kind === 'response' && record.body.kind === 'accepted')) continue;
    if (record.kind !== 'frame' || record.body.elided) return unknown;
    const { type, native, events } = record.body;
    if (type === 'tool_call' || type === 'tool_call_update' || type.startsWith('session/prompt')) return unknown;
    for (const event of events) {
      if (event.kind !== 'text_delta') continue;
      const frame = native as { sessionId?: string; update?: { sessionUpdate?: string; content?: { type?: string; text?: string } } };
      if (type !== 'agent_message_chunk' || frame?.sessionId !== session.id || frame.update?.sessionUpdate !== type ||
          frame.update.content?.type !== 'text' || frame.update.content.text !== event.text) return unknown;
      text += event.text;
    }
  }
  if (text !== run.text) return unknown;
  const evidence = { ref: endRef(key) };
  const native = last.body.native as { name?: string; code?: number; stopReason?: string };
  if (last.body.type === 'session/prompt/error' && native?.name === 'RequestError' &&
      (native.code === -32603 || native.code === -32000) && outcome.kind === 'failed') return { kind: 'failed', evidence };
  if (last.body.type !== 'session/prompt') return unknown;
  if (native?.stopReason === 'cancelled' && outcome.kind === 'aborted') return { kind: 'aborted', evidence };
  if ((native?.stopReason === 'refusal' && outcome.kind === 'failed') ||
      (native?.stopReason === 'max_tokens' && outcome.kind === 'completed')) return { kind: 'failed', evidence };
  if (native?.stopReason !== 'end_turn' || outcome.kind !== 'completed' || cancelled) return unknown;
  return text.trim() ? { kind: 'completed', text, evidence } : { kind: 'failed', evidence };
}
