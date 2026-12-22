// Gate class of the portable targets (test/portable-harness.ts): the PARITY CORPUS
// (test/parity-corpus.ts — the generated inputs, their one-token mutants, the refused-operand
// matrix and the token edges; non-ASCII and line-terminator texts for the ECMAScript grammars;
// tsc's JSX conformance cases for the JSX ones). Every engine gives each input the oracle's verdict
// and, when it accepts, the oracle's CST byte for byte; every lexer gives the oracle lexer's token
// stream (kind, text, newline-before; text rather than offsets, whose units differ by target), or
// fails on it as the oracle lexer does; literal ids are the table's; the Doc path ≡ a fresh parse.
import { nodeArms } from '../src/ir/engine-arms.ts';
import { createParser, type CstNode } from '../src/interpreter/interpreter.ts';
import { buildLexIdPlan, elementTokens, portableIR } from '../src/ir/parser-ir.ts';
import { cstInOracleForm, errText, finish, gate, parityCorpus, prepareAll, unLid, type TokStream } from './portable-harness.ts';
import { CASES } from './portable-cases.ts';
import { isKeywordLiteral } from '../src/grammar/grammar-utils.ts';


// EXPECTED-FAIL on the parity corpus, still run and counted: inputs on which the portable
// parsers are known to disagree with the oracle, by cause. Each entry is owed as its own fix;
// when none of an entry's inputs disagrees any more the gate fails until the entry is removed.
// A disagreement on any input not listed here fails the gate.
// An entry names its inputs, or the oracle lexer error that selects them (`oracleLexError`),
// and the targets it holds for (all when absent).
type ExpectedFail = { grammars: string[]; reason: string; inputs?: string[]; oracleLexError?: RegExp; targets?: string[] };
const CORPUS_EXPECTED_FAIL: ExpectedFail[] = [
];
let corpusMs = 0, corpusInputs = 0;

for (const p of await prepareAll()) {
  const { c, grammar, runners, oracleOut, tokenize } = p;
  // ── Parity corpus: every runner ≡ the oracle on verdict, and on the CST, byte for byte, when both accept ──
  {
    const t0 = Date.now(), armOracle = createParser(grammar);
    const inputs = parityCorpus(p);
    const want = inputs.map((i) => oracleOut(i.src));
    const wantToks = inputs.map((i): TokStream => {
      try { return JSON.stringify(tokenize(i.src).map((t) => [t.type, t.text, (t as unknown as { newlineBefore: boolean }).newlineBefore])); } catch { return null; }
    });
    const known = CORPUS_EXPECTED_FAIL.filter((e) => e.grammars.includes(c.grammar));
    // The grammar's literal table: lids[i] is the text of literal id i (lids[0] = '', no literal).
    const lids = buildLexIdPlan(portableIR(grammar)).lids;
    const lidIndex = new Map(lids.map((t, i) => [t, i]));
    const lidOfText = (t: string) => lidIndex.get(t) ?? 0;
    const lexErr = inputs.map((i): string => { try { tokenize(i.src); return ''; } catch (e) { return errText(e); } });
    // The interpreter's arms per input, in the order of its text ('': a template's node has none); null: rejected.
    const armsMemo: (string[] | null | undefined)[] = [];
    const wantArms = (i: number): string[] | null => {
      if (armsMemo[i] !== undefined) return armsMemo[i]!;
      let root: CstNode;
      try { root = armOracle.parse(inputs[i]!.src, { arms: true }); } catch { return armsMemo[i] = null; }
      const out: string[] = [], st: CstNode[] = [root];
      while (st.length > 0) {
        const n = st.pop()!;
        out.push(n.arm === undefined ? '' : `${n.rule} ${n.arm}`);
        for (let j = n.children.length; j-- > 0;) { const k = n.children[j]!; if ('children' in k) st.push(k); }
      }
      return armsMemo[i] = out;
    };
    for (const r of runners) {
      const got = r.batch(inputs.map((i) => i.src));
      const gotToks = r.tokens(inputs.map((i) => i.src));
      const by = new Map<string, number>();
      const samples: string[] = [];
      const mine = known.map((e) => !e.targets || e.targets.includes(r.label));
      const knownHits = known.map(() => 0);
      let bad = 0;
      inputs.forEach((input, i) => {
        const w = want[i], g = got[i];
        let what = '';
        if (w.ok !== g.ok) what = `oracle ${w.ok ? 'accepts' : 'rejects'}, ${r.label} ${g.ok ? 'accepts' : 'rejects'}`;
        else if (w.ok && g.ok && w.cst !== cstInOracleForm(g.cst, input.src, r.utf8Edits)) what = 'both accept, the CSTs differ';
        // A target that died in its lexer agrees with the oracle only when the oracle's
        // rejection is a lexer error too (its parser's own rejections all begin `Parse error`).
        else if (!w.ok && !g.ok && g.err !== undefined && g.err !== '' && r.label !== 'typescript' && (w.err ?? '').startsWith('Parse error')) what = `oracle rejects in its parser, ${r.label} failed before parsing (${g.err})`;
        else if (gotToks[i] !== 'NUL' && wantToks[i] !== unLid(gotToks[i]!)) what = wantToks[i] === null ? `oracle lexer fails, ${r.label} lexes` : gotToks[i] === null ? `oracle lexes, ${r.label} lexer fails` : 'token streams differ';
        if (!what) return;
        const k = known.findIndex((e, j) => mine[j] && (e.inputs ? e.inputs.includes(input.src) : e.oracleLexError!.test(lexErr[i])));
        if (k >= 0) { knownHits[k]++; return; }
        bad++;
        const key = `${input.kind}: ${what}`;
        by.set(key, (by.get(key) ?? 0) + 1);
        if (samples.length < 12) samples.push(`${key} — ${JSON.stringify(input.src.length > 100 ? input.src.slice(0, 100) + '…' : input.src)}`);
      });
      console.log(`  ${c.grammar}/${r.label}: corpus ${inputs.length - bad}/${inputs.length} ≡ oracle (verdict + CST + token stream)`);
      known.forEach((e, k) => {
        if (!mine[k]) return;
        console.log(`      expected-fail: ${knownHits[k]} inputs disagree${e.inputs ? ` (of ${e.inputs.length} listed)` : ''} — ${e.reason}`);
        if (knownHits[k] === 0) { gate.failures++; console.log(`  ${c.grammar}/${r.label}: no listed input disagrees any more: remove this CORPUS_EXPECTED_FAIL entry (${e.reason})`); }
      });
      for (const [key, n] of by) console.log(`      ${String(n).padStart(5)}  ${key}`);
      for (const smp of samples) console.log(`      ${smp}`);
      gate.failures += bad;

      // One literal id per text: the id the lexer gives a token is the text's index in the grammar's
      // literal table (0: no literal), for every token of the corpus (a document keeps the lexer's
      // tokens: no id is derived from text a second time). A token of an element region's own (text,
      // raw text, tag tokens, close / self-close) carries 0 whatever its text: it is never a literal,
      // except a tag token of ElementPlan.tagKw, which carries a keyword's id when its text is one (the
      // interpreter's lexKwT), as any named token does.
      const pir = portableIR(grammar);
      const regionTok = new Set(elementTokens(pir.elements).filter((n) => !pir.elements!.tagKw.includes(n)));
      const lidBad: string[] = [];
      inputs.forEach((input, i) => {
        if (gotToks[i] === null || gotToks[i] === 'NUL') return;
        for (const [kind, text, , lid] of JSON.parse(gotToks[i]!) as [string, string, boolean, number][]) {
          // ... and a token of a NAMED kind is a literal only as a keyword (the interpreter's
          // matchLiteral: a punctuation literal matches a punctuation token alone), so a named
          // token whose text is a punctuation literal's (yaml: a plain scalar `-`) carries 0.
          const want = regionTok.has(kind) || (kind !== '' && !isKeywordLiteral(text)) ? 0 : lidOfText(text);
          if (lid !== want) lidBad.push(`lexer gives ${kind} ${JSON.stringify(text)} lid ${lid}, its id ${want} — in ${JSON.stringify(input.src.slice(0, 80))}`);
        }
      });
      console.log(`  ${c.grammar}/${r.label}: literal ids ${lidBad.length ? `${lidBad.length} MISMATCH` : `≡ the table`} (the lexer's on every corpus token)`);
      for (const smp of [...new Set(lidBad)].slice(0, 8)) console.log(`      ${smp}`);
      gate.failures += lidBad.length;

      // The arm every node carries (EmitOptions.checks) names the grammar arm the interpreter took.
      const names = nodeArms(pir).names;
      const armBad: string[] = [];
      let armNodes = 0;
      r.arms(inputs.map((i) => i.src)).forEach((line, i) => {
        const w = wantArms(i);
        if (line === null || w === null) return;   // the verdict: the check above's
        const got = line.split(' ').slice(0, -1).map((id) => { const a = names[Number(id)]; return a === undefined ? id : a.rule === '' ? '' : `${a.rule} ${a.arm}`; });
        armNodes += w.length;
        const k = w.findIndex((x, j) => x !== got[j]);
        if (k >= 0 || got.length !== w.length) armBad.push(`node ${k} is ${JSON.stringify(got[k])}, the interpreter's ${JSON.stringify(w[k])} (${got.length} nodes, ${w.length}) — ${JSON.stringify(inputs[i]!.src.slice(0, 100))}`);
      });
      console.log(`  ${c.grammar}/${r.label}: arms ${armBad.length ? `${armBad.length} MISMATCH` : "≡ the interpreter's"} (${armNodes} nodes)`);
      for (const smp of armBad.slice(0, 8)) console.log(`      ${smp}`);
      gate.failures += armBad.length;

      // The Doc path ≡ a fresh parse: the verdict, and the CST when both accept.
      const srcs = inputs.map((i) => i.src);
      const docs = r.doc(srcs), builders = r.docBuilder?.(srcs);
      const docBad: string[] = [];
      inputs.forEach((input, i) => {
        const f = got[i]!, d = docs[i]!;
        if (d.ok === false && d.err === 'NUL') return;
        const at = JSON.stringify(input.src.length > 100 ? input.src.slice(0, 100) + '…' : input.src);
        if (f.ok !== d.ok) docBad.push(`fresh parse ${f.ok ? 'accepts' : 'rejects'}, Doc ${d.ok ? 'accepts' : 'rejects'} — ${at}`);
        else if (f.ok && d.ok && f.cst !== d.cst) docBad.push(`both accept, CSTs differ — ${at}`);
        const b = builders?.[i];
        if (b !== undefined && b !== null && b !== f.ok) docBad.push(`fresh parse ${f.ok ? 'accepts' : 'rejects'}, builder Doc ${b ? 'accepts' : 'rejects'} — ${at}`);
      });
      console.log(`  ${c.grammar}/${r.label}: Doc ${docBad.length ? `${docBad.length} MISMATCH` : '≡ fresh parse'} (each input typed into an empty ${builders ? 'CST and builder Doc' : 'Doc'}: verdict${builders ? 's' : ''} + CST)`);
      for (const smp of docBad.slice(0, 8)) console.log(`      ${smp}`);
      gate.failures += docBad.length;
    }

    // Trivia (EmitOptions.trivia): every gap between the oracle lexer's tokens is its skip tokens
    // (the spans the trivia walk gives, inside the gap) and whitespace, nothing else; every target
    // gives the same spans. A span list is a function of the text and its tokens, so a Doc whose
    // tokens equal a fresh lex (the edits gates) has these spans too.
    if (runners[0]!.trivia) {
      const per = runners.map((r) => ({ label: r.label, rows: r.trivia!(inputs.map((i) => i.src)) }));
      const bad: string[] = [];
      let spans = 0;
      inputs.forEach((input, i) => {
        const src = input.src;
        let toks;
        try { toks = tokenize(src); } catch { return; }
        const ref = per[0]!.rows[i];
        if (!ref) return;   // a lexer verdict: the token stream check's
        spans += ref.length;
        const at = JSON.stringify(src.length > 80 ? src.slice(0, 80) + '…' : src);
        let k = 0, prev = 0;
        for (const t of [...toks, { offset: src.length, text: '' }]) {
          let p = prev;
          for (; k < ref.length && ref[k]![1] < t.offset; k++) {
            const [kind, a, b] = ref[k]!;
            if (a < p || b > t.offset) { bad.push(`${kind} [${a}, ${b}) is not inside the gap [${prev}, ${t.offset}) — ${at}`); continue; }
            if (/\S/.test(src.slice(p, a))) bad.push(`${JSON.stringify(src.slice(p, a))} before ${kind} is neither whitespace nor trivia — ${at}`);
            p = b;
          }
          if (/\S/.test(src.slice(p, t.offset))) bad.push(`${JSON.stringify(src.slice(p, t.offset))} is neither whitespace nor trivia — ${at}`);
          prev = Math.max(prev, t.offset + t.text.length);
        }
        for (const o of per.slice(1)) if (o.rows[i] && JSON.stringify(o.rows[i]) !== JSON.stringify(ref)) bad.push(`${o.label}'s spans differ from ${per[0]!.label}'s — ${at}`);
      });
      console.log(`  ${c.grammar}: trivia ${bad.length ? `${bad.length} MISMATCH` : `≡ the gaps between tokens`} (${spans} spans; ${per.map((o) => o.label).join(', ')})`);
      for (const smp of bad.slice(0, 8)) console.log(`      ${smp}`);
      gate.failures += bad.length;
    }
    corpusMs += Date.now() - t0;
    corpusInputs += inputs.length;
  }
  // A ≥2 MB valid document: every runner accepts it (a parser that fails only at size: an offset
  // or capacity overflow, a stack exhausted by the statement list). Moved from the first shape
  // generation's gate shape-rust, which checked the Rust CST parser on the same document.
  if (c.grammar === 'typescript') {
    const unit = [
      'const a: number = 1;',
      'function f<T>(x: T): T { return x; }',
      'class C { m() { return 1; } }',
      'type U = A | B;',
      'const g = (x: number) => x + 1;',
      'if (a) b(); else c();',
      'for (const k of xs) { y(k); }',
      'const t = `a${b}c`;',
    ].join('\n') + '\n';
    const large = unit.repeat(Math.ceil(2_000_000 / unit.length));
    for (const r of runners) {
      const ok = r.batch([large])[0]!.ok;
      console.log(`  ${c.grammar}/${r.label}: a ${(large.length / 1e6).toFixed(2)} MB document ${ok ? 'accepted' : 'REJECTED'}`);
      if (!ok) gate.failures++;
    }
  }
}
console.log(`  parity corpus: ${corpusInputs} inputs over ${CASES.length} grammars, ${(corpusMs / 1000).toFixed(1)}s`);

finish('the parity corpus (verdict, CST, token stream, literal ids, Doc)');
