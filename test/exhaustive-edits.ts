// Gate: BOUNDED-EXHAUSTIVE edit/fresh equivalence. Over a small expression
// grammar, enumerate EVERY document up to N characters over the grammar's
// alphabet, and for each apply EVERY single-character edit (every deletion,
// every replacement, every insertion at every position). Each edited total
// document (the TS target's recovery emission: createTotalDoc) must be
// byte-identical — tree, errors AND strict error — to a fresh total parse
// (parseTotal) of the edited text; rejected texts are compared like accepted ones. Unlike the generative gates this is complete within its bound: any
// equivalence bug reachable through small documents has a witness here.
//
//   node --max-old-space-size=4096 test/exhaustive-edits.ts
import { writeFileSync } from 'node:fs';
import { token, rule, defineGrammar, many, sep, plus, oneOf, range } from '../src/api.ts';
import { emitParser } from '../src/targets/target.ts';
import { tsTarget } from '../src/targets/target-ts.ts';
import { scratchDir } from './scratch.ts';

const TMP = scratchDir('exhaustive-edits');

// A deliberately bracket-and-list-shaped grammar: parens force synthesis and
// paired-opener paths, ';' forces statement splits, '+' forces Pratt-free
// infix shapes through the seq machinery, idents and numbers collide at edits.
const Ident = token(plus(oneOf(range('a', 'b'))), { identifier: true });
const Num = token(plus(oneOf(range('0', '1'))), {});
const Expr = rule(($) => [
  Ident,
  Num,
  ['(', sep($, ','), ')'],
  [$, '+', $],
]);
const Stmt = rule(() => [[Expr, ';']]);
const Program = rule(() => [[many(Stmt)]]);
const g = defineGrammar({
  name: 'mini', scopeName: 'source.mini',
  tokens: { Ident, Num },
  rules: { Expr, Stmt, Program }, entry: Program,
});

const emPath = `${TMP}/emitted.mts`;
writeFileSync(emPath, emitParser(g, tsTarget, { recovery: true }));
type TotalDoc = { root(): unknown; errors(): object[]; strict(): object | undefined; edit(e: object[]): void; align(): { reused: number } | null };
const em = (await import(emPath + '?v=' + process.pid)) as { parseTotal(s: string, b: unknown): { root: unknown; errors: object[]; strict?: object }; createTotalDoc(s: string): TotalDoc; cstBuilder: unknown };

const ALPHABET = ['a', '0', '(', ')', ',', '+', ';', ' '];
const MAXLEN = Number(process.env.EXH_MAXLEN ?? 4);   // ~330k steps; EXH_MAXLEN=5 for the 3.2M-step deep run

const docKey = (d: TotalDoc) => JSON.stringify([d.root(), d.errors(), d.strict() ?? null]);
const freshKey = (text: string) => { const t = em.parseTotal(text, em.cstBuilder); return JSON.stringify([t.root, t.errors, t.strict ?? null]); };

let docs = 0, edits = 0, mismatches = 0, rejected = 0, reused = 0;
const docsAt: string[][] = [['']];
for (let L = 1; L <= MAXLEN; L++) {
  docsAt.push(docsAt[L - 1].flatMap(d => ALPHABET.map(ch => d + ch)));
}
for (let L = 0; L <= MAXLEN; L++) {
  for (const base of docsAt[L]) {
    docs++;
    const variants: { start: number; end: number; text: string }[] = [];
    for (let i = 0; i < base.length; i++) variants.push({ start: i, end: i + 1, text: '' });          // delete
    for (let i = 0; i < base.length; i++) for (const ch of ALPHABET) if (ch !== base[i]) variants.push({ start: i, end: i + 1, text: ch });  // replace
    for (let i = 0; i <= base.length; i++) for (const ch of ALPHABET) variants.push({ start: i, end: i, text: ch });                          // insert
    for (const v of variants) {
      edits++;
      const d = em.createTotalDoc(base);     // a document of the base text
      d.edit([v]);
      const next = base.slice(0, v.start) + v.text + base.slice(v.end);
      const want = freshKey(next);
      if (d.strict() !== undefined) rejected++;
      if ((d.align()?.reused ?? 0) > 0) reused++;
      if (docKey(d) !== want) {
        mismatches++;
        if (mismatches <= 10) console.log(`  ✗ «${base}» + ${JSON.stringify(v)} → «${next}»`);
      }
    }
  }
}
// The document's reuse path (top-level entries kept across an edit) must actually fire here, and
// rejected texts must be reached — otherwise the 0-mismatch result would only prove the path is
// UNREACHABLE (every edit a whole re-parse), not correct.
console.log(`exhaustive-edits: ${docs} documents ≤${MAXLEN} chars × every 1-char edit = ${edits} steps · ${mismatches} mismatches · ${rejected} rejected texts · ${reused} edits reusing entries`);
if (mismatches > 0) { console.error('✗ edit ≢ fresh inside the exhaustive bound'); process.exit(1); }
if (reused === 0) { console.error('✗ no edit reused a top-level entry — the reuse path went untested'); process.exit(1); }
if (rejected === 0) { console.error('✗ no edit reached a rejected text — the recovering path went untested'); process.exit(1); }
console.log('✓ edit ≡ fresh holds COMPLETELY within the bound (tree + errors + strict error, byte-identical)');
