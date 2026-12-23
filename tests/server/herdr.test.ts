import { afterEach, describe, expect, test } from "bun:test";
import type {
  HerdrSnapshotResponse,
  SessionSummary,
} from "../../src/shared/types.ts";
import {
  execHerdrSnapshot,
  HerdrService,
  matchHerdrPanesToSessions,
  parseHerdrRawSnapshot,
} from "../../src/server/herdr.ts";
import { redactHerdrSnapshot } from "../../src/shared/redact.ts";
import {
  createServer,
  type ServerDataSource,
  type TraceCompanionServer,
} from "../../src/server/index.ts";

type SseEvent = {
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

  async nextEvent(timeoutMs = 2000): Promise<SseEvent> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const idx = this.buffer.indexOf("\n\n");
      if (idx !== -1) {
        const raw = this.buffer.slice(0, idx);
        this.buffer = this.buffer.slice(idx + 2);
        let event = "message";
        const lines: string[] = [];
        for (const line of raw.split("\n")) {
          if (line.startsWith("event:")) {
            event = line.slice("event:".length).trim();
          } else if (line.startsWith("data:")) {
            lines.push(line.slice("data:".length).trimStart());
          }
        }
        return { event, data: lines.join("\n") };
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`Timed out waiting for SSE event after ${timeoutMs}ms`);
      }

      const chunk = await Promise.race([
        this.reader.read(),
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error(`Timed out reading SSE after ${timeoutMs}ms`)),
            remaining,
          ),
        ),
      ]);
      if (chunk.done) {
        throw new Error("SSE stream closed");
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

function makeSession(overrides: Partial<SessionSummary> & { id: string }): SessionSummary {
  return {
    provider: "claude",
    title: "Untitled session",
    project: "workspace",
    cwd: "/Users/alice/projects/active/workspace",
    filePath: `/Users/alice/.claude/projects/workspace/${overrides.id}.jsonl`,
    updatedAt: "2026-11-30T01:00:00Z",
    isActive: false,
    thinkingCount: 5,
    thinkingChars: 1200,
    toolCount: 2,
    signalCount: 1,
    subagentCount: 0,
    ...overrides,
  };
}

function createStaticDataSource(sessions: SessionSummary[]): ServerDataSource {
  return {
    listSessions: () => sessions,
    readSession: () => null,
    readIncremental: () => null,
    findCompareGroup: () => [],
  };
}

const servers: TraceCompanionServer[] = [];

afterEach(() => {
  while (servers.length > 0) {
    servers.pop()?.stop(true);
  }
});

describe("herdr integration", () => {
  test("parses real herdr api snapshot shape with stripped titles, cwd fallback, and focus", () => {
    const raw = {
      id: "cli:api:snapshot",
      result: {
        snapshot: {
          focused_pane_id: "w17:pC",
          agents: [
            {
              pane_id: "w17:pC",
              workspace_id: "w17",
              tab_id: "w17:t1",
              agent: "claude",
              agent_status: "working",
              focused: true,
              cwd: "/Users/alice",
              foreground_cwd: "/Users/alice/projects/active/acme",
              terminal_title: "◐ Acme Labs outstanding tasks guide",
              terminal_title_stripped: "Acme Labs outstanding tasks guide",
              state_change_seq: 202,
              revision: 2,
            },
            {
              pane_id: "w17:p9",
              workspace_id: "w17",
              tab_id: "w17:t1",
              agent: "agy",
              agent_status: "idle",
              focused: false,
              cwd: "/Users/alice/projects/active/traceCompanion",
              terminal_title: "⠋ Trace Companion build",
              state_change_seq: 149,
              revision: 0,
            },
            {
              pane_id: "w17:pX",
              agent: "shell",
              agent_status: "needs_input",
              focused: false,
              cwd: "/tmp",
            },
          ],
        },
      },
    };

    const parsed = parseHerdrRawSnapshot(raw);
    expect(parsed).not.toBeNull();
    expect(parsed!.focusedPaneId).toBe("w17:pC");
    expect(parsed!.panes).toHaveLength(3);
    expect(parsed!.panes[0]).toMatchObject({
      paneId: "w17:pC",
      workspaceId: "w17",
      tabId: "w17:t1",
      provider: "claude",
      status: "working",
      focused: true,
      cwd: "/Users/alice/projects/active/acme",
      title: "Acme Labs outstanding tasks guide",
    });
    expect(parsed!.panes[1]).toMatchObject({
      paneId: "w17:p9",
      provider: "agy",
      status: "idle",
      focused: false,
      title: "Trace Companion build",
    });
    expect(parsed!.panes[2]).toMatchObject({
      paneId: "w17:pX",
      provider: "unknown",
      status: "blocked",
      title: "",
    });
  });

  test("matches multi-pane sibling agents cleanly without duplicating sessions", () => {
    const parsed = parseHerdrRawSnapshot({
      result: {
        snapshot: {
          focused_pane_id: "w17:p2",
          agents: [
            {
              pane_id: "w17:p1",
              agent: "claude",
              agent_status: "working",
              focused: false,
              foreground_cwd: "/Users/alice/projects/active/acme",
              terminal_title_stripped: "Acme Labs outstanding tasks guide",
              state_change_seq: 100,
            },
            {
              pane_id: "w17:p2",
              agent: "claude",
              agent_status: "idle",
              focused: true,
              foreground_cwd: "/Users/alice/projects/active/agentOS",
              terminal_title_stripped: "Memory recall tuning",
              state_change_seq: 120,
            },
            {
              pane_id: "w17:p3",
              agent: "agy",
              agent_status: "working",
              focused: false,
              foreground_cwd: "/Users/alice/projects/active/traceCompanion",
              state_change_seq: 200,
            },
            {
              pane_id: "w17:p4",
              agent: "agy",
              agent_status: "idle",
              focused: false,
              foreground_cwd: "/Users/alice",
              state_change_seq: 150,
            },
            {
              pane_id: "w17:p5",
              agent: "codex",
              agent_status: "idle",
              focused: false,
              foreground_cwd: "/Users/alice/projects/active/nebula",
              state_change_seq: 90,
            },
          ],
        },
      },
    })!;

    const sessions: SessionSummary[] = [
      makeSession({
        id: "claude-acme",
        provider: "claude",
        title: "Acme Labs outstanding tasks guide",
        project: "acme",
        cwd: "/Users/alice/projects/active/acme",
        updatedAt: "2026-11-30T01:05:00Z",
        isActive: true,
      }),
      makeSession({
        id: "claude-agentos",
        provider: "claude",
        title: "Tune memory recall latency",
        project: "agentOS",
        cwd: "/Users/alice/projects/active/agentOS",
        updatedAt: "2026-11-30T01:08:00Z",
        isActive: true,
      }),
      makeSession({
        id: "agy-trace",
        provider: "agy",
        title: "Build traceCompanion glass shell",
        project: "traceCompanion",
        cwd: "/Users/alice/projects/active/traceCompanion",
        updatedAt: "2026-11-30T01:09:00Z",
        isActive: true,
      }),
      makeSession({
        id: "agy-home",
        provider: "agy",
        title: "General workspace note",
        project: "home",
        cwd: "/Users/alice",
        updatedAt: "2026-11-30T01:02:00Z",
        isActive: false,
      }),
      makeSession({
        id: "codex-nebula",
        provider: "codex",
        title: "Nebula API review",
        project: "nebula",
        cwd: "/Users/alice/projects/active/nebula",
        updatedAt: "2026-11-30T01:04:00Z",
        isActive: false,
      }),
    ];

    const matched = matchHerdrPanesToSessions(parsed.panes, sessions);
    const byPane = new Map(matched.map((p) => [p.paneId, p]));

    expect(byPane.get("w17:p1")?.matchedSessionId).toBe("claude-acme");
    expect(byPane.get("w17:p1")?.matchConfidence).toBe("exact");

    expect(byPane.get("w17:p2")?.matchedSessionId).toBe("claude-agentos");
    expect(byPane.get("w17:p2")?.matchConfidence).toBe("exact");

    expect(byPane.get("w17:p3")?.matchedSessionId).toBe("agy-trace");
    expect(byPane.get("w17:p3")?.matchConfidence).toBe("cwd");

    expect(byPane.get("w17:p4")?.matchedSessionId).toBe("agy-home");
    expect(byPane.get("w17:p5")?.matchedSessionId).toBe("codex-nebula");
    expect(byPane.get("w17:p5")?.matchConfidence).toBe("cwd");

    // Ensure all 5 panes got distinct sessions
    const assignedIds = matched.map((p) => p.matchedSessionId);
    expect(new Set(assignedIds).size).toBe(5);
  });

  test("matches a working pane to the session that runs now, not to an old one with a similar title", () => {
    const pane = {
      paneId: "constructed-pane",
      provider: "codex" as const,
      status: "working" as const,
      focused: false,
      cwd: "/home/alice/projects/demo",
      title: "Check parser tests",
      revision: 1,
      stateChangeSeq: 1,
      orderIndex: 0,
    };
    const session = (id: string, title: string, ageMs: number): SessionSummary => ({
      id,
      provider: "codex",
      title,
      project: "demo",
      cwd: "/home/alice/projects/demo",
      filePath: `/home/alice/${id}.jsonl`,
      updatedAt: new Date(Date.now() - ageMs).toISOString(),
      isActive: ageMs < 60_000,
      thinkingCount: 1,
      thinkingChars: 300,
      toolCount: 1,
      signalCount: 0,
      subagentCount: 0,
    });
    const old = session("old", "Check the parser and its tests", 16 * 60 * 60 * 1000);
    const live = session("live", "Constructed request", 1000);
    const match = (status: "working" | "idle", sessions: SessionSummary[]) =>
      matchHerdrPanesToSessions([{ ...pane, status }], sessions)[0]!.matchedSessionId;
    expect(match("working", [old, live])).toBe("live");
    expect(match("working", [old])).toBe("old");
    expect(match("idle", [old, live])).toBe("old");
  });

  test("falls back gracefully when herdr binary is unavailable", async () => {
    const raw = await execHerdrSnapshot(500, "/nonexistent/path/to/herdr-missing");
    expect(raw).toBeNull();

    const service = new HerdrService(() => [], {
      fetchRawSnapshot: async () => null,
    });
    const snap = await service.getSnapshot({ enabled: false });
    expect(snap.available).toBe(false);
    expect(snap.panes).toEqual([]);
    expect(Date.parse(snap.updatedAt)).not.toBeNaN();
  });

  test("redacts cwd, title, and matchedSessionTitle under Camera Safe without altering matchedSessionId", () => {
    const sample: HerdrSnapshotResponse = {
      available: true,
      focusedPaneId: "w17:pC",
      updatedAt: "2026-11-30T01:15:00Z",
      panes: [
        {
          paneId: "w17:pC",
          workspaceId: "w17",
          tabId: "w17:t1",
          provider: "claude",
          status: "working",
          focused: true,
          cwd: "/Users/alice/projects/active/acme",
          title: "Acme Labs on dev-box-01 (100.64.42.7)",
          matchedSessionId: "opaqueBase64UrlSessionId123",
          matchedSessionTitle: "Investigate nebula for alice@example.com",
          matchConfidence: "exact",
        },
      ],
    };

    const redacted = redactHerdrSnapshot(sample, {
      enabled: true,
      customTerms: ["acme", "nebula", "dev-box-01", "Alice Chen", "alice"],
    });
    const serialized = JSON.stringify(redacted).toLowerCase();
    for (const forbidden of [
      "alice",
      "/users/alice",
      "100.64.",
      "dev-box-01",
      "acme",
      "nebula",
      "example.com",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
    expect(redacted.panes[0]!.matchedSessionId).toBe(
      "opaqueBase64UrlSessionId123",
    );
  });

  test("serves GET /api/herdr and live GET /api/herdr/stream with Camera Safe and cleans up polling when 0 clients remain", async () => {
    let focusedPane = "w17:p1";
    let p2Status = "idle";

    const sessions: SessionSummary[] = [
      makeSession({
        id: "sess-claude-1",
        provider: "claude",
        title: "Acme Labs review on dev-box-01",
        project: "acme",
        cwd: "/Users/alice/projects/active/acme",
        updatedAt: "2026-11-30T01:12:00Z",
        isActive: true,
      }),
      makeSession({
        id: "sess-codex-2",
        provider: "codex",
        title: "Nebula audit by alice",
        project: "nebula",
        cwd: "/Users/alice/projects/active/nebula",
        updatedAt: "2026-11-30T01:11:00Z",
        isActive: true,
      }),
    ];

    const server = createServer({
      port: 0,
      dataSource: createStaticDataSource(sessions),
      herdrOptions: {
        pollIntervalMs: 80,
        heartbeatIntervalMs: 15_000,
        fetchRawSnapshot: async () => ({
          result: {
            snapshot: {
              focused_pane_id: focusedPane,
              agents: [
                {
                  pane_id: "w17:p1",
                  workspace_id: "w17",
                  tab_id: "w17:t1",
                  agent: "claude",
                  agent_status: "working",
                  focused: focusedPane === "w17:p1",
                  foreground_cwd: "/Users/alice/projects/active/acme",
                  terminal_title_stripped: "Acme Labs review",
                },
                {
                  pane_id: "w17:p2",
                  workspace_id: "w17",
                  tab_id: "w17:t1",
                  agent: "codex",
                  agent_status: p2Status,
                  focused: focusedPane === "w17:p2",
                  foreground_cwd: "/Users/alice/projects/active/nebula",
                  terminal_title_stripped: "Nebula audit",
                },
              ],
            },
          },
        }),
      },
    });
    servers.push(server);

    // Polling timer is inactive when 0 SSE clients are connected
    expect(server.herdrService.activeStreamCount).toBe(0);
    expect(server.herdrService.isPolling).toBe(false);

    // 1. REST GET /api/herdr with Camera Safe + blur
    const restRes = await fetch(
      `${server.url}/api/herdr?cameraSafe=1&blur=acme,nebula,dev-box-01,Alice%20Chen,alice`,
    );
    expect(restRes.status).toBe(200);
    expect(restRes.headers.get("x-content-type-options")).toBe("nosniff");
    const restRaw = await restRes.text();
    for (const forbidden of [
      "alice",
      "/users/alice",
      "dev-box-01",
      "acme",
      "nebula",
    ]) {
      expect(restRaw.toLowerCase()).not.toContain(forbidden);
    }
    const restJson = JSON.parse(restRaw) as HerdrSnapshotResponse;
    expect(restJson.available).toBe(true);
    expect(restJson.focusedPaneId).toBe("w17:p1");
    expect(restJson.panes).toHaveLength(2);
    expect(restJson.panes[0]!.matchedSessionId).toBe("sess-claude-1");
    expect(restJson.panes[1]!.matchedSessionId).toBe("sess-codex-2");

    // 2. SSE GET /api/herdr/stream emits initial event, starts polling, and emits on focus/status change
    const ac = new AbortController();
    const sseRes = await fetch(
      `${server.url}/api/herdr/stream?cameraSafe=1&blur=acme,nebula,dev-box-01,Alice%20Chen,alice`,
      { signal: ac.signal },
    );
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
    expect(sseRes.headers.get("x-content-type-options")).toBe("nosniff");

    const sse = new SseReader(sseRes.body!);
    const first = await sse.nextEvent(1500);
    expect(first.event).toBe("herdr");
    expect(first.data.toLowerCase()).not.toContain("alice");
    expect(first.data.toLowerCase()).not.toContain("acme");
    expect(first.data.toLowerCase()).not.toContain("nebula");
    const firstSnap = JSON.parse(first.data) as HerdrSnapshotResponse;
    expect(firstSnap.focusedPaneId).toBe("w17:p1");

    expect(server.herdrService.activeStreamCount).toBe(1);
    expect(server.herdrService.isPolling).toBe(true);

    // Mutate focus + status; expect fresh SSE event quickly
    focusedPane = "w17:p2";
    p2Status = "working";
    const second = await sse.nextEvent(1500);
    expect(second.event).toBe("herdr");
    expect(second.data.toLowerCase()).not.toContain("nebula");
    expect(second.data.toLowerCase()).not.toContain("alice");
    const secondSnap = JSON.parse(second.data) as HerdrSnapshotResponse;
    expect(secondSnap.focusedPaneId).toBe("w17:p2");
    expect(secondSnap.panes.find((p) => p.paneId === "w17:p2")?.status).toBe(
      "working",
    );

    // 3. Disconnect and confirm polling timer stops when 0 clients remain
    ac.abort();
    await sse.close();
    await new Promise((r) => setTimeout(r, 80));
    expect(server.herdrService.activeStreamCount).toBe(0);
    expect(server.herdrService.isPolling).toBe(false);
  });

  test("upgrades idle coordinator pane to working when swarm workers are active and redacts swarmTitle and activeSubagentNames under Camera Safe", async () => {
    const sessions: SessionSummary[] = [
      makeSession({
        id: "agy-stale-idle",
        provider: "agy",
        title: "Older idle AGY conversation",
        cwd: "/Users/alice",
        updatedAt: "2026-11-30T03:05:00Z",
        isActive: false,
      }),
      makeSession({
        id: "agy-coord-swarm",
        provider: "agy",
        title: "Acme Labs Swarm Coordinator",
        cwd: "/Users/alice",
        updatedAt: "2026-11-30T03:04:00Z",
        isActive: true,
        subagentCount: 4,
        activeSubagentCount: 2,
        activeSubagentNames: ["ui", "acme-worker"],
        swarmTitle: "Build acme nebula glass app for Alice Chen",
      }),
      makeSession({
        id: "agy-worker-child",
        provider: "agy",
        parentSessionId: "agy-coord-swarm",
        agentName: "ui",
        agentState: "working",
        title: "ui worker",
        cwd: "/Users/alice",
        updatedAt: "2026-11-30T03:06:00Z",
        isActive: true,
      }),
    ];

    const server = createServer({
      port: 0,
      dataSource: createStaticDataSource(sessions),
      herdrOptions: {
        fetchRawSnapshot: async () => ({
          result: {
            snapshot: {
              focused_pane_id: "w17:p1",
              agents: [
                {
                  pane_id: "w17:p1",
                  workspace_id: "w17",
                  tab_id: "w17:t1",
                  agent: "agy",
                  agent_status: "idle",
                  focused: true,
                  foreground_cwd: "/Users/alice",
                  state_change_seq: 300,
                },
              ],
            },
          },
        }),
      },
    });
    servers.push(server);

    // Unredacted check: status upgraded idle -> working, child worker excluded, swarm metadata attached
    const rawRes = await fetch(`${server.url}/api/herdr`);
    expect(rawRes.status).toBe(200);
    const rawSnap = (await rawRes.json()) as HerdrSnapshotResponse;
    expect(rawSnap.panes).toHaveLength(1);
    const pane = rawSnap.panes[0]!;
    expect(pane.matchedSessionId).toBe("agy-coord-swarm");
    expect(pane.status).toBe("working");
    expect(pane.activeSubagentCount).toBe(2);
    expect(pane.activeSubagentNames).toEqual(["ui", "acme-worker"]);
    expect(pane.swarmTitle).toBe(
      "Build acme nebula glass app for Alice Chen",
    );

    // Camera Safe check: zero leaks in swarmTitle or activeSubagentNames
    const safeRes = await fetch(
      `${server.url}/api/herdr?cameraSafe=1&blur=acme,nebula,dev-box-01,Alice%20Chen,alice`,
    );
    expect(safeRes.status).toBe(200);
    const safeText = await safeRes.text();
    const low = safeText.toLowerCase();
    for (const forbidden of [
      "alice",
      "alice chen",
      "/users/alice",
      "acme",
      "nebula",
    ]) {
      expect(low).not.toContain(forbidden);
    }
    const safeSnap = JSON.parse(safeText) as HerdrSnapshotResponse;
    expect(safeSnap.panes[0]!.status).toBe("working");
    expect(safeSnap.panes[0]!.activeSubagentCount).toBe(2);
    expect(safeSnap.panes[0]!.matchedSessionId).toBe("agy-coord-swarm");
  });
});
