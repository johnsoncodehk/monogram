// Gate: a failure the parse remembers (candmemo.algo.ts) is used only where the levels it needs are left.
//
// A remembered failure used with fewer levels left than its run reached hides that the text passes the nesting limit: another
// error, or repairs in place of the limit's `$error`. The edit fuzzer does not see it (a document and a fresh parse are wrong
// alike: 18 runs of it, the limit at 40, with each mistake below planted, were green), and at the real limit such a text is
// rare. So the parser is emitted by a copy of the generator with a limit of 14 levels, handed out 4 at a time, and small
// random nests are parsed in full (parseTotal) with the memo and without it: the strict error and every diagnostic are equal.
//
// The texts are tried on two parsers with a mistake planted (MISTAKES): each must be wrong on at least FOUND of them per
// seed, or the texts no longer reach what the gate is for.
//
//   node test/nesting-memo.ts [--texts=600] [--seeds=1,2,3] [--targets=go,rust]
//
// `--targets`: the Go and the Rust parser on the same texts, each against itself without its memo and against the TypeScript
// parser (the nightly native job, .github/workflows/fuzz-edits.yml: one build of each): every target counts the same levels, so
// it refuses a text at the same token (parser-ir.ts countsFirst; Rust once counted one less at an empty array pattern).
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { cachedGoBuild, cachedRustc } from './build-cache.ts';
import { scratchDir } from './scratch.ts';

const arg = (n: string, or: string): string => process.argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3) ?? or;
const TEXTS = +arg('texts', '600'), SEEDS = arg('seeds', '1,2,3').split(',').map(Number), TARGETS = arg('targets', '').split(',').filter(Boolean);
const FOUND = 4;
for (const t of TARGETS) if (t !== 'go' && t !== 'rust') throw new Error(`nesting-memo: no target ${t}`);

const dir = scratchDir('nesting-memo'), root = join(import.meta.dirname, '..'), gen = join(dir, 'gen');
const swap = (s: string, from: string | RegExp, to: string): string => {
  if (s.split(from).length !== 2) throw new Error(`nesting-memo: ${from} is not where the gate expects it (once)`);
  return s.replace(from, () => to);
};
mkdirSync(gen);
cpSync(join(root, 'src'), join(gen, 'src'), { recursive: true });
// (the grammar and what it imports beside it)
for (const f of readdirSync(root)) if (/^[\w-]+\.ts$/.test(f) || f === 'package.json') cpSync(join(root, f), join(gen, f));
const ir = join(gen, 'src/ir/parser-ir.ts');
writeFileSync(ir, swap(swap(readFileSync(ir, 'utf8'), /export const DEPTH_LIMIT = \d+;/, 'export const DEPTH_LIMIT = 14;'), /export const DEPTH_QUANT = \d+;/, 'export const DEPTH_QUANT = 4;'));
const load = (p: string) => import(pathToFileURL(join(gen, p)).href);
const { emitParser } = await load('src/targets/target.ts'), grammar = (await load('typescript.ts')).default;
const emit = async (file: string, name: string): Promise<string> => emitParser(grammar, (await load(`src/targets/${file}.ts`))[name], { recovery: true });

const src = await emit('target-ts', 'tsTarget');
const MISTAKES: Record<string, string> = {
  'the room counted twice': swap(src, 'function cfmLeft(): number { return _bud + _room; }', 'function cfmLeft(): number { return _bud + 2 * _room; }'),
  'a failure that needs no level': swap(src, 'cfmRPut(r, 6, b);', 'cfmRPut(r, 6, 0);'),
};
const parser = async (name: string, text: string): Promise<(t: string) => string> => {
  const file = join(dir, `${name}.ts`);
  writeFileSync(file, text);
  const m = await import(pathToFileURL(file).href), one = (d: { offset: number; end: number; message: string }): string => `${d.offset},${d.end},${d.message}`;
  return (t) => { const r = m.parseTotal(t, m.cstBuilder); return [r.strict ? one(r.strict) : 'ok', ...r.errors.map(one)].join('|'); };
};
const right = await parser('right', src), wrong = await Promise.all(Object.entries(MISTAKES).map(async ([n, s], i) => ({ n, run: await parser(`wrong${i}`, s) })));
const noMemo = await parser('no-memo', swap(src, 'function cfmHit(k: number): boolean {', 'function cfmHit(k: number): boolean { if (k >= 0) return false;'));

const NEST: [string, string][] = [['(', ')'], ['[', ']'], ['g(', ')'], ['(a, (', '))'], ['(b = (', ')) => 1'], ['`${', '}`'], ['h<A<', '>>(1)'], ['(class { m() { ', ' } });'], ['f(() => { ', ' });'], ['({ a: ', ' })'], ['{ ', ' }'], ['async (', ') => 1']];
const texts: string[] = [], want: string[] = [], ts: string[] = [], bad: string[] = [];
for (const s of SEEDS) {
  let seed = s;
  const rnd = (): number => ((seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) / 2147483648), pick = <T,>(x: T[]): T => x[Math.floor(rnd() * x.length)]!;
  const found = wrong.map(() => 0), from = texts.length;
  for (let i = 0; i < TEXTS; i++) {
    let a = rnd() < 0.5 ? '{ ' : '', b = rnd() < 0.5 ? ' }' : '';
    for (let k = 4 + Math.floor(rnd() * 8); k > 0; k--) { const [o, c] = pick(NEST); a += o; b = c + b; }
    const t = a + pick(['y', 'y', '', 'y q', '(y']) + b, w = noMemo(t), r = right(t);
    texts.push(t); want.push(w); ts.push(r);
    if (r !== w) bad.push(`ts, seed ${s}: ${JSON.stringify(t)}\n    without the memo ${w.slice(0, 200)}\n    with it          ${r.slice(0, 200)}`);
    wrong.forEach((x, j) => { if (x.run(t) !== w) found[j]!++; });
  }
  wrong.forEach((x, j) => { if (found[j]! < FOUND) bad.push(`seed ${s}: ${x.n}: ${found[j]} of ${TEXTS} texts are wrong, at least ${FOUND} expected: the texts no longer reach it`); });
  console.log(`nesting-memo: seed ${s}: ${TEXTS} texts, ${new Set(texts.slice(from)).size} distinct, ${want.slice(from).filter((w) => w.includes('deeper than')).length} past the limit; ${wrong.map((x, j) => `${x.n}: wrong on ${found[j]}`).join('; ')}`);
}

// Every text by both parsers: four lines per text where one of them or the TypeScript parser (the second file) differs, and the number of texts read.
const GO = `package main

import ("fmt"; "os"; "strings"; a "nestmemo/memo"; b "nestmemo/nomemo")

${['a', 'b'].map((p) => `func ${p}Out(t string) string {
	_, _, errs, st := ${p}.ParseTotal(t, &${p}.CstBuilder{}); o := []string{"ok"}
	if st != nil { o[0] = fmt.Sprintf("%d,%d,%s", st.Offset, st.End, st.Message) }
	for _, e := range errs { o = append(o, fmt.Sprintf("%d,%d,%s", e.Offset, e.End, e.Message)) }
	return strings.Join(o, "|")
}
`).join('')}func main() {
	f, _ := os.ReadFile(os.Args[1]); l := strings.Split(string(f), "\\n")
	g, _ := os.ReadFile(os.Args[2]); ts := strings.Split(string(g), "\\n")
	for i, t := range l { if x, y := aOut(t), bOut(t); x != y || x != ts[i] { fmt.Printf("%s\\n    without the memo %s\\n    with it          %s\\n    TypeScript       %s\\n", t, y, x, ts[i]) } }
	fmt.Println(len(l))
}
`;
const RUST = `mod memo;
mod nomemo;
${['memo', 'nomemo'].map((p) => `fn ${p}_out(t: &str) -> String {
    let mut c = ${p}::CstBuilder::default(); let (_, errs, st) = ${p}::parse_total(t, &mut c);
    let mut o = vec![match &st { Some(d) => format!("{},{},{}", d.offset, d.end, d.message), None => "ok".to_string() }];
    for e in &errs { o.push(format!("{},{},{}", e.offset, e.end, e.message)); }
    o.join("|")
}
`).join('')}fn main() {
    let (f, g) = (std::fs::read_to_string(std::env::args().nth(1).unwrap()).unwrap(), std::fs::read_to_string(std::env::args().nth(2).unwrap()).unwrap()); let mut n = 0;
    for (t, ts) in f.split('\\n').zip(g.split('\\n')) { n += 1; let (x, y) = (memo_out(t), nomemo_out(t)); if x != y || x != ts { println!("{t}\\n    without the memo {y}\\n    with it          {x}\\n    TypeScript       {ts}"); } }
    println!("{n}");
}
`;
writeFileSync(join(dir, 'texts'), texts.join('\n'));
writeFileSync(join(dir, 'ts'), ts.join('\n'));
for (const t of TARGETS) {
  const d = join(dir, t), bin = join(d, 'run'), go = t === 'go';
  mkdirSync(d);
  const text = go ? await emit('target-go', 'goTarget') : await emit('target-rust', 'rustTarget');
  const off = go ? swap(text, 'func (p *cursor) cfmHit(k int) bool {', 'func (p *cursor) cfmHit(k int) bool {\n\tif k >= 0 { return false }') : swap(text, 'fn cfm_hit(&mut self, k: isize) -> bool {', 'fn cfm_hit(&mut self, k: isize) -> bool {\n        if k >= 0 { return false; }');
  for (const [n, p] of [['memo', text], ['nomemo', off]] as const) {
    if (go) mkdirSync(join(d, n));
    writeFileSync(join(d, go ? `${n}/p.go` : `${n}.rs`), p);
  }
  if (go) { writeFileSync(join(d, 'go.mod'), 'module nestmemo\n\ngo 1.21\n'); writeFileSync(join(d, 'main.go'), GO); cachedGoBuild(['-o', bin, '.'], { cwd: d }); }
  else { writeFileSync(join(d, 'main.rs'), RUST); cachedRustc(['-O', '--edition', '2021', '-o', bin, 'main.rs'], { cwd: d }); }
  const got = execFileSync(bin, [join(dir, 'texts'), join(dir, 'ts')], { encoding: 'utf8', maxBuffer: 1 << 29 }).trimEnd().split('\n'), read = +got.pop()!;
  if (read !== texts.length) bad.push(`${t}: ${read} of ${texts.length} texts read`);
  if (got.length) bad.push(`${t}: ${got.length / 4} texts, the first: ${got.slice(0, 4).map((l) => l.slice(0, 220)).join('\n  ')}`);
  console.log(`nesting-memo: ${t}: ${read} texts, ${got.length / 4} other than without the memo or in TypeScript`);
}
if (bad.length) { console.error(`✗ nesting-memo: ${bad.length} wrong\n  ${bad.slice(0, 12).join('\n  ')}`); process.exit(1); }
console.log('✓ nesting-memo: a remembered failure is used only where the levels it needs are left');
