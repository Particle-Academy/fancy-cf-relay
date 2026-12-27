/**
 * @particle-academy/fancy-cf-relay
 *
 * A CDN-safe browser relay channel for agent-integrations' `RelayTransport`.
 * The MCP relay's receive leg is normally a long-lived SSE stream — which a
 * Cloudflare HTTP/3 (QUIC) edge resets (`net::ERR_QUIC_PROTOCOL_ERROR`), killing
 * agent connect-and-drive. This channel keeps SSE where it works and transparently
 * uses **long-poll** (short requests that QUIC is happy with) where it doesn't —
 * auto-detecting Cloudflare via the `cf-ray` header and falling back if SSE errors.
 *
 *   const handle = createRelayChannel({ baseUrl: "/agent-relay", session, token, onFrame });
 *   attachRelay(server, handle.channel);   // agent-integrations
 *   await handle.start();
 *   // …later
 *   handle.stop();         // for good: a new session needs a new channel
 *
 * Zero runtime deps; uses only `fetch` + `EventSource`.
 */
import type {
  RelayChannel,
  RelayChannelHandle,
  RelayChannelOptions,
  TransportMode,
} from "./types";
import { isBehindCloudflare } from "./detect";
import { FrameSender } from "./frame-sender";
import { fetchSse } from "./fetch-sse";
import { headerFetch, headerRefusal } from "./token-auth";

/** Lets callers refuse older peers before any credential-bearing request. */
export const supportsHeaderTokens = true;

export type {
  RelayChannel,
  RelayChannelHandle,
  RelayChannelOptions,
  TransportMode,
} from "./types";
export { isBehindCloudflare } from "./detect";
export {
  RelaySendError,
  type RelaySendErrorCode,
  type RelaySendLimits,
  type RelaySendRetryOptions,
} from "./frame-sender";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const trimRight = (s: string): string => {
  // Linear trailing-slash trim — avoids the polynomial backtracking of /\/+$/.
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 47 /* "/" */) end -= 1;
  return s.slice(0, end);
};
const enc = encodeURIComponent;

/**
 * The largest body sent with `keepalive`, which lets a POST outlive the page.
 *
 * Fetch allows 64 KiB of keepalive bodies in flight for the whole page and fails a
 * request over it with a network error. Half of that leaves room for the other
 * keepalive requests a page makes, whose sizes cannot be seen from here.
 */
const KEEPALIVE_MAX_BYTES = 32 * 1024;

const fitsKeepalive = (body: string): boolean =>
  // UTF-8 is never shorter than the string, so a long one needs no encoding to know.
  body.length <= KEEPALIVE_MAX_BYTES && new TextEncoder().encode(body).length <= KEEPALIVE_MAX_BYTES;

/**
 * Open the SSE receive leg. Calls `onFail` (once) if it can't deliver. Nothing is called
 * after that, or once `signal` is aborted.
 */
function startSse(
  url: string,
  ES: typeof EventSource,
  signal: AbortSignal,
  onFrame: (raw: string) => void,
  onOpen: () => void,
  onFail: () => void,
): void {
  const es = new ES(url);
  let gotFrame = false;
  let opened = false;
  let errors = 0;
  let done = false;

  const end = (): void => {
    done = true;
    clearTimeout(timer);
    try {
      es.close();
    } catch {
      /* ignore */
    }
  };
  const fail = (): void => {
    if (done) return;
    end();
    onFail();
  };

  // Never connected at all (a Cloudflare/QUIC edge that won't open) → fall back.
  const timer = setTimeout(() => {
    if (!opened && !gotFrame) fail();
  }, 8000);

  es.onopen = (): void => {
    if (done) return;
    opened = true;
    onOpen();
  };
  es.addEventListener("mcp", (ev: MessageEvent): void => {
    if (done) return;
    gotFrame = true;
    errors = 0;
    clearTimeout(timer);
    onFrame(String(ev.data));
  });
  es.onerror = (): void => {
    errors += 1;
    // Connected-then-reset loops (the classic CF HTTP/3 SSE symptom) or a worker
    // that gave up: bail to long-poll. A healthy stream that has delivered frames
    // is left alone — EventSource handles its own transient reconnects.
    if (!gotFrame && (errors >= 2 || es.readyState === 2 /* CLOSED */)) fail();
  };

  signal.addEventListener("abort", end, { once: true });
}

/**
 * Open the long-poll receive leg. Resilient: backs off + retries on errors. Nothing is
 * called once `signal` is aborted, which is checked after every wait and every callback:
 * an injected `fetch` may ignore the signal, and a callback may be what aborts it.
 */
function startLongPoll(
  base: string,
  session: string,
  token: string,
  direction: string,
  waitMs: number,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
  onFrame: (raw: string) => void,
  onOpen: () => void,
  onError: (err: unknown) => void,
  headerToken = false,
): void {
  let subscriber = "";
  let opened = false;

  void (async (): Promise<void> => {
    let backoff = 500;
    while (!signal.aborted) {
      const u =
        `${base}/${enc(session)}/poll?${headerToken ? "" : `token=${enc(token)}&`}direction=${enc(direction)}&wait=${waitMs}` +
        (subscriber ? `&subscriber=${enc(subscriber)}` : "");
      try {
        const res = await fetchImpl(u, { signal, cache: "no-store", ...(headerToken ? { headers: { authorization: `Bearer ${token}` }, redirect: "manual" as const } : {}) });
        if (signal.aborted) return;
        if (!res.ok) {
          onError(headerToken && res.status === 401 ? headerRefusal() : new Error(`relay poll ${res.status}`));
          if (headerToken && [401, 403, 410].includes(res.status)) return;
          await sleep(backoff);
          backoff = Math.min(backoff * 2, 5000);
          continue;
        }
        const data = (await res.json()) as { subscriber?: string; frames?: unknown[] };
        if (signal.aborted) return;
        if (typeof data.subscriber === "string") subscriber = data.subscriber;
        if (!opened) {
          opened = true;
          onOpen();
        }
        for (const f of data.frames ?? []) {
          if (signal.aborted) return;
          onFrame(typeof f === "string" ? f : JSON.stringify(f));
        }
        backoff = 500; // healthy round-trip → reset the backoff
      } catch (err) {
        if (signal.aborted) return;
        onError(headerToken ? new Error("relay receive request failed") : err);
        await sleep(backoff);
        backoff = Math.min(backoff * 2, 5000);
      }
    }
  })();
}

/**
 * Build a CDN-safe relay channel. Returns a handle whose `.channel` plugs into
 * agent-integrations' `attachRelay(server, channel)`; call `start()` to open the
 * receive leg and `stop()` to tear it down. Each works once, and `stop()` is final:
 * see {@link RelayChannelHandle}.
 */
export function createRelayChannel(options: RelayChannelOptions): RelayChannelHandle {
  const base = trimRight(options.baseUrl);
  const { session, token } = options;
  const headerToken = options.tokenTransport === "header";
  if (headerToken && (!/^[A-Za-z0-9._~+\/-]+=*$/.test(token) || /[?#]/.test(base))) {
    throw new Error("relay header mode requires a valid Bearer token and a credential-free base address");
  }
  // The relay accepts up to one MiB per session by default. Leave room for
  // the SSE field names, delimiters and metadata around a frame of that size.
  const maxEventBytes = options.maxEventBytes ?? 2 * 1024 * 1024;
  const sseOpenTimeoutMs = options.sseOpenTimeoutMs ?? 8000;
  const unregisterTimeoutMs = options.unregisterTimeoutMs ?? 5000;
  if (!Number.isSafeInteger(unregisterTimeoutMs) || unregisterTimeoutMs < 0) throw new Error("invalid relay unregister limit");
  if (headerToken && (!Number.isSafeInteger(maxEventBytes) || maxEventBytes < 1 || !Number.isSafeInteger(sseOpenTimeoutMs) || sseOpenTimeoutMs < 0)) {
    throw new Error("invalid relay event or opening limit");
  }
  const transport = options.transport ?? "auto";
  const receiveDirection = options.receiveDirection ?? "inbound";
  const sendPath = options.sendPath ?? "outbox";
  const waitMs = options.pollWaitMs ?? 20000;
  const fetchImpl =
    options.fetchImpl ?? (typeof fetch !== "undefined" ? fetch.bind(globalThis) : undefined);
  const ES = options.EventSourceImpl ?? (typeof EventSource !== "undefined" ? EventSource : undefined);

  let mode: TransportMode | null = null;
  /** Aborted by `stop()`. Everything that opens, waits or calls back asks this first. */
  const stopping = new AbortController();
  const stopped = stopping.signal;
  const authentication = fetchImpl && headerToken ? headerFetch({
    base, token, fetchImpl, stopped, allowQueryFallback: options.allowQueryFallback === true, onWarning: options.onWarning,
  }) : undefined;
  const request = authentication?.request ?? fetchImpl;
  const cleanupRequest = authentication?.cleanup ?? fetchImpl;
  let started: Promise<void> | undefined;
  let unregistering: Promise<void> | undefined;
  let closeReported = false;

  const unregister = (extraHeaders?: HeadersInit): Promise<void> => (unregistering ??= (async () => {
    if (!cleanupRequest) return;
    const controller = new AbortController();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      const headers = new Headers(extraHeaders);
      headers.delete("authorization");
      if (headerToken) headers.set("authorization", `Bearer ${token}`);
      const deadline = new Promise<undefined>((resolve) => {
        onAbort = () => resolve(undefined);
        controller.signal.addEventListener("abort", onAbort, { once: true });
        if (unregisterTimeoutMs > 0) timeout = setTimeout(() => controller.abort(), unregisterTimeoutMs);
      });
      const response = await Promise.race([cleanupRequest(
        `${base}/${enc(session)}/unregister${headerToken ? "" : `?token=${enc(token)}`}`,
        { method: "POST", headers, redirect: "manual", keepalive: true, signal: controller.signal },
      ), deadline]);
      await response?.body?.cancel().catch(() => {});
    } catch {
      // Teardown is best-effort. Fetch errors can contain the address or token.
    } finally {
      clearTimeout(timeout);
      if (onAbort) controller.signal.removeEventListener("abort", onAbort);
    }
  })());

  const postFrame = async (body: string, signal?: AbortSignal): Promise<Response> => {
    if (stopped.aborted) throw new Error("relay channel is stopped");
    if (!request) throw new Error("no fetch to send the frame with; pass `fetchImpl`");
    return request(`${base}/${enc(session)}/${sendPath}${headerToken ? "" : `?token=${enc(token)}`}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(headerToken ? { authorization: `Bearer ${token}` } : {}) },
      ...(headerToken ? { redirect: "manual" as const } : {}),
      body,
      keepalive: fitsKeepalive(body),
      signal,
    });
  };
  const sender = new FrameSender({
    post: postFrame,
    // What fetch threw goes through as it is, as it always has.
    onError: (error) => {
      // A POST that was under way when the channel stopped.
      if (stopped.aborted) return;
      options.onError?.(headerToken && error.status === 401 ? headerRefusal() : headerToken && error.code === "network" ? new Error("relay send request failed") : error.code === "network" ? error.cause : error);
    },
    sendRetry: options.sendRetry,
    sendTimeoutMs: options.sendTimeoutMs,
    maxQueuedFrames: options.maxQueuedFrames,
  });

  const sendToRemote = (frame: unknown): void => {
    if (stopped.aborted) return;
    sender.send(typeof frame === "string" ? frame : JSON.stringify(frame));
  };

  // Called by `stop()` and by the agent-integrations transport when it closes. The host
  // hears of it once.
  const onClose = (): void => {
    if (closeReported) return;
    closeReported = true;
    options.onClose?.();
  };

  const channel: RelayChannel = { sendToRemote, onClose };

  const beginLongPoll = (): void => {
    if (!request) return;
    mode = "longpoll";
    startLongPoll(
      base,
      session,
      token,
      receiveDirection,
      waitMs,
      request,
      stopped,
      options.onFrame,
      () => options.onOpen?.("longpoll"),
      (err) => options.onError?.(err),
      headerToken,
    );
  };

  const beginSse = (): void => {
    if (headerToken) {
      if (!request) throw new Error("relay header mode requires fetch");
      mode = "sse";
      void fetchSse({
        url: `${base}/${enc(session)}/events?direction=${enc(receiveDirection)}`,
        headers: { authorization: `Bearer ${token}` }, fetchImpl: request, signal: stopped,
        maxEventBytes, openTimeoutMs: sseOpenTimeoutMs,
        onFrame: options.onFrame, onOpen: () => options.onOpen?.("sse"),
        onError: (error) => options.onError?.(error), onFail: () => beginLongPoll(),
      });
      return;
    }
    if (!ES) {
      beginLongPoll();
      return;
    }
    mode = "sse";
    const url = `${base}/${enc(session)}/events?token=${enc(token)}&direction=${enc(receiveDirection)}`;
    startSse(
      url,
      ES,
      stopped,
      options.onFrame,
      () => options.onOpen?.("sse"),
      () => beginLongPoll(), // SSE couldn't hold → switch to long-poll
    );
  };

  const open = async (): Promise<void> => {
    if (stopped.aborted) return;
    if (transport === "longpoll") {
      beginLongPoll();
      return;
    }
    if (transport === "sse") {
      beginSse();
      return;
    }
    // auto: behind Cloudflare → skip the doomed SSE attempt; else SSE w/ fallback.
    const cloudflare = await isBehindCloudflare({ url: options.detectUrl, fetchImpl });
    if (stopped.aborted) return;
    if (cloudflare || (!ES && !headerToken)) beginLongPoll();
    else beginSse();
  };

  const start = (): Promise<void> => (started ??= open());

  const stop = (): void => {
    if (stopped.aborted) return;
    sender.close();
    stopping.abort();
    channel.onClose?.();
  };

  return {
    channel,
    postFrame,
    unregister,
    start,
    stop,
    get mode() {
      return mode;
    },
  };
}
