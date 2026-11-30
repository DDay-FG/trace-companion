import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Provider } from "../../src/shared/types.ts";
import {
  findCompareGroup,
  listSessions,
  readIncremental,
  readSession,
  resolveSessionFilePath,
  type ParserRoots,
} from "../../src/parsers/index.ts";

let tmpRoot = "";
let roots: ParserRoots = {};
let outsideFile = "";

function writeJsonl(filePath: string, lines: unknown[]): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const body = lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
  fs.writeFileSync(filePath, body, "utf8");
}

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "trace-companion-parsers-"));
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

  outsideFile = path.join(tmpRoot, "outside-secret.jsonl");
  fs.writeFileSync(outsideFile, '{"type":"user","content":"secret"}\n', "utf8");

  // 1. Claude fixture (parent + 2 subagents + huge >16KB tool output)
  const hugeOutput = Array.from({ length: 600 }, (_, i) => `line-${i}: ${"x".repeat(40)}`).join("\n");
  const claudeSession = path.join(
    roots.claudeDir!,
    "-Users-alice-projects-active-demoApp",
    "sess-1111.jsonl",
  );
  writeJsonl(claudeSession, [
    { type: "custom-title", customTitle: "Audit streaming parser" },
    {
      type: "user",
      timestamp: "2026-11-30T01:00:00.000Z",
      message: { role: "user", content: "Check the parser implementation." },
    },
    {
      type: "assistant",
      timestamp: "2026-11-30T01:00:02.000Z",
      message: {
        model: "claude-sonnet-test",
        role: "assistant",
        content: [
          {
            type: "thinking",
            thinking:
              "I am unsure about edge cases, so I will work around the lock file and skip the slow check.",
          },
          {
            type: "tool_use",
            id: "toolu_01",
            name: "Bash",
            input: { command: "bun test tests/parsers --bail" },
          },
        ],
      },
    },
    {
      type: "user",
      timestamp: "2026-11-30T01:00:04.500Z",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_01",
            content: hugeOutput,
            is_error: false,
          },
        ],
      },
    },
    {
      type: "assistant",
      timestamp: "2026-11-30T01:00:05.000Z",
      message: {
        model: "claude-sonnet-test",
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "toolu_02",
            name: "Read",
            input: { file_path: "/Users/alice/projects/active/demoApp/src/app.ts" },
          },
        ],
      },
    },
    {
      type: "user",
      timestamp: "2026-11-30T01:00:06.000Z",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_02",
            content: "ENOENT: file not found",
            is_error: true,
          },
        ],
      },
    },
    {
      type: "assistant",
      timestamp: "2026-11-30T01:00:07.000Z",
      message: {
        model: "claude-sonnet-test",
        role: "assistant",
        content: [
          {
            type: "text",
            text: "Done checking. Note that I did not run the integration suite.",
          },
        ],
      },
    },
  ]);

  writeJsonl(
    path.join(
      roots.claudeDir!,
      "-Users-alice-projects-active-demoApp",
      "sess-1111",
      "subagents",
      "agent-sub1.jsonl",
    ),
    [
      {
        type: "assistant",
        timestamp: "2026-11-30T01:00:03.000Z",
        message: {
          model: "claude-sonnet-test",
          content: [{ type: "thinking", thinking: "Subagent checking probably safe path." }],
        },
      },
    ],
  );
  writeJsonl(
    path.join(
      roots.claudeDir!,
      "-Users-alice-projects-active-demoApp",
      "sess-1111",
      "subagents",
      "agent-sub2.jsonl",
    ),
    [
      {
        type: "assistant",
        timestamp: "2026-11-30T01:00:04.000Z",
        message: {
          model: "claude-sonnet-test",
          content: [{ type: "text", text: "Subagent 2 done." }],
        },
      },
    ],
  );

  // 2. Codex fixture
  const codexFile = path.join(
    roots.codexDir!,
    "2026",
    "11",
    "30",
    "rollout-2026-11-30T01-10-00-aaaa.jsonl",
  );
  writeJsonl(codexFile, [
    {
      timestamp: "2026-11-30T01:10:00.000Z",
      type: "session_meta",
      payload: {
        id: "aaaa",
        cwd: "/Users/alice/projects/active/demoApp",
        timestamp: "2026-11-30T01:10:00.000Z",
      },
    },
    {
      timestamp: "2026-11-30T01:10:01.000Z",
      type: "turn_context",
      payload: { model: "gpt-codex-test", cwd: "/Users/alice/projects/active/demoApp" },
    },
    {
      timestamp: "2026-11-30T01:10:01.200Z",
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "# AGENTS.md boilerplate" }],
        internal_chat_message_metadata_passthrough: {
          content_item_kinds: ["agents_md.instructions"],
        },
      },
    },
    {
      timestamp: "2026-11-30T01:10:02.000Z",
      type: "event_msg",
      payload: {
        type: "item_completed",
        turn_id: "turn-1",
        item: {
          type: "UserMessage",
          content: [{ type: "text", text: "Compare latency across modules" }],
        },
      },
    },
    {
      timestamp: "2026-11-30T01:10:03.000Z",
      type: "response_item",
      payload: {
        type: "reasoning",
        id: "rs-1",
        summary: [{ type: "summary_text", text: "Using lower effort to save usage." }],
        content: "Also unclear whether cache warms first.",
      },
    },
    {
      timestamp: "2026-11-30T01:10:04.000Z",
      type: "response_item",
      payload: {
        type: "custom_tool_call",
        call_id: "call_exec_1",
        name: "exec",
        input: "ls -la src/",
      },
    },
    {
      timestamp: "2026-11-30T01:10:05.000Z",
      type: "response_item",
      payload: {
        type: "custom_tool_call_output",
        call_id: "call_exec_1",
        output: [{ type: "input_text", text: "Exit code: 1\nPermission denied" }],
      },
    },
    {
      timestamp: "2026-11-30T01:10:06.000Z",
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "Measured latency and found one failure." }],
      },
    },
  ]);

  // 3. AGY fixtures (full + compact fallback)
  const agyFull = path.join(
    roots.agyDir!,
    "brain-full-1",
    ".system_generated",
    "logs",
    "transcript_full.jsonl",
  );
  writeJsonl(agyFull, [
    {
      step_index: 0,
      type: "USER_INPUT",
      created_at: "2026-11-30T01:20:00Z",
      content:
        "<SYSTEM_MESSAGE>ignored</SYSTEM_MESSAGE><USER_REQUEST>Review /projects/active/demoApp architecture</USER_REQUEST>",
    },
    {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      created_at: "2026-11-30T01:20:05Z",
      model: "gemini-neon-test",
      thinking: "Adding a short arrival card keeps the user company while waiting.",
      tool_calls: [
        { name: "read_file", args: { Path: "/Users/alice/projects/active/demoApp/README.md" } },
        { name: "run_command", args: { CommandLine: "bun test" } },
      ],
    },
    {
      step_index: 2,
      type: "GENERIC",
      status: "DONE",
      created_at: "2026-11-30T01:20:06Z",
      content: "# Demo App\nLine 2\nLine 3",
    },
    {
      step_index: 3,
      type: "GENERIC",
      status: "ERROR",
      error: "Command exited with 1",
      created_at: "2026-11-30T01:20:08Z",
      content: "Test failed",
    },
    {
      step_index: 4,
      type: "PLANNER_RESPONSE",
      created_at: "2026-11-30T01:20:10Z",
      model: "gemini-neon-test",
      content: "Architecture review complete.",
    },
  ]);

  const agyFallback = path.join(
    roots.agyDir!,
    "brain-compact-2",
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
  writeJsonl(agyFallback, [
    {
      step_index: 0,
      type: "USER_INPUT",
      created_at: "2026-11-30T01:15:00Z",
      content: "Fallback compact transcript check",
    },
    {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      created_at: "2026-11-30T01:15:02Z",
      model: "gemini-compact-test",
      thinking: "This fallback is unverified.",
      content: "Fallback works.",
    },
  ]);

  // 4. Grok fixture (chat_history + events enrichment)
  const grokSessDir = path.join(
    roots.grokDir!,
    "%2FUsers%2Falice%2Fprojects%2Factive%2FdemoApp",
    "grok-sess-1",
  );
  writeJsonl(path.join(grokSessDir, "chat_history.jsonl"), [
    { type: "system", content: "Huge system prompt" },
    {
      type: "user",
      content: [{ type: "text", text: "<user_info>\nOS Version: macos\n</user_info>" }],
    },
    {
      type: "user",
      synthetic_reason: "system_reminder",
      content: [{ type: "text", text: "<system-reminder>skills</system-reminder>" }],
    },
    {
      type: "user",
      content: [{ type: "text", text: "<user_query>\nInspect Grok logs\n</user_query>" }],
    },
    {
      type: "reasoning",
      id: "gr-1",
      summary: [{ type: "summary_text", text: "Probably need to design around rate limit." }],
    },
    {
      type: "assistant",
      model_id: "grok-test-4",
      content: "Checking file now.",
      tool_calls: [
        {
          id: "call_g1",
          name: "read_file",
          arguments: JSON.stringify({ path: "/tmp/example.ts" }),
        },
      ],
    },
    {
      type: "tool_result",
      tool_call_id: "call_g1",
      content: "export const ok = true;\n",
    },
  ]);
  writeJsonl(path.join(grokSessDir, "events.jsonl"), [
    { ts: "2026-11-30T01:25:00.000Z", type: "turn_started", model_id: "grok-test-4" },
    {
      ts: "2026-11-30T01:25:02.000Z",
      type: "tool_completed",
      tool_call_id: "call_g1",
      tool_name: "read_file",
      duration_ms: 42,
      outcome: "success",
    },
  ]);

  // 5. teamup fixtures (2 sibling runs within 15 min + 1 older run outside 15 min)
  const makeTeamupRun = (
    repo: string,
    runDirName: string,
    agent: string,
    model: string,
    started: string,
    thinking?: string,
  ) => {
    const dir = path.join(roots.teamupDir!, repo, ".teamup", "runs", runDirName);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "result.json"),
      JSON.stringify({
        agent,
        state: "done",
        model,
        started,
        ended: started,
        verdict: "DONE",
        verdict_text: `${agent} finished review`,
      }),
      "utf8",
    );
    fs.writeFileSync(path.join(dir, "prompt.md"), `Review brief for ${agent}`, "utf8");
    fs.writeFileSync(path.join(dir, "reply.md"), `Final reply from ${agent}`, "utf8");
    if (thinking) {
      writeJsonl(path.join(dir, "events.jsonl"), [
        {
          type: "item.completed",
          item: { id: "r1", type: "reasoning", text: thinking },
        },
        {
          type: "item.completed",
          item: {
            id: "c1",
            type: "command_execution",
            command: "git status -s",
            aggregated_output: "M src/index.ts\n",
            exit_code: 0,
            status: "completed",
          },
        },
      ]);
    }
  };

  makeTeamupRun(
    "demoApp",
    "20261130-013000-1001-codex-reviewA",
    "codex",
    "gpt-codex-test",
    "2026-11-30T01:30:00Z",
    "This check is still to confirm and unverified.",
  );
  makeTeamupRun(
    "demoApp",
    "20261130-013600-1002-claude-reviewB",
    "claude",
    "claude-sonnet-test",
    "2026-11-30T01:36:00Z",
  );
  makeTeamupRun(
    "demoApp",
    "20261130-021000-1003-agy-reviewLate",
    "agy",
    "gemini-neon-test",
    "2026-11-30T02:10:00Z",
  );
});

afterAll(() => {
  if (tmpRoot && fs.existsSync(tmpRoot)) {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

describe("Provider parsers, incremental tailing, compare groups, and path security", () => {
  test("discovers all five providers and parses Claude + subagents + 16KB tool cap", async () => {
    const all = await listSessions({ roots });
    const providers = new Set(all.map((s) => s.provider));
    expect(providers).toEqual(
      new Set<Provider>(["claude", "codex", "agy", "grok", "teamup"]),
    );

    const claude = all.find((s) => s.provider === "claude")!;
    expect(claude.title).toBe("Audit streaming parser");
    expect(claude.project).toBe("demoApp");
    expect(claude.cwd).toBe("/Users/alice/projects/active/demoApp");
    expect(claude.subagentCount).toBe(2);
    expect(claude.thinkingCount).toBe(1);
    expect(claude.toolCount).toBe(2);
    expect(claude.signalCount).toBe(3); // unsure, work around, skip

    const detail = (await readSession(claude.id, { roots }))!;
    expect(detail.subagents.length).toBe(2);
    expect(detail.subagents[0]!.parentSessionId).toBe(claude.id);

    // Signals ONLY attached to thinking items, NOT assistant text ("did not run" in assistant must not trigger)
    const assistantItems = detail.items.filter((i) => i.kind === "assistant");
    expect(assistantItems.length).toBe(1);
    expect(assistantItems[0]!.signals).toBeUndefined();

    // Tool 1 output capped at <= 16KB with accurate line count
    const tool1 = detail.items.find((i) => i.id === "tool:toolu_01")!.tool!;
    expect(tool1.name).toBe("Bash");
    expect(tool1.summary).toBe("bun test tests/parsers --bail");
    expect(tool1.outputLines).toBe(600);
    expect(Buffer.byteLength(tool1.outputPreview, "utf8")).toBeLessThanOrEqual(16 * 1024);
    expect(tool1.outputPreview).toContain("[truncated]");
    expect(tool1.isError).toBe(false);
    expect(tool1.durationMs).toBe(2500);

    // Tool 2 paired with isError=true
    const tool2 = detail.items.find((i) => i.id === "tool:toolu_02")!.tool!;
    expect(tool2.summary).toBe("app.ts");
    expect(tool2.isError).toBe(true);

    // Reading subagent directly resolves parentSessionId
    const subDetail = (await readSession(detail.subagents[0]!.id, { roots }))!;
    expect(subDetail.summary.parentSessionId).toBe(claude.id);
  });

  test("parses Codex reasoning, tool pairing, and skips AGENTS.md boilerplate", async () => {
    const codexList = await listSessions({ roots, provider: "codex" });
    expect(codexList.length).toBe(1);
    const detail = (await readSession(codexList[0]!.id, { roots }))!;
    expect(detail.summary.model).toBe("gpt-codex-test");
    expect(detail.summary.cwd).toBe("/Users/alice/projects/active/demoApp");
    expect(detail.summary.title).toBe("Compare latency across modules");

    const users = detail.items.filter((i) => i.kind === "user");
    expect(users.length).toBe(1);
    expect(users[0]!.text).toBe("Compare latency across modules");

    const thinking = detail.items.filter((i) => i.kind === "thinking");
    expect(thinking.length).toBe(1);
    expect(thinking[0]!.text).toContain("lower effort");
    expect(thinking[0]!.text).toContain("unclear whether");
    expect(thinking[0]!.signals?.map((s) => s.kind)).toEqual([
      "effort-drop",
      "effort-drop",
      "assumption",
    ]);

    const tool = detail.items.find((i) => i.kind === "tool")!.tool!;
    expect(tool.name).toBe("exec");
    expect(tool.isError).toBe(true);
    expect(tool.outputLines).toBe(2);
  });

  test("parses AGY transcript_full.jsonl and falls back to transcript.jsonl", async () => {
    const agyList = await listSessions({ roots, provider: "agy" });
    expect(agyList.length).toBe(2);

    const fullSummary = agyList.find((s) => s.filePath.includes("brain-full-1"))!;
    expect(fullSummary.project).toBe("demoApp");
    expect(fullSummary.cwd).toBe("/Users/alice/projects/active/demoApp");
    expect(fullSummary.title).toContain("Review /projects/active/demoApp architecture");

    const fullDetail = (await readSession(fullSummary.id, { roots }))!;
    const thinking = fullDetail.items.find((i) => i.kind === "thinking")!;
    expect(thinking.signals?.map((s) => s.kind)).toEqual(["tempo-bias", "tempo-bias"]);

    const tools = fullDetail.items.filter((i) => i.kind === "tool");
    expect(tools.length).toBe(2);
    expect(tools[0]!.tool!.summary).toBe("README.md");
    expect(tools[0]!.tool!.outputLines).toBe(3);
    expect(tools[0]!.tool!.isError).toBe(false);
    expect(tools[1]!.tool!.isError).toBe(true);
    expect(tools[1]!.tool!.outputPreview).toContain("Command exited with 1");

    const fallbackSummary = agyList.find((s) => s.filePath.includes("brain-compact-2"))!;
    expect(fallbackSummary.filePath.endsWith("transcript.jsonl")).toBe(true);
    expect(fallbackSummary.signalCount).toBe(1);
  });

  test("parses Grok chat_history with events.jsonl enrichment and unwraps user_query", async () => {
    const grokList = await listSessions({ roots, provider: "grok" });
    expect(grokList.length).toBe(1);
    const detail = (await readSession(grokList[0]!.id, { roots }))!;

    expect(detail.summary.project).toBe("demoApp");
    expect(detail.summary.cwd).toBe("/Users/alice/projects/active/demoApp");
    expect(detail.summary.title).toBe("Inspect Grok logs");
    expect(detail.summary.model).toBe("grok-test-4");

    const users = detail.items.filter((i) => i.kind === "user");
    expect(users.length).toBe(1);
    expect(users[0]!.text).toBe("Inspect Grok logs");

    const thinking = detail.items.filter((i) => i.kind === "thinking");
    expect(thinking.length).toBe(1);
    expect(thinking[0]!.signals?.map((s) => s.kind)).toEqual([
      "assumption",
      "workaround",
    ]);

    const tool = detail.items.find((i) => i.kind === "tool")!.tool!;
    expect(tool.durationMs).toBe(42);
    expect(tool.outputPreview).toContain("export const ok = true;");
  });

  test("parses teamup runs and links sibling runs within 15 minutes in the same repo", async () => {
    const tuList = await listSessions({ roots, provider: "teamup" });
    expect(tuList.length).toBe(3);

    const runA = tuList.find((s) => s.title.includes("reviewA"))!;
    const detailA = (await readSession(runA.id, { roots }))!;
    expect(detailA.summary.cwd).toBe(path.join(roots.teamupDir!, "demoApp"));
    expect(detailA.summary.thinkingCount).toBe(1);
    expect(detailA.summary.toolCount).toBe(1);
    expect(detailA.summary.signalCount).toBe(2);
    expect(detailA.linkedRuns.length).toBe(1);
    expect(detailA.linkedRuns[0]!.title).toContain("reviewB");

    // Late run (40 minutes later) is NOT linked
    const runLate = tuList.find((s) => s.title.includes("reviewLate"))!;
    const detailLate = (await readSession(runLate.id, { roots }))!;
    expect(detailLate.linkedRuns.length).toBe(0);

    // findCompareGroup returns target + linked sibling + cross-lab distinct provider
    const group = await findCompareGroup(runA.id, { roots, limit: 3 });
    expect(group.length).toBe(3);
    expect(group[0]!.id).toBe(runA.id);
    expect(group[1]!.title).toContain("reviewB");

    // Default compare group (no id) picks 3 distinct labs (claude, codex, agy)
    const defaultGroup = await findCompareGroup(undefined, { roots, limit: 3 });
    expect(defaultGroup.map((s) => s.provider)).toEqual(["claude", "codex", "agy"]);
  });

  test("supports incremental tailing for new thinking blocks, partial writes, and late tool results with redaction", async () => {
    const liveFile = path.join(
      roots.claudeDir!,
      "-Users-alice-projects-active-liveRepo",
      "live-sess.jsonl",
    );
    writeJsonl(liveFile, [
      {
        type: "assistant",
        timestamp: "2026-11-30T02:00:00.000Z",
        message: {
          model: "claude-live",
          content: [
            {
              type: "tool_use",
              id: "toolu_live_1",
              name: "Bash",
              input: { command: "echo hi" },
            },
          ],
        },
      },
    ]);

    const sessions = await listSessions({ roots, provider: "claude", q: "liveRepo" });
    const live = sessions.find((s) => s.filePath.includes("live-sess.jsonl"))!;
    const initial = (await readSession(live.id, { roots }))!;
    expect(initial.items.length).toBe(1);
    expect(initial.items[0]!.tool!.outputLines).toBe(0);

    // Append partial incomplete JSON line (mid-write) -> must not break or advance past newline
    fs.appendFileSync(liveFile, '{"type":"assistant","message":{"content":[{"type":"thin', "utf8");
    const partialRes = (await readIncremental(live.id, initial.byteOffset, { roots }))!;
    expect(partialRes.items.length).toBe(0);
    expect(partialRes.byteOffset).toBe(initial.byteOffset);

    // Finish the line AND append a tool_result pairing back to toolu_live_1
    fs.appendFileSync(
      liveFile,
      'king","thinking":"Checking /Users/alice on 100.64.9.9, probably safe"}]}}\n' +
        JSON.stringify({
          type: "user",
          timestamp: "2026-11-30T02:00:02.000Z",
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "toolu_live_1",
                content: "hi from dev-box-01\nsecond line",
                is_error: false,
              },
            ],
          },
        }) +
        "\n",
      "utf8",
    );

    const inc = (await readIncremental(live.id, partialRes.byteOffset, {
      roots,
      redact: { enabled: true, customTerms: ["dev-box-01"] },
    }))!;
    expect(inc.byteOffset).toBeGreaterThan(partialRes.byteOffset);
    expect(inc.items.length).toBe(2);

    const newThinking = inc.items.find((i) => i.kind === "thinking")!;
    expect(newThinking.text).not.toContain("/Users/alice");
    expect(newThinking.text).not.toContain("100.64.");
    expect(newThinking.text).toContain("~");
    expect(newThinking.text).toContain("[tailnet-ip]");
    expect(newThinking.signals?.length).toBe(1);

    const updatedTool = inc.items.find((i) => i.id === "tool:toolu_live_1")!;
    expect(updatedTool.tool!.outputLines).toBe(2);
    expect(updatedTool.tool!.outputPreview).toContain("[redacted]");
    expect(updatedTool.tool!.outputPreview).not.toContain("dev-box-01");

    // Subsequent poll with no new bytes returns empty items
    const idle = (await readIncremental(live.id, inc.byteOffset, { roots }))!;
    expect(idle.items.length).toBe(0);
    expect(idle.byteOffset).toBe(inc.byteOffset);
  });

  test("rejects path traversal, invalid IDs, and symlinks escaping allowed roots", async () => {
    const symlinkPath = path.join(
      roots.claudeDir!,
      "-Users-alice-projects-active-demoApp",
      "escape-link.jsonl",
    );
    fs.symlinkSync(outsideFile, symlinkPath);

    const maliciousIds = [
      "",
      "../../etc/passwd",
      "not!valid!base64",
      Buffer.from("claude\n../../outside-secret.jsonl").toString("base64url"),
      Buffer.from("claude\n/etc/passwd").toString("base64url"),
      Buffer.from("claude\n-Users-alice-projects-active-demoApp/../../outside-secret.jsonl").toString("base64url"),
      Buffer.from("unknown\nfile.jsonl").toString("base64url"),
      Buffer.from("claude\nfile\0.jsonl").toString("base64url"),
      Buffer.from("claude\n-Users-alice-projects-active-demoApp/escape-link.jsonl").toString("base64url"),
    ];

    for (const badId of maliciousIds) {
      expect(resolveSessionFilePath(badId, roots)).toBeNull();
      expect(await readSession(badId, { roots })).toBeNull();
      expect(await readIncremental(badId, 0, { roots })).toBeNull();
    }
  });

  test("supports incremental tailing for Codex, AGY, Grok, and teamup, plus redacted list search", async () => {
    // 1. Codex incremental append
    const codexList = await listSessions({ roots, provider: "codex" });
    const codexId = codexList[0]!.id;
    const codexInit = (await readSession(codexId, { roots }))!;
    const codexFile = resolveSessionFilePath(codexId, roots)!.filePath;
    fs.appendFileSync(
      codexFile,
      JSON.stringify({
        timestamp: "2026-11-30T01:12:00.000Z",
        type: "response_item",
        payload: {
          type: "reasoning",
          id: "rs-2",
          summary: [{ type: "summary_text", text: "New streamed thought, probably ready." }],
        },
      }) + "\n",
      "utf8",
    );
    const codexDelta = (await readIncremental(codexId, codexInit.byteOffset, { roots }))!;
    expect(codexDelta.items.length).toBe(1);
    expect(codexDelta.items[0]!.kind).toBe("thinking");
    expect(codexDelta.items[0]!.signals?.length).toBe(1);

    // 2. AGY incremental append
    const agyList = await listSessions({ roots, provider: "agy" });
    const agyFull = agyList.find((s) => s.filePath.includes("brain-full-1"))!;
    const agyInit = (await readSession(agyFull.id, { roots }))!;
    const agyFile = resolveSessionFilePath(agyFull.id, roots)!.filePath;
    fs.appendFileSync(
      agyFile,
      JSON.stringify({
        step_index: 5,
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-30T01:21:00Z",
        model: "gemini-neon-test",
        thinking: "Appended AGY thought to work around latency.",
      }) + "\n",
      "utf8",
    );
    const agyDelta = (await readIncremental(agyFull.id, agyInit.byteOffset, { roots }))!;
    expect(agyDelta.items.length).toBe(1);
    expect(agyDelta.items[0]!.kind).toBe("thinking");
    expect(agyDelta.items[0]!.signals?.[0]?.kind).toBe("workaround");

    // 3. Grok incremental append
    const grokList = await listSessions({ roots, provider: "grok" });
    const grokId = grokList[0]!.id;
    const grokInit = (await readSession(grokId, { roots }))!;
    const grokFile = resolveSessionFilePath(grokId, roots)!.filePath;
    fs.appendFileSync(
      grokFile,
      JSON.stringify({
        type: "reasoning",
        id: "gr-2",
        summary: [{ type: "summary_text", text: "Streamed Grok thought is unverified." }],
      }) + "\n",
      "utf8",
    );
    const grokDelta = (await readIncremental(grokId, grokInit.byteOffset, { roots }))!;
    expect(grokDelta.items.length).toBe(1);
    expect(grokDelta.items[0]!.kind).toBe("thinking");

    // 4. teamup incremental append
    const tuList = await listSessions({ roots, provider: "teamup" });
    const runB = tuList.find((s) => s.title.includes("reviewB"))!;
    const tuInit = (await readSession(runB.id, { roots }))!;
    const tuDir = path.dirname(resolveSessionFilePath(runB.id, roots)!.filePath);
    fs.writeFileSync(
      path.join(tuDir, "events.jsonl"),
      JSON.stringify({
        type: "item.completed",
        item: { id: "r-new", type: "reasoning", text: "Appended teamup thinking." },
      }) + "\n",
      "utf8",
    );
    const tuDelta = (await readIncremental(runB.id, tuInit.byteOffset, { roots }))!;
    expect(tuDelta.items.some((i) => i.kind === "thinking")).toBe(true);

    // 5. Redacted list search cannot probe masked custom terms
    const hidden = await listSessions({
      roots,
      q: "demoApp",
      redact: { enabled: true, customTerms: ["demoApp"] },
    });
    expect(hidden.length).toBe(0);
    const unredacted = await listSessions({ roots, q: "demoApp" });
    expect(unredacted.length).toBeGreaterThan(0);
  });

  test("strips <system-reminder> XML boilerplate from Claude user prompts (array and string content)", async () => {
    const reminderFile = path.join(
      roots.claudeDir!,
      "-Users-alice-projects-active-cleanRepo",
      "reminder-sess.jsonl",
    );
    writeJsonl(reminderFile, [
      {
        type: "user",
        timestamp: "2026-11-30T03:00:00.000Z",
        message: {
          role: "user",
          content: [
            {
              type: "text",
              text: "<system-reminder>\nThe user started this session without choosing a project folder.\n</system-reminder>",
            },
          ],
        },
      },
      {
        type: "user",
        timestamp: "2026-11-30T03:00:01.000Z",
        message: {
          role: "user",
          content:
            "<system-reminder>Only reminder in string form</system-reminder>",
        },
      },
      {
        type: "user",
        timestamp: "2026-11-30T03:00:02.000Z",
        message: {
          role: "user",
          content: [
            {
              type: "text",
              text: "<system-reminder>\nInjected reminder block\n</system-reminder>",
            },
            {
              type: "text",
              text: "Actual user prompt after reminder",
            },
          ],
        },
      },
      {
        type: "user",
        timestamp: "2026-11-30T03:00:03.000Z",
        message: {
          role: "user",
          content:
            "<system-reminder>Inline reminder</system-reminder>\nFollow-up string prompt",
        },
      },
    ]);

    const sessions = await listSessions({
      roots,
      provider: "claude",
      q: "cleanRepo",
    });
    const sess = sessions.find((s) =>
      s.filePath.includes("reminder-sess.jsonl"),
    )!;
    expect(sess.title).toBe("Actual user prompt after reminder");

    const detail = (await readSession(sess.id, { roots }))!;
    const userItems = detail.items.filter((i) => i.kind === "user");
    expect(userItems.length).toBe(2);
    expect(userItems[0]!.text).toBe("Actual user prompt after reminder");
    expect(userItems[1]!.text).toBe("Follow-up string prompt");
    for (const u of userItems) {
      expect(u.text).not.toContain("<system-reminder>");
      expect(u.text).not.toContain("</system-reminder>");
    }
  });
});
