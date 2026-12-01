import { createHash } from 'node:crypto';
import type { CapabilityResponse } from '../../capability/endpoint.js';

export type DispatchNativeReply = (body: unknown, isActive: () => boolean) => Promise<CapabilityResponse>;

export const nativeReplyTool = {
	type: 'function', name: 'aichat_reply',
	description: 'Send the user-visible text reply to the current AIChat conversation. Use this tool instead of the shell aichat send-message command. Use it once per turn; confirm delivery only on success, and never automatically retry an uncertain result.',
	inputSchema: { type: 'object', properties: { content: { type: 'string' } }, required: ['content'], additionalProperties: false },
};

export const nativeReplyInstructions = 'Codex Native 回复方式：用 aichat_reply 工具替代以上 aichat send-message CLI 指令，只向当前会话发送一次文本回复。仅在工具确认已送达时才可声称已发送；结果未知时不要重试。';
export const nativeReplyResult = (success: boolean, text: string) => ({ success, contentItems: [{ type: 'inputText', text }] });

export function nativeReplyText(raw: unknown, threadId: string, turnId: string): string | undefined {
	const call = raw as Record<string, unknown> | null;
	if (call?.threadId !== threadId || call.turnId !== turnId || call.namespace !== null || call.tool !== nativeReplyTool.name ||
		typeof call.callId !== 'string' || !/^[\w.:-]{1,128}$/.test(call.callId)) return;
	const args = call.arguments;
	if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length !== 1 || !('content' in args)) return;
	if (typeof args.content === 'string' && args.content.trim() && Buffer.byteLength(args.content) <= 32 * 1024) return args.content;
}

export async function sendNativeReply(dispatch: DispatchNativeReply, isActive: () => boolean, token: string,
	threadId: string, turnId: string, runId: string, content: string) {
	// A non-CLI request ID prevents the existing capability from auto-replaying a write.
	const requestId = `codex-reply:${createHash('sha256').update(JSON.stringify([threadId, turnId, runId])).digest('hex')}`;
	try {
		const { status, json } = await dispatch({
			version: 3, contexts: [{ provider: 'codex', nativeId: threadId }], runBinding: token,
			command: 'send-message', args: { content }, requestId,
		}, isActive);
		const reply = json as { ok?: boolean; code?: string; result?: { msgId?: string } } | null;
		const msgId = reply?.result?.msgId;
		if (status === 200 && reply?.ok === true && typeof msgId === 'string' && /^\d{1,32}$/.test(msgId) && msgId !== '0')
			return nativeReplyResult(true, `Reply delivered (message ${msgId}).`);
		if (reply?.ok === false && ['FORBIDDEN', 'INVALID_ARGUMENT', 'IDENTITY_UNAVAILABLE', 'RUN_STOP_UNCONFIRMED', 'UPSTREAM_FAILED'].includes(reply.code ?? ''))
			return nativeReplyResult(false, 'Reply was refused before delivery. Do not resend automatically.');
	} catch { /* A thrown error cannot prove the message was not delivered. */ }
	return nativeReplyResult(false, 'Reply delivery not confirmed. Do not resend automatically.');
}
