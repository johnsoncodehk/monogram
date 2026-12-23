// The Rust spelling of a shape-building parser (emitParser(g, rustTarget, { shape })): the shape's
// construct plans (src/shape/shape-plan.ts, printed through algo-ir) run where the portable engine
// accepts an arm, over a builder (`Ast`) whose handle is a SLOT (`Slot`: the value word, the
// grammar tag, the engine arm, the span and head span, the synthesized attributes), and build the
// shape's AST as TYPED data (src/shape/shape-types.ts): one Copy struct per node kind, `Id<Kind>`
// handles, one Copy enum per union of kinds (a rule that may miss: a `Missing` variant), lists as
// (start, len) into one slab, strings as a source span or an index. Nodes are kept as 32-bit words
// (`Nodes`; nodeLayout below), one storage for all kinds; `Ast::get` reads the words of an id back
// into its kind's struct. No `unsafe`: the words of another tree's id are a wrong node or a panic.
// Nothing is dropped node by node; a losing candidate's nodes stay in the arena, unreferenced
// (the slab and the owned strings are cut back on restore).
//
// Inside the plans every value is ONE WORD (`W`, a NaN-boxed u64): a number is its f64 bits; a node,
// list, string, bool, null, absent or missing value a tagged quiet NaN. The plans are untyped (the
// IR's `val_any`); a node's constructor (`mkN`) converts each field word to the field's derived
// type (FromW), so the AST a caller reads is typed.
//
// Refused at emit time (the typed target builds them not yet, or never): VARIANTS (a Pratt arm
// built under both values of an attribute), a reader-applied top, re-parse on demand, inherited
// context attributes and threads; a cooking function without a Rust definition.
import type { Cx, Fn, R, ShapeLowering } from '../ir/algo-ir.ts';
import { RS_INLINE, rsIdent } from './target-rust.ts';
import { DIRECT_EXTERNS } from '../shape/direct-plan.ts';
import type { ShapePlan } from '../shape/shape-plan.ts';
import type { Shape } from '../shape/shape2-eval.ts';
import { recordKey, shapeTypes, type FieldType, type KindDecl, type ShapeTypes, type TypeRef } from '../shape/shape-types.ts';
/** How long a list is before a copy of it is given room to grow (Ast::w_list_on): what most unions have costs no more than its words. */
const ROOM = 16;

export type RsShape = {
  plan: ShapePlan; types: ShapeTypes; entry: string;
  consts: string[]; constIdx: Map<string, number>;
  kindIdx: Map<string, number>;
  /** Its synthesized attributes do not fit a value's flags (target-rust.ts typedPrattRs: a bool each): the words are kept
   * aside (Ast.wide), the flags hold where, and every arm keeps its slots. */
  wide: boolean;
  /** The arms a printed site finishes from slots, and those it builds from captures (target-rust.ts): theirs are the plans printed. */
  slotArms: Set<number>;
  directArms: Set<number>;
  /** The construct plans' printed names (rsPlanFns). */
  planFns: Set<string>;
};
const J = JSON.stringify;
/** A Rust string literal. */
const rsStr = (s: string): string => J(s).replace(/\\u([0-9a-fA-F]{4})/g, '\\u{$1}');

const RESERVED_TYPES = new Set(['W', 'Id', 'List', 'Str', 'Ast', 'Slot', 'Option', 'Some', 'None', 'Vec', 'String', 'Box', 'Self', 'FromW', 'ToW', 'Json', 'Result', 'Ok', 'Err', 'Builder', 'Parser', 'Tok', 'Token', 'Node', 'Mark', 'Spanned', 'Workspace', 'EntryMeta', 'SyntaxError', 'ShapeError', 'Todo', 'JsonOut', 'JsonFn', 'Kind', 'Nodes', 'OfTag', 'Span', 'Doc', 'CstBuilder', 'SlimBuilder']);
/** The bytes of a string as a Rust byte string literal (UTF-8). */
const rsBytes = (s: string): string => `b"${[...new TextEncoder().encode(s)].map((c) => (c === 0x22 || c === 0x5c ? `\\${String.fromCharCode(c)}` : c >= 0x20 && c < 0x7f ? String.fromCharCode(c) : `\\x${c.toString(16).padStart(2, '0')}`)).join('')}"`;
/** A type name in Rust (a kind, union, enum or record). */
export const rsTy = (n: string): string => { const s = n.replace(/[^A-Za-z0-9_]/g, '_'); return RESERVED_TYPES.has(s) || /^[0-9]/.test(s) ? `${s}_` : rsIdent(s); };
/** A field name in Rust. */
export const rsField = (n: string): string => { const s = n.replace(/[A-Z]/g, (m) => '_' + m.toLowerCase()).replace(/[^A-Za-z0-9_]/g, '_'); return rsIdent(s); };

/** The Rust definitions of the cooking functions (src/shape/shape-cook.ts is the reference): `&str` -> W. */
const RS_COOKS: Record<string, string> = {
  numberValue: `fn cook_number_value(&mut self, s: &str) -> W {
        let t: String = s.chars().filter(|&c| c != '_').collect();
        let radix = |d: &str, r: u32| -> f64 { d.chars().fold(0f64, |a, c| a * r as f64 + c.to_digit(r).unwrap_or(0) as f64) };
        let b = t.as_bytes();
        let x = if b.len() > 1 && b[0] == b'0' && (b[1] | 0x20) == b'x' { radix(&t[2..], 16) }
            else if b.len() > 1 && b[0] == b'0' && (b[1] | 0x20) == b'o' { radix(&t[2..], 8) }
            else if b.len() > 1 && b[0] == b'0' && (b[1] | 0x20) == b'b' { radix(&t[2..], 2) }
            else if b.len() > 1 && b[0] == b'0' && b[1..].iter().all(|c| (b'0'..=b'7').contains(c)) { radix(&t[1..], 8) }
            else { t.parse::<f64>().unwrap_or(f64::NAN) };
        w_num(x)
    }`,
  tsNumericText: `fn cook_ts_numeric_text(&mut self, s: &str) -> W { if num_is_canonical(s.as_bytes()) { return self.w_text(s); } let x = f64::from_bits(self.cook_number_value(s)); let t = js_num_str(x); self.w_own(t) }`,
  tsNumericLiteralFlags: `fn cook_ts_numeric_literal_flags(&mut self, s: &str) -> W {
        let b = s.as_bytes();
        if num_is_canonical(b) { return W_ABSENT; }
        let mut f = 0u32;
        let pre = |c: u8| b.len() > 1 && b[0] == b'0' && (b[1] | 0x20) == c;
        if pre(b'x') { f |= 64; } else if pre(b'b') { f |= 128; } else if pre(b'o') { f |= 256; }
        else if b.len() > 1 && b[0] == b'0' && b[1..].iter().all(|c| (b'0'..=b'7').contains(c)) { f |= 32; }
        else { if b.len() > 1 && b[0] == b'0' && b[1].is_ascii_digit() { f |= 8192; } if b.iter().any(|&c| c == b'e' || c == b'E') { f |= 16; } }
        if b.contains(&b'_') { f |= 512; }
        if f == 0 { W_ABSENT } else { w_num(f as f64) }
    }`,
  tsBigIntText: `fn cook_ts_big_int_text(&mut self, s: &str) -> W { if s.contains('_') { let t = s.replace('_', ""); self.w_own(t) } else { self.w_text(s) } }`,
  identifierName: `fn cook_identifier_name(&mut self, s: &str) -> W {
        if !s.contains('\\\\') { return self.w_text(s); }
        let mut out = String::new(); let mut units: Vec<u16> = Vec::new();
        let b = s.as_bytes(); let mut i = 0;
        while i < b.len() {
            if b[i] == b'\\\\' && b.get(i + 1) == Some(&b'u') {
                let (cp, n) = if b.get(i + 2) == Some(&b'{') { let close = s[i..].find('}').unwrap() + i; (u32::from_str_radix(&s[i + 3..close], 16).unwrap_or(0xFFFD), close + 1 - i) } else { (u32::from_str_radix(&s[i + 2..i + 6], 16).unwrap_or(0xFFFD), 6) };
                push_unit(&mut out, &mut units, cp); i += n;
            } else { flush_units(&mut out, &mut units); let c = s[i..].chars().next().unwrap(); out.push(c); i += c.len_utf8(); }
        }
        flush_units(&mut out, &mut units);
        self.w_own(out)
    }`,
  stringValue: `fn cook_string_value(&mut self, s: &str) -> W {
        let body = &s[1..s.len() - 1];
        if !body.contains('\\\\') { return self.w_text(body); }
        let mut out = String::new(); let mut units: Vec<u16> = Vec::new();
        let b = body.as_bytes(); let mut i = 0;
        while i < b.len() {
            if b[i] != b'\\\\' { flush_units(&mut out, &mut units); let e = body[i..].find('\\\\').map_or(body.len(), |j| i + j); out.push_str(&body[i..e]); i = e; continue; }
            i += 1;
            let c = body[i..].chars().next().unwrap();
            match c {
                'n' => { flush_units(&mut out, &mut units); out.push('\\n'); i += 1; }
                't' => { flush_units(&mut out, &mut units); out.push('\\t'); i += 1; }
                'r' => { flush_units(&mut out, &mut units); out.push('\\r'); i += 1; }
                'b' => { flush_units(&mut out, &mut units); out.push('\\u{8}'); i += 1; }
                'f' => { flush_units(&mut out, &mut units); out.push('\\u{c}'); i += 1; }
                'v' => { flush_units(&mut out, &mut units); out.push('\\u{b}'); i += 1; }
                '\\r' => { i += 1; if b.get(i) == Some(&b'\\n') { i += 1; } }
                '\\n' | '\\u{2028}' | '\\u{2029}' => { i += c.len_utf8(); }
                'x' => { let v = u32::from_str_radix(&body[i + 1..i + 3], 16).unwrap_or(0xFFFD); push_unit(&mut out, &mut units, v); i += 3; }
                'u' => {
                    if b.get(i + 1) == Some(&b'{') { let close = body[i..].find('}').unwrap() + i; let v = u32::from_str_radix(&body[i + 2..close], 16).unwrap_or(0xFFFD); push_unit(&mut out, &mut units, v); i = close + 1; }
                    else { let v = u32::from_str_radix(&body[i + 1..i + 5], 16).unwrap_or(0xFFFD); push_unit(&mut out, &mut units, v); i += 5; }
                }
                '0'..='7' => {
                    let max = if c <= '3' { 3 } else { 2 };
                    let mut n = 0; let mut v = 0u32;
                    while n < max && i + n < b.len() && (b'0'..=b'7').contains(&b[i + n]) { v = v * 8 + (b[i + n] - b'0') as u32; n += 1; }
                    push_unit(&mut out, &mut units, v); i += n;
                }
                c => { flush_units(&mut out, &mut units); out.push(c); i += c.len_utf8(); }
            }
        }
        flush_units(&mut out, &mut units);
        self.w_own(out)
    }`,
  hasExtendedUnicodeEscape: `fn cook_has_extended_unicode_escape(&mut self, s: &str) -> W {
        if !s.contains('\\\\') { return W_FALSE; }
        let body = if s.starts_with('"') || s.starts_with('\\'') { &s[1..s.len() - 1] } else { let e = if s.ends_with("\${") { 2 } else { 1 }; &s[1..s.len() - e] };
        let b = body.as_bytes(); let mut i = 0;
        while i < b.len() {
            if b[i] == b'\\\\' {
                if b.get(i + 1) == Some(&b'u') && b.get(i + 2) == Some(&b'{') {
                    if let Some(close) = body[i..].find('}') { let h = &body[i + 3..i + close]; if !h.is_empty() && h.bytes().all(|c| c.is_ascii_hexdigit()) && u32::from_str_radix(h, 16).map_or(false, |v| v <= 0x10FFFF) { return W_TRUE; } }
                }
                i += 2;
            } else { i += 1; }
        }
        W_FALSE
    }`,
  tsJsxBlankText: `fn cook_ts_jsx_blank_text(&mut self, s: &str) -> W {
        let mut line = false;
        for c in s.chars() { match c {
            '\\n' | '\\r' | '\\u{2028}' | '\\u{2029}' => line = true,
            '\\t' | '\\u{b}' | '\\u{c}' | ' ' | '\\u{85}' | '\\u{a0}' | '\\u{1680}' | '\\u{2000}'..='\\u{200b}' | '\\u{202f}' | '\\u{205f}' | '\\u{3000}' | '\\u{feff}' => {}
            _ => return W_FALSE,
        } }
        if line { W_TRUE } else { W_FALSE }
    }`,
  stringBody: `fn cook_string_body(&mut self, s: &str) -> W { self.w_text(&s[1..s.len() - 1]) }`,
  privateName: `fn cook_private_name(&mut self, s: &str) -> W { self.cook_identifier_name(&s[1..]) }`,
  tsTemplateText: `fn cook_ts_template_text(&mut self, s: &str) -> W {
        let body = template_body(s);
        if !body.bytes().any(|c| c == b'\\\\' || c == b'\\r') { return self.w_text(body); }
        let t = scan_escapes(body).0; self.w_own(t)
    }`,
  tsTemplateRawText: `fn cook_ts_template_raw_text(&mut self, s: &str) -> W { self.w_text(template_body(s)) }`,
  tsTemplateFlags: `fn cook_ts_template_flags(&mut self, s: &str) -> W {
        if !s.contains('\\\\') { return W_ABSENT; }
        let f = scan_escapes(template_body(s)).1;
        if f == 0 { W_ABSENT } else { w_num(f as f64) }
    }`,
};
/** The cooking functions a cooking function calls. */
const RS_COOK_NEEDS: Record<string, string | undefined> = { privateName: 'identifierName', tsNumericText: 'numberValue' };
/** UTF-16 code units (a JavaScript string's escapes) into UTF-8: a pair is one character, a lone
 * surrogate U+FFFD (a Rust string holds none). */
const RS_UNITS = `fn push_unit(out: &mut String, units: &mut Vec<u16>, cp: u32) {
    if cp > 0xFFFF { flush_units(out, units); out.push(char::from_u32(cp).unwrap_or('\\u{FFFD}')); } else { units.push(cp as u16); }
}
fn flush_units(out: &mut String, units: &mut Vec<u16>) {
    if units.is_empty() { return; }
    for c in char::decode_utf16(units.iter().copied()) { out.push(c.unwrap_or('\\u{FFFD}')); }
    units.clear();
}
/// A template part without its delimiters.
fn template_body(s: &str) -> &str { &s[1..s.len() - if s.ends_with("\${") { 2 } else { 1 }] }
/// A template body's text (an invalid escape keeps its backslash; a CR or CRLF is one LF) and tsc's TokenFlags of its escapes.
fn scan_escapes(body: &str) -> (String, u32) {
    let (mut out, mut units, mut flags) = (String::new(), Vec::new(), 0u32);
    let b = body.as_bytes(); let mut i = 0;
    while i < b.len() {
        if b[i] == b'\\r' { flush_units(&mut out, &mut units); out.push('\\n'); i += if b.get(i + 1) == Some(&b'\\n') { 2 } else { 1 }; continue; }
        if b[i] != b'\\\\' { flush_units(&mut out, &mut units); let c = body[i..].chars().next().unwrap(); out.push(c); i += c.len_utf8(); continue; }
        let c = body[i + 1..].chars().next().unwrap();
        let hex = |a: usize, n: usize| b.get(a..a + n).filter(|h| h.iter().all(u8::is_ascii_hexdigit)).map(|_| u32::from_str_radix(&body[a..a + n], 16).unwrap());
        let (val, len) = match c {
            '\\r' => { i += if b.get(i + 2) == Some(&b'\\n') { 3 } else { 2 }; continue; }
            '\\n' | '\\u{2028}' | '\\u{2029}' => { i += 1 + c.len_utf8(); continue; }
            'n' => (Some(10), 2), 't' => (Some(9), 2), 'r' => (Some(13), 2), 'b' => (Some(8), 2), 'f' => (Some(12), 2), 'v' => (Some(11), 2),
            '0' if !b.get(i + 2).map_or(false, u8::is_ascii_digit) => (Some(0), 2),
            '0'..='9' => (None, 0),
            'x' => { let v = hex(i + 2, 2); if v.is_some() { flags |= 4096; } (v, 4) }
            'u' if b.get(i + 2) == Some(&b'{') => {
                let n = b[i + 3..].iter().take_while(|h| h.is_ascii_hexdigit()).count();
                let v = if n > 0 && b.get(i + 3 + n) == Some(&b'}') { u32::from_str_radix(body[i + 3..i + 3 + n].trim_start_matches('0'), 16).or(if body[i + 3..i + 3 + n].bytes().all(|z| z == b'0') { Ok(0) } else { Err(()) }).ok().filter(|v| *v <= 0x10FFFF) } else { None };
                if v.is_some() { flags |= 8; }
                (v, 4 + n)
            }
            'u' => { let v = hex(i + 2, 4); if v.is_some() { flags |= 1024; } (v, 6) }
            c => (Some(c as u32), 1 + c.len_utf8()),
        };
        match val {
            Some(v) => { push_unit(&mut out, &mut units, v); i += len; }
            None => { flags |= 2048; flush_units(&mut out, &mut units); out.push('\\\\'); i += 1; }
        }
    }
    flush_units(&mut out, &mut units);
    (out, flags)
}
/// Whether a numeric literal is its own canonical text: a decimal integer below 10^15 without a leading zero.
fn num_is_canonical(b: &[u8]) -> bool { b.len() <= 15 && (b[0] != b'0' || b.len() == 1) && b.iter().all(|c| c.is_ascii_digit()) }
/// A number as JavaScript's Number.prototype.toString writes it (ECMA-262 Number::toString).
fn js_num_str(x: f64) -> String {
    if x.is_nan() { return "NaN".into(); }
    if x == 0.0 { return "0".into(); }
    if x.is_infinite() { return if x > 0.0 { "Infinity".into() } else { "-Infinity".into() }; }
    let neg = x < 0.0;
    let e = format!("{:e}", x.abs());
    let (m, ex) = e.split_once('e').unwrap();
    let digits: String = m.chars().filter(|c| *c != '.').collect();
    let k = digits.len() as i32;
    let n = ex.parse::<i32>().unwrap() + 1;
    let s = if k <= n && n <= 21 { format!("{}{}", digits, "0".repeat((n - k) as usize)) }
        else if 0 < n && n <= 21 { format!("{}.{}", &digits[..n as usize], &digits[n as usize..]) }
        else if -6 < n && n <= 0 { format!("0.{}{}", "0".repeat((-n) as usize), digits) }
        else { let t = if k == 1 { digits.clone() } else { format!("{}.{}", &digits[..1], &digits[1..]) }; format!("{}e{}{}", t, if n - 1 >= 0 { "+" } else { "-" }, (n - 1).abs()) };
    if neg { format!("-{}", s) } else { s }
}`;

/** The types with their kinds numbered so that a union's kinds are consecutive where they can be (the
 * largest union first, then its largest part), and a union's variants in that order: a value word
 * then becomes its enum by one subtraction, not by a search over the kinds. */
function contiguousUnions(t: ShapeTypes): ShapeTypes {
  const sets = t.unions.map((u) => new Set(u.kinds)).sort((a, b) => b.size - a.size);
  const inUnions = new Map(t.kinds.map((k) => [k, sets.map((x) => (!k.record && x.has(k.name) ? '0' : '1')).join('')]));
  const kinds = [...t.kinds].sort((a, b) => (inUnions.get(a)! < inUnions.get(b)! ? -1 : inUnions.get(a)! > inUnions.get(b)! ? 1 : 0));
  const at = new Map(kinds.map((k, i) => [k.name, i]));
  return { ...t, kinds, unions: t.unions.map((u) => ({ ...u, kinds: [...u.kinds].sort((a, b) => at.get(a)! - at.get(b)!) })) };
}

/** Begin printing `plan` (built from `shape`) as a typed Rust parser: what it refuses, its types. */
export function beginRsShape(plan: ShapePlan, shape: Shape, entry: string): RsShape {
  const refused: string[] = [];
  const armName = (id: number): string => `${plan.arms[id]!.rule}.${plan.arms[id]!.arm}`;
  plan.variantBit.forEach((b, id) => { if (b >= 0) refused.push(`${armName(id)}: built under both values of an inherited attribute (variants); the typed target refuses variants`); });
  plan.tops.forEach((t, id) => { if (t !== null) refused.push(`${armName(id)}: a reader-applied top layer`); });
  for (const r of plan.restarts) refused.push(`${r.rule}: re-parse on demand (attribute ${r.k})`);
  if (plan.inh.length) refused.push(`inherited context attributes (${plan.inh.map((a) => a.name).join(', ')})`);
  const missingCooks = plan.cooks.filter((c) => !(c in RS_COOKS));
  if (missingCooks.length) refused.push(`cooking functions with no Rust definition yet: ${missingCooks.join(', ')}`);
  if (refused.length) throw new Error(`rustTarget: this shape-building parser is not printed yet (the typed target):\n  ${refused.join('\n  ')}`);
  const missing = new Set<string>();
  for (const [id] of plan.unsupported) missing.add(armName(id));
  const types = contiguousUnions(shapeTypes(shape, missing));
  const kindIdx = new Map<string, number>();
  types.kinds.forEach((k, i) => kindIdx.set(k.record ? k.key : k.name, i));
  const st: RsShape = { plan, types, entry, consts: [], constIdx: new Map(), kindIdx, wide: plan.syn.length > 14 || plan.syn.some((a) => a.type !== 'bool' || typeof a.dflt !== 'boolean'), slotArms: new Set(), directArms: new Set(), planFns: new Set() };
  for (const a of plan.arms) intern(st, a.arm);
  for (const e of types.enums) for (const v of e.values) intern(st, v);
  return st;
}
function intern(st: RsShape, s: string): number {
  let i = st.constIdx.get(s);
  if (i === undefined) { i = st.consts.length; st.consts.push(s); st.constIdx.set(s, i); }
  return i;
}

let CUR: RsShape | null = null;
export function setRsShape(st: RsShape | null): void { CUR = st; }
const cur = (): RsShape => { if (!CUR) throw new Error('rust shape lowering outside a shape emission'); return CUR; };
const kindOf = (name: string): KindDecl => cur().types.kinds[cur().kindIdx.get(name)!]!;
const constW = (s: string): string => `(T_STRI | ${intern(cur(), s)})`;
/** constW as an integer literal: a pattern of a `match`. */
const strLit = (s: string): string => `0x${(0xFFFC_0000_0000_0000n + BigInt(intern(cur(), s))).toString(16).toUpperCase()}`;
/** The word of a value missing because of `where`. */
const missW = (where: string): string => `(W_MISS | ${intern(cur(), `unsupported arm ${where}`)})`;
const f64Lit = (x: number): string => (Number.isInteger(x) ? `${x}.0` : String(x)).replace(/^-(.*)$/, '(-$1)');

/** The ShapeLowering of the Rust target (see the header). */
export const rsShapeLowering: ShapeLowering = {
  vConst: (cx, v) => cx.atom(v === null ? 'W_NULL' : typeof v === 'string' ? constW(v) : typeof v === 'number' ? `w_num(${f64Lit(v)})` : v ? 'W_TRUE' : 'W_FALSE', 'val_any', 'val_any'),
  vAbsent: (cx) => cx.atom('W_ABSENT', 'val_any', 'val_any'),
  vText: (cx, s) => cx.atom(`self.w_text(${s.c})`, 'val_any', 'val_any'),
  mkNode: (cx, kind, fields, start, end, kinds) => {
    if (kinds.length === 0) throw new Error('rust shape: a node of no constant kind');
    const given = new Map(fields.map(([n, r]) => [n, r.c]));
    const mk = (k: string): string => `self.mk${cur().kindIdx.get(k)}(${[cx.coerce(start, 'u32'), cx.coerce(end, 'u32'), ...kindOf(k).fields.map((f) => given.get(f.name) ?? 'W_ABSENT')].join(', ')})`;
    if (kinds.length === 1) return cx.atom(mk(kinds[0]!), 'val_any', 'val_any');
    // Several kinds (a `match` chose one of the constants): a match on the constant's word, which rustc joins with the choice.
    return cx.atom(`match ${kind.c} { ${kinds.map((k) => `${strLit(k)} => ${mk(k)}`).join(', ')}, _ => unreachable!() }`, 'val_any', 'val_any');
  },
  mkRecord: (cx, fields) => {
    const key = recordKey(fields.map(([n]) => n));
    const i = cur().kindIdx.get(key);
    if (i === undefined) throw new Error(`rust shape: no record type ${key}`);
    const given = new Map(fields.map(([n, r]) => [n, r.c]));
    return cx.atom(`self.mk${i}(${cur().types.kinds[i]!.fields.map((f) => given.get(f.name) ?? 'W_ABSENT').join(', ')})`, 'val_any', 'val_any');
  },
  vIsKind: (_cx, e, kind) => ({ c: `${e.c} >> 32 == T_NODE >> 32 | ${cur().kindIdx.get(kind)}`, prec: 3 }),
  // A field of a kind whose word the test before it has checked is read where it is; of several, by the kind.
  vField: (cx, e, f, kinds, where) => {
    const at = (k: string): string => `self.nd.at::<${rsTy(kindOf(k).name)}>(self, ${e.c} as u32).${rsField(f)}.to_w()`;
    return cx.atom(kinds.length === 1 ? at(kinds[0]!) : `match (${e.c} >> 32) as u32 & 0xFFFF { ${kinds.map((k) => `${cur().kindIdx.get(k)} => ${at(k)}, `).join('')}_ => return ${missW(where)} }`, 'val_any', 'val_any');
  },
  // The node is changed where it stands: the plan that says so is the only reader of the child it built.
  vWith: (cx, e, fields, start, end, kinds, where) => {
    const given = new Map(fields.map(([f, r]) => [f, r.c]));
    return cx.atom(`match (${e.c} >> 32) as u32 & 0xFFFF { ${kinds.map((k) => {
      const d = kindOf(k), kept = d.fields.some((f) => !given.has(f.name));
      return `${cur().kindIdx.get(k)} => { let (start, end) = (${cx.coerce(start, 'u32')}, ${cx.coerce(end, 'u32')}); ${kept ? `let was = self.nd.at::<${rsTy(d.name)}>(self, ${e.c} as u32); ` : ''}let (${d.fields.map((_f, j) => `f${j}, `).join('')}) = (${d.fields.map((f) => `${given.get(f.name) ?? `was.${rsField(f.name)}.to_w()`}, `).join('')}); let w = [${nodeLayout(cur(), d).words.join(', ')}]; self.nd.put(${e.c} as u32, &w); ${e.c} }, `;
    }).join('')}_ => return ${missW(where)} }`, 'val_any', 'val_any');
  },
  // A list under construction is its start on the builder's list stack `ls` (the plan's lists nest
  // last-in first-out: shape-plan.ts val); vList moves its items into the slab and cuts ls back.
  vNewList: (cx) => cx.atom('self.ls.len()', 'vals_any', 'vals_any', { owned: true }),
  vPush: (_cx, _l, r) => [/^\w+$/.test(r.c) ? `self.ls.push(${r.c});` : `{ let w: W = ${r.c}; self.ls.push(w); }`],
  vList: (cx, l) => cx.atom(`self.w_list(${l.c})`, 'val_any', 'val_any'),
  // (`own` is not needed: a list's length is its reader's, so what is written behind it is seen by no other)
  vListOn: (cx, base, l) => cx.atom(`self.w_list_on(${base.c}, ${l.c})`, 'val_any', 'val_any'),
  // Borrows the slab only: a spread pushes onto ls while it reads.
  vItems: (cx, e) => cx.atom(`w_items(&self.slab, ${e.c})`, 'vals_any', 'vals_any', { owned: false }),
  vIs: (_cx, e, v) => (v === null ? { c: `${e.c} == W_NULL`, prec: 3 } : typeof v === 'string' ? { c: `self.w_is_str(${e.c}, ${constW(v)}, ${rsBytes(v)})`, prec: 100 } : typeof v === 'number' ? { c: `${e.c} == w_num(${f64Lit(v)})`, prec: 3 } : { c: `${e.c} == ${v ? 'W_TRUE' : 'W_FALSE'}`, prec: 3 }),
  vPresent: (_cx, e) => ({ c: `${e.c} != W_ABSENT`, prec: 3 }),
  vNeed: (cx, e) => cx.atom(`need!(${e.c})`, 'val_any', 'val_any'),
  vMissing: (cx, where, why) => cx.atom(`(W_MISS | ${intern(cur(), `${why} arm ${where}`)})`, 'val_any', 'val_any'),
  // Byte string patterns: rustc compiles them into one decision tree (the length, then the bytes that
  // differ), where a `match` on a &str compares with one case after the other.
  switch: (_cx, on, cases, dflt) => [
    `match self.w_bytes(${on.c}) {`,
    ...cases.flatMap((c) => [`    ${rsBytes(c.v)} => {`, ...c.body.map((l) => `        ${l}`), '    }']),
    '    _ => {', ...dflt.map((l) => `        ${l}`), '    }', '}',
  ],
};

/** Calls the Rust lowering prints as methods of the builder (`self.`): the cooking functions. */
export const rsShapeCall = (name: string): boolean => name.startsWith('cook_') || ['val_start', 'val_end', 'v_drop_last', 'rec_get'].includes(name);
/** The plans' slot reads (shape-plan.ts EXTERNS), printed in place over the arm's slots: the plan's
 * parameter `s`, the engine's child stack itself (Builder::finish_arm passes it; nothing is copied). */
export const RS_SLOT: Record<string, (a: string[]) => string> = {
  slot_tag: ([i]) => `(s[${i}].tag as isize)`, slot_off: ([i]) => `s[${i}].off`, slot_end: ([i]) => `s[${i}].end`,
  slot_val: ([i]) => `s[${i}].w`, slot_top: () => 's.len()', slot_is_node: ([i]) => `(s[${i}].arm >= 0)`, slot_rec: ([k]) => `self.q[${k} as usize]`, slot_syn: ([k, i]) => `s[${i}].sy[${k} as usize]`,
  slot_arm_name: ([i]) => `(T_STRI | SH_ARM_NAME[s[${i}].arm as usize] as u64)`,
  slot_find: (a) => `slot_find(s, ${a.join(', ')})`, slot_find_last: (a) => `slot_find_last(s, ${a.join(', ')})`,
  // The list stack's words (direct-plan.ts).
  ls_val: ([i]) => `self.ls[${i}]`, ls_pos: ([i]) => `(self.ls[${i}] as u32)`, ls_tag: ([i]) => `(self.ls[${i}] as isize)`,
  ls_list: ([a, b, by]) => (by === '1' ? `self.w_list_in(${a}, ${b})` : `self.w_list_by(${a}, ${b}, ${by})`),
  ls_copy: ([a, b, by]) => (by === '1' ? `self.ls.extend_from_within(${a}..${b})` : `for i in (${a}..${b}).step_by(${by}) { let w = self.ls[i]; self.ls.push(w); }`),
  pick_val: ([t, a, b]) => `(if ${t} >= 0 { ${a} } else { ${b} })`, pick_pos: ([t, a, b]) => `(if ${t} >= 0 { ${a} } else { ${b} })`,
  slot_sep: (a) => `slot_sep(self.src, s, ${a.join(', ')})`,
  slot_at: (a) => `slot_at(s, ${a.join(', ')})`, named_end: (a) => `named_end(s, ${a.join(', ')})`,
};
/** Whether a function the Rust lowering prints is a construct plan (it takes the slots `s`). */
export const rsIsPlanFn = (name: string): boolean => CUR !== null && CUR.planFns.has(name);

// ── The typed declarations ──
function rsType(t: TypeRef): string {
  switch (t.k) {
    case 'union': return rsTy(t.name);
    case 'str': return 'Str';
    case 'strEnum': return rsTy(t.name);
    case 'num': return 'f64';
    case 'bool': return 'bool';
    case 'list': return `List<${t.elemNull ? `Option<${rsType(t.of)}>` : rsType(t.of)}>`;
    case 'record': return `Id<${rsTy(t.name)}>`;
    case 'none': return '()';
  }
}
const rsField_ = (f: FieldType): string => (f.opt ? `Option<${rsType(f.ty)}>` : rsType(f.ty));

/** A union field's tag: the kind's number in 8 bits (16 where a shape has more kinds than fit); the two highest are none and missing. */
const tagBits = (st: RsShape): number => (st.types.kinds.length <= 0xfe ? 8 : 16);
/** Where the arena keeps a kind's fields: the words its constructor writes (from the field words f0, f1, ...) and each field as
 * read from the words `w`. start and end come first (a record has none), then what takes less than a word, packed (a union's tag, a
 * closed string, a bool), then an id each for unions and records, and the two halves of a string, number or list. */
function nodeLayout(st: RsShape, k: KindDecl): { words: string[]; reads: string[] } {
  const small: { at: number; bits: number; put: string }[] = [], large: { at: number; put: string[] }[] = [];
  const T = tagBits(st);
  k.fields.forEach((f, at) => {
    const v = `f${at}`, t = f.type.ty, opt = f.type.opt !== null;
    const u = t.k === 'union' ? st.types.unions.find((x) => x.name === t.name)! : null;
    if (u && (u.kinds.length > 1 || u.missing)) small.push({ at, bits: T, put: `tag(${v})` });
    if (t.k === 'union' || t.k === 'record') large.push({ at, put: [`${v} as u32`] });
    else if (t.k === 'str' || t.k === 'num' || t.k === 'list') large.push({ at, put: [`${v} as u32`, `(${v} >> 32) as u32`] });
    else if (t.k === 'bool') small.push({ at, bits: opt ? 2 : 1, put: opt ? `opt_bool(${v})` : `(${v} == W_TRUE) as u32` });
    else if (t.k === 'none') small.push({ at, bits: opt ? 1 : 0, put: `(${v} != W_ABSENT && ${v} != W_NULL) as u32` });
    else if (t.k === 'strEnum') { const n = st.types.enums.find((x) => x.name === t.name)!.values.length; small.push({ at, bits: Math.ceil(Math.log2(opt ? n + 1 : n)), put: opt ? `<Option<${rsType(t)}>>::from_w(self, ${v}).map_or(0, |x| x as u32 + 1)` : `<${rsType(t)}>::from_w(self, ${v}) as u32` }); }
  });
  const words: string[] = k.record ? [] : ['start', 'end'];
  const packed = new Map<number, string>(), whole = new Map<number, number>();
  let used = 32;
  for (const x of small) {
    if (x.bits === 0) { packed.set(x.at, '0'); continue; }
    if (used + x.bits > 32) { words.push(''); used = 0; }
    const i = words.length - 1;
    words[i] += `${words[i] ? ' | ' : ''}${used ? `(${x.put}) << ${used}` : x.put}`;
    packed.set(x.at, `${used ? `w[${i}] >> ${used}` : `w[${i}]`} & ${2 ** x.bits - 1}`);
    used += x.bits;
  }
  for (const x of large) { whole.set(x.at, words.length); words.push(...x.put); }
  const reads = k.fields.map((f, at) => {
    const t = f.type.ty, opt = f.type.opt !== null, ty = rsType(t), p = packed.get(at), i = whole.get(at)!;
    switch (t.k) {
      case 'union': case 'record': {
        const one = p === undefined ? st.kindIdx.get(t.k === 'union' ? st.types.unions.find((x) => x.name === t.name)!.kinds[0]! : st.types.kinds.find((x) => x.record && x.name === t.name)!.key)! : 0;
        return opt ? `opt_of::<${ty}>(${p ?? one}, w[${i}])` : `<${ty}>::of_tag(${p ?? one}, w[${i}])`;
      }
      case 'str': case 'num': case 'list': return `<${rsField_(f.type)}>::from_w(a, two(w, ${i}))`;
      case 'bool': return opt ? `match ${p} { 0 => None, x => Some(x & 1 != 0) }` : `${p} != 0`;
      case 'none': return opt ? `if ${p} != 0 { Some(()) } else { None }` : '()';
      case 'strEnum': return opt ? `match ${p} { 0 => None, x => Some(${ty}::of_index(x - 1)) }` : `${ty}::of_index(${p})`;
    }
  });
  return { words, reads };
}
/** A kind none of whose fields refers to a node. */
const refers = (f: KindDecl['fields'][number]): boolean => ['union', 'record', 'list'].includes(f.type.ty.k);
const leaf = (k: KindDecl): boolean => !k.fields.some(refers);
function typedDecls(st: RsShape): string {
  const T = st.types;
  const K = st.plan.nodeKeys;
  const out: string[] = [];
  T.kinds.forEach((k, i) => {
    const name = rsTy(k.name);
    out.push(`/// ${k.record ? 'Record' : 'Node kind'} ${J(k.record ? k.key : k.name)}.\n#[derive(Clone, Copy)]\npub struct ${name} {${k.record ? '' : ' pub start: u32, pub end: u32,'}${k.fields.map((f) => ` pub ${rsField(f.name)}: ${rsField_(f.type)},`).join('')} }`);
    out.push(`impl Json for Id<${name}> { fn json(&self, a: &Ast, o: &mut JsonOut) -> bool { ${leaf(k) ? `json${i}(a, self.0, 0, 0, o)` : `o.node(a, json${i}, self.0)`} } }`);
    out.push(`impl FromW for Id<${name}> { ${RS_INLINE} fn from_w(_a: &Ast, w: W) -> Self { Id(w as u32, PhantomData) } }`);
    const at = nodeLayout(st, k);
    out.push(`impl Kind for ${name} { const KIND: u32 = ${i}; const ROW: Option<u32> = Some(${leaf(k) ? 1 : 0}); const NAME: &'static str = ${J(name)}; const WORDS: usize = ${at.words.length}; ${RS_INLINE} fn read(${/\ba,/.test(at.reads.join()) ? 'a' : '_a'}: &Ast, ${at.words.length ? 'w' : '_w'}: &[u32]) -> Self { ${name} {${[...(k.record ? [] : ['start: w[0]', 'end: w[1]']), ...k.fields.map((f, j) => `${rsField(f.name)}: ${at.reads[j]}`)].map((x) => ` ${x}`).join(',')} } } }`);
    out.push(`impl ToW for Id<${name}> { ${RS_INLINE} fn to_w(&self) -> W { w_node(${i}, self.0) } }`);
  });
  for (const u of T.unions) {
    const name = rsTy(u.name);
    const vs = u.kinds.map((k) => ({ v: rsTy(k), ty: rsTy(k), i: st.kindIdx.get(k)! }));
    out.push(`/// One of ${u.kinds.join(' | ')}${u.missing ? ', or Missing (an arm the shape or this parser builds no value for)' : ''}.\n#[derive(Clone, Copy)]\npub enum ${name} { ${vs.map((x) => `${x.v}(Id<${x.ty}>)`).join(', ')}${u.missing ? ', Missing' : ''} }`);
    // A match on 0, 1, 2, ... becomes the number itself, one with holes a jump through a table: so each run of consecutive kinds
    // (contiguousUnions makes most unions one) is its own match, missing apart.
    const runs: (typeof vs)[] = [];
    for (const x of vs) { const r = runs.at(-1); if (r && r.at(-1)!.i + 1 === x.i) r.push(x); else runs.push([x]); }
    runs.sort((a, b) => a.length - b.length);
    const of = (x: { v: string }): string => `${name}::${x.v}(Id(id, PhantomData))`;
    const run = (r: typeof vs): string => `match t.wrapping_sub(${r[0]!.i}) { ${r.map((x, j) => `${j} => ${of(x)}`).join(', ')}, _ => not_a(${J(name)}, t) }`;
    out.push(`impl OfTag for ${name} { ${RS_INLINE} fn of_tag(t: u32, id: u32) -> Self { ${u.missing ? `if t == MISS_TAG { return ${name}::Missing; } ` : ''}${runs.map((r, j) => (j === runs.length - 1 ? run(r) : r.length === 1 ? `if t == ${r[0]!.i} { return ${of(r[0]!)}; } ` : `if t.wrapping_sub(${r[0]!.i}) < ${r.length} { return ${run(r)}; } `)).join('')} } }`);
    out.push(`impl FromW for ${name} { ${RS_INLINE} fn from_w(_a: &Ast, w: W) -> Self { Self::of_tag(tag(w), w as u32) } }`);
    out.push(`impl ToW for ${name} { fn to_w(&self) -> W { match self { ${vs.map((x) => `${name}::${x.v}(id) => w_node(${x.i}, id.0)`).join(', ')}${u.missing ? `, ${name}::Missing => W_MISS` : ''} } } }`);
    out.push(`impl Json for ${name} { fn json(&self, a: &Ast, o: &mut JsonOut) -> bool { match self { ${vs.map((x) => `${name}::${x.v}(id) => id.json(a, o)`).join(', ')}${u.missing ? `, ${name}::Missing => ().json(a, o)` : ''} } } }`);
  }
  for (const e of T.enums) {
    const name = rsTy(e.name);
    out.push(`/// A closed string: ${e.values.map((v) => J(v)).join(' | ')}.\n#[derive(Clone, Copy, PartialEq, Eq)]\npub enum ${name} { ${e.values.map((_, i) => `V${i}`).join(', ')} }`);
    out.push(`impl ${name} { pub fn as_str(&self) -> &'static str { match self { ${e.values.map((v, i) => `${name}::V${i} => ${J(v)}`).join(', ')} } } }`);
    // A value the plan built from a constant is compared by the constant's index; one read from the source, by its text.
    out.push(`impl FromW for ${name} { ${RS_INLINE} fn from_w(a: &Ast, w: W) -> Self { match w { ${e.values.map((v, i) => `${strLit(v)} => ${name}::V${i}`).join(', ')}, _ => ${name}::of_text(a.w_str(w)) } } }`);
    out.push(`impl ${name} { #[inline(never)] fn of_text(s: &str) -> Self { match s { ${e.values.map((v, i) => `${J(v)} => ${name}::V${i}`).join(', ')}, s => panic!("shape: not a ${name}: {:?}", s) } } }`);
    out.push(`impl ${name} { ${RS_INLINE} fn of_index(i: u32) -> Self { match i { ${e.values.map((_, i) => `${i} => ${name}::V${i}`).join(', ')}, _ => not_a(${J(name)}, NO_TAG) } } }`);
    out.push(`impl ToW for ${name} { fn to_w(&self) -> W { match self { ${e.values.map((v, i) => `${name}::V${i} => T_STRI | ${intern(st, v)}`).join(', ')} } } }`);
    out.push(`impl Json for ${name} { fn json(&self, _a: &Ast, o: &mut JsonOut) -> bool { json_str(self.as_str(), &mut o.out); false } }`);
  }
  // Constructors and JSON writers, per kind.
  const impls: string[] = [];
  T.kinds.forEach((k, i) => {
    const name = rsTy(k.name);
    const ps = k.fields.map((_f, j) => `f${j}: W`);
    // A node built with a missing field is missing: checked only where some site may pass one (ShapePlan.mayMiss).
    const miss = st.plan.mayMiss.get(k.record ? k.key : k.name);
    const own = k.record ? [] : ['start', 'end'];
    impls.push(`    mk!(self mk${i} mk${i}_grow ${i} ${leaf(k) ? 1 : 0} (${[...own.map((p) => `${p}: u32`), ...ps].join(', ')}) [${k.fields.flatMap((f, j) => (miss?.has(f.name) ? [`f${j}`] : [])).join(' ')}] [${nodeLayout(st, k).words.join(', ')}]);`);
    // json<i>: the node's fields from field at on (0: all, after its head), as far as the first one of which a part was handed over.
    const body: string[] = [];
    if (k.record) body.push(`if at == 0 { o.out.push_str(${rsStr('{"record":{')}); } let mut first = at == 0;`);
    else body.push(`if at == 0 { o.out.push_str(${rsStr(`{${J(K.kind)}:${J(k.name)},${J(K.start)}:`)}); json_u32(n.start, &mut o.out); o.out.push_str(${rsStr(`,${J(K.end)}:`)}); json_u32(n.end, &mut o.out); }`);
    k.fields.forEach((f, j) => {
      const sep = `${k.record ? "if !first { o.out.push(','); } first = false; " : ''}o.out.push_str(${rsStr(`${k.record ? '' : ','}${J(f.name)}:`)});`;
      const holds = refers(f);
      const value = (v: string): string => (holds ? `${sep} if ${v}.json(a, o) { return o.later(json${i}, id, 0, ${j + 1}); }` : `${sep} ${v}.json(a, o);`);
      const at = leaf(k) ? '' : `if at <= ${j} `;
      if (f.type.opt === 'absent') body.push(`${at}{ if let Some(v) = &n.${rsField(f.name)} { ${value('v')} } }`);
      else body.push(`${at}{ ${value(`n.${rsField(f.name)}`)} }`);
    });
    body.push(k.record ? `let _ = first; o.out.push_str("}}"); false` : `o.out.push('}'); false`);
    out.push(`fn json${i}(a: &Ast, id: u32, _: u32, at: u32, o: &mut JsonOut) -> bool { let n = a.get::<${name}>(Id(id, PhantomData)); ${body.join(' ')} }`);
  });
  return `${out.join('\n')}\nimpl<'s> Ast<'s> {\n${impls.join('\n')}\n}`;
}

/** The runtime: value words, the typed support, the builder and the plans' engine methods.
 * `fns`: the construct plans printed by algo-ir (methods of Ast). */
export function rsShapeRuntime(st: RsShape, fns: string, escKids: number[]): string {
  const plan = st.plan, T = st.types;
  const nsyn = plan.syn.length, longest = Math.max(2, ...T.kinds.map((k) => nodeLayout(st, k).words.length));
  const tplMiss = intern(st, 'unsupported node (an interpolated template)');
  // (a constant: its bits, w_num is no const fn)
  const f64Bits = (x: number): string => `0x${new BigUint64Array(new Float64Array([x]).buffer)[0]!.toString(16)}`;
  const synDefault = plan.syn.map((a) => (a.dflt === undefined || a.dflt === null ? 'W_NULL' : typeof a.dflt === 'string' ? `(T_STRI | ${intern(st, a.dflt)})` : typeof a.dflt === 'number' ? f64Bits(a.dflt) : a.dflt ? 'W_TRUE' : 'W_FALSE'));
  const slotted = plan.arms.filter((x) => st.slotArms.has(x.id));
  const synArms = slotted.filter((x) => plan.syn.some((a) => a.fns[x.id] !== null));
  const root = T.rules.get(st.entry);
  if (!root) throw new Error(`rust shape: the entry rule ${st.entry} is not mapped`);
  const rootTy = rsField_(root);
  // Record fields, for get (recGet).
  const recFields = T.kinds.map((k, i) => ({ k, i })).filter((x) => x.k.record).flatMap(({ k, i }) => k.fields.map((f) => `(${i}, ${J(f.name)}) => self.nd.at::<${rsTy(k.name)}>(self, id).${rsField(f.name)}.to_w()`));
  const decls = typedDecls(st);   // interns enum constants: before the const table is printed
  const armNames = plan.arms.map((a) => intern(st, a.arm));
  const synCalls = (id: number): string => plan.syn.map((a, k) => (a.fns[id] ? `self.ys[${k}] = self.${a.fns[id]}(s, b, off, end); ` : '')).join('');
  const body = `
// ─── Shape AST (typed; rust-shape.ts) ───
use std::marker::PhantomData;
/// A value word inside the construct plans: an f64's bits, or a tagged quiet NaN.
pub type W = u64;
const TAGM: u64 = 0xFFFF_0000_0000_0000;
const T_NODE: u64 = 0xFFF9_0000_0000_0000;
const T_LIST: u64 = 0xFFFA_0000_0000_0000;
const T_SPAN: u64 = 0xFFFB_0000_0000_0000;
const T_STRI: u64 = 0xFFFC_0000_0000_0000;
const T_BOOL: u64 = 0xFFFD_0000_0000_0000;
const W_ABSENT: W = 0xFFFE_FFFF_FFFF_FFFF;
const T_MISS: u64 = 0xFFFF_0000_0000_0000;
// The three values that are no node hold no node's kind where a node has its kind, and absent and null no node's id (Nodes).
/// A missing value: its reason's constant in the low half.
const W_MISS: u64 = T_MISS | 0xFFFE << 32;
const W_FALSE: W = T_BOOL; const W_TRUE: W = T_BOOL | 1; const W_NULL: W = 0xFFFD_FFFF_FFFF_FFFF;
${RS_INLINE} fn w_num(x: f64) -> W { if x.is_nan() { f64::NAN.to_bits() } else { x.to_bits() } }
${RS_INLINE} fn syn_word(f: u64, bit: u64) -> W { if f & bit != 0 { W_TRUE } else { W_FALSE } }
${RS_INLINE} fn w_node(k: u32, id: u32) -> W { T_NODE | (k as u64) << 32 | id as u64 }
/// A missing value propagates: the plan reading it returns it (its arm's value is missing too).
macro_rules! need { ($e:expr) => {{ let x: W = $e; if x & TAGM == T_MISS { return x; } x }} }
/// A kind's constructor. Missing if a field that may be (in []) is. A full arena is grown in a cold function
/// that starts over: with no call that returns here, the common path keeps no register over one and has no frame.
macro_rules! mk { ($self:ident $mk:ident $grow:ident $k:literal $s:literal ($($p:ident: $t:ty),*) [$($m:ident)*] [$($w:expr),*]) => {
    #[inline(never)] fn $mk(&mut $self, $($p: $t),*) -> W { $(if $m & TAGM == T_MISS { return $m; })* let n = [$($w),*]; let i = $self.nd.next[$s] as usize; let Some(b) = $self.nd.blocks[$s].get_mut(i / BLOCK) else { return $self.$grow($($p),*); }; b[i % BLOCK..i % BLOCK + n.len()].copy_from_slice(&n); $self.nd.next[$s] = (i + n.len()) as u32; let id = (i as u32) << 1 | $s; #[cfg(debug_assertions)] $self.nd.starts[$s].push((id, $k)); w_node($k, id) }
    #[cold] #[inline(never)] fn $grow(&mut $self, $($p: $t),*) -> W { $self.nd.more($s); $self.$mk($($p),*) }
} }
/// Every node and record of a tree, as 32-bit words in blocks of one size: nothing is copied when the tree grows. Two rows of
/// blocks, each in the order of building: the nodes with children, and the leaves. A parent is built after its children and read
/// before them, so a walk goes back and forth in one row that holds all; leaves alone are read as they lie, and the parents lie closer.
/// A node's id is the number of its first word in its row, then one bit for the row; \`next\` is the next node's number. A node starts in the first BLOCK words of a
/// block and may run into the room after them, as long as the longest node: no offset in a block is ever out of it, which the
/// compiler sees, so a read or write checks the block's number only.
#[derive(Default)]
struct Nodes {
    next: [u32; 2], blocks: [Vec<Box<[u32; BLOCK + ${longest}]>>; 2],
    /// Where each node starts and its kind, ascending: what \`get\` checks an id against in a build with debug assertions.
    #[cfg(debug_assertions)] starts: [Vec<(u32, u32)>; 2],
}
/// 8 KB: small beside the source of a small file, and under the size from which an allocator maps each block from the system.
const BLOCK: usize = 1 << 11;
impl Nodes {
    fn more(&mut self, row: usize) {
        assert!(self.blocks[row].len() + 1 < (1 << 31) / BLOCK, "shape: the tree exceeds 2^31 words");
        self.blocks[row].push(std::convert::TryInto::try_into(vec![0; BLOCK + ${longest}].into_boxed_slice()).unwrap());
    }
    /// Writes a node again where it stands.
    fn put(&mut self, id: u32, w: &[u32]) { let i = (id >> 1) as usize; self.blocks[(id & 1) as usize][i / BLOCK][i % BLOCK..i % BLOCK + w.len()].copy_from_slice(w); }
    fn clear(&mut self) { self.next = [0; 2]; #[cfg(debug_assertions)] for s in &mut self.starts { s.clear(); } }
    #[cfg(debug_assertions)]
    fn check<T: Kind>(&self, id: u32) {
        let found = { let s = &self.starts[(id & 1) as usize]; s.binary_search_by_key(&id, |x| x.0).ok().map(|i| s[i].1) };
        if found != Some(T::KIND) { panic!("Ast::get: this tree has no {} at id {} ({}): the id was read from another tree, or from this Ast before it was parsed into again", T::NAME, id, found.map_or("no node starts there", sh_kind_name)); }
    }
    ${RS_INLINE} fn at<T: Kind>(&self, a: &Ast, id: u32) -> T { let i = (id >> 1) as usize; T::read(a, &self.blocks[T::ROW.unwrap_or(id & 1) as usize][i / BLOCK][i % BLOCK..i % BLOCK + T::WORDS]) }
}
/// The constant strings: arm names, kinds' and closed enums' values, the plans' constants, messages.
static SH_CONST: &[&str] = &[${st.consts.map((s) => rsStr(s)).join(', ')}];
const SH_NCONST: usize = ${st.consts.length};
const SH_ARM_NAME: [u32; ${armNames.length}] = [${armNames.join(', ')}];
fn sh_kind_name(k: u32) -> &'static str { [${T.kinds.map((k) => rsStr(k.name)).join(', ')}].get(k as usize).copied().unwrap_or("?") }
#[cold] #[inline(never)] fn not_a(union: &str, t: u32) -> ! { panic!("shape: not a {}: {}", union, sh_kind_name(t)) }
/// Set true by hand to trace every construct's slots (a debugging aid; false in every build).
const SH_DEBUG: bool = false;
const SH_SYN0: [W; ${nsyn}] = [${synDefault.join(', ')}];
/// The token kinds whose leaves the plans cook through cook_ident_span (ShapePlan.identCookTokens).
const SH_ESC_KIDS: [u16; ${escKids.length}] = [${escKids.join(', ')}];

/// A handle to a node (or record) of kind T: \`Ast::get\` reads it. It belongs to the tree it was read from, until that
/// tree's buffers are parsed into again; given to another tree it reads a wrong node or panics.
pub struct Id<T>(u32, PhantomData<T>);
impl<T> Clone for Id<T> { fn clone(&self) -> Self { *self } }
impl<T> Copy for Id<T> {}
impl<T> PartialEq for Id<T> { fn eq(&self, o: &Self) -> bool { self.0 == o.0 } }
impl<T> Eq for Id<T> {}
impl<T> std::hash::Hash for Id<T> { fn hash<H: std::hash::Hasher>(&self, h: &mut H) { self.0.hash(h) } }
/// A node kind or record: what \`Ast::get\` reads.
pub trait Kind: Copy { #[doc(hidden)] const KIND: u32; #[doc(hidden)] const ROW: Option<u32>; #[doc(hidden)] const NAME: &'static str; #[doc(hidden)] const WORDS: usize; #[doc(hidden)] fn read(a: &Ast, w: &[u32]) -> Self; }
#[derive(Clone, Copy)]
struct Span(u32, u32);
impl Kind for Span { const KIND: u32 = NO_TAG; const ROW: Option<u32> = None; const NAME: &'static str = ""; const WORDS: usize = 2; ${RS_INLINE} fn read(_a: &Ast, w: &[u32]) -> Self { Span(w[0], w[1]) } }
/// The value word kept as w[i] and w[i + 1].
${RS_INLINE} fn two(w: &[u32], i: usize) -> W { w[i] as u64 | (w[i + 1] as u64) << 32 }
/// The kind of a node word, as a node keeps it beside the id; an absent or null word gives NO_TAG, a missing one MISS_TAG.
${RS_INLINE} fn tag(w: W) -> u32 { (w >> 32) as u32 & NO_TAG }
const NO_TAG: u32 = ${2 ** tagBits(st) - 1};
const MISS_TAG: u32 = NO_TAG - 1;
/// A union's value by the kind's number and the id.
trait OfTag { fn of_tag(t: u32, id: u32) -> Self; }
impl<T> OfTag for Id<T> { ${RS_INLINE} fn of_tag(_t: u32, id: u32) -> Self { Id(id, PhantomData) } }
/// None by the id, not by the tag: a test on the tag would make a jump of the kinds' match behind it.
${RS_INLINE} fn opt_of<T: OfTag>(t: u32, id: u32) -> Option<T> { if id == u32::MAX { None } else { Some(T::of_tag(t, id)) } }
${RS_INLINE} fn opt_bool(w: W) -> u32 { if w == W_ABSENT || w == W_NULL { 0 } else { 2 | (w == W_TRUE) as u32 } }
/// A list: (start, len) in the slab, each element a value word read as T.
pub struct List<T> { pub start: u32, pub len: u32, _p: PhantomData<T> }
impl<T> Clone for List<T> { fn clone(&self) -> Self { *self } }
impl<T> Copy for List<T> {}
/// A string: a span of the source, or an index (a constant or a cooked string): Ast::text.
#[derive(Clone, Copy)]
pub struct Str(pub W);
/// A text of the source (what the plans' srcText reads): borrowed from it, not from the builder.
#[derive(Clone, Copy)]
pub struct SrcStr<'s>(&'s str);
impl<'s> SrcStr<'s> { ${RS_INLINE} fn as_str(&self) -> &'s str { self.0 } }
impl<'s> AsRef<str> for SrcStr<'s> { fn as_ref(&self) -> &str { self.0 } }
pub trait FromW { fn from_w(a: &Ast, w: W) -> Self; }
pub trait ToW { fn to_w(&self) -> W; }
/// \`Ast::to_json\`'s text, how many nodes the one being written is below the first one, and what is still to be written, the last
/// one next: the writers call each other down to JSON_DEPTH, so a chain of any length takes a bounded call stack.
struct JsonOut { out: String, depth: u32, todo: Vec<Todo> }
const JSON_DEPTH: u32 = 64;
/// Writes a node (its id) from a field on, or a list (its start and length) from an item on. True: a part of it was handed over
/// (\`todo\`), and so is the rest.
type JsonFn = fn(&Ast, u32, u32, u32, &mut JsonOut) -> bool;
struct Todo { write: JsonFn, a: u32, b: u32, at: u32 }
impl JsonOut {
    #[inline]
    fn node(&mut self, a: &Ast, write: JsonFn, id: u32) -> bool {
        if self.depth == JSON_DEPTH { return self.later(write, id, 0, 0); }
        self.depth += 1;
        let over = write(a, id, 0, 0, self);
        self.depth -= 1;
        over
    }
    #[cold]
    fn later(&mut self, write: JsonFn, a: u32, b: u32, at: u32) -> bool { self.todo.push(Todo { write, a, b, at }); true }
}
/// Writes a value's JSON (true: see JsonFn).
trait Json { fn json(&self, a: &Ast, o: &mut JsonOut) -> bool; }
impl FromW for f64 { ${RS_INLINE} fn from_w(_a: &Ast, w: W) -> Self { f64::from_bits(w) } }
impl FromW for bool { ${RS_INLINE} fn from_w(_a: &Ast, w: W) -> Self { w == W_TRUE } }
impl FromW for Str { ${RS_INLINE} fn from_w(_a: &Ast, w: W) -> Self { Str(w) } }
impl FromW for () { ${RS_INLINE} fn from_w(_a: &Ast, _w: W) -> Self {} }
impl<T: FromW> FromW for Option<T> { ${RS_INLINE} fn from_w(a: &Ast, w: W) -> Self { if w == W_ABSENT || w == W_NULL { None } else { Some(T::from_w(a, w)) } } }
impl<T> FromW for List<T> { ${RS_INLINE} fn from_w(_a: &Ast, w: W) -> Self { List { start: (w >> 24) as u32 & 0xFF_FFFF, len: w as u32 & 0xFF_FFFF, _p: PhantomData } } }
impl ToW for f64 { fn to_w(&self) -> W { w_num(*self) } }
impl ToW for bool { fn to_w(&self) -> W { if *self { W_TRUE } else { W_FALSE } } }
impl ToW for Str { fn to_w(&self) -> W { self.0 } }
impl ToW for () { fn to_w(&self) -> W { W_ABSENT } }
impl<T: ToW> ToW for Option<T> { fn to_w(&self) -> W { match self { Some(x) => x.to_w(), None => W_ABSENT } } }
impl<T> ToW for List<T> { fn to_w(&self) -> W { T_LIST | (self.start as u64) << 24 | self.len as u64 } }
impl Json for f64 { fn json(&self, _a: &Ast, o: &mut JsonOut) -> bool { if self.is_finite() { use std::fmt::Write; let _ = write!(o.out, "{}", self); } else { o.out.push_str("null"); } false } }
impl Json for bool { fn json(&self, _a: &Ast, o: &mut JsonOut) -> bool { o.out.push_str(if *self { "true" } else { "false" }); false } }
impl Json for Str { fn json(&self, a: &Ast, o: &mut JsonOut) -> bool { json_str(a.text(*self), &mut o.out); false } }
impl Json for () { fn json(&self, _a: &Ast, o: &mut JsonOut) -> bool { o.out.push_str("null"); false } }
impl<T: Json> Json for Option<T> { fn json(&self, a: &Ast, o: &mut JsonOut) -> bool { match self { Some(x) => x.json(a, o), None => ().json(a, o) } } }
impl<T: FromW + Json> Json for List<T> {
    fn json(&self, a: &Ast, o: &mut JsonOut) -> bool { o.out.push('['); json_items::<T>(a, self.start, self.len, 0, o) }
}
fn json_items<T: FromW + Json>(a: &Ast, start: u32, len: u32, mut at: u32, o: &mut JsonOut) -> bool {
    for x in a.items(List::<T> { start: start + at, len: len - at, _p: PhantomData }) {
        if at > 0 { o.out.push(','); }
        at += 1;
        if x.json(a, o) { return o.later(json_items::<T>, start, len, at); }
    }
    o.out.push(']');
    false
}
${RS_UNITS}
fn json_u32(x: u32, out: &mut String) { use std::fmt::Write; let _ = write!(out, "{}", x); }
fn json_str(value: &str, out: &mut String) {
    use std::fmt::Write;
    out.push('"');
    for c in value.chars() {
        match c {
            '"' => out.push_str("\\\\\\""), '\\\\' => out.push_str("\\\\\\\\"), '\\n' => out.push_str("\\\\n"), '\\r' => out.push_str("\\\\r"), '\\t' => out.push_str("\\\\t"),
            '\\u{8}' => out.push_str("\\\\b"), '\\u{c}' => out.push_str("\\\\f"),
            c if (c as u32) < 0x20 => { let _ = write!(out, "\\\\u{:04x}", c as u32); }
            c => out.push(c),
        }
    }
    out.push('"');
}
${decls}

/// One child-stack slot: its value word, grammar tag (-1: none), engine arm (-1: a leaf or marker),
/// span and synthesized attributes.
#[derive(Clone, Copy)]
pub struct Slot { w: W, tag: i32, arm: i32, off: u32, end: u32, sy: [W; ${nsyn}] }
impl Default for Slot { fn default() -> Self { Slot { w: W_ABSENT, tag: -1, arm: -1, off: 0, end: 0, sy: SH_SYN0 } } }
// The plans' slot searches over the arm's slots s (RS_SLOT prints the other reads in place).
fn slot_find(s: &[Slot], lo: usize, hi: usize, t0: isize, t1: isize) -> isize { for i in lo..hi { let t = s[i].tag as isize; if t >= t0 && t <= t1 { return i as isize; } } -1 }
fn slot_find_last(s: &[Slot], lo: usize, hi: usize, t0: isize, t1: isize) -> isize { for i in (lo..hi).rev() { let t = s[i].tag as isize; if t >= t0 && t <= t1 { return i as isize; } } -1 }
fn slot_sep(src: &str, s: &[Slot], i: isize, hi: usize, t0: isize, t1: isize, d: &str) -> isize { if i < 0 || i as usize + 1 >= hi { return i; } let (t, x) = (s[i as usize].tag as isize, &s[i as usize + 1]); if t >= t0 && t <= t1 && &src.as_bytes()[x.off as usize..x.end as usize] == d.as_bytes() { i + 1 } else { i } }
${RS_INLINE} fn slot_at(s: &[Slot], i: usize, lo: usize, hi: usize, t0: isize, t1: isize) -> isize { if i < lo || i >= hi { return -1; } let t = s[i].tag as isize; if t >= t0 && t <= t1 { i as isize } else { -1 } }
/// The first backslash in b from i: 32 bytes per round with SSE2 where it is the baseline (x86_64; a
/// Rust codegen fact: core's memchr does 16 bytes per round with integer words), else a byte loop.
#[cfg(target_arch = "x86_64")]
fn find_backslash(b: &[u8], mut i: usize) -> Option<usize> {
    use std::arch::x86_64::*;
    // SAFETY: SSE2 is part of the x86_64 baseline; every load reads b[i..i + 32] with i + 32 <= b.len().
    unsafe {
        let k = _mm_set1_epi8(b'\\\\' as i8);
        while i + 32 <= b.len() {
            let x = _mm_cmpeq_epi8(_mm_loadu_si128(b.as_ptr().add(i) as *const __m128i), k);
            let y = _mm_cmpeq_epi8(_mm_loadu_si128(b.as_ptr().add(i + 16) as *const __m128i), k);
            let m = _mm_movemask_epi8(_mm_or_si128(x, y));
            if m != 0 { let lo = _mm_movemask_epi8(x) as u32 | (_mm_movemask_epi8(y) as u32) << 16; return Some(i + lo.trailing_zeros() as usize); }
            i += 32;
        }
    }
    b[i..].iter().position(|&c| c == b'\\\\').map(|j| i + j)
}
#[cfg(not(target_arch = "x86_64"))]
fn find_backslash(b: &[u8], i: usize) -> Option<usize> { b[i..].iter().position(|&c| c == b'\\\\').map(|j| i + j) }
/// The items of the list word w in the slab.
fn w_items(slab: &[W], w: W) -> std::iter::Copied<std::slice::Iter<'_, W>> { let s = (w >> 24) as usize & 0xFF_FFFF; slab[s..s + (w as usize & 0xFF_FFFF)].iter().copied() }
fn named_end(s: &[Slot], lo: usize, hi: usize) -> isize { for i in (lo..hi).rev() { let t = s[i].tag; if t >= 0 && t & 1 == 0 { return s[i].end as isize; } } -1 }

/// The shape's AST (and, while parsing, its builder): the nodes, the list slab, the cooked
/// strings; \`root\` the entry rule's value.
#[derive(Default)]
pub struct Ast<'s> {
    pub src: &'s str,
    root: W,
    slab: Vec<W>,
    /// The list stack: the items of the lists being built (each a start index; vList empties its own).
    ls: Vec<W>,${st.wide ? `
    /// The attribute words of the values handed over in registers (value_of; a value's flags hold where).
    wide: Vec<[W; ${nsyn}]>,` : ''}
    owned: Vec<String>,
    ys: [W; ${nsyn}],
    /// The records of the arm being finished (Builder::rec; the plans' slot_rec).
    q: [usize; ${Math.max(0, ...plan.recs.flat()) + 1}],
    ws: Workspace<Slot>,
    /// The token buffer between parses (Builder::toks_mut): a later parse lexes into its capacity.
    toks: Vec<Tok>,
    /// The offsets of the tokens of SH_ESC_KIDS with a backslash in this source (lexed), ascending:
    /// almost always none.
    esc: Vec<u32>,
    nd: Nodes,
}
impl<'s> Ast<'s> {
    /// The entry rule's value.
    pub fn root(&self) -> ${rootTy} { <${rootTy}>::from_w(self, self.root) }
    /// The AST as JSON, as the evaluator's value (src/shape/shape2-eval.ts) serializes.
    pub fn to_json(&self) -> String {
        let mut o = JsonOut { out: String::new(), depth: 0, todo: Vec::new() };
        self.root().json(self, &mut o);
        o.todo.reverse();
        while let Some(t) = o.todo.pop() {
            let n = o.todo.len();
            (t.write)(self, t.a, t.b, t.at, &mut o);
            o.todo[n..].reverse(); // handed over from the lowest node up: the lowest is next
        }
        o.out
    }
    /// The node an id names. An id of another tree, or one kept over a parse into this \`Ast\`, panics or reads a node with
    /// meaningless fields; a build with debug assertions finds nearly all of them and says so.
    ${RS_INLINE} pub fn get<T: Kind>(&self, id: Id<T>) -> T { #[cfg(debug_assertions)] self.nd.check::<T>(id.0); self.nd.at(self, id.0) }
    /// A string's text.
    pub fn text(&self, s: Str) -> &str { self.w_str(s.0) }
    /// A list's elements.
    pub fn items<T: FromW>(&self, l: List<T>) -> impl Iterator<Item = T> + '_ { self.slab[l.start as usize..(l.start + l.len) as usize].iter().map(move |&w| T::from_w(self, w)) }
    fn w_str(&self, w: W) -> &str {
        match w & TAGM {
            T_SPAN => { let o = (w >> 16) as u32 as usize; &self.src[o..o + (w & 0xFFFF) as usize] }
            T_STRI => { let i = w as u32 as usize; if i < SH_NCONST { SH_CONST[i] } else { &self.owned[i - SH_NCONST] } }
            _ => "\\u{0}",
        }
    }
    fn w_own(&mut self, s: String) -> W { self.owned.push(s); T_STRI | (SH_NCONST + self.owned.len() - 1) as u64 }
    /// The word of a string of the source (a span when it fits, else a copy).
    fn w_text<S: AsRef<str>>(&mut self, s: S) -> W {
        let s = s.as_ref();
        let o = s.as_ptr() as usize - self.src.as_ptr() as usize;
        if o <= self.src.len() && s.len() < 0x1_0000 && o < 0x1_0000_0000 { T_SPAN | (o as u64) << 16 | s.len() as u64 } else { self.w_own(s.to_string()) }
    }
    /// The bytes of the string word w (what the plans' switches match on); of a word that is no string, a text no case has.
    ${RS_INLINE} fn w_bytes(&self, w: W) -> &[u8] {
        if w & TAGM == T_SPAN { let o = (w >> 16) as u32 as usize; &self.src.as_bytes()[o..o + (w & 0xFFFF) as usize] } else { self.w_str(w).as_bytes() }
    }
    /// Whether w is the string s, whose constant's word is c.
    ${RS_INLINE} fn w_is_str(&self, w: W, c: W, s: &[u8]) -> bool { w == c || (w & TAGM == T_SPAN || w & TAGM == T_STRI) && self.w_bytes(w) == s }
    /// The list of the items on ls from start: moved into the slab, ls cut back to start.
    fn w_list(&mut self, start: usize) -> W {
        let s = self.slab.len();
        let n = self.ls.len() - start;
        assert!(s + n < 0x100_0000 && n < 0x100_0000, "shape: the list slab exceeds 2^24 words");
        self.slab.extend_from_slice(&self.ls[start..]);
        self.ls.truncate(start);
        T_LIST | (s as u64) << 24 | n as u64
    }${fns.includes('w_list_on(') ? `
    /// The items of the list x, then those on ls from start (ls cut back to start). x stays as it is for any other reader:
    /// a list is its start and its length, and only words behind x are written, which no list holds that is still read.
    /// Where x ends the slab, it grows there. Else it is copied, from ${ROOM} items on with as much room again behind it: the word
    /// before such a list holds how many items were written and how many fit, so a second list made from the same x (the
    /// first was given up, or is kept) finds more written than x has, and is copied. Lists extended one after the other so
    /// cost a fixed number of words an item.
    fn w_list_on(&mut self, x: W, start: usize) -> W {
        const T_ROOM: u64 = 0xFFF8_0000_0000_0000; // (no item's: a number that is not one is written as f64::NAN)
        let (s, n) = if x & TAGM == T_LIST { ((x >> 24) as usize & 0xFF_FFFF, x as usize & 0xFF_FFFF) } else { (0, 0) };
        let (k, e) = (self.ls.len() - start, self.slab.len());
        let room = |used: usize, fit: usize| T_ROOM | (used as u64) << 24 | fit as u64;
        let mut at = s;
        if n >= ${ROOM} && s > 0 && s + n < e && self.slab[s - 1] & TAGM == T_ROOM {
            let fit = self.slab[s - 1] as usize & 0xFF_FFFF;
            if self.slab[s - 1] == room(n, fit) && n + k <= fit {
                self.slab[s + n..s + n + k].copy_from_slice(&self.ls[start..]);
                self.slab[s - 1] = room(n + k, fit);
                self.ls.truncate(start);
                return T_LIST | (s as u64) << 24 | (n + k) as u64;
            }
        }
        let mut end = 0;
        if s + n != e {
            let fit = if n >= ${ROOM} && e + 1 + 2 * (n + k) < 0x100_0000 { 2 * (n + k) } else { 0 };
            if fit > 0 { self.slab.push(room(n + k, fit)); end = e + 1 + fit; }
            at = self.slab.len();
            self.slab.extend_from_within(s..s + n);
        }
        assert!(at + n + k < 0x100_0000, "shape: the list slab exceeds 2^24 words");
        self.slab.extend_from_slice(&self.ls[start..]);
        if end > 0 { self.slab.resize(end, W_ABSENT); }
        self.ls.truncate(start);
        T_LIST | (at as u64) << 24 | (n + k) as u64
    }` : ''}${fns.includes('w_list_in(') ? `
    /// The list of ls[lo, hi), left on ls.
    fn w_list_in(&mut self, lo: usize, hi: usize) -> W {
        let s = self.slab.len();
        let n = hi - lo;
        assert!(s + n < 0x100_0000 && n < 0x100_0000, "shape: the list slab exceeds 2^24 words");
        self.slab.extend_from_slice(&self.ls[lo..hi]);
        T_LIST | (s as u64) << 24 | n as u64
    }` : ''}${fns.includes('w_list_by(') ? `
    /// The list of every by-th word of ls[lo, hi), left on ls.
    fn w_list_by(&mut self, lo: usize, hi: usize, by: usize) -> W { let s = self.ls.len(); for i in (lo..hi).step_by(by) { let w = self.ls[i]; self.ls.push(w); } self.w_list(s) }` : ''}
    // The plans' engine methods (src/shape/shape-plan.ts EXTERNS) other than the slot reads (RS_SLOT).
    ${RS_INLINE} fn src_text(&self, a: u32, b: u32) -> SrcStr<'s> { SrcStr(&self.src[a as usize..b as usize]) }
    /// The word of the source text s[a, b): its span (w_text without the string in between).
    ${RS_INLINE} fn text_span(&mut self, a: u32, b: u32) -> W { if b - a < 0x1_0000 { T_SPAN | (a as u64) << 16 | (b - a) as u64 } else { let s = self.src_text(a, b); self.w_text(s) } }
${escKids.length ? `    /// cook_identifier_name of one token s[a, b) of SH_ESC_KIDS: its span when no such token has an escape.
    ${RS_INLINE} fn cook_ident_span(&mut self, a: u32, b: u32) -> W { if self.esc.is_empty() || self.esc.binary_search(&a).is_err() { self.text_span(a, b) } else { self.cook_ident_slow(a, b) } }
    #[inline(never)] fn cook_ident_slow(&mut self, a: u32, b: u32) -> W { let s = self.src_text(a, b); self.cook_identifier_name(s.as_str()) }
` : ''}    /// The tokens of SH_ESC_KIDS that contain a backslash, into esc: each backslash of the source
    /// (memchr) is looked up in the token table (sorted by offset); a token's other backslashes are skipped.
    fn esc_scan(src: &str, toks: &[Tok], esc: &mut Vec<u32>) {
        esc.clear();
        if SH_ESC_KIDS.is_empty() { return; }
        let b = src.as_bytes();
        let mut p = 0usize;
        while let Some(q) = find_backslash(b, p) {
            let t = toks.partition_point(|t| (t.end as usize) <= q);
            if t < toks.len() && (toks[t].off as usize) <= q {
                if SH_ESC_KIDS.contains(&toks[t].kid) { esc.push(toks[t].off); }
                p = toks[t].end as usize;
            } else { p = q + 1; }
        }
    }
    /// The span of a node of any kind (its first two words); a record has none.
    fn w_span(&self, x: W) -> Option<(u32, u32)> {
        if x & TAGM != T_NODE { return None; }
${T.kinds.some((k) => k.record) ? `        if matches!((x >> 32) as u32 & 0xFFFF, ${T.kinds.flatMap((k, i) => (k.record ? [i] : [])).join(' | ')}) { return None; }
` : ''}        let n = self.nd.at::<Span>(self, x as u32);
        Some((n.0, n.1))
    }
    fn val_start(&self, x: W, dflt: u32) -> isize {
        if let Some((s, _)) = self.w_span(x) { return s as isize; }
        if x & TAGM == T_LIST { let mut it = w_items(&self.slab, x); if let (Some(f), Some(l)) = (it.next(), w_items(&self.slab, x).last()) { if let (Some((s, _)), Some(_)) = (self.w_span(f), self.w_span(l)) { return s as isize; } } }
        dflt as isize
    }
    fn val_end(&self, x: W, dflt: u32) -> isize {
        if let Some((_, e)) = self.w_span(x) { return e as isize; }
        if x & TAGM == T_LIST { let mut it = w_items(&self.slab, x); if let (Some(f), Some(l)) = (it.next(), w_items(&self.slab, x).last()) { if let (Some(_), Some((_, e))) = (self.w_span(f), self.w_span(l)) { return e as isize; } } }
        dflt as isize
    }
    fn self_syn(&self, k: isize) -> W { self.ys[k as usize] }
    fn rec_get(&self, x: W, f: &str) -> W { ${recFields.length ? 'let id = x as u32; ' : ''}match ((x >> 32) as u32 & 0xFFFF, f) { ${recFields.join(', ')}${recFields.length ? ', ' : ''}_ => W_ABSENT } }
    fn v_drop_last(&self, x: W, c: bool) -> W { if c && x & 0xFF_FFFF != 0 { x - 1 } else { x } }
${[...new Set(plan.cooks.flatMap((c) => [c, ...(RS_COOK_NEEDS[c] ? [RS_COOK_NEEDS[c]!] : [])]))].map((c) => `    ${RS_COOKS[c]}`).join('\n')}
    /// Engine arm id's value over slots s[b..] (its synthesized attributes first, into ys): the
    /// dispatch on a run-time id (Builder::node); an accept site names its arm (construct_arm).
    fn construct(&mut self, id: usize, s: &[Slot], b: usize, off: u32, end: u32) -> W {
${nsyn ? `        self.ys = SH_SYN0;
        match id { ${synArms.map((x) => `${x.id} => { ${synCalls(x.id)}}`).join(' ')} _ => {} }
` : ''}        match id {
${slotted.map((a) => `            ${a.id} => self.construct${a.id}(s, b, off, end),`).join('\n')}
            _ => W_MISS | ${tplMiss},
        }
    }
    /// construct of the arm A an accept site names: the matches fold to the arm's own calls.
    ${RS_INLINE}
    fn construct_arm<const A: u16>(&mut self, s: &[Slot], b: usize, off: u32, end: u32) -> W {
${nsyn ? `        match A { ${synArms.map((x) => `${x.id} => { self.ys = SH_SYN0; ${synCalls(x.id)}}`).join(' ')} _ => {} }
` : ''}        match A {
${slotted.map((a) => `            ${a.id} => self.construct${a.id}(s, b, off, end),`).join('\n')}
            _ => W_MISS | ${tplMiss},
        }
    }
${fns.split('\n').map((l) => (l ? `    ${l}` : l)).join('\n')}
}
impl<'s> Builder for Ast<'s> {
    type H = Slot;
    fn lexed(&mut self, src: &str, toks: &[Tok]) { let mut esc = std::mem::take(&mut self.esc); Self::esc_scan(src, toks, &mut esc); self.esc = esc; }
    ${RS_INLINE}
    fn leaf(&mut self, scratch: &mut Vec<Slot>, _tt_id: u16, _tok_idx: u32, off: u32, end: u32) -> bool {
        scratch.push(Slot { w: W_ABSENT, tag: -1, arm: -1, off, end, sy: SH_SYN0 });
        true
    }
    fn node(&mut self, scratch: &mut Vec<Slot>, sb: usize, rule_id: u16, off: u32, end: u32, _tok_start: u32, _tok_end: u32) {
        let id = rule_id as usize;
        if SH_DEBUG { eprintln!("node arm {} {:?} slots {:?}", id, SH_ARM_NAME.get(id).map(|&i| SH_CONST[i as usize]), scratch[sb..].iter().map(|x| (x.tag, x.arm, x.off, x.end)).collect::<Vec<_>>()); }
        let w = self.construct(id, &scratch[..], sb, off, end);
        scratch.truncate(sb);
        scratch.push(Slot { w, tag: -1, arm: id as i32, off, end, sy: self.ys });
    }
    /// The finish of the arm A an accept site names: its construct plan reads the child stack in
    /// place, and its slot is returned (not pushed: the caller pushes what it keeps).
    ${RS_INLINE}
    fn finish_arm<const A: u16>(&mut self, scratch: &mut Vec<Slot>, sb: usize, fallback_off: u32, _tok_start: u32, _tok_end: u32, _toks: &[Tok]) -> (Slot, u32, bool) {
        let n = scratch.len();
        let (off, end) = if n > sb { (scratch[sb].off, scratch[n - 1].end) } else { (fallback_off, fallback_off) };
        if SH_DEBUG { eprintln!("node arm {} {:?} slots {:?}", A, SH_ARM_NAME.get(A as usize).map(|&i| SH_CONST[i as usize]), scratch[sb..].iter().map(|x| (x.tag, x.arm, x.off, x.end)).collect::<Vec<_>>()); }
        let w = self.construct_arm::<{ A }>(&scratch[..], sb, off, end);
        scratch.truncate(sb);
        (Slot { w, tag: -1, arm: A as i32, off, end, sy: ${synArms.length ? `if matches!(A, ${synArms.map((x) => x.id).join(' | ')}) { self.ys } else { SH_SYN0 }` : 'SH_SYN0'} }, off, true)
    }
    ${RS_INLINE} fn span_of(&self, h: Slot, _toks: &[Tok]) -> (u32, u32) { (h.off, h.end) }
    ${RS_INLINE} fn checkpoint(&self) -> (usize, usize) { (self.slab.len(), self.owned.len()) }
    ${RS_INLINE} fn restore(&mut self, ck: (usize, usize)) { self.slab.truncate(ck.0); self.owned.truncate(ck.1); }
    fn dummy_h() -> Slot { Slot::default() }
    ${RS_INLINE} fn workspace_mut(&mut self) -> Option<&mut Workspace<Slot>> { Some(&mut self.ws) }
    ${RS_INLINE} fn toks_mut(&mut self) -> Option<&mut Vec<Tok>> { Some(&mut self.toks) }
    fn tok_range(&self, _h: Slot) -> (u32, u32) { (0, 0) }
    fn head_span(&self, _h: Slot, _toks: &[Tok]) -> (u32, u32) { unreachable!() }
    ${RS_INLINE} fn value_of(&mut self, h: Slot) -> (u64, u64) { ${st.wide ? `self.wide.push(h.sy); (h.w, 1 | ((h.arm as u32) as u64 & 0xffff) << 16 | (self.wide.len() as u64) << 32)`
      : `(h.w, 1${plan.syn.map((_, k) => ` | (h.sy[${k}] == W_TRUE) as u64 * ${2 << k}`).join('')} | ((h.arm as u32) as u64) << 16)`} }
    ${RS_INLINE} fn slot_of(&self, w: u64, f: u64, off: u32, end: u32) -> Slot { Slot { w, tag: -1, arm: (f >> 16) as ${st.wide ? 'u16 as ' : ''}i32, off, end, sy: ${st.wide ? 'self.wide[(f >> 32) as usize - 1]' : `[${plan.syn.map((_, k) => `syn_word(f, ${2 << k})`).join(', ')}]`} } }
    ${RS_INLINE} fn with<R>(&mut self, f: impl FnOnce(&mut Ast<'_>) -> R) -> R { f(self) }
    ${RS_INLINE} fn tag(&mut self, scratch: &mut Vec<Slot>, t: i32) { let n = scratch.len(); scratch[n - 1].tag = t; }
    ${RS_INLINE} fn rec(&mut self, k: usize, v: usize) { self.q[k] = v; }
    fn mark(&mut self, scratch: &mut Vec<Slot>, c: usize, mt: i32) {
        let mut m = if scratch.len() > c { scratch[c] } else { Slot::default() };
        m.w = W_ABSENT; m.tag = mt; m.arm = -1; m.end = m.off; m.sy = SH_SYN0;
        scratch.insert(c, m);
    }
}
/// Why a text has no AST: the grammar does not derive it, or the value of its root is one the shape leaves out.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ShapeError { Syntax(SyntaxError), Missing(&'static str) }
impl std::fmt::Display for ShapeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { match self { ShapeError::Syntax(e) => e.fmt(f), ShapeError::Missing(m) => write!(f, "shape: {}", m) } }
}
impl std::error::Error for ShapeError {}
/// The shape's AST of \`src\`.
pub fn parse_shape(src: &str) -> Result<Ast<'_>, ShapeError> {
    let mut a = Ast::default();
    parse_shape_into(src, &mut a)?;
    // One parse: the token buffer kept for a next parse is not held by the AST it returns.
    a.toks = Vec::new();
    Ok(a)
}
/** parse_shape into \`a\`, emptied first: its nodes, slab and buffers keep their capacity. */
pub fn parse_shape_into<'s>(src: &'s str, a: &mut Ast<'s>) -> Result<(), ShapeError> {
    a.src = src;
    a.ys = SH_SYN0;
    a.slab.clear(); a.ls.clear();${st.wide ? ' a.wide.clear();' : ''} a.owned.clear(); a.nd.clear();
    let h = parse_with(src, a).map_err(ShapeError::Syntax)?;
    if h.w & TAGM == T_MISS { return Err(ShapeError::Missing(SH_CONST[h.w as u32 as usize])); }
    a.root = h.w;
    Ok(())
}
impl<'s> Ast<'s> {
}
`;
  return body;
}

/** The plans the printed sites run, as Ast methods: every plan function takes &mut self (a node is pushed). */
export function rsPlanFns(fns: Fn[], ident: (n: string) => string): Fn[] {
  const st = cur(), slotted = fns.filter((f) => { const m = /^(?:construct|syn\d+_)(\d+)$/.exec(f.name); return m === null || st.slotArms.has(Number(m[1])); });
  for (const f of slotted) if (!f.extern) st.planFns.add(ident(f.name));
  return [...slotted, ...DIRECT_EXTERNS, ...directFns(st)].map((f) => (f.extern ? f : { ...f, reads: false }));
}
const directFns = (st: RsShape): Fn[] => [...st.directArms].sort((a, b) => a - b).flatMap((id) => { const d = st.plan.direct.get(id)!; return [...[...d.ends.values()].flatMap((e) => [e.fn, ...e.syn.flatMap((a) => ('fn' in a ? [a.fn] : []))]), ...[...d.lists.values()].flatMap((l) => (l.elem ? [l.elem.fn] : []))]; });
export type { Cx, R };
