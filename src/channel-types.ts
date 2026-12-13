import type { CredentialProvider } from "./credential-types";
import type {
  ConfigurationError,
  ConnectionError,
  ProtocolError,
  ServerError,
} from "./errors";
import type { PresenceConnection } from "./messages";

export type ChannelError =
  ConfigurationError | ConnectionError | ProtocolError | ServerError;

export type MessageMetadata = {
  readonly tokenReference: string;
  readonly segmentId: string;
  readonly messageId: string; // always present: the publisher's or the server's (REV-01)
  readonly timestamp: bigint;
};

// Payload first so decoding composes; everything else arrives beside it.
export type MessageListener = (
  payload: Uint8Array,
  metadata: MessageMetadata,
) => void;

export type ServerNotice = {
  readonly timestamp: bigint;
  readonly payload: Uint8Array;
};

export type PresencePage = {
  readonly segmentId: string;
  readonly total: number;
  readonly perPage: number;
  readonly currentPage: number;
  readonly from: number; // from > to possible; raw metadata preserved
  readonly to: number;
  readonly connections: readonly PresenceConnection[];
};

// One connection joining or leaving one segment (PRES-01). Delivered only
// where subscribePresence() was called, because the server fans these out
// to presence subscribers alone.
export type PresenceEvent = {
  readonly segmentId: string;
  readonly tokenReference: string;
  readonly connectionId: string;
  readonly joined: boolean; // false = left
  readonly timestamp: bigint;
};

export type ChannelState =
  | "idle"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "failed"
  | "closing"
  | "closed";

export type RecoveryEvent = {
  readonly retryIndex: number;
  readonly possibleGaps: true;
  readonly possibleDuplicates: true;
};

export interface Subscription {
  cancel(): void;
}

export interface ChannelEventHandler {
  onStateChange(listener: (state: ChannelState) => void): () => void;
  onRecovery(listener: (event: RecoveryEvent) => void): () => void;
  onNotice(listener: (notice: ServerNotice) => void): () => void;
  onError(listener: (error: ChannelError) => void): () => void;
  // Every delivery from any segment, after that segment's listeners (MSG-02).
  onMessage(listener: MessageListener): () => void;
}

export type ChannelInternals = {
  readonly baseUrl: string;
  readonly appId: string;
  readonly channelReference: string;
  readonly allowInsecureLoopback: boolean;
  readonly connectTimeoutMs: number;
  readonly reconnectTimeoutMs: number;
  readonly presenceQueryTimeoutMs: number;
  readonly publishQueueSize: number;
  readonly deduplicationWindowSize: number;
  readonly maximumReconnectAttempts: number;
  readonly credentialProvider: CredentialProvider;
  readonly clock: () => number;
  readonly wallClock: () => number;
  readonly random: () => number;
  readonly generateMessageId: () => string;
};
