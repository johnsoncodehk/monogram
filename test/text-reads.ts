// Every place where an emitted recovering parser reads the source text in its parse is declared (src/ir/text-reads.ts). An edit inside a token keeps a
// broken text's tree on the strength of that list: a new read that nobody added to it is how a kept tree goes wrong.
import { emitParser, goTarget, rustTarget, tsTarget } from '../src/emit.ts';
import { TEXT_READS, textReads } from '../src/ir/text-reads.ts';

const GRAMMARS = ['typescriptreact', 'typescript', 'html', 'yaml', 'test/fixtures/vuetpl', 'test/fixtures/sfc', 'test/fixtures/textdialect', 'test/fixtures/tagtokdialect',
  'test/fixtures/envtpl', 'test/fixtures/filter'];
let bad = 0, modules = 0;
const most: Record<string, number[]> = Object.fromEntries(Object.keys(TEXT_READS).map((f) => [f, [0, 0, 0]]));
for (const g of GRAMMARS) {
  const grammar = (await import(`../${g}.ts`)).default;
  for (const [label, target] of [['ts', tsTarget], ['go', goTarget], ['rust', rustTarget]] as const) {
    modules++;
    const { unknown, reads } = textReads(emitParser(grammar, target, { recovery: true }), label), at = ['ts', 'go', 'rust'].indexOf(label);
    for (const line of unknown) { bad++; console.log(`  ${g}/${label}: ${line}`); }
    for (const [f, n] of reads) most[f]![at] = Math.max(most[f]![at]!, n);
  }
}
for (const [f, n] of Object.entries(most)) if (n.join(' ') !== TEXT_READS[f]![0]) { bad++; console.log(`  ${f}: names the text ${n.join(' ')} times (ts go rust), src/ir/text-reads.ts says ${TEXT_READS[f]![0]}`); }
if (textReads('function parseX(): void {\n  if (_src.charCodeAt(pos) === 1) return;\n}', 'ts').unknown.length !== 1) { bad++; console.log('  the check no longer sees a read'); }
if (bad) { console.log(`\n✗ ${bad} read(s) of the source text that src/ir/text-reads.ts does not know, or counts otherwise`); process.exit(1); }
console.log(`✓ the parse of ${modules} recovering parsers reads the source text only where src/ir/text-reads.ts says`);
