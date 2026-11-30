import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  listSessions,
  readIncremental,
  readSession,
  resolveSessionFilePath,
  type ParserRoots,
} from "../../src/parsers/index.ts";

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

function writeJson(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), "utf8");
}

function setOldMtime(filePath: string, minutesAgo: number): void {
  const past = new Date(Date.now() - minutesAgo * 60 * 1000);
  fs.utimesSync(filePath, past, past);
}

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "trace-companion-swarm-"));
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

describe("Antigravity swarm subagents and Claude active subagent tracking", () => {
  test("links members.json workers, detects wake_mode working while coordinator is idle, supports stub workers, and excludes workers from top-level listSessions", async () => {
    const agyDir = roots.agyDir!;
    const coordId = "11111111-1111-4111-8111-111111111111";
    const workingWorkerId = "22222222-2222-4222-8222-222222222222";
    const waitingWorkerId = "33333333-3333-4333-8333-333333333333";
    const stubWorkerId = "44444444-4444-4444-8444-444444444444";
    const killedEmptyId = "55555555-5555-4555-8555-555555555555";
    const standaloneId = "66666666-6666-4666-8666-666666666666";

    const coordLog = path.join(
      agyDir,
      coordId,
      ".system_generated",
      "logs",
      "transcript_full.jsonl",
    );
    writeJsonl(coordLog, [
      {
        step_index: 0,
        type: "USER_INPUT",
        created_at: "2026-11-30T01:00:00Z",
        content:
          "<USER_REQUEST>Build /Users/alice/projects/active/swarmDemo swarm viewer</USER_REQUEST>",
      },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-30T01:00:05Z",
        model: "gemini-4-neon-xhigh",
        thinking: "Delegating to swarm workers.",
      },
    ]);
    // Make coordinator's own transcript look old/idle (15 min ago)
    setOldMtime(coordLog, 15);

    const workingLog = path.join(
      agyDir,
      workingWorkerId,
      ".system_generated",
      "logs",
      "transcript_full.jsonl",
    );
    writeJsonl(workingLog, [
      {
        step_index: 0,
        type: "USER_INPUT",
        created_at: "2026-11-30T01:00:10Z",
        content:
          "You have just started. Your assignment (recorded on the board as #1 for @parsers): Own parser layer.",
      },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-30T01:00:15Z",
        model: "gemini-4-neon-xhigh",
        thinking: "Implementing swarm linkage now.",
      },
    ]);
    setOldMtime(workingLog, 10);

    const waitingLog = path.join(
      agyDir,
      waitingWorkerId,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    writeJsonl(waitingLog, [
      {
        step_index: 0,
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-30T01:00:20Z",
        model: "gemini-4-neon-xhigh",
        thinking: "Waiting on board.",
      },
    ]);
    setOldMtime(waitingLog, 10);

    // Note: stubWorkerId has NO logs directory or transcript file yet!
    // Standalone session
    const standaloneLog = path.join(
      agyDir,
      standaloneId,
      ".system_generated",
      "logs",
      "transcript_full.jsonl",
    );
    writeJsonl(standaloneLog, [
      {
        step_index: 0,
        type: "USER_INPUT",
        created_at: "2026-11-30T00:30:00Z",
        content: "Standalone check",
      },
    ]);
    setOldMtime(standaloneLog, 30);

    const swarmDir = path.join(agyDir, coordId, ".system_generated", "swarm");
    const membersPath = path.join(swarmDir, "members.json");
    writeJson(membersPath, {
      title: "Alice Chen acme swarm on dev-box-01",
      members: {
        coordinator: {
          conversation_id: coordId,
          role: "coordinator",
          phase: "RUNNING",
          wake_mode: "mentions",
          killed: false,
          model: "gemini-4-neon-xhigh",
        },
        parsers: {
          conversation_id: workingWorkerId,
          role: "worker",
          phase: "RUNNING",
          wake_mode: "working",
          killed: false,
          model: "gemini-4-neon-xhigh",
        },
        verifier: {
          conversation_id: waitingWorkerId,
          role: "worker",
          phase: "RUNNING",
          wake_mode: "mentions",
          killed: false,
          model: "gemini-4-neon-xhigh",
        },
        freshWorker: {
          conversation_id: stubWorkerId,
          role: "worker",
          phase: "RUNNING",
          wake_mode: "working",
          killed: false,
          model: "gemini-4-neon-xhigh",
        },
        deadHelper: {
          conversation_id: killedEmptyId,
          role: "worker",
          phase: "STOPPED",
          wake_mode: "mentions",
          killed: true,
          model: "gemini-4-neon-xhigh",
        },
      },
    });
    writeJson(path.join(swarmDir, "plan.json"), {
      goal: { title: "Fallback plan title" },
      tasks: {
        parsers: "Build acme swarm parser for alice",
        freshWorker: "Bootstrapping UI bundle",
      },
    });

    // 1. Top-level listSessions excludes swarm workers and keeps coordinator + standalone only
    const topLevel = await listSessions({ roots, provider: "agy" });
    expect(topLevel.length).toBe(2);
    const coordSummary = topLevel.find((s) => s.filePath.includes(coordId))!;
    expect(coordSummary).toBeDefined();
    expect(coordSummary.parentSessionId).toBeUndefined();
    expect(coordSummary.isActive).toBe(true); // Active because workers have wake_mode === "working"!
    expect(coordSummary.subagentCount).toBe(3); // parsers, verifier, freshWorker (deadHelper omitted)
    expect(coordSummary.activeSubagentCount).toBe(2);
    expect(coordSummary.activeSubagentNames).toEqual(["freshWorker", "parsers"]);
    expect(coordSummary.swarmTitle).toBe("Alice Chen acme swarm on dev-box-01");

    // 2. includeSubagents=true surfaces workers including the freshly-spawned stub worker
    const withSubagents = await listSessions({
      roots,
      provider: "agy",
      includeSubagents: true,
    });
    expect(withSubagents.length).toBe(5);
    const stubListed = withSubagents.find((s) => s.agentName === "freshWorker")!;
    expect(stubListed).toBeDefined();
    expect(stubListed.parentSessionId).toBe(coordSummary.id);
    expect(stubListed.agentState).toBe("working");
    expect(stubListed.isActive).toBe(true);

    // 3. Coordinator readSession populates sorted subagents (working before waiting)
    const coordDetail = (await readSession(coordSummary.id, { roots }))!;
    expect(coordDetail.subagents.length).toBe(3);
    expect(coordDetail.subagents.map((s) => s.agentState)).toEqual([
      "working",
      "working",
      "waiting",
    ]);
    const parsersSub = coordDetail.subagents.find((s) => s.agentName === "parsers")!;
    expect(parsersSub.parentSessionId).toBe(coordSummary.id);
    expect(parsersSub.title).toContain("parsers · Build acme swarm parser");
    expect(parsersSub.thinkingCount).toBe(1);

    // 4. Fresh stub worker resolves, opens via readSession, and streams via readIncremental once transcript flushes
    const stubSub = coordDetail.subagents.find((s) => s.agentName === "freshWorker")!;
    expect(resolveSessionFilePath(stubSub.id, roots)).not.toBeNull();
    const stubDetail = (await readSession(stubSub.id, { roots }))!;
    expect(stubDetail.summary.agentName).toBe("freshWorker");
    expect(stubDetail.items).toEqual([]);
    expect(stubDetail.byteOffset).toBe(0);

    // Now flush stub worker's first transcript line and verify readIncremental picks it up seamlessly
    const stubLogPath = path.join(
      agyDir,
      stubWorkerId,
      ".system_generated",
      "logs",
      "transcript_full.jsonl",
    );
    writeJsonl(stubLogPath, [
      {
        step_index: 0,
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-30T01:05:00Z",
        model: "gemini-4-neon-xhigh",
        thinking: "First flushed thought from freshly spawned worker.",
      },
    ]);
    const stubInc = (await readIncremental(stubSub.id, 0, { roots }))!;
    expect(stubInc.items.length).toBe(1);
    expect(stubInc.items[0]!.kind).toBe("thinking");
    expect(stubInc.byteOffset).toBeGreaterThan(0);

    // 5. readAgyIncremental on coordinator reflects live members.json transitions immediately
    writeJson(membersPath, {
      title: "Alice Chen acme swarm on dev-box-01",
      members: {
        coordinator: {
          conversation_id: coordId,
          role: "coordinator",
          phase: "RUNNING",
          wake_mode: "mentions",
          killed: false,
        },
        parsers: {
          conversation_id: workingWorkerId,
          role: "worker",
          phase: "RUNNING",
          wake_mode: "mentions",
          killed: false,
        },
        verifier: {
          conversation_id: waitingWorkerId,
          role: "worker",
          phase: "RUNNING",
          wake_mode: "working",
          killed: false,
        },
      },
    });
    const coordInc = (await readIncremental(
      coordSummary.id,
      coordDetail.byteOffset,
      { roots },
    ))!;
    expect(coordInc.items).toEqual([]);
    expect(coordInc.summary.activeSubagentCount).toBe(1);
    expect(coordInc.summary.activeSubagentNames).toEqual(["verifier"]);
    expect(coordInc.subagents?.find((s) => s.agentName === "verifier")?.agentState).toBe(
      "working",
    );

    // 6. Camera Safe redaction scrubs swarmTitle, worker titles, and activeSubagentNames cleanly
    const safeCoord = (await readSession(coordSummary.id, {
      roots,
      redact: {
        enabled: true,
        customTerms: ["Alice Chen", "alice", "dev-box-01", "acme", "nebula"],
      },
    }))!;
    const safeJson = JSON.stringify(safeCoord).toLowerCase();
    for (const forbidden of [
      "alice",
      "alice chen",
      "/users/alice",
      "dev-box-01",
      "acme",
      "nebula",
    ]) {
      expect(safeJson).not.toContain(forbidden);
    }
    expect(safeCoord.summary.swarmTitle).toBe("[redacted] [redacted] swarm on [redacted]");
  });

  test("links direct invoke_subagent children and tracks active Claude subagents", async () => {
    const agyDir = roots.agyDir!;
    const parentUuid = "77777777-7777-4777-8777-777777777777";
    const childUuid = "88888888-8888-4888-8888-888888888888";

    writeJsonl(
      path.join(
        agyDir,
        childUuid,
        ".system_generated",
        "logs",
        "transcript_full.jsonl",
      ),
      [
        {
          step_index: 0,
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-30T01:10:01Z",
          model: "gemini-4-neon-xhigh",
          thinking: "Direct subagent analysis complete.",
        },
      ],
    );
    writeJsonl(
      path.join(
        agyDir,
        parentUuid,
        ".system_generated",
        "logs",
        "transcript_full.jsonl",
      ),
      [
        {
          step_index: 0,
          type: "USER_INPUT",
          created_at: "2026-11-30T01:10:00Z",
          content: "Delegate research to subagent",
        },
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-30T01:10:01Z",
          model: "gemini-4-neon-xhigh",
          tool_calls: [
            { name: "invoke_subagent", args: { name: "researcher", prompt: "Audit API" } },
          ],
        },
        {
          step_index: 2,
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-11-30T01:10:02Z",
          content: `Subagent launched with conversationId: ${childUuid}`,
        },
      ],
    );

    const agySessions = await listSessions({ roots, provider: "agy" });
    const parentSess = agySessions.find((s) => s.filePath.includes(parentUuid))!;
    const parentDetail = (await readSession(parentSess.id, { roots }))!;
    expect(parentDetail.subagents.length).toBe(1);
    expect(parentDetail.subagents[0]!.agentName).toBe("researcher");
    expect(parentDetail.subagents[0]!.parentSessionId).toBe(parentSess.id);

    // Claude parent idle (15 min old) with 1 freshly written subagent -> parent isActive=true + activeSubagentCount=1
    const claudeParent = path.join(
      roots.claudeDir!,
      "-Users-alice-projects-active-claudeSwarm",
      "lead-sess.jsonl",
    );
    writeJsonl(claudeParent, [
      {
        type: "user",
        timestamp: "2026-11-30T01:00:00Z",
        message: { role: "user", content: "Coordinate Claude subagents" },
      },
    ]);
    setOldMtime(claudeParent, 15);

    const activeClaudeSub = path.join(
      roots.claudeDir!,
      "-Users-alice-projects-active-claudeSwarm",
      "lead-sess",
      "subagents",
      "agent-fast.jsonl",
    );
    writeJsonl(activeClaudeSub, [
      {
        type: "assistant",
        timestamp: new Date().toISOString(),
        message: {
          model: "claude-test",
          content: [{ type: "thinking", thinking: "Actively working right now." }],
        },
      },
    ]);

    const idleClaudeSub = path.join(
      roots.claudeDir!,
      "-Users-alice-projects-active-claudeSwarm",
      "lead-sess",
      "subagents",
      "agent-old.jsonl",
    );
    writeJsonl(idleClaudeSub, [
      {
        type: "assistant",
        timestamp: "2026-11-30T01:00:05Z",
        message: {
          model: "claude-test",
          content: [{ type: "text", text: "Done earlier." }],
        },
      },
    ]);
    setOldMtime(idleClaudeSub, 15);

    const claudeSessions = await listSessions({ roots, provider: "claude" });
    const lead = claudeSessions.find((s) => s.filePath.includes("lead-sess.jsonl"))!;
    expect(lead.isActive).toBe(true);
    expect(lead.subagentCount).toBe(2);
    expect(lead.activeSubagentCount).toBe(1);
    expect(lead.activeSubagentNames).toEqual(["agent-fast"]);

    const leadDetail = (await readSession(lead.id, { roots }))!;
    expect(leadDetail.subagents.find((s) => s.agentName === "agent-fast")?.agentState).toBe(
      "working",
    );
    expect(leadDetail.subagents.find((s) => s.agentName === "agent-old")?.agentState).toBe(
      "idle",
    );
  });
});
