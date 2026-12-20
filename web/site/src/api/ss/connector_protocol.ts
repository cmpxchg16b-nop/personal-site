// Local main-thread ↔ Dedicated Worker protocol. These messages never enter the
// signalling network: `frame` is the original serialized SignallingEvent.
export const SS_CONNECTOR_PROTOCOL = "personal-site.ss.connector/v1";
export const SS_WEBTRANSPORT_PROTOCOL = "personal-site.signalling/v1";
export const SS_CONNECTOR_QUEUE_LIMIT = 64;
export const SS_CONNECTOR_SEND_TTL_MS = 5000;
export const SS_CONNECTOR_OPEN_TIMEOUT_MS = 5000;
export const SS_CONNECTOR_CLOSE_GRACE_MS = 250;
export const SS_WEBTRANSPORT_MAX_FRAME_BYTES = 1024 * 1024;

export type SSConnectorTransport = "webtransport" | "websocket";

export interface SSConnectorOptions {
  /** Public HTTPS WebTransport URL; empty derives the same-origin /api/ss/wt. */
  webTransportURL?: string;
  /** Base64-encoded SHA-256 hashes of short-lived leaf certificates' DER bytes. */
  webTransportCertificateHashes?: readonly string[];
}

export interface SSConnectorConnectMessage {
  protocol: typeof SS_CONNECTOR_PROTOCOL;
  op: "connect";
  connectionId: string;
  url: string;
  options: SSConnectorOptions;
}

export interface SSConnectorSendMessage {
  protocol: typeof SS_CONNECTOR_PROTOCOL;
  op: "send";
  connectionId: string;
  commandId: string;
  frame: string;
  expiresAt: number;
}

export interface SSConnectorCloseMessage {
  protocol: typeof SS_CONNECTOR_PROTOCOL;
  op: "close";
  connectionId: string;
}

export type SSConnectorMessage =
  | SSConnectorConnectMessage
  | SSConnectorSendMessage
  | SSConnectorCloseMessage;

export type SSConnectorNACKCode =
  | "invalid"
  | "duplicate"
  | "queue-full"
  | "expired"
  | "connecting-failed"
  | "closed"
  | "write-failed"
  | "worker-lost";

export type SSConnectorNotification =
  | {
      protocol: typeof SS_CONNECTOR_PROTOCOL;
      op: "open";
      connectionId: string;
      transport: SSConnectorTransport;
    }
  | {
      protocol: typeof SS_CONNECTOR_PROTOCOL;
      op: "frame";
      connectionId: string;
      // Null is a non-text WebSocket message. Hello rejects it; an established
      // SSProxy ignores it just as it ignored binary socket frames before.
      frame: string | null;
    }
  | {
      protocol: typeof SS_CONNECTOR_PROTOCOL;
      op: "openError" | "close";
      connectionId: string;
      message: string;
    }
  | {
      protocol: typeof SS_CONNECTOR_PROTOCOL;
      op: "ack";
      connectionId: string;
      commandId: string;
      transport: SSConnectorTransport;
    }
  | {
      protocol: typeof SS_CONNECTOR_PROTOCOL;
      op: "nack";
      connectionId: string;
      commandId: string;
      code: SSConnectorNACKCode;
      message: string;
      permanent: boolean;
    };

export function isSSConnectorMessage(
  value: unknown,
): value is SSConnectorMessage {
  if (value === null || typeof value !== "object") return false;
  const message = value as Partial<SSConnectorMessage>;
  return (
    message.protocol === SS_CONNECTOR_PROTOCOL &&
    (message.op === "connect" ||
      message.op === "send" ||
      message.op === "close") &&
    typeof message.connectionId === "string" &&
    message.connectionId.length > 0
  );
}
