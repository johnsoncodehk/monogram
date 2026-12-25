# Everything a grammar gives you

| Output | How | Status |
|---|---|---|
| Interpreter parser (CST) | `createParser(grammar)` of `monogram/interpreter` ([use it](PARSER.md)) | The reference. Every other parser is gated against it. Every grammar here. |
| Portable parsers: TypeScript, Go, Rust | `node src/cli.ts <grammar.ts> --parser <file>`, or `emitParser(grammar, tsTarget \| goTarget \| rustTarget)` | Checked against the interpreter (accept/reject, and the rule tree when both accept) on every CI run, the gates `portable-targets/*`: per grammar the parity corpus (generated inputs, their one-token mutants and the hand-written lists: about 11,300 inputs for TypeScript and JavaScript), a seeded mutation corpus, and (`portable-targets/wide`) every file of two external corpora: the tsc conformance corpus (5,695 files, TypeScript and JavaScript grammars) and test262 (24,677 tests, JavaScript grammar). Known disagreements are listed in [test/portable-wide-record.txt](../test/portable-wide-record.txt): none today (the 514 found when the check was added, two engine mechanisms and two lexer differences, are fixed). Token-stream, newline, markup (HTML) and indent (YAML) grammars, and grammars with element regions: TSX, JSX and code-children dialects. Refused, never mis-lexed: the region features the portable lexers do not carry yet ([TARGETS](TARGETS.md#what-each-target-accepts)). |
| Incremental `Doc` | TS `createDoc`, Go `NewDoc`, Rust `Doc` | Every edited re-parse equals a fresh parse, gated. |
| Total parsing with diagnostics | `emitParser(grammar, target, { recovery: true })`: TS `parseTotal` / `createTotalDoc`, and the Go / Rust equivalents: a tree plus diagnostics for every text, also after an edit | Every grammar here ([TARGETS](TARGETS.md)). |
| Checks (JavaScript's early errors) | `emitParser(grammar, target, { checks })`: one more function, `check`, over the finished tree | JavaScript ([`javascript.checks.ts`](../javascript.checks.ts)); TypeScript, Go and Rust, each checked against the reference evaluator on every test262 test. The regular expressions' check is not emitted yet ([TARGETS](TARGETS.md#checks)). |
| TextMate grammar + VS Code language configuration | `node src/cli.ts` | Every grammar here; compared with the official grammars in [the results](RESULTS.md#conformance). |
| tree-sitter grammar + highlight queries | `node src/cli.ts` | Builds to wasm in CI; TypeScript query accuracy gated. |
| Monarch tokenizer (Monaco) | `node src/cli.ts` | Functional, bounded by JavaScript regex limits. |
| Shape-mapped AST | `emitParser(grammar, tsTarget \| rustTarget, { shape })`, the shape written with `defineShape` (`monogram/shape`) | TypeScript and Rust; Go cannot emit a shape-building parser yet, nor any target for an indent grammar. Rust builds typed data for a shape with no inherited attribute yet. Checked against the shape's reference evaluator; what the TypeScript board does not reach yet (class and function declarations, imports, templates) is in [SHAPE](SHAPE.md#gates). |

Every incremental document takes edits the same way, and total parsing gives a tree for any text:
[examples for the three targets](TARGETS.md#documents-and-total-parsing-from-outside).

**Text that does not parse:** every parse entry gives one error with an `offset` and a `message`, in each
language's own way: TypeScript `parse(src)` throws a `SyntaxError`, Go `ParseWith(src, b)` returns an
`error` (`*SyntaxError`), Rust `parse_with(src, &mut b)` returns `Result<_, SyntaxError>`. No text
makes them panic; one of more than 33,554,432 tokens or 2 GiB is such an error in Go and Rust. Until 2026-12-23 a rejected text gave `null` / `false` / `None` with no place, and in Go and
Rust a character the lexer does not know stopped the program ([docs/TARGETS.md](TARGETS.md#errors-and-tokens)).
(An edit whose range is not inside the text is a mistake of the caller, not a text: it throws in TypeScript and panics in
Go and Rust, before the document changes.)

**Nesting limit and stack:** every target rejects input nested deeper than 145 levels
(`unexpected nesting: deeper than 145 levels`, the same verdict and position in TS, Go and Rust)
instead of overflowing the native stack. A Rust parser needs 2 MB of stack in an optimised build
and up to 8 MB in a debug build for input near the limit. A test of `cargo test` has 2 MB, so there a deeply
nested text can still abort the process. Put the parser in a package of its own and let Cargo optimise that
package in debug builds too; the parser is also faster then. It compiles more slowly (the typed TypeScript parser in 57 seconds and not in 13), but only when the parser
itself has changed, not your own code:

```toml
[profile.dev.package.my-parser]   # the name of the parser's package
opt-level = 1
```

More on this, and what to do when the parser is a file of your own package: [docs/TARGETS.md](TARGETS.md#errors-and-tokens).

The CST holds every token, punctuation and keywords included, which is what highlighting and
lossless source reconstruction need. Per-target API, error mechanisms and the builder-reuse
cost model: [docs/TARGETS.md](TARGETS.md).
