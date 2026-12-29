import type { Semantic } from "../Semantic/SemanticTypes";
import type { ELiteralUnit } from "./AST";
import { assert, InternalError } from "./Errors";

export type Brand<T, B> = T & { __brand: B };

export class BrandedArray<I extends number, T> {
  private readonly data: T[];

  constructor(data: T[]) {
    this.data = data;
  }

  // Access by branded index I
  get(index: I): T {
    return this.data[index as unknown as number]; // cast to number for indexing
  }

  getAll(): T[] {
    return this.data;
  }

  set(index: I, value: T): void {
    this.data[index as unknown as number] = value;
  }

  get length(): number {
    return this.data.length;
  }

  push(value: T): I {
    const index = this.data.length;
    this.data.push(value);
    return index as unknown as I;
  }

  forEach(callback: (value: T, index: I) => void): void {
    for (let i = 0; i < this.data.length; i++) {
      callback(this.data[i], i as unknown as I);
    }
  }
}

export function pushBrandedNode<I extends number, U>(
  array: BrandedArray<I, U>,
  value: U
): [U, I] {
  if (array.length === 0) {
    // Push a dummy because it causes issues when the id is zero, so zero is not a valid id.
    // biome-ignore lint/suspicious/noExplicitAny: .
    array.push(undefined as any);
  }
  const id = array.length as I;
  array.push(value);
  return [value, id];
}

export type NameSet = {
  mangledName: string;
  prettyName: string;
  wasMangled: boolean;
};

// This order is the order in which unions are canonicalized, so be careful
export enum EPrimitive {
  str = 1, // Start at 1 to avoid issues with 'if (primitive)'
  cstr = 2,
  ccstr = 3,
  cptr = 4,
  int = 5,
  i64 = 6,
  i32 = 7,
  i16 = 8,
  i8 = 9,
  usize = 10,
  u64 = 11,
  u32 = 12,
  u16 = 13,
  u8 = 14,
  real = 15,
  f64 = 16,
  f32 = 17,
  bool = 18,
  null = 19,
  none = 20,
  void = 21,
  // This is intentionally uppercase because lowercase would collide with the 'regex' namespace.
  // In order to resolve the naming conflict, we introduce the 'Regex' type as a compiler-internal builtin
  // even though it is Uppercase. Users won't care at all because it is more consistent with stdlib this way.
  Regex = 22,
}

export enum EVariableContext {
  FunctionParameter = 0,
  FunctionLocal = 1,
  MemberOfStruct = 2,
  ThisReference = 3,
  Global = 4,
  // The implicit `context` of a Haze function or lambda (Axiom C209, C392):
  // resolved like `this`, a value-typed lvalue over the hidden context pointer.
  ContextReference = 5,
}

export enum ETypeModifier {
  Const,
  Mut,
  Ref,
  Stackref,
  // `atomic T` (docs/async-decisions.md S5-6, S5-9) and `crossthread T` (S5-4).
  Atomic,
  Crossthread,
  // Nodiscard,
}

// Whether a struct declares that it crosses threads (S5-4): `crossthread`
// (checked by the compiler) or `unsafe crossthread` (its author's promise).
export enum EStructCrossthread {
  None = 0,
  Checked = 1,
  Unsafe = 2,
}

export type LiteralValue =
  | {
      type: EPrimitive.bool;
      value: boolean;
    }
  | {
      type: EPrimitive.null;
    }
  | {
      type: EPrimitive.none;
    }
  | {
      type: EPrimitive.str | EPrimitive.cstr | EPrimitive.ccstr;
      prefix: "b" | null;
      value: string;
    }
  | {
      type:
        | EPrimitive.i8
        | EPrimitive.i16
        | EPrimitive.i32
        | EPrimitive.i64
        | EPrimitive.u8
        | EPrimitive.u16
        | EPrimitive.u32
        | EPrimitive.u64
        | EPrimitive.usize
        | EPrimitive.int;
      value: bigint;
      unit: ELiteralUnit | null;
    }
  | {
      type: EPrimitive.f32 | EPrimitive.f64 | EPrimitive.real;
      value: number;
      unit: ELiteralUnit | null;
    }
  | {
      type: EPrimitive.Regex;
      pattern: string;
      flags: Set<string>;
      id: bigint | null;
    }
  | {
      type: "enum";
      enumType: Semantic.TypeDefId;
      valueName: string;
    };

type CTIntegerWidth =
  | EPrimitive.i8
  | EPrimitive.i16
  | EPrimitive.i32
  | EPrimitive.i64
  | EPrimitive.u8
  | EPrimitive.u16
  | EPrimitive.u32
  | EPrimitive.u64
  | EPrimitive.usize
  | EPrimitive.int;

type CTFloatWidth = EPrimitive.f32 | EPrimitive.f64 | EPrimitive.real;

/**
 * Unified compile-time value representation
 * Tagged union supporting all values evaluable at compile-time
 */
export type CTValue =
  // Primitive values (numbers, strings, booleans)
  | {
      kind: "int";
      value: bigint;
      width?: CTIntegerWidth; // Optional: track original width (i32, u64, etc.)
    }
  | {
      kind: "float";
      value: number;
      width?: CTFloatWidth; // Optional: f32, f64 or real
    }
  | {
      kind: "string";
      value: string;
      prefix?: "b" | null;
    }
  | {
      kind: "bool";
      value: boolean;
    }
  | {
      kind: "null" | "none";
    }
  // Type as a compile-time value (typeUseId is alias-resolved)
  | {
      kind: "type";
      typeUseId: Semantic.TypeUseId;
    }
  // Struct value with fields
  | {
      kind: "struct";
      typeDefId: Semantic.TypeDefId;
      fields: CTValue[]; // Index-based, in declaration order
    }
  // List/array of compile-time values
  | {
      kind: "list";
      items: CTValue[];
    }
  // Enum value
  | {
      kind: "enum";
      enumType: Semantic.TypeDefId;
      valueName: string;
    };

/**
 * Helper constructors for creating CTValue instances
 * Use these to wrap values for storage at compile-time
 */
export namespace CTValueHelpers {
  export function int(value: bigint, width?: CTIntegerWidth): CTValue {
    return { kind: "int", value: value, width: width };
  }

  export function float(value: number, width?: CTFloatWidth): CTValue {
    return { kind: "float", value: value, width: width };
  }

  export function string(value: string, prefix?: "b" | null): CTValue {
    return { kind: "string", value: value, prefix: prefix };
  }

  export function bool(value: boolean): CTValue {
    return { kind: "bool", value: value };
  }

  export function null_(): CTValue {
    return { kind: "null" };
  }

  export function none_(): CTValue {
    return { kind: "none" };
  }

  export function type(typeUseId: Semantic.TypeUseId): CTValue {
    return { kind: "type", typeUseId: typeUseId };
  }

  export function struct(
    typeDefId: Semantic.TypeDefId,
    fields: CTValue[]
  ): CTValue {
    return { kind: "struct", typeDefId: typeDefId, fields: fields };
  }

  export function list(items: CTValue[]): CTValue {
    return { kind: "list", items: items };
  }

  export function enum_(
    enumType: Semantic.TypeDefId,
    valueName: string
  ): CTValue {
    return { kind: "enum", enumType: enumType, valueName: valueName };
  }

  /**
   * Convert a literal value to CTValue
   * Useful for wrapping existing LiteralValue instances
   */
  export function fromLiteral(lit: LiteralValue): CTValue {
    // Handle Regex separately (has pattern, not value)
    if ("pattern" in lit && lit.type === EPrimitive.Regex) {
      return string(lit.pattern);
    }

    if ("value" in lit) {
      switch (lit.type) {
        case EPrimitive.bool:
          return bool(lit.value);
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
          return int(lit.value, lit.type);
        case EPrimitive.f32:
        case EPrimitive.f64:
        case EPrimitive.real:
          return float(lit.value, lit.type);
        case EPrimitive.str:
        case EPrimitive.cstr:
        case EPrimitive.ccstr:
          return string(lit.value, lit.prefix);
        default:
          assert(false);
      }
    }
    if ("type" in lit) {
      if (lit.type === EPrimitive.null) {
        return null_();
      }
      if (lit.type === EPrimitive.none) {
        return none_();
      }
      if (lit.type === "enum") {
        return enum_(lit.enumType, lit.valueName);
      }
    }
    throw new InternalError("Unknown literal value type in fromLiteral");
  }
}

export enum EMethodType {
  None = 0,
  Method = 1,
  Constructor = 2,
}

/**
 * A real number as Haze source: always with a decimal point, so it reads back
 * as a real, and never with an exponent, which Haze has no syntax for (what
 * String() gives below 1e-6 and from 1e21 on).
 */
export function realLiteralText(value: number): string {
  if (!Number.isFinite(value)) {
    throw new InternalError(`${value} cannot be written as a real literal`);
  }
  const [mantissa, exponent] = String(value).split("e");
  if (exponent === undefined) {
    return mantissa.includes(".") ? mantissa : `${mantissa}.0`;
  }
  const sign = mantissa.startsWith("-") ? "-" : "";
  const [whole, fraction = ""] = mantissa.replace("-", "").split(".");
  const digits = whole + fraction;
  const point = whole.length + Number(exponent);
  return point <= 0
    ? `${sign}0.${"0".repeat(-point)}${digits}`
    : `${sign}${digits.padEnd(point, "0")}.0`;
}

export function primitiveToString(primitive: EPrimitive) {
  switch (primitive) {
    case EPrimitive.void:
      return "void";
    case EPrimitive.null:
      return "null";
    case EPrimitive.none:
      return "none";
    case EPrimitive.bool:
      return "bool";
    case EPrimitive.i8:
      return "i8";
    case EPrimitive.i16:
      return "i16";
    case EPrimitive.i32:
      return "i32";
    case EPrimitive.i64:
      return "i64";
    case EPrimitive.u8:
      return "u8";
    case EPrimitive.u16:
      return "u16";
    case EPrimitive.u32:
      return "u32";
    case EPrimitive.u64:
      return "u64";
    case EPrimitive.f32:
      return "f32";
    case EPrimitive.int:
      return "int";
    case EPrimitive.real:
      return "real";
    case EPrimitive.usize:
      return "usize";
    case EPrimitive.f64:
      return "f64";
    case EPrimitive.str:
      return "str";
    case EPrimitive.cstr:
      return "cstr";
    case EPrimitive.ccstr:
      return "ccstr";
    case EPrimitive.cptr:
      return "cptr";
    case EPrimitive.Regex:
      return "Regex";
    default:
      throw new InternalError("Unexpected datatype " + primitive);
  }
}

export function stringToPrimitive(str: string) {
  switch (str) {
    case "void":
      return EPrimitive.void;
    case "null":
      return EPrimitive.null;
    case "none":
      return EPrimitive.none;
    case "bool":
      return EPrimitive.bool;
    case "i8":
      return EPrimitive.i8;
    case "i16":
      return EPrimitive.i16;
    case "i32":
      return EPrimitive.i32;
    case "i64":
      return EPrimitive.i64;
    case "u8":
      return EPrimitive.u8;
    case "u16":
      return EPrimitive.u16;
    case "u32":
      return EPrimitive.u32;
    case "u64":
      return EPrimitive.u64;
    case "int":
      return EPrimitive.int;
    case "real":
      return EPrimitive.real;
    case "usize":
      return EPrimitive.usize;
    case "f32":
      return EPrimitive.f32;
    case "f64":
      return EPrimitive.f64;
    case "cptr":
      return EPrimitive.cptr;
    case "cstr":
      return EPrimitive.cstr;
    case "ccstr":
      return EPrimitive.ccstr;
    case "str":
      return EPrimitive.str;
    case "Regex":
      return EPrimitive.Regex;
    default:
      return;
  }
}
