export type Address = Readonly<{ adapterId: string; frameworkId: string }>;
export type Capability = "resume" | "textDelta" | "thinkingSummary" | "tools" | "questions" | "images";
export type QuestionMode = "same_run" | "next_message" | "unverified";
export type Config = Readonly<{
  address: Address;
  cwd: string;
  model: string;
  permission: "full";
  persona?: string;
}>;
export type Probe =
  | { ok: false; reason: string }
  | { ok: true; nativeVersion: string; installationId: string;
      capabilities: readonly Capability[]; questionMode?: QuestionMode };
export type Ready = Extract<Probe, { ok: true }>;
export type RunKey = Readonly<{
  runId: string;
  generation: string;
  attempt: string;
  executionId: string;
}>;
export type Input = Readonly<{
  text: string;
  images: readonly { path: string; mime: "image/png" | "image/jpeg" }[];
}>;
export type Question = Readonly<{
  id: string;
  text: string;
  options?: readonly { value: string; label: string }[];
  multiple: boolean;
  freeText: boolean;
  secret: boolean;
  optional?: boolean;
}>;
export type Answer =
  | { kind: "answered"; values: Readonly<Record<string,
      { selected?: readonly string[]; text?: string }>> }
  | { kind: "declined" };
export type PublicEventBody =
  | { kind: "text_delta"; messageId: string; text: string }
  | { kind: "thinking_summary"; visibility: "public"; text: string }
  | { kind: "tool"; callId: string; label: string; phase: "start" | "end" | "failed" }
  | { kind: "question"; requestId: string; questions: readonly Question[]; timeoutMs?: number }
  | { kind: "approval" }
  | { kind: "question_closed"; requestId: string };
export type PublicEvent = { seq: number } & PublicEventBody;
export type StopEvidence = Readonly<{
  ref: string;
  nativeTurnRef?: string;
}>;
/** Current attempt only. No filesystem references or remote URLs. */
export type OutputImage = Readonly<{
  attempt: string;
  mime: "image/png" | "image/jpeg";
  bytes: Uint8Array;
}>;
export type End =
  | { kind: "completed"; text: string; image?: OutputImage; requiresNewMessage?: boolean; evidence: StopEvidence }
  | { kind: "no_reply" | "aborted" | "failed"; evidence: StopEvidence }
  | { kind: "unknown" };
export interface AdapterSession {
  readonly questionMode?: QuestionMode;
  readonly nativeRef?: string;
  readonly capabilities: readonly Capability[];
  run(key: RunKey, input: Input, emit: (event: PublicEvent) => void): Promise<End>;
  answer?(key: RunKey, requestId: string, input: Answer):
    Promise<"written" | "confirmed" | "rejected" | "unknown">;
  cancel(key: RunKey): Promise<"requested" | "not_active" | "unsupported" | "unknown">;
  close(): Promise<void>;
}
export interface HostAdapter {
  readonly spiVersion: 1;
  readonly id: string;
  readonly frameworks: readonly {
    id: string; capabilities: readonly Capability[]; questionMode?: QuestionMode;
  }[];
  probe(config: Config): Promise<Probe>;
  open(config: Config, probe: Ready,
    target: { kind: "create" } | { kind: "resume"; nativeRef: string }):
    Promise<AdapterSession>;
}
