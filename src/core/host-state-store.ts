import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  HistorySessionItem,
  HistoryTurnItem,
  StoredRunResult,
} from '../ports/host-server-port.js';
import { sanitizeFailureCode, sanitizeFailureSummary } from './text-limits.js';
import { truncatePrefixUtf8 } from './full-text.js';

export interface BotSessionRecord {
  botId: string;
  roomKey: string;
  contextGeneration: string;
  memberEpoch: number;
  frameworkId: string;
  nativeSessionId: string;
  cwd: string;
  lastModelId: string | null;
  lastReasoningEffort: string | null;
  lastAbsorbedSeq: number;
  updatedAt: string;
}

export interface UpsertBotSessionInput {
  botId: string;
  roomKey: string;
  contextGeneration: string;
  memberEpoch?: number;
  frameworkId: string;
  nativeSessionId: string;
  cwd: string;
  lastModelId: string | null;
  lastReasoningEffort: string | null;
  /**
   * Optional watermark to advance monotonically (MAX(existing, value)).
   * Omit on failed runs so existing last_absorbed_seq is preserved (or 0 on insert).
   */
  lastAbsorbedSeq?: number;
  updatedAt?: string;
}

export type DeliveryLifecycleState =
  | 'RECEIVED_PENDING_RUN'
  | 'EXPIRED'
  | 'NOT_FOUND'
  | 'QUEUED'
  | 'RUNNING'
  | 'COMPLETED'
  | 'FAILED'
  | 'NO_REPLY'
  | 'CANCELLED'
  | 'UNKNOWN_AFTER_RESTART';

export interface DeliveryRunRecord {
  deliveryId: string;
  runId: string | null;
  botId: string;
  roomId: string;
  roomKey: string;
  contextGeneration: string;
  messageId: string;
  triggerUserId: string;
  frameworkId: string | null;
  modelId: string | null;
  reasoningEffort: string | null;
  promptText: string;
  state: DeliveryLifecycleState;
  resultState: string | null;
  resultText: string | null;
  failureCode: string | null;
  failureSummary: string | null;
  outboxPending: boolean;
  retryCount: number;
  nextRetryAt: number | null;
  createdAt: string;
  finishedAt: string | null;
}

export interface NewDeliveryInput {
  deliveryId: string;
  botId: string;
  roomId: string;
  roomKey: string;
  contextGeneration: string;
  messageId: string;
  triggerUserId: string;
  frameworkId: string | null;
  modelId: string | null;
  reasoningEffort: string | null;
  promptText: string;
  createdAt?: string;
}

export interface HistoryPage<T> {
  items: T[];
  nextCursor: string | null;
}

interface RawSessionRow {
  bot_id: string;
  room_key: string;
  context_generation: string;
  member_epoch: number;
  framework_id: string;
  native_session_id: string;
  cwd: string;
  last_model_id: string | null;
  last_reasoning_effort: string | null;
  last_absorbed_seq: number;
  updated_at: string;
}

interface RawDeliveryRow {
  delivery_id: string;
  run_id: string | null;
  bot_id: string;
  room_id: string;
  room_key: string;
  context_generation: string;
  message_id: string;
  trigger_user_id: string;
  framework_id: string | null;
  model_id: string | null;
  reasoning_effort: string | null;
  prompt_text: string;
  state: DeliveryLifecycleState;
  result_state: string | null;
  result_text: string | null;
  failure_code: string | null;
  failure_summary: string | null;
  outbox_pending: number;
  retry_count: number;
  next_retry_at: number | null;
  created_at: string;
  finished_at: string | null;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS host_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS bot_sessions (
  bot_id TEXT NOT NULL,
  room_key TEXT NOT NULL,
  context_generation TEXT NOT NULL,
  member_epoch INTEGER NOT NULL DEFAULT 0,
  framework_id TEXT NOT NULL,
  native_session_id TEXT NOT NULL,
  cwd TEXT NOT NULL,
  last_model_id TEXT,
  last_reasoning_effort TEXT,
  last_absorbed_seq INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (bot_id, room_key, context_generation, member_epoch)
);

CREATE TABLE IF NOT EXISTS deliveries_and_runs (
  delivery_id TEXT PRIMARY KEY,
  run_id TEXT UNIQUE,
  bot_id TEXT NOT NULL,
  room_id TEXT NOT NULL,
  room_key TEXT NOT NULL,
  context_generation TEXT NOT NULL,
  message_id TEXT NOT NULL,
  trigger_user_id TEXT NOT NULL,
  framework_id TEXT,
  model_id TEXT,
  reasoning_effort TEXT,
  prompt_text TEXT NOT NULL,
  state TEXT NOT NULL,
  result_state TEXT,
  result_text TEXT,
  failure_code TEXT,
  failure_summary TEXT,
  outbox_pending INTEGER NOT NULL DEFAULT 0,
  retry_count INTEGER NOT NULL DEFAULT 0,
  next_retry_at INTEGER,
  created_at TEXT NOT NULL,
  finished_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_deliveries_bot_room_created
  ON deliveries_and_runs (bot_id, room_key, created_at DESC, delivery_id DESC);

CREATE INDEX IF NOT EXISTS idx_deliveries_bot_created
  ON deliveries_and_runs (bot_id, created_at DESC, delivery_id DESC);

DROP INDEX IF EXISTS idx_deliveries_outbox;
CREATE INDEX IF NOT EXISTS idx_deliveries_outbox_pending
  ON deliveries_and_runs (next_retry_at, created_at)
  WHERE outbox_pending = 1 AND run_id IS NOT NULL;
`;

function normalizeNonNegativeInt(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    return 0;
  }
  return value;
}

function mapSession(row: RawSessionRow): BotSessionRecord {
  return {
    botId: row.bot_id,
    roomKey: row.room_key,
    contextGeneration: String(row.context_generation),
    memberEpoch: Number(row.member_epoch ?? 0),
    frameworkId: row.framework_id,
    nativeSessionId: row.native_session_id,
    cwd: row.cwd,
    lastModelId: row.last_model_id,
    lastReasoningEffort: row.last_reasoning_effort,
    lastAbsorbedSeq: Number(row.last_absorbed_seq ?? 0),
    updatedAt: row.updated_at,
  };
}

function mapHistorySession(row: RawSessionRow): HistorySessionItem {
  return {
    botId: row.bot_id,
    roomKey: row.room_key,
    contextGeneration: String(row.context_generation),
    frameworkId: row.framework_id,
    nativeSessionId: row.native_session_id,
    cwd: row.cwd,
    lastModelId: row.last_model_id,
    lastReasoningEffort: row.last_reasoning_effort,
    updatedAt: row.updated_at,
  };
}

function mapDelivery(row: RawDeliveryRow): DeliveryRunRecord {
  return {
    deliveryId: row.delivery_id,
    runId: row.run_id,
    botId: row.bot_id,
    roomId: row.room_id,
    roomKey: row.room_key,
    contextGeneration: String(row.context_generation),
    messageId: row.message_id,
    triggerUserId: row.trigger_user_id,
    frameworkId: row.framework_id,
    modelId: row.model_id,
    reasoningEffort: row.reasoning_effort,
    promptText: row.prompt_text,
    state: row.state,
    resultState: row.result_state,
    resultText: row.result_text,
    failureCode: row.failure_code,
    failureSummary: row.failure_summary,
    outboxPending: row.outbox_pending === 1,
    retryCount: row.retry_count,
    nextRetryAt: row.next_retry_at,
    createdAt: row.created_at,
    finishedAt: row.finished_at,
  };
}

function clampLimit(limit: number | undefined): number {
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1) {
    return 30;
  }
  return Math.min(limit, 100);
}

function parseOffsetCursor(cursor: string | undefined): number {
  if (!cursor || !/^\d+$/.test(cursor)) {
    return 0;
  }
  return Number.parseInt(cursor, 10);
}

function prepareStatements(db: DatabaseSync) {
  // SQLite counts characters. Keep one extra character so JS detects even
  // an all-ASCII 8193-byte reply before applying the 8192-byte preview limit.
  const turns = `SELECT delivery_id AS deliveryId, run_id AS runId, bot_id AS botId,
      room_id AS roomId, room_key AS roomKey, context_generation AS contextGeneration,
      message_id AS messageId, trigger_user_id AS triggerUserId, framework_id AS frameworkId,
      model_id AS modelId, reasoning_effort AS reasoningEffort, prompt_text AS promptText,
      state, result_state AS resultState, substr(result_text, 1, 8193) AS resultText,
      failure_code AS failureCode, failure_summary AS failureSummary,
      created_at AS createdAt, finished_at AS finishedAt
    FROM deliveries_and_runs WHERE bot_id = ?`;
  const page = 'ORDER BY created_at DESC, delivery_id DESC LIMIT ? OFFSET ?';
  return {
    botTurns: db.prepare(`${turns} ${page}`),
    roomTurns: db.prepare(`${turns} AND room_key = ? ${page}`),
    getMeta: db.prepare('SELECT value FROM host_meta WHERE key = ?'),
    setMeta: db.prepare(
      `INSERT INTO host_meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ),
    getSession: db.prepare(
      `SELECT bot_id, room_key, context_generation, member_epoch, framework_id, native_session_id,
              cwd, last_model_id, last_reasoning_effort, last_absorbed_seq, updated_at
         FROM bot_sessions
        WHERE bot_id = ? AND room_key = ? AND context_generation = ? AND member_epoch = ?`,
    ),
    saveSession: db.prepare(
      `INSERT INTO bot_sessions (
         bot_id, room_key, context_generation, member_epoch, framework_id, native_session_id,
         cwd, last_model_id, last_reasoning_effort, last_absorbed_seq, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
       ON CONFLICT(bot_id, room_key, context_generation, member_epoch) DO UPDATE SET
         framework_id = excluded.framework_id,
         native_session_id = excluded.native_session_id,
         cwd = excluded.cwd,
         last_model_id = excluded.last_model_id,
         last_reasoning_effort = excluded.last_reasoning_effort,
         last_absorbed_seq = CASE WHEN bot_sessions.cwd = excluded.cwd
           THEN bot_sessions.last_absorbed_seq ELSE 0 END,
         updated_at = excluded.updated_at`,
    ),
    saveWatermark: db.prepare(
      `INSERT INTO bot_sessions (
         bot_id, room_key, context_generation, member_epoch, framework_id, native_session_id,
         cwd, last_model_id, last_reasoning_effort, last_absorbed_seq, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(bot_id, room_key, context_generation, member_epoch) DO UPDATE SET
         framework_id = excluded.framework_id,
         native_session_id = excluded.native_session_id,
         cwd = excluded.cwd,
         last_model_id = excluded.last_model_id,
         last_reasoning_effort = excluded.last_reasoning_effort,
         last_absorbed_seq = CASE WHEN bot_sessions.cwd = excluded.cwd
           THEN MAX(bot_sessions.last_absorbed_seq, excluded.last_absorbed_seq)
           ELSE excluded.last_absorbed_seq END,
         updated_at = excluded.updated_at`,
    ),
    getDelivery: db.prepare('SELECT * FROM deliveries_and_runs WHERE delivery_id = ?'),
    getByRun: db.prepare('SELECT * FROM deliveries_and_runs WHERE run_id = ?'),
    insertDelivery: db.prepare(
      `INSERT INTO deliveries_and_runs (
         delivery_id, run_id, bot_id, room_id, room_key, context_generation,
         message_id, trigger_user_id, framework_id, model_id, reasoning_effort,
         prompt_text, state, outbox_pending, retry_count, created_at
       ) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'RECEIVED_PENDING_RUN', 0, 0, ?)`,
    ),
    bindRun: db.prepare(
      `UPDATE deliveries_and_runs
          SET run_id = ?, state = 'QUEUED'
        WHERE delivery_id = ? AND run_id IS NULL`,
    ),
    dropDelivery: db.prepare(
      `UPDATE deliveries_and_runs
          SET state = ?, finished_at = ?
        WHERE delivery_id = ? AND run_id IS NULL`,
    ),
    markRunning: db.prepare(
      `UPDATE deliveries_and_runs
          SET state = 'RUNNING'
        WHERE run_id = ? AND state = 'QUEUED'`,
    ),
    recordResult: db.prepare(
      `UPDATE deliveries_and_runs
          SET state = ?,
              result_state = ?,
              result_text = ?,
              failure_code = ?,
              failure_summary = ?,
              outbox_pending = ?,
              retry_count = 0,
              next_retry_at = NULL,
              finished_at = ?
        WHERE run_id = ?`,
    ),
    markDelivered: db.prepare(
      `UPDATE deliveries_and_runs
          SET outbox_pending = 0, next_retry_at = NULL
        WHERE run_id = ?`,
    ),
    scheduleRetry: db.prepare(
      `UPDATE deliveries_and_runs
          SET retry_count = ?, next_retry_at = ?
        WHERE run_id = ? AND outbox_pending = 1`,
    ),
    resetRetry: db.prepare(
      `UPDATE deliveries_and_runs
          SET retry_count = 0, next_retry_at = NULL
        WHERE outbox_pending = 1`,
    ),
    nextRetry: db.prepare(
      `SELECT COALESCE(next_retry_at, 0) AS due
         FROM deliveries_and_runs
        WHERE outbox_pending = 1 AND run_id IS NOT NULL
        ORDER BY next_retry_at, created_at LIMIT 1`,
    ),
    pending: db.prepare(
      `SELECT run_id
         FROM deliveries_and_runs
        WHERE outbox_pending = 1
          AND run_id IS NOT NULL
          AND (next_retry_at IS NULL OR next_retry_at <= ?)
        ORDER BY created_at ASC`,
    ),
    recover: db.prepare(
      `UPDATE deliveries_and_runs
          SET state = 'UNKNOWN_AFTER_RESTART',
              result_state = 'UNKNOWN_AFTER_RESTART',
              outbox_pending = 1,
              retry_count = 0,
              next_retry_at = NULL,
              finished_at = ?
        WHERE run_id IS NOT NULL
          AND result_state IS NULL
          AND state IN ('QUEUED', 'RUNNING')`,
    ),
    historySessions: db.prepare(
      `SELECT bot_id, room_key, context_generation, member_epoch, framework_id, native_session_id,
              cwd, last_model_id, last_reasoning_effort, last_absorbed_seq, updated_at
         FROM bot_sessions
        WHERE bot_id = ?
        ORDER BY updated_at DESC, room_key ASC, context_generation DESC, member_epoch DESC
        LIMIT ? OFFSET ?`,
    ),
  };
}

/**
 * Core Module 2: HostStateStore.
 * Built on Node 24's node:sqlite (DatabaseSync) with strictly 3 tables:
 *   1. host_meta
 *   2. bot_sessions
 *   3. deliveries_and_runs
 */
export class HostStateStore {
  readonly #db: DatabaseSync;
  readonly #sql: ReturnType<typeof prepareStatements>;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.#db = new DatabaseSync(dbPath);
    this.#db.exec('PRAGMA busy_timeout = 5000;');
    if (dbPath !== ':memory:') {
      this.#db.exec('PRAGMA journal_mode = WAL;');
    }
    this.#db.exec('PRAGMA synchronous = NORMAL;');
    this.#db.exec(SCHEMA_SQL);
    this.#migrateBotSessionsIfNeeded();
    this.#sql = prepareStatements(this.#db);
  }

  #migrateBotSessionsIfNeeded(): void {
    const cols = this.#db
      .prepare('PRAGMA table_info(bot_sessions)')
      .all() as unknown as Array<{ name: string; pk: number }>;
    const colByName = new Map(cols.map((c) => [c.name, c]));
    const hasMemberEpochPk = (colByName.get('member_epoch')?.pk ?? 0) > 0;
    const hasLastAbsorbedSeq = colByName.has('last_absorbed_seq');
    if (hasMemberEpochPk && hasLastAbsorbedSeq) {
      return;
    }

    const memberEpochExpr = colByName.has('member_epoch') ? 'COALESCE(member_epoch, 0)' : '0';
    const lastAbsorbedSeqExpr = colByName.has('last_absorbed_seq')
      ? 'COALESCE(last_absorbed_seq, 0)'
      : '0';

    this.#db.exec('BEGIN IMMEDIATE');
    try {
      this.#db.exec(`
        CREATE TABLE bot_sessions_v2 (
          bot_id TEXT NOT NULL,
          room_key TEXT NOT NULL,
          context_generation TEXT NOT NULL,
          member_epoch INTEGER NOT NULL DEFAULT 0,
          framework_id TEXT NOT NULL,
          native_session_id TEXT NOT NULL,
          cwd TEXT NOT NULL,
          last_model_id TEXT,
          last_reasoning_effort TEXT,
          last_absorbed_seq INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (bot_id, room_key, context_generation, member_epoch)
        );

        INSERT INTO bot_sessions_v2 (
          bot_id, room_key, context_generation, member_epoch,
          framework_id, native_session_id, cwd, last_model_id,
          last_reasoning_effort, last_absorbed_seq, updated_at
        )
        SELECT
          bot_id, room_key, context_generation, ${memberEpochExpr},
          framework_id, native_session_id, cwd, last_model_id,
          last_reasoning_effort, ${lastAbsorbedSeqExpr}, updated_at
        FROM bot_sessions;

        DROP TABLE bot_sessions;
        ALTER TABLE bot_sessions_v2 RENAME TO bot_sessions;
      `);
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  close(): void {
    this.#db.close();
  }

  getMeta(key: string): string | null {
    const row = this.#sql.getMeta.get(key) as { value: string } | undefined;
    return row ? String(row.value) : null;
  }

  setMeta(key: string, value: string): void {
    this.#sql.setMeta.run(key, String(value));
  }

  getSession(
    botId: string,
    roomKey: string,
    contextGeneration: string,
    memberEpoch = 0,
  ): BotSessionRecord | null {
    const epoch = normalizeNonNegativeInt(memberEpoch);
    const row = this.#sql.getSession.get(botId, roomKey, String(contextGeneration), epoch) as RawSessionRow | undefined;
    return row ? mapSession(row) : null;
  }

  upsertSession(record: UpsertBotSessionInput): void {
    const updatedAt = record.updatedAt ?? new Date().toISOString();
    const memberEpoch = normalizeNonNegativeInt(record.memberEpoch);

    if (record.lastAbsorbedSeq === undefined) {
      this.#sql.saveSession.run(
        record.botId,
        record.roomKey,
        String(record.contextGeneration),
        memberEpoch,
        record.frameworkId,
        record.nativeSessionId,
        record.cwd,
        record.lastModelId,
        record.lastReasoningEffort,
        updatedAt,
      );
      return;
    }

    const lastAbsorbedSeq = normalizeNonNegativeInt(record.lastAbsorbedSeq);
    this.#sql.saveWatermark.run(
      record.botId,
      record.roomKey,
      String(record.contextGeneration),
      memberEpoch,
      record.frameworkId,
      record.nativeSessionId,
      record.cwd,
      record.lastModelId,
      record.lastReasoningEffort,
      lastAbsorbedSeq,
      updatedAt,
    );
  }

  getDelivery(deliveryId: string): DeliveryRunRecord | null {
    const row = this.#sql.getDelivery.get(deliveryId) as RawDeliveryRow | undefined;
    return row ? mapDelivery(row) : null;
  }

  getDeliveryByRunId(runId: string): DeliveryRunRecord | null {
    const row = this.#sql.getByRun.get(runId) as RawDeliveryRow | undefined;
    return row ? mapDelivery(row) : null;
  }

  /**
   * Durably record an incoming delivery BEFORE sending delivery.ack.
   * Returns { created: false, record } when deliveryId already exists.
   */
  recordDeliveryPending(input: NewDeliveryInput): { created: boolean; record: DeliveryRunRecord } {
    const createdAt = input.createdAt ?? new Date().toISOString();
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.getDelivery(input.deliveryId);
      if (existing) {
        this.#db.exec('COMMIT');
        return { created: false, record: existing };
      }
      this.#sql.insertDelivery.run(
        input.deliveryId,
        input.botId,
        input.roomId,
        input.roomKey,
        String(input.contextGeneration),
        input.messageId,
        input.triggerUserId,
        input.frameworkId,
        input.modelId,
        input.reasoningEffort,
        input.promptText,
        createdAt,
      );
      const created = this.getDelivery(input.deliveryId)!;
      this.#db.exec('COMMIT');
      return { created: true, record: created };
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  /**
   * Atomically bind a server-issued runId to a pending delivery.
   * Returns true if this call transitioned the delivery to QUEUED; false if already bound.
   */
  bindRunId(deliveryId: string, runId: string): boolean {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.getDelivery(deliveryId);
      if (!existing || existing.runId !== null) {
        this.#db.exec('COMMIT');
        return false;
      }
      this.#sql.bindRun.run(runId, deliveryId);
      this.#db.exec('COMMIT');
      return true;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  markDeliveryDropped(deliveryId: string, status: 'EXPIRED' | 'NOT_FOUND'): void {
    const finishedAt = new Date().toISOString();
    this.#sql.dropDelivery.run(status, finishedAt, deliveryId);
  }

  markRunRunning(runId: string): void {
    this.#sql.markRunning.run(runId);
  }

  recordTerminalResult(
    runId: string,
    payload: StoredRunResult,
    options?: { outboxPending?: boolean },
  ): void {
    const finishedAt = new Date().toISOString();
    const resultText = payload.state === 'COMPLETED' ? payload.result.body.text : null;
    const failureCode = payload.state === 'FAILED' ? sanitizeFailureCode(payload.failureCode) : null;
    const failureSummary =
      payload.state === 'FAILED' ? sanitizeFailureSummary(payload.failureSummary) : null;
    const outboxPending = options?.outboxPending === false ? 0 : 1;

    this.#db.exec('BEGIN IMMEDIATE');
    try {
      this.#sql.recordResult.run(
        payload.state,
        payload.state,
        resultText,
        failureCode,
        failureSummary,
        outboxPending,
        finishedAt,
        runId,
      );
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  markOutboxDelivered(runId: string): void {
    this.#sql.markDelivered.run(runId);
  }

  scheduleOutboxRetry(runId: string, retryCount: number, nextRetryAt: number): void {
    this.#sql.scheduleRetry.run(retryCount, nextRetryAt, runId);
  }

  resetOutboxRetrySchedule(): void {
    this.#sql.resetRetry.run();
  }

  listPendingOutbox(nowMs: number): DeliveryRunRecord[] {
    return [...this.iteratePendingOutbox(nowMs)];
  }

  /** NULL retry times sort first and mean immediately due. */
  getNextOutboxRetryAt(): number | null {
    const row = this.#sql.nextRetry.get() as { due: number } | undefined;
    return row?.due ?? null;
  }

  // Snapshot only IDs. Read each full reply just before sending it.
  *iteratePendingOutbox(nowMs: number): Generator<DeliveryRunRecord> {
    const rows = this.#sql.pending.all(nowMs) as Array<{ run_id: string }>;
    for (const { run_id } of rows) {
      const row = this.getDeliveryByRunId(run_id);
      if (row?.outboxPending && (row.nextRetryAt === null || row.nextRetryAt <= nowMs)) {
        yield row;
      }
    }
  }

  /**
   * Startup recovery: any in-flight QUEUED/RUNNING rows without a persisted terminal result
   * are honestly marked UNKNOWN_AFTER_RESTART and enqueued in the HTTP outbox (never blindly re-run).
   */
  recoverInterruptedRuns(): number {
    const finishedAt = new Date().toISOString();
    const res = this.#sql.recover.run(finishedAt);
    return Number(res.changes);
  }

  listHistorySessions(
    botId: string,
    cursor?: string,
    limit?: number,
  ): HistoryPage<HistorySessionItem> {
    const pageSize = clampLimit(limit);
    const offset = parseOffsetCursor(cursor);
    const rows = this.#sql.historySessions.all(botId, pageSize + 1, offset) as unknown as RawSessionRow[];

    const hasMore = rows.length > pageSize;
    const slice = hasMore ? rows.slice(0, pageSize) : rows;
    return {
      items: slice.map(mapHistorySession),
      nextCursor: hasMore ? String(offset + pageSize) : null,
    };
  }

  listHistoryTurns(
    botId: string,
    roomKey?: string,
    cursor?: string,
    limit?: number,
  ): HistoryPage<HistoryTurnItem> {
    const pageSize = clampLimit(limit);
    const offset = parseOffsetCursor(cursor);
    const rows = (roomKey
      ? this.#sql.roomTurns.all(botId, roomKey, pageSize + 1, offset)
      : this.#sql.botTurns.all(botId, pageSize + 1, offset)) as unknown as HistoryTurnItem[];
    const hasMore = rows.length > pageSize;
    const items = hasMore ? rows.slice(0, pageSize) : rows;
    return {
      items: items.map(item => ({
        ...item,
        resultText: item.resultText === null ? null : truncatePrefixUtf8(item.resultText, 8192, '… [已截断]'),
      })),
      nextCursor: hasMore ? String(offset + pageSize) : null,
    };
  }

  /** List all table names created in SQLite (useful for schema verification in tests). */
  listTableNames(): string[] {
    const rows = this.#db
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC`,
      )
      .all() as { name: string }[];
    return rows.map((r) => r.name);
  }
}
