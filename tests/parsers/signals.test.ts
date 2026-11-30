import { describe, expect, test } from "bun:test";
import { detectSignals, SIGNAL_LABELS } from "../../src/shared/signals.ts";
import type { SignalKind } from "../../src/shared/types.ts";

describe("detectSignals", () => {
  test("detects all five signal categories with exact spans", () => {
    const cases: Array<{ kind: SignalKind; phrase: string }> = [
      { kind: "workaround", phrase: "slow enough" },
      { kind: "workaround", phrase: "work around" },
      { kind: "workaround", phrase: "workaround" },
      { kind: "workaround", phrase: "outside this build" },
      { kind: "workaround", phrase: "design around" },
      { kind: "assumption", phrase: "unsure" },
      { kind: "assumption", phrase: "still to confirm" },
      { kind: "assumption", phrase: "assume" },
      { kind: "assumption", phrase: "probably" },
      { kind: "assumption", phrase: "unclear whether" },
      { kind: "effort-drop", phrase: "low effort" },
      { kind: "effort-drop", phrase: "medium effort" },
      { kind: "effort-drop", phrase: "lower effort" },
      { kind: "effort-drop", phrase: "save usage" },
      { kind: "effort-drop", phrase: "downgrade" },
      { kind: "tempo-bias", phrase: "keeps the user company" },
      { kind: "tempo-bias", phrase: "filler" },
      { kind: "tempo-bias", phrase: "speculative prefetch" },
      { kind: "tempo-bias", phrase: "high tempo" },
      { kind: "tempo-bias", phrase: "arrival card" },
      { kind: "skipped-check", phrase: "skip" },
      { kind: "skipped-check", phrase: "not checked" },
      { kind: "skipped-check", phrase: "did not run" },
      { kind: "skipped-check", phrase: "unverified" },
    ];

    for (const { kind, phrase } of cases) {
      const text = `Prefix context before ${phrase.toUpperCase()} and trailing context.`;
      const matches = detectSignals(text);
      expect(matches.length).toBe(1);
      const match = matches[0]!;
      expect(match.kind).toBe(kind);
      expect(match.label).toBe(SIGNAL_LABELS[kind]);
      expect(text.slice(match.start, match.end).toLowerCase()).toBe(phrase);
      expect(match.excerpt.toLowerCase()).toContain(phrase);
    }
  });

  test("returns sorted non-overlapping spans across multiple signals", () => {
    const text =
      "I am unsure about the schema so I will probably work around it and skip the test to save usage.";
    const matches = detectSignals(text);
    expect(matches.map((m) => m.kind)).toEqual([
      "assumption",
      "assumption",
      "workaround",
      "skipped-check",
      "effort-drop",
    ]);

    for (let i = 1; i < matches.length; i++) {
      expect(matches[i]!.start).toBeGreaterThanOrEqual(matches[i - 1]!.end);
    }
  });

  test("returns empty array for neutral text and empty input", () => {
    expect(detectSignals("")).toEqual([]);
    expect(
      detectSignals(
        "Reading src/index.ts to verify the exported function signatures and test output.",
      ),
    ).toEqual([]);
  });
});
