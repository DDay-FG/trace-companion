// All session files in this test are constructed by hand. None come from a real session.
import { afterAll, afterEach, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  listSessions,
  readIncremental,
  readSession,
  type ParserRoots,
} from "../../src/parsers/index.ts";
import type { Provider, SessionDetail } from "../../src/shared/types.ts";

let tmpRoot = "";
let roots: Required<ParserRoots>;

function writeJsonl(filePath: string, records: unknown[]): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, records.map((r) => `${JSON.stringify(r)}\n`).join(""));
}

async function openSession(filePath: string, provider: Provider): Promise<SessionDetail> {
  const sessions = await listSessions({ roots, provider, includeSubagents: true });
  const summary = sessions.find((s) => s.filePath === filePath)!;
  return (await readSession(summary.id, { roots }))!;
}

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "trace-companion-correct-"));
  roots = {
    claudeDir: path.join(tmpRoot, "claude"),
    codexDir: path.join(tmpRoot, "codex"),
    agyDir: path.join(tmpRoot, "agy"),
    grokDir: path.join(tmpRoot, "grok"),
    teamupDir: path.join(tmpRoot, "teamup"),
  };
  for (const dir of Object.values(roots)) fs.mkdirSync(dir, { recursive: true });
});

afterEach(() => {
  setSystemTime();
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("Claude session titles", () => {
  test("a task notification does not replace the human request after a slash command", async () => {
    const file = path.join(roots.claudeDir, "-home-alice-projects-demo", "title-1.jsonl");
    const user = (second: number, content: string) => ({
      type: "user",
      timestamp: `2026-12-06T09:00:0${second}.000Z`,
      message: { role: "user", content },
    });
    writeJsonl(file, [
      user(0, "<command-name>/model</command-name><command-args></command-args>"),
      user(1, "<task-notification><task-id>bg-1</task-id>Constructed worker is done</task-notification>"),
      user(2, "Fix the constructed bug."),
      user(3, "Then write a test."),
    ]);
    const detail = await openSession(file, "claude");
    expect(detail.summary.title).toBe("Fix the constructed bug.");
  });
});

describe("Claude prompts that arrive while the agent works", () => {
  function queued(second: number, attachment: Record<string, unknown>) {
    return {
      parentUuid: "constructed-parent",
      isSidechain: false,
      attachment: { type: "queued_command", ...attachment },
      type: "attachment",
      timestamp: `2026-12-06T10:00:${String(second).padStart(2, "0")}.000Z`,
      cwd: "/home/alice/projects/demo",
    };
  }

  test("shows queued prompts, peer messages, and task notifications in file order", async () => {
    const file = path.join(roots.claudeDir, "-home-alice-projects-demo", "queued-1.jsonl");
    writeJsonl(file, [
      {
        type: "user",
        timestamp: "2026-12-06T10:00:00.000Z",
        message: { role: "user", content: "/plan the demo" },
      },
      queued(1, {
        prompt: "Also check the tests.",
        commandMode: "prompt",
        origin: { kind: "human" },
      }),
      queued(2, {
        prompt: [{ type: "text", text: "Here is a constructed picture." }, { type: "image" }],
        commandMode: "prompt",
        origin: { kind: "human" },
      }),
      queued(3, {
        prompt: '<agent-message from="reviewer">The review is done.</agent-message>',
        commandMode: "prompt",
        origin: { kind: "peer", from: "reviewer" },
        isMeta: true,
      }),
      queued(4, {
        prompt: "Please stop after this step.",
        origin: { kind: "coordinator" },
        isMeta: true,
      }),
      queued(5, {
        prompt: "<task-notification><task-id>bg-7</task-id></task-notification>",
        commandMode: "task-notification",
      }),
      { type: "attachment", attachment: { type: "task_reminder", content: "queued_command" } },
      {
        type: "assistant",
        timestamp: "2026-12-06T10:00:09.000Z",
        message: { role: "assistant", content: [{ type: "text", text: "Done." }] },
      },
    ]);

    const detail = await openSession(file, "claude");
    const prompts = detail.items.filter((i) => i.kind === "user");
    expect(prompts.map((i) => [i.text, i.origin, i.interAgent?.fromAgent])).toEqual([
      ["/plan the demo", "human", undefined],
      ["Also check the tests.", "human", undefined],
      ["Here is a constructed picture.", "human", undefined],
      ["The review is done.", "agent", "reviewer"],
      ["Please stop after this step.", "subagent", "coordinator"],
      [
        "<task-notification><task-id>bg-7</task-id></task-notification>",
        "subagent",
        "task:bg-7",
      ],
    ]);
    expect(prompts[1]!.timestamp).toBe("2026-12-06T10:00:01.000Z");
    expect(detail.items.at(-1)!.text).toBe("Done.");
    expect(new Set(detail.items.map((i) => i.id)).size).toBe(detail.items.length);
  });
});

describe("Antigravity transcripts", () => {
  function agyFile(brainId: string): string {
    return path.join(roots.agyDir, brainId, ".system_generated", "logs", "transcript_full.jsonl");
  }

  test("items keep separate ids when step numbers start again", async () => {
    const file = agyFile("brain-repeat-1");
    const turn = (step: number, second: number, label: string) => [
      {
        step_index: step,
        type: "USER_INPUT",
        created_at: `2026-12-06T11:00:0${second}.000Z`,
        content: `<USER_REQUEST>${label} request</USER_REQUEST>`,
      },
      {
        step_index: step + 1,
        type: "PLANNER_RESPONSE",
        created_at: `2026-12-06T11:00:0${second + 1}.000Z`,
        thinking: `${label} thinking`,
        content: `${label} answer`,
        tool_calls: [{ name: "run_command", args: { CommandLine: `echo ${label}` } }],
      },
      {
        step_index: step + 2,
        type: "GENERIC",
        created_at: `2026-12-06T11:00:0${second + 2}.000Z`,
        content: `${label} output`,
      },
    ];
    writeJsonl(file, [...turn(0, 0, "First"), ...turn(0, 3, "Second")]);

    const { items } = await openSession(file, "agy");
    expect(items).toHaveLength(8);
    expect(new Set(items.map((i) => i.id)).size).toBe(8);
    expect(items.slice(0, 2).map((i) => i.id)).toEqual(["agy-0-user", "agy-1-think"]);
    const tools = items.filter((i) => i.kind === "tool").map((i) => i.tool!);
    expect(tools.map((t) => t.outputPreview)).toEqual(["First output", "Second output"]);
    expect(new Set(tools.map((t) => t.id)).size).toBe(2);
  });

  test("shows ERROR_MESSAGE records", async () => {
    const file = agyFile("brain-error-1");
    writeJsonl(file, [
      {
        step_index: 0,
        type: "USER_INPUT",
        created_at: "2026-12-06T11:10:00.000Z",
        content: "<USER_REQUEST>Constructed request</USER_REQUEST>",
      },
      {
        step_index: 1,
        source: "SYSTEM",
        type: "ERROR_MESSAGE",
        status: "DONE",
        error: "Constructed error: the model could not be reached.",
        created_at: "2026-12-06T11:10:01.000Z",
      },
    ]);
    const { items } = await openSession(file, "agy");
    expect(items.map((i) => [i.kind, i.text])).toEqual([
      ["user", "Constructed request"],
      ["system", "Constructed error: the model could not be reached."],
    ]);
  });
});

describe("Codex rollouts", () => {
  function codexFile(name: string): string {
    return path.join(roots.codexDir, "2026", "12", "06", `rollout-2026-12-06T12-00-00-${name}.jsonl`);
  }
  const at = (second: number) => `2026-12-06T12:00:${String(second).padStart(2, "0")}.000Z`;
  const item = (second: number, payload: Record<string, unknown>) => ({
    type: "response_item",
    timestamp: at(second),
    payload,
  });
  const meta = (id: string, extra: Record<string, unknown> = {}) => ({
    type: "session_meta",
    timestamp: at(0),
    payload: { id, timestamp: at(0), cwd: "/home/alice/projects/demo", ...extra },
  });

  test("a subagent stops showing as working when its file stops changing", async () => {
    const parentId = "00000000-0000-4000-8000-000000000010";
    const childId = "00000000-0000-4000-8000-000000000011";
    const parentFile = codexFile(parentId);
    const childFile = codexFile(childId);
    writeJsonl(parentFile, [meta(parentId)]);
    writeJsonl(childFile, [
      meta(childId, {
        parent_thread_id: parentId,
        source: {
          subagent: { thread_spawn: { parent_thread_id: parentId, agent_path: "/root/checker" } },
        },
      }),
    ]);
    const states = async () => {
      const all = await listSessions({ roots, provider: "codex", includeSubagents: true });
      const parent = all.find((s) => s.filePath === parentFile)!;
      const child = all.find((s) => s.filePath === childFile)!;
      return [child.agentState, parent.activeSubagentCount, parent.activeSubagentNames];
    };
    expect(await states()).toEqual(["working", 1, ["checker"]]);
    setSystemTime(new Date(Date.now() + 30 * 1000));
    expect(await states()).toEqual(["idle", 0, []]);
    setSystemTime(new Date(Date.now() + 10 * 60 * 1000));
    expect(await states()).toEqual(["idle", 0, []]);
  });

  test("keeps two reasoning blocks that only start the same", async () => {
    const file = codexFile("00000000-0000-4000-8000-000000000003");
    const start = "Constructed reasoning. ".repeat(10);
    const reasoning = (text: string) =>
      item(1, { type: "reasoning", summary: [{ type: "summary_text", text }] });
    writeJsonl(file, [
      meta("00000000-0000-4000-8000-000000000003"),
      reasoning(`${start}First end.`),
      reasoning(`${start}Second end.`),
      reasoning(`${start}Second end.`),
    ]);
    const { items } = await openSession(file, "codex");
    expect(items.map((i) => i.text)).toEqual([`${start}First end.`, `${start}Second end.`]);
  });

  test("shows prompts from another thread, which have no call id", async () => {
    const file = codexFile("00000000-0000-4000-8000-000000000002");
    const fromThread = (input: string) =>
      `<codex_delegation><source_thread_id>0a1b2c3d-0000-4000-8000-00000000000a</source_thread_id><input>${input}</input></codex_delegation>`;
    const inserted = (second: number, name: string, output: string) =>
      item(second, {
        type: "function_call_output",
        name,
        output,
        internal_chat_message_metadata_passthrough: { turn_id: "turn-1" },
      });
    writeJsonl(file, [
      meta("00000000-0000-4000-8000-000000000002"),
      inserted(1, "create_thread", fromThread("Check the constructed parser.")),
      inserted(2, "send_message_to_thread", fromThread("Now check the tests.")),
      inserted(3, "goal_objective", "Finish the constructed work."),
      item(4, { type: "message", role: "assistant", content: [{ type: "output_text", text: "Done." }] }),
    ]);
    const { items, summary } = await openSession(file, "codex");
    expect(items.map((i) => [i.kind, i.origin, i.interAgent?.fromAgent, i.text])).toEqual([
      ["user", "subagent", "thread:0a1b2c3d", fromThread("Check the constructed parser.")],
      ["user", "subagent", "thread:0a1b2c3d", fromThread("Now check the tests.")],
      ["system", "system", undefined, "Finish the constructed work."],
      ["assistant", undefined, undefined, "Done."],
    ]);
    expect(summary.title).toBe("Check the constructed parser.");
  });

  test("marks a failed script as an error", async () => {
    const file = codexFile("00000000-0000-4000-8000-000000000001");
    const call = (second: number, id: string, output: string) => [
      item(second, { type: "custom_tool_call", call_id: id, name: "exec", input: "run()" }),
      item(second + 1, { type: "custom_tool_call_output", call_id: id, output }),
    ];
    writeJsonl(file, [
      meta("00000000-0000-4000-8000-000000000001"),
      ...call(1, "call-ok", "Script completed\nWall time 0.4 seconds\nOutput:\nScript failed: 0"),
      ...call(3, "call-bad", "Script failed\nWall time 0.4 seconds\nOutput:\nconstructed error"),
    ]);
    const { items } = await openSession(file, "codex");
    expect(items.map((i) => [i.tool?.id, i.tool?.isError])).toEqual([
      ["call-ok", false],
      ["call-bad", true],
    ]);
  });
});

describe("teamup runs", () => {
  function writeRun(name: string, result: Record<string, unknown>): string {
    const dir = path.join(roots.teamupDir, "demoRepo", ".teamup", "runs", name);
    writeJsonl(path.join(dir, "events.jsonl"), []);
    fs.writeFileSync(path.join(dir, "result.json"), JSON.stringify(result));
    return path.join(dir, "result.json");
  }
  const reasoning = (id: string) => ({
    type: "item.completed",
    item: { id, type: "reasoning", text: `Constructed thought ${id}` },
  });

  test("a finished run stops being active", async () => {
    const file = writeRun("20261206-130000-1-codex-ended", { agent: "codex", state: "done" });
    const isActive = async () => {
      const runs = await listSessions({ roots, provider: "teamup" });
      return runs.find((s) => s.filePath === file)!.isActive;
    };
    expect(await isActive()).toBe(true);
    setSystemTime(new Date(Date.now() + 10 * 60 * 1000));
    expect(await isActive()).toBe(false);
  });

  test("a list refresh does not take new events away from an open session", async () => {
    const file = writeRun("20261206-130500-2-codex-live", { agent: "codex", state: "running" });
    const events = path.join(path.dirname(file), "events.jsonl");
    fs.appendFileSync(events, `${JSON.stringify(reasoning("one"))}\n`);
    const opened = await openSession(file, "teamup");

    fs.appendFileSync(events, `${JSON.stringify(reasoning("two"))}\n`);
    await listSessions({ roots, provider: "teamup" });
    const delta = await readIncremental(opened.summary.id, opened.byteOffset, { roots });
    expect(delta!.items.map((i) => i.text)).toEqual(["Constructed thought two"]);
  });
});

describe("Reading a file that grows", () => {
  const assistant = (second: number, text: string) => ({
    type: "assistant",
    timestamp: `2026-12-06T14:00:0${second}.000Z`,
    message: { role: "assistant", content: [{ type: "text", text }] },
  });

  test("returns only the items that changed after the offset of the reader", async () => {
    const file = path.join(roots.claudeDir, "-home-alice-projects-demo", "grow-1.jsonl");
    // One line is longer than the read buffer, and one uses Windows line ends.
    const long = "é".repeat(5 * 1024 * 1024);
    writeJsonl(file, [
      assistant(0, "First"),
      {
        type: "assistant",
        timestamp: "2026-12-06T14:00:01.000Z",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "tool-1", name: "Bash", input: { command: "ls" } }],
        },
      },
      assistant(2, long),
    ]);
    fs.appendFileSync(file, `${JSON.stringify(assistant(3, "Fourth"))}\r\n\r\n`);
    const opened = await openSession(file, "claude");
    expect(opened.items.map((i) => i.text)).toEqual(["First", "ls", long, "Fourth"]);
    expect(opened.byteOffset).toBe(fs.statSync(file).size);

    // The last line is cut in the middle of a two-byte character.
    const next = Buffer.from(`${JSON.stringify(assistant(5, "Café"))}\n`);
    const cut = next.indexOf("é") + 1;
    const result = {
      type: "user",
      timestamp: "2026-12-06T14:00:04.000Z",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "tool-1", content: "a.txt" }],
      },
    };
    fs.appendFileSync(file, `${JSON.stringify(result)}\n`);
    fs.appendFileSync(file, next.subarray(0, cut));
    await listSessions({ roots, provider: "claude" });
    const first = (await readIncremental(opened.summary.id, opened.byteOffset, { roots }))!;
    expect(first.items.map((i) => [i.id, i.tool?.outputPreview])).toEqual([
      ["tool:tool-1", "a.txt"],
    ]);

    fs.appendFileSync(file, next.subarray(cut));
    await listSessions({ roots, provider: "claude" });
    const second = (await readIncremental(opened.summary.id, first.byteOffset, { roots }))!;
    expect(second.items.map((i) => i.text)).toEqual(["Café"]);
    expect(second.byteOffset).toBe(fs.statSync(file).size);

    // A shorter file is a new file.
    writeJsonl(file, [assistant(6, "Again")]);
    const third = (await readIncremental(opened.summary.id, second.byteOffset, { roots }))!;
    expect(third.items.map((i) => i.text)).toEqual(["Again"]);
  });
});

describe("Finding session files", () => {
  test("a new or deleted file in an old directory shows on the next refresh", async () => {
    const dir = path.join(roots.claudeDir, "-home-alice-projects-old");
    const file = (name: string) => path.join(dir, `${name}.jsonl`);
    const record = { type: "user", message: { role: "user", content: "Constructed" } };
    writeJsonl(file("one"), [record]);
    const lastWeek = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    fs.utimesSync(dir, lastWeek, lastWeek);
    const names = async () =>
      (await listSessions({ roots, provider: "claude" }))
        .filter((s) => path.dirname(s.filePath) === dir)
        .map((s) => path.basename(s.filePath, ".jsonl"))
        .sort();
    expect(await names()).toEqual(["one"]);
    expect(await names()).toEqual(["one"]);

    writeJsonl(file("two"), [record]);
    expect(await names()).toEqual(["one", "two"]);
    writeJsonl(file("three"), [record]);
    fs.rmSync(file("one"));
    expect(await names()).toEqual(["three", "two"]);
    fs.rmSync(dir, { recursive: true });
    expect(await names()).toEqual([]);
  });
});
