# Monogram as the parser of your own language

You wrote a grammar file and want to parse texts with it in your program. This page says how to get Monogram there, how to
call it, how to show an error to your own user, and what to change when you come from a commit of before December 2026.

## Two parsers from one grammar

| | The interpreter | A generated parser |
|---|---|---|
| What it is | `createParser(grammar)` from `monogram/interpreter`: reads the grammar at run time | one TypeScript, Go or Rust file, written by one command |
| Your program depends on | Monogram's source and your grammar | the written file alone |
| When the grammar changes | nothing to do | write the file again |
| In a page whose Content Security Policy forbids `unsafe-eval` | runs | runs |
| Grammars | every one `defineGrammar` accepts | most ([list](TARGETS.md#what-each-target-accepts)); a refusal names what is missing |
| Beside `parse` | `{ entry }`: any rule; `{ arms }` | `{ entry }`: the rules you name when you write it; documents that follow edits, recovery with several errors ([TARGETS](TARGETS.md)) |
| Load it, and parse a first text of 20 lines | 13 to 18 ms | 3 to 4 ms |
| Its size in a page, compressed | 48 to 49 KB | 8 to 12 KB |

(Four grammars of the size of a small language, minified bundles, Node 24, AMD EPYC 9V74, 24 December 2026. Once warm, the generated
parser reads 1,000 lines 2.5 to 4.7 times faster.)

Both give the same tree and stop at the same place. Which one to take:

- **The generated parser** for a program you ship: it starts about five times sooner and is a quarter to a sixth of the size. Also wherever long texts
  or many texts are parsed, where a document is parsed again after each edit, and where you want every error of a text, not the first.
- **The interpreter** while the grammar still changes from day to day, for a grammar your program makes at run time, for one the
  generator refuses (below), and where a few short texts are parsed and a build step is not worth it.

What a generated parser cannot do yet: in a grammar with `indent`, have an `identifier` token whose pattern takes a backslash, or a `rawBlock` with a
`signature` or `introChar` of its own; and have `newline` (line ends are tokens) together with a regular expression token whose first character
also begins an operator, as in awk or Ruby, where `/` divides and begins a pattern.
`emitParser` refuses each by name; the interpreter has them.

## The whole way, for a small language

A settings file: `port = 8080;`. This is `settings.ts`, in a project that depends on a linked clone (next section):

```ts
import { alt, defineGrammar, many, noneOf, oneOf, plus, range, rule, seq, star, token } from 'monogram/api';

const letter = range('a', 'z'), digit = range('0', '9');
const Name = token(plus(letter), { identifier: true });
const Number = token(plus(digit));
const String = token(seq('"', star(noneOf('"', '\n')), '"'));
const Space = token(plus(oneOf(' ', '\n')), { skip: true });

const Setting = rule(() => [[Name, '=', alt(Number, String), ';']]);
const File = rule(() => [many(Setting)]);

export default defineGrammar({
  name: 'settings', tokens: { Name, Number, String, Space }, rules: { File, Setting }, entry: File,
});
```

One command writes its parser:

```bash
node node_modules/monogram/src/cli.ts settings.ts --parser settings-parser.ts --recovery
```

`settings-parser.ts` needs nothing else, to compile or to run. Commit it, or write it in your build. Its first line names the commit of
Monogram and the grammar file it is from. Your program imports it:

```ts
import { parse, parseTotal } from './settings-parser.ts';

const text = 'port = 8080;\nhost = "localhost";';
for (const setting of parse(text).children) console.log(text.slice(setting.offset, setting.end));
// port = 8080;
// host = "localhost";

function errorsOf(file: string, source: string): string[] {
  return parseTotal(source).errors.map(({ offset, message }) => {
    const before = source.slice(0, offset).split('\n');
    return `${file}:${before.length}:${before.at(-1)!.length + 1}: ${message}`;
  });
}
console.log(errorsOf('app.settings', 'port = 8080;\nhost  "localhost";'));
// [ "app.settings:2:7: expected '='" ]
```

The same program in Go. The file is a package of its own, `parser`:

```go
package main

import (
	"fmt"
	"strings"

	"app/parser" // written with: --parser parser/parser.go --recovery
)

func main() {
	b := &parser.CstBuilder{}
	text := "port = 8080;\nhost = \"localhost\";"
	root, err := parser.ParseWith(text, b)
	if err != nil {
		panic(err)
	}
	file := b.Nodes[root]
	for _, setting := range b.Kids[file.KidStart : file.KidStart+file.KidCount] {
		off, end := b.SpanOf(setting, b.Toks)
		fmt.Println(text[off:end])
	}

	text = "port = 8080;\nhost  \"localhost\";"
	_, _, errors, _ := parser.ParseTotal(text, b)
	for _, e := range errors {
		before := text[:e.Offset]
		fmt.Printf("app.settings:%d:%d: %s\n", strings.Count(before, "\n")+1, len(before)-strings.LastIndex(before, "\n"), e.Message)
	}
}
```

And in Rust, where it is a module:

```rust
mod parser; // written with: --parser src/parser.rs --recovery
use parser::{parse_total, parse_with, Cst, CstBuilder};

fn main() {
    let mut b = CstBuilder::new();
    let text = "port = 8080;\nhost = \"localhost\";";
    let root = parse_with(text, &mut b).unwrap();
    if let Cst::Node(file) = b.cst(root) {
        for setting in file.children() {
            if let Cst::Node(s) = setting { println!("{}", &text[s.offset() as usize..s.end() as usize]); }
        }
    }

    let text = "port = 8080;\nhost  \"localhost\";";
    let (_, errors, _) = parse_total(text, &mut b);
    for e in errors {
        let before = &text[..e.offset];
        println!("app.settings:{}:{}: {}", before.matches('\n').count() + 1, before.len() - before.rfind('\n').map_or(0, |i| i + 1) + 1, e.message);
    }
}
```

Go and Rust count offsets, and so these columns, in bytes. How to walk a whole tree in them: [TARGETS](TARGETS.md#reading-the-tree).

`parse` throws at the first error. `parseTotal`, which `--recovery` adds, gives a tree and a list of errors for every text; its messages are the
ones to show to a person. Without `--recovery` the file is smaller and has `parse` alone.

- In a clone of Monogram the command is `node src/cli.ts mini.ts --parser mini-parser.ts`.
- The file's ending names the language: `.ts`, `.go` or `.rs`. A file that is already there is replaced only if this command wrote it.
- `--entries Setting` (several: `--entries Setting,File`) lets `parse` take a text that is one such rule, not a whole file:
  `parse('port = 8080;', { entry: 'Setting' })`. In Go `ParseWithEntry(src, b, EntrySetting)`, in Rust
  `parse_with_entry(src, &mut b, Entry::Setting)`. A document (`createDoc`) and `parseTotal` read the grammar's `entry` alone.
- A rule that nothing calls from the grammar's `entry` or from `--entries` is not in the file. The command names each such rule on stderr: it
  may be one you have not used yet, or a reference that is missing or misspelt.
- A generated parser reads texts nested up to 145 levels, and says so in its error beyond them. The grammar has two limits, the same for
  the three languages: 8 context parameters (`params`), and 253 rules that are repeated and hold such repeated rules themselves
  (a grammar with neither `params` nor a repeated main rule has no such limit). The command refuses a grammar over one of them and names it.
- A larger grammar to copy from: [`test/fixtures/stage.ts`](../test/fixtures/stage.ts), a language whose blocks are made by indentation, with
  names, strings, template strings with holes, raw blocks of another language, brackets over several lines and two kinds of comment. Every
  generated parser is tested on it. In your project its import line reads `from 'monogram/api'`.
- `emitParser(grammar, tsTarget, options)` of `monogram/emit` gives the same text to a script of yours, with a few more options
  ([TARGETS](TARGETS.md)).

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

`tsc` checks the source it imports with your settings. Under `strict` it passes, with `allowImportingTsExtensions` on.
`noUncheckedIndexedAccess`, `exactOptionalPropertyTypes` and `noPropertyAccessFromIndexSignature` report errors inside Monogram that
you cannot switch off for it alone. Then write its declarations into a folder of your project, again after each upgrade, and tell
`tsc` to read those:

```bash
node node_modules/monogram/src/declarations.mjs types/monogram
```

```json
{ "compilerOptions": { "paths": { "monogram/*": ["./types/monogram/*.d.ts"] } } }
```

They cover `monogram/api`, `monogram/interpreter` and `monogram/emit`. A generated parser needs none of this: it reports no errors
(it begins with `// @ts-nocheck`) and keeps its declared types.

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
| `arms: true` | each node also says which alternative of its rule was taken (`node.arm`), and what was taken inside it (`node.took`) |

You need no types or tree walkers written by hand: `node src/cli.ts mini.ts` writes `mini.cst-match.ts`, one function per rule
that tells the alternatives apart and names their children, with their types.

## Showing an error to your user

A text the grammar does not derive throws an `Error` with the place in it. Nothing has to be read out of the message:

- `offset`: the place of the mistake, the number the message has too: the first token that no attempt of the parse could take. For
  `host  "localhost";` in the language above it is the `"`, and the message `unexpected '"localhost"'`. In a language with
  a regex that a `/` can also begin, with markup, or with an operator of two parts like `? :` (so in JavaScript, TypeScript, HTML
  and Vue) it is still where the parse stopped, often the start of the statement that has the mistake;
- `at` (the interpreter alone): the place of the mistake in every language. Underline `at`.

```ts
import { type ParseError } from 'monogram/interpreter';

function report(source: string, e: ParseError) {
  const place = e.at ?? e.offset;
  const before = source.slice(0, place).split('\n');
  return `line ${before.length}, column ${before.at(-1)!.length + 1}: ${e.message}`;
}
```

`offset` counts UTF-16 units, as `source.slice` does. A generated TypeScript parser throws a `SyntaxError` with `offset`. What was
expected at the place, and more than one mistake at a time, `parseTotal` of a parser written with `--recovery` says: `expected '='`.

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
| `parse(text, 'Tag')` | `parse(text, { entry: 'Tag' })`; the old form is an error that says so. A generated parser takes the rules named with `--entries` |
| the place of an error, read out of its message | `e.at ?? e.offset` |
| the empty text as a rule that needs a token: an empty node | an error, as any text the rule does not derive |
| a template token without a rule for its holes | name the rule: `expression` in `defineGrammar` |
| `conflicts` in `defineGrammar` | `treeSitterConflicts` |
| `tsTextRules`, `tsPrec`, `tsPrecDynamic` | gone; they were for the tree-sitter grammar alone |
| a misspelled key in a grammar, ignored | an error that names it |

The trees have the same form.
