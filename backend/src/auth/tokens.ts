import { SignJWT } from "jose";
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
