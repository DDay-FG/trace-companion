import { describe, expect, test } from "bun:test";
import type { TimelineEvent } from "../../src/shared/types.ts";
import { keepUnchangedEvents } from "../../src/ui/api.ts";

/** Constructed event. */
function makeEvent(id: string, text: string, outputPreview = "ok"): TimelineEvent {
  return {
    id,
    sessionId: "constructed-session",
    sessionTitle: "Constructed session",
    provider: "claude",
    kind: "thinking",
    timestampMs: Date.parse("2026-01-02T03:04:05.000Z"),
    text,
    charCount: text.length,
    signals: [{ kind: "assumption", label: "Assumption", excerpt: "assume", start: 0, end: 6 }],
    associatedTools: [
      {
        id: `${id}-tool`,
        name: "Bash",
        summary: "list files",
        inputPreview: "ls",
        outputPreview,
        outputLines: 1,
        isError: false,
      },
    ],
  };
}

describe("keepUnchangedEvents", () => {
  test("keeps the objects of equal events and takes new and changed events from the update", () => {
    const existing = [makeEvent("a", "assume one"), makeEvent("b", "assume two"), makeEvent("c", "assume three")];
    const incoming = structuredClone([existing[1]!, existing[0]!, makeEvent("c", "assume three", "changed output"), makeEvent("d", "assume four")]);

    const next = keepUnchangedEvents(existing, incoming);

    expect(next).toEqual(incoming);
    expect(next[0]).toBe(existing[1]!);
    expect(next[1]).toBe(existing[0]!);
    expect(next[2]).toBe(incoming[2]!);
    expect(next[3]).toBe(incoming[3]!);
  });

  test("does not treat an added or a missing field as unchanged", () => {
    const base = makeEvent("a", "assume one");
    const withModel = { ...structuredClone(base), model: "constructed-model" };

    expect(keepUnchangedEvents([base], [withModel])[0]).toBe(withModel);
    expect(keepUnchangedEvents([withModel], [structuredClone(base)])[0]).toEqual(base);
  });
});
