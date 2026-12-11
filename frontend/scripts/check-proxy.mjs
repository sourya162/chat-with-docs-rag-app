// Manual check (NOT part of `npm test`, takes ~1-2 min): proves the /api rewrite proxy really
//   1. forwards a 15 MB multipart upload untruncated (Next clones proxied bodies, 10 MB cap by default),
//   2. waits for a /chat answer slower than Next's default 30 s proxy timeout,
//   3. sends the security headers.
// It builds into .next-proxycheck (your .next is untouched) with BACKEND_URL pointing at a local stub,
// then runs the standalone server.js, the same entry the Docker image will use.
// Usage: npm run check:proxy
/* eslint-disable no-console -- a CLI script: its whole output is console lines. */
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST = ".next-proxycheck";
const UPLOAD_BYTES = 15 * 1024 * 1024;
const CHAT_DELAY_MS = 45_000;
const BOUNDARY = "----ragappProxyCheck";

let failures = 0;
const check = (ok, label, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? `  (${detail})` : ""}`);
};

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

// Stub backend: counts upload bytes and checks the closing multipart boundary; answers /chat late.
function startStub() {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const json = (status, obj) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      if (req.method === "POST" && req.url === "/documents/upload") {
        const tail = body.subarray(-64).toString("latin1");
        return json(201, {
          bytes: body.length,
          complete: tail.includes(`--${BOUNDARY}--`),
          sawBearer: req.headers.authorization === "Bearer stub-token",
        });
      }
      if (req.method === "POST" && req.url === "/chat") {
        setTimeout(() => json(200, { found: false, answer: "late answer", citations: [] }), CHAT_DELAY_MS);
        return;
      }
      json(404, { error: "not found" });
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

function multipartBody() {
  const file = Buffer.alloc(UPLOAD_BYTES, 0x41);
  file.write("%PDF-1.7\n", 0, "latin1");
  const head = Buffer.from(
    `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="big.pdf"\r\n` +
      "Content-Type: application/pdf\r\n\r\n",
    "latin1",
  );
  const tail = Buffer.from(`\r\n--${BOUNDARY}--\r\n`, "latin1");
  return Buffer.concat([head, file, tail]);
}

async function section(name, fn) {
  try {
    await fn();
  } catch (err) {
    failures++;
    console.error(`FAIL  ${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function waitUntilUp(base) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${base}/`);
      if (r.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error("next server did not start within 60 s");
}

const stub = await startStub();
const backendUrl = `http://127.0.0.1:${stub.address().port}`;
console.log(`stub backend on ${backendUrl}; building into ${DIST} …`);

const build = spawnSync(path.join(root, "node_modules/.bin/next"), ["build"], {
  cwd: root,
  env: { ...process.env, BACKEND_URL: backendUrl, NEXT_DIST_DIR: DIST, NEXT_TELEMETRY_DISABLED: "1" },
  stdio: ["ignore", "ignore", "inherit"],
});
if (build.status !== 0) {
  console.error("next build failed");
  process.exit(1);
}

const serverJs = path.join(root, DIST, "standalone", "server.js");
if (!existsSync(serverJs)) {
  console.error(`missing ${serverJs}: is output: "standalone" set?`);
  process.exit(1);
}
const port = await freePort();
const next = spawn(process.execPath, [serverJs], {
  cwd: path.dirname(serverJs),
  env: { ...process.env, PORT: String(port), HOSTNAME: "127.0.0.1", NEXT_TELEMETRY_DISABLED: "1" },
  stdio: ["ignore", "ignore", "inherit"],
});
const base = `http://127.0.0.1:${port}`;

try {
  await waitUntilUp(base);

  const home = await fetch(`${base}/`);
  check(home.headers.get("x-content-type-options") === "nosniff", "X-Content-Type-Options: nosniff");
  check(home.headers.get("referrer-policy") === "no-referrer", "Referrer-Policy: no-referrer");
  check(home.headers.get("x-frame-options") === "DENY", "X-Frame-Options: DENY");
  check(home.headers.get("content-security-policy") === "frame-ancestors 'none'", "CSP frame-ancestors 'none'");
  check(home.headers.get("x-powered-by") === null, "no X-Powered-By");

  await section("upload", async () => {
    const body = multipartBody();
    const up = await fetch(`${base}/api/documents/upload`, {
      method: "POST",
      headers: { "content-type": `multipart/form-data; boundary=${BOUNDARY}`, authorization: "Bearer stub-token" },
      body,
    });
    const upJson = await up.json().catch(() => ({}));
    check(up.status === 201, "15 MB upload through proxy -> 201", `status ${up.status}`);
    check(upJson.bytes === body.length, "stub received every byte", `${upJson.bytes} of ${body.length}`);
    check(upJson.complete === true, "multipart closing boundary arrived");
    check(upJson.sawBearer === true, "Authorization header forwarded");
  });

  await section("chat", async () => {
    const started = Date.now();
    const chat = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ question: "slow?" }),
    });
    const secs = ((Date.now() - started) / 1000).toFixed(1);
    const chatJson = await chat.json().catch(() => null);
    const label = `/chat answered after ${CHAT_DELAY_MS / 1000} s`;
    check(chat.status === 200 && chatJson?.answer === "late answer", label, `status ${chat.status} after ${secs} s`);
  });
} catch (err) {
  failures++;
  console.error(`FAIL  ${err instanceof Error ? err.message : String(err)}`);
} finally {
  next.kill();
  stub.close();
}

console.log(failures === 0 ? "\nall proxy checks passed" : `\n${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
