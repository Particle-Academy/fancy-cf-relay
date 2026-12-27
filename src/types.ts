import type { RelaySendLimits } from "./frame-sender";

/**
 * Structural shape of agent-integrations' `RelayChannel` (we don't import it, to
 * stay dependency-free). The host wires the returned channel into
 * `attachRelay(server, channel)` and forwards received frames to
 * `transport.deliverFromRemote` via {@link RelayChannelOptions.onFrame}.
 */
export interface RelayChannel {
  /** Send a server→remote frame (the transport calls this). Posts to the relay, in call order. */
  sendToRemote: (frame: unknown) => void;
  /** Optional: the host's hook for when the server tears the transport down. */
  onClose?: () => void;
}

export type TransportMode = "sse" | "longpoll";

export interface RelayChannelOptions extends RelaySendLimits {
  /** Relay base URL, e.g. `"/agent-relay"` or `"https://host/agent-relay"`. */
  baseUrl: string;
  /** Session id. */
  session: string;
  /** Auth token (query by default, or a Bearer header when requested). */
  token: string;
  /** Opt in to Bearer headers and fetch-based SSE. Default query preserves other relay protocols. */
  tokenTransport?: "query" | "header";
  /** Explicit legacy compatibility in header mode; default false. Never after a Bearer challenge or this origin accepting a header. */
  allowQueryFallback?: boolean;
  /** One warning when legacy compatibility puts the token in a request address. Defaults to console.warn. */
  onWarning?: (message: string) => void;
  /** Explicit unregister deadline in ms. Default 5000; 0 disables it. Independent of stopped receive work. */
  unregisterTimeoutMs?: number;
  /** Maximum UTF-8 event bytes including fields, with CRLF normalized to one line break. Default 2097152 (2 MiB), leaving framing room for the relay's one-MiB session default. */
  maxEventBytes?: number;
  /** Maximum wait for fetch SSE response headers, in ms; 0 disables it. Default 8000. */
  sseOpenTimeoutMs?: number;
  /**
   * `"auto"` (default): detect Cloudflare (the `cf-ray` header) and use
   * long-poll there, else SSE with an automatic long-poll fallback if the
   * stream errors before delivering. `"sse"` / `"longpoll"` force one.
   */
  transport?: "auto" | TransportMode;
  /** Which queue this side READS. A browser receives `"inbound"`. Default `"inbound"`. */
  receiveDirection?: "inbound" | "outbound";
  /** Endpoint outgoing frames POST to. A browser sends to `"outbox"`. Default `"outbox"`. */
  sendPath?: "inbox" | "outbox";
  /** Called with each received raw frame string — wire to `transport.deliverFromRemote`. */
  onFrame: (frame: string) => void;
  /** Fired once the receive channel is live, with the mode actually chosen. */
  onOpen?: (mode: TransportMode) => void;
  /**
   * Transport errors. Header authentication refusals stop that receive leg;
   * transient polling failures are polled again. A failed POST means a frame
   * was given up: a `RelaySendError` saying which one and why. Header-mode
   * diagnostics omit request addresses and credentials.
   */
  onError?: (err: unknown) => void;
  /** The host's teardown hook, mirrored onto the returned channel. Fired once. */
  onClose?: () => void;
  /** Long-poll server park-window hint in ms (sent as `?wait=`). Default 20000. */
  pollWaitMs?: number;
  /** Override the URL probed for Cloudflare detection. Default: `location.origin`. */
  detectUrl?: string;
  /** Inject `fetch`/`EventSource` for tests. */
  fetchImpl?: typeof fetch;
  EventSourceImpl?: typeof EventSource;
}

export interface RelayChannelHandle {
  /** Pass to `attachRelay(server, handle.channel)`. */
  channel: RelayChannel;
  /** Post one frame without retries, using this channel's negotiated credentials. For hosts that own their send queue; refuses after stop(). */
  postFrame: (body: string, signal?: AbortSignal) => Promise<Response>;
  /**
   * Explicit, best-effort POST to the session's unregister endpoint, once, including
   * after stop(). Shares negotiated auth and origin protection. Extra headers may
   * include CSRF but cannot override authorization. Always resolves; a missing relay
   * cannot break teardown. Repeated calls return the same promise.
   */
  unregister: (headers?: HeadersInit) => Promise<void>;
  /**
   * Open the receive channel (resolves once a transport is chosen + started).
   *
   * Only the first call does anything; a later one returns the same promise. After
   * `stop()`, or when `stop()` came first, it opens nothing and resolves: a stopped
   * channel stays stopped. To connect again, create a new channel.
   */
  start: () => Promise<void>;
  /**
   * Stop for good, at any moment, also before or during `start()`, and fire `onClose`.
   * Nothing opens afterwards, no other receive/send callback fires and no frame is posted: frames
   * that are waiting or being retried are dropped. A POST already under way is left to
   * finish, unreported. A second call does nothing. Explicit unregister() remains
   * available; its one legacy warning may fire when opted-in teardown negotiates.
   */
  stop: () => void;
  /** The transport in use after `start()` (null before, may flip on fallback). */
  readonly mode: TransportMode | null;
}
