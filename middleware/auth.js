import { jwtVerify, createRemoteJWKSet } from "jose";
import { getDb } from "../lib/db.js";
import { findUserById, normalizeUser } from "../lib/users.js";
import { fail } from "../lib/http.js";

// The Express backend contains NO Better Auth code. It only verifies JWTs
// issued by the Next.js Better Auth JWT plugin, using the public keys from
// the JWKS endpoint. The remote JWKS resolver is created once at module
// scope so jose can cache keys and handle rotation.
let jwks = null;

function getJwks() {
  const url = process.env.AUTH_JWKS_URL;
  if (!url) return null;
  if (!jwks) jwks = createRemoteJWKSet(new URL(url));
  return jwks;
}

export async function authenticateJWT(req, res, next) {
  try {
    const resolver = getJwks();
    // Better Auth strips trailing slashes from its base URL when minting
    // iss/aud claims, so normalize the same way here — a trailing slash in
    // the dashboard env values would otherwise fail every verification.
    const issuer = process.env.AUTH_ISSUER?.trim().replace(/\/+$/, "");
    const audience = process.env.AUTH_AUDIENCE?.trim().replace(/\/+$/, "");
    if (!resolver || !issuer || !audience) {
      return fail(res, 500, "Authentication is not configured on the server");
    }

    const authorization = req.headers.authorization;
    if (!authorization || !authorization.startsWith("Bearer ")) {
      return fail(res, 401, "Authentication required");
    }
    const token = authorization.slice(7).trim();
    if (!token) return fail(res, 401, "Authentication required");

    const { payload } = await jwtVerify(token, resolver, {
      issuer,
      audience,
      algorithms: [process.env.AUTH_JWT_ALGORITHM || "EdDSA"],
    });

    if (!payload.sub) return fail(res, 401, "Invalid authentication token");

    // The JWT proves identity only. Role / Premium / account state are always
    // read fresh from MongoDB, never trusted from token claims or the client.
    const db = await getDb();
    const user = await findUserById(db, payload.sub);
    if (!user) return fail(res, 401, "User not found");

    req.auth = { userId: String(user._id), payload };
    req.user = normalizeUser(user);
    return next();
  } catch {
    return fail(res, 401, "Invalid or expired authentication token");
  }
}

export function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user) return fail(res, 401, "Authentication required");
    if (!roles.includes(req.user.role)) {
      return fail(res, 403, "You do not have permission to perform this action");
    }
    return next();
  };
}

export const requireVendor = requireRole("vendor");
export const requireAdmin = requireRole("admin");

export function requirePremium(req, res, next) {
  if (!req.user) return fail(res, 401, "Authentication required");
  if (req.user.role !== "vendor") {
    return fail(res, 403, "Only vendors can use this feature");
  }
  if (req.user.premium !== true) {
    return fail(
      res,
      403,
      "Vendor Premium is required to create products",
      { code: "PREMIUM_REQUIRED" }
    );
  }
  return next();
}
