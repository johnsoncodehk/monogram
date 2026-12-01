# Root-region probe (lane/root-region-probe, from c9165e03)

Probe for DESIGN.md landing 2 (tpl-design). Interpreter half only. Not for landing.

## What was built
- `src/grammar/types.ts`: ElementRegion gains (all marked PROBE) `entry: 'root'`, `tagName`,
  `voidTags {tags, token, ignoreCase}`, `attributeName`, `unquotedValue {token, assign, quotes}`,
  `rawText[].ignoreSelfClose`; `closeTag`, `selfClose`, `hole` become optional.
- `src/interpreter/lexer.ts` (+~120/-30): probe switch in `lexSpecOf` (a grammar whose region is
  `entry: 'root'` gets `markup: null` in its lex spec; the parser still reads `grammar.markup` for
  optional end tags); root frame pushed at start (an element frame whose count never reaches 0:
  probe hack, depth therefore counts the root); text tokens tried before the tag test; tag-name
  state (`lxNameAt`); void retag at the name; unquoted value / attribute name as positional tag
  tokens, tried after whitespace; no type-argument depth / nested element in a root tag; optional
  hole / closeTag (two literal tokens) / selfClose; raw `/` drop; root text tokens out of the
  ordinary scan.
- `test/probe/root-region.ts`: old (markup) vs new (root region) token streams + interpreter CSTs
  on html's parity corpus (parityInputs + markup lexer goldens = 4947, + 40 html-cases rows not in
  it); `--work` = the TS counting twins of test/lexer-work.ts; `--file=` real documents;
  `--comment-as-is` keeps html.ts's Comment pattern.

## Results (measured)
- Comment pattern moved to `seq('<!--', lazy any, altPattern('-->', end()))`: 4985/4987 identical
  (tokens and CST); 2 differ, one class: U+2028 inside an unquoted value (`<aA a=x x>`): old
  stops the value at JS `\s`, new uses UnquotedValue's own pattern (5 ASCII whitespace) and keeps it.
  New = WHATWG (unquoted value ends at ASCII whitespace only).
- With html.ts's Comment as is: +17 differ, class "unterminated `<!--`": old = Comment to EOF,
  new = lex error at `!` (the pattern needs `-->`).
- Before the fixes the classes were: AttrName at the name after `</ /` (markup keeps the name state
  over a repeated closeMarker), Comment matched inside a tag, tag tokens grabbing a leading
  non-ASCII whitespace unit, unterminated comment.
- 4 real documents (/usr/share/doc nano, bc, openssh faq, xterm faq; DOCTYPE removed): tokens and
  CST identical.
- 29 hand edges (doctype, case, `<script/>`, `<a <b>`, `<a b=<c>>`, NBSP, `&amp;`, `{x}`...): identical.
- Work (TS twins: units read by String routines / RegExp exec):
  corpus 91,238 units: old 210,023 (2.302/u), new 220,706 (2.419/u) = +5.1%; string-routine
  calls 66,292 -> 51,332; regex execs 30,677 -> 42,774. New reads more on 3614 inputs, less on 788.
  nano 98,952 u: 315,764 -> 422,551 (+33.8%); bc 55,548: 174,535 -> 231,605 (+32.7%);
  openssh faq 45,939: 141,996 -> 143,504 (+1.1%); xterm faq 397,003: 1,227,849 -> 1,639,001 (+33.5%).
  The excess is the case-insensitive raw close search: region = non-sticky 'gi' regex per raw
  element, charged by the twin as the rest of the file (nano: title 98,787 + style 98,280); markup =
  one whole-source toLowerCase (113,732) + indexOf. Without that term new reads less than old.
  Not counted by the twins: the region's per-unit text-stop test (lxTextStopAt per text unit
  when text tokens exist): nano 63,034 calls, xterm 260,808.
- text-dialect (77 pass), tag-open-entry (17/17), html-conformance: unchanged on the branch.
