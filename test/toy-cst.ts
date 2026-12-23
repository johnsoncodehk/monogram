// Gate `emit-parity/toy-cst`: the emitted TypeScript CST parser's verdicts on the toy grammar
// (test/fixtures/toy.ts: one rule per engine construct). Each input carries the verdict the
// grammar derives, so a parser that over-accepts a separated list's dangling element, a failed
// alternative's partial input (853f115a: "sepBy and FIRST-alt over-accept via checkpoint
// restore"), a LED across a line break or after a closed tail, or under a context that turns
// it off fails here. These checks lived in the first shape generation's gates (shape-parity,
// shape-rust), which checked them on the CST parser beside its AST parser; the CST half is kept.
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { emitParser } from '../src/targets/target.ts';
import { tsTarget } from '../src/targets/target-ts.ts';
import toyGrammar, { toyPrattWitnesses } from './fixtures/toy.ts';
import { scratchDir } from './scratch.ts';

const file = `${scratchDir('toy-cst')}/toy.ts`;
writeFileSync(file, emitParser(toyGrammar, tsTarget));
const mod = await import(pathToFileURL(file).href) as { parse: (src: string) => unknown };
const accepts = (src: string): boolean => { try { mod.parse(src); return true; } catch { return false; } };

let pass = 0, fail = 0;
const check = (ok: boolean, label: string) => {
  if (ok) pass++;
  else { fail++; console.error(`✗ ${label}`); }
};

const witnesses: { src: string; want: 'accept' | 'reject' }[] = [
  // separated lists, failed alternatives and their checkpoint restore (853f115a)
  { src: 'pairs (a : );', want: 'reject' },
  { src: 'pairs (1, a : );', want: 'reject' },
  { src: 'pairs(a:);', want: 'reject' },
  { src: 'pairs(1,a:);', want: 'reject' },
  { src: 'pairs(a:1,b:);', want: 'reject' },
  { src: 'pairs(a : );', want: 'reject' },
  { src: 'pairs(1, a:);', want: 'reject' },
  { src: 'notany bad;', want: 'reject' },
  { src: 'txn a:b;', want: 'reject' },
  { src: 'line a\nb;', want: 'reject' },
  { src: 'args(1,,2);', want: 'reject' },
  { src: 'pairs();', want: 'accept' },
  { src: 'pairs(a:1);', want: 'accept' },
  { src: 'pairs(1, a:2);', want: 'accept' },
  { src: 'pairs(a:1,2,b:3,);', want: 'accept' },
  { src: 'pairs( a : 1 , );', want: 'accept' },
  { src: 'maybe;', want: 'accept' },
  { src: 'maybe a 1;', want: 'accept' },
  { src: 'repeat a 1 b 2;', want: 'accept' },
  { src: 'notany good;', want: 'accept' },
  { src: 'txn a:b?;', want: 'accept' },
  { src: 'noplus 1 * 2;', want: 'accept' },
  { src: 'line a b;', want: 'accept' },
  { src: 'args();', want: 'accept' },
  { src: 'args(1,);', want: 'accept' },
  // LED guards and capped NUDs
  { src: 'a::b;', want: 'accept' },
  { src: 'a\n::b;', want: 'reject' },        // sameLine: no line break before the connector
  { src: 'void##x;', want: 'reject' },       // notLeftLeaf
  { src: 'a##x;', want: 'accept' },
  { src: 'a?1:2;', want: 'accept' },         // lbp-gated ternary
  { src: 'a.b;', want: 'accept' },
  { src: 'a++.b;', want: 'reject' },         // no access tail after a closed postfix
  { src: 'x=>1;', want: 'accept' },
  { src: 'f(x=>1);', want: 'accept' },       // a capped NUD nested in a call LED
  // the context gates only the `?` led; binary precedence survives ctx({ tern: false }, Expr)
  ...['noplus 1 * 2 * 3;', 'noplus (1*2);', 'noplus 1*2;', 'noplus 1/2;', 'noplus 1*2+3;', 'noplus (1*2)*3;', 'noplus 1*(2*3);']
    .map((src) => ({ src, want: 'accept' as const })),
  ...toyPrattWitnesses.map(({ src }) => ({ src, want: 'accept' as const })),
];
for (const { src, want } of witnesses) {
  let got: boolean | string;
  try { got = accepts(src); } catch (e) { got = `throws ${String(e).slice(0, 120)}`; }
  check(got === (want === 'accept'), `${want} ${JSON.stringify(src)}: got ${got}`);
}

console.log(`toy-cst: ${pass}/${pass + fail} verdicts as the grammar derives them`);
if (fail) process.exit(1);
