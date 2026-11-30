# algo-source study: what source form for shared run-time logic (branch study/algo-source, NOT for landing)

Worktree: $SHARED/scratch/algo-source/wt (base master 0b6b23be). Prototype: wt/study/.
- study/algo-src.ts (~470 lines): `toSource` (algo-ir -> "algo-TS") and `fromSource`/`readSource` (algo-TS ->
  algo-ir, parsed by monogram's OWN typescript.ts grammar through the interpreter, CST mapped to algo-ir).
- study/src/*.algo.ts: authored sources (cursor, cursor-compact, repair-diag, rebind, memo).
- study/roundtrip.ts (capture every printed family, print as algo-TS, read back, deep-equal),
  study/rt-hook.ts (`node --import`: printFns prints the READ-BACK Fns), study/authored.ts,
  rebind-check.ts, memo-check.ts, time-parse.ts, dump-cst.ts.
- src/ir/algo-ir.ts: 8-line study hook in printFns (capture + round-trip); recovery-family.ts exports repairDiagOf.

## The form (algo-TS)
Ordinary TypeScript text, a restricted subset; types are algo-ir's names (idx lid int depth pos bool str tok meta
edit toks metas ints ... rec_X opt_X val_any; `interface rec_X {..}` declares a record; `Ref<rec_X>` a by-ref param;
`[a, b]` multiple returns). Statements: let (typed), assignment, l[i] = e, r.f = e, l.push(e), call, if/else,
while, `for (let i = a; i < b; i++)`, `for (const x of l)`, break, return / return [a, b], `let [a, , c] = f()`,
`[a, b] = f()`, switch on string, `//` in a body = a printed comment Stmt, `/* */` = a source-only note.
Expressions: literals, + - << >> < <= > >= === !== && || !, .length, l[i], t.off / m.fd / e.text / r.f (resolved by
the static type of the object: tokInt / metaInt / metaFlag / editInt / field), calls; algo-ir's other constructs
are `$intrinsics` ($mkRec("Diag", { kind, off }), $newList("ints", n), $code(s, i), $mkNode(...), ...).
Functions: `function`, `declare function` (extern), `// doc` lines before it, tags on the last doc line
(@inline @cold @method @reads @macro). `class X { f: ty; m() {} }`: engine fields + methods; `this.f` / `this.f = e`
-> the probe's eng / setEng. Generation-time layer: `$.name` / UPPER_CASE constants, `if ($.flag)` resolved while
reading, `$anyEq(x, $.list)` (or-chain over a generation-time list), name renames (template instances), `@macro`
expression functions expanded at each call (replaces TS helper lambdas like recovery's diag()).

## Evidence (all MEASURED unless marked)
1. Whole-IR round trip (study/roundtrip.ts; 6 grammars x 3 targets x {default, recovery, trivia} + 4 shapes):
   353 printFns calls, 65 distinct families, 1,700 distinct Fns: 1,410 deep-equal, 290 deep-equal except an
   explicit `inline: false` (absent in the read-back; the printer tests `=== true`, so identical output), 0 fail.
   Covers every construct those emissions use (shape values, records, lexStep/lexAll, tables, sets, switch).
2. Emissions from the source form: dump-emit with rt-hook (EVERY one of 3,778 printFns calls prints the Fns read back
   from algo-TS): 762 emissions (237 THROWS in both, as base), MANIFEST diff EMPTY (byte-identical).
   (First run differed in 360: printFns `only` filters test Fn identity (`f === fn`, lex-family 1521/1592,
   relex 749); fixed in the hook by asking `only` about the original. A real migration has no such issue.)
3. Authored sources, deep-equal to today's definitions:
   | piece | hand text TS/Go/Rust | object literal | algo-TS | deep-equal |
   |---|---|---|---|---|
   | cursor 5 helpers (probe) | 11/15/13 = 39 | 41 file (20 lines, 1,314 non-ws chars, w/o builders) | 16 lines, 781 chars (compact); 42 multi-line | yes (CURSOR_FNS + fields) |
   | repairDiag (recovery, loops + tokens + `cooked` flag) | - | 24 lines, 1,024 chars | 19 lines, 611 chars (+4 shared @macro diag) | yes, cooked = false and true |
   | rebind family (template x2, externs, letCall, while, gen list) | - | 105 file; rbScanFn 34 lines, 1,160 chars | 57 file; rbScan 32 lines, 576 chars | yes: RB_SCAN, RI_RB_SCAN, rbBracket, REBIND_EXTERNS |
   | memo run time | 28/38/40 (+fields 3/4/7, wrapper 1/11/11) | not built (lane M: ~64 est.) | 66 file = 50 logic + 16 extern decls | reads; NOT printable: needs algo-ir `mul` and the engine-field construct |
   So: algo-TS is 50-60% of the object-literal characters, ~1.0-1.45x ONE target's hand text in lines
   (cursor compact 16 vs TS 11; memo 50 vs Go 38). Object literals are ~3x (probe: 41 vs 11).
4. Emit-time cost (wall clock on this loaded 2-core box: secondary evidence, ranges over runs):
   import interpreter+grammar 336 ms; createParser(typescript) 541-845 ms; parse of recovery-family.ts
   (1,717 lines, 44,096 CST nodes) first 485 ms, warm 146 ms; read of cursor 22-43 ms.
   dump-emit 36.8 s -> 88.3 s when every printFns call re-parses its family (3,778 parses): parsing per
   emitParser call is not acceptable; once per process costs ~1-1.5 s, too much for the seconds-fast test loop.
5. Errors: semantic errors carry file:line and the text (`bad.algo.ts:1: field off of a value of type idx: \`a.off\``,
   `unknown function g`); syntax errors come as the interpreter's parse error with an offset (line mapping trivial).
   Type errors found later by the algo-ir Printer have NO source position yet (needs a node -> offset side table).

## Findings
- The obstacle the probes hit is the authoring surface, and the source form removes most of it: one readable
  definition ~ the size of one target's hand text. It does NOT remove the cost of STATE ACCESS (memo: externs per
  target for the 32-bit cells) nor the one-time constructs algo-ir lacks.
- algo-ir gaps met (source syntax is natural for all; each is algo-ir + Lowering work): `mul` (memo), `continue`
  and labelled loops (Pratt), int switch with multi-key cases, a body-function param (`once: () => bool` / `once()`
  maps directly), engine fields (probe construct), a 32-bit cell list type (or externs).
- Families are generation-time PROGRAMS, not just IR: spreads `...(cond ? [..] : [])` lex 33 / recovery 40 /
  indent 31 / relex 7; ternaries lex 118 / recovery 63 / indent 51; `.map(` lex 58 / indent 25. Mechanical
  migration by printing instances (item 3) proves the front end covers the IR, but prints RESOLVED instances
  (65 families from ~13 builders); the authored source needs the generation-time layer, written by hand.
  Recovery / relex / reuse / rebind / reparse are mostly fixed functions + flags: migratable. lex-family is a
  code generator over the grammar's lexer plans (unrolled per pattern): keep it TS-generating-IR.
- Rule printers (step walk, rd / Pratt / entry shells) are generators too: algo-TS helps them only as
  quasi-quoted templates (`algo\`...${hole}...\`` parsed once per call site, holes substituted): NOT prototyped.
- tsc checking of algo-TS: NOT achieved (study/ is outside tsconfig; a prelude `type idx = number`... would check
  shapes but not idx vs int; `if ($.held) { let mh }` breaks TS block scoping). Not determined.
- Dependencies: src/interpreter and src/grammar import nothing from src/ir or src/targets: no cycle. A change of
  typescript.ts that changes the CST shape (rule names Expr / Stmt / ClassMember / Prop ...) breaks the reader
  loudly at generation.

## Lines after migration (ESTIMATES; basis stated)
- Families (5,066 lines): measured line ratio on 3 samples 0.79-0.94 (chars 0.50-0.60); comments, mode logic and
  plan derivation unchanged; lex-family stays. Estimate: recovery+relex+indent+reuse+rebind+reparse 3,473 ->
  ~3,050-3,250 (-200..-400). Migration is a readability/uniformity gain, not a line gain.
- Runtime pieces (basis: probe numstat, lane M, unify-emit NOTES section 2 hand counts; source = 1.0-1.45x the
  longest hand form; extern glue ~1 line per extern per target):
  cursor: targets -40 (probe measured), src/ir +19 -> -21 (probe with object literals: +11), construct +30 once.
  memo: targets -106 run time (wrappers 23 maybe -15), +7 externs x 3 targets ~+27, src/ir +66 -> about -15..-30.
  combinators star/opt/sepBy/altLit (TS ~45, Go ~120 over 3 receivers, Rust ~60): shared ~60-80 + body/mark/leaf
  externs ~10/target -> about -110..-135.
  Shells (step walk TS 94/Go 61/Rust 84; rd ~45/~115/~170; Pratt 167/338/190; entry 82/203/91): only with
  quasi-quotes, then NOTES section 4's removals at ~1.3x one target's text in src/ir; with object literals they
  stay at about net zero (probe). Still not shareable: Builder interface / handle types (Rust B::Checkpoint, Go two
  engines), Rust macro_rules candidate frame and Go inline-budget splits (call-site choices), TS lifting.

## Recommendation
(a) algo-TS for fixed run-time logic, read by the interpreter with typescript.ts, NOT parsed per emit: compile
at `npm run gen` into a generated module (template IR: generation-time nodes kept, instantiated per grammar in
microseconds), with the generated-artifact drift gate. (b) costs the same mapper plus a grammar and loses TS
tooling; (c) exists already (relex let_/if_/add) and is ~2x the characters of (a).
Landings: 1. front end (reader + prelude + gen step) + rebind family migrated: deep-equal (shown here) and dump-emit
MANIFEST empty. 2. engine-field construct + cursor in algo-TS. 3. algo-ir mul / continue / int switch / body param,
then memo and combinators. 4. recovery / relex / reuse / indent function by function (deep-equal each).
5. decide quasi-quotes for the shells on a probe of one shell (commit switch or rd shell).
