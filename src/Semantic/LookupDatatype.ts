import {
  EDatatypeMutability,
  EExternLanguage,
  EVariableMutability,
  EStorageClass,
} from "../shared/AST";
import { EVariableContext } from "../shared/common";
import { HazeErrorCode } from "../shared/ErrorCodes";
import { assert, CompilerError, type SourceLoc } from "../shared/Errors";
import { isTypeConcrete } from "./Elaborate";
import { Semantic } from "./SemanticTypes";

function createLengthFieldSymbol(
  sr: Semantic.Context,
  sourceloc: SourceLoc
): Semantic.SymbolId {
  // Create a synthetic VariableSymbol for the "length" field
  const [_, lengthFieldId] = sr.b.addSymbol(sr, {
    variant: Semantic.ENode.VariableSymbol,
    name: "length",
    export: false,
    extern: EExternLanguage.None,
    mutability: EVariableMutability.Default,
    sourceloc: sourceloc,
    memberOfStruct: null,
    type: sr.b.usizeType(),
    consumed: false,
    requiresHoisting: false,
    variableContext: EVariableContext.Global,
    parentSymbolId: null,
    comptime: false,
    comptimeValue: null,
    concrete: true,
  });

  return lengthFieldId;
}

/**
 * The namespace inside a type that is meant to hold a value, or null.
 *
 * A namespace is a type only in type-land: a generic argument, an alias
 * target, the receiver of `T.f()`. It has no values, so a value's type cannot
 * be one, nor contain one in a place the value would store it: an array or
 * slice element, a union member, a reactive's wrapped value. Struct fields and
 * function parameters are not descended into. Each is checked where it is
 * declared (elaborateStructMember, makeRawFunctionDatatypeAvailable), which is
 * also why a struct's generic arguments are free to be namespaces.
 */
function findNamespaceInValueType(
  sr: Semantic.Context,
  typeUseId: Semantic.TypeUseId,
  seen: Set<Semantic.TypeUseId> = new Set()
): Semantic.TypeUseId | null {
  // An alias may reach itself through an element (`type Tree = []Tree`).
  if (seen.has(typeUseId)) {
    return null;
  }
  seen.add(typeUseId);

  const def = sr.typeDefNodes.get(sr.typeUseNodes.get(typeUseId).type);
  switch (def.variant) {
    case Semantic.ENode.NamespaceDatatype:
      return typeUseId;

    case Semantic.ENode.TypeAliasDatatype:
      return findNamespaceInValueType(sr, def.targetType, seen);

    case Semantic.ENode.FixedArrayDatatype:
    case Semantic.ENode.DynamicArrayDatatype:
    case Semantic.ENode.SliceDatatype:
      return findNamespaceInValueType(sr, def.datatype, seen);

    case Semantic.ENode.TupleDatatype:
      for (const element of def.elements) {
        const found = findNamespaceInValueType(sr, element, seen);
        if (found) {
          return found;
        }
      }
      return null;

    case Semantic.ENode.UntaggedUnionDatatype:
      for (const member of def.members) {
        const found = findNamespaceInValueType(sr, member, seen);
        if (found) {
          return found;
        }
      }
      return null;

    case Semantic.ENode.TaggedUnionDatatype:
      for (const member of def.members) {
        const found = findNamespaceInValueType(sr, member.type, seen);
        if (found) {
          return found;
        }
      }
      return null;

    case Semantic.ENode.ReactiveDatatype:
    case Semantic.ENode.ShallowReactiveDatatype:
    case Semantic.ENode.ComputedDatatype:
      return findNamespaceInValueType(sr, def.wrappedType, seen);

    case Semantic.ENode.DeepDatatype:
      return findNamespaceInValueType(sr, def.originalType, seen);

    case Semantic.ENode.PrimitiveDatatype:
    case Semantic.ENode.StructDatatype:
    case Semantic.ENode.EnumDatatype:
    case Semantic.ENode.FunctionDatatype:
    case Semantic.ENode.DeferredFunctionDatatype:
    case Semantic.ENode.CallableDatatype:
    case Semantic.ENode.GenericParameterDatatype:
    case Semantic.ENode.ParameterPackDatatype:
    case Semantic.ENode.LiteralDatatype:
    case Semantic.ENode.UnionTagRefDatatype:
      return null;

    default:
      def satisfies never;
      return null;
  }
}

/** Throws if `typeUseId` is, or stores, a namespace. `holder` names what would hold the value. */
export function rejectNamespaceAsValueType(
  sr: Semantic.Context,
  typeUseId: Semantic.TypeUseId,
  holder: string,
  sourceloc: SourceLoc
): void {
  const namespace = findNamespaceInValueType(sr, typeUseId);
  if (namespace === null) {
    return;
  }
  const typeName = Semantic.serializeTypeUse(sr, typeUseId);
  const namespaceName = Semantic.serializeTypeUse(sr, namespace);
  const subject = namespaceName === typeName ? "it" : `'${namespaceName}'`;
  throw new CompilerError(
    `${holder} cannot have type '${typeName}': ${subject} is a namespace, ` +
      `which has no values. Use a type declared inside it instead.`,
    sourceloc,
    HazeErrorCode.NamespaceUsedAsValueType
  );
}

export function makeDeferredFunctionDatatypeAvailable(
  sr: Semantic.Context,
  args: {
    parameters: {
      optional: boolean;
      type: Semantic.TypeUseId;
    }[];
    vararg: boolean;
    sourceloc: SourceLoc;
  }
): Semantic.TypeDefId {
  // Only entries with the same parameter count can match, so the original
  // comparison below now runs over that bucket instead of every cached type.
  let deferredBucket = sr.deferredFunctionTypeCache.get(args.parameters.length);
  for (const id of deferredBucket ?? []) {
    const type = sr.typeDefNodes.get(id);
    assert(type.variant === Semantic.ENode.DeferredFunctionDatatype);
    if (type.parameters.length !== args.parameters.length) {
      continue;
    }
    let wrong = false;
    for (let i = 0; i < args.parameters.length; i++) {
      if (
        type.parameters[i].type !== args.parameters[i].type ||
        type.parameters[i].optional !== args.parameters[i].optional
      ) {
        wrong = true;
        break;
      }
    }
    if (wrong) {
      continue;
    }
    if (type.vararg !== args.vararg) {
      continue;
    }

    // Everything matches
    return id;
  }

  // Nothing found. A cached type was checked when it was created.
  args.parameters.forEach((p, i) =>
    rejectNamespaceAsValueType(sr, p.type, `Parameter ${i + 1}`, args.sourceloc)
  );
  const [_, ftypeId] = sr.b.addType(sr, {
    variant: Semantic.ENode.DeferredFunctionDatatype,
    parameters: args.parameters,
    vararg: args.vararg,
    concrete: args.parameters.every((p) => isTypeConcrete(sr, p.type)),
  });
  if (!deferredBucket) {
    deferredBucket = [];
    sr.deferredFunctionTypeCache.set(args.parameters.length, deferredBucket);
  }
  deferredBucket.push(ftypeId);
  return ftypeId;
}

export function makeRawCallableDatatypeAvailable(
  sr: Semantic.Context,
  args: {
    functionType: Semantic.TypeDefId;
    // `crossthread (...) => R` (docs/async-decisions.md S5-4).
    crossthread: boolean;
    sourceloc: SourceLoc;
  }
): Semantic.TypeDefId {
  // A callable is identified by its function type and whether it is
  // crossthread, so these are two plain maps.
  const cache = args.crossthread
    ? sr.crossthreadCallableTypeCache
    : sr.callableTypeCache;
  const cachedCallable = cache.get(args.functionType);
  if (cachedCallable !== undefined) {
    return cachedCallable;
  }

  // Nothing found
  const [_, ftypeId] = sr.b.addType(sr, {
    variant: Semantic.ENode.CallableDatatype,
    functionType: args.functionType,
    crossthread: args.crossthread,
    concrete: sr.typeDefNodes.get(args.functionType).concrete,
  });
  cache.set(args.functionType, ftypeId);
  return ftypeId;
}

export function makeCallableDatatypeAvailable(
  sr: Semantic.Context,
  args: {
    functionType: Semantic.TypeDefId;
    crossthread: boolean;
    sourceloc: SourceLoc;
  }
): Semantic.TypeUseId {
  return makeTypeUse(
    sr,
    makeRawCallableDatatypeAvailable(sr, args),
    EDatatypeMutability.Default,
    EStorageClass.Value,
    args.sourceloc
  )[1];
}

export function makeRawFunctionDatatypeAvailable(
  sr: Semantic.Context,
  args: {
    parameters: { optional: boolean; type: Semantic.TypeUseId }[];
    returnType: Semantic.TypeUseId;
    vararg: boolean;
    requires: Semantic.FunctionRequireBlock;
    // See Semantic.FunctionDatatypeDef.externC. Absent = a Haze function type.
    externC?: boolean;
    sourceloc: SourceLoc;
  }
): Semantic.TypeDefId {
  const externC = args.externC ?? false;
  // Identity is compared THROUGH aliases, so a signature written with an
  // alias and the same signature written with the target are one type.
  // Left unresolved, `from m import Props` in two files -- two file-scoped
  // aliases of one struct -- built two FunctionDatatypes for `() => Props`,
  // hence two CallableDatatypes, hence one C struct emitted twice under the
  // one name mangleTypeUse now gives both.
  //
  // Only the comparison resolves. The node keeps the types AS WRITTEN,
  // because Export.ts serialises them back out as the module's interface
  // source: an alias printed as its target loses more than the name --
  // `type Result = nodiscard union {...}` comes back as a bare annotated
  // union, which is not a type the parser accepts in return position.
  const resolvedReturn = sr.e.resolveAlias(args.returnType);
  const resolvedParams = args.parameters.map((p) => sr.e.resolveAlias(p.type));

  // Bucketed by return type and parameter count -- both necessary conditions
  // the scan checked anyway. Everything else is compared exactly as before,
  // just over the handful of entries that share those two.
  let byParamCount = sr.functionTypeCache.get(resolvedReturn);
  let fnBucket = byParamCount?.get(args.parameters.length);
  for (const id of fnBucket ?? []) {
    const type = sr.typeDefNodes.get(id);
    assert(type.variant === Semantic.ENode.FunctionDatatype);
    if (type.parameters.length !== args.parameters.length) {
      continue;
    }
    let wrong = false;
    for (let i = 0; i < args.parameters.length; i++) {
      if (
        sr.e.resolveAlias(type.parameters[i].type) !== resolvedParams[i] ||
        type.parameters[i].optional !== args.parameters[i].optional
      ) {
        wrong = true;
        break;
      }
    }
    if (wrong) {
      continue;
    }
    if (sr.e.resolveAlias(type.returnType) !== resolvedReturn) {
      continue;
    }
    if (type.vararg !== args.vararg) {
      continue;
    }
    if (type.externC !== externC) {
      continue;
    }
    if (type.requires.final !== args.requires.final) {
      continue;
    }
    if (type.requires.pure !== args.requires.pure) {
      continue;
    }
    if (type.requires.noreturn !== args.requires.noreturn) {
      continue;
    }
    if (type.requires.noreturnIf?.expr !== args.requires.noreturnIf?.expr) {
      continue;
    }

    // Everything matches
    return id;
  }

  // Nothing found. A cached type was checked when it was created.
  args.parameters.forEach((p, i) =>
    rejectNamespaceAsValueType(sr, p.type, `Parameter ${i + 1}`, args.sourceloc)
  );
  rejectNamespaceAsValueType(
    sr,
    args.returnType,
    "The return value",
    args.sourceloc
  );
  const [_, ftypeId] = sr.b.addType(sr, {
    variant: Semantic.ENode.FunctionDatatype,
    parameters: args.parameters,
    returnType: args.returnType,
    vararg: args.vararg,
    requires: args.requires,
    externC: externC,
    concrete:
      args.parameters.every((p) => isTypeConcrete(sr, p.type)) &&
      isTypeConcrete(sr, args.returnType),
  });
  if (!byParamCount) {
    byParamCount = new Map();
    sr.functionTypeCache.set(resolvedReturn, byParamCount);
  }
  if (!fnBucket) {
    fnBucket = [];
    byParamCount.set(args.parameters.length, fnBucket);
  }
  fnBucket.push(ftypeId);
  return ftypeId;
}

export function makeFunctionDatatypeAvailable(
  sr: Semantic.Context,
  args: {
    parameters: { optional: boolean; type: Semantic.TypeUseId }[];
    returnType: Semantic.TypeUseId;
    vararg: boolean;
    mutability: EDatatypeMutability;
    requires: Semantic.FunctionRequireBlock;
    externC?: boolean;
    sourceloc: SourceLoc;
  }
): Semantic.TypeUseId {
  return makeTypeUse(
    sr,
    makeRawFunctionDatatypeAvailable(sr, args),
    args.mutability,
    EStorageClass.Value,
    args.sourceloc
  )[1];
}

function cacheTypeInstance(
  sr: Semantic.Context,
  typeId: Semantic.TypeDefId,
  mutability: EDatatypeMutability,
  storage: EStorageClass,
  id: Semantic.TypeUseId
): void {
  let byMutability = sr.typeInstanceCache.get(typeId);
  if (!byMutability) {
    byMutability = new Map();
    sr.typeInstanceCache.set(typeId, byMutability);
  }
  let byStorage = byMutability.get(mutability);
  if (!byStorage) {
    byStorage = new Map();
    byMutability.set(mutability, byStorage);
  }
  byStorage.set(storage, id);
}

/**
 * Returns the storage class a type *use* actually has, given the requested
 * modifier and the definition's default (R&D/Storage Classes and References.md §3):
 *
 *  - struct: `ref struct` is always at least Ref; `stackref` wins over
 *    everything (last modifier wins), so a stackref to a `ref struct` is a
 *    stackref to the heap object.
 *  - callable: Value (ordinary GC-env callable) or Stackref.
 *  - everything else: only Value exists. Callers that need to *reject*
 *    `ref int` / `stackref []T` do so before calling this (elaborateDatatype).
 */
export function effectiveStorageClass(
  sr: Semantic.Context,
  typeId: Semantic.TypeDefId,
  storage: EStorageClass
): EStorageClass {
  const type = sr.typeDefNodes.get(typeId);
  if (type.variant === Semantic.ENode.TypeAliasDatatype) {
    // Modifiers stack through aliases: `type Bar = mut ref Foo` then `Bar`
    // inherits Foo's ref-ness, and `stackref Bar` wins over it. The alias use
    // itself records the effective class so readers of the unresolved use see
    // the truth without chasing the chain.
    const targetUse = sr.typeUseNodes.get(sr.e.resolveAlias(type.targetType));
    if (storage === EStorageClass.Value) {
      return targetUse.storage;
    }
    return effectiveStorageClass(sr, targetUse.type, storage);
  }
  if (type.variant === Semantic.ENode.StructDatatype) {
    if (storage === EStorageClass.Stackref) {
      return EStorageClass.Stackref;
    }
    if (type.refByDefault) {
      return EStorageClass.Ref;
    }
    return storage;
  }
  if (type.variant === Semantic.ENode.CallableDatatype) {
    return storage === EStorageClass.Stackref
      ? EStorageClass.Stackref
      : EStorageClass.Value;
  }
  if (type.variant === Semantic.ENode.GenericParameterDatatype) {
    // An uninstantiated `ref T` / `stackref T` pattern keeps the request so
    // deduction and later substitution can see it; the instantiated body is
    // re-elaborated with T bound, where the modifier is applied for real.
    return storage;
  }
  return EStorageClass.Value;
}

export function makeTypeUse(
  sr: Semantic.Context,
  typeId: Semantic.TypeDefId,
  mutability: EDatatypeMutability,
  storage: EStorageClass,
  sourceloc: SourceLoc
) {
  const effective = effectiveStorageClass(sr, typeId, storage);

  // `mut` on a value is meaningless: nothing can be mutated *through* a copy,
  // and a value can always be mutated in place where it lives. Normalise it
  // away so `mut Foo` (e.g. a struct literal, which is created Mut) and `Foo`
  // are one interned use -- union members and conversions compare uses by
  // identity. Fixed arrays and tuples are such values (copied on every
  // assignment and call); their elements keep their own mutability in the
  // element types. `const` stays: deep immutability is meaningful on a value.
  const variant = sr.typeDefNodes.get(typeId).variant;
  if (
    mutability === EDatatypeMutability.Mut &&
    effective === EStorageClass.Value &&
    (variant === Semantic.ENode.StructDatatype ||
      variant === Semantic.ENode.FixedArrayDatatype ||
      variant === Semantic.ENode.TupleDatatype)
  ) {
    mutability = EDatatypeMutability.Default;
  }

  // Nested maps rather than one packed key: the levels are the three things
  // that identify a use, so no key object or string is built per call.
  const cached = sr.typeInstanceCache
    .get(typeId)
    ?.get(mutability)
    ?.get(effective);
  if (cached !== undefined) {
    return [sr.typeUseNodes.get(cached), cached] as const;
  }

  const instance = sr.b.addTypeInstance<Semantic.TypeUse>(sr, {
    mutability: mutability,
    storage: effective,
    type: typeId,
    sourceloc: sourceloc,
  });
  cacheTypeInstance(sr, typeId, mutability, effective, instance[1]);
  return instance;
}

export function makeStackArrayDatatypeAvailable(
  sr: Semantic.Context,
  datatype: Semantic.TypeUseId,
  length: bigint,
  mutability: EDatatypeMutability,
  storage: EStorageClass,
  sourceloc: SourceLoc,
  // `[N]T` before instantiation: N's GenericParameterDatatype (see
  // FixedArrayDatatypeDef.lengthParameter); `length` is then 0.
  lengthParameter: Semantic.TypeDefId | null = null
): Semantic.TypeUseId {
  // Interned by the element's definition, storage class AND mutability:
  // `[2]P` stores values, `[2]ref P` references, and `[2]mut R`, `[2]R` and
  // `[2]const R` hold references that may, may not, and never change their
  // data (C601, C602, C596). Leaving any of them out of the key made two
  // types one, shaped by whichever was seen first.
  const resolvedElemUse = sr.typeUseNodes.get(sr.e.resolveAlias(datatype));
  for (const id of sr.fixedArrayTypeCache) {
    const type = sr.typeDefNodes.get(id);
    assert(type.variant === Semantic.ENode.FixedArrayDatatype);
    const cachedElemUse = sr.typeUseNodes.get(sr.e.resolveAlias(type.datatype));
    if (
      cachedElemUse.type !== resolvedElemUse.type ||
      cachedElemUse.storage !== resolvedElemUse.storage ||
      cachedElemUse.mutability !== resolvedElemUse.mutability ||
      type.length !== length ||
      type.lengthParameter !== lengthParameter
    ) {
      continue;
    }
    return makeTypeUse(sr, id, mutability, storage, sourceloc)[1];
  }

  // Nothing found - create new type with lengthField
  const lengthFieldId = createLengthFieldSymbol(sr, sourceloc);
  const [_, typeId] = sr.b.addType(sr, {
    variant: Semantic.ENode.FixedArrayDatatype,
    datatype: datatype,
    length: length,
    lengthParameter: lengthParameter,
    concrete: lengthParameter === null && isTypeConcrete(sr, datatype),
    syntheticFields: [lengthFieldId],
  });
  sr.fixedArrayTypeCache.push(typeId);
  return makeTypeUse(sr, typeId, mutability, storage, sourceloc)[1];
}

/**
 * The tuple type of these elements (docs/tuples.md). Interned like the
 * arrays: by each element's definition, storage class and mutability, in
 * order, so `(int, str)` is one type wherever it is written, and `(R, int)`
 * and `(mut R, int)` are two (leaving mutability out made them one, shaped by
 * whichever was seen first).
 */
export function makeTupleDatatypeAvailable(
  sr: Semantic.Context,
  elements: Semantic.TypeUseId[],
  mutability: EDatatypeMutability,
  sourceloc: SourceLoc
): Semantic.TypeUseId {
  const resolved = elements.map((e) =>
    sr.typeUseNodes.get(sr.e.resolveAlias(e))
  );
  for (const id of sr.tupleTypeCache) {
    const type = sr.typeDefNodes.get(id);
    assert(type.variant === Semantic.ENode.TupleDatatype);
    if (type.elements.length !== elements.length) {
      continue;
    }
    const same = type.elements.every((cachedId, i) => {
      const cached = sr.typeUseNodes.get(sr.e.resolveAlias(cachedId));
      return (
        cached.type === resolved[i].type &&
        cached.storage === resolved[i].storage &&
        cached.mutability === resolved[i].mutability
      );
    });
    if (same) {
      return makeTypeUse(sr, id, mutability, EStorageClass.Value, sourceloc)[1];
    }
  }

  for (const element of elements) {
    rejectNamespaceAsValueType(sr, element, "A tuple element", sourceloc);
  }
  const [_, typeId] = sr.b.addType<Semantic.TupleDatatypeDef>(sr, {
    variant: Semantic.ENode.TupleDatatype,
    elements: elements,
    concrete: elements.every((e) => isTypeConcrete(sr, e)),
  });
  sr.tupleTypeCache.push(typeId);
  return makeTypeUse(sr, typeId, mutability, EStorageClass.Value, sourceloc)[1];
}

export function makeDynamicArrayDatatypeAvailable(
  sr: Semantic.Context,
  datatype: Semantic.TypeUseId,
  mutability: EDatatypeMutability,
  storage: EStorageClass,
  sourceloc: SourceLoc,
  // `atomic []T` (docs/async-decisions.md S5-9): a type of its own.
  atomic: boolean
): Semantic.TypeUseId {
  // Keyed like makeStackArrayDatatypeAvailable: element definition, storage
  // class and mutability; and whether the array is atomic.
  const resolvedElemUse = sr.typeUseNodes.get(sr.e.resolveAlias(datatype));
  for (const id of sr.dynamicArrayTypeCache) {
    const type = sr.typeDefNodes.get(id);
    assert(type.variant === Semantic.ENode.DynamicArrayDatatype);
    const cachedElemUse = sr.typeUseNodes.get(sr.e.resolveAlias(type.datatype));
    if (
      cachedElemUse.type !== resolvedElemUse.type ||
      cachedElemUse.storage !== resolvedElemUse.storage ||
      cachedElemUse.mutability !== resolvedElemUse.mutability ||
      type.atomic !== atomic
    ) {
      continue;
    }
    return makeTypeUse(sr, id, mutability, storage, sourceloc)[1];
  }

  // Nothing found - create new type with lengthField
  const lengthFieldId = createLengthFieldSymbol(sr, sourceloc);
  const [_, typeId] = sr.b.addType<Semantic.DynamicArrayDatatypeDef>(sr, {
    variant: Semantic.ENode.DynamicArrayDatatype,
    datatype: datatype,
    atomic: atomic,
    concrete: isTypeConcrete(sr, datatype),
    syntheticFields: [lengthFieldId],
  });
  sr.dynamicArrayTypeCache.push(typeId);
  return makeTypeUse(sr, typeId, mutability, storage, sourceloc)[1];
}
