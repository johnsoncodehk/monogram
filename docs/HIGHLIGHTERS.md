# Highlighter back ends

A highlighter back end turns one grammar into the files an editor's highlighting engine loads:

| back end | engine | files |
|---|---|
| `textmate` | TextMate (vscode-textmate, Oniguruma) | `<name>.tmLanguage.json`, plus injection grammars (`manifest.injections`), alias grammars and the `contributes` snippet when the grammar declares them |
| `monarch` | Monaco's Monarch (JavaScript RegExp) | `<name>.monarch.json` |
| `treesitter-highlights` | tree-sitter queries | `tree-sitter/<name>/queries/highlights.scm` |

Each one registers with `defineHighlighter` (src/editor/define-highlighter.ts; the three are in
src/editor/highlighters.ts), and `src/cli.ts` writes what every registered back end renders.
`src/cli.ts <grammar.ts>… --vscode <dir>` writes the TextMate files and the language configurations
as a VS Code extension folder instead (src/editor/vscode-extension.ts).

## A highlighter wider than the parser

An editor may have to colour more than the grammar's parser accepts: `.js` files hold JSX, which ECMAScript has
not. The grammar then names, in `highlightAs`, the grammar its text highlighters are generated from
(`javascript.ts`: JavaScript with the JSX layer of `jsx.ts`, under the same name and scope). TextMate and Monarch
read it (`highlightedGrammar`, src/editor/highlight-facts.ts). The parsers and tree-sitter, whose queries read its own
tree, stay the grammar's.

## How it differs from a parser target

A parser target (`defineParserTarget`, src/targets/define-parser-target.ts, docs/TARGETS.md) prints one PARSER:
it is handed the shared algorithm families already printed in its language and adds its own
spelling, so every target runs the same algorithm. A highlighter has no parser to print. Its
engine sees only text, line by line, and has its own means of keeping context: lookbehind and
begin / end regions in TextMate, a state stack in Monarch, the syntax tree in tree-sitter. What the
back ends share is what is KNOWN about the grammar, not an algorithm:

- `facts`: `highlightFacts(grammar)` (src/editor/highlight-facts.ts: every detector's answer, computed
  once per grammar, for example the member-access texts, the declaration keywords, the follower
  sets of the keywords) and the role / classifier tables (src/editor/highlight-roles.ts);
- `ir`: the shared context IR, for the constructs moved into it (none yet; type context is the
  first). It holds facts and context boundaries, never a lowered pattern;
- `capabilities`: what the engine can express (lookbehind, how a region ends, `while`, recursion,
  captures, embedding, a state stack, Unicode classes, tree queries). A back end declares its
  engine's and never fakes one;
- `refusals`: the constructs a back end declines, each with its reason. A refusal is recorded (the
  CLI prints it, the agreement record lists it), never a silent omission. The IR does not shrink
  to what every engine can do.

The check that the back ends tell the same story is the agreement record
(`node test/monarch-dialect.ts --agreement`, test/textmate-monarch-agreement.json): TextMate's and
Monarch's tokens over the same real code, every disagreement counted by class, each class with who
is wrong by the grammar.

## Finding the rule of a scope in a `*.tmLanguage.json`

The engine searches every rule of a list again at each token, so match rules that stand together in
every list that has them are one rule in the generated file: `(first)|(second)|…`, each in its own
capture (src/editor/join-match-rules.ts). To find which part gives a scope:

1. Search the file for the scope. It is the `name` of a rule, or of an entry `"n"` of `captures`.
2. For a capture, the part is the one that starts at the n-th `(` of the pattern that is not written
   `(?` or `\(`.

A joined rule that several lists include has a key that names its ends:
`#hexnumber-to-number` holds the rules from `hexnumber` to `number`, in the order in which they are
tried. `generateTmRules(grammar)` (src/editor/gen-textmate.ts) gives the same grammar with every rule
by itself under its own key; `test/textmate-completeness.ts` checks that both hold the same rules.
A key that names its ends may change when the grammar changes: an extension should include one of the named rules instead.
A rule or list that several places share is otherwise named by what it is for (`#member-modifiers`), and such a name stays
when the rule's members change.

## Lines a TextMate grammar colours in more than linear time

The goal is that a line costs in proportion to its length; `test/textmate-long-line.ts` holds that for
long lines real files have. Two things break it. A run that the engine can give back a character at a
time, followed by a scan of the rest of the line, costs run x line: the generator takes such runs whole
(possessive or atomic) where no match can differ. A rule that scans the rest of the line from every
character or token that can start it costs the square of the length, and those left are listed here, in
millions of Oniguruma instructions to tokenize one line (2026-12-22; a line of source files has not been
seen to meet any but the first).

| TypeScript: a line of | 1,000 chars | 2,000 | 4,000 |
|---|---:|---:|---:|
| minified JavaScript | 87 | 198 | 708 |
| `<<<<…` | 75 | 272 | 1033 |
| `a<a<…` | 44 | 134 | 447 |
| `A<B,A<B,…` | 20 | 63 | 216 |
| `f<A,Bf<A,B…` | 20 | 58 | 189 |
| `type T = A<A<…` | 60 | 210 | 780 |
| `<a><a>…` | 55 | 183 | 658 |
| `const f = <T extends A<T extends A<…` | 20 | 55 | 141 |
| `class A extends B<B<…` | 60 | 210 | 781 |
| `function f(a: B<C>, a: B<C>, …` | 32 | 73 | 185 |
| `a<b.c, a<b.c, …` | 52 | 547 | 2083 |

The last two rows are of 2026-12-24. At 8,000 characters they cost 526 and 8106, and VS Code's grammar 119 and 284.

| YAML: a line or file of | cost |
|---|---|
| `- - - …` | 288 at 4,000 chars, 1141 at 8,000 |
| `&a &a …`, `*a *a …`, `!a !a …` | 885 at 4,000 chars |
| 800 lines, each indented a space more than the one before | 962 (the file itself grows as the square of its lines) |

In Vue's grammar a start tag's name is taken whole unless it holds a quote or a non-ASCII space; such a
name of `n` characters can still cost `n` x line.

**The `<<<<` line: a proposal.** Nearly all of it (92% of the search at 2,000 characters) is one lookahead,
of `#generic-arrow-function` and its twin in `#arrow-type-parameters`: from every `<` it reads on for a
`>` followed by `(`. A type parameter list never begins with `<` or `=`, so `(?![<=])` directly after the
`<` refuses those in a step. With that edit made by hand in the generated file, the line costs 28 at 2,000
characters and 56 at 4,000. It is not made: in `<<T>(x: T) => T>f`, a type assertion, the rule matches
at the first `<` today and would match at the second, so it is a scope change to judge on its own, and nobody has met
the line. Minified code has no such single rule: its five dearest rules are each under a third of it.
Take these up when a real file or a user report shows one.
