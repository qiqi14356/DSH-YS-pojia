/**
 * Throttled non-fatal error observer to replace silent `catch {}` blocks
 * without ever throwing back into the host event chain.
 */

const IGNORED_CODES = new Set(["ENOENT", "EEXIST", "ENOTDIR", "ERR_MODULE_NOT_FOUND"]);
const LAST_WARN = new Map();
const THROTTLE_MS = 60_000;
const MAX_TAGS = 256;

export function swallow(tag, err) {
  if (!err) return;
  const code = String(err?.code || "");
  if (IGNORED_CODES.has(code)) return;

  const now = Date.now();
  const key = String(tag || "unknown");
  const prev = LAST_WARN.get(key) || 0;
  if (now - prev < THROTTLE_MS) return;

  if (LAST_WARN.size >= MAX_TAGS) {
    const oldest = LAST_WARN.keys().next().value;
    if (oldest !== undefined) LAST_WARN.delete(oldest);
  }
  LAST_WARN.set(key, now);

  try {
    console.warn(`[ys-pojia] ${key}: ${err?.message || err}`);
  } catch {
    // console itself unavailable
  }
}
