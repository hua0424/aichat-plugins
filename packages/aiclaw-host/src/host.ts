import WebSocket from 'ws';
import { randomUUID } from 'node:crypto';
import { readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Address, Input, RunKey } from '@aiclaw/host-adapter-sdk';
import { candidate, readConfig, type SessionLock, type Settings } from './config.js';
import { managed, type ExecutorIdentity } from './managed.js';
import { frame, inlineLimit, markdown, opaque, resultDigest, sha, trigger, utc, version, type Result, type Trigger } from './protocol.js';
import { save } from './storage.js';

type Phase = 'queued' | 'go_committed' | 'running' | 'recovering' | 'settled';
interface Delivery {
  input: Trigger;
  copies: number;
  conflict?: boolean;
  runId?: string;
  phase?: Phase;
  key?: RunKey;
  executor?: ExecutorIdentity;
  profileVersion?: string;
  persona?: string;
  outbox?: { payload: Result; digest: string; status?: 'confirmed' | 'rejected' };
  retainedMarkdown?: string;
}
interface Ledger {
  deliveries: Record<string, Delivery>;
  sessions: Record<string, SessionLock>;
  profileFloor?: string;
}
interface Profile { aiclawId: string; configVersion: string; persona?: string | null }
interface Connection { ws: WebSocket; epoch?: string; retry?: number; stop?: boolean; authFailed?: boolean }
class ProtocolError extends Error {}
class HttpError extends Error {
  constructor(readonly status: number) { super(`HTTP ${status}`); }
}
const keyOf = (id: string) => '#' + id;

async function parseJson(response: Response) {
  if (!response.body) throw new ProtocolError('Missing JSON response');
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > 1024 * 1024) throw new ProtocolError('Response too large');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks, bytes).toString('utf8')); }
  catch { throw new ProtocolError('Malformed JSON response'); }
}

export class Host {
  readonly #identity: Settings['aiclawV2'];
  readonly #ledger: Ledger;
  readonly #file: string;
  #profile?: Profile;
  #profileRead?: Promise<void>;
  #token?: string;
  #expires = 0;
  #connection?: Connection;
  #closed = false;
  #acks = new Map<string, { delivery: Delivery; expires: number; retries: number }>();
  #sending = false;
  #requestAuth = false;
  #profileFloor = 0n;
  #maxText = inlineLimit;

  constructor(readonly configPath: string, readonly root: string, readonly selector?: string) {
    this.#identity = readConfig(configPath, selector).aiclawV2;
    this.#file = join(root, 'ledger.json');
    let ledger: Ledger;
    try { ledger = JSON.parse(readFileSync(this.#file, 'utf8')); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      ledger = { deliveries: {}, sessions: {} };
    }
    this.#ledger = ledger;
    this.#profileFloor = BigInt(ledger.profileFloor ?? '0');
    for (const delivery of Object.values(ledger.deliveries)) {
      const session = ledger.sessions[keyOf(delivery.input.roomId)];
      if (delivery.phase === 'go_committed' || delivery.phase === 'running') delivery.phase = 'recovering';
      if (delivery.phase === 'queued') {
        delivery.phase = 'recovering';
        if (session && session.slot === delivery.runId) delete session.slot;
      }
    }
    // Each restarted Host gets a private directory for new runs. Existing paths
    // are left alone because a previous attempt may still be working.
    mkdirSync(root, { recursive: true, mode: 0o700 });
    this.#persist();
  }

  #persist() {
    try { save(this.#file, this.#ledger); }
    catch (error) { this.stop(); throw error; }
  }
  #findRun(runId: string) { return Object.values(this.#ledger.deliveries).find(item => item.runId === runId); }
  #send(connection: Connection, type: string, payload: object, requestId?: string) {
    if (this.#connection === connection && connection.ws.readyState === WebSocket.OPEN)
      connection.ws.send(frame(type, payload, requestId));
  }

  async #request(path: string, body?: object, authenticated = true, range?: string) {
    const headers = new Headers();
    if (authenticated) headers.set('Authorization', `Bearer ${this.#token}`);
    if (body) headers.set('Content-Type', 'application/json');
    if (range) headers.set('Range', range);
    const response = await fetch(this.#identity.origin + path, {
      method: body ? 'POST' : 'GET', headers, body: body && JSON.stringify(body),
      redirect: 'error', signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new HttpError(response.status);
    }
    return response;
  }

  async #refreshProfile() {
    this.#profileRead ??= (async () => {
      const profile: Profile = await parseJson(await this.#request('/api/v2/plugin/profile'));
      if (profile.aiclawId !== this.#identity.aiclawId || !version(profile.configVersion) ||
          (profile.persona != null && (typeof profile.persona !== 'string' || profile.persona.length > 65536)))
        throw new ProtocolError('Invalid profile');
      const revision = BigInt(profile.configVersion);
      if (this.#profile && revision === BigInt(this.#profile.configVersion) &&
          (this.#profile.persona ?? '') !== (profile.persona ?? '')) throw new ProtocolError('Profile version changed in place');
      if (!this.#profile || revision > BigInt(this.#profile.configVersion)) this.#profile = profile;
      this.#setFloor(profile.configVersion);
    })().finally(() => { this.#profileRead = undefined; });
    return this.#profileRead;
  }

  #setFloor(revision: string) {
    if (BigInt(revision) <= this.#profileFloor) return;
    this.#profileFloor = BigInt(revision);
    this.#ledger.profileFloor = revision;
    this.#persist();
  }

  async #connect() {
    if (!this.#token || Date.now() >= this.#expires) {
      const { aiclawId, instanceSecret } = this.#identity;
      const reply = await parseJson(await this.#request('/api/v2/plugin/session', { aiclawId, instanceSecret }, false));
      if (reply.aiclawId !== aiclawId || !opaque(reply.accessToken) || !utc(reply.expiresAt) ||
          !Number.isSafeInteger(reply.capabilities?.maxTextBytes) || reply.capabilities.maxTextBytes < 1)
        throw new ProtocolError('Invalid plugin login');
      this.#token = reply.accessToken;
      this.#expires = Date.parse(reply.expiresAt);
      this.#maxText = Math.min(inlineLimit, reply.capabilities.maxTextBytes);
    }
    await this.#refreshProfile();
    const ticket = await parseJson(await this.#request('/api/v2/realtime/tickets', { channel: 'plugin' }));
    if (!opaque(ticket.ticket) || !utc(ticket.expiresAt) || Date.parse(ticket.expiresAt) <= Date.now())
      throw new ProtocolError('Invalid WS ticket');
    const url = new URL('/ws/plugin', this.#identity.origin);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(url, { maxPayload: 1024 * 1024, handshakeTimeout: 5000 });
    const connection: Connection = { ws };
    this.#connection = connection;
    const timer = setTimeout(() => { if (!connection.epoch) ws.terminate(); }, 5000);
    ws.on('open', () => this.#send(connection, 'ws.auth', { ticket: ticket.ticket }));
    ws.on('error', () => {});
    ws.on('message', (raw, binary) => {
      if (binary || this.#connection !== connection || connection.stop || connection.authFailed) return;
      try { this.#handle(connection, JSON.parse(raw.toString())); }
      catch { connection.stop = true; ws.terminate(); }
    });
    await new Promise<void>(resolve => ws.once('close', () => resolve()));
    clearTimeout(timer);
    this.#connection = undefined;
    this.#acks.clear();
    return connection;
  }

  async run() {
    let reconnects = 0;
    let authFailures = 0;
    let relogin = false;
    const repeats = setInterval(() => this.#tick(), 250);
    try {
      while (!this.#closed) {
        try {
          const state = await this.#connect();
          if (state.stop) { this.#closed = true; break; }
          if (state.epoch) { reconnects = 0; authFailures = 0; relogin = false; }
          if (state.authFailed && ++authFailures > 2) break;
          if (this.#requestAuth) { this.#requestAuth = false; throw new HttpError(401); }
          await delay(state.retry ?? Math.min(10000, 100 * 2 ** Math.min(reconnects++, 7)) + Math.random() * 100);
        } catch (error) {
          if (error instanceof ProtocolError) break;
          if (error instanceof HttpError && error.status === 401) {
            if (relogin || ++authFailures > 2) break;
            relogin = true;
            this.#token = undefined;
          } else {
            await delay(Math.min(10000, 200 * 2 ** Math.min(reconnects++, 6)));
          }
        }
      }
    } finally {
      this.#closed = true;
      clearInterval(repeats);
      this.#token = undefined;
    }
  }

  stop() { this.#closed = true; this.#connection?.ws.terminate(); }

  #receiptRequest(connection: Connection, delivery: Delivery, receiptOnly: boolean, retries = 0) {
    if (this.#acks.size >= 1024) return;
    const id = randomUUID();
    this.#acks.set(id, { delivery, expires: Date.now() + 800 * (retries + 1), retries });
    const { deliveryId, connectionEpoch } = delivery.input;
    this.#send(connection, receiptOnly ? 'aiclaw.receipt.query' : 'aiclaw.received',
      receiptOnly ? { deliveryId } : { deliveryId, connectionEpoch }, id);
  }

  #lastPing = 0;
  #lastHeartbeat = 0;
  #lastPong = 0;
  #tick() {
    const connection = this.#connection;
    if (!connection?.epoch || connection.stop || connection.ws.readyState !== WebSocket.OPEN) return;
    const now = Date.now();
    if (now - this.#lastPong > 55_000) { connection.ws.terminate(); return; }
    if (now - this.#lastPing >= 25000) { this.#lastPing = now; this.#send(connection, 'ws.ping', {}); }
    for (const [id, entry] of this.#acks) {
      if (entry.expires > now) continue;
      this.#acks.delete(id);
      if (!entry.delivery.runId && !entry.delivery.conflict && entry.retries < 3)
        this.#receiptRequest(connection, entry.delivery, true, entry.retries + 1);
    }
    if (now - this.#lastHeartbeat >= 60_000) {
      this.#lastHeartbeat = now;
      for (const {runId, phase} of Object.values(this.#ledger.deliveries)) {
        if (phase !== 'queued' && phase !== 'go_committed' && phase !== 'running') continue;
        this.#send(connection, 'run.heartbeat', { runId, connectionEpoch: connection.epoch,
          state: phase === 'running' ? 'RUNNING' : 'QUEUED', at: new Date(now).toISOString() });
      }
    }
    if (!this.#sending) void this.#flush(connection);
  }

  #handle(connection: Connection, incoming: { v: unknown; type: string; payload: Record<string, unknown>; requestId?: string }) {
    if (incoming?.v !== 2 || !incoming.payload || typeof incoming.payload !== 'object') return;
    const { type, payload, requestId } = incoming;
    if (type === 'ws.reconnect' || type === 'ws.error') {
      if (payload.reason === 'SERVER_DRAINING' && typeof payload.retryAfterMs === 'number')
        connection.retry = Math.max(0, payload.retryAfterMs);
      else if (payload.code === 'WS_AUTH_FAILED') connection.authFailed = true;
      else if (type === 'ws.reconnect' || payload.fatal) connection.stop = true;
      else return;
      connection.ws.close();
      return;
    }
    if (!connection.epoch) {
      if (type !== 'ws.ready' || payload.actorId !== this.#identity.aiclawId ||
          payload.actorType !== 'AICLAW' || !opaque(payload.connectionEpoch)) {
        connection.stop = true;
        connection.ws.terminate();
        return;
      }
      connection.epoch = payload.connectionEpoch;
      this.#lastPong = this.#lastPing = Date.now();
      for (const entry of Object.values(this.#ledger.deliveries)) {
        if (!entry.runId && !entry.conflict) this.#receiptRequest(connection, entry, true);
      }
      return;
    }
    if (type === 'ws.pong') this.#lastPong = Date.now();
    if (type === 'aiclaw.trigger') {
      const input = trigger(payload);
      if (!input || input.targetAiclawId !== this.#identity.aiclawId || input.connectionEpoch !== connection.epoch) return;
      const key = keyOf(input.deliveryId);
      const original = this.#ledger.deliveries[key];
      if (original) {
        original.copies++;
        if (JSON.stringify(original.input) !== JSON.stringify(input)) original.conflict = true;
        this.#persist();
        if (!original.runId && !original.conflict &&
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
      const pending = this.#acks.get(requestId);
      if (!pending || pending.delivery.input.deliveryId !== payload.deliveryId) return;
      this.#acks.delete(requestId);
      const { delivery } = pending;
      if (delivery.conflict || delivery.runId || payload.state !== 'RECEIVED' ||
          !opaque(payload.runId) || this.#findRun(payload.runId)) return;
      delivery.runId = payload.runId;
      delivery.phase = 'queued';
      this.#persist();
      void this.#execute(delivery);
    }
    if (type === 'aiclaw.config.updated' && payload.aiclawId === this.#identity.aiclawId && version(payload.configVersion)) {
      this.#setFloor(payload.configVersion);
      void this.#refreshProfile().catch(error => this.#authError(error));
    }
    if (type === 'run.query' && opaque(requestId) && opaque(payload.runId)) {
      const delivery = this.#findRun(payload.runId);
      const terminal = delivery?.outbox?.payload;
      this.#send(connection, 'run.snapshot', terminal ? { runId: payload.runId, ...terminal, terminal: true } : {
        runId: payload.runId, state: delivery?.phase === 'queued' || delivery?.phase === 'go_committed' ? 'QUEUED' :
          delivery?.phase === 'running' ? 'RUNNING' : 'UNKNOWN_AFTER_RESTART', terminal: false,
      }, requestId);
    }
    if ((type === 'history.sessions.query' || type === 'history.records.query') && opaque(requestId)) {
      this.#history(connection, type, payload, requestId);
    }
  }

  #history(connection: Connection, type: string, payload: Record<string, unknown>, requestId: string) {
    const sessions = Object.values(this.#ledger.sessions);
    const session = sessions.find(item => item.ref === payload.sessionRef);
    const records = type === 'history.records.query';
    const items = records ? Object.values(this.#ledger.deliveries)
      .filter(delivery => session && this.#ledger.sessions[keyOf(delivery.input.roomId)] === session && delivery.runId)
      .map(delivery => ({ runId: delivery.runId, state: delivery.outbox?.payload.state ?? delivery.phase }))
      : sessions.map(item => ({ sessionRef: item.ref, frameworkId: item.config.address.frameworkId }));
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
    if (error instanceof HttpError && error.status === 401) {
      this.#requestAuth = true;
      this.#connection?.ws.terminate();
    }
  }

  #retryDelay = 250;
  async #flush(connection: Connection) {
    const delivery = Object.values(this.#ledger.deliveries).find(item => item.outbox && !item.outbox.status);
    if (!delivery?.outbox) return;
    const outbox = delivery.outbox;
    this.#sending = true;
    try {
      const reply = await parseJson(await this.#request(`/api/v2/plugin/runs/${encodeURIComponent(delivery.runId!)}/result`,
        { connectionEpoch: connection.epoch, ...outbox.payload }));
      if (this.#connection === connection && reply.runId === delivery.runId && reply.terminal === true &&
          reply.state === outbox.payload.state && reply.roomId === delivery.input.roomId &&
          reply.inReplyTo === delivery.input.message.messageId &&
          (reply.state !== 'COMPLETED' || (opaque(reply.replyMessageId) && version(reply.replySeq)))) {
        outbox.status = 'confirmed';
        this.#retryDelay = 250;
        this.#persist();
      }
    } catch (error) {
      this.#authError(error);
      if (this.#connection === connection && error instanceof HttpError &&
          [400, 403, 404, 409, 410, 422].includes(error.status)) {
        outbox.status = 'rejected';
        this.#persist();
      } else {
        await delay(this.#retryDelay);
        this.#retryDelay = Math.min(10_000, this.#retryDelay * 2);
      }
    } finally { this.#sending = false; }
  }

  #busy = new Set<string>();
  #settle(delivery: Delivery, session: SessionLock | undefined, payload: Result) {
    delivery.phase = 'settled';
    delivery.outbox = { payload, digest: resultDigest(payload) };
    if (session && session.slot === delivery.runId) delete session.slot;
    this.#persist();
  }

  async #execute(delivery: Delivery) {
    const { input, runId } = delivery;
    const room = keyOf(input.roomId);
    let session = this.#ledger.sessions[room];
    if (session?.slot || this.#busy.has(room)) {
      this.#settle(delivery, undefined, { state: 'FAILED', failureCode: 'RUN_BUSY' });
      return;
    }
    this.#busy.add(room);
    let started = false;
    let materials: string | undefined;
    try {
      let profile = this.#profile;
      for (let retry = 0; retry < 4; retry++) {
        const floor = BigInt(input.configVersion) > this.#profileFloor ? BigInt(input.configVersion) : this.#profileFloor;
        if (profile && BigInt(profile.configVersion) >= floor) break;
        profile = undefined;
        await this.#refreshProfile();
        profile = this.#profile;
        if (!profile || BigInt(profile.configVersion) < floor) { profile = undefined; await delay(100); }
      }
      if (!profile) throw Error('Profile below trigger floor');
      delivery.profileVersion = profile.configVersion;
      delivery.persona = profile.persona ?? undefined;
      const settings = readConfig(this.configPath, this.selector);
      const { agent } = settings.aiclawV2;
      const explicit = agent.adapterId !== undefined;
      const address: Address | undefined = session?.config.address ?? (explicit
        ? { adapterId: agent.adapterId!, frameworkId: agent.frameworkId }
        : Object.hasOwn(settings.agentDefaults ?? {}, agent.frameworkId) ? settings.agentDefaults?.[agent.frameworkId] : undefined);
      if (!address || (!session && address.frameworkId !== agent.frameworkId)) throw Error('Adapter selection required');
      if (session) settings.aiclawV2.agent = { ...session.config, ...address };
      const { config, ready, source } = await candidate(settings, this.configPath, address, delivery.persona);
      if (session && (session.version !== source.pin.version || session.config.cwd !== config.cwd ||
          session.ready.nativeVersion !== ready.nativeVersion || session.ready.installationId !== ready.installationId ||
          (session.opened && (!session.nativeRef || !ready.capabilities.includes('resume')))))
        throw Error('Locked session unavailable');
      session ??= this.#ledger.sessions[room] = { config: { ...config, persona: undefined }, ready, version: source.pin.version,
        generation: '1', ref: randomUUID() };
      session.slot = runId;
      this.#persist();
      let agentInput: Input;
      if (input.message.kind === 'TEXT') agentInput = { text: input.message.body.text, images: [] };
      else {
        if (input.message.kind !== 'IMAGE' || !ready.capabilities.includes('images'))
          throw Error('Unsupported input');
        materials = mkdtempSync(join(this.root, 'input-'));
        agentInput = await this.#attachment(input, materials);
      }
      const key: RunKey = { runId: runId!, generation: session.generation, attempt: randomUUID(), executionId: randomUUID() };
      const locked = session;
      const reply = await managed({ type: 'go', config, source, key, ready, input: agentInput,
        nativeRef: session.nativeRef }, 120_000, {
        prepared: executor => {
          if (delivery.conflict || this.#closed || this.#connection?.stop || this.#requestAuth ||
              BigInt(delivery.profileVersion!) < this.#profileFloor) throw Error('Delivery blocked');
          delivery.key = key;
          delivery.executor = executor;
          this.#persist();
          delivery.phase = 'go_committed';
          this.#persist();
          started = true;
        },
        opened: nativeRef => {
          if (delivery.conflict || this.#closed || this.#connection?.stop || this.#requestAuth)
            throw Error('Delivery blocked');
          locked.nativeRef = nativeRef;
          locked.opened = true;
          delivery.phase = 'running';
          this.#persist();
          const connection = this.#connection;
          if (connection?.epoch) this.#send(connection, 'run.heartbeat', {
            runId, connectionEpoch: connection.epoch, state: 'RUNNING', at: new Date().toISOString(),
          });
        },
      });
      if (reply?.type !== 'ended' || reply.end?.kind === 'unknown' ||
          reply.end?.evidence?.ref !== JSON.stringify([key.executionId, key.attempt])) throw Error('Unknown attempt');
      started = false;
      const { end } = reply;
      if (end.kind === 'completed') {
        const text = markdown(end.text);
        if (Buffer.byteLength(text) > this.#maxText) {
          delivery.retainedMarkdown = text;
          delivery.phase = 'settled';
          delete session.slot;
          this.#persist();
          return;
        }
        this.#settle(delivery, session, { state: 'COMPLETED', result: { kind: 'TEXT', body: { text } } });
      } else if (end.kind === 'aborted') this.#settle(delivery, session, { state: 'CANCELLED' });
      else if (end.kind === 'no_reply') this.#settle(delivery, session, { state: 'NO_REPLY' });
      else this.#settle(delivery, session, { state: 'FAILED', failureCode: 'ADAPTER_FAILED' });
    } catch (error) {
      this.#authError(error);
      if (this.#closed) return;
      if (started || !delivery.profileVersion) {
        delivery.phase = 'recovering';
        this.#persist();
      } else {
        this.#settle(delivery, session, { state: 'FAILED', failureCode: 'LOCAL_EXECUTION_UNAVAILABLE' });
      }
    } finally {
      if (materials && !started) rmSync(materials, { recursive: true, force: true });
      this.#busy.delete(room);
    }
  }

  async #attachment(input: Trigger, root: string): Promise<Input> {
    if (input.message.kind !== 'IMAGE') throw Error('Unsupported input');
    const meta = input.message.body;
    if (meta.contentType !== 'image/png' && meta.contentType !== 'image/jpeg') throw Error('Unsupported media');
    const route = `/api/v2/plugin/deliveries/${encodeURIComponent(input.deliveryId)}/attachments/${encodeURIComponent(meta.attachmentId)}/content`;
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (let attempt = 0; attempt < 3 && total < meta.byteSize; attempt++) {
      const offset = total;
      const response = await this.#request(route, undefined, true, offset ? `bytes=${offset}-` : undefined);
      const expectedRange = offset ? `bytes ${offset}-${meta.byteSize - 1}/${meta.byteSize}` : null;
      if (response.status !== (offset ? 206 : 200) || response.headers.get('content-type') !== meta.contentType ||
          response.headers.get('content-range') !== expectedRange ||
          Number(response.headers.get('content-length')) !== meta.byteSize - offset || !response.body) {
        await response.body?.cancel();
        throw Error('Attachment metadata mismatch');
      }
      try {
        for await (const chunk of response.body) {
          total += chunk.byteLength;
          if (total > meta.byteSize) throw new ProtocolError('Attachment too long');
          chunks.push(chunk);
        }
      } catch (error) {
        if (error instanceof ProtocolError || total >= meta.byteSize || attempt === 2) throw error;
      }
    }
    const bytes = Buffer.concat(chunks, total);
    const signature = meta.contentType === 'image/png' ? '89504e470d0a1a0a' : 'ffd8ff';
    if (total !== meta.byteSize || sha(bytes) !== meta.sha256 || !bytes.toString('hex', 0, signature.length / 2).startsWith(signature))
      throw Error('Attachment integrity mismatch');
    const path = join(root, meta.contentType === 'image/png' ? 'input.png' : 'input.jpg');
    writeFileSync(path, bytes, { mode: 0o400, flag: 'wx' });
    return { text: '', images: [{ path, mime: meta.contentType }] };
  }
}
