/**
 * Shared local-HTTP origin & Host guard for plugin endpoints (/ys-pojia/* and /hacker/api).
 * Blocks cross-site/same-site browser requests and DNS rebinding (non-loopback Host).
 */

const LOOPBACK_HOST_RE = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
// Private LAN / CGNAT (Tailscale) IPv4 literals — safe for remote DSH Web access without DNS rebinding
const PRIVATE_IP_HOST_RE = /^(10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3})(:\d+)?$/;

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

export function isLocalOrLanHost(host) {
  const h = String(host || "").trim();
  return LOOPBACK_HOST_RE.test(h) || PRIVATE_IP_HOST_RE.test(h);
}

export function verifyLocalRequest(request) {
  const host = headerOf(request, "host").trim();
  const hostLocal = isLoopbackHost(host);
  const hostAllowed = isLocalOrLanHost(host);
  if (!hostAllowed) {
    return { ok: false, reason: "non-local host rejected" };
  }

  const site = headerOf(request, "sec-fetch-site").toLowerCase();
  if (site === "cross-site" || site === "same-site") {
    return { ok: false, reason: "cross-origin request rejected" };
  }

  const origin = headerOf(request, "origin").trim();
  if (!origin) {
    return hostLocal ? { ok: true } : { ok: false, reason: "missing origin on non-loopback host" };
  }
  if (origin === "null") {
    return hostLocal && (site === "" || site === "none")
      ? { ok: true }
      : { ok: false, reason: "null origin rejected" };
  }
  if (/^app:/i.test(origin)) {
    return hostLocal ? { ok: true } : { ok: false, reason: "app origin requires loopback host" };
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
