// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRelayChannel, type RelayChannelHandle, type RelayChannelOptions } from "../index";

const token = "made-up-fallback-credential";
const handles: RelayChannelHandle[] = [];
afterEach(() => { for (const handle of handles.splice(0)) handle.stop(); });

function channel(name: string, options: Partial<RelayChannelOptions>) {
  const handle = createRelayChannel({
    baseUrl: `https://${name}.example.test/relay`, session: "example-session", token,
    tokenTransport: "header", transport: "sse", onFrame: () => {}, ...options,
  });
  handles.push(handle);
  return handle;
}

const stream = () => new Response(new ReadableStream<Uint8Array>(), { headers: { "content-type": "text/event-stream" } });
const refusal = (bearer = false) => new Response("refused", { status: 401, headers: bearer ? { "WWW-Authenticate": "Bearer" } : {} });

describe("explicit legacy query fallback", () => {
  it("defaults off and names the option without disclosing the token or address", async () => {
    const errors: unknown[] = [];
    const fetchImpl = vi.fn(async () => refusal());
    const handle = channel("default-off", { fetchImpl, onError: (error) => errors.push(error) });
    await handle.start();
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(String(errors[0])).toContain("allowQueryFallback");
    expect(String(errors[0])).toMatch(/wrong|expired/);
    expect(String(errors[0])).toMatch(/old/);
    expect(String(errors[0])).not.toContain(token);
    expect(String(errors[0])).not.toContain("https://default-off.example.test/relay");
  });

  it("uses an old relay only with opt-in, shares the choice with posts, and warns once", async () => {
    const warnings: string[] = [];
    const opened = vi.fn();
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.searchParams.get("token") !== token) return refusal();
      expect(new Headers(init?.headers).has("authorization")).toBe(false);
      return init?.method === "POST" ? new Response("{}") : stream();
    });
    const handle = channel("legacy-opt-in", { allowQueryFallback: true, fetchImpl, onOpen: opened, onWarning: (warning) => warnings.push(warning) });
    await handle.start();
    await vi.waitFor(() => expect(opened).toHaveBeenCalledOnce());
    expect((await handle.postFrame("{}", new AbortController().signal)).ok).toBe(true);
    expect((await handle.postFrame("{}", new AbortController().signal)).ok).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/request address/);
    expect(warnings[0]).toMatch(/servers|proxies/);
    expect(warnings[0]).not.toContain(token);
    expect(warnings[0]).not.toContain("https://legacy-opt-in.example.test/relay");
    expect(String(fetchImpl.mock.calls[0][0])).not.toContain("token=");
  });

  it("negotiates the same opt-in for a long-poll receive leg", async () => {
    const frames: string[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      if (!String(input).includes("token=")) return refusal();
      return Response.json({ frames: ["legacy-frame"] });
    });
    const warning = vi.fn();
    const handle = channel("legacy-poll", {
      allowQueryFallback: true, transport: "longpoll", fetchImpl, onWarning: warning,
      onFrame: (frame) => { frames.push(frame); handle.stop(); },
    });
    await handle.start();
    await vi.waitFor(() => expect(frames).toEqual(["legacy-frame"]));
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(warning).toHaveBeenCalledOnce();
  });

  for (const scenario of ["wrong-token", "proxy-strips-header"]) {
    it(`${scenario}: a new relay's Bearer challenge prevents any query request`, async () => {
      const errors: unknown[] = [];
      const fetchImpl = vi.fn(async (_input: RequestInfo | URL) => refusal(true));
      const warning = vi.fn();
      const handle = channel(scenario, { allowQueryFallback: true, fetchImpl, onWarning: warning, onError: (error) => errors.push(error) });
      await handle.start();
      await vi.waitFor(() => expect(errors).toHaveLength(1));
      expect(fetchImpl).toHaveBeenCalledOnce();
      expect(String(fetchImpl.mock.calls[0][0])).not.toContain("token=");
      expect(warning).not.toHaveBeenCalled();
    });
  }

  it("remembers a successful header at the origin across a new channel and path", async () => {
    const initial = channel("accepted-origin", { fetchImpl: async () => new Response("{}") });
    expect((await initial.postFrame("{}", new AbortController().signal)).ok).toBe(true);
    initial.stop();
    const errors: unknown[] = [];
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL) => refusal());
    const handle = channel("accepted-origin", {
      baseUrl: "https://accepted-origin.example.test/another-relay", session: "another-session",
      allowQueryFallback: true, fetchImpl, onError: (error) => errors.push(error),
    });
    await handle.start();
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(String(fetchImpl.mock.calls[0][0])).not.toContain("token=");
  });

  it("does not downgrade after a header stream reconnects through the poll leg", async () => {
    const errors: unknown[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => String(input).includes("/events")
      ? new Response("", { headers: { "content-type": "text/event-stream" } }) : refusal());
    const handle = channel("reconnected-origin", { allowQueryFallback: true, fetchImpl, onError: (error) => errors.push(error) });
    await handle.start();
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls.every(([input]) => !String(input).includes("token="))).toBe(true);
  });

  it("keeps header acceptance scoped to the origin, not every relay", async () => {
    const accepted = channel("unrelated-header-origin", { fetchImpl: async () => new Response("{}") });
    await accepted.postFrame("{}");
    accepted.stop();
    const opened = vi.fn();
    const handle = channel("unrelated-legacy-origin", {
      allowQueryFallback: true, onOpen: opened, onWarning: vi.fn(),
      fetchImpl: async (input) => String(input).includes("token=") ? stream() : refusal(),
    });
    await handle.start();
    await vi.waitFor(() => expect(opened).toHaveBeenCalledOnce());
  });

  for (const status of [302, 403, 410]) {
    it(`does not turn HTTP ${status} into a query retry`, async () => {
      const fetchImpl = vi.fn(async () => new Response("refused", { status }));
      const warning = vi.fn();
      const handle = channel(`other-status-${status}`, { allowQueryFallback: true, fetchImpl, onWarning: warning });
      expect((await handle.postFrame("{}")).status).toBe(status);
      expect(fetchImpl).toHaveBeenCalledOnce();
      expect(warning).not.toHaveBeenCalled();
    });
  }

  it("does not turn a preflight or network error into a query downgrade", async () => {
    const errors: unknown[] = [];
    const fetchImpl = vi.fn(async () => { throw new TypeError("Failed to fetch"); });
    const handle = channel("preflight-refusal", {
      allowQueryFallback: true, fetchImpl, onError: (error) => { errors.push(error); handle.stop(); },
    });
    await handle.start();
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("does not start a legacy retry after stop while a post was pending without a timeout signal", async () => {
    let finish: ((response: Response) => void) | undefined;
    const fetchImpl = vi.fn(() => finish ? Promise.resolve(new Response("unexpected retry"))
      : new Promise<Response>((resolve) => { finish = resolve; }));
    const warning = vi.fn();
    const handle = channel("stopped-post", { allowQueryFallback: true, fetchImpl, onWarning: warning });
    const pending = handle.postFrame("{}", undefined);
    handle.stop();
    finish!(refusal());
    expect((await pending).status).toBe(401);
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(warning).not.toHaveBeenCalled();
  });
});
