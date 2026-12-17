// Code completion, as the elaborator sees it.
//
// The language server writes a placeholder identifier at the cursor
// (src/Lsp/Completion.ts) and runs the normal analysis with a probe set on
// the elaborator. Where elaboration meets the placeholder -- a bare name in
// an expression, a name in a type position, or a member access -- the
// elaborator lists what is valid there, in that context, and throws the list
// as a CompletionResult, which ends the analysis. Nothing else changes: a
// build never sets a probe, and every check is `probe !== null` first.

import type { SourceLoc } from "../shared/Errors";

export type CompletionItemKind =
  | "field"
  | "method"
  | "function"
  | "variable"
  | "constant"
  | "struct"
  | "enum"
  | "enumMember"
  | "typeAlias"
  | "namespace"
  | "typeParameter"
  | "primitive"
  | "keyword";

export type CompletionItem = {
  label: string;
  kind: CompletionItemKind;
  /** A type or signature, when the elaborator already has it. */
  detail: string | null;
};

/** Where the placeholder stands. */
export type CompletionPosition = "expression" | "type";

/** The name the language server writes at the cursor. */
export const COMPLETION_PLACEHOLDER = "__hz_completion_cursor__";

/**
 * Whether a candidate fits what was typed: the typed characters in order,
 * case-insensitively, the first one at the start. An empty prefix takes
 * everything.
 */
export function completionMatches(prefix: string, label: string): boolean {
  if (prefix.length === 0) {
    return true;
  }
  const p = prefix.toLowerCase();
  const l = label.toLowerCase();
  if (l[0] !== p[0]) {
    return false;
  }
  let at = 1;
  for (let i = 1; i < p.length; i++) {
    at = l.indexOf(p[i], at);
    if (at === -1) {
      return false;
    }
    at++;
  }
  return true;
}

/**
 * One completion request's state on the elaborator. Candidates are filtered
 * as they are offered, so a scope with thousands of names costs one test
 * each, and offering stops at `limit`: the list is then marked incomplete
 * and the editor asks again as the user types.
 */
export class CompletionProbe {
  readonly items: CompletionItem[] = [];
  private readonly seen = new Set<string>();
  /** True once `limit` items are in: the rest was not looked at. */
  full = false;

  constructor(
    readonly prefix: string,
    readonly limit: number,
    /** Where the placeholder is; names declared after it are not in scope. */
    readonly at: SourceLoc
  ) {}

  /**
   * Offers a candidate; the first offer of a label wins (inner scopes are
   * walked first, so a shadowed name is offered as the inner one).
   */
  offer(
    label: string,
    kind: CompletionItemKind,
    detail: () => string | null = () => null
  ) {
    if (this.full || this.seen.has(label)) {
      return;
    }
    if (label === COMPLETION_PLACEHOLDER || label.startsWith("__")) {
      return;
    }
    if (!completionMatches(this.prefix, label)) {
      return;
    }
    this.seen.add(label);
    this.items.push({ label, kind, detail: detail() });
    if (this.items.length >= this.limit) {
      this.full = true;
    }
  }

  result(position: CompletionPosition): CompletionResult {
    return new CompletionResult(this.items, this.full, position);
  }
}

/** Thrown by the elaborator when it met the placeholder (see above). */
export class CompletionResult {
  constructor(
    readonly items: CompletionItem[],
    /** More candidates exist than were listed. */
    readonly incomplete: boolean,
    readonly position: CompletionPosition
  ) {}
}
