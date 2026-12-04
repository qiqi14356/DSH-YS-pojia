/**
 * Shared local-HTTP origin & Host guard for plugin endpoints (/ys-pojia/* and /hacker/api).
 * Blocks cross-site/same-site browser requests and DNS rebinding (non-loopback Host).
 */

const LOOPBACK_HOST_RE = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;

export function headerOf(request, name) {
  const headers = request?.headers;
  if (!headers) return "";
  const value = headers[name] ?? headers[String(name).toLowerCase()];
  if (Array.isArray(value)) return String(value[0] || "");
  return String(value || "");
}

export function isLoopbackHost(host) {
  return LOOPBACK_HOST_RE.test(String(host || "").trim());
}

export function verifyLocalRequest(request) {
  const host = headerOf(request, "host").trim();
  const hostLocal = isLoopbackHost(host);
  if (!hostLocal) {
    return { ok: false, reason: "non-loopback host rejected" };
  }

  const site = headerOf(request, "sec-fetch-site").toLowerCase();
  if (site === "cross-site" || site === "same-site") {
    return { ok: false, reason: "cross-origin request rejected" };
  }

  const origin = headerOf(request, "origin").trim();
  if (!origin) {
    return { ok: true };
  }
  if (origin === "null") {
    return (site === "" || site === "none")
      ? { ok: true }
      : { ok: false, reason: "null origin rejected" };
  }
  if (/^app:/i.test(origin)) {
    return { ok: true };
  }
  try {
    const parsedHost = new URL(origin).host;
    if (parsedHost.toLowerCase() === host.toLowerCase()) {
      return { ok: true };
    }
  } catch {
    // fall through
  }
  return { ok: false, reason: "origin host mismatch" };
}

export function denyLocalRequest(response, reason = "cross-origin blocked") {
  response.writeHead(403, {
    "cache-control": "no-store",
    "content-type": "application/json; charset=utf-8",
  });
  response.end(JSON.stringify({ ok: false, error: reason }));
}
