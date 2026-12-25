# Monogram

**Describe a language once, and get its parser and its syntax highlighting from the same file.**

You write a grammar in TypeScript. From it Monogram makes:

- **a parser**, to run directly or as one generated file in TypeScript, Go or Rust that depends on nothing;
- **syntax highlighting**, as a TextMate grammar (VS Code, Shiki), a Monarch grammar (Monaco) and a tree-sitter grammar.

Usually these are written separately, and the highlighter guesses at what the parser knows. Here both come from the same rules.

Monogram comes with grammars for TypeScript, JavaScript, JSX, TSX, HTML, XML, YAML and Git config, and you can write your own.

> **Early days.** Nothing has been released on npm yet, and names may still change.

## What do you want to do?

| | Start here |
|---|---|
| Design a small language: a config format, a template language, a query language | [A language of your own](#a-language-of-your-own) |
| Highlight TypeScript, HTML, YAML and others in VS Code or on a web page | [Highlighting](#highlighting) |
| Parse TypeScript or JavaScript in a TypeScript, Go or Rust program | [Fast parsers](#fast-parsers) |

## A language of your own

You need [Node](https://nodejs.org) 24 or newer and a copy of this repository. There is nothing to install or build.

```bash
git clone https://github.com/johnsoncodehk/monogram && cd monogram
```

Say your language has lines like `let area = width * (height + 2);`. Save this as `calc.ts` in the folder:

```ts
import { token, rule, defineGrammar, left, op, sep, many, seq, range, plus, optPattern, oneOf } from './src/api.ts';

// The words of the language.
const digit = range('0', '9');
const Name = token(plus(range('a', 'z')), { identifier: true });
const Number = token(seq(plus(digit), optPattern(seq('.', plus(digit)))));
const Space = token(plus(oneOf(' ', '\t', '\n')), { skip: true });

// How they go together. Each line is one form the rule can take.
const Expr = rule($ => [
  Name,
  Number,
  ['(', $, ')'],
  [$, op, $],                     // a + b * c
  [$, '(', sep(Expr, ','), ')'],  // max(a, b)
]);
const Let = rule(() => [['let', Name, '=', Expr, ';']]);
const File = rule(() => [many(Let)]);

export default defineGrammar({
  name: 'calc',
  tokens: { Name, Number, Space },
  prec: [left('+', '-'), left('*', '/')],  // * and / bind tighter than + and -
  rules: { Expr, Let, File },
  entry: File,
  manifest: { extensions: ['.calc'] },
});
```

**Parse with it.** Save this as `try.ts` and run `node try.ts`:

```ts
import { createParser } from './src/interpreter.ts';
import calc from './calc.ts';

const { parse } = createParser(calc);

console.log(parse('let area = width * (height + 2);'));  // a tree: File > Let > Expr > ...

try {
  parse('let area = (width + 2) * (height - 4;');
} catch (error: any) {
  console.log(error.message);  // Parse error at offset 36: unexpected ';'
}
```

**Get the highlighting.** This installs it in VS Code for `.calc` files (restart VS Code afterwards):

```bash
node src/cli.ts calc.ts --vscode ~/.vscode/extensions/calc
```

**Get a parser to ship.** One file, without dependencies. End the name in `.go` or `.rs` for the other two languages:

```bash
node src/cli.ts calc.ts --parser calc-parser.ts --recovery
```

With `--recovery` it also has `parseTotal`, which never gives up: for any text it returns a tree and a list of all the errors it found.
That is what an editor needs while somebody is typing.

Next: [use the parser in your program](docs/PARSER.md) · [everything a grammar can say](docs/GRAMMAR.md) · [turn the tree into your own AST](docs/SHAPE.md)

## Highlighting

The TextMate grammars are ready-made files in this repository, such as [`typescript.tmLanguage.json`](typescript.tmLanguage.json).

To try them in VS Code in place of the built-in ones, run this in the cloned folder and restart VS Code:

```bash
node src/cli.ts typescript.ts typescriptreact.ts javascript.ts javascriptreact.ts --vscode ~/.vscode/extensions/monogram-syntax
```

To go back, delete that folder. [Using the highlighters](docs/EDITORS.md) has the details, and how to use them with Shiki.

**How good are they?** This is how many tokens get a wrong colour, in code from 37 projects that nobody had looked at before the count:

| | Monogram | VS Code's own grammar | Tokens in all |
|---|--:|--:|--:|
| TypeScript | 23 | 1,027 | 334,890 |
| TSX | 4 | 887 | 319,173 |
| JavaScript | 11 | 140 | 337,034 |
| JSX | 4 | 50 | 34,799 |

For HTML and YAML both are close to zero. [How this was counted](docs/RESULTS.md#conformance), and what is still wrong.

Even so, we do not recommend them for daily use yet: the files are checked automatically, but nobody has tested them in a real VS Code.
The Vue extension, [vuejs/language-tools](https://github.com/vuejs/language-tools), already ships grammars made with Monogram.

## Fast parsers

```bash
node src/cli.ts typescript.ts --parser typescript-parser.rs   # or .go, or .ts
```

The Rust parser for TypeScript was timed against [oxc](https://github.com/oxc-project/oxc), a very fast parser written by hand.
It needed 12 to 45% less time on every TypeScript file timed, depending on the file and on the kind of tree it builds. Two things to know:

- That is parsing alone. When both also report errors such as `let a; let a;`, they are about level on ordinary JavaScript files.
- The Go and TypeScript versions have not been compared with a hand-written parser yet.

The parsers can also follow a document while it is edited, so that a key press does not parse the whole file again.
[All timings](docs/RESULTS.md#speed) · [How to call the parsers](docs/TARGETS.md)

## Are the parsers right?

Each grammar is compared with a parser or test suite that the language already trusts:

| Language | Grammar | Compared with |
|---|---|---|
| TypeScript, TSX | [`typescript.ts`](typescript.ts), [`typescriptreact.ts`](typescriptreact.ts) | the TypeScript compiler |
| JavaScript, JSX | [`javascript.ts`](javascript.ts), [`javascriptreact.ts`](javascriptreact.ts) | test262, the official test suite, and the TypeScript compiler |
| HTML | [`html.ts`](html.ts) | parse5 |
| XML | [`xml.ts`](xml.ts) | expat and the W3C test suite |
| YAML | [`yaml.ts`](yaml.ts) | the `yaml` package and yaml-test-suite |
| Git config | [`gitconfig.ts`](gitconfig.ts) | git itself |

For JavaScript, 24,675 of test262's 24,677 syntax tests come out right with the reference parser, and 24,505 with a generated one, both
with the extra checks for errors like `let a; let a;` switched on.
The generated TypeScript, Go and Rust parsers are tested to give the same trees as the reference parser (`createParser`).
[Results for each language](docs/RESULTS.md#conformance) · [Known gaps](docs/CORRECTNESS.md)

## What it is not good for

- **Languages where parsing depends on what a name means**, such as C and C++, where `T * x;` is a declaration or a multiplication.
- **Languages that change their own syntax while being read**, such as Lisp with reader macros, TeX or Perl.
- **Type checking, or running code.** Monogram gives you a tree; what it means is up to you.

[More on which languages fit](docs/DESIGN.md#what-languages-it-fits), and how Monogram compares with tree-sitter, ANTLR and Langium.

## Documentation

| | |
|---|---|
| [Using a parser in your program](docs/PARSER.md) | installing, calling, showing errors, upgrading |
| [Writing a grammar](docs/GRAMMAR.md) | every rule and option |
| [Using the highlighters](docs/EDITORS.md) | VS Code, Shiki, vscode-textmate |
| [Everything a grammar gives you](docs/OUTPUTS.md) | each output and how complete it is |
| [Your own AST](docs/SHAPE.md) | mapping the tree to the nodes you want |
| [The generated parsers](docs/TARGETS.md) | TypeScript, Go and Rust in detail |
| [Results](docs/RESULTS.md) | correctness, highlighting, speed, size |
| [Design](docs/DESIGN.md) and [roadmap](docs/ROADMAP.md) | how it is built and where it is going |
| [Testing](docs/TESTING.md) | for contributors |

Using Monogram in your project? Open a pull request to say so here.

## License

[MIT](LICENSE). Some highlighting patterns and the list of HTML character names come from other projects, whose licenses are in
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md). If you publish a grammar file that names such material at its top, include that file.
