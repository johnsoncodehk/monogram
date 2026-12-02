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
import type { ElementRegion, Grammar, MarkupConfig, TokenPattern } from './types.ts';

/** A region entered from code, as every consumer other than the interpreter's lexer reads it:
 *  a root region is not one (those consumers read `markupOf`). */
export type CodeElementRegion = Omit<ElementRegion, 'entry' | 'closeTag' | 'selfClose' | 'hole' | 'tagTokens' | 'tagName' | 'voidTags'>
  & { closeTag: string; selfClose: string; hole: { open: string; close: string }; tagTokens?: string[] };

/** The grammar's element region when it is entered from code; undefined for none or a root region.
 *  A field only the interpreter's lexer carries is refused here, by name. */
export function codeRegionOf(grammar: Pick<Grammar, 'elements'>): CodeElementRegion | undefined {
  const el = grammar.elements;
  if (!el || el.entry === 'root') return undefined;
  const missing = (['closeTag', 'selfClose', 'hole'] as const).filter((k) => el[k] === undefined);
  if (missing.length) throw new Error(`elements: a region entered from code needs ${missing.join(', ')}`);
  const only = [...(el.tagName !== undefined ? ['tagName'] : []), ...(el.voidTags ? ['voidTags'] : []),
    ...((el.tagTokens ?? []).some((t) => typeof t !== 'string') ? ['a tagTokens entry with `after`'] : [])];
  if (only.length) throw new Error(`elements: ${only.join(', ')} is carried only in a root region so far (the portable lexers and the region generators do not read it)`);
  return el as CodeElementRegion;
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

/** The markup view of a grammar: derived from its root region; undefined without one. */
export function markupOf(grammar: Pick<Grammar, 'elements' | 'markup' | 'tokens'>): MarkupConfig | undefined {
  const el = grammar.elements;
  if (!el || el.entry !== 'root') {
    if (grammar.markup) throw new Error('markup: needs a root element region (elements.entry: \'root\') that declares the lexing facts');
    return undefined;
  }
  const facts = grammar.markup ?? {};
  if ('inject' in facts) throw new Error(markupInjectMoved);
  const no = (what: string): never => { throw new Error(`elements (root): ${what}: the markup view cannot hold it (the portable lexers and the markup generators read that view)`); };
  if (el.text === undefined) no('no text token');
  if (el.closeTag !== undefined || el.selfClose !== undefined || el.hole !== undefined) no('a close-tag, self-close or hole token');
  if (el.typeParameters || el.highlight || el.name) no('typeParameters, highlight or name');
  // tag tokens: at most one plain entry (the attribute name) and one `after` entry (the unquoted value)
  const plain = (el.tagTokens ?? []).filter((t): t is string => typeof t === 'string');
  const after = (el.tagTokens ?? []).filter((t): t is { token: string; after: string } => typeof t !== 'string');
  if (plain.length > 1 || after.length > 1) no('more than one tag token of a kind');
  if ((el.textTokens ?? []).some((t) => t.after !== undefined)) no('a text token with `after`');
  if ((el.rawText ?? []).length > 1) no('more than one raw-text declaration');
  const raw = el.rawText?.[0];
  if (raw && (!raw.ignoreCase || !raw.ignoreSelfClose || raw.unlessBodyStarts !== undefined)) no('a raw-text declaration that is not ignoreCase + ignoreSelfClose without unlessBodyStarts');
  if (el.voidTags && !el.voidTags.ignoreCase) no('case-sensitive void tags');
  // the first text token is the comment; the others are drawn through the rule lowering (TextMate only)
  const comment = el.textTokens?.[0];
  const more = (el.textTokens ?? []).slice(1).map((t) => t.token);
  const commentTok = comment && grammar.tokens.find((t) => t.name === comment.token);
  if (comment && !commentTok) no(`no token named '${comment.token}'`);
  // the key order is the one the markup declarations had: the generators print in it
  const out: MarkupConfig = {
    textToken: el.text!,
    tagOpen: el.tagOpen,
    tagClose: el.tagClose,
    closeMarker: el.closeMarker,
    ...(el.tagStart !== undefined ? { tagOpenAfter: classBody(el.tagStart) } : {}),
    ...(after[0] ? { attributeAssign: after[0].after } : {}),
    ...(facts.attributeQuotes ? { attributeQuotes: facts.attributeQuotes } : {}),
    ...(facts.attributeLanguage !== undefined ? { attributeLanguage: facts.attributeLanguage } : {}),
    ...(plain[0] ? { attributeNameToken: plain[0] } : {}),
    ...(after[0] ? { unquotedValueToken: after[0].token } : {}),
    ...(raw ? { rawText: { tags: raw.tags, token: raw.token } } : {}),
    ...(facts.templateBody ? { templateBody: facts.templateBody } : {}),
    ...(comment ? { comment: { ...delimiters(commentTok!.pattern, comment.token), token: comment.token } } : {}),
    ...(more.length ? { textTokens: more } : {}),
    ...(facts.entity ? { entity: facts.entity } : {}),
    ...(el.voidTags ? { voidTags: el.voidTags.tags, voidNameToken: el.voidTags.token } : {}),
    ...(facts.optionalEndTags ? { optionalEndTags: facts.optionalEndTags } : {}),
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

// A delimited token `open … close` whose body is a lazy repeat and whose close may be the end of
// the text (`seq('<!--', lazy any, altPattern('-->', end()))`): its two delimiters.
function delimiters(p: TokenPattern, name: string): { open: string; close: string } {
  if (typeof p !== 'string' && p.type === 'seq' && p.items.length === 3) {
    const [o, body, c] = p.items;
    const close = typeof c === 'string' ? c
      : typeof c !== 'string' && c.type === 'alt' && c.items.length === 2 && typeof c.items[0] === 'string'
        && typeof c.items[1] !== 'string' && c.items[1].type === 'anchor' && c.items[1].kind === 'end' ? c.items[0] : undefined;
    if (typeof o === 'string' && typeof body !== 'string' && body.type === 'repeat' && !body.greedy && close !== undefined) return { open: o, close };
  }
  throw new Error(`elements (root): the text token '${name}' is not \`open, a lazy repeat, close or the end\`: the markup view's comment needs its delimiters`);
}
