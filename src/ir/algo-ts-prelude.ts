// The vocabulary of algo-TS sources (`src/ir/*.algo.ts`, read by src/algo-ts.ts), declared for `tsc`:
// a source imports from here what it uses, and `tsc --noEmit` checks it as TypeScript. Nothing here
// runs: a source is never executed, only read at `npm run gen`.
//
// What the check covers: names (every function a source calls is declared or defined), arity,
// argument and return types where algo-ir tells them apart (a number kind against `bool`; a tuple
// return destructured into the right count), and the scoping of locals. What it does not: the
// number kinds (`int`, `idx`, ... are one TypeScript `number`; algo-ir converts between them where
// a target needs it, algo-ir.ts Num), and anything the algo-ir printer checks at emit (it names the
// source line, algo-ir.ts AUTHORED_AT).

// algo-ir's types (algo-ir.ts Ty) as a source spells them.
export type int = number;
export type bool = boolean;
export type idx = number;
export type lid = number;
export type str = string;
// A token (algo-ir.ts TokInt: its int fields) and the token list.
export type tok = { readonly off: int; readonly end: int; readonly kid: int; readonly lid: lid; readonly fl: int };
export type toks = readonly tok[];
// A list of ints a method keeps in the engine (an engine field only), and a constant int table (`declare const T: table`).
export type ints = int[];
export type table = readonly int[];

// An engine field (algo-ir.ts EngineField): `declare let name: ty;` at the top level of a source;
// a method reads it by its name and assigns it (`name = e`).

// ── Generation-time constructs (resolved when the generated module is instantiated) ──
// A source declares its generation-time inputs as `declare const $: { … }` (a `bool` member is a
// flag `if ($.flag)` tests; an `int` member a constant; a `readonly int[]` member a list).

// `let x: T = $when($.flag, init)`: a local that exists only where `$.flag` holds; every use of it
// is inside an `if ($.flag)`.
export declare function $when<T>(flag: bool, init: T): T;
// Whether x equals one of a generation-time list: `x === a || x === b || …` (false for none).
export declare function $anyEq(x: int, list: readonly int[]): bool;
