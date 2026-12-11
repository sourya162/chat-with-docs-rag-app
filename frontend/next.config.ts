import type { NextConfig } from "next";

// BACKEND_URL is read HERE, when `next build` runs (or when `next dev` starts). Rewrites are written
// into .next/routes-manifest.json, so changing BACKEND_URL on a built app does nothing: rebuild.
// Docker: Dockerfile has ARG BACKEND_URL + ENV BACKEND_URL=$BACKEND_URL before `RUN npm run build` (compose passes it).
function backendUrl(): string {
  const raw = process.env.BACKEND_URL ?? "http://127.0.0.1:4000";
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("BACKEND_URL must be an absolute http(s) URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("BACKEND_URL must be http(s)");
  return url.origin;
}

const securityHeaders = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "no-referrer" },
  { key: "X-Frame-Options", value: "DENY" },
  // Only frame-ancestors: a strict script-src needs per-request nonces (a proxy.ts + dynamic rendering).
  { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
];

const nextConfig: NextConfig = {
  output: "standalone",
  poweredByHeader: false,
  // Lets scripts/check-proxy.mjs build into its own folder without overwriting .next.
  distDir: process.env.NEXT_DIST_DIR || ".next",
  experimental: {
    // Rewrites forward a cloned body that Next silently cuts at 10 MB by default.
    // Backend accepts 20 MB of PDF + multipart framing (it refuses > 20 MB + 64 KB by Content-Length).
    proxyClientMaxBodySize: "21mb",
    // Default 30 s; POST /chat = up to 30 s of Gemini attempts + embedding + search.
    proxyTimeout: 90_000,
  },
  async rewrites() {
    return [{ source: "/api/:path*", destination: `${backendUrl()}/:path*` }];
  },
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
};

export default nextConfig;
