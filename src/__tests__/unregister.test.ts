// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { createRelayChannel } from "../index";

const token = "invented-cleanup-token";
let nextOrigin = 0;
function setup(allowQueryFallback = false, reply?: (url: URL, init: RequestInit) => Promise<Response>) {
  const onWarning = vi.fn();
  const onError = vi.fn();
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
    reply ? reply(new URL(String(input)), init ?? {}) : new Response(null, { status: 204 }));
  const handle = createRelayChannel({
    baseUrl: `https://cleanup-${++nextOrigin}.example.test/relay`, session: "example-session", token,
    tokenTransport: "header", allowQueryFallback, onWarning, onError, onFrame: vi.fn(), fetchImpl,
  });
  return { handle, fetchImpl, onWarning, onError };
}

describe("explicit unregister teardown", () => {
  it("works once after stop, preserves extra headers and cannot override authorization", async () => {
    const { handle, fetchImpl } = setup();
    handle.stop();
    const first = handle.unregister({ "x-csrf-token": "invented-csrf", Authorization: "Bearer wrong" });
    const second = handle.unregister({ authorization: "Bearer also-wrong" });
    expect(second).toBe(first);
    await first;
    expect(fetchImpl).toHaveBeenCalledOnce();
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toMatch(/\/example-session\/unregister$/);
    expect(String(url)).not.toContain(token);
    expect(init?.method).toBe("POST");
    expect(init?.redirect).toBe("manual");
    expect(new Headers(init?.headers).get("x-csrf-token")).toBe("invented-csrf");
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${token}`);
    await expect(handle.postFrame("{}")).rejects.toThrow("stopped");
    await handle.start();
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it.each([false, true])("after stop legacy negotiation is explicit (fallback=%s)", async (enabled) => {
    const { handle, fetchImpl, onWarning } = setup(enabled, async (url) =>
      new Response(null, { status: url.searchParams.has("token") ? 204 : 401 }));
    handle.stop();
    await handle.unregister();
    expect(fetchImpl).toHaveBeenCalledTimes(enabled ? 2 : 1);
    expect(onWarning).toHaveBeenCalledTimes(enabled ? 1 : 0);
    for (const [url, init] of fetchImpl.mock.calls) {
      const query = new URL(String(url)).searchParams.has("token");
      expect(query).toBe(enabled && url === fetchImpl.mock.calls[1]?.[0]);
      expect(new Headers(init?.headers).get("authorization")).toBe(query ? null : `Bearer ${token}`);
    }
    if (enabled) {
      const warning = onWarning.mock.calls[0]![0];
      expect(warning).toContain("servers and proxies may log");
      expect(warning).not.toContain(token);
      expect(warning).not.toContain("https://");
    }
  });

  it("reuses the send leg's legacy decision and warns only once", async () => {
    const { handle, fetchImpl, onWarning } = setup(true, async (url) =>
      new Response(null, { status: url.searchParams.has("token") ? 204 : 401 }));
    expect((await handle.postFrame("{}")).status).toBe(204);
    handle.stop();
    await handle.unregister();
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(new URL(String(fetchImpl.mock.calls[2]![0])).searchParams.get("token")).toBe(token);
    expect(onWarning).toHaveBeenCalledOnce();
  });

  it.each(["Bearer challenge", "prior acceptance"])("never downgrades after %s", async (protection) => {
    const { handle, fetchImpl, onWarning } = setup(true, async (url) =>
      new Response(null, url.pathname.endsWith("/outbox")
        ? { status: 204 }
        : { status: 401, headers: protection === "Bearer challenge" ? { "WWW-Authenticate": "Bearer" } : {} }));
    if (protection === "prior acceptance") await handle.postFrame("{}");
    handle.stop();
    await handle.unregister();
    expect(fetchImpl).toHaveBeenCalledTimes(protection === "prior acceptance" ? 2 : 1);
    expect(fetchImpl.mock.calls.every(([url]) => !String(url).includes("token="))).toBe(true);
    expect(onWarning).not.toHaveBeenCalled();
  });

  it("settles without surfacing a missing relay or its credential-bearing exception", async () => {
    const { handle, fetchImpl, onError } = setup(true, async () => { throw new Error(`gone https://example.test/${token}`); });
    handle.stop();
    await expect(handle.unregister()).resolves.toBeUndefined();
    await expect(handle.unregister()).resolves.toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
  });

  it("bounds teardown even when a fetch implementation ignores abort", async () => {
    vi.useFakeTimers();
    try {
      let signal: AbortSignal | undefined;
      const handle = createRelayChannel({
        baseUrl: "https://deadline.example.test/relay", session: "example", token,
        tokenTransport: "header", unregisterTimeoutMs: 25, onFrame: vi.fn(),
        fetchImpl: async (_url, init) => { signal = init?.signal ?? undefined; return new Promise(() => {}); },
      });
      handle.stop();
      const done = handle.unregister();
      await vi.advanceTimersByTimeAsync(25);
      await expect(done).resolves.toBeUndefined();
      expect(signal?.aborted).toBe(true);
    } finally { vi.useRealTimers(); }
  });
});
