// style-kinds.ts — what the reader of ONE theme sees. test/style-grade.ts counts a token when it is drawn wrong in VS Code's default
// themes or in four of ten, and takes several scopes for one role. So it says nothing of a word that is grey in One Dark Pro alone,
// nor of one thing that has two colours in a file. This count sees both, for TypeScript, JavaScript and their JSX forms.
//   node test/style-kinds.ts <ts|tsx|js|jsx> [--show=N] [--json=<file>] [--unseen | --third | --fourth]   both grammars on the whole sample
//                                                                                                         (--small: the gate's few files)
//   node test/style-kinds.ts --cases                                                                      the judge itself, on places known to be right or wrong
// Two parts, theme by theme, with no number of themes below which a fault does not count:
//   lost       The grammar draws the token in none of the styles the theme gives what the token is, and the OTHER grammar does draw it so.
//              What a theme's odd rule does to both, or what nobody draws right, is no fault of one of them.
//              What the token is (its KIND) is said more finely than by its role in STATES wherever the parse tells: `import * as a` cannot be a type.
//   two looks  The grammar draws the kind in another style than it usually does itself. Only the form it is written in can be the reason:
//              the kind takes in where the token stands and how it is spelled. The other grammar has no part in it.
// A token whose own scope is right, but which the theme colours by a region around it (`meta.type`, or the string around `${a.b}`), is counted
// apart (region): that is a matter of the regions, not of the token's name.
// A difference between the grammars that is none of these is no fault of either: both looks are true.
import ts from 'tsc-oracle';
import { writeFileSync } from 'node:fs';
import { Drawing, generated, LANGS, loadThemes, note, official, short, style, THEMES, type Group } from './style-grade.ts';
import { callOf, isFunction, parseRoles, STATES, type RoleToken } from './style-roles.ts';
import { corpus, refuseUnknown, sampleFiles, type CodeFile, type Lang } from './real-code.ts';

const K = ts.SyntaxKind;
// ── what a token is ──────────────────────────────────────────────────────────────────────────
/** `scopes`: the ones that state the kind, when it is told more finely than STATES does; `''` is plain text, as there. `one`: every token of the kind should look alike. `form`: how it is written, for the lists. */
export interface Kind { kind: string; scopes?: string[]; one: boolean; form: string }

/** A keyword has one name, the one VS Code's grammar gives the word at its place (the rule of style-grade.ts): that is what a theme's
 *  author sees when writing a rule for the word. Only words that have a name of their own there are listed; for the others STATES decides. */
const WORDS: Record<string, string> = {
  new: 'keyword.operator.new',
  ...Object.fromEntries(['typeof', 'instanceof', 'keyof', 'void', 'delete', 'infer', 'is', 'in', 'of'].map((w) => [w, `keyword.operator.expression.${w}`])),
  extends: 'storage.modifier', implements: 'storage.modifier',
};
/** An operator does something, and most themes say so with a colour. Its class is the one the language gives it; plain is right only where the theme has no colour for that class. */
const OPERATORS: Record<string, string[]> = {
  '++': ['keyword.operator.increment'], '--': ['keyword.operator.decrement'],
  ...Object.fromEntries(['+', '-', '*', '/', '%', '**'].map((o) => [o, ['keyword.operator.arithmetic']])),
  ...Object.fromEntries(['&&', '||', '??', '!'].map((o) => [o, ['keyword.operator.logical']])),
  ...Object.fromEntries(['==', '!=', '===', '!=='].map((o) => [o, ['keyword.operator.comparison']])),
  ...Object.fromEntries(['<', '>', '<=', '>='].map((o) => [o, ['keyword.operator.relational']])),
  '=': ['keyword.operator.assignment'],
  ...Object.fromEntries(['+=', '-=', '*=', '/=', '%=', '**=', '&&=', '||=', '??='].map((o) => [o, ['keyword.operator.assignment.compound', 'keyword.operator.assignment']])),
  ...Object.fromEntries(['<<=', '>>=', '>>>=', '&=', '^=', '|='].map((o) => [o, ['keyword.operator.assignment.compound.bitwise', 'keyword.operator.assignment.compound', 'keyword.operator.assignment']])),
  ...Object.fromEntries(['<<', '>>', '>>>'].map((o) => [o, ['keyword.operator.bitwise.shift', 'keyword.operator.bitwise']])),
  ...Object.fromEntries(['&', '|', '^', '~'].map((o) => [o, ['keyword.operator.bitwise']])),
};
const VARIABLE = ['variable.other.readwrite', 'variable.other.object', 'variable.other.constant'];
/** The roles whose tokens are names or words: only these are asked for one look. Punctuation may be plain anywhere (STATES), and a string, a comment or a text is a region. */
const NAMES = /^(function|accessor|const|variable|parameter|property|tuple|enum|type|namespace|label|value|method|class|decorator|import|this|constant|keyword|jsx\.component|jsx\.member|tag|attribute\.name)/;

function functionForm(name: ts.Node): string {
  const p = name.parent as ts.VariableDeclaration | ts.PropertyDeclaration, value = p.initializer, text = p.getSourceFile().text;
  if (!value) return '';
  return (p.type ? 'with a type, ' : '') + (() => {
  if (ts.isParenthesizedExpression(value)) return 'in parentheses';
  const start = value.getStart(), eol = text.indexOf('\n', start), line = text.slice(start, eol < 0 ? undefined : eol).trimEnd();
  if (text.slice(name.end, start).includes('\n')) return 'the value on the next line';
  if (!ts.isArrowFunction(value)) return 'function';
  if (value.equalsGreaterThanToken.pos < start + line.length) return 'the arrow on its line';
  if (/^(async\s*)?<[^>]*$/.test(line)) return 'type parameters over lines';
  if (/^(async\s*)?<.*\($/.test(line)) return '<T>( and the rest below';
  return /^(async\s*)?\($/.test(line) ? '( and the rest below' : /^(async\s*)?\(\{$/.test(line) ? '({ and the rest below' : 'the head over lines';
  })();
}
function fieldForm(n: ts.Node): string {
  const p = n.parent as ts.PropertyDeclaration;
  return p.type ? 'with a type' : p.initializer ? 'with a value alone' : 'a name alone';
}
export function kindOf(t: RoleToken, text: string): Kind {
  const { node: n, role } = t, word = text.slice(t.start, t.end);
  const as = (kind: string, scopes?: string[], form = '', one = true): Kind => ({ kind, scopes, one, form });
  if (!n) return as(role, undefined, '', false);
  const p = n.parent;
  if (role === 'keyword' || role === 'keyword.control') {
    if (word === 'const' && !ts.isVariableDeclarationList(p) && !ts.isEnumDeclaration(p)) return as('`const` of a type', ['storage.modifier']);
    if (word === 'extends' && ts.isConditionalTypeNode(p)) return as('`extends` of a condition');            // VS Code's grammar has two names for it, by where the condition stands
    if (word === 'in' && ts.isTypeParameterDeclaration(p) && !ts.isMappedTypeNode(p.parent)) return as('`in` of a type parameter');   // variance
    if (role === 'keyword' && Object.hasOwn(WORDS, word)) return as(`\`${word}\``, [WORDS[word]!]);
    if (word === 'default' && !ts.isDefaultClause(p)) return as('`default` of an export', ['keyword.control.default']);   // it is no `switch`
    return as(`${role} \`${word}\`${word === 'default' || word === 'await' ? ` [${t.parent}]` : ''}`);
  }
  switch (n.kind) {
    case K.AsteriskToken:
      if (ts.isBinaryExpression(p)) break;
      if (!ts.isExportDeclaration(p) && !ts.isNamespaceImport(p) && !ts.isNamespaceExport(p)) return as('`*` of a generator', ['keyword.generator.asterisk']);   // it multiplies nothing
      return as('`*` of an import', ['constant.language.import-export-all']);
    case K.DotDotDotToken: return as('`...`', ['keyword.operator.spread', 'keyword.operator.rest'], ts.isRestTypeNode(p) || ts.isNamedTupleMember(p) ? 'in a type' : ts.isParameter(p) ? 'of a parameter' : ts.isBindingElement(p) ? 'in a pattern' : 'of a value');
    case K.DotToken:
      if (role === 'punctuation.tag-name') return as('`.` of a tag', [...STATES[role]!, 'punctuation.accessor'], '', false);   // `<A.B>`: a part of the name, or the `.` of any `A.B`
      if (role === 'punctuation') return as('`.`', undefined, ts.isQualifiedName(p) ? 'in a type' : 'of a value'); break;
    case K.QuestionDotToken: return as('`?.`', STATES['punctuation'], '', false);   // it reads a member, as the `.` does
    // a pair of brackets, as in `T[K]` and `[A, B]`
    case K.OpenBracketToken: case K.CloseBracketToken: if (ts.isArrayTypeNode(p)) return as('`[]` of a type', ['meta.brace.square', '']); break;
    case K.QuestionToken: return ts.isConditionalExpression(p) || ts.isConditionalTypeNode(p) ? as('`?` of a condition', ['keyword.operator.ternary']) : as('`?` of an optional name', ['keyword.operator.optional']);
    case K.ExclamationToken: if (!ts.isPrefixUnaryExpression(p)) return as('`!` of a name', ['keyword.operator.definiteassignment', ''], '', false); break;
    case K.ColonToken: return as(`\`:\` [${ts.isConditionalExpression(p) || ts.isConditionalTypeNode(p) ? 'condition' : ts.isPropertyAssignment(p) ? 'key' : ts.isBindingElement(p) ? 'pattern' : ts.isCaseOrDefaultClause(p) ? 'case' : ts.isLabeledStatement(p) ? 'label' : 'annotation'}]`, undefined, '', false);
  }
  if ((role === 'operator' || role === 'compare') && OPERATORS[word]) {
    if ((word === '|' || word === '&') && !ts.isBinaryExpression(p)) return as(`\`${word}\` of a type`, ['keyword.operator.type']);
    if ((word === '+' || word === '-') && ts.isMappedTypeNode(p)) return as(`\`${word}\` of a mapped type`, ['keyword.operator.type.modifier', 'keyword.operator.arithmetic', '']);
    return as(`operator \`${word}\``, OPERATORS[word]);
  }
  if (role === 'constant.builtin' && word === 'undefined') return as('`undefined`', ['constant.language.undefined']);   // it is not `null`
  if (!NAMES.test(role)) return as(role, undefined, '', false);
  if (!ts.isIdentifier(n) && !ts.isPrivateIdentifier(n)) return as(`${role} ${word}`);
  // Every use `a.b` of the name in `import * as a` is a variable to both grammars; it can be no type.
  if (ts.isNamespaceImport(p) || ts.isNamespaceExport(p)) return as('the name in `* as`', VARIABLE);
  const place = ts.isPropertyDeclaration(p) ? 'field' : ts.isPropertySignature(p) ? 'member of a type' : ts.isPropertyAssignment(p) ? 'key' : '';
  // A declared field or member has a name of its own, `variable.object.property`; what STATES also takes (`variable.other.property`) is the `b` of `a.b`,
  // which GitHub's themes leave plain where they draw the declaration in orange.
  if (role === 'property.decl' && (place === 'field' || place === 'member of a type')) return as(place, ['variable.object.property'], place === 'field' ? fieldForm(n) : '');
  if (role === 'property.decl' && place) return as(place, ['meta.object-literal.key']);
  if (role === 'property.fn' && place) return as(`${place} with a function`, undefined, place !== 'member of a type' && isFunction((p as ts.PropertyDeclaration).initializer) ? functionForm(n) : 'the type of a function');
  if (role === 'type.decl') return as(`${role} [${t.parent}]`);
  if (role === 'import.binding' && (ts.isImportSpecifier(p) || ts.isExportSpecifier(p)) && p.propertyName) return as(p.name === n ? 'the name after `as`' : 'the name before `as`');
  if (role === 'const.fn' || role === 'variable.fn') return as(role, undefined, ts.isVariableDeclaration(p) ? (isFunction(p.initializer) ? functionForm(n) : 'the type of a function') : 'assigned');
  // (`a.b!()` calls `b` as `a.b()` does: `callOf` steps through the `!`, for both judges)
  if (role === 'method.call') { const call = callOf(n); return as(role, undefined, call?.through ? 'called through `!`' : call?.by.typeArguments ? 'with type arguments' : ''); }
  if (role === 'property.access' && ts.isBindingElement(p)) return as('key of a pattern');
  if (role.startsWith('value.') || role === 'property.access' || role === 'type.qualifier' || role === 'class.heritage') {
    // two places a theme may tell apart (`a` alone, and the `a` of `a.b`), and the names their writer marked as constants
    const object = (ts.isPropertyAccessExpression(p) && (p.expression === n || (ts.isPropertyAccessExpression(p.parent) && p.parent.expression === p))) || (ts.isQualifiedName(p) && p.left === n);
    // (one capital letter is a constant to some and a type or a component to others)
    const letter = /^[A-Z]$/.test(word), capitals = !letter && /^[A-Z][A-Z0-9_$]+$/.test(word);
    return as(`${role}${letter ? ', one letter' : capitals ? ' in capitals' : ''}${object ? ', with a member read from it' : ''}`, undefined, capitals && !object ? t.parent : '', !letter);
  }
  return as(role);
}

// ── the count ────────────────────────────────────────────────────────────────────────────────
/** Three masks of themes, a bit each: where the token has lost its look by its own scope, where by the region around it, and where it is drawn in none of its looks at all. */
interface Entry extends Group { kind: string; form: string; one: boolean; chain: number; lost: number; region: number; wrong: number; projects: Set<string> }
type What = 'lost' | 'region' | 'two looks';
interface Cause { what: What; key: string; n: number; files: number; projects: string[]; /** per theme */ themes: number[]; /** files that show both looks */ both?: number; example: string }
interface Side { lost: number[]; region: number[]; twoLooks: number[]; /** tokens with a fault of their own (lost, or a second look) in at least one theme */ any: number; anyLost: number; anyRegion: number; causes: Cause[] }
export interface Kinds { files: number; tokens: number; projects: number; /** drawn otherwise by the two grammars in some theme */ differs: number; sides: Side[] }
const project = (name: string): string => name.split('/').slice(0, name.startsWith('npm:@') ? 2 : 1).join('/');

/** Scopes that name a stretch of code and not the token; these three `meta.` names are a token's own. */
const around = (scope: string): boolean => /^(meta\.(?!brace|object-literal\.key|delimiter)|source\.)/.test(scope);
const alone = new WeakMap<Drawing, Map<number, number>>();
/** The chain without the regions around the token. */
function own(d: Drawing, id: number): number {
  let m = alone.get(d), x = m?.get(id);
  if (!m) alone.set(d, (m = new Map()));
  if (x === undefined) { const c = d.chain(id); m.set(id, (x = d.chains.length)); d.chains.push([c[0]!, ...c.slice(1).filter((s) => !around(s))]); }
  return x;
}
/** Does the token's own scope say one of `accepted`, or something sharper? */
function named(d: Drawing, id: number, accepted: string[]): boolean {
  const c = d.chain(own(d, id)), last = c.length > 1 ? c[c.length - 1]! : '', suffix = c[0]!.replace(/^source/, ''), leaves = last ? last.split(' ').map((s) => (s.endsWith(suffix) ? s.slice(0, -suffix.length) : s)) : [''];
  return leaves.some((l) => accepted.some((s) => l === s || (s !== '' && l.startsWith(`${s}.`))));
}
const differs = (d: Drawing, a: number, b: number): number => THEMES.reduce((m, _, k) => (style(k, d.chain(a)) === style(k, d.chain(b)) ? m : m | 1 << k), 0);
/** The themes in which a second name of the token, a variable's before the true one (`variable.other.readwrite meta.object-literal.key`), gives it its colour. */
function second(d: Drawing, id: number): number {
  const c = d.chain(own(d, id));
  if (!c[c.length - 2]?.startsWith('variable.')) return 0;
  let m = seconds.get(d), x = m?.get(id);
  if (!m) seconds.set(d, (m = new Map()));
  if (x === undefined) { d.chains.push([...c.slice(0, -2), c[c.length - 1]!]); m.set(id, (x = differs(d, own(d, id), d.chains.length - 1))); }
  return x;
}
const seconds = new WeakMap<Drawing, Map<number, number>>();
/** The themes in which the token is drawn wrong by its own scope, and those in which the region around it is the reason. A true name that
 *  a theme has no colour for, or another than for the usual name (`support.variable` for `console`), is neither. */
function wrong(d: Drawing, at: Int32Array, text: string, t: RoleToken, kind: Kind): [own: number, region: number] {
  let around = 0, mine = 0, last = -2;
  const by = (id: number): number => (kind.scopes ? d.wrongIn(id, `kind ${kind.kind}`, kind.scopes) : d.wrongIn(id, t.role)), accepted = kind.scopes ?? STATES[t.role];
  for (let p = t.start; p < t.end; p++) {
    const id = at[p]!;
    if (id === last || text.charCodeAt(p) <= 32) continue;
    last = id;
    const w = by(id);
    if (!w) continue;
    const o = !accepted ? w : named(d, id, accepted) ? w & second(d, id) : w & by(own(d, id));
    mine |= o;
    around |= w & ~o & differs(d, id, own(d, id));
  }
  return [mine, around & ~mine];
}
export function count(lang: Lang, files: CodeFile[], drawings: [Drawing, Drawing]): Kinds {
  loadThemes();
  const entries: Map<string, Entry>[] = [new Map(), new Map()], out: Kinds = { files: 0, tokens: 0, projects: new Set(files.map((f) => project(f.name))).size, differs: 0, sides: [] };
  const same = new Map<string, boolean>();
  for (const file of files) {
    const { text } = file, parsed = lang === 'jsx' && !/<[A-Za-z>]/.test(text) ? undefined : parseRoles(lang, text);
    if (!parsed) continue;
    out.files++;
    const at = drawings.map((d) => d.run(text));
    for (const t of parsed.roles) {
      if (!text.slice(t.start, t.end).trim()) continue;
      out.tokens++;
      const kind = kindOf(t, text), w = drawings.map((d, i) => wrong(d, at[i]!, text, t, kind)), ids = at.map((a) => a[t.start]!), pair = ids.join();
      if (!same.has(pair)) same.set(pair, THEMES.every((_, k) => style(k, drawings[0].chain(ids[0]!)) === style(k, drawings[1].chain(ids[1]!))));
      if (!same.get(pair)) out.differs++;
      entries.forEach((m, i) => {
        const [mine, around] = w[i]!, right = ~(w[1 - i]![0] | w[1 - i]![1]), all = mine | around, lost = mine & right, region = around & right;
        if (!lost && !region && !kind.one) return;
        const key = `${kind.kind}|${kind.form}|${ids[i]}|${lost}|${region}|${all}`;
        let e = m.get(key) as Entry | undefined;
        note(m, key, file, t.start);
        if (!e) { e = m.get(key)!; Object.assign(e, { kind: kind.kind, form: kind.form, one: kind.one, chain: ids[i], lost, region, wrong: all, projects: new Set() }); }
        e.projects.add(project(file.name));
      });
    }
  }
  out.sides = entries.map((m, i) => summary([...m.values()], drawings[i]!));
  return out;
}
function summary(entries: Entry[], d: Drawing): Side {
  const zero = (): number[] => THEMES.map(() => 0), side: Side = { lost: zero(), region: zero(), twoLooks: zero(), any: 0, anyLost: 0, anyRegion: 0, causes: [] };
  // The usual look of each kind, per theme, with the regions around the token and without. A name that is in a list of known ones
  // (`support.…`) has its look from the list, not from its form.
  const kinds = new Map<string, Entry[]>(), usual = new Map<string, [number, number][]>(), known = (e: Entry): boolean => /^support\./.test(short(d.chain(e.chain)));
  const looks = (e: Entry, k: number): [number, number] => [style(k, d.chain(e.chain)), style(k, d.chain(own(d, e.chain)))];
  for (const e of entries) if (e.one && !known(e)) { const l = kinds.get(e.kind); if (l) l.push(e); else kinds.set(e.kind, [e]); }
  for (const [kind, l] of kinds) usual.set(kind, THEMES.map((_, k) => [0, 1].map((x) => {
    const n = new Map<number, number>();
    for (const e of l) { const s = looks(e, k)[x]!; n.set(s, (n.get(s) ?? 0) + e.n); }
    return [...n].sort((a, b) => b[1] - a[1])[0]![0];
  }) as [number, number]));
  interface Open extends Cause { all: Set<string>; from: Set<string>; mask: number; kind: string }
  const causes = new Map<string, Open>();
  const add = (what: What, e: Entry, mask: number): void => {
    const key = `${what}: ${e.kind}${e.form && ` (${e.form})`} drawn ${short(d.chain(what === 'region' ? e.chain : own(d, e.chain)))}`;
    let c = causes.get(key);
    if (!c) causes.set(key, (c = { what, key, n: 0, files: 0, projects: [], themes: zero(), example: e.example, all: new Set(), from: new Set(), mask: 0, kind: e.kind }));
    c.n += e.n; c.mask |= mask; for (const f of e.files) c.all.add(f); for (const p of e.projects) c.from.add(p);
    THEMES.forEach((_, k) => { if (mask >> k & 1) c.themes[k]! += e.n; });
  };
  for (const e of entries) {
    const u = usual.get(e.kind);
    let two = 0;
    // a token that is wrong by its kind is counted there, or by nobody: its look is not a second true one
    if (u && e.one && !known(e)) THEMES.forEach((_, k) => { const l = looks(e, k); if (!(e.wrong >> k & 1) && l[0] !== u[k]![0] && l[1] !== u[k]![1]) two |= 1 << k; });
    THEMES.forEach((_, k) => { if (e.lost >> k & 1) side.lost[k]! += e.n; if (e.region >> k & 1) side.region[k]! += e.n; if (two >> k & 1) side.twoLooks[k]! += e.n; });
    if (e.lost) { side.anyLost += e.n; add('lost', e, e.lost); }
    if (e.region) { side.anyRegion += e.n; add('region', e, e.region); }
    if (two) add('two looks', e, two);
    if (e.lost | two) side.any += e.n;
  }
  for (const c of causes.values()) if (c.what === 'two looks') {
    const usually = new Set<string>();
    for (const e of kinds.get(c.kind)!) if (THEMES.some((_, k) => c.mask >> k & 1 && looks(e, k)[0] === usual.get(e.kind)![k]![0])) for (const f of e.files) usually.add(f);
    c.both = [...c.all].filter((f) => usually.has(f)).length;
  }
  side.causes = [...causes.values()].map(({ all, from, mask: _, kind: __, ...c }) => ({ ...c, files: all.size, projects: [...from] })).sort((a, b) => b.n - a.n);
  return side;
}

// ── the judge itself ─────────────────────────────────────────────────────────────────────────
// code, the token, the scopes one grammar draws it with, those of the other, and the themes in which the first one has lost it. The
// chains are written out, so a row tests the kinds and the count, never a grammar. No theme: the difference is no fault.
const CASES: [lang: Lang, code: string, token: string, scopes: string, other: string, lostIn: string][] = [
  ['ts', 'a?.b;', '?.', 'punctuation.accessor.optional', 'keyword.operator', ''],
  ['ts', 'class A { constructor() {} }', 'constructor', 'entity.name.function', 'storage.type', 'dark-plus light-plus monokai solarized-dark github-dark github-light one-dark-pro dracula night-owl catppuccin-mocha'],
  ['ts', 'x = new A();', 'new', 'keyword.operator.expression', 'keyword.operator.new', 'one-dark-pro dracula catppuccin-mocha'],
  ['ts', 'x = typeof a;', 'typeof', 'keyword.operator.expression', 'keyword.operator.expression.typeof', 'one-dark-pro catppuccin-mocha'],
  ['ts', "import * as a from 'a';", 'a ', 'entity.name.type', 'variable.other.readwrite.alias', 'dark-plus light-plus monokai solarized-dark github-dark github-light dracula night-owl catppuccin-mocha'],
  ['ts', 'class A { a = 0 }', 'a ', 'variable.other.readwrite', 'variable.object.property', 'solarized-dark github-dark github-light'],
  ['ts', 'let a: string[];', '[]', 'keyword.operator.type.array', 'meta.brace.square', 'monokai solarized-dark github-dark github-light dracula night-owl catppuccin-mocha'],
  ['ts', 'function* a() {}', '*', 'keyword.operator.arithmetic', 'keyword.generator.asterisk', 'dark-plus light-plus one-dark-pro catppuccin-mocha'],
  ['ts', 'type A = [...B];', '...', '', 'keyword.operator.rest', 'monokai solarized-dark github-dark github-light dracula night-owl catppuccin-mocha'],
  ['ts', 'a++;', '++', 'keyword.operator.increment-decrement', 'keyword.operator.increment', 'one-dark-pro night-owl'],
  ['ts', 'x = { a: 1 };', 'a:', 'variable.other.readwrite meta.object-literal.key', 'meta.object-literal.key', 'solarized-dark'],
  // the other way round the one that is right has lost nothing
  ['ts', 'x = new A();', 'new', 'keyword.operator.new', 'keyword.operator.expression', ''],
  ['ts', "import * as a from 'a';", 'a ', 'variable.other.readwrite.alias', 'entity.name.type', ''],
  ['ts', 'const a = (b + c);', 'a ', 'variable.other.constant', 'entity.name.function', ''],
  ['ts', 'const a = (b + c);', 'a ', 'entity.name.function', 'variable.other.constant', 'dark-plus light-plus monokai github-dark github-light one-dark-pro dracula night-owl catppuccin-mocha'],
  ['ts', 'export default a;', 'default', 'keyword.control.switch', 'keyword.control.default', 'night-owl'],
  // the scope is right and a region around it is not: counted apart
  ['ts', 'let a: B.C;', '.', 'meta.type.annotation punctuation.accessor', 'punctuation.accessor', ''],
  // both are true, though many themes draw them differently
  ['ts', 'a.b;', 'a', 'variable.other.readwrite', 'variable.other.object', ''],
  ['ts', 'a(b);', '(', 'punctuation.bracket.round', 'meta.brace.round', ''],
  ['ts', 'f(a.b).c;', 'a', 'entity.name.function', 'variable.other.object', 'dark-plus light-plus monokai github-dark github-light one-dark-pro dracula night-owl catppuccin-mocha'],       // (the object of a member drawn as a call is lost all the same)
  ['tsx', 'x = <A.B />;', '.', 'punctuation.accessor', 'support.class.component', ''],
  ['ts', 'console.log(a);', 'console', 'support.variable', 'variable.other.object', ''],            // plain in One Dark Pro: the theme has no colour for it
  ['ts', '@a class B {}', 'a', 'entity.name.function.decorator', 'variable.other.readwrite', ''],
  ['ts', 'const a: B = (c) => c;', 'a', 'variable.other.constant', 'entity.name.function', ''],         // a constant, and a function: see ALIKE
  // nobody draws it right: no fault of one grammar
  ['ts', 'x = new A();', 'new', 'keyword.operator.expression', 'keyword.operator.expression', ''],
];
// two places, and whether they are one kind: what should look alike
const ALIKE: [lang: Lang, a: string, tokenA: string, b: string, tokenB: string, alike: boolean][] = [
  ['ts', 'const a: B = (c) => c;', 'a', 'const a = (c) => c;', 'a', true],
  ['ts', 'const a = (\n  b,\n) => b;', 'a', 'const a = (c) => c;', 'a', true],
  ['ts', 'const a = 1;', 'a', 'const a = (c) => c;', 'a', false],
  ['ts', 'class A { a: string }', 'a:', 'class A { a = 0 }', 'a ', true],
  ['ts', 'class A { a: string }', 'a:', 'x = { a: 0 };', 'a', false],
  ['ts', 'a.b!();', 'b', 'a.b();', 'b', true],
  ['ts', 'a!.b();', 'a', 'a.b();', 'b', false],
  ['ts', 'f!`a`;', 'f', 'f();', 'f', true],
  ['ts', 'new A!();', 'A', 'new A();', 'A', true],
  ['ts', '(f)();', 'f', 'f();', 'f', false],
  ['ts', 'let a: B.C;', '.', 'a = b.c;', '.', true],
  ['ts', 'f(a);', 'a', 'a.b;', 'a', false],                      // themes may tell an object from a plain variable
  // (a member is read from the call, the element, the bracket, the text; not from the name in it)
  ...['f(a).b;', 'f(a)?.b;', 'new A(a).c;', 'c[a].d;', 'a[0].c;', '(a).b;', '[a].b;', '`${a}`.b;'].flatMap((code): [Lang, string, string, string, string, boolean][] =>
    [['ts', code, 'a', 'f(a);', 'a', true], ['ts', code, 'a', 'a.b;', 'a', false]]),
  // (and it is read from the name here, wherever the name stands)
  ...['f(a.b).c;', 'a?.b;', 'c[a.b].d;', '`${a.b}`.c;', '(a.b).c;'].map((code): [Lang, string, string, string, string, boolean] => ['ts', code, 'a', 'a.b;', 'a', true]),
  ['ts', 'a.b.c;', 'b', 'a.b;', 'b', false],
  ['ts', 'f(MIN);', 'MIN', 'f({ a: MAX });', 'MAX', true],
  ['ts', 'f(a);', 'a', 'f(MAX);', 'MAX', false],                 // a constant, its writer says
  ['ts', 'a(b);', '(', 'function a() {}', '(', false],           // punctuation is asked for nothing
];
function checkCases(): number {
  loadThemes();
  let failed = 0;
  const find = (lang: Lang, code: string, token: string): [RoleToken, Kind] => {
    const at = code.indexOf(token), t = parseRoles(lang, code)?.roles.find((r) => r.start <= at && at < r.end);
    if (!t) throw new Error(`no token at ${JSON.stringify(token)} in ${JSON.stringify(code)}`);
    return [t, kindOf(t, code)];
  };
  for (const [lang, code, token, scopes, other, lostIn] of CASES) {
    const [t, kind] = find(lang, code, token);
    const masks = [scopes, other].map((x) => {
      const d = new Drawing(lang, null as never);
      d.chains.push([LANGS[lang].scope, ...x.split(' ').filter(Boolean).map((y) => y + LANGS[lang].suffix)]);
      return wrong(d, new Int32Array(code.length), code, t, kind);
    });
    const lost = THEMES.filter((_, k) => (masks[0]![0] & ~(masks[1]![0] | masks[1]![1])) >> k & 1).join(' ');
    if (lost === lostIn) continue;
    failed++;
    console.log(`✗ ${JSON.stringify(code)}: ${JSON.stringify(token)} (${kind.kind}) drawn ${scopes || 'plain'} beside ${other || 'plain'}: lost in [${lost}], not in [${lostIn}]`);
  }
  for (const [lang, a, x, b, y, alike] of ALIKE) {
    const [, k] = find(lang, a, x), [, l] = find(lang, b, y);
    if ((k.one && l.one && k.kind === l.kind) === alike) continue;
    failed++;
    console.log(`✗ ${JSON.stringify(x)} of ${JSON.stringify(a)} (${k.kind}) and ${JSON.stringify(y)} of ${JSON.stringify(b)} (${l.kind}) must ${alike ? '' : 'not '}be one kind`);
  }
  return failed;
}

if (import.meta.main) {
  const args = process.argv.slice(2), option = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  refuseUnknown(args, ['--cases', '--small', '--show=', '--json=']);
  if (args.includes('--cases')) { const f = checkCases(); console.log(f ? `${f} failure(s)` : `${CASES.length + ALIKE.length} places are judged as they should be`); process.exit(f ? 1 : 0); }
  const lang = args[0] as Lang;
  if (!['ts', 'tsx', 'js', 'jsx'].includes(lang)) { console.error('usage: node test/style-kinds.ts <ts|tsx|js|jsx> [--show=N] [--json=<file>] [--unseen | --third | --fourth] | --cases'); process.exit(1); }
  const g = count(lang, args.includes('--small') ? sampleFiles(lang) : corpus(lang), [await generated(lang), await official(lang)]), file = option('json');
  if (file) writeFileSync(file, JSON.stringify({ lang, themes: THEMES, ...g }, null, 1));
  report(lang, g, Number(option('show') ?? 25));
}
export function report(lang: Lang, g: Kinds, shown: number): void {
  const pct = (n: number) => `${((100 * n) / g.tokens).toFixed(2)}%`;
  console.log(`${lang}: ${g.files} files of ${g.projects} projects, ${g.tokens} tokens; the grammars draw ${g.differs} (${pct(g.differs)}) differently in some theme`);
  ['Monogram', 'official'].forEach((name, i) => {
    const s = g.sides[i]!;
    console.log(`\n${name}: ${s.any} tokens (${pct(s.any)}) lost or in a second look in at least one theme; lost ${s.anyLost}; recoloured by a region ${s.anyRegion}`);
    THEMES.forEach((t, k) => console.log(`  ${t.padEnd(17)} lost ${String(s.lost[k]).padStart(7)}   two looks ${String(s.twoLooks[k]).padStart(7)}   ${pct(s.lost[k]! + s.twoLooks[k]!).padStart(6)}   region ${String(s.region[k]).padStart(7)}`));
    for (const c of [...s.causes.filter((c) => c.what !== 'region').slice(0, shown), ...s.causes.filter((c) => c.what === 'region').slice(0, 8)]) console.log(`  ${String(c.n).padStart(6)} in ${String(c.files).padStart(4)} files, ${String(c.projects.length).padStart(2)} projects${c.both === undefined ? '' : `, ${c.both} files show both`}  ${c.key}  {${THEMES.map((t, k) => (c.themes[k] ? `${t}${c.themes[k] < c.n ? ` ${c.themes[k]}` : ''}` : '')).filter(Boolean).join(', ')}}\n           ${c.example}`);
  });
  console.log(`##KINDS## ${JSON.stringify({ tokens: g.tokens, any: g.sides.map((s) => s.any), lost: g.sides.map((s) => s.lost), twoLooks: g.sides.map((s) => s.twoLooks), region: g.sides.map((s) => s.region) })}`);
}
