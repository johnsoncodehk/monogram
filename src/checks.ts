// The public entry for writing CHECKS: a grammar's static semantics (early errors) as plain data over
// its names, evaluated over a parsed tree (src/shape/checks.ts). The terms are a shape's
// (src/shape.ts: `syn`, `inh`, `match`, `fold`, ...).
export { type TooDeepError } from './interpreter/interpreter.ts';
export { checkTree, defineChecks, type Checks, type Diagnostic } from './shape/checks.ts';
export { count, less, name, own, repeated, trailing, union, unionOf, within, without, type Check, type ChecksSpec, type EmbeddedCheck, type OwnEq } from './shape/shape2-schema.ts';
