// The grammar's embeds (`Grammar.embeds`): which language tokenizes a token's content. Every
// generator reads them here, and only here: the list is checked once per read (each entry is one of
// the kinds `Embed` describes: its type admits only the fields each kind carries), and a grammar that still
// declares an embed in a field it used to live in is refused with the entry to write instead.
import type { AttributeEmbed, ContentEmbed, Embed, Grammar } from './types.ts';

type EmbedSource = Pick<Grammar, 'embeds' | 'elements' | 'markup' | 'tokens'>;

/** The grammar's embeds, checked. */
export function embedsOf(grammar: EmbedSource): readonly Embed[] {
  refuseMovedFields(grammar);
  const embeds = grammar.embeds ?? [];
  const tokens = new Set(grammar.tokens.map((t) => t.name));
  const raw = grammar.elements?.rawText ?? [];
  const seen = new Set<string>();
  // only the markup TextMate grammar (a root region) renders an attribute value, `tag: '*'`, `lang`
  // and `forceClose` so far; the element-region generators (entered from code) render `language`
  const root = grammar.elements?.entry === 'root';
  for (const e of embeds) {
    const at = `embeds: the entry for token '${e.token}'`;
    const no = (what: string): never => { throw new Error(`${at} ${what}`); };
    if (!tokens.has(e.token)) no('names no declared token');
    if (!root && (e.when !== undefined || e.tag === '*' || e.lang !== undefined || e.forceClose !== undefined || e.languageWhen !== undefined)) no("has `when`, `tag: '*'`, `lang`, `forceClose` or `languageWhen`, which only a root element region (a markup file) renders so far");
    if (e.languageWhen !== undefined && (!Array.isArray(e.tag) || e.language === undefined)) no('has `languageWhen` without a named `tag` and its `language`');
    if (e.languageWhen !== undefined) {
      // a value selects one body: listed once across `values` and the `select` lists (compared as the attribute compares)
      const key = (v: string) => (e.languageWhen!.ignoreCase ? v.toLowerCase() : v), seenValue = new Set<string>();
      for (const v of [...e.languageWhen.values, ...(e.languageWhen.select ?? []).flatMap((s) => s.values)]) {
        if (seenValue.has(key(v))) no(`has \`languageWhen\` value '${v}' in two lists (a value selects one body)`);
        seenValue.add(key(v));
      }
    }
    if (e.tag !== undefined) {
      const decls = raw.filter((r) => r.token === e.token);
      // a tag the root's own list makes raw (named, or any name by '*') is lexed raw at the top level
      const rootDecls = (grammar.elements?.root?.rawText ?? []).filter((r) => r.token === e.token);
      if (e.tag === '*' && !(grammar.elements?.root?.rawText ?? []).some((r) => r.token === e.token && r.tags === '*')) no("has `tag: '*'`, but no `elements.root.rawText` entry with `tags: '*'` lexes that token (a block of any tag is raw text only at the root)");
      if (e.tag !== '*' && !decls.length && !rootDecls.length) no('has `tag`, but no `elements.rawText` (or `elements.root.rawText`) declaration lexes that token');
      if (e.tag === '*') {
        if (!e.lang && e.language === undefined) no("with `tag: '*'` needs `lang` or `language`");
        if (e.language !== undefined && seen.has(`${e.token} *`)) no("with `tag: '*'` has a `language`, which an earlier such entry has (a block of any tag has one default body)");
        if (e.language !== undefined) seen.add(`${e.token} *`);
        for (const v of Object.keys(e.lang ?? {})) {
          if (seen.has(`${e.token} * ${v}`)) no(`with \`tag: '*'\` lists \`lang\` value '${v}', which an earlier such entry lists`);
          seen.add(`${e.token} * ${v}`);
        }
      } else {
        // A tag's entries: the one with `language` (its default body), and any further entries of `lang` values only, each
        // a set of bodies with its own `forceClose` verdict (an embedded language that can swallow the close mid-line beside
        // one that cannot: Vue's `<template lang="pug">` beside its markup body).
        if (e.language === undefined && !e.lang) no("has no `language` (the body's language when no `lang` value selects one) and no `lang`");
        for (const tag of e.tag) {
          if (!decls.some((r) => r.tags.includes(tag)) && !rootDecls.some((r) => r.tags === '*' || r.tags.includes(tag))) no(`names tag '${tag}', which no \`elements.rawText\` (or \`elements.root.rawText\`) declaration of token '${e.token}' lists`);
          if (e.language !== undefined && seen.has(`${e.token} ${tag}`)) no(`names tag '${tag}' with a \`language\`, which an earlier entry for the same token has (a tag has one default body)`);
          if (e.language !== undefined) seen.add(`${e.token} ${tag}`);
          for (const v of Object.keys(e.lang ?? {})) {
            if (seen.has(`${e.token} ${tag} ${v}`)) no(`names tag '${tag}' with \`lang\` value '${v}', which an earlier entry for the same token lists`);
            seen.add(`${e.token} ${tag} ${v}`);
          }
        }
      }
    } else if (e.when !== undefined) {
      if (!tokens.has(e.when.sibling)) no(`has \`when.sibling\` '${e.when.sibling}', which names no declared token`);
    }
  }
  for (const e of embeds) {
    if (e.languageWhen !== undefined) for (const tag of e.tag as string[]) if (embeds.some((d) => d.token === e.token && Array.isArray(d.tag) && d.tag.includes(tag) && d.lang)) throw new Error(`embeds: the entry for token '${e.token}' names tag '${tag}' with \`languageWhen\`, and an entry lists \`lang\` values for it (a value not listed means "not this language" for one and "the default" for the other: a tag has one or the other)`);
    if (Array.isArray(e.tag) && e.language === undefined) for (const tag of e.tag) if (!seen.has(`${e.token} ${tag}`)) throw new Error(`embeds: the entry for token '${e.token}' names tag '${tag}' with \`lang\` values only, but no entry gives the tag's \`language\` (its default body)`);
  }
  return embeds;
}

/** The embed of a raw-text body: the entry for `token` naming `tag` that gives its default body (`language`), if any. */
export function rawTextEmbed(grammar: EmbedSource, token: string, tag: string): Embed | undefined {
  return embedsOf(grammar).find((e) => e.token === token && Array.isArray(e.tag) && e.tag.includes(tag) && e.language !== undefined);
}

/** A raw-text body's dialects in declaration order: each `lang` value of the entries for `token` naming `tag`, with its
 *  language and the verdict of the entry that lists it. */
export function rawTextDialects(grammar: EmbedSource, token: string, tag: string): { value: string; language: string; forceClose: boolean }[] {
  return embedsOf(grammar).filter((e) => e.token === token && Array.isArray(e.tag) && e.tag.includes(tag))
    .flatMap((e) => Object.entries(e.lang ?? {}).map(([value, language]) => ({ value, language, forceClose: !!e.forceClose })));
}

/** The raw-text embeds of any tag (`tag: '*'`), in declaration order. */
export function anyTagEmbeds(grammar: EmbedSource): Embed[] {
  return embedsOf(grammar).filter((e) => e.tag === '*');
}

/** The attribute-value embeds (`when`), in declaration order. */
export function attributeEmbeds(grammar: EmbedSource): AttributeEmbed[] {
  return embedsOf(grammar).filter((e): e is AttributeEmbed => e.when !== undefined);
}

/** The embeds of a token's content (neither `tag` nor `when`), in declaration order. */
export function contentEmbeds(grammar: EmbedSource): ContentEmbed[] {
  return embedsOf(grammar).filter((e): e is ContentEmbed => e.tag === undefined && e.when === undefined);
}

// The fields an embed was declared in before `Grammar.embeds`: each refused with what to write instead,
// so a grammar written against them fails instead of losing its embeds silently.
// TRANSITION (ref-exceptions, a consumer still holds the old shape): vue.monogram.ts in
// vuejs/language-tools writes all three. Exit: that grammar declares `embeds`; then this goes.
function refuseMovedFields(grammar: EmbedSource): void {
  const moved = (field: string, entry: string): never => {
    throw new Error(`${field}: an embed is declared in the grammar's \`embeds\` list now, as ${entry}`);
  };
  for (const r of grammar.elements?.rawText ?? []) {
    if ('embed' in r) moved('elements.rawText[].embed', `one entry per tag { token: '${r.token}', tag: [<tag>], language: <default>, lang?: { <value>: <scope> }, forceClose? }`);
  }
  const m = grammar.markup as Record<string, unknown> | undefined;
  if (m && 'attributeEmbed' in m) moved('markup.attributeEmbed', '{ token: <the value token>, when: { sibling: <the attribute-name token>, text: <namePattern> }, language: <embed>, include?, valuePatterns? }');
  if (m && 'customBlockEmbed' in m) moved('markup.customBlockEmbed', "{ token: <the raw-text token>, tag: '*', lang: { <lang>: <scope> } }");
}
