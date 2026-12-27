/** Origin memory lasts for this module's lifetime, across channel reconnects. */
const headerOrigins = new Set<string>();

export function headerRefusal(): Error {
  return new Error("relay refused header authentication (HTTP 401): the token may be wrong or expired, or the relay may be too old. Legacy relays need allowQueryFallback: true; it cannot override a Bearer challenge or prior header acceptance");
}

/** One negotiation state for receive, send and explicit teardown requests. */
export function headerFetch(options: {
  base: string;
  token: string;
  fetchImpl: typeof fetch;
  allowQueryFallback: boolean;
  stopped: AbortSignal;
  onWarning?: (message: string) => void;
}): { request: typeof fetch; cleanup: typeof fetch } {
  let origin: string;
  try {
    origin = new URL(options.base, typeof location === "undefined" ? "https://relay.invalid" : location.href).origin;
  } catch {
    throw new Error("invalid relay base address");
  }
  let legacy = false;
  let warned = false;
  const request = async (input: RequestInfo | URL, init: RequestInit | undefined, header: boolean) => {
    const headers = new Headers(init?.headers);
    const address = String(input);
    if (header) headers.set("authorization", `Bearer ${options.token}`);
    else headers.delete("authorization");
    try {
      return await options.fetchImpl(header ? address : `${address}${address.includes("?") ? "&" : "?"}token=${encodeURIComponent(options.token)}`, {
        ...init, headers, redirect: "manual",
      });
    } catch {
      throw new Error("relay request failed");
    }
  };
  const authenticated = (cleanup: boolean): typeof fetch => async (input, init) => {
    const header = !legacy || headerOrigins.has(origin);
    const response = await request(input, init, header);
    if (header && response.ok) headerOrigins.add(origin);
    if (response.status === 401 && /(?:^|,)\s*Bearer(?:\s|,|$)/i.test(response.headers.get("www-authenticate") ?? "")) {
      headerOrigins.add(origin);
      return response;
    }
    if (!header || response.status !== 401 || !options.allowQueryFallback || headerOrigins.has(origin) || (!cleanup && options.stopped.aborted) || init?.signal?.aborted) return response;
    await response.body?.cancel().catch(() => {});
    if ((!cleanup && options.stopped.aborted) || init?.signal?.aborted || headerOrigins.has(origin)) return response;
    legacy = true;
    if (!warned) {
      warned = true;
      const message = "Legacy query fallback is enabled: the session token is now sent in the request address, where servers and proxies may log it.";
      try { (options.onWarning ?? console.warn)(message); } catch { /* A warning listener cannot change the authentication decision. */ }
    }
    return request(input, init, false);
  };
  return { request: authenticated(false), cleanup: authenticated(true) };
}
