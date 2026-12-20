import { afterEach, describe, expect, it, vi } from "vitest";

import {
  SS_WEBTRANSPORT_MAX_FRAME_BYTES,
  SS_WEBTRANSPORT_PROTOCOL,
} from "./connector_protocol";
import {
  encodeSSWebTransportFrame,
  openSSWebTransport,
  resolveSSConnectorURLs,
  SSWebTransportFrameDecoder,
} from "./connector_transport";

const HASH = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("WebTransport signalling framing", () => {
  it("round-trips coalesced and arbitrarily split frames", () => {
    const first = encodeSSWebTransportFrame('{"msgId":"一"}');
    const second = encodeSSWebTransportFrame('{"msgId":"two"}');
    const joined = new Uint8Array(first.byteLength + second.byteLength);
    joined.set(first, 0);
    joined.set(second, first.byteLength);

    const coalesced = new SSWebTransportFrameDecoder();
    expect(coalesced.push(joined)).toEqual([
      '{"msgId":"一"}',
      '{"msgId":"two"}',
    ]);
    coalesced.end();

    const split = new SSWebTransportFrameDecoder();
    const frames: string[] = [];
    for (const byte of joined) frames.push(...split.push(new Uint8Array([byte])));
    expect(frames).toEqual(['{"msgId":"一"}', '{"msgId":"two"}']);
    split.end();
  });

  it("rejects zero, oversized, invalid UTF-8 and truncated frames", () => {
    expect(() => encodeSSWebTransportFrame("")).toThrow("invalid size");
    expect(() => new SSWebTransportFrameDecoder().push(new Uint8Array(4))).toThrow(
      "frame size 0",
    );
    const oversized = new Uint8Array(4);
    new DataView(oversized.buffer).setUint32(
      0,
      SS_WEBTRANSPORT_MAX_FRAME_BYTES + 1,
      false,
    );
    expect(() => new SSWebTransportFrameDecoder().push(oversized)).toThrow(
      "invalid WebTransport",
    );
    expect(() =>
      new SSWebTransportFrameDecoder().push(
        new Uint8Array([0, 0, 0, 1, 0xff]),
      ),
    ).toThrow("valid UTF-8");
    const decoder = new SSWebTransportFrameDecoder();
    decoder.push(new Uint8Array([0, 0, 0]));
    expect(() => decoder.end()).toThrow("truncated");
  });
});

describe("2026 WebTransport connection setup", () => {
  it("derives explicit HTTPS URLs and a same-session ticket endpoint", () => {
    expect(
      resolveSSConnectorURLs(
        "/api/ss/ws",
        {},
        { href: "https://site.example/chat" },
        true,
        true,
      ),
    ).toEqual({
      webSocket: "wss://site.example/api/ss/ws",
      webTransport: "https://site.example:443/api/ss/wt",
      ticket: "https://site.example/api/ss/wt/ticket",
    });
  });

  it("supports a loopback HTTP page with an explicit HTTPS WT endpoint", () => {
    expect(
      resolveSSConnectorURLs(
        "/api/ss/ws",
        { webTransportURL: "https://127.0.0.1:9443/api/ss/wt" },
        { href: "http://127.0.0.1:3000/chat" },
        true,
        true,
      ),
    ).toEqual({
      webSocket: "ws://127.0.0.1:3000/api/ss/ws",
      webTransport: "https://127.0.0.1:9443/api/ss/wt",
      ticket: "http://127.0.0.1:3000/api/ss/wt/ticket",
    });
  });

  it("skips WT without a secure context or API support", () => {
    expect(
      resolveSSConnectorURLs(
        "/api/ss/ws",
        {},
        { href: "https://site.example/chat" },
        false,
        true,
      ),
    ).toEqual({ webSocket: "wss://site.example/api/ss/ws" });
    expect(
      resolveSSConnectorURLs(
        "/api/ss/ws",
        {},
        { href: "https://site.example/chat" },
        true,
        false,
      ),
    ).toEqual({ webSocket: "wss://site.example/api/ss/ws" });
  });

  it("uses a one-time Authorization header, protocols and DER hashes", async () => {
    const write = vi.fn();
    const closeWriter = vi.fn(async () => {});
    const cancelReader = vi.fn(async () => {});
    const close = vi.fn();
    let constructorOptions: Record<string, unknown> | undefined;
    class MockWebTransport {
      readonly ready = Promise.resolve();
      readonly closed = new Promise<never>(() => {});
      readonly protocol = SS_WEBTRANSPORT_PROTOCOL;
      constructor(
        readonly url: string,
        options?: Record<string, unknown>,
      ) {
        constructorOptions = options;
      }
      async createBidirectionalStream() {
        return {
          writable: {
            getWriter: () => ({
              write,
              close: closeWriter,
            }),
          },
          readable: {
            getReader: () => ({
              read: () => new Promise<never>(() => {}),
              cancel: cancelReader,
            }),
          },
        };
      }
      close = close;
    }
    vi.stubGlobal("WebTransport", MockWebTransport);
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ ticket: "single-use-ticket" }),
    }));
    vi.stubGlobal("fetch", fetchMock);

    const connection = await openSSWebTransport(
      "https://127.0.0.1:9443/api/ss/wt",
      "http://127.0.0.1:3000/api/ss/wt/ticket",
      { webTransportCertificateHashes: [HASH] },
      { onFrame: () => {}, onClose: () => {} },
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "http://127.0.0.1:3000/api/ss/wt/ticket",
      expect.objectContaining({ method: "POST", credentials: "include" }),
    );
    expect(constructorOptions).toMatchObject({
      allowPooling: false,
      requireUnreliable: false,
      protocols: [SS_WEBTRANSPORT_PROTOCOL],
      headers: { Authorization: "Bearer single-use-ticket" },
    });
    const hashes = constructorOptions?.serverCertificateHashes as Array<{
      algorithm: string;
      value: Uint8Array;
    }>;
    expect(hashes[0].algorithm).toBe("sha-256");
    expect(hashes[0].value).toHaveLength(32);
    expect([...hashes[0].value.slice(0, 4)]).toEqual([0, 1, 2, 3]);

    await connection.send('{"msgId":"wt"}');
    const frame = write.mock.calls[0][0] as Uint8Array;
    expect(new SSWebTransportFrameDecoder().push(frame)).toEqual([
      '{"msgId":"wt"}',
    ]);
    connection.close();
    expect(close).toHaveBeenCalledOnce();
    expect(closeWriter).toHaveBeenCalledOnce();
    expect(cancelReader).toHaveBeenCalledOnce();
  });

  it("aborts a ready WT whose first stream never becomes available", async () => {
    const close = vi.fn();
    class PendingStreamWebTransport {
      readonly ready = Promise.resolve();
      readonly closed = new Promise<never>(() => {});
      createBidirectionalStream() {
        return new Promise<never>(() => {});
      }
      close() {
        close();
      }
    }
    vi.stubGlobal("WebTransport", PendingStreamWebTransport);
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      json: async () => ({ ticket: "ticket" }),
    })));
    const controller = new AbortController();
    const opening = openSSWebTransport(
      "https://site.example:443/api/ss/wt",
      "https://site.example/api/ss/wt/ticket",
      {},
      { onFrame: () => {}, onClose: () => {} },
      controller.signal,
    );
    void opening.catch(() => {});
    for (let index = 0; index < 10; index++) await Promise.resolve();
    controller.abort();
    expect(close).toHaveBeenCalledOnce();
  });

  it("closes the underlying session after a stream read failure", async () => {
    const close = vi.fn();
    class FailingWebTransport {
      readonly ready = Promise.resolve();
      readonly closed = new Promise<never>(() => {});
      readonly protocol = SS_WEBTRANSPORT_PROTOCOL;
      async createBidirectionalStream() {
        return {
          writable: {
            getWriter: () => ({ write: vi.fn(), close: vi.fn(async () => {}) }),
          },
          readable: {
            getReader: () => ({
              read: vi.fn(async () => {
                throw new Error("synthetic stream failure");
              }),
              cancel: vi.fn(async () => {}),
            }),
          },
        };
      }
      close() {
        close();
      }
    }
    vi.stubGlobal("WebTransport", FailingWebTransport);
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      json: async () => ({ ticket: "ticket" }),
    })));
    let connection: Awaited<ReturnType<typeof openSSWebTransport>> | null = null;
    const closed = vi.fn();
    connection = await openSSWebTransport(
      "https://site.example:443/api/ss/wt",
      "https://site.example/api/ss/wt/ticket",
      {},
      { onFrame: () => {}, onClose: closed },
    );
    for (let index = 0; index < 10; index++) await Promise.resolve();
    expect(closed).toHaveBeenCalledOnce();
    // The core always calls close after its close notification, including when
    // the stream failed before the open continuation adopted the connection.
    connection.close();
    expect(close).toHaveBeenCalledOnce();
  });

  it("fails closed on a ticket endpoint error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 401 })),
    );
    await expect(
      openSSWebTransport(
        "https://site.example/api/ss/wt",
        "https://site.example/api/ss/wt/ticket",
        {},
        { onFrame: () => {}, onClose: () => {} },
      ),
    ).rejects.toThrow("401");
  });
});
