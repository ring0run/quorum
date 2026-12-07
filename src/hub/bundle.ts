/**
 * Renders the self-contained ESM entrypoint (`/opt/quorum-hub/hub.mjs`) uploaded to the `board` VM.
 * It reads `/opt/quorum-hub/hub-config.json` (written with mode 0600) and starts @vercel/board,
 * the live @vercel/board/inspect UI, and the authenticated bare Git HTTP server on 0.0.0.0:<port>.
 */
export function renderHubEntrypointScript(): string {
  return `#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { board, HttpError } from "@vercel/board";
import { local } from "@vercel/board/backend-local";
import { inspector } from "@vercel/board/inspect";

const configPath = process.argv[2] || "/opt/quorum-hub/hub-config.json";
const cfg = JSON.parse(fs.readFileSync(configPath, "utf8"));

const host = cfg.host || "0.0.0.0";
const port = Number(cfg.port || 4100);
const dataDir = path.resolve(cfg.dataDir || "/var/lib/quorum");
const boardDir = path.join(dataDir, "board");
const gitRoot = path.join(dataDir, "git");
const workspaceRepoDir = path.join(gitRoot, "workspace.git");
const boardUrl = cfg.boardUrl || ("http://board.internal:" + port + "/api/board");
const seats = Array.isArray(cfg.seats) ? cfg.seats : [];
const swarmName = String(cfg.swarmName || "quorum");
const principalId = "quorum:swarm:" + swarmName;
const startedAt = Date.now();

fs.mkdirSync(boardDir, { recursive: true });
if (!fs.existsSync(path.join(workspaceRepoDir, "HEAD"))) {
  fs.mkdirSync(workspaceRepoDir, { recursive: true });
  execFileSync("git", ["init", "--bare", "--initial-branch=main", workspaceRepoDir], { stdio: "ignore" });
  execFileSync("git", ["-C", workspaceRepoDir, "config", "http.receivepack", "true"], { stdio: "ignore" });
  execFileSync("git", ["-C", workspaceRepoDir, "config", "http.uploadpack", "true"], { stdio: "ignore" });
}

function timingSafeEqualStr(a, b) {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function extractBearer(header) {
  if (!header) return null;
  const m = /^Bearer\\s+(.+)$/i.exec(String(header).trim());
  return m ? m[1].trim() : null;
}

function findSeat(token) {
  if (!token) return null;
  let found = null;
  for (const s of seats) {
    if (timingSafeEqualStr(String(s.token), token)) found = s;
  }
  return found;
}

function findGitHttpBackend() {
  for (const p of ["/usr/lib/git-core/git-http-backend", "/usr/libexec/git-core/git-http-backend"]) {
    if (fs.existsSync(p)) return p;
  }
  const ep = execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim();
  return path.join(ep, "git-http-backend");
}

function listBranches() {
  try {
    const out = execFileSync(
      "git",
      ["-C", workspaceRepoDir, "for-each-ref", "--format=%(refname:short) %(objectname:short)", "refs/heads"],
      { encoding: "utf8" },
    );
    return out.split("\\n").map((l) => l.trim()).filter(Boolean).map((l) => {
      const [name, sha] = l.split(" ");
      return { name, sha: sha || "" };
    });
  } catch {
    return [];
  }
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(typeof c === "string" ? Buffer.from(c) : c);
  return Buffer.concat(chunks);
}

function toWebRequest(req, origin, body, overrideHeaders) {
  const url = new URL(req.url || "/", origin);
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) { for (const x of v) headers.append(k, x); }
    else headers.set(k, v);
  }
  if (overrideHeaders) {
    for (const [k, v] of Object.entries(overrideHeaders)) headers.set(k, v);
  }
  const method = (req.method || "GET").toUpperCase();
  return new Request(url, {
    method,
    headers,
    body: method !== "GET" && method !== "HEAD" && body.length > 0 ? new Uint8Array(body) : undefined,
  });
}

async function writeWebResponse(res, webRes) {
  res.statusCode = webRes.status;
  webRes.headers.forEach((v, k) => {
    if (k.toLowerCase() === "transfer-encoding") return;
    res.setHeader(k, v);
  });
  if (!webRes.body) { res.end(); return; }
  const reader = webRes.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!res.writableEnded) res.write(Buffer.from(value));
    }
  } catch {} finally {
    if (!res.writableEnded) res.end();
  }
}

function handleGit(req, res, seat, body) {
  const parsed = new URL(req.url || "/", "http://localhost");
  const pathInfo = parsed.pathname.slice("/git".length);
  if (!pathInfo || pathInfo.includes("..")) {
    res.writeHead(400, { "Content-Type": "text/plain" });
    res.end("invalid git path");
    return;
  }
  const child = spawn(findGitHttpBackend(), [], {
    env: {
      ...process.env,
      GIT_PROJECT_ROOT: gitRoot,
      GIT_HTTP_EXPORT_ALL: "1",
      PATH_INFO: pathInfo,
      REMOTE_USER: seat.name,
      REQUEST_METHOD: (req.method || "GET").toUpperCase(),
      QUERY_STRING: parsed.search.startsWith("?") ? parsed.search.slice(1) : "",
      CONTENT_TYPE: String(req.headers["content-type"] || ""),
      CONTENT_LENGTH: String(body.length),
      HTTP_ACCEPT: String(req.headers["accept"] || "*/*"),
      HTTP_GIT_PROTOCOL: String(req.headers["git-protocol"] || ""),
      HTTP_CONTENT_ENCODING: String(req.headers["content-encoding"] || ""),
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const out = [];
  const err = [];
  child.stdout.on("data", (c) => out.push(c));
  child.stderr.on("data", (c) => err.push(c));
  child.on("close", () => {
    const raw = Buffer.concat(out);
    let idx = raw.indexOf("\\r\\n\\r\\n");
    let skip = 4;
    const lf = raw.indexOf("\\n\\n");
    if (lf !== -1 && (idx === -1 || lf < idx)) { idx = lf; skip = 2; }
    if (idx === -1) {
      res.writeHead(502, { "Content-Type": "text/plain" });
      res.end(Buffer.concat(err).toString("utf8") || "git cgi error");
      return;
    }
    let status = 200;
    const hdrs = {};
    for (const line of raw.subarray(0, idx).toString("utf8").split(/\\r?\\n/)) {
      const c = line.indexOf(":");
      if (c === -1) continue;
      const k = line.slice(0, c).trim();
      const v = line.slice(c + 1).trim();
      if (k.toLowerCase() === "status") status = Number.parseInt(v.split(/\\s+/)[0] || "200", 10) || 200;
      else hdrs[k] = v;
    }
    res.writeHead(status, hdrs);
    res.end(raw.subarray(idx + skip));
  });
  if (body.length > 0) child.stdin.write(body);
  child.stdin.end();
}

const backend = local({ dir: boardDir });
const team = board({
  backend,
  url: boardUrl,
  basePath: "/api/board",
  authenticate: async (req) => {
    const seat = findSeat(req.credential);
    if (!seat) throw new HttpError(401, "unauthorized", "invalid seat token");
    return { id: principalId, kind: "person", handle: swarmName };
  },
});
const inspectHandler = inspector({ board: team, basePath: "/inspect" });

for (const ch of (cfg.channels || ["general", "plan", "work", "verify", "decisions"])) {
  try { await team.createChannel(ch); } catch {}
}

const server = http.createServer(async (req, res) => {
  try {
    const parsed = new URL(req.url || "/", "http://localhost");
    const pathname = parsed.pathname;
    if (pathname === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        ok: true,
        swarm: swarmName,
        uptime_secs: Math.floor((Date.now() - startedAt) / 1000),
        seats: seats.filter((s) => !s.isAdmin).map((s) => ({ name: s.name, role: s.role, avatar: s.avatar })),
      }));
      return;
    }
    if (pathname === "/" || pathname === "") {
      res.writeHead(302, { Location: "/inspect" });
      res.end();
      return;
    }
    const body = await readBody(req);
    const reqHost = req.headers.host || ("127.0.0.1:" + port);
    const fwdProto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim();
    const reqOrigin = (fwdProto === "https" ? "https://" : "http://") + reqHost;

    if (pathname === "/api/quorum/status") {
      const seat = findSeat(extractBearer(req.headers.authorization));
      if (!seat) { res.writeHead(401, { "Content-Type": "application/json" }); res.end('{"error":"unauthorized"}'); return; }
      const [channelsResp, tasksResp] = await Promise.all([team.channels(), team.tasks.list({ state: "all" })]);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        swarm: swarmName,
        uptime_secs: Math.floor((Date.now() - startedAt) / 1000),
        board_url: boardUrl,
        channels: channelsResp.channels,
        tasks: tasksResp.tasks,
        branches: listBranches(),
        seats: seats.filter((s) => !s.isAdmin).map((s) => ({ name: s.name, role: s.role, avatar: s.avatar })),
      }));
      return;
    }
    if (pathname.startsWith("/git/")) {
      const seat = findSeat(extractBearer(req.headers.authorization));
      if (!seat) { res.writeHead(401, { "Content-Type": "text/plain" }); res.end("unauthorized"); return; }
      handleGit(req, res, seat, body);
      return;
    }
    if (pathname === "/inspect" || pathname.startsWith("/inspect/")) {
      const webRes = await inspectHandler(toWebRequest(req, reqOrigin, body));
      await writeWebResponse(res, webRes);
      return;
    }
    if (pathname === "/api/board" || pathname.startsWith("/api/board/")) {
      const seat = findSeat(extractBearer(req.headers.authorization));
      const override = {};
      if (seat && !seat.isAdmin) {
        const pb = new URL(boardUrl);
        const allowAvatar = pb.protocol === "https:" || pb.hostname === "127.0.0.1" || pb.hostname === "localhost";
        override["x-board-profile"] = allowAvatar
          ? seat.name + '; avatar="' + boardUrl + "/avatars/" + seat.avatar + '"'
          : seat.name;
      }
      const webRes = await team.fetch(toWebRequest(req, new URL(boardUrl).origin, body, override));
      await writeWebResponse(res, webRes);
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not_found", path: pathname }));
  } catch (e) {
    if (!res.headersSent) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "internal_error", message: String(e && e.message || e) }));
    }
  }
});

server.listen(port, host, () => {
  console.log(JSON.stringify({ event: "quorum_hub_ready", swarm: swarmName, host, port, boardUrl }));
});
`;
}
