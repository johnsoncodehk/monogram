// Gate `emit-parity/bad-input`: no text makes a public function of an emitted parser panic, and each says what the
// interpreter says of it. One table: every entry point that takes a text (TypeScript, Go, Rust, the typed Rust AST), on texts
// the lexer refuses, the parser refuses, nested past the limit, very long, empty, and with a non-ASCII character before the
// error (an offset counts UTF-16 units in TypeScript, bytes in Go and Rust).
// What it catches: a parse entry that panics on a lexer error (every one did in Go and Rust until 2026-12), a target whose
// error has another place or other words, an offset in the wrong unit, a walk that recurses with the tree.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { emitParser, goTarget, rustTarget, tsTarget } from '../src/emit.ts';
import { createParser } from '../src/interpreter/interpreter.ts';
import type { Grammar } from '../src/grammar/types.ts';
import { cachedGoBuild, cachedRustc } from './build-cache.ts';
import templatejs from './fixtures/templatejs.ts';
import regexjs from './fixtures/regexjs.ts';
import arrowdef from './fixtures/arrowdef.ts';
import yaml from '../yaml.ts';
import gitconfig from '../gitconfig.ts';
import { SMALL_TOKS } from '../src/targets/target-ts.ts';
import namedcalc from './fixtures/shape-namedcalc.ts';
import { LEAF_TOKS, TEXT_BYTES } from '../src/ir/reject-family.ts';
import { FARTHEST_HINT, parseErr } from './portable-harness.ts';
import { scratchDir } from './scratch.ts';

const LONG = 100_000, x = (s: string, n = LONG): string => s.repeat(n);
type Said = string;   // 'ok', or `<offset> <message>`
type Row = [string, Said, Said?, Said?];   // a text, what each function says of it, what tokenize does where that is not the same, and total parsing's `strict` (where the parse stopped)
const DEEP = (at: number): Said => `${at} Parse error at offset ${at}: unexpected nesting: deeper than 145 levels`;
// Texts of both grammars, then the ones only templatejs has tokens for. The interpreter says what each must give, except where
// the row says it: the interpreter has no nesting limit, and reads a long text slowly.
const COMMON: (string | Row)[] = ['', ' ', 'a;', '1 + 2 * 3;', 'a b', 'a + ;', '(', ')', 'a; #', '#', '\0', 'é; é é;', 'é; #', '𝒳', '😀', 'é; x😀', 'a; 𝒳𝒳; b b', '\ufeff',
  [x('('), DEEP(146)], [x('(', 146), DEEP(146)], x('(', 145), [`${x('(')}a${x(')')};`, DEEP(146)], `${x('(', 144)}a${x(')', 144)};`, [`${x('-')}a;`, DEEP(146)],
  [`${x('a + ')}a;`, 'ok'], [x('a;'), 'ok'], [`${x('a;')}a b`, `${2 * LONG + 2} Parse error at offset ${2 * LONG + 2}: unexpected 'b'`, undefined, `${2 * LONG} Parse error at offset ${2 * LONG}: unexpected 'a' after successful parse`]];
// (its half has more templates open than the 8 bits a document's lexer state has for them)
const DEEP_HALVES = `${x('`x${', 257)}q${x('}y`', 257)};`.padEnd(2 * 4 * 257);
const TEMPLATES: typeof COMMON = [[DEEP_HALVES, DEEP(580)], '`', 'a; `x', 'é; `a${ b', '`a${ `b', '`a${b}`;', 'a; "x', '`${ b b }`;', 'é + `é${ #', [x('`${'), DEEP(435)], [`a${x('.b')};`, 'ok'], [`a${x('()')};`, 'ok']];

const bytes = (src: string, at: number): number => Buffer.byteLength(src.slice(0, at));
/** What each text must give, in UTF-16 units: the row's word, or the interpreter's primary error. */
const expected = (g: Grammar, rows: typeof COMMON): Row[] => { const p = createParser(g); return rows.map((r) => {
  if (typeof r !== 'string') return r;
  try { p.parse(r); return [r, 'ok']; } catch (e) { const [m, stopped] = [parseErr(e).replace(FARTHEST_HINT, ''), (e as { stopped?: string }).stopped].map((t) => t && (`${/ at offset (\d+)/.exec(t)![1]} ${t}` as Said)); return [r, m!, undefined, stopped]; }
}); };
/** The same in bytes. */
const inBytes = ([src, said]: Row): Said => (said === 'ok' ? said : said.replace(/^\d+/, (n) => `${bytes(src, Number(n))}`).replace(/ at offset (\d+)/, (_, n: string) => ` at offset ${bytes(src, Number(n))}`));
const lexed = (said: Said): Said => (/^\d+ Parse error/.test(said) ? 'ok' : said);

let rows = 0; const bad: string[] = [];
/** `out`: a line `<function>\t<input>\t<what it said>` for each. A function named `lex …` runs the lexer alone. */
function compare(target: string, table: Row[], out: string, utf8: boolean): void {
  const inputs = table.map((r) => r[0]), want = table.map((r) => (utf8 ? inBytes(r) : r[1]));
  const lines = out.trimEnd().split('\n').map((l) => l.split('\t')), fns = new Set(lines.map((l) => l[0]!));
  if (lines.length !== fns.size * inputs.length) bad.push(`${target}: ${lines.length} answers of ${fns.size} functions to ${inputs.length} texts: ${lines.at(-1)}`);
  for (const [fn, i, said] of lines) {
    rows++;
    const [, , alone, stop] = table[Number(i)]!, w = alone !== undefined && /tokenize$/i.test(fn!) ? (utf8 ? inBytes([inputs[Number(i)]!, alone]) : alone) : fn!.startsWith('lex ') ? lexed(want[Number(i)]!) : stop !== undefined && /total/i.test(fn!) ? (utf8 ? inBytes([inputs[Number(i)]!, stop]) : stop) : want[Number(i)]!;
    if (said !== JSON.stringify(w)) bad.push(`${target} ${fn} on ${JSON.stringify(inputs[Number(i)]!.slice(0, 40))}: ${said!.slice(0, 200)}, expected ${JSON.stringify(w)}`);
  }
}
const TMP = scratchDir('bad-input'), dir = (n: string): string => { mkdirSync(join(TMP, n), { recursive: true }); return join(TMP, n); };
const TABLE = expected(templatejs, [...COMMON, ...TEMPLATES]);
// A slash the lexer reads as a regular expression where the parser needs a division: the parse asks for the text's tokens again, and the
// error is that of the tokens it ends with. tokenize has no parser to ask it: its word is the row's third.
const AT = (at: number, c: string): Said => `${at} Unexpected character at offset ${at}: '${c}'`;
// (its half has more parens open than 16 bits hold, and what stands before the outermost one says what the slash is)
const OPEN_HALVES = ((r: string) => `if ${x('(', 65540)}`.padStart(r.length) + r)(`q${x(')', 65540)} /a/.b;`);
const SLASHES: Row[] = expected(regexjs, [[OPEN_HALVES, DEEP(155)], 'return /b+c/ 1;', 'return /b;"/ 1;', 'return /"/ + "a;', 'return /f("/ + ")/a;', 'return /é("/ + ")/a; "', 'return /b;"/ 1; "x', 'return /b/ c d;', 'return /b;c/ 1; #'])
  .map(([s, said, , stop]) => [s, said, ({ 'return /b;"/ 1;': 'ok', 'return /f("/ + ")/a;': AT(15, '"'), 'return /é("/ + ")/a; "': 'ok', 'return /b;"/ 1; "x': AT(16, '"') } as Record<string, Said>)[s], stop]);
const send = (inputs: string[]): string => `${inputs.map((s) => Buffer.byteLength(s)).join(' ')}\n${inputs.join('')}`;

// ── TypeScript ──
for (const [name, grammar, table] of [['ts', templatejs, TABLE], ['ts-slashes', regexjs, SLASHES]] as const) {
  const file = join(TMP, `${name}.ts`);
  writeFileSync(file, emitParser(grammar, tsTarget, { recovery: true }));
  const m = await import(pathToFileURL(file).href);
  const thrown = (f: () => unknown): Said => { try { f(); return 'ok'; } catch (e) { return e instanceof SyntaxError ? `${(e as SyntaxError & { offset: number }).offset} ${e.message}` : `THROWN ${String(e)}`; } };
  const kept = (e: { offset: number; message: string } | null | undefined): Said => (e ? `${e.offset} ${e.message}` : 'ok');
  const strict = (e?: { offset: number; message: string }): Said => (e ? `${e.offset} ${/ at offset \d+/.test(e.message) ? '' : `Parse error at offset ${e.offset}: `}${e.message}` : 'ok');
  const fns: Record<string, (s: string) => Said> = {
    parse: (s) => thrown(() => m.parse(s)),
    parseWith: (s) => thrown(() => m.parseWith(s, m.cstBuilder)),
    'lex tokenize': (s) => thrown(() => m.tokenize(s)),
    'lex createDoc': (s) => kept(m.createDoc(s).lexError()),
    'lex createDoc.edit': (s) => { const d = m.createDoc(''); d.edit([{ start: 0, end: 0, text: s }]); return kept(d.lexError()); },
    // (an edit list whose first state does not lex: only the text it leaves counts)
    'lex createDoc.edit detour': (s) => { const d = m.createDoc(''); d.edit([{ start: 0, end: 0, text: '#' }, { start: 1, end: 1, text: s }, { start: 0, end: 1, text: '' }]); return kept(d.lexError()); },
    parseTotal: (s) => strict(m.parseTotal(s, m.cstBuilder).strict),
    createTotalDoc: (s) => strict(m.createTotalDoc(s).strict()),
  };
  compare(name, table, Object.entries(fns).flatMap(([n, f]) => table.map(([s], i) => { let said: Said; try { said = f(s); } catch (e) { said = `THROWN ${String(e)}`; } return `${n}\t${i}\t${JSON.stringify(said)}`; })).join('\n'), false);
}

// A text whose tokens fill the TypeScript parser's array to the last one: the mark that the run for the place puts behind them (place.algo.ts)
// makes it grow, and the run must read the new array. Without that `[` is the place, not the end.
{
  const file = join(TMP, 'gitconfig.ts'), { parse } = (writeFileSync(file, emitParser(gitconfig, tsTarget, {})), await import(pathToFileURL(file).href)), want = createParser(gitconfig);
  const said = (f: (s: string) => unknown, s: string): string => { try { f(s); return 'ok'; } catch (e) { return `${(e as { offset?: number }).offset} ${(e as Error).message.replace(FARTHEST_HINT, '')}`; } };
  for (const n of [-1, 0, 1]) {
    const lines = Math.floor(SMALL_TOKS / 3), s = '[a]\n'.repeat(lines) + '['.repeat(SMALL_TOKS - 3 * lines + n), got = said(parse, s), exp = said((x) => want.parse(x), s); rows++;
    if (got !== exp) bad.push(`ts gitconfig, a text of ${SMALL_TOKS + n} tokens: ${got}, the interpreter ${exp}`);
  }
}

// A list of edits that passes a text that does not lex, on an indent grammar, whose document keeps the lexer's state at each token: what is
// lexed afresh then is what a new document has (validate), and the next edit reads it.
{
  const file = join(TMP, 'yaml.ts');
  writeFileSync(file, emitParser(yaml, tsTarget, {}));
  const d = (await import(pathToFileURL(file).href)).createDoc('a:\n  - b\n', { validate: true });
  const answers = [[{ start: 0, end: 0, text: '"' }, { start: 0, end: 1, text: '' }], [{ start: 9, end: 9, text: '  - c\n' }]].map((list) => { d.edit(list); const a = d.align(); return d.root() !== null && a.streamEq && a.treeEq; });
  rows += answers.length;
  if (!answers.every(Boolean)) bad.push(`ts yaml document after a list of edits whose first text does not lex: ${answers}`);
}

// A text of more tokens or bytes than a Go or Rust tree can hold (src/ir/reject-family.ts), on parsers whose limits are made 64 tokens and
// 200 bytes: the text is refused at its first token or byte too many, whatever comes after it. (TypeScript's tree has no such limit.)
const TOKS = 64, BYTES = 200;
const small = (source: string): string => {
  for (const [most, to] of [[LEAF_TOKS, TOKS], [TEXT_BYTES, BYTES]]) { if (!source.includes(`${most}`)) throw new Error(`no limit ${most} to lower`); source = source.replaceAll(`${most}`, `${to}`); }
  return source;
};
const FULL = (at: number): Said => `${at} Too many tokens at offset ${at}: a tree holds ${TOKS} at most`, TOO_LONG = (at: number): Said => `${at} Text too long at offset ${at}: a tree holds ${BYTES} bytes at most`;
// (offsets in UTF-16 units, as in every table here: `compare` turns them into bytes)
const AT_LIMITS: Row[] = [
  [x('a;', 32), 'ok'], [`${x('a;', 32)}a`, FULL(64)], [x('a;', 90), FULL(64)], [x('é;', 33), FULL(64)], [x('(', 70), FULL(64)],
  // a lexer error before the first token too many, in its place, and behind it
  [`#${x('a;', 40)}`, "0 Unexpected character at offset 0: '#'"], [`${x('a;', 32)}#`, "64 Unexpected character at offset 64: '#'"], [`${x('a;', 33)}#`, FULL(64)], [`${x('a;', 32)} a#`, FULL(65)],
  // a text the parser refuses (at `ba`, the 42nd token; the first parse stops before `b`), under and over the limit (`b`, `ba`, `;` at 44 is the 43rd)
  [`${x('a;', 20)}b b${x('a;', 5)}`, "42 Parse error at offset 42: unexpected 'ba'", undefined, "40 Parse error at offset 40: unexpected 'b' after successful parse"], [`${x('a;', 20)}b b${x('a;', 20)}`, FULL(66)],
  // bytes: at the limit, one more, one more inside a character, spaces only, with too many tokens and a lexer error as well
  [`${x('a', BYTES - 1)};`, 'ok'], [`${x('a', BYTES)};`, TOO_LONG(200)], [`a${x('é', 150)}`, TOO_LONG(100)], [x(' ', 300), TOO_LONG(200)], [`#${x('a;', 5000)}`, TOO_LONG(200)],
];
// (62 tokens until the parser needs the slash to be a division, then 68: the 65th is `d`, at 70)
const D = (s = ''): string => `${x('a;', 29)}return /b+c+d/ 1;${s}`;
const SLASHES_AT_LIMITS: Row[] = [
  [`${x('a;', 27)}return /b+c+d/ 1;`, 'ok'], [D(), FULL(70), 'ok'], [D(' b b'), FULL(70), 'ok'], [D('#'), FULL(70), AT(75, '#')], [D('a;'), FULL(70), 'ok'], 
  // (over the limit before any parse asks: the first lex's place)
  [D('a;a;'), FULL(77)], [`${x('a;', 40)}"`, FULL(64)],
  [`${x('a;', 27)}return /b+c+d/ 1;#`, AT(71, '#')], [`${x('a;', 27)}return /b+c+d/ 1; b`, FULL(72), 'ok'], [`${x('a;', 24)}return /b+c+d/ 1; return /b+c/ 1;`, FULL(79), 'ok'],
];

// ── Go ──
go('go', emitParser(templatejs, goTarget, { recovery: true }), TABLE);
go('go-full', small(emitParser(templatejs, goTarget, { recovery: true })), AT_LIMITS);
go('go-slashes', emitParser(regexjs, goTarget, { recovery: true }), SLASHES);
go('go-slashes-full', small(emitParser(regexjs, goTarget, { recovery: true })), SLASHES_AT_LIMITS);
function go(name: string, source: string, table: Row[]): void {
  const d = dir(name); dir(`${name}/parser`);
  writeFileSync(join(d, 'go.mod'), 'module consumer\n\ngo 1.21\n');
  writeFileSync(join(d, 'parser/parser.go'), source);
  writeFileSync(join(d, 'main.go'), `package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"
	"unicode/utf8"

	"consumer/parser"
)

func returned(err error) string {
	if err == nil { return "ok" }
	var e *parser.SyntaxError
	if !errors.As(err, &e) { return "NOT A SyntaxError " + err.Error() }
	return kept(e)
}
func kept(e *parser.SyntaxError) string {
	if e == nil { return "ok" }
	return fmt.Sprint(e.Offset, " ", e.Message)
}
func strict(e *parser.Diagnostic) string {
	if e == nil { return "ok" }
	if strings.Contains(e.Message, " at offset ") { return fmt.Sprint(e.Offset, " ", e.Message) }
	return fmt.Sprint(e.Offset, " Parse error at offset ", e.Offset, ": ", e.Message)
}

func main() {
	in := bufio.NewReader(os.Stdin)
	head, _ := in.ReadString('\\n')
	var srcs []string
	for _, n := range strings.Fields(head) {
		k, _ := strconv.Atoi(n)
		b := make([]byte, k)
		io.ReadFull(in, b)
		srcs = append(srcs, string(b))
	}
	fns := []struct { name string; f func(string) string }{
		{"SlimJSONWith", func(s string) string { b := &parser.SlimBuilder{}; h, err := parser.ParseWith(s, b); if err == nil && !strings.HasSuffix(parser.SlimJSONWith(b, h), "}") { return "no JSON" }; return returned(err) }},
		{"CstJSONWith", func(s string) string { b := &parser.CstBuilder{}; h, err := parser.ParseWith(s, b); if err == nil && !strings.HasSuffix(parser.CstJSONWith(b, h), "}") { return "no JSON" }; return returned(err) }},
		{"ParseWith", func(s string) string { _, err := parser.ParseWith(s, &parser.CstBuilder{}); return returned(err) }},
		{"ParseWith slim", func(s string) string { _, err := parser.ParseWith(s, &parser.SlimBuilder{}); return returned(err) }},
		{"lex Tokenize", func(s string) string { _, err := parser.Tokenize(s); return returned(err) }},
		{"lex NewDoc", func(s string) string { return kept(parser.NewDoc(s).LexError()) }},
		{"lex NewDocWith", func(s string) string { return kept(parser.NewDocWith(s, &parser.SlimBuilder{}).LexError()) }},
		{"lex Doc.Edit", func(s string) string { d := parser.NewDoc(""); d.Edit([]parser.Edit{{Start: 0, End: 0, Text: s}}); return kept(d.LexError()) }},
		{"ParseTotal", func(s string) string { _, ok, errs, e := parser.ParseTotal(s, &parser.CstBuilder{}); if !ok && e == nil { e = &errs[0] }; return strict(e) }},
		{"NewTotalDoc", func(s string) string { d := parser.NewTotalDoc(s); e := d.Strict(); if _, _, ok := d.Tree(); !ok && e == nil { e = &d.Errors()[0] }; return strict(e) }},
		// (an edit list whose first state does not lex: only the text it leaves counts)
		{"lex Doc.Edit detour", func(s string) string { d := parser.NewDoc(""); d.Edit([]parser.Edit{{Start: 0, End: 0, Text: "#"}, {Start: 1, End: 1, Text: s}, {Start: 0, End: 1, Text: ""}}); return kept(d.LexError()) }},
		// (... whose first state has more tokens than the lowered limit, then the same with the text's own error or none behind it)
		{"lex Doc.Edit crowd", func(s string) string {
			d := parser.NewDoc(s); d.SetValidate(true); k := strings.Repeat("(", ${TOKS + 6})
			for i := 0; i < 2; i++ {
				d.Edit([]parser.Edit{{Start: 0, End: 0, Text: k}, {Start: 0, End: len(k), Text: ""}})
				if a := d.Align(); a == nil || a.StreamEq == nil || !*a.StreamEq || a.TreeEq != nil && !*a.TreeEq { return "the edited document is not a fresh one" }
			}
			return kept(d.LexError())
		}},
		// (typed in two halves; then all of it taken out again)
		{"lex Doc.Edit halves", func(s string) string {
			m := len(s) / 2
			for m < len(s) && !utf8.RuneStart(s[m]) { m++ }
			d := parser.NewDoc(s[:m]); d.Edit([]parser.Edit{{Start: m, End: m, Text: s[m:]}}); said := kept(d.LexError())
			d.Edit([]parser.Edit{{Start: 0, End: len(s), Text: "a;"}})
			if d.LexError() != nil || d.Root() < 0 { return "no tree after the text is gone" }
			return said
		}},
		{"TotalDoc.Edit halves", func(s string) string {
			m := len(s) / 2
			for m < len(s) && !utf8.RuneStart(s[m]) { m++ }
			d := parser.NewTotalDoc(s[:m]); d.SetValidate(true); d.Edit([]parser.Edit{{Start: m, End: m, Text: s[m:]}}); e := d.Strict()
			if a := d.Align(); a == nil || a.StreamEq == nil || !*a.StreamEq || a.TreeEq != nil && !*a.TreeEq { return "the edited document is not a fresh one" }
			if _, _, ok := d.Tree(); !ok && e == nil { e = &d.Errors()[0] }
			said := strict(e)
			d.Edit([]parser.Edit{{Start: 0, End: len(s), Text: "a;"}})
			if len(d.Errors()) > 0 { return "errors after the text is gone" }
			return said
		}},
	}
	for _, fn := range fns {
		for i, s := range srcs {
			func() {
				defer func() { if r := recover(); r != nil { j, _ := json.Marshal(fmt.Sprint("PANIC ", r)); fmt.Printf("%s\\t%d\\t%s\\n", fn.name, i, j) } }()
				said := fn.f(s)
				var b strings.Builder
				e := json.NewEncoder(&b)
				e.SetEscapeHTML(false)
				e.Encode(said)
				fmt.Printf("%s\\t%d\\t%s\\n", fn.name, i, strings.TrimSpace(b.String()))
			}()
		}
	}
}
`);
  cachedGoBuild(['-o', 'consumer', '.'], { cwd: d });
  compare(name, table, canonical(execFileSync(join(d, 'consumer'), { input: send(table.map((r) => r[0])), encoding: 'utf8', maxBuffer: 1 << 28 })), true);
}
// (a JSON string's escapes are each writer's own: read and written again)
function canonical(out: string): string { return out.trimEnd().split('\n').map((l) => { const [f, i, s] = l.split('\t'); return `${f}\t${i}\t${JSON.stringify(JSON.parse(s!))}`; }).join('\n'); }

// ── Rust: the CST parser, then the typed AST's ──
const RUST_MAIN = (fns: string): string => `
fn said(e: Option<&SyntaxError>) -> String { match e { None => "ok".to_string(), Some(e) => format!("{} {}", e.offset, e.message) } }
fn main() {
    let mut all = String::new();
    std::io::Read::read_to_string(&mut std::io::stdin(), &mut all).unwrap();
    std::panic::set_hook(Box::new(|_| {}));
    let (head, mut rest) = all.split_once('\\n').unwrap();
    let mut srcs: Vec<&str> = Vec::new();
    for n in head.split(' ') { let (s, r) = rest.split_at(n.parse().unwrap()); srcs.push(s); rest = r; }
    let fns: Vec<(&str, fn(&str) -> String)> = vec![
${fns}    ];
    for (name, f) in fns {
        for (i, s) in srcs.iter().enumerate() {
            let r = std::panic::catch_unwind(|| f(s)).unwrap_or_else(|e| format!("PANIC {}", e.downcast_ref::<String>().cloned().or(e.downcast_ref::<&str>().map(|s| s.to_string())).unwrap_or_default()));
            let q: String = r.chars().map(|c| match c { '"' => "\\\\\\"".to_string(), '\\\\' => "\\\\\\\\".to_string(), c if (c as u32) < 32 => format!("\\\\u{:04x}", c as u32), c => c.to_string() }).collect();
            println!("{}\\t{}\\t\\"{}\\"", name, i, q);
        }
    }
}
`;
function rust(name: string, source: string, fns: string, table: Row[]): void {
  const d = dir(name), file = join(d, 'main.rs'), bin = join(d, 'main');
  writeFileSync(file, source + RUST_MAIN(fns));
  cachedRustc(['-A', 'warnings', '-C', 'opt-level=1', '--edition', '2021', file, '-o', bin], { timeout: 600_000 });
  compare(name, table, canonical(execFileSync(bin, { input: send(table.map((r) => r[0])), encoding: 'utf8', maxBuffer: 1 << 28 })), true);
}
const STRICT = '|e| if e.message.contains(" at offset ") { format!("{} {}", e.offset, e.message) } else { format!("{} Parse error at offset {}: {}", e.offset, e.offset, e.message) }';
const RUST_FNS = `
        ("parse_with", |s| said(parse_with(s, &mut CstBuilder::default()).err().as_ref())),
        ("slim_json_with", |s| { let mut b = SlimBuilder::default(); match parse_with(s, &mut b) { Ok(h) => { assert!(slim_json_with(&b, h).ends_with('}')); "ok".to_string() } Err(e) => said(Some(&e)) } }),
        ("cst_json_with", |s| { let mut b = CstBuilder::default(); match parse_with(s, &mut b) { Ok(h) => { assert!(cst_json_with(&b, h).ends_with('}')); "ok".to_string() } Err(e) => said(Some(&e)) } }),
        ("parse_with slim", |s| said(parse_with(s, &mut SlimBuilder::default()).err().as_ref())),
        ("lex tokenize", |s| said(tokenize(s).err().as_ref())),
        ("lex Doc::new", |s| { let d: Doc = Doc::new(s.to_string()); said(d.lex_error()) }),
        ("lex Doc::edit", |s| { let mut d: Doc = Doc::new(String::new()); d.edit(&[Edit { start: 0, end: 0, text: s.to_string() }]); said(d.lex_error()) }),
        ("parse_total", |s| { let (h, errs, e) = parse_total(s, &mut CstBuilder::default()); e.as_ref().or(if h.is_none() { errs.first() } else { None }).map_or("ok".to_string(), ${STRICT}) }),
        ("TotalDoc::new", |s| { let mut d = TotalDoc::new(s.to_string()); total_said(&mut d).as_ref().map_or("ok".to_string(), ${STRICT}) }),
        // (an edit list whose first state does not lex: only the text it leaves counts)
        ("lex Doc::edit detour", |s| { let mut d: Doc = Doc::new(String::new()); d.edit(&[Edit { start: 0, end: 0, text: "#".to_string() }, Edit { start: 1, end: 1, text: s.to_string() }, Edit { start: 0, end: 1, text: String::new() }]); said(d.lex_error()) }),
        // (... whose first state has more tokens than the lowered limit, then the same with the text's own error or none behind it)
        ("lex Doc::edit crowd", |s| { let mut d: Doc = Doc::new(s.to_string()); d.set_validate(true); let k = "(".repeat(${TOKS + 6});
            for _ in 0..2 { d.edit(&[Edit { start: 0, end: 0, text: k.clone() }, Edit { start: 0, end: k.len(), text: String::new() }]);
                if !d.alignment().map_or(false, |a| a.stream_eq == Some(true) && a.tree_eq != Some(false)) { return "the edited document is not a fresh one".to_string(); } }
            said(d.lex_error()) }),
        // (typed in two halves; then all of it taken out again)
        ("lex Doc::edit halves", |s| { let m = half(s); let mut d: Doc = Doc::new(s[..m].to_string()); d.edit(&[Edit { start: m, end: m, text: s[m..].to_string() }]); let r = said(d.lex_error());
            d.edit(&[Edit { start: 0, end: s.len(), text: "a;".to_string() }]); if d.lex_error().is_some() || d.root_handle().is_none() { return "no tree after the text is gone".to_string(); } r }),
        ("TotalDoc::edit halves", |s| { let m = half(s); let mut d = TotalDoc::new(s[..m].to_string()); d.set_validate(true); d.edit(&[Edit { start: m, end: m, text: s[m..].to_string() }]);
            if !d.alignment().map_or(false, |a| a.stream_eq == Some(true) && a.tree_eq != Some(false)) { return "the edited document is not a fresh one".to_string(); } let r = total_said(&mut d).as_ref().map_or("ok".to_string(), ${STRICT});
            d.edit(&[Edit { start: 0, end: s.len(), text: "a;".to_string() }]); if !d.errors().is_empty() { return "errors after the text is gone".to_string(); } r }),
`;
const TOTAL_SAID = `
fn half(s: &str) -> usize { let mut m = s.len() / 2; while !s.is_char_boundary(m) { m += 1; } m }
fn total_said(d: &mut TotalDoc) -> Option<Diagnostic> { let e = d.strict().cloned(); if e.is_none() && d.tree().is_none() { d.errors().first().cloned() } else { e } }
`;
rust('rust', emitParser(templatejs, rustTarget, { recovery: true }) + TOTAL_SAID, RUST_FNS, TABLE);
rust('rust-full', small(emitParser(templatejs, rustTarget, { recovery: true })) + TOTAL_SAID, RUST_FNS, AT_LIMITS);
rust('rust-slashes', emitParser(regexjs, rustTarget, { recovery: true }) + TOTAL_SAID, RUST_FNS, SLASHES);
rust('rust-slashes-full', small(emitParser(regexjs, rustTarget, { recovery: true })) + TOTAL_SAID, RUST_FNS, SLASHES_AT_LIMITS);
rust('typed rust', emitParser(namedcalc.source, rustTarget, { shape: namedcalc }), `
        ("parse_shape", |s| match parse_shape(s) { Ok(_) => "ok".to_string(), Err(ShapeError::Syntax(e)) => said(Some(&e)), Err(e) => e.to_string() }),
        ("to_json", |s| match parse_shape(s) { Ok(a) => { let j = a.to_json(); if j.starts_with('{') && j.ends_with('}') { "ok".to_string() } else { j } } Err(ShapeError::Syntax(e)) => said(Some(&e)), Err(e) => e.to_string() }),
`, expected(namedcalc.source, COMMON));

// A refused text is parsed again to find its place, with every bracket opened that the first parse passed by. In a nest where each
// opens another such attempt that is each level times the levels under it, unless the count in place-family.ts (PLACE_AGAIN) ends it:
// twice as deep must be about twice the calls (1.6 times; 4.7 without the count).
{
  const calls = (s: string): string => `let __calls = 0; export const calls = (): number => __calls;\n${s.replace(/^((?:export )?function \w+\([^{}\n]*\): [^{}\n]+ )\{/gm, '$1{ __calls++;')}`;
  const file = join(TMP, 'arrowdef.ts');
  writeFileSync(file, calls(emitParser(arrowdef, tsTarget)));
  const m = await import(pathToFileURL(file).href) as { parse(s: string): unknown; calls(): number };
  for (const [open, close] of [['(a = ', ')'], ['(a = f(', '))']] as const) {
    const cost = [12, 24].map((n) => {
      const text = `${x(open, n)}1+ )${x(close, n)};`, at = open.length * n + 3, from = m.calls();
      let said = 'ok';
      try { m.parse(text); } catch (e) { said = parseErr(e); }
      rows++;
      if (said !== `Parse error at offset ${at}: unexpected ')'`) bad.push(`arrowdef: ${open} ${n} deep: ${said}, expected the place ${at}`);
      return m.calls() - from;
    });
    if (cost[0]! < 1000 || cost[1]! > 2.5 * cost[0]!) bad.push(`arrowdef: a refused nest of ${open} 12 and 24 deep takes ${cost.join(' and ')} calls: not linear`);
  }
}

for (const b of bad.slice(0, 40)) console.log(`  ✗ ${b}`);
console.log(`bad input: ${rows} answers of the public functions, ${bad.length} not the interpreter's`);
process.exit(bad.length ? 1 : 0);
