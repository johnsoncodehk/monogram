// Gate: DOCUMENTS ARE ISOLATED and their edits are TOTAL, on the TS target's total document (the
// recovery emission's createTotalDoc). Two documents of one emitted module are edited interleaved
// (with module-level parses of other texts mixed in between: parse, parseTotal and a third
// document, all sharing the module's parser state); every edited tree, its errors and its strict
// error must be byte-identical to a fresh total parse (parseTotal) of the same text —
// syntax-breaking edits included (edit never throws on input). Also pins the document contract:
// an edit updates the same document in place, an invalid edit gives errors, fixing it drains them.
//
//   node test/multi-doc.ts
import { writeFileSync } from 'node:fs';
import { emitParser } from '../src/targets/target.ts';
import { tsTarget } from '../src/targets/target-ts.ts';
import { cachedEmit } from './emit-cache.ts';
import { scratchDir } from './scratch.ts';

const TMP = scratchDir('multi-doc');

const grammar = (await import('../typescript.ts')).default;
const emPath = `${TMP}/emitted.mts`;
writeFileSync(emPath, cachedEmit('typescript.ts', tsTarget.name, { recovery: true }, () => emitParser(grammar, tsTarget, { recovery: true })));
type Edit = { start: number; end: number; text: string };
type Diag = { offset: number; end: number; message: string };
type TotalDoc = { text(): string; root(): unknown; errors(): Diag[]; strict(): Diag | undefined; edit(edits: Edit[]): void; align(): { relexed: number; newN: number; reused: number } | null };
type Em = { parse(s: string): unknown; parseTotal(s: string, b: unknown): { root: unknown; errors: Diag[]; strict?: Diag }; createTotalDoc(s: string): TotalDoc; cstBuilder: unknown };
const em = (await import(emPath + '?v=' + process.pid)) as Em;
const docKey = (d: TotalDoc) => JSON.stringify([d.root(), d.errors(), d.strict() ?? null]);
const freshKey = (text: string) => { const t = em.parseTotal(text, em.cstBuilder); return JSON.stringify([t.root, t.errors, t.strict ?? null]); };

// Two synthetic documents (no corpus dependency — the gate always exercises).
const mk = (tag: string, n: number) => {
  let s = '';
  for (let i = 0; i < n; i++) s += `function ${tag}_${i}(a) { if (a > ${i}) { return a * ${i}; } const v_${i} = { x: ${i} }; return v_${i}.x; }\n`;
  return s;
};
let textA = mk('alpha', 400);
let textB = `(function () {\n${mk('beta', 300)}})();\n`;

let seed = 0x51C0FFEE;
const rand = () => ((seed = (seed * 48271) % 0x7fffffff) / 0x7fffffff);
const randInt = (n: number) => Math.floor(rand() * n);
const INS = ['x', '1', ' + q', '.m', '(/*c*/)', '"s"', ';'];
function mutate(text: string): { next: string; edit: Edit } {
  switch (randInt(3)) {
    case 0: {
      const at = randInt(text.length);
      const ins = INS[randInt(INS.length)];
      return { next: text.slice(0, at) + ins + text.slice(at), edit: { start: at, end: at, text: ins } };
    }
    case 1: {
      const at = randInt(Math.max(1, text.length - 6));
      const n = 1 + randInt(4);
      return { next: text.slice(0, at) + text.slice(at + n), edit: { start: at, end: at + n, text: '' } };
    }
    default: {
      const at = randInt(Math.max(1, text.length - 1));
      return { next: text.slice(0, at) + 'z' + text.slice(at + 1), edit: { start: at, end: at + 1, text: 'z' } };
    }
  }
}

const dA = em.createTotalDoc(textA);
const dB = em.createTotalDoc(textB);
const dMix = em.createTotalDoc('const mix = 0;');

let steps = 0, equal = 0, withErrors = 0, windowSteps = 0, mismatch = 0;
const failures: string[] = [];
for (let k = 0; k < 60; k++) {
  const onA = (k & 1) === 0;
  const text = onA ? textA : textB;
  const { next, edit } = mutate(text);
  steps++;
  const d = onA ? dA : dB;
  d.edit([edit]);
  // the module's other entries in between: they must not disturb either document
  if (k % 5 === 0) { em.parse('const mix = ' + k + ';'); em.parseTotal('const ] = ' + k, em.cstBuilder); dMix.edit([{ start: 12, end: 13, text: String(k % 10) }]); }
  const fresh = freshKey(next);
  if (JSON.parse(fresh)[1].length > 0) withErrors++;
  const al = d.align();
  if (al !== null && al.relexed < al.newN) windowSteps++;
  const got = docKey(d);
  if (got === fresh && d.text() === next) equal++;
  else {
    mismatch++;
    if (failures.length < 5) {
      let i = 0; while (i < got.length && got[i] === fresh[i]) i++;
      failures.push(`step ${k} (${onA ? 'A' : 'B'}): tree/errors diverge @${i}`);
    }
  }
  if (onA) textA = next; else textB = next;
}
// The documents must relex a window, keeping their own tokens outside it between edits (an
// interleaved session that relexed every text whole would prove nothing about the state a document
// keeps), and the session must go through rejected texts (a rejected text is parsed whole: the
// document reuses top-level entries only where the text parses strictly on both sides).
if (windowSteps !== steps) failures.push(`${steps - windowSteps} edits relexed the whole text: the documents kept no tokens between edits`);
if (withErrors === 0) failures.push('no step went through a rejected text');

// document contract: edit updates the document IN PLACE and is TOTAL — an invalid edit gives an
// error tree plus errors(), never a throw; fixing it drains the errors.
let contract = 0;
{
  const d = em.createTotalDoc('const a = 1;');
  if (d.errors().length === 0) contract++;
  else failures.push('valid document reported errors');
  d.edit([{ start: 7, end: 7, text: 'b' }]);   // 'const a = 1;' -> 'const ab = 1;'
  const after = JSON.stringify(d.root());
  if (after.includes('"end":8') && d.errors().length === 0) contract++;   // same document, new tree
  else failures.push('in-place edit did not update the document');
  d.edit([{ start: 6, end: 8, text: ']' }]);   // 'const ab…' -> 'const ] = 1;'
  if (d.errors().length > 0 && JSON.stringify(d.root()) !== after) contract++;
  else failures.push('invalid edit did not surface errors');
  d.edit([{ start: 6, end: 7, text: 'ab' }]);  // -> 'const ab = 1;'
  if (d.errors().length === 0 && JSON.stringify(d.root()) === after) contract++;
  else failures.push('fixing edit did not drain errors');
  // a rejected text at creation is total too
  if (em.createTotalDoc('const ] = ;').errors().length > 0) contract++;
  else failures.push('invalid document reported no errors');
}

console.log(`multi-doc: ${equal} equal (${withErrors} recovered with errors, ${windowSteps} relexed a window) · ${mismatch} MISMATCH (${steps} interleaved steps) · contract ${contract}/5`);
for (const s of failures) console.log('  ✗ ' + s);
if (mismatch > 0 || contract !== 5 || failures.length > 0) {
  console.error('✗ document isolation / total edit contract violated');
  process.exit(1);
}
console.log('✓ documents are isolated; edits are total and in place');
