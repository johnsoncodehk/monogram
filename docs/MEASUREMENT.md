# Measuring performance

What the project has learned about its own measurements, and the harnesses that apply it. Every
performance claim in a pull request or in the README comes from one of these, run in CI.

## What decides what

- **Instruction counts decide a logic change.** Callgrind counts are deterministic: the same
  commit gives the same count on any runner. A change that deletes work shows as fewer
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

Six fixed typing sessions ([`test/bench-targets/edit-sessions.ts`](../test/bench-targets/edit-sessions.ts)),
each replayed by the three targets through their public documents (strict: `createDoc` / `NewDoc` /
`Doc::new`; total: `createTotalDoc` / `NewTotalDoc` / `TotalDoc::new`) of parsers emitted with total
parsing: a string typed one character per edit at one place past the middle of the text and deleted
again one character per edit.

| session | text | document | typed | keystrokes | Go arena compactions (at keystroke) |
|---|---|---|---|---:|---|
| `ts-strict` | `typescript.ts` (75 KB), after a statement's `;` | strict | `helloWorldFoo`, 10 rounds | 260 | 1 (169) |
| `ts-broken` | the same place | total | ` if (ok) { foo(a.b); }`, 1 round | 44 | 2 (23, 36) |
| `html-strict` | `html-text.html` (374 KB), inside a word of element text | strict | `hello world`, 16 rounds | 352 | 1 (249) |
| `html-broken` | the same place | total | `<p>hi</p>`, 1 round | 18 | 3 (7, 11, 17) |
| `yaml-strict` | `services.yaml` (103 KB, generated: `test/bench-rust-profile/yaml-input.ts`), at the end of a plain scalar | strict | `hello world`, 2 rounds | 44 | not counted |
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
as TypeScript. The like-for-like figure, monogram's typed AST against oxc's, is under "Like for like":
there monogram executes 9% to 12% fewer instructions than oxc on three of four inputs with kept buffers and 4% more on the fourth. Times are in the next section.

Method: [`test/bench-rust-oxc`](../test/bench-rust-oxc/run.sh) against `oxc_parser` 0.126.0:
both parsers in one GitHub-hosted job, 9 alternating rounds, the median of the per-round time
ratios; instruction counts from [`test/bench-rust-profile`](../test/bench-rust-profile/run.sh)
(Callgrind, one parse plus the drop of what it built). Only ratios inside one job compare.
Reuse mode is the like-for-like mode for memory: one `CstBuilder` kept across parses
(`parse_with`) against one oxc `Allocator` `reset()` before each parse; fresh mode is a new
builder / allocator per parse; once mode is one parse per process.

### monogram `47c3f8d7` (2026-12-22): time in three modes, and instructions

The current figures. Since `0cad5f31` (next section) a plain Rust parse no longer records what only an edited document needs
(`land/watermark`), and more nodes of the typed AST are built from local variables (`land/typed-rules-direct`). Time: `measure-bench` runs
51068459090, 51068475103, 51068492087 and 51068509810, 9 alternating rounds each; the modes and the reading are those of the next
section. monogram ÷ oxc (below 1: monogram takes less time); a cell is the lowest and the highest of the machines' medians.

| CST build, whole files | once | fresh | reuse |
|:--|--:|--:|--:|
| `checker.ts` | 0.875 to 0.918 | 0.881 to 0.915 | 0.750 to 0.767 |
| `typescript.js` | 0.884 to 0.924 | 0.912 to 0.978 | 0.755 to 0.788 |
| `parser.ts` | 0.867 to 0.897 | 0.852 to 0.905 | 0.728 to 0.748 |
| `typescript.d.ts` | 0.827 to 0.901 | 0.819 to 0.901 | 0.790 to 0.806 |
| 2 MB synthetic file | 0.889 to 0.946 | 0.902 to 0.977 | 0.781 to 0.913 |
| non-ASCII-heavy file | 0.801 to 0.880 | 0.836 to 0.913 | 0.698 to 0.729 |
| `gen-textmate.ts` | 0.855 to 0.878 | 0.861 to 0.900 | 0.740 to 0.748 |
| `typescript.ts` | 0.725 to 0.821 | 0.600 to 0.608 | 0.569 to 0.630 |

| on the part the typed shape covers | build | once | fresh | reuse |
|:--|:--|--:|--:|--:|
| `checker.ts` | typed AST | 0.953 to 0.981 | 0.579 to 0.713 | 0.810 to 0.859 |
| `checker.ts` | CST | 0.896 to 0.953 | 0.893 to 0.926 | 0.756 to 0.776 |
| `parser.ts` | typed AST | 0.949 to 1.012 | 0.581 to 0.720 | 0.797 to 0.803 |
| `parser.ts` | CST | 0.897 to 0.954 | 0.518 to 0.643 | 0.762 to 0.770 |
| `gen-textmate.ts` | typed AST | 1.169 to 1.237 | 0.959 to 1.093 | 1.005 to 1.014 |
| `gen-textmate.ts` | CST | 0.965 to 0.996 | 0.876 to 0.951 | 0.818 to 0.840 |
| `typescript.ts` | typed AST | 0.950 to 0.991 | 0.751 to 0.823 | 0.760 to 0.770 |
| `typescript.ts` | CST | 0.722 to 0.782 | 0.660 to 0.693 | 0.587 to 0.638 |

- Machines: once: EPYC 9V45, EPYC 9V74, Intel Xeon 6973P-C, Intel Xeon Platinum 8573C; fresh: EPYC 7763 x2, Intel Xeon 6973P-C,
  Intel Xeon 6975P-C; reuse: EPYC 9V74 x2, Intel Xeon Platinum 8573C x2.
- Against `0cad5f31` in the same jobs the CST build takes 0.92 to 1.04 of the time, the typed build 0.92 to 1.04 except on `checker.ts` in
  fresh mode: 0.67 to 0.74, at 11% fewer instructions. The rest of that step is
  the allocator's, not the parser's (lane job 51072035590, page faults and `brk` calls): after a parse glibc gives the free top of the heap
  back to the system when it is larger than twice the largest mapped block freed so far. On `checker.ts` that block is the token buffer, 4,892 KB, so the limit is
  9,784 KB. `0cad5f31` gave back 9,896 KB after every parse and touched them again (2,828 page faults a parse); one list less at the end of
  the heap brings today's parser just under the limit (149 faults). It is luck of this length: with the same text cut to 40 lengths, both parsers
  give the memory back at 39. The two states are 4.2 to 4.8 and 6.3 to 8.4 ns per byte. Every figure in a `fresh` column of this file, monogram's and
  oxc's, can stand on either side of such a limit; `reuse` figures cannot.

Instructions per parse (`measure-profile` full scope, run 51070651473), monogram ÷ oxc:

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
| `jsx-corpus.tsx` | 1.136 | 1.160 |
| `jsx-corpus.jsx` | 1.059 | 1.146 |

`land/jsx-name-match`, which landed after this run, adds 0.7% to the count of `jsx-corpus.tsx` and 1.7% to that of `jsx-corpus.jsx`.
The typed build's counts are under "Like for like".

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
every token (16 bytes each, 4.9 MB on `checker.ts`), and the typed build grows a list per node kind. The size of the code is not
measurable in it (mapping or reading all of it before the clock changes nothing; the program file was in the page cache).

What the instruction counts with new buffers cannot say: Callgrind counts a copy of about 8 KB to 1 MB as one instruction per
byte (65,533 for 65,536 bytes, run 51038965389), so it overstates what growing a list costs, and it does not see page faults at all.

### Like for like: the typed AST against oxc's AST

`emitParser(grammar, rustTarget, { shape })` with the tsc shape's synthesized subset
([`test/fixtures/shape-tsc-synthesized.ts`](../test/fixtures/shape-tsc-synthesized.ts)) builds a typed
AST, as oxc does. Instructions per parse, `measure-profile` full scope, run 51070651473 (2026-12-22, master `47c3f8d7`), on the part of each
input the shape covers (every outermost statement and declaration whose value it builds, whole:
`shape-inputs.ts`); both parsers accept each input with no error:

| covered input (share of the file) | CST build | typed build | oxc | typed ÷ CST | typed ÷ oxc | at `0cad5f31` | CST ÷ oxc |
|:--|--:|--:|--:|--:|--:|--:|--:|
| `checker.ts` (79.8%), reuse | 85,237,208 | 89,741,302 | 100,976,899 | 1.053 | **0.889** | 1.000 | 0.844 |
| `checker.ts`, fresh | 85,625,965 | 93,257,908 | 100,924,715 | 1.089 | **0.924** | 1.041 | 0.848 |
| `parser.ts` (63.9%), reuse | 12,312,629 | 12,810,515 | 14,567,572 | 1.040 | **0.879** | 0.988 | 0.845 |
| `parser.ts`, fresh | 12,674,686 | 13,980,662 | 14,570,813 | 1.103 | **0.959** | 1.076 | 0.870 |
| `gen-textmate.ts` (26.4%), reuse | 7,695,369 | 8,937,766 | 8,578,876 | 1.161 | **1.042** | 1.162 | 0.897 |
| `gen-textmate.ts`, fresh | 7,929,668 | 9,954,341 | 8,582,138 | 1.255 | **1.160** | 1.299 | 0.924 |
| `typescript.ts` (83.5%), reuse | 2,009,020 | 2,693,943 | 2,956,988 | 1.341 | **0.911** | 0.952 | 0.679 |
| `typescript.ts`, fresh | 2,081,304 | 2,940,058 | 2,959,244 | 1.413 | **0.994** | 1.033 | 0.703 |

With kept buffers the typed build executes 11%, 12% and 9% fewer instructions than oxc on `checker.ts`, `parser.ts` and `typescript.ts`,
and 4% more on `gen-textmate.ts`; with new buffers per parse 8%, 4% and 1% fewer, and 16% more. `gen-textmate.ts`
is the text with the most strings and objects: decoding its string literals is part of what is left, and a new parse grows a list per node kind.

**Covered is not yet the same as equal to tsc's tree.** Compared with the TypeScript compiler's own tree (lane job 51068902418, share of
statements): `checker.ts` 79.8% built and 79.5% equal, `parser.ts` 64.3% and 61.6%, `gen-textmate.ts` 29.6% and 28.8%, `typescript.ts` 100% and
99.8%. The nodes that differ are type names (`A.B`, `Map<K, V>`), the modifiers `export` and `declare`, `extends` and `implements` lists and the parameters of
function types: the typed build puts a default there. No gate reports it yet, because the gate compares with the same reduced shape.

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

What the two trees hold, on the covered part of `checker.ts` (2.52 MB, 305,641 tokens): monogram
265,427 nodes (23.2 bytes each on average) and 66,062 list words, 6.7 MB; oxc 242,147 nodes in 11.7 MB of arena. They
agree on the constructs (both 17,965 calls, 6,090 `if` statements, 2,835 parenthesized expressions). They differ in this:

- monogram's has a node per operator and `?` / `:` / `=>` token (as tsc's does); oxc keeps an enum field, and has nodes monogram
  has not (a function's body and parameter list, a type annotation);
- oxc decodes a number into its value; monogram keeps the text (tsc's normalized one);
- both decode names and strings, and keep spans; neither keeps the other tokens or the comments' text (oxc
  also lists the comments' spans).

The table was measured before `land/shape-tsc-cover`, on the part of each file the shape covered then; up to 3% of each part was built
wrong (`Map` in `Map<K, V>` was a type reference around a name, a declaration after `export` had no `export` among its modifiers).
Since that landing the shape covers all four files whole, and "covered" means built and equal to `tsc`'s node in kind, position, fields and
order (gate `shape-typed-tsc`; per input in [`shape-typed-tsc-record.json`](../test/shape-typed-tsc-record.json)). `shape-inputs.ts` now
gives the profile and the benchmark the whole file where all of it is covered, so the next run is the first on whole files.
On the old parts the typed build of that landing executes between 0.5% fewer and 0.2% more instructions than the one before (run 51084928122).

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

(These are the counts of 2026-11-23; the current ones are in the section on `47c3f8d7` above.) On element code monogram executed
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
