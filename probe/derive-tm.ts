// PROBE step B: derive the TextMate injection for a directive attribute FROM THE RULE
// (probe/vue-template.grammar.ts `Directive`), instead of from `markup.inject.directives`'
// `prefix` / `shorthand` / `argumentSeparator` / `modifier` options.
//
// The derivation is generic over a REGULAR rule (one whose references bottom out in tokens):
//   seq → concatenation; alt → (?:a|b); opt → (?:x)?; many → (?:x)*, wrapped in ONE capture whose
//   `patterns` re-tokenize the repetition (a TextMate capture inside a repetition keeps only its last
//   match); a token → (its pattern) captured with its scope: the `contextualScopes` scope declared
//   for it within the enclosing rule, else its own; a rule reference → inlined, with that rule as
//   the enclosing rule for contextual scopes. Recursion is refused (not regular).
// Inside ONE attribute the parts are glued (no whitespace), except around the attribute-assign
// token (markup.attributeAssign): that is the markup tag-mode fact that whitespace ends an attribute.
// What stays DATA (passed in below, not read from the rule): which token's CONTENT another grammar
// tokenizes (embed), and where the patterns are injected (selector + the host's attribute
// delimiters), i.e. the facts of the foreign host.
import type { Grammar, RuleExpr, TokenDecl } from '../src/grammar/types.ts';
import { tokenPatternToRegex } from '../src/grammar/token-pattern.ts';
import { escapeRegex } from '../src/grammar/grammar-utils.ts';

type Cap = { name?: string; patterns?: unknown[] };
type Lowered = { re: string; caps: Cap[] };
export interface EmbedSpec { token: string; within: string; scope: string; include: string }
export interface DeriveInput {
  rule: string;                       // the attribute rule to inject (Directive)
  embeds: EmbedSpec[];                // DATA: a token's content tokenized by another grammar
  hostDelimiters?: string[];          // DATA (foreign host): characters that delimit an attribute there (pug `( , )`)
  scopeSuffix: string;                // the attribute scopes' language suffix (today: `html.vue`)
}

const cc = (s: string) => s.replace(/[\\\]\[^-]/g, '\\$&');

export function deriveAttributeInjection(g: Grammar, inp: DeriveInput): { patterns: unknown[] } {
  const m = g.markup!;
  const tok = (n: string) => g.tokens.find(t => t.name === n) as TokenDecl;
  const ruleOf = (n: string) => g.rules.find(r => r.name === n);
  const assignTok = g.tokens.find(t => tokenPatternToRegex(t.pattern) === escapeRegex(m.attributeAssign ?? '='))?.name;
  const scopeOf = (t: string, within: string) =>
    (g.contextualScopes ?? []).find(c => c.token === t && c.within.includes(within))?.scope ?? tok(t).scope;
  const litScope = (v?: string) => v === undefined ? undefined : g.scopeOverrides.get(v)?.[0];
  const embedOf = (t: string, within: string) => inp.embeds.find(e => e.token === t && e.within === within);
  const ccDelim = (inp.hostDelimiters ?? []).map(cc).join('');
  const beforeAttr = `(?<=[\\s${cc(m.tagOpen)}${ccDelim}])`;
  const endAttr = `(?=[\\s${cc(m.closeMarker ?? '/')}${cc(m.tagClose)}${ccDelim}]|$)`;

  // An embedded token: a pattern `alt(seq(open, body, close), …)` → per branch (open)(body)(close),
  // the delimiters scoped as string punctuation, the body tokenized by the embed.
  const embedded = (t: TokenDecl, e: EmbedSpec, capture: boolean): Lowered => {
    const p = t.pattern as any;
    const branches = p.type === 'alt' ? p.items : [p];
    // A token with no open/body/close shape: its whole text is the embedded content.
    if (!branches.every((b: any) => b.type === 'seq' && b.items.length === 3)) {
      const re = tokenPatternToRegex(p);
      return capture ? { re: `(${re})`, caps: [{ name: e.scope, patterns: [{ include: e.include }] }] } : { re: `(?:${re})`, caps: [] };
    }
    const res: string[] = [], caps: Cap[] = [];
    for (const b of branches) {
      if (b.type !== 'seq' || b.items.length !== 3) throw new Error(`embed ${t.name}: branch is not open/body/close`);
      const [o, body, c] = b.items.map((x: any) => tokenPatternToRegex(x));
      if (!capture) { res.push(`${o}${body}${c}`); continue; }
      res.push(`(${o})(${body})(${c})`);
      // A delimiter's scope: the grammar's literal scope for it, else (a string token) string punctuation.
      const [ol, cl] = [b.items[0], b.items[2]].map((x: any) => typeof x === 'string' ? x : undefined);
      caps.push({ name: litScope(ol) ?? `punctuation.definition.string.begin.${inp.scopeSuffix}` }, { name: e.scope, patterns: [{ include: e.include }] }, { name: litScope(cl) ?? `punctuation.definition.string.end.${inp.scopeSuffix}` });
    }
    return { re: `(?:${res.join('|')})`, caps };
  };

  const lower = (x: RuleExpr, within: string, capture: boolean, stack: string[]): Lowered => {
    switch (x.type) {
      case 'seq': {
        const parts = x.items.map(i => ({ i, l: lower(i, within, capture, stack) }));
        let re = '';
        parts.forEach(({ i, l }, k) => {
          const isAssign = (y: RuleExpr) => y.type === 'ref' && y.name === assignTok;
          const ws = k > 0 && (isAssign(i) || isAssign(parts[k - 1].i)) ? '\\s*' : '';
          re += ws + l.re;
        });
        return { re, caps: parts.flatMap(p => p.l.caps) };
      }
      case 'alt': {
        const ls = x.items.map(i => lower(i, within, capture, stack));
        return { re: `(?:${ls.map(l => l.re).join('|')})`, caps: ls.flatMap(l => l.caps) };
      }
      case 'quantifier': {
        if (x.kind === '?') { const l = lower(x.body, within, capture, stack); return { re: `(?:${l.re})?`, caps: l.caps }; }
        const flat = lower(x.body, within, false, stack);
        const re = `(?:${flat.re})${x.kind}`;
        if (!capture) return { re, caps: [] };
        const inner = lower(x.body, within, true, stack);
        return { re: `(${re})`, caps: [{ patterns: [{ match: inner.re, captures: capObj(inner.caps) }] }] };
      }
      case 'group': return lower(x.body, within, capture, stack);
      case 'literal': {
        const s = litScope(x.value);
        return capture && s ? { re: `(${escapeRegex(x.value)})`, caps: [{ name: s }] } : { re: escapeRegex(x.value), caps: [] };
      }
      case 'ref': {
        const r = ruleOf(x.name);
        if (r) {
          if (stack.includes(r.name)) throw new Error(`rule ${r.name} is recursive: not regular, no single regex`);
          return lower(r.body, r.name, capture, [...stack, r.name]);
        }
        const t = tok(x.name);
        const e = embedOf(t.name, within);
        if (e) return embedded(t, e, capture);
        const re = tokenPatternToRegex(t.pattern);
        const s = scopeOf(t.name, within);
        return capture && s ? { re: `(${re})`, caps: [{ name: s }] } : { re: `(?:${re})`, caps: [] };
      }
      default: throw new Error(`unsupported rule element ${x.type}`);
    }
  };
  const capObj = (caps: Cap[]) => Object.fromEntries(caps.map((c, i) => [String(i + 1), c]));

  // One pattern per arm of the attribute rule. The value (an embedded token) may span lines, so an arm
  // is a region: `begin` = the arm (single line), and for a value left open at the line end, the
  // multi-line form of the embedded token's region is the region's inner pattern.
  const r = ruleOf(inp.rule)!;
  const arms = r.body.type === 'alt' ? r.body.items : [r.body];
  const patterns = arms.map(arm => {
    const l = lower(arm, r.name, true, [r.name]);
    return { begin: `${beforeAttr}${l.re}`, beginCaptures: capObj(l.caps), end: endAttr, patterns: multiLineValue(arm, r.name) };
  });
  return { patterns };

  // The embedded token's multi-line region (open delimiter … close delimiter), reached when the
  // single-line `begin` above matched only the head (the value continues on the next line).
  function multiLineValue(arm: RuleExpr, within: string): unknown[] {
    const out: unknown[] = [];
    const walk = (x: RuleExpr, w: string) => {
      if (x.type === 'ref') {
        const e = embedOf(x.name, w);
        if (e) {
          const p = tok(x.name).pattern as any;
          const opens = (p.type === 'alt' ? p.items : [p]).map((b: any) => tokenPatternToRegex(b.items[0]));
          const assign = assignTok ? `(${tokenPatternToRegex(tok(assignTok).pattern)})\\s*` : '';
          out.push({
            begin: `${assign}(${opens.join('|')})`,
            beginCaptures: { '1': { name: scopeOf(assignTok!, w) }, '2': { name: `punctuation.definition.string.begin.${inp.scopeSuffix}` } },
            end: '\\2', endCaptures: { '0': { name: `punctuation.definition.string.end.${inp.scopeSuffix}` } },
            contentName: e.scope, patterns: [{ include: e.include }],
          });
        }
      } else if ('items' in x) (x as any).items.forEach((i: RuleExpr) => walk(i, w));
      else if ('body' in x) walk((x as any).body, w);
    };
    walk(arm, within);
    return out;
  }
}
