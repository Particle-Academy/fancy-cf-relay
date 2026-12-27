# Changelog

Notable changes to `@particle-academy/fancy-cf-relay`.

**BREAKING** marks anything that can stop working on upgrade. This package is
pre-1.0, so breaking changes land in MINOR releases — read those entries before
upgrading.

> Entries below **1.0** were reconstructed from git history when this file was
> introduced, so they summarise commit subjects rather than consumer impact.
> Everything from the next release onward is written by hand, in the same commit
> as the change.

---

## [Unreleased]

## [0.5.0] - 2026-12-26

### Added

- `handle.unregister(headers?)` ends a session once using the channel's existing authentication decision, including after `stop()`. It accepts headers such as CSRF but never a replacement Authorization value. Legacy fallback remains explicit and cannot override a Bearer challenge or prior header acceptance. Teardown always resolves if the relay is gone, with a configurable `unregisterTimeoutMs` deadline (5000 ms; 0 disables it). Calling `stop()` alone still makes no unregister request.

## [0.4.0] - 2026-12-26

### Added

- Opt-in `tokenTransport: "header"` sends Bearer credentials on posts, polls and fetch-based SSE without putting them in request addresses. Existing callers retain query mode by default. **Update the relay first**, or explicitly enable `allowQueryFallback: true` for an old relay. Fallback defaults off; only an unchallenged 401 can trigger it, never a Bearer challenge or an origin that already accepted headers, including reconnects. It warns once that request addresses may be logged. An older relay's cross-origin preflight may still stop the browser, where fallback cannot help.
- `postFrame(body, signal)` posts once with the channel's negotiated credentials for hosts with their own send queue. It refuses new work after stop and shares origin protection with receive requests. `onWarning` can surface the single credential-free legacy warning in the host app.
- `supportsHeaderTokens` lets consumers refuse older peers before any request. Fetch SSE has configurable `maxEventBytes` (2097152, leaving framing room for the relay's one-MiB default) and `sseOpenTimeoutMs` (8000), decodes split UTF-8 and SSE line endings, and cancels its reader on stop. Signal linking works without `AbortSignal.any`. Header-mode receive and network diagnostics omit credentials and request addresses.

## [0.3.1] - 2026-12-24

### Security

- **A channel could go on receiving after `stop()`.** Calling `stop()` while `start()` was
  still detecting Cloudflare stopped nothing: a stream or poll then opened and stayed
  open. Calling `start()` twice opened two, and `stop()` closed only the last. A frame that
  arrived late was delivered too. If you pass frames to an MCP server, as the README shows,
  an agent could keep running tools after you had stopped the channel, and every call ran
  twice while two were open. Now `start()` works once, and after `stop()` nothing opens,
  no `onFrame`, `onOpen` or `onError` fires, and nothing more is posted. **Upgrade.** Then
  check one thing: whether you call `start()` again on a channel you stopped (see below).

### Changed

- **BREAKING: a stopped channel stays stopped.** `start()` after `stop()` used to open it
  again; now it does nothing. If you stop and start the same handle, call
  `createRelayChannel()` again instead. If you create a channel per session, do nothing.
- Frames still waiting to be sent, or to be retried, are dropped by `stop()`. A POST that
  is already under way finishes, and its failure is no longer reported.
- `onClose` fires once, also when `stop()` is called twice or the transport closes as well.

## [0.3.0] - 2026-12-24

### Added

- `sendRetry` (`attempts` 5, `baseDelayMs` 500, `maxDelayMs` 10000), `sendTimeoutMs`
  (30000) and `maxQueuedFrames` (1000) on `createRelayChannel`, and the `RelaySendError`
  that `onError` receives for a frame that was given up: its `code`, `status`, `attempts`
  and the `frame` itself.

### Changed

- Frames are POSTed one at a time, in the order they were sent. They used to go out all
  at once and could arrive in any order. A frame still waiting when the page is closed is
  lost. Nothing to do.
- `onError` now also hears of a frame the relay refused. What `fetch` throws reaches it
  unchanged. If your handler treats every error as a lost connection, check for
  `RelaySendError` first.
- **CI: the lab-certificate gate verifies against the lab's rotated key list.**
  The lab's first signing key is retired: certificates it already issued still
  verify, and nothing new it signs ever can. Consumers do nothing.

- **Releases need a lab-run certificate.** `publish.yml` gains a read-only
  `lab-certificate` job that every publishing job needs: a tag is published only
  when the fancy-labs lab has certified that exact version and commit. Consumers
  do nothing; this changes how releases are cut, not what the package does.

- Test environment: jsdom moved to 30 (devDependency only), dropping the deprecated `whatwg-encoding`. Consumer action: none.
- Rebranded the display name to Fancy Dev Kit (README and package description). Package names, the npm scope, URLs and the `fancy-ui` MCP id are unchanged.
- **Docs:** `AGENTS.md` added: the guide to using this package (install, its entries on the Fancy MCP catalog server, API essentials, traps), and it ships in the package. `CONTRIBUTING.md` added for the contributor notes, with `CLAUDE.md` as a symlink to it. The README points to the MCP server and to `AGENTS.md`. No code changed; nothing to do.
- CI: re-pin org third-party allowlist to 2614224

### Fixed

- **A frame the relay refused was lost without a word.** The answer to the POST was never
  looked at. `503 {"error":"relay_busy"}`, which says the frame was not accepted, is now
  sent again, no sooner than `Retry-After`. Nothing else is ever resent: after a network
  error, a timeout or another status the relay may have the frame, and a tool call must
  not run twice. Upgrade, and pass `onError` if a lost frame matters to your app.
- **A frame of 64 KiB or more never arrived.** Every POST was sent with `keepalive`, and a
  browser allows 64 KiB of those in flight at once, failing the rest with a network error.
  Several smaller frames sent together could hit the same limit. Only a frame of at
  most 32 KiB is sent with it now. A larger one goes without, so it does not survive the
  page being closed while it is on its way. Upgrade; nothing else to do.
- **`CHANGELOG.md` is now in the published tarball.** `files` did not whitelist it, so npm never shipped it — and this package puts breaking changes in MINOR releases and tells you in the README to read the entry before taking one. The instruction existed for the author, who has the file, and not for the consumer, who is the only one being instructed. Nothing for you to do; the file simply arrives from this release on.

### Security

- Patch the Vite development dependency tree for GHSA-p4f5-76q4-ffq7; dev-server only; the published package is unchanged.

- Update Vitest to 4.1.12 for security fixes; dev toolchain only, nothing to do.

- `source-map-js` is pinned forward to `^1.2.2` via `overrides`. Versions up to
  1.2.1 allow an event-loop denial of service through indexed source-map section
  offsets, and it arrives here transitively through the build toolchain.
  **Nothing for a consumer to do, and no runtime change**: an npm package does
  not ship a lockfile, so this governs builds OF this repo, not anything
  installed FROM it. Recorded rather than left silent because the override it
  sits beside — `shell-quote` `^1.9.0`, added for an earlier advisory — was
  carried with no note of why, and had drifted back inside the vulnerable range
  before anyone looked.
- **Dev toolchain only — no runtime change, nothing for consumers to do.** The
  lockfile now resolves `vite` 8.3.5 (was 8.2.2), whose bundled
  `launch-editor` fixes GHSA-587h-7wmj-h5pm (HIGH, `fs.existsSync()` check
  bypassable on Windows), GHSA-698v-4r3x-3vcv (`escapeCmdArgs()` omits `%`
  escaping on Windows) and GHSA-r825-w8mm-5pxw (editor CLI flag
  misinterpretation). `vite` is only reached through the test/dev toolchain
  and the published package does not ship our lockfile, so the exposure was
  this repo's own dev server.

## 0.2.0 — 2026-08-07

### Changed

- **BREAKING — Node 22 is now declared as the floor.** `engines.node` is `>=22`, where this package previously declared **nothing at all**.

  Declaring nothing was not the same as supporting old Node: a consumer on 18 installed cleanly and found out at runtime.

  **What you must do:** on Node 22 or newer, nothing. Note npm only *warns* on an `engines` mismatch while **pnpm fails the install**, so this surfaces differently depending on your package manager. Node 18 is end-of-life and 20 is maintenance-only.

### Why

These are the kit 0.5 platform floors, applied across every package at once so a consumer never has to resolve a mix. **No API changed, nothing was removed, nothing was renamed** — only what the package requires.

## 0.1.3 — 2026-07-15

### Fixed

- wait for relay subscriber readiness

## 0.1.2 — 2026-06-27

### Fixed

- **security:** replace polynomial trailing-slash regex with linear trim

## 0.1.1 — 2026-06-19

- Maintenance only (1 internal commit).

## 0.1.0 — 2026-06-19

### Added

- CDN-safe relay channel (adaptive SSE↔long-poll + Cloudflare detection)
