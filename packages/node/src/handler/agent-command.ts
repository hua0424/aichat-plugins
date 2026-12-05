import type { AgentDriver, AgentCapabilityResult, CapabilityExecution, AgentCapabilityContext } from '../agent/events.js';
import { capabilityParameters, isMutation } from '../agent/capability-parameters.js';
import { deriveWorkspaceDir } from '../agent/workspace.js';
import type { AgentCommandDelivery, AgentCommandRequest, AgentCommandResponse } from '../stream/protocol.js';

const object = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const id = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 256 && !/[\x00-\x1f\x7f]/.test(v);
export interface CommandPreparation {
 conversation?(request: AgentCommandRequest): AgentCapabilityContext['conversation'];
	/** Trusted local native generation snapshot for the approval fence probe; 0 means the conversation has no native record yet. */
	generation?(request: AgentCommandRequest): number;
 prepare(request: AgentCommandRequest, workspace?: string, matchingInvocationPending?: true): Promise<{ execution: CapabilityExecution } | { receipt: AgentCapabilityResult } | undefined>;
 delivered?(receipt: AgentCommandDelivery): void;
}
/** Independent native command lane; never acquires the ordinary chat queue/slot. */
export class AgentCommandHandler {
 private readonly requests = new Map<string, { fingerprint: string; result: Promise<AgentCommandResponse | undefined>; done: boolean }>();
 constructor(private readonly driver: AgentDriver, private readonly selfUid: string, private readonly workspaceBase?: string,
  private readonly preparation?: CommandPreparation) {}
 async handle(raw: unknown): Promise<AgentCommandResponse | undefined> {
  if (!object(raw) || !id(raw.requestId) || !id(raw.roomId)) return undefined;
  const correlation = { requestId: raw.requestId, roomId: raw.roomId };
  const fail = (error: string): AgentCommandResponse => ({ ...correlation, status: 'failed', error });
  if (raw.aiclawUid !== this.selfUid) return fail('identity_mismatch');
  const ctx = raw.context;
  // 审批围栏侦测是服务端内部信封：operation=generation 使旧插件按非法请求拒绝，绝不会被当成真实 invoke 执行。
  if (raw.generationProbe === true) {
   if (raw.operation !== 'generation' || !object(ctx) || (ctx.roomType !== 1 && ctx.roomType !== 2)) return fail('invalid_request');
   if (!this.preparation?.generation) return fail('execution_not_supported');
   try {
    return { ...correlation, status: 'completed', phase: 'generation', generation: String(this.preparation.generation(raw as unknown as AgentCommandRequest)) };
   } catch { return fail('authorization_changed'); }
  }
  if ((raw.operation !== 'discover' && raw.operation !== 'invoke') || !object(ctx) ||
   (ctx.roomType !== 1 && ctx.roomType !== 2) ||
    (raw.reconcileOnly !== undefined && typeof raw.reconcileOnly !== 'boolean') ||
   ['counterpartUid', 'workspaceDir', 'account', 'authorizationEpoch'].some((key) => ctx[key] !== undefined && typeof ctx[key] !== 'string') ||
   (ctx.expectedGeneration !== undefined && (typeof ctx.expectedGeneration !== 'string' || !/^\d+$/.test(ctx.expectedGeneration))) ||
   (ctx.isOwner !== undefined && typeof ctx.isOwner !== 'boolean') ||
   (ctx.roomType === 2 && (typeof ctx.isOwner !== 'boolean' || !id(ctx.counterpartUid))) ||
   (raw.operation === 'invoke' && (!id(raw.capabilityId) || !id(raw.catalogVersion))) ||
   (raw.operation === 'discover' && raw.capabilityId !== undefined && raw.capabilityId !== 'model.set')) return fail('invalid_request');
  const request = { ...raw } as unknown as AgentCommandRequest;
  try { request.parameters = capabilityParameters(request.operation, request.capabilityId, raw.parameters); }
  catch { return fail('invalid_request'); }
  const fingerprint = JSON.stringify([request.roomId, request.operation, request.capabilityId, request.catalogVersion,
   request.parameters, ctx.roomType, ctx.counterpartUid, ctx.isOwner, ctx.workspaceDir, ctx.account, ctx.authorizationEpoch, ctx.expectedGeneration]);
  const prior = this.requests.get(request.requestId);
  // IM already returns its last receipt to GET; a matching pending invocation owns its result.
  if (request.reconcileOnly) {
   const matching = prior?.fingerprint === fingerprint && !prior.done;
   return this.execute(request, matching ? true : undefined);
  }
  if (prior) {
   if (prior.fingerprint !== fingerprint) return fail('request_id_conflict');
   // A completed watchdog promise may precede a persisted reconciliation. Re-read the same journal, never resubmit.
   return prior.done && isMutation(request.operation, request.capabilityId) ? this.execute(request) : prior.result;
  }
  if (this.requests.size >= 256) {
   const oldest = [...this.requests].find(([, entry]) => entry.done);
   if (oldest) this.requests.delete(oldest[0]);
   else if (!isMutation(request.operation, request.capabilityId)) return fail('command_busy');
  }
  const entry = { fingerprint, result: this.execute(request), done: false };
  this.requests.set(request.requestId, entry);
  void entry.result.finally(() => { entry.done = true; });
  return entry.result;
 }
 private async execute(request: AgentCommandRequest, matchingInvocationPending?: true): Promise<AgentCommandResponse | undefined> {
  const correlation = { requestId: request.requestId, roomId: request.roomId };
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let execution: CapabilityExecution | undefined, timedOut = false, accepted = false;
  const mutation = isMutation(request.operation, request.capabilityId);
   if (request.reconcileOnly && (!mutation || !this.preparation)) return { ...correlation, status: 'unknown', error: 'native_request_failed' };
  try {
   const workspace = this.workspaceBase ? deriveWorkspaceDir(this.workspaceBase, this.selfUid, { ...request.context, roomId: request.roomId }) : undefined;
   const { roomType, isOwner, authorizationEpoch } = request.context;
   const context: AgentCapabilityContext = { workspace, signal: abort.signal, ...(this.driver.type === 'cc' ? {
    roomType, isOwner, authorizationEpoch, ...(workspace && !request.context.workspaceDir?.trim() ? { defaultWorkspace: true } : {}),
   } : {}) };
   const receiptFramework = (this.driver.type === 'codex' && request.capabilityId?.startsWith('skill:') ||
     ['codex', 'openclaw'].includes(this.driver.type) && request.capabilityId === 'session.compact')
    ? { framework: this.driver.type } : {};
   if (mutation) {
    if (!this.preparation) return { ...correlation, status: 'unsupported', error: 'execution_not_supported' };
    const prepared = matchingInvocationPending
      ? await this.preparation.prepare(request, workspace, true)
      : await this.preparation.prepare(request, workspace);
     if (!prepared) return undefined;
    if ('receipt' in prepared) return { ...prepared.receipt, ...correlation };
     if (request.reconcileOnly) return { ...correlation, status: 'unknown', error: 'native_request_failed' };
    execution = { ...prepared.execution, emit: async (event) => {
     if (event.type === 'receipt' && event.receipt.status === 'accepted') {
      accepted = true;
      if (timer) clearTimeout(timer);
      // Exact Codex compact acceptance enriches unknown without replacing its outcome.
      if (timedOut && !(this.driver.type === 'codex' && request.capabilityId === 'session.compact')) return;
     }
     await prepared.execution.emit(event.type === 'receipt' ? { ...event, receipt: { ...event.receipt, ...receiptFramework } } : event);
    } };
   }
   const execute = async (): Promise<AgentCommandResponse> => {
    if (request.operation === 'discover') {
     if (!this.driver.discoverCapabilities) return { ...correlation, status: 'unsupported', error: 'discovery_not_supported' };
     return { ...correlation, status: 'completed', catalog: await this.driver.discoverCapabilities({ ...context,
      ...(this.preparation?.conversation ? { conversation: this.preparation.conversation(request) } : {}),
      ...(request.capabilityId ? { capabilityId: request.capabilityId, parameters: request.parameters } : {}) }) };
    }
    if (!this.driver.executeCapability) return { ...correlation, status: 'unsupported', error: 'execution_not_supported' };
    // Only fresh, authorized mutations get execution handles. Delivery is not a native receipt.
    if (execution) this.preparation?.delivered?.({ ...correlation, aiclawUid: this.selfUid, operation: request.operation, status: 'accepted', phase: 'delivered' });
    let result: AgentCapabilityResult;
    const ccScopedList = this.driver.type === 'cc' && request.capabilityId === 'model.list' &&
     /^cc-models:[a-f0-9]{64}:[a-f0-9]{64}(?::skills-[a-f0-9]{64})?$/.test(request.catalogVersion ?? '');
    try { result = await this.driver.executeCapability({ ...context, capabilityId: request.capabilityId!, parameters: request.parameters,
     catalogVersion: request.catalogVersion!, ...(execution ? { execution } : {}),
     ...(ccScopedList ? { conversation: this.preparation?.conversation?.(request) } : {}) }); }
    catch { result = { status: mutation ? 'unknown' : 'failed', error: 'native_request_failed' }; }
    if (execution) {
     result = { ...result, ...receiptFramework, phase: 'outcome', ...(timedOut && ['completed', 'failed', 'noop'].includes(result.status) ? { reconciled: true } : {}) };
     await execution.emit({ type: 'receipt', receipt: result });
    }
    return { ...result, ...correlation };
   };
   return await Promise.race([execute(), new Promise<AgentCommandResponse>((resolve) => {
    if (accepted) return;
    timer = setTimeout(() => {
     timedOut = true;
     if (!mutation) abort.abort(); // Disconnecting a control transport must never abort native work.
     const result: AgentCommandResponse = { ...correlation, status: 'unknown', error: 'native_timeout', ...(mutation ? { phase: 'outcome' } : {}) };
     if (execution) void execution.emit({ type: 'receipt', receipt: result }).catch(() => {});
     resolve(result);
    }, 15_000);
   })]);
  } catch {
   return { ...correlation, status: 'failed', error: 'native_request_failed' };
  } finally { if (timer) clearTimeout(timer); }
 }
}
