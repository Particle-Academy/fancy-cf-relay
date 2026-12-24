// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRelayChannel, type RelayChannelOptions } from "../index";

/**
 * `start()` takes effect once and `stop()` is final, whatever is under way.
 *
 * A channel feeds frames to an MCP server, so a second receive leg runs every tool call
 * twice, and a leg left over after `stop()` goes on running them. The fakes keep EVERY
 * stream and request ever opened, and ignore `close()` and abort signals: what arrives
 * late must be refused by the channel, not by a well-behaved browser.
 */

class Stream {
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  readyState = 0;
  closed = false;
  private listeners: Array<(ev: { data: string }) => void> = [];
  constructor(readonly url: string) {}
  addEventListener(_type: string, listener: (ev: { data: string }) => void) {
    this.listeners.push(listener);
  }
  frame(data: string) {
    for (const l of this.listeners) l({ data });
  }
  close() {
    this.closed = true;
  }
}

interface Pending {
  url: string;
  signal?: AbortSignal | null;
  answer: (response: unknown) => void;
  fail: (error: unknown) => void;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const busy = () => new Response('{"error":"relay_busy"}', { status: 503 });
const cloudflare = () => new Response(null, { headers: { "cf-ray": "x" } });
const plain = () => new Response(null);

function setup(transport: RelayChannelOptions["transport"], options: Partial<RelayChannelOptions> = {}) {
  const streams: Stream[] = [];
  const probes: Pending[] = [];
  const polls: Pending[] = [];
  const posts: Pending[] = [];
  const events: string[] = [];

  const handle = createRelayChannel({
    baseUrl: "/agent-relay",
    session: "s1",
    token: "tok",
    transport,
    detectUrl: "https://app.example.com",
    onFrame: (f) => events.push(`frame ${f}`),
    onOpen: (mode) => events.push(`open ${mode}`),
    onError: (e) => events.push(`error ${e instanceof Error ? e.message : String(e)}`),
    onClose: () => events.push("close"),
    fetchImpl: ((url: string, init?: RequestInit) =>
      new Promise((answer, fail) => {
        const list = init?.method === "HEAD" ? probes : init?.method === "POST" ? posts : polls;
        list.push({ url: String(url), signal: init?.signal, answer: answer as Pending["answer"], fail });
      })) as unknown as typeof fetch,
    EventSourceImpl: class extends Stream {
      constructor(url: string) {
        super(url);
        streams.push(this);
      }
    } as unknown as typeof EventSource,
    ...options,
  });
  return { handle, streams, probes, polls, posts, events };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());
const settle = () => vi.advanceTimersByTimeAsync(0);
/** Longer than every backoff and the 8 s wait for a stream to open. */
const longWait = () => vi.advanceTimersByTimeAsync(60_000);

describe("start() takes effect once", () => {
  it.each([
    ["sse", undefined, 1, 0],
    ["longpoll", undefined, 0, 1],
    ["auto", plain, 1, 0],
    ["auto", cloudflare, 0, 1],
  ] as const)("%s, called twice in one tick and again later (case %#)", async (transport, probe, streams, polls) => {
    const c = setup(transport);
    const first = c.handle.start();
    const second = c.handle.start();
    const detect = () => {
      if (probe) for (const p of c.probes) p.answer(probe());
    };
    detect();
    await Promise.all([first, second]);
    void c.handle.start();
    detect();
    await settle();
    expect([c.streams.length, c.polls.length]).toEqual([streams, polls]);
    expect(c.probes.length).toBe(probe ? 1 : 0);
  });

  it("a second call resolves when the channel has started, like the first", async () => {
    const c = setup("auto");
    void c.handle.start();
    let resolved = false;
    void c.handle.start().then(() => (resolved = true));
    await settle();
    expect(resolved).toBe(false);
    for (const p of c.probes) p.answer(plain());
    await settle();
    expect(resolved).toBe(true);
    expect(c.handle.mode).toBe("sse");
  });

  it("delivers one frame once, whichever streams were opened", async () => {
    const c = setup("sse");
    await c.handle.start();
    await c.handle.start();
    for (const s of c.streams) s.frame("a");
    expect(c.events).toEqual(["frame a"]);
  });
});

it.each(["sse", "longpoll", "auto"] as const)("%s: createRelayChannel() alone opens nothing and calls nothing back", async (transport) => {
  const c = setup(transport);
  await longWait();
  expect([c.streams.length, c.polls.length, c.probes.length, c.posts.length]).toEqual([0, 0, 0, 0]);
  expect(c.events).toEqual([]);
});

describe("stop() is final", () => {
  it.each(["sse", "longpoll", "auto"] as const)("%s: stopped before start(), nothing opens", async (transport) => {
    const c = setup(transport);
    c.handle.stop();
    const started = c.handle.start();
    for (const p of c.probes) p.answer(plain());
    await started;
    await longWait();
    expect([c.streams.length, c.polls.length, c.probes.length]).toEqual([0, 0, 0]);
    expect(c.handle.mode).toBeNull();
  });

  it.each([
    ["Cloudflare", cloudflare],
    ["no Cloudflare", plain],
  ])("stopped during detection (%s), nothing opens", async (_name, probe) => {
    const c = setup("auto");
    const started = c.handle.start();
    c.handle.stop();
    c.probes[0].answer(probe());
    await started;
    await longWait();
    expect([c.streams.length, c.polls.length]).toEqual([0, 0]);
    expect(c.events).toEqual(["close"]);
  });

  it("stopped during a detection that fails, nothing opens", async () => {
    const c = setup("auto");
    const started = c.handle.start();
    c.handle.stop();
    c.probes[0].fail(new Error("offline"));
    await started;
    await longWait();
    expect([c.streams.length, c.polls.length]).toEqual([0, 0]);
  });

  it.each(["sse", "longpoll"] as const)("%s: start() after stop() opens nothing", async (transport) => {
    const c = setup(transport);
    await c.handle.start();
    c.handle.stop();
    await c.handle.start();
    await longWait();
    expect(c.streams.length + c.polls.length).toBe(1);
  });

  it("closes every stream and aborts every poll that was opened", async () => {
    const sse = setup("sse");
    void sse.handle.start();
    void sse.handle.start();
    sse.handle.stop();
    expect(sse.streams.map((s) => s.closed)).toEqual(sse.streams.map(() => true));

    const poll = setup("longpoll");
    void poll.handle.start();
    void poll.handle.start();
    poll.handle.stop();
    expect(poll.polls.map((p) => p.signal?.aborted)).toEqual(poll.polls.map(() => true));
  });

  it("fires onClose once, for stop() twice and for a transport that closes too", () => {
    const c = setup("sse");
    c.handle.channel.onClose?.(); // what RelayTransport.close() does
    c.handle.stop();
    c.handle.stop();
    expect(c.events).toEqual(["close"]);
  });

  it("can be called from onClose", () => {
    let calls = 0;
    const c = setup("sse", {
      onClose: () => {
        calls += 1;
        if (calls < 5) c.handle.stop();
      },
    });
    c.handle.stop();
    expect(calls).toBe(1);
  });
});

describe("after stop(), a stream", () => {
  it("that opens, delivers or errors is not heard, and starts no poll", async () => {
    const c = setup("sse");
    await c.handle.start();
    const [s] = c.streams;
    c.handle.stop();
    s.onopen?.();
    s.frame("late");
    s.readyState = 2;
    s.onerror?.();
    s.onerror?.();
    await longWait();
    expect(c.events).toEqual(["close"]);
    expect(c.polls.length).toBe(0);
  });

  it("that had been given up for long-poll is not heard either, before stop() or after", async () => {
    const c = setup("sse");
    await c.handle.start();
    const [s] = c.streams;
    s.onerror?.();
    s.onerror?.();
    expect(c.polls.length).toBe(1);
    s.onopen?.();
    s.frame("late");
    c.handle.stop();
    s.frame("later");
    expect(c.events).toEqual(["close"]);
  });
});

describe("after stop(), a poll", () => {
  const started = async (options: Partial<RelayChannelOptions> = {}) => {
    const c = setup("longpoll", options);
    await c.handle.start();
    return c;
  };

  it("that answers is not heard", async () => {
    const c = await started();
    c.handle.stop();
    c.polls[0].answer(json({ subscriber: "a", frames: ["late"] }));
    await longWait();
    expect(c.events).toEqual(["close"]);
    expect(c.polls.length).toBe(1);
  });

  it("whose body is still being read is not heard", async () => {
    const c = await started();
    let read!: (body: unknown) => void;
    c.polls[0].answer({ ok: true, json: () => new Promise((resolve) => (read = resolve)) });
    await settle();
    c.handle.stop();
    read({ subscriber: "a", frames: ["late"] });
    await longWait();
    expect(c.events).toEqual(["close"]);
  });

  it.each([
    ["is refused", (p: Pending) => p.answer(json({}, 500))],
    ["fails", (p: Pending) => p.fail(new Error("offline"))],
  ])("that %s reports nothing", async (_name, end) => {
    const c = await started();
    c.handle.stop();
    end(c.polls[0]);
    await longWait();
    expect(c.events).toEqual(["close"]);
    expect(c.polls.length).toBe(1);
  });

  it("is not made again after a backoff", async () => {
    const c = await started();
    c.polls[0].answer(json({}, 500));
    await settle();
    c.handle.stop();
    await longWait();
    expect(c.polls.length).toBe(1);
    expect(c.events).toEqual(["error relay poll 500", "close"]);
  });

  it("delivers no more of a batch once onFrame has stopped the channel", async () => {
    const got: string[] = [];
    const c = await started({
      onFrame: (f) => {
        got.push(f);
        c.handle.stop();
      },
    });
    c.polls[0].answer(json({ subscriber: "a", frames: ["1", "2", "3"] }));
    await longWait();
    expect(got).toEqual(["1"]);
    expect(c.polls.length).toBe(1);
  });

  it("delivers nothing once onOpen has stopped the channel", async () => {
    const c = await started({ onOpen: () => c.handle.stop() });
    c.polls[0].answer(json({ subscriber: "a", frames: ["1"] }));
    await longWait();
    expect(c.events).toEqual(["close"]);
  });

  it("is not made again when onError stops the channel while it is starting", async () => {
    let tries = 0;
    const c = setup("longpoll", {
      fetchImpl: (() => {
        tries += 1;
        throw new Error("no network");
      }) as unknown as typeof fetch,
      onError: () => c.handle.stop(),
    });
    await c.handle.start();
    await longWait();
    expect(tries).toBe(1);
  });
});

describe("after stop(), sending", () => {
  it("posts nothing new", async () => {
    const c = setup("sse");
    c.handle.stop();
    c.handle.channel.sendToRemote({ id: 1 });
    await longWait();
    expect(c.posts.length).toBe(0);
  });

  it("drops the frames that were waiting", async () => {
    const c = setup("sse");
    c.handle.channel.sendToRemote("1");
    c.handle.channel.sendToRemote("2");
    c.handle.stop();
    c.posts[0].answer(json({ ok: true }));
    await longWait();
    expect(c.posts.length).toBe(1);
  });

  it("does not retry, from the backoff or from an answer that was still to come", async () => {
    const waiting = setup("sse");
    waiting.handle.channel.sendToRemote("1");
    waiting.posts[0].answer(busy());
    await settle();
    waiting.handle.stop();
    await longWait();
    expect(waiting.posts.length).toBe(1);

    const inFlight = setup("sse");
    inFlight.handle.channel.sendToRemote("1");
    inFlight.handle.stop();
    inFlight.posts[0].answer(busy());
    await longWait();
    expect(inFlight.posts.length).toBe(1);
  });

  it.each([
    ["refused", (p: Pending) => p.answer(json({}, 500))],
    ["lost", (p: Pending) => p.fail(new Error("offline"))],
    ["never answered", () => {}],
  ])("reports nothing about a POST that is %s", async (_name, end) => {
    const c = setup("sse");
    c.handle.channel.sendToRemote("1");
    c.handle.stop();
    end(c.posts[0]);
    await longWait();
    expect(c.events).toEqual(["close"]);
  });
});

it("still works while it is running: opens, delivers, polls on, sends", async () => {
  const c = setup("longpoll");
  await c.handle.start();
  c.polls[0].answer(json({ subscriber: "a", frames: ["1", "2"] }));
  await settle();
  c.handle.channel.sendToRemote("out");
  await settle();
  expect(c.events).toEqual(["open longpoll", "frame 1", "frame 2"]);
  expect(c.polls.map((p) => p.url.includes("subscriber=a"))).toEqual([false, true]);
  expect(c.posts.length).toBe(1);
  c.handle.stop();
});
