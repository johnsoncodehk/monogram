// The markup view of a ROOT element region: the one derivation from a grammar's root region
// (`elements` with `entry: 'root'`, where every lexing fact of a markup file is declared once) plus
// its highlight / parser facts (`markup`) to the shape `MarkupConfig` that the consumers still built
// on markup mode read: the markup-mode generators (TextMate, Monarch, tree-sitter, language
// configuration), and tests.
//
// TRANSITION (ref-exceptions; docs/REGIONS.md "Root region"): the interpreter's lexer runs the root
// region as frames, and so do the portable lexers (landing 2b); the parser's container reads the
// region and `markup.optionalEndTags` (grammar-analysis.ts markupContainerOf); the markup-mode
// generators and tests read this view. Exit: landing 7 (the region generators render a root
// region, and the view is deleted with the markup-mode generators).
import type { DeclarationBody, ElementRegion, Grammar, MarkupConfig, RootRawText, RuleExpr, TokenDecl, TokenPattern } from './types.ts';
import { tokenPatternLiteralRuns, tokenPatternStringDelimiters } from './token-pattern.ts';

/** A region entered from code, as every consumer other than the interpreter's lexer reads it:
 *  a root region is not one (those consumers read `markupOf`). `tagTokens` are the names alone; of them, `innerTagTokens`
 *  are tried only after a literal inside a name. */
export type CodeElementRegion = Omit<ElementRegion, 'entry' | 'closeTag' | 'selfClose' | 'hole' | 'tagTokens' | 'tagName' | 'ignoreNameCase' | 'voidTags'>
  & { closeTag: string; selfClose: string; hole: { open: string; close: string }; tagTokens?: string[]; innerTagTokens?: { token: string; after: string }[] };

/** The grammar's element region when it is entered from code; undefined for none or a root region.
 *  A field only the interpreter's lexer carries is refused here, by name. */
export function codeRegionOf(grammar: Pick<Grammar, 'elements'>): CodeElementRegion | undefined {
  const el = grammar.elements;
  if (!el || el.entry === 'root') return undefined;
  const missing = (['closeTag', 'selfClose', 'hole'] as const).filter((k) => el[k] === undefined);
  if (missing.length) throw new Error(`elements: a region entered from code needs ${missing.join(', ')}`);
  const only = [...(el.ignoreNameCase ? ['ignoreNameCase'] : []), ...(el.voidTags ? ['voidTags'] : []),
    ...((el.tagTokens ?? []).some((t) => typeof t !== 'string' && !t.inner) ? ['a tagTokens entry with `after`'] : [])];
  if (only.length) throw new Error(`elements: ${only.join(', ')} is carried only in a root region so far (the portable lexers and the region generators do not read it)`);
  const { tagName: _, ...region } = el;   // the parser's alone (grammar-analysis.ts markupContainerOf)
  const inner = innerTagTokensOf(el);
  return { ...region, ...(el.tagTokens ? { tagTokens: el.tagTokens.map((t) => (typeof t === 'string' ? t : t.token)) } : {}), ...(inner.length ? { innerTagTokens: inner.map(({ token, after }) => ({ token, after })) } : {}) } as CodeElementRegion;
}

/** The attribute assign of a region: the literal its `tagTokens` entry with `after` is tried after. */
export const attributeAssignOf = (el: Pick<ElementRegion, 'tagTokens'>): string | undefined =>
  (el.tagTokens ?? []).find((t): t is { token: string; after: string } => typeof t !== 'string' && !t.inner)?.after;

/** The tag tokens of a region tried only after a literal inside a name (`tagTokens` entries with `inner`). */
export const innerTagTokensOf = (el: Pick<ElementRegion, 'tagTokens'>): { token: string; after: string }[] =>
  (el.tagTokens ?? []).filter((t): t is { token: string; after: string; inner: true } => typeof t !== 'string' && !!t.inner);

/** An `inner` tag token's test: the one-unit literal it follows, and what the token before that literal is when the
 *  literal is NOT inside a name: no token touching it (a blank or nothing before it), one of the literals `notAfter`
 *  (the tag open, the close marker, the attribute assign), or one of the tokens `values` (the tag tokens tried after the
 *  assign: a value ends there, `a="1".x`). The test reads tokens, not units, because a name may hold a quote (`:a'.b`).
 *  Refused when an attribute quote delimits a token that is not tried after the assign: a quoted value of it would
 *  end right before the literal unseen. */
export function innerTagTokenPlan(el: Pick<ElementRegion, 'tagTokens' | 'attributeQuotes' | 'tagOpen' | 'closeMarker'>, tokens: readonly Pick<TokenDecl, 'name' | 'pattern'>[], e: { token: string; after: string }): { after: number; notAfter: string[]; values: string[] } {
  const no = (m: string): never => { throw new Error(`elements.tagTokens: '${e.token}' (inner): ${m}`); };
  if (e.after.length !== 1 || e.after.charCodeAt(0) > 127) no(`after '${e.after}' must be one ASCII unit`);
  const assign = attributeAssignOf(el);
  const values = (el.tagTokens ?? []).filter((t): t is { token: string; after: string } => typeof t !== 'string' && !t.inner && t.after === assign).map((t) => t.token);
  for (const q of el.attributeQuotes ?? []) {
    const by = tokens.filter((t) => tokenPatternStringDelimiters(t).includes(q)).map((t) => t.name);
    const loose = by.filter((n) => !values.includes(n));
    if (loose.length) no(`the attribute quote ${q} delimits ${loose.join(', ')}, which is not a tag token tried after the attribute assign: a value of it could end right before '${e.after}'`);
  }
  return { after: e.after.charCodeAt(0), notAfter: [...new Set([el.tagOpen, el.closeMarker, ...(assign !== undefined ? [assign] : [])])], values };
}

/** The value texts under which a root raw-text entry's attribute condition holds: each value as
 *  written, and inside each pair of the region's `attributeQuotes` (a quoted value means its text
 *  without the quotes); `null` (no value) is the caller's. */
export const attributeValueTexts = (el: Pick<ElementRegion, 'attributeQuotes'>, values: (string | null)[]): string[] =>
  [...new Set(values.filter((v): v is string => v !== null).flatMap((v) => [v, ...(el.attributeQuotes ?? []).map((q) => q + v + q)]))];

/** A root region's own raw-text list (`ElementRegion.root.rawText`), checked once for every lexer
 *  that reads it; empty when none is declared. */
export function rootRawTextOf(grammar: Pick<Grammar, 'elements' | 'markup' | 'tokens'>): RootRawText[] {
  const el = grammar.elements, list = el?.root?.rawText;
  if (!list) return [];
  const no = (what: string): never => { throw new Error(`elements.root.rawText: ${what}`); };
  if (el!.entry !== 'root') no('a region entered from code has no root (elements.entry: \'root\')');
  if (el!.tagName === undefined) no('needs elements.tagName (the test reads the tag name)');
  if (grammar.markup?.optionalEndTags) no('refused beside markup.optionalEndTags: the lexer counts the open elements to know the root, and an element closed by omission is not countable');
  if (list.filter((r) => r.unlessAttribute).length > 1) no('`unlessAttribute` on more than one entry is not carried');
  // an attribute's value follows the attribute assign: the literal a tag token is tried after
  if (list.some((r) => r.unlessAttribute) && attributeAssignOf(el!) === undefined) no('unlessAttribute needs the attribute assign (an elements.tagTokens entry with `after`)');
  list.forEach((r, i) => {
    const at = `the entry for token '${r.token}'`;
    if (!grammar.tokens.some((t) => t.name === r.token)) no(`${at} names no declared token`);
    for (const k of Object.keys(r)) if (k !== 'tags' && k !== 'token' && k !== 'unlessAttribute') no(`${at}: \`${k}\` is not carried in the root's list`);
    if (r.tags !== '*' && (!r.tags.length || r.tags.some((t) => !t || [...t].some((c) => c.charCodeAt(0) > 127)))) no(`${at}: tags must be '*' or ASCII names`);
    if (r.tags === '*' && i < list.length - 1) no(`${at}: an entry after a '*' entry is never reached`);
    if (r.unlessAttribute && (!r.unlessAttribute.name || !r.unlessAttribute.values.length)) no(`${at}: unlessAttribute needs a name and values`);
  });
  return list;
}
// TRANSITION (ref-exceptions; a consumer still holds the old shape: vue.monogram.ts in
// vuejs/language-tools writes `markup.inject`): the refusal of the field the injections were
// declared in. Exit: that definition file is rewritten (rules + embeds + manifest.injections); then this goes.
export const markupInjectMoved = 'markup.inject: the injection grammars are derived from the grammar\'s rules now. Write the '
  + 'directive syntax as attribute rules referenced in an element\'s tag, `{{ … }}` as a text token of the root region '
  + '(`elements.textTokens`), the expression values as `embeds` entries ({ token, within?, language, include?, scope? }; '
  + '`exprEmbed` is `scope`, `exprInclude` is `include`; `directives.attributeEmbed` is { token, when: { sibling, text }, language }), '
  + 'and each injection file as a `manifest.injections` entry ({ scopeName, repoKey, contribute: [<rule> | <text token> | { embed: <when.text> }], '
  + 'selector, host?: { attributeDelimiters }, injectTo }); `manifest.injectTo` moves onto each entry';

// The refusal of the options a root `<template>` body was described by before the root region knew it.
// TRANSITION (ref-exceptions; a consumer still holds the old shape: vue.monogram.ts in
// vuejs/language-tools writes `markup.templateBody`). Exit: that definition declares `root.rawText`; then this goes.
export const templateBodyMoved = 'markup.templateBody: a root tag whose body is markup is a fact of the root region now, read by the lexer '
  + 'and the highlighters alike. Write `elements.root.rawText` entries: { tags: [<tag>], token: <raw token>, unlessAttribute: { name: \'lang\', '
  + 'values: [null, \'\', \'html\'] } } (the body is markup, ending at its MATCHING close, when the condition holds) before { tags: \'*\', token }; '
  + '`nests` has nothing left to state, and `componentName` neither (a capitalised tag is an ordinary tag of the body; '
  + 'declare `elements.voidTags.ignoreCase: false` and leave `rawText.ignoreCase` out for Vue\'s case-sensitive names)';

/** What a lexer reads of `elements.inert` (docs/REGIONS.md "Inert elements"), derived once for every lexer:
 *  - `tagTokens`: the tokens a tag of an inert element is lexed with, in the order they are tried: the region's own
 *    `tagTokens` that `attributeRule` reaches (HTML's unquoted value after the assign), then the tokens ONLY
 *    `attributeRule` reaches (`only`; HTML's attribute name). A token of `only` is lexed nowhere else: outside an
 *    inert element no rule but `attributeRule` could read it, and inside one it is tried before the ordinary scan,
 *    so the pieces the grammar's own attribute rules are written in are not lexed there.
 *  - `textTokens`: the region's text tokens that stay text tokens inside an inert element.
 *  - `prefix`: the units every name `attributeName` matches begins with ('' when a match may begin otherwise). A tag
 *    has the attribute only where the prefix occurs at or after its name, so a lexer may decide "no" for a tag with no
 *    occurrence after it without reading the tag (docs/REGIONS.md "Inert elements").
 *  `attributeRule` must be reachable from the entry (an alternative of the rule that reads a tag's attribute): the
 *  parser needs no inert state of its own, the token kinds decide the alternative. */
export interface InertPlan { attributeName: TokenPattern; tagTokens: { token: string; after?: string }[]; only: string[]; textTokens: string[]; prefix: string }
export function inertPlanOf(grammar: Pick<Grammar, 'elements' | 'rules' | 'tokens' | 'entryRule'>): InertPlan | undefined {
  const el = grammar.elements, I = el?.inert;
  if (!el || !I) return undefined;
  const no = (m: string): never => { throw new Error(`elements.inert: ${m}`); };
  if (el.entry !== 'root') no('only a root region has inert elements');
  if (el.tagName === undefined) no('needs elements.tagName (a tag\'s name is skipped to reach its attributes)');
  if (attributeAssignOf(el) === undefined) no('needs the region\'s attribute assign');
  const rules = new Map(grammar.rules.map((r) => [r.name, r.body]));
  if (!rules.has(I.attributeRule)) no(`attributeRule: no rule named '${I.attributeRule}'`);
  const tokenNames = new Set(grammar.tokens.map((t) => t.name));
  // the token names a walk from `from` reaches, not entering `skip`; `met`: whether it met `skip`
  const reach = (from: string, skip: string | null) => {
    const toks = new Set<string>(), seen = new Set<string>(); let met = false;
    const walk = (e: unknown): void => {
      if (Array.isArray(e)) { e.forEach(walk); return; }
      if (e === null || typeof e !== 'object') return;
      const x = e as { type?: string; name?: string };
      if (x.type === 'ref' && typeof x.name === 'string') {
        if (tokenNames.has(x.name)) toks.add(x.name);
        else if (x.name === skip) met = true;
        else if (!seen.has(x.name) && rules.has(x.name)) { seen.add(x.name); walk(rules.get(x.name)); }
        return;
      }
      for (const v of Object.values(e)) walk(v);
    };
    seen.add(from); walk(rules.get(from));
    return { toks, met };
  };
  const entry = grammar.entryRule ?? grammar.rules[grammar.rules.length - 1].name;
  const inside = reach(I.attributeRule, null).toks, outside = reach(entry, I.attributeRule);
  if (!outside.met) no(`attributeRule '${I.attributeRule}' is reached by no rule: write it as an alternative of the rule that reads a tag's attribute`);
  const regionOwn = new Set([el.text, el.tagName, el.voidTags?.token, ...(el.rawText ?? []).map((r) => r.token), ...(el.root?.rawText ?? []).map((r) => r.token), ...(el.textTokens ?? []).map((t) => t.token)]);
  const own = (el.tagTokens ?? []).map((e) => (typeof e === 'string' ? { token: e } : { token: e.token, after: e.after }));
  const only = [...inside].filter((t) => !outside.toks.has(t) && !regionOwn.has(t) && !own.some((o) => o.token === t));
  if (!only.length) no(`attributeRule '${I.attributeRule}' reads no token of its own: a tag of an inert element would be lexed as any other tag`);
  const regionText = new Set((el.textTokens ?? []).map((t) => t.token));
  for (const t of I.textTokens) if (!regionText.has(t.token)) no(`textTokens: '${t.token}' is not one of the region's text tokens`);
  // a name is matched whole from its own first unit: every match begins with one of the literal runs, so with their
  // common prefix ('' among the runs: none)
  const runs = tokenPatternLiteralRuns(I.attributeName);
  let prefix = runs[0] ?? '';
  for (const r of runs) while (!r.startsWith(prefix)) prefix = prefix.slice(0, -1);
  return { attributeName: I.attributeName, tagTokens: [...own.filter((o) => inside.has(o.token)), ...only.map((token) => ({ token }))], only, textTokens: I.textTokens.map((t) => t.token), prefix };
}

/** What only the markup TextMate grammar renders of the view, refused by name for another generator. */
export function refuseTemplateFacts(m: MarkupConfig, generator: string): void {
  const what = [
    ...((m.rootRawText ?? []).some((r) => r.tags !== '*' || r.unlessAttribute) ? ['a named or conditional `elements.root.rawText` entry'] : []),
    ...(m.rawText?.ignoreCase === false ? ['case-sensitive raw-text names'] : []),
    ...(m.rawText?.ignoreSelfClose === false ? ['a raw-text tag that may self-close'] : []),
    ...(m.tagNames || m.rootTagNames ? ['tag-name scopes (`highlight.tagName`)'] : []),
    ...(m.inert ? ['inert elements (`elements.inert`)'] : []),
    // (a grammar whose attributes are rules is refused as that, by its own message: an inner tag token is read from them)
    ...(m.innerTagTokens && m.attributeNameToken !== undefined ? ['a tag token tried inside a name (`elements.tagTokens` `inner`)'] : []),
  ];
  if (what.length) throw new Error(`${generator}: ${what.join(', ')}: only the TextMate grammar renders it so far (the root region's generators, landing 7)`);
}

/** The markup view of a grammar: derived from its root region; undefined without one. */
export function markupOf(grammar: Pick<Grammar, 'elements' | 'markup' | 'rules' | 'tokens'>): MarkupConfig | undefined {
  const el = grammar.elements;
  if (!el || el.entry !== 'root') {
    if (grammar.markup) throw new Error('markup: needs a root element region (elements.entry: \'root\') that declares the lexing facts');
    return undefined;
  }
  const facts = grammar.markup ?? {};
  if ('attributeQuotes' in facts) throw new Error('markup.attributeQuotes: the attribute quotes are a fact of the root element region now (elements.attributeQuotes), read by its lexer and its highlighters');
  if ('inject' in facts) throw new Error(markupInjectMoved);
  if ('templateBody' in facts) throw new Error(templateBodyMoved);
  const no = (what: string): never => { throw new Error(`elements (root): ${what}: the markup view cannot hold it (the portable lexers and the markup generators read that view)`); };
  if (el.text === undefined) no('no text token');
  if (el.closeTag !== undefined || el.selfClose !== undefined || el.hole !== undefined) no('a close-tag, self-close or hole token');
  if (el.typeParameters || el.name) no('typeParameters or name');
  // of the highlighter data, the tag-name scopes (the markup generators draw entities and the children from `markup`)
  for (const h of [el.highlight, el.root?.highlight]) for (const k of Object.keys(h ?? {})) if (k !== 'tagName') no(`highlight.${k}`);
  // tag tokens: at most one plain entry (the attribute name) and one `after` entry (the unquoted value); an `after` entry
  // delimited by the attribute quotes is the quoted value, which the view draws from `attributeQuotes` (a value only
  // after the assign: its generators draw it there)
  const quoted = (name: string) => { const t = grammar.tokens.find((x) => x.name === name), d = t ? tokenPatternStringDelimiters(t) : []; return d.length > 0 && d.every((q) => (el.attributeQuotes ?? []).includes(q)); };
  // (a plain token no rule takes is read so that the parser rejects it: there is nothing of it to draw)
  const takes = (e: unknown, name: string): boolean => (Array.isArray(e) ? e.some((x) => takes(x, name))
    : typeof e === 'object' && e !== null && ((e as RuleExpr).type === 'ref' && (e as { name?: string }).name === name || Object.values(e).some((x) => takes(x, name))));
  const listed = (el.tagTokens ?? []).filter((t): t is string => typeof t === 'string');
  const plain = listed.length > 1 ? listed.filter((t) => takes(grammar.rules, t)) : listed;
  const after = (el.tagTokens ?? []).filter((t): t is { token: string; after: string } => typeof t !== 'string' && !t.inner && !quoted(t.token));
  if (plain.length > 1 || after.length > 1) no('more than one tag token of a kind');
  if ((el.textTokens ?? []).some((t) => t.after !== undefined)) no('a text token with `after`');
  if ((el.rawText ?? []).length > 1) no('more than one raw-text declaration');
  const raw = el.rawText?.[0];
  if (raw?.unlessBodyStarts !== undefined) no('a raw-text declaration with unlessBodyStarts');
  // the root's own raw list (a '*' body is rendered through a `tag: '*'` embed's `lang`, a named tag
  // through its embed; a block whose `lang` selects none is highlighted as markup: owed to landing 7,
  // the region generators)
  const rootRaw = rootRawTextOf(grammar);
  // the first text token is the comment; of the others, a declaration (TokenDecl.declaration) is drawn as a tag, and
  // the rest through the rule lowering (TextMate only)
  const comment = el.textTokens?.[0];
  const commentTok = comment && grammar.tokens.find((t) => t.name === comment.token);
  if (comment && !commentTok) no(`no token named '${comment.token}'`);
  const others = (el.textTokens ?? []).slice(1).map((t) => grammar.tokens.find((d) => d.name === t.token) ?? no(`no token named '${t.token}'`));
  const read = others.filter((t) => t.declaration);
  // the tokens a declaration's subset holds are drawn from their patterns; the lexer reads the outer token whole
  const held = read.flatMap((t) => (typeof t.declaration === 'object' ? t.declaration.subset?.tokens ?? [] : []))
    .map((name) => grammar.tokens.find((d) => d.name === name) ?? no(`declaration.subset: no token named '${name}'`)).filter((t) => t.declaration && !read.includes(t));
  const declarations = [...read, ...held].map(declarationPieces);
  const more = others.filter((t) => !t.declaration).map((t) => t.name);
  for (const t of el.inert?.textTokens ?? []) if (!grammar.tokens.some((x) => x.name === t.token)) no(`inert.textTokens: no token named '${t.token}'`);
  // the key order is the one the markup declarations had: the generators print in it
  const out: MarkupConfig = {
    textToken: el.text!,
    tagOpen: el.tagOpen,
    tagClose: el.tagClose,
    closeMarker: el.closeMarker,
    ...(el.tagStart !== undefined ? { tagOpenAfter: classBody(el.tagStart) } : {}),
    ...(after[0] ? { attributeAssign: after[0].after } : {}),
    ...(el.attributeQuotes ? { attributeQuotes: el.attributeQuotes } : {}),
    ...(facts.language !== undefined ? { language: facts.language } : {}),
    ...(facts.attributeLanguage !== undefined ? { attributeLanguage: facts.attributeLanguage } : {}),
    ...(plain[0] ? { attributeNameToken: plain[0] } : {}),
    ...(after[0] ? { unquotedValueToken: after[0].token } : {}),
    ...(raw ? { rawText: { tags: raw.tags, token: raw.token, ...(raw.ignoreCase ? {} : { ignoreCase: false as const }), ...(raw.ignoreSelfClose ? {} : { ignoreSelfClose: false as const }) } } : {}),
    ...(rootRaw.length ? { rootRawText: rootRaw } : {}),
    ...(el.highlight?.tagName ? { tagNames: el.highlight.tagName } : {}),
    ...(el.root?.highlight?.tagName ? { rootTagNames: el.root.highlight.tagName } : {}),
    ...(comment ? { comment: { ...delimiters(commentTok!.pattern, comment.token), token: comment.token } } : {}),
    ...(declarations.length ? { declarations } : {}),
    ...(more.length ? { textTokens: more } : {}),
    ...(facts.entity ? { entity: facts.entity } : {}),
    ...(facts.valueTokens ? { valueTokens: facts.valueTokens } : {}),
    ...(el.voidTags ? { voidTags: el.voidTags.tags, voidNameToken: el.voidTags.token, ...(el.voidTags.ignoreCase ? {} : { voidTagsExact: true as const }) } : {}),
    ...(facts.optionalEndTags ? { optionalEndTags: facts.optionalEndTags } : {}),
    ...(el.inert ? { inert: el.inert } : {}),
    ...(innerTagTokensOf(el).length ? { innerTagTokens: innerTagTokensOf(el).map((t) => t.token) } : {}),
  };
  return out;
}

// A one-unit class as the body of a regex class (`a-zA-Z/!?`): the markup view's `tagOpenAfter`.
function classBody(p: TokenPattern): string {
  const esc = (c: string) => (/[\]\\^-]/.test(c) ? `\\${c}` : c);
  if (typeof p === 'string' && p.length === 1) return esc(p);
  if (typeof p !== 'string' && p.type === 'charClass' && !p.negate)
    return p.items.map((i) => (i.type === 'char' ? esc(i.value) : `${esc(i.from)}-${esc(i.to)}`)).join('');
  throw new Error('elements (root): tagStart must be a non-negated character class for the markup view');
}

// A token's last piece that is a literal close, or that close or the end of the text: the close.
function closeOrEnd(c: TokenPattern): string | undefined {
  return typeof c === 'string' ? c
    : c.type === 'alt' && c.items.length === 2 && typeof c.items[0] === 'string'
      && typeof c.items[1] !== 'string' && c.items[1].type === 'anchor' && c.items[1].kind === 'end' ? c.items[0] : undefined;
}

// A declaration token `open name body close`: a literal, the name's pattern (one item or several), a repeat (the
// body) and a literal close, or the close or the end of the text (`seq('<!', [dD]…, star(noneOf('>')), altPattern('>',
// end()))`): its pieces.
function declarationPieces(t: TokenDecl): NonNullable<MarkupConfig['declarations']>[number] {
  const p = t.pattern;
  if (typeof p !== 'string' && p.type === 'seq' && p.items.length >= 4) {
    const items = p.items, open = items[0], body = items[items.length - 2], c = items[items.length - 1];
    const close = closeOrEnd(c);
    const name = items.slice(1, -2);
    // (one that says what its body holds may write the body as any one pattern)
    if (typeof open === 'string' && typeof body !== 'string' && (body.type === 'repeat' || typeof t.declaration === 'object') && close !== undefined)
      return { token: t.name, open, name: name.length === 1 ? name[0] : { type: 'seq', items: name }, close, ...(t.scope !== undefined ? { scope: t.scope } : {}),
        ...(typeof t.declaration === 'object' ? { body: t.declaration } : {}) };
  }
  throw new Error(`elements (root): the declaration token '${t.name}' is not \`open, name, a repeat, close or the end\`: the markup view needs its pieces`);
}

/** A declaration's words (`DeclarationBody.words`), longest first, so that none is taken for the start of another. */
export const declarationWords = (b: DeclarationBody): string[] => [...b.words ?? []].sort((x, y) => y.length - x.length);
/** A word a declaration lists has a scope. */
export const noScope = (token: string, word: string): never => { throw new Error(`token ${token}: declaration.words lists '${word}', which \`scopes\` gives no scope`); };

/** The token a markup grammar's tag names are drawn from: its `identifier` token when it declares one (html.ts's `TagWord`,
 *  a transition), else the one the lexer reads there (`elements.tagName`). */
export function drawnTagName(grammar: Grammar): TokenDecl | undefined {
  return grammar.tokens.find((t) => t.identifier) ?? grammar.tokens.find((t) => grammar.elements?.entry === 'root' && t.name === grammar.elements.tagName);
}

// A delimited token `open … close` whose body is a lazy repeat and whose close may be the end of
// the text (`seq('<!--', lazy any, altPattern('-->', end()))`): its two delimiters.
export function delimiters(p: TokenPattern, name: string): { open: string; close: string } {
  if (typeof p !== 'string' && p.type === 'seq' && p.items.length === 3) {
    const [o, body, c] = p.items;
    const close = closeOrEnd(c);
    if (typeof o === 'string' && typeof body !== 'string' && body.type === 'repeat' && !body.greedy && close !== undefined) return { open: o, close };
  }
  throw new Error(`elements (root): the text token '${name}' is not \`open, a lazy repeat, close or the end\`: the markup view's comment needs its delimiters`);
}
