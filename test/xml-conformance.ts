// xml.ts against expat (test/xml-oracle.ts) and the W3C XML conformance suite: `node test/xml-conformance.ts [--write]`.
//   1. test/xml-cases.ts: each row accepted / rejected as written, by the grammar and by expat (the rows on the characters
//      of names, by the grammar alone).
//   2. The suite's documents for XML 1.0 (Fifth Edition), test/xmlts.sha256's archive unpacked at MONOGRAM_XMLTS
//      (default /tmp/xmlts/xmlconf). A document the suite calls valid or invalid must parse, one it calls not-wf must
//      not. What the grammar accepts all the same is recorded in test/xml-conformance.json by document, under the reason
//      it cannot be decided by productions over the text; a document that enters or leaves the record fails the gate.
//   3. Where both accept, the tree: tags, names, attributes and their values, comments, instructions, CDATA sections and
//      text with their positions are expat's events.
// expat's own verdict differs from the suite's on names that only the Fifth Edition admits (it follows the Fourth).
// Without the archive only 1 and its trees run; CI has it, and fails without.
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import grammar from '../xml.ts';
import { createParser, type CstNode } from '../src/interpreter/interpreter.ts';
import { decodeXml, expat, firstDifference, normalize, treeEvents } from './xml-oracle.ts';
import { XML_NAMES, XML_NOT_NAMES, XML_NOT_WELL_FORMED, XML_WELL_FORMED } from './xml-cases.ts';

const RECORD = join(dirname(fileURLToPath(import.meta.url)), 'xml-conformance.json');
const ROOT = process.env.MONOGRAM_XMLTS ?? '/tmp/xmlts/xmlconf';
const failures: string[] = [];
const parser = createParser(grammar);
const parse = (text: string): CstNode | null => { try { return parser.parse(text); } catch { return null; } };

// Why a not-wf document is accepted, from expat's complaint about it.
const REASON: Record<string, string> = {
  'undefined entity': 'WFC Entity Declared: what the document declares',
  'recursive entity reference': 'WFC No Recursion: an entity\'s replacement text',
  'asynchronous entity': 'WFC of an entity\'s replacement text (a tag opened in one entity and closed in another)',
  'reference to binary entity': 'WFC Parsed Entity: what the document declares',
  'reference to external entity in attribute': 'WFC No External Entity References: what the document declares',
  'XML or text declaration not at start of entity': 'an entity\'s replacement text is not well-formed',
  'not well-formed (invalid token)': 'an entity\'s replacement text is not well-formed',
  'unclosed token': 'an entity\'s replacement text is not well-formed',
  'reference to invalid character number': 'WFC Legal Character: the value of a character number',
  'duplicate attribute': 'WFC Unique Att Spec: two attributes of one name',
  'mismatched tag': 'WFC Element Type Match in another case: the engine compares the names of a container case-folded',
  'syntax error': '[46]–[51] the nesting of an element content model',
};
const EXTERNAL = 'the error is in an external entity, which a file does not hold (expat accepts too)';
const NAMESPACES = 'Namespaces in XML, not XML 1.0 (expat accepts too)';
const NOT_SEEN = 'other (expat accepts too)';

type Doc = { file: string; type: string; entities: string };
function suite(): Doc[] {
  const docs: Doc[] = [];
  const walk = (d: string): string[] => readdirSync(d).sort().flatMap((f) => { const x = join(d, f); return statSync(x).isDirectory() ? walk(x) : [x]; });
  for (const f of walk(ROOT)) {
    if (!f.endsWith('.xml')) continue;
    const s = readFileSync(f, 'latin1');
    for (const m of s.matchAll(/<TEST\s([^>]*)>/g)) {
      const a = Object.fromEntries([...m[1].matchAll(/([\w:]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)].map((x) => [x[1], x[2] ?? x[3]]));
      if (/^(XML1\.1|NS1\.1)/.test(a.RECOMMENDATION ?? '') || a.VERSION === '1.1' || (a.EDITION && !a.EDITION.includes('5'))) continue;
      docs.push({ file: join(dirname(f), a.URI), type: a.TYPE, entities: a.ENTITIES ?? 'none' });
    }
  }
  return docs;
}

let trees = 0;
const treeCheck = (name: string, src: string, tree: CstNode, events: Parameters<typeof normalize>[0]): void => {
  const d = firstDifference(normalize(treeEvents(tree, src), src, false), normalize(events, src, true), src);
  if (d) failures.push(`tree ${name}: ${d}`); else trees++;
};

// ── 1 ──
const rows = [...XML_WELL_FORMED.map((r) => [...r, true] as const), ...XML_NOT_WELL_FORMED.map((r) => [...r, false] as const)];
const said = expat(rows.map((r) => r[0]));
rows.forEach(([text, why, wf], i) => {
  const tree = parse(text), e = said.results[i];
  if (!!tree !== wf) failures.push(`row ${JSON.stringify(text)} (${why}): the grammar ${tree ? 'accepts' : 'rejects'}`);
  if (e.ok !== wf) failures.push(`row ${JSON.stringify(text)} (${why}): expat ${e.ok ? 'accepts' : `rejects (${e.error})`}`);
  if (tree && e.ok) treeCheck(JSON.stringify(text), text, tree, e.events);
});
for (const [list, wf] of [[XML_NAMES, true], [XML_NOT_NAMES, false]] as const) for (const [text, why] of list) if (!!parse(text) !== wf) failures.push(`row ${JSON.stringify(text)} (${why}): the grammar ${wf ? 'rejects' : 'accepts'}`);
console.log(`expat ${said.version}: ${rows.length} rows; ${XML_NAMES.length + XML_NOT_NAMES.length} rows on name characters`);

// ── 2, 3 ──
if (!existsSync(ROOT)) {
  if (process.env.CI) failures.push(`the W3C conformance suite is not at ${ROOT}`);
  else console.log(`(no W3C conformance suite at ${ROOT}: rows only)`);
} else {
  const count: Record<string, number> = {}, accepted: Record<string, string[]> = {};
  const add = (reason: string, file: string) => (accepted[reason] ??= []).push(relative(ROOT, file).replaceAll('\\', '/'));
  let undecodable = 0;
  const docs = suite().flatMap((d) => {
    const text = decodeXml(readFileSync(d.file));
    if (text === null) { if (d.type === 'not-wf') undecodable++; else failures.push(`${d.file}: not decoded`); return []; }
    return [{ ...d, text }];
  });
  const verdicts = expat(docs.map((d) => d.text)).results;
  docs.forEach((d, i) => {
    const tree = parse(d.text), e = verdicts[i], key = `${d.type} ${tree ? 'accepted' : 'rejected'}`;
    count[key] = (count[key] ?? 0) + 1;
    if ((d.type === 'valid' || d.type === 'invalid') && !tree) failures.push(`${relative(ROOT, d.file)}: ${d.type}, rejected`);
    if (d.type === 'not-wf' && tree) add(!e.ok ? REASON[e.error!] ?? `expat: ${e.error}` : d.entities !== 'none' ? EXTERNAL : /namespaces/.test(d.file) ? NAMESPACES : NOT_SEEN, d.file);
    if (tree && e.ok) treeCheck(relative(ROOT, d.file), d.text, tree, e.events);
  });
  const now = JSON.stringify(Object.fromEntries(Object.entries(accepted).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, v.sort()])), null, 1) + '\n';
  if (process.argv.includes('--write')) writeFileSync(RECORD, now);
  else if (!existsSync(RECORD) || readFileSync(RECORD, 'utf8') !== now) {
    const was = new Set(existsSync(RECORD) ? Object.entries(JSON.parse(readFileSync(RECORD, 'utf8')) as Record<string, string[]>).flatMap(([k, v]) => v.map((f) => `${f}: ${k}`)) : []);
    const is = new Set(Object.entries(accepted).flatMap(([k, v]) => v.map((f) => `${f}: ${k}`)));
    for (const x of is) if (!was.has(x)) failures.push(`accepted, not in the record: ${x}`);
    for (const x of was) if (!is.has(x)) failures.push(`in the record, no longer so (run with --write): ${x}`);
  }
  console.log(`W3C suite: ${docs.length} documents (${Object.entries(count).sort().map(([k, v]) => `${k} ${v}`).join(', ')}), ${undecodable} not-wf in their encoding`);
  for (const [k, v] of Object.entries(accepted).sort((a, b) => b[1].length - a[1].length)) console.log(`  accepted, not-wf: ${v.length} ${k}`);
}
console.log(`trees equal to expat's: ${trees}`);
for (const f of failures.slice(0, 40)) console.log(`✗ ${f}`);
if (failures.length) { console.log(`${failures.length} failures`); process.exit(1); }
console.log('xml conformance: ok');
