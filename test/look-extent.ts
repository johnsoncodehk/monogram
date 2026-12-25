// Gate: LOOKAHEAD EXTENT. An incremental Doc keeps an old top-level entry (a statement, an
// envspec line) only when the edit starts at or after the entry's recorded extent `ext`
// (reuse-family.ts siteSeek / siteRun: `ext <= prefix`). So `ext` must be at least one past the furthest
// token the parse of that entry examined: an extent that is too small keeps a stale entry (the
// tree then differs from a fresh parse only on the inputs where that token mattered), and one
// that is too large throws away an entry the edit cannot affect.
//
// The oracle is independent of the parsers' own bookkeeping (maxLook / max_look): a copy of the
// emitted TS library in which every place the parse engine reads the token array, or tests
// whether an index is inside it, also notes that index. An index tested and found past the end
// counts too, since the parse then depended on there being no token there (an entry that saw the
// end of input must not be kept when text is appended). The gate first checks that those places
// are all the engine has (any other read of the token array fails it). Each entry is then parsed
// again on its own from its first token, and the furthest index noted is the entry's true
// extent.
//
// Every target and every parse path must record exactly that extent, per entry:
//   - a fresh parse (TS CST and builder paths, Go engine and builder paths, the Rust Doc: Rust
//     has one parser, generic over the builder). In a TS or Go parser whose entries are an entry group of
//     reuse sites (parser-ir.ts SitePlan.entry) the extents are the rows of a document's table
//     (ext, the third int of a row), so the fresh parse there is a new document's: a parse
//     without a document records nothing;
//   - after edit sessions (one or two batches at token boundaries: a token deleted, doubled,
//     extended, a space inserted before it) — the Doc's entries, prefix kept, middle reparsed
//     and suffix adopted, against the oracle on the final text.
// NESTED ROWS (a TS, Go or Rust document whose table also has rows below the entry group: a statement in a block,
// a class member; parser-ir.ts SitePlan, the context word in the row key): each such row of a fresh
// or edited document is held to the same oracle as an entry: the site's rule parsed again alone from
// the row's first token under the row's context word must succeed, end at the row's end, examine
// tokens up to exactly its ext, and (CST document) build the node the document holds for the row.
// Corpus: the parity corpus of every grammar the portable targets reuse entries for, plus real
// files for javascript and typescript. Go / Rust are skipped when their toolchain is absent.
//
//   node test/look-extent.ts
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { emitParser } from '../src/targets/target.ts';
import { tsTarget } from '../src/targets/target-ts.ts';
import { ENTRY_GID, ENTRY_HEAD_GID, SITE_W, SITE_WORD_SHIFT, SPAN_ROW_W } from '../src/ir/parser-ir.ts';
import { goTarget } from '../src/targets/target-go.ts';
import { rustTarget } from '../src/targets/target-rust.ts';
import { compileTokenizer, lexSpecOf } from '../src/interpreter/lexer.ts';
import { asGoMain } from './go-main.ts';
import { parityInputs, type Tok } from './parity-corpus.ts';
import { scratchDir } from './scratch.ts';
import type { Grammar } from '../src/grammar/types.ts';
import { cachedGoBuild, cachedRustc, RUSTC_LINTS } from './build-cache.ts';
import { stripTypeScriptTypes } from 'node:module';

const TMP = scratchDir('look-extent');
const ROOT = new URL('..', import.meta.url).pathname;
const have = (cmd: string, args: string[]) => { try { execFileSync(cmd, args, { stdio: 'pipe' }); return true; } catch { return false; } };
const HAS_GO = have('go', ['version']);
const HAS_RUST = have('rustc', ['--version']);
if (!HAS_GO) console.log('  go: (toolchain absent — skipped)');
if (!HAS_RUST) console.log('  rust: (toolchain absent — skipped)');

// Grammars with an entry group of reuse sites (parser-ir.ts EntryGroup: plan A `star(rule | alt(rule…))`,
// plan B a head and newline-led segments).
// `files`: more inputs than the parity corpus (whose envspec inputs are mostly one line).
const ENV = ['A=1\nB=2\nC=3', 'A=fn(1,\n2)\nB=3\nC=4', 'A=1\n# note\nB=2\n\n\nC=3', 'X\nA=1\nB=fn(a,\nb)\nC=3', Array.from({ length: 12 }, (_, i) => `K${i}=${i}`).join('\n')];
const ENVTPL = ['A=`x${B}y`\nC=2', 'A=fn(`a`,\nb)\nB=`q${r}s`\nC=1', 'A=1\nB=`z`\nC=`a${b}c${d}e`'];
const REBINDS = ['a ? (b) : c => d;\nx;\ny;', 'a ? (b) : c => d ? (e) : f => g;\nx;\ny;', 'a ? (p = c ? (b) : d => e) : z;\nx;\ny;'];
const GRAMMARS: { name: string; path: string; files?: () => string[] }[] = [
  ...['calc', 'minijs', 'richtokens', 'regexjs', 'templatejs', 'envspec', 'envtpl', 'altjs', 'nudjs', 'postjs', 'seqjs', 'sljs', 'arrowjs', 'ledjs', 'noinjs', 'ledstarts', 'longestjs', 'guardjs', 'lookrec']
    .map((name) => ({ name, path: `./fixtures/${name}.ts`, files: name === 'envspec' ? () => ENV : name === 'envtpl' ? () => ENVTPL : undefined })),
  // (javascript: also real code with statements nested in functions, for its nested rows: the first
  // source files below, their types removed by Node's type stripping)
  { name: 'javascript', path: '../javascript.ts', files: () => [...['javascript', 'typescript'].map((g) => readFileSync(`${ROOT}tree-sitter/${g}/grammar.js`, 'utf8')), ...srcFiles(4).map((t) => stripTypeScriptTypes(t))] },
  // (typescript: also statements whose conditional's operand is bound again, so its scan's reads are noted)
  { name: 'typescript', path: '../typescript.ts', files: () => [...REBINDS, ...srcFiles(12)] },
];
function srcFiles(n: number): string[] { return (readdirSync(`${ROOT}src`, { recursive: true }) as string[]).filter((f) => f.endsWith('.ts')).sort().slice(0, n).map((f) => readFileSync(`${ROOT}src/${f}`, 'utf8')); }
const MAX_EDIT_INPUTS = 120;   // accepted corpus inputs (≥ 2 entries) that seed edit sessions, per grammar

type Ent = [number, number, number];   // tokStart, tokEnd, ext
const sortKeys = (x: unknown): unknown => (Array.isArray(x) ? x.map(sortKeys) : x !== null && typeof x === 'object' ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, sortKeys((x as Record<string, unknown>)[k])])) : x);
type NRow = [number, number, number, number, string];   // a nested row: tokStart, tokEnd, ext, key, node JSON ('' on a builder)
const fmt = (es: Ent[] | null) => (es === null ? '-' : es.map((e) => e.join(',')).join(';'));
type Batch = [number, number, string][];
type Session = { init: string; batches: Batch[] };

// ── The oracle build ──
// The parse engine's token-array accesses, each guarded by an index test. Each test becomes
// _saw(index), which notes the index and returns the test's result (`past`: the test is the
// index's being past the end, which becomes !_saw(index); `below`: the loop test of a scan against a
// bound its caller chose, which becomes _sawBelow(index, bound): the index is read when it is below the
// bound; a scan stopped by the bound read nothing there, and a caller that concludes from the scan's
// reaching the end of the stream tests that itself: follow's guard below).
const GUARDS: { test: string; index: string; past?: true; below?: string }[] = [
  { test: 'pos < _te', index: 'pos' },             // peek
  { test: 'pos + 1 < _te', index: 'pos + 1' },     // secondIn
  { test: 'j < _te', index: 'j' },                 // _opLid: the tokens a '>' composes with
  { test: 'save < _te', index: 'save' },           // branch / finishNodeW: an empty node's offset
  { test: 'i >= _te', index: 'i', past: true },    // matchLitR / matchTokR (src/ir/cursor.algo.ts)
  { test: 'i < _te', index: 'i' },                 // follow: the token after the close (src/ir/cursor.algo.ts)
  { test: 'i < lim', index: 'i', below: 'lim' },                         // bmScan: the bracket check's scan (src/ir/cursor.algo.ts)
];
// The bracket matches' cells (cursor.algo.ts bmAt) compare the stream's LENGTH with a kept match (a capped
// stream reads one at or past its end as none), with the stream a -1 was written over, and size the
// cells: no token is read. A cell's answer is the scan's, whose reads a follow step notes through the
// token after the close (guarded above), so the extent is the scan's. Only these functions may read it.
// slashSeek (the stretch between slash tokens, cursor.algo.ts) ends one at the stream's end where no
// slash token follows: a length, no token.
// The capped operand's open and close (rbCapped, riRbCapped) put the count back as it was; a pick memo
// names its stream by it (_pickIn, _memo).
const LENGTH_ONLY = ['bmPut', 'bmNoneOk', 'bmNoneSet', 'bmScan', 'closeAt', 'slashSeek', 'rbCapped', 'riRbCapped', '_pickIn', '_memo', 'cfmMay'];
// The count the parse reads (a capped operand's stream: fewer than `toks` holds), read, not set.
const LENGTH_READ = /\b_te\b(?! = )/g;
// A read of a token is `_tk[<its index> * 3 + <which of its ints>]`: the tokens read by index are those below.
// Token i: the re-bind's candidate scan (_rebind), over tokens below the greedy operand's end,
// which that operand consumed, and closesBefore (a bounded arm's test), over tokens below the best
// candidate's end, which it examined: within the extent already, so they need no note; and the
// token tests' read, after their guard (noted above).
const READS = new Set(['token pos', 'token pos + 1', 'token j', 'token save', 'token i']);
const tokenRead = (index: string): string => {
  const m = /^(\w+) \* 3(?: \+ (\d+))?$/.exec(index);
  if (m === null) return `_tk[${index}]`;
  const k = Math.floor(Number(m[2] ?? 0) / 3);
  return `token ${m[1]}${k > 0 ? ` + ${k}` : ''}`;
};
// (lgPush copies the whole list; capCut finds the capped count again in a re-lexed list, by offset; slLen lists the slash tokens of the whole text; slashFrom
// looks for one between a bracket and its close, which the bracket check has read.)
// (the runs for the place of an error, place.algo.ts: after a refused parse, whose extent nothing keeps)
const TRAIL_BOOKKEEPING = ['placeMark', 'placeRun', 'place', 'hide', 'spans', 'relexWin', 'lgPush', 'lgConflict', 'relexAt', 'tkOff', 'mapIdx', 'capCut', 'slLen', 'slashFrom'];
// The re-bind's scan under slash forms keeps its candidate and its end as text offsets (rebind.algo.ts
// `relex`): rbOff(i), where token i begins, and rbAt(o), the first token at or past offset o, a binary
// search. The tokens the search probes on its way may lie past the extent, but its answer r is a fact
// about two tokens only: offsets ascend, so r is the one index with token r - 1 before o and token r
// (or the end) not before it. The oracle checks that fact at each call and notes r, as it notes rbOff's
// index: a re-bind that asks for a token the parse did not examine makes the true extent larger than
// the recorded one, and the gate fails.
const REBIND_OFFSETS = `
function rbOff(i: number): number { _saw(i); return tkOff(i); }
function rbAt(o: number): number {
  const r = _rbSearch(o), t = _trailToks();
  if ((r > 0 && t.a[3 * r - 3]! >= o) || (r < t.n && t.a[3 * r]! < o)) throw new Error('oracle: rbAt(' + o + ') = ' + r + ' is not the first token at or past it');
  _saw(r);
  return r;
}`;
// The iteration of the entry repetition in a TS parser's entry group, and plan B's head (null
// without one): the functions their sites call (parser-ir.ts ENTRY_GID, ENTRY_HEAD_GID).
const entryGroupIter = (lib: string): string => /\b_site\((\w+), 1(?:, true)?\)/.exec(lib)?.[1] ?? (() => { throw new Error('oracle: no entry group in the TS parser'); })();
const entryGroupHead = (lib: string): string | null => /\b_site\((\w+), 2\)/.exec(lib)?.[1] ?? null;
function oracleSource(lib: string): string {
  const iter = entryGroupIter(lib), head = entryGroupHead(lib);
  // The parse engine the oracle runs: from the parser state to the library entry (the engine
  // and its builder protocol, run with the CST builder). A grammar without '>' composites has no
  // `j` guard; peek's guard is always there.
  const a = lib.indexOf('\nlet toks: Toks = '), b = lib.indexOf('\n// Library entry.');
  if (a < 0 || b < a) throw new Error('oracle: parse engine bounds not found');
  let engine = lib.slice(a, b);
  if (!engine.includes(GUARDS[0]!.test)) throw new Error('oracle: peek\'s guard not found');
  // The trail's re-lex bookkeeping (src/ir/trail.algo.ts, target-ts.ts trailRuntimeTs): a demand re-lexes
  // a slash the parse has read (pos, inside the extent) and maps the parse's indices by the offsets of
  // tokens it read; a conflict's token is found by offset. No token test: what they read is no extent
  // (renamed before the guards are: tkOff's `j < _te` is no token test).
  const rebinds = engine.includes('\nfunction rbAt(');
  if (rebinds) engine = engine.replace('\nconst rbOff = tkOff;', '').replace('\nfunction rbAt(', '\nfunction _rbSearch(');
  for (const f of [...TRAIL_BOOKKEEPING, '_rbSearch']) {
    const at = engine.indexOf(`\nfunction ${f}(`);
    if (at < 0) continue;
    const line = engine.indexOf('\n', at + 1);
    const end = engine.slice(at, line).endsWith('}') ? line : engine.indexOf('\n}\n', at);
    engine = engine.slice(0, at) + engine.slice(at, end).replace(/\btoks(?=\.n\b)/g, '_trailToks()').replace(/\b_tk(?=\[)/g, '_trailToks().a').replace(LENGTH_READ, '_toksLen()') + engine.slice(end);
  }
  for (const g of GUARDS) engine = engine.split(g.test).join(g.below !== undefined ? `_sawBelow(${g.index}, ${g.below})` : `${g.past ? '!' : ''}_saw(${g.index})`);
  for (const f of LENGTH_ONLY) {
    const at = engine.indexOf(`\nfunction ${f}(`);
    if (at < 0) continue;
    const line = engine.indexOf('\n', at + 1), end = engine.slice(at, line).endsWith('}') ? line : engine.indexOf('\n}\n', at);
    engine = engine.slice(0, at) + engine.slice(at, end).replace(LENGTH_READ, '_toksLen()') + engine.slice(end);
  }
  engine += '\nfunction _trailToks(): Toks { return toks; }';
  if (rebinds) engine += REBIND_OFFSETS;
  // With slash forms a parse may demand a slash in the form the lexer did not give it (_mt, the
  // re-lexed lists, then set): a document keeps no row of such a parse (target-ts.ts siteEnd).
  const trail = /\nfunction lgPush\(/.test(lib);
  engine += '\nfunction _toksLen(): number { return _te; }';
  const left = (engine.slice(0, engine.lastIndexOf('\nfunction _toksLen')).match(/\btoks\.n\b(?! = )|\b_tk\[[^\]]*\]|\b_te\b(?! = )/g) ?? []).map((x) => (x.startsWith('_tk[') ? tokenRead(x.slice(4, -1)) : x));
  const stray = left.filter((x) => !READS.has(x));
  if (stray.length) throw new Error(`oracle: unguarded token-array access in the parse engine: ${[...new Set(stray)].join(', ')}`);
  const reruns = `const n = ${head === null ? `${iter}()` : `(e.head ? ${head} : ${iter})()`};`;
  // The functions the sites call, by row id (the key's low bits; the context word above them).
  const siteFns = [...lib.matchAll(/\b_site\((\w+), (\d+)(?:, (?:true|false))?\)/g)].map((m) => `${m[2]}: ${m[1]}`).join(', ');
  const resets = [['_capped', 'false'], ['_form', '0'], ['_tail', 'false'], ['_suppressNext', 'null'], ['_suppressCur', 'null']].filter(([v]) => new RegExp(`\\nlet ${v}\\b`).test(lib)).map(([v, x]) => `${v} = ${x};`).join(' ')
    // (the bracket check's cells are opened by every parse entry, runW: the oracle's own entries open them too)
    + (/\nfunction bmOpen\(/.test(lib) ? ' bmOpen();' : '')
    // (and so is the failure memo, candmemo-family.ts cfmOpen: what a run kept is a fact about its
    // token list only; without it a record of the last text's run is read on this one)
    + (/\nfunction cfmOpen\(/.test(lib) ? ' cfmOpen();' : '');
  // The entries of an accepted parse, read off the root's children: they partition the tokens, so an
  // entry runs from its first token to the next one's. Plan A: one child per iteration. Plan B: an
  // iteration starts at its loop token, a root leaf (the CST keeps it), and a first child that is a
  // node is the head.
  const entsOf = `const root = parseTokens(all) as any;
  if (root === null) return null;${trail ? '\n  if (_mt !== null) return [];' : ''}
  const starts: number[] = [];
  let headFirst = false;
  for (let i = 0, k = 0; i < root.children.length; i++) {
    const c = root.children[i];${head === null ? '' : `
    if ('rule' in c) { if (i === 0) headFirst = true; else continue; }`}
    while (all.a[3 * k]! < c.offset) k++;
    starts.push(k);
  }
  const ents = starts.map((tokStart, j) => ({ tokStart, tokEnd: j + 1 < starts.length ? starts[j + 1]! : all.n, head: j === 0 && headFirst }));`;
  return `${lib.slice(0, a)}
let _seen = 0;
function _saw(i: number): boolean { if (i + 1 > _seen) _seen = i + 1; return i < _te; }
function _sawBelow(i: number, lim: number): boolean { if (i < lim) _saw(i); return i < lim; }
${engine}${lib.slice(b)}
export function __oracle(src: string): [number, number, number][] | null {
  ${/\nlet _src\b/.test(lib) ? '_src = src;' : '// (no rule of this grammar reads the source text: the module has no _src)'}
  let all = lex(src);
  ${entsOf}
  const out: [number, number, number][] = [];
  for (const e of ents) {
    setToks(all); pos = e.tokStart; _seen = 0; _n = 0;
    ${resets}
    ${reruns}
    if (!n || pos !== e.tokEnd) throw new Error('oracle: entry at token ' + e.tokStart + ' did not parse alone to token ' + e.tokEnd + ' (' + JSON.stringify(src.slice(0, 80)) + ')');
    out.push([e.tokStart, e.tokEnd, Math.max(e.tokEnd, _seen)]);
  }
  return out;
}${/\nlet _tn\b/.test(lib) && /\nlet _ctx\b/.test(lib) ? `
// A nested row (key: row id | word << ${SITE_WORD_SHIFT}) at token tokStart of src: its site's rule parsed
// alone there under the word: [end, ext, the node as JSON], or null when it does not parse.
const _siteFn: Record<number, () => boolean> = { ${siteFns} };
let _rowSrc: string | null = null, _rowToks: Toks;
export function __oracleRow(src: string, tokStart: number, key: number): [number, number, string] | null {
  if (_rowSrc !== src) { ${/\nlet _src\b/.test(lib) ? '_src = src; ' : ''}_rowToks = lex(src); _rowSrc = src; }
  const F = _siteFn[key & ${(1 << SITE_WORD_SHIFT) - 1}];
  if (F === undefined) throw new Error('oracle: no site of row id ' + (key & ${(1 << SITE_WORD_SHIFT) - 1}));
  setToks(_rowToks); pos = tokStart; _seen = 0; _n = 0; _tn = 0; _ctx = key >> ${SITE_WORD_SHIFT};
  ${resets}
  if (!F() || _n !== 1) return null;
  return [pos, Math.max(pos, _seen), JSON.stringify(_hs[0])];
}` : ''}
`;
}

// ── What each target records ──
// The rows of the document's table that are a site's (reuse-family.ts: tokStart, tokEnd, ext are a
// row's first three ints, the row id its ninth; a slot row, id 0, is part of the head row after it).
// The ENTRY GROUP's rows (ids ENTRY_GID, ENTRY_HEAD_GID) are compared as the entry list; the rows
// below it (TS nested sites) come apart, each with its key and (CST) its node as JSON.
const TS_PROBE_ROWS = `
const __id = { leaf: () => 1, node: () => 1, shift: (h: number) => h };
const __doc = (src: string, w: boolean) => (w ? createDoc(src, { builder: __id as any }) : createDoc(src));
export function __fresh(src: string) { const doc = __doc(src, false); return doc.root() === null ? null : (doc as any).__entries(); }
export function __freshW(src: string) { const doc = __doc(src, true); return doc.root() === null ? null : (doc as any).__entries(); }
export function __edit(s: { init: string; batches: [number, number, string][][] }, w: boolean) {
  const doc = __doc(s.init, w);
  for (const b of s.batches) doc.edit(b.map(([start, end, text]) => ({ start, end, text })));
  return doc.root() === null ? null : (doc as any).__entries();
}
// The same documents' nested rows (fresh: no batch): [tokStart, tokEnd, ext, key, node JSON ('' on a builder)].
export function __nested(s: { init: string; batches: [number, number, string][][] }, w: boolean) {
  const doc = __doc(s.init, w);
  for (const b of s.batches) doc.edit(b.map(([start, end, text]) => ({ start, end, text })));
  return doc.root() === null ? null : (doc as any).__nested(w);
}
`;
function tsProbeSource(lib: string): string {
  const hook = '    align(): Align | null { return align; },';
  const n = lib.split(hook).length - 1;
  if (n !== 1) throw new Error(`probe: expected the Doc object (1 hook), found ${n}`);
  const id = (o: string) => `(st.tb[${o} + 4]! & ${(1 << SITE_WORD_SHIFT) - 1})`;
  return lib.split(hook).join(`${hook}
    __entries(): [number, number, number][] { const out: [number, number, number][] = []; if (st.tb !== null) for (let r = 0, o = 0; r < st.th.length; r++, o += ${SPAN_ROW_W}) if (${id('o')} === ${ENTRY_GID} || ${id('o')} === ${ENTRY_HEAD_GID}) { const z = st.tb[o]! < 0 ? st.n : 0; out.push([st.tb[o]! + z, st.tb[o + 1]! + z, st.tb[o + 2]! + z]); } return out; },
    __nested(w: boolean): [number, number, number, number, string][] { const out: [number, number, number, number, string][] = []; if (st.tb !== null) for (let r = 0, o = 0; r < st.th.length; r++, o += ${SPAN_ROW_W}) if (${id('o')} !== 0 && ${id('o')} !== ${ENTRY_GID} && ${id('o')} !== ${ENTRY_HEAD_GID}) { const z = st.tb[o]! < 0 ? st.n : 0; out.push([st.tb[o]! + z, st.tb[o + 1]! + z, st.tb[o + 2]! + z, st.tb[o + 4]!, w ? '' : JSON.stringify(st.th[r])]); } return out; },`) + TS_PROBE_ROWS;
}
const GO_PROBE = `package main

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"strings"
)

// The builder (parserW) engine, driven by a builder that shifts (so a Doc edit reuses entries)
// and keeps every node (so its entries are the CST's): the CST builder behind another type.
type wrapCst struct{ *CstBuilder }

// A lexer error panics: that input has no entries.
func guarded(f func() string) (r string) {
	defer func() { if recover() != nil { r = "-" } }()
	return f()
}

func main() {
	data, _ := io.ReadAll(os.Stdin)
	var out strings.Builder
	for _, rec := range strings.Split(string(data), "\\x00") {
		var s struct {
			Init    string           \`json:"init"\`
			Batches [][][3]interface{} \`json:"batches"\`
		}
		if err := json.Unmarshal([]byte(rec), &s); err != nil { panic(err) }
		batches := make([][]Edit, len(s.Batches))
		for i, b := range s.Batches {
			for _, t := range b { batches[i] = append(batches[i], Edit{Start: int(t[0].(float64)), End: int(t[1].(float64)), Text: t[2].(string)}) }
		}
		nested := ""
		cst := guarded(func() string {
			d := NewDoc(s.Init)
			for _, b := range batches { d.Edit(b) }
			NESTED_D
			return ENTS_D
		})
		out.WriteString(cst)
		out.WriteString("\\t")
		// A builder handle may be a leaf (negative), so acceptance is the CST Doc's.
		out.WriteString(guarded(func() string {
			w := newDocWith(s.Init, wrapCst{&CstBuilder{}})
			for _, b := range batches { w.Edit(b) }
			return ENTS_W
		}))
		out.WriteString("\\t")
		out.WriteString(nested)
		out.WriteString("\\n")
	}
	os.Stdout.WriteString(out.String())
}
`;
// The Go document's table (siteDoc; reuse-family.ts: tokStart, tokEnd, ext are a row's first three ints,
// the key its fifth: row id | word << ${SITE_WORD_SHIFT}). The entry group's rows (ids ENTRY_GID, ENTRY_HEAD_GID)
// are the entry list, the builder Doc's too (wrapCst shifts, so it records; its engine records the entry
// group only); the rows below it (nested sites: pre-order, the direct engine's) come apart, each with
// its key and its node as CST JSON (fields separated by US, rows by RS).
const goProbe = (src: string): string => {
  if (!src.includes('\nfunc (p *engine) siteIter(') && !src.includes('\nfunc (p *engine) site(')) throw new Error('probe: the Go parser has no reuse site (siteIter / site)');
  const id = (o: string) => `(st.tb[${o}+4] & ${(1 << SITE_WORD_SHIFT) - 1})`;
  return GO_PROBE.replace('ENTS_D', 'rowsOf(&d.st, d.Root() >= 0)').replace('ENTS_W', 'rowsOf(&w.st, cst != "-")').replace('NESTED_D', 'nested = nestedOf(d)') + `
func rowsOf(st *siteDoc, ok bool) string {
	if !ok { return "-" }
	parts := []string{}
	for r := range st.th { o := r * ${SITE_W}; if id := ${id('o')}; id == ${ENTRY_GID} || id == ${ENTRY_HEAD_GID} { z := int32(0); if st.tb[o] < 0 { z = int32(st.n) }; parts = append(parts, fmt.Sprintf("%d,%d,%d", st.tb[o]+z, st.tb[o+1]+z, st.tb[o+2]+z)) } }
	return strings.Join(parts, ";")
}
func nestedOf(d *Doc) string {
	st := &d.st
	if d.Root() < 0 || !st.ok { return "" }
	parts := []string{}
	for r := range st.th { o := r * ${SITE_W}; if id := ${id('o')}; id != 0 && id != ${ENTRY_GID} && id != ${ENTRY_HEAD_GID} { z := int32(0); if st.tb[o] < 0 { z = int32(st.n) }; parts = append(parts, fmt.Sprintf("%d,%d,%d,%d\\x1f%s", st.tb[o]+z, st.tb[o+1]+z, st.tb[o+2]+z, st.tb[o+4], CstJSONWith(d.b, st.th[r]))) } }
	return strings.Join(parts, "\\x1e")
}
`;
};
const RUST_PROBE = `
fn main() {
    use std::io::Read;
    let mut src = String::new();
    std::io::stdin().read_to_string(&mut src).unwrap();
    std::panic::set_hook(Box::new(|_| {}));
    let mut out = String::new();
    for rec in src.split('\\0') {
        let (init, batches, _) = parse_edit_session(rec).unwrap();
        let edits: Vec<Vec<Edit>> = batches.iter().map(|b| b.iter().map(|&(s, e, ref t)| Edit { start: s, end: e, text: t.clone() }).collect()).collect();
        // A lexer error panics: that input has no entries.
        let guarded = |f: &dyn Fn() -> String| std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| f())).unwrap_or_else(|_| "-".to_string());
        out.push_str(&guarded(&|| {
            let mut d = Doc::<CstBuilder>::new(init.clone());
            for b in &edits { d.edit(b); }
            ENTS_D
        }));
        out.push('\\t');
        out.push_str(&guarded(&|| {
            let mut d = Doc::<CstBuilder>::new(init.clone());
            for b in &edits { d.edit(b); }
            nested_of(&d)
        }));
        out.push('\\n');
    }
    print!("{}", out);
}
`;

// The Rust document's table (Sites, as Go's siteDoc): the entry group's rows are the entry list; the rows
// below it (nested sites, pre-order) come apart, each with its key and its node as CST JSON (US / RS
// separated, as Go's). The two lists come from two runs of the session (a lexer error panics: "-").
const rustProbe = (src: string): string => {
  if (!src.includes('\n    fn site_iter(') && !src.includes('\n    fn site(')) throw new Error('probe: the Rust parser has no reuse site (site_iter / site)');
  const id = (o: string) => `(st.tb[${o} + 4] & ${(1 << SITE_WORD_SHIFT) - 1})`;
  // (a row after its edit holds its positions relative to the end, the table's n tokens: reuse-family.ts;
  // a flat table, \`fn site_iter(\`, keeps absolute ones and has no n)
  const zn = src.includes('\n    fn site_iter(') ? '0' : 'st.n as i32';
  return RUST_PROBE.replace('ENTS_D', 'rows_of(&d.st, d.root_handle().is_some())') + `
fn rows_of<H>(st: &Sites<H>, ok: bool) -> String {
    if !ok { return "-".to_string(); }
    (0..st.th.len()).map(|r| r * ${SITE_W}).filter(|&o| { let id = ${id('o')}; id == ${ENTRY_GID} || id == ${ENTRY_HEAD_GID} }).map(|o| { let z = if st.tb[o] < 0 { ${zn} } else { 0 }; format!("{},{},{}", st.tb[o] + z, st.tb[o + 1] + z, st.tb[o + 2] + z) }).collect::<Vec<_>>().join(";")
}
fn nested_of(d: &Doc<CstBuilder>) -> String {
    let st = &d.st;
    if d.root_handle().is_none() || !st.ok { return String::new(); }
    (0..st.th.len()).filter(|&r| { let o = r * ${SITE_W}; let id = ${id('o')}; id != 0 && id != ${ENTRY_GID} && id != ${ENTRY_HEAD_GID} }).map(|r| {
        let o = r * ${SITE_W};
        let z = if st.tb[o] < 0 { ${zn} } else { 0 };
        let mut j = String::new();
        write_json_arena(&d.b.nodes, &d.b.kids, &d.b.toks, st.th[r], &mut j);
        format!("{},{},{},{}\\x1f{}", st.tb[o] + z, st.tb[o + 1] + z, st.tb[o + 2] + z, st.tb[o + 4], j)
    }).collect::<Vec<_>>().join("\\x1e")
}
`;
};
/** UTF-16 edit batches → the UTF-8 byte offsets go/rust Doc.edit takes. */
function toUtf8(s: Session): Session {
  const u8 = (t: string, i: number) => Buffer.byteLength(t.slice(0, i), 'utf8');
  let text = s.init;
  const batches = s.batches.map((batch) => {
    const b = batch.map(([st, en, r]): [number, number, string] => [u8(text, st), u8(text, en), r]);
    for (const [st, en, r] of [...batch].sort((x, y) => y[0] - x[0])) text = text.slice(0, st) + r + text.slice(en);
    return b;
  });
  return { init: s.init, batches };
}
const finalText = (s: Session) => {
  let text = s.init;
  for (const batch of s.batches) for (const [st, en, r] of [...batch].sort((x, y) => y[0] - x[0])) text = text.slice(0, st) + r + text.slice(en);
  return text;
};

// Edits at token boundaries: the first changed token is the one an entry's extent is compared with.
function editsAt(toks: Tok[], k: number): Batch[] {
  const t = toks[k]!, s = t.offset, e = s + t.text.length;
  return [
    [[s, e, '']],                      // token deleted
    [[e, e, ' ' + t.text]],            // token doubled
    [[s, s, ' ']],                     // a space before it: same text, new offset
    [[e, e, t.text.slice(-1)]],        // token extended by its last character
  ];
}

// What is compared: the whole entry list on the CST paths; on a builder path only the extents,
// since a builder may collapse a one-child node and so report its child's token span.
type Runner = { label: string; extOnly: boolean; out: (i: number) => string };
const extsOf = (s: string) => (s === '-' ? '-' : s.split(';').map((e) => e.split(',')[2]).join(','));
const same = (r: Runner, want: string, got: string) => (r.extOnly ? extsOf(want) === extsOf(got) : want === got);
let failures = 0, compared = 0, entriesCompared = 0, nestedCompared = 0;
const shown = new Map<string, number>();
const report = (r: Runner, label: string, src: string, want: string, got: string) => {
  if (same(r, want, got)) return;
  failures++;
  const n = shown.get(label) ?? 0;
  shown.set(label, n + 1);
  if (n < 3) {
    console.log(`  ✗ ${label}${n === 0 ? '' : ` (${n + 1})`} on ${JSON.stringify(src.length > 160 ? src.slice(0, 160) + '…' : src)}`);
    console.log(`      oracle ${want.slice(0, 300)}`);
    console.log(`      got    ${got.slice(0, 300)}`);
  }
};
const countEnts = (s: string) => (s === '-' || s === '' ? 0 : s.split(';').length);

// Expected failures: a Doc that rejects after an edit where a fresh parse accepts, for a reason
// that is not the extent. Each must still happen (else the entry is stale and the gate fails).
const EXPECTED_FAIL: { grammar: string; reason: string; applies: (text: string) => boolean }[] = [];

// The comparison itself must see an extent one short: a self-check on a recorded list.
{
  const want = '0,2,3;2,5,5', short = '0,2,2;2,5,5';
  for (const extOnly of [false, true]) if (same({ label: '', extOnly, out: () => '' }, want, short)) throw new Error('self-check: an under-estimate compares equal');
}

for (const g of GRAMMARS) {
  const grammar: Grammar = (await import(g.path)).default;
  const dir = `${TMP}/${g.name}`;
  mkdirSync(dir, { recursive: true });
  const lib = emitParser(grammar, tsTarget);
  writeFileSync(`${dir}/oracle.ts`, oracleSource(lib));
  writeFileSync(`${dir}/probe.ts`, tsProbeSource(lib));
  const oracle = await import(`${dir}/oracle.ts`) as { __oracle(src: string): Ent[] | null; __oracleRow?(src: string, tokStart: number, key: number): [number, number, string] | null };
  const probe = await import(`${dir}/probe.ts`) as {
    __fresh(src: string): Ent[] | null; __freshW(src: string): Ent[] | null;
    __edit(s: Session, w: boolean): Ent[] | null;
    __nested(s: Session, w: boolean): NRow[] | null;
  };
  const nestedOf = (s: Session, w: boolean): NRow[] => { try { return probe.__nested(s, w) ?? []; } catch { return []; } };
  const oracleOf = (src: string): string => { try { return fmt(oracle.__oracle(src)); } catch (e) { if (String(e).includes('oracle:')) throw e; return '-'; } };
  const guard = (f: () => Ent[] | null): string => { try { return fmt(f()); } catch { return '-'; } };

  // Inputs: the parity corpus (and real files), each once.
  const tokenize = compileTokenizer(lexSpecOf(grammar)) as (s: string) => Tok[];
  // (NUL separates the inputs sent to Go / Rust, so an input holding one is left out.)
  const srcs = [...new Set([...[...parityInputs(grammar, tokenize, { refusedOperands: false })].map((i) => i.src), ...(g.files?.() ?? [])])].filter((src) => !src.includes('\0'));
  const sessions: Session[] = srcs.map((src) => ({ init: src, batches: [] }));
  let seeds = 0;
  for (const src of srcs) {
    if (seeds >= MAX_EDIT_INPUTS) break;
    const want = oracleOf(src);
    if (countEnts(want) < 2) continue;
    let toks: Tok[];
    try { toks = tokenize(src).filter((t) => t.text.length > 0); } catch { continue; }
    if (toks.length < 2) continue;
    seeds++;
    // Token boundaries at, just before and just after each entry's recorded end.
    const ks = new Set<number>(), kn = new Set<number>();
    for (const e of want.split(';').map((x) => x.split(',').map(Number))) for (const k of [e[1]! - 1, e[1]!, e[2]!, e[2]! - 1]) if (k >= 0 && k < toks.length) ks.add(k);
    // (and, apart, at the nested rows' ends and extents: the edits a nested row's extent decides)
    for (const e of nestedOf({ init: src, batches: [] }, false)) for (const k of [e[1] - 1, e[1], e[2], e[2] - 1]) if (k >= 0 && k < toks.length && !ks.has(k)) kn.add(k);
    const spread = (set: Set<number>) => [...set].sort((a, b) => a - b).filter((_, i, a) => a.length <= 6 || i % Math.ceil(a.length / 6) === 0);
    [...spread(ks), ...spread(kn)].forEach((k, i) => {
      const es = editsAt(toks, k);
      sessions.push({ init: src, batches: [es[i % es.length]!] });
    });
    // Two batches: an edit near the end, then one near the start of the edited text.
    const last = toks[toks.length - 1]!, first = toks[0]!;
    sessions.push({ init: src, batches: [[[last.offset, last.offset, ' ']], [[first.offset + first.text.length, first.offset + first.text.length, ' ' + first.text]]] });
  }

  const want = sessions.map((s) => oracleOf(finalText(s)));
  const runners: Runner[] = [];
  const tsFresh = sessions.map((s) => (s.batches.length ? null : [guard(() => probe.__fresh(s.init)), guard(() => probe.__freshW(s.init))]));
  const tsEdit = sessions.map((s) => (s.batches.length ? [guard(() => probe.__edit(s, false)), guard(() => probe.__edit(s, true))] : null));
  runners.push({ label: 'ts', extOnly: false, out: (i) => (tsFresh[i] ?? tsEdit[i])![0]! });
  runners.push({ label: 'ts/builder', extOnly: true, out: (i) => (tsFresh[i] ?? tsEdit[i])![1]! });

  // Go reads JSON; the Rust runner's reader decodes no \u escapes, so it gets the text raw.
  const raw = (t: string) => `"${t.replace(/[\\"]/g, (c) => '\\' + c)}"`;
  const goPayload = sessions.map((s) => JSON.stringify(toUtf8(s))).join('\0');
  const rustPayload = sessions.map((s) => { const u = toUtf8(s); return `{"init":${raw(u.init)},"batches":[${u.batches.map((b) => `[${b.map(([a, e, t]) => `[${a},${e},${raw(t)}]`).join(',')}]`).join(',')}]}`; }).join('\0');
  const lines = (bin: string, payload: string): string[] => {
    const r = spawnSync(bin, [], { input: payload, encoding: 'utf8', maxBuffer: 1 << 30 });
    const out = (r.stdout ?? '').split('\n');
    if (r.status !== 0 || out.length !== sessions.length + 1) throw new Error(`${bin}: exit ${r.status}, ${out.length - 1} lines for ${sessions.length}\n${(r.stderr ?? '').slice(0, 2000)}`);
    return out;
  };
  // The nested rows of a compiled target's CST document (Go, Rust): per input, US / RS separated.
  const nativeNested: { label: string; rows: (i: number) => NRow[] }[] = [];
  const splitRows = (s: string | undefined): NRow[] => (s ?? '') === '' || s === '-' ? [] : s!.split('\x1e').map((r) => { const [h, node] = r.split('\x1f'); const [a, b, c, k] = h!.split(',').map(Number); return [a!, b!, c!, k!, node!] as NRow; });
  if (HAS_GO) {
    const gdir = `${dir}/go`; mkdirSync(gdir, { recursive: true });
    const goSrc = emitParser(grammar, goTarget);
    writeFileSync(`${gdir}/parser.go`, asGoMain(goSrc));
    writeFileSync(`${gdir}/probe.go`, goProbe(goSrc));
    writeFileSync(`${gdir}/go.mod`, 'module p\n\ngo 1.21\n');
    cachedGoBuild(['-o', `${gdir}/p`, '.'], { cwd: gdir });
    const out = lines(`${gdir}/p`, goPayload).map((l) => l.split('\t'));
    runners.push({ label: 'go', extOnly: false, out: (i) => out[i]![0]! }, { label: 'go/builder', extOnly: true, out: (i) => out[i]![1]! });
    nativeNested.push({ label: 'go', rows: (i) => splitRows(out[i]![2]) });
  }
  if (HAS_RUST) {
    const runner = rustTarget.emitRunner?.(grammar.goals ? { goals: Object.keys(grammar.goals) } : {}) ?? '';
    if (!runner.includes('\nfn main() {')) throw new Error('rust runner: no main to replace');
    const rsSrc = emitParser(grammar, rustTarget);
    writeFileSync(`${dir}/main.rs`, rsSrc + runner.replace('\nfn main() {', '\n#[allow(dead_code)]\nfn runner_main() {') + rustProbe(rsSrc));
    cachedRustc([...RUSTC_LINTS, `${dir}/main.rs`, '-o', `${dir}/pr`], { stdio: 'pipe' });
    const out = lines(`${dir}/pr`, rustPayload).map((l) => l.split('\t'));
    runners.push({ label: 'rust', extOnly: false, out: (i) => out[i]![0]! });
    nativeNested.push({ label: 'rust', rows: (i) => splitRows(out[i]![1]) });
  }

  const before = failures;
  // The nested rows (TS): each against the row oracle on the final text.
  let nestedRows = 0, nativeRows = 0;
  if (oracle.__oracleRow) {
    for (let i = 0; i < sessions.length; i++) {
      const text = finalText(sessions[i]!), how = sessions[i]!.batches.length ? 'edit' : 'fresh';
      for (const w of [false, true]) {
        const label = `${g.name}/ts${w ? '/builder' : ''}/nested/${how}`;
        for (const [s0, end, ext, key, node] of nestedOf(sessions[i]!, w)) {
          nestedRows++;
          let o: [number, number, string] | null;
          try { o = oracle.__oracleRow(text, s0, key); } catch (e) { if (String(e).includes('oracle:')) throw e; o = null; }
          const want = o === null ? 'no parse' : `${s0},${o[0]},${o[1]}${w ? '' : ` ${o[2]}`}`;
          const got = `${s0},${end},${ext}${w ? '' : ` ${node}`}`;
          report({ label: '', extOnly: false, out: () => '' }, label, `${text}${how === 'edit' ? `» after ${JSON.stringify(sessions[i]!.batches)}` : ''} (row key ${key})`, want, got);
        }
      }
      // Go's and Rust's nested rows (Go: the direct engine's Doc; Rust: Doc<CstBuilder>): the same rows as the
      // TypeScript Doc's, each against the row oracle, its node compared as a value (two JSON spellings of one CST).
      for (const nt of nativeNested) {
        const label = `${g.name}/${nt.label}/nested/${how}`, at = `${text}${how === 'edit' ? `» after ${JSON.stringify(sessions[i]!.batches)}` : ''}`;
        // (their node spans are UTF-8 byte offsets, the oracle's UTF-16 ones: theirs are mapped)
        const u16 = new Map<number, number>();
        for (let k = 0, b = 0; k <= text.length; k++) { u16.set(b, k); const c = text.codePointAt(k); if (c === undefined) break; b += c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4; if (c >= 0x10000) { k++; } }
        const toU16 = (x: unknown): unknown => (Array.isArray(x) ? x.map(toU16) : x !== null && typeof x === 'object' ? Object.fromEntries(Object.entries(x).map(([k, y]) => [k, (k === 'offset' || k === 'end') && typeof y === 'number' ? (u16.get(y) ?? -1) : toU16(y)])) : x);
        const gr = nt.rows(i), canon = (j: string, go = false): string => JSON.stringify(sortKeys(go ? toU16(JSON.parse(j)) : JSON.parse(j)));
        report({ label: '', extOnly: false, out: () => '' }, `${label}/rows`, at, nestedOf(sessions[i]!, false).map((r) => r.slice(0, 4).join(',')).join(';'), gr.map((r) => r.slice(0, 4).join(',')).join(';'));
        for (const [s0, end, ext, key, node] of gr) {
          nativeRows++;
          let o: [number, number, string] | null;
          try { o = oracle.__oracleRow(text, s0, key); } catch (e) { if (String(e).includes('oracle:')) throw e; o = null; }
          report({ label: '', extOnly: false, out: () => '' }, label, `${at} (row key ${key})`, o === null ? 'no parse' : `${s0},${o[0]},${o[1]} ${canon(o[2])}`, `${s0},${end},${ext} ${canon(node, true)}`);
        }
      }
    }
  } else {
    // (a grammar without the row oracle has no nested rows: Go and Rust must record none either)
    for (const nt of nativeNested) for (let i = 0; i < sessions.length; i++) if (nt.rows(i).length > 0) report({ label: '', extOnly: false, out: () => '' }, `${g.name}/${nt.label}/nested`, finalText(sessions[i]!), 'no nested row', `${nt.rows(i).length} nested rows`);
  }

  const xfail = EXPECTED_FAIL.filter((x) => x.grammar === g.name);
  let ents = 0, past = 0, known = 0;
  for (let i = 0; i < sessions.length; i++) {
    const w = want[i]!, text = finalText(sessions[i]!);
    ents += countEnts(w);
    for (const e of w === '-' ? [] : w.split(';')) { const [, b, x] = e.split(',').map(Number); if (x! > b!) past++; }
    const how = sessions[i]!.batches.length ? 'edit' : 'fresh';
    for (const r of runners) {
      const got = r.out(i);
      // Rejected (the Go builder Doc reports a rejection as no entries) where the oracle accepts.
      const rejected = got === '-' || (got === '' && w !== '');
      if (rejected && w !== '-' && xfail.some((x) => x.applies(text))) { known++; continue; }
      report(r, `${g.name}/${r.label}/${how}`, `${text}${how === 'edit' ? `» after ${JSON.stringify(sessions[i]!.batches)}` : ''}`, w, got);
    }
  }
  for (const x of xfail) {
    if (known > 0) console.log(`  (expected failure, owed: ${g.name}: ${known} parses rejected — ${x.reason})`);
    else { failures++; console.log(`  ✗ ${g.name}: expected failure no longer happens (${x.reason}) — remove its EXPECTED_FAIL entry`); }
  }
  compared += sessions.length * runners.length;
  entriesCompared += ents * runners.length;
  nestedCompared += nestedRows + nativeRows;
  console.log(`  ${failures === before ? '✓' : '✗'} ${g.name}: ${sessions.length} inputs (${sessions.length - srcs.length} edit sessions), ${ents} entries (${past} look past their last token) × ${runners.map((r) => r.label).join(', ')}${nestedRows ? `, ${nestedRows} nested rows (ts, ts/builder)${nativeRows ? `, ${nativeRows} (${nativeNested.map((n) => n.label).join(' + ')})` : ''}` : ''}${failures === before ? ' — every extent ≡ oracle' : ` — ${failures - before} mismatches`}`);
}

console.log(`\nlook-extent: ${compared} parses compared, ${entriesCompared} entry extents, ${nestedCompared} nested rows${failures ? `, ${failures} MISMATCH` : ', all ≡ the oracle'}`);
process.exit(failures ? 1 : 0);
