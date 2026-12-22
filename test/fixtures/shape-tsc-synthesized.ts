// The shape the typed Rust target builds for TypeScript, the profile's `shape` row and the published typed-AST figures measure
// (test/bench-rust-profile, test/bench-rust-oxc), and test/shape-typed-tsc.ts holds against tsc: the whole tsc shape. What
// no typed AST exists for is in test/shape-typed-tsc-record.json. (A file of its own because the profile reads it from both of
// the versions it compares.)
export { tscExprShape as default } from './shape-v2-tsc-expr.ts';
