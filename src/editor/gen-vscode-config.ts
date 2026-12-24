import type { Grammar, TokenDecl } from '../grammar/types.ts';
import { drawnTagName, markupOf } from '../grammar/markup-view.ts';
import { embedsOf, rawTextEmbed } from '../grammar/embeds.ts';
import { collectLiterals, goalFreeView } from '../grammar/grammar-utils.ts';
import { lineHeads } from './highlight-facts.ts';
import { tokenPatternBlockDelimiters, tokenPatternHasStartAnchor, tokenPatternLiteralPrefix, tokenPatternSource, tokenPatternStringDelimiters } from '../grammar/token-pattern.ts';

// Generate a VS Code `language-configuration.json` from the grammar. This is the
// editor-behavior artifact (comments, bracket pairs, auto-close/surround, folding,
// indentation) — distinct from highlighting (gen-textmate) — and is derived entirely from
// the grammar's token definitions, lexer hints, and `scopes` section.

interface AutoPair { open: string; close: string; notIn?: string[]; }
// A VS Code onEnter `beforeText`/`afterText` is a regex SOURCE — a bare string (case-sensitive)
// or `{ pattern, flags }` (e.g. `i`, for case-insensitive tag matching in markup).
type EnterText = string | { pattern: string; flags: string };
export interface LanguageConfig {
  comments?: { lineComment?: string; blockComment?: [string, string] };
  brackets?: [string, string][];
  autoClosingPairs?: AutoPair[];
  surroundingPairs?: [string, string][];
  colorizedBracketPairs?: [string, string][];
  autoCloseBefore?: string;
  folding?: { offSide?: true; markers: { start: string; end: string } };
  wordPattern?: string;
  indentationRules?: { increaseIndentPattern: string; decreaseIndentPattern: string; unIndentedLinePattern?: string; indentNextLinePattern?: string };
  onEnterRules?: { beforeText: EnterText; afterText?: EnterText; previousLineText?: EnterText; action: { indent: string; appendText?: string; removeText?: number } }[];
}

const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const escClass = (s: string) => s.replace(/[\]^\\-]/g, '\\$&');

/** What an editor takes as one word: a run of characters that are neither white space nor punctuation of the language, so a name
 *  in any script, a number (`0xFF`, `1.5`) and a name with its mark (`#count`) are each one. The identifier token itself would do
 *  for less: its escapes and exact classes know names only, and an editor that finds no word at the cursor offers no suggestions. */
function wordPattern(grammar: Grammar, ident: TokenDecl): string {
  const name = new RegExp(`^(?:${tokenPatternSource(ident)})$`, 'u');
  const inName = new Set([...'!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~'].filter(c => name.test(`a${c}a`)));
  for (const t of grammar.tokens) if (t.identifierPrefix) for (const c of t.identifierPrefix) inName.add(c);
  // (a tag's name may hold a `.` and a `:`, but in the text beside the tags they are punctuation)
  if (markupOf(grammar)) for (const c of '.:') inName.delete(c);
  const others = [...'!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~'].filter(c => !inName.has(c)).join('');
  return `(-?\\d*\\.\\d\\w*)|([^${escClass(others)}\\s]+)`;
}

export function generateLanguageConfig(of: Grammar): LanguageConfig {
  const grammar = goalFreeView(of);
  const config: LanguageConfig = {};

  // Rule-body literals — to detect generic `<…>` brackets and the `:` separator.
  // (Both are already in the grammar's rules; nothing is added to the grammar.)
  const ruleLits = new Set<string>();
  for (const r of grammar.rules) for (const l of collectLiterals(r.body)) ruleLits.add(l);
  const hasAngle = ruleLits.has('<') && ruleLits.has('>'); // language uses <…> as generic brackets

  // ── Comments — from `skip` tokens, classified line/block by pattern shape ──
  const lineCands: { marker: string; anchored: boolean }[] = [];
  const blockCands: [string, string][] = [];
  for (const t of grammar.tokens) {
    if (!t.flags.includes('skip')) continue;
    const block = tokenPatternBlockDelimiters(t);
    if (block) {
      blockCands.push(block);
      continue;
    }
    const marker = tokenPatternLiteralPrefix(t);
    if (marker) lineCands.push({ marker, anchored: tokenPatternHasStartAnchor(t) });
  }
  // Canonical line comment: the non-anchored one with the shortest marker (// over ///, not #!).
  const lineComment = lineCands.filter(c => !c.anchored).sort((a, b) => a.marker.length - b.marker.length)[0]?.marker;
  // Canonical block comment: the shortest opener (/* over the /** doc variant).
  const blockComment = blockCands.slice().sort((a, b) => a[0].length - b[0].length)[0];
  // A markup grammar's comment is declared in its markup config (e.g. `<!--`…`-->`),
  // not as a skip token, so take it from there when present.
  const markupComment = markupOf(grammar)?.comment;
  const markupBlock: [string, string] | undefined = markupComment
    ? [markupComment.open, markupComment.close]
    : undefined;
  if (lineComment || blockComment || markupBlock) {
    config.comments = {};
    if (lineComment) config.comments.lineComment = lineComment;
    if (blockComment ?? markupBlock) config.comments.blockComment = blockComment ?? markupBlock;
  }

  // ── Brackets — from `punctuation.bracket.*` scopes + template interpolation ──
  const byScope = new Map<string, string[]>();
  for (const [lit, scopes] of grammar.scopeOverrides)
    for (const s of scopes) (byScope.get(s) ?? byScope.set(s, []).get(s)!).push(lit);

  const brackets: [string, string][] = [];
  const tpl = grammar.tokens.find(t => t.template)?.template;
  if (tpl) brackets.push([tpl.interpOpen, tpl.interpClose]); // ${ … }
  for (const [scope, lits] of byScope) {
    if (scope.startsWith('punctuation.bracket.') && lits.length === 2) {
      brackets.push([lits[0], lits[1]]); // scopes list open before close (declaration order)
    }
  }
  const plain = brackets.filter(([o]) => o.length === 1); // (), {}, [] — for colorize/indent
  // An indentation language declares the pairs of its flow collections (YAML's `[ ]`, `{ }`). They indent nothing: there the
  // indentation is the structure, so no `indentationRules` follow from them.
  grammar.indent?.flowOpen?.forEach((open, i) => { const close = grammar.indent!.flowClose?.[i]; if (close && !brackets.some(([o]) => o === open)) brackets.push([open, close]); });
  if (brackets.length) {
    const single = brackets.filter(([o]) => o.length === 1);
    config.brackets = brackets;
    // Generic `<>` colorizes (and surrounds) but is NOT auto-closed/matched —
    // `<` `>` double as comparison operators, like VS Code's own config.
    config.colorizedBracketPairs = hasAngle ? [...single, ['<', '>'] as [string, string]] : single;
  }

  // ── Quotes — delimiters of `string`-flagged tokens + the template open ──
  const quotes = new Set<string>();
  for (const t of grammar.tokens) if (t.string) for (const q of tokenPatternStringDelimiters(t)) quotes.add(q);
  if (tpl) quotes.add(tpl.open);

  // ── Auto-closing + surrounding pairs ──
  const autoClosing: AutoPair[] = brackets.map(([open, close]) => ({ open, close }));
  for (const q of quotes) autoClosing.push({ open: q, close: q, notIn: ['string', 'comment'] });
  // Doc-comment opener (e.g. /** … */) auto-completes its closer.
  const doc = blockComment && blockCands.find(([b]) => b.length > blockComment[0].length && b.startsWith(blockComment[0]));
  if (doc) autoClosing.push({ open: doc[0], close: ' ' + doc[1], notIn: ['string'] });
  if (autoClosing.length) config.autoClosingPairs = autoClosing;

  const surrounding: [string, string][] = [...brackets, ...[...quotes].map(q => [q, q] as [string, string])];
  if (hasAngle) surrounding.push(['<', '>']);
  if (surrounding.length) config.surroundingPairs = surrounding;

  // ── autoCloseBefore — closers, separators, `=`, `:`, generic `>`, template ` ──
  const before = new Set<string>();
  for (const [, close] of brackets) if (close.length === 1) before.add(close);
  if (hasAngle) before.add('>');
  for (const [scope, lits] of byScope)
    if (/^punctuation\.(terminator|separator|accessor)/.test(scope) || scope === 'keyword.operator.assignment')
      for (const l of lits) if (l.length === 1) before.add(l);     // ; , . =
  if (ruleLits.has(',')) before.add(',');
  if (ruleLits.has(':')) before.add(':');                          // type-annotation / key separator
  if (tpl?.open.length === 1) before.add(tpl.open);                // `
  if (before.size) config.autoCloseBefore = [...before].join('') + ' \n\t';

  // ── Folding markers — region/endregion using the derived line comment ──
  if (lineComment) {
    const c = escRe(lineComment);
    // (`offSide`: a blank line below a block belongs to what follows it, where indentation is the structure)
    config.folding = { ...(grammar.indent ? { offSide: true as const } : {}), markers: { start: `^\\s*${c}\\s*#?region\\b`, end: `^\\s*${c}\\s*#?endregion\\b` } };
  }

  // ── Word pattern — the identifier token ──
  const ident = drawnTagName(grammar);
  if (ident) config.wordPattern = wordPattern(grammar, ident);

  // ── Indentation — derived from the single-char bracket pairs ──
  if (plain.length) {
    config.indentationRules = {
      decreaseIndentPattern: `^\\s*[${plain.map(([, c]) => escClass(c)).join('')}].*$`,
      increaseIndentPattern: `^.*(${plain.map(([o, c]) => `${escRe(o)}[^${escClass(c)}]*`).join('|')})$`,
    };
  }

  // The heads a statement or a list of statements stands below, indented (`if (x)`, `else`, `=>`, `case 1:`).
  const heads = lineHeads(grammar);
  const words = (ws: string[]) => `(?:${ws.map(escRe).join('|')})`;
  const { paren, bare } = heads;
  // `if (…)`, `else if (…)`, `else`, to the line's end; a `}` before it closes the branch before (`} else`), and a head with
  // parentheses right behind one is the end of a `do`
  const head = paren.length ? `(?:${bare.length ? `(?:${words(bare)}\\s+)?` : ''}${words(paren)}\\s*\\(.*\\)${bare.length ? `|${words(bare)}` : ''})\\s*$` : '';
  const closed = bare.length ? `\\}\\s*(?=${words(bare)}\\b)` : '(?!)';

  // ── onEnterRules — comment continuation (line + C-style block / JSDoc) ──
  const onEnter: NonNullable<LanguageConfig['onEnterRules']> = [];
  let commentLines: string | undefined;   // the lines of a block comment, whose own indentation counts for nothing
  if (blockComment && blockComment[1] === blockComment[1][0] + '/') {  // C-style block: close is <cont>/
    const cont = blockComment[1][0];                                   // continuation char, e.g. '*'
    const c = escRe(cont), cls = escClass(cont);
    const open = escRe((doc && doc[0]) || blockComment[0]);            // '/\*\*' (JSDoc) or '/\*'
    const body = `([^${cls}]|${c}(?!/))*`;
    onEnter.push(
      { beforeText: `^\\s*${open}(?!/)${body}$`, afterText: `^\\s*${c}/$`, action: { indent: 'indentOutdent', appendText: ` ${cont} ` } },
      { beforeText: `^\\s*${open}(?!/)${body}$`, action: { indent: 'none', appendText: ` ${cont} ` } },
      // (below another line of the comment only: `* rate` alone is a product over two lines, or an item of a list in a string)
      { beforeText: `^(\\t|[ ])*${c}([ ]${body})?$`, previousLineText: `^\\s*(?:${open}|${c}(?!/))`, action: { indent: 'none', appendText: `${cont} ` } },
      { beforeText: `^(\\t|[ ])*[ ]${c}/\\s*$`, action: { indent: 'none', removeText: 1 } },
      { beforeText: `^(\\t|[ ])*[ ]${c}[^/]*${c}/\\s*$`, action: { indent: 'none', removeText: 1 } },
    );
    commentLines = `^(\\t|[ ])*[ ]${c}[^/]*${c}/\\s*$|^(\\t|[ ])*[ ]${c}/\\s*$|^(\\t|[ ])*${c}([ ]${body})?$`;
  }
  if (heads.colon) {   // `case 1:`, `default:`; two of them in a row stand beside each other
    const colon = escRe(heads.colon), all = words([...heads.clause, ...heads.clauseBare]);
    const own = [...heads.clause.length ? [`${words(heads.clause)}\\b.*\\S`] : [], ...heads.clauseBare.length ? [words(heads.clauseBare)] : []].join('|');
    onEnter.push({ beforeText: `^\\s*(?:${own})\\s*${colon}\\s*$`, afterText: `^(?!\\s*${all}\\b)`, action: { indent: 'indent' } });
  }
  // behind the one line below a head, back to the head's column (not behind a line that goes on or is the rest of the head's
  // condition, and not where the line is the next head)
  if (head) onEnter.push({
    previousLineText: `^\\s*(?:${closed})?${head}`,
    beforeText: `^\\s+(?![{}&|?:.,=*%]|${words([...paren, ...bare])}\\b)\\S(?:.*[^\\s,({[])?\\s*$`,
    action: { indent: 'outdent' },
  });
  // Enter before the bracket that closes one opened earlier on the line (`f(a, |)`): the closing one goes to a line of its own
  for (const [o, c] of grammar.indent ? [] : plain)
    onEnter.push({ beforeText: `^.*${escRe(o)}[^${escClass(c)}]*$`, afterText: `^\\s*${escRe(c)}.*$`, action: { indent: 'indentOutdent', appendText: '\t' } });
  if (lineComment) { // continue a comment that is split: one that begins the line, or stands behind white space with white space in it (no URL)
    const c = escRe(lineComment);
    onEnter.push({ beforeText: `^\\s*${c}\\s*\\S|\\s${c}\\s+\\S`, afterText: '^(?!\\s*$)', action: { indent: 'none', appendText: `${lineComment} ` } });
  }
  if (config.indentationRules) {
    if (commentLines) config.indentationRules.unIndentedLinePattern = commentLines;
    const next = [...heads.arrow ? ['.*=>\\s*$'] : [], ...head ? [`(?:\\s*|.*[;{):]\\s*|.*${closed})${head}`] : []];
    if (next.length) config.indentationRules.indentNextLinePattern = `^(?:${next.join('|')})`;
  }
  if (onEnter.length) config.onEnterRules = onEnter;

  // ── Markup languages (HTML / Vue) — tag-structural editor behavior ──
  // A markup grammar (`grammar.markup`) carries the structural DATA — tag delimiters, the
  // void / raw-text element sets, the comment delimiters, the embed scopes — needed to DERIVE
  // the editor behavior a hand-written HTML/Vue language-configuration provides (tag-aware
  // indent / onEnter, region folding, comment + embedded-language brackets), which the token /
  // scope heuristics above cannot produce for a markup language. Everything below is derived
  // from that data; nothing is HTML-hardcoded — the same branch fits any markup grammar.
  const mk = markupOf(grammar);
  if (mk) {
    const tagOpen = mk.tagOpen, tagClose = mk.tagClose, closeMarker = mk.closeMarker ?? '/';
    const to = escRe(tagOpen), tc = escRe(tagClose), cm = escRe(closeMarker);
    const tcCls = escClass(tagClose), toCls = escClass(tagOpen);
    const tagName = ident ? tokenPatternSource(ident) : '[A-Za-z][\\w:.\\-]*'; // tag-name capture
    const nameClass = '[A-Za-z0-9_:.\\-]';                                      // tag-name body char class
    const cOpen = mk.comment?.open, cClose = mk.comment?.close;

    // A file that EMBEDS a programming language (a rawText / attribute / interpolation embed whose
    // scope is `source.*`) is edited with that language's brackets — `{}` `[]` `()`, backtick, the
    // JSDoc `/** */` — and a general word pattern, exactly as VS Code's HTML config does for its
    // embedded JS/CSS. A markup-only embed (e.g. Vue `<template>` → text.html.*) does not trigger it.
    const embedScopes: string[] = embedsOf(grammar).flatMap(e => [...(e.language !== undefined ? [e.language] : []), ...Object.values(e.lang ?? {})]);
    const embedsCode = embedScopes.some(s => s?.startsWith('source.'));

    // Tags that must NOT indent-on-Enter / increase indent: void elements (no children) + raw-text
    // elements whose body is a PROGRAMMING language (`source.*`, its own grammar owns indentation).
    // A raw-text block embedding MARKUP (Vue `<template>` → text.html.*) is excluded, so it indents.
    const codeRawTags = (mk.rawText?.tags ?? []).filter(t => !!rawTextEmbed(grammar, mk.rawText!.token, t)?.language?.startsWith('source.'));
    // The name alternation follows each fact's declaration: with every name folded (HTML) the enter patterns carry
    // `flags: 'i'`; when the void names (`voidTagsExact`) or the raw-text names (`rawText.ignoreCase: false`) are exact
    // (Vue: `<Input>` is a component, `<Script>` no script), the patterns are case-sensitive and a folded name is spelled
    // per letter (`[sS][cC]…`). The tag-name patterns name both cases, so only these names depend on it.
    const rawExact = mk.rawText?.ignoreCase === false, exact = !!mk.voidTagsExact || rawExact;
    const folded = (n: string) => escRe(n).replace(/[a-zA-Z]/g, ch => `[${ch.toLowerCase()}${ch.toUpperCase()}]`);
    const spell = (n: string, isExact: boolean) => (!exact || isExact ? escRe(n) : folded(n));
    // The code of a root block (Vue's `<script>`) begins at the margin; in a page (HTML's) it stands inside its tag as any child does.
    const flat = mk.rootRawText ? codeRawTags : [];
    const voidAlt = [...new Set([...(mk.voidTags ?? []).map(n => spell(n, !!mk.voidTagsExact)), ...flat.map(n => spell(n, rawExact))])].join('|');
    const enterText = (pattern: string): EnterText => (exact ? pattern : { pattern, flags: 'i' });

    // ── Brackets ── the comment pair, plus the embedded language's `{}` `()`.
    const brk: [string, string][] = [];
    if (cOpen && cClose) brk.push([cOpen, cClose]);
    if (embedsCode) brk.push(['{', '}'], ['(', ')']);
    if (brk.length) config.brackets = brk;
    config.colorizedBracketPairs = []; // markup defers bracket colorization to the editor default

    // ── Auto-closing / surrounding ── embedded brackets, the attribute quotes, the comment, and
    // (when code is embedded) the backtick string + JSDoc opener.
    const quotes = mk.attributeQuotes ?? ['"', "'"];
    const auto: AutoPair[] = [];
    if (embedsCode) auto.push({ open: '{', close: '}' }, { open: '[', close: ']' }, { open: '(', close: ')' });
    for (const q of quotes) auto.push({ open: q, close: q });
    if (cOpen && cClose) auto.push({ open: cOpen, close: cClose, notIn: ['comment', 'string'] });
    if (embedsCode) auto.push({ open: '`', close: '`', notIn: ['string', 'comment'] }, { open: '/**', close: ' */', notIn: ['string'] });
    config.autoClosingPairs = auto;

    const surround: [string, string][] = [...quotes.map(q => [q, q] as [string, string])];
    if (embedsCode) surround.push(['{', '}'], ['[', ']'], ['(', ')']);
    if (hasAngle) surround.push(['<', '>']);
    if (embedsCode) surround.push(['`', '`']);
    config.surroundingPairs = surround;

    // ── autoCloseBefore ── embedded-code separators / closers, the angle brackets, quotes.
    const before: string[] = [];
    if (embedsCode) before.push(';', ':', '.', ',', '=', '}', ')', ']');
    before.push('>', '<');
    if (embedsCode) before.push('`');
    before.push(...quotes);
    config.autoCloseBefore = [...new Set(before)].join('') + ' \n\t';

    // ── Folding ── region markers expressed with the block-comment delimiters.
    if (cOpen && cClose) {
      const o = escRe(cOpen), c = escRe(cClose);
      // (`label` is the name an editor shows for the region: the comment's closing text is no part of it)
      config.folding = { markers: { start: `^\\s*${o}\\s*#region\\b\\s*(?<label>.*?)\\s*${c}`, end: `^\\s*${o}\\s*#endregion\\b.*${c}` } };
    }

    // ── Word pattern ── an embedded-code file gets the general word pattern (a tag-name pattern
    // would stop selection at the first separator and never select code identifiers); otherwise
    // leave the identifier-token pattern derived above. `-` stays a word char (kebab-case names,
    // CSS custom properties), matching the editor default for HTML.
    if (embedsCode) {
      config.wordPattern = '(-?\\d*\\.\\d\\w*)|([^\\`\\~\\!\\@\\$\\^\\&\\*\\(\\)\\=\\+\\[\\{\\]\\}\\\\\\|\\;\\:\\\'\\"\\,\\.\\<\\>\\/\\s]+)';
    }

    // ── onEnter ── indent inside an opened tag (outdent when the close tag is on the next line),
    // skipping void elements (the whole name: `<base-button>` is no `<base>`) and flat ones. The attribute-skip clause is built from the quote chars.
    const qAlts = quotes.map(q => `${escRe(q)}[^${escClass(q)}]*${escRe(q)}`).join('|');
    const attrSkip = `(?:[^${escClass(quotes.join(''))}${escClass(closeMarker)}${tcCls}]|${qAlts})*?`;
    const beforeOpen = `${to}${voidAlt ? `(?!(?:${voidAlt})(?!${nameClass}))` : ''}(${tagName})(?:${attrSkip}(?!${cm})${tc})[^${toCls}]*$`;
    const afterClose = `^${to}${cm}(${tagName})\\s*${tc}`;
    config.onEnterRules = [
      { beforeText: enterText(beforeOpen), afterText: enterText(afterClose), action: { indent: 'indentOutdent' } },
      { beforeText: enterText(beforeOpen), action: { indent: 'indent' } },
    ];

    // ── Indentation ── increase after a non-void / non-self-closed open tag (and an open comment /
    // brace when code is embedded); decrease on a close tag / comment-close / `}`.
    const incComment = cOpen && cClose ? `|${escRe(cOpen)}(?!.*${escRe(cClose)})` : '';
    const decComment = cClose ? `|${escRe(cClose)}` : '';
    config.indentationRules = {
      increaseIndentPattern: `${to}(?!\\?|${voidAlt ? `(?:${voidAlt})(?!${nameClass})|` : ''}[^${tcCls}]*${cm}${tc})(${nameClass}+)(?=\\s|${tc})\\b[^${tcCls}]*${tc}(?!.*${to}${cm}\\1${tc})${incComment}${embedsCode ? `|\\{[^}"']*$` : ''}`,
      decreaseIndentPattern: `^\\s*(${to}${cm}${nameClass}+\\b[^${tcCls}]*${tc}${decComment}${embedsCode ? `|\\}` : ''})`,
    };
  }

  return config;
}
