// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRelayChannel, type RelayChannelOptions } from "../index";
import { fetchSse } from "../fetch-sse";

const token = "made-up-header-credential";
const handles: Array<{ stop(): void }> = [];
afterEach(() => { for (const handle of handles.splice(0)) handle.stop(); vi.useRealTimers(); });

function channel(options: Partial<RelayChannelOptions> = {}) {
  const handle = createRelayChannel({
    baseUrl: "https://relay.example.test/relay", session: "session-test", token,
    transport: "sse", onFrame: () => {}, ...options,
  });
  handles.push(handle);
  return handle;
}

describe("opt-in header token", () => {
  it("receives a frame near the relay's one-MiB default with its SSE framing", async () => {
    const frame = JSON.stringify({ payload: "x".repeat(1024 * 1024 - 80) });
    const frames: string[] = [];
    const errors: unknown[] = [];
    const body = new ReadableStream<Uint8Array>({
      start(writer) { writer.enqueue(new TextEncoder().encode(`event: mcp\ndata: ${frame}\n\n`)); },
    });
    const handle = channel({
      tokenTransport: "header", onFrame: (raw) => frames.push(raw), onError: (error) => errors.push(error),
      fetchImpl: async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
    });
    await handle.start();
    await vi.waitFor(() => expect(frames).toEqual([frame]));
    expect(errors).toEqual([]);
  });

  it("links opening and stop signals without requiring AbortSignal.any", async () => {
    const descriptor = Object.getOwnPropertyDescriptor(AbortSignal, "any");
    Object.defineProperty(AbortSignal, "any", { value: undefined, configurable: true });
    const stopping = new AbortController();
    let linked: AbortSignal | undefined;
    const opened = vi.fn(() => stopping.abort());
    try {
      await fetchSse({
        url: "https://relay.example.test/relay/session-test/events", headers: { authorization: `Bearer ${token}` },
        signal: stopping.signal, maxEventBytes: 1024, openTimeoutMs: 1000,
        fetchImpl: async (_url, init) => {
          linked = init?.signal ?? undefined;
          return new Response(new ReadableStream(), { headers: { "content-type": "text/event-stream" } });
        },
        onOpen: opened, onFrame: vi.fn(), onError: vi.fn(), onFail: vi.fn(),
      });
      expect(opened).toHaveBeenCalledOnce();
      expect(linked?.aborted).toBe(true);
    } finally {
      if (descriptor) Object.defineProperty(AbortSignal, "any", descriptor);
      else Reflect.deleteProperty(AbortSignal, "any");
    }
  });

  it("cancels a parked reader when stopped even if the injected fetch ignores abort", async () => {
    const cancelled = vi.fn();
    const opened = vi.fn();
    const body = new ReadableStream<Uint8Array>({ cancel: cancelled });
    const handle = channel({ tokenTransport: "header", onOpen: opened, fetchImpl: async () => new Response(body, { headers: { "content-type": "text/event-stream" } }) });
    await handle.start();
    await vi.waitFor(() => expect(opened).toHaveBeenCalledOnce());
    handle.stop();
    await vi.waitFor(() => expect(cancelled).toHaveBeenCalledOnce());
  });
  it("fetches SSE with the header and dispatches split UTF-8, CRLF and multiline data", async () => {
    const frames: string[] = [];
    let writer!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start(controller) { writer = controller; } });
    const fetchImpl = vi.fn(async () => new Response(body, { headers: { "content-type": "text/event-stream" } }));
    const handle = channel({ tokenTransport: "header", onFrame: (frame) => frames.push(frame), fetchImpl });
    await handle.start();
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalled());
    const bytes = new TextEncoder().encode('\uFEFFevent: mcp\r\ndata: {"text":\r\ndata: "Zoë 😀"}\r\n\r\nevent: mcp\n\uFEFFdata: phantom\n\n');
    for (const byte of bytes) writer.enqueue(new Uint8Array([byte]));
    await vi.waitFor(() => expect(frames).toEqual(['{"text":\n"Zoë 😀"}']));
    const [address, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(address).not.toContain("token=");
    expect(address).not.toContain(token);
    expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${token}`);
    expect(init.redirect).toBe("manual");
    handle.stop();
    expect(init.signal?.aborted).toBe(true);
  });

  it("sends the header on polls and posts and never leaks through a transport fallback", async () => {
    let polls = 0;
    const fetchImpl = vi.fn(async (address: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") return new Response("{}", { status: 200 });
      if (++polls > 1) return new Promise<Response>(() => {});
      return Response.json({ subscriber: "reader", frames: [] });
    });
    const handle = channel({ transport: "longpoll", tokenTransport: "header", fetchImpl });
    await handle.start();
    handle.channel.sendToRemote({ jsonrpc: "2.0", method: "notifications/example" });
    await vi.waitFor(() => expect(fetchImpl.mock.calls.some(([, init]) => init?.method === "POST")).toBe(true));
    for (const [address, init] of fetchImpl.mock.calls) {
      expect(String(address)).not.toContain("token=");
      expect(String(address)).not.toContain(token);
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${token}`);
    }
  });

  it("keeps header credentials when a failed fetch stream switches to polling", async () => {
    let polls = 0;
    const fetchImpl = vi.fn(async (address: RequestInfo | URL) => {
      if (String(address).includes("/events")) throw new Error("network reset");
      if (++polls > 1) return new Promise<Response>(() => {});
      return Response.json({ subscriber: "reader", frames: [] });
    });
    const opened = vi.fn();
    const handle = channel({ tokenTransport: "header", fetchImpl, onOpen: opened });
    await handle.start();
    await vi.waitFor(() => expect(opened).toHaveBeenCalledWith("longpoll"));
    expect(fetchImpl.mock.calls.some(([address]) => String(address).includes("/events"))).toBe(true);
    expect(fetchImpl.mock.calls.some(([address]) => String(address).includes("/poll"))).toBe(true);
    for (const [address] of fetchImpl.mock.calls) {
      expect(String(address)).not.toContain("token=");
      expect(String(address)).not.toContain(token);
    }
  });

  it("stops on a wrong-header 401, without switching credentials into the query", async () => {
    vi.useFakeTimers();
    const errors: unknown[] = [];
    const fetchImpl = vi.fn(async () => new Response("no", { status: 401, headers: { "WWW-Authenticate": "Bearer" } }));
    const handle = channel({ tokenTransport: "header", fetchImpl, onError: (error) => errors.push(error) });
    await handle.start();
    await vi.advanceTimersByTimeAsync(2000);
    expect(errors).toHaveLength(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [address, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(address).not.toContain("token=");
    expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${token}`);
    const message = String(errors[0]);
    expect(message).toContain("401");
    expect(message).not.toContain(token);
    expect(message).not.toContain("https://relay.example.test");
  });

  it("sanitizes thrown fetch errors and closes an oversized event at the configurable limit", async () => {
    const errors: unknown[] = [];
    const body = new ReadableStream<Uint8Array>({ start(writer) { writer.enqueue(new TextEncoder().encode("data: " + "x".repeat(20))); } });
    const handle = channel({ tokenTransport: "header", maxEventBytes: 16, fetchImpl: async () => new Response(body, { headers: { "content-type": "text/event-stream" } }), onError: (error) => errors.push(error) });
    await handle.start();
    await vi.waitFor(() => expect(errors.length).toBeGreaterThan(0));
    expect(String(errors[0])).toContain("16");
    handle.stop();
    const send = channel({ tokenTransport: "header", fetchImpl: async () => { throw new Error(`failed ${token} https://relay.example.test/full-address`); }, onError: (error) => errors.push(error) });
    send.channel.sendToRemote({ jsonrpc: "2.0", method: "notifications/example" });
    await vi.waitFor(() => expect(errors.length).toBeGreaterThan(1));
    expect(String(errors.at(-1))).not.toContain(token);
    expect(String(errors.at(-1))).not.toContain("https://relay.example.test");
  });
});
