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
import { join } from "node:path";
import type {
  SessionDetail,
  SessionSummary,
  TimelineResponse,
  ToolEvent,
  TraceItem,
} from "../../src/shared/types.ts";
import {
  createServer,
  type ServerDataSource,
  type TraceCompanionServer,
} from "../../src/server/index.ts";
import { buildTimeline, TimelineStreamManager } from "../../src/server/timeline.ts";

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

function makeSummary(
  overrides: Partial<SessionSummary> & { id: string; provider: SessionSummary["provider"] },
): SessionSummary {
  return {
    title: "Session title",
    project: "workspace",
    cwd: "/Users/alice/projects/active/workspace",
    filePath: `/Users/alice/.sessions/${overrides.id}.jsonl`,
    updatedAt: "2026-11-30T02:00:00Z",
    startedAt: "2026-11-30T01:55:00Z",
    isActive: true,
    thinkingCount: 2,
    thinkingChars: 400,
    toolCount: 2,
    signalCount: 1,
    subagentCount: 0,
    ...overrides,
  };
}

function makeTool(overrides: Partial<ToolEvent> & { id: string; name: string }): ToolEvent {
  return {
    summary: `${overrides.name} summary`,
    inputPreview: "{}",
    outputPreview: "ok",
    outputLines: 1,
    isError: false,
    ...overrides,
  };
}

const activeServers: TraceCompanionServer[] = [];
const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "trace-companion-timeline-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (activeServers.length > 0) {
    activeServers.pop()?.stop(true);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("timeline builder and endpoints", () => {
  test("merges parallel providers chronologically, groups associated tools onto thinking blocks, and classifies prompts and inter-agent calls", () => {
    const t0 = Date.parse("2026-11-30T02:00:00.000Z");

    const claudeDetail: SessionDetail = {
      summary: makeSummary({
        id: "sess-claude",
        provider: "claude",
        title: "Investigate timeline architecture",
        model: "claude-opus-4-6",
      }),
      items: [
        {
          id: "u1",
          kind: "user",
          origin: "human",
          timestamp: new Date(t0).toISOString(),
          timestampMs: t0,
          text: "Compare Codex and Gemini behavior here.",
          charCount: 39,
        },
        {
          id: "standalone-t",
          kind: "tool",
          timestamp: new Date(t0 + 1000).toISOString(),
          timestampMs: t0 + 1000,
          text: "Read README.md",
          charCount: 14,
          tool: makeTool({
            id: "tool-standalone",
            name: "Read",
            summary: "Read README.md",
            durationMs: 250,
            timestamp: new Date(t0 + 1000).toISOString(),
          }),
        },
        {
          id: "th1",
          kind: "thinking",
          timestamp: new Date(t0 + 2000).toISOString(),
          timestampMs: t0 + 2000,
          text: "Inspecting local files before asking Codex for a review.",
          charCount: 56,
        },
        {
          id: "cmd1",
          kind: "tool",
          timestamp: new Date(t0 + 2500).toISOString(),
          timestampMs: t0 + 2500,
          text: "Bash git status",
          charCount: 15,
          tool: makeTool({
            id: "tool-bash-1",
            name: "Bash",
            summary: "git status",
            durationMs: 400,
            timestamp: new Date(t0 + 2500).toISOString(),
          }),
        },
        {
          id: "ia1",
          kind: "tool",
          timestamp: new Date(t0 + 3000).toISOString(),
          timestampMs: t0 + 3000,
          text: "teamup ask codex --brief review.md",
          charCount: 34,
          origin: "agent",
          interAgent: {
            channel: "teamup",
            fromAgent: "claude",
            toAgent: "codex",
            summary: "Claude asked Codex via teamup",
          },
          tool: makeTool({
            id: "tool-teamup",
            name: "Bash",
            summary: "teamup ask codex --brief review.md",
            durationMs: 1200,
            timestamp: new Date(t0 + 3000).toISOString(),
          }),
        },
        {
          id: "cmd2",
          kind: "tool",
          timestamp: new Date(t0 + 4500).toISOString(),
          timestampMs: t0 + 4500,
          text: "Read src/server/index.ts",
          charCount: 24,
          tool: makeTool({
            id: "tool-read-2",
            name: "Read",
            summary: "src/server/index.ts",
            durationMs: 500,
            timestamp: new Date(t0 + 4500).toISOString(),
          }),
        },
        {
          id: "a1",
          kind: "assistant",
          timestamp: new Date(t0 + 6000).toISOString(),
          timestampMs: t0 + 6000,
          text: "Merged both checks cleanly.",
          charCount: 27,
        },
      ],
      subagents: [],
      linkedRuns: [],
      byteOffset: 1000,
    };

    const codexDetail: SessionDetail = {
      summary: makeSummary({
        id: "sess-codex",
        provider: "codex",
        title: "Codex cross-lab pass",
        model: "gpt-5.4",
      }),
      items: [
        {
          id: "u-agent",
          kind: "user",
          origin: "agent",
          interAgent: {
            channel: "teamup",
            fromAgent: "claude",
            toAgent: "codex",
          },
          timestamp: new Date(t0 + 3100).toISOString(),
          timestampMs: t0 + 3100,
          text: "You were started by another agent through teamup.",
          charCount: 49,
        },
        {
          id: "u-sub",
          kind: "user",
          origin: "subagent",
          subagentLabel: "swift-worker",
          interAgent: {
            channel: "swarm",
            fromAgent: "coordinator",
            toAgent: "swift-worker",
          },
          timestamp: new Date(t0 + 3250).toISOString(),
          timestampMs: t0 + 3250,
          text: "/write-swift",
          charCount: 12,
        },
        {
          id: "th-codex",
          kind: "thinking",
          timestamp: new Date(t0 + 3500).toISOString(),
          timestampMs: t0 + 3500,
          text: "Checking Claude's server changes.",
          charCount: 33,
        },
      ],
      subagents: [],
      linkedRuns: [],
      byteOffset: 500,
    };

    const timeline = buildTimeline([claudeDetail, codexDetail]);

    expect(timeline.lanes).toHaveLength(2);
    expect(timeline.lanes.map((l) => l.sessionId)).toEqual([
      "sess-claude",
      "sess-codex",
    ]);

    // Non-inter-agent tools after th1 (cmd1, cmd2) were grouped onto th1, NOT emitted separately!
    const kindsAndIds = timeline.events.map((e) => `${e.kind}:${e.id}`);
    expect(kindsAndIds).toEqual([
      "human-prompt:sess-claude:u1",
      "tool:sess-claude:standalone-t",
      "thinking:sess-claude:th1",
      "inter-agent:sess-claude:ia1",
      "agent-prompt:sess-codex:u-agent",
      "subagent-prompt:sess-codex:u-sub",
      "thinking:sess-codex:th-codex",
      "assistant:sess-claude:a1",
    ]);
    const subEv = timeline.events.find((e) => e.id === "sess-codex:u-sub")!;
    expect(subEv.origin).toBe("subagent");
    expect(subEv.subagentLabel).toBe("swift-worker");

    // Verify chronological monotonicity
    for (let i = 1; i < timeline.events.length; i++) {
      expect(timeline.events[i]!.timestampMs).toBeGreaterThanOrEqual(
        timeline.events[i - 1]!.timestampMs,
      );
    }

    // Verify associatedTools and endTimestampMs on th1
    const th1 = timeline.events.find((e) => e.id === "sess-claude:th1")!;
    expect(th1.associatedTools?.map((t) => t.id)).toEqual([
      "tool-bash-1",
      "tool-read-2",
    ]);
    // cmd2 starts at t0+4500 with duration 500 -> endTimestampMs = t0+5000
    expect(th1.endTimestampMs).toBe(t0 + 5000);

    // Verify inter-agent event preserves interAgent + tool reference
    const ia1 = timeline.events.find((e) => e.id === "sess-claude:ia1")!;
    expect(ia1.interAgent?.channel).toBe("teamup");
    expect(ia1.interAgent?.toAgent).toBe("codex");
    expect(ia1.tool?.id).toBe("tool-teamup");

    // Verify min/max bounds
    expect(timeline.minTimestampMs).toBe(t0);
    expect(timeline.maxTimestampMs).toBe(t0 + 6000);
  });

  test("auto-selects up to 4 distinct providers prioritizing live herdr-matched sessions and redacts associatedTools and interAgent under Camera Safe", async () => {
    const t0 = Date.parse("2026-11-30T02:10:00.000Z");

    const sessions: Array<{ summary: SessionSummary; items: TraceItem[] }> = [
      {
        summary: makeSummary({
          id: "claude-old",
          provider: "claude",
          title: "Older Claude run",
          updatedAt: "2026-11-30T02:09:00Z",
        }),
        items: [
          {
            id: "o1",
            kind: "thinking",
            timestampMs: t0 - 60_000,
            text: "Old thinking",
            charCount: 12,
          },
        ],
      },
      {
        summary: makeSummary({
          id: "claude-herdr",
          provider: "claude",
          title: "Acme Labs task by Alice Chen on dev-box-01",
          project: "/Users/alice/projects/acme",
          cwd: "/Users/alice/projects/acme",
          updatedAt: "2026-11-30T02:08:00Z",
        }),
        items: [
          {
            id: "th-h",
            kind: "thinking",
            timestampMs: t0,
            text: "Checking /Users/alice/projects/acme on 100.64.55.9 for nebula.",
            charCount: 70,
          },
          {
            id: "tool-h",
            kind: "tool",
            timestampMs: t0 + 500,
            text: "Read /Users/alice/acme/config.ts",
            charCount: 37,
            tool: makeTool({
              id: "t-secret",
              name: "Read",
              summary: "/Users/alice/acme/config.ts",
              inputPreview: '{"path":"/Users/alice/acme/nebula.ts"}',
              outputPreview: "host=dev-box-01 ip=100.64.55.9 owner=Alice Chen",
              durationMs: 120,
            }),
          },
          {
            id: "ia-h",
            kind: "tool",
            timestampMs: t0 + 900,
            text: "teamup ask codex",
            charCount: 16,
            origin: "agent",
            interAgent: {
              channel: "teamup",
              fromAgent: "claude",
              toAgent: "codex",
              summary: "Review acme and nebula on dev-box-01 for alice",
            },
            tool: makeTool({
              id: "t-ia-secret",
              name: "Bash",
              summary: "teamup ask codex --brief /Users/alice/acme.md",
            }),
          },
        ],
      },
      {
        summary: makeSummary({
          id: "codex-1",
          provider: "codex",
          title: "Codex session",
          updatedAt: "2026-11-30T02:10:01Z",
        }),
        items: [
          {
            id: "cx1",
            kind: "thinking",
            timestampMs: t0 + 1000,
            text: "Codex verifying Gemini findings.",
            charCount: 32,
          },
        ],
      },
      {
        summary: makeSummary({
          id: "agy-1",
          provider: "agy",
          title: "Antigravity session",
          updatedAt: "2026-11-30T02:10:02Z",
        }),
        items: [
          {
            id: "ag1",
            kind: "thinking",
            timestampMs: t0 + 2000,
            text: "Gemini tracing Claude handoff.",
            charCount: 30,
          },
        ],
      },
      {
        summary: makeSummary({
          id: "grok-1",
          provider: "grok",
          title: "Grok session",
          updatedAt: "2026-11-30T02:10:03Z",
        }),
        items: [
          {
            id: "gk1",
            kind: "thinking",
            timestampMs: t0 + 3000,
            text: "Grok independent check.",
            charCount: 23,
          },
        ],
      },
    ];

    const byId = new Map(sessions.map((s) => [s.summary.id, s]));
    const dataSource: ServerDataSource = {
      listSessions: () => sessions.map((s) => s.summary),
      readSession: (id) => {
        const entry = byId.get(id);
        if (!entry) return null;
        return {
          summary: entry.summary,
          items: entry.items,
          subagents: [],
          linkedRuns: [],
          byteOffset: 100,
        };
      },
      readIncremental: () => null,
      findCompareGroup: () => [],
    };

    const server = createServer({
      port: 0,
      dataSource,
      herdrOptions: {
        fetchRawSnapshot: async () => ({
          result: {
            snapshot: {
              focused_pane_id: "w1:p1",
              agents: [
                {
                  pane_id: "w1:p1",
                  agent: "claude",
                  agent_status: "working",
                  focused: true,
                  foreground_cwd: "/Users/alice/projects/acme",
                  terminal_title_stripped: "Acme Labs task",
                },
              ],
            },
          },
        }),
      },
    });
    activeServers.push(server);

    const res = await fetch(
      `${server.url}/api/timeline?cameraSafe=1&blur=acme,nebula,dev-box-01,Alice%20Chen,alice`,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");

    const raw = await res.text();
    const low = raw.toLowerCase();
    for (const forbidden of [
      "alice",
      "alice chen",
      "/users/alice",
      "100.64.",
      "dev-box-01",
      "acme",
      "nebula",
    ]) {
      expect(low).not.toContain(forbidden);
    }

    const body = JSON.parse(raw) as TimelineResponse;
    // Picked 4 distinct providers, and preferred claude-herdr over claude-old!
    expect(body.lanes).toHaveLength(4);
    expect(new Set(body.lanes.map((l) => l.provider)).size).toBe(4);
    expect(body.lanes.some((l) => l.sessionId === "claude-herdr")).toBe(true);
    expect(body.lanes.some((l) => l.sessionId === "claude-old")).toBe(false);

    const thEvent = body.events.find((e) => e.id === "claude-herdr:th-h")!;
    expect(thEvent.associatedTools).toHaveLength(1);
    expect(thEvent.associatedTools![0]!.summary).not.toContain("alice");
    expect(thEvent.associatedTools![0]!.outputPreview).not.toContain("100.64.");

    const iaEvent = body.events.find((e) => e.id === "claude-herdr:ia-h")!;
    expect(iaEvent.kind).toBe("inter-agent");
    expect(iaEvent.interAgent?.summary?.toLowerCase()).not.toContain("acme");
    expect(iaEvent.interAgent?.summary?.toLowerCase()).not.toContain("nebula");

    // Also verify ?blur=... alone (without cameraSafe=0) enables redaction
    const blurOnlyRes = await fetch(`${server.url}/api/timeline?blur=acme`);
    expect(blurOnlyRes.status).toBe(200);
    expect((await blurOnlyRes.text()).toLowerCase()).not.toContain("acme");
  });

  test("streams live /api/timeline/stream updates across multiple watched JSONL files with Camera Safe and cleans up all watchers on disconnect", async () => {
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

    const claudeFile = join(claudeProj, "tl-live-claude.jsonl");
    writeFileSync(
      claudeFile,
      [
        JSON.stringify({
          type: "user",
          timestamp: "2026-11-30T02:20:00Z",
          message: { role: "user", content: "Start multi-lab timeline check on acme." },
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-11-30T02:20:02Z",
          message: {
            model: "claude-opus-4-6",
            role: "assistant",
            content: [
              {
                type: "thinking",
                thinking: "Initial Claude thought on dev-box-01 for alice.",
              },
            ],
          },
        }),
      ].join("\n") + "\n",
    );

    const codexFile = join(codexDir, "rollout-2026-11-30T02-20-01-tl.jsonl");
    writeFileSync(
      codexFile,
      [
        JSON.stringify({
          timestamp: "2026-11-30T02:20:01Z",
          type: "session_meta",
          payload: { cwd: "/Users/alice/projects/acme", model: "gpt-5.4" },
        }),
        JSON.stringify({
          timestamp: "2026-11-30T02:20:03Z",
          type: "response_item",
          payload: {
            type: "reasoning",
            summary: [
              {
                type: "summary_text",
                text: "Initial Codex thought referencing nebula.",
              },
            ],
          },
        }),
      ].join("\n") + "\n",
    );

    const server = createServer({
      port: 0,
      roots: { claudeDir, codexDir, agyDir, grokDir, teamupDir },
      herdrOptions: { fetchRawSnapshot: async () => null },
      timelineStreamOptions: {
        throttleMs: 60,
        pollIntervalMs: 120,
        heartbeatIntervalMs: 15_000,
      },
    });
    activeServers.push(server);

    const ac = new AbortController();
    const res = await fetch(
      `${server.url}/api/timeline/stream?cameraSafe=1&blur=acme,nebula,dev-box-01,Alice%20Chen,alice`,
      { signal: ac.signal },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");

    const sse = new SseReader(res.body!);
    const initEvt = await sse.nextEvent(1500);
    expect(initEvt.event).toBe("timeline");
    expect(initEvt.data.toLowerCase()).not.toContain("alice");
    expect(initEvt.data.toLowerCase()).not.toContain("acme");
    expect(initEvt.data.toLowerCase()).not.toContain("nebula");
    expect(initEvt.data.toLowerCase()).not.toContain("dev-box-01");

    const initTimeline = JSON.parse(initEvt.data) as TimelineResponse;
    expect(initTimeline.lanes).toHaveLength(2);
    const initialCount = initTimeline.events.length;
    expect(server.timelineStreamManager.activeCount).toBe(1);
    expect(server.timelineStreamManager.watchedFileCount).toBe(2);

    // Append a new thinking + tool turn to the Claude JSONL file
    const startMs = Date.now();
    appendFileSync(
      claudeFile,
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-11-30T02:20:10Z",
        message: {
          model: "claude-opus-4-6",
          role: "assistant",
          content: [
            {
              type: "thinking",
              thinking:
                "Live appended timeline reasoning mentioning 100.64.77.3, nebula, and Alice Chen.",
            },
            {
              type: "tool_use",
              id: "tu-live-1",
              name: "Bash",
              input: { command: "echo /Users/alice/acme" },
            },
          ],
        },
      }) + "\n",
    );

    const updateEvt = await sse.nextEvent(1500);
    const elapsedMs = Date.now() - startMs;
    expect(elapsedMs).toBeLessThan(1200);
    expect(updateEvt.event).toBe("timeline");
    expect(updateEvt.data.toLowerCase()).not.toContain("100.64.");
    expect(updateEvt.data.toLowerCase()).not.toContain("nebula");
    expect(updateEvt.data.toLowerCase()).not.toContain("alice");
    expect(updateEvt.data.toLowerCase()).not.toContain("acme");

    const updatedTimeline = JSON.parse(updateEvt.data) as TimelineResponse;
    expect(updatedTimeline.events.length).toBeGreaterThan(initialCount);
    const liveThinking = updatedTimeline.events.find(
      (e) =>
        e.kind === "thinking" &&
        e.text.includes("Live appended timeline reasoning"),
    );
    expect(liveThinking).toBeDefined();
    expect(liveThinking!.associatedTools?.length).toBe(1);

    // Disconnect and confirm ALL file watchers and stream handles are cleaned up
    ac.abort();
    await sse.close();
    await new Promise((r) => setTimeout(r, 80));
    expect(server.timelineStreamManager.activeCount).toBe(0);
    expect(server.timelineStreamManager.watchedFileCount).toBe(0);
  });

  test("expands coordinator + top 4 active/recent swarm subagents on ?expandSwarm=1 and streams newly spawned workers live", async () => {
    const dir = createTempDir();
    const coordBrain = join(dir, "coord");
    const coordLogs = join(coordBrain, ".system_generated", "logs");
    const swarmDir = join(coordBrain, ".system_generated", "swarm");
    mkdirSync(coordLogs, { recursive: true });
    mkdirSync(swarmDir, { recursive: true });

    const coordLog = join(coordLogs, "transcript_full.jsonl");
    const membersFile = join(swarmDir, "members.json");
    const w1Log = join(dir, "w1.jsonl");
    const w2Log = join(dir, "w2.jsonl");
    writeFileSync(coordLog, "coord\n");
    writeFileSync(w1Log, "w1\n");
    writeFileSync(w2Log, "w2\n");
    writeFileSync(membersFile, JSON.stringify({ workers: ["w1"] }));

    const t0 = Date.parse("2026-11-30T03:10:00.000Z");

    const buildWorkerSummary = (
      id: string,
      name: string,
      state: "working" | "waiting" | "killed",
      offsetMs: number,
      filePath: string,
    ): SessionSummary =>
      makeSummary({
        id,
        provider: "agy",
        title: `${name} · acme task for Alice Chen`,
        parentSessionId: "agy-coord",
        agentName: name,
        agentState: state,
        isActive: state === "working",
        filePath,
        updatedAt: new Date(t0 + offsetMs).toISOString(),
      });

    const dataSource: ServerDataSource = {
      listSessions(opts) {
        const workers = (
          JSON.parse(readFileSync(membersFile, "utf8")) as { workers: string[] }
        ).workers;
        const coord = makeSummary({
          id: "agy-coord",
          provider: "agy",
          title: "Coordinator for acme nebula",
          filePath: coordLog,
          subagentCount: workers.length,
          activeSubagentCount: workers.length,
          swarmTitle: "Acme nebula swarm",
          updatedAt: new Date(t0 + 5000).toISOString(),
        });
        const subs = workers.map((w, idx) =>
          buildWorkerSummary(
            `sub-${w}`,
            w,
            "working",
            (idx + 1) * 1000,
            w === "w1" ? w1Log : w2Log,
          ),
        );
        return opts?.includeSubagents ? [coord, ...subs] : [coord];
      },
      readSession(id) {
        const workers = (
          JSON.parse(readFileSync(membersFile, "utf8")) as { workers: string[] }
        ).workers;
        const subs = workers.map((w, idx) =>
          buildWorkerSummary(
            `sub-${w}`,
            w,
            "working",
            (idx + 1) * 1000,
            w === "w1" ? w1Log : w2Log,
          ),
        );
        if (id === "agy-coord") {
          return {
            summary: makeSummary({
              id: "agy-coord",
              provider: "agy",
              title: "Coordinator for acme nebula",
              filePath: coordLog,
              subagentCount: subs.length,
              activeSubagentCount: subs.length,
              swarmTitle: "Acme nebula swarm",
            }),
            items: [
              {
                id: "c-u1",
                kind: "user",
                origin: "human",
                timestampMs: t0,
                text: "Run acme swarm check",
                charCount: 23,
              },
            ],
            subagents: subs,
            linkedRuns: [],
            byteOffset: 6,
          };
        }
        const matchedSub = subs.find((s) => s.id === id);
        if (!matchedSub) return null;
        return {
          summary: matchedSub,
          items: [
            {
              id: `${id}-th1`,
              kind: "thinking",
              timestampMs: t0 + (id === "sub-w1" ? 1500 : 2500),
              text: `Worker ${matchedSub.agentName} checking nebula for Alice Chen.`,
              charCount: 55,
            },
          ],
          subagents: [],
          linkedRuns: [],
          byteOffset: 3,
        };
      },
      readIncremental: () => null,
      findCompareGroup: () => [],
      resolveWatchPath: (id) => {
        if (id === "agy-coord") return coordLog;
        if (id === "sub-w1") return w1Log;
        if (id === "sub-w2") return w2Log;
        return null;
      },
    };

    const server = createServer({
      port: 0,
      dataSource,
      herdrOptions: { fetchRawSnapshot: async () => null },
      timelineStreamOptions: {
        throttleMs: 50,
        pollIntervalMs: 120,
        heartbeatIntervalMs: 15_000,
      },
    });
    activeServers.push(server);

    // Verify ?includeSubagents=0 vs ?includeSubagents=1
    const topRes = await fetch(`${server.url}/api/sessions`);
    const topJson = (await topRes.json()) as { sessions: SessionSummary[] };
    expect(topJson.sessions.map((s) => s.id)).toEqual(["agy-coord"]);

    const allRes = await fetch(`${server.url}/api/sessions?includeSubagents=1`);
    const allJson = (await allRes.json()) as { sessions: SessionSummary[] };
    expect(allJson.sessions.map((s) => s.id)).toEqual(["agy-coord", "sub-w1"]);

    // Verify REST ?expandSwarm=1 merges coordinator + worker chronologically with Camera Safe
    const restRes = await fetch(
      `${server.url}/api/timeline?ids=agy-coord&expandSwarm=1&cameraSafe=1&blur=acme,nebula,dev-box-01,Alice%20Chen,alice`,
    );
    expect(restRes.status).toBe(200);
    const restRaw = await restRes.text();
    for (const leaked of ["alice", "alice chen", "acme", "nebula"]) {
      expect(restRaw.toLowerCase()).not.toContain(leaked);
    }
    const restTl = JSON.parse(restRaw) as TimelineResponse;
    expect(restTl.lanes.map((l) => l.sessionId)).toEqual(["agy-coord", "sub-w1"]);
    expect(restTl.events).toHaveLength(2);
    expect(restTl.events[0]!.sessionId).toBe("agy-coord");
    expect(restTl.events[1]!.sessionId).toBe("sub-w1");

    // Verify live SSE ?expandSwarm=1 auto-adds a newly spawned worker when members.json updates
    const ac = new AbortController();
    const streamRes = await fetch(
      `${server.url}/api/timeline/stream?ids=agy-coord&expandSwarm=1&cameraSafe=1&blur=acme,nebula,dev-box-01,Alice%20Chen,alice`,
      { signal: ac.signal },
    );
    expect(streamRes.status).toBe(200);
    const sse = new SseReader(streamRes.body!);

    const initEvt = await sse.nextEvent(1500);
    const initTl = JSON.parse(initEvt.data) as TimelineResponse;
    expect(initTl.lanes.map((l) => l.sessionId)).toEqual(["agy-coord", "sub-w1"]);

    // Spawn worker w2 by writing members.json
    writeFileSync(membersFile, JSON.stringify({ workers: ["w1", "w2"] }));
    const nextEvt = await sse.nextEvent(1500);
    expect(nextEvt.event).toBe("timeline");
    expect(nextEvt.data.toLowerCase()).not.toContain("alice");
    expect(nextEvt.data.toLowerCase()).not.toContain("nebula");
    const nextTl = JSON.parse(nextEvt.data) as TimelineResponse;
    expect(nextTl.lanes.map((l) => l.sessionId)).toEqual([
      "agy-coord",
      "sub-w2",
      "sub-w1",
    ]);
    expect(nextTl.events).toHaveLength(3);

    ac.abort();
    await sse.close();
    await new Promise((r) => setTimeout(r, 80));
    expect(server.timelineStreamManager.activeCount).toBe(0);
    expect(server.timelineStreamManager.watchedFileCount).toBe(0);
  });

  test("a lane stops showing as active when its file stops changing", async () => {
    const file = join(createTempDir(), "constructed.jsonl");
    writeFileSync(file, "{}\n");
    let isActive = true;
    const manager = new TimelineStreamManager({
      throttleMs: 5,
      pollIntervalMs: 10,
      activityRecheckMs: 30,
    });
    const abort = new AbortController();
    const response = await manager.createStreamResponse(
      new Request("http://127.0.0.1/api/timeline/stream", { signal: abort.signal }),
      ["claude:constructed"],
      { enabled: false },
      {
        listSessions: () => [],
        readSession: (id) => ({
          summary: makeSummary({ id, provider: "claude", isActive }),
          items: [],
          subagents: [],
          linkedRuns: [],
          byteOffset: 3,
        }),
        resolveWatchPath: () => file,
      },
    );
    const reader = response.body!.getReader();
    const nextLaneState = async () => {
      const { value } = await reader.read();
      const data = /^data: (.*)$/m.exec(new TextDecoder().decode(value))![1]!;
      return (JSON.parse(data) as TimelineResponse).lanes[0]!.isActive;
    };
    expect(await nextLaneState()).toBe(true);
    // Let the file watcher report the new file first, so only the clock can cause the update.
    await Bun.sleep(300);
    isActive = false;
    expect(await Promise.race([nextLaneState(), Bun.sleep(1000).then(() => "no update")])).toBe(false);
    abort.abort();
    expect(manager.activeCount).toBe(0);
  });
});
