import WebSocket from 'ws';
import { randomUUID } from 'node:crypto';
import { readFileSync, mkdirSync, mkdtempSync, readSync, readdirSync, rmSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { socialProtocol, validSocial, validSocialResult } from './social.js';
import type { SocialRequest, SocialResult, Input, RunKey } from '@aiclaw/host-adapter-sdk';
import { candidate, readConfig, type SessionLock, type Settings } from './config.js';
import { observeChildren } from './reconcile.js';
import { ManagedExecutor, type ProcessIdentity, type ExecutorIdentity } from './managed.js';
import { endRef, type Go } from './execution.js';
import { attachmentLimit, imageProtocol, imageResultDigest, type ImageResult, type Attachment, frame, inlineLimit,
  markdown, markdownContentType, markdownProtocol, markdownResultDigest, opaque,
  resultDigest, sha, trigger, utc, version, type MarkdownResult, type Result, type Trigger } from './protocol.js';
import { markdownCapability, markdownFilename, verifiedFile, type ResultFile } from './markdown-result.js';
import { downloadImage, imageFilename, validOutput, type ImageFile } from './images.js';
import { previewLimits, previewOffered, previewProtocol, type PreviewUpdate } from './run-preview.js';
import { fields, questionProtocol } from './questions.js';
import { invalidateQuestions, LiveQuestions, type QuestionLedger } from './live-questions.js';
import { save, saveBytes } from './storage.js';
import { historyPage, historyState } from './history.js';
import { channelKey, channelProtocol, completeChoice, configure, directory, resetState, sameVersion,
  sessionKey, validChannel, type ChannelLedger, type ChannelResult, type ChannelVersion } from './channels.js';
import { cancelProtocol, validCancel } from './run-cancel.js';
import { groupProtocol, matchesPermit, revocations } from './groups.js';
import { alias, managementProtocol, resolveAgent, validChoice, type Choice } from './resources.js';

type Phase = 'queued' | 'go_committed' | 'running' | 'waiting_input' | 'recovering' | 'settled';
type Outbox = { digest: string; status?: 'confirmed' | 'rejected'; reason?: string } &
  ({ payload: Result; markdown?: never; image?: never } |
   { markdown: ResultFile; image?: never; payload?: never } |
   { image: ImageFile; markdown?: never; payload?: never });
interface Delivery extends QuestionLedger {
  input: Trigger & { resources?: Partial<Choice>; channel?: ChannelVersion };
  triggerDigest?: string;
  revoked?: boolean;
  cancelRequested?: boolean;
  directory?: string;
  sessionRef?: string;
  copies: number;
  conflict?: boolean;
  notFound?: boolean;
  runId?: string;
  phase?: Phase;
  key?: RunKey;
  executor?: ExecutorIdentity;
  children?: ProcessIdentity[];
  profileVersion?: string;
  persona?: string;
  outbox?: Outbox;
  retainedMarkdown?: string;
  retainedMarkdownFile?: ResultFile;
}
const revocable = (delivery: Delivery) => !!delivery.triggerDigest;

export interface Ledger {
  deliveries: Record<string, Delivery>;
  sessions: Record<string, SessionLock>;
  channels?: ChannelLedger;
  profileFloor?: string;
}
interface Profile { aiclawId: string; configVersion: string; persona?: string | null }
interface Connection {
  ws: WebSocket;
  sending: Set<Outbox>;
  requests: AbortController;
  epoch?: string;
  retry?: number;
  closing?: boolean;
  authFailed?: boolean;
  recovery?: Iterator<Delivery>;
}
interface ReceiptChain {
  connection: Connection;
  epoch: string;
  expired: string[];
}
interface LivePreview {
  seq: number;
  stopped: boolean;
  textTail: { text_delta: string; thinking_summary: string };
  fence?: { connection: Connection; requestId: string; resolve: () => void };
}
type Stage = 'management' | 'login' | 'profile' | 'ticket' | 'ws.auth' | 'ws.ready' | 'ws' | 'result' | 'upload' | 'attachment' | 'ledger';
export class ProtocolError extends Error {
  constructor(readonly stage: Stage, reason: string) { super(reason); }
}
class HttpError extends Error {
  constructor(readonly status: number, readonly stage: Stage, readonly token?: string,
    readonly retryAfter?: string | null) { super(`HTTP ${status}`); }
}
class ProfileVersionUnavailable extends Error {}
class ImageUnsupported extends Error {}
class FileDeliveryError extends Error {}
const keyOf = (id: string) => '#' + id;
const profileBudget = 5_000;
const pendingLimit = 1024;
const recoveryLimit = 64;
const textTooLarge = { state: 'FAILED', failureCode: 'RESULT_TEXT_TOO_LARGE',
  failureSummary: '回复过长，原稿已保留在本机。请缩短请求。' } as const;

export async function parseJson(response: Response, stage: Stage) {
  if (!response.body) throw new ProtocolError(stage, 'Missing JSON response');
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > 1024 * 1024) throw new ProtocolError(stage, 'Response too large');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks, bytes).toString('utf8')); }
  catch { throw new ProtocolError(stage, 'Malformed JSON response'); }
}

export class Host {
  readonly #identity: Settings['aiclawV2'];
  readonly #ledger: Ledger;
  readonly #file: string;
  #profile?: Profile;
  #profileRead?: Promise<void>;
  #profilePoll?: AbortController;
  #session?: { token: string; channels: boolean };
  #connection?: Connection;
  #closed = false;
  readonly #shutdown = new AbortController();
  #failure?: ProtocolError;
  #acks = new Map<string, { delivery: Delivery; expires: number; retries: number; recovery: boolean; chain?: ReceiptChain }>();
  #receiptDirty = false;
  #requestAuth?: HttpError;
  #authFailures = 0;
  #relogin = false;
  #profileFloor = 0n;
  #maxText = inlineLimit;
  #maxMarkdown?: number;
  #imagesEnabled = false;
  #previewEnabled = false;
  #questionsEnabled = false;
  #cancelEnabled = false;
  readonly #questions = new Map<string, LiveQuestions>();
  // Internal revocation is independent of public question/cancel negotiation.
  readonly #interruptions = new Map<Delivery, LiveQuestions>();
  readonly #previews = new Map<string, LivePreview>();

  constructor(readonly configPath: string, readonly root: string, readonly selector?: string,
    identity: Settings['aiclawV2'] = readConfig(configPath, selector).aiclawV2,
    private readonly settingsForRun = () => readConfig(configPath, selector)) {
    this.#identity = identity;
    this.#file = join(root, 'ledger.json');
    let ledger: Ledger;
    try { ledger = JSON.parse(readFileSync(this.#file, 'utf8')); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      ledger = { deliveries: {}, sessions: {} };
    }
    // Never recover a pending channel delivery through an unnegotiated socket.
    if (!identity.managed?.social && Object.values(ledger.deliveries).some(d => d.input.message.senderType === 'AICLAW'))
      throw Error('Social ledger requires social negotiation');
    if (ledger.channels && !identity.managed?.channels) throw Error('Channel ledger requires channel negotiation');
    if (identity.managed?.channels && Object.values(ledger.deliveries).some(d => !d.input.channel))
      throw Error('Channel mode requires a separate instance');
    if (!identity.managed?.groups && Object.values(ledger.deliveries).some(d => d.triggerDigest))
      throw Error('Group ledger requires group negotiation');
    if (!identity.mockImages && Object.values(ledger.deliveries).some(d => d.input.message.kind === 'IMAGES' || d.outbox?.image))
      throw Error('Image ledger requires image negotiation');
    this.#ledger = ledger;
    this.#profileFloor = BigInt(ledger.profileFloor ?? '0');
    for (const delivery of Object.values(ledger.deliveries)) {
      const session = ledger.sessions[sessionKey(delivery.input)];
      invalidateQuestions(delivery);
      if (delivery.phase === 'go_committed' || delivery.phase === 'running' || delivery.phase === 'waiting_input')
        delivery.phase = 'recovering';
      if (delivery.runId && delivery.phase === 'queued') {
        this.#recordResult(delivery, session, delivery.cancelRequested ? { state: 'CANCELLED' } : { state: 'FAILED', failureCode: 'LOCAL_EXECUTION_UNAVAILABLE' });
      }
    }
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const committed = new Set(Object.values(ledger.deliveries).filter(item => (item.outbox?.markdown || item.outbox?.image) && item.runId)
      .map(item => (item.outbox?.image ? imageFilename : markdownFilename)(item.input.deliveryId, item.runId!)));
    for (const file of readdirSync(root)) {
      if (/^input-[a-zA-Z0-9]{6}$/.test(file)) rmSync(join(root, file), { recursive: true, force: true });
      if (/^result-[a-f0-9]{64}\.(?:md|image)(?:\.[a-f0-9-]{36}\.tmp)?$/.test(file) && !committed.has(file))
        rmSync(join(root, file), { force: true });
    }
    this.#persist();
  }

  #persist() {
    try {
      save(this.#file, this.#ledger);
      this.#receiptDirty = false;
    } catch { const error = new ProtocolError('ledger', 'Ledger write failed'); this.#fatal(error); throw error; }
  }
  #findRun(runId: string) { return Object.values(this.#ledger.deliveries).find(item => item.runId === runId); }
  #send(connection: Connection, type: string, payload: object, requestId?: string) {
    if (this.#connection === connection && connection.ws.readyState === WebSocket.OPEN)
      connection.ws.send(frame(type, payload, requestId));
  }

  async #request(stage: Stage, path: string, { body, range, head, timeout = 8_000, upload, headers: extra }:
    { body?: object; head?: boolean; range?: string; timeout?: number; upload?: Blob; headers?: Record<string, string> } = {}) {
    const headers = new Headers(extra);
    const token = stage === 'login' ? undefined : this.#session?.token;
    if (token) headers.set('Authorization', `Bearer ${token}`);
    if (body) headers.set('Content-Type', 'application/json');
    if (range) headers.set('Range', range);
    const signals = [this.#shutdown.signal, AbortSignal.timeout(timeout)];
    if (stage === 'profile' && this.#profilePoll) signals.push(this.#profilePoll.signal);
    if (this.#connection && (extra?.['X-AIClaw-Social'] || stage === 'result' || stage === 'upload' || (stage === 'attachment' && this.#imagesEnabled)))
      signals.push(this.#connection.requests.signal);
    const response = await fetch(this.#identity.origin + path, {
      method: head ? 'HEAD' : upload ? 'PUT' : body ? 'POST' : 'GET', headers, body: upload ?? (body && JSON.stringify(body)),
      redirect: 'error', signal: AbortSignal.any(signals),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new HttpError(response.status, stage, token, response.headers.get('Retry-After'));
    }
    if ((stage === 'upload' || extra?.['X-AIClaw-Protocol']) && response.status !== 200) {
      await response.body?.cancel();
      throw new FileDeliveryError('RESULT_ATTACHMENT_ACK_MISMATCH');
    }
    return response;
  }

  async #refreshProfile() {
    this.#profileRead ??= (async () => {
      const profile: Profile = await parseJson(
        await this.#request('profile', '/api/v2/plugin/profile', { timeout: profileBudget }), 'profile');
      if (this.#closed) return;
      if (profile?.aiclawId !== this.#identity.aiclawId) throw new ProtocolError('profile', 'Profile identity mismatch');
      if (!version(profile.configVersion) ||
          (profile.persona != null && (typeof profile.persona !== 'string' || profile.persona.length > 65536)))
        throw new ProtocolError('profile', 'Invalid profile');
      const revision = BigInt(profile.configVersion);
      if (this.#profile && revision === BigInt(this.#profile.configVersion) &&
          (this.#profile.persona ?? '') !== (profile.persona ?? ''))
        throw new ProtocolError('profile', 'Profile version changed in place');
      if (!this.#profile || revision > BigInt(this.#profile.configVersion)) this.#profile = profile;
      this.#setFloor(profile.configVersion);
    })().finally(() => {
      this.#profileRead = undefined;
      this.#profilePoll = undefined;
      this.#wakeProfile();
    });
    return this.#profileRead;
  }

  readonly #profileWake = new Set<() => void>();
  #profileWaiters = 0;
  #profileInterval = 100;
  #nextProfileRead = 0;

  #wakeProfile() {
    for (const wake of this.#profileWake) wake();
    this.#profileWake.clear();
  }

  #setFloor(revision: string) {
    if (BigInt(revision) <= this.#profileFloor) return;
    this.#profileFloor = BigInt(revision);
    this.#ledger.profileFloor = revision;
    this.#persist();
    this.#wakeProfile();
  }

  #meetsFloor(revision: string, input: Trigger) {
    const value = BigInt(revision);
    return value >= this.#profileFloor && value >= BigInt(input.configVersion);
  }

  async #awaitProfile(delivery: Delivery, deadline: number) {
    const { input } = delivery;
    if (this.#profileWaiters++ === 0) {
      this.#profileInterval = 100;
      this.#nextProfileRead = performance.now() + this.#profileInterval;
    }
    try {
      while (!this.#closed) {
        const now = performance.now();
        if (delivery.cancelRequested || delivery.revoked || now >= deadline) break;
        if (this.#profile && this.#meetsFloor(this.#profile.configVersion, input)) return this.#profile;
        const canPoll = !this.#requestAuth && this.#isReady();
        if (!this.#profileRead && canPoll && now >= this.#nextProfileRead) {
          this.#profileInterval = Math.min(1000, this.#profileInterval * 2);
          this.#nextProfileRead = now + this.#profileInterval;
          this.#profilePoll = new AbortController();
          void this.#refreshProfile().catch(error => this.#authError(error));
        }
        const until = this.#profileRead || !canPoll ? deadline : Math.min(deadline, this.#nextProfileRead);
        await new Promise<void>(resolve => {
          const wake = () => { clearTimeout(timer); resolve(); };
          const timer = setTimeout(() => { this.#profileWake.delete(wake); resolve(); }, Math.max(1, until - now));
          this.#profileWake.add(wake);
        });
      }
      throw new ProfileVersionUnavailable();
    } finally { this.#profileWaiters--; }
  }

  #fatal(error: ProtocolError) {
    if (this.#closed) return;
    this.#failure ??= error;
    this.stop();
  }

  async #connect() {
    if (!this.#session) {
      const { aiclawId, instanceSecret } = this.#identity;
      const offer = previewOffered(this.#identity.origin, this.#identity.mockRunPreview);
      const questions = previewOffered(this.#identity.origin, this.#identity.mockQuestions);
      const headers: Record<string, string> = {};
      if (this.#identity.managed) {
        if (!previewOffered(this.#identity.origin, true)) throw new ProtocolError('login', 'Loopback host required');
        headers['X-AIClaw-Management'] = managementProtocol;
        if (this.#identity.managed.social) headers['X-AIClaw-Social'] = socialProtocol;
        if (this.#identity.mockImages) headers['X-AIClaw-Images'] = imageProtocol;
        if (this.#identity.managed.groups) headers['X-AIClaw-Groups'] = groupProtocol;
        if (this.#identity.managed.channels) headers['X-AIClaw-Channels'] = channelProtocol;
      }
      if (offer) headers['X-AIClaw-Run-Preview'] = previewProtocol;
      if (questions && this.#identity.mockRunCancel) headers['X-AIClaw-Run-Cancel'] = cancelProtocol;
      if (questions) headers['X-AIClaw-Questions'] = questionProtocol;
      const reply = await parseJson(await this.#request('login', '/api/v2/plugin/session',
        { body: { aiclawId, instanceSecret }, headers }), 'login');
      if (reply?.aiclawId !== aiclawId) throw new ProtocolError('login', 'Login identity mismatch');
      if (!opaque(reply.accessToken) || !utc(reply.expiresAt) ||
          !Number.isSafeInteger(reply.capabilities?.maxTextBytes) || reply.capabilities.maxTextBytes < 1)
        throw new ProtocolError('login', 'Invalid plugin login');
      if (this.#identity.managed && reply.capabilities.management?.protocol !== managementProtocol)
        throw new ProtocolError('login', 'Management protocol unavailable');
      const channels = headers['X-AIClaw-Channels'] === channelProtocol &&
        reply.capabilities.channels?.protocol === channelProtocol;
      if (this.#identity.managed?.channels && !channels)
        throw new ProtocolError('login', 'Channels protocol unavailable');
      if (this.#identity.managed?.groups && reply.capabilities.groups?.protocol !== groupProtocol)
        throw new ProtocolError('login', 'Groups protocol unavailable');
      this.#imagesEnabled = this.#identity.managed?.groups === true && this.#identity.mockImages === true &&
        reply.capabilities.images?.protocol === imageProtocol && reply.capabilities.images.maxAttachmentBytes === attachmentLimit;
      if (this.#identity.managed && this.#identity.mockImages && !this.#imagesEnabled) throw new ProtocolError('login', 'Images protocol unavailable');
      if (this.#identity.managed?.social && (!this.#imagesEnabled || reply.capabilities.social?.protocol !== socialProtocol ||
          !questions || reply.capabilities.questions?.protocol !== questionProtocol))
        throw new ProtocolError('login', 'Social protocol unavailable');
      // Channel negotiation belongs to the loopback login, including tickets renewed under it.
      this.#session = { token: reply.accessToken, channels };
      this.#maxText = Math.min(inlineLimit, reply.capabilities.maxTextBytes);
      this.#maxMarkdown = markdownCapability(this.#identity.origin, this.#identity.mockMarkdownResult,
        reply.capabilities.markdownResult);
      this.#questionsEnabled = questions && reply.capabilities.questions?.protocol === questionProtocol;
      this.#cancelEnabled = this.#questionsEnabled && this.#identity.mockRunCancel === true &&
        reply.capabilities.runCancel?.protocol === cancelProtocol;
      this.#previewEnabled = offer && reply.capabilities.runPreview?.protocol === previewProtocol;
    }
    await this.#refreshProfile();
    const ticket = await parseJson(await this.#request('ticket', '/api/v2/realtime/tickets',
      { body: { channel: 'plugin' } }), 'ticket');
    if (!opaque(ticket?.ticket) || !utc(ticket.expiresAt)) throw new ProtocolError('ticket', 'Invalid WS ticket');
    if (this.#closed) return;
    const url = new URL('/ws/plugin', this.#identity.origin);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const maxPayload = (this.#session.channels ? 2 : 1) * 1024 * 1024;
    const ws = new WebSocket(url, { maxPayload, handshakeTimeout: 5000 });
    const connection: Connection = { ws, sending: new Set(), requests: new AbortController() };
    this.#connection = connection;
    const timer = setTimeout(() => { if (!connection.epoch) ws.terminate(); }, 5000);
    ws.on('open', () => this.#send(connection, 'ws.auth', { ticket: ticket.ticket }));
    ws.on('error', () => {});
    ws.on('message', (raw, binary) => {
      if (this.#connection !== connection || connection.closing) return;
      try {
        if (binary) throw new ProtocolError('ws', 'Unexpected binary frame');
        // Even a negotiated channel must authenticate its new socket before sending large requests.
        if (!connection.epoch && (!Buffer.isBuffer(raw) || raw.length > 1024 * 1024)) {
          connection.closing = true;
          ws.close(1009);
          return;
        }
        this.#handle(connection, JSON.parse(raw.toString()));
      } catch (error) {
        this.#fatal(error instanceof ProtocolError ? error : new ProtocolError('ws', 'Invalid WS frame'));
      }
    });
    await new Promise<void>(resolve => ws.once('close', () => resolve()));
    clearTimeout(timer);
    connection.requests.abort();
    this.#connection = undefined;
    this.#acks.clear();
    this.#wakeProfile();
    return connection;
  }

  #useRelogin(error: HttpError) {
    if (error.stage === 'ticket' && ++this.#authFailures > 2)
      throw new ProtocolError('ticket', 'WS authentication retry budget exhausted');
    if (error.stage === 'login' || this.#relogin)
      throw new ProtocolError(error.stage, 'Authentication rejected');
    this.#relogin = true;
    this.#session = undefined;
  }

  async run() {
    let reconnects = 0;
    const repeats = setInterval(() => {
      try { this.#tick(); }
      catch (error) { this.#fatal(error instanceof ProtocolError ? error : new ProtocolError('ws', 'Connection processing failed')); }
    }, 250);
    try {
      while (!this.#closed) {
        let retry: number | undefined;
        try {
          if (this.#requestAuth) {
            const error = this.#requestAuth;
            this.#requestAuth = undefined;
            throw error;
          }
          const state = await this.#connect();
          if (!state || this.#closed) break;
          if (state.epoch) reconnects = 0;
          if (state.authFailed && ++this.#authFailures > 2)
            throw new ProtocolError('ws.auth', 'WS authentication retry budget exhausted');
          if (this.#requestAuth) {
            const error = this.#requestAuth;
            this.#requestAuth = undefined;
            throw error;
          }
          retry = state.retry;
        } catch (error) {
          if (this.#closed) break;
          if (error instanceof ProtocolError) throw error;
          if (error instanceof HttpError && error.status === 401) {
            this.#useRelogin(error);
            continue;
          }
        }
        await delay(retry ?? Math.min(10000, 100 * 2 ** Math.min(reconnects++, 7)) + Math.random() * 100,
          undefined, { signal: this.#shutdown.signal }).catch(() => {});
      }
      if (this.#failure) throw this.#failure;
    } finally {
      this.stop();
      clearInterval(repeats);
      this.#session = undefined;
      await Promise.all([...this.#units].map(unit => unit.close()));
      await Promise.all(this.#executions);
      if (this.#receiptDirty) this.#persist();
    }
  }

  stop() {
    this.#closed = true;
    this.#shutdown.abort();
    this.#connection?.ws.terminate();
    this.#wakeProfile();
  }

  #isReady(connection = this.#connection) {
    return !this.#closed && connection !== undefined && this.#connection === connection && !!connection.epoch &&
      !connection.closing && connection.ws.readyState === WebSocket.OPEN;
  }

  #receiptRequest(connection: Connection, delivery: Delivery, receiptOnly: boolean, retries = 0, recovery = false,
    chain?: ReceiptChain) {
    if (this.#acks.size >= pendingLimit) return;
    if (!this.#identity.managed) {
      if (!this.#isReady(connection) || delivery.revoked) return;
      chain ??= { connection, epoch: connection.epoch!, expired: [] };
    }
    const id = randomUUID();
    const expires = performance.now() + 800 * (retries + 1);
    const { deliveryId, connectionEpoch } = delivery.input;
    this.#send(connection, receiptOnly ? 'aiclaw.receipt.query' : 'aiclaw.received',
      { deliveryId, ...(!receiptOnly && { connectionEpoch }), triggerDigest: delivery.triggerDigest }, id);
    this.#acks.set(id, { delivery, expires, retries, recovery, chain });
  }

  #recoverReceipts(connection: Connection) {
    if (!connection.recovery) return;
    const pending = new Set<Delivery>();
    let recoveries = 0;
    for (const entry of this.#acks.values()) {
      pending.add(entry.delivery);
      if (entry.recovery) recoveries++;
    }
    let scanned = 0;
    while (recoveries < recoveryLimit && this.#acks.size < pendingLimit && scanned++ < 128) {
      const next = connection.recovery.next();
      if (next.done) { connection.recovery = undefined; return; }
      const delivery = next.value;
      if (!delivery.runId && !delivery.conflict && !delivery.notFound && !pending.has(delivery)) {
        this.#receiptRequest(connection, delivery, true, 0, true);
        recoveries++;
      }
    }
  }

  #lastPing = 0;
  #lastHeartbeat = 0;
  #lastPong = 0;
  #tick() {
    for (const d of this.#activeUnits) {
      if (!d.executor || d.phase === 'recovering' || d.phase === 'settled') continue;
      for (const child of observeChildren(d.executor)) {
        const children = d.children ??= [];
        if (children.length >= 64 || children.some(item => item.pid === child.pid && item.start === child.start)) continue;
        children.push(child);
        this.#receiptDirty = true;
      }
    }
    if (this.#receiptDirty) this.#persist();
    const connection = this.#connection;
    if (!connection || !this.#isReady(connection)) return;
    const now = performance.now();
    if (now - this.#lastPong > 55_000) { connection.ws.terminate(); return; }
    if (now - this.#lastPing >= 25000) { this.#lastPing = now; this.#send(connection, 'ws.ping', {}); }
    for (const [id, entry] of this.#acks) {
      if (entry.expires > now) continue;
      this.#acks.delete(id);
      if (!entry.delivery.runId && !entry.delivery.conflict && !entry.delivery.notFound && entry.retries < 3) {
        // Only timed-out sends survive, owned by the next request in this chain.
        entry.chain?.expired.push(id);
        this.#receiptRequest(connection, entry.delivery, true, entry.retries + 1, entry.recovery, entry.chain);
      }
    }
    this.#recoverReceipts(connection);
    if (now - this.#lastHeartbeat >= 60_000) {
      this.#lastHeartbeat = now;
      for (const {runId, phase} of Object.values(this.#ledger.deliveries)) {
        if (phase !== 'queued' && phase !== 'go_committed' && phase !== 'running' && phase !== 'waiting_input') continue;
        this.#heartbeat(connection, runId!, phase === 'running' || phase === 'waiting_input' ? 'RUNNING' : 'QUEUED');
      }
    }
    if (connection.sending.size < 2) void this.#flush(connection).catch(error =>
      this.#fatal(error instanceof ProtocolError ? error : new ProtocolError('ledger', 'Result processing failed')));
  }

  #heartbeat(connection: Connection, runId: string, state: 'RUNNING' | 'QUEUED') {
    this.#send(connection, 'run.heartbeat', {
      runId, connectionEpoch: connection.epoch, state, at: new Date().toISOString(),
    });
  }

  #sendPreview(delivery: Delivery, stream: LivePreview, update: PreviewUpdate) {
    if (stream.stopped || delivery.cancelRequested || delivery.revoked || delivery.conflict) return;
    const connection = this.#connection;
    if (!connection || !this.#isReady(connection) || !this.#previewEnabled ||
        connection.ws.bufferedAmount > previewLimits.socketBytes) {
      // A later update or the fence exposes any missing sequence to the reader.
      if ('fallback' in update) stream.stopped = true;
      else stream.seq = update.seq;
      return;
    }
    if ('event' in update && update.event.kind !== 'tool') {
      const { kind, text } = update.event;
      const secrets = [this.#identity.instanceSecret, this.#session?.token].filter((value): value is string => Boolean(value));
      const candidate = stream.textTail[kind] + text;
      const credential = /bearer\s+|sk-[a-z0-9_-]{8}|-----begin [a-z ]*private key|(?:api[_-]?key|token|password|secret)["']?\s*[:=]/i;
      if (secrets.some(secret => candidate.includes(secret)) || credential.test(candidate))
        update = { fallback: true };
      else stream.textTail[kind] = candidate.slice(-Math.max(64, ...secrets.map(secret => secret.length)));
    }
    if ('fallback' in update) stream.stopped = true;
    else stream.seq = update.seq;
    this.#send(connection, 'mock.preview.update', { protocol: previewProtocol, runId: delivery.runId,
      connectionEpoch: connection.epoch, ...update });
  }

  async #fencePreview(runId: string, stream: LivePreview) {
    const connection = this.#connection;
    if (!stream.seq || stream.stopped || !connection || !this.#isReady(connection) || !this.#previewEnabled ||
        connection.ws.bufferedAmount > previewLimits.socketBytes) return;
    const requestId = randomUUID();
    await new Promise<void>(resolve => {
      const finish = () => {
        clearTimeout(timer);
        connection.requests.signal.removeEventListener('abort', finish);
        delete stream.fence;
        resolve();
      };
      const timer = setTimeout(finish, 250);
      stream.fence = { connection, requestId, resolve: finish };
      connection.requests.signal.addEventListener('abort', finish, { once: true });
      this.#send(connection, 'mock.preview.fence', { protocol: previewProtocol, runId,
        connectionEpoch: connection.epoch, through: stream.seq }, requestId);
    });
  }

  #occupied(key: string) {
    return this.#busy.has(key) || !!this.#ledger.sessions[key]?.slot ||
      Object.values(this.#ledger.deliveries).some(item => sessionKey(item.input) === key &&
        !item.notFound && item.phase !== 'settled');
  }

  // All decisions run synchronously on the same writer as receipt binding. Store the
  // decision and any new delivery together before either the RPC result or ACK.
  #channel(connection: Connection, requestId: string, payload: Record<string, unknown>) {
    const managed = this.#identity.managed;
    const { protocol, connectionEpoch, aiclawId, operationId, roomId, action, channel, resources } = payload;
    if (!managed?.channels || protocol !== channelProtocol || connectionEpoch !== connection.epoch ||
        aiclawId !== this.#identity.aiclawId || !opaque(operationId) || !alias(roomId) || !validChannel(channel)) return;
    const respond = (result: ChannelResult) => this.#send(connection, 'mock.channel.response',
      { protocol, connectionEpoch, aiclawId, operationId, result }, requestId);
    const base = ['protocol', 'connectionEpoch', 'aiclawId', 'operationId', 'roomId', 'action', 'channel'];
    if (!fields(payload, ...base, ...(action === 'configure' ? ['resources'] : action === 'message' ? ['trigger'] : [])))
      return respond({ error: 'INVALID_ARGUMENT' });
    const ledger = this.#ledger.channels ??= { states: {}, receipts: {}, nativeOwners: {} };
    const scope = channelKey(roomId, channel.channelId);
    const current = ledger.states[scope] ?? { channelId: channel.channelId, generation: '1', revision: '1', locked: false };
    if (action === 'read') return respond({ state: current });
    const digest = sha(JSON.stringify([roomId, action, channel, resources, payload.trigger]));
    const previous = ledger.receipts[keyOf(operationId)];
    if (action === 'lookup') return respond(previous?.scope === scope ? previous.result : { error: 'UNKNOWN_REQUEST' });
    if (previous) return respond(previous.digest === digest ? previous.result : { error: 'REQUEST_CONFLICT' });
    const finish = (result: ChannelResult) => {
      ledger.receipts[keyOf(operationId)] = { scope, digest, result };
      this.#persist();
      respond(result);
    };
    if (!sameVersion(current, channel)) return finish({ error: 'STALE_CHANNEL' });
    const key = sessionKey({ roomId, channel });
    if (this.#occupied(key)) return finish({ error: 'RUN_BUSY' });
    if (action === 'reset') {
      const unit = this.#idle.get(key);
      if (unit) {
        // Only verified idle echo units can be cached. Detach before acknowledging.
        this.#idle.delete(key);
        void unit.close().finally(() => this.#units.delete(unit));
      }
      const old = this.#ledger.sessions[key];
      if (old) delete old.nativeRef;
      const state = ledger.states[scope] = resetState(current);
      return finish({ state });
    }
    if (action === 'configure') {
      if (current.locked) return finish({ error: 'SESSION_LOCKED' });
      if (!completeChoice(resources, managed.policy)) return finish({ error: 'INVALID_SELECTION' });
      const state = ledger.states[scope] = configure(current, resources);
      return finish({ state });
    }
    const input = trigger(payload.trigger, this.#imagesEnabled, managed.social);
    const nested = (payload.trigger as { channel?: unknown })?.channel;
    if (!validChannel(nested) || nested.channelId !== channel.channelId || !sameVersion(channel, nested) ||
        action !== 'message' || !input || input.roomId !== roomId || input.targetAiclawId !== aiclawId ||
        input.connectionEpoch !== connection.epoch || input.deliveryId !== operationId ||
        (input.message.mentions.length && (!managed.groups || input.message.mentions.length !== 1 ||
          input.message.mentions[0] !== aiclawId)) ||
        this.#ledger.deliveries[keyOf(operationId)] || (input.message.kind !== 'TEXT' && input.message.kind !== 'IMAGES'))
      return finish({ error: 'INVALID_ARGUMENT' });
    if (!completeChoice(current.resources, managed.policy) || !current.sessionRef)
      return finish({ error: 'CONFIGURATION_REQUIRED' });
    const cwd = directory(managed.catalog.directory[current.resources.directory]);
    if (!cwd) return finish({ error: 'INVALID_SELECTION' });
    const shared = Object.values(this.#ledger.deliveries).some(item =>
      item.input.channel && !item.notFound && item.phase !== 'settled' &&
      (this.#ledger.sessions[sessionKey(item.input)]?.config.cwd ?? item.directory) === cwd);
    const delivery: Delivery = { input: { ...input, channel, resources: current.resources },
      triggerDigest: managed.groups ? sha(JSON.stringify(payload.trigger)) : undefined,
      directory: cwd, copies: 1, sessionRef: current.sessionRef };
    this.#ledger.deliveries[keyOf(operationId)] = delivery;
    ledger.states[scope] = { ...current, locked: true };
    finish({ deliveryId: input.deliveryId, sessionRef: current.sessionRef, ...(shared && { warning: 'SHARED_DIRECTORY' }) });
    this.#receiptRequest(connection, delivery, false);
  }

  #reportStopped(delivery: Delivery) {
    const connection = this.#connection;
    if (!connection || !this.#isReady(connection) || !delivery.revoked ||
        !(delivery.notFound || delivery.phase === 'settled')) return;
    this.#send(connection, 'mock.groups.stopped', { protocol: groupProtocol, connectionEpoch: connection.epoch,
      aiclawId: this.#identity.aiclawId, deliveryId: delivery.input.deliveryId });
  }

  // The Server derives this list from durable membership changes, including
  // losses while offline. Mark the delivery before any recovery query or GO.
  #revoke(connection: Connection, input: unknown) {
    const ids = revocations(input, this.#identity.aiclawId, connection.epoch!);
    if (!ids) throw new ProtocolError('ws', 'Invalid group revocations');
    const affected: Delivery[] = [];
    for (const id of ids) {
      const delivery = this.#ledger.deliveries[keyOf(id)];
      if (!delivery || !revocable(delivery)) continue;
      if (delivery.revoked) {
        this.#reportStopped(delivery);
        continue;
      }
      delivery.revoked = true;
      affected.push(delivery);
      if (!delivery.runId) delivery.notFound = true;
      else {
        invalidateQuestions(delivery);
        this.#interruptions.get(delivery)?.request({ action: 'revoke' });
        if (delivery.outbox && !delivery.outbox.status) delivery.outbox.status = 'rejected';
      }
    }
    if (affected.length) this.#persist();
    for (const delivery of affected) this.#reportStopped(delivery);
  }

  async #social(delivery: Delivery, key: RunKey, call: SocialRequest): Promise<SocialResult> {
    const { input, triggerDigest } = delivery;
    const connection = this.#connection;
    const active = () => connection && this.#isReady(connection) && !this.#closed && !this.#requestAuth &&
      !delivery.cancelRequested && !delivery.revoked && !delivery.conflict && !delivery.questionFailure && delivery.phase === 'running' &&
      delivery.key === key && delivery.runId === key.runId && input.channel?.generation === key.generation;
    if (!this.#identity.managed?.social || !triggerDigest || !connection || !active()) return { error: 'FORBIDDEN' };
    if (!validSocial(call, key.attempt)) return { error: 'INVALID_ARGUMENT' };
    if ((call.action === 'sendMessage' || call.action === 'sendImage') && !call.target.targetId &&
        call.target.roomId === input.roomId && call.target.channelId === input.channel?.channelId)
      return { error: 'REPLY_IN_CURRENT_RUN' };
    const headers: Record<string, string> = { 'X-AIClaw-Social': socialProtocol, 'X-Trigger-Digest': triggerDigest,
      'X-Connection-Epoch': connection.epoch!, 'X-Run-Id': key.runId, 'X-Source-Message': input.message.messageId,
      'X-Generation': key.generation };
    let upload: Blob | undefined;
    if (call.action === 'sendImage') {
      const { image, ...metadata } = call;
      headers['Content-Type'] = image.mime;
      headers['X-AIClaw-Images'] = imageProtocol;
      headers['X-Content-SHA256'] = sha(image.bytes);
      headers['X-Social-Command'] = Buffer.from(JSON.stringify(metadata)).toString('base64url');
      upload = new Blob([Buffer.from(image.bytes)]);
    }
    for (let i = 0; i < 2 && active(); i++) {
      try {
        const response = await this.#request('management', '/api/v2/mock/plugin/social',
          { headers, upload, body: upload ? undefined : call, timeout: upload ? 65000 : 8000 });
        const result = await parseJson(response, 'management');
        if (active() && validSocialResult(result, call.action)) return result;
        break;
      } catch (error) {
        if (error instanceof HttpError) return { error: 'FORBIDDEN' };
        // Lost response. Retry only the exact same request in this live execution.
      }
    }
    return { error: 'UNAVAILABLE' };
  }

  async #permit(delivery: Delivery, stage: 'go' | 'start') {
    const connection = this.#connection;
    if (delivery.revoked || !connection || !this.#isReady(connection)) throw Error('Group unavailable');
    const body = { deliveryId: delivery.input.deliveryId, runId: delivery.runId!, connectionEpoch: connection.epoch!, stage };
    const response = await this.#request('management', '/api/v2/mock/plugin/groups/permit',
      { headers: { 'X-AIClaw-Groups': groupProtocol }, body, timeout: 3000 });
    if (!matchesPermit(await parseJson(response, 'management'), body) || delivery.revoked || !this.#isReady(connection))
      throw Error('Group permission expired');
  }

  #cancel(delivery: Delivery) {
    if (delivery.phase !== 'queued' && delivery.phase !== 'go_committed' &&
        delivery.phase !== 'running' && delivery.phase !== 'waiting_input') return 409;
    if (!delivery.cancelRequested) {
      delivery.cancelRequested = true;
      invalidateQuestions(delivery);
      this.#persist();
      this.#questions.get(delivery.runId!)?.request({ action: 'revoke' });
      this.#wakeProfile();
    }
    return 202;
  }

  #handle(connection: Connection, incoming: { v: unknown; type: string; payload: Record<string, unknown>; requestId?: string }) {
    if (incoming?.v !== 2 || !incoming.payload || typeof incoming.payload !== 'object' || typeof incoming.type !== 'string')
      throw new ProtocolError('ws', 'Invalid WS envelope');
    const { type, payload, requestId } = incoming;
    if (type === 'ws.reconnect' || type === 'ws.error') {
      if (type === 'ws.reconnect' && payload.reason === 'SERVER_DRAINING' && typeof payload.retryAfterMs === 'number')
        connection.retry = Math.max(0, payload.retryAfterMs);
      else if (!connection.epoch && type === 'ws.error' && payload.code === 'WS_AUTH_FAILED') connection.authFailed = true;
      else if (type === 'ws.reconnect' || payload.fatal) {
        const reason = payload.reason === 'SESSION_REVOKED' ? 'SESSION_REVOKED' :
          payload.reason === 'CONNECTION_REPLACED' ? 'CONNECTION_REPLACED' : 'Fatal server control frame';
        throw new ProtocolError(connection.epoch ? 'ws' : 'ws.auth', reason);
      } else return;
      connection.closing = true;
      connection.ws.terminate();
      return;
    }
    if (!connection.epoch) {
      if (type !== 'ws.ready' || !opaque(payload.connectionEpoch))
        throw new ProtocolError('ws.ready', 'Invalid ready frame');
      if (payload.actorId !== this.#identity.aiclawId || payload.actorType !== 'AICLAW')
        throw new ProtocolError('ws.ready', 'Ready identity mismatch');
      connection.epoch = payload.connectionEpoch;
      this.#authFailures = 0;
      this.#relogin = false;
      this.#lastPong = this.#lastPing = performance.now();
      this.#lastHeartbeat = this.#lastPing - 60_000;
      if (this.#identity.managed?.groups) this.#revoke(connection, payload.groups);
      connection.recovery = Object.values(this.#ledger.deliveries).values();
      this.#recoverReceipts(connection);
      this.#wakeProfile();
      return;
    }
    if (type === 'mock.groups.revoked' && this.#identity.managed?.groups) return this.#revoke(connection, payload);
    if (type === 'ws.pong') this.#lastPong = performance.now();
    if (type === 'mock.preview.fenced' && this.#previewEnabled && payload.protocol === previewProtocol &&
        opaque(payload.runId) && payload.connectionEpoch === connection.epoch) {
      const fence = this.#previews.get(payload.runId)?.fence;
      if (fence?.connection === connection && fence.requestId === requestId) fence.resolve();
    }
    if (type === 'mock.run.cancel' && this.#cancelEnabled && opaque(requestId) && validCancel(payload, connection.epoch) &&
        opaque(payload.runId)) {
      const delivery = this.#findRun(payload.runId);
      const status = delivery && delivery.input.message.senderType === 'HUMAN' && !delivery.revoked && !delivery.conflict &&
        delivery.input.triggerUserId === payload.triggerUserId && delivery.input.deliveryId === payload.deliveryId &&
        this.#isReady(connection) && !this.#requestAuth ? this.#cancel(delivery) : 409;
      this.#send(connection, 'mock.run.cancelled', { protocol: cancelProtocol, runId: payload.runId,
        connectionEpoch: connection.epoch, status }, requestId);
      return;
    }
    if (type === 'mock.questions.request' && this.#questionsEnabled && opaque(requestId) &&
        payload.protocol === questionProtocol && payload.connectionEpoch === connection.epoch && opaque(payload.runId)) {
      const delivery = this.#findRun(payload.runId);
      const live = this.#questions.get(payload.runId);
      const allowed = delivery && delivery.input.message.senderType === 'HUMAN' && !delivery.cancelRequested && !delivery.revoked && !delivery.conflict && delivery.input.triggerUserId === payload.triggerUserId &&
        delivery.input.deliveryId === payload.deliveryId && !this.#closed && !this.#requestAuth;
      const result = allowed && live ? live.request(payload.input) : { status: 409 };
      this.#send(connection, 'mock.questions.response', { protocol: questionProtocol, runId: payload.runId,
        connectionEpoch: connection.epoch, ...result }, requestId);
      return;
    }
    if (type === 'mock.channel.request' && opaque(requestId)) return this.#channel(connection, requestId, payload);
    if (type === 'aiclaw.trigger') {
      if (this.#identity.managed?.channels) return;
      const input: Delivery['input'] | undefined = trigger(payload);
      if (!input || input.targetAiclawId !== this.#identity.aiclawId || input.connectionEpoch !== connection.epoch) return;
      if (this.#identity.managed) {
        if (payload.protocol !== managementProtocol || !validChoice(payload.resources, this.#identity.managed.policy)) return;
        input.resources = payload.resources;
      }
      const key = keyOf(input.deliveryId);
      const original = this.#ledger.deliveries[key];
      if (original) {
        original.copies++;
        if (JSON.stringify(original.input) !== JSON.stringify(input)) {
          original.conflict = true;
          if (!this.#identity.managed) {
            for (const [id, item] of this.#acks) if (item.delivery === original) this.#acks.delete(id);
          }
        }
        this.#persist();
        if (!original.runId && !original.conflict && !original.notFound &&
            ![...this.#acks.values()].some(item => item.delivery === original))
          this.#receiptRequest(connection, original, true);
      } else {
        const delivery = { input, copies: 1 };
        this.#ledger.deliveries[key] = delivery;
        this.#persist();
        this.#receiptRequest(connection, delivery, false);
      }
    }
    if (type === 'aiclaw.receipt' && opaque(requestId)) {
      let current = requestId;
      let pending = this.#acks.get(current);
      if (!pending && !this.#identity.managed && payload.state === 'RECEIVED') {
        for (const [id, item] of this.#acks) {
          if (item.delivery.input.deliveryId === payload.deliveryId && item.chain?.expired.includes(requestId)) {
            current = id;
            pending = item;
            break;
          }
        }
      }
      if (!pending || pending.delivery.input.deliveryId !== payload.deliveryId) return;
      const { chain } = pending;
      if (chain && (chain.connection !== connection || chain.epoch !== connection.epoch || !this.#isReady(connection) ||
          (payload.connectionEpoch !== undefined && payload.connectionEpoch !== chain.epoch))) return;
      // A stale response has no authority to end the live query unless it can bind.
      const { runId } = payload;
      const received = payload.state === 'RECEIVED' && opaque(runId) && !this.#findRun(runId);
      if (current !== requestId && !received) return;
      this.#acks.delete(current);
      if (pending.recovery) this.#recoverReceipts(connection);
      const { delivery } = pending;
      if (delivery.conflict || delivery.runId || delivery.notFound || (chain && delivery.revoked)) return;
      if (payload.state === 'NOT_FOUND') {
        delivery.notFound = true;
        // The original trigger is already durable. Batch tombstones from the recovery scan.
        if (pending.recovery) this.#receiptDirty = true;
        else this.#persist();
        return;
      }
      if (!received) return;
      const deadline = performance.now() + profileBudget;
      delivery.runId = runId;
      delivery.phase = 'queued';
      this.#persist();
      this.#heartbeat(connection, runId, 'QUEUED');
      const execution = this.#execute(delivery, deadline).catch(error =>
        this.#fatal(error instanceof ProtocolError ? error : new ProtocolError('ledger', 'Run processing failed')));
      this.#executions.add(execution);
      void execution.then(() => this.#executions.delete(execution));
    }
    if (type === 'aiclaw.config.updated' && payload.aiclawId === this.#identity.aiclawId && version(payload.configVersion)) {
      // An advancing notice invalidates the poll delay, never the receipt deadline.
      // A slow poll for the previous floor must not consume the last retry.
      if (BigInt(payload.configVersion) > this.#profileFloor) {
        this.#nextProfileRead = 0;
        this.#profilePoll?.abort();
      }
      this.#setFloor(payload.configVersion);
    }
    if (type === 'run.query' && opaque(requestId) && opaque(payload.runId)) {
      const delivery = this.#findRun(payload.runId);
      const terminal = delivery && !delivery.revoked && delivery.outbox?.status !== 'rejected' &&
        (delivery.outbox?.payload ?? this.#fileSnapshot(delivery));
      this.#send(connection, 'run.snapshot', terminal ? { runId: payload.runId, ...terminal, terminal: true } : {
        runId: payload.runId, state: delivery?.phase === 'queued' || delivery?.phase === 'go_committed' ? 'QUEUED' :
          delivery?.phase === 'running' || delivery?.phase === 'waiting_input' ? 'RUNNING' : 'UNKNOWN_AFTER_RESTART', terminal: false,
      }, requestId);
    }
    if ((type === 'history.sessions.query' || type === 'history.records.query') && opaque(requestId))
      this.#history(connection, type, payload, requestId);
  }

  #history(connection: Connection, type: string, payload: Record<string, unknown>, requestId: string) {
    const sessions = Object.values(this.#ledger.sessions);
    const session = sessions.find(item => item.ref === payload.sessionRef);
    const records = type === 'history.records.query';
    const items = records ? Object.values(this.#ledger.deliveries)
      .filter(delivery => session && this.#ledger.sessions[sessionKey(delivery.input)] === session && delivery.runId)
      .map(delivery => ({ runId: delivery.runId, state: historyState(delivery) }))
      : sessions.map(item => ({ sessionRef: item.ref, frameworkId: item.config.address.frameworkId }));
    if (this.#identity.managed) {
      const response = historyPage(this.#identity, connection.epoch!, type, requestId, payload, items, !records || !!session);
      this.#send(connection, type.replace('.query', '.result'), response, requestId);
      return;
    }
    const tag = sha(JSON.stringify([this.#identity.aiclawId, type, payload.sessionRef ?? null])).slice(0, 24);
    const cursor = typeof payload.cursor === 'string' ? payload.cursor : '';
    const match = /^(\w{24})\.(\d{1,9})$/.exec(cursor);
    const offset = !cursor ? 0 : match?.[1] === tag ? Number(match[2]) : items.length;
    const limit = typeof payload.limit === 'number' && Number.isInteger(payload.limit)
      ? Math.max(1, Math.min(payload.limit, 100)) : 20;
    this.#send(connection, records ? 'history.records.result' : 'history.sessions.result', {
      items: items.slice(offset, offset + limit),
      nextCursor: offset + limit < items.length ? `${tag}.${offset + limit}` : null,
    }, requestId);
  }

  #authError(error: unknown) {
    if (this.#closed) return;
    if (error instanceof ProtocolError) this.#fatal(error);
    if (error instanceof HttpError && error.status === 401 && error.token === this.#session?.token) {
      this.#requestAuth ??= error;
      this.#connection?.ws.terminate();
    }
  }

  #retry = new WeakMap<Outbox, { delay: number; at: number }>();

  #fileSnapshot(delivery: Delivery): MarkdownResult | ImageResult | undefined {
    const outbox = delivery.outbox;
    const file = outbox?.image ?? outbox?.markdown;
    if (!file?.reference || outbox?.status === 'rejected' || delivery.revoked) return;
    const fd = this.#verifiedResult(delivery, file);
    if (fd === undefined) return;
    closeSync(fd);
    return this.#filePayload(file);
  }

  #filePayload(file: ResultFile | ImageFile): MarkdownResult | ImageResult {
    const body = { attachmentId: file.reference!.attachmentId };
    return 'mime' in file ? { state: 'COMPLETED', result: { kind: 'IMAGE', body } } :
      { state: 'COMPLETED', result: { kind: 'MARKDOWN_ATTACHMENT', body } };
  }

  #verifiedResult(delivery: Delivery, file: ResultFile | ImageFile) {
    if (file.reference && (!opaque(file.reference.attachmentId) || !utc(file.reference.stagedExpiresAt))) return;
    const image = 'mime' in file;
    if (image ? !this.#imagesEnabled || !delivery.outbox?.image :
      !this.#maxMarkdown || file.byteSize <= inlineLimit || file.byteSize > this.#maxMarkdown) return;
    const digest = image ? imageResultDigest(file.mime, file.byteSize, file.contentSha256) :
      markdownResultDigest(file.byteSize, file.contentSha256);
    if (delivery.outbox?.digest !== digest) return;
    const name = (image ? imageFilename : markdownFilename)(delivery.input.deliveryId, delivery.runId!);
    return verifiedFile(join(this.root, name), file);
  }

  async #prepareFile(connection: Connection, delivery: Delivery, file: ResultFile | ImageFile, owns: () => boolean) {
    const image = 'mime' in file;
    const limit = image ? this.#imagesEnabled && attachmentLimit : this.#maxMarkdown;
    if (!limit) throw new FileDeliveryError('RESULT_ATTACHMENT_UNSUPPORTED');
    if (file.byteSize > limit) throw new FileDeliveryError('RESULT_ATTACHMENT_TOO_LARGE');
    const fd = this.#verifiedResult(delivery, file);
    if (fd === undefined) throw new FileDeliveryError('RESULT_ATTACHMENT_LOCAL_INTEGRITY');
    try {
      if (file.reference) return this.#filePayload(file);
      // Read from the verified descriptor, never reopen a pathname.
      const bytes = Buffer.alloc(file.byteSize);
      let offset = 0;
      while (offset < bytes.length) {
        const n = readSync(fd, bytes, offset, bytes.length - offset, offset);
        if (!n) throw new FileDeliveryError('RESULT_ATTACHMENT_LOCAL_INTEGRITY');
        offset += n;
      }
      if (sha(bytes) !== file.contentSha256) throw new FileDeliveryError('RESULT_ATTACHMENT_LOCAL_INTEGRITY');
      const upload = new Blob([bytes]);
      if (!owns()) return;
      if (upload.size !== file.byteSize) throw new FileDeliveryError('RESULT_ATTACHMENT_LOCAL_INTEGRITY');
      const route = image ? 'image-result' : 'markdown-result';
      const reply = await parseJson(await this.#request('upload',
        '/api/v2/mock/plugin/runs/' + encodeURIComponent(delivery.runId!) + '/' + route, {
          upload, timeout: 65_000, headers: { 'X-AIClaw-Protocol': image ? imageProtocol : markdownProtocol,
            'X-Connection-Epoch': connection.epoch!, 'Content-Type': image ? file.mime : markdownContentType,
            ...(image && { 'X-Trigger-Digest': delivery.triggerDigest! }), 'X-Content-SHA256': file.contentSha256 },
        }), 'upload');
      if (!owns()) return;
      if (!opaque(reply?.attachmentId) || reply.byteSize !== file.byteSize ||
          (image && (reply.mime !== file.mime || reply.runId !== delivery.runId)) ||
          reply.contentSha256 !== file.contentSha256 || !utc(reply.stagedExpiresAt))
        throw new FileDeliveryError('RESULT_ATTACHMENT_ACK_MISMATCH');
      const checked = this.#verifiedResult(delivery, file);
      if (checked === undefined) throw new FileDeliveryError('RESULT_ATTACHMENT_LOCAL_INTEGRITY');
      closeSync(checked);
      file.reference = { attachmentId: reply.attachmentId, stagedExpiresAt: reply.stagedExpiresAt };
      this.#persist();
      return this.#filePayload(file);
    } finally { closeSync(fd); }
  }

  async #flush(connection: Connection) {
    const now = performance.now();
    // Drain in ledger order, reserving one lane for newer results when
    // an earlier upload is slow. A connection cannot claim an entry twice.
    const pending = Object.values(this.#ledger.deliveries);
    if (connection.sending.size) pending.reverse();
    const delivery = pending.find(item => item.outbox && !item.outbox.status && !connection.sending.has(item.outbox) &&
      !this.#previews.get(item.runId!)?.fence &&
      (this.#retry.get(item.outbox)?.at ?? 0) <= now);
    if (!delivery?.outbox) return;
    const outbox = delivery.outbox;
    connection.sending.add(outbox);
    const owns = () => !delivery.revoked && this.#isReady(connection) && connection.sending.has(outbox) && delivery.outbox === outbox;
    try {
      const file = outbox.image ?? outbox.markdown;
      const payload = file ? await this.#prepareFile(connection, delivery, file, owns) : outbox.payload;
      if (!payload || !owns()) return;
      const headers: Record<string, string> | undefined = outbox.image ?
        { 'X-AIClaw-Protocol': imageProtocol, 'X-Trigger-Digest': delivery.triggerDigest! } :
        outbox.markdown ? { 'X-AIClaw-Protocol': markdownProtocol } : undefined;
      const reply = await parseJson(await this.#request('result',
        `/api/v2/plugin/runs/${encodeURIComponent(delivery.runId!)}/result`,
        { headers, body: { connectionEpoch: connection.epoch, ...payload } }), 'result');
      if (!owns()) return;
      if (reply?.runId !== delivery.runId || reply.terminal !== true ||
          reply.state !== payload.state || reply.roomId !== delivery.input.roomId ||
          reply.inReplyTo !== delivery.input.message.messageId ||
          (reply.state === 'COMPLETED' && (!opaque(reply.replyMessageId) || !version(reply.replySeq)))) {
        throw new ProtocolError('result', 'Invalid result acknowledgement');
      }
      outbox.status = 'confirmed';
      this.#persist();
    } catch (error) {
      if (!owns()) return;
      const rejectedHttp = error instanceof HttpError && [400, 403, 404, 405, 409, 410, 413, 422].includes(error.status);
      if (error instanceof FileDeliveryError || rejectedHttp || ((outbox.markdown || outbox.image) && error instanceof ProtocolError)) {
        outbox.status = 'rejected';
        if (outbox.markdown || outbox.image) {
          if (error instanceof FileDeliveryError) outbox.reason = error.message;
          else if (rejectedHttp) outbox.reason = (error.stage === 'upload' ? 'UPLOAD_HTTP_' : 'RESULT_HTTP_') + error.status;
          else outbox.reason = 'RESULT_ATTACHMENT_ACK_MISMATCH';
        }
        this.#persist();
      } else {
        this.#authError(error);
        const backoff = this.#retry.get(outbox)?.delay ?? 250;
        const retryAfter = error instanceof HttpError && error.status === 429 && /^\d+$/.test(error.retryAfter ?? '')
          ? Number(error.retryAfter) * 1000 : 0;
        this.#retry.set(outbox, { delay: Math.min(10_000, backoff * 2), at: performance.now() + Math.max(backoff, retryAfter) });
      }
    } finally { connection.sending.delete(outbox); }
  }

  readonly #activeUnits = new Set<Delivery>();
  readonly #busy = new Set<string>();
  readonly #executions = new Set<Promise<void>>();
  readonly #idle = new Map<string, ManagedExecutor>();
  readonly #units = new Set<ManagedExecutor>();

  #release(delivery: Delivery, session: SessionLock | undefined) {
    // Publication can proceed independently while reconcile still owns the slot.
    if (delivery.phase === 'recovering') return;
    delivery.phase = 'settled';
    if (session && session.slot === delivery.runId) delete session.slot;
  }

  #recordResult(delivery: Delivery, session: SessionLock | undefined, payload: Result) {
    this.#release(delivery, session);
    delivery.outbox = { payload, digest: resultDigest(payload), ...(delivery.revoked && { status: 'rejected' }) };
  }

  #settle(delivery: Delivery, session: SessionLock | undefined, payload: Result) {
    this.#recordResult(delivery, session, payload);
    this.#persist();
    this.#reportStopped(delivery);
  }

  #recordFile(delivery: Delivery, session: SessionLock, bytes: Uint8Array, mime?: ImageFile['mime']) {
    const { length: byteSize } = bytes;
    const contentSha256 = sha(bytes);
    // Older Hosts clean up unreferenced result-* uploads on startup.
    const localOnly = !mime && !this.#maxMarkdown;
    const path = join(this.root, localOnly ? `retained-${sha(JSON.stringify([delivery.input.deliveryId, delivery.runId]))}.md` :
      (mime ? imageFilename : markdownFilename)(delivery.input.deliveryId, delivery.runId!));
    try { saveBytes(path, bytes, 0o400); }
    catch {
      const error = new ProtocolError('ledger', 'Result file write failed');
      this.#fatal(error);
      throw error;
    }
    if (localOnly) {
      delivery.retainedMarkdownFile = { byteSize, contentSha256 };
      return this.#settle(delivery, session, textTooLarge);
    }
    delivery.outbox = mime ? { image: { mime, byteSize, contentSha256 }, digest: imageResultDigest(mime, byteSize, contentSha256) } :
      { markdown: { byteSize, contentSha256 }, digest: markdownResultDigest(byteSize, contentSha256) };
    this.#release(delivery, session);
    this.#persist();
  }

  async #execute(delivery: Delivery, deadline: number) {
    const { input, runId } = delivery;
    const room = sessionKey(input);
    let session = this.#ledger.sessions[room];
    if (session?.slot || this.#busy.has(room)) {
      this.#settle(delivery, undefined, { state: 'FAILED', failureCode: 'RUN_BUSY' });
      return;
    }
    this.#busy.add(room);
    let stopPending = false;
    let materials: string | undefined;
    let agentInput: Input | undefined;
    try {
      while (!this.#closed) {
        const profile = await this.#awaitProfile(delivery, deadline);
        delivery.profileVersion = profile.configVersion;
        delivery.persona = profile.persona ?? undefined;
        const settings = this.settingsForRun();
        const { origin, aiclawId } = settings.aiclawV2;
        if (origin !== this.#identity.origin || aiclawId !== this.#identity.aiclawId)
          throw Error('Instance configuration changed');
        const { address, choice } = resolveAgent(settings, session, input.resources);
        const selection = await candidate(settings, this.configPath, address, delivery.persona).catch(error => {
          if (this.#meetsFloor(profile.configVersion, input)) throw error;
        });
        if (this.#closed) return;
        if (delivery.cancelRequested || delivery.revoked) throw Error('Delivery blocked');
        if (!selection || !this.#meetsFloor(profile.configVersion, input)) continue;
        const { config, ready, source } = selection;
        if (delivery.directory && config.cwd !== delivery.directory) throw Error('Directory changed');
        if (session && (session.version !== source.pin.version ||
            (session.packageName !== undefined && session.packageName !== source.pin.package) || session.config.cwd !== config.cwd ||
            session.ready.nativeVersion !== ready.nativeVersion || session.ready.installationId !== ready.installationId))
          throw Error('Locked session unavailable');
        session ??= this.#ledger.sessions[room] = { config: { ...config, persona: undefined }, ready, version: source.pin.version,
          choice, packageName: source.pin.package, generation: input.channel?.generation ?? '1', ref: delivery.sessionRef ?? randomUUID() };
        session.slot = runId;
        this.#persist();
        if (input.message.kind === 'TEXT') agentInput = { text: input.message.body.text, images: [] };
        else {
          if (input.message.kind === 'FILE') throw Error('Unsupported file');
          if (!ready.capabilities.includes('images')) {
            if (this.#imagesEnabled) throw new ImageUnsupported();
            throw Error('Unsupported input');
          }
          if (!agentInput) {
            materials = mkdtempSync(join(this.root, 'input-'));
            const message = input.message;
            const mixed = message.kind === 'IMAGES';
            const images = [];
            const attachments = mixed ? message.body.images : [message.body];
            for (const meta of attachments) {
              images.push(await downloadImage(meta, materials, images.length, mixed,
                offset => this.#attachment(delivery, meta, offset)));
            }
            agentInput = { text: mixed ? message.body.text : '', images };
          }
        }
        if (!this.#meetsFloor(profile.configVersion, input)) continue;
        const key: RunKey = { runId: runId!, generation: session.generation, attempt: randomUUID(), executionId: randomUUID() };
        const command: Go = { type: 'go', config, source, key, ready, input: agentInput, nativeRef: session.nativeRef,
          scope: { origin, aiclawId, roomId: input.roomId, channelId: input.channel?.channelId, ref: session.ref, generation: session.generation } };
        let unit = this.#idle.get(room);
        if (unit && !unit.matches(command)) {
          this.#idle.delete(room);
          const stopped = await unit.close();
          this.#units.delete(unit);
          unit = undefined;
          if (!stopped) throw Error('Old executor stop unverified');
        }
        if (session.opened && !unit && (!session.nativeRef || !ready.capabilities.includes('resume')))
          throw Error('Locked session unavailable');
        if (this.#closed) return;
        unit ??= new ManagedExecutor();
        this.#units.add(unit);
        const locked = session;
        const available = () => {
          if (delivery.revoked || delivery.conflict || this.#closed || this.#requestAuth) throw Error('Delivery blocked');
        };
        const live = this.#previewEnabled && this.#previews.size < previewLimits.hostRuns &&
          ready.capabilities.some(cap => cap === 'textDelta' || cap === 'thinkingSummary' || cap === 'tools')
          ? { seq: 0, stopped: false, textTail: { text_delta: '', thinking_summary: '' } } : undefined;
        if (live) {
          command.preview = true;
          this.#previews.set(key.runId, live);
        }
        command.questions = this.#questionsEnabled;
        command.images = this.#imagesEnabled;
        command.social = this.#identity.managed?.social && ready.capabilities.includes('social');
        command.systemActor = input.message.senderType === 'AICLAW';
        const grouped = input.channel && (this.#identity.managed?.social || input.message.mentions.length === 1);
        const questions = new LiveQuestions(delivery, waiting => {
          delivery.phase = waiting ? 'waiting_input' : 'running';
          this.#persist();
        }, message => unit.question(key, message));
        const skipStart = () => delivery.key === key && delivery.phase === 'go_committed' &&
          !delivery.conflict && !!(delivery.revoked || delivery.cancelRequested);
        const detach = () => {
          if (this.#questions.get(key.runId) === questions) this.#questions.delete(key.runId);
          if (this.#interruptions.get(delivery) === questions) this.#interruptions.delete(delivery);
        };
        try {
          const reply = await unit.run(command, {
            skipStart,
            permit: grouped || input.message.kind === 'IMAGES' ? async stage => {
              if (grouped) await this.#permit(delivery, stage);
              if (input.message.kind === 'IMAGES') {
                const connection = this.#connection;
                for (const [i, meta] of input.message.body.images.entries()) {
                  await this.#attachment(delivery, meta);
                  if (stage === 'start') {
                    const fd = verifiedFile(command.input.images[i].path, { byteSize: meta.byteSize, contentSha256: meta.sha256 });
                    if (fd === undefined) throw Error('Local image changed');
                    closeSync(fd);
                  }
                }
                if (connection !== this.#connection || input.message.body.images.some(meta => Date.parse(meta.expiresAt) <= Date.now()))
                  throw Error('Image permission expired');
              }
            } : undefined,
            onJobCount: count => {
              if (delivery.executor && count > (delivery.executor.jobPeak ?? 0)) {
                delivery.executor.jobPeak = count;
                this.#receiptDirty = true;
              }
            },
            prepared: executor => {
              available();
              if (delivery.cancelRequested) throw Error('Cancelled');
              if (!this.#meetsFloor(profile.configVersion, input)) throw new ProfileVersionUnavailable();
              delivery.key = key;
              delivery.executor = { ...executor, attempt: key.attempt, executionId: key.executionId };
              delivery.phase = 'go_committed';
              this.#activeUnits.add(delivery);
              this.#persist();
              stopPending = true;
            },
            opened: nativeRef => {
              // A skipped open must not commit a new context or overwrite an existing binding.
              if (skipStart()) return false;
              available();
              if (revocable(delivery)) this.#interruptions.set(delivery, questions);
              if (this.#cancelEnabled || grouped || (command.questions && ready.questionMode === 'same_run'))
                this.#questions.set(key.runId, questions);
              if (input.channel && nativeRef) {
                // Retain only a fingerprint across reset. A create returning another
                // generation's context must never reach the executor's start signal.
                const owners = this.#ledger.channels!.nativeOwners;
                const id = sha(JSON.stringify([address.adapterId, address.frameworkId, nativeRef]));
                if (owners[id] && owners[id] !== locked.ref) throw Error('Native context already bound');
                owners[id] = locked.ref;
              }
              locked.nativeRef = nativeRef;
              locked.opened = true;
              delivery.phase = 'running';
              this.#persist();
              const connection = this.#connection;
              if (connection && this.#isReady(connection)) this.#heartbeat(connection, runId!, 'RUNNING');
              return true;
            },
            social: command.social ? call => this.#social(delivery, key, call) : undefined,
            question: update => { if (!delivery.revoked && !delivery.cancelRequested) questions.update(update); },
            preview: live && (update => this.#sendPreview(delivery, live, update)),
          });
          detach();
          invalidateQuestions(delivery);
          if (reply?.type === 'unsupported') {
            stopPending = false;
            throw new ImageUnsupported();
          }
          if (reply?.type !== 'ended' || reply.end.kind === 'unknown' || reply.end.evidence.ref !== endRef(key))
            throw Error('Unknown attempt');
          if (reply.idle) {
            if (!unit.matches(command)) throw Error('Unverified idle unit');
            this.#idle.set(room, unit);
            stopPending = false;
          } else if (await unit.close()) {
            stopPending = false;
          } else {
            // Only a validated completion may publish. Keep the GO guard through
            // validation so a rejected result cannot manufacture a terminal state.
            delivery.phase = 'recovering';
            if (reply.end.kind !== 'completed' || delivery.revoked || delivery.questionFailure)
              throw Error('Unverified stop');
          }
          const { end } = reply;
          if (delivery.revoked) {
            this.#settle(delivery, session, { state: 'CANCELLED' });
          } else if (delivery.questionFailure) {
            this.#settle(delivery, session, { state: 'FAILED', failureCode: delivery.questionFailure });
          } else if (end.kind === 'completed' && end.image !== undefined) {
            if (!command.images || !ready.capabilities.includes('images') || !validOutput(end.image, key.attempt) || end.text !== '') {
              if (stopPending) throw Error('Invalid image result before verified stop');
              this.#settle(delivery, session, { state: 'FAILED', failureCode: 'INVALID_IMAGE_RESULT' });
            } else this.#recordFile(delivery, session, end.image.bytes, end.image.mime);
          } else if (end.kind === 'completed') {
            const text = markdown(end.text);
            const byteSize = Buffer.byteLength(text);
            if (byteSize > inlineLimit) {
              this.#recordFile(delivery, session, Buffer.from(text));
            } else if (byteSize > this.#maxText) {
              delivery.retainedMarkdown = text;
              if (!this.#maxMarkdown) this.#settle(delivery, session, textTooLarge);
              else {
                this.#release(delivery, session);
                this.#persist();
              }
            } else this.#settle(delivery, session, { state: 'COMPLETED', result: { kind: 'TEXT', body: { text } } });
          } else if (end.kind === 'aborted') this.#settle(delivery, session, { state: 'CANCELLED' });
          else if (end.kind === 'no_reply') this.#settle(delivery, session, { state: 'NO_REPLY' });
          else this.#settle(delivery, session, { state: 'FAILED', failureCode: 'ADAPTER_FAILED' });
          // Persist first. A lost preview acknowledgement must never lose the terminal outbox.
          if (live && !delivery.conflict && !delivery.revoked) await this.#fencePreview(key.runId, live).catch(() => {});
          return;
        } catch (error) {
          if (!(error instanceof ProfileVersionUnavailable)) throw error;
        } finally {
          detach();
          invalidateQuestions(delivery);
          if (live) this.#previews.delete(key.runId);
          if (!unit.matches(command)) {
            if (this.#idle.get(room) === unit) this.#idle.delete(room);
            await unit.close();
            this.#units.delete(unit);
          }
        }
      }
    } catch (error) {
      this.#authError(error);
      if (this.#closed) return;
      if (stopPending) {
        delivery.phase = 'recovering';
        this.#persist();
      } else {
        const failureCode = error instanceof ImageUnsupported ? 'IMAGES_UNSUPPORTED' :
          error instanceof ProfileVersionUnavailable ? 'PROFILE_VERSION_UNAVAILABLE' : 'LOCAL_EXECUTION_UNAVAILABLE';
        // After start only a trusted aborted end establishes cancellation.
        const cancelled = delivery.cancelRequested && (delivery.phase === 'queued' || delivery.phase === 'go_committed');
        this.#settle(delivery, session, cancelled ? { state: 'CANCELLED' } : { state: 'FAILED', failureCode });
      }
    } finally {
      if (materials) rmSync(materials, { recursive: true, force: true });
      this.#activeUnits.delete(delivery);
      this.#busy.delete(room);
    }
  }

  async #attachment(delivery: Delivery, meta: Attachment, offset?: number) {
    const { input } = delivery;
    const strict = input.message.kind === 'IMAGES';
    const connection = this.#connection;
    if (strict && (!this.#isReady(connection) || delivery.revoked || !this.#imagesEnabled ||
        Date.parse(meta.expiresAt) <= Date.now())) throw Error('Image unavailable');
    const route = '/api/v2/plugin/deliveries/' + encodeURIComponent(input.deliveryId) +
      '/attachments/' + encodeURIComponent(meta.attachmentId) + '/content';
    const response = await this.#request('attachment', route, {
      range: offset ? 'bytes=' + offset + '-' : undefined, head: offset === undefined,
      timeout: strict && offset !== undefined ? 65_000 : 8_000,
      headers: strict ? { 'X-AIClaw-Images': imageProtocol, 'X-Connection-Epoch': connection!.epoch!,
        'X-Run-Id': delivery.runId!, 'X-Trigger-Digest': delivery.triggerDigest! } : undefined,
    });
    if (strict && (!this.#isReady(connection) || delivery.revoked || Date.parse(meta.expiresAt) <= Date.now() ||
        response.headers.get('x-image-state') !== 'READY' ||
        response.headers.get('x-content-sha256') !== meta.sha256 || response.headers.get('content-type') !== meta.contentType ||
        (offset === undefined && (response.status !== 200 || response.headers.get('content-length') !== String(meta.byteSize))))) {
      await response.body?.cancel();
      throw Error('Image unavailable');
    }
    return response;
  }
}
