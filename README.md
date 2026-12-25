# Monogram

Monogram takes one grammar file, written in TypeScript with a small combinator API, and
derives from it a parser that is checked against the language's reference parser, the
syntax highlighters (TextMate, tree-sitter, Monarch), and self-contained parsers in
TypeScript, Go and Rust.

> *mono + grammar: one grammar definition, many derived artifacts.*

The aim: write one grammar, get a proven parser in each target language in the same class as
the best hand-written parser for that language, plus highlighters. What is demonstrated today
is the TypeScript / JavaScript family: there the Rust target takes less time than oxc, a leading
hand-written parser, on every TypeScript file timed so far: 21% to 45% less when it builds a CST, and 12% to
43% less when it builds an AST as oxc does. On React code (TSX) it takes 19% to 33% less with the CST and
8% to 23% less with the AST; on test code that is nearly all JSX elements the AST takes between 10% less and
5% more. That is parsing alone: when both also report JavaScript's early errors, most of the lead is gone, and
on ordinary files with kept buffers it takes between 6% less time than oxc and the same ([Speed](#speed)). The other
targets and languages have not been compared with a hand-written parser yet.

A hand-written highlighter guesses at structure with regexes: in `typeof x < y` it must guess
whether `<` opens a type-argument list or compares. A parser does not guess. Monogram runs the
grammar as a parser first, measures it against the language's own parser, and only then
derives the highlighters from the same definition. Today that solves the ambiguous cases the
official TextMate grammars miss. On ordinary code fewer tokens
are wrong than with them, by a lenient count, and in each of ten themes fewer that only one of the two draws wrong ([Conformance](#conformance)).

Grammars in this repository, all on one engine that knows no language:

| Grammar | File | Checked against |
|---|---|---|
| TypeScript | [`typescript.ts`](typescript.ts) | `tsc`'s parser and AST |
| JavaScript | [`javascript.ts`](javascript.ts) (TypeScript builds on it) | the ECMAScript productions; `tsc`'s JS-mode parser as a measure |
| JSX / TSX | [`javascriptreact.ts`](javascriptreact.ts), [`typescriptreact.ts`](typescriptreact.ts) | `tsc` |
| HTML | [`html.ts`](html.ts) | [`parse5`](https://github.com/inikulin/parse5), tree for tree |
| XML 1.0 | [`xml.ts`](xml.ts) (no tree-sitter output) | [expat](https://libexpat.github.io/), and the [W3C conformance suite](https://www.w3.org/XML/Test/) |
| Git config (`.gitconfig`, `.gitmodules`) | [`gitconfig.ts`](gitconfig.ts) | [git](https://git-scm.com/docs/git-config#_configuration_file) itself (`git config --file`), entry by entry |
| YAML | [`yaml.ts`](yaml.ts) (indentation-sensitive) | the [`yaml`](https://github.com/eemeli/yaml) parser over [yaml-test-suite](https://github.com/yaml/yaml-test-suite); highlighter against [RedCMD/YAML-Syntax-Highlighter](https://github.com/RedCMD/YAML-Syntax-Highlighter) |

## Used by

Projects shipping Monogram-derived grammars:

- [**vuejs/language-tools**](https://github.com/vuejs/language-tools) — the Vue TextMate grammars + VS Code language configuration ([vuejs/language-tools#6085](https://github.com/vuejs/language-tools/pull/6085)).

Using Monogram in your project? Open a PR to add it here.

## Highlighting with the TextMate grammars

You get a TextMate grammar and a VS Code language configuration for TypeScript, JavaScript,
JSX, TSX, HTML and YAML, and the same for a grammar file of your own. **None of them is
recommended for daily use yet**; how each compares with the official grammar is in the table
under [Conformance](#conformance).

Generating needs Node 24+ and a clone of this repository (no `npm install`).

### In VS Code, in place of the built-in grammar

```bash
git clone https://github.com/johnsoncodehk/monogram && cd monogram
node src/cli.ts typescript.ts typescriptreact.ts javascript.ts javascriptreact.ts html.ts xml.ts yaml.ts gitconfig.ts \
  --vscode ~/.vscode/extensions/monogram-syntax
```

Restart VS Code. Name only the grammar files you want to replace; the folder's name is the
extension's name. On Windows the extensions folder is `%USERPROFILE%\.vscode\extensions`. If
the extension does not show up in the Extensions view, package it and install the package
instead:

```bash
node src/cli.ts typescript.ts --vscode /tmp/monogram-syntax     # any folder of its own
cd /tmp/monogram-syntax && npx @vscode/vsce package             # asks about the missing LICENSE and repository
code --install-extension monogram-syntax-0.0.1.vsix
```

*Developer: Inspect Editor Tokens and Scopes* shows which grammar colours a file. To go back,
uninstall the extension or delete its folder.

The folder's files are checked on every CI run; loading it in a real VS Code has not been
tested. What to expect:

- A built-in language is replaced by **scope name** (`source.ts`, `source.tsx`, `source.js`,
  `source.js.jsx`, `text.html.basic`, `text.xml`, `source.yaml`): VS Code uses an installed extension's
  grammar over its own for the same scope. So it also applies wherever that scope is embedded
  (code fences in Markdown, `<script>` in HTML), and replacing `source.yaml` affects every
  language that uses it.
- `gitconfig.ts` replaces no scope: VS Code opens git's files as *Properties*, with its ini grammar.
  The extension adds a language *Git Config* for `.gitconfig`, `.gitmodules` and `.git/config`; if a file
  still opens as Properties, choose *Git Config* once in the language picker.
- With semantic highlighting on, a language service paints over the grammar. Set
  `"editor.semanticHighlighting.enabled": false` to see the grammar alone.
- The extension also brings a language configuration (comments, brackets, words, indentation,
  Enter rules), generated from the grammar. It replaces VS Code's own key by key; what it does not
  name (YAML's indentation rules, for one) stays VS Code's. To keep all of VS Code's, delete
  `contributes.languages` from the folder's `package.json`.

### With Shiki or any vscode-textmate host

```bash
npm install github:johnsoncodehk/monogram
```

The installed package gives you the grammar files: `monogram/grammars/<name>.tmLanguage.json` and the language
configurations. Its code (the combinators, the generators, the parsers, `defineShape`) is TypeScript: bundlers, bun and tsx run
it from the installed package, Node alone does not (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`). With Node, depend on a clone
of this repository ([how](docs/PARSER.md#getting-it)).

The grammars are `monogram/grammars/<name>.tmLanguage.json` (or copy the files of the same
name from the root of this repository). With [Shiki](https://shiki.style):

```js
import { createHighlighter } from 'shiki';
import typescript from 'monogram/grammars/typescript.tmLanguage.json' with { type: 'json' };

const highlighter = await createHighlighter({ themes: ['dark-plus'], langs: [typescript] });
const html = highlighter.codeToHtml('const x: Array<number> = []', { lang: 'typescript', theme: 'dark-plus' });
```

With `vscode-textmate`:

```js
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import textmate from 'vscode-textmate';
import oniguruma from 'vscode-oniguruma';
import typescript from 'monogram/grammars/typescript.tmLanguage.json' with { type: 'json' };

const require = createRequire(import.meta.url);
await oniguruma.loadWASM(readFileSync(require.resolve('vscode-oniguruma/release/onig.wasm')));
const registry = new textmate.Registry({
  onigLib: Promise.resolve({
    createOnigScanner: (patterns) => new oniguruma.OnigScanner(patterns),
    createOnigString: (text) => new oniguruma.OnigString(text),
  }),
  loadGrammar: async (scopeName) => (scopeName === 'source.ts' ? typescript : null),
});
const grammar = await registry.loadGrammar('source.ts');
const { tokens } = grammar.tokenizeLine('const x: Array<number> = []', textmate.INITIAL);
```

The HTML grammar includes `source.js` and `source.css`: give the host grammars for both
(in Shiki, `langs: ['javascript', 'css', html]`). Shiki's default Oniguruma engine is what has
been tried here; its JavaScript regex engine only on a one-line smoke input.

### From your own grammar file

Declare the file extensions VS Code should use for it, in `defineGrammar`:

```ts
  manifest: { extensions: ['.mini'] },
```

```bash
node src/cli.ts mini.ts --vscode ~/.vscode/extensions/mini-syntax   # a VS Code extension
node src/cli.ts mini.ts                                             # or only the files, next to mini.ts
```

`mini.ts` is the grammar of [Quick start](#quick-start). The grammar file stands in a clone and imports the
combinators from it (`./src/api.ts`). `--publisher <id>` sets
the manifest's `publisher` (default `local`). Other `manifest` fields VS Code reads:
[`ContributesManifest`](src/grammar/types.ts).

## Quick start

Requires Node 24+, which runs `.ts` directly (no build step).

```bash
npm install
```

A complete grammar, saved as `mini.ts` at the repository root:

```ts
import {
  token, rule, defineGrammar, left, op, sep,
  seq, oneOf, range, plus, star, optPattern,
} from './src/api.ts';

const digit = range('0', '9');
const Ident = token(seq(
  oneOf(range('a', 'z'), range('A', 'Z'), '_', '$'),
  star(oneOf(range('a', 'z'), range('A', 'Z'), digit, '_', '$')),
), { identifier: true });
const Number = token(seq(plus(digit), optPattern(seq('.', plus(digit)))));
const Space = token(plus(oneOf(' ', '\t', '\n')), { skip: true });

const Expr = rule($ => [
  Ident,
  Number,
  [$, op, $],                    // binary operators, precedence below
  [$, '(', sep(Expr, ','), ')'], // call: f(a, b)
  [$, '.', Ident],               // member: obj.name
]);

export default defineGrammar({
  name: 'mini',
  tokens: { Ident, Number, Space },
  prec: [left('+', '-'), left('*', '/')],
  rules: { Expr },
  entry: Expr,
});
```

The highlighters and editor files:

```bash
node src/cli.ts mini.ts
# → mini.tmLanguage.json, mini.language-configuration.json, mini.monarch.json,
#   tree-sitter/mini/{grammar.js, queries/highlights.scm, src/scanner.c, package.json},
#   mini.cst-match.ts
```

`mini.cst-match.ts` has one destructurer per rule: `matchExpr(node, src)` takes a CST node (the
TS target's `parse` output, or the interpreter's CST) and returns which alternative of `Expr` the
node matched (`arm`) with its children bound to named fields. It imports nothing.

A parser for your program, one file without imports (Go and Rust by the ending, `.go` or `.rs`):

```bash
node src/cli.ts mini.ts --parser mini-parser.ts                # `parse` throws at the first error
node src/cli.ts mini.ts --parser mini-parser.ts --recovery     # and `parseTotal` gives a tree and a list of errors for any text
```

The same from a script (`npm run gen` regenerates the committed artifacts of every grammar the same way):

```ts
import { writeFileSync } from 'node:fs';
import { createParser } from './src/interpreter.ts';
import { emitParser, tsTarget, goTarget, rustTarget } from './src/emit.ts';
import grammar from './mini.ts';

const { parse } = createParser(grammar);        // the interpreter: the reference parser
const cst = parse('f(a, b.c) + 1 * 2');          // a CST; throws on a syntax error (its `offset`, its `message`)

writeFileSync('parser.ts', emitParser(grammar, tsTarget));    // one self-contained file each,
writeFileSync('parser.go', emitParser(grammar, goTarget));    // with its own lexer, no imports
writeFileSync('parser.rs', emitParser(grammar, rustTarget));  // of monogram
```

To use them in a program of your own, whose language this is: [docs/PARSER.md](docs/PARSER.md) (which of the two, how to depend on
Monogram, types, an error with its line and column, and what to change when you come from an older commit).

## What you get

| Output | How | Status |
|---|---|---|
| Interpreter parser (CST) | `createParser(grammar)` of `monogram/interpreter` ([use it](docs/PARSER.md)) | The reference. Every other parser is gated against it. All six grammars. |
| Portable parsers: TypeScript, Go, Rust | `node src/cli.ts <grammar.ts> --parser <file>`, or `emitParser(grammar, tsTarget \| goTarget \| rustTarget)` | Checked against the interpreter (accept/reject, and the rule tree when both accept) on every CI run, the gates `portable-targets/*`: per grammar the parity corpus (generated inputs, their one-token mutants and the hand-written lists: about 11,300 inputs for TypeScript and JavaScript), a seeded mutation corpus, and (`portable-targets/wide`) every file of two external corpora: the tsc conformance corpus (5,695 files, TypeScript and JavaScript grammars) and test262 (24,677 tests, JavaScript grammar). Known disagreements are listed in [test/portable-wide-record.txt](test/portable-wide-record.txt): none today (the 514 found when the check was added, two engine mechanisms and two lexer differences, are fixed). Token-stream, newline, markup (HTML) and indent (YAML) grammars, and grammars with element regions: TSX, JSX and code-children dialects. Refused, never mis-lexed: the region features the portable lexers do not carry yet ([TARGETS](docs/TARGETS.md#what-each-target-accepts)). |
| Incremental `Doc` | TS `createDoc`, Go `NewDoc`, Rust `Doc` | Every edited re-parse equals a fresh parse, gated. |
| Total parsing with diagnostics | `emitParser(grammar, target, { recovery: true })`: TS `parseTotal` / `createTotalDoc`, and the Go / Rust equivalents: a tree plus diagnostics for every text, also after an edit | All six grammars ([TARGETS](docs/TARGETS.md)). |
| Checks (JavaScript's early errors) | `emitParser(grammar, target, { checks })`: one more function, `check`, over the finished tree | JavaScript ([`javascript.checks.ts`](javascript.checks.ts)); TypeScript, Go and Rust, each checked against the reference evaluator on every test262 test. The regular expressions' check is not emitted yet ([TARGETS](docs/TARGETS.md#checks)). |
| TextMate grammar + VS Code language configuration | `node src/cli.ts` | All six grammars; compared with the official grammars below. |
| tree-sitter grammar + highlight queries | `node src/cli.ts` | Builds to wasm in CI; TypeScript query accuracy gated. |
| Monarch tokenizer (Monaco) | `node src/cli.ts` | Functional, bounded by JavaScript regex limits. |
| Shape-mapped AST | `emitParser(grammar, tsTarget \| rustTarget, { shape })`, the shape written with `defineShape` (`monogram/shape`) | TypeScript and Rust; Go cannot emit a shape-building parser yet, nor any target for an indent grammar. Rust builds typed data for a shape with no inherited attribute yet. Checked against the shape's reference evaluator; what the TypeScript board does not reach yet (class and function declarations, imports, templates) is in [SHAPE](docs/SHAPE.md#gates). |

Every incremental document takes edits the same way, and total parsing gives a tree for any text:
[examples for the three targets](docs/TARGETS.md#documents-and-total-parsing-from-outside).

**Text that does not parse:** every parse entry gives one error with an `offset` and a `message`, in each
language's own way: TypeScript `parse(src)` throws a `SyntaxError`, Go `ParseWith(src, b)` returns an
`error` (`*SyntaxError`), Rust `parse_with(src, &mut b)` returns `Result<_, SyntaxError>`. No text
makes them panic; one of more than 33,554,432 tokens or 2 GiB is such an error in Go and Rust. Until 2026-12-23 a rejected text gave `null` / `false` / `None` with no place, and in Go and
Rust a character the lexer does not know stopped the program ([docs/TARGETS.md](docs/TARGETS.md#errors-and-tokens)).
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

More on this, and what to do when the parser is a file of your own package: [docs/TARGETS.md](docs/TARGETS.md#errors-and-tokens).

The CST holds every token, punctuation and keywords included, which is what highlighting and
lossless source reconstruction need. Per-target API, error mechanisms and the builder-reuse
cost model: [docs/TARGETS.md](docs/TARGETS.md).

## Evidence

### Conformance

- **TypeScript**: the CST lowered to `tsc`'s AST equals it node by node (kind, start, end)
  on the gate's battery (`conformance/ts-ast-structure`, [`test/ts-ast-verify.ts`](test/ts-ast-verify.ts)).
- **JavaScript**: against `tsc`'s JS-mode parser on every single-file case of the pinned
  TypeScript conformance corpus, 4428 of 4462 files agree (measured on `c16935d`; the gate and its
  record were retired: test262 is JavaScript's oracle, below).
- **JavaScript against test262**: JavaScript is checked against test262, the language's conformance
  suite (24,677 syntax tests, gate `conformance/test262`, [docs/TEST262.md](docs/TEST262.md)).
  Parser and checks together get 24,675 of them right (99.99%): all 20,200 valid tests are accepted and
  4,475 of the 4,477 invalid ones rejected, by the grammar or by the early errors
  [`javascript.checks.ts`](javascript.checks.ts) checks on the parsed tree (strict mode, invalid assignment targets,
  names declared twice or not at all, labels, the patterns and flags of regular expressions). The parser alone gets 22,399
  right (90.8%). The 2 invalid tests it accepts put a line break between `let` and `await` or `yield` in an async function or a
  generator: it reads two statements there. Reporting them would slow the checks by 7 to 11%. The emitted
  TypeScript, Go and Rust parsers have the checks with the option `checks`, all but the one of
  regular expressions, and get 24,505 right (99.3%) ([TARGETS](docs/TARGETS.md#checks)).
  The TypeScript grammar parses 20,190 of the valid tests; the 10 it rejects,
  tsc rejects too.
- **Where Monogram departs from `tsc` on purpose**, following the ECMAScript productions:
  [docs/CORRECTNESS.md](docs/CORRECTNESS.md).

The parser column for TypeScript, JavaScript, JSX and TSX is alignment with `tsc`'s parser, not conformance (JavaScript's conformance is test262: [docs/TEST262.md](docs/TEST262.md)).

Against each official parser over pinned corpora, and against the TextMate grammars VS Code ships on
about 8,500 pinned files of real code. In the two highlighter columns **lower is better**: how many
tokens a theme draws wrong, and how many times a region of the grammar (a type, a string, a method's
head) was still open after the code it stands for had ended, so that it could colour the code after it. By this count the generated
grammar draws fewer tokens wrong than VS Code's own for TypeScript, TSX, JavaScript and JSX, and for HTML and YAML about as many. The count is lenient: it takes a token as wrong
when it is wrong in Dark+ or Light+, or in at least four of ten themes. Compared theme by theme, it also has fewer in these four that only one of the two draws wrong ([below](#one-theme-at-a-time)).
HTML and YAML have a second row: files of other projects, chosen before anything was counted on them. The grammars have since been corrected on both sets, so a third
sample of 520 files of 23 more projects was counted once, on 2026-12-23: HTML 1 token wrong of 151,379 (VS Code's 9), YAML 0 of 91,956 (VS Code's 0)
(generated by the `readme-bench` workflow; how the columns are counted and what is wrong:
[docs/HIGHLIGHTER-EVIDENCE.md](docs/HIGHLIGHTER-EVIDENCE.md#reading-the-coverage-table)):

<!-- coverage:start -->
| Grammar | Parser: agree · covered | Tokens drawn wrong: Monogram vs official | Regions that did not end: Monogram vs official |
|---|---|---|---|
| TypeScript | 99.1% · 76.4% | 0.00% vs 0.08% | 0 vs 55, looked for at 283,683 places |
| JavaScript | 93.6% · 64.2% | 0.00% vs 0.03% | 0 vs 6, looked for at 101,135 places |
| JSX | 100.0% · 52.5% | 0.01% vs 0.07% | 0 vs 0, looked for at 14,657 places |
| TSX | 98.3% · 65.7% | 0.00% vs 0.23% | 10 vs 25, looked for at 94,755 places |
| HTML | 95.3% · 49.3% | 0.00% vs 0.00% | not counted |
| HTML, second set of projects |  | 0.00% vs 0.00% | not counted |
| YAML | 100.0% · 73.9% | 0.00% vs 0.00% | not counted |
| YAML, second set of projects |  | 0.00% vs 0.00% | not counted |
<!-- coverage:end -->

*agree* means that both parsers accept and reject the same texts; only for HTML does it mean the same tree. For YAML the trees are
compared apart: of the 406 texts of yaml-test-suite both parsers accept the same 312, and 305 of these hold the same value. On three the
`yaml` package differs from the suite and Monogram does not; on four Monogram is wrong
([docs/CORRECTNESS.md](docs/CORRECTNESS.md#known-gaps-yaml), checked by `test/yaml-values.ts`).

The files of that table are the ones the grammars were first improved on, so they do not show how the grammars do on other code. For
that a third and a fourth sample were taken, each of 37 projects that are in none of the sets before it, chosen by name before anything was counted on them.
Their columns hold the first count of each, on 2026-12-23. Tokens drawn wrong, counted by `test/style-grade.ts` (`--fourth`, `--third`, and `--unseen` for the second set):

| Grammar | Fourth sample, code nobody had looked at: Monogram vs official | Third sample, first count: Monogram vs official | First set, today: Monogram vs official | Second set, at `2663b79b`: Monogram vs official |
|---|---|---|---|---|
| TypeScript | 23 (0.007%) vs 1,027 (0.307%) of 334,890 | 407 (0.089%) vs 2,132 (0.467%) of 456,724 | 37 vs 2,814 of 3,409,725 | 1,133 vs 7,746 of 2,947,361 |
| TSX | 4 (0.001%) vs 887 (0.278%) of 319,173 | 6 (0.003%) vs 438 (0.191%) of 229,820 | 3 vs 2,390 of 1,037,493 | 140 vs 2,945 of 1,330,178 |
| JavaScript | 11 (0.003%) vs 140 (0.042%) of 337,034 | 14 (0.003%) vs 133 (0.025%) of 539,979 | 15 vs 331 of 1,087,340 | 516 vs 1,050 of 1,421,427 |
| JSX | 4 (0.011%) vs 50 (0.144%) of 34,799 | 0 vs 26 (0.042%) of 62,261 | 19 vs 97 of 145,496 | 5 vs 321 of 335,206 |

The fourth sample was counted with the grammars as they were after everything found in the other three had been worked on. Of its 23 in TypeScript 13 were one thing, a comment between a tag
and its template (``gql /* GraphQL */ `…` ``), corrected since: 4 are left, one of them new.

In the third sample's first count the share for TypeScript was about twenty times that of the first set. Of the 407, 210 were in `using a = b` and `await using a = b`, where the grammar drew the name
like a variable's and `await` like that of `await f()`; 117 more are in one file of type tests. The 210 are corrected since, and 156 are left. The column keeps the first count:
once its errors are worked on, a sample no longer shows how the grammars do on code nobody had looked at.

**Until 2026-12-23 these figures were too good.** The count took the name in `using a = b` for a variable, though it cannot be assigned again,
and the `await` of `await using` for control flow, though VS Code draws it like `const`. Both faults counted for Monogram and against VS Code's grammar.
With the same grammars, counted again: third sample, TypeScript 267 -> 405 (VS Code's 2,279 -> 2,141); second set, TypeScript 875 -> 1,029 (8,024 -> 7,870); first set, TSX 44 -> 48 (2,416 -> 2,412).
The other rows did not change.
Later that day two more places were corrected, `require` in `import a = require('b')` and `this` in `typeof this.a`. VS Code's grammar was right in 43 tokens that had counted against it,
and the table got its new figures (2,141 -> 2,135, 2,915 -> 2,894, 7,870 -> 7,854).

**Until 2026-12-24 they were too good once more**, for TypeScript and TSX. The count took `f` in `f!(x)` for a variable, though it is called: `!` changes the type and nothing else.
VS Code's grammar draws it like the `f` of `f(x)`, and ours does too since later that day. With the same grammars, counted again, ours has 222 more wrong tokens over the four sets and VS Code's 226 fewer.
Every column of the table above is counted so, the first counts too
([all of them, before and after](docs/HIGHLIGHTER-EVIDENCE.md#called-through-a-mark)).

The second set comes from 47 other projects. Its column is the count at commit `2663b79b`, before any error found there was worked on, and is not updated.

The second set today: 172 wrong in TypeScript, 19 in TSX, 406 in JavaScript and none in JSX.

Of the 516 in JavaScript 341 are in prettier's own tests of Flow, a type syntax the JavaScript grammar does not have.

<a id="one-theme-at-a-time"></a>
**One theme at a time.** The figures above pass over a token that is wrong in one to three themes other than VS Code's default ones: until 2026-12-24 `new` had the colour of an operator in One Dark Pro, and no table said so.
`test/style-kinds.ts` counts a token when at least one of the ten themes shows it wrong: it lacks the colour that the theme has for it and that the other grammar reaches, or the same thing has two colours by
the way it is written. All four sets, Monogram before and after 2026-12-24, and VS Code's grammars.
The table compares the two grammars; it is not a count of all faults:

| Language | Tokens | Wrong only here, or in two colours: Monogram before | Monogram now | VS Code's grammar |
|---|---:|---:|---:|---:|
| TypeScript | 7,148,700 | 291,199 (4.07%) | 3,037 (0.04%) | 30,302 (0.42%) |
| TSX | 2,916,664 | 86,201 (2.96%) | 953 (0.03%) | 9,818 (0.34%) |
| JavaScript | 3,385,780 | 108,151 (3.19%) | 1,293 (0.04%) | 6,110 (0.18%) |
| JSX | 577,762 | 17,813 (3.08%) | 380 (0.07%) | 2,129 (0.37%) |
| All four | 14,028,906 | 503,364 (3.59%) | 5,663 (0.04%) | 48,359 (0.34%) |

So the generated grammars had about ten times as many of these as VS Code's, and now have fewer in each of the four languages. Two thirds of the tokens gone were the keys of objects (`a` in `{ a: 1 }`):
they had a variable's name beside their own, and with it another colour in Solarized Dark, and in JavaScript in Night Owl. Then came words with a scope that themes do not know (`new`, `typeof`, `extends`, `undefined`, `++`), then the `[]` behind a type, which had the colour of an operator, and the `.` and `...` in one, which had no scope. The last were the `*` of
a generator, which was drawn as a multiplication, and the `a` of `import * as a`, drawn as a type. The largest group left is a name whose `.` stands on the next line (`promise⏎  .then()`),
about 2,200 tokens in One Dark Pro: a TextMate grammar cannot see the next line, and VS Code's draws them the same. In Dark+ alone,
VS Code's default theme, TypeScript has 1,130 (VS Code's grammar 9,461), TSX 405 (2,291), JavaScript 312 (1,270) and JSX 31 (174). The files are the ones the grammars were improved on, all four sets by now.

The table leaves out what both grammars draw wrong: 6,247 tokens in at least one theme, 127 in Dark+. Most are the `!` of `a!` (5,696): both grammars draw it like a negation, which two themes show, One Dark Pro and Night Owl.
Tokens that a theme colours by the region around them are not in it either: with them it is 422,333, most of them commas in Night Owl.
63 of the 6,247 are such since 2026-12-24: the `a` of `const a = (` in TypeScript, when the bracket at the line's end holds a value and no parameters. Both grammars take it for a function, which it is in 91% of such lines.
Today's figures above count these 63 as wrong.

The count passes over a token when neither colour is wrong for what it is, though VS Code's own grammar gives another one. The largest such difference is in One Dark Pro the `b` of `a.b.c`,
116,445 tokens. Night Owl colours by the region around a token, and 1,899,433 tokens differ there in all.
[Theme by theme](docs/HIGHLIGHTER-EVIDENCE.md#other-colours).

**While code is being typed** it is not finished, and a grammar that reads line by line may take the lines below for a part of it. An unfinished
piece of code (`const a = <`, `foo(`, `<div className=`, a line cut short) was put into files of all four sets, 176,940 times, and the lines below it,
which nobody touched, were compared with how the same grammar drew them before. HTML and YAML have three sets, 15,708 and 31,680 edits. Counted on 2026-12-24, Monogram vs official:

| Grammar | Edits | More than three lines below change colour | The colours change down to the end of the file |
|---|---|---|---|
| TypeScript | 65,556 | 3.8% vs 22.7% | 1.5% vs 20.0% |
| TSX | 48,168 | 11.0% vs 27.1% | 7.8% vs 23.7% |
| JavaScript | 42,264 | 3.6% vs 19.4% | 2.6% vs 17.0% |
| JSX | 20,952 | 11.7% vs 26.7% | 9.6% vs 23.5% |
| HTML | 15,708 | 22.4% vs 27.1% | 9.7% vs 21.6% |
| YAML | 31,680 | 1.8% vs 11.9% | 1.3% vs 7.3% |

The list of unfinished pieces ([`test/style-typing.ts`](test/style-typing.ts)) is ours, and the generated grammars were improved with it. On the fourth sample alone,
whose code nobody had looked at, the shares are nearly the same: 6.2% vs 23.3%, and 4.3% vs 20.4%.

For XML, on 2,842 files of five public projects both grammars draw nearly every character right: the
generated one 0 wrong of 16.9 million, VS Code's 318, nearly all in `<!DOCTYPE …>`
([docs/HIGHLIGHTER-EVIDENCE.md](docs/HIGHLIGHTER-EVIDENCE.md#xml-on-real-files)).

For git's configuration, 43 public `.gitmodules` files look the same under both grammars. In 19 public
`.gitconfig` files the generated one draws 0 of 99,371 characters wrong and VS Code's ini grammar 8,252,
most of them in aliases with quotes in them
([docs/HIGHLIGHTER-EVIDENCE.md](docs/HIGHLIGHTER-EVIDENCE.md#git-config-on-real-files)).

### Highlighters

On ordinary TypeScript and JavaScript the generated grammars recolour fewer of the lines below than the official ones while code is being typed. They draw fewer tokens wrong, by the
lenient count, and theme by theme fewer that only one of the two draws wrong (the tables under [Conformance](#conformance)). On the bugs filed against each hand-written official grammar, which are rare
cases:

<!-- issues:start -->
<!-- generated by `npm run bench:issues` — do not edit by hand -->
_Each hand-written **official** grammar vs Monogram's **derived** one, on the bugs filed against it: **TypeScript 26/26** (official 11/26) · **TSX 11/11** (official 5/11) · **HTML 20/20** (official 13/20) · **YAML 8/8** (official 8/8) · **XML 10/10** (official 6/10) · **Git config 5/5** (official 0/5). Per-issue detail in `docs/HIGHLIGHTER-EVIDENCE.md`, auto-generated by `npm run bench:issues`._
<!-- issues:end -->

The derived tree-sitter queries score 96.3% token-family accuracy against a `tsc` oracle,
the official tree-sitter grammar 92.5% (gate `gate:tree-sitter`, CI on `3a18a69`). The ledger
per issue, the deliberate differences from the official grammar, and what TextMate provably
cannot express: [docs/HIGHLIGHTER-EVIDENCE.md](docs/HIGHLIGHTER-EVIDENCE.md).

### Speed

Compared with [oxc](https://github.com/oxc-project/oxc), a parser written by hand in Rust: the same TypeScript text, both
parsers in one CI job. Monogram's generated Rust parser can build two things: its default tree, which keeps every token
(a CST), or a typed AST described by a `defineShape` shape, which is the kind of tree oxc builds. The table gives the
**time of monogram divided by the time of oxc: below 1, monogram is faster**. Each cell is the lowest and the highest result
of 3 runs on cloud machines (2026-12-23, `a234e485`, oxc 0.126.0). The percentages at the top of this page are from the first and the last column.

| what monogram builds, from which file | one parse per process | many parses, new buffers each time | many parses, buffers kept |
|:--|--:|--:|--:|
| CST, `checker.ts` | 0.76 to 0.77 | 0.76 to 0.81 | 0.70 to 0.75 |
| CST, all eight timed files | 0.67 to 0.78 | 0.47 to 0.82 | 0.55 to 0.79 |
| typed AST, `checker.ts` | 0.78 to 0.80 | 0.48 to 0.49 | 0.74 to 0.76 |
| typed AST, `parser.ts` | 0.76 to 0.77 | 0.46 | 0.69 to 0.74 |
| typed AST, `typescript.ts` | 0.68 to 0.70 | 0.49 to 0.51 | 0.57 to 0.62 |
| typed AST, `gen-textmate.ts` | 0.86 to 0.87 | 0.58 to 0.60 | 0.82 to 0.88 |
| CST, `real.tsx` (139 files of five React projects) | 0.73 to 0.81 | 0.73 to 0.78 | 0.67 to 0.76 |
| typed AST, `real.tsx` | 0.82 to 0.92 | 0.50 | 0.77 to 0.84 |
| CST, `jsx-corpus.tsx` (nearly all elements) | 0.81 to 0.90 | 0.82 to 0.86 | 0.75 to 0.84 |
| typed AST, `jsx-corpus.tsx` | 0.97 to **1.05** | 0.83 | 0.90 to 0.95 |

- **A command that parses a file and exits** is the first column. Monogram is ahead of oxc there on every timed TypeScript file,
  with the CST and with the typed AST; the typed AST is closest on `gen-textmate.ts` (13% to 14% ahead), which is mostly
  strings and object literals. Monogram stands less well in this column than in the last one because it
  touches more new memory than oxc does. The start of the process itself is not in the figure.
- **The middle column depends on the exact size of the file.** With new buffers for each parse, the system's allocator either keeps the freed
  memory or gives it back and has to fetch it again, and a parse of the second kind takes about 1.5 times as long. An earlier version was cut to 24
  lengths of `checker.ts`: the typed AST was on the bad side at 17 of them. So do not expect the low figures of this column from another file.
  With kept buffers the effect is gone.
- The typed AST covers each of the four TypeScript files whole, every node equal to the TypeScript compiler's. On the compiler's own
  conformance tests it covers all TSX files and all but a few rare forms of TypeScript ([what is missing](docs/SHAPE.md#classes)).
- Instructions, which do not depend on the machine, with kept buffers: for the CST monogram executes 26%, 25%, 40% and 23% fewer than oxc on
  `checker.ts`, `parser.ts`, `typescript.ts` and `gen-textmate.ts`; for the typed AST 21%, 20%, 30% and 6% fewer. With new buffers the counts cannot
  be read as time: the counter charges one instruction for every byte copied when a large list grows, and the processor
  copies many bytes at once.
- Machines, methods and every figure: [docs/MEASUREMENT.md](docs/MEASUREMENT.md#recorded-result-rust-against-oxc).
- **React code.** `real.tsx` is every 13th file of a pinned set of React code (shadcn/ui, excalidraw, react-spectrum, material-ui, next.js), 519 KB.
  Both the CST and the typed AST are ahead of oxc in every run. In instructions, with kept buffers, the CST executes 18% fewer than oxc and
  the typed AST 6% fewer.
- **Dense element code is where monogram has the least room.** `jsx-corpus.tsx` is the JSX conformance code of the TypeScript compiler that both parsers accept, so
  it has far more elements than a usual file. The typed AST is 5% to 10% ahead of oxc with kept buffers; for one parse per process it was ahead on two
  of three machines and 5% behind on the third. In instructions, with kept buffers, the typed AST executes 4% more than oxc and the CST 10% fewer.
- **With the syntax errors reported, monogram is about level with oxc on ordinary files.** The figures above are parsing alone. When both sides also report
  JavaScript's early errors, such as `let a; let a;` (monogram's option `checks`; oxc's parser and its semantic pass), monogram takes 0.94 to 1.00 times
  oxc's time on five JavaScript files of 145 to 243 KB with kept buffers, and 0.84 to 1.06 times for one parse per process: on `web-tree-sitter.js`
  it was behind by 6% on one of two machines. On `typescript.js` (9.1 MB) it is ahead: 0.63 to 0.78. In instructions it is behind on all six
  files, by 15% to 31%. The limits: six files, oxc 0.126.0, a full tree against an AST, and two sets of checks that are not
  the same. oxc's pass also builds the scopes, symbols and references a linter uses later; monogram's keeps nothing
  ([figures](docs/MEASUREMENT.md#with-the-early-errors-reported-2026-12-23-1c27c2bf)).
- Every pull request that touches the parser is measured against its merge base on every
  target: Rust and Go instruction counts (Callgrind), TypeScript and JavaScript block-execution
  counts, allocator calls and page faults. A change that moves one target only is listed as
  such ([docs/MEASUREMENT.md](docs/MEASUREMENT.md)).
- TSX and JSX through the portable parsers, on `d326d65` (AMD EPYC 7763): plain TypeScript
  parsed by the TSX parser costs 1.4% more Rust instructions per parse than by the TypeScript
  parser (Go +1.6% direct, -0.7% builder engine; TS +0.06% blocks); a token of tsc's JSX
  conformance code costs the Rust lexer 203.7 instructions against 142.3 on `checker.ts`
  ([docs/MEASUREMENT.md](docs/MEASUREMENT.md#recorded-result-element-dialects-tsx-and-jsx)).

### Allocations and sizes

- With a kept builder, a Go parse allocates nothing (0 allocations per parse in reuse mode,
  checked by the gate `alloc-work`; the counts for each input are in
  [docs/ALLOCATIONS.md](docs/ALLOCATIONS.md), a report regenerated on master, with the TS target's.
- Emitted parser sizes (`node test/emit-sizes.ts` on `d326d65`, recorded by the profile run
  45129600578):

| grammar | TypeScript | Go | Rust |
|---|--:|--:|--:|
| `typescript.ts` | 279,033 B | 510,353 B | 371,413 B |
| `javascript.ts` | 193,639 B | 331,230 B | 273,387 B |
| `typescriptreact.ts` | 309,794 B | 545,370 B | 408,054 B |
| `javascriptreact.ts` | 206,830 B | 350,928 B | 288,389 B |

## Design

```
grammar (*.ts, src/api.ts)
   │
   ├─ analysis (src/grammar/grammar-analysis.ts) ─▶ interpreter: src/interpreter/interpreter.ts (the reference)
   │
   ├─ IR: parse plan + lexer plans (src/ir/parser-ir.ts, src/ir/lex-family.ts,
   │      src/grammar/lex-match-plan.ts, src/ir/algo-ir.ts)
   │        └─▶ one engine, rendered per target: src/targets/target-ts.ts, target-go.ts, target-rust.ts
   │
   └─ highlighters: src/editor/gen-textmate.ts (TextMate), src/editor/gen-tree-sitter.ts, src/editor/gen-monarch.ts,
                    src/editor/gen-vscode-config.ts (language configuration)
```

The structure is that of compiler infrastructure. A grammar is a **front end**, one per source
language. Analysis and the IR are the **middle**, where optimisations live: done once, every
language and target benefits. A printer is a **back end**, one per target language, and should
only spell IR operations in its language. (The analogy is LLVM's N languages × M targets; its
limit is that these back ends emit source code, so the last optimisation step belongs to each
language's own compiler.)

Today the back ends are still thick: most of each printer's runtime is hand-written per
printer. Making them thin, so that adding a target means writing one renderer, is roadmap
item 1.

**Grammar and AST shape are separate.** The grammar describes syntax and knows no AST. A
consumer supplies a shape (`defineShape`) that maps the CST to its AST ([docs/SHAPE.md](docs/SHAPE.md)).
A shape binds the grammar's stable names, not positions.

**Correctness policy.** JavaScript syntax follows the ECMAScript productions. TypeScript-only
syntax follows what `tsc`'s parser accepts. Static semantics (early errors, valid assignment
targets, checker rules) are a consumer's job, not the parser's ([docs/CORRECTNESS.md](docs/CORRECTNESS.md)).

**The engine knows no language.** Keywords, the identifier token, template delimiters and the
regex-versus-division decision are declared on the grammar's tokens. [`test/agnostic.ts`](test/agnostic.ts)
runs a grammar with none of them; [`html.ts`](html.ts) is markup on the same engine.

## What languages it fits

Monogram's parsing model is **recursive descent with ordered choice**: a rule tries its
alternatives, the longest match wins and declaration order breaks a tie, operators are parsed by
precedence climbing, and a small set of declared mechanisms covers what plain alternatives cannot
say (line-break sensitivity, regex versus division, template holes, element regions, a capped or
re-bound operand). It is the model most hand-written parsers of the last twenty years use
(`tsc`, Go, Rust, Swift, C#, `javac`; CPython's grammar has been a PEG since 3.9), so a language
whose reference parser is written that way, and that can be parsed without knowing what its
names mean, is expected to fit.

**Honest status:** every mechanism so far was added for JavaScript and TypeScript. That the
model carries over to an unrelated language is an expectation, not a measurement; Python is the
second language being written to measure it (how many engine changes it needs, and which of them
are general).

What it handles today, and what it does not:

| | status |
|:--|:--|
| JavaScript, TypeScript, JSX, TSX | shipped; checked against tsc, acorn and test262 ([Conformance](#conformance)) |
| A template dialect with JSX-like elements over a host language | one grammar file ([A dialect with elements](#a-dialect-with-elements)) |
| HTML, XML (markup mode), YAML (indentation) | reference parser and highlighters; the portable TypeScript / Go / Rust parsers have both modes, with total parsing and incremental documents |
| Parameterised productions (module goal, `[Yield]`, `[Await]`, `[Return]`) | not yet: a grammar cannot say "this rule, in this context" |
| Early errors and other static semantics | out of scope for the parser ([docs/CORRECTNESS.md](docs/CORRECTNESS.md)) |

What the model **cannot** express, and a grammar file should not be expected to:

- **Parsing that depends on what a name was declared as.** C's `T * x;` is a declaration or a
  multiplication depending on an earlier `typedef`; C++ is the same problem at scale. This needs
  a symbol table fed back into the parser.
- **A grammar that changes while it is being read.** Operators whose precedence and
  associativity are declared in the source (Haskell, Prolog, Agda), reader macros (Lisp), macro
  systems that introduce syntax, TeX.
- **Input rewritten before or during parsing.** The C preprocessor.
- **Layout rules defined by parse errors.** Haskell's layout rule inserts a closing brace
  "where the parse would otherwise fail". Plain indentation (Python, YAML) is a different,
  finite mechanism and is in reach.
- **Delimiters named by the text itself**, such as a here-document ending at an arbitrary
  earlier identifier (shell, Ruby, Perl): not expressible today; it needs a "remember this
  captured text" mechanism that does not exist.
- **Languages that need every parse.** Ordered choice returns one tree. Where a language is
  truly ambiguous until types are known, there is nothing to choose with.
- **Perl**, whose parsing depends on running the program.

Two properties of the model to know about, because they are costs rather than limits:

- **Ordered choice hides ambiguity.** When two alternatives match the same text, the model
  silently takes one. `--decisions` reports every such tie and every alternative that can never
  win ([Adding a language](#adding-a-language)); a grammar is not finished while it has any.
- **A committed choice is not revisited.** If an inner rule greedily takes a token an outer rule
  needed, plain ordered choice fails where a general parser would succeed. Where a language
  needs it (TypeScript's `T extends infer U extends X ? A : B`), the reference parser has a
  declared, bounded retry, and the portable parsers are gaining the same one (see the known
  disagreements under [What you get](#what-you-get)); the generated parsers' backtracking is
  counted and gated ([Speed](#speed)).

**The tree-sitter grammar is a rendering into a weaker model.** tree-sitter is GLR with static
and dynamic precedence. It is exact where only one reading parses, and can prefer one reading
where the two trees differ in their productions. Where two readings both parse and differ only
in structure (TypeScript's `-a < c`, where `<` may open type arguments), no precedence can
choose; the upstream tree-sitter grammar for TypeScript has the same class of case and trades
it differently. So the generated tree-sitter grammar aims for: no ERROR on valid code, the
reference parser's tree wherever the model allows it, and every remaining difference recorded
with its reason ([docs/HIGHLIGHTER-EVIDENCE.md](docs/HIGHLIGHTER-EVIDENCE.md)). It is not
equivalent to the reference parser and is not claimed to be.

## Adding a language

1. **Write the grammar** with [`src/api.ts`](src/api.ts): tokens, precedence, rules. Rules
   choose by longest match; only the entry rule may match the empty string. The full rules:
   [docs/GRAMMAR.md](docs/GRAMMAR.md). `node src/cli.ts <grammar.ts> --decisions` also writes
   `<name>.decisions.md`: how the generated parser decides each choice point, and the dead
   alternatives and declaration-order ties to fix, each with its action (example:
   [test/fixtures/decisionsjs.decisions.md](test/fixtures/decisionsjs.decisions.md)).
2. **Check it as a parser** against the language's own test suite, in both directions: accept
   what the reference accepts, reject what it rejects.
3. **Compare the highlighter** with the official TextMate grammar as the baseline.

The lexer, the CST types and the highlighters come from step 1; a dialect reuses a base
grammar's rules by name. The conformance and highlighter harnesses are written for the
languages here (they call `tsc`, parse5 and VS Code's grammars); point them at your own
reference parser. The test taxonomy (gates, metrics, ledger, benches): [docs/TESTING.md](docs/TESTING.md).

### A dialect with elements

A language with JSX-like elements declares them once on the grammar, as an `elements` region:
the tag delimiters (`tagOpen`, `tagClose`, `closeMarker`), the `closeTag` and `selfClose`
tokens and the `hole` braces, and as needed

| field | what it declares |
|---|---|
| `text` | children are text; leave it out and children are code |
| `tagTokens` | tokens lexed only inside a tag (attribute strings) |
| `rawText` | tags such as `<style>` / `<script>` whose body is one raw token, with `ignoreCase` and `unlessBodyStarts` |
| `tagStart` | which characters after the tag opener open a tag; otherwise it is text |
| `textTokens` | tokens tried before a text run (comments in text), with an `after` class |
| `highlight` | highlighter data: tag-name scopes, patterns inside text, a children scope |

The language of a raw body (`source.css` for `<style>`) is not part of the region: the grammar's
`embeds` list says which language tokenizes a token's content, for raw-text bodies and attribute
values alike (`{ token: StyleBody, tag: ['style'], language: 'source.css' }`).

Directives in children (`@if (…) { … } @else { … }`) and dynamic tags (`<{expr}>`) need no
declaration: they are derived from the rules. How code enters an element is derived too, from
whether the tag opener is also an operator in the grammar.

From that one file the lexer tokenizes elements, and the generated TextMate grammar highlights
tags, attributes, holes, code or text children, raw bodies in their embedded language, comments
in text, directives and dynamic tags. JSX and TSX are declared this way
([`jsx.ts`](jsx.ts)); two fixtures exercise the rest
([`test/fixtures/elementdialect.ts`](test/fixtures/elementdialect.ts),
[`test/fixtures/textdialect.ts`](test/fixtures/textdialect.ts)). The model, what a lexer-local
region cannot decide, and the generators' limits with a witness each:
[docs/REGIONS.md](docs/REGIONS.md).

The generated Monarch grammar (Monaco) highlights tags, attributes, holes, text or code children,
dynamic tags, raw bodies in their embedded language, comments in text and directives from the
same declaration.

The portable parsers (TypeScript, Go, Rust) parse every one of these features: JSX, TSX and the
text dialect fixture emit to all three, checked against the interpreter token for token and on
every one-character edit.

Not there yet: the tree-sitter generator still carries
its own JSX vocabulary and reads none of the other region features.

**Changed behaviour:** a grammar that declares no region gets no element layer. Elements are no
longer guessed from a `/>` token or a rule that starts with `<`.

## Where this is going

[docs/ROADMAP.md](docs/ROADMAP.md), in order: one portable engine and shared runtime for all
targets; editor artifacts derived from grammar data, with
lexer regions a grammar can declare; a second language family compared against its fastest
hand-written parser; decisions made at generation time instead of attempts at parse time, with
the specification's parameterised productions and cover grammars; grammar plus shape spec as
the output contract; test262 as JavaScript's oracle; and every target measured on every pull
request.

## Prior art

| Tool | Parser | Highlighting | Single source |
|------|:---:|:---:|:---:|
| TextMate grammars | — | manual regex | — |
| tree-sitter | yes | queries (written separately) | — |
| ANTLR | yes | — | — |
| Langium | yes | Monarch (separate config) | — |
| ungrammar | AST types | — | — |
| **Monogram** | **CST, conformance-proven** | **derived from the parser grammar** | **yes** |

Every tool here has a real parser; none *derives the highlighter from the parser's own grammar as a single source* — the one thing Monogram is for.

## License

[MIT](LICENSE). The patterns for JSDoc comments, some for regular expressions and those for YAML's block scalars in the TextMate grammars,
and the list of HTML's character names, come from other projects; [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) has their licenses. A grammar that holds such
material says so at its top. If you publish one, include that file (`--vscode` writes it into the extension folder).
