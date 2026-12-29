import { OutputWriter } from "../Codegen/OutputWriter";
import { Semantic } from "../Semantic/SemanticTypes";
import {
  type ASTMetaAnnotationItem,
  EDatatypeMutability,
  EExternLanguage,
  EOverloadedOperator,
  EStorageClass,
  EVariableMutability,
} from "../shared/AST";
import {
  EPrimitive,
  EStructCrossthread,
  type LiteralValue,
  primitiveToString,
  realLiteralText,
} from "../shared/common";
import { getModuleGlobalNamespaceName } from "../shared/Config";
import { join } from "node:path";
import {
  assert,
  formatSourceLoc,
  InternalError,
  type SourceLoc,
} from "../shared/Errors";
import {
  Collect,
  type CollectionContext,
  funcSymHasParameterPack,
  printCollectedDatatype,
  printCollectedExpr,
} from "./SymbolCollection";

/**
 * `[[json.ignore, ui.label="Title"]] ` -- annotations written back out as the
 * source they were parsed from, since the consumer re-parses this text. "" for
 * none, so it can be prepended unconditionally.
 */
function serializeAnnotations(annotations: ASTMetaAnnotationItem[]): string {
  if (annotations.length === 0) {
    return "";
  }
  const items = annotations.map((a) =>
    a.value === null ? a.key : `${a.key}=${serializeAnnotationValue(a.value)}`
  );
  return `[[${items.join(", ")}]] `;
}

/** An annotation value is always a plain literal (see `metaAnnotationItem`). */
function serializeAnnotationValue(value: LiteralValue): string {
  switch (value.type) {
    case EPrimitive.str:
    case EPrimitive.cstr:
    case EPrimitive.ccstr:
      return (value.prefix ?? "") + JSON.stringify(value.value);
    case EPrimitive.bool:
      return value.value ? "true" : "false";
    case EPrimitive.f32:
    case EPrimitive.f64:
    case EPrimitive.real:
      // `3.0` must not come back as the int `3`: getAttribute<real> would
      // then see a different type than the producer did.
      return realLiteralText(value.value);
    case EPrimitive.Regex:
      return `r"${value.pattern}"${[...value.flags].join("")}`;
    case EPrimitive.i8:
    case EPrimitive.i16:
    case EPrimitive.i32:
    case EPrimitive.i64:
    case EPrimitive.u8:
    case EPrimitive.u16:
    case EPrimitive.u32:
    case EPrimitive.u64:
    case EPrimitive.usize:
    case EPrimitive.int:
      return `${value.value}`;
    default:
      throw new InternalError(
        `Cannot export an annotation value of kind '${value.type === "enum" ? "enum" : primitiveToString(value.type)}'`
      );
  }
}

function isSourceLocationDefaultValue(
  sr: Semantic.Context,
  exprId: Semantic.ExprId
): boolean {
  let id = exprId;
  for (;;) {
    const expr = sr.exprNodes.get(id);
    if (expr.variant === Semantic.ENode.ExplicitCastExpr) {
      id = expr.expr;
    } else if (expr.variant === Semantic.ENode.StructLiteralExpr) {
      const typeUse = sr.typeUseNodes.get(expr.type);
      const typeDef = sr.typeDefNodes.get(typeUse.type);
      return (
        typeDef.variant === Semantic.ENode.StructDatatype &&
        typeDef.name === "hzstd_source_location_t"
      );
    } else {
      return false;
    }
  }
}

// `immediate` is part of a function's contract: importers must see it so
// their call sites get the stack env and the narrowing.
function paramIsImmediate(
  sr: Semantic.Context,
  fn: Semantic.FunctionSymbol,
  index: number
): boolean {
  return fn.parameterImmediate?.[index] === true;
}

function nsOpenLine(ns: {
  pretty: string;
  isModuleNamespace: boolean;
  moduleName: string;
  moduleVersion: string;
  moduleId: string;
}): string {
  if (ns.isModuleNamespace) {
    return `module_namespace ${ns.moduleName} "${ns.moduleVersion}" "${ns.moduleId}" {`;
  }
  return `namespace ${ns.pretty} {`;
}

export function ExportCollectedTypeDefAlias(
  sr: Semantic.Context,
  typedefId: Collect.TypeDefId,
  nested: boolean
) {
  const typedef = sr.cc.typeDefNodes.get(typedefId);
  assert(typedef.variant === Collect.ENode.AliasDef);
  const generics = typedef.generics.map((g) => {
    const symbol = sr.cc.symbolNodes.get(g);
    assert(symbol.variant === Collect.ENode.GenericTypeParameterSymbol);
    return symbol.name;
  });
  const genericsString = generics.length > 0 ? `<${generics.join(", ")}>` : "";

  const alias = new OutputWriter(4);
  // console.error(typedef.name);

  if (sr.cc.config.name !== "haze-stdlib") {
    const moduleName = getModuleGlobalNamespaceName(
      sr.cc.config.name,
      sr.cc.config.version,
      sr.cc.config.id
    );
    // alias.writeLine(`namespace ${moduleName} {`).pushIndent();
    // console.log("1", moduleName);
  }

  const namespaces = getNamespacesFromTypeDefSymbol(sr.cc, typedefId);
  for (const ns of namespaces.slice(0, -1)) {
    alias.writeLine(`namespace ${ns} {`).pushIndent();
    // console.log("2", ns);
  }

  if (typedef.sourceloc) {
    alias
      .writeLine(
        `#source ${JSON.stringify(formatSourceLoc(typedef.sourceloc))} {`
      )
      .pushIndent();
  }

  // printCollectedDatatype produces raw source names (e.g. "renderer.gfx.Renderer").
  // In a consumer module, the import symbol is the versioned name (e.g.
  // "renderer_v0_0_1"), so we replace every "moduleName." prefix that came
  // from an imported module with its versioned equivalent.
  let aliasBody = printCollectedDatatype(sr.cc, typedef.target);
  for (const typeDef of sr.typeDefNodes.getAll()) {
    if (
      typeDef &&
      typeDef.variant === Semantic.ENode.NamespaceDatatype &&
      typeDef.isModuleNamespace &&
      typeDef.moduleName !== sr.cc.config.name
    ) {
      const shortName = typeDef.moduleName;
      const versionedName = getModuleGlobalNamespaceName(
        typeDef.moduleName,
        typeDef.moduleVersion,
        typeDef.moduleId
      );
      aliasBody = aliasBody.replaceAll(shortName + ".", versionedName + ".");
    }
  }

  // Which keyword the alias was written with is load-bearing across the
  // boundary, not cosmetic: the consumer re-parses this text, and `type`
  // carries the check that the target is a datatype. Emitting `type` for an
  // alias to a function or a global would make the consumer reject a
  // declaration the producer accepted.
  alias.writeLine(
    (typedef.typeOnly ? "type " : "alias ") +
      typedef.name +
      genericsString +
      " = " +
      aliasBody +
      ";"
  );

  if (typedef.sourceloc) {
    alias.popIndent().writeLine("}");
  }

  for (const ns of namespaces.slice(0, -1)) {
    alias.popIndent().writeLine("}");
  }

  if (sr.cc.config.name !== "haze-stdlib") {
    // alias.popIndent().writeLine(`}`);
  }

  return alias;
}

export function ExportTypeDef(
  sr: Semantic.Context,
  typedefId: Semantic.TypeDefId,
  nested: boolean
): string {
  const file = new OutputWriter(4);
  const typedef = sr.typeDefNodes.get(typedefId);
  switch (typedef.variant) {
    case Semantic.ENode.StructDatatype: {
      if (typedef.sourceloc) {
        file
          .writeLine(
            `#source ${JSON.stringify(formatSourceLoc(typedef.sourceloc))} {`
          )
          .pushIndent();
      }
      const namespaces = Semantic.getNamespaceChainFromDatatype(sr, typedefId);
      if (!nested) {
        for (const ns of namespaces.slice(0, -1)) {
          file.writeLine(nsOpenLine(ns)).pushIndent();
        }
      }
      assert(typedef.generics.length === 0);
      // Annotations are behaviour, not decoration: the consumer is where
      // json.stringify<T> and friends get instantiated, and it only knows
      // about an annotation that is written into this text.
      file.write(serializeAnnotations(typedef.annotations));
      if (typedef.extern === EExternLanguage.Extern) {
        file.write("extern ");
      } else if (typedef.extern === EExternLanguage.Extern_C) {
        file.write("extern C ");
      }
      if (typedef.noemit) {
        file.write("noemit ");
      }
      if (typedef.opaque) {
        file.write("opaque ");
      }
      if (typedef.plain) {
        file.write("plain ");
      }
      if (typedef.refByDefault) {
        file.write("ref ");
      }
      if (typedef.nocopy) {
        file.write("nocopy ");
      }
      // The threading modifiers are part of the interface: the consumer
      // checks crossings against them (docs/async-decisions.md S5-4, S5-7).
      if (typedef.atomic) {
        file.write("atomic ");
      }
      if (typedef.crossthread === EStructCrossthread.Checked) {
        file.write("crossthread ");
      } else if (typedef.crossthread === EStructCrossthread.Unsafe) {
        file.write("unsafe crossthread ");
      }
      file.write("struct ");
      file
        .writeLine(namespaces[namespaces.length - 1].pretty + " {")
        .pushIndent();
      for (const member of typedef.members) {
        const content = sr.symbolNodes.get(member);
        assert(content.variant === Semantic.ENode.VariableSymbol);
        const defaultValue = typedef.memberDefaultValues.find(
          (v) => v.memberName === content.name
        );
        assert(content.type);
        const memberAnnotations = typedef.memberAnnotations.find(
          (m) => m.memberName === content.name
        );
        if (memberAnnotations) {
          file.write(serializeAnnotations(memberAnnotations.annotations));
        }
        // The consumer sees a private member as private: it is part of the
        // interface, not an implementation detail that stops at the boundary.
        const privateKeyword = content.private ? "private " : "";
        const unsafeKeyword = content.unsafe === true ? "unsafe " : "";
        // A const member is never written after construction (C166): the
        // consumer must see it so, and an atomic struct's const fields are
        // what make it valid there (S5-7).
        const constKeyword =
          content.mutability === EVariableMutability.Const ? "const " : "";
        // `n: atomic int` (S5-6): the atomicity is the storage's, the type is
        // the plain primitive.
        const atomicKeyword = content.atomic === true ? "atomic " : "";
        if (defaultValue) {
          file.writeLine(
            `${privateKeyword}${unsafeKeyword}${constKeyword}${content.name}: ${atomicKeyword}${Semantic.serializeTypeUse(
              sr,
              content.type
            )} = ${Semantic.serializeExpr(sr, defaultValue.value)};`
          );
        } else {
          file.writeLine(
            `${privateKeyword}${unsafeKeyword}${constKeyword}${content.name}: ${atomicKeyword}${Semantic.serializeTypeUse(sr, content.type)};`
          );
        }
      }
      for (const methodId of typedef.methods) {
        const method = sr.symbolNodes.get(methodId);
        assert(method.variant === Semantic.ENode.FunctionSymbol);

        if (method.sourceloc) {
          file
            .writeLine(
              `#source ${JSON.stringify(formatSourceLoc(method.sourceloc))} {`
            )
            .pushIndent();
        }

        if (
          method.generics.length === 0 &&
          !funcSymHasParameterPack(sr.cc, method.originalCollectedFunction)
        ) {
          const functype = sr.typeDefNodes.get(method.type);
          assert(functype.variant === Semantic.ENode.FunctionDatatype);
          const parameters = functype.parameters
            .map((p, i) => {
              let paramStr = `${method.parameterNames[i]}${
                p.optional ? "?" : ""
              }: ${paramIsImmediate(sr, method, i) ? "immediate " : ""}${Semantic.serializeTypeUse(sr, p.type)}`;
              const defaultValue = method.parameterDefaultValues.find(
                (dv) => dv.parameterName === method.parameterNames[i]
              );
              if (defaultValue) {
                if (isSourceLocationDefaultValue(sr, defaultValue.value)) {
                  paramStr += ` = SourceLocation()`;
                } else {
                  paramStr += ` = ${Semantic.serializeExpr(sr, defaultValue.value)}`;
                }
              }
              return paramStr;
            })
            .join(", ");
          let methodName = method.name;

          if (method.overloadedOperator === undefined) {
            // Nothing
          } else if (method.overloadedOperator === EOverloadedOperator.Assign) {
            methodName = "operator:=";
          } else if (
            method.overloadedOperator === EOverloadedOperator.LessThan
          ) {
            methodName = "operator<";
          } else if (
            method.overloadedOperator === EOverloadedOperator.LessThanOrEqual
          ) {
            methodName = "operator<=";
          } else if (
            method.overloadedOperator === EOverloadedOperator.GreaterThan
          ) {
            methodName = "operator>";
          } else if (
            method.overloadedOperator === EOverloadedOperator.GreaterThanOrEqual
          ) {
            methodName = "operator>=";
          } else if (method.overloadedOperator === EOverloadedOperator.Equal) {
            methodName = "operator==";
          } else if (
            method.overloadedOperator === EOverloadedOperator.NotEqual
          ) {
            methodName = "operator!=";
          } else if (
            method.overloadedOperator === EOverloadedOperator.Subscript
          ) {
            methodName = "operator[]";
          } else if (method.overloadedOperator === EOverloadedOperator.Cast) {
            // `operator as` has to cross the boundary like any other: a
            // consumer converting FROM this struct needs to know the conversion
            // exists, and the interface is the only place it can learn that
            // (§4.3). The return type carries which target it produces, so
            // nothing else has to be encoded.
            methodName = "operator as";
          } else {
            assert(false);
          }

          const collectedMethod = sr.cc.symbolNodes.get(
            method.originalCollectedFunction
          );
          assert(collectedMethod.variant === Collect.ENode.FunctionSymbol);
          if (collectedMethod.private) {
            file.write("private ");
          }
          if (method.staticMethod) {
            file.write("static ");
          }

          if (method.methodRequiredMutability === EDatatypeMutability.Mut) {
            file.write("mut ");
          } else if (
            method.methodRequiredMutability === EDatatypeMutability.Const
          ) {
            file.write("const ");
          }
          if (method.methodReceiverStorage === EStorageClass.Ref) {
            file.write("ref ");
          } else if (method.methodReceiverStorage === EStorageClass.Stackref) {
            file.write("stackref ");
          }

          if (functype.returnType) {
            file.write(
              `fn ${methodName}(${parameters}): (${Semantic.serializeTypeUse(
                sr,
                functype.returnType
              )})`
            );
            file.write(" :: final");
            if (functype.requires.pure) {
              file.write(", pure");
            }
            if (functype.requires.noreturn) {
              file.write(", noreturn");
            }
            if (functype.requires.noreturnIf) {
              file.write(
                `, noreturn_if(${printCollectedExpr(sr.cc, functype.requires.noreturnIf.expr)})`
              );
            }
            file.writeLine(";");
          } else {
            file.writeLine(`fn ${methodName}(${parameters});`);
          }
        }
        // Elaborated instantiations of generic methods (method.generics.length > 0)
        // and of parameter-pack methods are intentionally skipped here: each
        // call site with distinct type arguments / pack types produces its own
        // entry in typedef.methods, which would otherwise re-emit the same raw
        // source once per instantiation. The loop below emits the template
        // exactly once instead.
        if (method.sourceloc) {
          file.popIndent().writeLine(`}`);
        }
      }

      // Emit generic and parameter-pack methods. Those are NOT elaborated yet, so we have to workaround through the collected symbol.
      const collected = sr.cc.symbolNodes.get(typedef.originalCollectedSymbol);
      assert(collected.variant === Collect.ENode.TypeDefSymbol);
      const collectedStruct = sr.cc.typeDefNodes.get(collected.typeDef);
      assert(collectedStruct.variant === Collect.ENode.StructTypeDef);
      const lexicalScope = sr.cc.scopeNodes.get(collectedStruct.lexicalScope);
      assert(lexicalScope.variant === Collect.ENode.StructLexicalScope);
      for (const symbolId of lexicalScope.symbols) {
        const symbol = sr.cc.symbolNodes.get(symbolId);
        if (symbol.variant === Collect.ENode.FunctionOverloadGroupSymbol) {
          for (const overloadId of symbol.overloads) {
            const overload = sr.cc.symbolNodes.get(overloadId);
            if (
              overload.variant === Collect.ENode.FunctionSymbol &&
              (overload.generics.length > 0 ||
                funcSymHasParameterPack(sr.cc, overloadId))
            ) {
              if (overload.sourceloc) {
                file
                  .writeLine(
                    `#source ${JSON.stringify(formatSourceLoc(overload.sourceloc))} {`
                  )
                  .pushIndent();
              }
              file.writeLine(overload.originalSourcecode);
              if (overload.sourceloc) {
                file.popIndent().writeLine(`}`);
              }
            }
          }
        }
      }

      for (const inner of typedef.nestedStructs) {
        file.writeLine(ExportTypeDef(sr, inner, true)).writeLine();
      }
      file.popIndent().writeLine("}");
      if (!nested) {
        for (const ns of namespaces.slice(0, -1)) {
          file.popIndent().writeLine("}");
        }
      }
      if (typedef.sourceloc) {
        file.popIndent().writeLine(`}`);
      }
      break;
    }

    // case Semantic.ENode.TypeDefSymbol: {
    //   const generics =
    //     typedef.generics.length > 0
    //       ? `<${typedef.generics
    //           .map((g) => {
    //             const sym = cc.symbolNodes.get(g);
    //             assert(sym.variant === Collect.ENode.GenericTypeParameterSymbol);
    //             return sym.name;
    //           })
    //           .join(", ")}>`
    //       : "";
    //   file += `type ${symbol.name}${generics} = ${printType(cc, typedef.target)};\n`;
    //   break;
    // }

    case Semantic.ENode.EnumDatatype: {
      const namespaces = Semantic.getNamespaceChainFromDatatype(sr, typedefId);
      if (!nested) {
        for (const ns of namespaces.slice(0, -1)) {
          file.writeLine(nsOpenLine(ns)).pushIndent();
        }
      }

      // The enum and its values point at the real declaration, like a
      // struct's (see the StructDatatype case).
      if (typedef.sourceloc) {
        file
          .writeLine(
            `#source ${JSON.stringify(formatSourceLoc(typedef.sourceloc))} {`
          )
          .pushIndent();
      }
      if (typedef.extern === EExternLanguage.Extern) {
        file.write("extern ");
      } else if (typedef.extern === EExternLanguage.Extern_C) {
        file.write("extern C ");
      }
      if (typedef.noemit) {
        file.write("noemit ");
      }
      file.write("enum ");
      if (typedef.unscoped) {
        file.write("unscoped ");
      }
      if (typedef.bitflag) {
        file.write("bitflag ");
      }
      file.writeLine(typedef.name + " {").pushIndent();
      for (const value of typedef.values) {
        file.writeLine(
          `${value.name} = ${Semantic.serializeExpr(sr, value.valueExpr)},`
        );
      }
      file.popIndent().writeLine("}");
      if (typedef.sourceloc) {
        file.popIndent().writeLine("}");
      }

      if (!nested) {
        for (const ns of namespaces.slice(0, -1)) {
          file.popIndent().writeLine("}");
        }
      }
      break;
    }

    default:
      assert(false);
  }
  return file.get();
}

export function ExportSymbol(
  sr: Semantic.Context,
  symbolId: Semantic.SymbolId,
  nested: boolean
): string {
  const file = new OutputWriter();

  const symbol = sr.symbolNodes.get(symbolId);
  switch (symbol.variant) {
    case Semantic.ENode.FunctionSymbol: {
      if (symbol.sourceloc) {
        file
          .writeLine(
            `#source ${JSON.stringify(formatSourceLoc(symbol.sourceloc))} {`
          )
          .pushIndent();
      }
      const namespaces = Semantic.getNamespaceChainFromSymbol(sr, symbolId);
      for (const ns of namespaces.slice(0, -1)) {
        file.writeLine(nsOpenLine(ns)).pushIndent();
      }
      assert(
        symbol.generics.length === 0 &&
          !funcSymHasParameterPack(sr.cc, symbol.originalCollectedFunction)
      );
      const functype = sr.typeDefNodes.get(symbol.type);
      assert(functype.variant === Semantic.ENode.FunctionDatatype);
      // console.log(symbol.name, symbol);
      if (symbol.extern === EExternLanguage.Extern) {
        file.write("extern ");
      } else if (symbol.extern === EExternLanguage.Extern_C) {
        file.write("extern C ");
      }
      if (symbol.noemit) {
        file.write("noemit ");
      }
      file.write("fn ");
      file.write(symbol.name);
      file.write(
        "(" +
          functype.parameters
            .map((p, i) => {
              let paramStr = `${symbol.parameterNames[i]}${p.optional ? "?" : ""}: ${paramIsImmediate(sr, symbol, i) ? "immediate " : ""}${Semantic.serializeTypeUse(
                sr,
                p.type
              )}`;
              // Add default value if present
              const defaultValue = symbol.parameterDefaultValues.find(
                (dv) => dv.parameterName === symbol.parameterNames[i]
              );
              if (defaultValue) {
                // SourceLocation() is a compiler intrinsic: re-emit as SourceLocation()
                // so re-elaboration doesn't hit the opaque struct literal check.
                if (isSourceLocationDefaultValue(sr, defaultValue.value)) {
                  paramStr += ` = SourceLocation()`;
                } else {
                  paramStr += ` = ${Semantic.serializeExpr(sr, defaultValue.value)}`;
                }
              }
              return paramStr;
            })
            .join(", ") +
          (functype.vararg ? ", ..." : "") +
          ")" +
          (functype.returnType
            ? ": (" + Semantic.serializeTypeUse(sr, functype.returnType) + ")"
            : " ")
      );
      file.write(" :: final");
      if (functype.requires.pure) {
        file.write(", pure");
      }
      if (functype.requires.noreturn) {
        file.write(", noreturn");
      }
      // An `extern C` function with a Haze body is declared here without
      // one: `context` keeps it a function that takes the context (C401).
      if (symbol.extern === EExternLanguage.Extern_C && !functype.externC) {
        file.write(", context");
      }
      if (functype.requires.noreturnIf) {
        file.write(
          `, noreturn_if(${printCollectedExpr(sr.cc, functype.requires.noreturnIf.expr)})`
        );
      }
      file.writeLine(";");
      for (const ns of namespaces.slice(0, -1)) {
        file.popIndent().writeLine("}");
      }
      if (symbol.sourceloc) {
        file.popIndent().writeLine("}");
      }
      break;
    }

    case Semantic.ENode.TypeDefSymbol: {
      file.write(ExportTypeDef(sr, symbol.datatype, nested));
      break;
    }

    // A constant is defined once, in this module; an importer declares it
    // (`extern const x: T;`). A comptime constant carries its value as well,
    // which the importer needs at compile time.
    case Semantic.ENode.VariableSymbol: {
      assert(symbol.type);
      if (symbol.sourceloc) {
        file
          .writeLine(
            `#source ${JSON.stringify(formatSourceLoc(symbol.sourceloc))} {`
          )
          .pushIndent();
      }
      const namespaces = Semantic.getNamespaceChainFromSymbol(sr, symbolId);
      for (const ns of namespaces.slice(0, -1)) {
        file.writeLine(nsOpenLine(ns)).pushIndent();
      }
      const type = Semantic.serializeTypeUse(sr, symbol.type);
      if (symbol.comptime) {
        assert(symbol.comptimeValue);
        file.writeLine(
          `extern const comptime ${symbol.name}: ${type} = ${Semantic.serializeExpr(sr, symbol.comptimeValue)};`
        );
      } else {
        file.writeLine(`extern const ${symbol.name}: ${type};`);
      }
      for (const _ of namespaces.slice(0, -1)) {
        file.popIndent().writeLine("}");
      }
      if (symbol.sourceloc) {
        file.popIndent().writeLine("}");
      }
      break;
    }

    case Semantic.ENode.CInjectDirectiveSymbol: {
      if (symbol.sourceloc) {
        file
          .writeLine(
            `#source ${JSON.stringify(formatSourceLoc(symbol.sourceloc))} {`
          )
          .pushIndent();
      }
      file.writeLine(`__c__(${JSON.stringify(symbol.value)});`);
      if (symbol.sourceloc) {
        file.popIndent().writeLine("}");
      }
      break;
    }

    default:
      assert(false, symbol.variant.toString());
  }

  return file.get();
}

function getNamespacesFromScope(
  cc: CollectionContext,
  scopeId: Collect.ScopeId,
  current: string[] = []
): string[] {
  const scope = cc.scopeNodes.get(scopeId);
  switch (scope.variant) {
    case Collect.ENode.NamespaceScope: {
      const namespace = cc.symbolNodes.get(scope.owningSymbol);
      assert(namespace.variant === Collect.ENode.TypeDefSymbol);
      const ns = cc.typeDefNodes.get(namespace.typeDef);
      assert(ns.variant === Collect.ENode.NamespaceTypeDef);
      return getNamespacesFromScope(cc, scope.parentScope, [
        namespace.name,
        ...current,
      ]);
    }

    case Collect.ENode.FileScope: {
      return current;
    }

    case Collect.ENode.ModuleScope: {
      return current;
    }

    case Collect.ENode.StructLexicalScope: {
      return getNamespacesFromSymbol(cc, scope.owningSymbol, current);
    }

    default:
      assert(false, scope.variant.toString());
  }
}

function getNamespacesFromTypeDefSymbol(
  cc: CollectionContext,
  typedefId: Collect.TypeDefId,
  current: string[] = []
) {
  const typedef = cc.typeDefNodes.get(typedefId);
  assert(typedef.variant === Collect.ENode.AliasDef);
  return getNamespacesFromScope(cc, typedef.inScope, [
    typedef.name,
    ...current,
  ]);
}

function getNamespacesFromSymbol(
  cc: CollectionContext,
  symbolId: Collect.SymbolId,
  current: string[] = []
): string[] {
  const symbol = cc.symbolNodes.get(symbolId);
  switch (symbol.variant) {
    case Collect.ENode.FunctionSymbol: {
      const overloadGroup = cc.symbolNodes.get(symbol.overloadGroup);
      assert(
        overloadGroup.variant === Collect.ENode.FunctionOverloadGroupSymbol
      );
      return getNamespacesFromScope(cc, symbol.parentScope, [
        overloadGroup.name,
        ...current,
      ]);
    }

    case Collect.ENode.TypeDefSymbol: {
      const s = cc.typeDefNodes.get(symbol.typeDef);
      assert(s.variant === Collect.ENode.StructTypeDef);
      return getNamespacesFromScope(cc, s.parentScope, [
        symbol.name,
        ...current,
      ]);
    }

    default:
      assert(false, symbol.variant.toString());
  }
}

/**
 * Re-emits an exported generic declaration as its original source, which a
 * dependent elaborates for every instantiation.
 *
 * The leading `export` goes: there is no other way yet to re-emit generic
 * code than copying the original source, and every module importing the
 * symbol would otherwise export it again, so several modules exporting the
 * same generic symbol would clash. Only an `export` at the very beginning of
 * the declaration, or right after a [[...]] annotation, is the keyword; any
 * other appearance is code and must stay.
 *
 * The copy sits under an offset-mode `#source "file:line"` pin, so what a
 * dependent elaborates from it (error locations, #line directives, the
 * language server's definitions) points at the real source rather than at
 * import.hz. Offset mode maps line for line and keeps columns, so the text
 * stays verbatim: the first line is indented to the declaration's original
 * column and the keyword is blanked, not cut.
 */
function writeGenericSource(
  file: OutputWriter,
  originalSourcecode: string,
  sourceloc: SourceLoc
) {
  const code = originalSourcecode.replace(
    /^((?:\[\[[\s\S]*?\]\]\s+)?)export(\s)/,
    (_match, annotation: string, after: string) =>
      `${annotation}${" ".repeat("export".length)}${after}`
  );
  if (!sourceloc) {
    file.writeLine(code);
    return;
  }
  file.writeLine(
    `#source ${JSON.stringify(`${sourceloc.filename}:${sourceloc.start.line}`)} {`
  );
  file.writeLine(" ".repeat(sourceloc.start.column) + code);
  file.writeLine("}");
}

export function ExportCollectedSymbols(sr: Semantic.Context) {
  const file = new OutputWriter(4);

  // Generic and parameter-pack symbols are exported as raw source and
  // re-elaborated inside the importing module, where this module's
  // `import dep;` aliases do not exist. Re-create them inside the module
  // namespace so that raw source can keep naming its dependencies the way
  // the original file does (`ui_styling.DivStyle`). Transitive dependencies
  // are always collected by the importer (ModuleCompiler.collectImports), so
  // the target namespace is guaranteed to be present.
  if (
    sr.cc.config.name !== "haze-stdlib" &&
    sr.cc.config.dependencies.length > 0
  ) {
    const aliases: string[] = [];
    for (const dep of sr.cc.config.dependencies) {
      const metadata = sr.cc.moduleCompiler.io.dependency(dep.name);
      if (!metadata) {
        continue;
      }
      aliases.push(
        `type ${dep.name} = ${getModuleGlobalNamespaceName(
          metadata.name,
          metadata.version,
          metadata.id
        )};`
      );
    }
    // The same trap, one level finer. `from n import helper;` binds `helper`
    // in ONE FILE of this module -- and a generic exported function whose body
    // calls `helper(...)` is re-emitted as raw source and re-elaborated in the
    // consumer, where that file (and its import) do not exist. Without these
    // lines the consumer fails with "Symbol 'helper' was not declared in this
    // scope", pointing into a generated interface file. No single-module test
    // can catch it (§2.3).
    //
    // Hoisting a per-file binding to module scope is the same trade-off the
    // dependency aliases above already make. It does mean two files importing
    // DIFFERENT symbols under the same name cannot both be re-emitted, so a
    // conflicting name is dropped rather than resolved arbitrarily: dropping it
    // leaves the consumer exactly where it is today, while guessing would
    // silently bind the wrong function.
    const importedByName = new Map<string, string | null>();
    for (const imported of sr.cc.symbolImportsToVerify) {
      const line = `alias ${imported.boundName} = ${imported.importedNamespace}.${imported.symbolName};`;
      const existing = importedByName.get(imported.boundName);
      if (existing === undefined) {
        importedByName.set(imported.boundName, line);
      } else if (existing !== line) {
        importedByName.set(imported.boundName, null);
      }
    }
    for (const line of importedByName.values()) {
      if (line !== null) {
        aliases.push(line);
      }
    }

    if (aliases.length > 0) {
      file
        .writeLine(
          `module_namespace ${sr.cc.config.name} "${sr.cc.config.version}" "${sr.cc.config.id}" {`
        )
        .pushIndent();
      for (const a of aliases) {
        file.writeLine(a);
      }
      file.popIndent().writeLine("}");
    }
  }

  for (const symbolId of sr.exportedSymbols) {
    file.writeLine(ExportSymbol(sr, symbolId, false));
  }

  for (const id of sr.exportedTypeAliases) {
    file.writeLine(ExportCollectedTypeDefAlias(sr, id, false));
  }

  for (const symbolId of sr.cc.exportedGenericSymbols) {
    const symbol = sr.cc.symbolNodes.get(symbolId);

    const namespaces = getNamespacesFromSymbol(sr.cc, symbolId);
    for (const ns of namespaces.slice(0, -1)) {
      file.writeLine("namespace " + ns + " {");
    }

    if (symbol.variant === Collect.ENode.FunctionSymbol) {
      writeGenericSource(file, symbol.originalSourcecode, symbol.sourceloc);
    } else if (symbol.variant === Collect.ENode.TypeDefSymbol) {
      const typedef = sr.cc.typeDefNodes.get(symbol.typeDef);
      if (typedef.variant === Collect.ENode.StructTypeDef) {
        writeGenericSource(file, typedef.originalSourcecode, symbol.sourceloc);
      } else {
        assert(false);
      }
    } else {
      assert(false);
    }

    for (const ns of namespaces.slice(0, -1)) {
      file.writeLine("}");
    }
  }

  return file.get();
}
