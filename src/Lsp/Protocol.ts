// Messages between the language server's protocol thread (Server.ts) and its
// analysis worker (AnalysisWorker.ts), and the index the worker hands over.
//
// Everything a result says about a file is said for one version of its text:
// `version` for a document open in the editor, null for a file read from
// disk (then `textHash` identifies the text). Locations are UTF-16 offsets
// into that text, so the protocol thread carries them across the edits made
// since (EditLog.ts) without the text itself; `range` gives the same span as
// line and character for a file nobody has open.

import { createHash } from "node:crypto";
import type { CompletionItem } from "../Semantic/Completion";
import type { LineChar } from "./EditLog";

export type TextVersion = {
  path: string;
  /** The editor's version of an open document; null: read from disk. */
  version: number | null;
  textHash: string;
};

export type Span = {
  start: number;
  end: number;
  range: { start: LineChar; end: LineChar };
};

export type Location = TextVersion & { span: Span };

export type IndexEntry = {
  /** The identifier this entry answers for. */
  start: number;
  end: number;
  /** Markdown, or null when there is nothing to show. */
  hover: string | null;
  definitions: Location[];
};

export type FileIndex = TextVersion & {
  /** Sorted by start, never overlapping. */
  entries: IndexEntry[];
  /**
   * False when the analysis stopped at an error: then only what it
   * elaborated before is in here, and the last complete index of the file
   * still answers for the rest.
   */
  complete: boolean;
};

export enum Severity {
  Error = 1,
  Warning = 2,
}

export type FileDiagnostic = {
  span: Span;
  severity: Severity;
  message: string;
  code?: string;
  related: { location: Location; message: string }[];
};

/**
 * What one module's analysis found in one file. A file can hear from several
 * modules (its own, and a dependent that instantiates its generic code), so
 * each module's diagnostics replace only that module's earlier ones.
 */
export type FileDiagnostics = TextVersion & {
  /** The module whose analysis reported them. */
  owner: string;
  diagnostics: FileDiagnostic[];
};

export type ToWorker =
  | { type: "open"; path: string; text: string; version: number }
  | { type: "change"; path: string; text: string; version: number }
  | { type: "close"; path: string }
  | { type: "diskChanged"; paths: string[] }
  /**
   * Completion at a UTF-16 offset of an open document's `version`; answered
   * by a "completion" message with the same id, null when cancelled or when
   * the text moved on.
   */
  | {
      type: "complete";
      id: number;
      path: string;
      offset: number;
      version: number;
    }
  /** The editor no longer wants the answer to completion `id`. */
  | { type: "cancelCompletion"; id: number };

export type CompletionList = {
  items: CompletionItem[];
  /** More candidates exist than were listed: ask again as the user types. */
  incomplete: boolean;
};

export type FromWorker =
  | {
      type: "results";
      /** Indexes replace the previous index of their file. */
      indexes: FileIndex[];
      /** Diagnostics replace their owner's earlier ones for their file. */
      diagnostics: FileDiagnostics[];
    }
  | { type: "completion"; id: number; list: CompletionList | null }
  | { type: "log"; message: string }
  | { type: "progress"; state: "begin" | "report" | "end"; message: string }
  /** Nothing is dirty and nothing is running (tests wait for it). */
  | { type: "idle" };

/** A stable hash of a text. */
export function hashText(text: string): string {
  return createHash("sha1").update(text).digest("base64url");
}
