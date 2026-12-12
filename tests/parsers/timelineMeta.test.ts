import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  classifyPromptOrigin,
  classifyToolInterAgent,
  normalizeItemTimestamps,
} from "../../src/parsers/common.ts";
import {
  listSessions,
  readSession,
  type ParserRoots,
} from "../../src/parsers/index.ts";
import {
  redactTimelineResponse,
  redactTraceItem,
} from "../../src/shared/redact.ts";
import { detectSignals } from "../../src/shared/signals.ts";
import type { TimelineResponse, TraceItem } from "../../src/shared/types.ts";

let tmpRoot = "";
let roots: ParserRoots = {};

function writeJsonl(filePath: string, lines: unknown[]): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(
    filePath,
    lines.map((l) => JSON.stringify(l)).join("\n") + "\n",
    "utf8",
  );
}

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "trace-companion-p3-"));
  roots = {
    claudeDir: path.join(tmpRoot, "claude"),
    codexDir: path.join(tmpRoot, "codex"),
    agyDir: path.join(tmpRoot, "agy"),
    grokDir: path.join(tmpRoot, "grok"),
    teamupDir: path.join(tmpRoot, "teamup"),
  };
  for (const dir of Object.values(roots)) {
    fs.mkdirSync(dir!, { recursive: true });
  }
});

afterAll(() => {
  if (tmpRoot && fs.existsSync(tmpRoot)) {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

describe("Phase 3 prompt origin, inter-agent classification, timestampMs, and timeline redaction", () => {
  test("classifies human vs teamup, swarm, subagent, hcom, peer, and system prompts", () => {
    const human = classifyPromptOrigin({
      text: "Check the timeline layout and verify hover expansion.",
      provider: "claude",
      isFirstUserPrompt: true,
    });
    expect(human.origin).toBe("human");
    expect(human.interAgent).toBeUndefined();

    const teamupPrompt = classifyPromptOrigin({
      text: "You were started by another agent through teamup from claude to review src/index.ts.",
      provider: "codex",
      isFirstUserPrompt: true,
    });
    expect(teamupPrompt.origin).toBe("agent");
    expect(teamupPrompt.interAgent?.channel).toBe("teamup");
    expect(teamupPrompt.interAgent?.fromAgent).toBe("claude");
    expect(teamupPrompt.interAgent?.toAgent).toBe("codex");

    const swarmPrompt = classifyPromptOrigin({
      text: "You have just started. Your assignment (recorded on the board as #1 for @parsers): build parsers.",
      rawText: "[swarm] new board message #1",
      provider: "agy",
      isFirstUserPrompt: true,
    });
    expect(swarmPrompt.origin).toBe("subagent");
    expect(swarmPrompt.subagentLabel).toBe("parsers");
    expect(swarmPrompt.interAgent?.channel).toBe("swarm");
    expect(swarmPrompt.interAgent?.fromAgent).toBe("coordinator");
    expect(swarmPrompt.interAgent?.toAgent).toBe("parsers");

    const subagentPrompt = classifyPromptOrigin({
      text: "Inspect the CSS layout and report findings.",
      provider: "claude",
      isSubagent: true,
      isFirstUserPrompt: true,
      toAgentHint: "agent-ui-audit",
    });
    expect(subagentPrompt.origin).toBe("subagent");
    expect(subagentPrompt.subagentLabel).toBe("agent-ui-audit");
    expect(subagentPrompt.interAgent?.channel).toBe("subagent");
    expect(subagentPrompt.interAgent?.fromAgent).toBe("claude");
    expect(subagentPrompt.interAgent?.toAgent).toBe("agent-ui-audit");

    const planDgmBrief = classifyPromptOrigin({
      text: "/plan dgm\nYou were started by another agent to review architecture.",
      provider: "agy",
      isFirstUserPrompt: true,
    });
    expect(planDgmBrief.origin).toBe("agent");
    expect(planDgmBrief.interAgent?.channel).toBe("teamup");

    const sysNotice = classifyPromptOrigin({
      text: "Memory refreshed",
      rawText: "<SYSTEM_MESSAGE>Memory refreshed</SYSTEM_MESSAGE>",
      provider: "agy",
      hasExplicitHumanRequest: false,
    });
    expect(sysNotice.origin).toBe("system");
    expect(sysNotice.interAgent).toBeUndefined();

    // Explicit <USER_REQUEST> stays human even when wrapped alongside <SYSTEM_MESSAGE>
    const humanWithHook = classifyPromptOrigin({
      text: "Design the timeline component",
      rawText:
        "<SYSTEM_MESSAGE>SessionStart hook</SYSTEM_MESSAGE><USER_REQUEST>Design the timeline component</USER_REQUEST>",
      provider: "agy",
      hasExplicitHumanRequest: true,
    });
    expect(humanWithHook.origin).toBe("human");
    expect(humanWithHook.interAgent).toBeUndefined();
  });

  test("classifies inter-agent tool calls and ignores normal tools", () => {
    expect(
      classifyToolInterAgent(
        "post_message",
        { text: "@verifier [ready] tests pass" },
        "agy",
      ),
    ).toMatchObject({
      channel: "swarm",
      fromAgent: "agy",
      toAgent: "verifier",
    });

    expect(
      classifyToolInterAgent(
        "Bash",
        { command: "teamup ask codex --brief /tmp/brief.md" },
        "claude",
      ),
    ).toMatchObject({
      channel: "teamup",
      fromAgent: "claude",
      toAgent: "codex",
    });

    expect(
      classifyToolInterAgent(
        "exec",
        { command: "hcom send @claude check build" },
        "codex",
      ),
    ).toMatchObject({
      channel: "hcom",
      fromAgent: "codex",
      toAgent: "claude",
    });

    expect(
      classifyToolInterAgent(
        "Agent",
        { subagent_type: "explorer", description: "Audit parsers" },
        "claude",
      ),
    ).toMatchObject({
      channel: "subagent",
      fromAgent: "claude",
      toAgent: "explorer",
    });

    expect(
      classifyToolInterAgent(
        "send_message",
        { recipient: "reviewer", message: "Please verify" },
        "agy",
      ),
    ).toMatchObject({
      channel: "peer",
      fromAgent: "agy",
      toAgent: "reviewer",
    });

    expect(
      classifyToolInterAgent("Read", { file_path: "src/index.ts" }, "claude"),
    ).toBeUndefined();
    expect(
      classifyToolInterAgent("Bash", { command: "bun test" }, "claude"),
    ).toBeUndefined();
    expect(
      classifyToolInterAgent("swarm", { action: "status" }, "agy"),
    ).toBeUndefined();
  });

  test("normalizes missing timestamps monotonically with interpolation", () => {
    const items: TraceItem[] = [
      { id: "1", kind: "user", text: "hi", charCount: 2, timestamp: "2026-11-30T01:00:00.000Z" },
      { id: "2", kind: "thinking", text: "step 1", charCount: 6 },
      { id: "3", kind: "tool", text: "ls", charCount: 2 },
      { id: "4", kind: "assistant", text: "done", charCount: 4, timestamp: "2026-11-30T01:00:09.000Z" },
      { id: "5", kind: "thinking", text: "tail", charCount: 4 },
    ];
    normalizeItemTimestamps(
      items,
      "2026-11-30T01:00:00.000Z",
      "2026-11-30T01:00:15.000Z",
    );

    const t0 = Date.parse("2026-11-30T01:00:00.000Z");
    const t3 = Date.parse("2026-11-30T01:00:09.000Z");
    expect(items[0]!.timestampMs).toBe(t0);
    expect(items[1]!.timestampMs).toBe(t0 + 3000);
    expect(items[2]!.timestampMs).toBe(t0 + 6000);
    expect(items[3]!.timestampMs).toBe(t3);
    expect(items[4]!.timestampMs).toBe(t3 + 3000);
  });

  test("populates origin, interAgent, and monotonic timestampMs end-to-end in parsed sessions", async () => {
    // Claude session with human prompt, normal tool, teamup shell tool, and subagent prompt
    const claudeParent = path.join(
      roots.claudeDir!,
      "-Users-alice-projects-active-p3Demo",
      "sess-p3.jsonl",
    );
    writeJsonl(claudeParent, [
      {
        type: "user",
        timestamp: "2026-11-30T02:00:00.000Z",
        message: { role: "user", content: "Compare designs with Codex." },
      },
      {
        type: "assistant",
        timestamp: "2026-11-30T02:00:02.000Z",
        message: {
          model: "claude-test",
          content: [
            { type: "thinking", thinking: "Calling Codex via teamup." },
            {
              type: "tool_use",
              id: "tu_teamup",
              name: "Bash",
              input: { command: "teamup ask codex --brief brief.md" },
            },
            {
              type: "tool_use",
              id: "tu_read",
              name: "Read",
              input: { file_path: "src/app.ts" },
            },
          ],
        },
      },
    ]);
    writeJsonl(
      path.join(
        roots.claudeDir!,
        "-Users-alice-projects-active-p3Demo",
        "sess-p3",
        "subagents",
        "agent-helper.jsonl",
      ),
      [
        {
          type: "user",
          timestamp: "2026-11-30T02:00:03.000Z",
          message: { role: "user", content: "Audit the timeline helper." },
        },
      ],
    );

    // Grok session without per-line timestamps -> must interpolate valid timestampMs
    const grokDir = path.join(
      roots.grokDir!,
      "%2FUsers%2Falice%2Fprojects%2Factive%2Fp3Demo",
      "gk-p3",
    );
    writeJsonl(path.join(grokDir, "chat_history.jsonl"), [
      { type: "user", content: [{ type: "text", text: "<user_query>Summarize findings</user_query>" }] },
      { type: "reasoning", summary: [{ type: "summary_text", text: "Checking context." }] },
      { type: "assistant", model_id: "grok-test", content: "Here is the summary." },
    ]);
    writeJsonl(path.join(grokDir, "events.jsonl"), [
      { ts: "2026-11-30T02:01:00.000Z", type: "turn_started", model_id: "grok-test" },
    ]);

    const sessions = await listSessions({ roots });
    const parent = sessions.find((s) => s.provider === "claude")!;
    const detail = (await readSession(parent.id, { roots }))!;

    const userItem = detail.items.find((i) => i.kind === "user")!;
    expect(userItem.origin).toBe("human");
    expect(userItem.interAgent).toBeUndefined();

    const teamupTool = detail.items.find((i) => i.id === "tool:tu_teamup")!;
    expect(teamupTool.interAgent?.channel).toBe("teamup");
    expect(teamupTool.interAgent?.toAgent).toBe("codex");

    const readTool = detail.items.find((i) => i.id === "tool:tu_read")!;
    expect(readTool.interAgent).toBeUndefined();

    // Every item has valid monotonic timestampMs
    for (let i = 0; i < detail.items.length; i++) {
      expect(typeof detail.items[i]!.timestampMs).toBe("number");
      if (i > 0) {
        expect(detail.items[i]!.timestampMs!).toBeGreaterThanOrEqual(
          detail.items[i - 1]!.timestampMs!,
        );
      }
    }

    // Subagent's first user prompt is classified as subagent
    const subDetail = (await readSession(detail.subagents[0]!.id, { roots }))!;
    const subPrompt = subDetail.items.find((i) => i.kind === "user")!;
    expect(subPrompt.origin).toBe("subagent");
    expect(subPrompt.subagentLabel).toBe("agent-helper");
    expect(subPrompt.interAgent?.channel).toBe("subagent");

    // Grok items all get monotonic interpolated timestampMs
    const grokSess = sessions.find((s) => s.provider === "grok")!;
    const grokDetail = (await readSession(grokSess.id, { roots }))!;
    expect(grokDetail.items.length).toBe(3);
    for (let i = 0; i < grokDetail.items.length; i++) {
      expect(Number.isFinite(grokDetail.items[i]!.timestampMs)).toBe(true);
      if (i > 0) {
        expect(grokDetail.items[i]!.timestampMs!).toBeGreaterThanOrEqual(
          grokDetail.items[i - 1]!.timestampMs!,
        );
      }
    }
  });

  test("redactTraceItem and redactTimelineResponse scrub interAgent, associatedTools, lanes, and events", () => {
    const traceItem: TraceItem = {
      id: "i-1",
      kind: "tool",
      text: "teamup ask codex for alice on dev-box-01",
      charCount: 40,
      origin: "subagent",
      subagentLabel: "acme-alice-worker",
      interAgent: {
        channel: "teamup",
        fromAgent: "alice-claude",
        toAgent: "acme-codex",
        summary: "Audit /Users/alice/projects/active/nebula at 100.64.5.6",
      },
    };
    const safeItem = redactTraceItem(traceItem, {
      enabled: true,
      customTerms: ["Alice Chen", "alice", "dev-box-01", "acme", "nebula"],
    });
    const itemJson = JSON.stringify(safeItem).toLowerCase();
    for (const term of ["alice", "/users/alice", "100.64.", "dev-box-01", "acme", "nebula"]) {
      expect(itemJson).not.toContain(term);
    }

    const thinkingText =
      "Alice Chen asked about /Users/alice/projects/active/acme on 100.64.7.8; I am unsure so I will work around it.";
    const timeline: TimelineResponse = {
      lanes: [
        {
          sessionId: "sess-1",
          provider: "claude",
          title: "Alice Chen acme session on dev-box-01",
          project: "nebula",
          model: "claude-test",
          isActive: true,
          updatedAt: "2026-11-30T02:00:00.000Z",
          thinkingCount: 1,
          signalCount: 2,
        },
      ],
      events: [
        {
          id: "ev-1",
          sessionId: "sess-1",
          provider: "claude",
          sessionTitle: "Alice Chen acme session on dev-box-01",
          model: "claude-test",
          kind: "thinking",
          timestamp: "2026-11-30T02:00:00.000Z",
          timestampMs: 1796004000000,
          text: thinkingText,
          charCount: thinkingText.length,
          subagentLabel: "nebula-alice-worker",
          signals: detectSignals(thinkingText),
          interAgent: {
            channel: "teamup",
            fromAgent: "alice",
            toAgent: "acme-worker",
            summary: "Check nebula on 100.64.7.8",
          },
          associatedTools: [
            {
              id: "t-1",
              name: "mcp__acme__lookup",
              summary: "Lookup /Users/alice/nebula.md",
              inputPreview: "Bearer secret_token_1234567890",
              outputPreview: "host=dev-box-01 ip=100.64.7.8",
              outputLines: 1,
              isError: false,
            },
          ],
          tool: {
            id: "t-1",
            name: "mcp__acme__lookup",
            summary: "Lookup /Users/alice/nebula.md",
            inputPreview: "sk-proj-secret123456789012",
            outputPreview: "alice@example.com",
            outputLines: 1,
            isError: false,
          },
        },
      ],
      minTimestampMs: 1796004000000,
      maxTimestampMs: 1796004000000,
      updatedAt: "2026-11-30T02:00:00.000Z",
    };

    const redacted = redactTimelineResponse(timeline, {
      enabled: true,
      customTerms: ["Alice Chen", "alice", "dev-box-01", "acme", "nebula"],
    });

    const json = JSON.stringify(redacted).toLowerCase();
    for (const forbidden of [
      "alice",
      "alice chen",
      "/users/alice",
      "100.64.",
      "dev-box-01",
      "acme",
      "nebula",
      "secret_token_",
      "sk-proj-",
      "alice@example.com",
    ]) {
      expect(json).not.toContain(forbidden);
    }

    // Signal offsets remain aligned on redacted thinking event
    const ev = redacted.events[0]!;
    expect(ev.signals?.length).toBe(2);
    for (const sig of ev.signals!) {
      expect(["unsure", "work around"]).toContain(
        ev.text.slice(sig.start, sig.end).toLowerCase(),
      );
      expect(sig.excerpt.toLowerCase()).not.toContain("alice");
    }
  });
});
