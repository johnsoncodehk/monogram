// Typed algorithm IR: a family is authored once as `Fn[]` and printed by whichever target supplies
// a `Lowering`. This module assumes no target and no surface syntax: it walks the IR, tracks
// types, mutability and ownership, decides where a numeric conversion is needed, and hands every
// construct — literals, operators, grouping, calls, indexing, statements, blocks, comments,
// function shells — to the lowering as already-printed children. Every branch and loop of the
// algorithm comes from the IR; a lowering only spells it.
import { type TextUnits, utf8Of, unitLen } from '../grammar/text-units.ts';

// `pos`: a token index or text offset held in a record field (a lowering may store it narrow).
// `idx`: a count or list index, never negative (a lowering may give it its unsigned size type).
// `byte`: an engine field of 0..255 (a state word); read it through `toInt` before arithmetic.
export type Num = 'int' | 'lid' | 'depth' | 'pos' | 'idx' | 'byte';
// A record a family declares (`RecordDecl`), and a list of such records.
export type RecTy = `rec_${string}`;
export type RecListTy = `recs_${string}`;
// An optional record: one record of a declared type, or none.
export type OptTy = `opt_${string}`;
// `ints`: a list of plain ints (an int stack, a decoded int table). `idxs`: a list of token indices, in the engine's width.
// `cells`: the ints a lexer writes (indent-family.ts), a token's in one push; Go and Rust hold them as `ints` and print a push an int.
// A SHAPE VALUE (the AST a shape builds, src/shape/shape-plan.ts): `val_any` is the uniform handle (a
// node, a list, a record, a scalar, or absent); `vals_any` a list of them. The suffix leaves room
// for typed handles (`val_<Kind>`).
export type ValTy = `val_${string}`;
export type ValListTy = `vals_${string}`;
export type ListTy = 'metas' | 'toks' | 'bools' | 'depths' | 'ints' | 'cells' | 'idxs' | 'edits' | RecListTy | ValListTy;
// `log`: a parse's slash log, or none (relex-family.ts RelexMode.log): only a parameter, handed on to the lexer's step. A target
// whose lexer reads the log from the module has none (Lowering.logParam).
export type Ty = Num | 'log' | 'bool' | 'str' | 'meta' | 'tok' | 'edit' | RecTy | OptTy | ListTy | ValTy;
export type MetaInt = 'pd' | 'fd' | 'td';
export type MetaFlag = 'lc' | 'lb' | 'hd';
export type TokInt = 'off' | 'end' | 'kid' | 'lid' | 'fl';
// ult: a < b with both read as unsigned ints of the target's width (a negative int above every
// non-negative one; ints of 32 bits or less, as a row's are).
// band / bor: the bitwise and / or of two ints.
export type BinOp = 'add' | 'sub' | 'shr' | 'shl' | 'band' | 'bor' | 'lt' | 'ult' | 'le' | 'gt' | 'ge' | 'eq' | 'ne' | 'and' | 'or';
export const COMPARISON = new Set<BinOp>(['lt', 'ult', 'le', 'gt', 'ge', 'eq', 'ne']);

// A document's meta: the lexer state right after a token (its paren, flow and frame depths, and three flags of the regex rule).
// What the token is (kind, span, flags) is the token list's beside it alone.
export type MkMeta = { fd: Expr; pd: Expr; lc: Expr; lb: Expr; hd: Expr; td: Expr };
// Argument order of the target runtime's meta constructor.
export const MK_META_ORDER: (keyof MkMeta)[] = ['fd', 'pd', 'lc', 'lb', 'hd', 'td'];

export type Expr =
  | { k: 'int'; v: number }
  | { k: 'bool'; v: boolean }
  | { k: 'str'; v: string }
  | { k: 'var'; name: string }
  | { k: 'bin'; op: BinOp; a: Expr; b: Expr }
  | { k: 'not'; e: Expr }
  | { k: 'len'; e: Expr }
  | { k: 'at'; list: Expr; i: Expr }
  | { k: 'metaInt'; m: Expr; f: MetaInt }
  | { k: 'metaFlag'; m: Expr; f: MetaFlag }
  | { k: 'tokInt'; t: Expr; f: TokInt }
  | { k: 'tokNl'; t: Expr }
  | { k: 'editInt'; e: Expr; f: 'start' | 'end' }
  | { k: 'editText'; e: Expr }
  | { k: 'tokText'; text: Expr; t: Expr }
  // A field of a record the family declares; a new record of it, every field given.
  | { k: 'field'; e: Expr; f: string }
  | { k: 'mkRec'; rec: string; fields: Record<string, Expr> }
  // An optional record (`opt_<rec>`): none, one holding the record e, and whether e holds one.
  | { k: 'none'; rec: string }
  | { k: 'some'; e: Expr }
  | { k: 'isSome'; e: Expr }
  // The record an optional holds; it must hold one (a read guarded by isSome).
  | { k: 'unwrap'; e: Expr }
  | { k: 'substr'; s: Expr; a: Expr; b: Expr }
  | { k: 'lidOf'; s: Expr }
  | ({ k: 'mkMeta' } & MkMeta)
  | { k: 'shiftTok'; t: Expr; delta: Expr }   // a token moved by delta (a new one; its other fields kept)
  | { k: 'retok'; t: Expr; end: Expr; kid: Expr }   // a token that begins where t does, of another end and kind (a new one; not in an indent grammar)
  | { k: 'metaEq'; a: Expr; b: Expr }
  | { k: 'tokEq'; a: Expr; b: Expr }          // every field of two tokens equal
  | { k: 'call'; fn: string; args: Expr[] }
  | { k: 'splice'; s: Expr; a: Expr; b: Expr; ins: Expr }
  // Only as a str local's initial value: the local starts as the string e, lent (no copy of e is
  // made), and may later be assigned a string the function made (copy on write).
  | { k: 'lend'; e: Expr }
  // `cap` is an exact final length; a list without one grows as it is pushed to. `text`: the text whose tokens
  // the list will hold, for a target that takes its room by it.
  | { k: 'newList'; ty: ListTy; cap?: Expr; text?: Expr }
  | { k: 'falses'; n: Expr }
  | { k: 'noLog' }
  // A new list of n ints, each 0.
  | { k: 'zeros'; n: Expr }
  // The code unit of s at i, 0 <= i < len(s), in the target's native string units.
  | { k: 'code'; s: Expr; i: Expr }
  // Whether the literal occurs in s at i, 0 <= i <= len(s).
  | { k: 'hasAt'; s: Expr; i: Expr; lit: string }
  // The literal's length in the target's native string units, or the longest one's of several, and `plus` (an int
  // constant). The only way a text of the grammar becomes a distance: a JavaScript `.length` counts UTF-16 units.
  | { k: 'litLen'; lit: string | readonly string[]; plus?: number }
  // Whether c is a member of a declared CharSet (only ASCII codes are ever members).
  | { k: 'inSet'; set: string; c: Expr }
  // The end of the run of code units in a declared CharSet from i (0 <= i <= len(s)): the first
  // j >= i at which s ends or its code unit is not a member.
  | { k: 'runEnd'; set: string; s: Expr; i: Expr }
  // Where the literal (non-empty) next occurs in s from i (0 <= i <= len(s)): the first j >= i at
  // which s has it, or len(s) when there is none.
  | { k: 'find'; s: Expr; i: Expr; lit: string }
  // Where any of the stops (characters of the Basic Multilingual Plane, no surrogate; sorted, no
  // repeats) next occurs in s from i (0 <= i <= len(s)): the first j >= i at which s has one, or
  // len(s) when there is none. A stop beyond ASCII is found at its first unit.
  | { k: 'findAny'; s: Expr; i: Expr; stops: number[] }
  // The concatenation of two or more strings, a new string (for messages: a cold path).
  | { k: 'cat'; parts: Expr[] }
  // Element i of a declared constant int table (`IntTable`), an int; 0 <= i < its length.
  | { k: 'tab'; t: string; i: Expr }
  // A number as an int (its arithmetic may go below zero, which an idx's may not).
  | { k: 'toInt'; e: Expr }
  // A field of the engine (`EngineField`), read in a method.
  | { k: 'eng'; f: string }
  // ── Shape values (src/shape/shape-plan.ts: a shape's construct plans), printed by Lowering.shape ──
  // A scalar constant; no value (a node field holding it is omitted, a list element is null); the
  // text of a string; a node of kind `kind` (a string value) spanning start..end, its fields in
  // order (an absent one omitted); a plain record; a list value of a value list.
  | { k: 'vConst'; v: string | number | boolean | null }
  | { k: 'vAbsent' }
  | { k: 'vText'; e: Expr }
  // `kinds`: every constant kind `kind` can be (src/shape/shape2-schema.ts kindsOf), for a typed printer.
  | { k: 'mkNode'; kind: Expr; kinds: string[]; fields: { name: string; e: Expr }[]; start: Expr; end: Expr }
  | { k: 'mkRecord'; fields: { name: string; e: Expr }[] }
  // A node looked into (`e` a variable that holds one): whether it is of `kind`; its field `f` (absent when it has none);
  // the node itself with other `fields` and another span, taken over (nothing else reads it). `kinds`: those that can
  // be there and have what is read; any other makes the value missing (`where`).
  | { k: 'vIsKind'; e: Expr; kind: string }
  | { k: 'vField'; e: Expr; f: string; kinds: string[]; where: string }
  | { k: 'vWith'; e: Expr; fields: { name: string; e: Expr }[]; start: Expr; end: Expr; kinds: string[]; where: string }
  | { k: 'vList'; e: Expr }
  // A value list under construction (its items pushed by vPush, read once by vList). Lists of one
  // plan nest last-in first-out: each is opened, filled and closed (vList) inside the one plan step
  // that builds it, an item pushed only after its own value is complete (src/shape/shape-plan.ts).
  | { k: 'vNewList' }
  // The list of the elements of the list value `base` followed by those of the value list `e`, in time that does not grow
  // with `base` when lists are extended one after the other (a union's members, each operator adding one). `base` keeps its
  // own elements for whoever else reads it, unless `own`: nothing reads it, or what holds it, after this.
  | { k: 'vListOn'; base: Expr; e: Expr; own: boolean }
  // The elements of a list value (a value list; a spread item reads it).
  | { k: 'vItems'; e: Expr }
  // Whether a value is the scalar v (bool); whether it is a value at all (not absent).
  | { k: 'vIs'; e: Expr; v: string | number | boolean | null }
  | { k: 'vPresent'; e: Expr }
  // A value read as a child: e, failing loudly when e is a MISSING value (an arm the shape does
  // not map, or one outside what the printer's plan supports); a missing value itself.
  | { k: 'vNeed'; e: Expr }
  | { k: 'vMissing'; where: string; why: 'unmapped' | 'unsupported' };

export type Stmt =
  | { k: 'let'; name: string; ty: Ty; init: Expr }
  | { k: 'set'; name: string; e: Expr }
  // `eng` (setAt, push, truncate): the list is the engine field of that name, not a local.
  | { k: 'setAt'; list: string; i: Expr; e: Expr; eng?: boolean }
  // `more`: the values appended after `e` in the same step (none of them reads the list).
  | { k: 'push'; list: string; e: Expr; more?: Expr[]; eng?: boolean }
  // The list cut to its first n elements, n <= its length (a pop: length - 1).
  | { k: 'truncate'; list: string; n: Expr; eng?: boolean }
  // A value pushed onto a value list under construction (vNewList).
  | { k: 'vPush'; list: string; e: Expr }
  // Every element of a list (of the same type) pushed onto a local list, in order.
  | { k: 'extend'; list: string; from: Expr }
  // A local list (metas or toks) changed in place: its elements [a, b) replaced by the first n of `from` (a list of the
  // same type; the elements after b move). A local list of tokens: its elements from `from` on moved by delta units (their off and end; their other fields kept).
  | { k: 'spliceIn'; list: string; a: Expr; b: Expr; from: Expr; n: Expr }
  | { k: 'shiftFrom'; list: string; from: Expr; delta: Expr }
  // Meta i of a local list changed in place: its pd moved by dpd, its flags lc (flip's bit 0) and lb (bit 1) turned over.
  | { k: 'carryAt'; list: string; i: Expr; dpd: Expr; flip: Expr }
  // A field of a local record (a copy the function owns) or of a by-reference record parameter.
  | { k: 'setField'; name: string; f: string; e: Expr }
  // A field of the engine (`EngineField`) written, in a method.
  | { k: 'setEng'; f: string; e: Expr }
  // A call of a function that returns nothing, for its effect.
  | { k: 'run'; call: Expr & { k: 'call' } }
  | { k: 'if'; c: Expr; then: Stmt[]; else?: Stmt[] }
  | { k: 'while'; c: Expr; body: Stmt[] }
  | { k: 'for'; v: string; from: Expr; to: Expr; body: Stmt[] }
  | { k: 'forEach'; v: string; list: Expr; body: Stmt[] }
  | { k: 'break' }
  | { k: 'return'; es: Expr[] }
  | { k: 'letCall'; names: string[]; call: Expr & { k: 'call' } }
  | { k: 'setCall'; names: string[]; call: Expr & { k: 'call' } }
  // One lexer step: `lexFrom(text, pos, ...state, out, 1)` reassigning pos and every state var,
  // and `err` (an `opt_LexErr` local): the lexer's error, or none. The lexer itself is emitted per
  // target outside this IR; `state` follows its parameter order. `total`: a total lex's step (the
  // recovery module's lexer, total parsing's: an unterminated token is a token, a soft error).
  // `slash`: the lexer records its slash tokens (parser-ir.ts hasSlashSkips) into a list the step passes and
  // nothing reads (a window's tokens are not the stream's). `goal`: the goal word the text is lexed in, where
  // the lexer reads it (ParserIR.gates). `records`: the lexer takes a list of metas (relex-family.ts
  // lexRecords); given one (`metas`), it does not stop at a token: it records the state after it and lexes on.
  | { k: 'lexStep'; text: Expr; pos: string; out: string; state: string[]; err: string; total?: boolean; slash?: boolean; sl?: string; log?: string; records?: boolean; metas?: string; goal?: Expr }
  // The whole text lexed: new locals `out` (the tokens) and `err` (`opt_LexErr`: the lexer's error,
  // or none; with an error the tokens are unspecified). `total`: a total lex (as lexStep's).
  | { k: 'lexAll'; text: Expr; out: string; err: string; total?: boolean; goal?: Expr }
  | { k: 'comment'; text: string }
  // A case on a string shape value (`vConst` strings): the first case equal to it, else `else`.
  | { k: 'switch'; on: Expr; cases: { v: string; body: Stmt[] }[]; else: Stmt[] };

// `ref`: a record the function writes, passed by reference (the caller's local is changed).
// `take`: a list the function takes from its caller (the caller passes a list it owns and does not read it again): the
// function may change it in place and return it.
export interface Param { name: string; ty: Ty; ref?: boolean; take?: boolean }
// `inline`: called once per token from a lexer's dispatch loop, or a parser cursor's token test
// (cursor.algo.ts). A lowering may ask its compiler to inline it, or splice it into its call sites at generation time (`spliceInline`).
// `cold`: kept out of line, with no hint about the branch that calls it: called only on a path normal
// input does not take (an error), or once per long token from a hot loop whose own loop over the
// token is its cost (a skip token's scanner, once per comment), so that the hot loop's registers are
// allocated without it.
// `rare`: called from a hot loop on a branch the loop seldom takes (a mixfix led in a Pratt loop);
// a lowering keeps it out of line and may tell its compiler the branch is unlikely, so the loop's
// registers are allocated for its common path (Rust: `#[cold]`).
// `extern`: a signature only; the target prints the function itself (a runtime routine whose
// data or spelling is the target's), so `printFns` skips it.
// `method`: a function of the target's engine (a receiver the lowering names: the state a family
// reads and writes through its extern methods, such as a parser's position and builder). It is
// printed and called as the lowering spells a method; a method calls any function, a non-method
// only non-methods. `reads`: a method that only reads the engine (it calls only such methods), so
// another method's argument may call it (Rust: `&self`, which a `&mut self` call's argument may borrow).
// `of: 'parse'` (an extern method, an engine field): it is the PARSE's that the family's engine drives, not the engine's
// own. The recovery interpreter's engine holds a parse and the interpreter's state; the lowering spells both accesses.
export interface Fn { name: string; doc: string; params: Param[]; ret: Ty[]; body: Stmt[]; inline?: boolean; cold?: boolean; rare?: boolean; extern?: boolean; method?: boolean; reads?: boolean; of?: 'parse' }
export type CodeRange = [number, number];
// A field of the engine a family's methods read and write directly (`eng` / `setEng`): its state
// that every target keeps under one name (the parser's position, token list, look extent). The
// family declares its type; the lowering spells the access (`Lowering.engine`) and keeps the field.
export interface EngineField { name: string; ty: Ty; of?: 'parse' }
// A record type a family declares: its fields in declaration order. The lowering spells the
// record's type and its field reads; a field's type is a number kind or bool.
export interface RecordDecl { name: string; fields: { name: string; ty: Num | 'bool' }[] }
// `cold`: tested only off the hot path (inSet, never runEnd), so a target may spell its table
// shorter at the price of a few instructions per test.
export interface CharSet { name: string; ranges: CodeRange[]; cold?: boolean }
// The 64 bits from unit `base` of a cold set's 128-bit mask (its members are ASCII), as a hex literal.
export function unitMask(rs: CodeRange[], base: number): string {
  let m = 0n;
  for (const [lo, hi] of rs) for (let c = Math.max(lo, base); c <= Math.min(hi, base + 63); c++) m |= 1n << BigInt(c - base);
  return `0x${m.toString(16)}`;
}

export const ELEM: Record<Exclude<ListTy, RecListTy>, Ty> = { metas: 'meta', toks: 'tok', bools: 'bool', depths: 'depth', ints: 'int', cells: 'int', idxs: 'idx', edits: 'edit' };

// A constant int table a family reads (`tab`): its values, each >= -1. It is printed PACKED (one
// string literal, `packInts`) and decoded by the shared `unpackInts` when the target's engine first
// needs it; where the decoded table lives and when it is decoded is the target's (`Lowering.tab`).
export interface IntTable { name: string; data: number[] }
// The packing: each value v >= -1 as v + 1, low digits first, one character per digit: a value's
// last digit is the character 35 + d (d < 57, '#'..'['), each digit before it 93 + d (d < 32, base
// 32: ']'..'|'). Printable in every target, and neither '"' nor '\\' (the characters a target escapes).
export function packInts(data: readonly number[]): string {
  let out = '';
  for (const v of data) {
    if (!Number.isInteger(v) || v < -1) throw new Error(`algo-ir: an int table holds integers >= -1, not ${v}`);
    let u = v + 1;
    while (u >= 57) { out += String.fromCharCode(93 + (u % 32)); u = Math.floor(u / 32); }
    out += String.fromCharCode(35 + u);
  }
  return out;
}
const iv = (name: string): Expr => ({ k: 'var', name });
const ib = (op: BinOp, a: Expr, b: Expr): Expr => ({ k: 'bin', op, a, b });
const ii = (v: number): Expr => ({ k: 'int', v });
// The decoding of packInts, printed with every family that declares a table.
export const UNPACK_INTS: Fn = {
  name: 'unpackInts',
  doc: 'The int table packed in s (algo-ir packInts).',
  params: [{ name: 's', ty: 'str' }],
  ret: ['ints'],
  body: [
    { k: 'let', name: 'out', ty: 'ints', init: { k: 'newList', ty: 'ints' } },
    { k: 'let', name: 'v', ty: 'int', init: ii(0) },
    { k: 'let', name: 'sh', ty: 'int', init: ii(0) },
    { k: 'let', name: 'i', ty: 'int', init: ii(0) },
    { k: 'while', c: ib('lt', iv('i'), { k: 'len', e: iv('s') }), body: [
      { k: 'let', name: 'd', ty: 'int', init: { k: 'code', s: iv('s'), i: iv('i') } },
      { k: 'if', c: ib('ge', iv('d'), ii(93)), then: [
        { k: 'set', name: 'v', e: ib('add', iv('v'), ib('shl', ib('sub', iv('d'), ii(93)), iv('sh'))) },
        { k: 'set', name: 'sh', e: ib('add', iv('sh'), ii(5)) },
      ], else: [
        { k: 'push', list: 'out', e: ib('sub', ib('add', iv('v'), ib('shl', ib('sub', iv('d'), ii(35)), iv('sh'))), ii(1)) },
        { k: 'set', name: 'v', e: ii(0) },
        { k: 'set', name: 'sh', e: ii(0) },
      ] },
      { k: 'set', name: 'i', e: ib('add', iv('i'), ii(1)) },
    ] },
    { k: 'return', es: [iv('out')] },
  ],
};
export const isNum = (t: Ty): t is Num => t === 'int' || t === 'lid' || t === 'depth' || t === 'pos' || t === 'idx' || t === 'byte';
export const isRec = (t: Ty): t is RecTy => t.startsWith('rec_');
export const isRecList = (t: Ty): t is RecListTy => t.startsWith('recs_');
export const isOpt = (t: Ty): t is OptTy => t.startsWith('opt_');
export const isValTy = (t: Ty): t is ValTy => t.startsWith('val_');
export const isValList = (t: Ty): t is ValListTy => t.startsWith('vals_');
export const isList = (t: Ty): t is ListTy => t in ELEM || isRecList(t) || isValList(t);
// The element type of a list type; the record name of a record or record-list type.
export const elemOf = (t: ListTy): Ty => (isRecList(t) ? `rec_${t.slice(5)}` : isValList(t) ? `val_${t.slice(5)}` : ELEM[t as Exclude<ListTy, RecListTy | ValListTy>]);
export const recName = (t: RecTy | RecListTy | OptTy): string => t.slice(t.indexOf('_') + 1);

// Printed expression: `c` has native type `nat`. `prec` is the lowering's own binding strength
// (the printer only compares it with ATOM, "never needs grouping"); `owned` marks values the
// expression owns (meaningful for lowerings with `owns`); `lit` marks untyped numeric literals.
// `parts`: a token value where the lowering has no token objects (`splitToks`): its off, end and word.
// `eng`: the value is an engine field's.
export interface R { c: string; ty: Ty; nat: string; prec: number; lit?: boolean; owned?: boolean; parts?: readonly [string, string, string]; eng?: true }
export type Printed = { c: string; prec: number };
interface VarInfo { ty: Ty; owned: boolean; lent?: boolean }

export const ATOM = 100;

// The name of the routine that finds the first of `stops` (one per set of stops a family uses).
export const findAnyName = (stops: readonly number[]): string => `lexFindAny${stops.map((c) => c.toString(16).toUpperCase()).join('_')}`;
// A set of stops in UTF-8, for a lowering that scans bytes eight at a time. `masks`: the byte
// tests one round ORs together, each flagging (at least) every byte that may begin a stop: `below`
// n flags every byte < n (one test for several control-character stops; it also flags the other
// bytes below n, which the confirmation rejects), `eq` b flags every byte equal to b. `confirm`:
// at a flagged byte, the stops it may begin, by their bytes after the first: `one` the stops of
// one byte, `wide` the longer ones grouped by their bytes before the last.
export type StopBytes = {
  masks: ({ below: number } | { eq: number })[];
  one: number[];
  wide: { head: number[]; last: number[] }[];
};
export function stopBytes(stops: readonly number[]): StopBytes {
  const seqs = stops.map((c) => utf8Of(String.fromCharCode(c)));
  const one = seqs.filter((q) => q.length === 1).map((q) => q[0]!);
  const masks: StopBytes['masks'] = one.length > 1 && one.every((b) => b < 0x20) ? [{ below: Math.max(...one) + 1 }] : one.map((b) => ({ eq: b }));
  const wide: StopBytes['wide'] = [];
  for (const q of seqs.filter((q) => q.length > 1)) {
    const head = q.slice(0, -1), g = wide.find((w) => w.head.join() === head.join());
    if (g) g.last.push(q[q.length - 1]!); else wide.push({ head, last: [q[q.length - 1]!] });
  }
  for (const lead of [...new Set(wide.map((w) => w.head[0]!))]) masks.push({ eq: lead });
  return { masks, one, wide };
}
export function checkStops(stops: readonly number[]): void {
  if (stops.length === 0) throw new Error('algo-ir: findAny() of no stops');
  stops.forEach((c, k) => {
    if (!Number.isInteger(c) || c < 0 || c > 0xffff || (c >= 0xd800 && c <= 0xdfff)) throw new Error(`algo-ir: findAny() stop ${c} is not one BMP character`);
    if (k > 0 && c <= stops[k - 1]!) throw new Error('algo-ir: findAny() stops are not sorted and distinct');
  });
}

export type Role = 'param' | 'local' | 'ret';

// Printer services a lowering can use on already-printed children.
export interface Cx {
  atom(c: string, ty: Ty, nat: string, extra?: Partial<R>): R;
  coerce(r: R, nat: string): string;
  nat(t: Ty): string;
  type(t: Ty, role: Role, owned?: boolean): string;
  str(r: R): string;
  ref(r: R): string;
  tokR(parts: readonly [string, string, string]): R;
}

// Children of block statements arrive as printed lines relative to the statement; the lowering
// places them (indentation, delimiters). `depth` is the statement's nesting level, for layout.
type Lines = string[];

// What a target supplies to print the IR: its complete surface syntax plus its type, ownership,
// storage and capacity decisions. None may add control flow the IR does not contain.
export interface Lowering {
  // The target's parse keeps no node arena (its nodes are objects): a mark's two arena cells would always be 0.
  noArena?: true;
  // The most tokens a text may have, where the target's leaves hold a token's index in part of a word (reject-family.ts LEAF_TOKS).
  leafToks?: number;
  // The lexer takes the parse's slash log as an argument (trail.algo.ts), so what steps it inside a parse does too.
  logParam?: true;
  // The lexer of a grammar with elements inside code does not record the states of a document's tokens itself: a step for each token does
  // (relex-family.ts records, where the reason stands).
  stepsElements?: true;
  // The rows of the reuse sites hold their nodes' byte positions (reuse-family.ts): the parser pushes an adopted node with them. TypeScript
  // does; the others read a node's span from the node, and would only store, copy and shift the four numbers.
  rowSpans?: true;
  // A document's lists of states and of rows, full, get the room the rest of the text asks for (room.algo.ts), as its tokens and nodes do in
  // every target; without it they double, or grow by half. Go takes it: opening a document allocates 30 to 47% less (six of nine large
  // files) and a parse pays nothing. Rust does not: a document held 4 to 21% less there, but opening checker.ts took 0.7 to 0.9% more
  // instructions, in the lexer's loop that then grows two lists. Nor TypeScript: a document held at most 1.6% less.
  fitDocLists?: true;
  // The units the target's strings are indexed in: every offset and length it prints is in them.
  units: TextUnits;
  ident(name: string): string;
  num: Record<Num, string>;
  type(t: Ty, role: Role, owned: boolean): string;
  // Absent: numbers are untyped, so no conversions are printed.
  cast?(cx: Cx, r: R, nat: string): R;
  // Single-owner values: lists and strings are owned or borrowed, and moves are checked.
  owns: boolean;
  borrowStr?(r: R): string;
  borrowList?(r: R): string;
  borrowVal?(r: R): string;
  // Required when `owns` and a family lends (`lend`): a str local that holds either a lent string or
  // an owned one. `init` its declaration's value from the lent string r, `set` an assignment's value
  // from r (owned or lent), `read` the local read as a borrowed string, `into` the local as the owned
  // string a function returns (no copy where it holds an owned one).
  lent?: { init(r: R): string; set(r: R): string; read(id: string): Printed; into(id: string): string };
  // A module-level membership table for `inSet` and `runEnd`.
  charSet(name: string, ranges: CodeRange[], cold: boolean): string;
  // The runtime routines `runEnd` and `find` call, each printed once by a family that uses it.
  runEndFn: string;
  findFn: string;
  // The routine `findAny` calls for one set of stops, named `findAnyName(stops)`.
  findAnyFn(stops: number[]): string;
  expr: {
    literal(v: number | boolean | string): Printed;
    not(r: R): Printed;
    bin(op: BinOp, a: R, b: R): Printed;
    // `method`: the callee is an engine method (Fn.method); `parse`: the parse's (Fn.of).
    call(name: string, args: string[], method?: boolean, parse?: boolean): string;
    len(cx: Cx, l: R): R;
    code(cx: Cx, s: R, i: R): R;
    hasAt(cx: Cx, s: R, i: R, lit: string): R;
    inSet(cx: Cx, set: string, c: R, cold: boolean): R;
    runEnd(cx: Cx, set: string, s: R, i: R): R;
    find(cx: Cx, s: R, i: R, lit: string): R;
    findAny(cx: Cx, s: R, i: R, stops: number[]): R;
    // Required when `owns`: an owned copy of a borrowed value.
    own?(cx: Cx, r: R): R;
    // The concatenation of the strings `parts` (two or more), an owned string. Absent: a family
    // that concatenates cannot be printed for the target.
    cat?(cx: Cx, parts: R[]): R;
    // Element i of the int table `name` (an int). Absent: a family that reads a table cannot be
    // printed for the target.
    tab?(cx: Cx, name: string, i: R): R;
  };
  // The module-level declaration of an int table: its packed literal (`packInts`), which the
  // target decodes with `unpackInts` where and when its engine first needs the table.
  intTable?(name: string, packed: string): string;
  stmt: {
    comment(text: string): Lines;
    // `infer`: the local's type may be left to the target's inference (`inferLocals`).
    // `deadInit`: the initial value is never read (every read follows an assignment on its path: deadInit
    // below), so a lowering may declare the local without it; then `twice` says whether a path may
    // assign it more than once (a lowering whose locals are immutable unless declared otherwise).
    let(cx: Cx, s: { id: string; ty: Ty; r: R; owned: boolean; mutable: boolean; reassigned: boolean; emptyList: boolean; infer: boolean; deadInit: boolean; twice: boolean }): Lines;
    set(id: string, val: string): Lines;
    // `inline` is the sole statement of a branch-free `if` printed on one line, when it is short.
    if(s: { c: string; then: Lines; else?: Lines; inline?: string; depth: number }): Lines;
    while(c: string, body: Lines): Lines;
    break(): Lines;
    // A call statement (its value, if any, unused).
    run(call: string): string;
    // `fn`: the function returning: its printed name, its return types, and whether a returned
    // value calls a family function (for a lowering whose language has no multiple return values
    // and stores them where a nested call could overwrite them). Go and Rust ignore it.
    return(vals: string[], fn: { name: string; ret: Ty[]; calls: boolean }): Lines;
    fn(s: { name: string; params: { name: string; type: string; mut?: boolean }[]; rets: string[]; retTys: Ty[]; doc: string[]; body: Lines; inline: boolean; cold: boolean; rare: boolean; method: boolean; reads: boolean }): string;
  };
  // A local int or bool may be declared without its type where the target infers the one it
  // would print: a bool, or an int whose value is no literal (a literal's type is the target's
  // default for it, not the local's). Only the recovery family sets it (other families' emission
  // keeps its bytes).
  inferLocals?: boolean;
  // `inline` fns are not printed as functions; each call site prints `inlineFn` of the body
  // instead (for compilers that cannot be told to inline a function).
  spliceInline?: boolean;
  // A token is no value of its own: a local, a parameter or a result of type `tok` is three ints, off, end and
  // the word of the token's other fields (R.parts), copied out of the list where it is bound, as a struct is.
  splitToks?: (parts: readonly [string, string, string]) => string;   // the three in an argument list
  // The token-stream constructs (metas, tokens, edits, lists) the relex family is written in.
  relex?: RelexLowering;
  // Family-declared records (`RecordDecl`): `type` spells `rec_` / `recs_` types too.
  record?: RecordLowering;
  // The access to engine field `name` (already an identifier) from a method. Absent: a family
  // that reads engine fields cannot be printed for the target. `parse`: the parse's (EngineField.of).
  engine?(name: string, parse: boolean): string;
  // The length of an engine list, where it is not that of the spelling (null: it is).
  engineLen?(name: string, parse: boolean): string | null;
  // A field whose write is not an assignment to that spelling: the statement that stores v (null: it is).
  engineSet?(name: string, parse: boolean, v: string): string[] | null;
  // Shape values (`val_` / `vals_` types and the shape constructs). Absent: a shape-building plan
  // cannot be printed for the target, and the printer says so (it never guesses a spelling).
  shape?: ShapeLowering;
}

export interface ShapeLowering {
  vConst(cx: Cx, v: string | number | boolean | null): R;
  vAbsent(cx: Cx): R;
  vText(cx: Cx, s: R): R;
  mkNode(cx: Cx, kind: R, fields: [string, R][], start: R, end: R, kinds: string[]): R;
  mkRecord(cx: Cx, fields: [string, R][]): R;
  vIsKind(cx: Cx, e: R, kind: string): Printed;
  vField(cx: Cx, e: R, f: string, kinds: string[], where: string): R;
  vWith(cx: Cx, e: R, fields: [string, R][], start: R, end: R, kinds: string[], where: string): R;
  vList(cx: Cx, l: R): R;
  vNewList(cx: Cx): R;
  vListOn(cx: Cx, base: R, l: R, own: boolean): R;
  vPush(cx: Cx, l: string, r: R): Lines;
  vItems(cx: Cx, e: R): R;
  vIs(cx: Cx, e: R, v: string | number | boolean | null): Printed;
  vPresent(cx: Cx, e: R): Printed;
  vNeed(cx: Cx, e: R): R;
  vMissing(cx: Cx, where: string, why: 'unmapped' | 'unsupported'): R;
  switch(cx: Cx, on: R, cases: { v: string; body: Lines }[], dflt: Lines): Lines;
}

export interface RecordLowering {
  // The read of field `f` (of type `ty`, stored as `nat`) of record `r`, a record of type `rec`.
  field(cx: Cx, r: R, rec: string, f: string, ty: Num | 'bool', nat: string): R;
  // The native type a numeric field is stored as, when not its kind's (`num`): a layout choice.
  nat?(rec: string, f: string, ty: Num): string | undefined;
  // The write of field `f` of the record variable `id`; `val` is already of the field's type.
  setField(id: string, f: string, val: string): Lines;
  // A new record; `fields` in declaration order, each already of its field's type.
  make(cx: Cx, rec: string, fields: [string, string][]): R;
  // The type of a by-reference record parameter, and the argument passing local `r` to one.
  refType(rec: string): string;
  refArg(r: R): string;
  // `list` (a local list) extended by every element of `from`.
  extend(cx: Cx, list: string, from: R): Lines;
  // A target whose records are references: a copy of the record `r`, for a local the function
  // writes (a record local is a value).
  copy?(cx: Cx, r: R): R;
  // An optional record (`opt_<rec>`, which `type` spells): none, one holding the record r, and
  // whether the optional r holds one.
  none(cx: Cx, rec: string): R;
  some(cx: Cx, rec: string, r: R): R;
  isSome(cx: Cx, r: R): Printed;
  // The record the optional r holds (it holds one).
  unwrap(cx: Cx, rec: string, r: R): R;
}

export interface RelexLowering {
  index: string;                                      // native type of list indices
  expr: {
    index(list: R, i: R): Printed;
    metaInt(cx: Cx, m: R, f: MetaInt): R;
    metaFlag(cx: Cx, m: R, f: MetaFlag): R;
    tokInt(cx: Cx, t: R, f: TokInt): R;
    tokNl(cx: Cx, t: R): R;
    editInt(cx: Cx, e: R, f: 'start' | 'end'): R;
    editText(cx: Cx, e: R): R;
    tokText(cx: Cx, text: R, t: R): R;
    substr(cx: Cx, s: R, a: R, b: R): R;
    lidOf(cx: Cx, s: R): R;
    mkMeta(cx: Cx, fields: [keyof MkMeta, R][]): R;
    shiftTok(cx: Cx, t: R, delta: R): R;
    retok(cx: Cx, t: R, end: R, kid: R): R;
    metaEq(cx: Cx, a: R, b: R): R;
    tokEq(cx: Cx, a: R, b: R): R;
    splice(cx: Cx, s: R, a: R, b: R, ins: R): R;
    newList(cx: Cx, ty: ListTy, cap?: R, text?: R): R;
    // No log (`log`): what steps the lexer outside a parse passes.
    noLog(cx: Cx): R;
    falses(cx: Cx, n: R): R;
    zeros(cx: Cx, n: R): R;
  };
  stmt: {
    setAt(id: string, i: string, val: string, elem: Ty, ty: ListTy): Lines;
    push(cx: Cx, list: string, rs: R[], ty: ListTy): Lines;
    truncate(cx: Cx, list: string, n: R, ty: Ty): Lines;
    // list = list with [a, b) replaced by from[0, n) (in place where the target can); a token list's [from..] moved by delta (it
    // runs for every token after an edit).
    spliceIn(cx: Cx, list: string, ty: ListTy, a: R, b: R, from: R, n: R): Lines;
    shiftFrom(cx: Cx, list: string, from: R, delta: R): Lines;
    carryAt(cx: Cx, list: string, i: R, dpd: R, flip: R): Lines;
    for(cx: Cx, v: string, from: R, to: R, body: Lines): Lines;
    forEach(v: string, list: string, body: Lines): Lines;
    // `callee`: the called function's printed name and return types.
    destructure(cx: Cx, s: { declare: boolean; names: string[]; ids: string[]; call: string; callee: { name: string; ret: Ty[] }; mutable: (n: string) => boolean; reassigned: (n: string) => boolean }): Lines;
    lexStep(cx: Cx, s: { text: R; posName: string; pos: string; out: string; state: string[]; err: string; total: boolean; slash: boolean; sl: string | null; log: string | null; records: boolean; metas: string | null; goal: R | null }): Lines;
    lexAll(cx: Cx, s: { text: R; out: string; err: string; mutable: boolean; total: boolean; goal: R | null }): Lines;
  };
}

// Whether e calls a family function (in any sub-expression: arguments, operands, record fields).
function hasCall(e: unknown): boolean {
  if (typeof e !== 'object' || e === null) return false;
  if ((e as Expr).k === 'call') return true;
  return Object.values(e).some(hasCall);
}

function refs(e: Expr, out = new Set<string>()): Set<string> {
  if (e.k === 'var') out.add(e.name);
  for (const v of Object.values(e)) {
    if (Array.isArray(v)) v.forEach((x) => typeof x === 'object' && x && refs(x as Expr, out));
    else if (typeof v === 'object' && v && 'k' in v) refs(v as Expr, out);
  }
  return out;
}

class Printer implements Cx {
  private env = new Map<string, VarInfo>();
  private mutable = new Set<string>();
  private reassigned = new Set<string>();
  private sigs: Map<string, Fn>;
  private sets: Map<string, CharSet>;
  private recs: Map<string, RecordDecl>;
  private tabs: Set<string>;
  private engs: Map<string, EngineField>;
  private L: Lowering;

  constructor(lowering: Lowering, fns: Fn[], sets: CharSet[], records: RecordDecl[] = [], tables: IntTable[] = [], fields: EngineField[] = []) {
    this.L = lowering;
    this.engs = new Map(fields.map((f) => [f.name, f]));
    this.sigs = new Map(fns.map((f) => [f.name, f]));
    this.sets = new Map(sets.map((c) => [c.name, c]));
    this.recs = new Map(records.map((r) => [r.name, r]));
    this.tabs = new Set(tables.map((t) => t.name));
  }

  private recL(): RecordLowering {
    if (!this.L.record) throw new Error('algo-ir: the lowering prints no records');
    return this.L.record;
  }

  // A value stored into a field of type `ty`: converted to the field's native type.
  private fieldVal(r: R, rec: string, f: string, ty: Num | 'bool'): string { return isNum(ty) ? this.coerce(r, this.fieldNat(rec, f, ty)) : r.c; }
  private fieldNat(rec: string, f: string, ty: Num | 'bool'): string { return isNum(ty) ? this.L.record?.nat?.(rec, f, ty) ?? this.nat(ty) : 'bool'; }

  private fieldOf(name: string, f: string): Num | 'bool' {
    const v = this.env.get(name);
    if (!v || !isRec(v.ty)) throw new Error(`algo-ir: setField on non-record ${name}`);
    const fd = this.recs.get(recName(v.ty))?.fields.find((x) => x.name === f);
    if (!fd) throw new Error(`algo-ir: record ${v.ty} has no field ${f}`);
    return fd.ty;
  }

  // Engine field f, read or written by the method being printed: its type and its spelling.
  private eng(f: string): { ty: Ty; c: string } {
    const g = this.engs.get(f);
    if (g === undefined) throw new Error(`algo-ir: undeclared engine field ${f}`);
    if (!this.L.engine) throw new Error('algo-ir: the lowering prints no engine fields');
    if (!this.cur?.method) throw new Error(`algo-ir: engine field ${f} outside a method`);
    return { ty: g.ty, c: this.L.engine(this.id(f), g.of === 'parse') };
  }

  private shapeL(): ShapeLowering {
    if (!this.L.shape) throw new Error('algo-ir: the lowering prints no shape values (a shape-building parser is printed only for a target whose Lowering has `shape`)');
    return this.L.shape;
  }
  private valR(e: Expr): R {
    const r = this.expr(e);
    if (!isValTy(r.ty)) throw new Error(`algo-ir: a shape value expected, not ${r.ty}`);
    return r;
  }

  private checkTy(t: Ty): void {
    if (isValTy(t) || isValList(t)) this.shapeL();
    if ((isRec(t) || isRecList(t) || isOpt(t)) && !this.recs.has(recName(t))) throw new Error(`algo-ir: undeclared record ${t}`);
  }

  private rx(): RelexLowering {
    if (!this.L.relex) throw new Error('algo-ir: the lowering prints no token-stream constructs');
    return this.L.relex;
  }

  private id(name: string): string { return name === '_' ? name : this.L.ident(name); }
  nat(t: Ty): string { return isNum(t) ? this.L.num[t] : t; }
  type(t: Ty, role: Role, owned = true): string { return this.L.type(t, role, owned); }

  private coerceR(r: R, nat: string): R {
    if (!this.L.cast || r.lit || r.nat === nat) return r;
    return this.L.cast(this, r, nat);
  }

  coerce(r: R, nat: string): string { return this.coerceR(r, nat).c; }
  str(r: R): string { return this.L.borrowStr ? this.L.borrowStr(r) : r.c; }
  private list(r: R): string { return this.L.borrowList ? this.L.borrowList(r) : r.c; }
  ref(r: R): string { return this.L.borrowVal ? this.L.borrowVal(r) : r.c; }
  atom(c: string, ty: Ty, nat: string, extra: Partial<R> = {}): R { return { c, ty, nat, prec: ATOM, ...extra }; }
  // A token as its three ints (`splitToks`), which is also how it is spelled in an argument list.
  tokR(parts: readonly [string, string, string]): R { return this.atom(this.L.splitToks!(parts), 'tok', this.nat('tok'), { parts }); }
  // A function's result types, a token among them split.
  private retTys(f: Fn): Ty[] { return this.L.splitToks ? f.ret.flatMap((t): Ty[] => (t === 'tok' ? ['int', 'int', 'int'] : [t])) : f.ret; }

  expr(e: Expr): R {
    const X = this.L.expr;
    const RX = (): RelexLowering['expr'] => this.rx().expr;
    switch (e.k) {
      case 'int': return { ...X.literal(e.v), ty: 'int', nat: this.nat('int'), lit: true };
      case 'bool': return { ...X.literal(e.v), ty: 'bool', nat: 'bool' };
      case 'str': return { ...X.literal(e.v), ty: 'str', nat: 'str', owned: false };
      case 'var': {
        const v = this.env.get(e.name);
        if (!v) throw new Error(`algo-ir: unknown variable ${e.name}`);
        if (v.ty === 'tok' && this.L.splitToks) return this.tokR(tokParts(this.id(e.name)));
        if (v.lent && this.L.lent) return { ...this.L.lent.read(this.id(e.name)), ty: 'str', nat: 'str', owned: false };
        return this.atom(this.id(e.name), v.ty, this.nat(v.ty), { owned: v.owned });
      }
      case 'toInt': {
        const r = this.expr(e.e);
        if (!isNum(r.ty)) throw new Error(`algo-ir: toInt of ${r.ty}`);
        return { ...this.coerceR(r, this.nat('int')), ty: 'int' };
      }
      case 'eng': {
        const g = this.eng(e.f);
        return this.atom(g.c, g.ty, this.nat(g.ty), { eng: true });
      }
      case 'bin': return this.bin(e.op, this.expr(e.a), this.expr(e.b));
      case 'not': return { ...X.not(this.expr(e.e)), ty: 'bool', nat: 'bool' };
      case 'len': {
        const n = e.e.k === 'eng' ? this.L.engineLen?.(this.id(e.e.f), this.engs.get(e.e.f)?.of === 'parse') ?? null : null;
        if (n !== null) this.eng((e.e as Expr & { k: 'eng' }).f);   // (the method and the declaration are checked)
        return n === null ? X.len(this, this.expr(e.e)) : this.atom(n, 'int', this.nat('int'));
      }
      case 'at': {
        const l = this.expr(e.list), i = this.expr(e.i);
        if (!isList(l.ty)) throw new Error('algo-ir: at() on non-list');
        const ty = elemOf(l.ty);
        return { ...RX().index(l, this.coerceR(i, this.rx().index)), ty, nat: this.nat(ty) };
      }
      case 'metaInt': return RX().metaInt(this, this.expr(e.m), e.f);
      case 'metaFlag': return RX().metaFlag(this, this.expr(e.m), e.f);
      case 'tokInt': return RX().tokInt(this, this.expr(e.t), e.f);
      case 'tokNl': return RX().tokNl(this, this.expr(e.t));
      case 'editInt': return RX().editInt(this, this.expr(e.e), e.f);
      case 'editText': return RX().editText(this, this.expr(e.e));
      case 'tokText': return RX().tokText(this, this.expr(e.text), this.expr(e.t));
      case 'mkRec': {
        const d = this.recs.get(e.rec);
        if (!d) throw new Error(`algo-ir: undeclared record ${e.rec}`);
        const given = Object.keys(e.fields);
        if (given.length !== d.fields.length || d.fields.some((f) => !(f.name in e.fields))) throw new Error(`algo-ir: ${e.rec} needs exactly its fields`);
        return this.recL().make(this, e.rec, d.fields.map((f) => [f.name, this.fieldVal(this.expr(e.fields[f.name]), e.rec, f.name, f.ty)]));
      }
      case 'none':
        this.checkTy(`opt_${e.rec}`);
        return this.recL().none(this, e.rec);
      case 'some': {
        const r = this.expr(e.e);
        if (!isRec(r.ty)) throw new Error('algo-ir: some() of a non-record');
        return this.recL().some(this, recName(r.ty), r);
      }
      case 'isSome': {
        const r = this.expr(e.e);
        if (!isOpt(r.ty)) throw new Error('algo-ir: isSome() of a non-optional');
        return { ...this.recL().isSome(this, r), ty: 'bool', nat: 'bool' };
      }
      case 'unwrap': {
        const r = this.expr(e.e);
        if (!isOpt(r.ty)) throw new Error('algo-ir: unwrap() of a non-optional');
        return this.recL().unwrap(this, recName(r.ty), r);
      }
      case 'field': {
        const r = this.expr(e.e);
        if (!isRec(r.ty)) throw new Error(`algo-ir: field ${e.f} of non-record`);
        const rec = recName(r.ty), fd = this.recs.get(rec)?.fields.find((x) => x.name === e.f);
        if (!fd) throw new Error(`algo-ir: record ${rec} has no field ${e.f}`);
        if (!this.L.record) throw new Error('algo-ir: the lowering prints no records');
        return this.L.record.field(this, r, rec, e.f, fd.ty, this.fieldNat(rec, e.f, fd.ty));
      }
      case 'substr': return RX().substr(this, this.expr(e.s), this.expr(e.a), this.expr(e.b));
      case 'lidOf': return RX().lidOf(this, this.expr(e.s));
      case 'mkMeta': return RX().mkMeta(this, MK_META_ORDER.map((f) => [f, this.expr(e[f])]));
      case 'shiftTok': return RX().shiftTok(this, this.expr(e.t), this.expr(e.delta));
      case 'retok': return RX().retok(this, this.expr(e.t), this.expr(e.end), this.expr(e.kid));
      case 'metaEq': return RX().metaEq(this, this.expr(e.a), this.expr(e.b));
      case 'tokEq': return RX().tokEq(this, this.expr(e.a), this.expr(e.b));
      case 'call': {
        const fn = this.sigs.get(e.fn);
        if (!fn) throw new Error(`algo-ir: unknown function ${e.fn}`);
        if (fn.ret.length !== 1) throw new Error(`algo-ir: ${e.fn} returns a tuple; use letCall/setCall`);
        return this.atom(this.callCode(e), fn.ret[0], this.nat(fn.ret[0]), { owned: true });
      }
      case 'splice': return RX().splice(this, this.expr(e.s), this.expr(e.a), this.expr(e.b), this.expr(e.ins));
      case 'lend': throw new Error('algo-ir: lend() is only the initial value of a str local');
      case 'newList': return RX().newList(this, e.ty, e.cap && this.expr(e.cap), e.text && this.expr(e.text));
      case 'noLog': this.checkTy('log'); return RX().noLog(this);
      case 'falses': return RX().falses(this, this.expr(e.n));
      case 'zeros': return RX().zeros(this, this.expr(e.n));
      case 'code': return X.code(this, this.expr(e.s), this.expr(e.i));
      case 'hasAt': return X.hasAt(this, this.expr(e.s), this.expr(e.i), e.lit);
      case 'litLen': return this.expr({ k: 'int', v: Math.max(...[e.lit].flat().map((l) => unitLen(l, this.L.units))) + (e.plus ?? 0) });
      case 'inSet': {
        const cs = this.sets.get(e.set);
        if (!cs) throw new Error(`algo-ir: undeclared char set ${e.set}`);
        return X.inSet(this, this.id(e.set), this.expr(e.c), cs.cold === true);
      }
      case 'runEnd': {
        const cs = this.sets.get(e.set);
        if (!cs) throw new Error(`algo-ir: undeclared char set ${e.set}`);
        if (cs.cold) throw new Error(`algo-ir: runEnd over the cold char set ${e.set}`);
        return X.runEnd(this, this.id(e.set), this.expr(e.s), this.expr(e.i));
      }
      case 'find': {
        if (e.lit === '') throw new Error('algo-ir: find() of the empty literal');
        return X.find(this, this.expr(e.s), this.expr(e.i), e.lit);
      }
      case 'findAny': {
        checkStops(e.stops);
        return X.findAny(this, this.expr(e.s), this.expr(e.i), e.stops);
      }
      case 'cat': {
        if (!X.cat) throw new Error('algo-ir: the lowering prints no string concatenation');
        if (e.parts.length < 2) throw new Error('algo-ir: cat() of fewer than two strings');
        const parts = e.parts.map((p) => this.expr(p));
        if (parts.some((r) => r.ty !== 'str')) throw new Error('algo-ir: cat() of a non-string');
        return { ...X.cat(this, parts), ty: 'str', nat: 'str', owned: true };
      }
      case 'vConst': return this.shapeL().vConst(this, e.v);
      case 'vAbsent': return this.shapeL().vAbsent(this);
      case 'vText': {
        const r = this.expr(e.e);
        if (r.ty !== 'str') throw new Error('algo-ir: vText of a non-string');
        return this.shapeL().vText(this, r);
      }
      case 'mkNode': {
        const kind = this.valR(e.kind), start = this.expr(e.start), end = this.expr(e.end);
        if (!isNum(start.ty) || !isNum(end.ty)) throw new Error('algo-ir: mkNode span of a non-number');
        return this.shapeL().mkNode(this, kind, e.fields.map((f) => [f.name, this.valR(f.e)]), start, end, e.kinds);
      }
      case 'mkRecord': return this.shapeL().mkRecord(this, e.fields.map((f) => [f.name, this.valR(f.e)]));
      case 'vIsKind': return { ...this.shapeL().vIsKind(this, this.valR(e.e), e.kind), ty: 'bool', nat: 'bool' };
      case 'vField': return this.shapeL().vField(this, this.valR(e.e), e.f, e.kinds, e.where);
      case 'vWith': {
        const start = this.expr(e.start), end = this.expr(e.end);
        if (!isNum(start.ty) || !isNum(end.ty)) throw new Error('algo-ir: vWith span of a non-number');
        return this.shapeL().vWith(this, this.valR(e.e), e.fields.map((f) => [f.name, this.valR(f.e)]), start, end, e.kinds, e.where);
      }
      case 'vList': {
        const l = this.expr(e.e);
        if (!isValList(l.ty)) throw new Error('algo-ir: vList of a non-value list');
        return this.shapeL().vList(this, l);
      }
      case 'vNewList': return this.shapeL().vNewList(this);
      case 'vListOn': {
        const l = this.expr(e.e);
        if (!isValList(l.ty)) throw new Error('algo-ir: vListOn of a non-value list');
        return this.shapeL().vListOn(this, this.valR(e.base), l, e.own);
      }
      case 'vItems': return this.shapeL().vItems(this, this.valR(e.e));
      case 'vIs': return { ...this.shapeL().vIs(this, this.valR(e.e), e.v), ty: 'bool', nat: 'bool' };
      case 'vPresent': return { ...this.shapeL().vPresent(this, this.valR(e.e)), ty: 'bool', nat: 'bool' };
      case 'vNeed': return this.shapeL().vNeed(this, this.valR(e.e));
      case 'vMissing': return this.shapeL().vMissing(this, e.where, e.why);
      case 'tab': {
        if (!X.tab) throw new Error('algo-ir: the lowering prints no int tables');
        if (!this.tabs.has(e.t)) throw new Error(`algo-ir: undeclared int table ${e.t}`);
        return { ...X.tab(this, e.t, this.expr(e.i)), ty: 'int', nat: this.nat('int') };
      }
    }
  }

  private own(r: R): R {
    if (!this.L.expr.own) throw new Error('algo-ir: an owning lowering needs own()');
    return this.L.expr.own(this, r);
  }

  private bin(op: BinOp, a: R, b: R): R {
    const cmp = COMPARISON.has(op);
    const res = (c: R, d: R, ty: Ty, nat: string, lit?: boolean): R => ({ ...this.L.expr.bin(op, c, d), ty, nat, ...(lit ? { lit } : {}) });
    if (op === 'and' || op === 'or') return res(a, b, 'bool', 'bool');
    if (isNum(a.ty) && isNum(b.ty)) {
      let [ca, cb, nat] = [a, b, a.lit ? b.nat : a.nat];
      // Counts, indices and record positions (idx, pos) stay unsigned together: their arithmetic
      // is in idx, and a subtraction among them must not go below zero.
      const uns = (r: R): boolean => r.ty === 'idx' || r.ty === 'pos' || !!r.lit;
      const ty: Num = uns(a) && uns(b) && !(a.lit && b.lit) ? 'idx' : 'int';
      if (!(a.lit || b.lit || a.nat === b.nat)) {
        nat = this.nat(ty);
        ca = this.coerceR(a, nat);
        cb = this.coerceR(b, nat);
      }
      return { ...res(ca, cb, cmp ? 'bool' : ty, cmp ? 'bool' : nat), lit: !cmp && a.lit && b.lit };
    }
    if (a.ty === 'str' && b.ty === 'str') return res({ ...a, c: this.str(a) }, { ...b, c: this.str(b) }, 'bool', 'bool');
    if (a.ty === 'bool' && b.ty === 'bool') return res(a, b, 'bool', 'bool');
    throw new Error(`algo-ir: ${a.ty} ${op} ${b.ty}`);
  }

  private callCode(e: Expr & { k: 'call' }): string {
    const fn = this.sigs.get(e.fn)!;
    if (fn.params.length !== e.args.length) throw new Error(`algo-ir: ${e.fn} arity`);
    const args = e.args.map((a, i) => {
      const r = this.expr(a), pt = fn.params[i].ty;
      if (isNum(pt)) return this.coerce(r, this.nat(pt));
      if (pt === 'str') return this.str(r);
      if (isList(pt) && fn.params[i].take) {
        if (a.k !== 'var' || !this.env.get(a.name)?.owned) throw new Error(`algo-ir: ${e.fn} takes ${fn.params[i].name}: pass a list the function owns`);
        return r.c;
      }
      if (isList(pt)) return this.list(r);
      if (fn.params[i].ref) {
        if (a.k !== 'var') throw new Error(`algo-ir: ${e.fn} takes ${fn.params[i].name} by reference: pass a variable`);
        // A parameter passed by reference is passed on as the reference it is.
        if (this.cur?.params.some((p) => p.name === a.name && p.ref === true)) return r.c;
        return this.recL().refArg(r);
      }
      return r.c;
    });
    if (fn.method && this.cur !== null && !this.cur.method) throw new Error(`algo-ir: ${this.cur.name} calls the engine method ${e.fn} but is no method`);
    if (fn.method && fn.reads !== true && this.cur?.reads === true) throw new Error(`algo-ir: ${this.cur.name} only reads the engine but calls ${e.fn}`);
    // The engine is borrowed whole by a method call (Rust's &mut self), so an argument cannot call
    // another method: the family binds it to a local first.
    const callsMethod = (x: unknown): boolean => typeof x === 'object' && x !== null && (((x as Expr).k === 'call' && this.sigs.get((x as Expr & { k: 'call' }).fn)?.method === true && this.sigs.get((x as Expr & { k: 'call' }).fn)?.reads !== true) || Object.values(x).some(callsMethod));
    if (fn.method && e.args.some(callsMethod)) throw new Error(`algo-ir: an argument of the engine method ${e.fn} calls an engine method: bind it to a local first`);
    return this.L.expr.call(this.id(e.fn), args, fn.method === true, fn.of === 'parse');
  }

  // The list a setAt, push or truncate changes: a local's, or an engine field's.
  private listAt(s: { list: string; eng?: boolean }): { id: string; ty: ListTy } {
    const g = s.eng ? this.eng(s.list) : { ty: this.env.get(s.list)?.ty ?? 'int', c: this.id(s.list) };
    if (!isList(g.ty)) throw new Error(`algo-ir: ${s.list} is no list`);
    return { id: g.c, ty: g.ty };
  }

  // Collects the locals `body` mutates (into `mutable`) and assigns (into `reassigned`): the
  // function's whole body for the per-function facts, the rest of a block for a let's `mut`.
  private scan(body: Stmt[], mutable = this.mutable, reassigned = this.reassigned): void {
    const scan = (b: Stmt[]) => this.scan(b, mutable, reassigned);
    for (const s of body) {
      switch (s.k) {
        case 'set': mutable.add(s.name); reassigned.add(s.name); break;
        case 'setCall': for (const n of s.names) { mutable.add(n); reassigned.add(n); } break;
        case 'setAt': case 'push': case 'truncate': if (!s.eng) mutable.add(s.list); break;
        case 'extend': case 'carryAt': mutable.add(s.list); break;
        case 'shiftFrom': mutable.add(s.list); break;
        case 'spliceIn': mutable.add(s.list); reassigned.add(s.list); break;
        case 'setField': mutable.add(s.name); break;
        case 'run': {
          const fn = this.sigs.get(s.call.fn);
          s.call.args.forEach((a, i) => { if (fn?.params[i]?.ref && a.k === 'var') mutable.add(a.name); });
          break;
        }
        case 'lexStep':
          for (const n of [s.pos, ...s.state, s.err]) { mutable.add(n); reassigned.add(n); }
          mutable.add(s.out);
          if (s.sl) mutable.add(s.sl);
          if (s.metas) mutable.add(s.metas);
          if (s.log) reassigned.add(s.log);
          break;
        case 'if': scan(s.then); if (s.else) scan(s.else); break;
        case 'while': case 'for': case 'forEach': scan(s.body); break;
        case 'switch': for (const c of s.cases) scan(c.body); scan(s.else); break;
      }
    }
  }

  // Whether the statements after a let mutate its local (a name reused by a later let counts: a
  // `mut` too many is harmless there, one too few does not compile).
  private mutatedIn(rest: Stmt[], v: string): boolean {
    const m = new Set<string>();
    this.scan(rest, m, new Set());
    return m.has(v);
  }

  private block(body: Stmt[], depth: number): Lines {
    return body.flatMap((s, i) => authored(s, () => this.stmt(s, depth, body, i)));
  }

  private stmt(s: Stmt, d: number, body: Stmt[] = [s], at = 0): Lines {
    const L = this.L, S = L.stmt;
    switch (s.k) {
      case 'comment': return S.comment(s.text);
      case 'switch': {
        const on = this.valR(s.on);
        if (new Set(s.cases.map((c) => c.v)).size !== s.cases.length) throw new Error('algo-ir: a switch repeats a case');
        return this.shapeL().switch(this, on, s.cases.map((c) => ({ v: c.v, body: this.block(c.body, d + 1) })), this.block(s.else, d + 1));
      }
      case 'let': {
        this.checkTy(s.ty);
        const lend = s.init.k === 'lend';
        if (lend && s.ty !== 'str') throw new Error(`algo-ir: let ${s.name}: lend() of a non-string`);
        if (lend && L.owns && !L.lent) throw new Error('algo-ir: an owning lowering that lends needs lent');
        if (s.ty === 'tok' && L.splitToks) return this.letTok(s, body.slice(at + 1));
        let r = this.expr(s.init.k === 'lend' ? s.init.e : s.init);
        const lent = lend && L.owns;
        if (lent) r = { ...r, c: L.lent!.init(r), owned: false };
        if (isRec(s.ty) && !r.owned && this.mutable.has(s.name) && this.L.record?.copy) r = this.L.record.copy(this, r);
        const owned = s.ty === 'str' ? !!r.owned : isList(s.ty);
        if (L.owns && isList(s.ty) && !r.owned) throw new Error(`algo-ir: let ${s.name} needs an owned list`);
        this.env.set(s.name, { ty: s.ty, owned, lent });
        const emptyList = s.init.k === 'newList' && !s.init.cap;
        // (a lent local's type is the lowering's, inferred from its initial value)
        const infer = lent || (!!L.inferLocals && (s.ty === 'bool' || (isNum(s.ty) && !r.lit)));
        const deadInit = (isNum(s.ty) || s.ty === 'bool') && !mentions(s.init, (e) => e.k === 'call') && initDead(body.slice(at + 1), s.name);
        return S.let(this, { id: this.id(s.name), ty: s.ty, r, owned, mutable: this.mutatedIn(body.slice(at + 1), s.name), reassigned: this.reassigned.has(s.name), emptyList, infer, deadInit, twice: deadInit && assignsTwice(body.slice(at + 1), s.name) });
      }
      case 'set': {
        const v = this.env.get(s.name);
        if (!v) throw new Error(`algo-ir: set of unknown ${s.name}`);
        const r = this.expr(s.e);
        let val = r.c;
        if (isNum(v.ty)) val = this.coerce(r, this.nat(v.ty));
        else if (v.lent && L.owns) val = L.lent!.set(r);
        else if (L.owns && v.ty === 'str' && !v.owned) val = this.str(r);
        else if (L.owns && v.owned && !r.owned) throw new Error(`algo-ir: set ${s.name} needs an owned value`);
        return S.set(this.id(s.name), val);
      }
      case 'setAt': {
        const l = this.listAt(s);
        const elem = elemOf(l.ty);
        const i = this.expr(s.i), r = this.expr(s.e);
        const val = isNum(elem) ? this.coerce(r, this.nat(elem)) : r.c;
        return this.rx().stmt.setAt(l.id, this.coerce(i, this.rx().index), val, elem, l.ty);
      }
      case 'push': {
        // a numeric element is coerced to the list's element type, as setAt does
        const l = this.listAt(s), elem = elemOf(l.ty);
        return this.rx().stmt.push(this, l.id, [s.e, ...(s.more ?? [])].map((e) => { const r = this.expr(e); return isNum(elem) ? { ...r, c: this.coerce(r, this.nat(elem)), nat: this.nat(elem) } : r; }), l.ty);
      }
      case 'truncate': { const l = this.listAt(s); return this.rx().stmt.truncate(this, l.id, this.expr(s.n), l.ty); }
      case 'vPush': {
        if (!isValList(this.env.get(s.list)?.ty ?? 'int')) throw new Error(`algo-ir: vPush onto ${s.list}, not a value list`);
        return this.shapeL().vPush(this, this.id(s.list), this.valR(s.e));
      }
      case 'extend': {
        const v = this.env.get(s.list), r = this.expr(s.from);
        if (!v || !isList(v.ty) || r.ty !== v.ty) throw new Error(`algo-ir: extend ${s.list} by ${r.ty}`);
        return this.recL().extend(this, this.id(s.list), r);
      }
      case 'shiftFrom': {
        const v = this.env.get(s.list);
        if (!v || !v.owned || v.ty !== 'toks') throw new Error(`algo-ir: shiftFrom of ${s.list}: an owned list of toks`);
        return this.rx().stmt.shiftFrom(this, this.id(s.list), this.expr(s.from), this.expr(s.delta));
      }
      case 'spliceIn': {
        const v = this.env.get(s.list);
        if (!v || !v.owned || (v.ty !== 'metas' && v.ty !== 'toks' && v.ty !== 'ints')) throw new Error(`algo-ir: spliceIn of ${s.list}: an owned list of metas, toks or ints`);
        const from = this.expr(s.from);
        if (from.ty !== v.ty) throw new Error(`algo-ir: spliceIn ${s.list} from ${from.ty}`);
        return this.rx().stmt.spliceIn(this, this.id(s.list), v.ty, this.expr(s.a), this.expr(s.b), from, this.expr(s.n));
      }
      case 'carryAt': {
        const v = this.env.get(s.list);
        if (!v || !v.owned || v.ty !== 'metas') throw new Error(`algo-ir: carryAt of ${s.list}: an owned list of metas`);
        return this.rx().stmt.carryAt(this, this.id(s.list), this.expr(s.i), this.expr(s.dpd), this.expr(s.flip));
      }
      case 'setField': {
        const ty = this.fieldOf(s.name, s.f);
        return this.recL().setField(this.id(s.name), s.f, this.fieldVal(this.expr(s.e), recName(this.env.get(s.name)!.ty as RecTy), s.f, ty));
      }
      case 'setEng': {
        const g = this.eng(s.f), r = this.expr(s.e), v = isNum(g.ty) ? this.coerce(r, this.nat(g.ty)) : r.c;
        return this.L.engineSet?.(this.id(s.f), this.engs.get(s.f)!.of === 'parse', v) ?? S.set(g.c, v);
      }
      case 'run': {
        const fn = this.sigs.get(s.call.fn);
        if (!fn || fn.ret.length !== 0) throw new Error(`algo-ir: run of ${s.call.fn}, which returns a value`);
        return [L.stmt.run(this.callCode(s.call))];
      }
      case 'if': {
        const c = this.expr(s.c).c;
        let inline: string | undefined;
        if (!s.else && s.then.length === 1 && (s.then[0].k === 'break' || s.then[0].k === 'set' || s.then[0].k === 'setEng' || s.then[0].k === 'return')) {
          const inner = this.stmt(s.then[0], 0);
          if (inner.length === 1) inline = inner[0];
        }
        const then = this.block(s.then, d + 1);
        return S.if({ c, then, else: s.else && this.block(s.else, d + 1), inline, depth: d });
      }
      case 'while': return S.while(this.expr(s.c).c, this.block(s.body, d + 1));
      case 'for': {
        const from = this.expr(s.from), to = this.expr(s.to);
        this.env.set(s.v, { ty: 'int', owned: false });
        return this.rx().stmt.for(this, this.id(s.v), from, to, this.block(s.body, d + 1));
      }
      case 'forEach': {
        const l = this.expr(s.list);
        if (!isList(l.ty)) throw new Error('algo-ir: forEach over non-list');
        this.env.set(s.v, { ty: elemOf(l.ty), owned: false });
        return this.rx().stmt.forEach(this.id(s.v), l.c, this.block(s.body, d + 1));
      }
      case 'break': return S.break();
      case 'return': {
        const fn = this.cur!;
        if (s.es.length !== fn.ret.length) throw new Error(`algo-ir: ${fn.name} returns ${fn.ret.length} values, not ${s.es.length}`);
        s.es.forEach((e, i) => {
          if (e.k !== 'var' || !this.env.get(e.name)?.owned) return;
          if (s.es.some((o, j) => j > i && refs(o).has(e.name))) throw new Error(`algo-ir: return moves ${e.name} before a later element reads it`);
        });
        const vals = s.es.flatMap((e, i) => {
          const r = this.expr(e), t = fn.ret[i];
          if (r.parts) return [...r.parts];
          if (isNum(t)) return this.coerce(r, this.nat(t));
          if (L.owns && e.k === 'var' && this.env.get(e.name)?.lent) return L.lent!.into(this.id(e.name));
          if (L.owns && t === 'str' && !r.owned) return this.own(r).c;
          if (L.owns && isList(t) && !r.owned) throw new Error(`algo-ir: return of borrowed list in ${fn.name}`);
          return r.c;
        });
        return S.return(vals, { name: this.id(fn.name), ret: this.retTys(fn), calls: s.es.some(hasCall) });
      }
      case 'letCall': case 'setCall': {
        const fn = this.sigs.get(s.call.fn);
        if (!fn || fn.ret.length !== s.names.length) throw new Error(`algo-ir: ${s.call.fn} destructure arity`);
        const call = this.callCode(s.call);
        if (s.k === 'letCall') s.names.forEach((n, i) => { if (n !== '_') this.env.set(n, { ty: fn.ret[i], owned: true }); });
        else s.names.forEach((n, i) => { if (n !== '_' && this.env.get(n)?.ty !== fn.ret[i]) throw new Error(`algo-ir: setCall type of ${n}`); });
        return this.rx().stmt.destructure(this, {
          declare: s.k === 'letCall', names: s.names, ids: s.names.map((n) => this.id(n)), call, callee: { name: this.id(fn.name), ret: fn.ret },
          mutable: (n) => this.mutable.has(n), reassigned: (n) => this.reassigned.has(n),
        });
      }
      case 'lexStep': {
        if (this.env.get(s.err)?.ty !== 'opt_LexErr') throw new Error(`algo-ir: lexStep err ${s.err} is no opt_LexErr local`);
        return this.rx().stmt.lexStep(this, { text: this.expr(s.text), posName: s.pos, pos: this.id(s.pos), out: this.id(s.out), state: s.state.map((n) => this.id(n)), err: this.id(s.err), total: s.total === true, slash: s.slash === true, sl: s.sl === undefined ? null : this.id(s.sl), log: s.log === undefined ? null : this.id(s.log), records: s.records === true, metas: s.metas === undefined ? null : this.id(s.metas), goal: s.goal === undefined ? null : this.expr(s.goal) });
      }
      case 'lexAll': {
        this.checkTy('opt_LexErr');
        const text = this.expr(s.text), goal = s.goal === undefined ? null : this.expr(s.goal);
        this.env.set(s.out, { ty: 'toks', owned: true });
        this.env.set(s.err, { ty: 'opt_LexErr', owned: false });
        return this.rx().stmt.lexAll(this, { text, out: this.id(s.out), err: this.id(s.err), mutable: this.mutable.has(s.out), total: s.total === true, goal });
      }
    }
  }

  // A token bound to a local: the ints of it the rest reads, each a local.
  private letTok(s: Stmt & { k: 'let' }, rest: Stmt[]): Lines {
    if (this.reassigned.has(s.name)) throw new Error(`algo-ir: ${s.name}: a token local is bound once`);
    const ids = tokParts(this.id(s.name)), used = tokReads(rest, s.name), names = ids.map((n, i) => (used[i] ? n : '_'));
    this.env.set(s.name, { ty: 'tok', owned: false });
    const fn = s.init.k === 'call' ? this.sigs.get(s.init.fn) : undefined;
    if (s.init.k === 'call') return this.rx().stmt.destructure(this, { declare: true, names, ids: names, call: this.callCode(s.init), callee: { name: this.id(fn!.name), ret: this.retTys(fn!) }, mutable: () => false, reassigned: () => false });
    const r = this.expr(s.init);
    if (!r.parts) throw new Error(`algo-ir: ${s.name}: a token without its ints`);
    return ids.flatMap((id, i) => (used[i] ? this.L.stmt.let(this, { id, ty: 'int', r: this.atom(r.parts![i]!, 'int', this.nat('int')), owned: false, mutable: false, reassigned: false, emptyList: false, infer: true, deadInit: false, twice: false }) : []));
  }

  private cur: Fn | null = null;

  stmts(vars: Param[], body: Stmt[]): Lines {
    this.env = new Map();
    this.mutable = new Set();
    this.reassigned = new Set();
    this.cur = null;
    this.scan(body);
    for (const v of vars) this.env.set(v.name, { ty: v.ty, owned: false });
    return this.block(body, 0);
  }

  fn(f: Fn): string {
    return authored(f, () => this.fn1(f));
  }
  private fn1(f: Fn): string {
    this.env = new Map();
    this.mutable = new Set();
    this.reassigned = new Set();
    this.cur = f;
    this.scan(f.body);
    for (const p of f.params) {
      this.checkTy(p.ty);
      if (p.take && !isList(p.ty)) throw new Error(`algo-ir: ${f.name}: only a list is taken`);
      this.env.set(p.name, { ty: p.ty, owned: p.take === true });
    }
    f.ret.forEach((t) => this.checkTy(t));
    return this.L.stmt.fn({
      name: this.id(f.name),
      retTys: this.retTys(f),
      params: f.params.flatMap((p) => {
        if (p.ty === 'tok' && this.L.splitToks) {
          const used = tokReads(f.body, p.name);
          return tokParts(this.id(p.name)).map((name, i) => ({ name: used[i] ? name : `_${name}`, type: this.type('int', 'param'), mut: false }));
        }
        if (p.ref && !isRec(p.ty)) throw new Error(`algo-ir: ${f.name}: only a record is passed by reference`);
        return { name: this.id(p.name), type: p.ref ? this.recL().refType(recName(p.ty as RecTy)) : this.type(p.ty, p.take ? 'local' : 'param'), mut: p.take ? this.mutable.has(p.name) : p.ref !== true && this.reassigned.has(p.name) };
      }),
      rets: this.retTys(f).map((t) => this.type(t, 'ret')),
      // An empty doc prints no comment.
      doc: f.doc === '' ? [] : f.doc.split('\n'),
      body: this.block(f.body, 1),
      inline: f.inline === true,
      cold: f.cold === true,
      rare: f.rare === true,
      method: f.method === true,
      reads: f.reads === true,
    });
  }
}

// The names of a split token's ints (Lowering.splitToks), and which of them the statements read.
const tokParts = (id: string): [string, string, string] => [`${id}_o`, `${id}_e`, `${id}_w`];
function tokReads(rest: Stmt[], name: string): [boolean, boolean, boolean] {
  const u: [boolean, boolean, boolean] = [false, false, false], is = (e: unknown): boolean => (e as Expr)?.k === 'var' && (e as Expr & { k: 'var' }).name === name;
  const walk = (x: unknown): void => {
    if (typeof x !== 'object' || x === null) return;
    const e = x as Expr;
    if (e.k === 'tokInt' && is(e.t)) { u[e.f === 'off' ? 0 : e.f === 'end' ? 1 : 2] = true; return; }
    if (e.k === 'tokNl' && is(e.t)) { u[2] = true; return; }
    if (e.k === 'tokText' && is(e.t)) { u[0] = u[1] = true; walk(e.text); return; }
    if (e.k === 'shiftTok' || e.k === 'retok' || e.k === 'tokEq' || is(e)) { if (mentionsVar(e, name)) u.fill(true); return; }
    for (const v of Object.values(x)) walk(v);
  };
  walk(rest);
  return u;
}
const mentionsVar = (x: unknown, name: string): boolean => typeof x === 'object' && x !== null && (((x as Expr).k === 'var' && (x as Expr & { k: 'var' }).name === name) || Object.values(x).some((v) => mentionsVar(v, name)));

// Statements printed in a caller's scope, where `vars` are already bound; `fns` are the callable
// signatures.
export function printStmts(lowering: Lowering, fns: Fn[], sets: CharSet[], vars: Param[], body: Stmt[]): Lines {
  return new Printer(lowering, fns, sets).stmts(vars, body);
}

const hasReturn = (ss: Stmt[]): boolean => ss.some((s) =>
  s.k === 'return' || (s.k === 'if' && (hasReturn(s.then) || hasReturn(s.else ?? []))) || (s.k === 'while' && hasReturn(s.body)));
const alwaysReturns = (ss: Stmt[]): boolean => {
  const l = ss[ss.length - 1];
  return !!l && (l.k === 'return' || (l.k === 'if' && alwaysReturns(l.then) && alwaysReturns(l.else ?? [])));
};

// Generation-time inlining: the body of `f` (one numeric result) as statements that leave the
// result in a new local `out` instead of returning it. Params become the caller's `args`;
// locals that would clash with them are renamed. A return inside a loop ends the loop, and what
// follows the loop runs only while `out` still holds `unset`, a value `f` never returns.
export function inlineFn(f: Fn, args: string[], out: string, unset: number): Stmt[] {
  if (f.ret.length !== 1 || !isNum(f.ret[0]) || args.length !== f.params.length) throw new Error(`algo-ir: cannot inline ${f.name}`);
  const ren = new Map(f.params.map((p, i) => [p.name, args[i]]));
  const locals = new Set<string>();
  const collect = (ss: Stmt[]): void => ss.forEach((s) => {
    if (s.k === 'let') locals.add(s.name);
    else if (s.k === 'if') { collect(s.then); collect(s.else ?? []); }
    else if (s.k === 'while') collect(s.body);
  });
  collect(f.body);
  const taken = new Set([...args, out, ...locals]);
  for (const n of locals) {
    if (n !== out && !args.includes(n)) continue;
    let m = n;
    for (let k = 1; taken.has(m); k++) m = `${n}${k}`;
    taken.add(m);
    ren.set(n, m);
  }
  const name = (n: string): string => ren.get(n) ?? n;
  const ex = (e: Expr): Expr => {
    if (e.k === 'var') return { k: 'var', name: name(e.name) };
    const o: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(e)) {
      o[key] = Array.isArray(v) ? v.map((y) => (typeof y === 'object' && y && 'k' in y ? ex(y as Expr) : y))
        : typeof v === 'object' && v && 'k' in v ? ex(v as Expr) : v;
    }
    return o as Expr;
  };
  const setOut = (e: Expr): Stmt => ({ k: 'set', name: out, e: ex(e) });
  const guard = (rest: Stmt[]): Stmt[] => (rest.length ? [{ k: 'if', c: { k: 'bin', op: 'eq', a: { k: 'var', name: out }, b: { k: 'int', v: unset } }, then: go(rest, false) }] : []);
  const branch = (ss: Stmt[], inLoop: boolean): Stmt[] | undefined => (ss.length ? go(ss, inLoop) : undefined);
  function go(ss: Stmt[], inLoop: boolean): Stmt[] {
    const res: Stmt[] = [];
    for (let i = 0; i < ss.length; i++) {
      const s = ss[i], rest = ss.slice(i + 1);
      switch (s.k) {
        case 'let': res.push({ ...s, name: name(s.name), init: ex(s.init) }); continue;
        case 'set': res.push({ ...s, name: name(s.name), e: ex(s.e) }); continue;
        case 'break': case 'comment': res.push(s); continue;
        case 'return':
          if (s.es.length !== 1) throw new Error(`algo-ir: cannot inline ${f.name}`);
          res.push(setOut(s.es[0]), ...(inLoop ? [{ k: 'break' } as Stmt] : []));
          return res;
        case 'if': {
          const c = ex(s.c), t = s.then, e = s.else ?? [];
          if (inLoop || !hasReturn([s])) { res.push({ k: 'if', c, then: go(t, inLoop), else: branch(e, inLoop) }); continue; }
          const at = alwaysReturns(t), ae = alwaysReturns(e);
          if (at && ae) res.push({ k: 'if', c, then: go(t, false), else: go(e, false) });
          else if (at) res.push({ k: 'if', c, then: go(t, false), else: branch([...e, ...rest], false) });
          else if (ae) res.push({ k: 'if', c, then: go([...t, ...rest], false), else: go(e, false) });
          else res.push({ k: 'if', c, then: go(t, false), else: branch(e, false) }, ...guard(rest));
          return res;
        }
        case 'while': {
          if (inLoop && hasReturn(s.body)) throw new Error(`algo-ir: cannot inline ${f.name}: return in a nested loop`);
          res.push({ k: 'while', c: ex(s.c), body: go(s.body, true) });
          if (inLoop || !hasReturn(s.body)) continue;
          res.push(...guard(rest));
          return res;
        }
        default: throw new Error(`algo-ir: cannot inline ${f.name}: ${s.k}`);
      }
    }
    return res;
  }
  return [{ k: 'let', name: out, ty: f.ret[0], init: { k: 'int', v: unset } }, ...go(f.body, false)];
}

// `tables`: the int tables the functions read; they and `unpackInts` are printed with them.
// `only`: print only these of `fns` (all are callable): a target that prints its engine methods
// apart from the free functions (inside its receiver's declaration) prints a family twice;
// `decls`: whether this print also declares the sets and tables (once per family).
// Where a function or statement was authored, for one read from an algo-TS source (src/algo-ts.ts):
// the prefix "file:line:col: " that a printer error inside it gets (the innermost such place).
export const AUTHORED_AT = new WeakMap<Fn | Stmt, string>();
function authored<T>(node: Fn | Stmt, print: () => T): T {
  const at = AUTHORED_AT.get(node);
  if (at === undefined) return print();
  try {
    return print();
  } catch (e) {
    if (e instanceof Error && !AUTHORED_ERRORS.has(e)) { AUTHORED_ERRORS.add(e); e.message = at + e.message; }
    throw e;
  }
}
const AUTHORED_ERRORS = new WeakSet<Error>();

export function printFns(lowering: Lowering, fns: Fn[], sets: CharSet[] = [], records: RecordDecl[] = [], tables: IntTable[] = [], only?: (f: Fn) => boolean, decls = true, fields: EngineField[] = []): string {
  const all = tables.length && !fns.some((f) => f.name === UNPACK_INTS.name) ? [...fns, UNPACK_INTS] : fns;
  const p = new Printer(lowering, all, sets, records, tables, fields);
  const decl = (t: IntTable): string => {
    if (!lowering.intTable) throw new Error('algo-ir: the lowering prints no int tables');
    return lowering.intTable(t.name, packInts(t.data));
  };
  const head = !decls ? [] : [...sets.map((c) => lowering.charSet(lowering.ident(c.name), c.ranges, c.cold === true)), ...tables.map(decl)];
  return [...head, ...all.filter((f) => !f.extern && (only ? only(f) : true)).map((f) => p.fn(f))].join('\n');
}

// ── Dead initial values (Lowering.stmt.let's deadInit / twice) ──
// Whether some node of x (an Expr or Stmt tree) satisfies `is`.
function mentions(x: unknown, is: (e: Expr | Stmt) => boolean): boolean {
  if (typeof x !== 'object' || x === null) return false;
  if (Array.isArray(x)) return x.some((y) => mentions(y, is));
  if ('k' in x && is(x as Expr | Stmt)) return true;
  return Object.values(x).some((y) => mentions(y, is));
}
const readsVar = (x: unknown, v: string): boolean => mentions(x, (e) => e.k === 'var' && e.name === v);
// How a run of statements meets v: 'read' (a path may read it before assigning it), 'set' (every
// path that goes on past them has assigned it first, or none goes on), 'open' (neither).
type Meet = 'read' | 'set' | 'open';
function meet(body: Stmt[], v: string): Meet {
  for (const s of body) {
    const m = meet1(s, v);
    if (m !== 'open') return m;
  }
  return 'open';
}
function meet1(s: Stmt, v: string): Meet {
  const join = (ms: Meet[]): Meet => (ms.includes('read') ? 'read' : ms.every((m) => m === 'set') ? 'set' : 'open');
  const loop = (head: unknown, body: Stmt[]): Meet => (readsVar(head, v) || meet(body, v) === 'read' ? 'read' : 'open');
  switch (s.k) {
    case 'comment': return 'open';
    case 'set': return readsVar(s.e, v) ? 'read' : s.name === v ? 'set' : 'open';
    case 'setCall': return readsVar(s.call, v) ? 'read' : s.names.includes(v) ? 'set' : 'open';
    case 'return': return readsVar(s.es, v) ? 'read' : 'set';
    case 'break': return 'set';   // the path leaves the loop, whose own meet is at best 'open'
    case 'if': return readsVar(s.c, v) ? 'read' : join([meet(s.then, v), meet(s.else ?? [], v)]);
    case 'while': return loop(s.c, s.body);
    case 'for': return loop([s.from, s.to], s.body);
    case 'forEach': return loop(s.list, s.body);
    case 'switch': return readsVar(s.on, v) ? 'read' : join([...s.cases.map((c) => meet(c.body, v)), meet(s.else, v)]);
    default: return JSON.stringify(s).includes(JSON.stringify(v)) ? 'read' : 'open';   // any other statement naming v: as a read
  }
}
/** Whether the initial value of local v, declared just before `rest`, is never read. */
function initDead(rest: Stmt[], v: string): boolean { return meet(rest, v) !== 'read'; }
// Whether a path through `rest` may assign v twice (it is declared unassigned just before them).
// A loop that assigns it may, and so does an assignment where an earlier one may have run.
function assignsTwice(rest: Stmt[], v: string): boolean {
  const assigns = (x: unknown): boolean => mentions(x, (e) => (e.k === 'set' && e.name === v) || (e.k === 'setCall' && e.names.includes(v)));
  // the state after `body` from `may` (whether an assignment may have run); null: no path goes on
  let twice = false;
  const run = (body: Stmt[], may: boolean | null): boolean | null => {
    for (const s of body) {
      if (may === null) return null;
      switch (s.k) {
        case 'set': case 'setCall':
          if ((s.k === 'set' ? s.name === v : s.names.includes(v))) { if (may) twice = true; may = true; }
          break;
        case 'return': case 'break': return null;
        case 'if': {
          const a = run(s.then, may), b = run(s.else ?? [], may);
          may = a === null ? b : b === null ? a : a || b;
          break;
        }
        case 'switch': {
          const outs = [...s.cases.map((c) => run(c.body, may)), run(s.else, may)].filter((o) => o !== null);
          may = outs.length === 0 ? null : outs.some((o) => o);
          break;
        }
        case 'while': case 'for': case 'forEach':
          if (assigns(s.body)) { twice = true; may = true; }
          break;
      }
    }
    return may;
  };
  run(rest, false);
  return twice;
}
