// Completion requests on the analysis side: the text the analysis reads,
// with the completion placeholder (src/Semantic/Completion.ts) written over
// the identifier at the cursor.

import { COMPLETION_PLACEHOLDER } from "../Semantic/Completion";
import type { SourceLoc } from "../shared/Errors";

/** The most items one answer lists; the editor asks again as you type. */
export const COMPLETION_LIMIT = 100;

const IDENT_PART = /[A-Za-z0-9_]/;
const DIGIT = /[0-9]/;

export type PlaceholderEdit = {
  /** The file's text with the placeholder in place of the identifier. */
  text: string;
  /** What was typed of the identifier before the cursor. */
  prefix: string;
  /** Where the placeholder stands, as the compiler counts. */
  at: NonNullable<SourceLoc>;
};

/**
 * Writes the placeholder over the identifier the cursor is in or right
 * after (or at the cursor, when it is in none). Null inside a number.
 */
export function placeholderEdit(
  filepath: string,
  text: string,
  offset: number
): PlaceholderEdit | null {
  let start = offset;
  while (start > 0 && IDENT_PART.test(text[start - 1])) {
    start--;
  }
  let end = offset;
  while (end < text.length && IDENT_PART.test(text[end])) {
    end++;
  }
  if (start < end && DIGIT.test(text[start])) {
    return null;
  }
  const lineStart = text.lastIndexOf("\n", start - 1) + 1;
  let line = 1;
  for (let i = text.indexOf("\n"); i !== -1 && i < start; ) {
    line++;
    i = text.indexOf("\n", i + 1);
  }
  // Columns are code points (Index.ts, offsetOfLoc).
  const column = [...text.slice(lineStart, start)].length;
  return {
    text: text.slice(0, start) + COMPLETION_PLACEHOLDER + text.slice(end),
    prefix: text.slice(start, offset),
    at: { filename: filepath, start: { line: line, column: column } },
  };
}
