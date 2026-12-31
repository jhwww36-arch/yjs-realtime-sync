import crypto from "node:crypto";

/**
 * Constant-time token comparison against one or more configured tokens
 * (comma-separated in SYNC_TOKENS or single SYNC_TOKEN).
 */
export function parseAllowedTokens(raw) {
  return String(raw || "")
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 16);
}

export function verifyToken(candidate, allowedTokens) {
  if (!candidate || typeof candidate !== "string" || allowedTokens.length === 0) {
    return false;
  }
  const candBuf = Buffer.from(candidate.trim(), "utf8");
  for (const allowed of allowedTokens) {
    const allowedBuf = Buffer.from(allowed, "utf8");
    if (candBuf.length === allowedBuf.length && crypto.timingSafeEqual(candBuf, allowedBuf)) {
      return true;
    }
  }
  return false;
}

export function extractBearerToken(req) {
  const auth = req.headers?.authorization || "";
  if (typeof auth === "string" && auth.startsWith("Bearer ")) {
    return auth.slice(7).trim();
  }
  return "";
}
