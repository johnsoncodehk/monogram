# Measuring performance

What the project has learned about its own measurements, and the harnesses that apply it. Every
performance claim in a pull request or in the README comes from one of these, run in CI.

## What decides what

- **Instruction counts decide a logic change.** Callgrind counts are deterministic: the same
  commit gives the same count on the same kind of machine. Between two runners they can differ: the same Rust HTML parser, byte for byte,
  against the same baseline was +0.17 % in one profile and +0.50 % in another on `html-text`, +0.21 % and +0.56 % on `html-dense`
  (runs 51599362366 and 51608115820; the baseline itself read 19,413,869 and 19,453,814). So a Rust difference under 0.35 points between
  two RUNS says nothing: compare inside one run, or run twice. A change that deletes work shows as fewer
  instructions; one that does not, does not.
- **But a Rust total moves with code layout, by up to about 1% of a parse.** In a function of
  thousands of instructions (`Expr_nud` is about 13k; the lexer's dispatch function likewise) any
  change, even a cold call site out of line, makes LLVM assign registers differently: single-stepping
  two builds showed the same branches taken and the cost per call moved by up to about ±10
  instructions, in a different direction on different inputs (PR #184). So for a change to parser or
  lexer logic, read in this order: (1) the work counters: a change that removes work is durable;
  (2) the Rust totals over the real inputs as a set (`checker.ts`, `typescript.js`, `parser.ts`,
  `typescript.d.ts`, `gen-textmate.ts`, `typescript.ts`): the set must not get worse, and no real input
  may rise by more than about 0.3% without an explanation; the synthetic stress inputs
  (`dense-semi`, `dense-plus`, `nonascii`, `synth2mb`) are reported and may move inside that band;
  (3) an input that moves against the counters gets the per-function Callgrind (the full-scope
  profile), which says whether it is work or layout (same call counts, cost per call changed).
  Go instructions and TS block counts have no such band: a rise there is real.
- **For a change in memory behaviour, instructions are blind**: allocator calls and bytes and page
  faults decide. (PR #126: instructions flat, wall-clock +46%, explained entirely by page faults.)
- **Work counters** (tokens, nodes pushed, checkpoints, restores, peeks) say what the parser did.
  They are identical between two commits unless the grammar or the parser's search changed.
- **Wall-clock ratios between jobs are not comparable.** The same commit's ratio to oxc differed by
  25-40% between two runs: runner hardware. Only ratios inside one job, from alternating rounds,
  compare; and inside one job, moves of up to 5% without instruction-count support have been
  code-layout noise.
- **Every target is measured on the same inputs, side by side.** An improvement belongs to the
  generator, so a change that moves one target and not the others is listed in the profile's
  summary as "single-target". Go: Callgrind instructions of one `ParseWith`, comparable to Rust's
  (the Go runtime's own work inside the parse, allocation and growth, is included). TS target:
  V8 has no deterministic instruction count with the JIT on, so they are measured
  by V8 precise block coverage with counts: the block executions of one parse. That is exact and
  sees control flow (a loop that does fewer rounds, a lookup that becomes a switch, a copy removed),
  but not the cost inside one block (a string slice against a byte read is the same block count),
  and V8 reports a block that always runs with its function as part of the function's count. It
  detects a change of control flow, not its cost or direction: on PR #141 block counts rose 7-10%
  while time fell 10-28% and allocations 27%. So the exact allocations of the same parse
  (`test/bench-targets/allocs.ts`, alloc-work's counting) are reported beside them.
- **Go under Callgrind is deterministic only when built and run as the harness does**:
  `-tags faketime` (the runtime's clock stands still; with a real clock sysmon preempts the parse
  every 10 ms of wall time and the scheduler's work lands inside the measured region as often as
  Valgrind's speed allows), `GOGC=off GOMAXPROCS=1 GODEBUG=asyncpreemptoff=1`, and collection
  toggled by a client request around the parse (`--toggle-collect=<function>` ends early: Callgrind
  tracks returns by the stack pointer, and the Go runtime switches stacks). What remains random is a
  Go map's hash seed: a lookup's instructions differ between runs (up to 0.5% of a parse of
  `checker.ts`), their number does not. The Go column counts every instruction of the parse, and
  beside it the number of calls into the map runtime (`test/bench-targets/go-ir.ts`), which must be
  0 for the count to repeat: the Pratt operator tables were the last maps on the typescript
  grammar's parse path (PR #144); a parse that reads one does not repeat, and its cell is reported NOT RUN. Only
  reuse mode (a parse into the builder of a first one) is measured: a first parse into a new
  builder varied by up to 0.14% between runs in the page allocator's search
  (`runtime.(*pageAlloc).find`), with or without address randomization; a fresh parse's
  allocations are reported in `docs/ALLOCATIONS.md` (regenerated on master). The profile measures M twice; a Go / TS cell whose
  two measurements differ by more than 0.01% is reported NOT RUN in the summary, without failing
  the job (the pull request may not touch the code it measures).
- **The fair comparison with oxc is reuse mode on both sides**: one kept `CstBuilder`
  (`parse_with`) against one `Allocator` `reset()` before each parse. Fresh mode (a new builder /
  allocator per parse) is reported beside it.

### What moves the Pratt loop's instruction count
The Rust LED loop (`Expr_bp`, and `Expr_bp'2`, Callgrind's name for its recursive calls) moved by
1-5% between builds that did nearly the same work. Per-line Callgrind and objdump of the profiled
binaries (2026-11-24; full profiles 45324707067, 45324710405, 45324753624, tools
`$SHARED/scratch/sound-8/cgfn.py` / `cgdiff.py`) found three causes. None of them is noise: each
repeats exactly.
1. **An inlining flip.** `Expr_bin(op)` (the binary-operator `match`) was inlined while it had one
   call site. A second call site (a composite-lead helper) made LLVM call it instead: +10 Ir per
   operator read, 102,865 calls on checker.ts, net +0.72%. Callgrind shows the function as a new
   callee.
2. **Lid renumbering.** Adding one literal shifts every lid. `Expr_post`'s `match op { 27 | 28 }`
   became `{ 24 | 25 }`, which LLVM lowers as `(op & 0xfffe) == 24` folded branch-free into the
   neighbouring conditions: 8 instructions where `op - 27 < 2` + `jae` was 5. That is +4 Ir per
   operator read (dense-plus +4.2M, typescript.js +1.7M) with no change in work.
3. **A real compare on every read.** A second composite lead compared in the operator read
   (`t.lid != GT_LID && t.lid != GT_LID2`) costs +3 Ir on every operator read, not only on `<`.
How to read a +1% in this function: compare the callee lists (a new callee is an inlining flip),
then the per-line delta keyed by source text (cgdiff.py). Lines that only exist in one build, or
"line 0" (spills) moving against them, are codegen. A rise on a line the change did not touch,
with identical call counts, is renumbering or register allocation.
The remedy is the operator row (parser-ir `prattOpRow`): one masked table load per LED
iteration, whatever the lids and however many call sites there are. The row also carries the led
group's dense index, so the led switch is a match on `row >> 27` (cases 1..k, a jump table) rather
than on the lid: a first version that kept `match t.lid` there cost typescript.d.ts +0.87%, because
LLVM had folded the small rules' binary `match` into that lid jump table and the row added a second
dispatch. A rule without postfix (binary) operators prints no postfix (binary) test at all. A test
that can never pass still costs its instructions on every iteration: `Type_bp` paid +213k on
typescript.d.ts for tests of fields its row never sets. What remains is one masked load per
iteration (`Expr_bp'2` on checker.ts: +397k), partly offset by the composite-lead compare it
replaces (-136k).
The row landed with Rust at +0.08% to +0.32% on the real inputs (Go -3% to -3.9%, TS blocks -0.5%
to -1.2%) because of what that load buys: the loop's cost no longer depends on lid numbering or on
how many composite leads and flags a grammar has. A second lead (`<`, `composeLt`) is the same bit
21 set on one more lid, with no new compare in the loop.

### A table row of eight words costs more than one of nine (2026-12-25)

The emitted Rust looks a token up in a table of sets, one row per token id. Widening TypeScript's rows from six words to eight, with
nothing else changed, cost 0.27 to 0.42 % of a parse; widening them to nine cost 0.00 % on the same five files (jobs 51701439400 and
51702813848, master `52bdcc6dd`). The instructions that ran say why (job 51705689746, `typescript.d.ts`): the compiler scales an index by
6 or 9 words with an `lea`, which leaves the index as it was, and by 8 with a shift, which overwrites it, so an index that is read again is
copied first: 157,442 fewer `lea`, 156,641 more shifts and 57,132 more `mov`. It is work, not layout. `rowWords` (parser-ir.ts) therefore
takes no power of two from eight on. Four words, where the JavaScript grammars stand, are a shift too; five were not tried.

### Large functions at the edge of the register budget
The same symptom showed in the lexer. Making `@` a punctuator (one more punctuator site in
`lex_from`) cost +0.35% of a checker.ts parse with identical work and token counts. Per line, the
growth was "line 0" +322k and the whitespace arm +120k. In objdump, the dispatch was one jump table
in both builds, but the input length `n`, kept in `%r14` in A, was spilled and reloaded inside the
whitespace loop in M (stack references 755 -> 791). In the emitted Rust, a very large function
(the lexer loop with about 70 inlined `emit` sites; a Pratt loop with its led arms inlined) sits at
the edge of the register allocator's budget, so one more site spills a long-lived value somewhere
else. How to recognise it: identical work counters, and the extra Ir in line 0 (spills) or on lines
the change did not touch. The cure is structural, never a local tweak: make the varying part data
instead of code (the operator row; punctuators as a table with one emit site), and move cold paths
out of line so the hot loop stays small whatever the grammar declares.

### One Intel run far off: where the code was placed (2026-12-22)
`measure-bench` once timed the 2 MB synthetic file in reuse mode 26% slower at `73afbea1` than at the commit before the list
growth change, at equal instructions (240.2M against 240.8M per parse). It repeats on Intel only, and it follows the placement
of the code. New time ÷ old time, 9 rounds per cell, one figure per runner (lane jobs of 2026-12-22):

| build of the same two parser sources | Xeon 6973P-C | Xeon 6975P-C | Xeon 8573C | EPYC 9V45, 9V74 |
|:--|:--|:--|:--|:--|
| the bench's own binaries | 1.089, 1.130, 1.179 | 1.039, 1.044, 1.048, 1.049 | 1.069 | 0.988, 0.994 |
| the same binaries, heap in huge pages | 1.127, 1.276 | 1.042, 1.045 | | |
| another `main` around the parser | 0.984, 1.005 | 0.981, 0.982 | | |
| functions and loops aligned to 64 bytes | 0.970, 1.032 | 0.967, 0.976 | | |
| `codegen-units=1` | 0.946, 0.966 | 0.970, 0.993 | | |

On the 6975P-C, the only runner type that gave counters, the slower binary has fewer data TLB and L1 misses. That the
processor's instruction front end is the cause is inferred, not measured. `checker.ts` and `typescript.d.ts` move by 1% to 3%.
So: when one Intel run is far off and the instructions are equal, time the pair again with
`RUSTFLAGS="-C codegen-units=1"`, or on another CPU, before looking for a cause in the change.

### How far a list may grow in one step (2026-12-22)
`room.algo.ts` lets the node and child lists of the Rust and Go parsers grow by at most 8 times in one step. Rust, fresh mode,
45 TypeScript files, 5 rounds, six runners; a cell is the lowest and highest time over the version that doubled its lists:

| largest step | mean of 45 files (geometric) | `parser.ts` | `checker.ts` | 2 MB synthetic file | `moduleNameResolver.ts` |
|--:|--:|--:|--:|--:|--:|
| 2 | 0.901 to 0.943 | 0.879 to 0.932 | 0.952 to 1.019 | 0.977 to 1.042 | 1.336 to 1.748 |
| 3 | 0.867 to 0.913 | 0.985 to 1.041 | 0.911 to 0.963 | 0.809 to 0.875 | 1.325 to 1.750 |
| 4 | 0.869 to 0.920 | 0.985 to 1.021 | 0.936 to 1.032 | 0.783 to 0.883 | 1.327 to 1.739 |
| 8 (in use) | 0.803 to 0.865 | 1.035 to 1.106 | 0.964 to 1.025 | 0.736 to 0.845 | 1.310 to 1.775 |
| 16 | 0.789 to 0.860 | 1.022 to 1.106 | 0.887 to 0.982 | 0.523 to 0.564 | 1.273 to 1.686 |

The time follows the page faults. After each parse glibc returns the top of the heap to the system, and how much depends on the
sizes of the freed blocks: `parser.ts` goes from 583 to 790 faults per parse, `moduleNameResolver.ts` from none to 240. It is a
cost of parsing again and again in one process: with one parse per process `parser.ts` has equal faults before and after.

Step 16 is faster than 8 in fresh mode and is not used, because of its memory. Against step 8, eight runs on five CPU types, 43
files with `typescript.js`: time 0.958 to 0.987 on the mean, `typescript.js` 0.528 to 0.704; but the most memory alive during one
parse rises by 40% on `binder.ts` and 34% on `emitter.ts`, and the resident peak of repeated parses by 31% to 37% on
`nodeFactory.ts`. In reuse mode neither time (0.985 to 1.011) nor memory moves. Not tried: 16 only for lists that are already
long.

## The harnesses

| What | Where | When |
|---|---|---|
| Rust: instructions (Callgrind) per parse in both modes, lexer alone, work counters, allocator calls / bytes, page faults, peak; emitted sizes of every target | `test/bench-rust-profile/run.sh` (`PROFILE_SCOPE=pr`), `test/emit-sizes.ts`, report `test/bench-rust-profile/pr-summary.ts`; workflow `measure-profile` | every pull request and every push to `land/**`; A = merge base, M = head; the job summary shows the tables, or "identical bytes, not run" (below) |
| Go target: Callgrind instructions per parse (reuse), through the direct engine (`CstBuilder`) and the builder engine (`SlimBuilder`); TS target: V8 block executions per parse; side by side with Rust per input, single-target changes listed | the same `run.sh` (section "Go and TS targets"), `test/bench-targets/go-main.go` (`count-*` modes), `test/bench-targets/blocks.ts`; on the main inputs | in the same `measure-profile` job |
| Edit sessions, all three targets: per keystroke and per document opened, Rust and Go Callgrind instructions, allocator calls and bytes, TS block executions and allocations (section "Edit sessions" below) | the same `run.sh` (phase `edit-sessions`), `test/bench-targets/edit-sessions.ts` (the sessions), `edit-emit.ts`, `go-edit.go`, `test/bench-rust-profile/edit-tail.rs`, `test/bench-targets/edit-session.ts` | in the same `measure-profile` job |
| The same plus oxc beside A and M, native timings, phase regions, cache / branch simulation | the same `run.sh` with `PROFILE_SCOPE=full` | on demand: the `measure-profile-full` label on a pull request, or `measure-profile` workflow_dispatch with scope `full` |
| Rust wall-clock vs oxc: alternating rounds in one job, medians and per-round ratios, one job per mode (`reuse`, `fresh`, `once` = one parse per process); the CST build on whole files, the typed AST build on the part its shape covers | `test/bench-rust-oxc/run.sh` (`BENCH_BASE`, `BENCH_EXTRA`, `BENCH_GRAMMAR`, `BENCH_MODE`); workflow `measure-bench` | on demand: workflow_dispatch, or the `measure-bench` label on a pull request |
| The same for parsing and reporting the syntax errors (monogram's `check`, oxc's semantic pass), on JavaScript files; page faults, instructions, cache misses and the verdicts on test262 beside the times | `test/bench-rust-oxc/checked.sh` (`SIDES=ours` leaves oxc out); workflow `measure-bench` with `checked` | on demand: workflow_dispatch |
| TS target, Go: allocations and bytes per token and per node, by site, result vs overhead, reported in `docs/ALLOCATIONS.md` | `test/alloc-work.ts --write` (`test/alloc-instrument.ts`); the gate `alloc-work` checks only linearity and Go reuse = 0 | the report: the README auto-regen workflow on every master push that touches `src/**` or a grammar; the gate: every CI run |
| TS / Go wall-clock A/B: alternating rounds in one job, a fresh process per measurement, medians and per-round ratios | `test/bench-targets/run.sh` (`TARGETS_BASE`, `TARGETS_COMMIT`, `TARGETS_GRAMMAR`, `TARGETS_ONLY`); workflow `measure-targets` | on demand: workflow_dispatch, or the `measure-targets` label on a pull request |

The profile has two halves. `test/bench-rust-profile/emit.sh` makes everything the measurements read:
every parser emitted from A and from M, and the inputs (`inputs.sh`). `run.sh` builds and measures
them. Between the two, `same-bytes.ts` compares A and M byte by byte: the emitted parsers, the inputs
each side's own tree makes, and the harness (its scripts and what they reach, the lockfile, the
workflow, the size record). When all of it is the same, every number of M is A's by construction, so
nothing is built or measured: the job ends green in about a minute and its summary lists the hashes.
No path is consulted: a change under `src/` that leaves the emitted parsers alone (the highlighters)
stops there, and a one-byte change in one parser is measured whole. Scope `full` and
`workflow_dispatch` always measure.

Failure policy of the pull-request profile: a measurement the harness did not produce fails the
job (NOT RUN is never a pass); a Go / TS measurement that did not repeat is shown as NOT RUN
and does not fail it. A regression does not fail it (a threshold on instructions would be
arbitrary, and a grammar change legitimately changes work); it is listed at the top of the summary:
any input whose instructions rise by more than 0.5%, any rise in allocator calls per parse in reuse
mode, any emitted size up by more than 1%; and, separately, every input on which one target moves by
more than 0.1% while another stays within 0.01%.

Emitted sizes also have a RECORD, `docs/emit-sizes.json` (grammar × target, an emit option as
`<target>+<option>`), so that growth made of steps each under 1% accumulates visibly (Go +18% in
two days, 0016998 → d326d65, was seen only afterwards). The profile summary prints M against the
record beside A → M and lists a size more than ±0.25% from its record as a regression; that listing
is the check (it is not a gate of `node test/check.ts`, where it made unrelated landings re-record).
A landing that changes a size on purpose re-records with `node test/emit-size-record.ts --write`
and says why in its message: that diff is where the drift so far is accepted.

The inputs are fixed: `checker.ts` and `parser.ts` of TypeScript at the repository's one pin
(`TS_REPO_SHA` in the workflows), `typescript.js` / `typescript.d.ts` of the locked `typescript`
npm package, `gen-textmate.ts` and `typescript.ts` of this repository as of `2632c2c`, a 2 MB synthetic
file, a non-ASCII-heavy file and two dense one-byte-token files. Three element inputs
([`test/bench-rust-profile/element-inputs.ts`](../test/bench-rust-profile/element-inputs.ts)):
`jsx-corpus.tsx` and `jsx-corpus.jsx`, the element code of the pinned tsc corpus's JSX
conformance cases, parsed by typescriptreact and javascriptreact; and `gen-textmate.tsx`, the text of
`gen-textmate.ts` parsed by typescriptreact, the control: the same tokens and tree as `gen-textmate.ts`
through typescript, so its difference is what the element machinery costs code outside any
element.

Three HTML inputs ([`test/bench-rust-profile/html-inputs.ts`](../test/bench-rust-profile/html-inputs.ts)),
parsed by the html grammar, generated from files of the locked npm packages (READMEs and changelogs as
documents; `acorn`, `lib.es5.d.ts`, `_tsserver.js` as scripts; nothing fetched, nothing added to the
repository): `html-text.html` (text and attributes: sections, paragraphs, lists, links),
`html-raw.html` (raw-text elements: `<script>` bodies, a stylesheet per document as `<style>`,
documents as `<textarea>` and `<title>`) and `html-dense.html` (small elements: tables, one cell per
word). The three differ in where a markup lexer spends its work, which is why there are three. They
have no oxc row (oxc does not parse HTML). `test/alloc-work.ts` records the same three for the TS and
Go targets.

### Edit sessions

Ten fixed typing sessions ([`test/bench-targets/edit-sessions.ts`](../test/bench-targets/edit-sessions.ts)),
each replayed by the three targets through their public documents (strict: `createDoc` / `NewDoc` /
`Doc::new`; total: `createTotalDoc` / `NewTotalDoc` / `TotalDoc::new`) of parsers emitted with total
parsing: a string typed one character per edit at one place past the middle of the text and deleted
again one character per edit.

| session | text | document | typed | keystrokes | Go arena compactions (at keystroke) |
|---|---|---|---|---:|---|
| `ts-strict` | `typescript.ts` (75 KB), after a statement's `;` | strict | `helloWorldFoo`, 10 rounds | 260 | 1 (169) |
| `ts-broken` | the same place | total | ` if (ok) { foo(a.b); }`, 1 round | 44 | 2 (23, 36) |
| `ts-slash` | the same place (each `/` after `}` in brackets is lexed again as a division) | total | ` y = (({} / 1) / 2);`, 1 round | 40 | not counted |
| `ts-string` | the same place | total | ` x = "abcdefgh";`, 1 round | 32 | not counted |
| `ts-comment` | the same place | total | ` /* abcdefgh */`, 1 round | 30 | not counted |
| `ts-template` | the same place | total | `` x = `abcdefgh`; ``, 1 round | 32 | not counted |
| `html-strict` | `html-text.html` (374 KB), inside a word of element text | strict | `hello world`, 16 rounds | 352 | 1 (249) |
| `html-broken` | the same place | total | `<p>hi</p>`, 1 round | 18 | 3 (7, 11, 17) |
| `html-raw` | the same place (from `<textarea>` to `</` the rest of the page is raw text, then its close tag is cut) | total | `<textarea>ab</textarea>`, 1 round | 46 | not counted |
| `tsx-strict` | `jsx-corpus.tsx` (169 KB), inside an element's text; refused while the typed tag is unfinished | strict | `<i a="b">(c)</i> d`, 1 round | 36 | not counted |
| `yaml-strict` | `services.yaml` (103 KB, generated: `test/bench-rust-profile/yaml-input.ts`), at the end of a plain scalar | strict | `hello world`, 10 rounds | 220 | not counted |
| `yaml-broken` | the same text, after the last item of a flow sequence | total | `, {a: b}`, 1 round | 16 | not counted |

The compactions were counted on master fc54e0f4 with a build of the Go parser whose `arCompact` counts its
calls (not part of the job); Rust's rule and constant are the same over the same tree. They are why the
sessions are as long as they are: the compaction is paid on the keystroke where the reclaim rule fires,
so a session without one would not count it. `parser.ts` was not taken: its first compaction comes after
about 520 strict keystrokes, several times the job's budget under Callgrind.

Per session and target two measurements: `keys`, every keystroke (the document opened before it is not
counted), and `open`, a document of the same kind opened on the session's open state, the text with the first
`open` characters of the typed string inserted (`edit-sessions.ts`): a text the strict document parses for a
strict session, a BROKEN text for a broken session, so there `open` is a total parse of a broken text; every
driver fails the job when the state is of the other kind. The summary's share column is keystroke / open.
(Before 2026-12-09 the open state was the first half of the typed string, which for `html-broken` is `<p>h`:
a strict text, so its share was against a strict open, not a total parse of a broken text.)
Determinism: Rust's counts repeat exactly (A, M and a second M on identical code, run 48115729437), so
Rust is measured once per variant. Go's instruction count leaves out the runtime's memory management
(`go-ir.ts --memory-apart`): the page allocator's search depends on the address layout (two runs of one
binary differed by up to 1.5% of opening a document), and the goroutine stack is grown before measuring
(a stack copy inside the measured part moved about 1,000 instructions between functions); what remains
repeats within 0.01% (Callgrind attributing instructions around the runtime's switch to the system
stack: run 48118736277, `ts-broken` open, 1,224 of 15.0 M); its allocations are counted exactly beside
it. TS block counts are taken with V8's optimizing tiers off (`--no-opt --no-maglev
--single-threaded`): with them the count of a session varied by up to 1.7% between runs. Go and TS are
measured twice for M; a cell that does not repeat is NOT RUN.

Seen catching a change: a throwaway commit adding one pass over the token list to the Go strict
document's `Edit` (18753c55, not landed) moved Go `ts-strict` +31.3% and `html-strict` +20.1% per
keystroke (about 13 instructions per token per keystroke), both listed as regressions; no other cell moved.

First reading (master fc54e0f4, run 48118737087): instructions (TS: block executions) per keystroke, and
that as a share of opening the document.

| session | Rust | Go | TS blocks |
|---|---:|---:|---:|
| `ts-strict` | 867,307 (21.96%) | 310,064 (5.86%) | 18,545 (2.24%) |
| `ts-broken` | 3,821,225 (37.12%) | 4,767,747 (31.78%) | 489,393 (25.99%) |
| `html-strict` | 6,793,721 (15.93%) | 4,198,304 (7.00%) | 238,124 (4.51%) |
| `html-broken` | 39,142,325 (82.87%) | 52,539,370 (78.21%) | 5,360,137 (92.93%) |

On the two strict sessions Rust's share is 3.7x and 2.3x Go's: `memcpy` is 69% of the Rust `ts-strict`
session and 55% of `html-strict` (Go: `memmove` 3% and 3.5%), and a Rust keystroke allocates 581 KB
(`ts-strict`) and 3.3 MB (`html-strict`) where Go's allocates 90 KB and 404 KB: the copies the Rust
document makes per edit (docs/REGIONS.md, Owed, the token lists). The compaction costs about the same in
both: Rust `ar_compact` 0.30% of the `ts-strict` session, Go `arCompact` 1.4%.

After `land/rust-edit-copies` deleted those copies (run 48130613539, A = ca412e70), Rust per keystroke:
`ts-strict` 347,979 (9.27%), `ts-broken` 3,174,946 (31.82%), `html-strict` 3,840,213 (9.31%),
`html-broken` 35,039,506 (78.25%); 77 KB and 387 KB allocated per strict keystroke. What a strict
keystroke still copies is in docs/REGIONS.md, Owed.

## Recorded result: Rust against oxc

What is compared: monogram's Rust parser builds a **CST** (every token is a leaf) with the
`typescript.ts` grammar; [oxc](https://github.com/oxc-project/oxc) builds a typed **AST**. They
are not the same product, so a ratio compares two kinds of work on the same input, both parsing
as TypeScript. The current figures of both are in the next section; how the typed AST differs from oxc's is under "Like for like".

Method: [`test/bench-rust-oxc`](../test/bench-rust-oxc/run.sh) against `oxc_parser` 0.126.0:
both parsers in one GitHub-hosted job, 9 alternating rounds, the median of the per-round time
ratios; instruction counts from [`test/bench-rust-profile`](../test/bench-rust-profile/run.sh)
(Callgrind, one parse plus the drop of what it built). Only ratios inside one job compare.
Reuse mode is the like-for-like mode for memory: one `CstBuilder` kept across parses
(`parse_with`) against one oxc `Allocator` `reset()` before each parse; fresh mode is a new
builder / allocator per parse; once mode is one parse per process.

### monogram `a234e485` (2026-12-23): time in three modes, and instructions

The current figures, TypeScript and TSX. `measure-bench` runs 51363797357, 51369154547 and 51369169242 (grammar `typescript`), 51363805392, 51369120536
and 51369135573 (`typescriptreact`), 51363814548 (`javascript`), 9 alternating rounds each. monogram ÷ oxc (below 1: monogram takes less time);
a cell is the lowest and the highest of the runs' medians. The base is `6feead7b`, in the same jobs. Every typed AST is of the whole file.

| input | build | once | fresh | reuse | reuse, base |
|:--|:--|--:|--:|--:|--:|
| `checker.ts` | CST | 0.755 to 0.774 | 0.761 to 0.815 | 0.705 to 0.749 | 0.770 to 0.817 |
| `typescript.js` | CST | 0.761 to 0.777 | 0.782 to 0.824 | 0.725 to 0.766 | 0.796 to 0.830 |
| `parser.ts` | CST | 0.754 to 0.761 | 0.743 to 0.790 | 0.669 to 0.737 | 0.742 to 0.800 |
| `typescript.d.ts` | CST | 0.742 to 0.758 | 0.739 to 0.765 | 0.744 to 0.791 | 0.817 to 0.865 |
| 2 MB synthetic file | CST | 0.748 to 0.768 | 0.779 to 0.786 | 0.623 to 0.754 | 0.785 to 0.821 |
| non-ASCII-heavy file | CST | 0.722 to 0.736 | 0.585 to 0.624 | 0.608 to 0.708 | 0.712 to 0.751 |
| `gen-textmate.ts` | CST | 0.755 to 0.771 | 0.470 to 0.472 | 0.682 to 0.735 | 0.744 to 0.789 |
| `typescript.ts` | CST | 0.670 to 0.703 | 0.559 to 0.570 | 0.547 to 0.566 | 0.588 to 0.615 |
| `checker.ts` | typed AST | 0.778 to 0.799 | 0.480 to 0.491 | 0.739 to 0.762 | 0.787 to 0.801 |
| `parser.ts` | typed AST | 0.755 to 0.769 | 0.455 to 0.456 | 0.685 to 0.737 | 0.735 to 0.776 |
| `gen-textmate.ts` | typed AST | 0.861 to 0.866 | 0.582 to 0.597 | 0.825 to 0.875 | 0.910 to 0.941 |
| `typescript.ts` | typed AST | 0.680 to 0.698 | 0.486 to 0.512 | 0.573 to 0.620 | 0.586 to 0.648 |
| `real.tsx` | CST | 0.734 to 0.813 | 0.728 to 0.776 | 0.673 to 0.755 | 0.750 to 0.842 |
| `real.tsx` | typed AST | 0.818 to 0.923 | 0.501 to 0.504 | 0.774 to 0.840 | 0.831 to 0.896 |
| `jsx-corpus.tsx` | CST | 0.809 to 0.901 | 0.818 to 0.859 | 0.750 to 0.839 | 0.900 to 1.033 |
| `jsx-corpus.tsx` | typed AST | 0.975 to 1.052 | 0.830 to 0.834 | 0.903 to 0.949 | 1.011 to 1.084 |
| `gen-tm.tsx` | CST | 0.779 to 0.805 | 0.465 to 0.498 | 0.669 to 0.752 | 0.726 to 0.818 |
| `gen-tm.tsx` | typed AST | 0.889 to 0.945 | 0.598 to 0.604 | 0.843 to 0.902 | 0.900 to 0.949 |
| `typescript.js`, `javascript` grammar (one run) | CST | 0.784 | 0.802 | 0.718 | 0.765 |

- Machines. `typescript`: once EPYC 9V74 x2, 7763; fresh EPYC 7763, 9V74, 9V45; reuse EPYC 9V45, 9V74, Intel Xeon 6975P-C. `typescriptreact`:
  once Intel Xeon Platinum 8573C, EPYC 9V74, 7763; fresh EPYC 9V45, 9V74 x2; reuse EPYC 7763, 9V45, 9V74. `javascript`: EPYC 9V74.
- The one cell above 1 is one machine: `jsx-corpus.tsx`, typed AST, once, on the Xeon 8573C 1.052; 0.975 and 0.993 on the EPYCs.
- The `fresh` column depends on the exact size of the file ("new buffers" in the section of `land/typed-one-arena`). That this explains `gen-textmate.ts` at 0.47 and the typed AST at 0.46 to 0.60
  here too is an inference, not measured for these runs; the figures at the top of the README leave the column out.
- Parsing alone: neither side's search for JavaScript's early errors is in these figures. The next section has them.

Instructions (`measure-profile` full scope, run 51363821837), monogram ÷ oxc:

| input | CST, reuse | typed AST, reuse | CST, fresh | typed AST, fresh |
|:--|--:|--:|--:|--:|
| `checker.ts` | 0.743 | 0.793 | 0.746 | 0.848 |
| `parser.ts` | 0.749 | 0.799 | 0.769 | 0.867 |
| `typescript.ts` | 0.595 | 0.698 | 0.625 | 0.760 |
| `gen-textmate.ts` | 0.767 | 0.943 | 0.784 | 1.008 |
| `real.tsx` | 0.816 | 0.941 | 0.829 | 1.010 |
| `jsx-corpus.tsx` | 0.905 | 1.039 | 0.935 | 1.138 |
| `gen-tm.tsx` | 0.788 | 0.964 | 0.805 | 1.029 |

### With the early errors reported (2026-12-23, `1c27c2bf`)

What a program needs to say "this file is correct": the parse, and the errors no grammar rule states (`let a; let a;`,
`1 = x`, an undeclared `#name`). Monogram: the parser emitted from `javascript.ts` with `checks`, and its `check`. oxc:
`oxc_parser` 0.126.0 and `SemanticBuilder` (`oxc_semantic` 0.126.0) with `with_check_syntax_error(true)`; its parser reports
a part of these errors itself, monogram's none, so the comparison is of the sums. JavaScript files only, since the checks are JavaScript's.

- What oxc's pass does and ours does not: it leaves a table of all nodes with their parents and scopes, the scopes, symbols and
  resolved references, and the unused labels, for a linter or a transformer to use. `check` leaves nothing but the errors.
- What neither does here: read the patterns of regular expressions. That is oxc's default, and monogram's emitted checks do not have them.

`measure-bench` with `checked`, runs 51421898373 and 51421878064, 9 alternating rounds each: reuse on an EPYC 9V45 and an Intel Xeon
6975P-C, once on an EPYC 9V45 and an Intel Xeon Platinum 8573C. In `reuse` monogram keeps its builder and its `CheckWorkspace`, and oxc its arena;
`SemanticBuilder` takes the sizes to start from, but no memory to use again. monogram ÷ oxc (below 1: monogram takes less time), the medians of
the two runs:

| input | parse and errors, once | parse and errors, reuse | parse alone, once | parse alone, reuse | instructions, parse and errors |
|:--|--:|--:|--:|--:|--:|
| `typescript.js` (9.1 MB) | 0.73, 0.78 | 0.63, 0.66 | 0.83, 0.84 | 0.81, 0.79 | 1.15 |
| `acorn.js` (243 KB) | 0.97, 1.00 | 1.00, 0.97 | 0.96, 0.97 | 0.88, 0.90 | 1.27 |
| `acorn.mjs` (231 KB) | 0.98, 1.00 | 0.99, 0.97 | 0.94, 0.92 | 0.81, 0.83 | 1.31 |
| `web-tree-sitter.js` (154 KB) | 0.99, 1.06 | 1.00, 0.98 | 0.90, 0.89 | 0.77, 0.80 | 1.30 |
| `tree-sitter-wasm.js` (169 KB) | 0.93, 0.96 | 0.96, 0.94 | 0.85, 0.88 | 0.78, 0.80 | 1.21 |
| `factory.generated.js` (145 KB) | 0.84, 0.91 | 1.00, 0.96 | 0.72, 0.75 | 0.66, 0.67 | 1.25 |

- What the table does not say: these are six JavaScript files and one release of oxc, 0.126.0. monogram builds a full tree of the text, oxc an AST.
  The two sets of checks are not the same: of test262's invalid tests, oxc's rejects 5 that monogram's accepts, and monogram's rejects 63 that oxc's accepts (all
  `import(…)`).
- Where monogram is not ahead: `web-tree-sitter.js` takes 6% more on the Xeon with one parse per process, and 0.1% more on the EPYC in `reuse`. The
  other figures of 1.00 are ties: 0.999 for `acorn.js` and `factory.generated.js` in `reuse`, 1.003 and 1.002 for `acorn.js` and `acorn.mjs`, once.
  On the EPYC the single rounds in `reuse` go past 1.00 on each of the five small files (0.92 to 1.05), on the Xeon on none (0.93 to 0.98).
- Before the check kept its memory and looked at fewer nodes (`e006bcd3`, runs 51402970027 and 51406368813) `reuse` was 1.10 to 1.24 on the five small
  files and 0.74 and 0.76 on `typescript.js`. Those runs were on other processors, an EPYC 9V74 and a Xeon 6973P-C, so not all of the
  difference has to be the code's. In instructions, which do not depend on the processor, the ratio was 1.29 to 1.49.
- With new buffers each time (`fresh`, an EPYC 9V45 and an EPYC 7763) `typescript.js` gives 0.74 and 0.76. On the small files the allocator decides, not
  the parser: glibc gives memory back after some calls and not after others. Four of them give 0.78 to 0.94, `web-tree-sitter.js` 1.25 and 1.11. There
  monogram's parse with the check takes 133 page faults a call and oxc's parse with its pass 1 or 2, while of the parses alone monogram's takes
  none and oxc's 194.
- Why the large file differs: oxc's pass executes no more instructions a byte there (27.9; 27 to 40 on the small files) but takes over twice as long a
  byte. At that size its memory is given back and taken anew (13,134 page faults a call against 0), and its tables no longer fit the last cache (0.30
  misses a byte against 0.10 on `acorn.js`, simulated with 32 MB).

On test262 (24,677 tests at the pinned commit; a test is right when all its runs are):

| | valid tests accepted, of 20,200 | invalid tests rejected, of 4,477 |
|:--|--:|--:|
| monogram, parse | 20,200 | 2,199 |
| monogram, parse and `check` | 20,200 | 4,305 |
| oxc, parser | 20,161 | 2,751 |
| oxc, parser and semantic pass | 20,161 | 4,247 |
| oxc, the same with `parse_regular_expression` | 20,161 | 4,414 |

oxc's own record for this release is higher, and not wrong: 32 of the 39 valid tests it rejects here (a class field named `get`, `set` or `static` in
escapes, before a line break) were added to test262 six months after the release, and the other 7 (`f() = 1`, an error only when it runs, on hosts that
choose so) are in a directory its runner leaves out. Of the 172 invalid tests monogram accepts, 170 are wrong regular expressions.

### monogram `land/typed-one-arena` (2026-12-22): time in three modes, and instructions

The typed AST keeps all its nodes in one storage (below). Time: `measure-bench` runs
51115019455, 51115028180, 51115036650 and 51115044724, 9 alternating rounds each; the modes and the reading are those of the next
section. monogram ÷ oxc (below 1: monogram takes less time); a cell is the lowest and the highest of the machines' medians.

| CST build | once | fresh | reuse |
|:--|--:|--:|--:|
| `checker.ts` | 0.843 to 0.917 | 0.879 to 0.957 | 0.751 to 0.789 |
| `typescript.js` | 0.860 to 0.902 | 0.912 to 0.987 | 0.784 to 0.800 |
| `parser.ts` | 0.835 to 0.900 | 0.846 to 0.926 | 0.724 to 0.765 |
| `typescript.d.ts` | 0.813 to 0.881 | 0.818 to 0.869 | 0.793 to 0.833 |
| 2 MB synthetic file | 0.870 to 0.923 | 0.899 to 0.974 | 0.754 to 0.780 |
| non-ASCII-heavy file | 0.785 to 0.862 | 0.826 to 0.882 | 0.663 to 0.733 |
| `gen-textmate.ts` | 0.839 to 0.891 | 0.864 to 0.924 | 0.741 to 0.767 |
| `typescript.ts` | 0.736 to 0.805 | 0.594 to 0.609 | 0.603 to 0.623 |

| typed AST build, whole files | once | fresh | reuse | before: once | before: fresh | before: reuse |
|:--|--:|--:|--:|--:|--:|--:|
| `checker.ts` | 0.817 to 0.888 | 0.508 to 0.614 | 0.761 to 0.818 | 0.918 to 0.942 | 0.596 to 0.625 | 0.825 to 0.928 |
| `parser.ts` | 0.795 to 0.845 | 0.485 to 0.594 | 0.727 to 0.776 | 0.929 to 0.980 | 0.546 to 0.568 | 0.770 to 0.833 |
| `gen-textmate.ts` | 0.910 to 0.990 | 0.642 to 0.779 | 0.915 to 0.974 | 1.073 to 1.092 | 0.705 to 0.730 | 0.952 to 1.016 |
| `typescript.ts` | 0.823 to 0.882 | 0.589 to 0.683 | 0.714 to 0.726 | 0.931 to 0.978 | 0.795 to 0.804 | 0.718 to 0.761 |

- Machines: once: EPYC 7763, EPYC 9V45 x2, Intel Xeon Platinum 8573C; fresh: EPYC 7763, EPYC 9V45 x2, Intel Xeon Platinum 8370C; reuse: EPYC 9V45,
  EPYC 9V74 x2, Intel Xeon 6975P-C.
- "Before" is `2e18e523`, other runs (51096190953, 51096198970, 51096206639, 51096214160) on other machines, so the two halves of the table are not a
  comparison; the same-job comparison is under "The typed AST's nodes in one storage".
- On the parts the shape covered at `47c3f8d7` the typed AST was at once 0.95 to 0.98, 0.95 to 1.01, 1.17 to 1.24 and 0.95 to 0.99 on
  `checker.ts`, `parser.ts`, `gen-textmate.ts` and `typescript.ts` (runs 51068459090, 51068475103, 51068492087, 51068509810).
- At `47c3f8d7`, against `0cad5f31` in the same jobs, the CST build took 0.92 to 1.04 of the time, the typed build 0.92 to 1.04 except on `checker.ts` in
  fresh mode: 0.67 to 0.74, at 11% fewer instructions. The rest of that step is
  the allocator's, not the parser's (lane job 51072035590, page faults and `brk` calls): after a parse glibc gives the free top of the heap
  back to the system when it is larger than twice the largest mapped block freed so far. On `checker.ts` that block is the token buffer, 4,892 KB, so the limit is
  9,784 KB. `0cad5f31` gave back 9,896 KB after every parse and touched them again (2,828 page faults a parse); one list less at the end of
  the heap (the last growth of the slot stack, 320 KB) brought `47c3f8d7` just under the limit (149 faults). It is luck of this length: with the same text cut to 40 lengths, both parsers
  give the memory back at 39. The two states are 4.2 to 4.8 and 6.3 to 8.4 ns per byte. Every figure in a `fresh` column of this file, monogram's and
  oxc's, can stand on either side of such a limit; `reuse` figures cannot. The one storage does not end this (new buffers are all freed at the end of
  a parse); it is in the slow state less often and pays less there.

Instructions per parse (`measure-profile` full scope, run 51096220595; the CST build has not changed since), monogram ÷ oxc:

| input, CST build | reuse | fresh |
|:--|--:|--:|
| `checker.ts` | 0.842 | 0.845 |
| `typescript.js` | 0.879 | 0.880 |
| `parser.ts` | 0.846 | 0.863 |
| `typescript.d.ts` | 0.953 | 0.972 |
| 2 MB synthetic file | 0.911 | 0.913 |
| non-ASCII-heavy file | 0.870 | 0.892 |
| `gen-textmate.ts` | 0.870 | 0.885 |
| `typescript.ts` | 0.675 | 0.705 |
| dense `;` | 0.983 | 0.986 |
| dense `a+a+…` | 0.760 | 0.760 |
| `jsx-corpus.tsx` | 1.143 | 1.167 |
| `jsx-corpus.jsx` | 1.078 | 1.166 |

The typed build's counts are under "Like for like".

### TSX after two lexer changes: time in three modes, and instructions (2026-12-23, `2b0578e7`)

Measured on `59709cb1`, whose code landed unchanged as `2b0578e7`; its base `6feead7b` ran in the same jobs. `measure-bench` runs
51247655798, 51247663484 and 51247671329, grammar `typescriptreact`, 9 alternating rounds each. monogram ÷ oxc, lowest and highest of the runs' medians.
Every file has a typed AST as a whole, `namespace A.B {}` included.

| input | build | once | fresh | reuse | reuse, base |
|:--|:--|--:|--:|--:|--:|
| `real.tsx` | CST | 0.805 to 0.876 | 0.794 to 0.870 | 0.724 to 0.823 | 0.753 to 0.839 |
| `real.tsx` | typed AST | 0.827 to 0.872 | 0.528 to 0.691 | 0.795 to 0.882 | 0.828 to 0.919 |
| `jsx-corpus.tsx` | CST | 0.896 to 0.948 | 0.917 to 1.000 | 0.831 to 0.913 | 0.899 to 0.985 |
| `jsx-corpus.tsx` | typed AST | 0.990 to 1.023 | 0.862 to 0.960 | 0.937 to 0.969 | 1.003 to 1.051 |
| `gen-tm.tsx` | CST | 0.854 to 0.897 | 0.876 to 0.914 | 0.733 to 0.794 | 0.738 to 0.799 |
| `gen-tm.tsx` | typed AST | 0.927 to 0.960 | 0.636 to 0.785 | 0.887 to 0.932 | 0.902 to 0.944 |

- Machines: once: EPYC 7763, EPYC 9V45, EPYC 9V74; fresh: EPYC 7763, EPYC 9V74, Intel Xeon 6975P-C; reuse: EPYC 7763, Intel Xeon 6975P-C x2.
- With new buffers the typed AST takes less time than the CST although it executes more instructions. That column depends on the exact size of the
  file, as explained above; `reuse` does not.
- One run with the `typescript` grammar, 51247677515, on code these changes leave alone: typed AST, reuse: `checker.ts` 0.744, `parser.ts` 0.719,
  `typescript.ts` 0.627, `gen-textmate.ts` 0.887. One run is one machine.

Instructions (`measure-profile` full scope, run 51247646866), monogram ÷ oxc:

| input | CST, reuse | typed AST, reuse | CST, fresh | typed AST, fresh |
|:--|--:|--:|--:|--:|
| `real.tsx` | 0.919 | 0.997 | 0.930 | 1.066 |
| `jsx-corpus.tsx` | 1.025 | 1.114 | 1.049 | 1.213 |
| `gen-tm.tsx` | 0.888 | 1.033 | 0.902 | 1.097 |
| `checker.ts` | 0.838 | 0.839 | 0.842 | 0.894 |
| `parser.ts` | 0.844 | 0.846 | 0.861 | 0.914 |
| `typescript.ts` | 0.670 | 0.743 | 0.699 | 0.805 |
| `gen-textmate.ts` | 0.866 | 1.011 | 0.881 | 1.076 |

### TSX: time in three modes, and instructions (2026-12-22, `3c0920bc`)

The first times on TSX, and the first typed AST of it. `measure-bench` runs 51158935715, 51158957699, 51158977664 and 51158994371 with the grammar
`typescriptreact`, 9 alternating rounds each; oxc parses the same text as TSX. monogram ÷ oxc, lowest and highest of the machines' medians.

| input | build | once | fresh | reuse |
|:--|:--|--:|--:|--:|
| `jsx-corpus.tsx`, whole | CST | 0.931 to 1.021 | 0.978 to 1.043 | 0.888 to 0.978 |
| `jsx-corpus.tsx`, the part with a typed AST | CST | 0.995 to 1.096 | 0.929 to 1.056 | 0.932 to 1.034 |
| the same | typed AST | 1.102 to 1.217 | 0.736 to 0.945 | 1.140 to 1.185 |
| `gen-tm.tsx`, whole | CST | 0.846 to 0.885 | 0.872 to 0.907 | 0.722 to 0.799 |
| the same | typed AST | 0.952 to 1.021 | 0.662 to 0.804 | 0.926 to 0.979 |

- `jsx-corpus.tsx` is the element code of the compiler's JSX conformance tests that both parsers accept. The part with a typed AST leaves out two
  statements that hold `namespace A.B {}` (they had no typed AST then, and have one now) and, with them, the comments between statements: 79% of the bytes. The CST's ratios are higher on that part; that comments
  cost monogram less than oxc is the likely reason, not measured.
- `gen-tm.tsx` is `gen-textmate.ts` under another name: TypeScript without elements, read by the TSX parser.
- Machines: once: EPYC 7763 x2, EPYC 9V74, Intel Xeon 6973P-C; fresh: EPYC 7763 x2, EPYC 9V74, Intel Xeon Platinum 8573C; reuse: EPYC 7763, EPYC 9V74,
  Intel Xeon 6975P-C, Intel Xeon Platinum 8573C.
- The low `fresh` figures of the typed AST depend on the file's exact size, as explained above; `reuse` does not.

Instructions (`measure-profile` full scope, run 51159012513), monogram ÷ oxc, the part with a typed AST:

| input | CST, reuse | typed AST, reuse | CST, fresh | typed AST, fresh |
|:--|--:|--:|--:|--:|
| `jsx-corpus.tsx` | 1.191 | 1.364 | 1.213 | 1.460 |
| `gen-tm.tsx` | 0.901 | 1.089 | 0.916 | 1.154 |

### Real React code (2026-12-22, `fa66139f`, the parser of `f5c99d25`)

`real.tsx` is 139 files, 519 KB, of the pinned TSX corpus: of the files that hold an element, in name order, every 13th
([`real-input.ts`](../test/bench-rust-profile/real-input.ts) has the rule and the hash). It has 26.7 elements per 1,000 tokens (the whole corpus of
1,850 files: 25.7) and 8.5% of its bytes in comments (8.0%). tsc, oxc and monogram accept all 139 files, and all their statements have a typed AST.
Some of shadcn/ui's components occur in several similar versions in it; how much that narrows the sample was not measured.

`measure-bench` runs 51172640397, 51173966492, 51173979966 and 51173997786, `typescriptreact`, 9 alternating rounds each. monogram ÷ oxc, lowest and
highest of the runs' medians:

| input | build | once | fresh | reuse |
|:--|:--|--:|--:|--:|
| `real.tsx` | CST | 0.835 to 0.889 | 0.816 to 0.897 | 0.746 to 0.847 |
| `real.tsx` | typed AST | 0.897 to 1.014 | 0.581 to 0.772 | 0.906 to 0.991 |
| `jsx-corpus.tsx`, whole | CST | 0.948 to 1.026 | 0.974 to 1.064 | 0.879 to 0.975 |
| `jsx-corpus.tsx`, the part with a typed AST | typed AST | 1.093 to 1.234 | 0.717 to 0.945 | 1.138 to 1.185 |
| `gen-tm.tsx`, the part with a typed AST | typed AST | 0.950 to 1.002 | 0.659 to 0.832 | 0.925 to 0.980 |

- Machines: once: Intel Xeon Platinum 8573C x2, EPYC 9V45, EPYC 9V74; fresh: EPYC 9V45 x2, Intel Xeon 6973P-C, EPYC 7763; reuse: EPYC 7763 x2, Intel
  Xeon Platinum 8573C, Intel Xeon 6975P-C. With `once` both runs on the 8573C are the ones above 1 for the typed AST of `real.tsx`.
- Instructions (`measure-profile` full scope, run 51174015326), monogram ÷ oxc: CST 0.987 with kept buffers and 0.999 with new ones; typed AST 1.162
  and 1.231. As on the other inputs monogram needs less time per instruction than oxc.

### The typed AST's nodes in one storage (2026-12-22, `land/typed-one-arena`)

Until this landing the typed AST had a growing list per node kind, about 200 of them. Now every node is a run of 32-bit words (start, end, the
small fields packed, then an id per child and two words per string or list) in blocks of 8 KB that never move; `ast.get(id)` reads them back into the
kind's struct, without `unsafe`. Change of time against `ddaf87c6` in the same lane job, medians of the runs below:

| change of time | `checker.ts` | `parser.ts` | `gen-textmate.ts` | `typescript.ts` |
|:--|--:|--:|--:|--:|
| one parse per process | −9.5% | −13.6% | −14.8% | −14.2% |
| new buffers, the whole file | −13.6% | −11.0% | −8.8% | −22.4% |
| new buffers, mean over 21 to 24 lengths of the file | −8.8% (−4.6% to −11.2%) | −32.5% | −22.4% | −17.9% |
| kept buffers | −7.4% | −5.9% | −5.4% | −4.5% |
| walking the tree again and again | −10.8% (+2% and +5% on Intel) | −10.7% | −11.5% | −5.7% |
| parse and one walk, new buffers | −9.3% | −8.9% | −2.1% | −18.3% |

45 files of the TypeScript compiler parsed in turn with new buffers: −21.9%.

- Runs: lane jobs 51112648066 (Intel Xeon 6975P-C), 51112659564 (Intel Xeon Platinum 8573C), 51112685662 and 51116946610 (EPYC 7763), 51112765682 (EPYC 9V74), 5 alternating rounds each. The lengths: each file cut at 21 to 24 places, each length parsed again and again with new buffers.
- **`checker.ts` over the lengths gains less than the bar set for this landing (10%), and landed all the same**: at most lengths both parsers lose their memory to the
  system after every parse, so only the saved work and the saved pages remain.
- Walking the tree: a parent is built after its children and read before them. With all nodes in one row a walk of a tree larger than the processor's L2 cache
  (`checker.ts`: several MB, against 2 MB) took 5% to 10% longer than with the lists on Intel machines, whatever it read of a node. So the leaves, nodes without children, have a row of
  blocks of their own, which a walk reads as it lies.
- The first walk right after a single parse of `checker.ts` still takes 22% to 28% longer on Intel (about 0.5 ms), and less than before on AMD; on `parser.ts` and `gen-textmate.ts`
  it took between 18% less and 18% more, a few hundredths of a millisecond.
- Blocks of 64 KB were slower with new buffers on `parser.ts` (21% to 47%); strings in one word instead of two saved memory and lost time there.
- A source of 45 bytes holds 18 KB (3 KB before): a block for each row. The parser's source text is 3.9% longer (2.97 to 3.09 MB), its machine code
  the same size, and it compiles in 43.4 s instead of 41.8 s (medians of 5, which overlap).

### Time, one parse per process included (2026-12-22, `land/bench-typed`)

`measure-bench` runs 51049460166, 51049467198, 51049474856, 51051477043, 51051481950, 51051487664, 51053436128, 51053443043, 51053449445, 9 alternating rounds each, on the parser of `0cad5f31` (superseded by the section above for the
figures; kept for the noise, the drivers and where a single parse spends its time). monogram ÷ oxc
(below 1: monogram takes less time); a cell is the lowest and the highest of the machines' medians. Modes: `once` = the first
parse of a new process, a round's figure being the median of 11 processes (the clock covers the parse up to the finished
tree, not the start of the process nor the reading of the file); `fresh` = repeated parses with a new builder / allocator each; `reuse` = one kept.

| CST build, whole files | once | fresh | reuse |
|:--|--:|--:|--:|
| `checker.ts` | 0.873 to 0.937 | 0.908 to 0.939 | 0.762 to 0.810 |
| `typescript.js` | 0.875 to 0.938 | 0.934 to 0.972 | 0.784 to 0.832 |
| `parser.ts` | 0.861 to 0.921 | 0.879 to 0.912 | 0.747 to 0.788 |
| `typescript.d.ts` | 0.845 to 0.920 | 0.849 to 0.905 | 0.790 to 0.848 |
| 2 MB synthetic file | 0.875 to 0.985 | 0.918 to 0.996 | 0.783 to 0.855 |
| non-ASCII-heavy file | 0.810 to 0.918 | 0.864 to 0.918 | 0.707 to 0.764 |
| `gen-textmate.ts` | 0.855 to 0.908 | 0.882 to 0.915 | 0.746 to 0.784 |
| `typescript.ts` | 0.734 to 0.800 | 0.616 to 0.622 | 0.613 to 0.632 |

| on the part the typed shape covers | build | once | fresh | reuse |
|:--|:--|--:|--:|--:|
| `checker.ts` | typed AST | 0.959 to 1.033 | 0.872 to 0.929 | 0.840 to 0.944 |
| `checker.ts` | CST | 0.886 to 0.962 | 0.919 to 0.971 | 0.770 to 0.818 |
| `parser.ts` | typed AST | 0.999 to 1.076 | 0.627 to 0.752 | 0.815 to 0.871 |
| `parser.ts` | CST | 0.907 to 0.973 | 0.531 to 0.654 | 0.760 to 0.810 |
| `gen-textmate.ts` | typed AST | 1.202 to 1.301 | 0.962 to 1.094 | 1.044 to 1.096 |
| `gen-textmate.ts` | CST | 0.953 to 1.021 | 0.891 to 0.939 | 0.816 to 0.864 |
| `typescript.ts` | typed AST | 0.947 to 1.006 | 0.723 to 0.819 | 0.750 to 0.799 |
| `typescript.ts` | CST | 0.743 to 0.765 | 0.682 to 0.718 | 0.618 to 0.647 |

- Machines: once: 8 (EPYC 7763 x3, EPYC 9V45 x2, EPYC 9V74, Intel Xeon 6973P-C, Intel Xeon Platinum 8573C); fresh: 4 (EPYC 7763, EPYC 9V74 x2, Intel Xeon Platinum 8573C); reuse: 3 (EPYC 7763, EPYC 9V74, Intel Xeon Platinum 8573C).
- Noise: each job also timed the same parser as its own baseline; those medians are within 3.2% of 1.
- **Both drivers now parse on the main thread.** Until this landing monogram's driver parsed on a spawned thread and
  oxc's on the main one. glibc gives a spawned thread its own heap, which grows in smaller steps: in a single parse that cost monogram 1% to 10%
  and oxc 1% to 4% (run 51047126830). So every older time in this file with new buffers is slightly against monogram.

Where a single parse spends its time (lane jobs 51049514935 and 51049591200; ms; one driver for all, 40 rounds). Work = the same
parse with kept buffers; page faults = what goes away when the heap's pages were touched before the clock:

| covered input, CPU | build | total | work | new lists | cold caches | page faults | pages touched |
|:--|:--|--:|--:|--:|--:|--:|--:|
| `checker.ts`, EPYC 7763 | typed AST | 20.93 | 12.79 | 0.64 | 0.36 | 7.14 | 3,686 |
| | CST | 19.33 | 11.83 | 0.14 | 0.30 | 7.06 | 3,877 |
| | oxc | 21.70 | 15.54 | 0.03 | 0.17 | 5.96 | 2,902 |
| `checker.ts`, Xeon 6975P-C | typed AST | 15.05 | 9.82 | 0.81 | 0.16 | 4.25 | 3,686 |
| | oxc | 14.27 | 11.14 | 0.01 | 0.16 | 2.96 | 2,902 |
| `gen-textmate.ts`, EPYC 7763 | typed AST | 2.31 | 1.29 | 0.14 | 0.20 | 0.68 | 421 |
| | CST | 1.86 | 1.06 | 0.02 | 0.13 | 0.66 | 398 |
| | oxc | 1.94 | 1.27 | 0.02 | 0.13 | 0.52 | 285 |

So the first parse is slower than a repeated one mostly because of new memory, for all three, and monogram touches more of it: it stores
every token (16 bytes each, 4.9 MB on `checker.ts`), and the typed build grew a list per node kind. The size of the code is not
measurable in it (mapping or reading all of it before the clock changes nothing; the program file was in the page cache).

What the instruction counts with new buffers cannot say: Callgrind counts a copy of about 8 KB to 1 MB as one instruction per
byte (65,533 for 65,536 bytes, run 51038965389), so it overstates what growing a list costs, and it does not see page faults at all.

### Like for like: the typed AST against oxc's AST

`emitParser(grammar, rustTarget, { shape })` with the tsc shape's synthesized subset
([`test/fixtures/shape-tsc-synthesized.ts`](../test/fixtures/shape-tsc-synthesized.ts)) builds a typed
AST, as oxc does. Instructions per parse, `measure-profile` full scope, run 51116998868 (2026-12-22, `land/typed-one-arena`), on the
whole files (`shape-inputs.ts` gives the part a shape covers, which is all of these four); both parsers accept each input with no error:

| input | CST build | typed build | oxc | typed ÷ CST | typed ÷ oxc | at `2e18e523` | CST ÷ oxc |
|:--|--:|--:|--:|--:|--:|--:|--:|
| `checker.ts`, reuse | 98,227,279 | 101,526,873 | 116,705,519 | 1.034 | **0.870** | 0.887 | 0.842 |
| `checker.ts`, fresh | 98,586,013 | 107,941,945 | 116,645,188 | 1.095 | **0.925** | 0.922 | 0.845 |
| `parser.ts`, reuse | 17,405,524 | 18,011,367 | 20,573,253 | 1.035 | **0.875** | 0.896 | 0.846 |
| `parser.ts`, fresh | 17,766,374 | 19,429,630 | 20,577,328 | 1.094 | **0.944** | 0.986 | 0.863 |
| `gen-textmate.ts`, reuse | 15,723,714 | 19,138,594 | 18,078,365 | 1.217 | **1.059** | 1.076 | 0.870 |
| `gen-textmate.ts`, fresh | 15,991,048 | 20,318,047 | 18,077,513 | 1.271 | **1.124** | 1.165 | 0.885 |
| `typescript.ts`, reuse | 2,053,619 | 2,701,452 | 3,041,823 | 1.315 | **0.888** | 0.903 | 0.675 |
| `typescript.ts`, fresh | 2,145,603 | 2,908,012 | 3,044,931 | 1.355 | **0.955** | 0.989 | 0.705 |

With kept buffers the typed build executes 13%, 12% and 11% fewer instructions than oxc on `checker.ts`, `parser.ts` and `typescript.ts`,
and 6% more on `gen-textmate.ts`; with new buffers per parse 7%, 6% and 4% fewer, and 12% more. `gen-textmate.ts`
is the text with the most strings and objects: decoding its string literals and templates is part of what is left (1,900 allocator calls a parse with kept
buffers, against 22, 17 and 0 on the other three).

`land/typed-one-arena` took 1.6% to 2.3% off with kept buffers; with new ones 3.5% to 4.3% off three files and 0.4% more on `checker.ts`, whose lists grew by moving
pages, which costs no instructions of the parser; the time fell there too (above). Peak memory of a parse (counted, bytes alive at once): `checker.ts` 18.4 to 14.5 MB, `parser.ts` 3.36 to 2.61 MB, `gen-textmate.ts` 2.82 to
2.14 MB, `typescript.ts` 400 to 333 KB.

`land/typed-rules-direct` took 1.9% to 7.0% off the typed build (kept buffers, against the master it was cut from, `dbeeca2e`). Statements, declarations, bindings and
the arms with optional, alternative or repeated parts (objects, arrays, `new`, blocks) now build their node from local variables, as most expressions did
since the landing before; an element of a list becomes its word as soon as it is parsed. 240 of the shape's 256 arms can, and they are 96% to 99% of the arms
finished on the four inputs. Conditional expressions, arrow functions and the candidates of a rule that keeps the longest of several arms still use the stack of slots.

The landing before (`land/typed-expr-direct`, run 51031513745) took 5.4% to 7.9% off: an expression's or type's children used to be written to a stack of
slots (40 to 48 bytes each) and read back by the function that builds the node; a Pratt rule returns its value in two registers.

The one before that (`land/oxcast-text`, 1.9% to 11.2% off), on `checker.ts`, reuse, step by step
(runs 51001255836, 51001255544, 51003048736, 51007361309):

- a `match` on an operator's or keyword's text was a list of string comparisons, and is a decision tree on its bytes; a value chosen
  among constants is recognised by its constant: −4.7%;
- a number, string or escape flag that needs no cooking keeps its source text: −1.9% (gen-textmate.ts −4.3%), and the allocator
  calls of a parse with kept buffers fall from 4,751 to 22;
- a union's kinds are numbered next to each other, so a node becomes its union's variant by one subtraction: −0.7%;
- a node's arena grows out of line, so building a node needs no stack frame: about −2%.

What the two trees hold, on the part of `checker.ts` the shape covered before `land/shape-tsc-cover` (2.52 MB, 305,641 tokens; not counted again on the whole file): monogram
265,427 nodes (23.2 bytes each on average in the lists of then; about 16% less in today's storage, computed from the layout) and 66,062 list words, 6.7 MB; oxc 242,147 nodes in 11.7 MB of arena. They
agree on the constructs (both 17,965 calls, 6,090 `if` statements, 2,835 parenthesized expressions). They differ in this:

- monogram's has a node per operator and `?` / `:` / `=>` token (as tsc's does); oxc keeps an enum field, and has nodes monogram
  has not (a function's body and parameter list, a type annotation);
- oxc decodes a number into its value; monogram keeps the text (tsc's normalized one);
- both decode names and strings, and keep spans; neither keeps the other tokens or the comments' text (oxc
  also lists the comments' spans).

"Covered" means built and equal to `tsc`'s node in kind, position, fields and order (gate `shape-typed-tsc`; per input in
[`shape-typed-tsc-record.json`](../test/shape-typed-tsc-record.json)).

What it does not speak for: type declarations (`typescript.d.ts` is not measured) and elements. Times are in the section above.

### monogram `73afbea1` (2026-12-22)

The CST build, on the tree that keeps every token. The times are superseded by "Time, one parse per process included" above
(monogram's side here ran on a spawned thread, which is slightly against it in the fresh column). Time: `measure-bench` runs 51014108415, 51017875493 and 51017884116,
9 rounds each; a cell is the lowest and the highest of the three medians. Instructions: `measure-profile` full scope, run
51014120203. monogram ÷ oxc (below 1: monogram takes less):

| input | time, reuse | time, fresh | instructions, reuse | instructions, fresh |
|:--|--:|--:|--:|--:|
| `checker.ts` | 0.794 to 0.855 | 0.945 to 0.982 | 0.904 | 0.908 |
| `typescript.js` | 0.806 to 0.867 | 0.978 to 1.021 | 0.917 | 0.917 |
| `parser.ts` | 0.774 to 0.845 | 0.916 to 0.965 | 0.904 | 0.921 |
| `typescript.d.ts` | 0.861 to 0.936 | 0.500 to 0.681 | 1.026 | 1.045 |
| 2 MB synthetic file | 0.839 to 1.046 | 0.987 to 1.044 | 0.946 | 0.947 |
| non-ASCII-heavy file | 0.748 to 0.802 | 0.901 to 0.970 | 0.898 | 0.921 |
| `gen-textmate.ts` | 0.783 to 0.830 | 0.931 to 0.965 | 0.907 | 0.922 |
| `typescript.ts` | 0.630 to 0.671 | 0.477 to 0.576 | 0.696 | 0.725 |
| dense `;` | not timed | not timed | 1.005 | 1.008 |
| dense `a+a+…` | not timed | not timed | 0.789 | 0.790 |
| `jsx-corpus.tsx` | not timed | not timed | 1.205 | 1.229 |
| `jsx-corpus.jsx` | not timed | not timed | 1.127 | 1.214 |

- CPUs: reuse on an Intel Xeon 6973P-C, an AMD EPYC 9V74 and an EPYC 7763; fresh on an EPYC 9V45, an EPYC 9V74 and a Xeon
  6973P-C. One machine's medians are not the result: `typescript.js` in fresh mode is ahead of oxc on one CPU and behind on
  the other two.
- The 1.046 of the synthetic file in reuse mode is the Xeon's; the two EPYCs give 0.839 and 0.872. The same parser source
  built with its code placed differently runs that file 5% to 26% faster or slower on Intel, at equal instruction counts.
- Reuse is slower against oxc than in the table of 2026-11-23 below (`checker.ts` was 0.776): since then the tree keeps
  every token (next section).

### The default tree keeps every token (2026-11-29, `land/lossless-cst`)

Since this landing the default CST of the Rust, Go and TS targets holds every token as a leaf,
punctuation included, as the interpreter's always did. From #56 until this landing it dropped the
punctuation leaves, so every row below this section was measured on a tree without them: a CST
that was not lossless. Keeping them costs the Rust parse 2% to 5% more instructions on the real
inputs (`dense-semi.ts`, which is almost all `;`, 24%), the Go direct engine about 4%; the TS target
executes about 1% fewer blocks but makes 14% to 20% more allocations (one object per leaf; Go fresh
parses allocate 4% to 8% more bytes, `docs/ALLOCATIONS.md`). Instructions per parse,
`measure-profile` full scope, run 46290960497 (A = master 118bee29, M = the landing), monogram ÷ oxc:

| input | reuse, A | reuse, M | fresh, A | fresh, M |
|:--|--:|--:|--:|--:|
| `checker.ts` | 0.896 | 0.915 | 0.900 | 0.919 |
| `typescript.js` | 0.893 | 0.914 | 0.894 | 0.914 |
| `parser.ts` | 0.891 | 0.914 | 0.907 | 0.938 |
| `typescript.d.ts` | 0.997 | 1.034 | 1.014 | 1.053 |
| 2 MB synthetic file | 0.921 | 0.957 | 0.923 | 0.960 |
| non-ASCII-heavy file | 0.879 | 0.895 | 0.913 | 0.923 |
| `gen-textmate.ts` | 0.924 | 0.947 | 0.942 | 0.967 |
| `typescript.ts` | 0.725 | 0.746 | 0.788 | 0.826 |
| dense `;` | 0.957 | 1.191 | 0.959 | 1.194 |
| dense `a+a+…` | 0.809 | 0.787 | 0.811 | 0.788 |
| `jsx-corpus.tsx` | 1.346 | 1.409 | 1.391 | 1.446 |
| `jsx-corpus.jsx` | 1.224 | 1.287 | 1.348 | 1.433 |

On `checker.ts` monogram now runs 106.8M instructions per parse in reuse mode (was 104.6M), oxc
116.7M. `typescript.d.ts` crosses above oxc: 3.4% more in reuse mode (was 0.3% less). Time was not
re-measured.

### monogram `bf18adc` (2026-11-23)

Time: `measure-bench` run 45244727475 (both modes on AMD EPYC 9V74). Instructions:
`measure-profile` full scope, run 45242296642 at `7b713ea` (AMD EPYC 7763); no commit between
`7b713ea` and `bf18adc` changes an instruction count (`bf18adc`'s own profile: every input equal
to its base). oxc accepted every input in the table (an input either parser rejects gets no
ratio). Time per parse and instructions per parse, monogram ÷ oxc (below 1: monogram takes less):

| input | time, reuse (range over 9 rounds) | time, fresh | instructions, reuse | instructions, fresh |
|:--|--:|--:|--:|--:|
| `checker.ts` (TypeScript compiler, 3.2 MB) | 0.776 (0.754-0.786) | 0.849 | 0.885 | 0.889 |
| `typescript.js` (npm `typescript` 5.9.3, 9.1 MB) | 0.763 (0.759-0.774) | 0.802 | 0.881 | 0.882 |
| `parser.ts` (TypeScript compiler) | 0.746 (0.741-0.749) | 0.837 | 0.881 | 0.897 |
| `typescript.d.ts` (npm `typescript` 5.9.3) | 0.812 (0.809-0.821) | 0.789 | 1.005 | 1.022 |
| 2 MB synthetic file | 0.746 (0.712-0.762) | 0.889 | 0.919 | 0.921 |
| non-ASCII-heavy file | 0.689 (0.668-0.696) | 0.848 | 0.875 | 0.909 |
| [`src/editor/gen-textmate.ts`](../src/editor/gen-textmate.ts) at `2632c2c` | 0.768 (0.760-0.772) | 0.980 | 0.910 | 0.929 |
| [`typescript.ts`](../typescript.ts) at `2632c2c` | 0.645 (0.633-0.662) | 0.481 | 0.717 | 0.780 |
| dense `;` (1 MB of empty statements) | not timed | not timed | 0.966 | 0.968 |
| dense `a+a+…` (1 MB) | not timed | not timed | 0.805 | 0.806 |

How to read it:

- Monogram's parse takes less time than oxc's on every timed input in both modes, and executes
  fewer instructions on nine of the ten counted inputs; `typescript.d.ts` (type declarations) is
  level (0.5% more in reuse mode, 2.2% more in fresh mode).
- On `checker.ts` monogram runs 103.3M instructions per parse, oxc 116.7M.
- Time ratios depend on the runner's CPU model: one day earlier, `cdf0e6b` on an Intel Xeon 6975P-C gave
  0.680 to 0.860 in reuse mode (run 45222935238; `checker.ts` 0.805). Compare time ratios only
  within one job; the instruction columns are the stable ones.
- The products differ (CST against AST), as stated above; this is not a like-for-like claim.
#### The element inputs (TSX and JSX)

`measure-profile` full scope, run 45276033027, monogram at `143e93b` (with only the input change of
the harness on top), AMD EPYC runner; Callgrind instructions per parse. The inputs
([`element-inputs.ts`](../test/bench-rust-profile/element-inputs.ts)) are the tsc conformance
corpus's element code filtered to the parts BOTH parsers accept (and tsc's parser): 319 TSX parts of
the 425 that contain a tag (tsc's parser accepts 364, the interpreter 360 of those, oxc rejects 2 of
them, 39 left out for repeating an earlier part's export), 67 JSX parts of the 366 that tsc's parser
accepts (the interpreter 85, 18 left out for a repeated export); each input joins its parts. Both
parsers accept every part and each joined input.

| input | bytes | parts | oxc, reuse | monogram, reuse | ÷ oxc | oxc, fresh | monogram, fresh | ÷ oxc |
|:--|--:|--:|--:|--:|--:|--:|--:|--:|
| `jsx-corpus.tsx` (typescriptreact) | 168,466 | 319 | 10,380,015 | 13,982,077 | 1.347 | 10,366,486 | 14,436,673 | 1.393 |
| `jsx-corpus.jsx` (javascriptreact) | 9,335 | 67 | 503,319 | 613,844 | 1.220 | 503,660 | 643,825 | 1.278 |

(These are the counts of 2026-11-23; the current ones are in the section on `2e18e523` above.) On element code monogram executed
22% to 39% more instructions than oxc, where on plain TypeScript
it executes fewer (the table above). Per token of `jsx-corpus.tsx` (33,089 tokens) monogram runs
422.6 instructions (reuse) against 297.1 on `checker.ts` in the same run, oxc 313.7 against 334.5:
monogram's cost per token rises by 42% on element code and oxc's falls by 6%. Of monogram's
+125.5 per token, the lexer alone accounts for +48.5 (190.8 against 142.3: the element frames,
text runs and holes of the section "Recorded result: element dialects" below, where the same
lexer figure was 203.7 on an earlier corpus), the rest is the parse.

### monogram `e6cc55c` (2026-11-22)

`measure-bench` run 45042153759 (reuse: AMD EPYC 9V45; fresh: AMD EPYC 9V74) and
`measure-profile` full scope, run 45042161482. Time per parse and instructions per parse,
monogram ÷ oxc (below 1: monogram takes less):

| input | time, reuse (range over 9 rounds) | time, fresh | instructions |
|:--|--:|--:|--:|
| `checker.ts` (TypeScript compiler, 3.2 MB) | 0.908 (0.870-0.935) | 0.922 | 1.03 |
| `typescript.js` (npm `typescript` 5.9.3, 9.1 MB) | 0.891 (0.868-0.917) | 0.872 | 1.04 |
| `parser.ts` (TypeScript compiler) | 0.898 (0.863-0.912) | 0.914 | 1.04 |
| `typescript.d.ts` (npm `typescript` 5.9.3) | 0.941 (0.915-0.982) | 0.839 | 1.13 |
| 2 MB synthetic file | 0.916 (0.876-0.953) | 1.032 | 1.10 |
| non-ASCII-heavy file | 0.733 (0.716-0.745) | 0.953 | 1.05 |
| [`src/editor/gen-textmate.ts`](../src/editor/gen-textmate.ts) at `2632c2c` | 0.882 (0.873-0.904) | 1.048 | 1.04 |
| [`typescript.ts`](../typescript.ts) at `2632c2c` | 0.723 (0.700-0.741) | 0.549 | 0.91 |
| dense `;` (1 MB of empty statements) | not timed | not timed | 1.34 |
| dense `a+a+…` (1 MB) | not timed | not timed | 0.99 |

How to read it:

- On these inputs and these two CPU models monogram's parse takes less time than oxc's in reuse
  mode on every timed input, while executing 3% to 13% more instructions on seven of those eight. Both hold at
  once because the cost per instruction differs; an earlier run of an older commit on an Intel
  Xeon ordered one input the other way. The ratios are not a property of the parsers alone.
- The products differ (CST against AST), as stated above. This is not a claim that monogram is
  the faster parser.
- Where monogram does more work: `typescript.d.ts` (type-declaration-heavy) and dense empty
  statements.
- On `checker.ts` monogram runs 120.2M instructions per parse (50.1M of them lexing), oxc
  116.6M.

### monogram `8d75e66` (2026-11-22, before the lexer and decision work)

The same method, two runs per mode (runner CPUs AMD EPYC 7763, one reuse run on an EPYC 9V74).
Time per parse, monogram ÷ oxc:

| input | reuse mode | fresh mode |
|:--|--:|--:|
| `checker.ts` | 1.032 / 1.091 | 1.063 / 1.041 |
| `typescript.js` | 1.024 / 1.039 | 0.999 / 0.985 |
| `parser.ts` | 1.030 / 1.074 | 1.048 / 1.052 |
| `typescript.d.ts` | 1.143 / 1.127 | 1.023 / 1.018 |
| 2 MB synthetic file | 1.150 / 1.117 | 1.159 / 1.159 |
| non-ASCII-heavy file | 1.435 / 1.402 | 1.360 / 1.356 |
| `src/editor/gen-textmate.ts` | 0.995 / 1.024 | 1.144 / 1.141 |
| `typescript.ts` | 0.906 / 0.992 | 0.718 / 0.714 |

There monogram executed 26% to 69% more instructions per parse than oxc (1.42 times on
`checker.ts`: 166.0M against 116.6M), measured again in the run above as its baseline.

These tables are hand-written from on-demand runs and are not regenerated. In reuse mode
monogram makes no allocator call per parse and neither parser takes a page fault.

## Building the AST directly against building the CST

TypeScript target; 2026-11-24; measured on the part of each real input that the shape covers: the
outermost expression statements the shape builds, concatenated: checker.ts 11.4% and parser.ts
8.8% under the tsc expression shape, typescript.js 17.2% under the ESTree shape; V8 precise block
counts of one parse (test/bench-targets/blocks.ts) and exact allocation counts (alloc-instrument).
The fused shape-building parser (a construct plan per arm, slot positions fixed at generation time,
one flat object literal per node under the keys the shape declares) allocates fewer objects than
the CST build: checker.ts 159,507 against 177,232 (-10%, 5.52 against 6.15 MB), parser.ts 26,166
against 29,229 (-10.5%), typescript.js 868,500 against 871,876 (-0.4%, 27.1 against 28.9 MB). It
still executes 3.6% (checker.ts), 3.8% (parser.ts) and 7.8% (typescript.js) more V8 blocks: the
engine's share is the same, and the builder's share is 631k blocks against the CST builder's 474k
on checker.ts. Part of that gap belongs to the slot-stack form: slot tags and iteration markers,
and a missing-value check on each child read, which a partial shape needs and a total one does
not. The rest is work an AST has and a CST does not: cooked strings (names and values; about 22k
objects on checker.ts), attribute equations (tsc `optional` / `constructorName`; ESTree
`directive`, `optional`, `stringBody`, `constructorName`), and, under ESTree's `chainTop`, one of
the two variants built for each chain link and then discarded (64,555 pairs on typescript.js, 103
on checker.ts with the tsc shape). For comparison, before the fused plan (the uniform
intermediate, S2) the shape build cost 24-36% more blocks and about twice the allocations. The
like-for-like comparison with oxc (typed structs in arenas) is the Rust printer's.

| input (shape) | CST nodes + leaves | shape nodes + lists | allocations CST -> shape | bytes CST -> shape | V8 blocks CST -> shape |
| --- | --- | --- | --- | --- | --- |
| checker.ts, covered (tsc) | 36,260 + 25,736 | 45,216 + 5,011 | 177,232 -> 159,507 (-10.0%) | 6.15 -> 5.52 MB | 4,139,750 -> 4,288,390 (+3.6%) |
| parser.ts, covered (tsc) | 6,103 + 4,039 | 7,388 + 969 | 29,229 -> 26,166 (-10.5%) | 0.99 -> 0.87 MB | 658,496 -> 683,626 (+3.8%) |
| typescript.js, covered (ESTree) | 182,718 + 128,787 | 202,392 + 22,745 | 871,876 -> 868,500 (-0.4%) | 28.9 -> 27.1 MB | 19,949,949 -> 21,506,871 (+7.8%) |

**VOID: the profile's `shape` row from 2026-12-20 at the latest until 2026-12-22** (+30.49% fresh, +23.88% reuse in run
50756491828, typed build over CST build). Its input held four `yield` statements cut out of their
generators, so both builds stopped at a syntax error part-way, and the row compared two rejected parses. The input was
replaced, and a parse that does not accept its whole input now fails the cell. The current figures are under "Like for
like" above. The two sections below are older, of a run whose input (expression statements only, 12% of `checker.ts`) still parsed whole.

### Rust: the first typed build (2026-11-24, measure-profile run 45308730793)

The typed Rust AST build (src/targets/rust-shape.ts: one struct per node kind in its arena) against the CST
build of the same tree, Callgrind instructions of one parse (run.sh phase `shape`, M only), on
checker.cov.ts (checker.ts's 4,648 outermost expression statements the shape builds: 381 KB, 12% of
the file) under the tsc expression shape's synthesized subset (test/fixtures/shape-tsc-synthesized.ts;
47,649 nodes built). The starting point, stated as measured: the first typed build costs 89% more
than the CST build.

| mode | CST build Ir | shape build Ir | Δ |
| --- | --- | --- | --- |
| fresh | 16,125,283 | 30,487,479 | +89.07% |
| reuse | 15,523,392 | 29,149,033 | +87.77% |

Where the extra 14.4M go (self instructions per function, fresh): the engine and the lexer are the
same in both (Parser 8.96M against 9.09M; lexer 6.37M); `Ast::node` 4.56M (38k calls: a scratch
swap, a `match` over ~400 engine arm ids, a 48-byte Slot push, and the plans LLVM inlined there);
the other construct plans 2.08M; the typed constructors `mk<k>` 1.92M (a missing check per field,
the FromW conversion, the arena push); identifier cooking 1.28M plus memchr 0.53M; allocator +1.27M
and memcpy +0.72M (arena growth, Slot copies); value words 0.85M; FromW 0.36M. So the cost is the
builder's per-node overhead (an interpreter of the construct plan: a runtime dispatch on the arm the
accept site already knows) and identifier cooking, not the AST: the CST build writes a node per
rule node and a leaf per token, the typed build 47.6k nodes and no leaves. The reductions follow in
that order (direct per-arm construct calls at the accept sites, shared with the TypeScript target;
a smaller slot; identifiers uncooked when the lexer saw no escape; constructors without checks a
field's rule cannot need), each re-measured here.

### Rust: the typed build against CST build + a converter (a bound, 2026-11-29, master 118bee29)

The `shape` row compares the typed build with the CST build. A user who wants typed nodes does not
have the CST build alone, though. They have the CST build plus a converter that walks the CST and
builds the same typed tree. That converter was not built, so this section gives a BOUND and an
ESTIMATE for it, not a measured row. The Rust CST records each node's rule but not its arm. It also
does not record the grammar tags, iteration markers or record positions that the typed constructs
read, and on master it drops punctuation leaves. So any converter has to find each node's arm again
by matching its children against the rule's arms, the way the reference evaluator does
(src/shape/shape2-eval.ts).

The parts below come from the profile artifact of the merge that became 118bee29 (measure-profile run
46288269222, Callgrind per source line, checker.cov.ts). A one-off script over the artifact's Callgrind files split them; the script is not
in the repository. The parts are:

- P: shared work. Lexer and engine lines whose text is the same in both sources, plus each parser
  function's inlined-std, line-0 and allocator cost up to what the other build spends there.
- C: work only the CST build does (CstBuilder, kids, nodes, EntryMeta, its own engine lines).
- T1: typed-only work that ANY route to the same typed tree must do. This is the `mk<k>` struct
  initialisation, arena push and arena growth; list slab copies; text spans, escape scan and numeric
  cooking.
- T2: typed-only work that exists only because the build goes through slots. This is W encode,
  FromW decode, construct plans reading slots, Slot scratch traffic beyond the CST build's handles,
  need! / commit! / tag sites, and the missing checks in `mk<k>`. The checks are modelled as
  84,733 executed checks × 3 instructions and moved from T1 to T2.

| mode | P | C | T1 | T2 |
| --- | ---: | ---: | ---: | ---: |
| fresh | 14.72M | 1.77M | 3.76M | 5.08M |
| reuse | 14.14M | 1.71M | 2.75M | 5.35M |

| mode | CST build (measured) | typed build (measured) | CST + convert, lower bound | CST + convert, estimate |
| --- | ---: | ---: | ---: | ---: |
| fresh | 16,466,918 | 23,575,738 | 20,226,891 | 22.6M-25.2M |
| reuse | 15,865,035 | 22,219,465 | 18,612,975 | 21.0M-23.6M |
| typed build against it | +43.2% / +40.1% | | +16.6% / +19.4% | +4.3% to -6.3% / +5.9% to -5.7% |

What each row answers:

- **CST build.** What a parse costs a user who reads the CST.
- **Typed build.** What a parse costs a user who wants the typed tree and gets it from the parser.
- **Lower bound.** CST build + T1: a converter whose walk and arm matching cost nothing. No converter
  can cost less than this.
- **Estimate.** The lower bound plus a walk and an arm rediscovery:
  - The walk is 37,939 nodes + 64,768 kid slots, at 15 to 40 instructions each. 40 is the measured
    per-token cost of `tokenize`'s mapping pass over checker.ts; 15 is inferred.
  - The arm rediscovery is about 10 instructions per node plus 5 per child, with the first child
    choosing the arm, plus a re-read of the 26.7k punctuation tokens the CST drops. This is inferred.

So the typed build against the estimate answers "should a user who wants typed nodes use the typed
build?". Today that comparison is about even. The typed build is 16.6% above the lower bound, and
that excess is T2 - C, the slot overhead beyond the CST builder it replaces. The planned steps
(L3a: check only the fields that can be missing; L3c: typed fields decoded where read; L3d:
constructs at accept sites) all remove T2. No step can remove T1. The typed build's floor is
P + T1 = 18.5M fresh, below the lower bound.

Since `land/lossless-cst` the CST build keeps the punctuation leaves (measure-profile run 46290960497):
16,610,344 instructions fresh and 16,122,636 reuse on checker.cov.ts (was 16,466,918 and 15,865,035),
the typed build unchanged at 23,575,738 and 22,219,465, so the typed build is +41.9% / +37.8% against
it (was +43.2% / +40.1%). A converter then reads every punctuation token from the CST and needs no
re-read of the text; the parts above were not split again.

## Recorded result: element dialects (TSX and JSX)

`measure-profile` run 45129600578 (AMD EPYC 7763), M = master `d326d65`. Per token: Rust and Go
Callgrind instructions of one parse (reuse mode) and of the Rust `lex(src)` alone; TS: V8 block
executions of one `parse(src)`.

| input (grammar) | tokens | Rust lexer | Rust parse | Go direct | Go builder | TS blocks |
|:--|--:|--:|--:|--:|--:|--:|
| `checker.ts` (typescript) | 348,866 | 142.3 | 298.9 | 463.0 | 491.2 | 87.7 |
| `gen-textmate.ts` (typescript) | 50,156 | 158.6 | 329.8 | 525.9 | 557.4 | 114.7 |
| `jsx-corpus.tsx` (typescriptreact) | 37,054 | 203.7 | 433.5 | 755.8 | 784.5 | 130.9 |
| control: `gen-textmate.tsx` (typescriptreact) | 50,156 | 163.5 | 334.5 | 534.2 | 553.5 | 114.8 |
| control against `gen-textmate.ts` | | +3.1% | +1.4% | +1.6% | -0.7% | +0.06% |

How to read it:

- A TSX token costs the Rust lexer 45 instructions more than a `gen-textmate.ts` token; about 5 of
  them are the element machinery's overhead on code (the control) and the rest is the token
  mix: text runs, tags and holes, which the frame step lexes.
- The control's Rust lexer +3.1% is no element work: Callgrind's per-line attribution puts it on
  register moves at the merges of the lexer's loops, not on an element line. Before the plain
  rounds ran in an inner loop of their own (`25b9ec7`), the control cost +18.1% Rust lexer,
  +8.6% Rust parse, +25.1% Go direct and +21.5% Go builder (`measure-profile` run 45126133065,
  A = `11a7c70`, AMD EPYC 9V45). The Rust lexer counts of `gen-textmate.ts` and `gen-textmate.tsx` are the
  same in both runs.
- That loop's one known cost: on element-dense JSX (`jsx-corpus.jsx`) an ordinary-scan round
  inside an element goes from the element loop to one plain round and back: +1.2% Rust lexer,
  +0.5% Rust parse against the single-loop lexer (run 45126133065).

The Go and TS targets have not been compared with another parser on full TypeScript (an
earlier Go-vs-tsgo comparison used the JavaScript grammar on repeated snippets, and its harness
is gone). What each target allocates per parse is reported in [ALLOCATIONS.md](ALLOCATIONS.md);
`measure-targets` times them A/B on demand.
