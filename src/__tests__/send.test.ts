// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRelayChannel, RelaySendError, type RelayChannelOptions } from "../index";

/**
 * What happens to a frame the relay does not accept.
 *
 * A relay that cannot get at its queues in time answers `503 {"error":"relay_busy"}`
 * with `Retry-After`: the frame was NOT accepted, so sending it again is safe. Every
 * other failure leaves that open, and a resent tool call may run twice.
 */

type Answer = () => Promise<Response>;

const ok: Answer = async () => new Response('{"ok":true}', { status: 200 });
const busy =
  (headers: Record<string, string> = { "Retry-After": "1" }): Answer =>
  async () =>
    new Response('{"error":"relay_busy"}', { status: 503, headers });

/** A relay that gives these answers in order, then accepts everything. */
function relay(answers: Answer[], options: Partial<RelayChannelOptions> = {}) {
  const posted: string[] = [];
  const errors: unknown[] = [];
  const fetchImpl = vi.fn((_url: unknown, init?: RequestInit) => {
    posted.push(String(init?.body));
    return (answers.shift() ?? ok)();
  });
  const { channel } = createRelayChannel({
    baseUrl: "/agent-relay",
    session: "s1",
    token: "tok",
    onFrame: () => {},
    onError: (e) => errors.push(e),
    fetchImpl: fetchImpl as unknown as typeof fetch,
    ...options,
  });
  return { send: (frame: string) => channel.sendToRemote(frame), posted, errors };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const settle = () => vi.advanceTimersByTimeAsync(0);

describe("a frame refused with 503 relay_busy", () => {
  it("is sent again, no sooner than Retry-After", async () => {
    const r = relay([busy({ "Retry-After": "3" })]);
    r.send("a");
    await vi.advanceTimersByTimeAsync(2999);
    expect(r.posted).toEqual(["a"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(r.posted).toEqual(["a", "a"]);
    expect(r.errors).toEqual([]);
  });

  it("honours a Retry-After given as a date", async () => {
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const r = relay([busy({ "Retry-After": "Thu, 01 Jan 2026 00:00:04 GMT" })]);
    r.send("a");
    await vi.advanceTimersByTimeAsync(3999);
    expect(r.posted).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(r.posted).toHaveLength(2);
  });

  it("backs off when there is no Retry-After", async () => {
    const r = relay([busy({}), busy({}), busy({})], { sendRetry: { baseDelayMs: 100 } });
    r.send("a");
    await settle();
    await vi.advanceTimersByTimeAsync(100);
    expect(r.posted).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(199);
    expect(r.posted).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(r.posted).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(400);
    expect(r.posted).toHaveLength(4);
  });

  it("is not overtaken by a later frame", async () => {
    const r = relay([busy(), busy()]);
    r.send("a");
    r.send("b");
    r.send("c");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(r.posted).toEqual(["a", "a", "a", "b", "c"]);
  });

  it("is given up after the last attempt, reported, and the next frame goes out", async () => {
    const r = relay([busy(), busy(), busy()], { sendRetry: { attempts: 3 } });
    r.send("a");
    r.send("b");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(r.posted).toEqual(["a", "a", "a", "b"]);
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toBeInstanceOf(RelaySendError);
    expect(r.errors[0]).toMatchObject({ code: "relay_busy", status: 503, attempts: 3, frame: "a" });
  });

  it("defaults to five attempts", async () => {
    const r = relay(Array.from({ length: 20 }, () => busy()));
    r.send("a");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(r.posted).toHaveLength(5);
  });

  it("is given up at once when Retry-After is longer than maxDelayMs", async () => {
    const r = relay([busy({ "Retry-After": "3600" })]);
    r.send("a");
    await settle();
    expect(r.errors[0]).toMatchObject({ code: "relay_busy", attempts: 1 });
  });
});

describe("a frame is never sent twice when the relay may have accepted it", () => {
  it.each([
    ["400", 400, '{"error":"invalid_frame"}'],
    ["401", 401, '{"error":"invalid_token"}'],
    ["429", 429, '{"error":"relay_busy"}'],
    ["500", 500, '{"error":"relay_busy"}'],
    ["503 from a proxy", 503, "<html>Service Unavailable</html>"],
    ["503 with another error", 503, '{"error":"maintenance"}'],
  ])("%s is reported, not resent", async (_name, status, body) => {
    const r = relay([async () => new Response(body, { status, headers: { "Retry-After": "1" } })]);
    r.send("a");
    r.send("b");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(r.posted).toEqual(["a", "b"]);
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toMatchObject({ code: "rejected", status, attempts: 1, frame: "a" });
  });

  it("a network error reaches onError unchanged, as before, and is not resent", async () => {
    const reset = new TypeError("Failed to fetch");
    const r = relay([() => Promise.reject(reset)]);
    r.send("a");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(r.posted).toEqual(["a"]);
    expect(r.errors).toEqual([reset]);
  });

  it("a network error on a retry ends the retries", async () => {
    const r = relay([busy(), () => Promise.reject(new TypeError("reset"))]);
    r.send("a");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(r.posted).toEqual(["a", "a"]);
    expect(r.errors).toHaveLength(1);
  });

  it("a POST that never answers is given up after sendTimeoutMs and does not block the next", async () => {
    const r = relay([() => new Promise(() => {})], { sendTimeoutMs: 2000 });
    r.send("a");
    r.send("b");
    await vi.advanceTimersByTimeAsync(1999);
    expect(r.posted).toEqual(["a"]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(r.posted).toEqual(["a", "b"]);
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toMatchObject({ code: "timeout", frame: "a" });
  });
});

describe("keepalive", () => {
  it.each([
    ["a small frame", "{}", true],
    ["exactly 32 KiB", "x".repeat(32 * 1024), true],
    ["one byte more", "x".repeat(32 * 1024 + 1), false],
    ["over the 64 KiB a browser allows", "x".repeat(70 * 1024), false],
    // 20 000 characters but 40 000 bytes: the limit is on what goes over the wire.
    ["few characters, many bytes", "é".repeat(20_000), false],
  ])("%s", (_name, body, keepalive) => {
    let init: RequestInit | undefined;
    const fetchImpl = (_url: unknown, asked?: RequestInit) => {
      init = asked;
      return ok();
    };
    relay([], { fetchImpl: fetchImpl as typeof fetch }).send(body);
    expect({ keepalive: init?.keepalive, body: init?.body }).toEqual({ keepalive, body });
  });
});

describe("the queue behind a slow relay", () => {
  it("is bounded: a frame over maxQueuedFrames is refused and reported", async () => {
    const r = relay([() => new Promise(() => {})], { maxQueuedFrames: 2, sendTimeoutMs: 1000 });
    for (const f of ["a", "b", "c", "d"]) r.send(f);
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toMatchObject({ code: "queue_full", attempts: 0, frame: "d" });
    await vi.advanceTimersByTimeAsync(5000);
    expect(r.posted).toEqual(["a", "b", "c"]);
  });

  it("survives an onError that throws", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = relay([async () => new Response("", { status: 500 })], {
      onError: () => {
        throw new Error("host bug");
      },
    });
    r.send("a");
    r.send("b");
    await settle();
    expect(r.posted).toEqual(["a", "b"]);
    expect(logged).toHaveBeenCalled();
    logged.mockRestore();
  });

  it("starts the first POST inside the call, so a page that is unloading still sends it", () => {
    const r = relay([]);
    r.send("a");
    expect(r.posted).toEqual(["a"]);
  });
});
