import { Collect } from "../SymbolCollection/SymbolCollection";
import {
  BinaryOperationToString,
  EBinaryOperation,
  EDatatypeMutability,
  EUnaryOperation,
  UnaryOperationToString,
  EStorageClass,
  EOverloadedOperator,
} from "../shared/AST";
import {
  EPrimitive,
  type LiteralValue,
  primitiveToString,
} from "../shared/common";
import {
  assert,
  CompilerError,
  InternalError,
  type SourceLoc,
} from "../shared/Errors";
import { HazeErrorCode } from "../shared/ErrorCodes";
import {
  ConstraintSet,
  type ConstraintPath,
  type ConstraintPathSubscriptIndex,
  type ConstraintValue,
} from "./Constraint";
import { makePrimitiveAvailable, makeRawPrimitiveAvailable } from "./Elaborate";
import { makeTypeUse } from "./LookupDatatype";
import { Semantic } from "./SemanticTypes";
import { Crossing } from "./Crossing";

export namespace Conversion {
  // Helper function to extract constraint path from expression
  function extractConstraintPath(
    sr: Semantic.Context,
    exprId: Semantic.ExprId
  ): ConstraintPath | null {
    const expr = sr.exprNodes.get(exprId);
    if (!expr) {
      return null;
    }

    // A computed read, like a reactive read, is the content of the cell its
    // symbol names.
    if (
      expr.variant === Semantic.ENode.ReactiveReadExpr ||
      expr.variant === Semantic.ENode.ComputedReadExpr
    ) {
      const inner = sr.exprNodes.get(expr.value);
      if (inner.variant === Semantic.ENode.SymbolValueExpr) {
        return {
          root: { kind: "reactive-symbol", symbolId: inner.symbol },
          path: [],
        };
      }
      return extractConstraintPath(sr, expr.value);
    }

    // Unwrap union casts (and `(*this)`) to extract path from the underlying expression
    if (
      expr.variant === Semantic.ENode.DereferenceExpr ||
      expr.variant === Semantic.ENode.UnionToValueCastExpr ||
      expr.variant === Semantic.ENode.UnionToUnionCastExpr
    ) {
      return extractConstraintPath(sr, expr.expr);
    }

    // Base case: variable reference
    if (expr.variant === Semantic.ENode.SymbolValueExpr) {
      return {
        root: { kind: "symbol", symbolId: expr.symbol },
        path: [],
      };
    }

    // Member access: obj.member
    if (expr.variant === Semantic.ENode.MemberAccessExpr) {
      const basePath = extractConstraintPath(sr, expr.expr);
      if (!basePath) {
        return null;
      }

      // Find the member symbol by name
      const resolvedExprTypeUse = sr.typeUseNodes.get(
        sr.e.resolveAlias(sr.exprNodes.get(expr.expr).type)
      );
      const exprTypeDef = sr.typeDefNodes.get(resolvedExprTypeUse.type);

      if (
        exprTypeDef.variant === Semantic.ENode.DynamicArrayDatatype ||
        exprTypeDef.variant === Semantic.ENode.FixedArrayDatatype
      ) {
        for (const fieldId of exprTypeDef.syntheticFields) {
          const field = sr.symbolNodes.get(fieldId);
          assert(field.variant === Semantic.ENode.VariableSymbol);
          if (field.name === expr.memberName) {
            return {
              root: basePath.root,
              path: [...basePath.path, { kind: "member", member: fieldId }],
            };
          }
        }
      }

      if (exprTypeDef.variant === Semantic.ENode.StructDatatype) {
        const memberSymbol = exprTypeDef.members.find((m) => {
          const sym = sr.symbolNodes.get(m);
          return (
            sym.variant === Semantic.ENode.VariableSymbol &&
            sym.name === expr.memberName
          );
        });
        if (!memberSymbol) {
          return null;
        }

        return {
          root: basePath.root,
          path: [...basePath.path, { kind: "member", member: memberSymbol }],
        };
      }

      if (exprTypeDef.variant === Semantic.ENode.DeepDatatype) {
        const clonedTypeDef = sr.typeDefNodes.get(
          sr.typeUseNodes.get(sr.e.resolveAlias(exprTypeDef.clonedType)).type
        );
        if (clonedTypeDef.variant === Semantic.ENode.StructDatatype) {
          const memberSymbol = clonedTypeDef.members.find((m) => {
            const sym = sr.symbolNodes.get(m);
            return (
              sym.variant === Semantic.ENode.VariableSymbol &&
              sym.name === expr.memberName
            );
          });
          if (memberSymbol) {
            return {
              root: basePath.root,
              path: [
                ...basePath.path,
                { kind: "member", member: memberSymbol },
              ],
            };
          }
        }
      }
    }

    // Array subscript: arr[index]
    if (expr.variant === Semantic.ENode.ArraySubscriptExpr) {
      const basePath = extractConstraintPath(sr, expr.expr);
      if (!basePath) {
        return null;
      }

      // Only support single index for now
      if (expr.indices.length !== 1) {
        return null;
      }

      const indexExpr = sr.exprNodes.get(expr.indices[0]);
      let subscriptIndex: ConstraintPathSubscriptIndex;

      // Check if index is a literal
      if (indexExpr.variant === Semantic.ENode.LiteralExpr) {
        const literalValue = Semantic.serializeLiteralValue(
          sr,
          indexExpr.literal
        );
        subscriptIndex = { kind: "literal", value: literalValue };
      }
      // Check if index is a variable reference
      else if (indexExpr.variant === Semantic.ENode.SymbolValueExpr) {
        subscriptIndex = { kind: "variable", symbol: indexExpr.symbol };
      }
      // Complex expression - not supported for path-based narrowing
      else {
        return null;
      }

      return {
        root: basePath.root,
        path: [...basePath.path, { kind: "subscript", index: subscriptIndex }],
      };
    }

    // Cannot extract path from other expression types
    return null;
  }

  export function isSignedInteger(primitive: EPrimitive): boolean {
    switch (primitive) {
      case EPrimitive.i8:
      case EPrimitive.i16:
      case EPrimitive.i32:
      case EPrimitive.i64:
      case EPrimitive.int:
        return true;
      default:
        return false;
    }
  }

  export function isUnsignedInteger(primitive: EPrimitive): boolean {
    switch (primitive) {
      case EPrimitive.u8:
      case EPrimitive.u16:
      case EPrimitive.u32:
      case EPrimitive.u64:
      case EPrimitive.usize:
        return true;
      default:
        return false;
    }
  }

  export function getIntegerMinMax(primitive: EPrimitive): [bigint, bigint] {
    switch (primitive) {
      case EPrimitive.u8:
        return [0n, 255n];
      case EPrimitive.i8:
        return [-128n, 127n];
      case EPrimitive.u16:
        return [0n, 65535n];
      case EPrimitive.i16:
        return [-32768n, 32767n];
      case EPrimitive.u32:
        return [0n, 4294967295n]; // 2^32 - 1
      case EPrimitive.i32:
        return [-2147483648n, 2147483647n]; // -2^31 .. 2^31-1
      case EPrimitive.u64:
      case EPrimitive.usize:
        return [0n, 18446744073709551615n]; // 2^64 - 1
      case EPrimitive.i64:
      case EPrimitive.int:
        return [-9223372036854775808n, 9223372036854775807n]; // -2^63 .. 2^63-1
      default:
        assert(
          false,
          `Unknown primitive type: ${primitiveToString(primitive)}`
        );
    }
  }

  export function getFloatMinMaxSafeIntegerRange(
    primitive: EPrimitive
  ): [bigint, bigint] {
    // Constants derived from IEEE 754 standard:
    // f32 (Single Precision): 23 fraction bits + 1 hidden bit = 24 effective mantissa bits
    const F32_SAFE_BITS = 24;
    // f64 (Double Precision): 52 fraction bits + 1 hidden bit = 53 effective mantissa bits
    const F64_SAFE_BITS = 53;

    switch (primitive) {
      case EPrimitive.f32: {
        // The maximum safe integer is 2^24.
        const maxSafe = 2n ** BigInt(F32_SAFE_BITS);
        // The range is [-maxSafe, +maxSafe].
        return [maxSafe * -1n, maxSafe];
      }
      case EPrimitive.f64:
      case EPrimitive.real: {
        // The maximum safe integer is 2^53.
        const maxSafe = 2n ** BigInt(F64_SAFE_BITS);
        // The range is [-maxSafe, +maxSafe].
        return [maxSafe * -1n, maxSafe];
      }
      default:
        assert(
          false,
          `Unknown primitive type: ${primitiveToString(primitive)}`
        );
    }
  }

  export function prettyRanges(
    ranges: ValueRange[],
    primitive: EPrimitive,
    mode: "float" | "integer"
  ): string {
    if (ranges.length > 0) {
      return ranges
        .map((r) => prettyRange(r.min, r.max, primitive, mode))
        .join(" u ");
    }
    return "()";
  }

  export function prettyRange(
    min: bigint | undefined,
    max: bigint | undefined,
    primitive: EPrimitive,
    mode: "float" | "integer"
  ): string {
    let minStr: string;
    let maxStr: string;

    // check if min matches exact type min
    let minSymbol = "[";
    minStr = (() => {
      if (min === undefined) {
        minSymbol = "(";
        return "-∞";
      }
      if (primitive) {
        if (mode === "integer") {
          const typeLimits = getIntegerMinMax(primitive);
          switch (primitive) {
            case EPrimitive.i32:
              return min === typeLimits[0] ? "-2^31" : min.toString();
            case EPrimitive.u32:
              return min === typeLimits[0] ? "0" : min.toString();
            case EPrimitive.i64:
            case EPrimitive.int:
              return min === typeLimits[0] ? "-2^63" : min.toString();
            case EPrimitive.u64:
            case EPrimitive.usize:
              return min === typeLimits[0] ? "0" : min.toString();
            default:
              return min.toString();
          }
        }
        const typeLimits = getFloatMinMaxSafeIntegerRange(primitive);
        switch (primitive) {
          case EPrimitive.real:
          case EPrimitive.f64:
            return min === typeLimits[0] ? "-2^53" : min.toString();
          case EPrimitive.f32:
            return min === typeLimits[0] ? "-2^24" : min.toString();
          default:
            assert(false);
        }
      }
      return min.toString();
    })();

    // check if max matches exact type max
    let maxSymbol = "]";
    maxStr = (() => {
      if (max === undefined) {
        maxSymbol = ")";
        return "+∞";
      }
      if (primitive) {
        if (mode === "integer") {
          const typeLimits = getIntegerMinMax(primitive);
          switch (primitive) {
            case EPrimitive.i32:
              return max === typeLimits[1] ? "2^31-1" : max.toString();
            case EPrimitive.u32:
              return max === typeLimits[1] ? "2^32-1" : max.toString();
            case EPrimitive.i64:
            case EPrimitive.int:
              return max === typeLimits[1] ? "2^63-1" : max.toString();
            case EPrimitive.u64:
            case EPrimitive.usize:
              return max === typeLimits[1] ? "2^64-1" : max.toString();
            default:
              return max.toString();
          }
        }
        const typeLimits = getFloatMinMaxSafeIntegerRange(primitive);
        switch (primitive) {
          case EPrimitive.f64:
          case EPrimitive.real:
            return max === typeLimits[1] ? "2^53" : max.toString();
          case EPrimitive.f32:
            return max === typeLimits[1] ? "2^24" : max.toString();
          default:
            assert(false);
        }
      }
      return max.toString();
    })();

    return `${minSymbol}${minStr}, ${maxStr}${maxSymbol}`;
  }

  export function isString(
    sr: Semantic.Context,
    typeId: Semantic.TypeDefId
  ): boolean {
    const type = sr.typeDefNodes.get(typeId);
    if (type.variant !== Semantic.ENode.PrimitiveDatatype) {
      return false;
    }
    return (
      type.primitive === EPrimitive.str ||
      type.primitive === EPrimitive.cstr ||
      type.primitive === EPrimitive.ccstr
    );
  }

  export function isStruct(
    sr: Semantic.Context,
    typeId: Semantic.TypeDefId
  ): boolean {
    const type = sr.typeDefNodes.get(typeId);
    if (type.variant !== Semantic.ENode.StructDatatype) {
      return false;
    }
    return true;
  }

  export function isF32(
    sr: Semantic.Context,
    typeId: Semantic.TypeDefId
  ): boolean {
    const type = sr.typeDefNodes.get(typeId);
    if (type.variant !== Semantic.ENode.PrimitiveDatatype) {
      return false;
    }
    return type.primitive === EPrimitive.f32;
  }

  export function isF64(
    sr: Semantic.Context,
    typeId: Semantic.TypeDefId
  ): boolean {
    const type = sr.typeDefNodes.get(typeId);
    if (type.variant !== Semantic.ENode.PrimitiveDatatype) {
      return false;
    }
    return type.primitive === EPrimitive.f64;
  }

  export function isReal(
    sr: Semantic.Context,
    typeId: Semantic.TypeDefId
  ): boolean {
    const type = sr.typeDefNodes.get(typeId);
    if (type.variant !== Semantic.ENode.PrimitiveDatatype) {
      return false;
    }
    return type.primitive === EPrimitive.real;
  }

  export function isFloat(
    sr: Semantic.Context,
    typeId: Semantic.TypeDefId
  ): boolean {
    return isF32(sr, typeId) || isF64(sr, typeId) || isReal(sr, typeId);
  }

  export function isBoolean(
    sr: Semantic.Context,
    typeId: Semantic.TypeDefId
  ): boolean {
    const type = sr.typeDefNodes.get(typeId);
    if (type.variant !== Semantic.ENode.PrimitiveDatatype) {
      return false;
    }
    return type.primitive === EPrimitive.bool;
  }

  export function isStr(
    sr: Semantic.Context,
    typeId: Semantic.TypeDefId
  ): boolean {
    const type = sr.typeDefNodes.get(typeId);
    if (type.variant !== Semantic.ENode.PrimitiveDatatype) {
      return false;
    }
    return type.primitive === EPrimitive.str;
  }

  export function isInteger(primitive: EPrimitive): boolean {
    return isSignedInteger(primitive) || isUnsignedInteger(primitive);
  }

  export function isIntegerById(
    sr: Semantic.Context,
    typeId: Semantic.TypeDefId
  ): boolean {
    const type = sr.typeDefNodes.get(typeId);
    if (type.variant !== Semantic.ENode.PrimitiveDatatype) {
      return false;
    }
    return isInteger(type.primitive);
  }

  export function isNoneById(
    sr: Semantic.Context,
    typeUseId: Semantic.TypeUseId
  ): boolean {
    const type = sr.typeDefNodes.get(sr.typeUseNodes.get(typeUseId).type);
    if (type.variant !== Semantic.ENode.PrimitiveDatatype) {
      return false;
    }
    return type.primitive === EPrimitive.none;
  }

  export function isVoidById(
    sr: Semantic.Context,
    typeUseId: Semantic.TypeUseId
  ): boolean {
    const type = sr.typeDefNodes.get(sr.typeUseNodes.get(typeUseId).type);
    if (type.variant !== Semantic.ENode.PrimitiveDatatype) {
      return false;
    }
    return type.primitive === EPrimitive.void;
  }

  export function isNodiscardById(
    sr: Semantic.Context,
    typeId: Semantic.TypeDefId
  ): boolean {
    const type = sr.typeDefNodes.get(typeId);
    if (type.variant === Semantic.ENode.TaggedUnionDatatype) {
      return type.nodiscard;
    }
    return false;
  }

  export function getIntegerBits(primitive: EPrimitive): number {
    switch (primitive) {
      case EPrimitive.i8:
      case EPrimitive.u8:
        return 8;
      case EPrimitive.i16:
      case EPrimitive.u16:
        return 16;
      case EPrimitive.i32:
      case EPrimitive.u32:
        return 32;
      case EPrimitive.i64:
      case EPrimitive.u64:
      case EPrimitive.usize:
      case EPrimitive.int:
        return 64;
      default:
        break;
    }
    throw new InternalError("Requested getIntegerBits from a non-integer");
  }

  // export function IsStructurallyEquivalent(
  //   sr: Semantic.Context,
  //   a: Semantic.TypeDefId,
  //   b: Semantic.TypeDefId,
  //   seen: Map<Semantic.TypeDefId, Set<Semantic.TypeDefId>> = new Map(),
  // ): boolean {
  //   // Symmetric check: has this pair already been seen?
  //   if (seen.get(a)?.has(b) || seen.get(b)?.has(a)) {
  //     return true;
  //   }

  //   // Mark pair as seen
  //   if (!seen.has(a)) seen.set(a, new Set());
  //   seen.get(a)!.add(b);

  //   if (!sr.typeDefNodes.get(a).concrete || !sr.typeDefNodes.get(b).concrete) {
  //     throw new InternalError(
  //       "Cannot check structural equivalence of a non-concrete datatype",
  //       undefined,
  //       1,
  //     );
  //   }

  //   const at = sr.typeDefNodes.get(a);
  //   const bt = sr.typeDefNodes.get(b);

  //   if (at.variant !== bt.variant) {
  //     return false;
  //   }
  //   switch (at.variant) {
  //     case Semantic.ENode.PrimitiveDatatype:
  //       assert(bt.variant === Semantic.ENode.PrimitiveDatatype);
  //       return at.primitive === bt.primitive;

  //     case Semantic.ENode.FixedArrayDatatype: {
  //       assert(bt.variant === Semantic.ENode.FixedArrayDatatype);
  //       const a = sr.typeUseNodes.get(at.datatype);
  //       const b = sr.typeUseNodes.get(bt.datatype);
  //       return IsStructurallyEquivalent(sr, a.type, b.type, seen) && at.length === bt.length;
  //     }

  //     case Semantic.ENode.DynamicArrayDatatype: {
  //       assert(bt.variant === Semantic.ENode.DynamicArrayDatatype);
  //       const a = sr.typeUseNodes.get(at.datatype);
  //       const b = sr.typeUseNodes.get(bt.datatype);
  //       return IsStructurallyEquivalent(sr, a.type, b.type, seen);
  //     }

  //     case Semantic.ENode.FunctionDatatype: {
  //       assert(bt.variant === Semantic.ENode.FunctionDatatype);
  //       const aa = sr.typeUseNodes.get(at.returnType);
  //       const bb = sr.typeUseNodes.get(bt.returnType);
  //       return (
  //         at.vararg === bt.vararg &&
  //         IsStructurallyEquivalent(sr, aa.type, bb.type, seen) &&
  //         at.parameters.length === bt.parameters.length &&
  //         at.parameters.every((p, index) =>
  //           IsStructurallyEquivalent(
  //             sr,
  //             sr.typeUseNodes.get(p.type).type,
  //             sr.typeUseNodes.get(bt.parameters[index].type).type,
  //             seen,
  //           ),
  //         )
  //       );
  //     }

  //     case Semantic.ENode.UntaggedUnionDatatype: {
  //       assert(bt.variant === Semantic.ENode.UntaggedUnionDatatype);
  //       if (
  //         at.members.length === bt.members.length &&
  //         at.members.every((a, i) => a === bt.members[i])
  //       )
  //         return true;
  //       return false;
  //     }

  //     case Semantic.ENode.TaggedUnionDatatype: {
  //       assert(bt.variant === Semantic.ENode.TaggedUnionDatatype);
  //       if (
  //         at.members.length === bt.members.length &&
  //         at.members.every((a, i) => a.tag === bt.members[i].tag && a.type === bt.members[i].type)
  //       )
  //         return true;
  //       return false;
  //     }

  //     case Semantic.ENode.CallableDatatype: {
  //       assert(bt.variant === Semantic.ENode.CallableDatatype);
  //       if (Boolean(at.thisExprType) !== Boolean(bt.thisExprType)) return false;
  //       if (
  //         at.thisExprType &&
  //         bt.thisExprType &&
  //         IsStructurallyEquivalent(
  //           sr,
  //           sr.typeUseNodes.get(at.thisExprType).type,
  //           sr.typeUseNodes.get(bt.thisExprType).type,
  //           seen,
  //         )
  //       )
  //         return false;
  //       return IsStructurallyEquivalent(sr, at.functionType, bt.functionType, seen);
  //     }

  //     case Semantic.ENode.GenericParameterDatatype: {
  //       throw new InternalError("Cannot check structural equivalence of a generic parameter");
  //     }

  //     case Semantic.ENode.StructDatatype: {
  //       assert(bt.variant === Semantic.ENode.StructDatatype);
  //       if (at.generics.length !== bt.generics.length) {
  //         return false;
  //       }

  //       for (let i = 0; i < at.generics.length; i++) {
  //         if (
  //           !IsStructurallyEquivalent(
  //             sr,
  //             sr.typeUseNodes.get(sr.exprNodes.get(at.generics[i]).type).type,
  //             sr.typeUseNodes.get(sr.exprNodes.get(bt.generics[i]).type).type,
  //             seen,
  //           )
  //         )
  //           return false;
  //       }

  //       if (at.members.length !== bt.members.length) {
  //         return false;
  //       }

  //       // All members are unique
  //       const remainingMembersA = [
  //         ...new Set(
  //           at.members.map((mId) => {
  //             const m = sr.symbolNodes.get(mId);
  //             assert(m.variant === Semantic.ENode.VariableSymbol);
  //             return m.name;
  //           }),
  //         ),
  //       ];
  //       assert(remainingMembersA.length === at.members.length);
  //       let remainingMembersB = [
  //         ...new Set(
  //           bt.members.map((mId) => {
  //             const m = sr.symbolNodes.get(mId);
  //             assert(m.variant === Semantic.ENode.VariableSymbol);
  //             return m.name;
  //           }),
  //         ),
  //       ];
  //       assert(remainingMembersB.length === bt.members.length);

  //       // All members are unique and the same count. So if all members from A are in B, the inverse must also be true.

  //       for (const m of remainingMembersA) {
  //         if (!remainingMembersB.includes(m)) {
  //           return false; // Member from A is not available in B
  //         }
  //         remainingMembersB = remainingMembersB.filter((k) => k !== m);

  //         const amId = at.members.find((mmId) => {
  //           const mm = sr.symbolNodes.get(mmId);
  //           assert(mm.variant === Semantic.ENode.VariableSymbol);
  //           return mm.name;
  //         });
  //         const bmId = bt.members.find((mmId) => {
  //           const mm = sr.symbolNodes.get(mmId);
  //           assert(mm.variant === Semantic.ENode.VariableSymbol);
  //           return mm.name;
  //         });
  //         assert(amId && bmId);
  //         const am = sr.symbolNodes.get(amId);
  //         const bm = sr.symbolNodes.get(bmId);
  //         assert(am.variant === Semantic.ENode.VariableSymbol);
  //         assert(bm.variant === Semantic.ENode.VariableSymbol);
  //         assert(am.type && bm.type);
  //         if (
  //           !IsStructurallyEquivalent(
  //             sr,
  //             sr.typeUseNodes.get(am.type).type,
  //             sr.typeUseNodes.get(bm.type).type,
  //             seen,
  //           )
  //         ) {
  //           return false;
  //         }
  //       }

  //       return true;
  //     }

  //     default:
  //       assert(false, "All cases handled: " + Semantic.ENode[at.variant]);
  //   }
  // }

  type ValueRange = {
    max: bigint | undefined;
    min: bigint | undefined;
  };

  function valueNarrowing(sr: Semantic.Context) {
    const values = {
      ranges: [] as ValueRange[],
      normalize: () => {
        if (values.ranges.length === 0) {
          return [];
        }

        values.ranges.sort((a, b) => {
          if (a.min === undefined) {
            return -1;
          }
          if (b.min === undefined) {
            return 1;
          }
          if (a.min < b.min) {
            return -1;
          }
          if (a.min > b.min) {
            return 1;
          }
          return 0;
        });

        const result: ValueRange[] = [];
        let current = { ...values.ranges[0] };

        for (let i = 1; i < values.ranges.length; i++) {
          const next = values.ranges[i];

          if (
            next.min !== undefined &&
            next.max !== undefined &&
            next.min > next.max
          ) {
            continue;
          }

          if (
            current.max === undefined || // current goes to +∞
            next.min === undefined || // next starts at -∞
            current.max + 1n >= (next.min ?? current.max) // overlap or adjacent
          ) {
            if (current.max === undefined || next.max === undefined) {
              current.max = undefined;
            } else {
              current.max = current.max > next.max ? current.max : next.max;
            }
          } else {
            result.push(current);
            current = { ...next };
          }
        }
        result.push({ ...current });
        values.ranges = result;
        return values;
      },
      addRange: (min: bigint | undefined, max: bigint | undefined) => {
        if (min !== undefined && max !== undefined && min > max) {
          return [];
        }
        values.ranges.push({
          max: max,
          min: min,
        });
        return values.normalize();
      },
      intersect: (a: ValueRange, b: ValueRange): ValueRange | null => {
        let min: bigint | undefined;
        if (a.min === undefined) {
          min = b.min;
        } else if (b.min === undefined) {
          min = a.min;
        } else {
          min = a.min > b.min ? a.min : b.min;
        }

        let max: bigint | undefined;
        if (a.max === undefined) {
          max = b.max;
        } else if (b.max === undefined) {
          max = a.max;
        } else {
          max = a.max < b.max ? a.max : b.max;
        }
        if (min !== undefined && max !== undefined && min > max) {
          return null;
        }
        return { min: min, max: max };
      },
      constrainMin: (v: bigint) => {
        if (values.ranges.length === 0) {
          values.addRange(v, undefined);
          return;
        }
        values.ranges = values.ranges
          .map((r) => values.intersect(r, { min: v, max: undefined }))
          .filter((r): r is ValueRange => r !== null);
        return values.normalize();
      },
      constrainMax: (v: bigint) => {
        if (values.ranges.length === 0) {
          values.addRange(undefined, v);
          return;
        }
        values.ranges = values.ranges
          .map((r) => values.intersect(r, { min: undefined, max: v }))
          .filter((r): r is ValueRange => r !== null);
        return values.normalize();
      },
      constrainEq: (v: bigint) => {
        if (values.ranges.length === 0) {
          values.addRange(v, v);
          return;
        }
        values.ranges = values.ranges
          .map((r) => values.intersect(r, { min: v, max: v }))
          .filter((r): r is ValueRange => r !== null);
        return values.normalize();
      },
      constrainNe: (v: bigint) => {
        const out: ValueRange[] = [];
        for (const r of values.ranges) {
          // left part
          if (r.min === undefined || r.min <= v - 1n) {
            const max = r.max !== undefined && r.max < v ? r.max : v - 1n;
            if (r.min === undefined || max >= r.min) {
              out.push({ min: r.min, max: max });
            }
          }
          // right part
          if (r.max === undefined || r.max >= v + 1n) {
            const min = r.min !== undefined && r.min > v ? r.min : v + 1n;
            if (r.max === undefined || min <= r.max) {
              out.push({ min: min, max: r.max });
            }
          }
        }
        values.ranges = out;
        return values.normalize();
      },
      isExact: (): bigint | null => {
        if (values.ranges.length !== 1) {
          return null;
        }
        const r = values.ranges[0];
        if (r.min !== undefined && r.max !== undefined && r.min === r.max) {
          return r.min;
        }
        return null;
      },
      canHaveValue: (v: bigint): boolean => {
        for (const r of values.ranges) {
          if (
            (r.min === undefined || v >= r.min) &&
            (r.max === undefined || v <= r.max)
          ) {
            return true;
          }
        }
        return false;
      },
      isWithinRange: (min: bigint, max: bigint): boolean => {
        for (const r of values.ranges) {
          if (r.min !== undefined && r.min < min) {
            return false;
          }
          if (r.max !== undefined && r.max > max) {
            return false;
          }
          if (r.min === undefined || r.max === undefined) {
            return false;
          }
        }
        return values.ranges.length > 0;
      },
      constrainFromConstraints: (
        constraints: ConstraintSet,
        fromExprId: Semantic.ExprId
      ) => {
        const path = extractConstraintPath(sr, fromExprId);
        if (path) {
          const pathConstraints = constraints.getPathConstraint(path);
          if (pathConstraints.length > 0) {
            for (const c of pathConstraints) {
              values.constrainFromConstraint(c);
            }
            return;
          }
        }
        const fromExpr = sr.exprNodes.get(fromExprId);
        for (const constraint of constraints.toArray()) {
          if (fromExpr.variant !== Semantic.ENode.SymbolValueExpr) {
            continue;
          }
          if (constraint.variableSymbol !== fromExpr.symbol) {
            continue;
          }
          values.constrainFromConstraint(constraint.constraintValue);
        }
      },
      constrainFromConstraint: (constraintValue: ConstraintValue) => {
        if (constraintValue.kind === "comparison") {
          const valueExpr = sr.exprNodes.get(constraintValue.value);
          if (
            valueExpr.variant === Semantic.ENode.LiteralExpr &&
            valueExpr.literal.type !== EPrimitive.null &&
            (valueExpr.literal.type === EPrimitive.u8 ||
              valueExpr.literal.type === EPrimitive.u16 ||
              valueExpr.literal.type === EPrimitive.u32 ||
              valueExpr.literal.type === EPrimitive.u64 ||
              valueExpr.literal.type === EPrimitive.usize ||
              valueExpr.literal.type === EPrimitive.i8 ||
              valueExpr.literal.type === EPrimitive.i16 ||
              valueExpr.literal.type === EPrimitive.i32 ||
              valueExpr.literal.type === EPrimitive.i64 ||
              valueExpr.literal.type === EPrimitive.int)
          ) {
            const value = valueExpr.literal.value;
            if (constraintValue.operation === EBinaryOperation.GreaterEqual) {
              values.constrainMin(value);
            }
            if (constraintValue.operation === EBinaryOperation.GreaterThan) {
              values.constrainMin(value + 1n);
            }
            if (constraintValue.operation === EBinaryOperation.LessEqual) {
              values.constrainMax(value);
            }
            if (constraintValue.operation === EBinaryOperation.LessThan) {
              values.constrainMax(value - 1n);
            }
            if (constraintValue.operation === EBinaryOperation.Equal) {
              values.constrainEq(value);
            }
            if (constraintValue.operation === EBinaryOperation.NotEqual) {
              values.constrainNe(value);
            }
          }
        }
      },
      constrainExactFromExprIfPossible: (fromExprId: Semantic.ExprId) => {
        const fromExpr = sr.exprNodes.get(fromExprId);
        function applyLiteral(literal: Semantic.ExprId) {
          const value = sr.exprNodes.get(literal);
          assert(value.variant === Semantic.ENode.LiteralExpr);
          assert(
            value.literal.type === EPrimitive.u8 ||
              value.literal.type === EPrimitive.u16 ||
              value.literal.type === EPrimitive.u32 ||
              value.literal.type === EPrimitive.u64 ||
              value.literal.type === EPrimitive.usize ||
              value.literal.type === EPrimitive.i8 ||
              value.literal.type === EPrimitive.i16 ||
              value.literal.type === EPrimitive.i32 ||
              value.literal.type === EPrimitive.i64 ||
              value.literal.type === EPrimitive.int
          );
          values.constrainEq(value.literal.value);
        }

        if (fromExpr.variant === Semantic.ENode.LiteralExpr) {
          applyLiteral(fromExprId);
        } else if (fromExpr.variant === Semantic.ENode.SymbolValueExpr) {
          const symbol = sr.symbolNodes.get(fromExpr.symbol);
          assert(symbol.variant === Semantic.ENode.VariableSymbol);
          if (symbol.comptime && symbol.comptimeValue) {
            applyLiteral(symbol.comptimeValue);
          }
        } else if (fromExpr.variant === Semantic.ENode.ExplicitCastExpr) {
          values.constrainExactFromExprIfPossible(fromExpr.expr);
        }
      },
    };

    return values;
  }

  // Narrowing works on types, but a tagged union may give several tags the
  // same type (`union { Left: P, Right: P }`), and then a type does not
  // identify a tag. These two decide what a narrowing may do to a union with
  // the given (alias-resolved) members.
  //
  // The single tag the narrowing leaves, or null: a type shared by several
  // tags never collapses the union to a value.
  export function narrowedSingleTag(
    members: Semantic.TypeUseId[],
    possibleVariants: Set<Semantic.TypeUseId>
  ): number | null {
    if (possibleVariants.size !== 1) {
      return null;
    }
    const only = [...possibleVariants][0];
    const tags = members.filter((m) => m === only);
    return tags.length === 1 ? members.indexOf(only) : null;
  }

  // Whether the narrowing drops variants and can be expressed as the untagged
  // union of the rest -- never for a union whose tags share a type, which
  // that untagged union could not tell apart.
  export function narrowsToSubset(
    members: Semantic.TypeUseId[],
    possibleVariants: Set<Semantic.TypeUseId>
  ): boolean {
    return (
      new Set(members).size === members.length &&
      possibleVariants.size !== members.length
    );
  }

  export function typeNarrowing(sr: Semantic.Context) {
    return {
      possibleVariants: new Set<Semantic.TypeUseId>(),

      addVariants: function (members: Semantic.TypeUseId[]) {
        for (const m of members) {
          this.possibleVariants.add(m);
        }
      },

      constrainFromConstraints: function (
        constraints: ConstraintSet,
        fromExprId: Semantic.ExprId
      ) {
        const fromExpr = sr.exprNodes.get(fromExprId);
        if (fromExpr.variant === Semantic.ENode.SymbolValueExpr) {
          for (const c of constraints.toArray()) {
            if (c.variableSymbol !== fromExpr.symbol) {
              continue;
            }
            this.constrainFromConstraint(c.constraintValue);
          }
        }

        if (
          fromExpr.variant === Semantic.ENode.ReactiveReadExpr ||
          fromExpr.variant === Semantic.ENode.ComputedReadExpr
        ) {
          const inner = sr.exprNodes.get(fromExpr.value);
          if (inner.variant === Semantic.ENode.SymbolValueExpr) {
            const path: ConstraintPath = {
              root: { kind: "symbol", symbolId: inner.symbol },
              path: [],
            };
            const constraintsForPath = constraints.getPathConstraint(path);
            for (const c of constraintsForPath) {
              this.constrainFromConstraint(c);
            }
            return;
          }
        }

        const path = extractConstraintPath(sr, fromExprId);
        if (path) {
          const constraintsForPath = constraints.getPathConstraint(path);
          if (constraintsForPath.length > 0) {
            for (const c of constraintsForPath) {
              this.constrainFromConstraint(c);
            }
            return;
          }
        }
      },

      constrainFromConstraint: function (cv: ConstraintValue) {
        if (cv.kind === "union") {
          if (cv.operation === "is") {
            // Keep only this variant
            const oldMembers = new Set(this.possibleVariants);
            if (cv.typeUse || cv.typeDef) {
              this.possibleVariants.clear();
            }

            if (cv.typeUse) {
              this.possibleVariants.add(cv.typeUse);
            }
            if (cv.typeDef) {
              oldMembers.forEach((m) => {
                const typeDef = sr.typeUseNodes.get(m).type;
                if (typeDef === cv.typeDef) {
                  this.possibleVariants.add(m);
                }
              });
            }
          } else if (cv.operation === "isNot") {
            // Exclude this variant
            if (cv.typeUse) {
              this.possibleVariants.delete(cv.typeUse);
            }
            if (cv.typeDef) {
              const remove = new Set<Semantic.TypeUseId>();
              this.possibleVariants.forEach((m) => {
                const typeDef = sr.typeUseNodes.get(m).type;
                if (typeDef === cv.typeDef) {
                  remove.add(m);
                }
              });
              for (const r of remove) {
                this.possibleVariants.delete(r);
              }
            }
          }
        } else if (cv.kind === "union-one-of") {
          // Keep only the variants that are one of these
          const remove = new Set<Semantic.TypeUseId>();
          this.possibleVariants.forEach((m) => {
            const typeDef = sr.typeUseNodes.get(m).type;
            const isOneOf = cv.alternatives.some(
              (a) => a.typeUse === m || (a.typeDef !== undefined && a.typeDef === typeDef)
            );
            if (!isOneOf) {
              remove.add(m);
            }
          });
          for (const r of remove) {
            this.possibleVariants.delete(r);
          }
        }
      },
    };
  }

  export enum Mode {
    Implicit = 0,
    Explicit = 1,
  }

  export function MakeConversionOrThrow(
    sr: Semantic.Context,
    fromExprId: Semantic.ExprId,
    toId: Semantic.TypeUseId,
    constraints: ConstraintSet,
    sourceloc: SourceLoc,
    mode: Mode,
    unsafe: boolean
  ) {
    const c = MakeConversion(
      sr,
      fromExprId,
      toId,
      constraints,
      sourceloc,
      mode,
      unsafe
    );
    if (c.ok) {
      return c.expr;
    }
    throw new CompilerError(
      c.error,
      sourceloc,
      c.code ?? HazeErrorCode.NoSuitableConversionFound
    );
  }

  type ConversionPlanSuccess =
    | {
        kind: "keep";
      }
    | {
        kind: "produce-literal";
        literalValue: LiteralValue;
      }
    | {
        kind: "basic-c-cast";
        integerNarrowingRange?: { min: bigint; max: bigint };
      }
    | {
        kind: "reactive-read";
      }
    | {
        kind: "computed-read";
      }
    | {
        kind: "reactive-read-to-union";
        index: number;
        memberTypeUseId: Semantic.TypeUseId;
      }
    | {
        kind: "computed-read-to-union";
        index: number;
        memberTypeUseId: Semantic.TypeUseId;
      }
    | {
        kind: "union-to-value";
        tag: number;
        // The narrowed member when it is the target with other rights
        // (`mut B` read as `B`): extracted as itself, then cast like any
        // mutability change. Null when the member is the target.
        memberTypeUseId: Semantic.TypeUseId | null;
      }
    | {
        kind: "value-to-union";
        index: number;
      }
    | {
        kind: "union-to-union";
      }
    | {
        kind: "union-tag-check";
        comparisonTypesAnd: Semantic.TypeUseId[];
        invertCheck: boolean;
      }
    | {
        kind: "clone-struct-to-target-type";
      }
    | {
        // Anonymous struct -> anonymous struct, member by member (§3.4).
        kind: "structural-struct-conversion";
      }
    | {
        // A tuple literal built as the target tuple type, element by element.
        kind: "tuple-literal-elements";
      }
    | {
        // A named struct's own `operator as` produces the target (§4).
        kind: "convert-via-cast-operator";
        castOperator: Semantic.SymbolId;
      }
    | {
        // ...and then into the union variant it produced (§4.2).
        kind: "convert-into-union-variant";
        index: number;
        memberTypeUseId: Semantic.TypeUseId;
      }
    | {
        kind: "construct-via-constructor";
        unsafe: boolean;
      };

  type ConversionPlanError = {
    kind: "error";
    message: string;
    // Absent: NoSuitableConversionFound.
    code?: HazeErrorCode;
  };

  type ConversionPlan = ConversionPlanSuccess | ConversionPlanError;

  /** A struct's members as a name -> (symbol, type) map, in declared order. */
  function structMembersByName(
    sr: Semantic.Context,
    struct: Semantic.StructDatatypeDef
  ): Map<string, { symbolId: Semantic.SymbolId; type: Semantic.TypeUseId }> {
    const out = new Map<
      string,
      { symbolId: Semantic.SymbolId; type: Semantic.TypeUseId }
    >();
    for (const memberId of struct.members) {
      const member = sr.symbolNodes.get(memberId);
      if (member.variant !== Semantic.ENode.VariableSymbol) {
        continue;
      }
      assert(member.type);
      out.set(member.name, { symbolId: memberId, type: member.type });
    }
    return out;
  }

  /**
   * Why `target` cannot be built from `source` structurally, or null when it can.
   *
   * "Can" means every member of the TARGET is satisfiable: present in the source
   * and implicitly convertible, or defaulted (which covers optional members,
   * since collection gives those a `none` default). Excess members on the source
   * are not a reason to refuse -- they are dropped (§3.4).
   *
   * Member conversion goes through the ordinary rules, which is what makes the
   * recursion in §4.2 work: a member that needs `operator as` gets it.
   */
  function unsatisfiedStructuralMembers(
    sr: Semantic.Context,
    source: Semantic.StructDatatypeDef,
    target: Semantic.StructDatatypeDef,
    sourceExprId: Semantic.ExprId,
    constraints: ConstraintSet,
    sourceloc: SourceLoc
  ): string | null {
    const sourceMembers = structMembersByName(sr, source);
    const defaulted = new Set(
      target.memberDefaultValues.map((d) => d.memberName)
    );

    const problems: string[] = [];
    for (const [name, targetMember] of structMembersByName(sr, target)) {
      const sourceMember = sourceMembers.get(name);
      if (!sourceMember) {
        if (!defaulted.has(name)) {
          problems.push(`'${name}' is missing and has no default`);
        }
        continue;
      }
      const memberPlan = buildConversionPlan(
        sr,
        sr.b.addExpr(sr, {
          variant: Semantic.ENode.MemberAccessExpr,
          instanceIds: [],
          expr: sourceExprId,
          memberName: name,
          type: sourceMember.type,
          sourceloc: sourceloc,
          isTemporary: true,
          flow: Semantic.FlowResult.fallthrough(),
          writes: Semantic.WriteResult.empty(),
        })[1],
        targetMember.type,
        constraints,
        sourceloc,
        Mode.Implicit,
        false
      );
      if (memberPlan.kind === "error") {
        problems.push(`'${name}': ${memberPlan.message}`);
      }
    }
    return problems.length === 0 ? null : problems.join("; ");
  }

  /**
   * Why `sourceExpr` cannot become a value of the `crossthread` closure type
   * `target` (docs/async-decisions.md S5-2, S5-4, C594), or null when it can
   * (or `target` is no crossthread type). Such a closure is called on another
   * thread with arguments from the caller and hands its result back, so its
   * environment, every parameter and its result must cross threads. Only a
   * closure made right here has an environment the compiler can see: a
   * lambda, a function, a method bound to its receiver. A closure value whose
   * type is only a signature never crosses (C592), unless that type is
   * crossthread already.
   */
  export function crossthreadConversionError(
    sr: Semantic.Context,
    sourceExpr: Semantic.Expression,
    source: Semantic.CallableDatatypeDef,
    target: Semantic.CallableDatatypeDef,
    targetTypeText: string
  ): string | null {
    if (!target.crossthread || source.crossthread) {
      return null;
    }
    const prefix = `This closure cannot become '${targetTypeText}', which crosses threads`;
    if (sourceExpr.variant !== Semantic.ENode.CallableExpr) {
      return `${prefix}: its type is only a signature, which says nothing about what it captured (C592). Pass the lambda itself, or keep it in a variable of a 'crossthread' closure type`;
    }
    const steps: { what: string; type: Semantic.TypeUseId }[] = [];
    const env = sourceExpr.envType;
    if (env?.type === "lambda") {
      for (const capture of env.captures) {
        steps.push({ what: `capture '${capture.name}'`, type: capture.type });
      }
    } else if (env?.type === "method") {
      steps.push({ what: "receiver 'this'", type: env.thisExprType });
    }
    const fn = sr.typeDefNodes.get(target.functionType);
    assert(fn.variant === Semantic.ENode.FunctionDatatype);
    fn.parameters.forEach((p, i) => {
      steps.push({ what: `parameter ${i + 1}`, type: p.type });
    });
    steps.push({ what: "result", type: fn.returnType });
    for (const step of steps) {
      const f = Crossing.failure(sr, step.type);
      if (f !== null) {
        return `${prefix}: ${Crossing.explain(sr, f, step)}`;
      }
    }
    return null;
  }

  function checkFunctionDatatypeCompatibility(
    sr: Semantic.Context,
    resolvedSourceTypeDef: Semantic.FunctionDatatypeDef,
    sourceTypeText: string,
    resolvedTargetTypeDef: Semantic.FunctionDatatypeDef,
    targetTypeText: string
  ): ConversionPlan | "success" {
    if (!resolvedTargetTypeDef.requires.final) {
      return {
        kind: "error",
        message:
          "Cannot use a non-final function datatype as a conversion target",
      };
    }

    if (!resolvedSourceTypeDef.requires.final) {
      return {
        kind: "error",
        message:
          "Cannot convert a non-final function datatype, that is not fully elaborated yet. Remember to manually mark functions as final if they are extern or participate in recursion.",
      };
    }

    assert(resolvedSourceTypeDef.concrete && resolvedTargetTypeDef.concrete);

    // A Haze function receives the caller's context as a hidden first
    // argument, an `extern C` one does not (Axiom C209, C402): the two are
    // never the same type, whatever their signatures.
    if (resolvedSourceTypeDef.externC !== resolvedTargetTypeDef.externC) {
      const marker = (externC: boolean) =>
        externC
          ? "an 'extern C' function type (no context, what C can call)"
          : "a Haze function type (it receives the caller's context)";
      return {
        kind: "error",
        message: `Value of type ${sourceTypeText} cannot be used as type ${targetTypeText}: the source is ${marker(resolvedSourceTypeDef.externC)}, the target is ${marker(resolvedTargetTypeDef.externC)}. Only identical function types convert.`,
      };
    }

    if (
      resolvedSourceTypeDef.parameters.length !==
      resolvedTargetTypeDef.parameters.length
    ) {
      return {
        kind: "error",
        message: `Value of type ${sourceTypeText} cannot be used as type ${targetTypeText}, because the number of parameters does not match`,
      };
    }

    assert(
      resolvedSourceTypeDef.parameters.length ===
        resolvedTargetTypeDef.parameters.length
    );
    const paramsMatch = resolvedSourceTypeDef.parameters.map(
      (p, i) =>
        sr.e.resolveAlias(resolvedTargetTypeDef.parameters[i].type) ===
        sr.e.resolveAlias(p.type)
    );
    if (paramsMatch.some((m) => !m)) {
      const nonmatchingParameters: string[] = [];
      for (let i = 0; i < paramsMatch.length; i++) {
        if (!paramsMatch[i]) {
          nonmatchingParameters.push(`#${i}`);
        }
      }
      return {
        kind: "error",
        message: `Value of type ${sourceTypeText} cannot be used as type ${targetTypeText}, because the parameters ${nonmatchingParameters.join(", ")} are not compatible`,
      };
    }

    if (
      sr.e.resolveAlias(resolvedSourceTypeDef.returnType) !==
      sr.e.resolveAlias(resolvedTargetTypeDef.returnType)
    ) {
      return {
        kind: "error",
        message: `Value of type ${sourceTypeText} cannot be used as type ${targetTypeText}, because the return types do not match`,
      };
    }

    if (
      resolvedSourceTypeDef.requires.noreturnIf !==
      resolvedTargetTypeDef.requires.noreturnIf
    ) {
      return {
        kind: "error",
        message: `Value of type ${sourceTypeText} cannot be used as type ${targetTypeText}, because the functions have different noreturn_if requirements`,
      };
    }

    if (
      resolvedSourceTypeDef.requires.noreturn !==
      resolvedTargetTypeDef.requires.noreturn
    ) {
      return {
        kind: "error",
        message: `Value of type ${sourceTypeText} cannot be used as type ${targetTypeText}, because the functions have different noreturn requirements`,
      };
    }

    if (resolvedSourceTypeDef.vararg !== resolvedTargetTypeDef.vararg) {
      return {
        kind: "error",
        message: `Value of type ${sourceTypeText} cannot be used as type ${targetTypeText}, because the functions have different variadic argument requirements`,
      };
    }

    if (
      !resolvedSourceTypeDef.requires.pure &&
      resolvedTargetTypeDef.requires.pure
    ) {
      return {
        kind: "error",
        message:
          "Passing an impure function to a value that requires it to be pure. This is not safe as the caller may assume no side effects which the given function could have.",
      };
    }

    return "success";
  }

  function buildConversionPlan(
    sr: Semantic.Context,
    sourceExprId: Semantic.ExprId,
    rawTargetTypeUseId: Semantic.TypeUseId,
    constraints: ConstraintSet,
    _sourceloc: SourceLoc,
    mode: Mode,
    unsafe: boolean
  ): ConversionPlan {
    // WARNING: It is very important that the types are canonicalized here!!! (Resolving aliases)
    // In order to make aliases comparable.
    // All of those types are already fully resolved. They all must be used for type checking, BUT they cannot be
    // used for anything else, they CANNOT be returned, because otherwise later code will use the incorrect alias
    // values.
    const sourceExpr = sr.exprNodes.get(sourceExprId);
    const resolvedSourceTypeUseId = sr.e.resolveAlias(sourceExpr.type);
    const resolvedSourceTypeUse = sr.typeUseNodes.get(resolvedSourceTypeUseId);
    const resolvedSourceTypeDefId = resolvedSourceTypeUse.type;
    const resolvedSourceTypeDef = sr.typeDefNodes.get(resolvedSourceTypeDefId);
    const resolvedTargetTypeUseId = sr.e.resolveAlias(rawTargetTypeUseId);
    const resolvedTargetTypeUse = sr.typeUseNodes.get(resolvedTargetTypeUseId);
    const resolvedTargetTypeDefId = resolvedTargetTypeUse.type;
    const resolvedTargetTypeDef = sr.typeDefNodes.get(resolvedTargetTypeDefId);
    const sourceTypeText = Semantic.serializeTypeUseWithAliasAKA(
      sr,
      sourceExpr.type
    );
    const targetTypeText = Semantic.serializeTypeUseWithAliasAKA(
      sr,
      rawTargetTypeUseId
    );

    // naive return, it's the same type so just remove the cast
    if (resolvedSourceTypeUseId === resolvedTargetTypeUseId) {
      return { kind: "keep" };
    }

    // A tuple converts only while it is being constructed (docs/tuples.md): a
    // tuple literal is built as the target type, each element taking the
    // ordinary implicit conversion to its element type. A tuple that already
    // exists never becomes another tuple type; only its mutability may change
    // (the const rule further down, for the same element types).
    if (
      resolvedSourceTypeDef.variant === Semantic.ENode.TupleDatatype &&
      resolvedTargetTypeDef.variant === Semantic.ENode.TupleDatatype &&
      resolvedSourceTypeDefId !== resolvedTargetTypeDefId
    ) {
      if (sourceExpr.variant !== Semantic.ENode.StructLiteralExpr) {
        return {
          kind: "error",
          message: `A tuple that already exists never converts to another tuple type: '${sourceTypeText}' is not '${targetTypeText}'. Construct the target from its elements, '(t[0], t[1], ...)', which converts each element.`,
          code: HazeErrorCode.TupleValueDoesNotConvert,
        };
      }
      if (
        resolvedSourceTypeDef.elements.length !==
        resolvedTargetTypeDef.elements.length
      ) {
        return {
          kind: "error",
          message: `A tuple of ${resolvedSourceTypeDef.elements.length} elements cannot become '${targetTypeText}', which has ${resolvedTargetTypeDef.elements.length}`,
        };
      }
      for (let i = 0; i < sourceExpr.assign.length; i++) {
        const element = buildConversionPlan(
          sr,
          sourceExpr.assign[i].value,
          resolvedTargetTypeDef.elements[i],
          constraints,
          _sourceloc,
          Mode.Implicit,
          false
        );
        if (element.kind === "error") {
          return {
            kind: "error",
            message: `Element ${i} of the tuple: ${element.message}`,
            code: element.code,
          };
        }
      }
      return { kind: "tuple-literal-elements" };
    }

    // Computed<Alias<T>> → Computed<T>: the identity check above fails when the
    // wrapped types differ only by alias, so resolve inner aliases explicitly.
    if (
      resolvedSourceTypeDef.variant === Semantic.ENode.ComputedDatatype &&
      resolvedTargetTypeDef.variant === Semantic.ENode.ComputedDatatype &&
      sr.e.resolveAlias(resolvedSourceTypeDef.wrappedType) ===
        sr.e.resolveAlias(resolvedTargetTypeDef.wrappedType)
    ) {
      return { kind: "keep" };
    }

    // Conversion from LiteralDatatype to PrimitiveDatatype
    // When a literal type like "hello" (LiteralDatatype) needs to become str (PrimitiveDatatype)
    if (
      resolvedSourceTypeDef.variant === Semantic.ENode.LiteralDatatype &&
      resolvedTargetTypeDef.variant === Semantic.ENode.PrimitiveDatatype
    ) {
      if (
        resolvedSourceTypeDef.literalValue.type ===
        resolvedTargetTypeDef.primitive
      ) {
        return {
          kind: "produce-literal",
          literalValue: resolvedSourceTypeDef.literalValue,
        };
      }
      // Handle conversion from string literal to cstr/ccstr
      if (
        resolvedSourceTypeDef.literalValue.type === EPrimitive.str &&
        (resolvedTargetTypeDef.primitive === EPrimitive.cstr ||
          resolvedTargetTypeDef.primitive === EPrimitive.ccstr)
      ) {
        return {
          kind: "produce-literal",
          literalValue: {
            type: resolvedTargetTypeDef.primitive,
            prefix: null,
            value: resolvedSourceTypeDef.literalValue.value,
          },
        };
      }
    }

    // Conversion from str to cstr
    if (
      resolvedSourceTypeDef.variant === Semantic.ENode.PrimitiveDatatype &&
      resolvedTargetTypeDef.variant === Semantic.ENode.PrimitiveDatatype &&
      resolvedSourceTypeDef.primitive === EPrimitive.str &&
      (resolvedTargetTypeDef.primitive === EPrimitive.cstr ||
        resolvedTargetTypeDef.primitive === EPrimitive.ccstr)
    ) {
      if (sourceExpr.variant === Semantic.ENode.LiteralExpr) {
        assert(sourceExpr.literal.type === EPrimitive.str);
        return {
          kind: "produce-literal",
          literalValue: {
            type: resolvedTargetTypeDef.primitive,
            prefix: null,
            value: sourceExpr.literal.value,
          },
        };
      }
      return {
        kind: "error",
        message:
          "Conversion from str to cstr/ccstr (char*/const char*) is not possible because the value is not known at compile time, therefore no C string literal can be emitted that preserves null termination. Either make sure the value is known at compile time, or use 'str.cstr(arena)' to clone the string at runtime.",
      };
    }

    // Storage-class conversions between uses of the same struct
    // (R&D/Storage Classes and References.md §6.2):
    //   ref -> value        implicit copy (clone)
    //   stackref -> value   implicit copy (clone)
    //   ref -> stackref     implicit, free (immortal generation)
    //   value -> ref        never: heap storage is only created by filling a
    //                       `ref` slot with a literal (I6)
    //   value -> stackref   never at a use site: only `let stackref` creates one (I7)
    //   stackref -> ref     never
    if (
      resolvedSourceTypeDef.variant === Semantic.ENode.StructDatatype &&
      resolvedTargetTypeDef.variant === Semantic.ENode.StructDatatype &&
      resolvedSourceTypeUse.type === resolvedTargetTypeUse.type &&
      resolvedSourceTypeUse.storage !== resolvedTargetTypeUse.storage
    ) {
      const from = resolvedSourceTypeUse.storage;
      const to = resolvedTargetTypeUse.storage;
      if (to === EStorageClass.Value) {
        // Copy out of a reference. A copy always happens, so mutability of the
        // source does not matter. nocopy is enforced by the caller (checkNocopy).
        return {
          kind: "clone-struct-to-target-type",
        };
      }
      if (from === EStorageClass.Ref && to === EStorageClass.Stackref) {
        return {
          kind: "basic-c-cast",
        };
      }
      if (from === EStorageClass.Value && to === EStorageClass.Ref) {
        return {
          kind: "error",
          message: `'${sourceTypeText}' is a value and cannot become a '${targetTypeText}': a value never silently becomes a heap object. Construct it in the 'ref' slot directly (e.g. 'let x: ${targetTypeText} = { ... }'), or change the receiver to take 'stackref ${Semantic.serializeTypeUse(sr, makeTypeUse(sr, resolvedTargetTypeUse.type, EDatatypeMutability.Default, EStorageClass.Value, _sourceloc)[1])}'.`,
        };
      }
      if (from === EStorageClass.Value && to === EStorageClass.Stackref) {
        return {
          kind: "error",
          message: `'${sourceTypeText}' is a value and cannot be passed as '${targetTypeText}' at a use site. Declare it with 'let stackref x = ...' to create a stack reference.`,
        };
      }
      if (from === EStorageClass.Stackref && to === EStorageClass.Ref) {
        return {
          kind: "error",
          message: `A 'stackref' can never become a 'ref': '${sourceTypeText}' may point at scope-resident storage that the GC does not manage.`,
        };
      }
    }

    // Conversion from T[N] to T[]
    // if (
    //   resolvedSourceTypeDef.variant === Semantic.ENode.ArrayDatatype &&
    //   resolvedTargetTypeDef.variant === Semantic.ENode.SliceDatatype &&
    //   resolvedSourceTypeDef.datatype === resolvedTargetTypeDef.datatype
    // ) {
    //   return Semantic.addNode(sr, {
    //     variant:
    //   })
    // }

    // Functions and `cptr` (R&D/Storage Classes and References.md, FFI):
    // a function becomes a `cptr` only when asked to (`f as cptr`), and a
    // `cptr` never becomes a function. The escape hatch is inline C.
    {
      const isCptr = (def: Semantic.TypeDef) =>
        def.variant === Semantic.ENode.PrimitiveDatatype &&
        def.primitive === EPrimitive.cptr;
      if (
        isCptr(resolvedSourceTypeDef) &&
        (resolvedTargetTypeDef.variant === Semantic.ENode.FunctionDatatype ||
          resolvedTargetTypeDef.variant === Semantic.ENode.CallableDatatype)
      ) {
        return {
          kind: "error",
          message: `A 'cptr' cannot be converted to the function type ${targetTypeText}: nothing is known about what it points to. Call through it in inline C instead.`,
          code: HazeErrorCode.CptrToFunction,
        };
      }
      if (
        resolvedSourceTypeDef.variant === Semantic.ENode.FunctionDatatype &&
        isCptr(resolvedTargetTypeDef)
      ) {
        if (mode !== Mode.Explicit) {
          return {
            kind: "error",
            message: `A function converts to 'cptr' only explicitly: write '... as cptr'. ${sourceTypeText} is ${resolvedSourceTypeDef.externC ? "an 'extern C' function" : "a Haze function, which expects the caller's context as its first argument"}.`,
            code: HazeErrorCode.FunctionToCptrNeedsExplicitCast,
          };
        }
        return {
          kind: "basic-c-cast",
        };
      }
      if (
        resolvedSourceTypeDef.variant === Semantic.ENode.CallableDatatype &&
        isCptr(resolvedTargetTypeDef)
      ) {
        return {
          kind: "error",
          message: `A closure (${sourceTypeText}) never converts to 'cptr': it is a function together with its environment, which a single pointer cannot hold`,
        };
      }
    }

    // From none to cptr (represents nullptr)
    if (
      resolvedSourceTypeDef.variant === Semantic.ENode.PrimitiveDatatype &&
      resolvedSourceTypeDef.primitive === EPrimitive.none &&
      resolvedTargetTypeDef.variant === Semantic.ENode.PrimitiveDatatype &&
      resolvedTargetTypeDef.primitive === EPrimitive.cptr
    ) {
      return {
        kind: "basic-c-cast",
      };
    }

    // From object reference to cptr
    if (
      resolvedSourceTypeDef.variant === Semantic.ENode.StructDatatype &&
      resolvedSourceTypeUse.storage !== EStorageClass.Value &&
      resolvedTargetTypeDef.variant === Semantic.ENode.PrimitiveDatatype &&
      resolvedTargetTypeDef.primitive === EPrimitive.cptr
    ) {
      return {
        kind: "basic-c-cast",
      };
    }

    // Function conversions
    if (
      resolvedSourceTypeDef.variant === Semantic.ENode.FunctionDatatype &&
      resolvedTargetTypeDef.variant === Semantic.ENode.FunctionDatatype
    ) {
      const result = checkFunctionDatatypeCompatibility(
        sr,
        resolvedSourceTypeDef,
        sourceTypeText,
        resolvedTargetTypeDef,
        targetTypeText
      );
      if (result === "success") {
        return {
          kind: "basic-c-cast",
        };
      } else {
        return result;
      }
    }

    // Conversion between Integers
    if (
      Conversion.isIntegerById(sr, resolvedSourceTypeUse.type) &&
      Conversion.isIntegerById(sr, resolvedTargetTypeUse.type)
    ) {
      const fi = sr.typeUseNodes.get(sourceExpr.type);
      const f = sr.typeDefNodes.get(fi.type);
      assert(f.variant === Semantic.ENode.PrimitiveDatatype);
      const ti = sr.typeUseNodes.get(resolvedTargetTypeUseId);
      const t = sr.typeDefNodes.get(ti.type);
      assert(t.variant === Semantic.ENode.PrimitiveDatatype);
      const fromSigned = Conversion.isSignedInteger(f.primitive);
      const toSigned = Conversion.isSignedInteger(t.primitive);
      const fromBits = Conversion.getIntegerBits(f.primitive);
      const toBits = Conversion.getIntegerBits(t.primitive);

      if (fromSigned === toSigned && toBits >= fromBits) {
        // Totally safe
        return {
          kind: "basic-c-cast",
        };
      }
      const source = valueNarrowing(sr);
      source.addRange(...Conversion.getIntegerMinMax(f.primitive));
      source.constrainExactFromExprIfPossible(sourceExprId);
      source.constrainFromConstraints(constraints, sourceExprId);

      if (source.isWithinRange(...Conversion.getIntegerMinMax(t.primitive))) {
        const [min, max] = Conversion.getIntegerMinMax(t.primitive);
        return {
          kind: "basic-c-cast",
          integerNarrowingRange: { min: min, max: max },
        };
      }

      let sourceRangeText = "";
      if (source.isExact()) {
        sourceRangeText = `value ${source.isExact()!}`;
      } else {
        sourceRangeText = `range ${Conversion.prettyRanges(
          source.ranges,
          f.primitive,
          "integer"
        )}`;
      }

      const targetRangeText = Conversion.prettyRange(
        ...Conversion.getIntegerMinMax(t.primitive),
        t.primitive,
        "integer"
      );

      return {
        kind: "error",
        message: `Cannot implicitly convert ${sourceTypeText} to ${targetTypeText}: the value ${sourceRangeText} does not fit in the target range ${targetRangeText}. Constrain the value first with a conditional or an assertion.`,
      };
    }

    // Trivial Float <-> Float conversions for literals
    if (
      Conversion.isFloat(sr, resolvedSourceTypeUse.type) &&
      Conversion.isFloat(sr, resolvedTargetTypeUse.type)
    ) {
      // If it is a conversion between floats, it is trivially allowed if the value comes directly
      // from a literal, since it would generally not be an issue that precision is lost.
      // E.g. for "let x: f32 = 0.1" it's clear that we just want 0.1 as the closest representation
      // that fits in f32. For "let x: f32 = y", this is not the case and losing precision may be an issue.
      if (sourceExpr.variant === Semantic.ENode.LiteralExpr) {
        return {
          kind: "basic-c-cast",
        };
      }
    }

    // Explicit Integer <-> Float conversion
    if (
      ((Conversion.isFloat(sr, resolvedSourceTypeUse.type) &&
        Conversion.isIntegerById(sr, resolvedTargetTypeUse.type)) ||
        (Conversion.isIntegerById(sr, resolvedSourceTypeUse.type) &&
          Conversion.isFloat(sr, resolvedTargetTypeUse.type))) &&
      mode === Mode.Explicit
    ) {
      return {
        kind: "basic-c-cast",
      };
    }

    // Conversions from Integer to float
    if (
      Conversion.isIntegerById(sr, resolvedSourceTypeUse.type) &&
      Conversion.isFloat(sr, resolvedTargetTypeUse.type)
    ) {
      const fi = sr.typeUseNodes.get(sourceExpr.type);
      const f = sr.typeDefNodes.get(fi.type);
      assert(f.variant === Semantic.ENode.PrimitiveDatatype);
      const ti = sr.typeUseNodes.get(resolvedTargetTypeUseId);
      const t = sr.typeDefNodes.get(ti.type);
      assert(t.variant === Semantic.ENode.PrimitiveDatatype);
      const floatSafeIntegerRange = Conversion.getFloatMinMaxSafeIntegerRange(
        t.primitive
      );

      const source = valueNarrowing(sr);
      source.addRange(...Conversion.getIntegerMinMax(f.primitive));
      source.constrainExactFromExprIfPossible(sourceExprId);
      source.constrainFromConstraints(constraints, sourceExprId);

      if (source.isWithinRange(...floatSafeIntegerRange)) {
        return {
          kind: "basic-c-cast",
        };
      }

      let sourceRangeText = "";
      if (source.isExact()) {
        sourceRangeText = `value ${source.isExact()!}`;
      } else {
        sourceRangeText = `range ${Conversion.prettyRanges(source.ranges, f.primitive, "integer")}`;
      }

      const targetRangeText = Conversion.prettyRange(
        ...floatSafeIntegerRange,
        t.primitive,
        "float"
      );

      return {
        kind: "error",
        message: `Cannot implicitly convert ${sourceTypeText} to ${targetTypeText}: ${targetTypeText} can only exactly represent integers in the range ${targetRangeText}, but the source has ${sourceRangeText}. Constrain the value first with a conditional or assertion, or use an explicit cast ('... as ${targetTypeText}') if precision loss is acceptable.`,
      };
    }

    // From Float to Integer
    if (
      Conversion.isFloat(sr, resolvedSourceTypeUse.type) &&
      Conversion.isIntegerById(sr, resolvedTargetTypeUse.type)
    ) {
      const fi = sr.typeUseNodes.get(sourceExpr.type);
      const f = sr.typeDefNodes.get(fi.type);
      assert(f.variant === Semantic.ENode.PrimitiveDatatype);
      const ti = sr.typeUseNodes.get(resolvedTargetTypeUseId);
      const t = sr.typeDefNodes.get(ti.type);
      assert(t.variant === Semantic.ENode.PrimitiveDatatype);

      return {
        kind: "error",
        message: `Cannot implicitly convert ${sourceTypeText} to ${targetTypeText}: floating-point values may have a fractional part that cannot be represented as an integer. Use an explicit cast ('... as ${targetTypeText}') if truncating toward zero is acceptable.`,
      };
    }

    // Conversions between floats
    if (
      (resolvedSourceTypeDef.variant === Semantic.ENode.PrimitiveDatatype &&
        resolvedSourceTypeDef.primitive === EPrimitive.real &&
        resolvedTargetTypeDef.variant === Semantic.ENode.PrimitiveDatatype &&
        resolvedTargetTypeDef.primitive === EPrimitive.f64) ||
      (resolvedSourceTypeDef.variant === Semantic.ENode.PrimitiveDatatype &&
        resolvedSourceTypeDef.primitive === EPrimitive.f64 &&
        resolvedTargetTypeDef.variant === Semantic.ENode.PrimitiveDatatype &&
        resolvedTargetTypeDef.primitive === EPrimitive.real)
    ) {
      return {
        kind: "basic-c-cast",
      };
    }
    if (
      (resolvedSourceTypeDef.variant === Semantic.ENode.PrimitiveDatatype &&
        resolvedSourceTypeDef.primitive === EPrimitive.f32 &&
        resolvedTargetTypeDef.variant === Semantic.ENode.PrimitiveDatatype &&
        resolvedTargetTypeDef.primitive === EPrimitive.f64) ||
      (resolvedSourceTypeDef.variant === Semantic.ENode.PrimitiveDatatype &&
        resolvedSourceTypeDef.primitive === EPrimitive.f32 &&
        resolvedTargetTypeDef.variant === Semantic.ENode.PrimitiveDatatype &&
        resolvedTargetTypeDef.primitive === EPrimitive.real)
    ) {
      return {
        kind: "basic-c-cast",
      };
    }

    if (
      (resolvedSourceTypeDef.variant === Semantic.ENode.PrimitiveDatatype &&
        resolvedSourceTypeDef.primitive === EPrimitive.real &&
        resolvedTargetTypeDef.variant === Semantic.ENode.PrimitiveDatatype &&
        resolvedTargetTypeDef.primitive === EPrimitive.f32) ||
      (resolvedSourceTypeDef.variant === Semantic.ENode.PrimitiveDatatype &&
        resolvedSourceTypeDef.primitive === EPrimitive.f64 &&
        resolvedTargetTypeDef.variant === Semantic.ENode.PrimitiveDatatype &&
        resolvedTargetTypeDef.primitive === EPrimitive.f32)
    ) {
      if (mode !== Mode.Explicit) {
        return {
          kind: "error",
          message: `Cannot implicitly convert ${sourceTypeText} to ${targetTypeText}: the conversion is narrowing and may lose precision. If precision loss is acceptable, cast explicitly using '... as ${targetTypeText}'.`,
        };
      }
      return {
        kind: "basic-c-cast",
      };
    }

    // Atomic arrays (docs/async-decisions.md S5-9): an array literal, which
    // nothing else references (as C146 says of struct literals), may become
    // one; no other array may, since code elsewhere would go on using it
    // without the lock. An atomic array never becomes a plain one.
    if (
      resolvedSourceTypeDef.variant === Semantic.ENode.DynamicArrayDatatype &&
      resolvedTargetTypeDef.variant === Semantic.ENode.DynamicArrayDatatype &&
      resolvedSourceTypeDef.atomic &&
      !resolvedTargetTypeDef.atomic
    ) {
      return {
        kind: "error",
        message: `Cannot use ${sourceTypeText} as ${targetTypeText}: an atomic array never becomes a plain one, whose operations would not take its lock`,
        code: HazeErrorCode.ConversionToOrFromAtomicArray,
      };
    }
    if (
      resolvedSourceTypeDef.variant === Semantic.ENode.DynamicArrayDatatype &&
      resolvedTargetTypeDef.variant === Semantic.ENode.DynamicArrayDatatype &&
      !resolvedSourceTypeDef.atomic &&
      resolvedTargetTypeDef.atomic
    ) {
      if (sourceExpr.variant !== Semantic.ENode.ArrayLiteralExpr) {
        return {
          kind: "error",
          message: `Cannot use ${sourceTypeText} as ${targetTypeText}: only an array literal becomes an atomic array, since any other array may also be used elsewhere without the lock`,
          code: HazeErrorCode.ConversionToOrFromAtomicArray,
        };
      }
      if (
        sr.e.resolveAlias(resolvedSourceTypeDef.datatype) !==
        sr.e.resolveAlias(resolvedTargetTypeDef.datatype)
      ) {
        return {
          kind: "error",
          message: `Cannot use ${sourceTypeText} as ${targetTypeText}: the elements differ`,
          code: HazeErrorCode.ConversionToOrFromAtomicArray,
        };
      }
      return {
        kind: "basic-c-cast",
      };
    }

    // Dynamic arrays whose elements differ only in mutability (see
    // arrayViewChange).
    {
      const view = arrayViewChange(sr, sourceExpr.type, rawTargetTypeUseId);
      if (view !== undefined) {
        if (view === null) {
          return {
            kind: "basic-c-cast",
          };
        }
        return {
          kind: "error",
          message: `Cannot use ${sourceTypeText} as ${targetTypeText}: ${view}`,
        };
      }
    }

    // Mutability conversions
    if (
      resolvedSourceTypeUse.type === resolvedTargetTypeUse.type &&
      resolvedSourceTypeUse.storage === resolvedTargetTypeUse.storage
    ) {
      const change = mutabilityChange(
        sr,
        sourceExprId,
        resolvedSourceTypeUse.mutability,
        rawTargetTypeUseId,
        resolvedTargetTypeUse.mutability,
        targetTypeText
      );
      // The unsafe explicit cast is the marked way past C597 (C171).
      if (
        change === null ||
        (resolvedTargetTypeUse.mutability === EDatatypeMutability.Const &&
          mode === Mode.Explicit &&
          unsafe)
      ) {
        return {
          kind: "basic-c-cast",
        };
      }
      return { kind: "error", message: change };
    }

    // Core conversions
    // if (
    //   IsStructurallyEquivalent(
    //     sr,
    //     sr.typeUseNodes.get(sourceExpr.type).type,
    //     sr.typeUseNodes.get(toId).type
    //   )
    // ) {
    //   return ok(
    //     Semantic.addExpr(sr, {
    //       variant: Semantic.ENode.ExplicitCastExpr,
    //       instanceIds: sourceExpr.instanceIds,
    //       expr: fromExprId,
    //       type: toId,
    //       sourceloc: sourceloc,
    //       isTemporary: sourceExpr.isTemporary,
    //     })[1]
    //   );
    // }

    // Union Conversions: Value to Union (simple)
    if (
      resolvedTargetTypeDef.variant === Semantic.ENode.UntaggedUnionDatatype
    ) {
      // Why a closure did not become a crossthread member it matches in
      // signature (S5-2): the reason, if no member takes it.
      let crossing: string | null = null;
      const matching = resolvedTargetTypeDef.members.findIndex((m) => {
        // Check Direct match against the resolved (alias-canonicalized) source type
        if (sr.e.resolveAlias(m) === resolvedSourceTypeUseId) {
          return true;
        }

        if (
          sr.typeUseNodes.get(sr.e.resolveAlias(m)).type !==
          sr.typeUseNodes.get(resolvedSourceTypeUseId).type
        ) {
          // A callable member still accepts a compatible callable -- a pure
          // lambda into an `(() => int) | none` slot is the everyday case
          // (`f?: () => int`); purity is inferred per lambda, so the type
          // ids rarely coincide even when the signatures do.
          const mDef = sr.typeDefNodes.get(
            sr.typeUseNodes.get(sr.e.resolveAlias(m)).type
          );
          const sDef = sr.typeDefNodes.get(
            sr.typeUseNodes.get(resolvedSourceTypeUseId).type
          );
          if (arrayViewChange(sr, resolvedSourceTypeUseId, m) === null) {
            return true;
          }
          if (
            mDef.variant === Semantic.ENode.CallableDatatype &&
            sDef.variant === Semantic.ENode.CallableDatatype
          ) {
            const fType = sr.typeDefNodes.get(sDef.functionType);
            const tType = sr.typeDefNodes.get(mDef.functionType);
            assert(fType.variant === Semantic.ENode.FunctionDatatype);
            assert(tType.variant === Semantic.ENode.FunctionDatatype);
            if (
              checkFunctionDatatypeCompatibility(sr, fType, "", tType, "") !==
              "success"
            ) {
              return false;
            }
            crossing = crossthreadConversionError(
              sr,
              sourceExpr,
              sDef,
              mDef,
              Semantic.serializeTypeUse(sr, m)
            );
            return crossing === null;
          }
          return false;
        }

        // The same struct in a different storage class is not this variant
        // as it stands: storing the reference into a value slot (or a value
        // into a reference slot) is a conversion of its own, handled below.
        if (
          sr.typeDefNodes.get(resolvedSourceTypeUse.type).variant ===
            Semantic.ENode.StructDatatype &&
          sr.typeUseNodes.get(sr.e.resolveAlias(m)).storage !==
            resolvedSourceTypeUse.storage
        ) {
          return false;
        }

        // The same type with another mutability: the one rule for that.
        return (
          mutabilityChange(
            sr,
            sourceExprId,
            resolvedSourceTypeUse.mutability,
            m,
            sr.typeUseNodes.get(sr.e.resolveAlias(m)).mutability,
            ""
          ) === null
        );
      });

      if (matching !== -1) {
        return {
          kind: "value-to-union",
          index: matching,
        };
      }
      if (crossing !== null) {
        return {
          kind: "error",
          message: crossing,
          code: HazeErrorCode.CannotCrossThreads,
        };
      }

      // A literal into a union of literal types ("lines" | "dots"): the
      // member that is that very literal, as it converts to that literal
      // type on its own (see the conversion to LiteralDatatype).
      if (sourceExpr.variant === Semantic.ENode.LiteralExpr) {
        const fromLiteral = sourceExpr.literal;
        const fromValue =
          "value" in fromLiteral ? fromLiteral.value : undefined;
        const literalMember = resolvedTargetTypeDef.members.findIndex((m) => {
          const mDef = sr.typeDefNodes.get(
            sr.typeUseNodes.get(sr.e.resolveAlias(m)).type
          );
          if (mDef.variant !== Semantic.ENode.LiteralDatatype) {
            return false;
          }
          const toLiteral = mDef.literalValue;
          const toValue = "value" in toLiteral ? toLiteral.value : undefined;
          return fromLiteral.type === toLiteral.type && fromValue === toValue;
        });
        if (literalMember !== -1) {
          return {
            kind: "value-to-union",
            index: literalMember,
          };
        }
      }

      // The source's own struct as a variant, in another storage class
      // (§6.2): a ref or stackref stored into a value variant is a copy, a ref
      // into a stackref variant is free. Matching these by type alone stored
      // the reference itself as the value payload, which emitted
      // uncompilable C. Converting into the variant first applies the
      // ordinary rules, including nocopy (§9) and the directions that are
      // never allowed (a value never becomes a ref).
      if (
        sr.typeDefNodes.get(resolvedSourceTypeUse.type).variant ===
        Semantic.ENode.StructDatatype
      ) {
        const storageMatches: number[] = [];
        resolvedTargetTypeDef.members.forEach((m, index) => {
          const mUse = sr.typeUseNodes.get(sr.e.resolveAlias(m));
          if (
            mUse.type !== resolvedSourceTypeUse.type ||
            mUse.storage === resolvedSourceTypeUse.storage
          ) {
            return;
          }
          const memberPlan = buildConversionPlan(
            sr,
            sourceExprId,
            m,
            constraints,
            _sourceloc,
            mode,
            unsafe
          );
          if (memberPlan.kind !== "error") {
            storageMatches.push(index);
          }
        });
        if (storageMatches.length === 1) {
          return {
            kind: "convert-into-union-variant",
            index: storageMatches[0],
            memberTypeUseId: resolvedTargetTypeDef.members[storageMatches[0]],
          };
        }
      }

      // No variant is the source's type outright. §4.2 requires `operator as`
      // to fire everywhere an implicit conversion happens, and a union variant
      // is one of those places: `let p: Point | none = someVec2;` has to reach
      // Point through the chain, exactly as `let p: Point = someVec2;` does.
      //
      // Exactly one variant must be reachable; two would be a conversion the
      // programmer did not clearly ask for.
      const reachable: number[] = [];
      resolvedTargetTypeDef.members.forEach((m, index) => {
        const memberPlan = buildConversionPlan(
          sr,
          sourceExprId,
          m,
          constraints,
          _sourceloc,
          mode,
          unsafe
        );
        // Only the two USER-DECLARED conversions of §4 count here. A variant
        // reachable by some broad built-in conversion (an integer widening,
        // say) must not silently win a union slot no exact match claimed --
        // that would be guessing, and §5's principle applies here too.
        if (
          memberPlan.kind === "convert-via-cast-operator" ||
          memberPlan.kind === "construct-via-constructor"
        ) {
          reachable.push(index);
        }
      });
      if (reachable.length === 1) {
        return {
          kind: "convert-into-union-variant",
          index: reachable[0],
          memberTypeUseId: resolvedTargetTypeDef.members[reachable[0]],
        };
      }
    }

    // Value To Tagged Union (i.e. Value-To-Result)
    if (resolvedTargetTypeDef.variant === Semantic.ENode.TaggedUnionDatatype) {
      const matchFunc = (m: { tag: string; type: Semantic.TypeUseId }) => {
        // Check Direct match
        if (sr.e.resolveAlias(m.type) === sr.e.resolveAlias(sourceExpr.type)) {
          return true;
        }

        // Check match with implicit mutability change. For a struct, only
        // within one storage class: a reference is never stored as a value
        // payload (or the reverse) by a mutability match.
        const mUse = sr.typeUseNodes.get(sr.e.resolveAlias(m.type));
        if (
          sr.typeDefNodes.get(mUse.type).variant ===
            Semantic.ENode.StructDatatype &&
          mUse.storage !== resolvedSourceTypeUse.storage
        ) {
          return false;
        }
        if (
          resolvedSourceTypeUse.mutability === EDatatypeMutability.Const &&
          mUse.mutability === EDatatypeMutability.Default &&
          mUse.type === resolvedSourceTypeUse.type
        ) {
          return true;
        }
        if (
          resolvedSourceTypeUse.mutability === EDatatypeMutability.Mut &&
          sr.typeUseNodes.get(sr.e.resolveAlias(m.type)).mutability ===
            EDatatypeMutability.Default &&
          mUse.type === resolvedSourceTypeUse.type
        ) {
          return true;
        }

        return false;
      };

      const allMatches = resolvedTargetTypeDef.members.filter(matchFunc);
      const matchingIndex = resolvedTargetTypeDef.members.findIndex(matchFunc);

      if (allMatches.length === 1 && matchingIndex !== -1) {
        return {
          kind: "value-to-union",
          index: matchingIndex,
        };
      }
    }

    // Union to Union conversion
    if (
      (resolvedSourceTypeDef.variant === Semantic.ENode.UntaggedUnionDatatype &&
        resolvedTargetTypeDef.variant ===
          Semantic.ENode.UntaggedUnionDatatype) ||
      (resolvedSourceTypeDef.variant === Semantic.ENode.TaggedUnionDatatype &&
        resolvedTargetTypeDef.variant === Semantic.ENode.TaggedUnionDatatype)
    ) {
      const fromUnionMembers =
        resolvedSourceTypeDef.variant === Semantic.ENode.UntaggedUnionDatatype
          ? resolvedSourceTypeDef.members
          : resolvedSourceTypeDef.members.map((m) => sr.e.resolveAlias(m.type));
      const membersFrom = typeNarrowing(sr);
      membersFrom.addVariants(fromUnionMembers);
      membersFrom.constrainFromConstraints(constraints, sourceExprId);

      const toUnionMembers =
        resolvedTargetTypeDef.variant === Semantic.ENode.UntaggedUnionDatatype
          ? resolvedTargetTypeDef.members
          : resolvedTargetTypeDef.members.map((m) => sr.e.resolveAlias(m.type));
      const membersTo = typeNarrowing(sr);
      membersTo.addVariants(toUnionMembers);
      membersTo.constrainFromConstraints(constraints, sourceExprId);

      // Compared with aliases resolved: an untagged union keeps its members
      // as spelled, so `PH | none` and `((e: int) => none) | none` name the
      // same member two ways.
      const toResolved = new Set(
        [...membersTo.possibleVariants].map((v) => sr.e.resolveAlias(v))
      );
      // A member also matches the same type with fewer rights, or an array
      // view of it: the same rules as for a single value
      // (unionMemberConverts): `mut A | mut B` is an `A | B`.
      const memberConverts = (v: Semantic.TypeUseId) =>
        [...toResolved].some((t) => unionMemberConverts(sr, v, t));
      if ([...membersFrom.possibleVariants].every(memberConverts)) {
        return {
          kind: "union-to-union",
        };
      }
    }

    // Union Conversions: Union to Value (complex)
    if (
      resolvedSourceTypeDef.variant === Semantic.ENode.UntaggedUnionDatatype ||
      resolvedSourceTypeDef.variant === Semantic.ENode.TaggedUnionDatatype
    ) {
      const unionMembers =
        resolvedSourceTypeDef.variant === Semantic.ENode.UntaggedUnionDatatype
          ? resolvedSourceTypeDef.members
          : resolvedSourceTypeDef.members.map((m) => sr.e.resolveAlias(m.type));

      const members = typeNarrowing(sr);
      members.addVariants(unionMembers);
      members.constrainFromConstraints(constraints, sourceExprId);

      // A union already narrowed down to its bool member (`bool | null`
      // after an `is not null` check) converts by extracting that member,
      // not by the existence check below, which would need a nullish
      // variant that the narrowing just ruled out.
      const narrowedToTargetBool =
        resolvedTargetTypeDef.variant === Semantic.ENode.PrimitiveDatatype &&
        resolvedTargetTypeDef.primitive === EPrimitive.bool &&
        members.possibleVariants.size === 1 &&
        sr.e.resolveAlias([...members.possibleVariants][0]) ===
          resolvedTargetTypeUseId;

      // Union to bool
      if (
        !narrowedToTargetBool &&
        resolvedTargetTypeDef.variant === Semantic.ENode.PrimitiveDatatype &&
        resolvedTargetTypeDef.primitive === EPrimitive.bool
      ) {
        // Result check
        if (
          resolvedSourceTypeDef.variant === Semantic.ENode.TaggedUnionDatatype
        ) {
          const okTag = resolvedSourceTypeDef.members.find(
            (m) => m.tag === "Ok"
          );
          const errTag = resolvedSourceTypeDef.members.find(
            (m) => m.tag === "Err"
          );
          if (okTag && errTag) {
            // It's a result type
            return {
              kind: "union-tag-check",
              comparisonTypesAnd: [okTag.type],
              invertCheck: false,
            };
          }
        }

        // Existence check (Only for untagged unions, otherwise Result<null,none> completely breaks everything)
        if (
          resolvedSourceTypeDef.variant === Semantic.ENode.UntaggedUnionDatatype
        ) {
          const types: Semantic.TypeUseId[] = [];
          for (const mId of members.possibleVariants) {
            const mUse = sr.typeUseNodes.get(sr.e.resolveAlias(mId));
            const mDef = sr.typeDefNodes.get(mUse.type);

            if (
              mDef.variant === Semantic.ENode.PrimitiveDatatype &&
              mDef.primitive === EPrimitive.null
            ) {
              types.push(mId);
            }
            if (
              mDef.variant === Semantic.ENode.PrimitiveDatatype &&
              mDef.primitive === EPrimitive.none
            ) {
              types.push(mId);
            }
          }

          if (types.length === 0) {
            return {
              kind: "error",
              message: `Type ${sourceTypeText} is not implicitly convertible to bool: Union does not contain a null- or none-Variant.`,
            };
          }

          return {
            kind: "union-tag-check",
            comparisonTypesAnd: types,
            invertCheck: true,
          };
        }
      }

      if (members.possibleVariants.size === 1) {
        const variant = [...members.possibleVariants][0];
        const tag = unionMembers.findIndex((m) => m === variant);
        if (sr.e.resolveAlias(variant) === resolvedTargetTypeUseId) {
          assert(tag !== -1);
          return {
            kind: "union-to-value",
            tag: tag,
            memberTypeUseId: null,
          };
        }
        // The same type with other rights: the one rule for a mutability
        // change decides, as for a value that was never in a union. A
        // narrowed loop variable reaches this point still typed as the
        // union, unlike a narrowed local, whose use is retyped.
        const variantUse = sr.typeUseNodes.get(sr.e.resolveAlias(variant));
        if (
          variantUse.type === resolvedTargetTypeUse.type &&
          variantUse.storage === resolvedTargetTypeUse.storage
        ) {
          assert(tag !== -1);
          const change = mutabilityChange(
            sr,
            sourceExprId,
            variantUse.mutability,
            rawTargetTypeUseId,
            resolvedTargetTypeUse.mutability,
            targetTypeText
          );
          if (change !== null) {
            return { kind: "error", message: change };
          }
          return {
            kind: "union-to-value",
            tag: tag,
            memberTypeUseId: variant,
          };
        }
      }

      // Union to Union (e.g. A | B | null to A | B)
      if (
        members.possibleVariants.size === unionMembers.length &&
        unionMembers.length > 1
      ) {
        let missing = false;
        for (const member of unionMembers) {
          if (members.possibleVariants.has(member)) {
            missing = true;
            break;
          }
        }

        if (!missing) {
          // Fine, it is either the same union or one with the same members in a different order
          return {
            kind: "union-to-union",
          };
        }
      }

      if (
        members.possibleVariants.size < unionMembers.length &&
        members.possibleVariants.size > 1
      ) {
        // Validity check: First apply narrowing to know the actual source type.
        // Then: only if all members match exactly, is it valid.
        // Exception: IFF the source is NOT a mutable reference, extension is valid (e.g. const A to A | B)

        // First the check for narrowing
        let allFound = true;
        for (const member of members.possibleVariants) {
          if (!unionMembers.find((m) => m === member)) {
            allFound = false;
          }
        }
        for (const member of unionMembers) {
          if (!members.possibleVariants.has(member)) {
            allFound = false;
          }
        }

        if (allFound) {
          // Union matches exactly after narrowing
          return {
            kind: "union-to-union",
          };
        }

        // Union does not match exactly, but may be extended
      }
    }

    // Callable conversions
    if (
      resolvedSourceTypeDef.variant === Semantic.ENode.CallableDatatype &&
      resolvedTargetTypeDef.variant === Semantic.ENode.CallableDatatype
    ) {
      const fType = sr.typeDefNodes.get(resolvedSourceTypeDef.functionType);
      assert(fType.variant === Semantic.ENode.FunctionDatatype);
      const tType = sr.typeDefNodes.get(resolvedTargetTypeDef.functionType);
      assert(tType.variant === Semantic.ENode.FunctionDatatype);

      const result = checkFunctionDatatypeCompatibility(
        sr,
        fType,
        sourceTypeText,
        tType,
        targetTypeText
      );
      if (result !== "success") {
        return result;
      }
      const crossing = crossthreadConversionError(
        sr,
        sourceExpr,
        resolvedSourceTypeDef,
        resolvedTargetTypeDef,
        targetTypeText
      );
      if (crossing !== null) {
        return {
          kind: "error",
          message: crossing,
          code: HazeErrorCode.CannotCrossThreads,
        };
      }
      return {
        kind: "basic-c-cast",
      };
    }

    // Conversion to LiteralDatatype
    if (resolvedTargetTypeDef.variant === Semantic.ENode.LiteralDatatype) {
      // If the source is a literal, check if it matches the literal datatype
      if (sourceExpr.variant === Semantic.ENode.LiteralExpr) {
        const fromLiteral = sourceExpr.literal;
        const toLiteral = resolvedTargetTypeDef.literalValue;

        // Check if the literal types and values match
        // Need to check property existence for union discriminants that may not have 'value'
        const fromValue =
          "value" in fromLiteral ? fromLiteral.value : undefined;
        const toValue = "value" in toLiteral ? toLiteral.value : undefined;
        if (fromLiteral.type === toLiteral.type && fromValue === toValue) {
          // The literals match, so we can just return the expression as-is
          // since a literal matches the literal type it represents
          return {
            kind: "basic-c-cast",
          };
        }
      }
    }

    // Read Conversion: ShallowReactive<T> to T
    if (
      resolvedSourceTypeDef.variant === Semantic.ENode.ShallowReactiveDatatype
    ) {
      const wrapped = sr.e.resolveAlias(resolvedSourceTypeDef.wrappedType);
      if (wrapped === resolvedTargetTypeUseId) {
        return { kind: "reactive-read" };
      }

      if (
        resolvedTargetTypeDef.variant === Semantic.ENode.UntaggedUnionDatatype
      ) {
        for (const [index, m] of resolvedTargetTypeDef.members.entries()) {
          if (sr.e.resolveAlias(m) === wrapped) {
            return {
              kind: "reactive-read-to-union",
              index: index,
              memberTypeUseId: m,
            };
          }
          const mUse = sr.typeUseNodes.get(m);
          const wrappedUse = sr.typeUseNodes.get(wrapped);
          if (mUse.type === wrappedUse.type) {
            if (
              wrappedUse.mutability === EDatatypeMutability.Const &&
              mUse.mutability === EDatatypeMutability.Default
            ) {
              return {
                kind: "reactive-read-to-union",
                index: index,
                memberTypeUseId: m,
              };
            }
            if (
              wrappedUse.mutability === EDatatypeMutability.Mut &&
              mUse.mutability === EDatatypeMutability.Default
            ) {
              return {
                kind: "reactive-read-to-union",
                index: index,
                memberTypeUseId: m,
              };
            }
          }
        }
      }
    }

    if (resolvedSourceTypeDef.variant === Semantic.ENode.ReactiveDatatype) {
      const wrapped = sr.e.resolveAlias(resolvedSourceTypeDef.wrappedType);
      if (wrapped === resolvedTargetTypeUseId) {
        return { kind: "reactive-read" };
      }
      if (
        resolvedTargetTypeDef.variant === Semantic.ENode.UntaggedUnionDatatype
      ) {
        for (const [index, m] of resolvedTargetTypeDef.members.entries()) {
          if (sr.e.resolveAlias(m) === wrapped) {
            return {
              kind: "reactive-read-to-union",
              index: index,
              memberTypeUseId: m,
            };
          }
          const mUse = sr.typeUseNodes.get(m);
          const wrappedUse = sr.typeUseNodes.get(wrapped);
          if (mUse.type === wrappedUse.type) {
            if (
              wrappedUse.mutability === EDatatypeMutability.Const &&
              mUse.mutability === EDatatypeMutability.Default
            ) {
              return {
                kind: "reactive-read-to-union",
                index: index,
                memberTypeUseId: m,
              };
            }
            if (
              wrappedUse.mutability === EDatatypeMutability.Mut &&
              mUse.mutability === EDatatypeMutability.Default
            ) {
              return {
                kind: "reactive-read-to-union",
                index: index,
                memberTypeUseId: m,
              };
            }
          }
        }
      }
    }

    if (resolvedSourceTypeDef.variant === Semantic.ENode.ComputedDatatype) {
      const wrapped = sr.e.resolveAlias(resolvedSourceTypeDef.wrappedType);
      if (wrapped === resolvedTargetTypeUseId) {
        return { kind: "computed-read" };
      }
      if (
        resolvedTargetTypeDef.variant === Semantic.ENode.UntaggedUnionDatatype
      ) {
        for (const [index, m] of resolvedTargetTypeDef.members.entries()) {
          if (sr.e.resolveAlias(m) === wrapped) {
            return {
              kind: "computed-read-to-union",
              index: index,
              memberTypeUseId: m,
            };
          }
          const mUse = sr.typeUseNodes.get(m);
          const wrappedUse = sr.typeUseNodes.get(wrapped);
          if (mUse.type === wrappedUse.type) {
            if (
              wrappedUse.mutability === EDatatypeMutability.Const &&
              mUse.mutability === EDatatypeMutability.Default
            ) {
              return {
                kind: "computed-read-to-union",
                index: index,
                memberTypeUseId: m,
              };
            }
            if (
              wrappedUse.mutability === EDatatypeMutability.Mut &&
              mUse.mutability === EDatatypeMutability.Default
            ) {
              return {
                kind: "computed-read-to-union",
                index: index,
                memberTypeUseId: m,
              };
            }
          }
        }
      }
    }

    // Structural conversion between anonymous structs (§3.4).
    //
    // Allowed iff every member of the TARGET is satisfiable: present in the
    // source and implicitly convertible, or optional, or defaulted. Members of
    // the source that the target does not have are DROPPED.
    //
    // Dropping is safe here in a way it is not in TypeScript. TS duck-typing
    // needs a member offset resolved dynamically on an opaque object, which C
    // cannot do; because we always copy into a known layout, dropping costs
    // nothing at all and follows the programmer's stated intent.
    //
    // Both sides must be anonymous: a named struct has identity even on the
    // stack, and converting into or out of one needs the explicit opt-in of §4.
    if (
      resolvedSourceTypeDef.variant === Semantic.ENode.StructDatatype &&
      resolvedTargetTypeDef.variant === Semantic.ENode.StructDatatype &&
      resolvedSourceTypeDef.anonymous &&
      resolvedTargetTypeDef.anonymous &&
      resolvedSourceTypeUse.type !== resolvedTargetTypeUse.type
    ) {
      const unsatisfied = unsatisfiedStructuralMembers(
        sr,
        resolvedSourceTypeDef,
        resolvedTargetTypeDef,
        sourceExprId,
        constraints,
        _sourceloc
      );
      if (unsatisfied === null) {
        return { kind: "structural-struct-conversion" };
      }
      return {
        kind: "error",
        message: `No suitable conversion from ${sourceTypeText} to ${targetTypeText} is known: ${unsatisfied}`,
      };
    }

    // Conversion OUT of a named struct through its own `operator as` (§4).
    //
    // An anonymous struct has no methods, deliberately, so a named type can
    // never become one on its own. `operator as` is the opt-in that lets it:
    // `Vec2` keeps its identity and its methods and gains structural behaviour,
    // and a peer declaring a constructor over the same shape completes the
    // bridge. Tried before the constructor branch because it is the "out" half:
    // a source that can produce the target itself should, rather than asking
    // the target to construct itself from the source.
    //
    // Bounded by the same flag as the constructor half, so the two compose into
    // §4.1's chain -- one conversion out, one structural bridge, one conversion
    // in -- and neither can recur.
    {
      const castOperator = sr.e.findCastOperatorFor(
        sourceExprId,
        rawTargetTypeUseId,
        _sourceloc
      );
      if (castOperator !== null) {
        return {
          kind: "convert-via-cast-operator",
          castOperator: castOperator,
        };
      }
    }

    // Implicit conversion via a struct constructor (like an implicit/non-explicit
    // constructor in C++): if the target is a struct that provides a constructor
    // callable with the source value (taking default parameter values into account),
    // rewrite the conversion to a call to that constructor. Generic constructors do
    // not count.
    if (
      resolvedTargetTypeDef.variant === Semantic.ENode.StructDatatype &&
      sr.e.canImplicitlyConstructStructFrom(
        sourceExprId,
        rawTargetTypeUseId,
        _sourceloc
      )
    ) {
      return {
        kind: "construct-via-constructor",
        unsafe: unsafe,
      };
    }

    return {
      kind: "error",
      message: `No suitable conversion from ${sourceTypeText} to ${targetTypeText} is known`,
    };
  }

  function materializeConversionPlan(
    sr: Semantic.Context,
    sourceExprId: Semantic.ExprId,
    targetTypeId: Semantic.TypeUseId,
    conversionPlan: ConversionPlanSuccess,
    sourceloc: SourceLoc
  ): Semantic.ExprId {
    const sourceExpr = sr.exprNodes.get(sourceExprId);
    const rawSourceTypeUseId = sourceExpr.type;
    const rawSourceTypeUse = sr.typeUseNodes.get(rawSourceTypeUseId);
    const resolvedSourceTypeDef = sr.typeDefNodes.get(rawSourceTypeUse.type);

    switch (conversionPlan.kind) {
      case "clone-struct-to-target-type": {
        assert(resolvedSourceTypeDef.variant === Semantic.ENode.StructDatatype);
        // Create a struct literal that copies all members from the source struct
        const assign: { name: string; value: Semantic.ExprId }[] = [];

        resolvedSourceTypeDef.members.forEach((memberSymbolId) => {
          const memberSymbol = sr.symbolNodes.get(memberSymbolId);
          if (memberSymbol.variant !== Semantic.ENode.VariableSymbol) {
            return;
          }

          const memberName = memberSymbol.name;
          const memberType = memberSymbol.type;
          assert(memberType);

          // Create a member access expression for this member
          const memberAccessId = sr.b.addExpr(sr, {
            variant: Semantic.ENode.MemberAccessExpr,
            instanceIds: [...sourceExpr.instanceIds],
            expr: sourceExprId,
            memberName: memberName,
            type: memberType,
            sourceloc: sourceloc,
            isTemporary: true,
            flow: sourceExpr.flow,
            writes: sourceExpr.writes,
          })[1];

          assign.push({
            name: memberName,
            value: memberAccessId,
          });
        });

        // Create the struct literal expression
        const [literal, literalId] = sr.b.addExpr<Semantic.StructLiteralExpr>(
          sr,
          {
            variant: Semantic.ENode.StructLiteralExpr,
            instanceIds: [Semantic.makeInstanceId(sr)],
            assign: assign,
            type: targetTypeId,
            inFunction: sr.e.inFunction,
            allocator: null,
            sourceloc: sourceloc,
            isTemporary: true,
            flow: sourceExpr.flow,
            writes: sourceExpr.writes,
          }
        );

        // Add instance dependencies
        if (sr.e.inFunction) {
          const functionSymbol = sr.e.sr.symbolNodes.get(sr.e.inFunction);
          assert(functionSymbol.variant === Semantic.ENode.FunctionSymbol);
          literal.instanceIds.forEach((i) =>
            functionSymbol.createsInstanceIds.add(i)
          );
        }

        assign.forEach((a) => {
          const member = resolvedSourceTypeDef.members.find((m) => {
            const varsym = sr.symbolNodes.get(m);
            return (
              varsym.variant === Semantic.ENode.VariableSymbol &&
              varsym.name === a.name
            );
          });
          assert(member);

          const value = sr.exprNodes.get(a.value);
          literal.flow.addAll(value.flow);
          literal.writes.addAll(value.writes);

          Semantic.addStructMemberInstanceDeps(
            sr.e.currentContext.instanceDeps,
            literal.instanceIds[0],
            member,
            value.instanceIds
          );
        });

        return literalId;
      }

      case "tuple-literal-elements": {
        assert(sourceExpr.variant === Semantic.ENode.StructLiteralExpr);
        const resolvedTargetTypeDef = sr.typeDefNodes.get(
          sr.typeUseNodes.get(sr.e.resolveAlias(targetTypeId)).type
        );
        assert(resolvedTargetTypeDef.variant === Semantic.ENode.TupleDatatype);
        const flow = Semantic.FlowResult.fallthrough();
        const writes = Semantic.WriteResult.empty();
        const assign = sourceExpr.assign.map((a, i) => {
          const converted = MakeConversion(
            sr,
            a.value,
            resolvedTargetTypeDef.elements[i],
            sr.e.currentContext.constraints,
            sourceloc,
            Mode.Implicit,
            false
          );
          assert(converted.ok, "element conversion was checked by the planner");
          const value = sr.exprNodes.get(converted.expr);
          flow.addAll(value.flow);
          writes.addAll(value.writes);
          return { name: a.name, value: converted.expr };
        });
        return sr.b.addExpr<Semantic.StructLiteralExpr>(sr, {
          ...sourceExpr,
          assign: assign,
          type: targetTypeId,
          flow: flow,
          writes: writes,
        })[1];
      }

      case "structural-struct-conversion": {
        // Build the TARGET's member set out of the source's, taking each member
        // that exists and leaving the rest to the target's defaults. Excess
        // members of the source are simply never read -- which is the whole of
        // "dropping" (§3.4): because the result is a literal of a known layout,
        // an unused source member costs nothing at runtime and needs no
        // representation at all.
        assert(resolvedSourceTypeDef.variant === Semantic.ENode.StructDatatype);
        const resolvedTargetTypeDef = sr.typeDefNodes.get(
          sr.typeUseNodes.get(sr.e.resolveAlias(targetTypeId)).type
        );
        assert(resolvedTargetTypeDef.variant === Semantic.ENode.StructDatatype);

        const sourceMembers = structMembersByName(sr, resolvedSourceTypeDef);
        const assign: { name: string; value: Semantic.ExprId }[] = [];
        for (const [name, targetMember] of structMembersByName(
          sr,
          resolvedTargetTypeDef
        )) {
          const sourceMember = sourceMembers.get(name);
          if (!sourceMember) {
            // Not present in the source, so the target's own default supplies
            // it. The planner already refused the conversion if there is none,
            // so a member with no source and no default cannot reach here.
            const fallback = resolvedTargetTypeDef.memberDefaultValues.find(
              (d) => d.memberName === name
            );
            assert(fallback, `'${name}' has neither a source nor a default`);
            assign.push({ name: name, value: fallback.value });
            continue;
          }
          const memberAccessId = sr.b.addExpr(sr, {
            variant: Semantic.ENode.MemberAccessExpr,
            instanceIds: [...sourceExpr.instanceIds],
            expr: sourceExprId,
            memberName: name,
            type: sourceMember.type,
            sourceloc: sourceloc,
            isTemporary: true,
            flow: sourceExpr.flow,
            writes: sourceExpr.writes,
          })[1];
          // Members convert by the ordinary rules, so a member needing its own
          // conversion (including a nested structural one) gets it here.
          const converted = MakeConversion(
            sr,
            memberAccessId,
            targetMember.type,
            sr.e.currentContext.constraints,
            sourceloc,
            Mode.Implicit,
            false
          );
          assert(converted.ok, "member conversion was checked by the planner");
          assign.push({ name: name, value: converted.expr });
        }

        const [literal, literalId] = sr.b.addExpr<Semantic.StructLiteralExpr>(
          sr,
          {
            variant: Semantic.ENode.StructLiteralExpr,
            instanceIds: [Semantic.makeInstanceId(sr)],
            assign: assign,
            type: targetTypeId,
            inFunction: sr.e.inFunction,
            allocator: null,
            sourceloc: sourceloc,
            isTemporary: true,
            flow: sourceExpr.flow,
            writes: sourceExpr.writes,
          }
        );
        if (sr.e.inFunction) {
          const functionSymbol = sr.symbolNodes.get(sr.e.inFunction);
          assert(functionSymbol.variant === Semantic.ENode.FunctionSymbol);
          for (const i of literal.instanceIds) {
            functionSymbol.createsInstanceIds.add(i);
          }
        }
        for (const a of assign) {
          const value = sr.exprNodes.get(a.value);
          literal.flow.addAll(value.flow);
          literal.writes.addAll(value.writes);
        }
        return literalId;
      }

      case "basic-c-cast": {
        return sr.b.addExpr(sr, {
          variant: Semantic.ENode.ExplicitCastExpr,
          instanceIds: sourceExpr.instanceIds,
          expr: sourceExprId,
          type: targetTypeId,
          integerNarrowingRange: conversionPlan.integerNarrowingRange ?? null,
          sourceloc: sourceloc,
          isTemporary: sourceExpr.isTemporary,
          flow: sourceExpr.flow,
          writes: sourceExpr.writes,
        })[1];
      }

      case "convert-into-union-variant": {
        const converted = MakeConversionOrThrow(
          sr,
          sourceExprId,
          conversionPlan.memberTypeUseId,
          sr.e.currentContext.constraints,
          sourceloc,
          Mode.Implicit,
          false
        );
        return sr.b.addExpr(sr, {
          variant: Semantic.ENode.ValueToUnionCastExpr,
          expr: converted,
          instanceIds: sr.exprNodes.get(converted).instanceIds,
          type: targetTypeId,
          index: conversionPlan.index,
          sourceloc: sourceloc,
          isTemporary: true,
          flow: sr.exprNodes.get(converted).flow,
          writes: sr.exprNodes.get(converted).writes,
        })[1];
      }

      case "convert-via-cast-operator": {
        return sr.e.buildCastOperatorConversion(
          sourceExprId,
          conversionPlan.castOperator,
          targetTypeId,
          sourceloc
        );
      }

      case "construct-via-constructor": {
        return sr.e.buildImplicitConstructorConversion(
          sourceExprId,
          targetTypeId,
          sourceloc,
          conversionPlan.unsafe
        );
      }

      case "keep": {
        return sourceExprId;
      }

      case "produce-literal": {
        return sr.b.literalValue(conversionPlan.literalValue, sourceloc)[1];
      }

      case "value-to-union": {
        // A callable accepted into a member of a different (compatible)
        // callable type first takes the member's type, so the union slot is
        // filled with the exact C struct the member declares.
        let valueId = sourceExprId;
        {
          const targetDef = sr.typeDefNodes.get(
            sr.typeUseNodes.get(sr.e.resolveAlias(targetTypeId)).type
          );
          if (targetDef.variant === Semantic.ENode.UntaggedUnionDatatype) {
            const memberTypeId = sr.e.resolveAlias(
              targetDef.members[conversionPlan.index]
            );
            const memberDef = sr.typeDefNodes.get(
              sr.typeUseNodes.get(memberTypeId).type
            );
            const srcDef = sr.typeDefNodes.get(
              sr.typeUseNodes.get(sr.e.resolveAlias(sourceExpr.type)).type
            );
            if (
              memberDef.variant === Semantic.ENode.CallableDatatype &&
              srcDef.variant === Semantic.ENode.CallableDatatype &&
              memberDef !== srcDef
            ) {
              valueId = sr.b.addExpr(sr, {
                variant: Semantic.ENode.ExplicitCastExpr,
                instanceIds: sourceExpr.instanceIds,
                expr: sourceExprId,
                type: memberTypeId,
                integerNarrowingRange: null,
                sourceloc: sourceloc,
                isTemporary: sourceExpr.isTemporary,
                flow: sourceExpr.flow,
                writes: sourceExpr.writes,
              })[1];
            }
          }
        }
        return sr.b.addExpr(sr, {
          variant: Semantic.ENode.ValueToUnionCastExpr,
          expr: valueId,
          instanceIds: sourceExpr.instanceIds,
          type: targetTypeId,
          index: conversionPlan.index,
          sourceloc: sourceloc,
          isTemporary: sourceExpr.isTemporary,
          flow: sourceExpr.flow,
          writes: sourceExpr.writes,
        })[1];
      }

      case "union-to-value": {
        const extracted = sr.b.addExpr(sr, {
          variant: Semantic.ENode.UnionToValueCastExpr,
          instanceIds: sourceExpr.instanceIds,
          expr: sourceExprId,
          type: conversionPlan.memberTypeUseId ?? targetTypeId,
          tag: conversionPlan.tag,
          canBeUnwrappedForLHS: false,
          sourceloc: sourceloc,
          isTemporary: sourceExpr.isTemporary,
          flow: sourceExpr.flow,
          writes: sourceExpr.writes,
        })[1];
        if (conversionPlan.memberTypeUseId === null) {
          return extracted;
        }
        // The mutability change itself, as the plan of a plain value of the
        // member type would make it ("basic-c-cast").
        return sr.b.addExpr(sr, {
          variant: Semantic.ENode.ExplicitCastExpr,
          instanceIds: sourceExpr.instanceIds,
          expr: extracted,
          type: targetTypeId,
          integerNarrowingRange: null,
          sourceloc: sourceloc,
          isTemporary: sourceExpr.isTemporary,
          flow: sourceExpr.flow,
          writes: sourceExpr.writes,
        })[1];
      }

      case "union-to-union": {
        return sr.b.addExpr(sr, {
          variant: Semantic.ENode.UnionToUnionCastExpr,
          instanceIds: sourceExpr.instanceIds,
          expr: sourceExprId,
          type: targetTypeId,
          castComesFromNarrowingAndMayBeUnwrapped: false,
          sourceloc: sourceloc,
          isTemporary: sourceExpr.isTemporary,
          flow: sourceExpr.flow,
          writes: sourceExpr.writes,
        })[1];
      }

      case "union-tag-check": {
        // Testing an optional callable parameter (`if f`) does not retain it.
        sr.e.consumeParamUse(sourceExprId);
        return sr.b.addExpr(sr, {
          variant: Semantic.ENode.UnionTagCheckExpr,
          comparisonTypesAnd: conversionPlan.comparisonTypesAnd,
          expr: sourceExprId,
          sourceloc: sourceloc,
          invertCheck: conversionPlan.invertCheck,
          isTemporary: true,
          instanceIds: [],
          type: targetTypeId,
          flow: sourceExpr.flow,
          writes: sourceExpr.writes,
        })[1];
      }

      case "reactive-read": {
        return sr.b.addExpr(sr, {
          variant: Semantic.ENode.ReactiveReadExpr,
          instanceIds: [],
          value: sourceExprId,
          type: targetTypeId,
          sourceloc: sourceloc,
          isTemporary: true,
          flow: Semantic.FlowResult.fallthrough(),
          writes: Semantic.WriteResult.empty(),
        })[1];
      }

      case "reactive-read-to-union": {
        const readExprId = sr.b.addExpr(sr, {
          variant: Semantic.ENode.ReactiveReadExpr,
          instanceIds: [],
          value: sourceExprId,
          type: conversionPlan.memberTypeUseId,
          sourceloc: sourceloc,
          isTemporary: true,
          flow: Semantic.FlowResult.fallthrough(),
          writes: Semantic.WriteResult.empty(),
        })[1];
        return sr.b.addExpr(sr, {
          variant: Semantic.ENode.ValueToUnionCastExpr,
          expr: readExprId,
          instanceIds: [],
          type: targetTypeId,
          index: conversionPlan.index,
          sourceloc: sourceloc,
          isTemporary: true,
          flow: Semantic.FlowResult.fallthrough(),
          writes: Semantic.WriteResult.empty(),
        })[1];
      }

      case "computed-read": {
        return sr.b.addExpr(sr, {
          variant: Semantic.ENode.ComputedReadExpr,
          instanceIds: [],
          value: sourceExprId,
          type: targetTypeId,
          sourceloc: sourceloc,
          isTemporary: true,
          flow: Semantic.FlowResult.fallthrough(),
          writes: Semantic.WriteResult.empty(),
        })[1];
      }

      case "computed-read-to-union": {
        const readExprId = sr.b.addExpr(sr, {
          variant: Semantic.ENode.ComputedReadExpr,
          instanceIds: [],
          value: sourceExprId,
          type: conversionPlan.memberTypeUseId,
          sourceloc: sourceloc,
          isTemporary: true,
          flow: Semantic.FlowResult.fallthrough(),
          writes: Semantic.WriteResult.empty(),
        })[1];
        return sr.b.addExpr(sr, {
          variant: Semantic.ENode.ValueToUnionCastExpr,
          expr: readExprId,
          instanceIds: [],
          type: targetTypeId,
          index: conversionPlan.index,
          sourceloc: sourceloc,
          isTemporary: true,
          flow: Semantic.FlowResult.fallthrough(),
          writes: Semantic.WriteResult.empty(),
        })[1];
      }

      default:
        break;
    }
    assert(false);
  }

  export function CanImplicitlyConvert(
    sr: Semantic.Context,
    sourceExprId: Semantic.ExprId,
    targetTypeUseId: Semantic.TypeUseId,
    constraints: ConstraintSet,
    sourceloc: SourceLoc
  ): { ok: true } | { ok: false; error: string } {
    const sourceExpr = sr.exprNodes.get(sourceExprId);
    if (sourceExpr.variant === Semantic.ENode.IntrinsicSymbol) {
      return {
        ok: false,
        error:
          "Intrinsic functions cannot be assigned to variables. They may only be called directly.",
      };
    }
    const plan = buildConversionPlan(
      sr,
      sourceExprId,
      targetTypeUseId,
      constraints,
      sourceloc,
      Mode.Implicit,
      false
    );
    if (plan.kind === "error") {
      return { ok: false, error: plan.message };
    }
    return { ok: true };
  }

  export function MakeConversion(
    sr: Semantic.Context,
    sourceExprId: Semantic.ExprId,
    targetTypeUseId: Semantic.TypeUseId,
    constraints: ConstraintSet,
    sourceloc: SourceLoc,
    mode: Mode,
    unsafe?: boolean
  ):
    | { ok: true; expr: Semantic.ExprId }
    | { ok: false; error: string; code?: HazeErrorCode } {
    const sourceExpr = sr.exprNodes.get(sourceExprId);

    // Intrinsic values cannot be assigned to variables - they can only be called
    if (sourceExpr.variant === Semantic.ENode.IntrinsicSymbol) {
      return {
        ok: false as const,
        error:
          "Intrinsic functions cannot be assigned to variables. They may only be called directly.",
      };
    }

    const conversionPlan = buildConversionPlan(
      sr,
      sourceExprId,
      targetTypeUseId,
      constraints,
      sourceloc,
      mode,
      unsafe ?? false
    );

    if (conversionPlan.kind === "error") {
      // If the source is reactive/computed, try a two-step conversion:
      // unwrap to the inner type first, then convert inner → target.
      // This handles e.g. Reactive<str | null> → str when inside a narrowing context.
      const resolvedSourceTypeDef = sr.typeDefNodes.get(
        sr.typeUseNodes.get(sr.e.resolveAlias(sourceExpr.type)).type
      );
      if (
        resolvedSourceTypeDef.variant === Semantic.ENode.ReactiveDatatype ||
        resolvedSourceTypeDef.variant ===
          Semantic.ENode.ShallowReactiveDatatype ||
        resolvedSourceTypeDef.variant === Semantic.ENode.ComputedDatatype
      ) {
        const wrappedTypeUseId = resolvedSourceTypeDef.wrappedType;
        const unwrapResult = MakeConversion(
          sr,
          sourceExprId,
          wrappedTypeUseId,
          constraints,
          sourceloc,
          mode,
          unsafe
        );
        if (unwrapResult.ok) {
          const finalResult = MakeConversion(
            sr,
            unwrapResult.expr,
            targetTypeUseId,
            constraints,
            sourceloc,
            mode,
            unsafe
          );
          if (finalResult.ok) {
            return finalResult;
          }
        }
      }

      // A truthiness check tests the value as declared, not what narrowing
      // has proven about it: `if v` inside `if v { ... }` is always true, but
      // legal. The narrowed value (`Box`) has no truthiness, and the union it
      // came from, narrowed by the same constraints, has no nullish member
      // left to test -- so test the union without them.
      const resolvedTargetTypeDef = sr.typeDefNodes.get(
        sr.typeUseNodes.get(sr.e.resolveAlias(targetTypeUseId)).type
      );
      if (
        resolvedTargetTypeDef.variant === Semantic.ENode.PrimitiveDatatype &&
        resolvedTargetTypeDef.primitive === EPrimitive.bool &&
        ((sourceExpr.variant === Semantic.ENode.UnionToValueCastExpr &&
          sourceExpr.canBeUnwrappedForLHS) ||
          (sourceExpr.variant === Semantic.ENode.UnionToUnionCastExpr &&
            sourceExpr.castComesFromNarrowingAndMayBeUnwrapped))
      ) {
        const declaredResult = MakeConversion(
          sr,
          sourceExpr.expr,
          targetTypeUseId,
          ConstraintSet.empty(),
          sourceloc,
          mode,
          unsafe
        );
        if (declaredResult.ok) {
          return declaredResult;
        }
      }
      return {
        ok: false,
        error: conversionPlan.message,
        code: conversionPlan.code,
      };
    }

    // nocopy (R&D/Storage Classes and References.md §9): landing a nocopy
    // value in a new slot is a second binding unless the source is a fresh
    // value (nothing else can observe it afterwards). The slot is anything
    // that holds the value inline -- the struct itself, a union variant or
    // optional, a fixed array (isNocopyUse) -- and so is the source. Copying
    // out of a ref/stackref duplicates an object that keeps existing: always
    // rejected. A conversion that only inspects the value (a truthiness or
    // tag check into `bool`) lands nothing and is unaffected.
    if (
      isNocopyUse(sr, targetTypeUseId) &&
      (conversionPlan.kind === "clone-struct-to-target-type" ||
        (isNocopyUse(sr, sourceExpr.type) && !isFreshValue(sr, sourceExprId)))
    ) {
      const targetText = Semantic.serializeTypeUse(sr, targetTypeUseId);
      const targetUse = sr.typeUseNodes.get(sr.e.resolveAlias(targetTypeUseId));
      const targetIsStruct =
        sr.typeDefNodes.get(targetUse.type).variant ===
        Semantic.ENode.StructDatatype;
      return {
        ok: false,
        code: HazeErrorCode.NocopySecondBinding,
        error: targetIsStruct
          ? `'${targetText}' is 'nocopy' and this would create a second binding of an existing value. Pass it as 'stackref ${targetText}' or 'ref ${targetText}' instead, or construct a fresh value here.`
          : `'${targetText}' holds a 'nocopy' value and this would create a second binding of an existing one (from '${Semantic.serializeTypeUse(sr, sourceExpr.type)}'). Construct a fresh value here, or hold a 'ref'/'stackref' to the existing one instead.`,
      };
    }

    return {
      ok: true,
      expr: materializeConversionPlan(
        sr,
        sourceExprId,
        targetTypeUseId,
        conversionPlan,
        sourceloc
      ),
    };
  }

  const nocopyCaches = new WeakMap<
    Semantic.Context,
    Map<Semantic.TypeDefId, boolean>
  >();

  /**
   * `nocopy` is viral: a struct holding a nocopy value inline -- as a value
   * field, in a fixed array, or as a variant of a union / optional field -- is
   * nocopy too (§9.2). A `ref` or `stackref` member only refers to one.
   */
  export function isNocopyType(
    sr: Semantic.Context,
    typeDefId: Semantic.TypeDefId
  ): boolean {
    let nocopyCache = nocopyCaches.get(sr);
    if (!nocopyCache) {
      nocopyCache = new Map();
      nocopyCaches.set(sr, nocopyCache);
    }
    const cached = nocopyCache.get(typeDefId);
    if (cached !== undefined) {
      return cached;
    }
    const def = sr.typeDefNodes.get(typeDefId);
    let result = false;
    // Cycle guard. A type can only contain itself through a reference, which
    // never carries nocopy, so "not nocopy" is the right answer mid-cycle.
    nocopyCache.set(typeDefId, false);
    if (def.variant === Semantic.ENode.StructDatatype) {
      if (def.nocopy) {
        result = true;
      } else {
        for (const memberId of def.members) {
          const member = sr.symbolNodes.get(memberId);
          if (
            member.variant !== Semantic.ENode.VariableSymbol ||
            !member.type
          ) {
            continue;
          }
          if (isNocopyUse(sr, member.type)) {
            result = true;
            break;
          }
        }
      }
    } else if (def.variant === Semantic.ENode.FixedArrayDatatype) {
      result = isNocopyUse(sr, def.datatype);
    } else if (def.variant === Semantic.ENode.TupleDatatype) {
      result = def.elements.some((e) => isNocopyUse(sr, e));
    } else if (def.variant === Semantic.ENode.UntaggedUnionDatatype) {
      result = def.members.some((m) => isNocopyUse(sr, m));
    } else if (def.variant === Semantic.ENode.TaggedUnionDatatype) {
      result = def.members.some((m) => isNocopyUse(sr, m.type));
    }
    nocopyCache.set(typeDefId, result);
    return result;
  }

  /**
   * Whether a value of this type carries a nocopy value inline, so that
   * copying the value copies it: a nocopy value struct, or a fixed array /
   * union / optional holding one. A `ref` or `stackref` is a reference --
   * copying it copies the pointer, never the value -- and a dynamic array is
   * a GC handle. This is the question every second-binding check asks.
   */
  /**
   * The type of something reached through a value of type `container`:
   * everything reachable through const data is const too (Axiom C603). A
   * primitive, an enum or a literal read out of const data is a copy, and
   * what const means for those is not defined (C454), so they keep their
   * type.
   */
  export function throughConst(
    sr: Semantic.Context,
    container: Semantic.TypeUseId,
    reached: Semantic.TypeUseId
  ): Semantic.TypeUseId {
    const containerUse = sr.typeUseNodes.get(sr.e.resolveAlias(container));
    if (containerUse.mutability !== EDatatypeMutability.Const) {
      return reached;
    }
    return constOf(sr, reached);
  }

  /**
   * The const form of a type: const data never changes, and everything it
   * reaches is const too (C596, C603). A union is const in every variant, so
   * narrowing it keeps the const. A primitive, an enum or a literal keeps its
   * type: what const means for those is not defined (C454), and they are
   * copies anyway.
   */
  export function constOf(
    sr: Semantic.Context,
    typeUseId: Semantic.TypeUseId
  ): Semantic.TypeUseId {
    const use = sr.typeUseNodes.get(typeUseId);
    const resolved = sr.typeUseNodes.get(sr.e.resolveAlias(typeUseId));
    const def = sr.typeDefNodes.get(resolved.type);
    switch (def.variant) {
      case Semantic.ENode.PrimitiveDatatype:
      case Semantic.ENode.EnumDatatype:
      case Semantic.ENode.LiteralDatatype:
        return typeUseId;
      case Semantic.ENode.UntaggedUnionDatatype:
        return sr.b.untaggedUnionTypeUse(
          def.members.map((m) => constOf(sr, m)),
          use.sourceloc
        );
      case Semantic.ENode.TaggedUnionDatatype:
        return sr.b.taggedUnionTypeUse(
          def.members.map((m) => ({ tag: m.tag, type: constOf(sr, m.type) })),
          def.nodiscard,
          use.sourceloc
        );
      default:
        if (use.mutability === EDatatypeMutability.Const) {
          return typeUseId;
        }
        return makeTypeUse(
          sr,
          use.type,
          EDatatypeMutability.Const,
          use.storage,
          use.sourceloc
        )[1];
    }
  }

  /**
   * Two dynamic arrays whose element types differ only in mutability:
   * element types are part of the array type, so `[]mut R` is not `[]R`.
   * Seeing the elements with fewer rights is fine (`mut R` as `R`, const data
   * as a type without const that reaches no `mut`, C603), but only through a
   * reference that cannot change the array: through a `mut` one, an `R`
   * stored into it would end up in the source's `mut R` slots. Fixed arrays
   * are distinct C structs per element type and convert only with identical
   * element types. Returns undefined when this is not such a pair, null when
   * the view is allowed, else why not.
   */
  export function arrayViewChange(
    sr: Semantic.Context,
    sourceTypeUseId: Semantic.TypeUseId,
    targetTypeUseId: Semantic.TypeUseId
  ): string | null | undefined {
    const sourceUse = sr.typeUseNodes.get(sr.e.resolveAlias(sourceTypeUseId));
    const targetUse = sr.typeUseNodes.get(sr.e.resolveAlias(targetTypeUseId));
    const sourceDef = sr.typeDefNodes.get(sourceUse.type);
    const targetDef = sr.typeDefNodes.get(targetUse.type);
    if (
      sourceDef.variant !== Semantic.ENode.DynamicArrayDatatype ||
      targetDef.variant !== Semantic.ENode.DynamicArrayDatatype ||
      sourceUse.type === targetUse.type
    ) {
      return undefined;
    }
    // An atomic array is never seen as a plain one: the plain array's
    // operations take no lock (S5-9). Into an atomic array, only a literal
    // converts, which buildConversionPlan decides before this.
    if (sourceDef.atomic) {
      return "an atomic array never becomes a plain one, whose operations would not take its lock.";
    }
    if (targetDef.atomic) {
      return "only an array literal becomes an atomic array.";
    }
    const sourceElem = sr.typeUseNodes.get(
      sr.e.resolveAlias(throughConst(sr, sourceTypeUseId, sourceDef.datatype))
    );
    const targetElem = sr.typeUseNodes.get(sr.e.resolveAlias(targetDef.datatype));
    if (
      sourceElem.type !== targetElem.type ||
      sourceElem.storage !== targetElem.storage
    ) {
      return undefined;
    }
    const elementOk =
      sourceElem.mutability === targetElem.mutability ||
      (sourceElem.mutability === EDatatypeMutability.Mut &&
        targetElem.mutability === EDatatypeMutability.Default) ||
      (sourceElem.mutability === EDatatypeMutability.Const &&
        targetElem.mutability === EDatatypeMutability.Default &&
        !reachesMut(sr, targetDef.datatype));
    if (!elementOk) {
      return "its elements would gain rights over data they cannot change.";
    }
    if (targetUse.mutability === EDatatypeMutability.Mut) {
      return "a 'mut' array whose elements have fewer rights could store such elements into it.";
    }
    return null;
  }

  /**
   * Whether a member of one union may become a member of another as it is:
   * the same type, or the same type with fewer rights (the one rule,
   * mutabilityChange, judged by type alone since a member has no expression
   * of its own). Not an array view: Lower maps union members by type, and two
   * array types are two members; convert the array before it enters the
   * union.
   */
  export function unionMemberConverts(
    sr: Semantic.Context,
    fromTypeUseId: Semantic.TypeUseId,
    toTypeUseId: Semantic.TypeUseId
  ): boolean {
    const fromId = sr.e.resolveAlias(fromTypeUseId);
    const toId = sr.e.resolveAlias(toTypeUseId);
    if (fromId === toId) {
      return true;
    }
    const from = sr.typeUseNodes.get(fromId);
    const to = sr.typeUseNodes.get(toId);
    if (from.type === to.type && from.storage === to.storage) {
      if (from.mutability === to.mutability) {
        return true;
      }
      if (
        from.mutability === EDatatypeMutability.Mut &&
        to.mutability === EDatatypeMutability.Default
      ) {
        return true;
      }
      if (
        from.mutability === EDatatypeMutability.Const &&
        to.mutability === EDatatypeMutability.Default
      ) {
        return !reachesMut(sr, toId);
      }
      if (to.mutability === EDatatypeMutability.Const) {
        return copyMakesConst(sr, fromId);
      }
      return false;
    }
    return false;
  }

  /**
   * Whether data of the type `source` mutability may be used as the same type
   * with `target` mutability: null if it may, else why not. The one place
   * that decides it, for plain conversions and for union variants alike.
   * - `mut` to plain: fewer rights (C601, C602).
   * - const to plain: only when the plain type reaches no `mut` reference,
   *   through which the const data could be changed (C596, C603). A copy of a
   *   value shares what it refers to (C465), so the same holds for copies.
   * - anything to const: only data created const or copied (C597): a literal
   *   whose elements can all become const, or a value whose copy holds no
   *   reference to changeable data (C146).
   * - plain or const to `mut`: never.
   */
  export function mutabilityChange(
    sr: Semantic.Context,
    sourceExprId: Semantic.ExprId,
    source: EDatatypeMutability,
    targetTypeUseId: Semantic.TypeUseId,
    target: EDatatypeMutability,
    targetTypeText: string
  ): string | null {
    if (source === target) {
      return null;
    }
    if (
      source === EDatatypeMutability.Mut &&
      target === EDatatypeMutability.Default
    ) {
      return null;
    }
    if (
      source === EDatatypeMutability.Const &&
      target === EDatatypeMutability.Default
    ) {
      if (!reachesMut(sr, targetTypeUseId)) {
        return null;
      }
      return `Const data cannot be seen as '${targetTypeText}': that type reaches a 'mut' reference, through which the const data could be changed. Keep it const ('const ${targetTypeText}').`;
    }
    if (target === EDatatypeMutability.Const) {
      if (canBecomeConst(sr, sourceExprId)) {
        return null;
      }
      return `This value cannot become 'const': it is changeable data that other references may reach, and data becomes const only by being created const or by being copied. Create it const where it is made (a literal written into the const slot), or build a new value from its contents.`;
    }
    return `A value of this type cannot become '${targetTypeText}': nothing gains the right to change data it was not handed as 'mut'.`;
  }

  /**
   * Whether a `mut` reference can be reached from a value of this type: a
   * `mut` ref or stackref struct, a `mut` dynamic array, anywhere in its
   * members, elements or union variants. Const data may be seen through a
   * type that is not const only if no such path exists; otherwise the plain
   * view would hand out a way to change it (C596, C603). Reactive cells are
   * written through their own path (docs/async-decisions.md S0-11), and a
   * closure's environment is checked when it becomes const, so neither counts.
   */
  export function reachesMut(
    sr: Semantic.Context,
    typeUseId: Semantic.TypeUseId
  ): boolean {
    return useReachesMut(sr, typeUseId, new Set());
  }

  function useReachesMut(
    sr: Semantic.Context,
    typeUseId: Semantic.TypeUseId,
    visiting: Set<Semantic.TypeDefId>
  ): boolean {
    const use = sr.typeUseNodes.get(sr.e.resolveAlias(typeUseId));
    const def = sr.typeDefNodes.get(use.type);
    const isReference =
      def.variant === Semantic.ENode.DynamicArrayDatatype ||
      (def.variant === Semantic.ENode.StructDatatype &&
        use.storage !== EStorageClass.Value);
    if (isReference && use.mutability === EDatatypeMutability.Mut) {
      return true;
    }
    if (visiting.has(use.type)) {
      return false;
    }
    visiting.add(use.type);
    switch (def.variant) {
      case Semantic.ENode.StructDatatype:
        return def.members.some((memberId) => {
          const member = sr.symbolNodes.get(memberId);
          return (
            member.variant === Semantic.ENode.VariableSymbol &&
            member.type !== null &&
            useReachesMut(sr, member.type, visiting)
          );
        });
      case Semantic.ENode.FixedArrayDatatype:
      case Semantic.ENode.DynamicArrayDatatype:
        return useReachesMut(sr, def.datatype, visiting);
      case Semantic.ENode.TupleDatatype:
        return def.elements.some((e) => useReachesMut(sr, e, visiting));
      case Semantic.ENode.UntaggedUnionDatatype:
        return def.members.some((m) => useReachesMut(sr, m, visiting));
      case Semantic.ENode.TaggedUnionDatatype:
        return def.members.some((m) => useReachesMut(sr, m.type, visiting));
      default:
        return false;
    }
  }

  /**
   * Whether copying a value of this type makes const data of it (Axiom C597):
   * true when the copy holds no reference to data other code can change. A
   * primitive, an enum, a literal, and a value struct, tuple, fixed array or
   * union built only of such things qualify, and so does anything that is const
   * already. A reference to changeable data (a ref or stackref struct, a
   * dynamic array, a closure with its environment, a reactive cell) does not:
   * the copy would still share what it points to (C465).
   */
  export function copyMakesConst(
    sr: Semantic.Context,
    typeUseId: Semantic.TypeUseId
  ): boolean {
    return memberCopyMakesConst(sr, typeUseId, new Set());
  }

  function typeCopyMakesConst(
    sr: Semantic.Context,
    typeDefId: Semantic.TypeDefId,
    visiting: Set<Semantic.TypeDefId>
  ): boolean {
    const def = sr.typeDefNodes.get(typeDefId);
    switch (def.variant) {
      case Semantic.ENode.PrimitiveDatatype:
      case Semantic.ENode.EnumDatatype:
      case Semantic.ENode.LiteralDatatype:
        return true;
      case Semantic.ENode.StructDatatype: {
        // A value struct can only contain itself through a reference, so a
        // cycle here is already decided by that reference.
        if (visiting.has(typeDefId)) {
          return true;
        }
        visiting.add(typeDefId);
        return def.members.every((memberId) => {
          const member = sr.symbolNodes.get(memberId);
          return (
            member.variant !== Semantic.ENode.VariableSymbol ||
            !member.type ||
            memberCopyMakesConst(sr, member.type, visiting)
          );
        });
      }
      case Semantic.ENode.FixedArrayDatatype:
        return memberCopyMakesConst(sr, def.datatype, visiting);
      // Always a value: copied with its elements (docs/tuples.md).
      case Semantic.ENode.TupleDatatype:
        return def.elements.every((e) =>
          memberCopyMakesConst(sr, e, visiting)
        );
      case Semantic.ENode.UntaggedUnionDatatype:
        return def.members.every((m) => memberCopyMakesConst(sr, m, visiting));
      case Semantic.ENode.TaggedUnionDatatype:
        return def.members.every((m) =>
          memberCopyMakesConst(sr, m.type, visiting)
        );
      default:
        return false;
    }
  }

  // A member of a value: copied with it if it is itself a value, shared if it
  // is a reference (only const references are then fine).
  function memberCopyMakesConst(
    sr: Semantic.Context,
    typeUseId: Semantic.TypeUseId,
    visiting: Set<Semantic.TypeDefId>
  ): boolean {
    const use = sr.typeUseNodes.get(sr.e.resolveAlias(typeUseId));
    if (use.mutability === EDatatypeMutability.Const) {
      return true;
    }
    const def = sr.typeDefNodes.get(use.type);
    if (
      def.variant === Semantic.ENode.StructDatatype &&
      use.storage !== EStorageClass.Value
    ) {
      return false;
    }
    return typeCopyMakesConst(sr, use.type, visiting);
  }

  /**
   * Whether the value of an expression can become const data without a copy
   * of anything it references: a struct or array literal whose every element
   * can (it is created const, C597), or a value that is const or whose copy
   * makes const data.
   */
  export function canBecomeConst(
    sr: Semantic.Context,
    exprId: Semantic.ExprId
  ): boolean {
    const expr = sr.exprNodes.get(exprId);
    // A conversion keeps what it converts: a literal converted into its slot
    // (a cast, a union variant) is still created const.
    if (
      expr.variant === Semantic.ENode.ExplicitCastExpr ||
      expr.variant === Semantic.ENode.ValueToUnionCastExpr
    ) {
      return copyMakesConst(sr, expr.type) || canBecomeConst(sr, expr.expr);
    }
    // A type used as a value (`T.variants`, reflection) is a compile-time
    // constant: nothing can change it.
    if (expr.variant === Semantic.ENode.DatatypeAsValueExpr) {
      return true;
    }
    // A function, or a closure whose environment holds only copies that can
    // become const (its environment is never written, C460, and it holds no
    // reference to changeable data).
    if (expr.variant === Semantic.ENode.CallableExpr) {
      if (expr.envType === null) {
        return true;
      }
      if (expr.envType.type === "lambda") {
        return expr.envType.captures.every(
          (c) => c.byValue && copyMakesConst(sr, c.type)
        );
      }
      return false;
    }
    if (expr.variant === Semantic.ENode.SymbolValueExpr) {
      const symbol = sr.symbolNodes.get(expr.symbol);
      if (symbol.variant === Semantic.ENode.FunctionSymbol) {
        return true;
      }
    }
    if (expr.variant === Semantic.ENode.StructLiteralExpr) {
      return expr.assign.every((a) => canBecomeConst(sr, a.value));
    }
    if (expr.variant === Semantic.ENode.ArrayLiteralExpr) {
      return expr.elements.every((e) => canBecomeConst(sr, e));
    }
    return copyMakesConst(sr, expr.type);
  }

  export function isNocopyUse(
    sr: Semantic.Context,
    typeUseId: Semantic.TypeUseId
  ): boolean {
    const use = sr.typeUseNodes.get(sr.e.resolveAlias(typeUseId));
    const def = sr.typeDefNodes.get(use.type);
    switch (def.variant) {
      case Semantic.ENode.StructDatatype:
        return use.storage === EStorageClass.Value && isNocopyType(sr, use.type);
      case Semantic.ENode.FixedArrayDatatype:
      case Semantic.ENode.TupleDatatype:
      case Semantic.ENode.UntaggedUnionDatatype:
      case Semantic.ENode.TaggedUnionDatatype:
        // Always stored inline: the definition decides.
        return isNocopyType(sr, use.type);
      default:
        return false;
    }
  }

  /**
   * Whether an expression produces a fresh value that nothing else can
   * observe afterwards -- the only kind that may initialise a nocopy slot
   * (§9.2). `isTemporary`, except that a `do` block handing out an existing
   * binding is not fresh. A cast of such a block needs no special case: every
   * cast is built by a conversion, which checks the block itself first.
   */
  export function isFreshValue(
    sr: Semantic.Context,
    exprId: Semantic.ExprId
  ): boolean {
    const expr = sr.exprNodes.get(exprId);
    if (!expr.isTemporary) {
      return false;
    }
    if (expr.variant === Semantic.ENode.BlockScopeExpr) {
      return expr.emitsNamedValue !== true;
    }
    return true;
  }

  export function MakeDefaultValue(
    sr: Semantic.Context,
    targetTypeId: Semantic.TypeUseId,
    sourceloc: SourceLoc
  ): Semantic.ExprId {
    const typeInstance = sr.typeUseNodes.get(targetTypeId);
    const targetType = sr.typeDefNodes.get(typeInstance.type);

    if (targetType.variant === Semantic.ENode.PrimitiveDatatype) {
      if (
        targetType.primitive === EPrimitive.u8 ||
        targetType.primitive === EPrimitive.u16 ||
        targetType.primitive === EPrimitive.u32 ||
        targetType.primitive === EPrimitive.u64 ||
        targetType.primitive === EPrimitive.i8 ||
        targetType.primitive === EPrimitive.i16 ||
        targetType.primitive === EPrimitive.i32 ||
        targetType.primitive === EPrimitive.i64 ||
        targetType.primitive === EPrimitive.int
      ) {
        return sr.b.literalValue(
          {
            type: targetType.primitive,
            unit: null,
            value: 0n,
          },
          sourceloc
        )[1];
      }
      if (
        targetType.primitive === EPrimitive.f32 ||
        targetType.primitive === EPrimitive.f64 ||
        targetType.primitive === EPrimitive.real
      ) {
        return sr.b.literalValue(
          {
            type: targetType.primitive,
            unit: null,
            value: 0,
          },
          sourceloc
        )[1];
      }
      if (targetType.primitive === EPrimitive.bool) {
        return sr.b.literal(false, sourceloc)[1];
      }
      if (targetType.primitive === EPrimitive.null) {
        return sr.b.literalValue(
          {
            type: EPrimitive.null,
          },
          sourceloc
        )[1];
      }
      if (targetType.primitive === EPrimitive.none) {
        return sr.b.literalValue(
          {
            type: EPrimitive.none,
          },
          sourceloc
        )[1];
      }
    }

    if (targetType.variant === Semantic.ENode.StructDatatype) {
      function arraysAreEquivalent(a: string[], b: string[]): boolean {
        const setA = new Set(a);
        const setB = new Set(b);
        if (setA.size !== setB.size) {
          return false;
        }
        for (const x of setA) {
          if (!setB.has(x)) {
            return false;
          }
        }
        return true;
      }

      const requiredMembers = targetType.members.map((m) => {
        const mVar = sr.symbolNodes.get(m);
        assert(mVar.variant === Semantic.ENode.VariableSymbol);
        return mVar.name;
      });
      const assignedMembers = targetType.memberDefaultValues.map(
        (m) => m.memberName
      );

      if (arraysAreEquivalent(requiredMembers, assignedMembers)) {
        const collectedStruct = sr.cc.typeDefNodes.get(
          targetType.originalCollectedDefinition
        );
        assert(collectedStruct.variant === Collect.ENode.StructTypeDef);
        // Make an empty struct instantiation and let it handle the default values, since we know they all exist.
        return sr.b.structLiteral(
          targetTypeId,
          [],
          sr.e.inFunction,
          null,
          sourceloc
        )[1];
      }

      throw new CompilerError(
        `Default value for type '${Semantic.serializeTypeUse(
          sr,
          targetTypeId
        )}' is requested, but this struct has no default value because not all members specify a default value`,
        sourceloc,
        HazeErrorCode.DefaultValueTypeRequestedButThisStructHas
      );
    }

    throw new CompilerError(
      `Default value for type '${Semantic.serializeTypeUse(
        sr,
        targetTypeId
      )}' is requested, but no safe default value is known for that type`,
      sourceloc,
      HazeErrorCode.DefaultValueTypeRequestedButNoSafeDefault
    );
  }

  // ── Comparability ─────────────────────────────────────────────────────────
  //
  // Whether `a == b` / `a != b` exists for a type at all. Equality in Haze is
  // VALUE-based throughout: a comparison either dispatches to a user-defined
  // `operator==`/`operator!=`, or is autogenerated member-by-member and
  // recurses (so a nested member with its own operator still uses it). There is
  // no identity comparison -- comparing two references compares what they point
  // AT, not where they point. (Identity is a separate concept and is not
  // implemented yet.)
  //
  // A type is comparable when:
  //   - primitive (except cptr, which has no safe comparison), or enum
  //   - a callable: compared as {fn, env}
  //   - a fixed array whose element type is comparable (its length is part of
  //     the type, so the comparison is a bounded, fully unrolled walk). A
  //     DYNAMIC array is not: its length is runtime state, so element-wise
  //     equality is a policy decision the language does not make for you --
  //     write an operator if you want it (see tabs.TabsArgs for one).
  //   - a union all of whose members are comparable
  //   - a struct that either declares one of the two operators, or is not
  //     opaque and has only comparable members
  //
  // Two deliberate exclusions:
  //   - OPAQUE structs never get autogenerated equality. Their members are not
  //     part of their contract, so comparing them memberwise would compare
  //     things the author chose not to expose.
  //   - SELF-REFERENTIAL types (a struct that can reach its own type through a
  //     member) never get it either. `inProgress` catches exactly that: on
  //     re-entry the answer is "not comparable", which propagates out to every
  //     enclosing type. This is what keeps an autogenerated comparison from
  //     recursing forever on a cyclic object graph -- for a linked list or a
  //     tree node, write the operator and decide the termination rule yourself.
  export function structDeclaresComparisonOperator(
    sr: Semantic.Context,
    structDef: Semantic.StructDatatypeDef
  ): boolean {
    const original = sr.cc.typeDefNodes.get(
      structDef.originalCollectedDefinition
    );
    if (original.variant !== Collect.ENode.StructTypeDef) {
      return false;
    }
    const structScope = sr.cc.scopeNodes.get(original.lexicalScope);
    if (structScope.variant !== Collect.ENode.StructLexicalScope) {
      return false;
    }
    return [...structScope.symbols].some((mId) => {
      const m = sr.cc.symbolNodes.get(mId);
      return (
        m.variant === Collect.ENode.FunctionOverloadGroupSymbol &&
        (m.overloadedOperator === EOverloadedOperator.Equal ||
          m.overloadedOperator === EOverloadedOperator.NotEqual)
      );
    });
  }

  export function typeSupportsComparison(
    sr: Semantic.Context,
    typeUseId: Semantic.TypeUseId,
    inProgress: Set<Semantic.TypeDefId> = new Set()
  ): boolean {
    const use = sr.typeUseNodes.get(sr.e.resolveAlias(typeUseId));
    const def = sr.typeDefNodes.get(use.type);

    switch (def.variant) {
      case Semantic.ENode.PrimitiveDatatype:
        // cptr is an opaque address with no meaning the language can compare.
        return def.primitive !== EPrimitive.cptr;

      case Semantic.ENode.EnumDatatype:
      case Semantic.ENode.LiteralDatatype:
        return true;

      case Semantic.ENode.CallableDatatype:
        return true;

      case Semantic.ENode.FixedArrayDatatype:
        return typeSupportsComparison(sr, def.datatype, inProgress);

      case Semantic.ENode.TupleDatatype:
        return def.elements.every((e) =>
          typeSupportsComparison(sr, e, inProgress)
        );

      case Semantic.ENode.DynamicArrayDatatype:
      case Semantic.ENode.SliceDatatype:
        return false;

      case Semantic.ENode.TaggedUnionDatatype:
        return def.members.every((m) =>
          typeSupportsComparison(sr, m.type, inProgress)
        );

      case Semantic.ENode.UntaggedUnionDatatype:
        return def.members.every((m) =>
          typeSupportsComparison(sr, m, inProgress)
        );

      case Semantic.ENode.StructDatatype: {
        // An explicit operator answers the question outright, and does so even
        // for opaque and self-referential types -- the author wrote it, so they
        // have decided what equality means and where it stops.
        if (structDeclaresComparisonOperator(sr, def)) {
          return true;
        }
        if (def.opaque) {
          return false;
        }
        if (inProgress.has(use.type)) {
          return false;
        }
        inProgress.add(use.type);
        const allComparable = def.members.every((mId) => {
          const m = sr.symbolNodes.get(mId);
          if (m.variant !== Semantic.ENode.VariableSymbol || !m.type) {
            return false;
          }
          return typeSupportsComparison(sr, m.type, inProgress);
        });
        inProgress.delete(use.type);
        return allComparable;
      }

      default:
        return false;
    }
  }

  // Narrower question than typeSupportsComparison: may the compiler GENERATE a
  // comparison for this type? Everything above applies, plus one more rule --
  // a struct that declares either operator gets neither generated. The two are
  // autogenerated as a pair or not at all, so a type that defines only
  // `operator!=` deliberately has no `==`: writing one of them is a statement
  // that this type's equality is not memberwise, and silently generating the
  // other half would contradict it.
  export function typeSupportsAutogeneratedComparison(
    sr: Semantic.Context,
    typeUseId: Semantic.TypeUseId
  ): boolean {
    const use = sr.typeUseNodes.get(sr.e.resolveAlias(typeUseId));
    const def = sr.typeDefNodes.get(use.type);
    if (
      def.variant === Semantic.ENode.StructDatatype &&
      structDeclaresComparisonOperator(sr, def)
    ) {
      return false;
    }
    return typeSupportsComparison(sr, typeUseId);
  }

  export function makeComparisonResultType(
    sr: Semantic.Context,
    a: Semantic.ExprId,
    b: Semantic.ExprId,
    sourceloc: SourceLoc
  ): Semantic.TypeUseId {
    const leftTypeUseId = sr.exprNodes.get(a).type;
    const rightTypeUseId = sr.exprNodes.get(b).type;
    const leftTypeId = sr.typeUseNodes.get(
      sr.e.resolveAlias(leftTypeUseId)
    ).type;
    const rightTypeId = sr.typeUseNodes.get(
      sr.e.resolveAlias(rightTypeUseId)
    ).type;

    if (isIntegerById(sr, leftTypeId) && isIntegerById(sr, rightTypeId)) {
      return sr.b.boolType();
    }

    const leftIsFloat = isFloat(sr, leftTypeId);
    const rightIsFloat = isFloat(sr, rightTypeId);
    if (leftIsFloat && rightIsFloat) {
      if (leftTypeId === rightTypeId) {
        return makePrimitiveAvailable(
          sr,
          EPrimitive.bool,
          EDatatypeMutability.Const,
          sourceloc
        );
      }
      throw new CompilerError(
        `No safe comparison is available between types '${Semantic.serializeTypeUse(
          sr,
          leftTypeUseId
        )}' and '${Semantic.serializeTypeUse(sr, rightTypeUseId)}'`,
        sourceloc,
        HazeErrorCode.NoSafeComparisonAvailableBetweenTypesAnd
      );
    }

    if (
      (leftIsFloat && isIntegerById(sr, rightTypeId)) ||
      (rightIsFloat && isIntegerById(sr, leftTypeId))
    ) {
      return makePrimitiveAvailable(
        sr,
        EPrimitive.bool,
        EDatatypeMutability.Const,
        sourceloc
      );
    }

    const comparisons = [
      {
        comparable: [makeRawPrimitiveAvailable(sr, EPrimitive.str)],
      },
      {
        comparable: [makeRawPrimitiveAvailable(sr, EPrimitive.null)],
      },
      {
        comparable: [makeRawPrimitiveAvailable(sr, EPrimitive.bool)],
      },
    ];
    for (const c of comparisons) {
      if (
        c.comparable.includes(leftTypeId) &&
        c.comparable.includes(rightTypeId)
      ) {
        return makePrimitiveAvailable(
          sr,
          EPrimitive.bool,
          EDatatypeMutability.Const,
          sourceloc
        );
      }
    }

    const leftType = sr.typeDefNodes.get(leftTypeId);
    const rightType = sr.typeDefNodes.get(rightTypeId);

    if (
      leftType.variant === Semantic.ENode.EnumDatatype &&
      rightType.variant === Semantic.ENode.EnumDatatype &&
      leftTypeId === rightTypeId
    ) {
      return makePrimitiveAvailable(
        sr,
        EPrimitive.bool,
        EDatatypeMutability.Const,
        sourceloc
      );
    }

    // Composite types compare BY VALUE, whatever storage class they are held
    // in: a value, a `ref` and a `stackref` of the same type all compare what
    // they hold, never where they point. (Reference identity used to live here
    // -- two refs were equal iff they were the same machine pointer. It is
    // gone: identity is a separate concept and will get its own spelling.)
    //
    // The comparison itself is not built here; Elaborate expands it member by
    // member (compareElaboratedExprs), which is what lets each member use its
    // own operator when it has one. This only answers "does the operation
    // exist", and its answer must agree with what Elaborate is willing to
    // expand -- hence the same predicate on both sides.
    if (
      leftTypeId === rightTypeId &&
      typeSupportsAutogeneratedComparison(sr, leftTypeUseId)
    ) {
      return makePrimitiveAvailable(
        sr,
        EPrimitive.bool,
        EDatatypeMutability.Const,
        sourceloc
      );
    }

    throw new CompilerError(
      `No safe comparison is available between types '${Semantic.serializeTypeUse(
        sr,
        leftTypeUseId
      )}' and '${Semantic.serializeTypeUse(sr, rightTypeUseId)}'`,
      sourceloc,
      HazeErrorCode.NoSafeComparisonAvailableBetweenTypesAnd2
    );
  }

  export function makeBinaryResultType(
    sr: Semantic.Context,
    a: Semantic.ExprId,
    b: Semantic.ExprId,
    operation: EBinaryOperation,
    sourceloc: SourceLoc
  ): Semantic.TypeUseId {
    const leftTypeUseId = sr.exprNodes.get(a).type;
    const rightTypeUseId = sr.exprNodes.get(b).type;
    const leftTypeId = sr.typeUseNodes.get(
      sr.e.resolveAlias(leftTypeUseId)
    ).type;
    const rightTypeId = sr.typeUseNodes.get(
      sr.e.resolveAlias(rightTypeUseId)
    ).type;

    switch (operation) {
      case EBinaryOperation.Equal:
      case EBinaryOperation.NotEqual:
      case EBinaryOperation.GreaterEqual:
      case EBinaryOperation.LessEqual:
      case EBinaryOperation.LessThan:
      case EBinaryOperation.GreaterThan:
        return makeComparisonResultType(sr, a, b, sourceloc);

      case EBinaryOperation.Multiply:
      case EBinaryOperation.Divide:
      case EBinaryOperation.Modulo:
      case EBinaryOperation.Add:
      case EBinaryOperation.Subtract:
        if (
          leftTypeId === rightTypeId &&
          (isIntegerById(sr, leftTypeId) || isFloat(sr, leftTypeId))
        ) {
          return makeTypeUse(
            sr,
            leftTypeId,
            EDatatypeMutability.Const,
            EStorageClass.Value,
            sourceloc
          )[1];
        }
        break;

      case EBinaryOperation.BoolAnd:
      case EBinaryOperation.BoolOr:
        assert(false, "Should be handled outside");
        break;

      default:
        break;
    }

    throw new CompilerError(
      `No safe ${BinaryOperationToString(
        operation
      )} operation is known between types '${Semantic.serializeTypeUseWithAliasAKA(
        sr,
        leftTypeUseId
      )}' and '${Semantic.serializeTypeUseWithAliasAKA(sr, rightTypeUseId)}'`,
      sourceloc,
      HazeErrorCode.NoSafeOperationKnownBetweenTypesAnd
    );
  }

  const UnaryOperationResults = (sr: Semantic.Context) => ({
    [EUnaryOperation.Plus]: [
      {
        from: makeRawPrimitiveAvailable(sr, EPrimitive.i8),
        to: makeRawPrimitiveAvailable(sr, EPrimitive.i8),
      },
      {
        from: makeRawPrimitiveAvailable(sr, EPrimitive.i16),
        to: makeRawPrimitiveAvailable(sr, EPrimitive.i16),
      },
      {
        from: makeRawPrimitiveAvailable(sr, EPrimitive.i32),
        to: makeRawPrimitiveAvailable(sr, EPrimitive.i32),
      },
      {
        from: makeRawPrimitiveAvailable(sr, EPrimitive.i64),
        to: makeRawPrimitiveAvailable(sr, EPrimitive.i64),
      },
      {
        from: makeRawPrimitiveAvailable(sr, EPrimitive.u8),
        to: makeRawPrimitiveAvailable(sr, EPrimitive.u8),
      },
      {
        from: makeRawPrimitiveAvailable(sr, EPrimitive.u16),
        to: makeRawPrimitiveAvailable(sr, EPrimitive.u16),
      },
      {
        from: makeRawPrimitiveAvailable(sr, EPrimitive.u32),
        to: makeRawPrimitiveAvailable(sr, EPrimitive.u32),
      },
      {
        from: makeRawPrimitiveAvailable(sr, EPrimitive.u64),
        to: makeRawPrimitiveAvailable(sr, EPrimitive.u64),
      },
      {
        from: makeRawPrimitiveAvailable(sr, EPrimitive.f32),
        to: makeRawPrimitiveAvailable(sr, EPrimitive.f32),
      },
      {
        from: makeRawPrimitiveAvailable(sr, EPrimitive.f64),
        to: makeRawPrimitiveAvailable(sr, EPrimitive.f64),
      },
      {
        from: makeRawPrimitiveAvailable(sr, EPrimitive.int),
        to: makeRawPrimitiveAvailable(sr, EPrimitive.int),
      },
      {
        from: makeRawPrimitiveAvailable(sr, EPrimitive.real),
        to: makeRawPrimitiveAvailable(sr, EPrimitive.real),
      },
      {
        from: makeRawPrimitiveAvailable(sr, EPrimitive.usize),
        to: makeRawPrimitiveAvailable(sr, EPrimitive.usize),
      },
    ],
    [EUnaryOperation.Minus]: [
      {
        from: makeRawPrimitiveAvailable(sr, EPrimitive.i8),
        to: makeRawPrimitiveAvailable(sr, EPrimitive.i8),
      },
      {
        from: makeRawPrimitiveAvailable(sr, EPrimitive.i16),
        to: makeRawPrimitiveAvailable(sr, EPrimitive.i16),
      },
      {
        from: makeRawPrimitiveAvailable(sr, EPrimitive.i32),
        to: makeRawPrimitiveAvailable(sr, EPrimitive.i32),
      },
      {
        from: makeRawPrimitiveAvailable(sr, EPrimitive.i64),
        to: makeRawPrimitiveAvailable(sr, EPrimitive.i64),
      },
      {
        from: makeRawPrimitiveAvailable(sr, EPrimitive.u8),
        to: makeRawPrimitiveAvailable(sr, EPrimitive.u8),
      },
      {
        from: makeRawPrimitiveAvailable(sr, EPrimitive.u16),
        to: makeRawPrimitiveAvailable(sr, EPrimitive.u16),
      },
      {
        from: makeRawPrimitiveAvailable(sr, EPrimitive.u32),
        to: makeRawPrimitiveAvailable(sr, EPrimitive.u32),
      },
      {
        from: makeRawPrimitiveAvailable(sr, EPrimitive.u64),
        to: makeRawPrimitiveAvailable(sr, EPrimitive.u64),
      },
      {
        from: makeRawPrimitiveAvailable(sr, EPrimitive.f32),
        to: makeRawPrimitiveAvailable(sr, EPrimitive.f32),
      },
      {
        from: makeRawPrimitiveAvailable(sr, EPrimitive.f64),
        to: makeRawPrimitiveAvailable(sr, EPrimitive.f64),
      },
      {
        from: makeRawPrimitiveAvailable(sr, EPrimitive.int),
        to: makeRawPrimitiveAvailable(sr, EPrimitive.int),
      },
      {
        from: makeRawPrimitiveAvailable(sr, EPrimitive.real),
        to: makeRawPrimitiveAvailable(sr, EPrimitive.real),
      },
      {
        from: makeRawPrimitiveAvailable(sr, EPrimitive.usize),
        to: makeRawPrimitiveAvailable(sr, EPrimitive.usize),
      },
    ],
    [EUnaryOperation.Negate]: [
      {
        from: makeRawPrimitiveAvailable(sr, EPrimitive.bool),
        to: makeRawPrimitiveAvailable(sr, EPrimitive.bool),
      },
      {
        from: makeRawPrimitiveAvailable(sr, EPrimitive.i8),
        to: makeRawPrimitiveAvailable(sr, EPrimitive.bool),
      },
      {
        from: makeRawPrimitiveAvailable(sr, EPrimitive.i16),
        to: makeRawPrimitiveAvailable(sr, EPrimitive.bool),
      },
      {
        from: makeRawPrimitiveAvailable(sr, EPrimitive.i32),
        to: makeRawPrimitiveAvailable(sr, EPrimitive.bool),
      },
      {
        from: makeRawPrimitiveAvailable(sr, EPrimitive.i64),
        to: makeRawPrimitiveAvailable(sr, EPrimitive.bool),
      },
      {
        from: makeRawPrimitiveAvailable(sr, EPrimitive.u8),
        to: makeRawPrimitiveAvailable(sr, EPrimitive.bool),
      },
      {
        from: makeRawPrimitiveAvailable(sr, EPrimitive.u16),
        to: makeRawPrimitiveAvailable(sr, EPrimitive.bool),
      },
      {
        from: makeRawPrimitiveAvailable(sr, EPrimitive.u32),
        to: makeRawPrimitiveAvailable(sr, EPrimitive.bool),
      },
      {
        from: makeRawPrimitiveAvailable(sr, EPrimitive.u64),
        to: makeRawPrimitiveAvailable(sr, EPrimitive.bool),
      },
      {
        from: makeRawPrimitiveAvailable(sr, EPrimitive.f32),
        to: makeRawPrimitiveAvailable(sr, EPrimitive.bool),
      },
      {
        from: makeRawPrimitiveAvailable(sr, EPrimitive.f64),
        to: makeRawPrimitiveAvailable(sr, EPrimitive.bool),
      },
      {
        from: makeRawPrimitiveAvailable(sr, EPrimitive.int),
        to: makeRawPrimitiveAvailable(sr, EPrimitive.bool),
      },
      {
        from: makeRawPrimitiveAvailable(sr, EPrimitive.real),
        to: makeRawPrimitiveAvailable(sr, EPrimitive.bool),
      },
      {
        from: makeRawPrimitiveAvailable(sr, EPrimitive.usize),
        to: makeRawPrimitiveAvailable(sr, EPrimitive.bool),
      },
    ],
  });

  export function makeUnaryResultType(
    sr: Semantic.Context,
    a: Semantic.TypeUseId,
    operation: EUnaryOperation,
    sourceloc: SourceLoc
  ): Semantic.TypeUseId {
    const ops = UnaryOperationResults(sr)[operation];

    for (const op of ops) {
      if (op.from === sr.typeUseNodes.get(a).type) {
        return makeTypeUse(
          sr,
          op.to,
          EDatatypeMutability.Const,
          EStorageClass.Value,
          sourceloc
        )[1];
      }
    }

    throw new CompilerError(
      `No unary ${UnaryOperationToString(
        operation
      )} operation is known for type '${Semantic.serializeTypeUse(sr, a)}'`,
      sourceloc,
      HazeErrorCode.NoUnaryOperationKnownType
    );
  }
}
