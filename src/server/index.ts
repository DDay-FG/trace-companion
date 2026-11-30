import { statSync } from "node:fs";
import { extname, resolve, sep } from "node:path";
import {
  findCompareGroup as parserFindCompareGroup,
  listSessions as parserListSessions,
  readIncremental as parserReadIncremental,
  readSession as parserReadSession,
  resolveSessionFilePath as parserResolveSessionFilePath,
  type ParserRoots,
} from "../parsers/index.ts";
import type {
  Provider,
  RedactionOptions,
  SessionDetail,
  SessionSummary,
} from "../shared/types.ts";
import { DEFAULT_FONTS_DIR, serveFont } from "./fonts.ts";
import { HerdrService, type HerdrOptions } from "./herdr.ts";
import {
  expandSwarmSessionIds,
  loadTimelineResponse,
  selectDefaultSwarmCoordinatorIds,
  selectDefaultTimelineIds,
  TimelineStreamManager,
  type TimelineStreamOptions,
} from "./timeline.ts";
import {
  StreamManager,
  type StreamDataSource,
  type StreamManagerOptions,
} from "./watcher.ts";

export const SERVER_VERSION = "0.1.0";
export const DEFAULT_PORT = 47890;
export const ALLOWED_HOSTNAME = "127.0.0.1" as const;

const VALID_PROVIDERS = new Set<Provider>([
  "claude",
  "codex",
  "agy",
  "grok",
  "teamup",
]);

const MIME_TYPES: Readonly<Record<string, string>> = Object.freeze({
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".otf": "font/otf",
  ".woff2": "font/woff2",
});

export type ListSessionsQuery = {
  provider?: Provider;
  q?: string;
  limit?: number;
  includeSubagents?: boolean;
  redaction?: RedactionOptions;
};

export interface ServerDataSource extends StreamDataSource {
  listSessions(
    opts?: ListSessionsQuery,
  ): Promise<SessionSummary[]> | SessionSummary[];
  findCompareGroup(
    id?: string,
    opts?: { redaction?: RedactionOptions; limit?: number },
  ): Promise<SessionSummary[]> | SessionSummary[];
}

export type CreateServerOptions = {
  port?: number;
  hostname?: string;
  distDir?: string;
  fontsDir?: string;
  roots?: ParserRoots;
  dataSource?: ServerDataSource;
  streamOptions?: StreamManagerOptions;
  herdrOptions?: HerdrOptions;
  timelineStreamOptions?: TimelineStreamOptions;
};

export type TraceCompanionServer = {
  port: number;
  hostname: typeof ALLOWED_HOSTNAME;
  url: string;
  streamManager: StreamManager;
  herdrService: HerdrService;
  timelineStreamManager: TimelineStreamManager;
  stop: (closeActiveConnections?: boolean) => void;
};

function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders,
    },
  });
}

export function parseRedactionParams(searchParams: URLSearchParams): RedactionOptions {
  const hasSafeParam = searchParams.has("cameraSafe");
  const rawSafe = (searchParams.get("cameraSafe") ?? "").trim().toLowerCase();
  const explicitOff =
    hasSafeParam && (rawSafe === "0" || rawSafe === "false");
  const explicitOn = rawSafe === "1" || rawSafe === "true";

  const rawBlur = searchParams.get("blur") ?? "";
  const customTerms = rawBlur
    .split(",")
    .map((term) => term.trim())
    .filter((term) => term.length > 0);

  if (explicitOff) {
    return { enabled: false };
  }
  if (!explicitOn && customTerms.length === 0) {
    return { enabled: false };
  }
  return customTerms.length > 0 ? { enabled: true, customTerms } : { enabled: true };
}

export function isSafeSessionId(raw: string): boolean {
  if (!raw || raw.length > 1024) return false;
  if (raw.includes("/") || raw.includes("\\") || raw.includes("\0")) return false;
  if (raw.includes("..")) return false;
  if (/\s/.test(raw)) return false;
  return true;
}

function extractSessionIdFromPath(pathname: string, prefix: string): string | null {
  const rawSegment = pathname.slice(prefix.length);
  if (!rawSegment) return null;
  const lowered = rawSegment.toLowerCase();
  if (
    lowered.includes("%2f") ||
    lowered.includes("%5c") ||
    lowered.includes("%00") ||
    lowered.includes("%2e%2e")
  ) {
    return null;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawSegment);
  } catch {
    return null;
  }
  return isSafeSessionId(decoded) ? decoded : null;
}

function parseProviderParam(raw: string | null): Provider | "all" | "invalid" {
  if (!raw) return "all";
  const normalized = raw.trim().toLowerCase();
  if (!normalized || normalized === "all") return "all";
  if (VALID_PROVIDERS.has(normalized as Provider)) {
    return normalized as Provider;
  }
  return "invalid";
}

function parseLimitParam(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
  return Math.min(parsed, 500);
}

async function resolveCompareSessions(
  rawIds: string | null,
  redaction: RedactionOptions,
  dataSource: ServerDataSource,
): Promise<SessionDetail[]> {
  if (rawIds && rawIds.trim().length > 0) {
    const requested = Array.from(
      new Set(
        rawIds
          .split(",")
          .map((id) => id.trim())
          .filter((id) => isSafeSessionId(id)),
      ),
    ).slice(0, 4);

    const loaded = await Promise.all(
      requested.map((id) => dataSource.readSession(id, { redaction })),
    );
    return loaded.filter((item): item is SessionDetail => item !== null);
  }

  let chosenIds: string[] = [];

  // First try provider-aware default compare group (no seed ID) to avoid redundant scan
  try {
    const defaultGroup = await dataSource.findCompareGroup(undefined, {
      redaction,
      limit: 3,
    });
    if (defaultGroup.length >= 2) {
      chosenIds = defaultGroup.slice(0, 3).map((s) => s.id);
    }
  } catch {
    // Fall through to candidate probing
  }

  if (chosenIds.length < 2) {
    const allSessions = await dataSource.listSessions({ redaction, limit: 60 });
    if (allSessions.length === 0) return [];

    const topLevel = allSessions.filter((s) => !s.parentSessionId);
    const candidates = topLevel.length > 0 ? topLevel : allSessions;

    // Probe recent teamup / top-level sessions for a cross-lab compare group
    const groupProbeOrder = [
      ...candidates.filter((s) => s.provider === "teamup").slice(0, 5),
      ...candidates.filter((s) => s.provider !== "teamup").slice(0, 5),
    ];
    const probed = new Set<string>();

    for (const candidate of groupProbeOrder) {
      if (probed.has(candidate.id)) continue;
      probed.add(candidate.id);
      try {
        const group = await dataSource.findCompareGroup(candidate.id, {
          redaction,
          limit: 3,
        });
        if (group.length >= 2) {
          const picked: SessionSummary[] = [];
          const seenProviders = new Set<string>();
          for (const item of group) {
            const providerKey = item.model
              ? `${item.provider}:${item.model}`
              : item.provider;
            if (!seenProviders.has(item.provider)) {
              seenProviders.add(item.provider);
              picked.push(item);
            } else if (picked.length < 3 && !seenProviders.has(providerKey)) {
              seenProviders.add(providerKey);
              picked.push(item);
            }
            if (picked.length >= 3) break;
          }
          chosenIds =
            picked.length < 2
              ? group.slice(0, 3).map((s) => s.id)
              : picked.map((s) => s.id);
          break;
        }
      } catch {
        // Ignore individual lookup failures and fall back to distinct providers
      }
    }

    // Fallback: top 3 distinct providers by recency
    if (chosenIds.length < 2) {
      const byProvider = new Map<Provider, SessionSummary>();
      for (const session of candidates) {
        if (!byProvider.has(session.provider)) {
          byProvider.set(session.provider, session);
        }
        if (byProvider.size >= 3) break;
      }
      chosenIds = Array.from(byProvider.values()).map((s) => s.id);
    }
  }

  const loaded = await Promise.all(
    chosenIds.map((id) => dataSource.readSession(id, { redaction })),
  );
  return loaded.filter((item): item is SessionDetail => item !== null);
}

async function serveStaticFile(
  pathname: string,
  method: string,
  distDir: string,
): Promise<Response> {
  if (method !== "GET" && method !== "HEAD") {
    return jsonResponse({ error: "Method not allowed" }, 405);
  }

  const lowered = pathname.toLowerCase();
  if (
    lowered.includes("%2e%2e") ||
    lowered.includes("%5c") ||
    lowered.includes("%00") ||
    pathname.includes("\\") ||
    pathname.includes("\0")
  ) {
    return jsonResponse({ error: "Not found" }, 404);
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return jsonResponse({ error: "Not found" }, 404);
  }

  if (decoded.includes("..") || decoded.includes("\\") || decoded.includes("\0")) {
    return jsonResponse({ error: "Not found" }, 404);
  }

  const relPath =
    decoded === "/" || decoded === ""
      ? "index.html"
      : decoded.replace(/^\/+/, "");

  const resolvedDist = resolve(distDir);
  const fullPath = resolve(resolvedDist, relPath);
  if (fullPath !== resolvedDist && !fullPath.startsWith(resolvedDist + sep)) {
    return jsonResponse({ error: "Not found" }, 404);
  }

  try {
    const stat = statSync(fullPath);
    if (!stat.isFile()) {
      return jsonResponse({ error: "Not found" }, 404);
    }
  } catch {
    if (relPath === "favicon.ico") {
      return new Response(null, {
        status: 204,
        headers: {
          "Cache-Control": "public, max-age=86400",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }
    if (relPath === "index.html") {
      return new Response(
        "UI bundle not built yet. Run `bun run build:ui` first.",
        {
          status: 503,
          headers: {
            "Content-Type": "text/plain; charset=utf-8",
            "X-Content-Type-Options": "nosniff",
          },
        },
      );
    }
    return jsonResponse({ error: "Not found" }, 404);
  }

  const file = Bun.file(fullPath);
  const contentType =
    MIME_TYPES[extname(fullPath).toLowerCase()] ?? "application/octet-stream";

  return new Response(method === "HEAD" ? null : file, {
    status: 200,
    headers: {
      "Content-Type": contentType,
      "Content-Length": String(file.size),
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export function createParserDataSource(roots?: ParserRoots): ServerDataSource {
  return {
    listSessions(opts) {
      return parserListSessions({
        provider: opts?.provider,
        q: opts?.q,
        limit: opts?.limit,
        includeSubagents: opts?.includeSubagents,
        redact: opts?.redaction,
        roots,
      });
    },
    readSession(id, opts) {
      return parserReadSession(id, {
        redact: opts?.redaction,
        roots,
      });
    },
    readIncremental(id, fromByteOffset, opts) {
      return parserReadIncremental(id, fromByteOffset, {
        redact: opts?.redaction,
        roots,
      });
    },
    findCompareGroup(id, opts) {
      return parserFindCompareGroup(id, {
        redact: opts?.redaction,
        limit: opts?.limit,
        roots,
      });
    },
    resolveWatchPath(id) {
      return parserResolveSessionFilePath(id, roots)?.filePath ?? null;
    },
  };
}

export function assertLocalhostHostname(hostname: string | undefined): void {
  if (hostname !== undefined && hostname !== ALLOWED_HOSTNAME) {
    throw new Error(
      `Refusing non-localhost binding "${hostname}": server binds strictly to ${ALLOWED_HOSTNAME}`,
    );
  }
}

export function createServer(
  opts: CreateServerOptions = {},
): TraceCompanionServer {
  assertLocalhostHostname(opts.hostname);

  const port = opts.port ?? DEFAULT_PORT;
  const distDir = opts.distDir ?? resolve(import.meta.dir, "..", "..", "dist");
  const fontsDir = opts.fontsDir ?? DEFAULT_FONTS_DIR;
  const dataSource = opts.dataSource ?? createParserDataSource(opts.roots);
  const streamManager = new StreamManager(opts.streamOptions);
  const timelineStreamManager = new TimelineStreamManager(
    opts.timelineStreamOptions,
  );
  const herdrService = new HerdrService(
    () =>
      dataSource.listSessions({
        redaction: { enabled: false },
        limit: 150,
      }),
    opts.herdrOptions,
  );

  const bunServer = Bun.serve({
    hostname: ALLOWED_HOSTNAME,
    port,
    idleTimeout: 0,
    async fetch(req: Request): Promise<Response> {
      try {
        const url = new URL(req.url);
        const { pathname, searchParams } = url;

        if (req.method !== "GET" && req.method !== "HEAD") {
          return jsonResponse({ error: "Method not allowed" }, 405);
        }

        if (pathname === "/api/health") {
          return jsonResponse({
            ok: true,
            version: SERVER_VERSION,
            pid: process.pid,
          });
        }

        if (pathname === "/api/sessions") {
          const providerParam = parseProviderParam(searchParams.get("provider"));
          if (providerParam === "invalid") {
            return jsonResponse({ sessions: [] });
          }
          const q = (searchParams.get("q") ?? "").trim() || undefined;
          const limit = parseLimitParam(searchParams.get("limit"));
          const rawSub = (searchParams.get("includeSubagents") ?? "").trim().toLowerCase();
          const includeSubagents = rawSub === "1" || rawSub === "true";
          const redaction = parseRedactionParams(searchParams);

          let sessions = await dataSource.listSessions({
            provider: providerParam === "all" ? undefined : providerParam,
            q,
            limit,
            includeSubagents,
            redaction,
          });

          if (providerParam !== "all") {
            sessions = sessions.filter((s) => s.provider === providerParam);
          }
          if (limit !== undefined && sessions.length > limit) {
            sessions = sessions.slice(0, limit);
          }
          return jsonResponse({ sessions });
        }

        if (pathname.startsWith("/api/session/")) {
          const id = extractSessionIdFromPath(pathname, "/api/session/");
          if (!id) {
            return jsonResponse({ error: "Session not found" }, 404);
          }
          const redaction = parseRedactionParams(searchParams);
          const detail = await dataSource.readSession(id, { redaction });
          if (!detail) {
            return jsonResponse({ error: "Session not found" }, 404);
          }
          return jsonResponse(detail);
        }

        if (pathname === "/api/compare") {
          const redaction = parseRedactionParams(searchParams);
          const sessions = await resolveCompareSessions(
            searchParams.get("ids"),
            redaction,
            dataSource,
          );
          return jsonResponse({ sessions });
        }

        if (pathname === "/api/timeline") {
          const redaction = parseRedactionParams(searchParams);
          const rawExpand = (searchParams.get("expandSwarm") ?? "").trim().toLowerCase();
          const expandSwarm = rawExpand === "1" || rawExpand === "true";
          const rawIds = searchParams.get("ids");
          const baseIds =
            rawIds && rawIds.trim().length > 0
              ? Array.from(
                  new Set(
                    rawIds
                      .split(",")
                      .map((id) => id.trim())
                      .filter((id) => isSafeSessionId(id)),
                  ),
                ).slice(0, 6)
              : expandSwarm
                ? await selectDefaultSwarmCoordinatorIds(dataSource, () =>
                    herdrService.getSnapshot({ enabled: false }),
                  )
                : await selectDefaultTimelineIds(
                    dataSource,
                    () => herdrService.getSnapshot({ enabled: false }),
                    4,
                  );
          const sessionIds = expandSwarm
            ? await expandSwarmSessionIds(baseIds, dataSource)
            : baseIds;
          const { timeline } = await loadTimelineResponse(
            sessionIds,
            redaction,
            dataSource,
          );
          return jsonResponse(timeline);
        }

        if (pathname === "/api/timeline/stream") {
          const redaction = parseRedactionParams(searchParams);
          const rawExpand = (searchParams.get("expandSwarm") ?? "").trim().toLowerCase();
          const expandSwarm = rawExpand === "1" || rawExpand === "true";
          const rawIds = searchParams.get("ids");
          const baseIds =
            rawIds && rawIds.trim().length > 0
              ? Array.from(
                  new Set(
                    rawIds
                      .split(",")
                      .map((id) => id.trim())
                      .filter((id) => isSafeSessionId(id)),
                  ),
                ).slice(0, 6)
              : expandSwarm
                ? await selectDefaultSwarmCoordinatorIds(dataSource, () =>
                    herdrService.getSnapshot({ enabled: false }),
                  )
                : await selectDefaultTimelineIds(
                    dataSource,
                    () => herdrService.getSnapshot({ enabled: false }),
                    4,
                  );
          return timelineStreamManager.createStreamResponse(
            req,
            baseIds,
            redaction,
            dataSource,
            { expandSwarm },
          );
        }

        if (pathname === "/api/herdr") {
          const redaction = parseRedactionParams(searchParams);
          const snapshot = await herdrService.getSnapshot(redaction);
          return jsonResponse(snapshot);
        }

        if (pathname === "/api/herdr/stream") {
          const redaction = parseRedactionParams(searchParams);
          return herdrService.createStreamResponse(req, redaction);
        }

        if (pathname === "/api/stream") {
          const rawId = searchParams.get("id") ?? "";
          if (!isSafeSessionId(rawId)) {
            return jsonResponse({ error: "Session not found" }, 404);
          }
          const redaction = parseRedactionParams(searchParams);
          const streamResp = await streamManager.createStreamResponse(
            req,
            rawId,
            redaction,
            dataSource,
          );
          if (!streamResp) {
            return jsonResponse({ error: "Session not found" }, 404);
          }
          return streamResp;
        }

        if (pathname.startsWith("/fonts/")) {
          return serveFont(pathname, req.method, fontsDir);
        }

        if (pathname.startsWith("/api/")) {
          return jsonResponse({ error: "Not found" }, 404);
        }

        return serveStaticFile(pathname, req.method, distDir);
      } catch {
        return jsonResponse({ error: "Internal server error" }, 500);
      }
    },
  });

  const boundPort = bunServer.port ?? port;
  const serverUrl = `http://${ALLOWED_HOSTNAME}:${boundPort}`;

  return {
    port: boundPort,
    hostname: ALLOWED_HOSTNAME,
    url: serverUrl,
    streamManager,
    herdrService,
    timelineStreamManager,
    stop(closeActiveConnections = true) {
      streamManager.closeAll();
      timelineStreamManager.closeAll();
      herdrService.closeAll();
      bunServer.stop(closeActiveConnections);
    },
  };
}

export function parsePortArg(
  argv: string[],
  envPort: string | undefined = process.env.PORT,
): number {
  let rawPort = envPort;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--port" && i + 1 < argv.length) {
      rawPort = argv[i + 1];
      i++;
    } else if (arg.startsWith("--port=")) {
      rawPort = arg.slice("--port=".length);
    }
  }
  if (!rawPort) return DEFAULT_PORT;
  const parsed = Number.parseInt(rawPort, 10);
  if (!Number.isFinite(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`Invalid port "${rawPort}". Expected an integer between 1 and 65535.`);
  }
  return parsed;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(
      `Usage: bun run src/server/index.ts [--port <N>]\n\nBinds strictly to ${ALLOWED_HOSTNAME} (default port ${DEFAULT_PORT}, override via PORT or --port).`,
    );
    process.exit(0);
  }

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--host" && i + 1 < args.length) {
      assertLocalhostHostname(args[i + 1]);
      i++;
    } else if (arg.startsWith("--host=")) {
      assertLocalhostHostname(arg.slice("--host=".length));
    }
  }
  if (process.env.HOST) {
    assertLocalhostHostname(process.env.HOST);
  }

  const port = parsePortArg(args);
  const server = createServer({ port });
  console.log(`traceCompanion server listening at ${server.url} (pid ${process.pid})`);

  const shutdown = () => {
    server.stop(true);
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
