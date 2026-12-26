import type {
  HostCatalogFramework,
  HostModelsResult,
  RoomType,
  RunPhase,
} from './host-server-port.js';

export interface HostScanCatalog {
  osPlatform: string;
  osArch: string;
  frameworks: HostCatalogFramework[];
}

export interface TurnAttachmentInput {
  path: string;
  contentType: string;
  fileName?: string;
}

export interface ExecuteTurnCommand {
  runId: string;
  botId: string;
  roomKey: string;
  roomId: string;
  roomType: RoomType;
  triggerUserId: string;
  triggerMessageId: string;
  inlineMaxBytes: number;
  contextGeneration: string;
  memberEpoch?: number;
  frameworkId: string;
  nativeSessionId?: string | null;
  modelId?: string | null;
  reasoningEffort?: string | null;
  persona?: string | null;
  cwd: string;
  prompt: string;
  attachments?: readonly TurnAttachmentInput[];
  /**
   * Optional observer for live root-agent `text_delta` chunks emitted during this turn.
   * Adapters MUST filter strictly to the root session & root agent (`agentPath.length === 0`)
   * after the turn's starting record cursor and unsubscribe deterministically in `finally`.
   */
  onTextDelta?: (delta: string) => void;
}

export type TurnExecutionResult =
  | {
      status: 'COMPLETED';
      nativeSessionId: string;
      text: string;
    }
  | {
      status: 'FAILED';
      nativeSessionId?: string;
      failureCode: string;
      failureSummary: string;
    }
  | {
      status: 'CANCELLED';
      nativeSessionId?: string;
    }
  | {
      status: 'NO_REPLY';
      nativeSessionId?: string;
    };

export interface ExecuteTurnOptions {
  /** Caller-owned cancellation signal forwarded directly to OAR promptAndWait(). */
  signal?: AbortSignal;
  /**
   * Optional callback invoked once the turn's live OAR session is bound,
   * registering a read-only O(1) phase sampler (`() => RunPhase | undefined`).
   */
  onPhaseSampler?: (getPhase: () => RunPhase | undefined) => void;
}

/**
 * External Seam 2: RuntimeEnginePort.
 * Directly adapts @botiverse/oar (0.158.0+) and optional extraRuntimes.
 */
export interface RuntimeEnginePort {
  scanHost(): Promise<HostScanCatalog>;
  listModels(frameworkId: string): Promise<HostModelsResult>;
  executeTurn(cmd: ExecuteTurnCommand, options?: ExecuteTurnOptions): Promise<TurnExecutionResult>;
  dispose(): Promise<void>;
}
