export const MEMORY_CATEGORIES = [
  "PROJECT_RULES",
  "ARCHITECTURE",
  "CONSTRAINTS",
  "CONFIG_VALUES",
  "NAMING",
] as const;

export type MemoryCategory = (typeof MEMORY_CATEGORIES)[number];

export const SEARCH_SOURCES = [
  "memory",
  "message",
  "git_commit",
  "primer",
  "note",
] as const;

export type SearchSource = (typeof SEARCH_SOURCES)[number];

export const NOTE_FILTERS = [
  "all",
  "active",
  "pending",
  "ready",
  "dismissed",
] as const;

export type NoteFilter = (typeof NOTE_FILTERS)[number];

export interface MemoryRecord {
  readonly id: number;
  readonly category: string;
  readonly content: string;
  readonly status: string;
  readonly updatedAt: number;
}

export interface NoteRecord {
  readonly id: number;
  readonly type: string;
  readonly status: string;
  readonly content: string;
  readonly surfaceCondition: string | null;
  readonly readyReason: string | null;
  readonly updatedAt: number;
}

export interface SearchHit {
  readonly source: SearchSource;
  readonly id: string;
  readonly title: string;
  readonly snippet: string;
  readonly timestampMs: number | null;
}

export type MemoryActionInput =
  | { readonly action: "write"; readonly category: MemoryCategory; readonly content: string }
  | { readonly action: "update"; readonly ids: readonly number[]; readonly content: string; readonly category?: MemoryCategory }
  | { readonly action: "archive"; readonly ids: readonly number[]; readonly superseded_by?: number }
  | { readonly action: "merge"; readonly ids: readonly number[]; readonly category: MemoryCategory; readonly content: string }
  | { readonly action: "get"; readonly ids: readonly number[] };

export interface MemoryActionResult {
  readonly ok: boolean;
  readonly id?: number;
  readonly created?: boolean;
  readonly affectedCount?: number;
  readonly memories?: readonly MemoryRecord[];
  readonly error?: string;
}

export type NoteActionInput =
  | { readonly action: "write"; readonly content: string; readonly surface_condition?: string; readonly session_id?: string }
  | { readonly action: "read"; readonly filter?: NoteFilter; readonly limit?: number; readonly offset?: number; readonly session_id?: string }
  | { readonly action: "update"; readonly note_ids: readonly number[]; readonly content?: string; readonly surface_condition?: string }
  | { readonly action: "dismiss"; readonly note_ids: readonly number[] };

export interface NoteActionResult {
  readonly ok: boolean;
  readonly note?: NoteRecord;
  readonly notes?: readonly NoteRecord[];
  readonly dismissedCount?: number;
  readonly error?: string;
}

export interface SearchInput {
  readonly query: string;
  readonly limit?: number;
  readonly from?: string;
  readonly to?: string;
  readonly sources?: readonly SearchSource[];
}

export interface SearchResult {
  readonly results: readonly SearchHit[];
}

export interface ExpandInput {
  readonly spill_id?: string;
  readonly session_id?: string;
  readonly message?: number;
  readonly start?: number;
  readonly end?: number;
}

export interface ExpandResult {
  readonly ok: boolean;
  readonly content?: string;
  readonly error?: string;
}

export interface BootstrapResult {
  readonly projectIdentity: string;
  readonly text: string;
  readonly memoryCount: number;
  readonly readyNoteCount: number;
  readonly userProfileCount: number;
}

export interface StatusResult {
  readonly projectIdentity: string;
  readonly dbPath: string;
  readonly dbExists: boolean;
  readonly activeMemories: number;
  readonly pendingSmartNotes: number;
  readonly readySmartNotes: number;
  readonly activeSessionNotes: number;
  readonly activePrimers: number;
  readonly userProfileEntries: number;
  readonly indexedMessages: number;
  readonly lastDreamFinishedAt: number | null;
}

export function assertNever(value: never): never {
  throw new Error(`Unexpected variant: ${JSON.stringify(value)}`);
}
