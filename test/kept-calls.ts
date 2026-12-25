// KEPT CALLS, part by part: for everything a kept call is told apart by, and everything it puts back when it answers, a parser with that one part
// forgotten (the emitted text edited) must read one of the fixture's texts otherwise than the parser that keeps nothing. That parser must agree with
// the shipped one on all of them. The failure it catches: a part dropped from the key or from the record, which every other text here still parses with.
//
// TypeScript only: the parts are one source for the three targets (src/ir/candmemo.algo.ts), and test/portable-lists.ts reads the same texts with all three.
//
//   node test/kept-calls.ts
import { stripTypeScriptTypes } from 'node:module';
import { emitParser, tsTarget } from '../src/emit.ts';
import { CASES } from './portable-cases.ts';

type Edit = [RegExp, string];
const key = (by: string): Edit[] => [[/cfmHit\((\d+) \+ k\)/, `cfmHit($1 + (${by}))`], [/cfmNo(Call)?\((\d+) \+ k, s, m\)/, `cfmNo$1($2 + (${by}), s, m)`]];
// (key: what a record answers for; left: what the call leaves behind; begin: the switch; pick: the ends of recognized rules, pick.algo.ts)
const MISTAKES: Record<string, { in: string[]; edits: Edit[] }> = {
  'key: the binding power': { in: ['keptstate'], edits: key('k & ~63') },
  'key: which of the two forms, building or recognizing': { in: ['keptstate'], edits: key('k & ~64') },
  'key: the rule': { in: ['keptstate'], edits: key('k & 127') },
  'key: the token it begins at': { in: ['keptstate'], edits: [[/cfmRGet\(r, 0\) === s && /, '']] },
  'key: the context word': { in: ['keptstate', 'triedagain'], edits: [[/ && cfmRGet\(r, 2\) === c/, '']] },
  'key: the nesting levels it needs': { in: ['keptstate'], edits: [[/ && cfmRGet\(r, 6\) <= cfmLeft\(\)/, '']] },
  'key: how the slashes before it are read': { in: ['triedagain'], edits: [[/if \(same\) same = cfmRGet\(r, 7\) === [^;]*;/, '']] },
  'key: nothing is kept under a re-bind cap': { in: ['keptstate'], edits: [[/if \(cfmOff > 0\) return;/, '']] },
  'begin: the calls it begins in': { in: ['keptstate'], edits: [[/cfmLow = -1;\n/, 'cfmLow = _bud + _room;\n']] },
  'left: the position': { in: ['keptstate'], edits: [[/pos = cfmRGet\(cfmR, \d+\);/, '']] },
  'left: the node': { in: ['keptstate'], edits: [[/if \(x !== undefined\) \{ const s = x\.s; _slot/, 'if (false) { const s = x!.s; _slot']] },
  'left: that the expression takes no operator': { in: ['keptstate'], edits: [[/_capped = \(f & 2\) !== 0; /, '']] },
  'left: the form an assignment target is checked by': { in: ['keptstate'], edits: [[/_form = f >> 2;/, '']] },
  'left: the levels, when it answers': { in: ['keptstate'], edits: [[/(function cfmUse\([^]*?)if \(l < cfmLow\) cfmLow = l;/, '$1']] },
  'left: the levels, to the call around it': { in: ['keptstate'], edits: [[/if \(low < cfmLow\) cfmLow = low;/, '']] },
  'left: how a slash inside it was read': { in: ['keptslash'], edits: [[/cfmRedo\(cfmRGet\(r, 7\), cfmRGet\(r, 8\)\);/, '']] },
};
// The same by the work: token reads of one nest, which grow with the text in the shipped parser and pass the bound with the part forgotten.
const NESTS: Record<string, { in: string; text: (d: number) => string; depth: number; edits: Edit[] }> = {
  'pick: a run is lent no levels while calls are kept': { in: 'picklevels', text: (d) => `${'<|'.repeat(d)}[a].${'|}'.repeat(d)}`, depth: 32, edits: [[/  if \(cfmOn === 1\) return 0;\n/, '']] },
};
const READS_PER_TOKEN = 100;

const NONE: Edit[] = [[/(function cfmBegin\(\): void \{\n)/, '$1  cfmGone = 1073741824; return;\n']];
const COUNT: Edit[] = [[/function peek\(\): Tok \{/, 'let __reads = 0; export const __take = (): number => { const n = __reads; __reads = 0; return n; };\nfunction peek(): Tok { if (++__reads > 1000000) throw new Error("too many token reads");']];
type Parser = { parse(src: string): unknown; __take(): number };
let failures = 0;
const fail = (m: string): void => { failures++; console.log(`  ✗ ${m}`); };
const sources = new Map<string, string>(), parsers = new Map<string, Promise<Parser>>();
const sourceOf = async (name: string): Promise<string> => {
  let s = sources.get(name);
  if (s === undefined) sources.set(name, s = emitParser((await import(CASES.find((c) => c.grammar === name)!.path!)).default, tsTarget, {}));
  return s;
};
async function parser(name: string, what: string, edits: readonly Edit[]): Promise<Parser> {
  const at = `${name} ${what}`;
  if (!parsers.has(at)) {
    let s = await sourceOf(name);
    for (const [from, to] of edits) { const n = s.replace(from, to); if (n === s) fail(`${at}: the emitted parser has no such line: ${from}`); s = n; }
    // (the comment: one module each, also where two texts are the same)
    parsers.set(at, import(`data:text/javascript;base64,${Buffer.from(`${stripTypeScriptTypes(s, { mode: 'transform' })}\n// ${at}`).toString('base64')}`) as Promise<Parser>);
  }
  return parsers.get(at)!;
}
const read = (p: Parser, text: string): string => { try { return JSON.stringify(p.parse(text)); } catch (e) { return `${(e as Error).message} @${(e as { offset?: number }).offset}`; } };
const textsOf = (name: string): string[] => { const c = CASES.find((x) => x.grammar === name)!; return [...c.accept, ...c.reject]; };

const wanted = new Map<string, string[]>();
for (const name of new Set(Object.values(MISTAKES).flatMap((m) => m.in))) {
  const none = await parser(name, 'without kept calls', NONE), kept = await parser(name, 'as shipped', []), texts = textsOf(name);
  wanted.set(name, texts.map((t) => read(none, t)));
  const other = texts.filter((t, i) => read(kept, t) !== wanted.get(name)![i]);
  if (other.length > 0) fail(`${name}: ${other.length} texts are read otherwise with calls kept: ${JSON.stringify(other[0])}`);
}
for (const [what, { in: names, edits }] of Object.entries(MISTAKES)) {
  let seen = 0;
  for (const name of names) { const p = await parser(name, what, edits); textsOf(name).forEach((t, i) => { if (read(p, t) !== wanted.get(name)![i]) seen++; }); }
  if (seen === 0) fail(`nothing shows the mistake "${what}" (${names.join(', ')})`); else console.log(`  ✓ ${what}: forgotten, ${seen} text${seen === 1 ? ' is' : 's are'} read otherwise`);
}
for (const [what, { in: name, text, depth, edits }] of Object.entries(NESTS)) {
  const reads = async (label: string, es: readonly Edit[]): Promise<number> => { const p = await parser(name, label, [...COUNT, ...es]), t = text(depth); p.__take(); read(p, t); return p.__take(); };
  const t = text(depth).length, as = await reads('as shipped, counted', []), bad = await reads(what, edits);
  if (as > READS_PER_TOKEN * t) fail(`${name}: ${as} token reads for ${t} characters`);
  if (bad <= READS_PER_TOKEN * t) fail(`nothing shows the mistake "${what}": ${bad} token reads for ${t} characters`); else console.log(`  ✓ ${what}: forgotten, ${bad > 1e6 ? 'over 1,000,000' : bad} token reads in place of ${as}`);
}
console.log(failures === 0 ? '\nkept calls: every part is needed, and a text shows it' : `\nkept calls: ${failures} failed`);
process.exit(failures === 0 ? 0 : 1);
