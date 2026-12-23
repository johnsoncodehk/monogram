// style-leaks.ts — which rules of a TextMate grammar are still open where the code they stand for has ended
// (a type, a string or a method's head that did not end), for test/style-grade.ts.
// At every statement, class / interface / enum / object member, `case` and element child that starts its
// line, the tokenizer's rule stack is read just before the first token is taken, and every open rule is
// asked for the place it was opened at. It may be open there when something the parser saw starts at that
// place (or right after its opening token) and still goes on: a function around the statement, the object
// its `{` opened. Otherwise it is a leak, named by its place in the grammar.
// The rule named is the one that missed its end. What made it miss (a rule inside it that took its closer and
// then ended) may have gone by then.
// Not seen: a leak that ends inside its own statement; a rule opened by the first token of a construct
// that goes on (the tag of an element whose children are read) that should have ended before; a rule that
// ends too early.
import vsctm from 'vscode-textmate';
import onig from 'vscode-oniguruma';
import ts from 'tsc-oracle';
import type { Drawing } from './style-grade.ts';
import { KIND } from './style-roles.ts';

// ── the tokenizer, watched: where each rule on the stack was opened, and the stack at a position ──
interface Frame { parent: Frame | null; ruleId: number; beginRuleCapturedEOL: boolean; endRule: string | null; nameScopesList: Scopes; contentNameScopesList: Scopes; push(...a: unknown[]): Frame }
interface Scopes { parent: Scopes | null; getExtensionIfDefined(base: Scopes | null): { scopeNames: string[] }[] | undefined }
interface Match { captureIndices: { start: number; end: number }[] }
interface Step { stack: Frame; end: number }
const opened = new WeakMap<Frame, { start: number; end: number }>();
let offset = 0, scanning: Frame | null = null, last: Match | null = null, steps: Step[] = [], watched = false, drawing = false;
/** Puts itself in the tokenizer's way once; it notes its steps only while `draw` runs. */
function watch(): void {
  if (watched) return;
  watched = true;
  const proto = Object.getPrototypeOf(vsctm.INITIAL), { getRule, pop, push, withContentNameScopesList, withEndRule } = proto;
  const find = onig.OnigScanner.prototype.findNextMatchSync as (...a: unknown[]) => Match | null;
  if (![getRule, pop, push, withContentNameScopesList, withEndRule, find].every((f) => typeof f === 'function')) throw new Error('vscode-textmate no longer has the methods this file watches');
  // the main loop asks the top rule and scans at once; the `while` checks at a line's start walk the stack with pop() first
  proto.getRule = function (this: Frame, g: unknown) { if (drawing) scanning = this; return getRule.call(this, g); };
  proto.pop = function (this: Frame) { scanning = null; return pop.call(this); };
  proto.push = function (this: Frame, ...a: unknown[]) {
    const f = push.apply(this, a), m = last?.captureIndices[0];
    if (m) {
      const o = { start: offset + m.start, end: offset + m.end }, around = opened.get(this);
      opened.set(f, o);
      // a rule that took no character stands for the one that begins inside it at the same place: its opening token is that one's
      if (around && around.start === around.end && around.end === o.start) opened.set(this, o);
    }
    return f;
  };
  const same = (from: Frame, to: Frame): Frame => { const o = opened.get(from); if (o) opened.set(to, o); return to; };
  proto.withContentNameScopesList = function (this: Frame, x: unknown) { return same(this, withContentNameScopesList.call(this, x)); };
  proto.withEndRule = function (this: Frame, x: unknown) { return same(this, withEndRule.call(this, x)); };
  (onig.OnigScanner.prototype as { findNextMatchSync: unknown }).findNextMatchSync = function (this: unknown, ...a: unknown[]) {
    const r = find.apply(this, a);
    if (scanning) { steps.push({ stack: scanning, end: r ? r.captureIndices[0]!.end : Infinity }); scanning = null; }
    last = r;
    return r;
  };
}
const frames = (top: Frame | null): Frame[] => { const out: Frame[] = []; for (let f = top; f?.parent; f = f.parent) out.push(f); return out.reverse(); };
/** The stack without the frames in `drop`, its scopes spelled again. */
function without(top: Frame, drop: ReadonlySet<Frame>): Frame {
  let out = top; while (out.parent) out = out.parent;
  for (const f of frames(top)) {
    if (drop.has(f)) continue;
    const from = (s: Scopes, base: Scopes, onto: Scopes): Scopes => (s.constructor as unknown as { fromExtension(b: Scopes, e: unknown): Scopes }).fromExtension(onto, s.getExtensionIfDefined(base)!);
    const name = from(f.nameScopesList, f.parent!.contentNameScopesList, out.contentNameScopesList), copy = out.push(f.ruleId, -1, -1, f.beginRuleCapturedEOL, f.endRule, name, from(f.contentNameScopesList, f.nameScopesList, name));
    opened.set(copy, opened.get(f)!);
    out = copy;
  }
  return out;
}

// ── the parse: where code may be asked, and whether a rule opened at one place may be open at another ──
const K = ts.SyntaxKind;
const CLOSE: { [kind: number]: ts.SyntaxKind } = { [K.OpenParenToken]: K.CloseParenToken, [K.OpenBracketToken]: K.CloseBracketToken, [K.OpenBraceToken]: K.CloseBraceToken };
/** A node's children and tokens, without the documentation comments before it. */
const parts = (n: ts.Node, sf: ts.SourceFile): ts.Node[] => n.getChildren(sf).filter((c) => c.kind < K.FirstJSDocNode || c.kind > K.LastJSDocNode);
export class Code {
  /** The statements and members that start their line: where it starts, and what it is. */
  readonly places: { at: number; kind: string }[] = [];
  private leaves: ts.Node[] = [];
  /** With the lists between a node and its children, which `node.parent` leaves out. */
  private parents = new Map<ts.Node, ts.Node>();
  private starts: number[] = [];
  private sf: ts.SourceFile;
  constructor(sf: ts.SourceFile) {
    this.sf = sf;
    const { text } = sf;
    const lines = sf.getLineStarts(), at = new Map<number, string>();
    const visit = (n: ts.Node): void => {
      const place = ts.isClassElement(n) ? 'class member' : ts.isTypeElement(n) ? 'type member' : ts.isEnumMember(n) ? 'enum member' : ts.isObjectLiteralElement(n) ? (ts.isJsxAttributeLike(n) ? '' : 'object member')
        : ts.isCaseOrDefaultClause(n) ? 'case' : (ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n) || ts.isJsxFragment(n) || ts.isJsxExpression(n)) && (ts.isJsxElement(n.parent) || ts.isJsxFragment(n.parent)) ? 'element child'
        : ts.isStatement(n) && !ts.isBlock(n) && (ts.isSourceFile(n.parent) || ts.isBlock(n.parent) || ts.isModuleBlock(n.parent) || ts.isCaseOrDefaultClause(n.parent)) ? (ts.isSourceFile(n.parent) ? 'top statement' : 'statement') : '';
      if (place) {
        const s = n.getStart(sf);
        if (!text.slice(lines[sf.getLineAndCharacterOfPosition(s).line], s).trim() && !at.has(s)) at.set(s, place);
      }
      const kids = parts(n, sf);
      for (const c of kids) this.parents.set(c, n);
      if (kids.length) kids.forEach(visit); else if (n.end > n.getStart(sf)) this.leaves.push(n);
    };
    visit(sf);
    this.places = [...at].map(([p, kind]) => ({ at: p, kind })).sort((a, b) => a.at - b.at);
    this.leaves.sort((a, b) => a.getStart(sf) - b.getStart(sf));
    this.starts = this.leaves.map((n) => n.getStart(sf));
  }
  /** The first token that ends after `p`. */
  private from(p: number): number {
    let a = 0, b = this.leaves.length;
    while (a < b) { const m = (a + b) >> 1; if (this.leaves[m]!.end > p) b = m; else a = m + 1; }
    return a;
  }
  private holds(n: ts.Node, q: number): boolean { return n.getStart(this.sf) <= q && q < n.end; }
  /** Does something that begins with this token (its modifiers and the words before its name left aside) hold `q`? */
  private begins(leaf: ts.Node, q: number): boolean {
    for (let n = leaf, p: ts.Node | undefined; ; n = p) {
      if (this.holds(n, q)) return true;
      if (!(p = this.parents.get(n))) return false;
      if (ts.isDecorator(p)) return this.holds(p, q);
      if (ts.isPropertyAccessExpression(p) && n !== p.expression) { let c: ts.Node = p; while (ts.isNonNullExpression(c.parent)) c = c.parent; return (ts.isCallOrNewExpression(c.parent) || ts.isTaggedTemplateExpression(c.parent)) && this.holds(c.parent, q); }
      const before = parts(p, this.sf), i = before.indexOf(n);
      const head = ts.isDeclarationStatement(p) || ts.isClassElement(p) || ts.isTypeElement(p) || ts.isObjectLiteralElementLike(p) || ts.isParameter(p) || ts.isFunctionExpression(p) || ts.isClassExpression(p) || ts.isNewExpression(p) || ts.isArrowFunction(p) || ts.isVariableStatement(p) || ts.isExportAssignment(p) || p.kind === K.SyntaxList;
      if (i > 0 && !(head && before.slice(0, i).every((c) => (c.kind >= K.FirstKeyword && c.kind <= K.LastKeyword) || c.kind === K.AsteriskToken || (c.kind === K.SyntaxList && parts(c, this.sf).every((m) => ts.isModifierLike(m)))))) return false;
    }
  }
  /** Does what this token opens (a bracket's inside, else the thing right after it) hold `q`? */
  private opens(i: number, q: number): boolean {
    const t = this.leaves[i]!, u = this.leaves[i + 1], up = this.parents.get(t)!;
    if (!u) return false;
    const close = CLOSE[t.kind], after = parts(up, this.sf);
    if (close) { const c = after.slice(after.indexOf(t)).find((x) => x.kind === close); return !!c && t.end <= q && q < c.getStart(this.sf); }
    // what `extends` asks and both answers are one type
    if (t.kind === K.ExtendsKeyword && ts.isConditionalTypeNode(up)) return this.holds(up, q);
    const s = this.starts[i + 1]!;
    let n: ts.Node = u;
    for (let p = this.parents.get(n); p && p.getStart(this.sf) === s && !((t.kind === K.TemplateHead || t.kind === K.TemplateMiddle) && ts.isTemplateSpan(p)); p = this.parents.get(p)) n = p;
    if (this.holds(n, q)) return true;
    // the operand after `|` or `&` and those after it are one list
    return (t.kind === K.BarToken || t.kind === K.AmpersandToken) && up.kind === K.SyntaxList && this.holds(up, q);
  }
  /** May a rule whose begin matched [start, end) be open at `q`? */
  may(start: number, end: number, q: number): boolean {
    const text = this.sf.text;
    let p = start; while (p < end && text.charCodeAt(p) <= 32) p++;
    let i = this.from(p);
    // it matched no text: it stands for what comes
    if (p >= end) return i < this.leaves.length && (this.begins(this.leaves[i]!, q) || (CLOSE[this.leaves[i]!.kind] !== undefined && this.opens(i, q)));
    if (this.starts[i]! >= end) return false;                                                 // a comment
    const bracket = end - p === 1 && '([{'.includes(text[p]!);
    for (; i < this.leaves.length && this.starts[i]! < end; i++) if ((!bracket && this.starts[i]! >= p && this.begins(this.leaves[i]!, q)) || this.opens(i, q)) return true;
    return false;
  }
}

// ── a rule's place in its grammar ────────────────────────────────────────────────────────────
export function ruleNames(grammar: vsctm.IGrammar): Map<number, string> {
  const g = (grammar as unknown as { _grammar: { repository: Record<string, unknown> } })._grammar, out = new Map<number, string>();
  const walk = (r: any, path: string): void => {
    if (!r || typeof r !== 'object') return;
    if (typeof r.id === 'number') out.set(r.id, `${path}${r.name || r.contentName ? ` (${(r.name ?? r.contentName).replace(/\.(tsx?|js\.jsx|js)\b/g, '')})` : ''}`);
    (r.patterns ?? []).forEach((x: unknown, i: number) => walk(x, `${path}/${i}`));
    for (const k of ['beginCaptures', 'endCaptures', 'captures', 'whileCaptures']) for (const [i, x] of Object.entries(r[k] ?? {})) walk(x, `${path}.${k}.${i}`);
  };
  for (const [k, r] of Object.entries(g.repository)) if (k !== '$base') walk(r, k === '$self' ? '$self' : `#${k}`);
  return out;
}

// ── one file, drawn as it is and with its leaks taken off ───────────────────────────────────
/** `by`: this rule is the one that did not end; the others open there wait for it. `until`: where all of them were gone. */
export interface Leak { rule: number; start: number; at: number; kind: string; until: number; by: boolean }
/** `mend` takes every leaked rule off the stack where it is found, so that each leak counts once and not again through those it causes. */
export function draw(d: Drawing, code: Code, text: string, mend: boolean): { at: Int32Array; leaks: Leak[] } {
  watch();
  const at = new Int32Array(text.length + 1).fill(-1), leaks: Leak[] = [], live = new Map<Leak, Frame[]>(), known = new Set<Frame>();
  let state = vsctm.INITIAL as unknown as Frame, next = 0;
  offset = 0; drawing = true;
  for (const raw of text.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw, q = code.places[next]?.at ?? Infinity;
    for (;;) {
      steps = []; scanning = last = null;
      const tokens = d.line(line, state as unknown as vsctm.StateStack, at, offset) as unknown as Frame;
      if (q >= offset + raw.length + 1) { state = tokens; break; }
      const stack = steps.find((s) => offset + s.end > q)!.stack, drop: Frame[] = [];
      let by: Frame | undefined;
      for (const f of frames(stack)) {
        const o = opened.get(f)!;
        // opened by this very line: at the place, or by what stands before it
        if (o.start >= offset || code.may(o.start, o.end, q)) continue;
        // a rule cannot end before the ones inside it have: the last one that was opened where the one around it had to be open
        const b = by && opened.get(by)!;
        if (!b || (by === drop[drop.length - 1] && code.may(b.start, b.end, o.start))) by = f;
        drop.push(f);
      }
      const fresh = drop.filter((f) => !known.has(f)).map((f): Leak => ({ rule: f.ruleId, start: opened.get(f)!.start, at: q, kind: code.places[next]!.kind, until: text.length, by: f === by }));
      for (const l of fresh) { leaks.push(l); if (l.by) live.set(l, [...drop]); }
      for (const f of drop) known.add(f);
      if (mend && drop.length) { state = without(state, new Set(drop)); continue; }
      state = tokens;
      break;
    }
    offset += raw.length + 1;
    while (code.places[next] && code.places[next]!.at < offset) next++;
    if (live.size) { const now = new Set(frames(state)); for (const [l, group] of live) if (!group.some((f) => now.has(f))) { l.until = Math.min(offset, text.length); live.delete(l); } }
  }
  drawing = false; steps = [];
  return { at, leaks };
}

// ── the judge itself: `code`, where a rule was opened (its begin's text between « »), where it is asked (‸), and whether it may be open there ──
const CASES: [lang: keyof typeof KIND, code: string, may: boolean][] = [
  // what goes on around the place
  ['ts', '«function» f(a: A): B {\n  ‸g();\n}', true],
  ['ts', 'export async «function» f() {\n  ‸g();\n}', true],
  ['ts', '/** a */\nexport «function» f() {\n  ‸g();\n}', true],
  ['ts', 'export default «class» extends A {\n  ‸b() {}\n}', true],
  ['ts', 'function f(): B «{»\n  ‸g();\n}', true],
  ['ts', 'type A = «{»\n  a: B;\n  ‸c: D;\n};', true],
  ['ts', 'const a «=» function () {\n  ‸g();\n};', true],
  ['ts', 'f«(»{\n  a: 1,\n  ‸b: 2,\n});', true],
  ['ts', 'a.b().«then»(() => {\n  ‸g();\n});', true],
  ['ts', 'x = «`»a${b(() => {\n  ‸g();\n})}`;', true],
  ['ts', 'x = `a«${»b(() => {\n  ‸g();\n})}`;', true],
  ['ts', 'a: B «|» C | {\n  ‸d: E;\n}'.replace('a:', 'type A ='), true],
  ['ts', 'type A<T> = T «extends» B ? {\n  ‸c: D;\n} : E;', true],
  ['ts', 'x = new «A»<B>({\n  ‸c: 1,\n});', true],
  ['ts', 'for «(»const a of b({\n  ‸c: 1,\n})) {}', true],
  ['ts', 'type A = <T>«»(b: {\n  ‸c: D;\n}) => E;', true],
  ['tsx', 'x = «<»p>\n  <a />\n  ‸<b />\n</p>;', true],
  ['tsx', 'x = <p a=«{»() => {\n  ‸g();\n}} />;', true],
  // what has ended
  ['ts', 'const a = b «as»\n  | C;\n‸g();', false],
  ['ts', 'function f()«:» B {\n  ‸g();\n}', false],
  ['ts', 'function f«(»a: A) {\n  ‸g();\n}', false],
  ['ts', 'x = «(»a: A) => {\n  ‸g();\n};', false],
  ['ts', 'class A «extends» B {\n  ‸c() {}\n}', false],
  ['ts', 'type A<T> = T «extends» B ? C : D;\n‸g();', false],
  ['ts', 'x = «»(a: A) => {\n  ‸g();\n};', true],
  ['ts', 'class A {\n  b«:» C\n  ‸d: E;\n}', false],
  ['ts', 'f«<»A>(() => {\n  ‸g();\n});', false],
  ['ts', 'a.«b»().then(() => {\n  ‸g();\n});', false],
  ['ts', 'x = «function»Name;\n‸g();', false],
  ['ts', 'x = a «<» b;\n‸g();', false],
  ['ts', 'x = a «?» b : () => {\n  ‸g();\n};', false],
  ['ts', '@a«(»b)\nclass C {\n  ‸d() {}\n}', false],
  ['ts', '«/*» a */\n‸g();', false],
  ['ts', 'x = `a«${»b}${() => {\n  ‸g();\n}}`;', false],
  ['tsx', 'x = <p a=«{»b}>\n  ‸<b />\n</p>;', false],
];
export function checkCases(): number {
  let failed = 0;
  for (const [lang, marked, may] of CASES) {
    const start = marked.indexOf('«'), end = marked.indexOf('»') - 1, q = marked.indexOf('‸') - 2, text = marked.replace(/[«»‸]/g, ''), code = new Code(ts.createSourceFile(`x.${lang}`, text, ts.ScriptTarget.Latest, true, KIND[lang]));
    const asked = code.places.some((p) => p.at === q);
    if (asked && code.may(start, end, q) === may) continue;
    failed++;
    console.log(`✗ ${JSON.stringify(marked)}: ${asked ? `the rule opened at « » must ${may ? '' : 'not '}be open at ‸` : 'the place ‸ is not asked'}`);
  }
  return failed;
}
