// Gate: the portable targets compose '>'-led operators from single '>' tokens.
//
// The TypeScript lexer scans every '>' alone, so `>>` closing nested type arguments is two tokens;
// at an operator site the parser composes `>>`, `>>>`, `>=`, `>>=` from adjacent tokens. In Go and
// Rust, a fresh parse, an incremental Doc (CST fast path, with and without validation) and a Doc on
// a consumer builder with Shift (which keeps no parse stream of its own) must all produce the
// tsTarget CST, after every edit around composed operators, and the edits must still reuse the old
// tree. The tsTarget CST those are compared with is itself checked first: span-only nodes and
// leaves, every leaf one token or a composed '>' operator, TS Docs ≡ a fresh parse (formerly
// emit-ts-cst).
//
//   node test/parser-ir-split.ts
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { emitParser } from '../src/targets/target.ts';
import { tsTarget } from '../src/targets/target-ts.ts';
import { goTarget } from '../src/targets/target-go.ts';
import { rustTarget } from '../src/targets/target-rust.ts';
import { asGoMain } from './go-main.ts';
import { scratchDir } from './scratch.ts';
import { cachedGoBuild, cachedRustc, RUSTC_LINTS } from './build-cache.ts';

let ok = 0, fail = 0;
const check = (label: string, cond: boolean, detail = '') => {
  if (cond) ok++;
  else { fail++; console.log(`  ✗ ${label}${detail ? ' — ' + detail : ''}`); }
};

type Edit = { start: number; end: number; text: string };
const grammar = (await import('../typescript.ts')).default;
const dir = scratchDir('portable-split');
writeFileSync(join(dir, 'parser.ts'), emitParser(grammar, tsTarget));
const ts = (await import(join(dir, 'parser.ts'))) as { parse(s: string): unknown };
const ref = (s: string) => { try { return JSON.stringify(ts.parse(s)); } catch { return ''; } };

const SPLIT = 'let x: Array<Array<number>> = y; foo(bar);\nlet z: Map<string, Set<number>>= q;\nconst w = 1;\n';
const SAMPLES = [
  SPLIT,
  'let a = b >> c; let d: A<B<C<D>>> = e >>> f;\n',
  'let m: Map<K, Array<V>>= n; m >>= 2; m >>>= 1;\n',
  'function f<T>(x: Array<T>): T { return x[0]; }\n',
  'type T = Promise<Array<Record<string, number>>>;\n',
];
type Session = { name: string; init: string; edits: Edit[]; texts: string[]; reuse: boolean };
const session = (name: string, init: string, reuse: boolean): Session & { push(e: Edit): void; text(): string } => {
  const ses = { name, init, edits: [] as Edit[], texts: [] as string[], reuse, push(e: Edit) {
    const t = ses.text();
    ses.edits.push(e); ses.texts.push(t.slice(0, e.start) + e.text + t.slice(e.end));
  }, text: () => ses.texts.at(-1) ?? init };
  return ses;
};
// Edits at statement boundaries and on the '>' tokens themselves; every text parses, so every
// edit can reuse.
const curated = session('curated edits', SPLIT, true);
for (let i = 0; i < 18; i++) {
  const semis = [...curated.text().matchAll(/;/g)].map((x) => x.index!);
  const p = semis[(i * 7) % semis.length]! + 1;
  curated.push({ start: p, end: p, text: i % 3 === 0 ? ' let k: A<B<C>> = 1;' : i % 3 === 1 ? '\n' : ' ' });
}
{
  const gt = curated.text().indexOf('>>');
  curated.push({ start: gt, end: gt + 2, text: '> >' });
  curated.push({ start: gt, end: gt + 3, text: '>>' });
  const num = curated.text().lastIndexOf('Set<number') + 4;
  curated.push({ start: num, end: num + 6, text: 'Array<number>' });
  curated.push({ start: num, end: num + 13, text: 'number' });
}
// Seeded random edits: whole statements inserted and deleted at statement boundaries, split
// tokens closing type arguments toggled between `>>` and `> >`, and spaces, mostly between
// statements, else inside a token (a word or a '>' operator), which may stop the text parsing for a
// while. A text that stops parsing
// gets up to three more edits and is then taken back, one undo (the inverse edit, newest first) per
// edit, until it parses again: most texts parse for any seed.
const STMTS = ['let a: A<B<C>> = 1;', 'let b = c >> d;', 'type T = X<Y<Z<W>>>;', 'let m: M<K, V<W>>= n;', 'x >>>= 2;', 'f<T>(y);', 'let q: Array<Array<number>> = [];', 'const w = 1;'];
let seed = 7;
const rnd = (n: number) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return Math.floor(seed / 4294967296 * n); };
const random = session('random edits', Array.from({ length: 24 }, (_, i) => STMTS[i % STMTS.length]).join('\n') + '\n', false);
const randomEdit = (t: string): Edit => {
  const bounds = [0, ...[...t.matchAll(/[;\n]/g)].map((x) => x.index! + 1)];
  const op = rnd(4);
  if (op === 0) { const at = bounds[rnd(bounds.length)]!; return { start: at, end: at, text: STMTS[rnd(STMTS.length)]! + (rnd(2) ? '\n' : ' ') }; }
  if (op === 1 && bounds.length > 2) { const k = rnd(bounds.length - 1); return { start: bounds[k]!, end: bounds[k + 1]!, text: '' }; }
  const gts = [...t.matchAll(/(?<=\w)(>>|> >)/g)];
  if (op === 2 && gts.length) { const g = gts[rnd(gts.length)]!; return { start: g.index!, end: g.index! + g[0].length, text: g[0] === '>>' ? '> >' : '>>' }; }
  const inside = [...t.matchAll(/(?<=\w)(?=\w)|(?<=>)(?=[>=])/g)];
  const at = rnd(4) || !inside.length ? bounds[rnd(bounds.length)]! : inside[rnd(inside.length)]!.index!;
  return { start: at, end: at, text: ' ' };
};
// The inverses of the edits since the text last parsed, and the edits left before they are undone.
const undo: Edit[] = [];
let left = 0;
for (let i = 0; i < 200; i++) {
  const t = random.text();
  const back = undo.length > 0 && left === 0;
  const e = back ? undo.pop()! : randomEdit(t);
  random.push(e);
  if (ref(random.text()) !== '') undo.length = 0;
  else if (!back) {
    left = undo.length ? left - 1 : rnd(4);
    undo.push({ start: e.start, end: e.start + e.text.length, text: t.slice(e.start, e.end) });
  }
}
const SESSIONS = [curated, random];

// ── The tsTarget CST contract (formerly emit-ts-cst) ──
// The CST is source spans: nodes { rule, children, offset, end }, leaves { tokenType, offset, end }.
// Token indices are not part of the CST — no node or leaf, from parse(), parseWith(cstBuilder) or a
// createDoc() session, carries one. The lexer scans every '>' alone; an operator leaf at a '>' spans
// the adjacent tokens composing a '>'-led operator (`>>`, `>>>=`, ...), every other leaf is exactly
// one tokenize() token. TS incremental sessions — the CST fast path and a consumer builder — equal a
// fresh parse after every edit around composed '>' operators (the curated session's first 20 edits).
{
  type Cst = { rule: string; children: Cst[]; offset: number; end: number } | { tokenType: string; offset: number; end: number };
  type Tok = { kind: string; text: string; off: number; end: number };
  type Doc<H> = { root(): H | null; edit(e: Edit[]): H | null };
  type B = { leaf(tt: string, kid: number, lid: number, off: number, end: number): unknown; node(rule: string, kids: unknown[], off: number, end: number): unknown; shift?(h: unknown, bd: number, td: number): unknown };
  const m = ts as unknown as {
    tokenize(s: string): Tok[]; parse(s: string): Cst | null; parseWith<H>(s: string, b: B): H | null;
    cstBuilder: B; createDoc<H = Cst>(s: string, opts?: { builder?: B; validate?: boolean }): Doc<H>;
  };
  const NODE_KEYS = JSON.stringify(['rule', 'children', 'offset', 'end']);
  const LEAF_KEYS = JSON.stringify(['tokenType', 'offset', 'end']);
  const shapeErrors = (c: Cst | null): number => {
    if (c === null) return 1;
    if ('children' in c) return (JSON.stringify(Object.keys(c)) === NODE_KEYS ? 0 : 1) + c.children.reduce((a, k) => a + shapeErrors(k), 0);
    return JSON.stringify(Object.keys(c)) === LEAF_KEYS ? 0 : 1;
  };
  const leavesOf = (c: Cst, out: { offset: number; end: number }[] = []) => {
    if ('children' in c) c.children.forEach((k) => leavesOf(k, out)); else out.push(c);
    return out;
  };
  for (const s of [SPLIT, 'let a = b >> c; let d: A<B<C<D>>> = e >>> f;\n', 'function f<T>(x: Array<T>): T { return x[0]; }\n']) {
    const tag = JSON.stringify(s.slice(0, 30));
    const cst = m.parse(s);
    check(`ts: parse() CST has only span fields for ${tag}`, shapeErrors(cst) === 0);
    check(`ts: parseWith(cstBuilder) CST has only span fields for ${tag}`, shapeErrors(m.parseWith<Cst>(s, m.cstBuilder)) === 0);
    check(`ts: createDoc().root() has only span fields for ${tag}`, shapeErrors(m.createDoc(s).root()) === 0);
    const toks = m.tokenize(s);
    check(`ts: tokenize() never composes '>' for ${tag}`, toks.every((t) => t.text[0] !== '>' || t.text === '>'));
    const runOk = (l: Cst & { tokenType: string }) => {
      const i = toks.findIndex((t) => t.off === l.offset), j = toks.findIndex((t) => t.end === l.end);
      if (i < 0 || j < i) return false;
      if (i === j) return true;
      return l.tokenType === '$operator' && toks[i]!.text === '>' && toks.slice(i + 1, j + 1).every((t, k) => t.off === toks[i + k]!.end && t.text.length === 1);
    };
    const bad = leavesOf(cst!).filter((l) => !runOk(l as Cst & { tokenType: string }));
    check(`ts: every leaf is one tokenize() token or a composed '>' operator for ${tag}`, bad.length === 0, JSON.stringify(bad.slice(0, 3)));
    const composed = leavesOf(cst!).filter((l) => l.end - l.offset > 1 && s[l.offset] === '>').map((l) => s.slice(l.offset, l.end));
    check(`ts: composed operator leaves for ${tag}`, JSON.stringify(composed) === JSON.stringify([...s.matchAll(/ (>>>?=?|>=) /g)].map((x) => x[1])), JSON.stringify(composed));
  }
  // The curated session's first 20 edits: 18 at statement boundaries, then `>>` → `> >` → `>>`.
  const edits = curated.edits.slice(0, 20);
  const mirror: B = {
    leaf: (tt, _k, _l, off, end) => ({ tt, off, end }),
    node: (r, c, off, end) => ({ r, c, off, end }),
    shift: (h, bd) => { const go = (x: any) => { x.off += bd; x.end += bd; if (x.c) x.c.forEach(go); }; go(h); return h; },
  };
  for (const [label, mk, fresh] of [
    ['createDoc (CST fast path)', () => m.createDoc(SPLIT), (s: string) => m.parse(s)],
    ['createDoc (CST, validate)', () => m.createDoc(SPLIT, { validate: true }), (s: string) => m.parse(s)],
    ['createDoc (consumer builder)', () => m.createDoc(SPLIT, { builder: mirror }), (s: string) => m.parseWith(s, mirror)],
  ] as [string, () => Doc<unknown>, (s: string) => unknown][]) {
    const d = mk();
    let text = SPLIT, bad = 0, first = '';
    for (const e of edits) {
      text = text.slice(0, e.start) + e.text + text.slice(e.end);
      let got = '';
      try { d.edit([e]); got = JSON.stringify(d.root()); } catch (err) { got = 'threw ' + (err as Error).message; }
      if (got !== JSON.stringify(fresh(text))) { bad++; if (!first) first = JSON.stringify(text); }
    }
    check(`ts ${label} ≡ fresh parse after every edit around '>' composites`, bad === 0, `${bad}/${edits.length} steps differ, first on ${first}`);
  }
}

// Dense '>' text: the work of a fresh parse grows with the text, not faster. Composing '>'-led
// operators from single '>' tokens replaced a token SPLICE (d1fd6c9): the parser split a '>>' the
// lexer had scanned and inserted the remainder into its token array, a pass over the stream per
// split, so dense type-argument closes made the parse quadratic. The checks count that work, not
// time (a wall-clock ratio on a shared runner is noise by construction):
//   • the parse reads the lexer's token stream unchanged: every leaf a parse builds is the lexer's
//     token at its index (Go, Rust: the Builder's tokIdx; TS: the leaf's span), and in TS, whose
//     token array the gate can wrap, no write reaches the array during the parse;
//   • the work per token does not grow from N to 4N lines: TS token-array reads, Go / Rust
//     builder nodes and leaves (losing attempts included), per lexer token, at most DENSE_GROWTH×.
const DENSE_LINE = 'let v: A<B<C>> = f<D<E>>(x);\n';
const DENSE_N = 2000, DENSE_GROWTH = 1.25;
type DenseWork = { toks: number; bad: number; writes?: number; work: Record<string, number> };
const denseCheck = (lang: string, [small, big]: DenseWork[]) => {
  for (const [n, w] of [[DENSE_N, small!], [4 * DENSE_N, big!]] as const) {
    check(`${lang}: every leaf of the dense text (${n} lines) is the lexer's token at its index`, w.toks > 0 && w.bad === 0, `${w.bad} leaves are not (${w.toks} lexer tokens)`);
    if (w.writes !== undefined) check(`${lang}: the parse writes nothing to the token array (${n} lines)`, w.writes === 0, `${w.writes} writes`);
  }
  for (const k of Object.keys(small!.work)) {
    const a = small!.work[k]! / small!.toks, b = big!.work[k]! / big!.toks;
    console.log(`  ${lang} dense '>' text: ${k} per token ${a.toFixed(3)} at ${DENSE_N} lines, ${b.toFixed(3)} at ${4 * DENSE_N}`);
    check(`${lang}: ${k} per token does not grow in dense '>' text (4× the lines)`, a > 0 && b <= DENSE_GROWTH * a, `${a.toFixed(3)} → ${b.toFixed(3)} per token`);
  }
};
{
  // parseTokens is the engine's entry over a token array (parse = parseTokens(lex(src))); the
  // probe hands it the lexer's array behind a proxy that counts element reads and every write.
  const probe = `
export function __denseWork(src: string) {
  _src = src;
  const all = lex(src);
  let reads = 0, writes = 0;
  const idx = (k: string | symbol) => typeof k === 'string' && /^\\d+$/.test(k);
  // (the ints of the list: three element reads are a token read whole)
  const counted = { ...all, a: new Proxy(all.a, {
    get(t, k) { if (idx(k)) reads++; const v = Reflect.get(t, k, t); return typeof v === 'function' ? v.bind(t) : v; },
    set(t, k, v) { writes++; return Reflect.set(t, k, v, t); },
    defineProperty(t, k, d) { writes++; return Reflect.defineProperty(t, k, d); },
    deleteProperty(t, k) { writes++; return Reflect.deleteProperty(t, k); },
  }) };
  const spans = new Set(toks_out(all, src).map((t) => t.off + ':' + t.end));
  const lexed = all.n;
  const root = parseTokens(counted);
  let bad = 0;
  const walk = (n: Cst): void => { if ('children' in n) n.children.forEach(walk); else if (!spans.has(n.offset + ':' + n.end)) bad++; };
  if (root !== null) walk(root);
  return root === null ? null : { toks: lexed, bad, writes, work: { 'token-array reads': reads } };
}
`;
  const lib = emitParser(grammar, tsTarget);
  if (!lib.includes('\nfunction parseTokens(tokens: Toks): Cst | null {')) throw new Error('dense probe: parseTokens not found in the TS target');
  // A module whose rules never read the source text has no _src (src/targets/js-unreferenced.ts).
  writeFileSync(join(dir, 'dense.ts'), lib + (lib.includes('\nlet _src') ? probe : probe.replace('  _src = src;\n', '')));
  const m = (await import(join(dir, 'dense.ts'))) as { __denseWork(s: string): DenseWork | null };
  const work = [DENSE_N, 4 * DENSE_N].map((n) => m.__denseWork(DENSE_LINE.repeat(n)));
  check('ts: tsTarget accepts the dense text', work.every((w) => w !== null));
  if (work.every((w) => w !== null)) denseCheck('ts', work as DenseWork[]);
}

const HARNESS = `package main

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"strings"
)

type lf struct{ tt uint16; off, end uint32 }

// spanB is a consumer builder (not *CstBuilder, so a Doc on it runs the parserW path) whose
// leaves keep their source spans.
type spanB struct {
	N []SlimNode
	K []int32
	L []lf
}

func (b *spanB) Leaf(scratch *[]int32, ttId uint16, tokIdx, off, end uint32) bool {
	b.L = append(b.L, lf{ttId, off, end})
	*scratch = append(*scratch, ^int32(len(b.L)-1))
	return true
}
func (b *spanB) SpanOf(h int32, _ []Tok) (uint32, uint32) {
	if h < 0 { l := b.L[^h]; return l.off, l.end }
	return b.N[h].Offset, b.N[h].End
}
func (b *spanB) HeadSpan(h int32, toks []Tok) (uint32, uint32) {
	for h >= 0 && b.N[h].KidCount > 0 { h = b.K[b.N[h].KidStart] }
	return b.SpanOf(h, toks)
}
func (b *spanB) Node(scratch *[]int32, sb int, ruleId uint16, off, end, tokStart, tokEnd uint32) {
	ks := len(b.K)
	b.K = append(b.K, (*scratch)[sb:]...)
	n := len(*scratch) - sb
	*scratch = (*scratch)[:sb]
	b.N = append(b.N, SlimNode{Node: Node{RuleId: ruleId, KidStart: uint32(ks), KidCount: uint32(n), TokStart: tokStart, TokEnd: tokEnd}, Offset: off, End: end})
	*scratch = append(*scratch, int32(len(b.N)-1))
}
func (b *spanB) Finish(scratch *[]int32, sb int, ruleId uint16, fallbackOff, tokStart, tokEnd uint32, toks []Tok) (int32, uint32, bool) {
	off, end := fallbackOff, fallbackOff
	if len(*scratch) > sb {
		off, _ = b.SpanOf((*scratch)[sb], toks)
		_, end = b.SpanOf((*scratch)[len(*scratch)-1], toks)
	}
	b.Node(scratch, sb, ruleId, off, end, tokStart, tokEnd)
	h := (*scratch)[len(*scratch)-1]
	*scratch = (*scratch)[:len(*scratch)-1]
	return h, off, true
}
func (b *spanB) Checkpoint() (int, int) { return len(b.N), len(b.K) }
func (b *spanB) Restore(nb, kb int)     { b.N = b.N[:nb]; b.K = b.K[:kb] }
func (b *spanB) Shift(h int32, bd, td int) int32 {
	if h < 0 { b.L[^h].off += uint32(bd); b.L[^h].end += uint32(bd); return h }
	nd := &b.N[h]
	nd.Offset += uint32(bd); nd.End += uint32(bd)
	for i := uint32(0); i < nd.KidCount; i++ { b.Shift(b.K[nd.KidStart+i], bd, td) }
	return h
}
func (b *spanB) json(h int32, sb *strings.Builder) {
	if h < 0 {
		l := b.L[^h]
		fmt.Fprintf(sb, "{\\"tokenType\\":%q,\\"offset\\":%d,\\"end\\":%d}", TT_NAMES[l.tt], l.off, l.end)
		return
	}
	nd := &b.N[h]
	fmt.Fprintf(sb, "{\\"rule\\":%q,\\"children\\":[", RULE_NAMES[nd.RuleId])
	for i := uint32(0); i < nd.KidCount; i++ {
		if i > 0 { sb.WriteByte(',') }
		b.json(b.K[nd.KidStart+i], sb)
	}
	fmt.Fprintf(sb, "],\\"offset\\":%d,\\"end\\":%d}", nd.Offset, nd.End)
}
func spanJSON(b *spanB, root int32) string {
	if root < 0 { return "" }
	var sb strings.Builder
	b.json(root, &sb)
	return sb.String()
}

type step struct {
	Native, Validated, Span, Fresh string
	NativeReused, SpanReused int
	TreeEq                   bool
}

// denseB counts what a parse builds (losing attempts included) and checks every leaf against the
// lexer's token at its index. Not *CstBuilder, so ParseWith drives it through the interface.
type denseB struct {
	*CstBuilder
	lexed              []Token
	leaves, nodes, bad int
}

func (b *denseB) Leaf(scratch *[]int32, ttId uint16, tokIdx, off, end uint32) bool {
	b.leaves++
	if int(tokIdx) >= len(b.lexed) || b.lexed[tokIdx].Off != int(off) || b.lexed[tokIdx].End != int(end) { b.bad++ }
	return b.CstBuilder.Leaf(scratch, ttId, tokIdx, off, end)
}
func (b *denseB) Finish(scratch *[]int32, sb int, ruleId uint16, fallbackOff, tokStart, tokEnd uint32, toks []Tok) (int32, uint32, bool) {
	b.nodes++
	return b.CstBuilder.Finish(scratch, sb, ruleId, fallbackOff, tokStart, tokEnd, toks)
}

type denseWork struct {
	Toks int            \`json:"toks"\`
	Bad  int            \`json:"bad"\`
	Work map[string]int \`json:"work"\`
}

func main() {
	raw, _ := io.ReadAll(os.Stdin)
	var in struct {
		Samples  []string
		Dense    string
		DenseN   int
		Sessions []struct {
			Init  string
			Edits []Edit
		}
	}
	if json.Unmarshal(raw, &in) != nil { os.Exit(2) }
	var out struct {
		Doc, ParseWith, Span []string
		Sessions             [][]step
		Dense                []denseWork
	}
	for _, n := range []int{in.DenseN, 4 * in.DenseN} {
		src := strings.Repeat(in.Dense, n)
		lexed, err := Tokenize(src)
		if err != nil { os.Exit(3) }
		b := &denseB{CstBuilder: &CstBuilder{}, lexed: lexed}
		if _, err := ParseWith(src, b); err != nil { os.Exit(3) }
		out.Dense = append(out.Dense, denseWork{Toks: len(lexed), Bad: b.bad, Work: map[string]int{"builder nodes": b.nodes, "builder leaves": b.leaves}})
	}
	for _, s := range in.Samples {
		out.Doc = append(out.Doc, NewDoc(s).CstJSON())
		cb := &CstBuilder{}
		pw := ""
		if h, err := ParseWith(s, cb); err == nil { pw = CstJSONWith(cb, h) }
		out.ParseWith = append(out.ParseWith, pw)
		sb := &spanB{}
		sp := ""
		if h, err := ParseWith(s, sb); err == nil { sp = spanJSON(sb, h) }
		out.Span = append(out.Span, sp)
	}
	for _, ses := range in.Sessions {
		native, validated := NewDoc(ses.Init), NewDoc(ses.Init)
		validated.SetValidate(true)
		sb := &spanB{}
		span := NewDocWith(ses.Init, sb)
		var steps []step
		for _, e := range ses.Edits {
			native.Edit([]Edit{e})
			validated.Edit([]Edit{e})
			span.Edit([]Edit{e})
			st := step{Native: native.CstJSON(), Validated: validated.CstJSON(), Span: spanJSON(sb, span.Root()), Fresh: NewDoc(native.Text()).CstJSON()}
			if a := native.Align(); a != nil { st.NativeReused = a.Reused }
			if a := span.Align(); a != nil { st.SpanReused = a.Reused }
			if a := validated.Align(); a != nil && a.TreeEq != nil { st.TreeEq = *a.TreeEq }
			steps = append(steps, st)
		}
		out.Sessions = append(out.Sessions, steps)
	}
	b, _ := json.Marshal(out)
	os.Stdout.Write(b)
}
`;

type Step = { Native: string; Validated: string; Span?: string; Fresh: string; NativeReused: number; SpanReused?: number; TreeEq: boolean };
type Out = { Doc: string[]; ParseWith: string[]; Span?: string[]; Sessions: Step[][]; Dense: DenseWork[] };
const verify = (lang: string, out: Out, names: { doc: string; parseWith: string }) => {
  SAMPLES.forEach((s, i) => {
    const tag = JSON.stringify(s.slice(0, 34));
    const want = ref(s);
    check(`${lang}: tsTarget accepts ${tag}`, want !== '');
    check(`${lang}: ${names.doc} ≡ tsTarget for ${tag}`, out.Doc[i] === want, out.Doc[i] ? 'CST differs' : 'rejected');
    check(`${lang}: ${names.parseWith} ≡ tsTarget for ${tag}`, out.ParseWith[i] === want, out.ParseWith[i] ? 'CST differs' : 'rejected');
    if (out.Span) check(`${lang}: ParseWith(consumer builder) ≡ tsTarget for ${tag}`, out.Span[i] === want, out.Span[i] ? 'CST differs' : 'rejected');
  });
  check(`${lang} curated: every edited text parses (tsTarget)`, curated.texts.every((t) => ref(t) !== ''));
  SESSIONS.forEach((ses, si) => {
    const steps = out.Sessions[si]!;
    // The curated texts are compared with tsTarget too; random texts only with a fresh Doc.
    if (ses.reuse) {
      const bad = steps.filter((s, i) => s.Fresh !== ref(ses.texts[i]!)).length;
      check(`${lang} ${ses.name}: a fresh Doc ≡ tsTarget on every text`, bad === 0, `${bad}/${steps.length} differ`);
    }
    const variants: [string, (s: Step) => string | undefined, ((s: Step) => number | undefined) | null][] = [
      ['Doc (CST fast path)', (s) => s.Native, (s) => s.NativeReused],
      ['Doc (CST, validate)', (s) => s.Validated, null],
    ];
    if (out.Span) variants.push(['Doc (consumer builder with Shift)', (s) => s.Span, (s) => s.SpanReused]);
    for (const [label, get, reusedOf] of variants) {
      let bad = 0, first = '', reused = 0;
      steps.forEach((s, i) => {
        if (get(s) !== s.Fresh) { bad++; if (!first) first = `step ${i}: ${JSON.stringify(ses.texts[i])}`; }
        if (reusedOf && reusedOf(s)! > 0) reused++;
      });
      check(`${lang} ${ses.name}: ${label} ≡ a fresh Doc after every edit`, bad === 0, `${bad}/${steps.length} steps differ, first ${first}`);
      if (reusedOf && ses.reuse) check(`${lang} ${ses.name}: ${label} reuses the old tree on every edit`, reused === steps.length, `${reused}/${steps.length} steps reused`);
    }
    if (!ses.reuse) {
      const parsed = steps.filter((s) => s.Fresh !== '').length;
      const reused = steps.filter((s) => s.NativeReused > 0 && (s.SpanReused ?? 1) > 0).length;
      check(`${lang} ${ses.name}: most texts parse and most edits reuse`, 2 * parsed > steps.length && 2 * reused > steps.length, `${parsed} parse, ${reused} reuse of ${steps.length}`);
    }
    check(`${lang} ${ses.name}: validated Doc reports treeEq on every edit`, steps.every((s) => s.TreeEq), `${steps.filter((s) => !s.TreeEq).length} steps not treeEq`);
  });
  denseCheck(lang, out.Dense);
};
const have = (cmd: string, arg: string) => { try { execFileSync(cmd, [arg], { stdio: 'pipe' }); return true; } catch { return false; } };

if (!have('go', 'version')) console.log('  go: (toolchain absent — skipped)');
else {
  const gdir = join(dir, 'go');
  mkdirSync(gdir);
  writeFileSync(join(gdir, 'parser.go'), asGoMain(emitParser(grammar, goTarget)));
  writeFileSync(join(gdir, 'main.go'), HARNESS);
  writeFileSync(join(gdir, 'go.mod'), 'module p\n\ngo 1.21\n');
  cachedGoBuild(['-o', 'h', '.'], { cwd: gdir });
  const out = JSON.parse(execFileSync(join(gdir, 'h'), {
    input: JSON.stringify({ Samples: SAMPLES, Dense: DENSE_LINE, DenseN: DENSE_N, Sessions: SESSIONS.map((x) => ({ Init: x.init, Edits: x.edits })) }), maxBuffer: 1 << 28,
  }).toString()) as Out;
  verify('go', out, { doc: 'NewDoc', parseWith: 'ParseWith(*CstBuilder)' });
}

// Rust has no JSON reader in std, so the inputs are compiled in (all ASCII, so a JSON string is a
// Rust string literal and byte offsets are UTF-16 offsets).
const rlit = (s: string) => { if (!/^[\x20-\x7e\n]*$/.test(s)) throw new Error('non-ASCII input'); return JSON.stringify(s); };
const RUST_HARNESS = `
fn q(s: &str) -> String { format!("{:?}", s) }
// A consumer builder (not CstBuilder: it keeps no parse stream, so its Doc keeps one itself) whose
// leaves keep their source spans.
#[derive(Default)]
struct SpanB { n: Vec<(u16, u32, u32, u32, u32, u32, u32)>, k: Vec<i32>, l: Vec<(u16, u32, u32, u32)> }
impl SpanB {
    fn json(&self, h: i32, out: &mut String) {
        if h < 0 { let (tt, _, off, end) = self.l[!h as usize]; out.push_str(&format!("{{\\"tokenType\\":\\"{}\\",\\"offset\\":{},\\"end\\":{}}}", TT_NAMES[tt as usize], off, end)); return; }
        let (rule, ks, kc, off, end, _, _) = self.n[h as usize];
        out.push_str(&format!("{{\\"rule\\":\\"{}\\",\\"children\\":[", RULE_NAMES[rule as usize]));
        for i in 0..kc { if i > 0 { out.push(','); } self.json(self.k[(ks + i) as usize], out); }
        out.push_str(&format!("],\\"offset\\":{},\\"end\\":{}}}", off, end));
    }
    fn to_json(&self, root: Option<i32>) -> String { match root { Some(h) => { let mut s = String::new(); self.json(h, &mut s); s } None => String::new() } }
}
impl Builder for SpanB {
    type H = i32;
    const SUPPORTS_SHIFT: bool = true;
    fn dummy_h() -> i32 { 0 }
    fn shift(&mut self, h: i32, bd: isize, td: isize) -> i32 {
        if h < 0 { let l = &mut self.l[!h as usize]; l.1 = (l.1 as isize + td) as u32; l.2 = (l.2 as isize + bd) as u32; l.3 = (l.3 as isize + bd) as u32; return h; }
        let (ks, kc) = { let nd = &mut self.n[h as usize]; nd.3 = (nd.3 as isize + bd) as u32; nd.4 = (nd.4 as isize + bd) as u32; nd.5 = (nd.5 as isize + td) as u32; nd.6 = (nd.6 as isize + td) as u32; (nd.1, nd.2) };
        for i in 0..kc { let kid = self.k[(ks + i) as usize]; self.shift(kid, bd, td); }
        h
    }
    fn root_kid_at(&self, root: i32, idx: usize) -> i32 { self.k[self.n[root as usize].1 as usize + idx] }
    fn rule_id_of(&self, h: i32) -> u16 { self.n[h as usize].0 }
    fn checkpoint(&self) -> (usize, usize) { (self.n.len(), self.k.len()) }
    fn restore(&mut self, ck: (usize, usize)) { self.n.truncate(ck.0); self.k.truncate(ck.1); }
    fn leaf(&mut self, scratch: &mut Vec<i32>, tt_id: u16, tok_idx: u32, off: u32, end: u32) -> bool {
        if tt_id == 255 { return false; }
        self.l.push((tt_id, tok_idx, off, end)); scratch.push(!((self.l.len() - 1) as i32)); true
    }
    fn node(&mut self, scratch: &mut Vec<i32>, sb: usize, rule_id: u16, off: u32, end: u32, tok_start: u32, tok_end: u32) {
        let ks = self.k.len() as u32; let kc = (scratch.len() - sb) as u32;
        self.k.extend(scratch[sb..].iter().copied()); scratch.truncate(sb);
        self.n.push((rule_id, ks, kc, off, end, tok_start, tok_end)); scratch.push((self.n.len() - 1) as i32);
    }
    fn span_of(&self, h: i32, _toks: &[Tok]) -> (u32, u32) { if h < 0 { let l = self.l[!h as usize]; (l.2, l.3) } else { let nd = self.n[h as usize]; (nd.3, nd.4) } }
    fn head_span(&self, h: i32, toks: &[Tok]) -> (u32, u32) { let mut h = h; while h >= 0 && self.n[h as usize].2 > 0 { h = self.k[self.n[h as usize].1 as usize]; } self.span_of(h, toks) }
    fn tok_range(&self, h: i32) -> (u32, u32) { if h < 0 { let t = self.l[!h as usize].1; (t, t + 1) } else { let nd = self.n[h as usize]; (nd.5, nd.6) } }
}
// Counts what a parse builds (losing attempts included) and checks every leaf against the lexer's
// token at its index.
#[derive(Default)]
struct DenseB { inner: CstBuilder, lexed: Vec<(u32, u32)>, leaves: u64, nodes: u64, bad: u64 }
impl Builder for DenseB {
    type H = i32;
    fn dummy_h() -> i32 { 0 }
    fn checkpoint(&self) -> (usize, usize) { self.inner.checkpoint() }
    fn restore(&mut self, ck: (usize, usize)) { self.inner.restore(ck) }
    fn leaf(&mut self, scratch: &mut Vec<i32>, tt: u16, ti: u32, off: u32, end: u32) -> bool {
        self.leaves += 1;
        if self.lexed.get(ti as usize) != Some(&(off, end)) { self.bad += 1; }
        self.inner.leaf(scratch, tt, ti, off, end)
    }
    fn finish(&mut self, scratch: &mut Vec<i32>, sb: usize, rule_id: u16, fallback_off: u32, tok_start: u32, tok_end: u32, toks: &[Tok]) -> (i32, u32, bool) {
        self.nodes += 1;
        self.inner.finish(scratch, sb, rule_id, fallback_off, tok_start, tok_end, toks)
    }
    fn node(&mut self, scratch: &mut Vec<i32>, sb: usize, rule_id: u16, off: u32, end: u32, tok_start: u32, tok_end: u32) {
        self.inner.node(scratch, sb, rule_id, off, end, tok_start, tok_end)
    }
    fn span_of(&self, h: i32, toks: &[Tok]) -> (u32, u32) { self.inner.span_of(h, toks) }
    fn head_span(&self, h: i32, toks: &[Tok]) -> (u32, u32) { self.inner.head_span(h, toks) }
    fn tok_range(&self, h: i32) -> (u32, u32) { self.inner.tok_range(h) }
    fn toks(&self) -> Option<&Vec<Tok>> { self.inner.toks() }
    fn toks_mut(&mut self) -> Option<&mut Vec<Tok>> { self.inner.toks_mut() }
}
fn main() {
    let samples: &[&str] = &[${SAMPLES.map(rlit).join(', ')}];
    let sessions: &[(&str, &[(usize, usize, &str)])] = &[${SESSIONS.map((x) => `(${rlit(x.init)}, &[${x.edits.map((e) => `(${e.start}, ${e.end}, ${rlit(e.text)})`).join(', ')}])`).join(', ')}];
    let mut docs = Vec::new();
    let mut pws = Vec::new();
    let mut spans = Vec::new();
    for s in samples {
        let d: Doc = Doc::new(s.to_string());
        docs.push(q(&d.cst_json().unwrap_or_default()));
        let mut b = CstBuilder::default();
        pws.push(q(&match parse_with(s, &mut b) { Ok(h) => cst_json_with(&b, h), Err(_) => String::new() }));
        let mut sb = SpanB::default();
        let r = parse_with(s, &mut sb).ok();
        spans.push(q(&sb.to_json(r)));
    }
    let mut ses = Vec::new();
    for (init, edits) in sessions {
        let mut nat: Doc = Doc::new(init.to_string());
        let mut val: Doc = Doc::new(init.to_string());
        val.set_validate(true);
        let mut span: Doc<SpanB> = Doc::new(init.to_string());
        let mut steps = Vec::new();
        for &(s, e, t) in edits.iter() {
            let ed = [Edit { start: s, end: e, text: t.to_string() }];
            nat.edit(&ed);
            val.edit(&ed);
            span.edit(&ed);
            let fresh: Doc = Doc::new(nat.text().to_string());
            let reused = nat.alignment().map(|a| a.reused).unwrap_or(0);
            let span_reused = span.alignment().map(|a| a.reused).unwrap_or(0);
            let tree_eq = val.alignment().and_then(|a| a.tree_eq).unwrap_or(false);
            steps.push(format!("{{\\"Native\\":{},\\"Validated\\":{},\\"Span\\":{},\\"Fresh\\":{},\\"NativeReused\\":{},\\"SpanReused\\":{},\\"TreeEq\\":{}}}",
                q(&nat.cst_json().unwrap_or_default()), q(&val.cst_json().unwrap_or_default()), q(&span.builder().to_json(span.root_handle())), q(&fresh.cst_json().unwrap_or_default()), reused, span_reused, tree_eq));
        }
        ses.push(format!("[{}]", steps.join(",")));
    }
    let mut dense = Vec::new();
    for n in [${DENSE_N}, ${4 * DENSE_N}] {
        let src = ${rlit(DENSE_LINE)}.repeat(n);
        let mut b = DenseB { lexed: tokenize(&src).unwrap().iter().map(|t| (t.off as u32, t.end as u32)).collect(), ..Default::default() };
        if parse_with(&src, &mut b).is_err() { std::process::exit(3); }
        dense.push(format!("{{\\"toks\\":{},\\"bad\\":{},\\"work\\":{{\\"builder nodes\\":{},\\"builder leaves\\":{}}}}}", b.lexed.len(), b.bad, b.nodes, b.leaves));
    }
    println!("{{\\"Doc\\":[{}],\\"ParseWith\\":[{}],\\"Span\\":[{}],\\"Sessions\\":[{}],\\"Dense\\":[{}]}}", docs.join(","), pws.join(","), spans.join(","), ses.join(","), dense.join(","));
}
`;

if (!have('rustc', '--version')) console.log('  rust: (toolchain absent — skipped)');
else {
  const rdir = join(dir, 'rust');
  mkdirSync(rdir);
  writeFileSync(join(rdir, 'h.rs'), emitParser(grammar, rustTarget) + RUST_HARNESS);
  cachedRustc([...RUSTC_LINTS, '--edition', '2021', 'h.rs', '-o', 'h'], { cwd: rdir, stdio: 'pipe' });
  const out = JSON.parse(execFileSync(join(rdir, 'h'), { maxBuffer: 1 << 28 }).toString()) as Out;
  verify('rust', out, { doc: 'Doc::new', parseWith: 'parse_with(CstBuilder)' });
}

console.log(`\n${ok}/${ok + fail} portable-split checks pass${fail ? '' : ' ✓'}`);
if (fail) process.exit(1);
