# Monogram as the parser of your own language

You wrote a grammar file and want to parse texts with it in your program. This page says how to get Monogram there, how to
call it, how to show an error to your own user, and what to change when you come from a commit of before December 2026.

## Two parsers from one grammar

| | The interpreter | A generated parser |
|---|---|---|
| What it is | `createParser(grammar)` from `monogram/interpreter`: reads the grammar at run time | `emitParser(grammar, tsTarget)` from `monogram/emit`: one TypeScript, Go or Rust file |
| Your program depends on | Monogram's source and your grammar | the written file alone |
| When the grammar changes | nothing to do | write the file again |
| In a page whose Content Security Policy forbids `unsafe-eval` | does not run: its lexer is made with `new Function` | runs |
| Grammars | every one `defineGrammar` accepts | most ([list](TARGETS.md#what-each-target-accepts)); a refusal names what is missing |
| Beside `parse` | `{ entry }`, `{ arms }` | documents that follow edits, recovery with several errors ([TARGETS](TARGETS.md)) |
| Load it, and parse a first text of 20 lines | 28 to 34 ms | 5 to 6 ms |
| Its size in a page, compressed | 59 KB | 10 KB |

(Two grammars of the size of a small language, minified bundles, Node 24, AMD EPYC 7763, 24 December 2026. Once warm, the generated
parser is 3.4 to 4.3 times faster.)

Both give the same tree and stop at the same place. **Ship the generated parser** to your users. Take the interpreter while the
grammar still changes from day to day, and for a grammar your program makes at run time.

What a generated parser cannot do yet: parse a text as another rule than the grammar's `entry`; and, in a grammar with `indent`, have
an `identifier` token, a `template` token or `rawBlock`. `emitParser` refuses these three by name; the interpreter has them all.

## Getting it

Monogram is not on npm and has no build step: the package is its TypeScript source.

- **With a bundler, bun or tsx** an installed package runs as it is: `npm install github:johnsoncodehk/monogram`. Name a
  commit (`github:johnsoncodehk/monogram#<commit>`) to upgrade when you choose to.
- **With Node alone** it does not: Node reads `.ts` files, but not below `node_modules`
  (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`). Clone it beside your project and depend on the folder. npm links it, and
  Node then sees a file outside `node_modules`:

  ```bash
  git clone https://github.com/johnsoncodehk/monogram ../monogram
  npm install ../monogram          # "monogram": "file:../monogram"
  ```
- **A generated parser needs neither** once it is written: Monogram is then a tool of your build, not of your program.

`tsc` checks the source it imports with your settings. Under `strict` it passes. `noUncheckedIndexedAccess` and
`exactOptionalPropertyTypes` report errors inside Monogram that you cannot switch off for it alone; a generated file reports
none (it begins with `// @ts-nocheck`) and keeps its declared types.

## Calling it

```ts
import { createParser, getText, type CstNode } from 'monogram/interpreter';
import grammar from './mini.ts';

const { parse } = createParser(grammar);   // once per grammar
const tree: CstNode = parse('f(a, b.c)');
```

The combinators of the grammar file come from `monogram/api`. A node is `{ rule, children, offset, end }`, a token
`{ tokenType, offset, end }`; `getText(node, source)` is its text.

`parse` takes an object of options, and an option it does not know is an error:

| Option | |
|---|---|
| `entry: 'Tag'` | parse the text as this rule instead of the grammar's `entry` |
| `goal: 'module'` | one of the grammar's `goals` |
| `arms: true` | each node also says which alternative of its rule was taken (`node.arm`) |

You need no types or tree walkers written by hand: `node src/cli.ts mini.ts` writes `mini.cst-match.ts`, one function per rule
that tells the alternatives apart and names their children, with their types.

## Showing an error to your user

A text the grammar does not derive throws an `Error` with the place in it. Nothing has to be read out of the message:

- `offset`: where the parse stopped, the number the message has too;
- `at` (the interpreter alone): the farthest token it reached. When a long construct breaks at its end, `offset` is the
  construct's start and `at` is near the mistake. Underline `at`.

```ts
import { type ParseError } from 'monogram/interpreter';

function report(source: string, e: ParseError) {
  const place = e.at ?? e.offset;
  const before = source.slice(0, place).split('\n');
  return `line ${before.length}, column ${before.at(-1)!.length + 1}: ${e.message}`;
}
```

`offset` counts UTF-16 units, as `source.slice` does. A generated TypeScript parser throws a `SyntaxError` with `offset`. One written
with `{ recovery: true }` has `parseTotal` too: a tree for any text, and a list of errors that say what was expected
(`expected ')'`), each with its `offset` and `end`.

## Upgrading

If you pinned a commit of before December 2026:

| Before | Now |
|---|---|
| `monogram/src/gen-parser.ts`: `createParser`, `getText`, `CstNode` | `monogram/interpreter`. The package has fixed entries; a path below `src/` is refused (`ERR_PACKAGE_PATH_NOT_EXPORTED`) |
| `monogram/src/gen-lexer.ts`: `createLexer(grammar)(text)` | `createParser(grammar).tokenize(text)` |
| `monogram/src/api.ts` | `monogram/api` |
| `monogram/src/gen-tm.ts`, `gen-vscode-config.ts` | `monogram/textmate`, `monogram/language-configuration` |
| `gen-monarch.ts`, `gen-treesitter.ts`, `gen-cst-match.ts` | `node src/cli.ts <grammar.ts>` writes their files |
| `gen-ast-types.ts` | `<name>.cst-match.ts`, which `src/cli.ts` writes |
| `parse(text, 'Tag')` | `parse(text, { entry: 'Tag' })`; the old form is an error that says so |
| the place of an error, read out of its message | `e.at ?? e.offset` |
| the empty text as a rule that needs a token: an empty node | an error, as any text the rule does not derive |
| a template token without a rule for its holes | name the rule: `expression` in `defineGrammar` |
| `conflicts` in `defineGrammar` | `treeSitterConflicts` |
| `tsTextRules`, `tsPrec`, `tsPrecDynamic` | gone; they were for the tree-sitter grammar alone |
| a misspelled key in a grammar, ignored | an error that names it |

The trees have the same form.
