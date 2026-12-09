// node edit-session.ts <ts.mts> <blocks|allocs> <sessions.tsv> <grammar> <inputs dir>: the edit
// sessions of test/bench-targets/edit-sessions.ts (the lines of <sessions.tsv> whose grammar is
// <grammar>) through the TypeScript target's documents (createDoc / createTotalDoc of a module emitted
// with total parsing), the same edits as test/bench-targets/go-edit.go, which says what `open` and
// `keys` measure. One process per module: per session it prints
//   "<session> <open|keys> <ACCEPT|REJECT> keys=<n> blocks=<n>"   (blocks: V8 block executions, as
//       blocks.ts counts a parse: the counters are reset right before the measured part)
//   "<session> <open|keys> <ACCEPT|REJECT> keys=<n> allocs=<n> bytes=<modeled bytes>"   (allocs: the
//       exact allocations of test/alloc-instrument.ts, armed around the measured part only)
// ACCEPT when the document's last text has a tree and no diagnostic. An `open` of the other kind than its session's
// (ACCEPT for a broken session, REJECT for a strict one) is refused: the process fails (edit-sessions.ts).
import { Session } from 'node:inspector/promises';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { instrument } from '../alloc-instrument.ts';

const [mod, measure, tsv, grammar, dir] = process.argv.slice(2);
if (!mod || !tsv || !grammar || !dir || (measure !== 'blocks' && measure !== 'allocs')) throw new Error('usage: edit-session.ts <ts.mts> <blocks|allocs> <sessions.tsv> <grammar> <inputs dir>');
type Alloc = { on: boolean; counts: Map<string, { n: number; bytes: number }>; site: WeakMap<object, number> };
const st: Alloc = { on: false, counts: new Map(), site: new WeakMap() };
let url = pathToFileURL(realpathSync(mod)).href; // the module's real path: the one coverage reports
if (measure === 'allocs') {
  (globalThis as any).__alloc = st;
  const out = join(resolve(dirname(mod)), basename(mod).replace(/\.mts$/, '') + `.edit-alloc-${process.pid}.mjs`);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, instrument(readFileSync(mod, 'utf8'), basename(mod)).code);
  url = pathToFileURL(out).href;
}
const s = new Session();
if (measure === 'blocks') {
  s.connect();
  await s.post('Profiler.enable');
  await s.post('Profiler.startPreciseCoverage', { callCount: true, detailed: true });
}
const m = await import(url);
type Doc = { edit(edits: { start: number; end: number; text: string }[]): unknown; root(): unknown; errors?(): unknown[] };
const open = (kind: string, text: string): Doc => (kind === 'doc' ? m.createDoc(text) : m.createTotalDoc(text));
const ok = (d: Doc) => d.root() !== null && d.root() !== undefined && (d.errors ? d.errors().length === 0 : true);

const begin = async () => {
  if (measure === 'blocks') await s.post('Profiler.takePreciseCoverage'); // resets the counters
  else { st.counts = new Map(); st.site = new WeakMap(); st.on = true; }
};
const end = async (): Promise<string> => {
  if (measure === 'allocs') {
    st.on = false;
    let n = 0, bytes = 0;
    for (const v of st.counts.values()) { n += v.n; bytes += v.bytes; }
    return `allocs=${n} bytes=${bytes}`;
  }
  const { result } = await s.post('Profiler.takePreciseCoverage');
  const script = result.find((x) => x.url === url);
  if (!script) throw new Error('no coverage for ' + url);
  let total = 0;
  for (const f of script.functions) for (const r of f.ranges) total += r.count;
  return `blocks=${total}`;
};

for (const line of readFileSync(tsv, 'utf8').split('\n')) {
  if (!line) continue;
  const [name, g, input, kind, , at16s, roundsS, openS, typed] = line.split('\t') as string[];
  if (g !== grammar) continue;
  const text = readFileSync(join(dir, input!), 'utf8');
  const at = +at16s!, rounds = +roundsS!;
  // keys: the document opened (not measured), then every keystroke.
  {
    const d = open(kind!, text);
    let n = 0;
    await begin();
    for (let r = 0; r < rounds; r++) {
      for (let i = 0; i < typed!.length; i++) { d.edit([{ start: at + i, end: at + i, text: typed![i]! }]); n++; }
      for (let i = typed!.length - 1; i >= 0; i--) { d.edit([{ start: at + i, end: at + i + 1, text: '' }]); n++; }
    }
    const r = await end();
    console.log(`${name} keys ${ok(d) ? 'ACCEPT' : 'REJECT'} keys=${n} ${r}`);
  }
  // open: a document of the same kind on the session's open state (its first `open` characters typed).
  {
    const state = text.slice(0, at) + typed!.slice(0, +openS!) + text.slice(at);
    await begin();
    const d = open(kind!, state);
    const r = await end();
    if (ok(d) !== (kind === 'doc')) throw new Error(`${name}: the open state is ${ok(d) ? 'accepted' : 'rejected'}, which is not a ${kind === 'doc' ? 'strict' : 'broken'} session's state`);
    console.log(`${name} open ${ok(d) ? 'ACCEPT' : 'REJECT'} keys=0 ${r}`);
  }
}
if (measure === 'blocks') await s.post('Profiler.stopPreciseCoverage');
