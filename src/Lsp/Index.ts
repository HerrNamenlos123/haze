// The per-file index of an analyzed module: for every identifier the
// analysis elaborated, what hover shows and where its definition is.
//
// It is built from the Semantic context right after the analysis, then the
// context is dropped (a large module's context is hundreds of MB), so hover
// and definition are answered without the compiler.
//
// A node's source span starts at its first token and "ends" at the START of
// its last token (Parser.ts loc(); the native parser matches it), so the
// identifier a node stands for is found in the text: at the start or at the
// end of its span, and only if the text there is the node's own name. A
// declaration's span starts at the declaration (`let`, `fn`, attributes), so
// its name is the first identifier with that name from there on.
//
// Two kinds of names leave no node of their own behind: the types written in
// annotations (`x: Foo`, `): Foo`) and enum values (`Color.Red` elaborates to
// the enum's one shared literal node, Elaborate.ts enum member access). For
// annotations, the declaration's resolved type says which named types it
// contains, and each is found by its exact name in the declaration's own
// annotation text. Enum values at their uses are not indexed.

import { EVariableContext } from "../shared/common";
import type { SourceLoc } from "../shared/Errors";
import type { NotTextAt } from "../shared/Text";
import { Semantic } from "../Semantic/SemanticTypes";
import type { LineTable } from "./EditLog";
import type { FileIndex, IndexEntry, Location, Span } from "./Protocol";
import { codeBlock, TypeText } from "./TypeText";

export type SourceText = {
  path: string;
  text: string;
  /** The editor's version, or null when read from disk. */
  version: number | null;
  hash: string;
  lines: LineTable;
  /**
   * Where a file read from disk stops being UTF-8, or null. `text` is then a
   * lossy decode, for the editor's features; the build refuses the file.
   */
  notTextAt: NotTextAt | null;
};

/** How far from a declaration's start its name is looked for. */
const DECLARATION_NAME_WINDOW = 2000;
/** The most instantiations one hover lists. */
const MAX_HOVERS = 8;

const IDENT_START = /[A-Za-z_]/;
const IDENT_PART = /[A-Za-z0-9_]/;

/**
 * The UTF-16 offset of a SourceLoc position: lines count from 1, columns are
 * code points from 0 (the native lexer counts the first byte of every UTF-8
 * sequence).
 */
export function offsetOfLoc(
  source: SourceText,
  line: number,
  column: number
): number | null {
  const lineIndex = line - 1;
  if (lineIndex < 0 || lineIndex >= source.lines.lineCount) {
    return null;
  }
  const lineText = source.lines.lineText(lineIndex);
  let unit = 0;
  for (let cp = 0; cp < column; cp++) {
    if (unit >= lineText.length) {
      return null;
    }
    const c = lineText.charCodeAt(unit);
    unit += c >= 0xd8_00 && c <= 0xdb_ff ? 2 : 1;
  }
  return source.lines.starts[lineIndex] + unit;
}

/** The identifier starting exactly at `offset`, if one does. */
function identifierAt(text: string, offset: number) {
  if (
    offset < 0 ||
    offset >= text.length ||
    !IDENT_START.test(text[offset]) ||
    (offset > 0 && IDENT_PART.test(text[offset - 1]))
  ) {
    return null;
  }
  let end = offset + 1;
  while (end < text.length && IDENT_PART.test(text[end])) {
    end++;
  }
  return { start: offset, end: end, name: text.slice(offset, end) };
}

/** The first identifier `name` at or after `from`, within the window. */
function findIdentifier(text: string, from: number, name: string) {
  let at = text.indexOf(name, from);
  while (at >= 0 && at < from + DECLARATION_NAME_WINDOW) {
    const ident = identifierAt(text, at);
    if (ident && ident.name === name) {
      return ident;
    }
    at = text.indexOf(name, at + 1);
  }
  return null;
}

export function spanOf(source: SourceText, start: number, end: number): Span {
  return {
    start: start,
    end: end,
    range: {
      start: source.lines.positionAt(start),
      end: source.lines.positionAt(end),
    },
  };
}

export function locationOf(
  source: SourceText,
  start: number,
  end: number
): Location {
  return {
    path: source.path,
    version: source.version,
    textHash: source.hash,
    span: spanOf(source, start, end),
  };
}

type Entry = {
  start: number;
  end: number;
  hovers: string[];
  definitions: Map<string, Location>;
};

export class IndexBuilder {
  private readonly text: TypeText;
  private readonly entries = new Map<string, Map<number, Entry>>();
  /** A union value's narrowing cast, by the expression it narrows. */
  private readonly narrowedBy = new Map<
    Semantic.ExprId,
    Semantic.UnionToValueCastExpr
  >();

  constructor(
    private readonly sr: Semantic.Context,
    ownModuleName: string,
    /** The module's own files: the ones indexed. */
    private readonly files: Map<string, SourceText>,
    /** Any file a definition may be in (own files and dependencies). */
    private readonly textOf: (path: string) => SourceText | undefined
  ) {
    this.text = new TypeText(sr, ownModuleName);
  }

  build(complete: boolean): FileIndex[] {
    const exprs = this.sr.exprNodes.getAll();
    exprs.forEach((expr) => {
      if (expr?.variant === Semantic.ENode.UnionToValueCastExpr) {
        this.narrowedBy.set(expr.expr, expr);
      }
    });
    exprs.forEach((expr, id) => {
      if (expr) {
        this.expression(expr, id as Semantic.ExprId);
      }
    });
    for (const symbol of this.sr.symbolNodes.getAll()) {
      if (symbol) {
        this.declaration(symbol);
      }
    }

    const result: FileIndex[] = [];
    for (const source of this.files.values()) {
      const byStart = this.entries.get(source.path);
      const entries: IndexEntry[] = [...(byStart?.values() ?? [])]
        .sort((a, b) => a.start - b.start)
        .map((e) => ({
          start: e.start,
          end: e.end,
          hover:
            e.hovers.length > 0
              ? codeBlock(e.hovers.slice(0, MAX_HOVERS))
              : null,
          definitions: [...e.definitions.values()],
        }));
      result.push({
        path: source.path,
        version: source.version,
        textHash: source.hash,
        entries: entries,
        complete: complete,
      });
    }
    return result;
  }

  /** The identifier `name` at the start or the end of `loc`, in an own file. */
  private tokenAt(loc: SourceLoc, name: string) {
    if (!loc) {
      return null;
    }
    const source = this.files.get(loc.filename);
    if (!source) {
      return null;
    }
    for (const at of [loc.start, loc.end]) {
      if (!at) {
        continue;
      }
      const offset = offsetOfLoc(source, at.line, at.column);
      if (offset === null) {
        continue;
      }
      const ident = identifierAt(source.text, offset);
      if (ident && ident.name === name) {
        return { source: source, start: ident.start, end: ident.end };
      }
    }
    return null;
  }

  /** Where `name` is declared: the first `name` from loc's start on. */
  private declaredAt(loc: SourceLoc, name: string): Location | null {
    if (!loc) {
      return null;
    }
    const source = this.textOf(loc.filename);
    if (!source) {
      return null;
    }
    const from = offsetOfLoc(source, loc.start.line, loc.start.column);
    if (from === null) {
      return null;
    }
    const ident = findIdentifier(source.text, from, name);
    return ident ? locationOf(source, ident.start, ident.end) : null;
  }

  private add(
    token: { source: SourceText; start: number; end: number } | null,
    hover: string | null,
    definition: Location | null
  ) {
    if (!token) {
      return;
    }
    let byStart = this.entries.get(token.source.path);
    if (!byStart) {
      byStart = new Map();
      this.entries.set(token.source.path, byStart);
    }
    let entry = byStart.get(token.start);
    if (!entry) {
      entry = {
        start: token.start,
        end: token.end,
        hovers: [],
        definitions: new Map(),
      };
      byStart.set(token.start, entry);
    }
    if (hover !== null && !entry.hovers.includes(hover)) {
      entry.hovers.push(hover);
    }
    if (definition) {
      entry.definitions.set(
        `${definition.path}:${definition.span.start}`,
        definition
      );
    }
  }

  private symbolReference(
    loc: SourceLoc,
    symbolId: Semantic.SymbolId,
    shownName: string,
    narrowed: Semantic.TypeUseId | null
  ) {
    const symbol = this.sr.symbolNodes.get(symbolId);
    if (symbol.variant === Semantic.ENode.VariableSymbol) {
      let hover = this.text.variable(symbol, null);
      if (narrowed !== null && symbol.type !== null) {
        const shown = this.text.type(narrowed);
        const declared = this.text.type(symbol.type);
        hover =
          shown === declared
            ? `${symbol.name}: ${shown}`
            : `${symbol.name}: ${shown}\n// narrowed from ${declared}`;
      }
      this.add(
        this.tokenAt(loc, shownName),
        hover,
        this.declaredAt(symbol.sourceloc, symbol.name)
      );
    } else if (symbol.variant === Semantic.ENode.FunctionSymbol) {
      this.add(
        this.tokenAt(loc, shownName),
        this.text.function(symbol),
        this.declaredAt(symbol.sourceloc, symbol.name)
      );
    }
  }

  private expression(expr: Semantic.Expression, id: Semantic.ExprId) {
    switch (expr.variant) {
      case Semantic.ENode.SymbolValueExpr: {
        const symbol = this.sr.symbolNodes.get(expr.symbol);
        const name =
          expr.aliasedVia ??
          (symbol.variant === Semantic.ENode.VariableSymbol ||
          symbol.variant === Semantic.ENode.FunctionSymbol
            ? symbol.name
            : null);
        if (name !== null) {
          this.symbolReference(
            expr.sourceloc,
            expr.symbol,
            name,
            this.narrowedBy.get(id)?.type ?? null
          );
        }
        break;
      }

      case Semantic.ENode.CallableExpr: {
        const symbol = this.sr.symbolNodes.get(expr.functionSymbol);
        if (symbol.variant === Semantic.ENode.FunctionSymbol) {
          this.symbolReference(
            expr.sourceloc,
            expr.functionSymbol,
            symbol.name,
            null
          );
        }
        break;
      }

      case Semantic.ENode.MemberAccessExpr: {
        const token = this.tokenAt(expr.sourceloc, expr.memberName);
        if (!token) {
          break;
        }
        const member = this.structMember(expr.expr, expr.memberName);
        const narrowed = this.narrowedBy.get(id)?.type ?? expr.type;
        this.add(
          token,
          `${expr.memberName}: ${this.text.type(narrowed)}`,
          member ? this.declaredAt(member.sourceloc, member.name) : null
        );
        break;
      }

      case Semantic.ENode.DatatypeAsValueExpr: {
        const typeDef = this.sr.typeUseNodes.get(expr.type).type;
        this.typeReference(expr.sourceloc, typeDef);
        break;
      }

      case Semantic.ENode.StructLiteralExpr: {
        const typeDef = this.sr.typeUseNodes.get(expr.type).type;
        this.typeReference(expr.sourceloc, typeDef);
        break;
      }

      case Semantic.ENode.LiteralExpr: {
        if (expr.literal.type !== "enum") {
          break;
        }
        const enumType = this.sr.typeDefNodes.get(expr.literal.enumType);
        const token = this.tokenAt(expr.sourceloc, expr.literal.valueName);
        if (!token || enumType.variant !== Semantic.ENode.EnumDatatype) {
          break;
        }
        this.add(
          token,
          `${this.text.typeDef(expr.literal.enumType)}.${expr.literal.valueName}`,
          this.enumValueAt(enumType, expr.literal.valueName)
        );
        break;
      }

      default:
        break;
    }
  }

  /** A type named in code: its name token, its declaration. */
  private typeReference(loc: SourceLoc, typeDefId: Semantic.TypeDefId) {
    const def = this.sr.typeDefNodes.get(typeDefId);
    if (
      def.variant !== Semantic.ENode.StructDatatype &&
      def.variant !== Semantic.ENode.EnumDatatype
    ) {
      return;
    }
    if (def.variant === Semantic.ENode.StructDatatype && def.anonymous) {
      return;
    }
    this.add(
      this.tokenAt(loc, def.name),
      this.text.datatype(typeDefId),
      this.declaredAt(def.sourceloc, def.name)
    );
  }

  private enumValueAt(
    enumType: Semantic.EnumDatatypeDef,
    valueName: string
  ): Location | null {
    // The enum's own name comes first, then its values.
    const enumName = this.declaredAt(enumType.sourceloc, enumType.name);
    if (!enumName) {
      return null;
    }
    const source = this.textOf(enumName.path);
    if (!source) {
      return null;
    }
    const ident = findIdentifier(source.text, enumName.span.end, valueName);
    return ident ? locationOf(source, ident.start, ident.end) : null;
  }

  /** The field `name` of the struct an expression has, if it is one. */
  private structMember(objectExpr: Semantic.ExprId, name: string) {
    const object = this.sr.exprNodes.get(objectExpr);
    const typeDef = this.sr.typeDefNodes.get(
      this.sr.typeUseNodes.get(object.type).type
    );
    if (typeDef.variant !== Semantic.ENode.StructDatatype) {
      return null;
    }
    for (const memberId of typeDef.members) {
      const member = this.sr.symbolNodes.get(memberId);
      if (
        member.variant === Semantic.ENode.VariableSymbol &&
        member.name === name
      ) {
        return member;
      }
    }
    return null;
  }

  /** The named types (structs, enums) a type is made of, outside in. */
  private namedTypes(
    typeUse: Semantic.TypeUseId,
    out: Set<Semantic.TypeDefId>,
    depth = 0
  ) {
    if (depth > 16) {
      return;
    }
    const id = this.sr.typeUseNodes.get(typeUse).type;
    const def = this.sr.typeDefNodes.get(id);
    const next = (t: Semantic.TypeUseId) => this.namedTypes(t, out, depth + 1);
    switch (def.variant) {
      case Semantic.ENode.StructDatatype:
        if (!def.anonymous) {
          out.add(id);
        }
        for (const g of def.generics) {
          const arg = this.sr.exprNodes.get(g);
          if (arg.variant === Semantic.ENode.DatatypeAsValueExpr) {
            next(arg.type);
          }
        }
        return;
      case Semantic.ENode.EnumDatatype:
        out.add(id);
        return;
      case Semantic.ENode.TypeAliasDatatype:
        next(def.targetType);
        return;
      case Semantic.ENode.DynamicArrayDatatype:
      case Semantic.ENode.FixedArrayDatatype:
      case Semantic.ENode.SliceDatatype:
        next(def.datatype);
        return;
      case Semantic.ENode.UntaggedUnionDatatype:
        def.members.forEach(next);
        return;
      case Semantic.ENode.TaggedUnionDatatype:
        for (const m of def.members) {
          next(m.type);
        }
        return;
      case Semantic.ENode.ReactiveDatatype:
      case Semantic.ENode.ComputedDatatype:
      case Semantic.ENode.ShallowReactiveDatatype:
        next(def.wrappedType);
        return;
      default:
        return;
    }
  }

  /**
   * The named types of `typeUses`, wherever their exact names appear in
   * [from, to) of an own file: a declaration's annotation.
   */
  private annotation(
    source: SourceText,
    from: number,
    to: number,
    typeUses: Semantic.TypeUseId[]
  ) {
    const named = new Set<Semantic.TypeDefId>();
    for (const t of typeUses) {
      this.namedTypes(t, named);
    }
    for (const id of named) {
      const def = this.sr.typeDefNodes.get(id);
      if (
        def.variant !== Semantic.ENode.StructDatatype &&
        def.variant !== Semantic.ENode.EnumDatatype
      ) {
        continue;
      }
      let at = source.text.indexOf(def.name, from);
      while (at >= 0 && at < to) {
        const ident = identifierAt(source.text, at);
        if (ident && ident.name === def.name && ident.end <= to) {
          this.add(
            { source: source, start: ident.start, end: ident.end },
            this.text.datatype(id),
            this.declaredAt(def.sourceloc, def.name)
          );
        }
        at = source.text.indexOf(def.name, at + 1);
      }
    }
  }

  /** The end of the line `offset` is on. */
  private lineEnd(source: SourceText, offset: number) {
    const end = source.text.indexOf("\n", offset);
    return end < 0 ? source.text.length : end;
  }

  private declaration(symbol: Semantic.Symbol) {
    switch (symbol.variant) {
      case Semantic.ENode.VariableSymbol: {
        if (
          symbol.variableContext === EVariableContext.ThisReference ||
          symbol.variableContext === EVariableContext.ContextReference
        ) {
          return;
        }
        const at = this.declaredAt(symbol.sourceloc, symbol.name);
        const source = at ? this.files.get(at.path) : undefined;
        if (at && source) {
          this.add(
            { source: source, start: at.span.start, end: at.span.end },
            this.text.variable(symbol, null),
            at
          );
          if (symbol.type !== null) {
            this.annotation(
              source,
              at.span.end,
              this.lineEnd(source, at.span.end),
              [symbol.type]
            );
          }
        }
        return;
      }
      case Semantic.ENode.FunctionSymbol: {
        const at = this.declaredAt(symbol.sourceloc, symbol.name);
        const source = at ? this.files.get(at.path) : undefined;
        if (at && source) {
          this.add(
            { source: source, start: at.span.start, end: at.span.end },
            this.text.function(symbol),
            at
          );
          const fnType = this.sr.typeDefNodes.get(symbol.type);
          if (fnType.variant === Semantic.ENode.FunctionDatatype) {
            // The signature: from the name to its body (or its end).
            const body = source.text.indexOf("{", at.span.end);
            const end = body < 0 ? this.lineEnd(source, at.span.end) : body;
            this.annotation(source, at.span.end, end, [fnType.returnType]);
          }
        }
        return;
      }
      case Semantic.ENode.TypeDefSymbol: {
        const def = this.sr.typeDefNodes.get(symbol.datatype);
        if (
          (def.variant === Semantic.ENode.StructDatatype && !def.anonymous) ||
          def.variant === Semantic.ENode.EnumDatatype
        ) {
          const at = this.declaredAt(def.sourceloc, def.name);
          const source = at ? this.files.get(at.path) : undefined;
          if (at && source) {
            this.add(
              { source: source, start: at.span.start, end: at.span.end },
              this.text.datatype(symbol.datatype),
              at
            );
          }
        }
        return;
      }
      default:
        return;
    }
  }
}
