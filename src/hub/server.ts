import crypto from "node:crypto";
import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { board, HttpError } from "@vercel/board";
import { local } from "@vercel/board/backend-local";
import { inspector } from "@vercel/board/inspect";

export interface HubSeatIdentity {
  name: string;
  avatar: string;
  role: string;
  token: string;
  isAdmin?: boolean;
}

export interface QuorumHubOptions {
  swarmName: string;
  host?: string;
  port?: number;
  /** Canonical base URL clients use for /api/board (e.g. http://board.internal:4100/api/board). */
  boardUrl?: string;
  dataDir: string;
  memory?: boolean;
  seats: HubSeatIdentity[];
  /** Optional channels to pre-create on startup. */
  channels?: string[];
  /** Disable bare git repo initialization (useful for memory-only unit tests). */
  enableGit?: boolean;
}

export interface RunningQuorumHub {
  server: http.Server;
  host: string;
  port: number;
  boardUrl: string;
  gitUrl: string;
  inspectUrl: string;
  close: () => Promise<void>;
}

function timingSafeTokenMatch(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function extractBearerToken(authHeader: string | null | undefined): string | null {
  if (!authHeader) return null;
  const m = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  return m ? m[1].trim() : null;
}

function findSeatByToken(seats: HubSeatIdentity[], token: string | null): HubSeatIdentity | null {
  if (!token) return null;
  let matched: HubSeatIdentity | null = null;
  for (const seat of seats) {
    if (timingSafeTokenMatch(seat.token, token)) {
      matched = seat;
    }
  }
  return matched;
}

function ensureBareGitRepo(repoDir: string): void {
  if (fs.existsSync(path.join(repoDir, "HEAD"))) {
    return;
  }
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init", "--bare", "--initial-branch=main", repoDir], { stdio: "ignore" });
  execFileSync("git", ["-C", repoDir, "config", "http.receivepack", "true"], { stdio: "ignore" });
  execFileSync("git", ["-C", repoDir, "config", "http.uploadpack", "true"], { stdio: "ignore" });
}

function findGitHttpBackend(): string {
  const candidates = [
    "/usr/lib/git-core/git-http-backend",
    "/usr/libexec/git-core/git-http-backend",
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  try {
    const execPath = execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim();
    const resolved = path.join(execPath, "git-http-backend");
    if (fs.existsSync(resolved)) return resolved;
  } catch {
    // fall through
  }
  throw new Error("git-http-backend not found on PATH or standard git-core locations");
}

function listGitBranches(repoDir: string): Array<{ name: string; sha: string }> {
  if (!fs.existsSync(path.join(repoDir, "HEAD"))) return [];
  try {
    const out = execFileSync(
      "git",
      ["-C", repoDir, "for-each-ref", "--format=%(refname:short) %(objectname:short)", "refs/heads"],
      { encoding: "utf8" },
    );
    return out
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const [name, sha] = line.split(" ");
        return { name, sha: sha ?? "" };
      });
  } catch {
    return [];
  }
}

async function readIncomingBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks);
}

function toWebRequest(
  req: IncomingMessage,
  origin: string,
  body: Buffer,
  overrideHeaders?: Record<string, string>,
): Request {
  const url = new URL(req.url || "/", origin);
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) {
      for (const item of v) headers.append(k, item);
    } else {
      headers.set(k, v);
    }
  }
  if (overrideHeaders) {
    for (const [k, v] of Object.entries(overrideHeaders)) {
      headers.set(k, v);
    }
  }
  const method = (req.method || "GET").toUpperCase();
  const hasBody = method !== "GET" && method !== "HEAD" && body.length > 0;
  return new Request(url, {
    method,
    headers,
    body: hasBody ? new Uint8Array(body) : undefined,
  });
}

async function writeWebResponse(res: ServerResponse, webRes: Response): Promise<void> {
  res.statusCode = webRes.status;
  webRes.headers.forEach((value, key) => {
    if (key.toLowerCase() === "transfer-encoding") return;
    res.setHeader(key, value);
  });
  if (!webRes.body) {
    res.end();
    return;
  }
  const reader = webRes.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!res.writableEnded) {
        res.write(Buffer.from(value));
      }
    }
  } catch {
    // client disconnected (e.g. SSE stream closed)
  } finally {
    if (!res.writableEnded) {
      res.end();
    }
  }
}

function handleGitHttp(
  req: IncomingMessage,
  res: ServerResponse,
  gitRoot: string,
  seat: HubSeatIdentity,
  body: Buffer,
): void {
  const parsed = new URL(req.url || "/", "http://localhost");
  const pathInfo = parsed.pathname.slice("/git".length);
  if (!pathInfo || pathInfo.includes("..")) {
    res.writeHead(400, { "Content-Type": "text/plain" });
    res.end("invalid git path");
    return;
  }

  let backendBin: string;
  try {
    backendBin = findGitHttpBackend();
  } catch (err) {
    res.writeHead(500, { "Content-Type": "text/plain" });
    res.end(err instanceof Error ? err.message : "git backend unavailable");
    return;
  }

  const env: NodeJS.ProcessEnv = {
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
  };

  const child = spawn(backendBin, [], { env, stdio: ["pipe", "pipe", "pipe"] });
  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];

  child.stdout.on("data", (c: Buffer) => stdoutChunks.push(c));
  child.stderr.on("data", (c: Buffer) => stderrChunks.push(c));

  child.on("error", (err) => {
    if (!res.headersSent) {
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end(`git-http-backend error: ${err.message}`);
    }
  });

  child.on("close", (code) => {
    const raw = Buffer.concat(stdoutChunks);
    const sepCrlf = raw.indexOf("\r\n\r\n");
    const sepLf = raw.indexOf("\n\n");
    let headerEnd = -1;
    let bodyStart = -1;
    if (sepCrlf !== -1 && (sepLf === -1 || sepCrlf < sepLf)) {
      headerEnd = sepCrlf;
      bodyStart = sepCrlf + 4;
    } else if (sepLf !== -1) {
      headerEnd = sepLf;
      bodyStart = sepLf + 2;
    }
    if (headerEnd === -1) {
      res.writeHead(code === 0 ? 500 : 502, { "Content-Type": "text/plain" });
      res.end(Buffer.concat(stderrChunks).toString("utf8") || "malformed git CGI response");
      return;
    }
    const headerLines = raw.subarray(0, headerEnd).toString("utf8").split(/\r?\n/);
    let statusCode = 200;
    const outHeaders: Record<string, string> = {};
    for (const line of headerLines) {
      const idx = line.indexOf(":");
      if (idx === -1) continue;
      const key = line.slice(0, idx).trim();
      const val = line.slice(idx + 1).trim();
      if (key.toLowerCase() === "status") {
        const parsedStatus = Number.parseInt(val.split(/\s+/)[0] || "200", 10);
        if (Number.isFinite(parsedStatus)) statusCode = parsedStatus;
      } else {
        outHeaders[key] = val;
      }
    }
    res.writeHead(statusCode, outHeaders);
    res.end(raw.subarray(bodyStart));
  });

  if (body.length > 0) {
    child.stdin.write(body);
  }
  child.stdin.end();
}

export async function startQuorumHub(options: QuorumHubOptions): Promise<RunningQuorumHub> {
  const host = options.host ?? "0.0.0.0";
  const requestedPort = options.port ?? 4100;
  const dataDir = path.resolve(options.dataDir);
  const boardDir = path.join(dataDir, "board");
  const gitRoot = path.join(dataDir, "git");
  const workspaceRepoDir = path.join(gitRoot, "workspace.git");

  if (!options.memory) {
    fs.mkdirSync(boardDir, { recursive: true });
  }
  const enableGit = options.enableGit ?? !options.memory;
  if (enableGit) {
    ensureBareGitRepo(workspaceRepoDir);
  }

  const startedAt = Date.now();
  const seats = options.seats;
  const principalId = `quorum:swarm:${options.swarmName}`;
  let resolvedBoardUrl =
    options.boardUrl || `http://127.0.0.1:${requestedPort}/api/board`;

  const backend = local(options.memory ? { memory: true } : { dir: boardDir });

  // We resolve the board instance once the HTTP server binds so port 0 works cleanly in tests.
  let teamHandle: ReturnType<typeof board> | null = null;
  let inspectHandler: ReturnType<typeof inspector> | null = null;

  const initBoard = (actualPort: number) => {
    resolvedBoardUrl = options.boardUrl || `http://127.0.0.1:${actualPort}/api/board`;
    const team = board({
      backend,
      url: resolvedBoardUrl,
      basePath: "/api/board",
      authenticate: async (req) => {
        const seat = findSeatByToken(seats, req.credential);
        if (!seat) {
          throw new HttpError(401, "unauthorized", "invalid or missing Quorum seat token");
        }
        return {
          id: principalId,
          kind: "person" as const,
          handle: options.swarmName,
        };
      },
    });
    teamHandle = team;
    inspectHandler = inspector({
      board: team,
      basePath: "/inspect",
    });
  };

  const server = http.createServer(async (req, res) => {
    try {
      const parsed = new URL(req.url || "/", "http://localhost");
      const pathname = parsed.pathname;

      if (pathname === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            swarm: options.swarmName,
            uptime_secs: Math.floor((Date.now() - startedAt) / 1000),
            seats: seats.filter((s) => !s.isAdmin).map((s) => ({
              name: s.name,
              role: s.role,
              avatar: s.avatar,
            })),
          }),
        );
        return;
      }

      if (pathname === "/" || pathname === "") {
        res.writeHead(302, { Location: "/inspect" });
        res.end();
        return;
      }

      const body = await readIncomingBody(req);
      const reqHost = req.headers.host || `127.0.0.1:${requestedPort}`;
      const forwardedProto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim();
      const proto = forwardedProto === "https" ? "https" : "http";
      const reqOrigin = `${proto}://${reqHost}`;

      if (pathname === "/api/quorum/status") {
        const token = extractBearerToken(req.headers.authorization);
        const seat = findSeatByToken(seats, token);
        if (!seat) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "unauthorized" }));
          return;
        }
        const channelsResp = teamHandle ? await teamHandle.channels() : { channels: [] };
        const tasksResp = teamHandle ? await teamHandle.tasks.list({ state: "all" }) : { tasks: [] };
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            swarm: options.swarmName,
            uptime_secs: Math.floor((Date.now() - startedAt) / 1000),
            board_url: resolvedBoardUrl,
            channels: channelsResp.channels,
            tasks: tasksResp.tasks,
            branches: enableGit ? listGitBranches(workspaceRepoDir) : [],
            seats: seats.filter((s) => !s.isAdmin).map((s) => ({
              name: s.name,
              role: s.role,
              avatar: s.avatar,
            })),
          }),
        );
        return;
      }

      if (pathname.startsWith("/git/")) {
        if (!enableGit) {
          res.writeHead(404, { "Content-Type": "text/plain" });
          res.end("git disabled");
          return;
        }
        const token = extractBearerToken(req.headers.authorization);
        const seat = findSeatByToken(seats, token);
        if (!seat) {
          res.writeHead(401, { "Content-Type": "text/plain" });
          res.end("unauthorized");
          return;
        }
        handleGitHttp(req, res, gitRoot, seat, body);
        return;
      }

      if (pathname === "/inspect" || pathname.startsWith("/inspect/")) {
        if (!inspectHandler) {
          res.writeHead(503, { "Content-Type": "text/plain" });
          res.end("hub initializing");
          return;
        }
        const webReq = toWebRequest(req, reqOrigin, body);
        const webRes = await inspectHandler(webReq);
        await writeWebResponse(res, webRes);
        return;
      }

      if (pathname === "/api/board" || pathname.startsWith("/api/board/")) {
        if (!teamHandle) {
          res.writeHead(503, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "hub_initializing" }));
          return;
        }
        // Pin x-board-profile for non-admin seats so one agent VM cannot impersonate another seat.
        const token = extractBearerToken(req.headers.authorization);
        const seat = findSeatByToken(seats, token);
        const overrideHeaders: Record<string, string> = {};
        if (seat && !seat.isAdmin) {
          const parsedBoard = new URL(resolvedBoardUrl);
          const canUseHttpAvatar =
            parsedBoard.protocol === "https:" ||
            parsedBoard.hostname === "127.0.0.1" ||
            parsedBoard.hostname === "localhost";
          overrideHeaders["x-board-profile"] = canUseHttpAvatar
            ? `${seat.name}; avatar="${resolvedBoardUrl}/avatars/${seat.avatar}"`
            : seat.name;
        }
        const webReq = toWebRequest(req, new URL(resolvedBoardUrl).origin, body, overrideHeaders);
        const webRes = await teamHandle.fetch(webReq);
        await writeWebResponse(res, webRes);
        return;
      }

      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not_found", path: pathname }));
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: "internal_error",
            message: err instanceof Error ? err.message : String(err),
          }),
        );
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : requestedPort;
  initBoard(actualPort);

  // Pre-create requested channels idempotently using the board's in-process handle.
  if (teamHandle && options.channels) {
    for (const ch of options.channels) {
      try {
        await (teamHandle as ReturnType<typeof board>).createChannel(ch);
      } catch {
        // Channel may already exist on restart or fork.
      }
    }
  }

  const origin = new URL(resolvedBoardUrl).origin;
  return {
    server,
    host,
    port: actualPort,
    boardUrl: resolvedBoardUrl,
    gitUrl: `${origin}/git/workspace.git`,
    inspectUrl: `${origin}/inspect`,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await backend.close();
    },
  };
}
