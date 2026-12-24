// THE RANDOM RUN (nightly, .github/workflows/fuzz-edits.yml; not a gate). Small random grammars, checks specs and typed shapes, each
// read by a generated parser and by a reading that shares less with it (test/random-parts.ts says which and why). The gates
// start-sets and checks-emit do a few fixed ones on every change; a mistake that needs two rare things beside each other shows
// only in thousands, so each night draws others: case numbers are the date times 10,000, and up.
//
// For the first failures of a part it prints the text and the grammar or spec cut down while the two readings still differ, as
// source that can be pasted into a file, both readings, and the command that does this one case again.
//   node test/random-run.ts [--seed=20261224] [--sets=6000] [--checks=2400] [--shapes=6000] [--calls=2400] [--native=100] [--workers=N]
//       (0: not that part)
//   node test/random-run.ts --part=sets|checks|shapes|calls|native --case=<number>      one case again, cut down and printed
// A reading that does not end is a failure like another: each worker is watched, and one that says nothing for LIMIT is stopped.
// Exits 1 when two readings differ, when a tool throws an error of its own, or when so many cases say nothing that the run does not.
import { availableParallelism } from 'node:os';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { type Input, isRefusal, known, type Loaded, NOT_BUILT, PARTS, where } from './random-parts.ts';

/** A difference: on which text, and what the two readings said. */
type Diff = { input: Input; first: [who: string, said: string]; other: [who: string, said: string] };
type Task = { part: string; data?: any; n?: number; inputs?: Input[] };
type Result = { refused?: string; left?: string; texts: number; accepted: number; unread: number; unbuilt: number; diffs: Diff[] };
const LIMIT = 20_000, LIMIT_CUTTING = 5_000;
const DRAWING = 'drawing or loading the case';

// ── A worker: loads one case after another and reads its texts ──
async function work(): Promise<void> {
  // where it is: [the text's number, the reading's], for the main thread to say what did not end
  const at = new Int32Array(workerData as SharedArrayBuffer);
  const run = async ({ part, n, ...given }: Task): Promise<Result> => {
    at[0] = -1; at[2]!++;
    const { data, inputs } = n === undefined ? given as { data: any; inputs: Input[] } : PARTS[part]!.draw(n), out: Result = { texts: 0, accepted: 0, unread: 0, unbuilt: 0, diffs: [] };
    let loaded: Loaded;
    try { loaded = await PARTS[part]!.load(data); } catch (e) {
      const cure = known(e);
      if (cure !== undefined) return { ...out, left: `not cured yet: ${cure}` };
      if (isRefusal(e)) return { ...out, refused: (e as Error).message.split('\n').slice(0, 2).join(' ') };
      return { ...out, diffs: [{ input: { src: '' }, first: ['expected', 'a parser, or a refusal with a message of our own'], other: [DRAWING, `throws ${where(e)}`] }] };
    }
    const { readings: [first, ...others], accepted, left } = loaded;
    const faults = new Set<string>();
    if (first && others.length) for (const [i, input] of inputs.entries()) {
      at[0] = i; at[1] = 0; at[2]!++;
      const meant = first.read(input);
      out.texts++;
      const unsaid = meant.startsWith('throws') ? known(meant) : undefined;
      if (unsaid !== undefined) { faults.add(unsaid); continue; }
      if (accepted(meant)) out.accepted++;
      for (const [k, o] of others.entries()) {
        at[1] = k + 1; at[2]!++;
        const said = o.read(input);
        if (said === NOT_BUILT) { out.unbuilt++; continue; }
        if (!(o.like ?? Object.is)(said, meant)) {
          const fault = said.startsWith('throws') ? known(said) : undefined;
          if (fault !== undefined) { faults.add(fault); continue; }
          out.diffs.push({ input, first: [first.who, meant], other: [o.who, said] });
          break;
        }
      }
    }
    const why = [...(left === undefined ? [] : [left]), ...[...faults].map((f) => `not cured yet: ${f}`)].join('; ');
    return { ...out, ...(why ? { left: why } : {}) };
  };
  parentPort!.on('message', (t: Task) => void run(t).then((r) => parentPort!.postMessage(r)));
}

// ── The main thread: hands cases to workers and stops one that does not go on ──
class Hand {
  private worker: Worker | null = null;
  private at = new Int32Array(new SharedArrayBuffer(12));
  private done = 0;
  async run(task: Task, limit = PARTS[task.part]!.limit ?? LIMIT): Promise<Result> {
    // (a parser module cannot be unloaded: a worker is replaced before its many fill the memory)
    if (this.done++ % 150 === 149) await this.stop();
    const w = this.worker ??= new Worker(new URL(import.meta.url), { workerData: this.at.buffer, resourceLimits: { maxOldGenerationSizeMb: 1500, stackSizeMb: 8 }, execArgv: ['--disable-warning=ExperimentalWarning'] });
    const r = await new Promise<Result | string>((resolve) => {
      let seen = -1;
      const clock = setInterval(() => { if (this.at[2] === seen) end(`does not end (stopped after ${limit / 1000} s)`); seen = this.at[2]!; }, limit);
      const end = (x: Result | string): void => { clearInterval(clock); w.off('message', end); w.off('error', failed); w.off('exit', gone); resolve(x); };
      const failed = (e: Error): void => end(`ends the process: ${e.message}`), gone = (): void => end('ends the process');
      w.on('message', end); w.on('error', failed); w.on('exit', gone);
      w.postMessage(task);
    });
    if (typeof r !== 'string') return r;
    await this.stop();
    const none: Result = { texts: 0, accepted: 0, unread: 0, unbuilt: 0, diffs: [] }, [text, reading] = this.at;
    const { inputs } = task.n === undefined ? task as { inputs: Input[] } : PARTS[task.part]!.draw(task.n);
    if (text! < 0) return { ...none, diffs: [{ input: { src: '' }, first: ['expected', 'a parser'], other: [DRAWING, r] }] };
    const input = inputs[text!]!;
    // The slow reading itself: some grammars take a time that doubles with each token, and then nothing is said about the others.
    if (reading === 0) return { ...none, unread: 1 };
    return { ...none, diffs: [{ input, first: [PARTS[task.part]!.who[0]!, 'ends'], other: [PARTS[task.part]!.who[reading!]!, r] }] };
  }
  async stop(): Promise<void> { const w = this.worker; this.worker = null; await w?.terminate(); }
}

// ── Cutting a failing case down ──
/** A piece that can stand where another stood: an element of a grammar, a term of a spec. */
const isPiece = (x: any): boolean => x !== null && typeof x === 'object' && (Array.isArray(x) ? typeof x[0] === 'string' : typeof x.t === 'string' || typeof x.k === 'string');
/** The data with one thing less in it, the largest cuts first. */
function* smaller(data: any, fixed: string[]): Generator<any> {
  const spots: { path: string[]; size: number }[] = [];
  const walk = (x: any, path: string[]): void => { if (x === null || typeof x !== 'object') return; for (const [k, v] of Object.entries(x)) { spots.push({ path: [...path, k], size: JSON.stringify(v)?.length ?? 0 }); walk(v, [...path, k]); } };
  walk(data, []);
  const at = (x: any, path: string[]): any => path.reduce((o, k) => o[k], x);
  const pieces = (x: any): any[] => (x === null || typeof x !== 'object' ? [] : Object.values(x).flatMap((v) => [...(isPiece(v) ? [v] : []), ...pieces(v)]));
  for (const { path } of spots.sort((a, b) => b.size - a.size)) {
    const key = path.at(-1)!, up = path.slice(0, -1), old = at(data, path);
    if (!fixed.includes(path.join('.'))) {
      const less = structuredClone(data), from = at(less, up);
      if (Array.isArray(from)) from.splice(+key, 1); else delete from[key];
      yield less;
    }
    if (isPiece(old)) for (const p of pieces(old).slice(0, 8)) { const c = structuredClone(data); at(c, up)[key] = structuredClone(p); yield c; }
  }
}
function* shorter(src: string): Generator<string> {
  const words = src.split(/(\s+)/);
  for (let n = words.length; n >= 1; n = n >> 1) for (let i = 0; i + n <= words.length; i += Math.max(1, n >> 1)) yield [...words.slice(0, i), ...words.slice(i + n)].join('');
}
/** What a difference is of: the reading and, when it throws, the error. A case is not cut down into another mistake. */
const kind = ({ first, other }: Diff): string => [first, other].map(([who, said]) => `${who} ${said.startsWith('throws') ? said.slice(0, 70) : ''}`).join();
/** The case and its text while the same reading still differs from the first; for a minute at most, five where a try is a build. */
async function cut(hand: Hand, part: string, data: any, diff: Diff): Promise<{ data: any; diff: Diff }> {
  const until = Date.now() + (PARTS[part]!.limit === undefined ? 60_000 : 300_000);
  const still = async (d: any, input: Input): Promise<Diff | undefined> => {
    const got = (await hand.run({ part, data: d, inputs: [input] }, PARTS[part]!.limit ?? LIMIT_CUTTING)).diffs[0];
    return got && kind(got) === kind(diff) ? got : undefined;
  };
  for (let going = true; going && Date.now() < until;) {
    going = false;
    for (let found = true; found && Date.now() < until;) {
      found = false;
      for (const src of shorter(diff.input.src)) if (src.length < diff.input.src.length && Date.now() < until) { const d = await still(data, { ...diff.input, src }); if (d) { diff = d; found = going = true; break; } }
    }
    for (const less of smaller(data, PARTS[part]!.fixed)) { if (Date.now() > until) break; const d = await still(less, diff.input); if (d) { data = less; diff = d; going = true; break; } }
  }
  return { data, diff };
}

/** Two readings, from a little before the first place they differ when they are long. */
function sideBySide({ first, other }: Diff): string {
  const [a, b] = [first[1], other[1]], w = Math.max(first[0].length, other[0].length) + 2;
  let i = 0; while (i < a.length && a[i] === b[i]) i++;
  const from = a.length < 400 && b.length < 400 ? 0 : Math.max(0, i - 80), part = (s: string): string => `${from ? '…' : ''}${s.slice(from, from + 400)}${s.length > from + 400 ? '…' : ''}`;
  return `  ${`${first[0]}:`.padEnd(w)}${part(a)}\n  ${`${other[0]}:`.padEnd(w)}${part(b)}`;
}
/** A refusal without the names in it, to count the ones that say the same. */
const plain = (s: string): string => s.replace(/(does not fit grammar).*/, '$1').replace(/'[^']*'|"[^"]*"|`[^`]*`|\{[^}]*\}|\d+/g, '…').slice(0, 130);
const WHAT: Record<string, string> = { sets: 'random grammar', calls: 'random grammar', native: 'random grammar', checks: 'random checks spec', shapes: 'random typed shape' };
async function report(hand: Hand, part: string, n: number, diff: Diff): Promise<string> {
  const small = await cut(hand, part, PARTS[part]!.draw(n).data, diff), { input } = small.diff;
  return `\n✗ ${WHAT[part]} ${n}: ${small.diff.first[0]} and ${small.diff.other[0]} disagree\n  text:    ${JSON.stringify(input.src)}${input.entry ? `, read as ${input.entry}` : ''}${input.context ? `\n  context: ${JSON.stringify(input.context)}` : ''}\n${sideBySide(small.diff)}\n`
    + `  ${part === 'sets' || part === 'calls' || part === 'native' ? 'the grammar' : part === 'checks' ? 'the spec' : 'the grammar and the shape'}, cut down (as a file at the top of the repository):\n${PARTS[part]!.source(small.data).replace(/^(?=.)/gm, '    ')}`
    + `  again: node test/random-run.ts --part=${part} --case=${n}`;
}

async function main(): Promise<void> {
  const arg = (name: string): string | undefined => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  const num = (name: string, or: number): number => { const v = arg(name) ?? String(or); if (!/^\d+$/.test(v)) throw new Error(`--${name}: not a number: ${v}`); return +v; };
  const one = arg('part');
  if (one !== undefined) {
    if (!PARTS[one]) throw new Error(`--part: one of ${Object.keys(PARTS).join(', ')}`);
    const hand = new Hand(), n = num('case', 1), r = await hand.run({ part: one, n }), diff = r.diffs.sort((a, b) => a.input.src.length - b.input.src.length)[0];
    console.log(diff ? await report(hand, one, n, diff) : `✓ ${WHAT[one]} ${n}: ${r.refused ? `refused: ${r.refused}` : `${r.texts} texts read alike${r.left ? ` (left out: ${r.left})` : ''}`}`);
    await hand.stop();
    process.exit(diff ? 1 : 0);
  }
  const seed = num('seed', +new Date().toISOString().slice(0, 10).replaceAll('-', '')), workers = num('workers', availableParallelism());
  let failed = false;
  for (const [part, or] of [['sets', 6000], ['checks', 2400], ['shapes', 6000], ['calls', 2400], ['native', 100]] as const) {
    const count = num(part, or);
    if (count === 0) continue;
    const hands = Array.from({ length: workers }, () => new Hand()), t0 = Date.now(), why = new Map<string, number>();
    const sum = { cases: 0, texts: 0, accepted: 0, unread: 0, unbuilt: 0 }, bad: { n: number; diff: Diff }[] = [], note = (s: string, times = 1): void => { why.set(s, (why.get(s) ?? 0) + times); };
    let next = seed * 10_000;
    const end = next + count;
    await Promise.all(hands.map(async (hand) => {
      while (next < end) {
        const n = next++, r = await hand.run({ part, n });
        if (r.refused !== undefined) { note(`refused: ${plain(r.refused)}`); continue; }
        if (r.left !== undefined) note(`left out: ${plain(r.left)}`);
        if (r.texts) sum.cases++;
        sum.texts += r.texts; sum.accepted += r.accepted; sum.unread += r.unread; sum.unbuilt += r.unbuilt;
        const { excused = [] } = PARTS[part]!, ways = (d: Diff): number => excused.filter((x) => x.said.test(d.other[1])).length;
        // (the difference that no fault known excuses first, then the one that the most shares count)
        const first = (d: Diff): number => (ways(d) === 0 ? Infinity : ways(d));
        if (r.diffs.length) bad.push({ n, diff: r.diffs.sort((a, b) => (first(a) === first(b) ? a.input.src.length - b.input.src.length : first(b) - first(a)))[0]! });
      }
    }));
    bad.sort((a, b) => a.diff.input.src.length - b.diff.input.src.length);
    // (the faults known and not cured yet, by their shares: Part.excused)
    const excused = (PARTS[part]!.excused ?? []).map((x) => ({ ...x, most: Math.ceil(sum.cases * x.atMost), are: bad.filter((b) => x.said.test(b.diff.other[1])) }));
    const past = excused.filter((x) => x.are.length > x.most), fails = bad.filter((b) => past.some((x) => x.are.includes(b)) || !excused.some((x) => x.are.includes(b))), wrong = fails.length > 0;
    for (const { said, most, are } of excused) if (are.length) note(`differ as known, ${said} (at most ${most}): ${are.map((b) => b.n).join(' ')}`, are.length);
    for (const { n, diff } of fails.slice(0, 3)) console.log(await report(hands[0]!, part, n, diff));
    if (fails.length > 3) console.log(`\n  and ${fails.length - 3} more: ${fails.slice(3, 40).map((b) => b.n).join(' ')}`);
    await Promise.all(hands.map((h) => h.stop()));
    // (a run that reads next to nothing says nothing: the generators or an engine have changed under it)
    const weak = count >= 100 && (sum.cases * 10 < count || sum.accepted * 10 < sum.texts || sum.unread * 50 > count);
    if (wrong || weak) failed = true;
    console.log(`${wrong || weak ? '✗' : '✓'} ${part}: cases ${seed}0000 to ${end - 1}: ${sum.cases} read, ${sum.texts} texts, ${sum.accepted} accepted; ${bad.length} cases differ${sum.unread ? `; ${sum.unread} whose first reading did not end in ${LIMIT / 1000} s` : ''}${sum.unbuilt ? `; ${sum.unbuilt} texts the generator says it does not build` : ''}${weak ? '; TOO LITTLE READ to say anything' : ''}; ${((Date.now() - t0) / 1000).toFixed(0)} s`);
    for (const [k, v] of [...why].sort((a, b) => b[1] - a[1]).slice(0, 16)) console.log(`    ${v} ${k}`);
  }
  process.exit(failed ? 1 : 0);
}
if (isMainThread) await main(); else await work();
