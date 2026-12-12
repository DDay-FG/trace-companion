export type Provider = "claude" | "codex" | "agy" | "grok" | "teamup";

export type SignalKind =
  | "workaround"
  | "assumption"
  | "effort-drop"
  | "tempo-bias"
  | "skipped-check";

export type SignalMatch = {
  kind: SignalKind;
  label: string;
  excerpt: string;
  start: number;
  end: number;
};

export type PromptOrigin = "human" | "subagent" | "agent" | "system";

export type InterAgentMeta = {
  channel?: "teamup" | "swarm" | "subagent" | "hcom" | "peer";
  fromAgent?: string;
  toAgent?: string;
  summary?: string;
};

export type ToolEvent = {
  id: string;
  name: string;
  summary: string;
  inputPreview: string;
  outputPreview: string;
  outputLines: number;
  isError: boolean;
  durationMs?: number;
  timestamp?: string;
};

export type TraceItem = {
  id: string;
  kind: "user" | "thinking" | "assistant" | "tool" | "system";
  timestamp?: string;
  timestampMs?: number;
  text: string;
  charCount: number;
  signals?: SignalMatch[];
  tool?: ToolEvent;
  model?: string;
  subagentId?: string;
  subagentLabel?: string;
  origin?: PromptOrigin;
  interAgent?: InterAgentMeta;
  opaqueReason?: string;
};

export type SessionSummary = {
  id: string;
  provider: Provider;
  title: string;
  project: string;
  cwd?: string;
  filePath: string;
  model?: string;
  updatedAt: string;
  startedAt?: string;
  isActive: boolean;
  thinkingCount: number;
  thinkingChars: number;
  toolCount: number;
  signalCount: number;
  subagentCount: number;
  parentSessionId?: string;
  agentName?: string;
  agentState?: "working" | "waiting" | "idle" | "stopped" | "killed";
  activeSubagentCount?: number;
  activeSubagentNames?: string[];
  swarmTitle?: string;
};

export type SessionDetail = {
  summary: SessionSummary;
  items: TraceItem[];
  subagents: SessionSummary[];
  linkedRuns: SessionSummary[];
  byteOffset: number;
};

export type RedactionOptions = {
  enabled: boolean;
  customTerms?: string[];
};

export type HerdrAgentStatus = "working" | "idle" | "blocked" | "unknown";

export type HerdrPaneSummary = {
  paneId: string;
  workspaceId?: string;
  tabId?: string;
  provider: Provider | "unknown";
  status: HerdrAgentStatus;
  focused: boolean;
  cwd: string;
  title: string;
  matchedSessionId?: string;
  matchedSessionTitle?: string;
  matchConfidence?: "exact" | "cwd" | "provider";
  activeSubagentCount?: number;
  activeSubagentNames?: string[];
  swarmTitle?: string;
};

export type HerdrSnapshotResponse = {
  available: boolean;
  focusedPaneId?: string;
  updatedAt: string;
  panes: HerdrPaneSummary[];
};

export type TimelineEventKind =
  | "human-prompt"
  | "subagent-prompt"
  | "agent-prompt"
  | "inter-agent"
  | "thinking"
  | "assistant"
  | "tool";

export type TimelineLane = {
  sessionId: string;
  provider: Provider;
  title: string;
  project: string;
  model?: string;
  isActive: boolean;
  updatedAt: string;
  thinkingCount: number;
  signalCount: number;
};

export type TimelineEvent = {
  id: string;
  sessionId: string;
  provider: Provider;
  sessionTitle: string;
  model?: string;
  kind: TimelineEventKind;
  timestamp?: string;
  timestampMs: number;
  endTimestampMs?: number;
  text: string;
  charCount: number;
  signals?: SignalMatch[];
  origin?: PromptOrigin;
  subagentLabel?: string;
  interAgent?: InterAgentMeta;
  associatedTools?: ToolEvent[];
  tool?: ToolEvent;
  opaqueReason?: string;
};

export type TimelineResponse = {
  lanes: TimelineLane[];
  events: TimelineEvent[];
  minTimestampMs: number;
  maxTimestampMs: number;
  updatedAt: string;
};
