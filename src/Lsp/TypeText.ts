// What hover shows: types and declarations as Haze source.
//
// Types are printed by the compiler's own serializer (the one its messages
// and interface files use), so hover never disagrees with them. It names a
// module's namespace by its mangled name (`haze_notes_FCKqEDdL_v0_1_0.X`),
// which no source ever writes: a dependency's namespace is shown as the
// module name code imports it by, the module's own as nothing.

import { EVariableMutability } from "../shared/AST";
import { EVariableContext } from "../shared/common";
import { Semantic } from "../Semantic/SemanticTypes";

export class TypeText {
  private readonly namespaces: { pattern: RegExp; shown: string }[] = [];

  constructor(
    private readonly sr: Semantic.Context,
    ownModuleName: string
  ) {
    for (const def of sr.typeDefNodes.getAll()) {
      if (
        def?.variant === Semantic.ENode.NamespaceDatatype &&
        def.isModuleNamespace
      ) {
        const escaped = def.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        this.namespaces.push({
          pattern: new RegExp(`\\b${escaped}\\.`, "g"),
          shown: def.moduleName === ownModuleName ? "" : `${def.moduleName}.`,
        });
      }
    }
  }

  private readable(text: string): string {
    let out = text;
    for (const ns of this.namespaces) {
      out = out.replace(ns.pattern, ns.shown);
    }
    return out;
  }

  private readonly types = new Map<Semantic.TypeUseId, string>();

  type(typeUse: Semantic.TypeUseId): string {
    let text = this.types.get(typeUse);
    if (text === undefined) {
      text = this.readable(Semantic.serializeTypeUse(this.sr, typeUse));
      this.types.set(typeUse, text);
    }
    return text;
  }

  typeDef(typeDef: Semantic.TypeDefId): string {
    return this.readable(Semantic.serializeTypeDef(this.sr, typeDef));
  }

  variable(symbol: Semantic.VariableSymbol, shownType: string | null): string {
    const type =
      shownType ?? (symbol.type !== null ? this.type(symbol.type) : "?");
    switch (symbol.variableContext) {
      case EVariableContext.MemberOfStruct:
        return `${symbol.name}: ${type}`;
      case EVariableContext.FunctionParameter:
      case EVariableContext.ThisReference:
      case EVariableContext.ContextReference:
        return `${symbol.name}: ${type}`;
      default:
        return `${
          symbol.mutability === EVariableMutability.Const ? "const" : "let"
        } ${symbol.name}: ${type}`;
    }
  }

  function(symbol: Semantic.FunctionSymbol): string {
    const fnType = this.sr.typeDefNodes.get(symbol.type);
    // A method shows its struct; a free function's methodOf is the
    // namespace it is declared in, which its name already implies.
    const owner =
      symbol.methodOf !== null &&
      this.sr.typeDefNodes.get(symbol.methodOf).variant ===
        Semantic.ENode.StructDatatype
        ? `${this.typeDef(symbol.methodOf)}.`
        : "";
    if (fnType.variant !== Semantic.ENode.FunctionDatatype) {
      return `fn ${owner}${symbol.name}`;
    }
    const params = fnType.parameters.map((p, i) => {
      const name = symbol.parameterNames[i] ?? `arg${i}`;
      return `${name}${p.optional ? "?" : ""}: ${this.type(p.type)}`;
    });
    if (fnType.vararg) {
      params.push("...");
    }
    return `fn ${owner}${symbol.name}(${params.join(", ")}): ${this.type(
      fnType.returnType
    )}`;
  }

  /** A type named as a value (`String(...)`, `fs.Error.NotFound`). */
  datatype(typeDef: Semantic.TypeDefId): string {
    const def = this.sr.typeDefNodes.get(typeDef);
    switch (def.variant) {
      case Semantic.ENode.StructDatatype:
        return `struct ${this.typeDef(typeDef)}`;
      case Semantic.ENode.EnumDatatype:
        return `enum ${this.typeDef(typeDef)}`;
      case Semantic.ENode.NamespaceDatatype:
        return def.isModuleNamespace
          ? `module ${def.moduleName}`
          : `namespace ${this.typeDef(typeDef)}`;
      case Semantic.ENode.TypeAliasDatatype:
        return `type ${this.typeDef(typeDef)}`;
      default:
        return this.typeDef(typeDef);
    }
  }
}

export function codeBlock(lines: string[]): string {
  return ["```haze", ...lines, "```"].join("\n");
}
