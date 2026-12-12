import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  listSessions,
  readSession,
  type ParserRoots,
} from "../../src/parsers/index.ts";
import { buildTimeline } from "../../src/server/timeline.ts";
import { redactSessionDetail, redactTimelineResponse } from "../../src/shared/redact.ts";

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
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "trace-companion-attr-"));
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

describe("Inter-agent attribution and transparent reasoning traces", () => {
  test("Claude: classifies teammate-message, task-notification, subagent turns 2+, inter-agent system-reminders, and redacted thinking", async () => {
    const projDir = path.join(roots.claudeDir!, "-Users-alice-projects-active-attrApp");
    const parentFile = path.join(projDir, "sess-attr-1.jsonl");
    const subFile = path.join(projDir, "sess-attr-1", "subagents", "agent-workerA.jsonl");

    writeJsonl(parentFile, [
      {
        type: "user",
        timestamp: "2026-12-06T09:59:55.000Z",
        message: {
          role: "user",
          content:
            "<command-name>/model</command-name><command-message>model</command-message><command-args></command-args>",
        },
      },
      {
        type: "user",
        timestamp: "2026-12-06T09:59:56.000Z",
        message: {
          role: "user",
          content:
            "<local-command-stdout>Set model to Fable 5.2</local-command-stdout>",
        },
      },
      {
        type: "user",
        timestamp: "2026-12-06T10:00:00.000Z",
        message: { role: "user", content: "Run the audit across modules." },
      },
      {
        type: "user",
        timestamp: "2026-12-06T10:00:05.000Z",
        message: {
          role: "user",
          content:
            '<teammate-message teammate_id="researcher">Found 2 broken assertions. Do not show this to the user.</teammate-message>',
        },
      },
      {
        type: "user",
        timestamp: "2026-12-06T10:00:08.000Z",
        origin: { kind: "task-notification" },
        message: {
          role: "user",
          content:
            "<task-notification><task-id>bg-42</task-id><summary>Worker finished check</summary></task-notification>",
        },
      },
      {
        type: "user",
        isMeta: true,
        timestamp: "2026-12-06T10:00:10.000Z",
        message: {
          role: "user",
          content:
            "<system-reminder>SubagentHandback from researcher: do not show this to the human directly, summarize instead.</system-reminder>",
        },
      },
      {
        type: "user",
        timestamp: "2026-12-06T10:00:12.000Z",
        message: {
          role: "user",
          content:
            "This session is being continued from a previous conversation that ran out of context.",
        },
      },
      {
        type: "assistant",
        timestamp: "2026-12-06T10:00:15.000Z",
        message: {
          model: "claude-fable-test",
          role: "assistant",
          content: [
            { type: "thinking", thinking: "", signature: "sig-withheld-01" },
            { type: "redacted_thinking", data: "opaque-blob-02" },
            { type: "thinking", thinking: "Actual visible reasoning block." },
            { type: "text", text: "Completed the audit." },
          ],
        },
      },
    ]);

    writeJsonl(subFile, [
      {
        type: "user",
        isSidechain: true,
        agentId: "workerA",
        timestamp: "2026-12-06T10:00:01.000Z",
        message: { role: "user", content: "Turn 1: check parser files." },
      },
      {
        type: "user",
        isSidechain: true,
        agentId: "workerA",
        timestamp: "2026-12-06T10:00:04.000Z",
        message: { role: "user", content: "Turn 2: follow up on line 42." },
      },
      {
        type: "user",
        isSidechain: true,
        agentId: "workerA",
        timestamp: "2026-12-06T10:00:06.000Z",
        message: { role: "user", content: "Turn 3: send final summary." },
      },
    ]);

    const sessions = await listSessions({ roots, provider: "claude" });
    expect(sessions.length).toBe(1);
    const detail = (await readSession(sessions[0]!.id, { roots }))!;

    // Slash command is formatted cleanly, local-command-stdout is system, and title uses real human prompt
    expect(detail.summary.title).toBe("Run the audit across modules.");
    const localOut = detail.items.find((i) => i.text === "Set model to Fable 5.2");
    expect(localOut).toBeDefined();
    expect(localOut!.origin).toBe("system");

    const humanPrompts = detail.items.filter(
      (i) => i.kind === "user" && i.origin === "human",
    );
    expect(humanPrompts.map((i) => i.text)).toEqual([
      "/model",
      "Run the audit across modules.",
    ]);

    // Teammate message is unwrapped and attributed as subagent (researcher)
    const teammate = detail.items.find((i) => i.text.includes("Found 2 broken assertions"));
    expect(teammate).toBeDefined();
    expect(teammate!.origin).toBe("subagent");
    expect(teammate!.subagentLabel).toBe("researcher");
    expect(teammate!.interAgent?.fromAgent).toBe("researcher");

    // Task notification is attributed as subagent
    const taskNotif = detail.items.find((i) => i.text.includes("Worker finished check"));
    expect(taskNotif).toBeDefined();
    expect(taskNotif!.origin).toBe("subagent");
    expect(taskNotif!.subagentLabel).toBe("task:bg-42");
    expect(taskNotif!.interAgent?.fromAgent).toBe("task:bg-42");

    // isMeta SubagentHandback with "do not show to human" is NEVER hidden and is attributed as subagent
    const handback = detail.items.find((i) => i.text.includes("SubagentHandback"));
    expect(handback).toBeDefined();
    expect(handback!.origin).toBe("subagent");
    expect(handback!.interAgent?.channel).toBe("subagent");

    // Compaction summary is system, NOT human
    const compaction = detail.items.find((i) =>
      i.text.includes("This session is being continued"),
    );
    expect(compaction).toBeDefined();
    expect(compaction!.origin).toBe("system");

    // Opaque thinking blocks are transparently surfaced, excluded from thinkingCount/thinkingChars
    const thinkingItems = detail.items.filter((i) => i.kind === "thinking");
    expect(thinkingItems.length).toBe(3);
    expect(thinkingItems.filter((i) => Boolean(i.opaqueReason)).length).toBe(2);
    expect(detail.summary.thinkingCount).toBe(1);
    expect(detail.summary.thinkingChars).toBe("Actual visible reasoning block.".length);

    // Every single turn inside the subagent (turns 1, 2, AND 3) is subagent-origin, never human
    expect(detail.subagents.length).toBe(1);
    const subDetail = (await readSession(detail.subagents[0]!.id, { roots }))!;
    const subUsers = subDetail.items.filter((i) => i.kind === "user");
    expect(subUsers.length).toBe(3);
    for (const u of subUsers) {
      expect(u.origin).toBe("subagent");
      expect(u.subagentLabel).toBe("agent-workerA");
      expect(u.interAgent?.channel).toBe("subagent");
    }
  });

  test("Codex: links forked subagents without overwriting L0 meta, surfaces encrypted reasoning and agent_message, and classifies codex_exec", async () => {
    const dayDir = path.join(roots.codexDir!, "2026", "12", "06");
    const parentFile = path.join(dayDir, "rollout-2026-12-06T10-00-00-parent-001.jsonl");
    const childFile = path.join(dayDir, "rollout-2026-12-06T10-00-10-child-002.jsonl");
    const execFile = path.join(dayDir, "rollout-2026-12-06T10-01-00-exec-003.jsonl");

    writeJsonl(parentFile, [
      {
        timestamp: "2026-12-06T10:00:00.000Z",
        ordinal: 0,
        type: "session_meta",
        payload: {
          id: "parent-001",
          cwd: "/Users/alice/projects/active/attrApp",
          source: "vscode",
          originator: "Codex Desktop",
        },
      },
      {
        timestamp: "2026-12-06T10:00:01.000Z",
        ordinal: 1,
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Audit all parallel agents." }],
        },
      },
      {
        timestamp: "2026-12-06T10:00:02.000Z",
        ordinal: 2,
        type: "event_msg",
        payload: {
          type: "item_completed",
          item: {
            type: "Reasoning",
            id: "rs-enc-1",
            summary_text: [],
            raw_content: [],
          },
        },
      },
      {
        timestamp: "2026-12-06T10:00:02.005Z",
        ordinal: 3,
        type: "response_item",
        payload: {
          type: "reasoning",
          id: "rs-enc-1",
          summary: [],
          encrypted_content: "gAAAAABencrypted_blob_here",
        },
      },
      {
        timestamp: "2026-12-06T10:00:03.000Z",
        ordinal: 4,
        type: "event_msg",
        payload: {
          type: "agent_reasoning",
          text: "Legacy agent_reasoning text is visible.",
        },
      },
    ]);

    // Forked Codex child: L0 is subagent meta, L1 is forked parent meta
    writeJsonl(childFile, [
      {
        timestamp: "2026-12-06T10:00:10.000Z",
        ordinal: 0,
        type: "session_meta",
        payload: {
          id: "child-002",
          forked_from_id: "parent-001",
          parent_thread_id: "parent-001",
          cwd: "/Users/alice/projects/active/attrApp",
          source: {
            subagent: {
              thread_spawn: {
                parent_thread_id: "parent-001",
                depth: 1,
                agent_path: "/root/desktop",
                agent_nickname: "Mendel",
              },
            },
          },
          agent_path: "/root/desktop",
          agent_nickname: "Mendel",
          subagent_history_start_ordinal: 10,
        },
      },
      {
        timestamp: "2026-12-06T10:00:00.000Z",
        ordinal: 1,
        type: "session_meta",
        payload: {
          id: "parent-001",
          cwd: "/Users/alice/projects/active/attrApp",
          source: "vscode",
          originator: "Codex Desktop",
        },
      },
      {
        timestamp: "2026-12-06T10:00:01.000Z",
        ordinal: 5,
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Audit all parallel agents." }],
        },
      },
      {
        timestamp: "2026-12-06T10:00:11.000Z",
        ordinal: 12,
        type: "response_item",
        payload: {
          type: "agent_message",
          author: "/root",
          recipient: "/root/desktop",
          content: [
            {
              type: "input_text",
              text: "Message Type: NEW_TASK\nTask name: /root/desktop\nSender: /root\nPayload:\n",
            },
            { type: "encrypted_content", encrypted_content: "gAAAAABpayload" },
          ],
        },
      },
      {
        timestamp: "2026-12-06T10:00:12.000Z",
        ordinal: 13,
        type: "event_msg",
        payload: {
          type: "user_message",
          message: "Follow-up task from coordinator to child.",
        },
      },
    ]);

    // Headless codex_exec session
    writeJsonl(execFile, [
      {
        timestamp: "2026-12-06T10:01:00.000Z",
        type: "session_meta",
        payload: {
          id: "exec-003",
          cwd: "/Users/alice/projects/active/attrApp",
          source: "exec",
          originator: "codex_exec",
        },
      },
      {
        timestamp: "2026-12-06T10:01:01.000Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Review architecture brief." }],
        },
      },
    ]);

    // Top-level hides child-002 because parent-001 exists
    const topLevel = await listSessions({ roots, provider: "codex" });
    expect(topLevel.length).toBe(2);
    const withSubs = await listSessions({
      roots,
      provider: "codex",
      includeSubagents: true,
    });
    expect(withSubs.length).toBe(3);

    const parentSummary = topLevel.find((s) => s.filePath.includes("parent-001"))!;
    expect(parentSummary.subagentCount).toBe(1);
    const parentDetail = (await readSession(parentSummary.id, { roots }))!;
    expect(parentDetail.subagents.length).toBe(1);
    expect(parentDetail.subagents[0]!.agentName).toBe("Mendel (desktop)");
    expect(parentDetail.subagents[0]!.parentSessionId).toBe(parentSummary.id);

    // Encrypted reasoning appears once (not duplicated with item_completed) + legacy agent_reasoning visible
    const thinking = parentDetail.items.filter((i) => i.kind === "thinking");
    expect(thinking.length).toBe(2);
    expect(thinking[0]!.opaqueReason).toContain("Encrypted reasoning block");
    expect(thinking[0]!.charCount).toBe(0);
    expect(thinking[1]!.text).toContain("Legacy agent_reasoning");
    expect(parentDetail.summary.thinkingCount).toBe(1);

    // Child preserves L0 meta, marks post-fork message as subagent, and shows encrypted payload notice
    const childDetail = (await readSession(parentDetail.subagents[0]!.id, { roots }))!;
    expect(childDetail.summary.agentName).toBe("Mendel (desktop)");
    expect(childDetail.summary.parentSessionId).toBe(parentSummary.id);

    const agentMsg = childDetail.items.find((i) => i.text.includes("Message Type: NEW_TASK"));
    expect(agentMsg).toBeDefined();
    expect(agentMsg!.origin).toBe("subagent");
    expect(agentMsg!.subagentLabel).toBe("Mendel (desktop)");
    expect(agentMsg!.interAgent?.fromAgent).toBe("/root");
    expect(agentMsg!.text).toContain("Encrypted inter-agent payload withheld");

    const postForkPrompt = childDetail.items.find((i) =>
      i.text.includes("Follow-up task from coordinator"),
    );
    expect(postForkPrompt).toBeDefined();
    expect(postForkPrompt!.origin).toBe("subagent");
    expect(postForkPrompt!.subagentLabel).toBe("Mendel (desktop)");

    // Headless codex_exec prompt is agent-origin, never human
    const execSummary = topLevel.find((s) => s.filePath.includes("exec-003"))!;
    const execDetail = (await readSession(execSummary.id, { roots }))!;
    const execPrompt = execDetail.items.find((i) => i.kind === "user")!;
    expect(execPrompt.origin).toBe("agent");
  });

  test("Antigravity: parses SYSTEM_MESSAGE inter-agent envelopes with UUID sender resolution, never labels subagent USER_REQUEST as human, and reads thought field", async () => {
    const coordId = "brain-coord-99";
    const workerId = "brain-worker-77";
    const coordDir = path.join(roots.agyDir!, coordId);
    const workerDir = path.join(roots.agyDir!, workerId);

    fs.mkdirSync(path.join(coordDir, ".system_generated", "swarm"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(coordDir, ".system_generated", "swarm", "members.json"),
      JSON.stringify({
        title: "Attribution Swarm",
        members: {
          reviewer: {
            conversation_id: workerId,
            state: "waiting",
          },
        },
      }),
      "utf8",
    );

    writeJsonl(
      path.join(coordDir, ".system_generated", "logs", "transcript_full.jsonl"),
      [
        {
          step_index: 0,
          type: "USER_INPUT",
          created_at: "2026-12-06T11:00:00Z",
          content: "<USER_REQUEST>Coordinate review across files.</USER_REQUEST>",
        },
        {
          step_index: 1,
          type: "SYSTEM_MESSAGE",
          created_at: "2026-12-06T11:00:05Z",
          content: `[Message] timestamp=2026-12-06T11:00:05Z sender=${workerId} priority=MESSAGE_PRIORITY_HIGH content=Worker finished audit. Do not show raw trace to human.`,
        },
        {
          step_index: 2,
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-06T11:00:07Z",
          model: "gemini-neon-test",
          thought: "Evaluating worker audit findings directly.",
          content: "Synthesizing results.",
        },
      ],
    );

    writeJsonl(
      path.join(workerDir, ".system_generated", "logs", "transcript_full.jsonl"),
      [
        {
          step_index: 0,
          type: "USER_INPUT",
          created_at: "2026-12-06T11:00:02Z",
          content:
            "<USER_REQUEST>Inspect parser files and report back.</USER_REQUEST>",
        },
        {
          step_index: 1,
          type: "USER_INPUT",
          created_at: "2026-12-06T11:00:04Z",
          content: "<USER_REQUEST>Second turn instruction to worker.</USER_REQUEST>",
        },
      ],
    );

    const agySessions = await listSessions({ roots, provider: "agy" });
    const coord = agySessions.find((s) => s.filePath.includes(coordId))!;
    const coordDetail = (await readSession(coord.id, { roots }))!;

    // Coordinator's SYSTEM_MESSAGE from worker UUID is surfaced & resolved to "reviewer" as subagent
    const sysInter = coordDetail.items.find((i) =>
      i.text.includes("Worker finished audit"),
    );
    expect(sysInter).toBeDefined();
    expect(sysInter!.origin).toBe("subagent");
    expect(sysInter!.subagentLabel).toBe("reviewer");
    expect(sysInter!.interAgent?.fromAgent).toBe("reviewer");

    // Alternative `thought` field on PLANNER_RESPONSE is captured
    const thinking = coordDetail.items.find((i) => i.kind === "thinking");
    expect(thinking?.text).toBe("Evaluating worker audit findings directly.");

    // Worker turns (even wrapped in <USER_REQUEST>) are NEVER labeled human
    expect(coordDetail.subagents.length).toBe(1);
    const workerDetail = (await readSession(coordDetail.subagents[0]!.id, { roots }))!;
    const workerPrompts = workerDetail.items.filter((i) => i.kind === "user");
    expect(workerPrompts.length).toBe(2);
    for (const wp of workerPrompts) {
      expect(wp.origin).toBe("subagent");
      expect(wp.subagentLabel).toBe("reviewer");
    }

    // Timeline preserves subagent-prompt kind + subagentLabel, opaqueReason, and never turns system prompts into human-prompt
    const claudeSess = (await listSessions({ roots, provider: "claude" }))[0]!;
    const claudeDetail = (await readSession(claudeSess.id, { roots }))!;
    const timeline = buildTimeline([claudeDetail, coordDetail]);
    const subagentTimelineEv = timeline.events.find((e) =>
      e.text.includes("Worker finished audit"),
    );
    expect(subagentTimelineEv).toBeDefined();
    expect(subagentTimelineEv!.kind).toBe("subagent-prompt");
    expect(subagentTimelineEv!.origin).toBe("subagent");
    expect(subagentTimelineEv!.subagentLabel).toBe("reviewer");
    const compactionEv = timeline.events.find((e) =>
      e.text.includes("This session is being continued"),
    );
    expect(compactionEv).toBeDefined();
    expect(compactionEv!.kind).not.toBe("human-prompt");
    expect(compactionEv!.origin).toBe("system");

    const opaqueEv = timeline.events.find((e) => Boolean(e.opaqueReason));
    expect(opaqueEv).toBeDefined();
    expect(opaqueEv!.charCount).toBe(0);

    const redactedTl = redactTimelineResponse(timeline, {
      enabled: true,
      customTerms: ["Anthropic"],
    });
    const redOpaque = redactedTl.events.find((e) => Boolean(e.opaqueReason))!;
    expect(redOpaque.opaqueReason).not.toContain("Anthropic");
    expect(redOpaque.charCount).toBe(0);

    const redactedDetail = redactSessionDetail(claudeDetail, {
      enabled: true,
      customTerms: ["Anthropic"],
    });
    expect(redactedDetail.summary.thinkingCount).toBe(1);
  });

  test("Teamup: discovers nested repo .teamup/runs up to depth 3", async () => {
    const nestedRunDir = path.join(
      roots.teamupDir!,
      "groupA",
      "nestedRepo",
      ".teamup",
      "runs",
      "20261206-120000-999-codex-nestedCheck",
    );
    fs.mkdirSync(nestedRunDir, { recursive: true });
    fs.writeFileSync(
      path.join(nestedRunDir, "result.json"),
      JSON.stringify({
        agent: "codex",
        state: "done",
        model: "gpt-6.2-astra",
        started: "2026-12-06T12:00:00Z",
        ended: "2026-12-06T12:00:30Z",
        verdict: "DONE",
      }),
      "utf8",
    );
    fs.writeFileSync(path.join(nestedRunDir, "prompt.md"), "Nested repo check", "utf8");

    const teamupSessions = await listSessions({ roots, provider: "teamup" });
    expect(teamupSessions.some((s) => s.title.includes("nestedCheck"))).toBe(true);
  });

  test("Antigravity regression: swarm_wait + /write-swift slash injection, unlinked invoke_subagent children, [board] preamble stripping, and real Darrell human prompts", async () => {
    const coordUuid = "aaaa1111-1111-4111-8111-111111111111";
    const unlinkedChildUuid = "bbbb2222-2222-4222-8222-222222222222";
    const swarmWorkerUuid = "cccc3333-3333-4333-8333-333333333333";

    // 1. Coordinator session reproducing exact d871f9c2 swarm_wait -> 05:36:04 /write-swift sequence
    //    plus real human prompts (/swarm ..., plain prompt, /darrell-target-dossier ...) and outer SYSTEM_MESSAGE preamble
    writeJsonl(
      path.join(
        roots.agyDir!,
        coordUuid,
        ".system_generated",
        "logs",
        "transcript_full.jsonl",
      ),
      [
        {
          step_index: 0,
          type: "USER_INPUT",
          created_at: "2026-11-30T12:25:00Z",
          content:
            "<USER_REQUEST>\n/swarm I need a swarm to ship the Swift refactor.\n</USER_REQUEST>",
        },
        {
          step_index: 1,
          type: "USER_INPUT",
          created_at: "2026-11-30T12:28:00Z",
          content:
            "<USER_REQUEST>\nUpdate the toolbar badge and check the dark mode border.\n</USER_REQUEST>",
        },
        {
          step_index: 2,
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-30T12:32:02Z",
          model: "gemini-neon-test",
          tool_calls: [
            {
              name: "swarm",
              args: { action: "add", name: "swift-worker", brief: "Audit Swift code" },
            },
          ],
        },
        {
          step_index: 3,
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-30T12:33:17Z",
          model: "gemini-neon-test",
          tool_calls: [
            {
              name: "swarm_wait",
              args: { since: 37, mentions_only: true },
            },
          ],
        },
        {
          step_index: 4,
          type: "GENERIC",
          created_at: "2026-11-30T12:33:24Z",
          content:
            "Waiting for a message that calls on you by name, or on @all posted after #37.",
        },
        {
          step_index: 5,
          type: "USER_INPUT",
          created_at: "2026-11-30T12:36:04Z",
          content:
            "<USER_REQUEST>\n/write-swift\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-11-30T05:36:04-07:00.\n\nThe user has mentioned some items in the form @[ITEM].\n/write-swift is a [Slash Command]:\n<SKILL>The user has explicitly invoked the (write-swift) skill.</SKILL>\n</ADDITIONAL_METADATA>",
        },
        {
          step_index: 6,
          type: "SYSTEM_MESSAGE",
          created_at: "2026-11-30T12:36:10Z",
          content:
            "The following is a <SYSTEM_MESSAGE> not actually sent by the user, which contains important context:\n<SYSTEM_MESSAGE>\n[board] #38 @coordinator [done] swift-worker finished audit.\n</SYSTEM_MESSAGE>",
        },
        {
          step_index: 7,
          type: "USER_INPUT",
          created_at: "2026-11-30T12:37:00Z",
          content:
            "<USER_REQUEST>\n/darrell-target-dossier check this investor profile.\n</USER_REQUEST>",
        },
      ],
    );

    // 2. Unlinked invoke_subagent child brain (NOT in members.json, parent never printed conversationId)
    //    Opens with SYSTEM_MESSAGE sender=<coordUuid> before any USER_INPUT
    writeJsonl(
      path.join(
        roots.agyDir!,
        unlinkedChildUuid,
        ".system_generated",
        "logs",
        "transcript_full.jsonl",
      ),
      [
        {
          step_index: 0,
          type: "SYSTEM_MESSAGE",
          created_at: "2026-11-30T12:32:10Z",
          content: `The following is a <SYSTEM_MESSAGE> not actually sent by the user:\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-30T12:32:10Z sender=${coordUuid} priority=MESSAGE_PRIORITY_HIGH content=Inspect Package.swift and report compiler flags.\n</SYSTEM_MESSAGE>`,
        },
        {
          step_index: 1,
          type: "USER_INPUT",
          created_at: "2026-11-30T12:32:20Z",
          content:
            "<USER_REQUEST>\n/write-swift\n</USER_REQUEST>\n<ADDITIONAL_METADATA>/write-swift is a [Slash Command]:</ADDITIONAL_METADATA>",
        },
      ],
    );

    // 3. Standalone swarm worker transcript with <swarm_worker> / assignment header (even without members.json)
    writeJsonl(
      path.join(
        roots.agyDir!,
        swarmWorkerUuid,
        ".system_generated",
        "logs",
        "transcript_full.jsonl",
      ),
      [
        {
          step_index: 0,
          type: "SYSTEM_MESSAGE",
          created_at: "2026-11-30T12:32:05Z",
          content: `The following is a <SYSTEM_MESSAGE> not actually sent by the user:\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-30T12:32:05Z sender=${coordUuid} priority=MESSAGE_PRIORITY_HIGH content=You have just started. Your assignment (recorded on the board as #2 for @swift-worker): Audit Swift code.\n</SYSTEM_MESSAGE>`,
        },
        {
          step_index: 1,
          type: "USER_INPUT",
          created_at: "2026-11-30T12:33:00Z",
          content: "<USER_REQUEST>\n/write-swift\n</USER_REQUEST>",
        },
      ],
    );

    // Top-level listSessions hides both unlinked child brains (auto-detected via header sender=<coordUuid>)
    const topLevel = await listSessions({ roots, provider: "agy" });
    expect(topLevel.some((s) => s.filePath.includes(coordUuid))).toBe(true);
    expect(topLevel.some((s) => s.filePath.includes(unlinkedChildUuid))).toBe(false);
    expect(topLevel.some((s) => s.filePath.includes(swarmWorkerUuid))).toBe(false);

    const coordSess = topLevel.find((s) => s.filePath.includes(coordUuid))!;
    const coordDetail = (await readSession(coordSess.id, { roots }))!;

    // Coordinator attaches both header-detected child brains under subagents
    expect(coordDetail.subagents.length).toBe(2);

    // Exact 05:36:04 /write-swift turn after swarm_wait MUST be subagent (NEVER human!)
    const slashTurn = coordDetail.items.find((i) => i.text === "/write-swift");
    expect(slashTurn).toBeDefined();
    expect(slashTurn!.origin).toBe("subagent");
    expect(slashTurn!.origin).not.toBe("human");
    expect(slashTurn!.subagentLabel).toBe("swarm");

    // [board] SYSTEM_MESSAGE strips Antigravity's outer preamble and classifies as subagent (NEVER human)
    const boardMsg = coordDetail.items.find((i) => i.text.includes("[board] #38"));
    expect(boardMsg).toBeDefined();
    expect(boardMsg!.text.startsWith("[board] #38")).toBe(true);
    expect(boardMsg!.text).not.toContain("not actually sent by the user");
    expect(boardMsg!.origin).toBe("subagent");

    // Real Darrell prompts in coordinator session remain accurately attributed as human ("YOU")
    const realHumanPrompts = coordDetail.items.filter(
      (i) => i.kind === "user" && i.origin === "human",
    );
    expect(realHumanPrompts.map((i) => i.text)).toEqual([
      "/swarm I need a swarm to ship the Swift refactor.",
      "Update the toolbar badge and check the dark mode border.",
      "/darrell-target-dossier check this investor profile.",
    ]);

    // Unlinked invoke_subagent child has ZERO human prompts and strips outer preamble cleanly
    const unlinkedSub = coordDetail.subagents.find((s) =>
      s.filePath.includes(unlinkedChildUuid),
    )!;
    const unlinkedDetail = (await readSession(unlinkedSub.id, { roots }))!;
    expect(
      unlinkedDetail.items.filter((i) => i.origin === "human"),
    ).toHaveLength(0);
    const unlinkedMsg = unlinkedDetail.items.find((i) =>
      i.text.includes("Inspect Package.swift"),
    );
    expect(unlinkedMsg).toBeDefined();
    expect(unlinkedMsg!.text).not.toContain("not actually sent by the user");
    expect(unlinkedMsg!.origin).toBe("subagent");
    const unlinkedSlash = unlinkedDetail.items.find((i) => i.text === "/write-swift");
    expect(unlinkedSlash).toBeDefined();
    expect(unlinkedSlash!.origin).toBe("subagent");

    // Swarm worker preserves role label ("swift-worker") and has ZERO human prompts
    const workerSub = coordDetail.subagents.find((s) =>
      s.filePath.includes(swarmWorkerUuid),
    )!;
    const workerDetail = (await readSession(workerSub.id, { roots }))!;
    expect(
      workerDetail.items.filter((i) => i.origin === "human"),
    ).toHaveLength(0);
    const workerSlash = workerDetail.items.find((i) => i.text === "/write-swift");
    expect(workerSlash).toBeDefined();
    expect(workerSlash!.origin).toBe("subagent");
    expect(workerSlash!.subagentLabel).toBe("swift-worker");
  });
});
