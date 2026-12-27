# @particle-academy/fancy-cf-relay

[![Fancified](art/fancified.svg)](https://particle.academy)

A **CDN-safe browser relay channel** for [`agent-integrations`](https://github.com/Particle-Academy/agent-integrations)' `RelayTransport`.

<!-- fancy-agents-note:start -->
> **For agents.** This package is listed on the Fancy MCP catalog server at
> `https://ui.particle.academy/mcp` (streamable HTTP, no API key; MCP id `fancy-ui`),
> with install commands and docs, alongside the rest of the kit. How an agent
> installs and uses this package is in [AGENTS.md](https://github.com/Particle-Academy/fancy-cf-relay/blob/main/AGENTS.md).
<!-- fancy-agents-note:end -->

## Why this exists

The MCP relay's receive leg is normally a long-lived **SSE** stream. Behind a
**Cloudflare HTTP/3 (QUIC)** edge, that stream gets reset
(`net::ERR_QUIC_PROTOCOL_ERROR`) and agent connect-and-drive silently dies. The
failure is in the edge, not the app — so no header or flush fixes it.

This channel keeps **SSE where it works** and transparently uses **long-poll**
(short requests QUIC is happy with — only *long-lived* streams break) where it
doesn't. It auto-detects Cloudflare via the `cf-ray` header and falls back if SSE
errors before delivering. No disabling HTTP/3, no config.

> Not Cloudflare-specific under the hood — it survives any CDN/proxy that's
> hostile to long-lived SSE. The name just names the case you'll hit first.

## Install

```bash
npm i @particle-academy/fancy-cf-relay
```

## Use

To use a relay that accepts Bearer headers, set `tokenTransport: "header"`.
The credential then stays out of every request address, including when SSE
switches to long-poll. Browser SSE uses fetch rather than EventSource. Update
the relay first: an old query-only relay returns an authentication error unless
you explicitly enable `allowQueryFallback: true`. The option defaults to false.
`supportsHeaderTokens` is exported so consumers can check this capability before
opening an older installed copy.

Legacy fallback retries only a header request refused with HTTP 401 without a
Bearer challenge. It never retries in query mode after `WWW-Authenticate: Bearer`
or after that origin has accepted a header, even when a new channel reconnects.
This memory lasts for the loaded module's lifetime. A fallback writes one warning:
the session token is now in the request address, where servers and proxies may
log it. `onWarning(message)` can deliver that warning to your app; the default is
`console.warn`. Messages contain no credential or full address. A browser on
another origin may be blocked by an older relay's CORS preflight; fallback cannot
help there. Network errors, redirects and other HTTP statuses do not trigger a
query retry.

Query mode remains the default for existing callers and other relay protocols.
For header mode, `baseUrl` must be a credential-free base address, and the token
must be a valid Bearer value. `maxEventBytes` limits each fetch SSE event
(default 2097152 UTF-8 bytes, counting CRLF as one line break, with framing room for the relay's one-MiB default);
`sseOpenTimeoutMs` limits the wait for response headers
(default 8000 ms, 0 disables the deadline). Stopping cancels active reads.

```ts
import { createRelayChannel } from "@particle-academy/fancy-cf-relay";
import { attachRelay } from "@particle-academy/agent-integrations";

const handle = createRelayChannel({
  baseUrl: "/agent-relay",
  session,
  token,
  transport: "auto",                 // "auto" | "sse" | "longpoll"
  onFrame: (raw) => transport.deliverFromRemote(raw),
});

const transport = attachRelay(server, handle.channel);
await handle.start();   // opens the receive leg (SSE or long-poll)
// …
handle.stop();          // tears it down for good; to reconnect, create a new channel
```

Hosts that own their send queue can use `handle.postFrame(body, signal)` to post
once using the same negotiated credentials as the receive leg. It performs no
general send retries and refuses new calls after `stop()`. This avoids separate
receive and send code making different authentication decisions.

To end the remote session, explicitly call `await handle.unregister(headers)`;
for example pass `{ "x-csrf-token": csrf }` for a host with CSRF protection.
It works once, including after `stop()`, and reuses the channel's authentication
decision rather than negotiating independently. A supplied Authorization header
cannot override the channel's credential. Calling it again returns the same
promise. It always resolves when the relay is unavailable, and the configurable
`unregisterTimeoutMs` defaults to 5000 ms (0 disables the deadline). Teardown
may emit the one legacy warning if explicitly enabled; no receive or send work
is reopened. Calling `stop()` alone sends no unregister request.

`transport: "auto"` (default): behind Cloudflare → long-poll immediately;
otherwise SSE, falling back to long-poll if the stream errors early.
`handle.mode` reports the transport actually in use.

## The poll wire-protocol (server side)

Long-poll expects a `poll` endpoint alongside the existing relay routes:

```
GET {baseUrl}/{session}/poll?token=…&direction=inbound&wait=20000&subscriber=…
  → 200 application/json  { "subscriber": "<id>", "frames": ["<raw frame>", …] }
```

The server registers `subscriber` (returning a fresh id when absent), parks up to
`wait` ms draining that subscriber's frame queue, then returns (possibly empty).
The client re-polls immediately, sending the `subscriber` back each time.

> Park length matters by runtime: on **Node** a parked request is ~free (event
> loop); on **PHP-FPM** it holds a worker for the park window, so keep `wait`
> ≤ ~20s and leave FPM headroom. Drop-in endpoint: the Node relay server in
> `agent-integrations`. There is no Laravel companion package; a PHP host
> implements the endpoint to the protocol above.

Outgoing frames POST as before — `POST {baseUrl}/{session}/outbox?token=…` —
short requests, unaffected by the edge. They go out one at a time, in order.

A server that could not accept a frame answers `503` with `{"error":"relay_busy"}` and
`Retry-After`; the channel then sends that frame again (`sendRetry`, five attempts by
default). After any other failure the frame may have been accepted, so it is not sent
again: `onError` receives a `RelaySendError` naming it.

## License

MIT
