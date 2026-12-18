import type {
  ArtifactPureFunction,
  ArtifactStruct,
  StructCodec,
  StructInputRecord,
  StructOutputRecord,
} from '@cashscript/utils';
import type SignatureTemplate from '../SignatureTemplate.js';

type BytesType = Uint8Array | string;
type SignatureType = SignatureTemplate | BytesType;

type TypeMap = {
  [k: `bytes${number}`]: BytesType; // Matches any "bytes<number>" pattern
} & {
  byte: BytesType;
  bytes: BytesType;
  bool: boolean;
  int: bigint;
  string: string;
  pubkey: BytesType;
  sig: SignatureType;
  datasig: BytesType;
};

type PureInputTypeMap = {
  [k: `bytes${number}`]: BytesType;
} & {
  byte: BytesType;
  bytes: BytesType;
  bool: boolean;
  int: bigint;
  string: string;
  pubkey: BytesType;
  sig: BytesType;
  datasig: BytesType;
};

type ReturnTypeMap = {
  [k: `bytes${number}`]: Uint8Array;
} & {
  byte: Uint8Array;
  bytes: Uint8Array;
  bool: boolean;
  int: bigint;
  string: string;
  pubkey: Uint8Array;
  sig: Uint8Array;
  datasig: Uint8Array;
};

// Merge intersection type
// Example: {foo: "foo"} & {bar: "bar"} -> {foo: "foo", bar: "bar"}
type Prettify<T> = { [K in keyof T]: T[K] } & {};

export type StructInputFromSchema<S> = S extends { readonly fields: readonly (infer F)[] }
  ? Prettify<{ [K in F as K extends { readonly name: infer N extends string } ? N : never]: BytesType }>
  : StructInputRecord;

export type StructOutputFromSchema<S> = S extends { readonly fields: readonly (infer F)[] }
  ? Prettify<{ [K in F as K extends { readonly name: infer N extends string } ? N : never]: Uint8Array }>
  : StructOutputRecord;

export type ArtifactStructs<TArtifact> = unknown extends TArtifact
  ? readonly ArtifactStruct[] | undefined
  : 'structs' extends keyof TArtifact
    ? TArtifact['structs']
    : readonly [];

export type ArtifactPureFunctions<TArtifact> = unknown extends TArtifact
  ? readonly ArtifactPureFunction[] | undefined
  : 'pureFunctions' extends keyof TArtifact
    ? TArtifact['pureFunctions']
    : readonly [];

type FindStruct<TStructs, SName extends string> = [TStructs] extends [readonly [infer Head, ...infer Tail]]
  ? Head extends { readonly name: SName }
    ? Head
    : FindStruct<Tail, SName>
  : never;

type IsKnownStructTuple<TStructs> = [TStructs] extends [readonly []]
  ? true
  : [TStructs] extends [readonly [any, ...any[]]]
    ? true
    : false;

type ProcessBaseParam<Param, TMap> = Param extends { readonly type: infer Type }
  ? Type extends keyof TMap
    ? TMap[Type]
    : any
  : any;

// Helper type to process a single parameter by mapping its `type` (and optional `struct` name)
// to its TypeScript argument type. Struct parameters accept both raw bytes and a typed field record.
type ProcessParam<Param, TStructs = readonly [], TMap = TypeMap> = Param extends {
  readonly struct: infer SName extends string;
}
  ? string extends SName
    ? ProcessBaseParam<Param, TMap>
    : [FindStruct<TStructs, SName>] extends [never]
      ? IsKnownStructTuple<TStructs> extends true
        ? ProcessBaseParam<Param, TMap>
        : BytesType | StructInputRecord
      : BytesType | StructInputFromSchema<FindStruct<TStructs, SName>>
  : ProcessBaseParam<Param, TMap>;

// Main type to recursively convert an array of parameter definitions into a tuple.
// Example: [{ type: "pubkey" }, { type: "int" }] -> [Uint8Array | string, bigint]
export type ParamsToTuple<Params, TStructs = readonly [], TMap = TypeMap> = Params extends readonly [
  infer Head,
  ...infer Tail,
]
  ? [ProcessParam<Head, TStructs, TMap>, ...ParamsToTuple<Tail, TStructs, TMap>]
  : Params extends readonly []
    ? []
    : any[];

// Processes a single function definition into a function mapping with parameters and return type.
type ProcessFunction<Function, ReturnType, TStructs> = Function extends { name: string; inputs: readonly any[] }
  ? {
      [functionName in Function['name']]: (...functionParameters: ParamsToTuple<Function['inputs'], TStructs>) => ReturnType;
    }
  : {};

// Recursively converts an ABI into a function map with parameter typings and return type.
type InternalAbiToFunctionMap<Abi, ReturnType, TStructs> =
  // Check if Abi is typed as `any`, in which case we return a default function map
  unknown extends Abi
    ? GenericFunctionMap<ReturnType>
    : Abi extends readonly [infer Head, ...infer Tail]
      ? ProcessFunction<Head, ReturnType, TStructs> & InternalAbiToFunctionMap<Tail, ReturnType, TStructs>
      : Abi extends readonly []
        ? {}
        : GenericFunctionMap<ReturnType>;

type GenericFunctionMap<ReturnType> = { [functionName: string]: (...functionParameters: any[]) => ReturnType };

export type AbiToFunctionMap<T, ReturnType, TStructs = readonly []> = Prettify<
  InternalAbiToFunctionMap<T, ReturnType, TStructs>
>;

type InternalStructsToCodecMap<TStructs> = unknown extends TStructs
  ? Record<string, StructCodec>
  : [TStructs] extends [undefined]
    ? {}
    : [TStructs] extends [readonly []]
      ? {}
      : [TStructs] extends [readonly [infer Head, ...infer Tail]]
        ? (Head extends { readonly name: infer SName extends string }
            ? { [K in SName]: StructCodec<StructInputFromSchema<Head>, StructOutputFromSchema<Head>> }
            : {}) &
            InternalStructsToCodecMap<Tail>
        : Record<string, StructCodec>;

export type StructsToCodecMap<TStructs> = Prettify<InternalStructsToCodecMap<TStructs>>;

type ProcessReturn<Ret, TStructs> = Ret extends { readonly struct: infer SName extends string }
  ? string extends SName
    ? ProcessBaseParam<Ret, ReturnTypeMap>
    : [FindStruct<TStructs, SName>] extends [never]
      ? IsKnownStructTuple<TStructs> extends true
        ? ProcessBaseParam<Ret, ReturnTypeMap>
        : StructOutputRecord
      : StructOutputFromSchema<FindStruct<TStructs, SName>>
  : ProcessBaseParam<Ret, ReturnTypeMap>;

type MapReturns<Returns, TStructs> = Returns extends readonly [infer Head, ...infer Tail]
  ? [ProcessReturn<Head, TStructs>, ...MapReturns<Tail, TStructs>]
  : Returns extends readonly []
    ? []
    : any[];

type ReturnsToType<Returns, TStructs> = unknown extends Returns
  ? any
  : [Returns] extends [readonly []]
    ? void
    : [Returns] extends [readonly [infer Single]]
      ? ProcessReturn<Single, TStructs>
      : [Returns] extends [readonly [infer First, infer Second, ...infer Rest]]
        ? [ProcessReturn<First, TStructs>, ProcessReturn<Second, TStructs>, ...MapReturns<Rest, TStructs>]
        : any;

type ProcessPureFunction<Fn, TStructs> = Fn extends {
  readonly name: infer FnName extends string;
  readonly inputs: readonly any[];
  readonly returns: readonly any[];
}
  ? {
      [K in FnName]: (
        ...functionParameters: ParamsToTuple<Fn['inputs'], TStructs, PureInputTypeMap>
      ) => ReturnsToType<Fn['returns'], TStructs>;
    }
  : {};

type InternalPureFunctionsToEvalMap<TPureFunctions, TStructs> = unknown extends TPureFunctions
  ? GenericFunctionMap<any>
  : [TPureFunctions] extends [undefined]
    ? {}
    : [TPureFunctions] extends [readonly []]
      ? {}
      : [TPureFunctions] extends [readonly [infer Head, ...infer Tail]]
        ? ProcessPureFunction<Head, TStructs> & InternalPureFunctionsToEvalMap<Tail, TStructs>
        : GenericFunctionMap<any>;

export type PureFunctionsToEvalMap<TPureFunctions, TStructs = readonly []> = Prettify<
  InternalPureFunctionsToEvalMap<TPureFunctions, TStructs>
>;
