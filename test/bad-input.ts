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
import namedcalc from './fixtures/shape-namedcalc.ts';
import { FARTHEST_HINT, parseErr } from './portable-harness.ts';
import { scratchDir } from './scratch.ts';

const LONG = 100_000, x = (s: string, n = LONG): string => s.repeat(n);
type Said = string;   // 'ok', or `<offset> <message>`
const DEEP = (at: number): Said => `${at} Parse error at offset ${at}: unexpected nesting: deeper than 145 levels`;
// Texts of both grammars, then the ones only templatejs has tokens for. The interpreter says what each must give, except where
// the row says it: the interpreter has no nesting limit, and reads a long text slowly.
const COMMON: (string | [string, Said])[] = ['', ' ', 'a;', '1 + 2 * 3;', 'a b', 'a + ;', '(', ')', 'a; #', '#', '\0', 'é; é é;', 'é; #', '𝒳', '😀', 'é; x😀', 'a; 𝒳𝒳; b b', '\ufeff',
  [x('('), DEEP(146)], [x('(', 146), DEEP(146)], x('(', 145), [`${x('(')}a${x(')')};`, DEEP(146)], `${x('(', 144)}a${x(')', 144)};`, [`${x('-')}a;`, DEEP(146)],
  [`${x('a + ')}a;`, 'ok'], [x('a;'), 'ok'], [`${x('a;')}a b`, `${2 * LONG} Parse error at offset ${2 * LONG}: unexpected 'a' after successful parse`]];
const TEMPLATES: typeof COMMON = ['`', 'a; `x', 'é; `a${ b', '`a${ `b', '`a${b}`;', 'a; "x', '`${ b b }`;', 'é + `é${ #', [x('`${'), DEEP(435)], [`a${x('.b')};`, 'ok'], [`a${x('()')};`, 'ok']];

const bytes = (src: string, at: number): number => Buffer.byteLength(src.slice(0, at));
/** What each text must give, in UTF-16 units: the row's word, or the interpreter's primary error. */
const expected = (g: Grammar, rows: typeof COMMON): [string, Said][] => { const p = createParser(g); return rows.map((r) => {
  if (typeof r !== 'string') return r;
  try { p.parse(r); return [r, 'ok']; } catch (e) { const m = parseErr(e).replace(FARTHEST_HINT, ''); return [r, `${/ at offset (\d+)/.exec(m)![1]} ${m}`]; }
}); };
/** The same in bytes. */
const inBytes = ([src, said]: [string, Said]): Said => (said === 'ok' ? said : said.replace(/^\d+/, (n) => `${bytes(src, Number(n))}`).replace(/ at offset (\d+)/, (_, n: string) => ` at offset ${bytes(src, Number(n))}`));
const lexed = (said: Said): Said => (/^\d+ Parse error/.test(said) ? 'ok' : said);

let rows = 0; const bad: string[] = [];
/** `out`: a line `<function>\t<input>\t<what it said>` for each. A function named `lex …` runs the lexer alone. */
function compare(target: string, table: [string, Said][], out: string, utf8: boolean): void {
  const inputs = table.map((r) => r[0]), want = table.map((r) => (utf8 ? inBytes(r) : r[1]));
  const lines = out.trimEnd().split('\n').map((l) => l.split('\t')), fns = new Set(lines.map((l) => l[0]!));
  if (lines.length !== fns.size * inputs.length) bad.push(`${target}: ${lines.length} answers of ${fns.size} functions to ${inputs.length} texts: ${lines.at(-1)}`);
  for (const [fn, i, said] of lines) {
    rows++;
    const w = fn!.startsWith('lex ') ? lexed(want[Number(i)]!) : want[Number(i)]!;
    if (said !== JSON.stringify(w)) bad.push(`${target} ${fn} on ${JSON.stringify(inputs[Number(i)]!.slice(0, 40))}: ${said!.slice(0, 200)}, expected ${JSON.stringify(w)}`);
  }
}
const TMP = scratchDir('bad-input'), dir = (n: string): string => { mkdirSync(join(TMP, n), { recursive: true }); return join(TMP, n); };
const TABLE = expected(templatejs, [...COMMON, ...TEMPLATES]), INPUTS = TABLE.map((r) => r[0]);
const send = (inputs: string[]): string => `${inputs.map((s) => Buffer.byteLength(s)).join(' ')}\n${inputs.join('')}`;

// ── TypeScript ──
{
  const file = join(TMP, 'parser.ts');
  writeFileSync(file, emitParser(templatejs, tsTarget, { recovery: true }));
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
    parseTotal: (s) => strict(m.parseTotal(s, m.cstBuilder).strict),
    createTotalDoc: (s) => strict(m.createTotalDoc(s).strict()),
  };
  compare('ts', TABLE, Object.entries(fns).flatMap(([n, f]) => INPUTS.map((s, i) => { let said: Said; try { said = f(s); } catch (e) { said = `THROWN ${String(e)}`; } return `${n}\t${i}\t${JSON.stringify(said)}`; })).join('\n'), false);
}

// ── Go ──
{
  const d = dir('go'); dir('go/parser');
  writeFileSync(join(d, 'go.mod'), 'module consumer\n\ngo 1.21\n');
  writeFileSync(join(d, 'parser/parser.go'), emitParser(templatejs, goTarget, { recovery: true }));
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
		{"ParseTotal", func(s string) string { _, _, _, e := parser.ParseTotal(s, &parser.CstBuilder{}); return strict(e) }},
		{"NewTotalDoc", func(s string) string { return strict(parser.NewTotalDoc(s).Strict()) }},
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
  compare('go', TABLE, canonical(execFileSync(join(d, 'consumer'), { input: send(INPUTS), encoding: 'utf8', maxBuffer: 1 << 28 })), true);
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
function rust(name: string, source: string, fns: string, table: [string, Said][]): void {
  const d = dir(name), file = join(d, 'main.rs'), bin = join(d, 'main');
  writeFileSync(file, source + RUST_MAIN(fns));
  cachedRustc(['-A', 'warnings', '-C', 'opt-level=1', '--edition', '2021', file, '-o', bin], { timeout: 600_000 });
  compare(name, table, canonical(execFileSync(bin, { input: send(table.map((r) => r[0])), encoding: 'utf8', maxBuffer: 1 << 28 })), true);
}
const STRICT = '|e| if e.message.contains(" at offset ") { format!("{} {}", e.offset, e.message) } else { format!("{} Parse error at offset {}: {}", e.offset, e.offset, e.message) }';
rust('rust', emitParser(templatejs, rustTarget, { recovery: true }), `
        ("parse_with", |s| said(parse_with(s, &mut CstBuilder::default()).err().as_ref())),
        ("slim_json_with", |s| { let mut b = SlimBuilder::default(); match parse_with(s, &mut b) { Ok(h) => { assert!(slim_json_with(&b, h).ends_with('}')); "ok".to_string() } Err(e) => said(Some(&e)) } }),
        ("cst_json_with", |s| { let mut b = CstBuilder::default(); match parse_with(s, &mut b) { Ok(h) => { assert!(cst_json_with(&b, h).ends_with('}')); "ok".to_string() } Err(e) => said(Some(&e)) } }),
        ("parse_with slim", |s| said(parse_with(s, &mut SlimBuilder::default()).err().as_ref())),
        ("lex tokenize", |s| said(tokenize(s).err().as_ref())),
        ("lex Doc::new", |s| { let d: Doc = Doc::new(s.to_string()); said(d.lex_error()) }),
        ("lex Doc::edit", |s| { let mut d: Doc = Doc::new(String::new()); d.edit(&[Edit { start: 0, end: 0, text: s.to_string() }]); said(d.lex_error()) }),
        ("parse_total", |s| parse_total(s, &mut CstBuilder::default()).2.as_ref().map_or("ok".to_string(), ${STRICT})),
        ("TotalDoc::new", |s| TotalDoc::new(s.to_string()).strict().map_or("ok".to_string(), ${STRICT})),
`, TABLE);
rust('typed rust', emitParser(namedcalc.source, rustTarget, { shape: namedcalc }), `
        ("parse_shape", |s| match parse_shape(s) { Ok(_) => "ok".to_string(), Err(ShapeError::Syntax(e)) => said(Some(&e)), Err(e) => e.to_string() }),
        ("to_json", |s| match parse_shape(s) { Ok(a) => { let j = a.to_json(); if j.starts_with('{') && j.ends_with('}') { "ok".to_string() } else { j } } Err(ShapeError::Syntax(e)) => said(Some(&e)), Err(e) => e.to_string() }),
`, expected(namedcalc.source, COMMON));

for (const b of bad.slice(0, 40)) console.log(`  ✗ ${b}`);
console.log(`bad input: ${rows} answers of the public functions, ${bad.length} not the interpreter's`);
process.exit(bad.length ? 1 : 0);
