import { fail } from "../lib/http.js";

// Small in-memory fixed-window limiter (single Express process). Used for
// image uploads; keyed by IP.
export function rateLimit({ windowMs = 60 * 60 * 1000, max = 30, message = "Too many requests, please try again later" } = {}) {
  const hits = new Map();
  return (req, res, next) => {
    const now = Date.now();
    const key = req.ip || req.socket?.remoteAddress || "unknown";
    const entry = hits.get(key);
    if (!entry || entry.resetAt <= now) {
      hits.set(key, { count: 1, resetAt: now + windowMs });
      return next();
    }
    entry.count += 1;
    if (entry.count > max) {
      return fail(res, 429, message);
    }
    return next();
  };
}
