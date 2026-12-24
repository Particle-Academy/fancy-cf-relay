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

## 0.1.4 — 2026-12-24

A security patch for the 0.4 line.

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
- `onClose` fires once, also when `stop()` is called twice or the transport closes as well.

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
