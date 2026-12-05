import type { AgentDriver, NativeRef } from '../events.js';

interface TurnRecovery {
	provider?: string; runId?: string; nativeRef?: NativeRef;
	submission?: { method?: string; requestId?: string; threadId?: string; expectedTurnId?: string };
	inputProof?: { itemId?: string; turnId?: string };
	origin?: { submissionId?: string; startedTurnId?: string };
}

export const codexTurnBindingProof: NonNullable<AgentDriver['turnBindingProof']> = {
	attachmentTarget(recovery, ref) {
		const submission = (recovery as TurnRecovery | undefined)?.submission;
		if (submission?.method !== 'turn/steer') return;
		if (!ref?.sessionId || !submission.expectedTurnId) throw new Error('native steer target unavailable');
		return { sessionId: ref.sessionId, turnId: submission.expectedTurnId };
	},
	bindSubmittedRun(recovery, ref, runId) {
		const value = recovery?.value as TurnRecovery | undefined;
		if (!ref.turnId || recovery?.version !== 1 || value?.provider !== 'codex' || value.runId !== runId ||
			value.submission?.method !== 'turn/start' || value.submission.requestId !== `${runId}:turn` || value.submission.threadId !== ref.sessionId)
			throw new Error('original native submission unconfirmed');
		return { ...recovery, value: { ...value, nativeRef: ref } };
	},
	assertInput(state, recovery, ref, requestId, proofReady) {
		const proof = recovery as TurnRecovery | undefined, submission = proof?.submission;
		if (!ref.turnId || !ref.inputId || ref.parentId || ref.messageId || state?.threadId !== ref.sessionId ||
			proof?.provider !== 'codex' || proof.runId !== requestId || submission?.requestId !== `${requestId}:turn` ||
			submission.threadId !== ref.sessionId || (submission.method !== 'turn/start' && submission.method !== 'turn/steer') ||
			(submission.method === 'turn/steer' && submission.expectedTurnId !== ref.turnId) ||
			(proofReady && (proof.nativeRef?.sessionId !== ref.sessionId || proof.nativeRef.turnId !== ref.turnId || proof.nativeRef.inputId !== ref.inputId ||
			proof.inputProof?.itemId !== ref.inputId || proof.inputProof.turnId !== ref.turnId)))
			throw new Error('native Codex input proof unconfirmed');
		return submission.method === 'turn/start' ? 'new' : 'attached';
	},
	assertOrigin(recovery, ref) {
		const proof = recovery as TurnRecovery | undefined;
		if (proof?.submission?.method !== 'turn/start') throw new Error('native Codex steer requires its original START lease');
		if (proof.origin?.submissionId !== ref.turnId || proof.origin?.startedTurnId !== ref.turnId) throw new Error('native Codex new-turn origin unconfirmed');
	},
	matchesRun(recovery, ref, requireOrigin) {
		const proof = recovery as TurnRecovery | undefined;
		return proof?.provider === 'codex' && proof.nativeRef?.sessionId === ref.sessionId && proof.nativeRef.turnId === ref.turnId &&
			(!requireOrigin || (proof.submission?.method === 'turn/start' && proof.submission.threadId === ref.sessionId));
	},
};
