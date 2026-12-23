// Gate: where Monogram and the `yaml` package both accept a text, the two trees hold the same value. Accepting the same texts says
// nothing about that: `- - - a` with `    - b` below it was accepted, and `- b` was read as more of the text `a`.
// Inputs: the YAML texts of the lexer goldens (every text of yaml-test-suite is one of them) and the rows of test/portable-cases.ts.
// A value: the mappings, sequences and scalars of each document, a scalar as its source text, a key or value left out as null; no tag
// is resolved and no anchor followed.
//   node test/yaml-values.ts
import { readFileSync, readdirSync } from 'node:fs';
import { isAlias, isMap, isPair, isScalar, isSeq, parseAllDocuments } from 'yaml';
import { createParser, type CstChild, type CstNode } from '../src/interpreter/interpreter.ts';
import { CASES } from './portable-cases.ts';
import grammar from '../yaml.ts';

type Value = null | [string] | MapValue | SeqValue;
interface MapValue extends Array<'m' | [Value, Value]> { 0: 'm' }
interface SeqValue extends Array<'s' | Value> { 0: 's' }

// ── our tree ──
const SKIP = new Set(['Indent', 'Dedent', 'Newline', 'Anchor', 'Tag', 'YamlDirective', 'Directive']);
const ENTRY = new Set(['MapEntry', 'MapEntryNoEmpty', 'ExplicitEntry']);
const STREAM = new Set(['NextDoc', 'ExplicitDocBody', 'AfterDocEnd', 'InlineDocNode']);
function ours(tree: CstNode, src: string): Value[] {
  const isNode = (n: CstChild): n is CstNode => 'children' in n;
  const lit = (n: CstChild | undefined, s: string): boolean => n !== undefined && !isNode(n) && n.tokenType === '$punct' && src.slice(n.offset, n.end) === s;
  const kids = (n: CstChild): CstChild[] => (isNode(n) ? clean(n.children) : [n]);
  const clean = (cs: CstChild[]): CstChild[] => cs.filter((c) => (isNode(c) ? c.rule !== 'Property' : !SKIP.has(c.tokenType)));
  const pair = (cs0: CstChild[]): [Value, Value] => {
    const cs = lit(cs0[0], '?') ? cs0.slice(1) : cs0, k = cs.findIndex((c) => lit(c, ':'));
    return k < 0 ? [value(cs), null] : [value(cs.slice(0, k)), value(cs.slice(k + 1))];
  };
  const flowPair = (cs: CstChild[]): [Value, Value] => pair(isNode(cs[0]!) && cs[0].rule === 'FlowExplicit' ? [...kids(cs[0]), ...cs.slice(1)] : cs);
  // the value of a run of siblings
  function value(cs0: CstChild[]): Value {
    const cs = clean(cs0);
    if (!cs.length) return null;
    const entry = (c: CstChild): boolean => isNode(c) && ENTRY.has(c.rule);
    if (cs.some((c) => entry(c) || lit(c, ':'))) {
      const i = cs.findIndex(entry), head = i < 0 ? cs : cs.slice(0, i);
      const own = (e: CstChild): CstChild[] => { const es = kids(e); return es.length === 1 && entry(es[0]!) ? kids(es[0]!) : es; };
      return ['m', ...(head.length ? [pair(head)] : []), ...(i < 0 ? [] : cs.slice(i).map((e) => pair(own(e))))];
    }
    const c = cs[0]!;
    if (isNode(c) && c.rule === 'SeqItem') return ['s', ...cs.map((s) => value(kids(s).slice(1)))];
    if (!cs.some(isNode)) return [src.slice(c.offset, cs[cs.length - 1]!.end).trimEnd()];
    if (cs.length !== 1 || !isNode(c)) throw new Error(`no value is known for ${cs.map((x) => (isNode(x) ? x.rule : x.tokenType)).join(' ')}`);
    if (c.rule !== 'FlowMapping' && c.rule !== 'FlowSequence') return value(c.children);
    const items = kids(c).slice(1, -1).filter((x) => !lit(x, ',')).map(kids);
    return c.rule === 'FlowMapping' ? ['m', ...items.map(flowPair)] : ['s', ...items.map((x): Value => (x.some((y) => lit(y, ':') || lit(y, '?')) ? ['m', pair(x)] : value(x)))];
  }
  // the documents: what stands between the markers
  const docs: Value[] = [];
  let open: CstChild[] = [], started = false;
  const end = (marker: boolean): void => { if (started || clean(open).length) docs.push(value(open)); open = []; started = marker; };
  const walk = (cs: CstChild[]): void => {
    for (const c of cs) {
      if (isNode(c) && STREAM.has(c.rule)) walk(c.children);
      else if (!isNode(c) && (c.tokenType === 'DocStart' || c.tokenType === 'DocEnd')) end(c.tokenType === 'DocStart');
      else open.push(c);
    }
  };
  walk(tree.children); end(false);
  return docs;
}

// ── the package's ──
function theirs(contents: unknown, src: string): Value {
  const text = (n: { range?: [number, number, number] | null }): [string] => [src.slice(n.range![0], n.range![1]).trimEnd()];
  const v = (n: unknown): Value => {
    if (n === null || n === undefined) return null;
    if (isMap(n)) return ['m', ...n.items.map((p): [Value, Value] => [v(p.key), v(p.value)])];
    if (isSeq(n)) return ['s', ...n.items.map((p) => v(p))];
    if (isPair(n)) return ['m', [v(n.key), v(n.value)]];   // `[a: b]`
    if (isAlias(n)) return text(n);
    if (isScalar(n)) return text(n)[0] === '' ? null : text(n);
    throw new Error('a node of an unknown kind');
  };
  return v(contents);
}

// The texts whose values differ, each with its reason. One that is equal again must leave the list.
const SCALAR_END = 'WRONG: a comment below a block scalar stands inside its token (docs/CORRECTNESS.md "Known gaps: YAML")';
const EMPTY_DOC = 'the package counts an empty document at a `...`; yaml-test-suite has none there, as we (HWV9, QT73, M7A3)';
const DIFFER: Record<string, string> = {
  '...': EMPTY_DOC, '...\n': EMPTY_DOC, '...\n--- b': EMPTY_DOC, '# comment\n...\n': EMPTY_DOC,
  'Bare\ndocument\n...\n# No document\n...\n|\n%!PS-Adobe-2.0 # Not the first line\n': EMPTY_DOC,
  '|\n \n  \n  literal\n   \n  \n  text\n\n # Comment\n': SCALAR_END,
  '--- |\n \n  \n  literal\n   \n  \n  text\n\n # Comment\n': SCALAR_END,
  '>\n\n folded\n line\n\n next\n line\n   * bullet\n\n   * list\n   * lines\n\n last\n line\n\n# Comment\n': SCALAR_END,
  ' # Strip\n  # Comments:\nstrip: |-\n  # text\n  \n # Clip\n  # comments:\n\nclip: |\n  # text\n \n # Keep\n  # comments:\n\nkeep: |+\n  # text\n\n # Trail\n  # comments.\n': SCALAR_END,
};

const DIR = new URL('./golden/lexer/', import.meta.url);
const texts = new Set<string>(CASES.filter((c) => c.grammar === 'yaml').flatMap((c) => c.accept));
// a regex, not startsWith of a string: test/gate-deps.ts reads a bare prefix as every root file that has it
for (const f of readdirSync(DIR).filter((n) => /^yaml-.*\.json$/.test(n))) for (const [t] of (JSON.parse(readFileSync(new URL(f, DIR), 'utf8')) as { cases: [string, unknown][] }).cases) texts.add(t);

const { parse } = createParser(grammar);
let compared = 0, bad = 0;
const seen = new Set<string>();
for (const t of texts) {
  let tree: CstNode;
  try { tree = parse(t); } catch { continue; }
  const docs = [...parseAllDocuments(t, { logLevel: 'silent' })];
  if (docs.some((d) => d.errors.length > 0)) continue;
  compared++;
  let a: string;
  try { a = JSON.stringify(ours(tree, t)); } catch (e) { a = (e as Error).message; }
  const b = JSON.stringify(docs.map((d) => theirs(d.contents, t)));
  if (a === b) continue;
  if (DIFFER[t] !== undefined) { seen.add(t); continue; }
  bad++;
  if (bad <= 10) console.log(`✗ ${JSON.stringify(t.slice(0, 200))}\n    ours    ${a.slice(0, 300)}\n    package ${b.slice(0, 300)}`);
}
for (const t of Object.keys(DIFFER)) if (!seen.has(t)) { bad++; console.log(`✗ no longer differs, take it off the list: ${JSON.stringify(t)}`); }
const wrong = Object.values(DIFFER).filter((r) => r === SCALAR_END).length;
console.log(`${compared} texts both accept: ${compared - seen.size - bad} of equal value, ${wrong} known wrong, ${seen.size - wrong} where the package is not as yaml-test-suite${bad ? `, ${bad} UNEXPECTED` : ''}`);
if (bad > 0) process.exit(1);
