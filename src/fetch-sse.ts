import { headerRefusal } from "./token-auth";

/** Fetch-based SSE. Credential negotiation belongs to the injected fetch. */
export async function fetchSse(options: {
  url: string;
  headers: Record<string, string>;
  fetchImpl: typeof fetch;
  signal: AbortSignal;
  maxEventBytes: number;
  openTimeoutMs: number;
  onFrame: (frame: string) => void;
  onOpen: () => void;
  onError: (error: Error) => void;
  onFail: () => void;
}): Promise<void> {
  const opening = new AbortController();
  const connection = new AbortController();
  const abort = () => connection.abort();
  for (const source of [options.signal, opening.signal]) {
    if (source.aborted) abort();
    else source.addEventListener("abort", abort, { once: true });
  }
  const signal = connection.signal;
  const timer = options.openTimeoutMs > 0 ? setTimeout(() => opening.abort(), Math.min(options.openTimeoutMs, 2 ** 31 - 1)) : undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const cancel = () => { void reader?.cancel().catch(() => {}); };
  try {
    const response = await options.fetchImpl(options.url, {
      headers: { ...options.headers, accept: "text/event-stream" }, signal, redirect: "manual", cache: "no-store",
    });
    clearTimeout(timer);
    if (options.signal.aborted) { await response.body?.cancel(); return; }
    if (!response.ok) {
      await response.body?.cancel();
      options.onError(response.status === 401 ? headerRefusal() : new Error(`relay event stream refused (HTTP ${response.status})`));
      if (![401, 403, 410].includes(response.status) && !options.signal.aborted) options.onFail();
      return;
    }
    if (!response.body || !response.headers.get("content-type")?.toLowerCase().startsWith("text/event-stream")) {
      await response.body?.cancel();
      options.onError(new Error("relay did not return an event stream"));
      if (!options.signal.aborted) options.onFail();
      return;
    }
    reader = response.body.getReader();
    options.signal.addEventListener("abort", cancel, { once: true });
    options.onOpen();
    const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
    let line: number[] = [];
    let event = "";
    let data: string[] = [];
    let bytes = 0;
    let cr = false;
    let firstLine = true;
    while (!options.signal.aborted) {
      const chunk = await reader.read();
      if (chunk.done) break;
      for (const byte of chunk.value) {
        if (options.signal.aborted) return;
        if (cr && byte === 10) { cr = false; continue; }
        cr = byte === 13;
        bytes += 1;
        if (bytes > options.maxEventBytes) {
          options.onError(new Error(`relay event exceeds maxEventBytes (${options.maxEventBytes})`));
          return;
        }
        if (byte !== 10 && byte !== 13) { line.push(byte); continue; }
        let text = decoder.decode(Uint8Array.from(line));
        line = [];
        if (firstLine) { text = text.replace(/^\uFEFF/, ""); firstLine = false; }
        if (text === "") {
          if (event === "mcp" && data.length) options.onFrame(data.join("\n"));
          data = []; event = ""; bytes = 0;
          continue;
        }
        if (text.startsWith(":")) continue;
        const colon = text.indexOf(":");
        const field = colon < 0 ? text : text.slice(0, colon);
        let value = colon < 0 ? "" : text.slice(colon + 1);
        if (value.startsWith(" ")) value = value.slice(1);
        if (field === "event") event = value;
        if (field === "data") data.push(value);
      }
    }
    if (!options.signal.aborted) options.onFail();
  } catch {
    if (!options.signal.aborted) {
      options.onError(new Error("relay receive request failed"));
      if (!options.signal.aborted) options.onFail();
    }
  } finally {
    options.signal.removeEventListener("abort", abort);
    opening.signal.removeEventListener("abort", abort);
    options.signal.removeEventListener("abort", cancel);
    clearTimeout(timer);
    await reader?.cancel().catch(() => {});
    reader?.releaseLock();
  }
}
