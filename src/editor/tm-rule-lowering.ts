// TextMate patterns DERIVED from a grammar's rules: the attributes of a markup grammar's own tags
// (generateMarkupTm's `#attribute`) and the injection grammars built
// from them (Grammar.manifest.injections). A part a grammar contributes into a FOREIGN TextMate
// grammar (an attribute form, a text token) is stated once, as tokens and rules the parser reads; this
// module lowers those rules to TextMate patterns, the one implementation of "attribute rule ->
// patterns" for both. It knows the rule model, the root element region's delimiters and the declared
// scopes / embeds; it knows no language.
//
// How a contributed part is lowered:
// - ATTRIBUTE (a rule referenced in an element's tag, or an arm of one). Each arm splits into a
//   HEAD (its first item and every item joined to it by `adjacent`: the parts that touch) and a TAIL
//   (the rest: items the parser lets trivia, line breaks included, separate). The head becomes the
//   `begin` of a region, after the attribute-start condition (white space, a line's start, the tag open, a host's
//   attribute delimiters, or the close delimiter of a token that can end an attribute: `a="1"b`) and
//   before a boundary lookahead (the next character can only start the tail or end the attribute).
//   The tail is ONE item (a region keeps no order between several); the region ends before the first
//   non-blank character the item cannot start with (so a tail on a later line stays in it) and right
//   after the item has matched, unless it repeats. Inside, the item on one line; its last part, an
//   `open … close` token (embedded, or a quoted value), over several lines; and at each boundary
//   between its parts a line break: a region from the parts before it over the rest, which is lowered
//   again as a tail item. An arm with an empty tail is one `match`.
// - TEXT token (a token of the root region's `textTokens`): a token `open body close` with an embed
//   is a region over its content (it may span lines); another is a `match`.
// - Inside: seq → concatenation; alt → (?:a|b); opt → (?:x)?; many / + → ONE capture of the
//   repetition whose `patterns` re-match one repetition (a capture in a repetition keeps only its last
//   match); a token → its pattern, captured with its scope; a literal → escaped, captured when it has
//   a scope; a rule reference → inlined, that rule becoming the enclosing rule. A scope is the
//   `contextualScopes` entry for the IMMEDIATE enclosing rule, else the token's scope / the literal's
//   `scopes` scope, else the markup role of the part (below). An embedded token (Grammar.embeds) is
//   split into its delimiters and its content, the content tokenized by the embed's include (or its
//   `valuePatterns`).
// - Roles of an undeclared part, in the markup's attribute convention, each ending with the language
//   suffix the CALLER gives (the markup grammar's attribute language for its own tags; the grammar's
//   own scope language for an injection): a part of an attribute's head is the attribute's NAME
//   (`entity.other.attribute-name`); the region's attribute assign (`elements.tagTokens` `after`) is
//   `punctuation.separator.key-value`; a quoted token's delimiters are string punctuation and, when
//   its content is not embedded, the whole is `string.quoted.<double|single>`.
// - Refused by name (never a silently wrong pattern): recursion, a part in no attribute / text
//   position, zero-width markers other than `adjacent`, `sep` and operator markers, a head with a
//   non-adjacent boundary, an arm starting with `adjacent`, a tail whose first characters include a
//   non-ASCII one, a tail of more than one item, a tail item whose last character may be white space
//   or nothing, an embedded `open … close` token before another part of a tail item, a `when` embed
//   whose sibling is no direct item of any arm.
import type { AttributeEmbed, ContentEmbed, Grammar, InjectClause, Injection, RuleExpr, TokenDecl, TokenPattern, ValuePattern } from '../grammar/types.ts';
import { attributeEmbeds, contentEmbeds, rawTextEmbed } from '../grammar/embeds.ts';

import { tokenPatternFirstCharSet, tokenPatternToRegex } from '../grammar/token-pattern.ts';
import { escapeRegex } from '../grammar/grammar-utils.ts';
import { attributeAssignOf, markupOf } from '../grammar/markup-view.ts';
import { quoteScope } from './highlight-roles.ts';
import { contributorsNote } from './tm-header.ts';

// What an embed tells the lowering: the language, what tokenizes the content, the scope over it.
type EmbedOf = ContentEmbed | AttributeEmbed;

// `role` / `patternsRole`: what a rule, or the pattern list an object holds, IS, said by the producer that builds it (the
// words of its repository key when gen-textmate's sharing pass puts it in the repository; never part of the grammar
// written out: the pass removes both).
interface TmCapture { name?: string; patterns?: TmRule[]; patternsRole?: string }
interface TmRule {
  name?: string; contentName?: string; match?: string; begin?: string; end?: string; while?: string; include?: string;
  captures?: Record<string, TmCapture>; beginCaptures?: Record<string, TmCapture>; endCaptures?: Record<string, TmCapture>;
  patterns?: TmRule[]; role?: string; patternsRole?: string;
}
export interface InjectionGrammar {
  information_for_contributors: string[];
  $schema: string;
  scopeName: string;
  injectionSelector: string;
  patterns: { include: string }[];
}

type Lowered = { re: string; caps: TmCapture[] };
// The context of an item: the rules enclosing it (outermost first; the last is the immediate one).
// `head`: the item is part of an attribute's head (an undeclared part of it is the attribute's name).
interface Ctx { path: string[]; who: string; head?: boolean }

const fail = (who: string, msg: string): never => { throw new Error(`tm: ${who}: ${msg}`); };
const cc = (s: string) => s.replace(/[\[\]\\^-]/g, '\\$&');
const captureObject = (caps: TmCapture[]) => Object.fromEntries(caps.map((c, i) => [String(i + 1), c]));
const ZERO_WIDTH_REFUSED = new Set(['not', 'sameLine', 'noCommentBefore', 'noMultilineFlowBefore', 'notLeftLeaf', 'assignTarget']);

class Lowering {
  private readonly g: Grammar;
  private readonly suffix: string;
  private readonly assign: string | undefined;                     // the region's attribute assign (`tagTokens` `after`)
  private readonly specText = new Map<RuleExpr, TokenPattern>();   // a `when` sibling item → its text
  // The host's attribute delimiters while an injected attribute is lowered (pug's `(` `,` `)`): they end every piece of
  // the attribute, not only the attribute (`div(@click)`: `)` is no part of the name `click`).
  private hostOut: string[] = [];
  private spec: AttributeEmbed | undefined;                         // the attribute-value embed being contributed
  readonly embedScopes = new Set<string>();                         // scopes of the embeds lowered (the selector guard)
  private readonly valuePatterns: TmRule[] | undefined;             // drawn inside a plain quoted value (the markup's entities)

  // `suffix`: the language suffix of the derived (role) scopes, decided by the caller.
  constructor(g: Grammar, suffix: string, valuePatterns?: TmRule[]) {
    this.g = g;
    this.suffix = suffix;
    this.valuePatterns = valuePatterns;
    this.assign = g.elements ? attributeAssignOf(g.elements) : undefined;
  }

  token(name: string): TokenDecl | undefined { return this.g.tokens.find(t => t.name === name); }
  rule(name: string) { return this.g.rules.find(r => r.name === name); }

  private literalScope(value: string, ctx: Ctx): string | undefined {
    const rule = ctx.path[ctx.path.length - 1];
    const c = (this.g.contextualScopes ?? []).find(e => 'literal' in e && e.literal === value && e.within.includes(rule));
    const declared = c?.scope ?? this.g.scopeOverrides.get(value)?.[0];
    return declared !== undefined ? this.scoped(declared)
      : value === this.assign ? this.scoped('punctuation.separator.key-value') : this.nameRole(ctx);
  }
  // An undeclared part of an attribute's head names the attribute.
  private nameRole(ctx: Ctx): string | undefined { return ctx.head ? this.scoped('entity.other.attribute-name') : undefined; }
  // Every scope the lowering writes, declared (a token's, a literal's, a contextual one) or a role's, ends with the
  // language suffix (`suffixed`): a grammar declares a scope without it, or writes it complete.
  private scoped(scope: string): string { return suffixed(scope, this.suffix, this.g); }
  private tokenScope(t: TokenDecl, ctx: Ctx): string | undefined {
    const rule = ctx.path[ctx.path.length - 1];
    const c = (this.g.contextualScopes ?? []).find(e => 'token' in e && e.token === t.name && e.within.includes(rule));
    const declared = c?.scope ?? t.scope;
    return declared !== undefined ? this.scoped(declared) : this.nameRole(ctx);
  }
  // An undeclared quoted token outside a head (an attribute's plain value): per alternative, the
  // string over the whole and its quotes as string punctuation. Null for a token of another shape.
  private quoted(t: TokenDecl, capture: boolean): Lowered | null {
    const parts = Lowering.delimited(t.pattern);
    if (!parts || !parts.every(p => p.open === p.close && quoteScope(p.open))) return null;
    const res: string[] = [], caps: TmCapture[] = [];
    for (const p of parts) {
      const [o, b, c] = [escapeRegex(p.open), tokenPatternToRegex(p.body), escapeRegex(p.close)];
      if (!capture) { res.push(`${o}${b}${c}`); continue; }
      // The value patterns go on the body's own group, which carries the string scope again: vscode-textmate re-tokenizes
      // a capture with patterns whole (the quotes inside it would be lost) and under the rule's scopes, not the
      // enclosing capture's.
      if (this.valuePatterns) {
        res.push(`((${o})(${b})(${c}))`);
        caps.push({ name: this.scoped(quoteScope(p.open)!) }, this.delimScope(t, p.open, 'begin'), { name: this.scoped(quoteScope(p.open)!), patterns: this.valuePatterns }, this.delimScope(t, p.close, 'end'));
        continue;
      }
      res.push(`((${o})${b}(${c}))`);
      caps.push({ name: this.scoped(quoteScope(p.open)!) }, this.delimScope(t, p.open, 'begin'), this.delimScope(t, p.close, 'end'));
    }
    return { re: `(?:${res.join('|')})`, caps };
  }
  // The embed of a token at this path: the attribute-value embed whose arms are being contributed,
  // else the content embed with the innermost `within` on the path.
  embedOf(token: string, path: string[]): EmbedOf | undefined {
    if (this.spec?.token === token) return this.spec;
    let best: EmbedOf | undefined, depth = -2;
    for (const e of contentEmbeds(this.g)) {
      if (e.token !== token) continue;
      const d = e.within === undefined ? -1 : path.lastIndexOf(e.within);
      if (e.within !== undefined && d < 0) continue;
      if (d > depth) { best = e; depth = d; }
    }
    if (best && 'head' in best && best.head) throw new Error(`embeds: the content embed of token '${token}' has a \`head\`, which is drawn only on a markup grammar's top-level comment`);
    return best;
  }

  // A token `open body close` (per alternative): the open / close literals and the body pattern.
  static delimited(p: TokenPattern): { open: string; body: TokenPattern; close: string }[] | null {
    const branches = typeof p !== 'string' && p.type === 'alt' ? p.items : [p];
    const out: { open: string; body: TokenPattern; close: string }[] = [];
    for (const b of branches) {
      if (typeof b === 'string' || b.type !== 'seq' || b.items.length < 3) return null;
      const open = b.items[0], close = b.items[b.items.length - 1];
      if (typeof open !== 'string' || typeof close !== 'string') return null;
      const mid = b.items.slice(1, -1);
      out.push({ open, body: mid.length === 1 ? mid[0] : { type: 'seq', items: mid }, close });
    }
    return out;
  }
  private delimScope(t: TokenDecl, text: string, side: 'begin' | 'end'): TmCapture {
    const s = this.g.scopeOverrides.get(text)?.[0] ?? (t.string ? `punctuation.definition.string.${side}` : undefined);
    return s ? { name: this.scoped(s) } : {};
  }
  // What tokenizes an embed's content: its `valuePatterns` (an attribute embed's adapter onto a
  // foreign grammar's repository keys), else its include. `close`: the value's close delimiter where the content is
  // drawn (absent for an undelimited value), which ends a region that `endsWithValue`.
  static contentPatterns(e: EmbedOf, close?: string): TmRule[] {
    return 'valuePatterns' in e && e.valuePatterns ? e.valuePatterns.map(p => valueRule(p, close)) : [{ include: e.include ?? e.language }];
  }
  // The scope over an embed's content: a content embed's `scope`, else its language (an attribute embed's `scope` is over
  // the whole attribute: attributeArm's).
  static contentScope(e: EmbedOf): string { return 'when' in e && e.when ? e.language : e.scope ?? e.language; }
  // An embed in a rule's role: the attribute it is the value of when that is one name (`style`), else what reads it.
  static embedWord(e: EmbedOf): string { return 'when' in e && e.when && typeof e.when.text === 'string' ? e.when.text : e.include ?? e.language; }
  // The host's attribute delimiters in a role: the same rule lowered for a host whose attribute list has delimiters.
  private get hosted(): string { return this.hostOut.length ? ' in a list' : ''; }
  // The role of an embed's pattern list: it names the close delimiter where the list depends on it (a region that
  // `endsWithValue`).
  static listRole(e: EmbedOf, close?: string): string {
    const same = close === undefined || JSON.stringify(Lowering.contentPatterns(e, close)) === JSON.stringify(Lowering.contentPatterns(e, undefined));
    return `${Lowering.embedWord(e)} value patterns${same ? '' : ` ${quoteWord(close!)}`}`;
  }
  contentCapture(e: EmbedOf, close?: string): TmCapture {
    const scope = Lowering.contentScope(e);
    this.embedScopes.add(scope);
    return { name: scope, patterns: Lowering.contentPatterns(e, close), patternsRole: Lowering.listRole(e, close) };
  }
  // The scopes over an attribute embed's value, its quotes and its embedded content: its declared `valueScope`, then
  // the quoted-string scope of an unembedded value when it keeps its string frame (`AttributeEmbed.string: true`; `open`: the
  // value's open quote, absent for an undelimited value). A `valueScope` that is the content's own scope (its language)
  // is that scope as written, a language's scope taking no suffix: the quotes are in it too.
  private frame(e: EmbedOf, open?: string): string | undefined {
    if (!('when' in e && e.when)) return undefined;
    const string = e.string === true && open !== undefined ? quoteScope(open) : undefined;
    const names = [e.valueScope, string].filter((x): x is string => x !== undefined)
      .map(x => x === Lowering.contentScope(e) ? x : this.scoped(x));
    return names.length ? names.join(' ') : undefined;
  }
  // An embed's delimiter: with `string: 'quotes'` the string scope is over it, and over it alone.
  private embedDelim(t: TokenDecl, e: EmbedOf, text: string, side: 'begin' | 'end'): TmCapture {
    const scope = this.delimScope(t, text, side), string = 'when' in e && e.when && e.string === 'quotes' ? quoteScope(text) : undefined;
    return string ? { name: [this.scoped(string), scope.name].filter(Boolean).join(' ') } : scope;
  }
  // The scopes of an embed's content inside its value's frame: the frame, then the content's own scope unless the frame
  // already states it (a `valueScope` that is the content's scope: the content is in it once).
  static inFrame(frame: string | undefined, scope: string): string {
    return frame === undefined ? scope : frame.split(' ').includes(scope) ? frame : `${frame} ${scope}`;
  }
  // A token's regex in an attribute: an undelimited token stops at the host's attribute delimiters (an `open … close`
  // token keeps its body: `(` `)` inside a quoted value are the value's).
  private tokenRe(t: TokenDecl): string {
    return tokenPatternToRegex(this.hostOut.length && !Lowering.delimited(t.pattern) ? withoutChars(t.pattern, this.hostOut) : t.pattern);
  }
  private embedded(t: TokenDecl, e: EmbedOf, capture: boolean): Lowered {
    const parts = Lowering.delimited(t.pattern);
    if (!parts) {
      const re = this.tokenRe(t);
      if (!capture) return { re: `(?:${re})`, caps: [] };
      const frame = this.frame(e), content = this.contentCapture(e);
      return { re: `(${re})`, caps: [{ ...content, name: Lowering.inFrame(frame, content.name!) }] };
    }
    const res: string[] = [], caps: TmCapture[] = [];
    for (const p of parts) {
      const [o, b, c] = [escapeRegex(p.open), tokenPatternToRegex(p.body), escapeRegex(p.close)];
      if (!capture) { res.push(`${o}${b}${c}`); continue; }
      const frame = this.frame(e, p.open);
      res.push(frame ? `((${o})(${b})(${c}))` : `(${o})(${b})(${c})`);
      // the content's capture names the frame again: vscode-textmate re-tokenizes a capture with patterns under the rule's
      // scopes, not the enclosing capture's
      const content = this.contentCapture(e, p.close);
      caps.push(...(frame ? [{ name: frame }] : []), this.embedDelim(t, e, p.open, 'begin'), { ...content, name: Lowering.inFrame(frame, content.name!) }, this.embedDelim(t, e, p.close, 'end'));
    }
    return { re: `(?:${res.join('|')})`, caps };
  }
  // The multi-line form of a delimited token whose content may span lines (an embedded token, or an
  // undeclared quoted value): per alternative, a region from its open delimiter (after `lead`) to its
  // close delimiter. A quoted value's string scope is over its delimiters too, as in its one-line form.
  // An embedded content is drawn by the embed's patterns, and on a line that holds the close by those patterns CONFINED to
  // the text before it (a capture: what they open there cannot read past it), so a region the embedded grammar opens
  // there (CSS's property value, a TS string) cannot take the close as its content. TextMate consults that pattern only
  // when no embedded region is open: a region opened on an EARLIER line keeps its state and its end, and a close it does
  // not end is still read as its content; no pattern of the value can end a foreign region. Only a
  // `while` region around the content can, and it gives the close's line a fresh state. Which of the two loses less is a
  // fact about the embedded grammar, the embed's `forceClose`, as for a raw body: VS Code's JavaScript leaves regions open
  // at the `"` of finished handlers (`onclick="if (a) {\n go();\n}"`), which then took the rest of the page.
  // Adjacent alternatives whose regions differ only by the delimiter (`"…"` and `'…'` under one scope) are one region:
  // its begin matches either open delimiter, its end is the backreference to the one it matched. An embedded value's
  // regions name their close in the confined pattern (a pattern inside a region cannot refer to the begin's match), so
  // they are one region per delimiter.
  multiLine(t: TokenDecl, e: EmbedOf | undefined, lead: Lowered): TmRule[] {
    const parts = Lowering.delimited(t.pattern);
    if (!parts && e?.forceClose) throw new Error(`embeds: the entry for token '${t.name}' has \`forceClose\`, and the token is not written open, body, close: it has no closing line`);
    if (!parts) return [];
    // the region of alternative `p` with its delimiters written `open` / `close`; `at`: the begin group of the open one
    const region = (p: { open: string; body: TokenPattern; close: string }, open: string, close: string): { rule: TmRule; at: number } => {
      const frame = e && this.frame(e, p.open);
      const what = e && `${Lowering.embedWord(e)} value ${quoteScope(p.open)?.split('.').pop() ?? p.open}`;
      const lines = e && Lowering.contentPatterns(e, p.close);
      const content = e && [{ role: `${what} closing line`, match: `(${tokenPatternToRegex(p.body)})(?=${escapeRegex(p.close)})`, captures: { '1': { patterns: Lowering.contentPatterns(e, p.close), patternsRole: Lowering.listRole(e, p.close) } } },
        ...e.forceClose ? [{ role: `${what} lines before the closing one`, begin: '\\G', while: `(?:^|\\G)(?!${tokenPatternToRegex(p.body)}${escapeRegex(p.close)})`, patterns: lines!, patternsRole: Lowering.listRole(e, p.close) }] : lines!];
      // the region after the item's other parts on its line, or (`continued`) the item's last part alone on a later line
      const roles = e && { role: `${what} lines${lead.re === '\\s*' ? ' continued' : ''}`, patternsRole: `${what} lines content` };
      if (e && frame) return { at: lead.caps.length + 2, rule: {
        ...roles,
        begin: `${lead.re}((${open}))`, beginCaptures: captureObject([...lead.caps, { name: frame }, this.embedDelim(t, e, p.open, 'begin')]),
        end: `((${close}))`, endCaptures: captureObject([{ name: frame }, this.embedDelim(t, e, p.close, 'end')]),
        contentName: Lowering.inFrame(frame, Lowering.contentScope(e)), patterns: content,
      } };
      if (e) return { at: lead.caps.length + 1, rule: {
        ...roles,
        begin: `${lead.re}(${open})`, beginCaptures: captureObject([...lead.caps, this.embedDelim(t, e, p.open, 'begin')]),
        end: `(${close})`, endCaptures: { '1': this.embedDelim(t, e, p.close, 'end') },
        contentName: Lowering.contentScope(e), patterns: content,
      } };
      const string = { name: this.scoped(quoteScope(p.open)!) };
      return { at: lead.caps.length + 2, rule: {
        begin: `${lead.re}((${open}))`, beginCaptures: captureObject([...lead.caps, string, this.delimScope(t, p.open, 'begin')]),
        end: `((${close}))`, endCaptures: captureObject([string, this.delimScope(t, p.close, 'end')]),
        contentName: string.name, ...(this.valuePatterns ? { patterns: this.valuePatterns } : {}),
      } };
    };
    const shape = (p: { open: string; body: TokenPattern; close: string }) => p.open === p.close ? JSON.stringify(region(p, '', '').rule) : undefined;
    const runs: (typeof parts)[] = [];
    for (const p of parts) {
      const prev = runs[runs.length - 1];
      if (prev && shape(p) !== undefined && shape(p) === shape(prev[0])) prev.push(p); else runs.push([p]);
    }
    return runs.map(([p, ...more]) => more.length
      ? region(p, [p, ...more].map(x => escapeRegex(x.open)).join('|'), `\\${region(p, '', '').at}`).rule
      : region(p, escapeRegex(p.open), escapeRegex(p.close)).rule);
  }

  // An alt's items in the order the lowered alternation must try them. The parser reads TOKENS, and which token the text
  // is was decided by the lexer: the first token in declaration order that matches. A TextMate alternation takes its
  // first alternative that matches, so the token alternatives go in declaration order (`alt(Part, DirName)` with DirName
  // declared first is tried DirName first: `v-a$b` is one DirName, as the lexer reads it, not Part `v-a`); they take the
  // places the token items hold, every other item (a literal, a rule, a sequence) keeps its own.
  private lexerOrder(items: RuleExpr[]): RuleExpr[] {
    const rank = (i: RuleExpr) => i.type === 'ref' && !this.rule(i.name) ? this.g.tokens.findIndex(t => t.name === i.name) : -1;
    const tokens = items.filter(i => rank(i) >= 0).sort((a, b) => rank(a) - rank(b));
    return items.map(i => rank(i) >= 0 ? tokens.shift()! : i);
  }

  // Whether a lowered item is one capture group and nothing else: `(…)` whose open parenthesis closes at the end.
  static oneGroup(l: Lowered): boolean {
    if (l.caps.length !== 1 || !l.re.startsWith('(') || l.re.startsWith('(?')) return false;
    let depth = 0, inClass = false;
    for (let i = 0; i < l.re.length; i++) {
      const c = l.re[i];
      if (c === '\\') { i++; continue; }
      if (inClass) { if (c === ']') inClass = false; continue; }
      if (c === '[') { inClass = true; if (l.re[i + 1] === '^') i++; if (l.re[i + 1] === ']') i++; continue; }
      if (c === '(') depth++;
      else if (c === ')' && --depth === 0) return i === l.re.length - 1;
    }
    return false;
  }

  // Whether an item begins with `adjacent` (it touches what precedes it).
  static glued(x: RuleExpr): boolean {
    switch (x.type) {
      case 'adjacent': return true;
      case 'seq': return x.items.length > 0 && Lowering.glued(x.items[0]);
      case 'quantifier': case 'group': return Lowering.glued(x.body);
      default: return false;
    }
  }

  // Lower an item. `spaced`: a boundary without `adjacent` is optional white space on one line
  // (a tail item); otherwise (a head) such a boundary is refused.
  lower(x: RuleExpr, ctx: Ctx, capture: boolean, spaced: boolean): Lowered {
    switch (x.type) {
      case 'seq': return this.lowerSeq(x.items, ctx, capture, spaced);
      case 'alt': {
        // Adjacent alternatives that are each one capture drawn alike are one capture over their alternation, in the same
        // order: `(v-if|v-else)` matches what `(?:(v-if)|(v-else))` matches and draws it the same.
        const ls: Lowered[] = [];
        for (const l of this.lexerOrder(x.items).map(i => this.lower(i, ctx, capture, spaced))) {
          const prev = ls[ls.length - 1];
          if (prev && Lowering.oneGroup(prev) && Lowering.oneGroup(l) && JSON.stringify(prev.caps[0]) === JSON.stringify(l.caps[0]))
            ls[ls.length - 1] = { re: `(${prev.re.slice(1, -1)}|${l.re.slice(1, -1)})`, caps: prev.caps };
          else ls.push(l);
        }
        return { re: `(?:${ls.map(l => l.re).join('|')})`, caps: ls.flatMap(l => l.caps) };
      }
      case 'group': return this.lower(x.body, ctx, capture, spaced);
      case 'quantifier': {
        if (!spaced && !Lowering.glued(x.body) && x.kind !== '?') fail(ctx.who, `a repetition in an attribute's head (rule ${ctx.path[ctx.path.length - 1]}) must begin with \`adjacent\`: its parts touch`);
        if (x.kind === '?') { const l = this.lower(x.body, ctx, capture, spaced); return { re: `(?:${l.re})?`, caps: l.caps }; }
        const lead = spaced && !Lowering.glued(x.body) ? '\\s*' : '';
        const flat = this.lower(x.body, ctx, false, spaced);
        const re = `(?:${lead}${flat.re})${x.kind}`;
        if (!capture) return { re, caps: [] };
        const one = this.lower(x.body, ctx, true, spaced);
        return { re: `(${re})`, caps: [{ patterns: [{ match: `${lead}${one.re}`, captures: captureObject(one.caps), role: `${ctx.path[ctx.path.length - 1]} repeated part${this.hosted}` }] }] };
      }
      case 'literal': {
        const s = this.literalScope(x.value, ctx);
        return capture && s ? { re: `(${escapeRegex(x.value)})`, caps: [{ name: s }] } : { re: escapeRegex(x.value), caps: [] };
      }
      case 'ref': {
        const r = this.rule(x.name);
        if (r) {
          if (r.scope !== undefined) fail(ctx.who, `rule ${r.name} declares a scope: it is drawn over an attribute (a rule that is an attribute or one of its arms), not inside one`);
          const at = ctx.path.indexOf(r.name);
          if (at >= 0) fail(ctx.who, `rule ${r.name} is recursive (${[...ctx.path.slice(at), r.name].join(' → ')}): a TextMate pattern is one regex per line; write it as a token, or put the recursion behind a region`);
          return this.lower(r.body, { ...ctx, path: [...ctx.path, r.name] }, capture, spaced);
        }
        const t = this.token(x.name) ?? fail(ctx.who, `'${x.name}' is neither a rule nor a token`);
        const text = this.specText.get(x);
        if (text !== undefined) {
          const s = this.tokenScope(t, ctx), re = tokenPatternToRegex(text);
          return capture && s ? { re: `(${re})`, caps: [{ name: s }] } : { re: `(?:${re})`, caps: [] };
        }
        const e = this.embedOf(t.name, ctx.path);
        if (e) return this.embedded(t, e, capture);
        const s = this.tokenScope(t, ctx), re = this.tokenRe(t);
        const q = s === undefined ? this.quoted(t, capture) : null;
        if (q) return q;
        return capture && s ? { re: `(${re})`, caps: [{ name: s }] } : { re: `(?:${re})`, caps: [] };
      }
      case 'adjacent': return { re: '', caps: [] };
      default:
        return fail(ctx.who, `${ZERO_WIDTH_REFUSED.has(x.type) ? 'the zero-width marker' : 'the rule element'} \`${x.type}\` (rule ${ctx.path[ctx.path.length - 1]}) has no TextMate pattern`);
    }
  }
  private lowerSeq(items: RuleExpr[], ctx: Ctx, capture: boolean, spaced: boolean): Lowered {
    let re = '';
    const caps: TmCapture[] = [];
    let glue = true;   // the first item joins whatever precedes the sequence; its container decided that
    for (const item of items) {
      if (item.type === 'adjacent') { glue = true; continue; }
      if (!glue && !Lowering.glued(item)) {
        if (!spaced) fail(ctx.who, `rule ${ctx.path[ctx.path.length - 1]}: parts of an attribute's head that do not touch (no \`adjacent\` between them) cannot be one begin`);
        if (item.type !== 'quantifier' || item.kind === '?') re += '\\s*';
      }
      const l = this.lower(item, ctx, capture, spaced);
      re += l.re; caps.push(...l.caps);
      glue = false;
    }
    return { re, caps };
  }

  // FIRST characters of an item, as a set of single characters (null: nullable item contributes nothing).
  first(x: RuleExpr, ctx: Ctx, out: Set<string>, seen: string[] = []): boolean /* nullable */ {
    switch (x.type) {
      case 'seq': { for (const i of x.items) if (!this.first(i, ctx, out, seen)) return false; return true; }
      case 'alt': { let n = false; for (const i of x.items) n = this.first(i, ctx, out, seen) || n; return n; }
      case 'group': return this.first(x.body, ctx, out, seen);
      case 'quantifier': { const n = this.first(x.body, ctx, out, seen); return x.kind === '+' ? n : true; }
      case 'literal': out.add(x.value[0]); return x.value.length === 0;
      case 'adjacent': return true;
      case 'ref': {
        const r = this.rule(x.name);
        if (r) { if (seen.includes(r.name)) return false; return this.first(r.body, ctx, out, [...seen, r.name]); }
        const t = this.token(x.name)!;
        const fs = tokenPatternFirstCharSet(t);
        if (!fs || fs.nonAscii) fail(ctx.who, `token ${t.name} can begin an attribute's tail with ${fs ? 'a non-ASCII character' : 'nothing'}: the attribute's end (the first character no tail item can start with) is not a character class`);
        for (const c of fs!.ascii) out.add(String.fromCharCode(c));
        return false;
      }
      default: return true;
    }
  }

  // LAST characters of an item, as single-character regex atoms (the lookbehind that ends an
  // attribute's region right after its one tail item). Returns whether the item is nullable.
  // `fromStart`: the FIRST characters instead (atoms, unlike `first`, also beyond ASCII).
  last(x: RuleExpr, ctx: Ctx, out: Set<string>, seen: string[] = [], fromStart = false): boolean {
    switch (x.type) {
      case 'seq': {
        const items = fromStart ? x.items : [...x.items].reverse();
        for (const i of items) if (!this.last(i, ctx, out, seen, fromStart)) return false;
        return true;
      }
      case 'alt': { let n = false; for (const i of x.items) n = this.last(i, ctx, out, seen, fromStart) || n; return n; }
      case 'group': return this.last(x.body, ctx, out, seen, fromStart);
      case 'quantifier': { const n = this.last(x.body, ctx, out, seen, fromStart); return x.kind === '+' ? n : true; }
      case 'literal': if (x.value) out.add(escapeRegex(fromStart ? x.value[0] : x.value[x.value.length - 1])); return x.value.length === 0;
      case 'adjacent': return true;
      case 'ref': {
        const r = this.rule(x.name);
        if (r) return seen.includes(r.name) ? false : this.last(r.body, ctx, out, [...seen, r.name], fromStart);
        const t = this.token(x.name)!;
        if (!Lowering.tokenLast(t.pattern, out, fromStart)) return false;
        return fail(ctx.who, `token ${t.name} can be empty at the end of an attribute's tail: the region's end after it is not a character`);
      }
      default: return true;
    }
  }
  // The last character of a token pattern (single-character atoms); false when the pattern cannot be
  // empty, true when it can. A shape without one character class at its end is refused by the caller.
  static tokenLast(p: TokenPattern, out: Set<string>, fromStart = false): boolean {
    if (typeof p === 'string') { if (p) out.add(escapeRegex(fromStart ? p[0] : p[p.length - 1])); return p.length === 0; }
    switch (p.type) {
      case 'charClass': out.add(tokenPatternToRegex(p)); return false;
      case 'seq': {
        const items = fromStart ? p.items : [...p.items].reverse();
        for (const i of items) if (!Lowering.tokenLast(i, out, fromStart)) return false;
        return true;
      }
      case 'alt': { let n = false; for (const i of p.items) n = Lowering.tokenLast(i, out, fromStart) || n; return n; }
      case 'repeat': return Lowering.tokenLast(p.body, out, fromStart) || p.min === 0;
      case 'lookahead': case 'lookbehind': case 'anchor': return true;
      default: out.add('.'); return false;   // anyChar: refused below (it matches white space)
    }
  }
  // The end of a region right after its tail `item` has matched (`(?!\G)`: not right after the head
  // on the begin line, where the last character is the head's). Refused when the item's last
  // character may be white space or nothing (the end would fire inside the attribute's trivia).
  private afterItem(item: RuleExpr, ctx: Ctx): string {
    while (item.type === 'group' || (item.type === 'quantifier' && item.kind === '?')) item = item.body;   // absent: the other end
    const atoms = new Set<string>();
    if (this.last(item, ctx, atoms) || atoms.size === 0) fail(ctx.who, `rule ${ctx.path[ctx.path.length - 1]}: an attribute's tail item that can be empty has no last character to end the region after`);
    for (const a of atoms) if ([' ', '\t'].some(w => new RegExp(a).test(w))) fail(ctx.who, `rule ${ctx.path[ctx.path.length - 1]}: an attribute's tail item can end with white space (${a}), so the region's end after it is not a character`);
    return `(?!\\G)(?<=${[...atoms].join('|')})`;
  }
  // An item that repeats (`many` / `+`), after unwrapping groups and options.
  private static repeats(x: RuleExpr): boolean {
    while (x.type === 'group' || (x.type === 'quantifier' && x.kind === '?')) x = x.body;
    return x.type === 'quantifier';
  }

  // ── attribute position ──
  // The rules an element's tag holds as attributes: references between the region's `tagOpen` and
  // `tagClose` literals of an arm, and (transitively) the rules that are a whole arm of one.
  // `direct`: only the rules a tag references, in the order met.
  // An arm that is `elements.inert.attributeRule` is not followed: a parser's definition writes that rule as an
  // alternative of its attribute rule (markup-view.ts inertPlanOf), and outside an inert element no tag holds it (its
  // name token is lexed only there). It is drawn by inertAttributes, inside one.
  attributeRules(direct = false): Set<string> {
    const el = this.g.elements;
    const out = new Set<string>();
    if (!el) return out;
    const scanArm = (items: RuleExpr[]) => {
      let inTag = false;
      for (const i of items) {
        if (i.type === 'literal' && i.value === el.tagOpen) { inTag = true; continue; }
        if (i.type === 'literal' && i.value === el.tagClose) { inTag = false; continue; }
        if (!inTag) continue;
        const ref = i.type === 'quantifier' ? i.body : i;
        if (ref.type === 'ref' && this.rule(ref.name)) out.add(ref.name);
      }
    };
    const walk = (x: RuleExpr) => {
      if (x.type === 'seq') { scanArm(x.items); x.items.forEach(walk); }
      else if (x.type === 'alt') x.items.forEach(walk);
      else if (x.type === 'group' || x.type === 'quantifier') walk(x.body);
    };
    for (const r of this.g.rules) walk(r.body);
    if (direct) return out;
    const arms = (x: RuleExpr): RuleExpr[] => x.type === 'alt' ? x.items : [x];
    for (let grew = true; grew;) {
      grew = false;
      for (const name of [...out]) for (const a of arms(this.rule(name)!.body)) {
        if (a.type === 'ref' && this.rule(a.name) && !out.has(a.name) && a.name !== el.inert?.attributeRule) { out.add(a.name); grew = true; }
      }
    }
    return out;
  }

  // Where an attribute may start besides white space: right after the close delimiter of a token that
  // can end an attribute (a quoted value): the lexer starts the next token there, and the rules let
  // attributes touch (`a="1"b="2"` is two attributes).
  private closes?: string[];
  attributeCloses(): string[] {
    if (this.closes) return this.closes;
    const toks = new Set<string>();
    const lastTokens = (x: RuleExpr, seen: string[]): boolean /* nullable */ => {
      switch (x.type) {
        case 'seq': { for (const i of [...x.items].reverse()) if (!lastTokens(i, seen)) return false; return true; }
        case 'alt': { let n = false; for (const i of x.items) n = lastTokens(i, seen) || n; return n; }
        case 'group': return lastTokens(x.body, seen);
        case 'quantifier': { const n = lastTokens(x.body, seen); return x.kind === '+' ? n : true; }
        case 'literal': return x.value.length === 0;
        case 'ref': {
          const r = this.rule(x.name);
          if (r) return seen.includes(r.name) ? false : lastTokens(r.body, [...seen, r.name]);
          toks.add(x.name); return false;
        }
        default: return true;
      }
    };
    for (const r of this.attributeRules()) lastTokens(this.rule(r)!.body, [r]);
    const out = new Set<string>();
    for (const name of toks) for (const p of Lowering.delimited(this.token(name)!.pattern) ?? []) out.add(p.close);
    return (this.closes = [...out]);
  }

  // One attribute arm → one TextMate rule.
  attributeArm(arm: RuleExpr, rule: string, host: string[], who: string, scopes: string[] = []): TmRule {
    const outer = this.hostOut;
    this.hostOut = host;
    try { return this.attributeArmIn(arm, rule, host, who, scopes); } finally { this.hostOut = outer; }
  }
  private attributeArmIn(arm: RuleExpr, rule: string, host: string[], who: string, scopes: string[]): TmRule {
    const name = scopes.length ? { name: scopes.map(x => this.scoped(x)).join(' ') } : {};
    const el = this.g.elements!;
    const ctx: Ctx = { path: [rule], who };
    const items = arm.type === 'seq' ? arm.items : [arm];
    if (items.length === 0 || items[0].type === 'adjacent') fail(who, `an arm of rule ${rule} starts with \`adjacent\`: an attribute starts after white space or the tag's name`);
    let split = 1;
    while (split < items.length && (items[split - 1].type === 'adjacent' || Lowering.glued(items[split]))) split++;
    const head = this.lowerSeq(items.slice(0, split), { ...ctx, head: true }, true, false);
    const tail = items.slice(split);
    const delims = host.map(cc).join('');
    // (a lookbehind sees only its own line, and the line break before a line's first character is white space: `^`)
    const before = `(?:^|(?<=[\\s${[...new Set([el.tagOpen, ...host, ...this.attributeCloses()])].map(cc).join('')}]))`;
    const firsts = new Set<string>();
    for (const t of tail) this.first(t, ctx, firsts);
    const F = [...firsts].map(cc).join('');
    const boundary = `(?=[${F}\\s${cc(el.closeMarker)}${cc(el.tagClose)}${delims}]|$)`;
    if (tail.length === 0) return { match: `${before}${head.re}${boundary}`, ...name, captures: captureObject(head.caps) };
    // The tail's items keep no order inside one region (its end is the union of their FIRST sets), so
    // a tail is ONE item; the region ends at a character no tail item starts with, and right after the
    // item has matched unless it repeats (`a="x" ="y"`: the second `=` is not this attribute's).
    for (const t of tail) this.lower(t, ctx, false, true);   // a part with no pattern is refused by name first
    if (tail.length > 1) fail(who, `rule ${rule}: an attribute arm whose tail (the items after the head, trivia between them) has ${tail.length} items: one region cannot keep their order; group them into one item`);
    const after = Lowering.repeats(tail[0]) ? '' : `|${this.afterItem(tail[0], ctx)}`;
    return {
      begin: `${before}${head.re}${boundary}`, ...name, beginCaptures: captureObject(head.caps),
      end: `(?=\\s*[^${F}\\s])${after}`,
      patterns: this.tailItem(tail[0], ctx), patternsRole: `${rule} tail${this.hosted}`,
    };
  }

  // A tail item → its patterns inside the attribute's region: the whole item on one line; for an
  // `open … close` token as its last part (embedded, or a quoted value), the region of a value whose
  // content spans lines; for each boundary between its parts, a region from the parts before a line end to the rest.
  private tailItem(item: RuleExpr, ctx: Ctx): TmRule[] {
    // Unwrap the item to its top-level sequence of parts (an optional item is optional anyway: the
    // region's patterns need not match).
    let x = item, c = ctx;
    for (;;) {
      if (x.type === 'quantifier' && x.kind === '?') { x = x.body; continue; }
      if (x.type === 'group') { x = x.body; continue; }
      if (x.type === 'ref' && this.rule(x.name)) {
        if (c.path.includes(x.name)) break;   // lower() reports the recursion
        if (this.rule(x.name)!.scope !== undefined) fail(c.who, `rule ${x.name} declares a scope: it is drawn over an attribute (a rule that is an attribute or one of its arms), not inside one`);
        c = { ...c, path: [...c.path, x.name] }; x = this.rule(x.name)!.body; continue;
      }
      break;
    }
    const whole = this.lower(x, c, true, true);
    const out: TmRule[] = [{ match: whole.re, captures: captureObject(whole.caps) }];
    if (x.type !== 'seq') return out;
    const parts = x.items.filter(i => i.type !== 'adjacent');
    // An embedded `open … close` token gets its multi-line form only as the LAST part (a value that
    // spans lines); before another part it is refused, not left one-line.
    const embeddedDelimited = (r: RuleExpr) => (r.type === 'alt' ? r.items : [r]).some(i => i.type === 'ref' && !this.rule(i.name)
      && !!this.embedOf(i.name, c.path) && !!Lowering.delimited(this.token(i.name)!.pattern));
    for (const p of parts.slice(0, -1)) if (embeddedDelimited(p)) fail(c.who, `rule ${c.path[c.path.length - 1]}: an embedded delimited token before another part of an attribute's tail item: its content may span lines, and only the item's last part gets that form`);
    // The last part: an embedded `open … close` token, or an alternation holding such tokens.
    const last = parts[parts.length - 1];
    const lead = this.lowerSeq(parts.slice(0, -1), c, true, true);
    const leadSpaced = { re: `${lead.re}\\s*`, caps: lead.caps };
    for (const r of last.type === 'alt' ? last.items : [last]) {
      if (r.type !== 'ref' || this.rule(r.name)) continue;
      const t = this.token(r.name)!, e = this.embedOf(r.name, c.path);
      if (e || (this.tokenScope(t, c) === undefined && this.quoted(t, false))) out.push(...this.multiLine(t, e, leadSpaced));
    }
    // A line break at a boundary between parts: a region from the parts before it (at the line's
    // end) over the REST, which is again a tail item (its own line breaks, its multi-line value),
    // ending right after the rest or at a character it cannot start with.
    for (let k = 1; k < parts.length; k++) {
      if (Lowering.glued(parts[k])) continue;
      const a = this.lowerSeq(parts.slice(0, k), c, true, true);
      const rest: RuleExpr = { type: 'seq', items: parts.slice(k) } as RuleExpr;
      const firsts = new Set<string>();
      this.last(rest, c, firsts, [], true);
      out.push({
        begin: `${a.re}(?=\\s*$)`, beginCaptures: captureObject(a.caps),
        end: `(?=\\s*\\S)(?!\\s*(?:${[...firsts].join('|')}))|${this.afterItem(rest, c)}`,
        patterns: this.tailItem(rest, c), patternsRole: `${c.path.join(' ')} tail after part ${k}${this.hosted}`,
      });
    }
    return out;
  }

  // The arms of an attribute rule; an arm that is one rule reference is that rule's arms. `scopes`: the declared scopes
  // of the rules from the attribute rule down to the arm's own (`RuleDecl.scope`), outermost first.
  attributeArms(rule: string, who: string, seen: string[] = [], outer: string[] = []): { arm: RuleExpr; rule: string; scopes: string[] }[] {
    const r = this.rule(rule)!;
    if (seen.includes(rule)) fail(who, `rule ${rule} is recursive (${[...seen, rule].join(' → ')}): a TextMate pattern is one regex per line; write it as a token, or put the recursion behind a region`);
    const arms = r.body.type === 'alt' ? r.body.items : [r.body];
    const own = r.scope !== undefined ? [...outer, r.scope] : outer;
    // (an arm that is the inert attribute rule is no arm outside an inert element: attributeRules)
    const inert = this.g.elements?.inert?.attributeRule;
    return arms.filter(a => !(a.type === 'ref' && a.name === inert)).flatMap(a => a.type === 'ref' && this.rule(a.name) ? this.attributeArms(a.name, who, [...seen, rule], own) : [{ arm: a, rule, scopes: own }]);
  }

  // ── what is rendered ──
  // An attribute-value embed (`when`): the arms of the attribute rules holding its sibling (the
  // attribute's name) as a direct item, the sibling matched by `when.text`.
  embedArms(e: AttributeEmbed, host: string[], who: string): TmRule[] {
    const arms = [...this.attributeRules()].flatMap(rule => {
      const body = this.rule(rule)!.body;
      return (body.type === 'alt' ? body.items : [body])
        .filter(arm => arm.type === 'seq' && arm.items.some(i => i.type === 'ref' && i.name === e.when.sibling))
        .map(arm => ({ arm, rule, scopes: [this.rule(rule)!.scope, e.scope].filter((x): x is string => x !== undefined) }));
    });
    if (arms.length === 0) fail(who, `no arm of an attribute rule has the token ${e.when.sibling} as a direct item`);
    this.spec = e;
    try {
      return arms.map(({ arm, rule, scopes }) => {
        // The name is `when.text` whole: the pieces that would continue it (the items touching the sibling) are dropped,
        // so `style2` / `style:x` is no `style`.
        const items = (arm as { items: RuleExpr[] }).items, at = items.findIndex(i => i.type === 'ref' && i.name === e.when.sibling);
        let end = at + 1;
        while (end < items.length && Lowering.glued(items[end])) end++;
        this.specText.set(items[at], e.when.text);
        return this.attributeArm({ ...arm, items: [...items.slice(0, at + 1), ...items.slice(end)] } as RuleExpr, rule, host, who, scopes);
      });
    } finally { this.spec = undefined; this.specText.clear(); }
  }

  contribution(c: Injection['contribute'][number], inj: Injection): TmRule[] {
    const host = inj.host?.attributeDelimiters ?? [];
    if (typeof c !== 'string' && 'inert' in c) {
      // the markup grammar's own inert element (generateMarkupTm), opened in the host's markup
      const who = `injection ${inj.scopeName}, { inert }`, m = markupOf(this.g), I = m?.inert;
      if (!I?.highlight?.scope) return fail(who, 'needs elements.inert with highlight.scope (the scope the injections are off in)');
      // in a host's start tags: the attribute on a later line of the tag (generateMarkupTm's `inert-continued`)
      if (c.inert === 'start-tag') return [{ include: '#inert-continued' }];
      const ind = inj.host?.indentedElements;
      if (!ind) return [{ include: `#${INERT_ELEMENT_KEY}` }];
      // a host whose element is a line (`host.indentedElements`): from the element's line, while the lines are indented
      // deeper (or blank), the host grammar itself draws them
      const scopes = [...new Set(inj.selector.map(s => s.scope))];
      if (scopes.length !== 1) fail(who, `host.indentedElements draws the inert element with the host's grammar: the selector must name one host scope, not ${scopes.join(', ')}`);
      if (host.length < 2) fail(who, 'host.indentedElements needs host.attributeDelimiters (the attribute list\'s open, separators, close)');
      const ccs = (xs: string[]) => xs.map(cc).join('');
      const open = escapeRegex(host[0]), close = host[host.length - 1], seps = host.slice(1, -1);
      const quotes = m!.attributeQuotes ?? ['"', "'"];
      const item = `(?:[^${ccs([close, ...quotes])}]${quotes.map(q => `|${escapeRegex(q)}[^${cc(q)}]*${escapeRegex(q)}`).join('')})`;
      const attr = `(?<![^\\s${ccs([host[0], ...seps])}])(?:${tokenPatternToRegex(I.attributeName)})(?=[\\s${ccs([...seps, close, m!.attributeAssign ?? '='])}]|$)`;
      return [{ name: suffixed(I.highlight.scope, this.suffix, this.g), begin: `^(?=([ \\t]*)(?:${tokenPatternToRegex(ind.head)})${open}${item}*?${attr})`, while: '^(?=\\1[ \\t]+\\S|[ \\t]*$)', patterns: [{ include: scopes[0] }] }];
    }
    if (typeof c !== 'string') {
      const who = `injection ${inj.scopeName}, embed '${c.embed}'`;
      const e = attributeEmbeds(this.g).find(x => x.when.text === c.embed) ?? fail(who, `no attribute-value embed has \`when.text\` '${c.embed}'`);
      return this.embedArms(e, host, who);
    }
    const who = `injection ${inj.scopeName}, '${c}'`;
    if (this.rule(c)) {
      if (!this.attributeRules().has(c)) fail(who, `rule ${c} is not in an attribute position (referenced in an element's tag, or an arm of such a rule)`);
      return this.attributeArms(c, who).map(({ arm, rule, scopes }) => this.attributeArm(arm, rule, host, who, scopes));
    }
    const t = this.token(c)!;
    if (!(this.g.elements?.textTokens ?? []).some(x => x.token === c)) fail(who, `token ${c} is not a text token (the root region's \`textTokens\`)`);
    return [this.textToken(t, { path: [], who })];
  }

  // The attributes of the grammar's own tags: every attribute-value embed's arms (before the plain
  // arms, so `style="…"` is the embed's), then the arms of each rule a tag references.
  // An attribute embed that declares its `scope` is this grammar's own attribute: its arms take the grammar's scope
  // language (`shared.l`), not the inherited attribute language (Vue's `generic="…"` is `.html.vue` beside html's `.html`
  // attributes); without one it is the markup's ordinary attribute with an embedded value.
  // `shared`: the lowering of a part an injection contributes (with the injection's suffix), so that part carries
  // one set of scopes wherever it is drawn.
  tagAttributes(shared: Contributed): TmRule[] {
    const who = 'the markup grammar\'s tag attributes';
    return [
      ...attributeEmbeds(this.g).flatMap(e => (e.scope !== undefined || shared.embeds.has(e.when.text) ? shared.l : this).embedArms(e, [], `${who}, the embed of '${tokenPatternToRegex(e.when.text)}'`)),
      ...[...this.attributeRules(true)].flatMap(r => this.attributeArms(r, `${who}, rule ${r}`).map(({ arm, rule, scopes }) => (shared.parts.has(rule) ? shared.l : this).attributeArm(arm, rule, [], `${who}, rule ${r}`, scopes))),
    ];
  }
  // The attributes of an inert element's tags (`elements.inert.attributeRule`): the rule's arms, as the markup's own.
  inertAttributes(): TmRule[] {
    const name = this.g.elements?.inert?.attributeRule;
    if (name === undefined) return [];
    const who = `elements.inert.attributeRule ${name}`;
    if (!this.rule(name)) fail(who, 'names no rule of the grammar');
    return this.attributeArms(name, who).map(({ arm, rule, scopes }) => this.attributeArm(arm, rule, [], who, scopes));
  }
  // The text tokens of the grammar's root text (besides `skip`), as top-level patterns.
  textTokens(except: string[], shared: Contributed): { token: string; rule: TmRule }[] {
    return (this.g.elements?.textTokens ?? []).filter(x => !except.includes(x.token))
      .map(x => ({ token: x.token, rule: (shared.parts.has(x.token) ? shared.l : this).textToken(this.token(x.token)!, { path: [], who: `the markup grammar's text token ${x.token}` }) }));
  }

  textToken(t: TokenDecl, ctx: Ctx): TmRule {
    const e = this.embedOf(t.name, ctx.path);
    if (e?.forceClose) fail(ctx.who, `embeds: the entry for token '${t.name}' has \`forceClose\`, which only an attribute's value has: the token is read as text`);
    const parts = Lowering.delimited(t.pattern);
    if (e && parts && parts.length === 1) {
      const [p] = parts;
      return {
        ...(t.scope !== undefined ? { name: this.scoped(t.scope) } : {}),
        begin: `(${escapeRegex(p.open)})`, beginCaptures: { '1': this.delimScope(t, p.open, 'begin') },
        end: `(${escapeRegex(p.close)})`, endCaptures: { '1': this.delimScope(t, p.close, 'end') },
        contentName: this.contentCapture(e).name, patterns: Lowering.contentPatterns(e),
      };
    }
    // `open … close` with a scope of its own and no embed (XML's `<![CDATA[ … ]]>`): a region too, over any number of lines
    if (parts && parts.length === 1 && t.scope !== undefined && typeof parts[0].body !== 'string' && parts[0].body.type === 'repeat') {
      const [p] = parts;
      return {
        name: this.scoped(t.scope),
        begin: escapeRegex(p.open), beginCaptures: { '0': this.delimScope(t, p.open, 'begin') },
        end: escapeRegex(p.close), endCaptures: { '0': this.delimScope(t, p.close, 'end') },
      };
    }
    const l = this.lower({ type: 'ref', name: t.name }, ctx, true, true);
    return { match: l.re, captures: captureObject(l.caps) };
  }
}

// An attribute value's pattern as TextMate data. A region that `endsWithValue` inside a value closed by `close` ends
// there too, and on the line that holds the close its text up to the close is drawn by its patterns confined to that
// text (a capture), unless its own end comes first on the line: so what it opens there (a CSS string) cannot take the
// close as content. In a value without a close delimiter (one line, one capture) the field changes nothing.
const quoteWord = (close: string): string => quoteScope(close)?.split('.').pop() ?? close;
function valueRule(p: ValuePattern, close: string | undefined): TmRule {
  if (!('begin' in p)) return { ...p };
  const { endsWithValue, patterns, ...rest } = p;
  const inner = patterns?.map(x => valueRule(x, close));
  const own = { ...rest, ...(inner ? { patterns: inner } : {}) };
  if (!endsWithValue || close === undefined) return own;
  if (/(?<!\\)\\[1-9]/.test(rest.end)) throw new Error(`tm: a value region that endsWithValue has an end referring to its begin (${rest.end}): a pattern inside the region cannot read that reference`);
  const c = escapeRegex(close);
  return {
    role: `${rest.name ?? rest.contentName ?? 'region'} ending with the value ${quoteWord(close)}`,
    ...rest, end: `(?:${rest.end})|(?=${c})`,
    patterns: [{ match: `((?:(?!(?:${rest.end}))(?!${c}).)*)(?=${c})`, captures: { '1': { patterns: inner ?? [] } } }, ...(inner ?? [])],
  };
}

// A token pattern that matches none of `chars` where it matches a character class or any character (its literals stay).
function withoutChars(p: TokenPattern, chars: string[]): TokenPattern {
  if (typeof p === 'string') return p;
  const cls = { type: 'charClass' as const, negate: false, items: chars.map(c => ({ type: 'char' as const, value: c })) };
  switch (p.type) {
    case 'anyChar': return { type: 'charClass', negate: true, items: cls.items };
    case 'charClass': return p.negate ? { ...p, items: [...p.items, ...cls.items] } : { type: 'seq', items: [{ type: 'lookahead', negate: true, body: cls }, p] };
    case 'seq': case 'alt': return { ...p, items: p.items.map(i => withoutChars(i, chars)) };
    case 'repeat': return { ...p, body: withoutChars(p.body, chars) };
    default: return p;
  }
}

const $schema = 'https://raw.githubusercontent.com/martinring/tmlanguage/master/tmlanguage.json';

// One injectionSelector from the host clauses; every clause excludes the scopes of the embeds the
// injection itself opens, so it cannot fire again inside a value it embedded (a `:` of a ternary in
// an embedded expression, preceded by a space, is no attribute).
function selectorOf(clauses: InjectClause[], guards: Iterable<string>): string {
  const g = [...guards].map(s => ` -${s}`).join('');
  return clauses.map(cl => `L:${cl.scope}${(cl.excludes ?? []).map(e => ` -${e}`).join('')}${g}`).join(', ');
}

/** The scope of the region of a root tag's block (`meta.template.html.vue`): gen-textmate names it, the injections exclude
 *  the markup body inside it. */
export const rootBlockScope = (tag: string, grammar: Pick<Grammar, 'name' | 'markup'>): string => `meta.${tag}.${scopeLanguage(grammar)}`;
/** The language suffix of a markup grammar's own scopes, the one place it is decided: `markup.language`, else the
 *  grammar's name. generateMarkupTm and the lowering (the injections, the parts shared with them) read it. */
export const scopeLanguage = (grammar: Pick<Grammar, 'name' | 'markup'>): string => grammar.markup?.language ?? grammar.name;
/** A declared scope as a markup grammar draws it: with the language suffix appended, unless its last segment is already
 *  one of the grammar's language segments (its `markup.language`, its `attributeLanguage`, the suffix at hand):
 *  `keyword.control.loop.vue` under `html.vue`, `meta.attribute.generic.vue` on a Vue root tag whose attributes are
 *  `.html`, `comment.block.html` under `html`. Such a name is written complete and drawn as written. */
export const suffixed = (scope: string, suffix: string, grammar: Pick<Grammar, 'name' | 'markup'>): string =>
  languageSegments(suffix, grammar).includes(scope.slice(scope.lastIndexOf('.') + 1)) ? scope : `${scope}.${suffix}`;
/** The language a scope drawn by `suffixed` ends with: its trailing language segments (`vue` of `comment.block.vue`,
 *  `html.vue` of `comment.block.html.vue`). A part of the construct that scope names is in the same language (a
 *  comment's delimiters: `punctuation.definition.comment.vue`). */
export const languageOf = (scope: string, suffix: string, grammar: Pick<Grammar, 'name' | 'markup'>): string => {
  const segs = languageSegments(suffix, grammar), parts = scope.split('.');
  let i = parts.length;
  while (i > 1 && segs.includes(parts[i - 1])) i--;
  return parts.slice(i).join('.');
};
const languageSegments = (suffix: string, grammar: Pick<Grammar, 'name' | 'markup'>): string[] =>
  [suffix, scopeLanguage(grammar), grammar.markup?.attributeLanguage ?? ''].flatMap(x => x.split('.'));

/**
 * The injection grammars of `grammar.manifest.injections`: one stub file per injection (selector +
 * an include of this grammar's repository key) and the rules for that key, to be placed in this
 * grammar's repository. Empty for a grammar that declares none. Every scope ends with the grammar's
 * scope language (`scopeLanguage`).
 */
// The parts the injections contribute (rules, text tokens, attribute embeds by their `when.text`), lowered with the
// injections' suffix.
interface Contributed { l: Lowering; parts: Set<string>; embeds: Set<TokenPattern> }
function contributed(grammar: Grammar): Contributed {
  const cs = (grammar.manifest?.injections ?? []).flatMap(i => i.contribute);
  return { l: new Lowering(grammar, scopeLanguage(grammar)), parts: new Set(cs.filter((c): c is string => typeof c === 'string')),
    embeds: new Set(attributeEmbeds(grammar).filter(e => cs.some(c => typeof c !== 'string' && 'embed' in c && c.embed === e.when.text)).map(e => e.when.text)) };
}

/** The repository key of a markup grammar's inert element (`elements.inert`): generateMarkupTm writes it, an injection
 *  that contributes `{ inert: true }` includes it. */
export const INERT_ELEMENT_KEY = 'inert-element';

export function generateInjections(grammar: Grammar): { files: InjectionGrammar[]; repository: Record<string, { patterns: TmRule[] }> } {
  const files: InjectionGrammar[] = [], repository: Record<string, { patterns: TmRule[] }> = {};
  const main = grammar.scopeName ?? `source.${grammar.name}`;
  const suffix = scopeLanguage(grammar);
  // Where this grammar draws the injected constructs itself: the body of a root tag with a markup body (Vue's
  // `<template>`), under the tag's region and the body's scope. An injection does not fire there (its host scope may be
  // that body's, `text.html.derivative`); it does in another region of that scope (a custom block's embedded HTML).
  const own = (grammar.elements?.root?.rawText ?? []).flatMap(r => r.unlessAttribute && r.tags !== '*' ? r.tags.map(tag => {
    const scope = rawTextEmbed(grammar, r.token, tag)?.language;
    if (scope === undefined && grammar.manifest?.injections?.length) throw new Error(`manifest.injections: the markup body of <${tag}> (elements.root.rawText) has no scope to exclude the injections from: declare its language (an embeds entry { token: '${r.token}', tag: ['${tag}'], language })`);
    return `${main} ${rootBlockScope(tag, grammar)} ${scope}`;
  }) : []);
  // An inert element an injection opens in a host: every injection is off inside it (it draws the plain markup itself).
  const inert = grammar.elements?.inert?.highlight?.scope;
  const inertOff = inert !== undefined && (grammar.manifest?.injections ?? []).some(i => i.contribute.some(c => typeof c !== 'string' && 'inert' in c)) ? [suffixed(inert, suffix, grammar)] : [];
  for (const inj of grammar.manifest?.injections ?? []) {
    const l = new Lowering(grammar, suffix);
    repository[inj.repoKey] = { patterns: inj.contribute.flatMap(c => l.contribution(c, inj)) };
    files.push({ information_for_contributors: contributorsNote(grammar.name), $schema, scopeName: inj.scopeName, injectionSelector: selectorOf(inj.selector, [...l.embedScopes, ...own, ...inertOff]), patterns: [{ include: `${main}#${inj.repoKey}` }] });
  }
  return { files, repository };
}

/**
 * The patterns of a markup grammar's own tag attributes (its attribute rules), and of its text tokens
 * other than `except` (the comment, which the markup grammar draws itself). `suffix`: the markup's attribute language; a part an injection contributes keeps the
 * injection's suffix (the grammar's scope language), so it carries one set of scopes in a host and in these tags.
 * `valuePatterns`: drawn inside a plain quoted value (the markup's character references).
 */
export function markupRulePatterns(grammar: Grammar, suffix: string, except: string[], valuePatterns?: TmRule[]): { attribute: TmRule[]; text: { token: string; rule: TmRule }[]; inertAttribute: TmRule[] } {
  const l = new Lowering(grammar, suffix, valuePatterns), shared = contributed(grammar);
  return { attribute: l.tagAttributes(shared), text: l.textTokens(except, shared), inertAttribute: l.inertAttributes() };
}

/** One token of a markup grammar as a pattern (a token only a declaration's body holds). */
export function markupTokenPattern(grammar: Grammar, suffix: string, token: string): TmRule {
  const t = grammar.tokens.find(x => x.name === token);
  if (!t) return fail(`declaration token ${token}`, 'names no token of the grammar');
  return new Lowering(grammar, suffix).textToken(t, { path: [], who: `the declaration token ${token}` });
}

/** The rules whose context (`contextualScopes` `within`) the lowering reads: every rule reached from
 *  an attribute rule. */
export function loweredRules(grammar: Grammar): Set<string> {
  const l = new Lowering(grammar, '');
  const out = new Set<string>();
  const visit = (x: RuleExpr): void => {
    switch (x.type) {
      case 'seq': case 'alt': x.items.forEach(visit); return;
      case 'group': case 'quantifier': visit(x.body); return;
      case 'ref': { const r = l.rule(x.name); if (r && !out.has(r.name)) { out.add(r.name); visit(r.body); } return; }
      default: return;
    }
  };
  for (const r of l.attributeRules()) visit({ type: 'ref', name: r } as RuleExpr);
  return out;
}
