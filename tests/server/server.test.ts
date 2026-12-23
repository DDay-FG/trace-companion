import { afterEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  redactSessionDetail,
  redactSessionSummary,
  redactTraceItem,
} from "../../src/shared/redact.ts";
import { detectSignals } from "../../src/shared/signals.ts";
import type {
  RedactionOptions,
  SessionDetail,
  SessionSummary,
  TraceItem,
} from "../../src/shared/types.ts";
import {
  buildBrowserUrl,
  buildNativeAppArgs,
  parseCliArgs,
} from "../../src/server/cli.ts";
import { FONT_ALLOWLIST } from "../../src/server/fonts.ts";
import {
  ALLOWED_HOSTNAME,
  createServer,
  SERVER_VERSION,
  type ServerDataSource,
  type TraceCompanionServer,
} from "../../src/server/index.ts";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");

type SseMessage = {
  event: string;
  data: string;
};

class SseReader {
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private decoder = new TextDecoder();
  private buffer = "";

  constructor(body: ReadableStream<Uint8Array>) {
    this.reader = body.getReader();
  }

  async nextEvent(timeoutMs = 2000): Promise<SseMessage> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const sepIdx = this.buffer.indexOf("\n\n");
      if (sepIdx !== -1) {
        const frame = this.buffer.slice(0, sepIdx);
        this.buffer = this.buffer.slice(sepIdx + 2);
        let event = "message";
        const dataLines: string[] = [];
        for (const line of frame.split("\n")) {
          if (line.startsWith("event:")) {
            event = line.slice("event:".length).trim();
          } else if (line.startsWith("data:")) {
            dataLines.push(line.slice("data:".length).trimStart());
          }
        }
        return { event, data: dataLines.join("\n") };
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`Timed out waiting for SSE event after ${timeoutMs}ms`);
      }

      const chunk = await Promise.race([
        this.reader.read(),
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error(`Timed out reading SSE stream after ${timeoutMs}ms`)),
            remaining,
          ),
        ),
      ]);
      if (chunk.done) {
        throw new Error("SSE stream closed before next event");
      }
      this.buffer += this.decoder.decode(chunk.value, { stream: true });
    }
  }

  async close(): Promise<void> {
    try {
      await this.reader.cancel();
    } catch {
      // Ignore cancel errors
    }
  }
}

/**
 * Minimal real-file JSONL data source for testing watcher + HTTP plumbing independently,
 * using the real shared redactor and signal detector.
 */
function createTempJsonlDataSource(
  sessions: Array<{
    id: string;
    provider: SessionSummary["provider"];
    title: string;
    project: string;
    model?: string;
    updatedAt: string;
    filePath: string;
  }>,
  compareGroupIds?: string[],
): ServerDataSource {
  const byId = new Map(sessions.map((s) => [s.id, s]));

  function parseLinesFromBuffer(
    raw: Buffer,
    startIndex: number,
  ): TraceItem[] {
    const text = raw.toString("utf8");
    const lines = text.split("\n").filter((l) => l.trim().length > 0);
    const items: TraceItem[] = [];
    for (let i = 0; i < lines.length; i++) {
      const parsed = JSON.parse(lines[i]!) as {
        id?: string;
        kind: TraceItem["kind"];
        text: string;
        timestamp?: string;
      };
      const item: TraceItem = {
        id: parsed.id ?? `item-${startIndex + i}`,
        kind: parsed.kind,
        text: parsed.text,
        charCount: parsed.text.length,
        timestamp: parsed.timestamp,
      };
      if (item.kind === "thinking") {
        const signals = detectSignals(item.text);
        if (signals.length > 0) item.signals = signals;
      }
      items.push(item);
    }
    return items;
  }

  function buildSummary(
    meta: (typeof sessions)[number],
    items: TraceItem[],
  ): SessionSummary {
    const thinkingItems = items.filter((i) => i.kind === "thinking");
    return {
      id: meta.id,
      provider: meta.provider,
      title: meta.title,
      project: meta.project,
      filePath: meta.filePath,
      model: meta.model,
      updatedAt: meta.updatedAt,
      isActive: true,
      thinkingCount: thinkingItems.length,
      thinkingChars: thinkingItems.reduce((sum, i) => sum + i.charCount, 0),
      toolCount: items.filter((i) => i.kind === "tool").length,
      signalCount: thinkingItems.reduce(
        (sum, i) => sum + (i.signals?.length ?? 0),
        0,
      ),
      subagentCount: 0,
    };
  }

  return {
    listSessions(opts) {
      let list = sessions.map((meta) => {
        const buf = readFileSync(meta.filePath);
        const items = parseLinesFromBuffer(buf, 0);
        const summary = buildSummary(meta, items);
        return redactSessionSummary(summary, opts?.redaction);
      });
      if (opts?.provider) {
        list = list.filter((s) => s.provider === opts.provider);
      }
      if (opts?.q) {
        const needle = opts.q.toLowerCase();
        list = list.filter(
          (s) =>
            s.title.toLowerCase().includes(needle) ||
            s.project.toLowerCase().includes(needle),
        );
      }
      if (opts?.limit) {
        list = list.slice(0, opts.limit);
      }
      return list;
    },

    readSession(id, opts) {
      const meta = byId.get(id);
      if (!meta) return null;
      const buf = readFileSync(meta.filePath);
      const items = parseLinesFromBuffer(buf, 0);
      const detail: SessionDetail = {
        summary: buildSummary(meta, items),
        items,
        subagents: [],
        linkedRuns: [],
        byteOffset: buf.byteLength,
      };
      return redactSessionDetail(detail, opts?.redaction);
    },

    readIncremental(id, fromByteOffset, opts) {
      const meta = byId.get(id);
      if (!meta) return null;
      const buf = readFileSync(meta.filePath);
      const allItems = parseLinesFromBuffer(buf, 0);
      if (buf.byteLength <= fromByteOffset) {
        return {
          items: [],
          summary: redactSessionSummary(
            buildSummary(meta, allItems),
            opts?.redaction,
          ),
          byteOffset: buf.byteLength,
        };
      }
      const deltaBuf = buf.subarray(fromByteOffset);
      const newItems = parseLinesFromBuffer(deltaBuf, allItems.length).map(
        (item) => redactTraceItem(item, opts?.redaction),
      );
      const summary = redactSessionSummary(
        buildSummary(meta, allItems),
        opts?.redaction,
      );
      return {
        items: newItems,
        summary,
        byteOffset: buf.byteLength,
      };
    },

    findCompareGroup(_id, opts) {
      if (!compareGroupIds) return [];
      return compareGroupIds
        .map((gid) => byId.get(gid))
        .filter((m): m is (typeof sessions)[number] => Boolean(m))
        .map((meta) => {
          const buf = readFileSync(meta.filePath);
          const items = parseLinesFromBuffer(buf, 0);
          return redactSessionSummary(
            buildSummary(meta, items),
            opts?.redaction,
          );
        });
    },

    resolveWatchPath(id) {
      return byId.get(id)?.filePath ?? null;
    },
  };
}

const activeServers: TraceCompanionServer[] = [];
const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "trace-companion-server-test-"));
  tempDirs.push(dir);
  return dir;
}

function trackServer(server: TraceCompanionServer): TraceCompanionServer {
  activeServers.push(server);
  return server;
}

afterEach(() => {
  while (activeServers.length > 0) {
    activeServers.pop()?.stop(true);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("traceCompanion server", () => {
  test("binds strictly to 127.0.0.1 and refuses non-localhost binding", () => {
    expect(() => createServer({ port: 0, hostname: "0.0.0.0" })).toThrow(
      /127\.0\.0\.1/,
    );
    expect(() => createServer({ port: 0, hostname: "localhost" })).toThrow(
      /127\.0\.0\.1/,
    );
    const server = trackServer(createServer({ port: 0 }));
    expect(server.hostname).toBe(ALLOWED_HOSTNAME);
    expect(server.url.startsWith("http://127.0.0.1:")).toBe(true);
  });

  test("GET /api/health returns version, pid, and nosniff header; rejects non-GET", async () => {
    const server = trackServer(createServer({ port: 0 }));

    const res = await fetch(`${server.url}/api/health`);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    const body = (await res.json()) as { ok: boolean; version: string; pid: number };
    expect(body).toEqual({
      ok: true,
      version: SERVER_VERSION,
      pid: process.pid,
    });

    const postRes = await fetch(`${server.url}/api/health`, { method: "POST" });
    expect(postRes.status).toBe(405);
    expect(postRes.headers.get("x-content-type-options")).toBe("nosniff");
  });

  test("serves allowlisted Söhne fonts and blocks arbitrary font paths", async () => {
    // Constructed files: the licensed fonts are not in this repository.
    const fontsDir = createTempDir();
    for (const fileName of Object.values(FONT_ALLOWLIST)) {
      writeFileSync(join(fontsDir, fileName), "OTTO".padEnd(10_001, "\0"));
    }
    const server = trackServer(createServer({ port: 0, fontsDir }));

    for (const fontRoute of Object.keys(FONT_ALLOWLIST)) {
      const res = await fetch(`${server.url}${fontRoute}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("font/otf");
      expect(res.headers.get("cache-control")).toBe("public, max-age=86400");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      const bytes = new Uint8Array(await res.arrayBuffer());
      expect(bytes.byteLength).toBeGreaterThan(10_000);
      // OpenType CFF ('OTTO') or TrueType (0x00010000)
      const header = String.fromCharCode(
        bytes[0]!,
        bytes[1]!,
        bytes[2]!,
        bytes[3]!,
      );
      expect(header === "OTTO" || (bytes[0] === 0 && bytes[1] === 1)).toBe(true);
    }

    for (const blocked of [
      "/fonts/../etc/passwd",
      "/fonts/%2e%2e/etc/passwd",
      "/fonts/Söhne-Buch.otf",
      "/fonts/not-in-allowlist.otf",
    ]) {
      const res = await fetch(`${server.url}${blocked}`);
      expect(res.status).toBe(404);
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    }
  });

  test("serves static dist files safely and blocks path traversal", async () => {
    const distDir = createTempDir();
    writeFileSync(join(distDir, "index.html"), "<!doctype html><title>ok</title>");
    writeFileSync(join(distDir, "main.js"), "console.log('ok');");
    writeFileSync(join(distDir, "styles.css"), "body { color: #fff; }");

    const server = trackServer(createServer({ port: 0, distDir }));

    const indexRes = await fetch(`${server.url}/`);
    expect(indexRes.status).toBe(200);
    expect(indexRes.headers.get("content-type")).toContain("text/html");
    expect(await indexRes.text()).toContain("<title>ok</title>");

    const faviconRes = await fetch(`${server.url}/favicon.ico`);
    expect(faviconRes.status).toBe(204);

    const traversalRes = await fetch(`${server.url}/%2e%2e/package.json`);
    expect(traversalRes.status).toBe(404);
  });

  test("handles /api/sessions, /api/session/:id (including 404 and traversal), /api/compare, and Camera Safe", async () => {
    const dir = createTempDir();
    const claudeFile = join(dir, "claude.jsonl");
    const codexFile = join(dir, "codex.jsonl");
    const agyFile = join(dir, "agy.jsonl");

    writeFileSync(
      claudeFile,
      [
        JSON.stringify({
          id: "t1",
          kind: "thinking",
          text: "Checking /Users/alice/projects on 100.64.42.7 and dev-box-01 for acme with sk-proj-secret1234567890.",
          timestamp: "2026-11-30T01:00:00Z",
        }),
        JSON.stringify({
          id: "a1",
          kind: "assistant",
          text: "Contact alice@example.com about nebula.",
          timestamp: "2026-11-30T01:00:05Z",
        }),
      ].join("\n") + "\n",
    );
    writeFileSync(
      codexFile,
      JSON.stringify({
        id: "c1",
        kind: "thinking",
        text: "Probably need a workaround for codex trace.",
      }) + "\n",
    );
    writeFileSync(
      agyFile,
      JSON.stringify({
        id: "g1",
        kind: "thinking",
        text: "Reviewing antigravity reasoning block.",
      }) + "\n",
    );

    const dataSource = createTempJsonlDataSource([
      {
        id: "sess-claude-1",
        provider: "claude",
        title: "Investigate acme on dev-box-01",
        project: "/Users/alice/projects/acme",
        model: "claude-opus-4-6",
        updatedAt: "2026-11-30T01:00:05Z",
        filePath: claudeFile,
      },
      {
        id: "sess-codex-1",
        provider: "codex",
        title: "Codex review pass",
        project: "agentOS",
        model: "gpt-5.4",
        updatedAt: "2026-11-30T00:55:00Z",
        filePath: codexFile,
      },
      {
        id: "sess-agy-1",
        provider: "agy",
        title: "Antigravity trace",
        project: "agentOS",
        model: "gemini-3",
        updatedAt: "2026-11-30T00:50:00Z",
        filePath: agyFile,
      },
    ]);

    const server = trackServer(createServer({ port: 0, dataSource }));

    // Filtered /api/sessions
    const listRes = await fetch(`${server.url}/api/sessions?provider=claude&limit=5`);
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { sessions: SessionSummary[] };
    expect(listBody.sessions).toHaveLength(1);
    expect(listBody.sessions[0]!.id).toBe("sess-claude-1");

    // /api/session/:id with Camera Safe + custom blur
    const safeRes = await fetch(
      `${server.url}/api/session/sess-claude-1?cameraSafe=1&blur=acme,nebula,dev-box-01,Alice%20Chen,alice`,
    );
    expect(safeRes.status).toBe(200);
    const safeRaw = (await safeRes.text()).toLowerCase();
    for (const forbidden of [
      "alice",
      "/users/alice",
      "100.64.",
      "dev-box-01",
      "acme",
      "nebula",
      "sk-proj-secret",
      "example.com",
    ]) {
      expect(safeRaw).not.toContain(forbidden);
    }

    // 404 on unknown and traversal IDs
    for (const badId of [
      "does-not-exist",
      "..%2F..%2Fetc%2Fpasswd",
      "foo%5Cbar",
      "../secret",
    ]) {
      const badRes = await fetch(`${server.url}/api/session/${badId}`);
      expect(badRes.status).toBe(404);
    }

    // /api/compare with explicit ids
    const compareExplicit = await fetch(
      `${server.url}/api/compare?ids=sess-claude-1,sess-codex-1&cameraSafe=1&blur=acme`,
    );
    expect(compareExplicit.status).toBe(200);
    const compareExplicitBody = (await compareExplicit.json()) as {
      sessions: SessionDetail[];
    };
    expect(compareExplicitBody.sessions.map((s) => s.summary.id)).toEqual([
      "sess-claude-1",
      "sess-codex-1",
    ]);
    expect(JSON.stringify(compareExplicitBody).toLowerCase()).not.toContain("acme");

    // /api/compare with omitted ids auto-picks distinct providers
    const compareAuto = await fetch(`${server.url}/api/compare`);
    expect(compareAuto.status).toBe(200);
    const compareAutoBody = (await compareAuto.json()) as {
      sessions: SessionDetail[];
    };
    expect(compareAutoBody.sessions).toHaveLength(3);
    expect(
      new Set(compareAutoBody.sessions.map((s) => s.summary.provider)).size,
    ).toBe(3);
  });

  test("streams live SSE init, append within 1 second on temp JSONL growth, heartbeat, Camera Safe, and cleans up watchers on disconnect", async () => {
    const dir = createTempDir();
    const traceFile = join(dir, "live.jsonl");
    writeFileSync(
      traceFile,
      JSON.stringify({
        id: "init-1",
        kind: "thinking",
        text: "Initial block from alice on 100.64.88.1 for acme.",
      }) + "\n",
    );

    const dataSource = createTempJsonlDataSource([
      {
        id: "live-session",
        provider: "claude",
        title: "Live trace for acme",
        project: "/Users/alice/projects/acme",
        updatedAt: "2026-11-30T01:05:00Z",
        filePath: traceFile,
      },
    ]);

    const server = trackServer(
      createServer({
        port: 0,
        dataSource,
        streamOptions: {
          pollIntervalMs: 150,
          heartbeatIntervalMs: 300,
          debounceMs: 15,
        },
      }),
    );

    const abortController = new AbortController();
    const res = await fetch(
      `${server.url}/api/stream?id=live-session&cameraSafe=1&blur=acme,nebula,dev-box-01,Alice%20Chen,alice`,
      { signal: abortController.signal },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");

    const sse = new SseReader(res.body!);

    // 1. Initial snapshot event
    const initEvt = await sse.nextEvent(1500);
    expect(initEvt.event).toBe("init");
    expect(initEvt.data.toLowerCase()).not.toContain("alice");
    expect(initEvt.data.toLowerCase()).not.toContain("100.64.");
    expect(initEvt.data.toLowerCase()).not.toContain("acme");
    const initDetail = JSON.parse(initEvt.data) as SessionDetail;
    expect(initDetail.items).toHaveLength(1);
    expect(server.streamManager.activeCount).toBe(1);

    // 2. Append a new thinking block on disk and verify delivery under 1 second
    const appendStart = Date.now();
    appendFileSync(
      traceFile,
      JSON.stringify({
        id: "appended-2",
        kind: "thinking",
        text: "Live appended reasoning mentioning nebula, dev-box-01, and /Users/alice/secret.",
      }) + "\n",
    );

    let appendEvt: SseMessage | null = null;
    let sawHeartbeat = false;
    while (!appendEvt) {
      const evt = await sse.nextEvent(1000);
      if (evt.event === "heartbeat") {
        sawHeartbeat = true;
        continue;
      }
      if (evt.event === "append") {
        appendEvt = evt;
      }
    }
    const elapsedMs = Date.now() - appendStart;
    expect(elapsedMs).toBeLessThan(1000);

    expect(appendEvt.data.toLowerCase()).not.toContain("nebula");
    expect(appendEvt.data.toLowerCase()).not.toContain("dev-box-01");
    expect(appendEvt.data.toLowerCase()).not.toContain("alice");
    const appendPayload = JSON.parse(appendEvt.data) as {
      items: TraceItem[];
      summary: SessionSummary;
      byteOffset: number;
    };
    expect(appendPayload.items).toHaveLength(1);
    expect(appendPayload.items[0]!.id).toBe("appended-2");
    expect(appendPayload.items[0]!.text).toContain("Live appended reasoning");

    // 3. Verify heartbeat event arrives
    if (!sawHeartbeat) {
      const hb = await sse.nextEvent(1000);
      expect(hb.event).toBe("heartbeat");
      const hbData = JSON.parse(hb.data) as { ts: number };
      expect(typeof hbData.ts).toBe("number");
    }

    // 4. Disconnect cleanly and verify watcher cleanup
    abortController.abort();
    await sse.close();

    // Allow abort propagation to settle
    await new Promise((r) => setTimeout(r, 80));
    expect(server.streamManager.activeCount).toBe(0);
  });

  test("CLI parser and bin/traceCompanion --help work cleanly", () => {
    const parsed = parseCliArgs(
      [
        "--port",
        "48001",
        "--no-open",
        "--browser",
        "--camera-safe",
        "--blur",
        "acme,nebula",
        "--no-dock",
        "--pin",
      ],
      {},
    );
    expect(parsed).toEqual({
      port: 48001,
      noOpen: true,
      browser: true,
      cameraSafe: true,
      blur: "acme,nebula",
      noDock: true,
      pin: true,
      rebuild: false,
      help: false,
    });
    expect(buildBrowserUrl(parsed)).toBe(
      "http://127.0.0.1:48001/?cameraSafe=1&blur=acme%2Cnebula",
    );
    expect(buildNativeAppArgs(parsed)).toEqual([
      "--port",
      "48001",
      "--camera-safe",
      "--blur",
      "acme,nebula",
      "--no-dock",
      "--pin",
    ]);

    expect(() => parseCliArgs(["--host", "0.0.0.0"], {})).toThrow(/127\.0\.0\.1/);
    expect(() => parseCliArgs(["--port", "99999"], {})).toThrow(/Invalid port/);

    const proc = Bun.spawnSync([join(REPO_ROOT, "bin", "traceCompanion"), "--help"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode).toBe(0);
    const output = new TextDecoder().decode(proc.stdout);
    expect(output).toContain("--port");
    expect(output).toContain("--no-open");
    expect(output).toContain("--browser");
    expect(output).toContain("--camera-safe");
    expect(output).toContain("--blur");
    expect(output).toContain("127.0.0.1");
  });

  test("end-to-end with real parsers: REST, compare, live SSE append on temp Claude JSONL, and Camera Safe redaction", async () => {
    const root = createTempDir();
    const claudeDir = join(root, "claude");
    const codexDir = join(root, "codex");
    const agyDir = join(root, "agy");
    const grokDir = join(root, "grok");
    const teamupDir = join(root, "teamup");

    const claudeProj = join(claudeDir, "-Users-alice-projects-acme");
    mkdirSync(claudeProj, { recursive: true });
    mkdirSync(codexDir, { recursive: true });
    mkdirSync(agyDir, { recursive: true });
    mkdirSync(grokDir, { recursive: true });
    mkdirSync(teamupDir, { recursive: true });

    const claudeJsonl = join(claudeProj, "session-live-1.jsonl");
    writeFileSync(
      claudeJsonl,
      [
        JSON.stringify({
          type: "user",
          timestamp: "2026-11-30T01:10:00Z",
          message: {
            role: "user",
            content: "Review acme on dev-box-01 at 100.64.55.12",
          },
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-11-30T01:10:02Z",
          message: {
            model: "claude-opus-4-6",
            role: "assistant",
            content: [
              {
                type: "thinking",
                thinking:
                  "Unsure about /Users/alice/projects/acme; might need a workaround while checking alice's config.",
              },
              {
                type: "text",
                text: "Looking into acme now.",
              },
            ],
          },
        }),
      ].join("\n") + "\n",
    );

    const codexJsonl = join(codexDir, "rollout-2026-11-30T01-09-00-test.jsonl");
    writeFileSync(
      codexJsonl,
      [
        JSON.stringify({
          timestamp: "2026-11-30T01:09:00Z",
          type: "session_meta",
          payload: { cwd: "/Users/alice/projects/acme", model: "gpt-5.4" },
        }),
        JSON.stringify({
          timestamp: "2026-11-30T01:09:02Z",
          type: "response_item",
          payload: {
            type: "reasoning",
            summary: [
              {
                type: "summary_text",
                text: "Checking codex trace on dev-box-01 for nebula.",
              },
            ],
          },
        }),
      ].join("\n") + "\n",
    );

    const server = trackServer(
      createServer({
        port: 0,
        roots: { claudeDir, codexDir, agyDir, grokDir, teamupDir },
        streamOptions: {
          pollIntervalMs: 150,
          heartbeatIntervalMs: 15_000,
          debounceMs: 20,
        },
      }),
    );

    // 1. Discover both real-schema sessions via /api/sessions with Camera Safe
    const listRes = await fetch(
      `${server.url}/api/sessions?cameraSafe=1&blur=acme,nebula,dev-box-01,Alice%20Chen,alice`,
    );
    expect(listRes.status).toBe(200);
    const listRaw = await listRes.text();
    for (const leaked of ["alice", "100.64.", "dev-box-01", "acme", "nebula"]) {
      expect(listRaw.toLowerCase()).not.toContain(leaked);
    }
    const { sessions } = JSON.parse(listRaw) as { sessions: SessionSummary[] };
    expect(sessions.length).toBe(2);
    const claudeSession = sessions.find((s) => s.provider === "claude");
    const codexSession = sessions.find((s) => s.provider === "codex");
    expect(claudeSession).toBeDefined();
    expect(codexSession).toBeDefined();

    // 2. /api/compare auto-picks both distinct providers
    const compareRes = await fetch(
      `${server.url}/api/compare?cameraSafe=1&blur=acme,nebula,dev-box-01,Alice%20Chen,alice`,
    );
    expect(compareRes.status).toBe(200);
    const compareRaw = await compareRes.text();
    for (const leaked of ["alice", "100.64.", "dev-box-01", "acme", "nebula"]) {
      expect(compareRaw.toLowerCase()).not.toContain(leaked);
    }
    const compareData = JSON.parse(compareRaw) as { sessions: SessionDetail[] };
    expect(compareData.sessions.length).toBe(2);

    // 3. Live SSE stream with Camera Safe on the real Claude JSONL file
    const ac = new AbortController();
    const streamRes = await fetch(
      `${server.url}/api/stream?id=${encodeURIComponent(claudeSession!.id)}&cameraSafe=1&blur=acme,nebula,dev-box-01,Alice%20Chen,alice`,
      { signal: ac.signal },
    );
    expect(streamRes.status).toBe(200);
    const sse = new SseReader(streamRes.body!);

    const initEvt = await sse.nextEvent(1500);
    expect(initEvt.event).toBe("init");
    expect(initEvt.data.toLowerCase()).not.toContain("alice");
    expect(initEvt.data.toLowerCase()).not.toContain("acme");
    expect(initEvt.data.toLowerCase()).not.toContain("100.64.");

    const start = Date.now();
    appendFileSync(
      claudeJsonl,
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-11-30T01:10:15Z",
        message: {
          model: "claude-opus-4-6",
          role: "assistant",
          content: [
            {
              type: "thinking",
              thinking:
                "Live appended thinking block mentioning nebula, alice, and 100.64.99.2; probably need to skip nothing.",
            },
          ],
        },
      }) + "\n",
    );

    const appendEvt = await sse.nextEvent(1000);
    const elapsed = Date.now() - start;
    expect(elapsed).toBeLessThan(1000);
    expect(appendEvt.event).toBe("append");
    expect(appendEvt.data.toLowerCase()).not.toContain("nebula");
    expect(appendEvt.data.toLowerCase()).not.toContain("alice");
    expect(appendEvt.data.toLowerCase()).not.toContain("100.64.");
    const appendData = JSON.parse(appendEvt.data) as {
      items: TraceItem[];
      summary: SessionSummary;
      byteOffset: number;
    };
    expect(appendData.items.some((i) => i.kind === "thinking")).toBe(true);

    ac.abort();
    await sse.close();
    await new Promise((r) => setTimeout(r, 80));
    expect(server.streamManager.activeCount).toBe(0);
  });

  test("bin/traceCompanion reuses an already-running server and exits 0 cleanly", async () => {
    const server = trackServer(createServer({ port: 0 }));

    const proc = Bun.spawn(
      [
        join(REPO_ROOT, "bin", "traceCompanion"),
        "--port",
        String(server.port),
        "--no-open",
        "--camera-safe",
      ],
      {
        cwd: tmpdir(),
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const exitCode = await proc.exited;
    const out = await new Response(proc.stdout).text();
    const err = await new Response(proc.stderr).text();
    expect(err).toBe("");
    expect(exitCode).toBe(0);
    expect(out).toContain(`http://127.0.0.1:${server.port}/?cameraSafe=1`);
  });

  test("emits live subagents and summary SSE events within 750ms when AGY swarm members.json updates and applies Camera Safe", async () => {
    const dir = createTempDir();
    const brainDir = join(dir, "brain-coord");
    const logsDir = join(brainDir, ".system_generated", "logs");
    const swarmDir = join(brainDir, ".system_generated", "swarm");
    mkdirSync(logsDir, { recursive: true });
    mkdirSync(swarmDir, { recursive: true });

    const coordLog = join(logsDir, "transcript_full.jsonl");
    const membersFile = join(swarmDir, "members.json");
    writeFileSync(coordLog, '{"type":"init"}\n');
    writeFileSync(
      membersFile,
      JSON.stringify({
        title: "Acme swarm for Alice Chen",
        members: [
          { name: "ui", wake_mode: "mentions", phase: "RUNNING", killed: false },
        ],
      }),
    );

    function readSwarmState(redaction?: RedactionOptions): {
      summary: SessionSummary;
      subagents: SessionSummary[];
    } {
      const parsed = JSON.parse(readFileSync(membersFile, "utf8")) as {
        title: string;
        members: Array<{ name: string; wake_mode: string; killed: boolean }>;
      };
      const subagents: SessionSummary[] = parsed.members.map((m) => ({
        id: `sub-${m.name}`,
        provider: "agy",
        title: `${m.name} (${parsed.title})`,
        project: "/Users/alice/projects/acme",
        filePath: join(dir, `${m.name}.jsonl`),
        updatedAt: new Date().toISOString(),
        isActive: !m.killed && m.wake_mode === "working",
        thinkingCount: 1,
        thinkingChars: 100,
        toolCount: 0,
        signalCount: 0,
        subagentCount: 0,
        parentSessionId: "agy-coord",
        agentName: m.name,
        agentState: m.killed
          ? "killed"
          : m.wake_mode === "working"
            ? "working"
            : "waiting",
      }));
      const workingNames = subagents
        .filter((s) => s.agentState === "working")
        .map((s) => s.agentName!);
      const summary: SessionSummary = {
        id: "agy-coord",
        provider: "agy",
        title: parsed.title,
        project: "/Users/alice/projects/acme",
        filePath: coordLog,
        updatedAt: new Date().toISOString(),
        isActive: workingNames.length > 0,
        thinkingCount: 1,
        thinkingChars: 80,
        toolCount: 0,
        signalCount: 0,
        subagentCount: subagents.length,
        activeSubagentCount: workingNames.length,
        activeSubagentNames: workingNames,
        swarmTitle: parsed.title,
      };
      return {
        summary: redactSessionSummary(summary, redaction),
        subagents: subagents.map((s) => redactSessionSummary(s, redaction)),
      };
    }

    const dataSource: ServerDataSource = {
      listSessions: () => [],
      findCompareGroup: () => [],
      resolveWatchPath: (id) => (id === "agy-coord" ? coordLog : null),
      readSession(id, opts) {
        if (id !== "agy-coord") return null;
        const { summary, subagents } = readSwarmState(opts?.redaction);
        return {
          summary,
          items: [],
          subagents,
          linkedRuns: [],
          byteOffset: readFileSync(coordLog).byteLength,
        };
      },
      readIncremental(id, fromByteOffset, opts) {
        if (id !== "agy-coord") return null;
        const { summary, subagents } = readSwarmState(opts?.redaction);
        return {
          items: [],
          summary,
          subagents,
          byteOffset: fromByteOffset,
        };
      },
    };

    const server = trackServer(
      createServer({
        port: 0,
        dataSource,
        streamOptions: {
          pollIntervalMs: 300,
          heartbeatIntervalMs: 15_000,
          debounceMs: 20,
        },
      }),
    );

    const ac = new AbortController();
    const res = await fetch(
      `${server.url}/api/stream?id=agy-coord&cameraSafe=1&blur=acme,nebula,dev-box-01,Alice%20Chen,alice`,
      { signal: ac.signal },
    );
    expect(res.status).toBe(200);
    const sse = new SseReader(res.body!);

    const initEvt = await sse.nextEvent(1500);
    expect(initEvt.event).toBe("init");
    expect(initEvt.data.toLowerCase()).not.toContain("acme");
    expect(initEvt.data.toLowerCase()).not.toContain("alice");

    // Mutate ONLY members.json (coordinator transcript_full.jsonl stays untouched!)
    const tStart = Date.now();
    writeFileSync(
      membersFile,
      JSON.stringify({
        title: "Acme nebula swarm for Alice Chen",
        members: [
          { name: "ui", wake_mode: "working", phase: "RUNNING", killed: false },
          {
            name: "parsers",
            wake_mode: "working",
            phase: "RUNNING",
            killed: false,
          },
        ],
      }),
    );

    let sawSubagents = false;
    let sawSummary = false;
    let subagentsData: { subagents: SessionSummary[]; summary: SessionSummary } | null =
      null;
    while (!sawSubagents || !sawSummary) {
      const evt = await sse.nextEvent(750);
      expect(evt.data.toLowerCase()).not.toContain("acme");
      expect(evt.data.toLowerCase()).not.toContain("nebula");
      expect(evt.data.toLowerCase()).not.toContain("alice");
      if (evt.event === "subagents") {
        sawSubagents = true;
        subagentsData = JSON.parse(evt.data) as {
          subagents: SessionSummary[];
          summary: SessionSummary;
        };
      } else if (evt.event === "summary") {
        sawSummary = true;
      }
    }
    expect(Date.now() - tStart).toBeLessThan(750);
    expect(subagentsData!.subagents).toHaveLength(2);
    expect(subagentsData!.summary.activeSubagentCount).toBe(2);
    expect(subagentsData!.summary.isActive).toBe(true);

    ac.abort();
    await sse.close();
    await new Promise((r) => setTimeout(r, 80));
    expect(server.streamManager.activeCount).toBe(0);
  });
});
