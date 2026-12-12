import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const protocol = 'aiclaw.mock.run-preview.v1';
const markdownProtocol = 'aiclaw.mock.markdown-result.v1';

export class RunReply {
  constructor(runId) { this.runId = runId; }
  state = 'preview';
  events = [];
  final;

  apply(snapshot) {
    if (snapshot.runId !== this.runId || this.state === 'terminal' || this.state === 'revoked') return false;
    if (snapshot.state === 'terminal' && snapshot.final?.runId === this.runId && snapshot.final.terminal === true) {
      this.final = snapshot.final;
      this.events = [];
      this.state = 'terminal';
    } else if (snapshot.state === 'fallback' && this.state !== 'fallback') {
      this.state = 'fallback';
      this.events = [];
    } else if (this.state === 'preview' && snapshot.state === 'preview' && Array.isArray(snapshot.events) &&
        snapshot.events.length <= 48 && snapshot.events.length > this.events.length &&
        snapshot.events.every((event, i) => event.seq === i + 1)) {
      this.events = snapshot.events;
    } else return false;
    return true;
  }

  revoke() {
    this.state = 'revoked';
    this.events = [];
    this.final = undefined;
  }

  get text() {
    return this.state === 'terminal' ? this.final.text ?? '' :
      this.events.filter(event => event.kind === 'text_delta').map(event => event.text).join('');
  }
}

function loopback(origin, path) {
  const url = new URL(origin);
  if (url.origin !== origin || !['127.0.0.1', '[::1]'].includes(url.hostname)) throw Error('Expected a loopback origin');
  return new URL(path, url);
}

export function readPreview(origin, runId, reader) {
  return fetch(loopback(origin, `/api/v2/mock/runs/${encodeURIComponent(runId)}/preview`), {
    redirect: 'error', signal: AbortSignal.timeout(5_000),
    headers: { Authorization: 'Bearer ' + reader, 'X-AIClaw-Run-Preview': protocol },
  });
}

export async function readMarkdown(origin, final, reader) {
  const { attachmentId, contentType, byteSize, contentSha256 } = final.attachment;
  if (!Number.isSafeInteger(byteSize) || byteSize < 1 || byteSize > 52428800 ||
      contentType !== 'text/markdown; charset=utf-8' || !/^[a-f0-9]{64}$/.test(contentSha256)) throw Error('Invalid attachment metadata');
  const route = `/api/v2/mock/messages/${encodeURIComponent(final.replyMessageId)}/attachments/${encodeURIComponent(attachmentId)}/content`;
  const response = await fetch(loopback(origin, route), { redirect: 'error', signal: AbortSignal.timeout(65_000),
    headers: { Authorization: 'Bearer ' + reader, 'X-AIClaw-Protocol': markdownProtocol } });
  if (response.status !== 200 || response.headers.get('content-type') !== contentType ||
      response.headers.get('content-length') !== String(byteSize) || response.headers.get('x-content-sha256') !== contentSha256) {
    await response.body?.cancel();
    throw Error(`Attachment unavailable or invalid headers (${response.status})`);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length !== byteSize || createHash('sha256').update(bytes).digest('hex') !== contentSha256)
    throw Error('Attachment bytes failed verification');
  return bytes;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [origin, runId] = process.argv.slice(2);
  const reader = process.env.AICLAW_MOCK_READER;
  if (!origin || !runId || !reader) throw Error('Set AICLAW_MOCK_READER and pass the mock origin and run ID');
  const reply = new RunReply(runId);
  const started = performance.now();
  while (performance.now() - started < 130_000) {
    const response = await readPreview(origin, runId, reader).catch(() => undefined);
    if (response?.ok && reply.apply(await response.json())) {
      const { state, events, final } = reply;
      if (state === 'terminal') {
        const text = final.attachment ? (await readMarkdown(origin, final, reader)).toString('utf8') : reply.text;
        console.log(JSON.stringify({ runId, state, final, text }));
        break;
      }
      console.log(JSON.stringify({ runId, state, text: reply.text, events }));
    } else if (response && !response.ok) {
      await response.body?.cancel();
      if (response.status < 500) {
        reply.revoke();
        throw Error(`Preview unavailable (${response.status})`);
      }
    }
    await delay(25);
  }
  if (reply.state !== 'terminal') throw Error('Terminal reply not available before timeout');
}
