import {
  SS_WEBTRANSPORT_MAX_FRAME_BYTES,
  SS_WEBTRANSPORT_PROTOCOL,
  type SSConnectorNotification,
  type SSConnectorOptions,
  type SSConnectorTransport,
} from "./connector_protocol";

export interface SSConnectorPhysicalConnection {
  readonly transport: SSConnectorTransport;
  /** Sends one original JSON frame, not the local connector envelope. */
  send(frame: string): void | Promise<void>;
  close(): void;
}

export interface SSConnectorPhysicalHandlers {
  onFrame(frame: string | null): void;
  onClose(message: string): void;
}

export interface SSConnectorResolvedURLs {
  webSocket: string;
  webTransport?: string;
  ticket?: string;
}

interface LocationLike {
  href: string;
}

interface WebTransport2026 extends WebTransport {
  readonly protocol?: string;
}

interface WebTransport2026Options extends WebTransportOptions {
  protocols?: string[];
  headers?: HeadersInit;
  anticipatedConcurrentIncomingBidirectionalStreams?: number;
  anticipatedConcurrentIncomingUnidirectionalStreams?: number;
}

type WebTransport2026Constructor = new (
  url: string | URL,
  options?: WebTransport2026Options,
) => WebTransport2026;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Resolve network URLs inside the Worker; main-thread callers pass only config. */
export function resolveSSConnectorURLs(
  input: string,
  options: SSConnectorOptions,
  location?: LocationLike,
  secureContext = false,
  webTransportAvailable = typeof globalThis.WebTransport !== "undefined",
): SSConnectorResolvedURLs {
  const base = location?.href ?? "http://localhost/";
  const ws = new URL(input, base);
  if (ws.protocol === "http:") ws.protocol = "ws:";
  else if (ws.protocol === "https:") ws.protocol = "wss:";
  if (ws.protocol !== "ws:" && ws.protocol !== "wss:") {
    throw new Error(`unsupported WebSocket URL scheme ${ws.protocol}`);
  }
  ws.hash = "";

  const ticket = new URL("/api/ss/wt/ticket", ws);
  ticket.protocol = ws.protocol === "wss:" ? "https:" : "http:";
  if (!secureContext || !webTransportAvailable) {
    return { webSocket: ws.href };
  }

  let wt: URL;
  if (options.webTransportURL !== undefined && options.webTransportURL !== "") {
    wt = new URL(options.webTransportURL, base);
  } else {
    // Plain HTTP/WS has no same-origin HTTPS endpoint to infer. An explicit
    // public WT URL still works from a loopback secure context.
    if (ws.protocol !== "wss:") return { webSocket: ws.href };
    wt = new URL(ws);
    if (wt.pathname.endsWith("/ws")) {
      wt.pathname = wt.pathname.slice(0, -3) + "/wt";
    }
  }
  wt.protocol = "https:";
  wt.hash = "";
  if (wt.username !== "" || wt.password !== "") {
    throw new Error("WebTransport URL must not contain userinfo");
  }
  // URL.href canonicalizes away a default :443 even after assigning .port.
  // MDN asks for an explicit WT port, so build the final authority ourselves.
  const port = wt.port || "443";
  const webTransport = `https://${wt.hostname}:${port}${wt.pathname}${wt.search}`;
  return { webSocket: ws.href, webTransport, ticket: ticket.href };
}

/** WebSocket open/error handling; business JSON parsing stays on the main thread. */
export function openSSWebSocket(
  url: string,
  handlers: SSConnectorPhysicalHandlers,
  signal?: AbortSignal,
): Promise<SSConnectorPhysicalConnection> {
  return new Promise((resolve, reject) => {
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch (error) {
      reject(error);
      return;
    }
    let opened = false;
    let closed = false;
    const abort = () => {
      try {
        ws.close();
      } catch {
        // Already closed.
      }
    };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    const closeHandler = (event: CloseEvent) => {
      signal?.removeEventListener("abort", abort);
      if (closed) return;
      closed = true;
      if (!opened) {
        reject(new Error(`WebSocket closed before open (code ${event.code})`));
        return;
      }
      handlers.onClose(`WebSocket closed (code ${event.code})`);
    };
    ws.onopen = () => {
      signal?.removeEventListener("abort", abort);
      if (signal?.aborted) {
        abort();
        reject(new Error("WebSocket open was aborted"));
        return;
      }
      opened = true;
      resolve({
        transport: "websocket",
        send(frame) {
          if (ws.readyState !== 1) throw new Error("WebSocket is not open");
          ws.send(frame);
        },
        close() {
          if (closed) return;
          closed = true;
          try {
            ws.close();
          } catch {
            // The browser may already have discarded a connecting socket.
          }
        },
      });
    };
    ws.onmessage = (event) => {
      handlers.onFrame(typeof event.data === "string" ? event.data : null);
    };
    ws.onerror = () => {
      signal?.removeEventListener("abort", abort);
      if (!opened) reject(new Error("WebSocket connection failed"));
    };
    ws.onclose = closeHandler;
  });
}

/** One WebTransport frame: uint32 big-endian byte length plus JSON UTF-8. */
export class SSConnectorInvalidFrameError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SSConnectorInvalidFrameError";
  }
}

export function encodeSSWebTransportFrame(frame: string): Uint8Array {
  const payload = new TextEncoder().encode(frame);
  if (payload.byteLength === 0 || payload.byteLength > SS_WEBTRANSPORT_MAX_FRAME_BYTES) {
    throw new SSConnectorInvalidFrameError(
      "WebTransport signalling frame has an invalid size",
    );
  }
  const result = new Uint8Array(4 + payload.byteLength);
  new DataView(result.buffer).setUint32(0, payload.byteLength, false);
  result.set(payload, 4);
  return result;
}

/** Incremental decoder: stream reads may split or coalesce arbitrary frames. */
export class SSWebTransportFrameDecoder {
  private buffered = new Uint8Array(0);
  private ended = false;

  push(chunk: Uint8Array): string[] {
    if (this.ended) throw new Error("WebTransport frame decoder is closed");
    if (chunk.byteLength === 0) return [];
    const joined = new Uint8Array(this.buffered.byteLength + chunk.byteLength);
    joined.set(this.buffered, 0);
    joined.set(chunk, this.buffered.byteLength);
    this.buffered = joined;

    const frames: string[] = [];
    for (;;) {
      if (this.buffered.byteLength < 4) break;
      const size = new DataView(
        this.buffered.buffer,
        this.buffered.byteOffset,
        this.buffered.byteLength,
      ).getUint32(0, false);
      if (size === 0 || size > SS_WEBTRANSPORT_MAX_FRAME_BYTES) {
        throw new Error(`invalid WebTransport signalling frame size ${size}`);
      }
      if (this.buffered.byteLength < 4 + size) break;
      const payload = this.buffered.subarray(4, 4 + size);
      try {
        frames.push(new TextDecoder("utf-8", { fatal: true }).decode(payload));
      } catch {
        throw new Error("WebTransport signalling frame is not valid UTF-8");
      }
      this.buffered = this.buffered.slice(4 + size);
    }
    return frames;
  }

  end(): void {
    this.ended = true;
    if (this.buffered.byteLength !== 0) {
      throw new Error("truncated WebTransport signalling frame");
    }
  }
}

function decodeCertificateHash(base64: string): Uint8Array<ArrayBuffer> {
  const normalized = base64.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let index = 0; index < binary.length; index++) {
    bytes[index] = binary.charCodeAt(index);
  }
  if (bytes.byteLength !== 32) {
    throw new Error("WebTransport certificate hash must contain 32 bytes");
  }
  return bytes;
}

async function issueWebTransportTicket(
  url: string,
  signal?: AbortSignal,
): Promise<string> {
  const response = await fetch(url, {
    method: "POST",
    credentials: "include",
    cache: "no-store",
    signal,
  });
  if (!response.ok) {
    throw new Error(`WebTransport ticket endpoint returned ${response.status}`);
  }
  const body: unknown = await response.json();
  if (
    body === null ||
    typeof body !== "object" ||
    typeof (body as { ticket?: unknown }).ticket !== "string" ||
    (body as { ticket: string }).ticket.length === 0
  ) {
    throw new Error("WebTransport ticket endpoint returned an invalid ticket");
  }
  return (body as { ticket: string }).ticket;
}

/** Open the latest WebTransport API with an Authorization one-time ticket. */
export async function openSSWebTransport(
  url: string,
  ticketURL: string,
  options: SSConnectorOptions,
  handlers: SSConnectorPhysicalHandlers,
  signal?: AbortSignal,
): Promise<SSConnectorPhysicalConnection> {
  if (signal?.aborted) throw new Error("WebTransport open was aborted");
  const ticket = await issueWebTransportTicket(ticketURL, signal);
  const Constructor = globalThis.WebTransport as unknown as
    | WebTransport2026Constructor
    | undefined;
  if (Constructor === undefined) throw new Error("WebTransport is unavailable");
  const hashes = options.webTransportCertificateHashes?.map((value) => ({
    algorithm: "sha-256",
    value: decodeCertificateHash(value),
  }));
  const transport = new Constructor(url, {
    allowPooling: false,
    requireUnreliable: false,
    congestionControl: "low-latency",
    protocols: [SS_WEBTRANSPORT_PROTOCOL],
    headers: { Authorization: `Bearer ${ticket}` },
    ...(hashes !== undefined && hashes.length > 0
      ? { serverCertificateHashes: hashes }
      : {}),
  });
  const abort = () => {
    try {
      // In particular, this cancels a session whose createBidirectionalStream
      // promise is still pending when the core's open timeout expires.
      transport.close();
    } catch {
      // The connecting session may already have failed.
    }
  };
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();

  let opened = false;
  let closed = false;
  let resourcesClosed = false;
  let earlyClose: string | null = null;
  const onClosed = (message: string) => {
    if (closed) return;
    closed = true;
    if (!opened) earlyClose = message;
    else handlers.onClose(message);
  };
  // Observe closed immediately, including rejection during the initial ready.
  void transport.closed.then(
    (info) => onClosed(`WebTransport closed (code ${info.closeCode ?? 0})`),
    (error) => onClosed(`WebTransport failed: ${errorMessage(error)}`),
  );

  try {
    await transport.ready;
    if (
      transport.protocol !== undefined &&
      transport.protocol !== "" &&
      transport.protocol !== SS_WEBTRANSPORT_PROTOCOL
    ) {
      throw new Error(`unexpected WebTransport application protocol ${transport.protocol}`);
    }
    const stream = await transport.createBidirectionalStream({
      waitUntilAvailable: true,
    } as WebTransportSendStreamOptions);
    const writer = stream.writable.getWriter() as WritableStreamDefaultWriter<Uint8Array>;
    const reader = stream.readable.getReader() as ReadableStreamDefaultReader<Uint8Array>;
    const decoder = new SSWebTransportFrameDecoder();

    const connection: SSConnectorPhysicalConnection = {
      transport: "webtransport",
      async send(frame) {
        await writer.write(encodeSSWebTransportFrame(frame));
      },
      close() {
        if (resourcesClosed) return;
        resourcesClosed = true;
        void reader.cancel().catch(() => {});
        void writer.close().catch(() => {});
        try {
          transport.close({ closeCode: 0, reason: "client closed" });
        } catch {
          // The session may already have failed.
        }
      },
    };

    void (async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) {
            decoder.end();
            onClosed("WebTransport signalling stream ended");
            return;
          }
          if (value !== undefined) {
            for (const frame of decoder.push(value)) handlers.onFrame(frame);
          }
        }
      } catch (error) {
        onClosed(`WebTransport stream failed: ${errorMessage(error)}`);
      }
    })();

    opened = true;
    if (earlyClose !== null) {
      const message = earlyClose;
      queueMicrotask(() => handlers.onClose(message));
    }
    return connection;
  } catch (error) {
    if (!closed) {
      closed = true;
      try {
        transport.close();
      } catch {
        // The failed session may not have become ready.
      }
    }
    throw error;
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}

export type SSConnectorOpenWebTransport = (
  url: string,
  ticketURL: string,
  options: SSConnectorOptions,
  handlers: SSConnectorPhysicalHandlers,
  signal?: AbortSignal,
) => Promise<SSConnectorPhysicalConnection>;

export type SSConnectorOpenWebSocket = (
  url: string,
  handlers: SSConnectorPhysicalHandlers,
  signal?: AbortSignal,
) => Promise<SSConnectorPhysicalConnection>;

export type { SSConnectorNotification };
