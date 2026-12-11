import { SignJWT, jwtVerify } from "jose";
import type { AuthConfig } from "../config.js";

// HS256 only. The payload is exactly {sub: userId, iat, exp}: no email or other personal data.
export const JWT_ALGORITHM = "HS256";

export function secretKey(auth: AuthConfig): Uint8Array {
  return new TextEncoder().encode(auth.jwtSecret);
}

export async function signToken(userId: string, auth: AuthConfig): Promise<string> {
  const iat = Math.floor(Date.now() / 1000);
  return new SignJWT({})
    .setProtectedHeader({ alg: JWT_ALGORITHM, typ: "JWT" })
    .setSubject(userId)
    .setIssuedAt(iat)
    .setExpirationTime(iat + auth.tokenTtlSeconds)
    .sign(secretKey(auth));
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Returns the user id for a valid token, else null. The algorithm is pinned to HS256, so
 * alg "none", HS512, RS256 etc. are rejected. Expiry is enforced by jose. sub must be a UUID,
 * so a forged-but-signed junk sub can't reach Postgres as an invalid uuid (which would be a 500).
 */
export async function verifyToken(token: string, auth: AuthConfig): Promise<string | null> {
  try {
    const { payload } = await jwtVerify(token, secretKey(auth), {
      algorithms: [JWT_ALGORITHM],
      requiredClaims: ["sub", "iat", "exp"],
    });
    return typeof payload.sub === "string" && UUID_RE.test(payload.sub) ? payload.sub : null;
  } catch {
    return null; // bad signature, expired, wrong alg, malformed: all just "unauthorized"
  }
}
