import { describe, expect, test } from "bun:test";
import os from "node:os";
import {
  redactHerdrSnapshot,
  redactSessionDetail,
  redactSessionSummary,
  redactText,
  redactTraceItem,
} from "../../src/shared/redact.ts";
import { detectSignals } from "../../src/shared/signals.ts";
import type {
  HerdrSnapshotResponse,
  SessionDetail,
  SessionSummary,
  TraceItem,
} from "../../src/shared/types.ts";

describe("Camera Safe redaction", () => {
  test("masks tailnet IPs, user paths, local user/host, emails, tokens, custom terms, and TRACE_REDACT_TERMS", () => {
    const prevEnv = process.env.TRACE_REDACT_TERMS;
    process.env.TRACE_REDACT_TERMS = "Alice Chen, dev-box-01";
    try {
      const localUser = os.userInfo().username;
      const raw = [
        `ssh ${localUser}@100.64.42.10 on dev-box-01`,
        "Path: /Users/alice/projects/active/acme/app.ts",
        "Slug: -Users-alice-projects-active-nebula",
        "Encoded: %2FUsers%2Falice%2Fnotes",
        "Contact: alice.smith@example.org",
        "Auth: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig",
        "OpenAI: sk-proj-abc123XYZ78901234567890",
        "Slack: xoxp-1234567890-1234567890-abcdefghij",
        "Projects: Acme and NEBULA sync",
        "Author: Alice Chen wrote a summary for the day",
      ].join("\n");

      const redacted = redactText(raw, {
        enabled: true,
        customTerms: ["acme", "nebula"],
      });

      const lower = redacted.toLowerCase();
      for (const forbidden of [
        "/users/alice",
        "100.64.",
        "dev-box-01",
        "alice.smith@example.org",
        "eyjhbgci",
        "sk-proj-",
        "xoxp-",
        "acme",
        "nebula",
        "alice chen",
      ]) {
        expect(lower).not.toContain(forbidden);
      }

      if (localUser.length >= 3 && !["root", "user", "admin", "nobody", "daemon"].includes(localUser.toLowerCase())) {
        expect(lower).not.toContain(localUser.toLowerCase());
        expect(redacted).toContain("[user]");
      }

      expect(redacted).toContain("[tailnet-ip]");
      expect(redacted).toContain("[email]");
      expect(redacted).toContain("Bearer [redacted]");
      expect(redacted).toContain("[token]");
      expect(redacted).toContain("~/projects/active/[redacted]/app.ts");
      expect(redacted).toContain("Author: [redacted] wrote a summary for the day");
    } finally {
      if (prevEnv === undefined) {
        delete process.env.TRACE_REDACT_TERMS;
      } else {
        process.env.TRACE_REDACT_TERMS = prevEnv;
      }
    }
  });

  test("returns text untouched when disabled", () => {
    const raw = "/Users/alice 100.64.5.5 dev-box-01";
    expect(redactText(raw, { enabled: false, customTerms: ["alice"] })).toBe(
      raw,
    );
  });

  test("recursively redacts SessionDetail in memory without mutating originals and keeps signal offsets aligned", () => {
    const thinkingText =
      "Checking /Users/alice/projects/active/acme on 100.64.8.9 at dev-box-01; I am unsure so I will work around it.";
    const thinkingItem: TraceItem = {
      id: "t-1",
      kind: "thinking",
      text: thinkingText,
      charCount: thinkingText.length,
      signals: detectSignals(thinkingText),
    };
    const toolItem: TraceItem = {
      id: "tool:1",
      kind: "tool",
      text: "acme_query /Users/alice/file.txt",
      charCount: 32,
      tool: {
        id: "1",
        name: "mcp__acme__search",
        summary: "Search nebula on dev-box-01",
        inputPreview: `{"token":"${"sk"}-${"live"}-${"0000000000000000"}"}`,
        outputPreview: "user=alice ip=100.64.1.2 email=test@demo.io",
        outputLines: 1,
        isError: false,
      },
    };
    const summary: SessionSummary = {
      id: "Y2xhdWRlCmEuam5zbA",
      provider: "claude",
      title: "Alice acme audit on dev-box-01",
      project: "acme",
      filePath: "/Users/alice/.claude/projects/-Users-alice-acme/a.jsonl",
      model: "claude-test",
      updatedAt: "2026-11-30T00:00:00.000Z",
      isActive: false,
      thinkingCount: 1,
      thinkingChars: thinkingText.length,
      toolCount: 1,
      signalCount: thinkingItem.signals?.length ?? 0,
      subagentCount: 1,
    };
    const subSummary: SessionSummary = {
      ...summary,
      id: "Y2xhdWRlCmIuanNvbmw",
      title: "Nebula subagent for alice",
      parentSessionId: summary.id,
      subagentCount: 0,
    };
    const detail: SessionDetail = {
      summary,
      items: [thinkingItem, toolItem],
      subagents: [subSummary],
      linkedRuns: [subSummary],
      byteOffset: 512,
    };

    const out = redactSessionDetail(detail, {
      enabled: true,
      customTerms: ["alice", "dev-box-01", "acme", "nebula"],
    });

    // Original untouched
    expect(detail.summary.title).toContain("Alice");
    expect(detail.items[0]!.text).toContain("100.64.8.9");

    // Zero leaks across serialized output
    const json = JSON.stringify(out).toLowerCase();
    for (const forbidden of [
      "alice",
      "/users/alice",
      "100.64.",
      "dev-box-01",
      "acme",
      "nebula",
      "sk-live-",
      "test@demo.io",
    ]) {
      expect(json).not.toContain(forbidden);
    }

    // Signal offsets remain accurately aligned on redacted thinking text
    const redactedThinking = out.items[0]!;
    expect(redactedThinking.signals?.length).toBe(2);
    for (const sig of redactedThinking.signals!) {
      const slice = redactedThinking.text.slice(sig.start, sig.end).toLowerCase();
      expect(["unsure", "work around"]).toContain(slice);
      expect(sig.excerpt.toLowerCase()).not.toContain("alice");
      expect(sig.excerpt.toLowerCase()).not.toContain("100.64.");
    }

    // Opaque IDs preserved for client navigation
    expect(out.summary.id).toBe(summary.id);
    expect(out.subagents[0]!.parentSessionId).toBe(summary.id);
  });

  test("redactSessionSummary, redactTraceItem, and redactHerdrSnapshot redact cwd and herdr fields", () => {
    const s = redactSessionSummary(
      {
        id: "abc",
        provider: "codex",
        title: "Check dev-box-01",
        project: "nebula",
        cwd: "/Users/alice/projects/active/acme",
        filePath: "/Users/alice/.codex/sessions/rollout-1.jsonl",
        updatedAt: "2026-11-30T00:00:00.000Z",
        isActive: false,
        thinkingCount: 0,
        thinkingChars: 0,
        toolCount: 0,
        signalCount: 0,
        subagentCount: 0,
      },
      { enabled: true, customTerms: ["dev-box-01", "nebula", "acme"] },
    );
    expect(s.title).toBe("Check [redacted]");
    expect(s.project).toBe("[redacted]");
    expect(s.cwd).toBe("~/projects/active/[redacted]");
    expect(s.filePath).toBe("~/.codex/sessions/rollout-1.jsonl");
    expect(JSON.stringify(s).toLowerCase()).not.toContain("alice");
    expect(JSON.stringify(s).toLowerCase()).not.toContain("acme");

    const snap: HerdrSnapshotResponse = {
      available: true,
      focusedPaneId: "pane-1",
      updatedAt: "2026-11-30T00:00:00.000Z",
      panes: [
        {
          paneId: "pane-1",
          provider: "claude",
          status: "working",
          focused: true,
          cwd: "/Users/alice/projects/active/acme",
          title: "alice@dev-box-01: acme review on 100.64.5.5",
          matchedSessionId: "abc",
          matchedSessionTitle: "Nebula audit for alice",
          matchConfidence: "exact",
        },
      ],
    };
    const redactedSnap = redactHerdrSnapshot(snap, {
      enabled: true,
      customTerms: ["alice", "dev-box-01", "acme", "nebula"],
    });
    const snapJson = JSON.stringify(redactedSnap).toLowerCase();
    for (const forbidden of [
      "alice",
      "/users/alice",
      "dev-box-01",
      "100.64.",
      "acme",
      "nebula",
    ]) {
      expect(snapJson).not.toContain(forbidden);
    }
    expect(redactedSnap.panes[0]!.cwd).toBe("~/projects/active/[redacted]");
    expect(redactedSnap.panes[0]!.matchedSessionId).toBe("abc");

    const item = redactTraceItem(
      {
        id: "i-1",
        kind: "assistant",
        text: "Reach out to dev@corp.com at 100.100.10.2",
        charCount: 41,
      },
      { enabled: true },
    );
    expect(item.text).toBe("Reach out to [email] at [tailnet-ip]");
    expect(item.charCount).toBe(item.text.length);
  });
});
