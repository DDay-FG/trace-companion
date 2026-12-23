import {
  redactSessionDetail,
  redactSessionSummary,
  redactTraceItem,
} from "../shared/redact.ts";
import type {
  Provider,
  RedactionOptions,
  SessionDetail,
  SessionSummary,
  TraceItem,
} from "../shared/types.ts";
import {
  discoverAgyFiles,
  loadAgySwarmIndex,
  parseAgyFile,
  readAgyIncremental,
  summarizeAgyFile,
  type AgySwarmIndex,
} from "./agy.ts";
import {
  discoverClaudeFiles,
  parseClaudeFile,
  readClaudeIncremental,
  summarizeClaudeFile,
} from "./claude.ts";
import {
  discoverCodexFiles,
  parseCodexFile,
  readCodexIncremental,
  summarizeCodexFile,
} from "./codex.ts";
import {
  encodeSessionId,
  resolveRoots,
  resolveSessionFilePath as resolveValidatedSessionPath,
  type ParserRoots,
} from "./common.ts";
import {
  discoverGrokFiles,
  parseGrokFile,
  readGrokIncremental,
  summarizeGrokFile,
} from "./grok.ts";
import {
  discoverTeamupFiles,
  parseTeamupFile,
  readTeamupIncremental,
  summarizeTeamupFile,
} from "./teamup.ts";

export type { ParserRoots };

export type ListSessionsOptions = {
  provider?: Provider;
  q?: string;
  limit?: number;
  redact?: RedactionOptions;
  roots?: ParserRoots;
  includeSubagents?: boolean;
};

export type ReadSessionOptions = {
  redact?: RedactionOptions;
  roots?: ParserRoots;
};

export type IncrementalReadResult = {
  items: TraceItem[];
  summary: SessionSummary;
  byteOffset: number;
  subagents?: SessionSummary[];
};

type Candidate = {
  provider: Provider;
  filePath: string;
  rootDir: string;
  mtimeMs: number;
  parentFilePath?: string;
};

export function resolveSessionFilePath(
  id: string,
  roots?: ParserRoots,
): { provider: Provider; filePath: string } | null {
  const resolved = resolveValidatedSessionPath(id, roots);
  if (!resolved) return null;
  return { provider: resolved.provider, filePath: resolved.filePath };
}

function collectCandidates(
  roots: ReturnType<typeof resolveRoots>,
  provider?: Provider,
  includeSubagents = false,
): Candidate[] {
  const candidates: Candidate[] = [];

  if (!provider || provider === "claude") {
    for (const f of discoverClaudeFiles(roots.claudeDir, includeSubagents)) {
      candidates.push({
        provider: "claude",
        filePath: f.filePath,
        rootDir: roots.claudeDir,
        mtimeMs: f.mtimeMs,
        parentFilePath: f.parentFilePath,
      });
    }
  }

  if (!provider || provider === "codex") {
    for (const f of discoverCodexFiles(roots.codexDir, includeSubagents)) {
      candidates.push({
        provider: "codex",
        filePath: f.filePath,
        rootDir: roots.codexDir,
        mtimeMs: f.mtimeMs,
        parentFilePath: f.parentFilePath,
      });
    }
  }

  if (!provider || provider === "agy") {
    for (const f of discoverAgyFiles(roots.agyDir, includeSubagents)) {
      candidates.push({
        provider: "agy",
        filePath: f.filePath,
        rootDir: roots.agyDir,
        mtimeMs: f.mtimeMs,
        parentFilePath: f.parentFilePath,
      });
    }
  }

  if (!provider || provider === "grok") {
    for (const f of discoverGrokFiles(roots.grokDir)) {
      candidates.push({
        provider: "grok",
        filePath: f.filePath,
        rootDir: roots.grokDir,
        mtimeMs: f.mtimeMs,
      });
    }
  }

  if (!provider || provider === "teamup") {
    for (const f of discoverTeamupFiles(roots.teamupDir)) {
      candidates.push({
        provider: "teamup",
        filePath: f.filePath,
        rootDir: roots.teamupDir,
        mtimeMs: f.mtimeMs,
      });
    }
  }

  return candidates;
}

function summarizeCandidate(
  c: Candidate,
  agySwarmIndex?: AgySwarmIndex,
): SessionSummary | null {
  switch (c.provider) {
    case "claude": {
      const parentId = c.parentFilePath
        ? encodeSessionId("claude", c.parentFilePath, c.rootDir)
        : undefined;
      return summarizeClaudeFile(c.filePath, c.rootDir, parentId);
    }
    case "codex": {
      const parentId = c.parentFilePath
        ? encodeSessionId("codex", c.parentFilePath, c.rootDir)
        : undefined;
      return summarizeCodexFile(c.filePath, c.rootDir, parentId);
    }
    case "agy":
      return summarizeAgyFile(c.filePath, c.rootDir, agySwarmIndex);
    case "grok":
      return summarizeGrokFile(c.filePath, c.rootDir);
    case "teamup":
      return summarizeTeamupFile(c.filePath, c.rootDir);
  }
}

function selectCandidatesForScan(
  candidates: Candidate[],
  opts?: ListSessionsOptions,
): Candidate[] {
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const query = opts?.q?.trim().toLowerCase() ?? "";
  const limit = opts?.limit && opts.limit > 0 ? opts.limit : 120;

  if (query) {
    const selected = new Set<Candidate>();
    for (const c of candidates) {
      if (
        c.filePath.toLowerCase().includes(query) ||
        c.provider.includes(query)
      ) {
        selected.add(c);
      }
    }
    const scanCap = Math.max(limit * 3, 200);
    for (const c of candidates.slice(0, scanCap)) {
      selected.add(c);
    }
    return Array.from(selected).sort((a, b) => b.mtimeMs - a.mtimeMs);
  }

  const selected = new Set<Candidate>();
  const globalCap = Math.max(limit, 120);
  for (const c of candidates.slice(0, globalCap)) {
    selected.add(c);
  }

  // Always include top recent sessions from each provider so no lab gets crowded out
  if (!opts?.provider) {
    const perProviderCount = new Map<Provider, number>();
    const floor = 25;
    for (const c of candidates) {
      const count = perProviderCount.get(c.provider) ?? 0;
      if (count < floor) {
        selected.add(c);
        perProviderCount.set(c.provider, count + 1);
      }
    }
  }

  return Array.from(selected).sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function matchesQuery(summary: SessionSummary, q: string): boolean {
  const hay = [
    summary.title,
    summary.project,
    summary.provider,
    summary.model ?? "",
    summary.filePath,
    summary.id,
  ]
    .join(" ")
    .toLowerCase();
  return hay.includes(q);
}

export async function listSessions(
  opts?: ListSessionsOptions,
): Promise<SessionSummary[]> {
  const roots = resolveRoots(opts?.roots);
  const candidates = collectCandidates(
    roots,
    opts?.provider,
    opts?.includeSubagents ?? false,
  );
  const toScan = selectCandidatesForScan(candidates, opts);
  const query = opts?.q?.trim().toLowerCase() ?? "";

  // Read the swarm files once for the whole list, not again for each session.
  const agySwarmIndex = toScan.some((c) => c.provider === "agy")
    ? loadAgySwarmIndex(roots.agyDir)
    : undefined;

  const summaries: SessionSummary[] = [];
  for (const c of toScan) {
    const raw = summarizeCandidate(c, agySwarmIndex);
    if (!raw) continue;
    const finalSummary = opts?.redact?.enabled
      ? redactSessionSummary(raw, opts.redact)
      : raw;
    if (query) {
      // When Camera Safe is enabled, match against the redacted summary so search cannot probe masked terms
      const target = opts?.redact?.enabled ? finalSummary : raw;
      if (!matchesQuery(target, query)) continue;
    }
    summaries.push(finalSummary);
  }

  summaries.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));

  if (opts?.limit && opts.limit > 0) {
    return summaries.slice(0, opts.limit);
  }
  return summaries;
}

export async function readSession(
  id: string,
  opts?: ReadSessionOptions,
): Promise<SessionDetail | null> {
  const resolved = resolveValidatedSessionPath(id, opts?.roots);
  if (!resolved) return null;

  let detail: SessionDetail | null = null;
  switch (resolved.provider) {
    case "claude": {
      const parsed = parseClaudeFile(resolved.filePath, resolved.rootDir);
      if (parsed) {
        detail = {
          summary: parsed.summary,
          items: parsed.items,
          subagents: parsed.subagents,
          linkedRuns: [],
          byteOffset: parsed.byteOffset,
        };
      }
      break;
    }
    case "codex": {
      const parsed = parseCodexFile(resolved.filePath, resolved.rootDir);
      if (parsed) {
        detail = {
          summary: parsed.summary,
          items: parsed.items,
          subagents: parsed.subagents,
          linkedRuns: [],
          byteOffset: parsed.byteOffset,
        };
      }
      break;
    }
    case "agy": {
      const parsed = parseAgyFile(resolved.filePath, resolved.rootDir);
      if (parsed) {
        detail = {
          summary: parsed.summary,
          items: parsed.items,
          subagents: parsed.subagents,
          linkedRuns: [],
          byteOffset: parsed.byteOffset,
        };
      }
      break;
    }
    case "grok": {
      const parsed = parseGrokFile(resolved.filePath, resolved.rootDir);
      if (parsed) {
        detail = {
          summary: parsed.summary,
          items: parsed.items,
          subagents: [],
          linkedRuns: [],
          byteOffset: parsed.byteOffset,
        };
      }
      break;
    }
    case "teamup": {
      const parsed = parseTeamupFile(resolved.filePath, resolved.rootDir, true);
      if (parsed) {
        detail = {
          summary: parsed.summary,
          items: parsed.items,
          subagents: [],
          linkedRuns: parsed.linkedRuns,
          byteOffset: parsed.byteOffset,
        };
      }
      break;
    }
  }

  if (!detail) return null;
  return opts?.redact?.enabled
    ? redactSessionDetail(detail, opts.redact)
    : detail;
}

export async function readIncremental(
  id: string,
  fromByteOffset: number,
  opts?: ReadSessionOptions,
): Promise<IncrementalReadResult | null> {
  const resolved = resolveValidatedSessionPath(id, opts?.roots);
  if (!resolved) return null;

  let result: IncrementalReadResult | null = null;
  switch (resolved.provider) {
    case "claude": {
      const inc = readClaudeIncremental(
        resolved.filePath,
        resolved.rootDir,
        fromByteOffset,
      );
      if (inc) result = inc;
      break;
    }
    case "codex": {
      const inc = readCodexIncremental(
        resolved.filePath,
        resolved.rootDir,
        fromByteOffset,
      );
      if (inc) result = inc;
      break;
    }
    case "agy": {
      const inc = readAgyIncremental(
        resolved.filePath,
        resolved.rootDir,
        fromByteOffset,
      );
      if (inc) result = inc;
      break;
    }
    case "grok": {
      const inc = readGrokIncremental(
        resolved.filePath,
        resolved.rootDir,
        fromByteOffset,
      );
      if (inc) result = inc;
      break;
    }
    case "teamup": {
      const inc = readTeamupIncremental(
        resolved.filePath,
        resolved.rootDir,
        fromByteOffset,
      );
      if (inc) result = inc;
      break;
    }
  }

  if (!result) return null;
  if (!opts?.redact?.enabled) return result;

  return {
    items: result.items.map((item) => redactTraceItem(item, opts.redact)),
    summary: redactSessionSummary(result.summary, opts.redact),
    byteOffset: result.byteOffset,
    ...(result.subagents
      ? {
          subagents: result.subagents.map((s) =>
            redactSessionSummary(s, opts.redact),
          ),
        }
      : {}),
  };
}

export async function findCompareGroup(
  id?: string,
  opts?: ReadSessionOptions & { limit?: number },
): Promise<SessionSummary[]> {
  const limit = opts?.limit && opts.limit > 0 ? opts.limit : 3;

  if (id) {
    const detail = await readSession(id, { roots: opts?.roots });
    if (!detail) return [];

    const group: SessionSummary[] = [detail.summary];
    const seenIds = new Set<string>([detail.summary.id]);

    // First include linked sibling runs (e.g. teamup runs within 15 minutes in same repo)
    for (const linked of detail.linkedRuns) {
      if (group.length >= limit) break;
      if (!seenIds.has(linked.id)) {
        seenIds.add(linked.id);
        group.push(linked);
      }
    }

    // If still below limit, add recent sessions from other distinct providers (preferring same project)
    if (group.length < limit) {
      const all = await listSessions({ roots: opts?.roots, limit: 120 });
      const seenProviders = new Set<Provider>(group.map((g) => g.provider));

      const sameProject = all.filter(
        (s) =>
          !seenIds.has(s.id) &&
          !seenProviders.has(s.provider) &&
          s.project.toLowerCase() === detail.summary.project.toLowerCase(),
      );
      for (const s of sameProject) {
        if (group.length >= limit) break;
        seenIds.add(s.id);
        seenProviders.add(s.provider);
        group.push(s);
      }

      if (group.length < limit) {
        const othersWithThinking = all.filter(
          (s) =>
            !seenIds.has(s.id) &&
            !seenProviders.has(s.provider) &&
            s.thinkingCount > 0,
        );
        for (const s of othersWithThinking) {
          if (group.length >= limit) break;
          seenIds.add(s.id);
          seenProviders.add(s.provider);
          group.push(s);
        }
      }

      if (group.length < limit) {
        for (const s of all) {
          if (group.length >= limit) break;
          if (!seenIds.has(s.id) && !seenProviders.has(s.provider)) {
            seenIds.add(s.id);
            seenProviders.add(s.provider);
            group.push(s);
          }
        }
      }
    }

    return opts?.redact?.enabled
      ? group.map((s) => redactSessionSummary(s, opts.redact))
      : group;
  }

  // No id supplied: pick latest high-signal sessions across distinct providers (Claude, Codex, AGY first)
  const all = await listSessions({ roots: opts?.roots, limit: 150 });
  const providerOrder: Provider[] = ["claude", "codex", "agy", "grok", "teamup"];
  const picked: SessionSummary[] = [];

  for (const prov of providerOrder) {
    if (picked.length >= limit) break;
    const withThinking = all.find(
      (s) => s.provider === prov && s.thinkingCount > 0,
    );
    const fallback = all.find((s) => s.provider === prov);
    const chosen = withThinking ?? fallback;
    if (chosen) picked.push(chosen);
  }

  return opts?.redact?.enabled
    ? picked.map((s) => redactSessionSummary(s, opts.redact))
    : picked;
}
