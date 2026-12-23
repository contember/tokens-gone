/**
 * Compact usage entry — one Claude API response with token counts.
 * Fields are kept short and primitive to minimize transport + memory cost.
 */
export type Entry = {
  /** ISO timestamp in ms since epoch. */
  t: number;
  /** Project name (last segment of cwd). */
  p: string;
  /** Session ID. */
  s: string;
  /** Model name (e.g. claude-opus-4-7). */
  m: string;
  /** Input tokens. */
  i: number;
  /** Output tokens. */
  o: number;
  /** Cache creation input tokens. */
  cc: number;
  /** Part of `cc` written to the 1-hour cache; absent when none or when the log has no split. */
  cc1h?: number;
  /** Cache read input tokens. */
  cr: number;
  /** Whether this entry was made in fast mode. */
  f: 0 | 1;
  /**
   * msgId:reqId hash for cross-file deduplication. Subagent JSONLs duplicate
   * API calls already recorded in their parent session, and Claude Code logs
   * the same response multiple times while streaming (each chunk emits a
   * separate JSONL line). All such copies share this hash; we keep the one
   * with the largest output_tokens (which is the final billed amount).
   * Stripped from the API response — internal to the server.
   */
  h?: string;
  /**
   * Source of the entry. Absence is treated as `'cc'` (Claude Code) to keep
   * the field off the wire for the common case — only non-Claude entries
   * pay the extra byte. Useful for routing pricing rules and (eventually)
   * filtering in the UI.
   */
  src?: 'cc' | 'codex' | 'opencode' | 'pi' | 'omp';
  /**
   * Subagent (sidechain) transcript that made the request, when the provider
   * logs it under the parent session id. Absent for the session's own requests.
   */
  a?: string;
  /** Explicit USD cost components from providers that log authoritative cost. */
  ci?: number;
  co?: number;
  cwc?: number;
  crc?: number;
};

/**
 * Per-session metadata pulled from Claude Code's own `sessions-index.json`
 * (one per project dir). The `summary` is the auto-generated title shown
 * in `/resume`; `firstPrompt` is the first user message and serves as a
 * fallback when no summary has been computed yet.
 */
export type SessionMeta = {
  summary?: string;
  firstPrompt?: string;
  parentSessionId?: string;
  threadSource?: 'main' | 'subagent' | string;
  agentNickname?: string;
  agentRole?: string;
  /** Working directory the session ran in, when the provider records it. */
  cwd?: string;
};

export type TranscriptProvider = 'cc' | 'codex' | 'opencode' | 'pi' | 'omp';

export type TranscriptRole = 'user' | 'assistant' | 'system' | 'tool' | 'event';

export type TranscriptEntryKind =
  | 'message'
  | 'tool_use'
  | 'tool_result'
  | 'thinking'
  | 'summary'
  | 'attachment'
  | 'progress'
  | 'event';

export type TranscriptTokens = {
  input?: number;
  output?: number;
  cacheWrite?: number;
  /** Part of `cacheWrite` written to the 1-hour cache. */
  cacheWrite1h?: number;
  cacheRead?: number;
};

export type TranscriptImage = {
  mediaType: string;
  data: string;
  label?: string;
};

export type TranscriptField = {
  label: string;
  value: string;
};

export type TranscriptEntry = {
  id: string;
  role: TranscriptRole;
  kind: TranscriptEntryKind;
  title: string;
  rawType: string;
  isSidechain: boolean;
  isCompactSummary: boolean;
  t?: number;
  text?: string;
  model?: string;
  /** Stable provider usage key used for cost deduplication in transcript stats. */
  usageKey?: string;
  /** Whether this usage belongs to the selected session's aggregate totals. */
  counted?: boolean;
  /** Whether this usage ran in provider fast mode. */
  fast?: 0 | 1;
  toolName?: string;
  tokens?: TranscriptTokens;
  meta?: string[];
  fields?: TranscriptField[];
  images?: TranscriptImage[];
};

export type TranscriptStream = {
  id: string;
  label: string;
  path: string;
  kind: 'main' | 'subagent';
  isSidechain: boolean;
  entries: TranscriptEntry[];
};

export type SessionTranscript = {
  sessionId: string;
  provider: TranscriptProvider;
  streams: TranscriptStream[];
  sourceFiles: number;
  totalEntries: number;
  missingRaw: boolean;
};

export type FileCacheRecord = {
  path: string;
  size: number;
  mtimeMs: number;
  entries: Entry[];
  /** Session ID for this file (one session per JSONL). */
  sessionId?: string;
  /** First user prompt text extracted from the file — used as a session
   * label fallback when Claude's sessions-index.json doesn't cover this
   * session. Truncated to keep transport cost down. */
  firstPrompt?: string;
};

export type CacheFile = {
  version: number;
  files: Record<string, FileCacheRecord>;
};

/**
 * What `/api/data` ships: every request inside a `ROLLUP_BUCKET_MS` window
 * that shares session + model + fast-mode + source, collapsed into one row.
 * Costs are summed from per-request pricing — see `rollupEntries`.
 */
export type UsageRow = {
  /** First request in the bucket. */
  t: number;
  /** Last request in the bucket. */
  te: number;
  /** Requests collapsed into this row. */
  n: number;
  p: string;
  s: string;
  m: string;
  f: 0 | 1;
  src?: 'cc' | 'codex' | 'opencode' | 'pi' | 'omp';
  /** Summed tokens. */
  i: number;
  o: number;
  cc: number;
  cr: number;
  /** Summed USD, split by token type. */
  ci: number;
  co: number;
  cwc: number;
  crc: number;
};
