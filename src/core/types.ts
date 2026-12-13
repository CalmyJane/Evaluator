// Shared types. Nothing in src/core imports `vscode`, so it can be tested in plain Node.

export type Part =
  | { type: 'text'; text: string }
  | { type: 'toolCall'; callId: string; name: string; input: unknown }
  | { type: 'toolResult'; callId: string; text: string; isError?: boolean };

export interface Message {
  role: 'user' | 'assistant';
  parts: Part[];
}

export interface ToolSpec {
  name: string;
  description: string;
  inputSchema?: object;
}

export type StreamPart =
  | { type: 'text'; text: string }
  | { type: 'toolCall'; callId: string; name: string; input: unknown };

export interface ModelInfo {
  id: string;
  name: string;
  vendor: string;
  family: string;
  maxInputTokens: number;
}

export interface ModelClient {
  info: ModelInfo;
  send(messages: Message[], tools: ToolSpec[], signal: AbortSignal): AsyncIterable<StreamPart>;
  countTokens(text: string): Promise<number>;
}

export interface ToolHost {
  invoke(name: string, input: unknown, signal: AbortSignal): Promise<string>;
}

// ---- What is installed ----

export interface ToolGroup {
  /** Stable key used in the selection: `mcp:<server>` for a server, `tool:<name>` for a single other tool. */
  id: string;
  kind: 'mcp' | 'tools';
  label: string;
  /** Where the server is configured, or a hint when no tools are visible. */
  detail?: string;
  tools: ToolSpec[];
}

export interface Skill {
  /** `skill:<name>` */
  id: string;
  name: string;
  description: string;
  dir: string;
  /** Human-readable location, e.g. `.github/skills` or `~/.copilot/skills`. */
  source: string;
  body: string;
  /** Other files in the skill folder, relative to it. */
  files: string[];
}

export interface Catalog {
  models: ModelInfo[];
  groups: ToolGroup[];
  skills: Skill[];
  notes: string[];
  /** Plain-text account of where discovery looked and what it saw, for troubleshooting. */
  diagnostics: string[];
}

// ---- What to run ----

/** test = compared with vs. without; on = active in every run; off = never active. */
export type ItemState = 'test' | 'on' | 'off';

export interface ExperimentConfig {
  prompts: string[];
  modelIds: string[];
  judgeModelId: string;
  /** Keyed by ToolGroup.id or Skill.id. Missing keys mean 'off'. */
  states: Record<string, ItemState>;
  trials: number;
  /** When several items are under test, also run one variant with all of them on. */
  includeCombined: boolean;
  maxTurns: number;
  concurrency: number;
  seed?: number;
}

export interface Variant {
  id: string;
  label: string;
  modelId: string;
  modelName: string;
  /** Label of the tool/skill setup alone, without the model. */
  setupLabel: string;
  isBaseline: boolean;
  /** Ids of the tool groups and skills active in this variant. */
  itemIds: string[];
}

export interface Comparison {
  id: string;
  kind: 'feature' | 'model';
  baseId: string;
  otherId: string;
  baseLabel: string;
  otherLabel: string;
  title: string;
}

export interface Plan {
  variants: Variant[];
  comparisons: Comparison[];
}

// ---- What happened ----

export interface ToolCallRecord {
  name: string;
  input: unknown;
  resultChars: number;
  resultPreview: string;
  isError: boolean;
  durationMs: number;
}

export interface RunResult {
  variantId: string;
  promptIndex: number;
  trial: number;
  answer: string;
  toolCalls: ToolCallRecord[];
  skillsLoaded: string[];
  turns: number;
  durationMs: number;
  answerTokens: number;
  contextTokens: number;
  stopped: 'done' | 'maxTurns' | 'error' | 'cancelled';
  error?: string;
}

export const CRITERIA = ['relevance', 'completeness', 'specificity', 'accuracy', 'clarity'] as const;
export type Criterion = (typeof CRITERIA)[number];

export interface SideNotes {
  strengths: string[];
  weaknesses: string[];
}

export interface Judgment {
  comparisonId: string;
  promptIndex: number;
  trial: number;
  /** Which answer the judge saw as "Response A". */
  shownFirst: 'base' | 'other';
  winner: 'base' | 'other' | 'tie';
  confidence: 'low' | 'medium' | 'high';
  scores: Record<Criterion, { base: number; other: number }>;
  differences: string[];
  base: SideNotes;
  other: SideNotes;
  reasoning: string;
  /** Set when the pair could not be judged (a run failed, or the judge's reply was unusable). */
  error?: string;
}

export interface Synthesis {
  headline: string;
  verdict: 'better' | 'worse' | 'mixed' | 'no_clear_difference';
  gains: string[];
  losses: string[];
  perPrompt: { prompt: number; note: string }[];
  confidence: 'low' | 'medium' | 'high';
  caveats: string[];
}

export interface VariantMetrics {
  runs: number;
  failed: number;
  hitTurnLimit: number;
  meanDurationMs: number;
  meanToolCalls: number;
  meanTurns: number;
  meanAnswerWords: number;
  meanAnswerTokens: number;
  meanContextTokens: number;
  toolUse: Record<string, number>;
  skillsLoaded: Record<string, number>;
}

export interface ComparisonStats {
  judged: number;
  notJudged: number;
  otherWins: number;
  baseWins: number;
  ties: number;
  meanScores: Record<Criterion, { base: number; other: number }>;
  /** Per prompt: how the trials went, to show whether a result is consistent. */
  perPrompt: { promptIndex: number; otherWins: number; baseWins: number; ties: number }[];
}

export interface ComparisonReport {
  comparison: Comparison;
  stats: ComparisonStats;
  synthesis?: Synthesis;
  synthesisError?: string;
  judgments: Judgment[];
}

export interface Report {
  createdAt: string;
  prompts: string[];
  judgeModel: string;
  trials: number;
  variants: (Variant & { metrics: VariantMetrics })[];
  comparisons: ComparisonReport[];
  runs: RunResult[];
  cancelled: boolean;
  notes: string[];
}

export type Progress =
  | { type: 'plan'; totalRuns: number; totalJudgments: number }
  | { type: 'runStart'; variantLabel: string; promptIndex: number; trial: number }
  | { type: 'runEnd'; variantLabel: string; promptIndex: number; trial: number; ok: boolean; detail: string; done: number; total: number }
  | { type: 'judgeEnd'; title: string; promptIndex: number; trial: number; winner: string; done: number; total: number }
  | { type: 'phase'; text: string };
