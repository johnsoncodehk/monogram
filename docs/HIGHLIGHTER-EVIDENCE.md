# Highlighter evidence

How the derived highlighters (TextMate, tree-sitter, Monarch) compare with the hand-written
official ones, and where the comparison stops. [RESULTS.md](RESULTS.md) carries the summary; this file
carries the records.

## Two questions, two measures

- **Real code** (the coverage table in the [results](RESULTS.md#conformance)): someone opens ordinary
  files; how much of what they see is coloured wrong with the generated grammar, and how much with
  VS Code's official one? This is the measure that decides whether swapping the grammar is a gain.
  Today it is not one for TypeScript, TSX, JavaScript and JSX, where the generated grammars draw
  more wrong than the official ones.
- **The filed bugs** (the ledger below): on the exact cases reported against the hand-written
  official grammar, does the *generated* one fix them? This shows only the ambiguous cases: generic
  `<` versus less-than, regex versus division, whitespace-fragile multiline generics. They are rare
  in real code, so a full ledger says nothing about the first question.

## Reading the coverage table

- **Parser** (Monogram against the official parser, [`test/src-coverage.ts`](../test/src-coverage.ts)).
  The official parser's source is instrumented by block coverage. *agree* is the share of the
  official parser's reached branches that at least one corpus file reaches on which both
  parsers give the same verdict (accept/reject; for HTML, parse-tree equality against parse5).
  It says nothing about the trees of the other languages; the values YAML's trees hold have a gate of their own, `test/yaml-values.ts`.
  *covered* is the share of the official parser's branches the corpus reaches at all, so read
  *agree* as "on the covered portion".
- **Tokens drawn wrong** ([`test/style-grade.ts`](../test/style-grade.ts)): every token of about 8,500 real
  files (zod, rxjs, VS Code, TypeScript, Excalidraw, MUI, three.js, MDN's examples, Kubernetes and
  Home Assistant YAML and others, each pinned by version or commit in
  [`test/real-code.ts`](../test/real-code.ts)) is drawn by both grammars and compared with what the
  language's official parser says the token is.
  - *Second set of projects* (HTML and YAML, `--unseen`): about 2,400 more files, of projects that are not in the
    first set. They were chosen by the rule written at `UNSEEN_GIT` in `test/real-code.ts` before anything was
    counted on them, and none was exchanged after it. The YAML grammar has been corrected on them since, so they
    no longer say how it does on code nobody has looked at.
  - *Third sample* (HTML and YAML, `--third`): 219 and 301 files of 11 and 12 further projects, chosen by the same rule and
    counted once, on 2026-12-23, with the grammars as corrected on the other two. That first count stays here whatever is
    corrected later. YAML: 0 of 91,956 tokens wrong, VS Code's grammar 0 as well. HTML: 1 of 151,379, VS Code's 9; the one
    is `<script src=a.js?pipe=sub>`, a value without quotes that holds a `=`. Unfinished lines after which more than three
    lines below change colour: YAML 157 of 3,312 (VS Code's 375), HTML 540 of 2,340 (568). The sample has a fifth of
    the tokens of the second set.
  - *Third sample* of TypeScript, TSX, JavaScript and JSX (`--third`): 450, 405, 440 and 88 files of 10, 9, 10 and 8 further projects,
    chosen by the projects' names and their number of files alone, and counted once on 2026-12-23. These figures stay in RESULTS.md
    whatever is corrected in the grammars later: 405 of 456,724 tokens wrong in TypeScript (VS Code's grammar 2,141), 5 of 229,820 in TSX (439),
    14 of 539,979 in JavaScript (133), 0 of 62,261 in JSX (26). In TypeScript that is 0.089% of the tokens, where the first set has 0.004%: a set
    the grammars were improved on says little about other code. Regions that did not end: 0, 4, 0 and 0 (VS Code's 16, 23, 0 and 0).
    Two JavaScript files are left out because `tsc`'s parser rejects them, and 72 of the 160 taken for JSX because no element is in them.
    Of the 405, 210 were in `using` declarations: the name in `using a = b` (66) and in `await using a = b` (72), and that `await` (72).
    They are corrected since, and so is what a line tells of the rest: 155 are left there, and in the second set 131 of 674. RESULTS.md keeps the first count, because this sample has been worked on now.
    149 of the 155 are `x.toEqualTypeOf<` with its type arguments on the lines below, in type tests of one project: it is
    drawn as a call, and that it is none is only said below, by `>;`.
  - *Fourth sample* of TypeScript, TSX, JavaScript and JSX (`--fourth`): 450, 405, 418 and 66 files of 10, 9, 10 and 8 further projects, chosen like the third,
    from no project or organisation of the other three, and first counted on 2026-12-23, when the errors of the other three had been worked on. 18 of 334,890 tokens were wrong in TypeScript
    (VS Code's grammar 1,032), 3 of 319,173 in TSX (888), 11 of 337,034 in JavaScript (140), 4 of 34,799 in JSX (50). Regions that did not end: 0 in all four (VS Code's 82, 2, 8 and 0).
    RESULTS.md keeps this first count too. 13 of the 18 were one error, a comment between a tag and its template, and are corrected since: 5, 3, 8 and 4 are left.
  - *Figures from before 2026-12-23 are too good for the generated grammars.* The third sample's first count gave TypeScript 267 (VS Code's grammar 2,279). Looking at the
    errors showed that `test/style-roles.ts` treated the two forms of one declaration differently, each time in favour of the generated grammar:
    - the name in `using a = b` was judged a variable, and the one in `await using a = b` a constant. Neither can be assigned again, so both are constants now.
    - the `await` of `await using` was judged control flow, like that of `await f()`. VS Code's grammar draws it in the colour of `const`,
      and what VS Code's grammar gives a keyword at its place is the rule (below).

    All sets were then counted again with the same grammars. Every token that moved was right and is wrong for the generated grammar, and was wrong and is right
    for VS Code's:

    | Tokens drawn wrong | Generated grammar | VS Code's grammar |
    |---|---|---|
    | TypeScript, third sample | 267 -> 405 | 2,279 -> 2,141 |
    | TypeScript, second set at `2663b79b` | 875 -> 1,029 | 8,024 -> 7,870 |
    | TypeScript, second set, today's grammar | 520 -> 674 | 8,024 -> 7,870 |
    | TSX, first set | 44 -> 48 | 2,416 -> 2,412 |

    The other rows did not move.
  - *Three more corrections of the measure, 2026-12-23.* `require` in `import a = require('b')` counts as a control keyword and `this` in `typeof this.a` as `this`: VS Code's
    grammar draws both so. Its count falls from 2,915 to 2,894, from 7,870 to 7,854 and from 2,141 to 2,135 (TypeScript; first set, second set, third sample). The generated grammar's count
    on the first set falls by 2; its count of the second set at `2663b79b` was not repeated. `test/style-leaks.ts` took a rule that matches no character, and only
    holds the rule that begins at the same place, for a region that never ended.
  - <a id="called-through-a-mark"></a>*A name called through `!`, 2026-12-24.* The `f` of `f!(x)` and the `b` of `a.b!(x)` were judged a variable and a property. `!` changes the type of what stands before it and
    nothing else, so both are called, and `test/style-kinds.ts` already said so. VS Code's grammar draws them as it draws `f(x)`; the generated one did not when this was counted. Only `!` is
    stepped through: the `f` of `(f)(x)` and `(f as A)(x)` is a value, as VS Code's grammar draws it too. Both counts now ask one function (`callOf` in `test/style-roles.ts`).
    `new A!(x)` moved as well: two tokens that VS Code's grammar and ours draw as the called name were wrong for both, and are right. The same grammars, counted again:

    | Tokens drawn wrong | Generated grammar | VS Code's grammar |
    |---|---|---|
    | TypeScript, first set | 28 -> 100 | 2,890 -> 2,814 |
    | TypeScript, second set | 124 -> 230 | 7,852 -> 7,746 |
    | TypeScript, second set at `2663b79b` | 1,027 -> 1,133 | the same |
    | TypeScript, third sample | 153 -> 155 | 2,134 -> 2,132 |
    | TypeScript, third sample, first count | 405 -> 407 | the same |
    | TypeScript, fourth sample | 3 -> 8 | 1,032 -> 1,027 |
    | TypeScript, fourth sample, first count | 18 -> 23 | the same |
    | TSX, first set | 3 -> 25 | 2,412 -> 2,390 |
    | TSX, second set | 19 -> 32 | 2,958 -> 2,945 |
    | TSX, second set at `2663b79b` | 127 -> 140 | the same |
    | TSX, third sample | 0 -> 1 | 439 -> 438 |
    | TSX, third sample, first count | 5 -> 6 | the same |
    | TSX, fourth sample, today and first count | 3 -> 4 | 888 -> 887 |

    JavaScript and JSX did not move: they have no such `!`. The figures of the third and fourth samples further up in this list are the ones of their day.

    The generated grammar draws such a name as a called one since later that day: TypeScript 100 -> 26 on the first set, 230 -> 124 on the second, 155 -> 153 on the third sample,
    8 -> 3 on the fourth; TSX 25 -> 3, 32 -> 19, 1 -> 0 and 4 -> 3. 224 tokens became right and none wrong.
  - *What is left, by cause* (counted on 2026-12-23 over the four samples, in TypeScript, TSX, JavaScript and JSX): 792 tokens drawn wrong.

    | What tells the right colour | Tokens | Projects | What they are |
    |---|---:|---:|---|
    | the line itself | 20 | 8 | `expect<[A] extends [B] ? true : false>()` 8; a library's name in `let a, document;` 3; `new X!(` 2; `extends X?.a` 2; `import.sync(` and `for await (async of` 2; `declare global` alone on its line 1; `set<T = any>(` 1; `Array.empty<number>,` 1 |
    | lines above | 41 | 9 | a later name of a `const` or `var` list over several lines 33; a method called `delete` or `catch` 4; the branches of a conditional type 2; `empty: never` 1; a string continued with `\` 1 |
    | lines below | 368 | 32 | type arguments that close further down and are not called 149, all in one project; parameters whose `=>` or `{` stands below 129; `extends A.B<` with its `>(` below 40; a function that ends in `}()` or `}.bind()` 17; a label alone on its line 12; a `<` or `>` whose partner is on another line 11; `x: (` 8; `require` with `.resolve(` below 2 |
    | another language | 363 | 3 | Flow syntax in `.js` files |

    Why they stay:

    - *The line itself.* Each shape occurs in one or two projects, and each rule makes loading and colouring slower for every file. The one that was built and measured, names in a
      `let` list, took 0.28% more instructions to load and 0.18% more to colour, for 3 tokens. A shape found in three projects is worth a rule.
    - *Lines above.* A region would have to stay open from line to line to remember them. While code is being typed such a region also stays open over lines that do not belong to it,
      and recolours them.
    - *Lines below.* A TextMate grammar reads a line without the ones that follow, so no rule can tell.
    - *Flow.* The JavaScript grammar does not have this syntax.
  - A file that is a template and not the language is left out, for both grammars: HTML with PHP, `<% %>`, `{% %}`
    or a front matter block, YAML with a value that opens with an unquoted `{{` (`isHtmlTemplate`, `isYamlTemplate`
    in `test/style-roles.ts`).
  - What is compared is what a theme *draws* (colour and font style), not scope names: two scopes a
    theme draws alike are equal, and a scope no theme has a colour for is plain text.
  - A token is wrong in a theme when it is drawn in none of the styles that theme gives the scopes
    stating what the token is. Which scopes those are, and why more than one where it is more than
    one, is the table `STATES` in [`test/style-roles.ts`](../test/style-roles.ts), the same for both
    grammars. Plain punctuation is never wrong; punctuation in a string's colour is.
  - Keywords have two colours in VS Code's default themes, and a keyword is right only in its own: that of
    `if` (Dark+ purple: `import`, `as`, `satisfies`, `type` in an import) or that of `const` (Dark+ blue: `typeof`,
    `in`, `of`, `import(…)`). Which one is what VS Code's own grammar gives the word at that place. Until
    22 December 2026 either colour was right for every keyword, which hid 14,298 tokens of the generated
    TypeScript grammar, 2,764 of TSX, 1,589 of JavaScript and 116 of JSX, and 20 of VS Code's own TypeScript grammar.
  - It is counted when it is wrong in VS Code's default dark or light theme, or in at least four of
    ten themes (Monokai, Solarized, GitHub, One Dark, Dracula, Night Owl and Catppuccin beside the two).
  - Dark Modern and Light Modern, the themes VS Code starts with, are not among the ten. They take their token
    colours from Dark+ and Light+ but have another colour for plain text, so in them the plain text inside
    `${…}` and JSX `{…}` differs from the plain text outside (`#D4D4D4` and `#CCCCCC`; `#000000` and `#3B3B3B`).
    That comes from the theme, and VS Code's own grammars get it as the generated ones do.
  - Not covered: the colours VS Code's language service adds later (semantic highlighting), and files
    the official parser rejects.
- **Tokens that one grammar draws wrong and the other does not, theme by theme** ([`test/style-kinds.ts`](../test/style-kinds.ts), `node test/style-kinds.ts ts`; TypeScript, TSX, JavaScript and JSX): the count
  above is lenient. It passes over a token that is wrong in up to three themes other than Dark+ and Light+, and takes several scopes for one role. This one compares the two grammars and counts
  a token when that happens in at least one of the ten themes, in one of two ways:
  - *lost*: the theme has a style for what the token is, the grammar does not reach it, and the other grammar does. `new` was in the colour of an operator in One Dark Pro, where it has one of its own.
  - *two looks*: a grammar draws the same thing in two styles, by the form it is written in alone.

  A difference where both looks are true (`this.a.b`: is `a` a property or an object?) is no fault of either, and what a region around the token colours is counted apart.
  VS Code's names decide what a word is, because the themes are written for them. `--cases`, the gate `highlighter/kinds-judge`, holds the judge to 62 places known to be right or wrong.

  The table with the figures is in the [results](RESULTS.md#conformance). What both grammars draw wrong is in neither, and that page says how much that is. By theme, the sum of the four languages over the four sets, on 2026-12-24:

  | Theme | Wrong only here, or in two colours: before | Now | VS Code's grammars |
  |---|---:|---:|---:|
  | Dark+ (Light+ the same) | 14,493 | 1,878 | 13,196 |
  | Monokai | 41,035 | 2,075 | 18,703 |
  | Solarized Dark | 399,823 | 1,092 | 17,393 |
  | GitHub Dark (GitHub Light the same) | 46,006 | 2,787 | 33,684 |
  | One Dark Pro | 66,805 | 4,972 | 23,865 |
  | Dracula | 72,581 | 2,078 | 18,579 |
  | Night Owl | 158,192 | 3,616 | 28,640 |
  | Catppuccin Mocha | 59,276 | 1,875 | 18,808 |

  *Left as they are*, with the tokens over the four sets and the projects they are in (a project counts once a set):

  | What | Tokens | Projects | Why |
  |---|---:|---:|---|
  | A constant that holds a function, when only the lines below say so: `const f = (` in TSX, JavaScript and JSX | 212 | | At the end of a line this begins a function in 200 of 414 places in TSX (48%), 6 of 40 in JavaScript and 6 of 37 in JSX, so a constant is the better guess there. In TypeScript it is 661 of 724 (91%), and the name is a function's since 2026-12-24 (`openParenIsFunction` in typescript.ts). `const f = <T>(` was one in 302 of 302, in all four. |
  | The same with the whole value on the next line (`const f =`) | 276 | | A TextMate grammar reads a line without the ones that follow. |
  | Many shapes of a few tokens each | 1,993 | 85 | None is worth a rule that every file pays for. |

  The first two are looked at again when a report names one.

  *A name in capitals* (`MAX_SIZE`) is a constant wherever it is used, since 2026-12-24. Before, it was a plain variable in `f({ A, B })`, `[A, B]` and `={A}`, 2,175 tokens in Dark+. The rule is wrong for `let { A, B } = c`, which declares names that can change, and it draws the
  `A` of a shorthand `{ A, B }` as a constant where VS Code's grammar draws it plain, 577 tokens.

  *The name before a `.`* (`a` in `a.b`) is `variable.other.object` since 2026-12-24, as in VS Code's grammar. In One Dark Pro 490,529 more tokens have the colour VS Code gives them. It was left out at first for its price, over
  the 1.0% (nine files together) and 1.8% (the dearest file) more instructions to colour that we allowed. For this one we allow 1.3% and 2.5%. It takes 0.46% and 2.13%, and 0.54% to load, where the usual bar is 0.3%: that is paid once for each file type opened.
  A name whose `.` stands on the next line stays a plain variable, 2,241 tokens in One Dark Pro. And a variable called `as` or `constructor` before a `.` stays plain in One Dark Pro, as does `require` in TypeScript: with a few others about 180 tokens. The ways we found to tell those cost more to load than they are worth.
  A name in capitals before a `.` keeps the name of a constant. With VS Code's `variable.other.constant.object`, `FOO.bar` had a second look in Dracula and Catppuccin Mocha, 7,306 tokens each in TypeScript alone.

  <a id="other-colours"></a>
  *In another colour than VS Code's, right or wrong*, tokens of 14,028,906 over the four sets, counted on 2026-12-24 without a judge. In the first four rows many of them are places where VS Code's grammar has lost its way:

  | Theme | Tokens | The largest group |
  |---|---:|---|
  | Dark+ (Light+ 25,150) | 25,151 | names of types, 3,431, of which the judge finds VS Code's colour wrong in 3,370 |
  | Monokai | 31,866 | parameters, 4,058, VS Code's wrong in 3,955 |
  | GitHub Dark (GitHub Light the same) | 63,141 | the `.` before a member, 12,936, VS Code's wrong in all |
  | Dracula | 129,314 | names of types, 80,293, VS Code's wrong in 80,244 |
  | Solarized Dark | 29,455 | parameters, 4,160, VS Code's wrong in 3,838 |
  | One Dark Pro | 145,926 | the `b` of `a.b.c`, 116,445: `variable.other.property` here, `variable.other.object.property` there |
  | Catppuccin Mocha | 120,507 | among them `(` and `)` around a type, about 6,000 each: a bracket's colour here, that of the whole annotation there |
  | Night Owl | 1,897,371 | the `{` and `}` of blocks and objects, 221,872, then constants, commas and names; VS Code's grammar draws nearly all of these in the colour of the region around them, and the judge finds that wrong |

  *Drawn otherwise than by VS Code's grammar on purpose*: a member, a parameter or a variable whose type is a function in brackets, `when?: ((a: A) => B) | undefined`, has the colour of a function,
  as one with the bare type has. That is 534 names over the four sets. And `const a: B = function () { … }()` is drawn as a function though it holds what the call returns, because the call may stand many lines below.
- **Regions that did not end** ([`test/style-leaks.ts`](../test/style-leaks.ts)): a TextMate grammar opens a
  region for a string, a type or a function's head, and closes it by a pattern. At every statement, class,
  object, enum and type member, `case` and element child that starts a line, the regions still open are compared
  with the official parser's tree: a region may be open there only when what it was opened for still goes on.
  Any other is counted once, for both grammars in the same way, whether or not a theme shows it.
  "Looked for at" is the number of those places. HTML and YAML have no statements to look at.
  The gate `highlighter/real-code-style` allows none in the generated grammars on its files.
- **Code being typed** ([`test/style-typing.ts`](../test/style-typing.ts), not in the table): an unfinished line is put into
  a file (`const a = b /`, `foo(`, `<div className=`), and the untouched lines below it are compared with how the same
  grammar drew them before. The gate `highlighter/real-code-style` counts the edits that change more than three
  of them; `npm run metric:style:ts` prints the count for both grammars. RESULTS.md's table is that count over the four sets
  (`--unseen`, `--third`, `--fourth`), files under 60,000 characters, 12 edits a file at most, 2026-12-24: of 176,940 edits in the four script languages 6.9 % change more than three lines
  below with the generated grammars and 23.6 % with VS Code's; 4.5 % and 20.7 % change everything to the end of the file.
  `node test/style-grade.ts --typing` counts it kind of edit by kind of edit, against
  [`test/style-typing-record.json`](../test/style-typing-record.json), and names the kinds after which VS Code's grammar changes fewer lines.
- The table is regenerated by the `readme-bench` workflow (`npm run coverage:table`) on
  pinned inputs; see [TESTING.md](TESTING.md). `npm run metric:style:ts` prints, for one grammar, the most
  frequent wrong tokens of both sides with an example of each.

Until December 2026 the highlighter column compared scope *names* with a list of accepted ones, on
parser test suites and hand-written snippets, and gave the generated grammars 94% to 100%. It counted
`entity.other.property`, which no theme colours, as a right scope for a property, and it graded only
the first character of a token, so a comment drawn as plain text from its second word on was right. The
numbers of the two measures cannot be compared.

### What is drawn wrong (2026-12-22)

Share of all tokens, generated grammar, with the official grammar's in brackets where it is over 0.1%:

| | TypeScript | TSX | JavaScript | JSX |
|---|---:|---:|---:|---:|
| types drawn as values and values as types | 0.3% | 0.2% | | |
| names: parameters, enum members, calls with type arguments | 0.2% | 0.2% (0.2%) | 0.1% | 0.1% |
| punctuation inside `${…}`, in GitHub's themes, which colour a whole template as a string | | 0.1% | | |

Until 2026-12-22 the largest causes were the name after a `.`, drawn as plain text (1.6% to 4.9% of all tokens),
TypeScript code swallowed by a string that never ends (0.5%), JSX in `.js` files, which the JavaScript grammar did
not know (with the code its text swallowed, 4% of them), and the brackets inside `${…}` (0.1% to 0.2%).

For a few hours on 2026-12-22 the table also counted 4% to 8% of TSX and JSX tokens, in both grammars, as
wrong for being inside `{…}`. They were not: Light+ writes its plain black as `#000000` and, for embedded code,
as `#000000ff`, and the measure compared the text. It now compares the colours.

A known gap in TSX and JSX: an element whose `<` ends its line, with the name on the next one, is not read as an element,
so its name, its attributes and its text have the colours of code. VS Code's grammar has the same gap.

A limit in TypeScript: the word of a built-in type alone on its line, as `never,` below `Html.Element<` or `symbol,` below `f(a,`, is a
type or a variable by the bracket above it. While that bracket is half typed the word is drawn as a variable. And a value with such a
name behind a colon, as in `{ a: symbol }`, is drawn as a type.

In YAML, 170 of the 197 wrong tokens are the lines after one block scalar form (three files). In HTML the
two grammars have three and two wrong tokens in 393 files.

The baselines are the *maintained* official grammars where they exist: JS/TS use Microsoft's
[TypeScript-TmLanguage](https://github.com/microsoft/TypeScript-TmLanguage); YAML uses
[RedCMD/YAML-Syntax-Highlighter](https://github.com/RedCMD/YAML-Syntax-Highlighter), which
VS Code switched to ([microsoft/vscode#232244](https://github.com/microsoft/vscode/pull/232244)), all as VS Code 1.151.1 bundles them;
HTML's baseline is the unmaintained [textmate/html.tmbundle](https://github.com/textmate/html.tmbundle)
and XML's is converted from [atom/language-xml](https://github.com/atom/language-xml), an archived
repository: the #203212 cases Monogram targets.

### XML on real files

XML is not in the table above: it is graded another way. Every non-blank character of a file
[`xml.ts`](../xml.ts) parses has a role in the tree (a tag's name, an attribute's value, a declaration's
keyword, …), and a grammar is wrong where its scopes are of another class than the role's
([`test/xml-scopes.ts`](../test/xml-scopes.ts); the tree itself is compared with expat's by
[`test/xml-conformance.ts`](../test/xml-conformance.ts)). Both grammars get the same classes, and a
difference of scope name inside one class counts for neither.

Every XML-family file of the repository (xml, svg, csproj, props, targets, xaml, xsd, resx, xlf, …) up to
300 KB:

| Repository | Files | Characters | Monogram: wrong | VS Code 1.151.1: wrong | What the official one gets wrong |
|---|---|---|---|---|---|
| apache/maven 3.9.9 | 623 | 836,703 | 0 | 0 | |
| dotnet/msbuild v17.12.6 | 286 | 10,619,717 | 0 | 0 | |
| microsoft/vscode 1.105.0 (mostly svg) | 83 | 999,163 | 0 | 316 | `PUBLIC` and both strings of a one-line `<!DOCTYPE svg PUBLIC …>` are plain |
| microsoft/WPF-Samples 0cf35646 | 1,255 | 4,067,335 | 0 | 2 | the `/>` of a tag is plain |
| tabler/tabler-icons v3.24.0, every tenth icon | 595 | 425,200 | 0 | 0 | |

So on ordinary files the two are equal, and a reader sees a difference in a file with a DOCTYPE. The
filed bugs below are where the official grammar loses the rest of a document. Eight more files are
not XML (seven of Maven's tests are broken on purpose, one WPF sample lacks a closing quote) and have no
tree to grade by.

### Git config on real files

The same measure for git's configuration ([`gitconfig.ts`](../gitconfig.ts),
[`test/gitconfig-scopes.ts`](../test/gitconfig-scopes.ts)): VS Code colours these files with its ini grammar
(textmate/ini.tmbundle). The tree is compared with what git reads from the same file, entry by entry
([`test/gitconfig-conformance.ts`](../test/gitconfig-conformance.ts)). An unquoted value counts as right both
as a string (ours) and plain (the ini grammar's).

| Files (as of 2026-12-22) | Files | Characters | Monogram: wrong | VS Code 1.151.1: wrong | What the official one gets wrong |
|---|---|---|---|---|---|
| `.gitmodules` of public projects (rust, pytorch, boost, linguist, …) | 43 | 237,020 | 0 | 0 | |
| `.gitconfig` of public dotfiles, and GitAlias/gitalias | 19 | 99,371 | 0 | 8,252 | 5,599 in quoted values and 460 in plain ones: an escaped quote ends the string, so the rest of an alias is plain, or a comment from its `;` or `#` on, or an entry's name (`--pretty=`); 2,193 in escapes, 1,558 of which it only draws as the string around them |
| libgit2's config fixtures | 21 | 1,805 | 0 | 192 | a string left open colours the lines below; `]` in a subsection ends the header; a name without `=` is plain |

One more fixture is not git configuration, for git either. `;` and `#` start a comment in the middle of a
line in both grammars, as in git, and not in the ini dialects two of the bundle's bug reports are about.

## Every bug filed against the official grammar

Take the bugs reported against each *hand-written* official grammar and ask whether the
*derived* grammar solves them, and which **both** still get wrong (the shared frontier neither
reaches today). The region below is generated by `npm run bench:issues`
([`test/issue-table.ts`](../test/issue-table.ts)), which also writes its first line into the
README.

<!-- issues:start -->
<!-- generated by `npm run bench:issues` — do not edit by hand -->
_Each hand-written **official** grammar vs Monogram's **derived** one, on the bugs filed against it: **TypeScript 26/26** (official 11/26) · **TSX 11/11** (official 5/11) · **HTML 20/20** (official 13/20) · **YAML 8/8** (official 8/8) · **XML 10/10** (official 6/10) · **Git config 5/5** (official 0/5). Per-issue detail in `docs/HIGHLIGHTER-EVIDENCE.md`, auto-generated by `npm run bench:issues`._

#### TypeScript
| issue | Monogram | official |
|---|:--:|:--:|
| [#1050](https://github.com/microsoft/TypeScript-TmLanguage/issues/1050) — typeof y < string is a relational operator not generic (cascade victim intact) | ✓ | · |
| [#978](https://github.com/microsoft/TypeScript-TmLanguage/issues/978) — typeof x < string then function (cascade victim intact) | ✓ | · |
| [#859](https://github.com/microsoft/TypeScript-TmLanguage/issues/859) — as cast inside < > comparison | ✓ | · |
| [#1020](https://github.com/microsoft/TypeScript-TmLanguage/issues/1020) — new Map<number, number>; (no parens) | ✓ | · |
| [#855](https://github.com/microsoft/TypeScript-TmLanguage/issues/855) — new Map</* comment */string, IArgs>() | ✓ | · |
| [#853](https://github.com/microsoft/TypeScript-TmLanguage/issues/853) — throw /foo/ is regex | ✓ | · |
| [#804](https://github.com/microsoft/TypeScript-TmLanguage/issues/804) — /[a\-b]/g char class recognized | ✓ | · |
| [#1021](https://github.com/microsoft/TypeScript-TmLanguage/issues/1021) — regex with the v (unicode-sets) flag is recognized | ✓ | · |
| [#1025](https://github.com/microsoft/TypeScript-TmLanguage/issues/1025) — for-of without surrounding space keeps `of` a keyword | ✓ | · |
| [#815](https://github.com/microsoft/TypeScript-TmLanguage/issues/815) — a class method named `new` is a method name, not the operator | ✓ | · |
| [#994](https://github.com/microsoft/TypeScript-TmLanguage/issues/994) — JSDoc `@template [Output=Value]` default — Monogram colors the param name, official misses it | ✓ | · |
| [#891](https://github.com/microsoft/TypeScript-TmLanguage/issues/891) — `from` as an ordinary variable is not a keyword | ✓ | · |
| [#814](https://github.com/microsoft/TypeScript-TmLanguage/issues/814) — `a instanceof B & c` keeps the operand a value, not a type | ✓ | · |
| [#950](https://github.com/microsoft/TypeScript-TmLanguage/issues/950) — default import named `type` — the binding is a variable, not the `type` keyword | ✓ | · |
| [#1058](https://github.com/microsoft/TypeScript-TmLanguage/issues/1058) — `import defer` should scope `defer` as a keyword | ✓ | · |

<details><summary>… and 11 more both grammars already handle (✓ / ✓)</summary>

| issue | Monogram | official |
|---|:--:|:--:|
| [#1063](https://github.com/microsoft/TypeScript-TmLanguage/issues/1063) — /\cJ/ control char escape | ✓ | ✓ |
| [#869](https://github.com/microsoft/TypeScript-TmLanguage/issues/869) — x in obj ? x : fallback ternary works | ✓ | ✓ |
| [#736](https://github.com/microsoft/TypeScript-TmLanguage/issues/736) — obj.example() method gets entity.name.function | ✓ | ✓ |
| [#770](https://github.com/microsoft/TypeScript-TmLanguage/issues/770) — function call parens are brackets | ✓ | ✓ |
| [#788](https://github.com/microsoft/TypeScript-TmLanguage/issues/788) — optional chaining ?. is the optional accessor | ✓ | ✓ |
| [#881](https://github.com/microsoft/TypeScript-TmLanguage/issues/881) — `override` modifier on a method is storage.modifier | ✓ | ✓ |
| [#1066](https://github.com/microsoft/TypeScript-TmLanguage/issues/1066) — triple-slash reference directive is a comment | ✓ | ✓ |
| [#992](https://github.com/microsoft/TypeScript-TmLanguage/issues/992) — casting to a type named `type` does not break highlighting | ✓ | ✓ |
| [#1027](https://github.com/microsoft/TypeScript-TmLanguage/issues/1027) — nested generic `>>` closes two type-arg lists, not a shift | ✓ | ✓ |
| [#956](https://github.com/microsoft/TypeScript-TmLanguage/issues/956) — `as const satisfies Foo` colors the satisfies keyword and the type | ✓ | ✓ |
| [#907](https://github.com/microsoft/TypeScript-TmLanguage/issues/907) — `typeof x extends string ? 1 : 2` conditional-type ternary | ✓ | ✓ |

</details>

#### TSX
| issue | Monogram | official |
|---|:--:|:--:|
| [#967](https://github.com/microsoft/TypeScript-TmLanguage/issues/967) — generic arrow with a default type in `.tsx` | ✓ | · |
| [#979](https://github.com/microsoft/TypeScript-TmLanguage/issues/979) — `const` modifier on a type parameter in `.tsx` | ✓ | · |
| [#1042](https://github.com/microsoft/TypeScript-TmLanguage/issues/1042)/[#990](https://github.com/microsoft/TypeScript-TmLanguage/issues/990) — default generic arrow function in `.tsx` | ✓ | · |
| [#627](https://github.com/microsoft/TypeScript-TmLanguage/issues/627) — member-expression JSX tag name | ✓ | · |
| [#1033](https://github.com/microsoft/TypeScript-TmLanguage/issues/1033) — generic arrow with a default + destructured param in `.tsx` | ✓ | · |
| [#825](https://github.com/microsoft/TypeScript-TmLanguage/issues/825) — `<` and tag name on separate lines | ✓ | · |

<details><summary>… and 5 more both grammars already handle (✓ / ✓)</summary>

| issue | Monogram | official |
|---|:--:|:--:|
| [#794](https://github.com/microsoft/TypeScript-TmLanguage/issues/794) — non-null `!` then `/` (division) in a JSX-attribute object | ✓ | ✓ |
| [#585](https://github.com/microsoft/TypeScript-TmLanguage/issues/585) — `//` line comment inside a JSX open tag | ✓ | ✓ |
| [#754](https://github.com/microsoft/TypeScript-TmLanguage/issues/754) — JSX element right after a `/**/` block comment | ✓ | ✓ |
| [#667](https://github.com/microsoft/TypeScript-TmLanguage/issues/667) — arrow function + ternary inside a JSX attribute | ✓ | ✓ |
| [#624](https://github.com/microsoft/TypeScript-TmLanguage/issues/624) — JSX element in an array after a template-literal attribute | ✓ | ✓ |

</details>

#### HTML
| issue | Monogram | official |
|---|:--:|:--:|
| [tmbundle#118](https://github.com/textmate/html.tmbundle/issues/118) — trailing `/` in an unquoted URL value | ✓ | · |
| [tmbundle#108](https://github.com/textmate/html.tmbundle/issues/108) — nested `<svg>` is a valid tag, not flagged invalid | ✓ | · |
| [tmbundle#113](https://github.com/textmate/html.tmbundle/issues/113) — `//` in an `onclick=` JS string read as a comment | ✓ | · |
| [tmbundle#104](https://github.com/textmate/html.tmbundle/issues/104) — mixed-case `onChange=` event handler still reads as JS | ✓ | · |
| [tmbundle#88](https://github.com/textmate/html.tmbundle/issues/88) — inline `style=` value embeds CSS | ✓ | · |
| [tmbundle#65](https://github.com/textmate/html.tmbundle/issues/65) — `<` of `</script>` is HTML punctuation, not `source.js` | ✓ | · |
| [tmbundle#74](https://github.com/textmate/html.tmbundle/issues/74) — `<` of `</style>` is HTML punctuation, not `source.css` | ✓ | · |

<details><summary>… and 13 more both grammars already handle (✓ / ✓)</summary>

| issue | Monogram | official |
|---|:--:|:--:|
| [tmbundle#124](https://github.com/textmate/html.tmbundle/issues/124) — slash in unquoted value `foo/` | ✓ | ✓ |
| [vscode#140360](https://github.com/microsoft/vscode/issues/140360) — `/` inside an unquoted value (path) | ✓ | ✓ |
| [tmbundle#84](https://github.com/textmate/html.tmbundle/issues/84) — tag name a prefix of a sibling (`<i>`/`<input>`) | ✓ | ✓ |
| [tmbundle#117](https://github.com/textmate/html.tmbundle/issues/117) — SVG camelCase tag name | ✓ | ✓ |
| [tmbundle#122](https://github.com/textmate/html.tmbundle/issues/122) — `<` inside a quoted attr value | ✓ | ✓ |
| [vscode#130284](https://github.com/microsoft/vscode/issues/130284) — `>` inside a quoted attr value does not close the tag early | ✓ | ✓ |
| [tmbundle#97](https://github.com/textmate/html.tmbundle/issues/97) — whitespace (incl. a line feed) before `>` in a raw-text end tag | ✓ | ✓ |
| [tmbundle#81](https://github.com/textmate/html.tmbundle/issues/81) — character entity `&amp;` in text | ✓ | ✓ |
| [tmbundle#102](https://github.com/textmate/html.tmbundle/issues/102) — `<style>` element CSS is tokenized, not a flat blob | ✓ | ✓ |
| [tmbundle#50](https://github.com/textmate/html.tmbundle/issues/50) — `onclick=` event-handler value is colored as JS | ✓ | ✓ |
| [tmbundle#85](https://github.com/textmate/html.tmbundle/issues/85) — `//</script>` on its own line still closes the script | ✓ | ✓ |
| [tmbundle#51](https://github.com/textmate/html.tmbundle/issues/51) — self-closing `/` is tag punctuation | ✓ | ✓ |
| [tmbundle#82](https://github.com/textmate/html.tmbundle/issues/82) — a `/>`-style `<script src=… />` does NOT self-close — its body is the script content | ✓ | ✓ |

</details>

#### YAML
_No asymmetries — both grammars handle all 8 filed bugs below._

<details><summary>… and 8 more both grammars already handle (✓ / ✓)</summary>

| issue | Monogram | official |
|---|:--:|:--:|
| [vscode#170032](https://github.com/microsoft/vscode/issues/170032) — document markers `---` / `...` are document structure, not stray punctuation | ✓ | ✓ |
| [atom/language-yaml#114](https://github.com/atom/language-yaml/issues/114) — a `#` in a block-scalar body is content, not a comment | ✓ | ✓ |
| [tmbundle#38](https://github.com/textmate/yaml.tmbundle/issues/38) — a block scalar with leading/internal EMPTY lines stays one string region | ✓ | ✓ |
| [tmbundle#18](https://github.com/textmate/yaml.tmbundle/issues/18) — JSON-ish punctuation (`{`/`}`) and a tab indicator inside a block scalar stay content | ✓ | ✓ |
| [johnsoncodehk/monogram#12](https://github.com/johnsoncodehk/monogram/issues/12) — an anchor `&a` in explicit-key (`?`) position is still an anchor | ✓ | ✓ |
| [johnsoncodehk/monogram#12](https://github.com/johnsoncodehk/monogram/issues/12) — a bare `?` opening an explicit multi-line sequence key is the map-key indicator | ✓ | ✓ |
| [atom/language-yaml#119](https://github.com/atom/language-yaml/issues/119) — an escape inside a double-quoted KEY is highlighted | ✓ | ✓ |
| [tmbundle#39](https://github.com/textmate/yaml.tmbundle/issues/39) — a plain scalar resolving to `null` is lexically a string that resolves to a constant | ✓ | ✓ |

</details>

#### XML
| issue | Monogram | official |
|---|:--:|:--:|
| [vscode#58076](https://github.com/microsoft/vscode/issues/58076) — a comment that ends in `--->` ends there | ✓ | · |
| [atom#91](https://github.com/atom/language-xml/issues/91) — a `--` in a comment does not run it to the end of the file | ✓ | · |
| [atom#89](https://github.com/atom/language-xml/issues/89) — `<!ELEMENT` is highlighted | ✓ | · |
| [atom#89](https://github.com/atom/language-xml/issues/89) — `<!ATTLIST` is highlighted | ✓ | · |

<details><summary>… and 6 more both grammars already handle (✓ / ✓)</summary>

| issue | Monogram | official |
|---|:--:|:--:|
| [atom#84](https://github.com/atom/language-xml/issues/84) — the text after a `--` in a comment is still comment | ✓ | ✓ |
| [atom#58](https://github.com/atom/language-xml/issues/58) — an attribute at the start of a line | ✓ | ✓ |
| [atom#81](https://github.com/atom/language-xml/issues/81) — white space around `=` | ✓ | ✓ |
| [atom#81](https://github.com/atom/language-xml/issues/81) — an attribute name before ` =` | ✓ | ✓ |
| [atom#79](https://github.com/atom/language-xml/issues/79) — a CDATA section over lines | ✓ | ✓ |
| [textmate/xml.tmbundle#1](https://github.com/textmate/xml.tmbundle/issues/1) — digits in an attribute name after a prefix | ✓ | ✓ |

</details>

#### Git config
| issue | Monogram | official |
|---|:--:|:--:|
| [tmbundle#3](https://github.com/textmate/ini.tmbundle/issues/3) — an apostrophe in a value does not open a string: the next entry | ✓ | · |
| [tmbundle#3](https://github.com/textmate/ini.tmbundle/issues/3) — an apostrophe in a value: the next section | ✓ | · |
| [tmbundle#4](https://github.com/textmate/ini.tmbundle/issues/4) — an apostrophe in a value: the comment below | ✓ | · |
| [tmbundle#5](https://github.com/textmate/ini.tmbundle/issues/5) — an escaped quote does not end a string: the next entry | ✓ | · |
| [tmbundle#5](https://github.com/textmate/ini.tmbundle/issues/5) — an escaped quote does not end a string: the text after it | ✓ | · |
<!-- issues:end -->

<sub>A sampled ledger of real tracker issues, not an exhaustive audit. Run `npm run bench:issues` to regenerate (needs the official grammars: `node test/real-code.ts --fetch`). Sources: [`test/issue-cases.ts`](../test/issue-cases.ts), [`test/html-issue-cases.ts`](../test/html-issue-cases.ts).</sub>

## The ceiling, and the bar for claiming it

The **only-Monogram** wins above are all disambiguations that are *TextMate-expressible but
infeasible to hand-write*: a parser supplies the pattern a human can't reliably guess. The
**both-miss** cases are ones neither grammar gets *today*, not, by default, ones TextMate
*can't*.

"TextMate can't express X" is a claim to be **proven from the model**, not asserted. TextMate
is a line-oriented matcher whose only cross-line memory is a finite stack of scope contexts,
so a proof exhibits an X whose correct highlighting provably needs memory that model lacks:
unbounded lookback to a token that is not an enclosing context.

A failed *attempt* to derive a pattern is not such a proof: a cleverer pattern may exist.
Most "impossible for TextMate" folklore is exactly this error; the multiline and
nested-generic cases turn out TM-expressible once a parser supplies the pattern, which is why
the derived grammar gets them right. Where a construct provably exceeds the model, the
derived **tree-sitter** target, a real parser over the whole tree, resolves it.

## tree-sitter

The derived `queries/highlights.scm` is structural, read off the grammar's rules. Gate
`npm run gate:tree-sitter` ([`test/tree-sitter-bench.ts`](../test/tree-sitter-bench.ts), CI job
`treesitter`) grades token-family accuracy against a neutral `tsc` oracle over the
documented-bug corpus, and fails unless the derived grammar is at least 90% and at least the
official tree-sitter grammar. Last run (CI on `3a18a69`): Monogram 96.3%, official 92.5%.

The other derived packages are checked in the same job: every `queries/*.scm` of every
grammar must compile against its wasm ([`test/tree-sitter-queries.ts`](../test/tree-sitter-queries.ts));
every TS / JS dialect parses its corpora, synthetic and real code (TypeScript's own `src/` at the
pinned `TS_REPO_SHA`, test262's syntax tests at `test/test262.sha`), against the interpreter's
verdicts, with every disagreement and its class pinned in
[`test/tree-sitter-record.txt`](../test/tree-sitter-record.txt)
([`test/tree-sitter-verdicts.ts`](../test/tree-sitter-verdicts.ts); any movement fails). On the real code
the trees are compared too: in every file both parse without ERROR, tree-sitter's expression spans
against the interpreter's, recorded per corpus as totals and as the differing files by the class of
their first difference (`spans` entries: a wrong tree with no ERROR, which no verdict sees). On
`1fc7c47`: TypeScript `src` 314 of 691 files span-equal (1,346 interpreter spans missing, 7,582
extra), test262 15,780 of 22,580 (46 missing, 8,189 extra); the first difference is a declaration
built as an expression statement in 363 and 6,651 files, a block built as an object literal in 9 and
85, an arrow body built as one in 2 and 9. Both come from the zero-width line-end token
(`asi()`'s `}` / end-of-input / line-break arms): in the state after `function f() {}` it is valid for
the expression-statement reading, the scanner returns it, and with it as the lookahead the
declaration has no action, so the choice is made by the lexer and GLR never sees two readings.
Negative dynamic precedence on every alternative holding a dropped lookahead was measured against
this (CI, 2026-11-23) and dropped: it moved TypeScript `src` from 308 to 310 span-equal files, cost
+7.7% states (9,993 to 10,765) and +1.2 MB of `parser.c`, and built four operator pairs wrongly
(`a as T | d`: the union arm's dropped `not('|')` lost to bitwise `|`). What the grammar says is a
lookahead at the FIRST token, and so it is rendered (`planStartMarkers`): a dropped `not(X)` at the
start of an alternative becomes a zero-width start marker the scanner returns where X follows,
standing optionally before every other alternative that can start that way, so the excluded reading
dies at its first token (the marker is decided before the line-end token). With it (CI, 2026-11-24):
TypeScript `src` 655 of 692 span-equal (3 missing, 299 extra), test262 22,533 of 22,582 (8 missing,
77 extra), the three classes above at zero, for +2.4% TypeScript states (9,971 to 10,210, `parser.c`
12.6 to 13.0 MiB). Rendering also the TypeScript guards of zero-width arms (the function body-or-asi
`[not('{'), asi()]`) cost about 750 states more for no tree change seen: they stay recorded. And the job summary
records, per grammar, `tree-sitter generate` wall and CPU time, peak memory and the
`parser.c` state and symbol counts (report-only baselines for changes to the tree-sitter
generator).

Operator precedence: tree-sitter's precedence numbers are the binding powers of the shared analysis
(`analyzeGrammar` in `src/grammar/grammar-analysis.ts`, the table the interpreter and the portable printers
read): an operator's left binding power, a prefix operator's right one, and a `ledPrec` continuation
(`?:`, `in`, `instanceof`, `as`, `satisfies`) its connector's; a continuation whose last operand is read
whole (the conditional's last branch, `as T`'s type) leaves that step unprecedenced, so the operators
after it shift into it. `test/tree-sitter-verdicts.ts` parses `a OP1 c OP2 d` for one operator per level and
every connector, nested both ways, with every prefix and postfix operator, and where both accept
compares tree-sitter's expression spans with the interpreter's; the pairs still bracketed differently
are recorded as `brackets` entries. Two classes remain: `yield a OP c` (the precedence table's prefix `yield` beside the
`yield` expression arm; it stays until that entry's overlap with the arm is resolved in the engine) and,
in TypeScript, `type-arguments-lt-over-relational` (13 pairs: `-a < c`, `typeof a < c`, `a < c < d`,
`a in c < d`), built as `-(a < c)`. After `- a` with `<` next, one parse state holds three actions:
reduce the prefix operator (binding power 29), shift the relational `<` (20) and shift the
type-argument `<` (the continuations' 36). A reduce between the two shifts is unresolved, so the
declared `[expr]` conflict forks: one fork reduces and reads `(-a) < c`; the other shifts, and since
the shift carries the relational item with the type-argument one, it reads `-(a < c)` once the type
arguments fail at `;`. Both trees hold the same productions, so dynamic precedence (a sum over the
tree) cannot prefer one, and tree-sitter's tie-break picks the second. Neither number can move: a
type-argument `<` below the prefix level builds `(a + f)<T>(x)` for `a + f<T>(x)`, a relational `<`
above it builds `a + (b < c)`. Telling the two `<` apart needs a different token where both are valid,
decided as tsc and the interpreter decide it (a speculative type-argument list, then the next token);
a scanner cannot run the Type grammar, and an approximate scan is not taken. A binary left operand
(`a - b < c`, `a * b < c`) forks the same way, but there the tie-break happens to pick the
interpreter's tree. The official `tree-sitter-typescript` (0.23.2) declares the same kind of GLR
conflicts (call / instantiation / binary / unary) and no scanner token: it reads `-a < c` right, but
`a < c < d` and `a in c < d` wrongly as ours does, and `a + f<T>(x)` as `(a + f)<T>(x)`.

Overlapping readings: two more corpora compare spans, `type arguments` (calls with type arguments
beside the relational readings, TypeScript and TSX) and `new arguments` (an arm's optional arguments
beside a call on the arm without them, every JS / TS dialect). Where two readings of the same tokens
overlap, the generator renders the interpreter's order (`overlapOrder` in `src/editor/gen-tree-sitter.ts`):
the LED loop tries the continuations in grammar order before any operator, the first that matches
winning, and a NUD takes its longest match. So a continuation that is a strict prefix of an earlier one
(the instantiation `f<T>` beside the typed call `f<T>(x)`), whose own lookahead excludes every token
the earlier one continues with, is right-associative: the shift into the earlier one wins (left, it
reduced before `(` and built `(f<T>)(x)`). A continuation whose connector is also an operator (`<`) and
that ends in no dropped lookahead carries dynamic precedence 1, so where GLR also reads the operator
(`f<T>(x)` as `(f < T) > (x)`) the continuation wins; the instantiation, whose lookahead the rendering
drops, gets none (`f<T> + x` stays relational, as the interpreter reads it). And an arm's trailing
optional part that can begin like a continuation carries more dynamic precedence than any
continuation, nested parts adding up, so the arm's longest match outweighs the arm without it
followed by that continuation: `new C(x)` (it was `(new C)(x)` at statement level, `x = new C(x).y`
in JavaScript), `new C<T>(x)`, `new C<T>`, `new class {}()`, `import<T>(x)`. A static shift would be
wrong there: `new C < d` is `(new C) < d` (the official grammar reads it with a MISSING `>`). Two
entries remain: `new new C()()`, whose inner `new` is an arm of the `new` target rule, outside the
Pratt rule, so its arguments and the outer call tie and the tie-break gives them to the call; and in
TSX `a?.<T>(x)`, which tree-sitter parses and the interpreter rejects. The `operator pairs` corpus records over-acceptances, not defects of the
bracketing: an assignment whose target is not a LeftHandSideExpression (`a + c = d;`, `-a = c;`,
`a++ ??= c;`) and a unary operand of `**` (`-a ** c;`) parse in tree-sitter (59 JavaScript and 63
TypeScript pairs), since its CFG has no assignment-target or `noUnaryLhs` condition.

A tree-sitter grammar is a CFG and has no lookahead, so the grammar's zero-width assertions
(`not`, `sameLine`, `noCommentBefore`, `noMultilineFlowBefore`, `notLeftLeaf`) are rendered
exactly only where a rewrite exists and are otherwise dropped. The generator records every
occurrence with its class ([`test/tree-sitter-assertions.ts`](../test/tree-sitter-assertions.ts),
also in the summary of the CI `gates` job that runs it): `lowered` and `vacuous` are exact (FIRST/FOLLOW prove the
assertion always holds where the CFG reaches it). Every other class marks a place where the
generated grammar may accept more than the grammar does. The class names the lowering that would
make it exact: `scanner` (a line-terminator, comment or flow-state condition, for an external
scanner token), `reserved` (keywords excluded right before the word token whose set is not
rendered), `lookahead1` (a one-token lookahead over any other continuation),
`lookahead` (several tokens or a nested assertion) and `left-context` (a predicate on the left
operand). `reserved-set` is rendered: keywords excluded right before the word token become a
tree-sitter `reserved` word set on that token. tree-sitter applies one set per parse state (the
highest id), so the sets are a chain from most to least reserving and every unguarded word
position carries the empty last set. Where a guarded and a less guarded position share a state,
the less reserving reading wins, so the rendering never rejects more than the grammar; it is
exact in every other state, and so not counted exact: on CI's reserved-word corpus (`test/tree-sitter-verdicts.ts`)
the shared-state witnesses `x = { if };` (beside `x = { if: 1 }`), `import { if } from "m";` (beside
`import { if as x }`) and `const { default } = o;` (beside `{ default: d }`) stay accepted, while
`var if`, `function return() {}`, `catch (this)`, `x = y + break;` and the rest are rejected. Reserved
word sets exist only in ABI 15, which `tree-sitter generate` emits only for a package with a
`tree-sitter.json` (generated beside grammar.js); a word no rule writes (JS `enum`) gets a token rule
of its own, since tree-sitter reserves only tokens. Recorded on `5a6c557`, before `reserved-set` (item 1b moved js / jsx
41 and ts / tsx 63 occurrences from `reserved` to `reserved-set`; 2 stay, `not("new")` and
`not("super")`, whose sets are not in the chain):

| grammar | total | lowered | vacuous | scanner | reserved | lookahead1 | lookahead | left-context |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| javascript | 121 | 0 | 6 | 27 | 43 | 37 | 8 | 0 |
| typescript | 421 | 0 | 60 | 92 | 65 | 133 | 69 | 2 |
| javascriptreact | 123 | 0 | 6 | 29 | 43 | 37 | 8 | 0 |
| typescriptreact | 423 | 0 | 60 | 94 | 65 | 133 | 69 | 2 |
| yaml | 23 | 1 | 0 | 16 | 0 | 6 | 0 | 0 |

## Dialects and other editors

Measures of what the generators do for a grammar that is not one of the six committed ones.
They are records, not targets; each moves only with a generator change that says why.

- [`test/textmate-dialect.ts`](../test/textmate-dialect.ts): scope assertions on an element dialect that is
  not React ([`test/fixtures/elementdialect.ts`](../test/fixtures/elementdialect.ts): `@if` /
  `@each` directive keywords beside an `@name` annotation token, directive regions, dynamic
  tags, a `<style>` body), on one whose tags hold what JSX's do not
  ([`test/fixtures/attrdialect.ts`](../test/fixtures/attrdialect.ts): names with a sigil, keywords,
  arguments, code and elements as values), and on element grammars whose rule names, tag-name
  scope and conventions are not JSX's. A row the generator does not meet yet is expected-fail with
  its reason; the gate fails when a passing row breaks and when an expected-fail row starts
  passing. No row is expected-fail today (`86f6530` had 19).
- Captures that carry `patterns`, per committed grammar (VS Code accepts them; Sublime Text
  rejects a grammar that has any), counted on `86f6530`: typescript and javascript 0,
  typescriptreact and javascriptreact 5 each (dotted JSX tag names), html 32, yaml 22. (The
  count was a pinned gate with no decision attached; it was retired.)

## Known differences from the official highlighter

Two things the generated HTML grammar leaves plain, because the standard calls them parse errors and the parser refuses them
(docs/CORRECTNESS.md, "Known gaps: HTML"):

- From the first `=` inside an unquoted value to the value's end (`href=d.php?p=2`); VS Code's grammar marks the `=` as illegal and
  draws the rest as the value. The next attribute and the tags behind are drawn as ever. None of 29,352 unquoted values in 6,385 public
  pages holds a `=`.
- `<?xml version="1.0"?>` above a page, which VS Code's grammar draws as a tag (51 of the 6,385 pages, in two projects). A rule for it
  was built and measured: every HTML page would pay for it, 1.7% and 1.5% more regular-expression instructions to colour two real pages,
  because any further pattern at the top of the grammar is one more search on every line. Folded into the doctype's pattern it still cost
  1.0% and 1.2%. Look again when somebody reports it, or when the top-level search gets cheaper.

Two things the generated HTML grammar draws wrong so that a page keeps its colours while it is being typed:

- In a finished `<textarea>` or `<title>` over lines, a line that begins with a tag is drawn as that tag, as VS Code's grammar
  does. (It is text. The body ends there, because a `<title>` just typed would otherwise make the whole page below it plain.)
- A start tag over lines ends at a line that begins with a tag, though HTML reads a `<b` there as an attribute's name. A quoted
  value over lines is not touched.

And two that are left as they are, until someone reports a page with one:

- The last line of a script is plain where it holds a start tag of a script in a string (`w("<script src=a>")</script>`).
- The last line of a style sheet that holds code reads as a selector (`b: c }</style>`).

In 11,628 public pages 59 scripts have code on the line of `</script>`, none of them with such a string, and no style sheet has code on the line of
`</style>`.

The body of `<script type="importmap">` or `<script type="application/ld+json">` is plain, as with VS Code's grammar. Drawing it as
JSON by one more dialect of the script element was measured: two more patterns at the top of the grammar, and 5 to 9% more
regular-expression instructions to colour real pages that have neither. 618 of 6,385 public pages hold such a script, all of one
project.

In TypeScript and JavaScript, `default:` alone on its line with no `switch` above it, a few lines of a `switch` pasted by
themselves, is drawn as an object's key; VS Code's grammar draws the keyword. The line cannot tell: of 1,898 such lines in 37,901
public files at least 11 are a key whose string stands on the line below, and they would turn into keywords. None of 76 TypeScript
code blocks in the Markdown files looked at is such an excerpt.

In TypeScript, a statement typed between the members of a type ends that type, and the members below it are drawn as code until the
type's end. This is where the generated grammar is still well behind VS Code's in `test/style-typing.ts`. In six kinds of unfinished line
(`let a: typeof`, `let a: keyof`, `const a = b as`, `const a = b /`, `const a = /ab` and `const a = "abc`) 1,194 lines change below
1,835 edits, 84 with VS Code's grammar. 1,036 of the 1,194 (87%) come from the 112 edits that stood inside a type, 968 of them in the
declaration files of one package. It stays so: hardly anybody types a statement there, and the same rule keeps an unfinished
`let a: {` or `interface A {` from colouring the statements below it as members.

JSX and HTML have two kinds each in which more lines change below than with VS Code's grammar. They are known and stay:

| Typed | Edits | Lines that change, ours and VS Code's | Edits with more lines than VS Code's | Where these stand |
|---|---|---|---|---|
| JSX `<>` | 126 | 1,073 and 880 | 44 | 32 where a name is due: in an object literal, a declaration list or a destructuring |
| JSX `<div className="a` | 130 | 2,174 and 2,057 | 31 | 19 in the same places |
| HTML `<style>` | 223 | 5,441 and 5,136 | 8 | all between the attributes of a tag over several lines |
| HTML `<!-- a` | 223 | 5,432 and 5,255 | 6 | all in the same place |

No expression can stand where a name is due, so VS Code's grammar begins no tag there and ours does. Hardly anybody types a tag between the
entries of an object. In HTML an open tag ends at a line that begins with a tag; that rule keeps the lines below a `<div class` being typed.

In YAML, a quote that begins its line ends above a line of the same column that begins with a key, a dash or a comment, because it is
mostly a key being typed there. A finished text over lines may hold such a line, and is then cut short. Of 5,546 quoted texts over
several lines in 52,862 public files 28 stand on a line of their own, and 2 hold such a line. A document that is nothing
but a quoted text is one of these cases.

### A scope left out for its cost: `meta.arrow`

VS Code's grammar puts `meta.arrow.ts` on an arrow function, its body with it. Ours has `meta.function` on a function declaration
and nothing on an arrow. Of the ten extensions with TextMate grammars whose public files were read (2026-12-24), one selects it: Vue
Vine, for components written as arrows (`const A = () => vine`\`…\``). No theme of the 65 of the tm-themes package does.

Two forms were measured, in regular-expression instructions over nine real TypeScript, TSX and JavaScript files, against a bar of
1% for loading the grammars and 1% for colouring:

| Behind `=>` | Loading | Colouring |
|---|---|---|
| a region with the whole grammar in it | +7.1% | +2.5% |
| a region with a block or a tagged template in it, and nothing else | +2.8% (JavaScript up to +15%) | +2.3% (up to +4.1%) |

No word changed its colour with either. The cost is the price of a region that begins at every `=>`. The scope is left out until
a form is found that stays under the bar.

### Inline templates of a decorator

A decorator and its arguments (``@Component({ template: `…` })``) are a region called `meta.decorator` in TypeScript and TSX since 2026-12-24, as in VS Code's grammar.
Angular's extension colours a template, the styles and the host bindings only inside `meta.decorator.ts`. We tried the three injections of its version 22.1.0 on both
grammars: with ours none found its place before, and all three do now, where they do with VS Code's.

Three of the ten themes colour words inside that region, and Ayu and Nord do too. They see VS Code's colours there now. The lenient judge asks each word for the look it has outside a decorator, so it calls these wrong, for VS Code's grammar as for ours.
Tokens over the four sets, TypeScript and TSX, 10,603 of 4,514,819 in files with a decorator being inside one:

| Theme | Right before, wrong now by that judge | Of these also wrong with VS Code's grammar | What changes |
|---|---:|---:|---|
| Night Owl | 2,008 | 2,008 | the `@` |
| Catppuccin Mocha | 2,145 | 2,145 | mostly `(` and `)`, 1,740, and `[` and `]`, 308 |
| Dracula | 434 | 434 | names of variables, in green |
| Ayu, each of three | 2,487 | 2,487 | the `@` and names of variables |
| Nord | 2,294 | 2,290 | the decorator's name; four are the `a` of `@a.b` |

### Open: a dot in the start tag of a Vue block

In a Vue grammar made with this generator, the `.` of `src="./a.js"` is drawn as the shorthand of a binding when the start tag of the
`<script>`, `<style>` or root `<template>` runs over more than one line:

```vue
<script
  src="./a.js">
```

The cause is the generator. It gives such a tag `meta.tag` when it runs over lines and not when it stands on one, and it gives an
attribute's value no `meta.attribute`. The injection that draws directives goes by those two scopes: into `meta.tag`, not into
`meta.attribute`. On one line the dot is right.

## Other highlighter records

- [KNOWN-GAPS.md](KNOWN-GAPS.md): the generative scope-versus-role check's ledger of
  valid-input positions where the TextMate grammar and the parser disagree.
- [COMPLETENESS.md](COMPLETENESS.md): why `gen-textmate` emits every construct the grammar requires.
- [HIGHLIGHT-ISSUES-SURVEY.md](HIGHLIGHT-ISSUES-SURVEY.md): a 2026-06-03 survey of open
  highlighting issues in embedded-language formats.

### tree-sitter record: classes whose cause is the missing context

`test/tree-sitter-record.txt` names a class for each disagreement between tree-sitter's tree and the
interpreter's. Two classes share one cause: a tree-sitter grammar has no parameters, so the generated
grammar cannot say that `yield` (or `await`) is an operator only in a generator (or async) body.

- `yield-context-not-rendered` (22 entries; TypeScript now reads `yield` as in tsc, as JavaScript does): outside a generator the interpreter reads `yield` as a name,
  so `yield a + c;` is rejected and `yield(x);` is a call; tree-sitter reads the operator everywhere and
  accepts the first and brackets the second differently.
- `marker-wins-over-marker-free-reading` (2 test262 files): the scanner returns the same-line marker that
  follows `await` / `yield` although a reading without the marker (the expression `await using`, the call
  `yield()`) takes the same next token; the scanner commits and that reading dies.

Both leave when the tree-sitter rendering carries the context (duplicated rules per context value, or a
scanner state): not built; its cost in parser states is the open question.

### tree-sitter record: a punctuator's lookahead

- `punct-lookahead-not-rendered` (1 test262 file): a punctuator's declared lookahead (Grammar.punctNotBefore,
  ECMAScript's OptionalChainingPunctuator `?.` [lookahead ∉ DecimalDigit]) has no rendering in tree-sitter's
  token DFA, which takes the longest literal: `true ?.30 : false` lexes `?.` and is an ERROR where the
  interpreter reads `?` and `.30`. It leaves when the generated external scanner forms the literal (a
  synthetic external token aliased to the literal, as the YAML flow brackets are): not built.
