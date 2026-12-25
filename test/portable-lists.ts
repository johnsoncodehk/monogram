// Gate class of the portable targets (test/portable-harness.ts): the HAND-WRITTEN LISTS. On each
// grammar's accept / reject lists (test/portable-cases.ts) every target gives the oracle's verdict
// and, when it accepts, the oracle's CST byte for byte. Also: tok-spans (the token ranges each top-level kid consumed, the
// same in every target and a partition of the stream), the Unicode corpus of the javascript
// grammar, and the recovery emission's default prefix.
import { uncount, uncountedCycles } from './counted-cycles.ts';
import { spawnSync } from 'node:child_process';
import { SLASH_CONFLICT } from '../src/grammar/grammar-analysis.ts';
import { RESERVED_RULES } from '../src/ir/parser-ir.ts';
import { applyEdits, gate, finish, prepareAll, primaryLexMsg, runTokSpans, UNICODE_ACCEPT, cstInOracleForm, type EditBatch, type Outcome, type Runner } from './portable-harness.ts';

/** Reject cases. `lexMsg` set ⇒ expect that primary lexer message (≡ oracle). */
const UNICODE_REJECT: { src: string; lexMsg: string | null }[] = [
  { src: '/* abc', lexMsg: null }, // unterminated block → `/`+`*` puncts → parse reject (not a lex throw)
  { src: '`cafe', lexMsg: 'Unterminated template literal at offset 5' },
  { src: '"abc', lexMsg: 'Unexpected character at offset 0: \'"\'' },
  { src: "'abc", lexMsg: "Unexpected character at offset 0: '''" },
  { src: 'const x = `cafe', lexMsg: 'Unterminated template literal at offset 15' },
  { src: 'const x = "abc', lexMsg: 'Unexpected character at offset 10: \'"\'' },
  // each lexer error kind, and an error at the last character (an error ends the lex)
  { src: 'x = 1;"', lexMsg: 'Unexpected character at offset 6: \'"\'' },
  { src: 'a\\u002e = 1;', lexMsg: "Invalid identifier escape at offset 0: 'a\\u002e'" },
  { src: 'x = a\\u002e', lexMsg: "Invalid identifier escape at offset 4: 'a\\u002e'" },
  // an invalid escape in an untagged template is the parser's error (a `cooked` reference), not the
  // lexer's: its message is compared by the recovery class's strict error (P7)
  { src: 'x = `a\\xg`;', lexMsg: null },
  { src: 'x = `${a}` + `\\u{`', lexMsg: null },
  { src: 'x = `${`${"}`}`', lexMsg: 'Unexpected character at offset 10: \'"\'' },
  // emoji is not ID_Start; ZWSP is not JS \s — all targets must reject (messages differ in
  // encoding of the offending char across targets, so no lexMsg pin)
  { src: 'const \u{1F600} = 1;', lexMsg: null },
  { src: 'const x\u200B= 1;', lexMsg: null },
];

// init = 'const x = "café";' — JS indices: " @10, c@11, a@12, f@13, é@14, "@15, ;@16
const UNICODE_EDITS: { name: string; init: string; batches: EditBatch[]; restores?: boolean }[] = [
  { name: 'edit-before-multibyte', init: 'const x = "café";', batches: [[[14, 14, 'X']]] },
  { name: 'edit-replace-multibyte', init: 'const x = "café";', batches: [[[14, 15, 'e']]] },
  { name: 'edit-after-multibyte', init: 'const x = "café";', batches: [[[15, 15, '!']]] },
  // delete the closing backtick / `*/` → reject; restore → accept (edit ≡ fresh)
  { name: 'edit-unterm-template-restore', init: 'const x = `cafe`;', batches: [[[15, 16, '']], [[15, 15, '`']]], restores: true },
  // `/* abc ` without its `*/` lexes as `/`, `*`, `abc`: a `/` decided by text past its end (a block
  // comment attempt that fell back to division, reading to the end of the source), so no relex
  // anchor when `*/` comes back (relex-family.ts, the anchor rule).
  { name: 'edit-unterm-block-restore', init: '/* abc */\nconst a = 1;', batches: [[[7, 9, '']], [[7, 7, '*/']]], restores: true },
];

// The Rust runner the gates build is unoptimised (rustc without -O, as `cargo test` builds): its stack
// per nesting level is what a debug build of the user's program pays. The failure caught: a rule
// function's frame growing back (forced inlining at opt-level 0 copied the helpers into every call
// site: 36.8 KB per level of parentheses, 54 levels on a 2 MB thread; target-rust.ts RS_INLINE).
// Each grammar's nesting below accepted on a STACK_KB main thread; the depth admits at most
// STACK_KB / depth per level, the runner's own frames included (measured with a 2 MB thread: 5.5 KB
// per level of parentheses, 1 KB per html element). The nesting limit (parser-ir.ts DepthPlan:
// DEPTH_LIMIT levels) caps the stack any input reaches, and the deepest accepted text is a text that
// reaches it: 145 parentheses in typescript, 145 html elements (an over-limit text reaches the same depth and is
// rejected there).
const STACK_KB = 2048;
const DEEP: Record<string, { open: string; mid: string; close: string; depth: number }[]> = {
  typescript: [{ open: '(', mid: '1', close: ')', depth: 145 }],
  html: [{ open: '<b>', mid: 'x', close: '</b>', depth: 145 }],
};

// A text whose slash two candidates read in two forms (trail.algo.ts lgConflict: `return` as the keyword and the regex
// `/aa/a`, or as a name and two divisions), and its strict error: at that slash and in its own words, the interpreter's.
// Fails when a target reports what stopped the parse as the nesting limit (each did).
const CONFLICTS: Record<string, [string, number][]> = { regexjs: [['return /aa/a ;', 7], ['x; return /aa/a ; y;', 10]] };

// Damaged texts where the parser demands the other form of a slash inside the group the lexer lexes ahead to decide
// a `<Name>(` (a type-parameter signature or an element), or (without a `T`) behind a hole that ends with its line because of a close tag behind
// the slash (mend-family.ts: a target must hand on where its first lex went back). Fails when that decision reads the demanded form: the
// tokens before the slash, which the parse holds as indices, then change (Go and Rust panicked in the builder's
// finish, TypeScript threw where the list came out shorter: SHORTER; the gates' emission, recovery 'verify', stops at the re-lex in every target). Every runner gives one tree.
const SHORTER = '<a>{<</>\n/\nx 1c/>`/</a>';
// (and quotes of attributes that never close, which a target must cut where the others do: mendQuote's three ends)
const OPEN_QUOTES = ['<i a="\n<b c="d">{e / 1}</b>', '<i a=" c="d">{e / 1}</i>', '<i a=\'t</i>;\ne / 1;'];
const SIGNATURE_SLASHES: Record<string, string[]> = { typescriptreact: ['<T>(()(p={/ /))=>/', '<T>( x = {} / (1 / 2) => 3', 'let f: { <T>(x: { [{} / (1 / 2]: any }): T }', '<li>{{}\n<*/</li>', '<b<""/</', SHORTER, ...OPEN_QUOTES], javascriptreact: ['<h2 "">{\n< /</h2>', '<{<C< />}></u>}<', SHORTER, ...OPEN_QUOTES] };

// Broken texts whose `/` is demanded in its other form inside a re-bind's capped operand (`q ? (b/) : …`, read up to
// a `:`), and the steps their recovery may take: about twice the most it takes (395; 30,260). Fails when the
// capped operand keeps the tokens from before the demand: the parser then demands the same slash again, one call
// deeper each time, without end (Go did: its emitted `p.cf, p.toks = p.toks, p.capCut()` cut the old list).
const CAPPED: [string, number][] = [
  ['x = q ? (b/) : (x) => ({} / 1);', 800],
  ['export default a ? (b/) : <T, U>(/* c */b = a / 2,({}<a b={({}/) / b / li?: A.B, [a]: 1 /* ( */): string => { return 1 };', 60_000],
];
const CAPPED_SLASHES: Record<string, [string, number][]> = { typescript: CAPPED, typescriptreact: CAPPED };

/** UTF-16 edit batches → the UTF-8 byte offsets go/rust Doc.edit takes. */
function toUtf8Batches(init: string, batches: EditBatch[]): EditBatch[] {
  const u8 = (s: string, jsIdx: number) => Buffer.byteLength(s.slice(0, jsIdx), 'utf8');
  let text = init;
  const out: EditBatch[] = [];
  for (const batch of batches) {
    const b: EditBatch = [];
    const sorted = [...batch].sort((a, c) => c[0] - a[0]);
    for (const [s, e, r] of sorted) b.push([u8(text, s), u8(text, e), r]);
    b.reverse();
    out.push(b);
    for (const [s, e, r] of batch) text = text.slice(0, s) + r + text.slice(e);
  }
  return out;
}

function unicodeParity(r: Runner, oracleOut: (src: string) => Outcome): void {
  let acc = 0, snap = 0;
  for (const src of UNICODE_ACCEPT) {
    const want = oracleOut(src);
    const got = r.run(src);
    if (!want.ok) {
      gate.failures++;
      console.log(`  javascript/unicode: oracle REJECT unexpected on ${JSON.stringify(src)}`);
      continue;
    }
    if (!got.ok) {
      gate.failures++;
      console.log(`  javascript/unicode/${r.label}: ACCEPT fail (panic/reject) on ${JSON.stringify(src)} err=${(got.err ?? '').slice(0, 240)}`);
      continue;
    }
    acc++;
    if (want.cst !== cstInOracleForm(got.cst!, src, r.utf8Edits)) {
      snap++;
      gate.failures++;
      console.log(`  javascript/unicode/${r.label}: CST differs on ${JSON.stringify(src)}`);
    }
  }
  console.log(`  javascript/unicode/${r.label}: ${acc}/${UNICODE_ACCEPT.length} accept ≡ oracle CST${snap ? ` · ${snap} CST differs` : ''}`);

  let rej = 0;
  for (const { src, lexMsg } of UNICODE_REJECT) {
    const want = oracleOut(src);
    const got = r.run(src);
    if (want.ok || got.ok) {
      gate.failures++;
      console.log(`  javascript/unicode/${r.label}: REJECT mismatch on ${JSON.stringify(src)} (oracle ok=${want.ok}, ${r.label} ok=${got.ok})`);
      continue;
    }
    if (lexMsg !== null) {
      const gotMsg = primaryLexMsg(got.err);
      const wantMsg = primaryLexMsg(want.err) ?? lexMsg;
      if (gotMsg !== wantMsg) {
        gate.failures++;
        console.log(`  javascript/unicode/${r.label}: REJECT msg drift on ${JSON.stringify(src)}\n    want ${wantMsg}\n    got  ${gotMsg ?? got.err}`);
        continue;
      }
    }
    rej++;
  }
  console.log(`  javascript/unicode/${r.label}: ${rej}/${UNICODE_REJECT.length} reject ≡ oracle`);

  let editOk = 0;
  const payload = (init: string, batches: EditBatch[]) => JSON.stringify({ init, batches: r.utf8Edits ? toUtf8Batches(init, batches) : batches });
  for (const sc of UNICODE_EDITS) {
    // After the first batch alone, an unterminated-restore case must reject.
    if (sc.restores) {
      const mid = applyEdits(sc.init, sc.batches.slice(0, 1));
      const midEdit = r.edit(payload(sc.init, sc.batches.slice(0, 1)), false);
      const midFresh = r.run(mid);
      const midOracle = oracleOut(mid);
      if (midEdit.ok || midFresh.ok || midOracle.ok) {
        gate.failures++;
        console.log(`  javascript/unicode/${r.label}: edit mid-state should reject (${sc.name}) mid=${JSON.stringify(mid)} edit=${midEdit.ok} fresh=${midFresh.ok} oracle=${midOracle.ok}`);
      }
    }
    const final = applyEdits(sc.init, sc.batches);
    const a = r.edit(payload(sc.init, sc.batches), false);
    const b = r.run(final);
    const o = oracleOut(final);
    if (!a.ok || !b.ok || !o.ok) {
      gate.failures++;
      console.log(`  javascript/unicode/${r.label}: edit-session final should accept (${sc.name}) final=${JSON.stringify(final)} A ok=${a.ok} B ok=${b.ok} oracle ok=${o.ok} err=${(a.ok ? '' : a.err ?? '').slice(0, 240)}`);
    } else if (a.cst === b.cst) editOk++;
    else {
      gate.failures++;
      console.log(`  javascript/unicode/${r.label}: edit-session mismatch (${sc.name}) final=${JSON.stringify(final)}`);
    }
  }
  console.log(`  javascript/unicode/${r.label}: ${editOk}/${UNICODE_EDITS.length} edit-sessions ≡ fresh`);
  // An offset inside a character is not a position (relex-family.ts editRange): the edit is rejected
  // and the Doc goes on as it was. Inside the surrogate pair of U+1F600 (TS, UTF-16 units) or inside
  // its UTF-8 sequence and inside 'é''s (Go / Rust, bytes); the good edit is ASCII, the same offsets.
  const inside: EditBatch[] = r.utf8Edits ? [[[12, 12, 'x']], [[16, 16, 'x']]] : [[[12, 12, 'x']]];
  const init = 'const u = "\u{1F600}\u00e9";', good: EditBatch = [[0, 5, 'let']];
  const inner = r.edit(JSON.stringify({ init, batches: [...inside, good] }), false);
  const innerFresh = r.run('let' + init.slice(5));
  if (inner.ok && innerFresh.ok && inner.cst === innerFresh.cst) console.log(`  javascript/unicode/${r.label}: ${inside.length} edits inside a character rejected, the Doc unchanged`);
  else {
    gate.failures++;
    console.log(`  javascript/unicode/${r.label}: an edit inside a character: the session ≢ a fresh parse of the good edit's text (ok=${inner.ok} ${(inner.ok ? '' : inner.err ?? '').slice(0, 200)})`);
  }
}

// The unexported top-level functions and methods of an emitted Go module whose name occurs nowhere
// but in their own declarations. Comments, string, raw-string and rune literals are blanked first,
// so a name mentioned there does not count. The count is by name, not by type: a method name
// declared on two receivers counts as called when either is (a dead twin hides behind a live one);
// a call from a function that is itself uncalled counts (the check is one level deep, not reachability).
function goUncalled(src: string): string[] {
  const code = src.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:[^"\\\n]|\\.)*"|`[^`]*`|'(?:[^'\\\n]|\\.)+'/g, ' ');
  const decls = new Map<string, number>();
  for (const m of code.matchAll(/^func (?:\([^)]*\) )?([A-Za-z_]\w*)/gm)) decls.set(m[1]!, (decls.get(m[1]!) ?? 0) + 1);
  const uses = new Map<string, number>();
  for (const m of code.matchAll(/[A-Za-z_]\w*/g)) if (decls.has(m[0])) uses.set(m[0], (uses.get(m[0]) ?? 0) + 1);
  return [...decls].filter(([n, k]) => !/^[A-Z]/.test(n) && n !== 'main' && n !== 'init' && uses.get(n)! <= k).map(([n]) => n);
}
const RESERVED_NAMES =RESERVED_RULES.map((r) => `, ${JSON.stringify(r)}`).join('');
for (const { c, dir, runners, oracleOut, emitted } of await prepareAll()) {
  // Every module of this gate is emitted with total parsing (the emit option `recovery`), whose
  // region is added to the default module and changes none of it but the rule-name table, which
  // names the reserved rules after the grammar's (parser-ir.ts RESERVED_RULES): each module,
  // that table read without them, has every token (a word or a punctuation character) of the
  // default emission, in order (a helper, a variable, a field, a parameter or a lifetime only the
  // region reads is between them: an emission keeps only what something reaches,
  // src/targets/js-unreferenced.ts, and the Rust printer prints by need: target-rust.ts rsLib).
  const tokens = (s: string): string[] => s.match(/[\w']+|[^\s\w']/g) ?? [];
  const hasInOrder = (rec: string, def: string): boolean => {
    const r = tokens(rec);
    let i = 0;
    for (const w of tokens(def)) { while (i < r.length && r[i] !== w) i++; if (i++ >= r.length) return false; }
    return true;
  };
  for (const e of emitted) {
    // Go's compiler accepts a function nobody calls; the Go printer prints a helper only where the
    // plan calls it (target-go.ts goLib), and this keeps it so, on both emissions.
    if (e.label === 'go') for (const [mode, src] of [['default', e.def()], ['recovery', e.rec]] as const) {
      const dead = goUncalled(src);
      if (dead.length) { gate.failures++; console.log(`  ${c.grammar}/go ${mode}: ${dead.length} function(s) nothing calls: ${dead.join(' ')}`); }
    }
    // A cycle of rule calls past the calls counted for the nesting limit: no nesting may go round one (test/counted-cycles.ts). The check is
    // tried on the same parser with one call not counted.
    if (e.label === 'typescript') {
      const ts = e.def(), { cycles, counted } = uncountedCycles(ts);
      if (cycles.length) { gate.failures++; console.log(`  ${c.grammar}: ${cycles.length} cycle(s) of rule calls that no counted call is on: ${cycles[0]}`); }
      if (counted > 0 && ![0, 1, 2, 3].some((n) => uncountedCycles(uncount(ts, n)).cycles.length > 0)) { gate.failures++; console.log(`  ${c.grammar}: a call left uncounted is not found by the check for cycles`); }
    }
    if (hasInOrder(e.rec.replace(RESERVED_NAMES, ''), e.def())) continue;
    gate.failures++;
    console.log(`  ${c.grammar}/${e.label}: the recovery emission does not begin with the default emission`);
  }

  if (c.timed) for (const r of [...runners]) {
    const srcs = [...c.accept, ...c.reject], sent = srcs.join('\0'), limit = { input: sent, timeout: 20_000, killSignal: 'SIGKILL', encoding: 'utf8', maxBuffer: 1 << 28 } as const;
    const inTs = `const m = await import(${JSON.stringify(`${dir}/lib.ts`)}); for (const s of (await import('node:fs')).readFileSync(0, 'utf8').split('\\0')) for (const f of [m.parse, m.parseTotal]) { try { f(s); } catch {} }`;
    const done = r.label === 'typescript' ? spawnSync(process.execPath, ['--input-type=module', '-e', inTs], limit) : spawnSync(r.spans.cmd, ['batch'], limit);
    if (done.status === 0) { console.log(`  ${c.grammar}/${r.label}: ${srcs.length} texts parsed in under 20 s`); continue; }
    gate.failures++;
    console.log(`  ${c.grammar}/${r.label}: ${done.error ? 'not done with its lists after 20 s: a parse does not end' : `exit ${done.status} ${done.stderr.slice(0, 300)}`}`);
    runners.splice(runners.indexOf(r), 1);
  }
  if (runners.length === 0) continue;

  // tok-spans: top-level kids record parse-consumption [tokStart, tokEnd); cross-target
  // identity + contiguous partition of the consumed token stream. Empty accept inputs are
  // still run (identity), but contiguous checks skip when there are no kids.
  // envspec: a Newline token spans its line break and occupies a token index like any other;
  // if contiguous ever fails here, partition by grammar with evidence rather than relaxing.
  {
    const spanRunners = runners.map((r) => ({ label: r.label, ...r.spans }));
    const spansOf = (r: (typeof spanRunners)[number], src: string) => (r.run ? r.run(src) : runTokSpans(r.cmd, r.args, src));

    const parseSpans = (out: string) => {
      const lines = out.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trimEnd().split('\n').filter(Boolean);
      const totalLine = lines[lines.length - 1]!;
      const kids = lines.slice(0, -1).map((line) => {
        const [name, a, b] = line.split('\t');
        return { name: name!, tokStart: Number(a), tokEnd: Number(b) };
      });
      const [, , tot] = totalLine.split('\t');
      return { kids, total: Number(tot) };
    };
    const assertPartition = (src: string, out: string, label: string) => {
      const { kids, total } = parseSpans(out);
      if (kids.length === 0) {
        if (total !== 0) {
          gate.failures++;
          console.log(`  ${c.grammar}/${label}: tok-spans empty kids but total=${total} on ${JSON.stringify(src)}`);
        }
        return;
      }
      if (kids[0]!.tokStart !== 0) {
        gate.failures++;
        console.log(`  ${c.grammar}/${label}: tok-spans first tokStart want=0 got=${kids[0]!.tokStart} on ${JSON.stringify(src)}`);
      }
      if (kids[kids.length - 1]!.tokEnd !== total) {
        gate.failures++;
        console.log(`  ${c.grammar}/${label}: tok-spans last tokEnd want=${total} got=${kids[kids.length - 1]!.tokEnd} on ${JSON.stringify(src)}`);
      }
      for (let i = 0; i < kids.length; i++) {
        const k = kids[i]!;
        if (k.tokStart > k.tokEnd) {
          gate.failures++;
          console.log(`  ${c.grammar}/${label}: tok-spans inverted span ${k.name} [${k.tokStart},${k.tokEnd}) on ${JSON.stringify(src)}`);
        }
        if (i > 0 && kids[i - 1]!.tokEnd !== k.tokStart) {
          gate.failures++;
          console.log(`  ${c.grammar}/${label}: tok-spans gap/overlap at kid ${i}: prevEnd=${kids[i - 1]!.tokEnd} start=${k.tokStart} on ${JSON.stringify(src)}`);
          console.log(`      spans:\n${out}`);
        }
      }
    };

    const cases = c.accept.slice(0, 2);
    for (const src of cases) {
      const outs: Array<{ label: string; out: string | null }> = spanRunners.map((r) => ({
        label: r.label,
        out: spansOf(r, src),
      }));
      const ref = outs[0]!;
      if (ref.out === null) {
        gate.failures++;
        console.log(`  ${c.grammar}/${ref.label}: tok-spans reject/fail on accept case ${JSON.stringify(src)}`);
        continue;
      }
      for (const o of outs.slice(1)) {
        if (o.out === null) {
          gate.failures++;
          console.log(`  ${c.grammar}/${o.label}: tok-spans reject/fail on accept case ${JSON.stringify(src)}`);
          continue;
        }
        if (o.out !== ref.out) {
          gate.failures++;
          console.log(`  ${c.grammar}: tok-spans cross-target mismatch ${ref.label}≢${o.label} on ${JSON.stringify(src)}`);
          console.log(`      ${ref.label}: ${JSON.stringify(ref.out)}`);
          console.log(`      ${o.label}: ${JSON.stringify(o.out)}`);
        }
      }
      for (const o of outs) {
        if (o.out !== null) assertPartition(src, o.out, o.label);
      }
    }

    if (c.grammar === 'calc') {
      const src = 'let a=1;\n2+3;\nlet b=a;';
      const out = spansOf(spanRunners[0]!, src);
      if (out === null) {
        gate.failures++;
        console.log(`  calc: tok-spans reject on trailing-punct probe`);
      } else {
        for (const r of spanRunners.slice(1)) {
          const o = spansOf(r, src);
          if (o !== out) {
            gate.failures++;
            console.log(`  calc: tok-spans cross-target mismatch on trailing-punct probe (${r.label})`);
          }
        }
        const { kids } = parseSpans(out);
        const first = kids[0];
        if (!first || first.tokEnd !== 5) {
          gate.failures++;
          console.log(`  calc: first Stmt tokEnd want=5 got=${first?.tokEnd} (name=${first?.name}) on trailing-punct probe`);
          console.log(`      spans:\n${out}`);
        } else {
          console.log(`  calc: tok-spans trailing-punct Stmt tokEnd=5 ✓`);
        }
      }
    }
    console.log(`  ${c.grammar}: tok-spans checked on ${cases.length} accept case(s)${c.grammar === 'calc' ? ' + trailing-punct probe' : ''}`);
  }

  for (const r of runners) {
    let acc = 0, rej = 0, snap = 0;
    // One process per target for the whole list (the runner's batch mode: the same parse as a
    // process per input); a batch that dies (a crash on one input) falls back to one process per
    // input, so the failure names its input.
    const outs = (srcs: string[]): Outcome[] => { try { return r.batch(srcs); } catch { return srcs.map((src) => r.run(src)); } };
    const accOut = outs(c.accept), rejOut = outs(c.reject);
    for (const [i, src] of c.accept.entries()) {
      const want = oracleOut(src), got = accOut[i]!;
      if (want.ok && got.ok) {
        acc++;
        // The CST of every accepted input is the oracle's, byte for byte (every token a leaf).
        const mine = cstInOracleForm(got.cst, src, r.utf8Edits);
        if (want.cst !== mine) {
          snap++;
          gate.failures++;
          const at = [...want.cst].findIndex((ch, k) => ch !== mine[k]);
          console.log(`  ${c.grammar}/${r.label}: CST differs on ${JSON.stringify(src)}`);
          console.log(`      want …${want.cst.slice(Math.max(0, at - 60), at + 100)}`);
          console.log(`      got  …${mine.slice(Math.max(0, at - 60), at + 100)}`);
        }
        continue;
      }
      gate.failures++;
      console.log(`  ${c.grammar}/${r.label}: ACCEPT mismatch on ${JSON.stringify(src)} (oracle ok=${want.ok}, ${r.label} ok=${got.ok})`);
    }
    for (const [i, src] of c.reject.entries()) {
      const want = oracleOut(src), got = rejOut[i]!;
      // A lexer error is the oracle lexer's message (its offset in UTF-16 units: compared on ASCII
      // texts where a target counts UTF-8 bytes).
      const lexWant = want.ok ? null : primaryLexMsg(want.err);
      if (!want.ok && !got.ok && lexWant !== null && (!r.utf8Edits || /^[\x00-\x7f]*$/.test(src)) && primaryLexMsg(got.err) !== lexWant) {
        gate.failures++;
        console.log(`  ${c.grammar}/${r.label}: REJECT lexer message ${JSON.stringify(primaryLexMsg(got.err) ?? got.err)}, the oracle's ${JSON.stringify(lexWant)} on ${JSON.stringify(src)}`);
        continue;
      }
      if (!want.ok && !got.ok) { rej++; continue; }
      gate.failures++;
      console.log(`  ${c.grammar}/${r.label}: REJECT mismatch on ${JSON.stringify(src)} (oracle ok=${want.ok}, ${r.label} ok=${got.ok})`);
    }
    const deepOut = c.tooDeep ? outs(c.tooDeep) : [];
    for (const [i, got] of deepOut.entries()) if (got.ok || !got.err?.includes('nesting: deeper than')) {
      gate.failures++;
      console.log(`  ${c.grammar}/${r.label}: a text past the nesting limit is ${got.ok ? 'accepted' : `refused with ${JSON.stringify(got.err)}`}: ${JSON.stringify(c.tooDeep![i])}`);
    }
    console.log(`  ${c.grammar}/${r.label}: ${acc}/${c.accept.length} accept ≡ oracle CST · ${rej}/${c.reject.length} reject ≡ oracle${snap ? ` · ${snap} CST differs` : ''}`);
    // Each goal's lists (Case.goals), and each rule's a text can be parsed as (Case.entries): parsed in that goal or as that rule, the
    // oracle's verdict and CST there, and the list's verdict (an entry point that ignored it would read the plain reading).
    for (const [kind, goal, lists] of [...Object.entries(c.goals ?? {}).map(([n, l]) => ['goal', n, l] as const), ...Object.entries(c.entries ?? {}).map(([n, l]) => ['entry', n, l] as const)]) {
      const at = kind === 'goal' ? [goal, undefined] as const : [undefined, goal] as const;
      let ok = 0;
      for (const [want, srcs] of [[true, lists.accept], [false, lists.reject]] as const) {
        const got = (() => { try { return r.batch(srcs, ...at); } catch { return srcs.map((): Outcome => ({ ok: false, err: 'batch failed' })); } })();
        for (const [i, src] of srcs.entries()) {
          const o = oracleOut(src, ...at), g = got[i]!;
          const same = o.ok === want && g.ok === want && (!want || (o.ok && g.ok && o.cst === cstInOracleForm(g.cst, src, r.utf8Edits)));
          if (same) { ok++; continue; }
          gate.failures++;
          console.log(`  ${c.grammar}/${r.label} ${kind} ${goal}: ${want ? 'ACCEPT' : 'REJECT'} mismatch on ${JSON.stringify(src)} (oracle ok=${o.ok}, ${r.label} ok=${g.ok}${o.ok && g.ok ? ', CST differs' : ''})`);
        }
      }
      console.log(`  ${c.grammar}/${r.label} ${kind} ${goal}: ${ok}/${lists.accept.length + lists.reject.length} ≡ oracle and list`);
    }
    // The empty input and a whitespace-only one (zero tokens): a document exactly when the entry
    // derives the empty string (grammar-analysis.ts entryDerivesEmpty), in every engine; accepted,
    // the oracle's CST.
    const empties = ['', '  '], emptyOut = outs(empties);
    for (const [i, src] of empties.entries()) {
      const want = oracleOut(src), got = emptyOut[i]!;
      if (want.ok === got.ok && (!want.ok || !got.ok || want.cst === cstInOracleForm(got.cst, src, r.utf8Edits))) continue;
      gate.failures++;
      console.log(`  ${c.grammar}/${r.label}: EMPTY input ${JSON.stringify(src)} ${want.ok === got.ok ? 'CST differs' : `verdict differs (oracle ok=${want.ok}, ${r.label} ok=${got.ok})`}`);
    }
    // A demand context's re-parses (src/ir/reparse-family.ts): each nested one starts inside the one
    // around it, so the work per demand operator is bounded by the nesting depth (the counter of
    // those that do not; the fixture's nested rows exercise it).
    const rp = r.demandRestarts?.();
    if (rp) {
      if (rp.overBound || !rp.restarts) { gate.failures++; console.log(`  ${c.grammar}/${r.label}: demand re-parses ${rp.restarts}, ${rp.overBound} above the bound (a nested re-parse that does not start inside the one around it)`); }
      else console.log(`  ${c.grammar}/${r.label}: ${rp.restarts} demand re-parses, none above the bound`);
    }

    if (c.grammar === 'javascript') unicodeParity(r, oracleOut);

    const conflicts = CONFLICTS[c.grammar] ?? [];
    if (conflicts.length) r.total(conflicts.map(([src]) => src)).forEach((t, j) => {
      const [src, off] = conflicts[j]!, got = JSON.stringify(t.strict?.slice(0, 3)), want = JSON.stringify([off, off + 1, SLASH_CONFLICT]), it = oracleOut(src).err;
      if (got === want && it === `Parse error at offset ${off}: ${SLASH_CONFLICT}`) return;
      gate.failures++; console.log(`  ${c.grammar}/${r.label}: conflict ${JSON.stringify(src)}: strict error ${got}, expected ${want}; the interpreter: ${it}`);
    });

    for (const src of SIGNATURE_SLASHES[c.grammar] ?? []) {
      const total = (x: Runner): string => { try { const t = x.total([src])[0]!; return JSON.stringify([t.cst, t.errors, t.strict]); } catch (e) { return `crash: ${(e as Error).message}`; } };
      const got = total(r), want = total(runners[0]!);
      if (got === want && !got.startsWith('crash')) continue;
      gate.failures++; console.log(`  ${c.grammar}/${r.label}: total parse of ${JSON.stringify(src)} ${got.startsWith('crash') ? got.slice(0, 400) : "differs from the TypeScript target's"}`);
    }

    for (const [src, most] of CAPPED_SLASHES[c.grammar] ?? []) {
      const total = (x: Runner): [string, number] => { try { const t = x.total([src])[0]!; return [JSON.stringify([t.cst, t.errors, t.strict]), t.steps]; } catch (e) { return [`crash: ${(e as Error).message.slice(0, 300)}`, 0]; } };
      const [got, steps] = total(r), [want] = total(runners[0]!);
      const wrong = got.startsWith('crash') ? got : got !== want ? "differs from the TypeScript target's" : steps < 1 || steps > most ? `took ${steps} steps, expected at most ${most}` : '';
      if (wrong) { gate.failures++; console.log(`  ${c.grammar}/${r.label}: total parse of ${JSON.stringify(src)} ${wrong}`); }
      else console.log(`  ${c.grammar}/${r.label}: a slash demanded in a capped operand of ${JSON.stringify(src.slice(0, 32))}: ${steps} steps, at most ${most}`);
    }

    for (const d of r.runOnStack ? DEEP[c.grammar] ?? [] : []) {
      const src = d.open.repeat(d.depth) + d.mid + d.close.repeat(d.depth), got = r.runOnStack!(src, STACK_KB);
      if (got.ok) { console.log(`  ${c.grammar}/${r.label}: ${d.depth} nested ${d.open}…${d.close} parse on a ${STACK_KB} KB stack`); continue; }
      gate.failures++;
      console.log(`  ${c.grammar}/${r.label}: ${d.depth} nested ${d.open}…${d.close} do not parse on a ${STACK_KB} KB stack (more than ${Math.round(STACK_KB / d.depth * 10) / 10} KB per level): ${(got.err ?? '').trim().split('\n')[0]?.slice(0, 160)}`);
    }
  }
}

finish('the hand-written lists, tok-spans, Unicode, default prefix');
