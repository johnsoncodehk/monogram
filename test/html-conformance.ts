// ─────────────────────────────────────────────────────────────────────────────
//  html-conformance.ts — HTML's conformance gate, oracle = `parse5` (the reference
//  WHATWG HTML parser). There is no `tsc` for HTML; B-lite measures the Monogram
//  parser against parse5 on WELL-FORMED input:
//    1. ACCEPTANCE — Monogram must parse every curated well-formed snippet (hard gate).
//    2. TREE-EQUIVALENCE — Monogram's element tree (tag names + nesting) must match
//       parse5's. This is the real conformance signal: same structure, not just "no throw".
//  parse5 recovers from anything (HTML has no invalid input), so a parse5-vs-Monogram
//  TREE match — not parse5 acceptance — is the bar. The `unsupported` list documents the
//  known B-lite gaps (DOCTYPE, full-document head/body insertion).
//    3. REJECTION — the `malformed` list: input outside the well-formed language (an end tag
//       that closes no open element) must be REJECTED. parse5 cannot be the oracle for a
//       verdict (it recovers from anything); the rule is the WHATWG syntax itself — §13.1.2.2:
//       an end tag's name is the name of the element it ends — which the tree-construction
//       stage reports as a parse error for every input listed.
//    4. ENGINE PARITY — the TS target's parser (its recovery emission) is held to all of the above:
//       the strict `parse` gives the same verdict as the interpreter on every input here (a
//       rejection is `null` or a lex error) and a byte-identical CST on every accepted one, and the
//       total `parseTotal` agrees: no diagnostic exactly when `parse` accepts, then the same tree.
//       (The same lists run on Go and Rust in portable-targets/lists; this gate keeps the verdicts
//       beside the parse5 trees in the loop of seconds.)
//
//    5. LEXING — rows where a token's extent is WHATWG's tokenizer's, checked against parse5's
//       attribute value / element text: an unquoted attribute value ends at ASCII whitespace only
//       (§13.2.5.40: tab, LF, FF, space; a no-break space, VT or U+2028 is part of the value), and a
//       raw-text element ends at the first `</` + its name compared ASCII case-insensitively
//       (§13.2.5.3 / 13.2.5.12, "appropriate end tag"), whatever comes before it (an `İ`, whose
//       lowercase is two units long). TRANSITION (docs/REGIONS.md "Root region"): the portable
//       lexers still run markup mode's plan, which ends an unquoted value at JS whitespace: the TS
//       target's CST differs from the interpreter's on the rows `portableUntil2b` lists (the raw-text
//       rows agree: the portable search does not shift on an `İ`). Exit: landing 2b (the portable lexers run
//       the frames); the gate fails as soon as a listed row agrees, so the list is removed then.
//
//  The lists are test/html-cases.ts's (portable-cases.ts reads the same two).
//
//  Run: node test/html-conformance.ts
// ─────────────────────────────────────────────────────────────────────────────
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createParser } from '../src/interpreter/interpreter.ts';
import { compileTokenizer, lexSpecOf } from '../src/interpreter/lexer.ts';
import { emitParser } from '../src/targets/target.ts';
import { tsTarget } from '../src/targets/target-ts.ts';
import { cachedEmit } from './emit-cache.ts';
import { HTML_MALFORMED as malformed, HTML_WELL_FORMED as corpus } from './html-cases.ts';
import { parseFragment } from 'parse5';
import { scratchDir } from './scratch.ts';

const grammar = (await import('../html.ts')).default;
const { parse } = createParser(grammar);

// The TS target's parser for the same grammar (the recovery emission: `parse` and `parseTotal`),
// in a directory of this run's own.
const TMP = scratchDir('html-conformance');
writeFileSync(join(TMP, 'html.mts'), cachedEmit('html.ts', tsTarget.name, { recovery: true }, () => emitParser(grammar, tsTarget, { recovery: true })));
const emitted = (await import(join(TMP, 'html.mts'))) as {
  parse(s: string): unknown | null;
  parseTotal(s: string, b: unknown): { root: unknown; errors: unknown[] };
  cstBuilder: unknown;
};
// The emitted parser's verdict and (when it accepts) its CST; null: it rejects. A disagreement
// between its strict and its total parse is a failure of its own (`totalFails`).
const totalFails: string[] = [];
function emittedParse(html: string): unknown | null {
  let strict: unknown | null = null;
  try { strict = emitted.parse(html); } catch { /* a lex error: rejected */ }
  const total = emitted.parseTotal(html, emitted.cstBuilder);
  if ((total.errors.length === 0) !== (strict !== null)) totalFails.push(`${html}\n      → parse ${strict !== null ? 'accepts' : 'rejects'}, parseTotal has ${total.errors.length} diagnostic(s)`);
  else if (strict !== null && JSON.stringify(total.root) !== JSON.stringify(strict)) totalFails.push(`${html}\n      → parseTotal's tree differs from parse's`);
  return strict;
}

import { monoTree, p5Tree } from './html-tree.ts';

// Known B-lite gaps (documented, not gated): things parse5 handles via error-recovery
// or full-document construction that a well-formed CFG doesn't.
const unsupported: [string, string][] = [
  ['DOCTYPE', '<!DOCTYPE html><html><body>x</body></html>'],
];

let accepted = 0, treeMatch = 0, emittedSame = 0;
const acceptFails: string[] = [], treeFails: string[] = [], emittedFails: string[] = [];
for (const html of corpus) {
  let mono: any;
  try { mono = parse(html); accepted++; }
  catch (e) { acceptFails.push(`${html}\n      → ${String((e as Error).message).split('\n')[0]}`); continue; }
  const em = emittedParse(html);
  if (em === null) emittedFails.push(`${html}\n      → the emitted parser rejects`);
  else if (JSON.stringify(em) !== JSON.stringify(mono)) emittedFails.push(`${html}\n      → the emitted parser's CST differs from the interpreter's`);
  else emittedSame++;
  const a = JSON.stringify(monoTree(mono, html));
  const b = JSON.stringify(p5Tree(parseFragment(html, { sourceCodeLocationInfo: true })));
  if (a === b) treeMatch++;
  else treeFails.push(`${html}\n      mono:   ${a}\n      parse5: ${b}`);
}

let rejected = 0;
const rejectFails: string[] = [];
for (const html of malformed) {
  let interp = false;
  try { parse(html); } catch { interp = true; }
  const em = emittedParse(html) === null;
  if (interp && em) rejected++;
  else rejectFails.push(`${html}\n      → interpreter ${interp ? 'rejects' : 'ACCEPTS'}, emitted parser ${em ? 'rejects' : 'ACCEPTS'}`);
}

// ── 5. LEXING: token extents against parse5's attribute value / element text ──
type LexRow = { src: string; tok: 'UnquotedValue' | 'AttrName' | 'RawText' };
const lexRows: LexRow[] = [
  ...['\u00a0', '\u000b', '\u2028', '\u3000', '\ufeff'].map((ws): LexRow => ({ src: `<p a=x${ws}y>t</p>`, tok: 'UnquotedValue' })),
  // a tag's whitespace is WHATWG's (tab, LF, FF, CR, space): a unit the attribute name or the
  // unquoted value can begin with begins one (grammar-analysis.ts tagBlankOf)
  ...['\u00a0', '\u000b', '\u2028'].map((ws): LexRow => ({ src: `<p a=${ws}x>t</p>`, tok: 'UnquotedValue' })),
  { src: '<p \u00a0>t</p>', tok: 'AttrName' },
  { src: '<p \u000ba>t</p>', tok: 'AttrName' },
  { src: '<title>\u0130</title><p>x</p>', tok: 'RawText' },
  { src: '<script>\u0130\u0130</SCRIPT>x', tok: 'RawText' },
  { src: '<textarea>\u0130<b></textarea>', tok: 'RawText' },
];
// Rows on which the TS target (markup mode's plan) is known to differ from the interpreter until 2b.
const portableUntil2b = new Set(lexRows.filter((r) => r.tok !== 'RawText').map((r) => r.src));
const tokenize = compileTokenizer(lexSpecOf(grammar));
const lexFails: string[] = [];
let lexOk = 0, portableKnown = 0;
for (const { src, tok } of lexRows) {
  // parse5: the first element's first attribute value, or its text
  const el = (parseFragment(src) as unknown as { childNodes: { attrs?: { name: string; value: string }[]; childNodes?: { value?: string }[] }[] }).childNodes[0]!;
  const want = tok === 'UnquotedValue' ? el.attrs![0]!.value : tok === 'AttrName' ? el.attrs![0]!.name : el.childNodes![0]!.value!;
  const got = tokenize(src).find((t) => t.type === tok)?.text;
  if (got === want) lexOk++; else lexFails.push(`${JSON.stringify(src)}\n      → ${tok} ${JSON.stringify(got)}, parse5 ${JSON.stringify(want)}`);
  let same = false;
  try { same = JSON.stringify(emittedParse(src)) === JSON.stringify(parse(src)); } catch { /* the interpreter rejects: no parity to compare */ }
  if (!same && portableUntil2b.has(src)) portableKnown++;
  else if (!same) lexFails.push(`${JSON.stringify(src)}\n      → the TS target's CST differs from the interpreter's (not a listed transition row)`);
  else if (portableUntil2b.has(src)) lexFails.push(`${JSON.stringify(src)}\n      → the TS target now agrees: remove the row from portableUntil2b`);
}

console.log(`── HTML conformance vs parse5 (${corpus.length} well-formed fragments) ──`);
console.log(`  accepted     : ${accepted}/${corpus.length}`);
console.log(`  tree-match   : ${treeMatch}/${corpus.length}  (element names + nesting === parse5)`);
console.log(`  emitted      : ${emittedSame}/${corpus.length}  (TS target's parse accepts, CST === interpreter's)`);
console.log(`  rejected     : ${rejected}/${malformed.length}  (malformed fragments, both engines)`);
console.log(`  parseTotal   : ${corpus.length + malformed.length - totalFails.length}/${corpus.length + malformed.length}  (no diagnostic exactly when parse accepts, then parse's tree)`);
console.log(`  lexing       : ${lexOk}/${lexRows.length}  (token extent === parse5's; the TS target differs on ${portableKnown}/${portableUntil2b.size} listed rows until landing 2b)`);
if (lexFails.length) { console.log('\n  LEXING FAILURES:'); for (const f of lexFails) console.log('    - ' + f); }
if (acceptFails.length) { console.log('\n  ACCEPT FAILURES (valid HTML we reject):'); for (const f of acceptFails) console.log('    - ' + f); }
if (treeFails.length)   { console.log('\n  TREE MISMATCHES (parsed, but wrong structure):'); for (const f of treeFails) console.log('    - ' + f); }
if (emittedFails.length) { console.log('\n  EMITTED-PARSER FAILURES (the two engines differ on valid HTML):'); for (const f of emittedFails) console.log('    - ' + f); }
if (rejectFails.length) { console.log('\n  REJECT FAILURES (malformed HTML an engine accepts):'); for (const f of rejectFails) console.log('    - ' + f); }
if (totalFails.length) { console.log('\n  TOTAL-PARSE FAILURES (parseTotal disagrees with parse):'); for (const f of totalFails) console.log('    - ' + f); }
console.log(`\n  known B-lite gaps (documented, not gated): ${unsupported.map(u => u[0]).join(', ')}`);

if (accepted < corpus.length || treeMatch < corpus.length || emittedSame < corpus.length || rejected < malformed.length || totalFails.length > 0 || lexFails.length > 0) {
  console.log('\n✗ HTML conformance FAILED');
  process.exit(1);
}
console.log('\n✓ HTML conformance: both engines parse every well-formed fragment to one CST, with the same element tree as parse5, and reject every malformed one');
