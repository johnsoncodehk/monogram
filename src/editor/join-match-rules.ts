// One rule for a run of match rules. A TextMate engine asks every rule of a list for its next match, at every token: a
// list of 100 rules costs 100 searches. Rules that stand beside each other in a list and only match (no region) are one
// rule here, `(first)|(?:second)|…`, each with the captures that give its own scopes. The engine takes the leftmost match
// and, of two at one place, the earlier rule; the leftmost match of the joined rule and its earlier alternative are the
// same two, so every character keeps its scopes.
//
// Joined are rules that start alike, all with a word character or all with another: Oniguruma looks for the first
// characters of a pattern before it tries it, and `(>>>=)|…|([a-z]+)` is tried whole at every word (24% more work on
// JavaScript than with the operators and the names apart).
//
// To find the rule a scope comes from: docs/HIGHLIGHTERS.md. `generateTmRules` gives the grammar with every rule by itself.
//
// The pass reads the finished rule lists and knows no language: what a rule means is not asked, only how its pattern is
// written (`read`).

interface Capture { name?: string; patterns?: unknown[] }
interface Rule { match?: string; name?: string; captures?: Record<string, Capture>; include?: string; patterns?: Rule[] }
interface Rules { patterns: unknown[]; repository: Record<string, unknown> }

// What joining reads of an Oniguruma pattern. `groups`: its capture groups in order, where each opens and whether it is inside a lookaround.
// `starts`: the kinds of character a match can start with, `w` a word character (also `$` and all beyond ASCII), `o`
// another; `ow` when it can be empty. It decides cost, never what is matched.
interface Pattern { groups: { at: number; look: boolean }[]; starts: string }

// undefined: the pattern has something that means another thing inside a larger pattern (a group called by its number or
// name, an anchor to the last match, `\K`, a free-spacing pattern, whose comment would run over what follows it).
function read(re: string): Pattern | undefined {
  if (/\\[1-9GAzZKkg]|\(\?(?:<[^=!]|'|[a-z-]*x)/.test(re.replace(/\\\\/g, '  '))) return undefined;
  const groups: Pattern['groups'] = [], other = 'o', word = 'w', either = 'ow';
  const kind = (c: string) => (/[\w$]/.test(c) || c > '\x7f' ? word : other);
  let i = 0;
  // after a `\`: the kinds of the escape
  const escape = (): string => {
    const c = re[i++];
    if (/[pPx]/.test(c)) { if (re[i] === '{') i = re.indexOf('}', i) + 1; else i += 2; return c === 'p' ? word : either; }
    return /[wdh]/.test(c) ? word : /[WDSH]/.test(c) ? either : other;
  };
  // after a `[`
  const members = (): string => {
    const not = re[i] === '^';
    if (not) i++;
    let s = '';
    while (re[i] !== ']') {
      const c = re[i++];
      if (c === '\\') s += escape();
      else if (c === '[' && re[i] === ':') { s += re.startsWith(':space:', i) || re.startsWith(':punct:', i) ? other : word; i = re.indexOf(':]', i) + 2; }
      else s += c === '[' ? members() : kind(c);
    }
    i++;
    return not ? either : s;
  };
  // the alternatives up to a `)` or the end: what they start with, and whether one can be empty
  const alternatives = (look: boolean): { starts: string; empty: boolean } => {
    let starts = '', empty = false;
    for (;;) {
      let first = true;   // nothing read yet that takes a character
      while (i < re.length && re[i] !== ')' && re[i] !== '|') {
        const c = re[i++];
        let s = '', none = false;
        if (c === '(') {
          const open = /^\?(?:<?[=!]|[:>~]|[a-z-]*:?)/.exec(re.slice(i))?.[0] ?? '', around = /[=!]$/.test(open);
          if (!open) groups.push({ at: i - 1, look });
          i += open.length;
          const inner = alternatives(look || around);
          i++;
          s = around ? '' : inner.starts;
          none = around || inner.empty;
        } else if (c === '[') s = members();
        else if (c === '\\') { if (/[bB]/.test(re[i])) { i++; none = true; } else s = escape(); }
        else if (c === '^' || c === '$') none = true;
        else s = c === '.' ? either : kind(c);
        const times = /^(?:[*+?]|\{(\d*)(?:,\d*)?\})[?+]?/.exec(re.slice(i));
        if (times) { i += times[0].length; none ||= /^[*?]/.test(times[0]) || (times[1] !== undefined && !+times[1]); }
        if (first) starts += s;
        first &&= none;
      }
      empty ||= first;
      if (re[i] !== '|') return { starts, empty };
      i++;
    }
  };
  const { starts, empty } = alternatives(false);
  if (i !== re.length) throw new Error(`a TextMate pattern that cannot be read, at ${i}: ${re}`);
  return { groups, starts: empty ? either : [other, word].filter(k => starts.includes(k)).join('') };
}

/** Whether whatever a pattern matches begins with a word character, and it can stand inside a larger pattern. */
export const beginsWithWord = (re: string): boolean => read(re)?.starts === 'w';

const FIELDS = new Set(['match', 'name', 'captures']);

// The pattern of a rule that can be joined: it only matches, no scope is built from its text (`$1`), and none of its
// captures reaches outside the match (one inside a lookahead is drawn over text the rule does not hold).
function joinable(rule: Rule | undefined): Pattern | undefined {
  if (rule?.match === undefined || rule.match === '(?!)' || Object.keys(rule).some(k => !FIELDS.has(k))) return undefined;
  if (JSON.stringify([rule.name, Object.values(rule.captures ?? {}).map(c => c.name)]).includes('$')) return undefined;
  const pattern = read(rule.match);
  return pattern === undefined || Object.keys(rule.captures ?? {}).some(n => pattern.groups[+n - 1]?.look) ? undefined : pattern;
}

function joined(run: { rule: Rule; pattern: Pattern }[]): Rule {
  const captures: Record<string, Capture> = {};
  const matches: string[] = [];
  let at = 0;
  for (const { rule, pattern } of run) {
    const { 0: whole, ...inner }: Record<string, Capture | undefined> = rule.captures ?? {}, name = [rule.name, whole?.name].filter(n => n !== undefined).join(' ');
    // Every capture group of the pattern costs at each match, so there is one for the text of a rule only when the rule names all of it,
    // and a group of the rule that gives no scope captures nothing here (`read` refuses a pattern that refers to one).
    const held = !!(name || whole?.patterns);
    if (held) captures[++at] = { ...(name ? { name } : {}), ...(whole?.patterns ? { patterns: whole.patterns } : {}) };
    let text = '', from = 0;
    pattern.groups.forEach((g, i) => {
      const c = inner[i + 1];
      if (c) captures[++at] = c;
      else { text += `${rule.match!.slice(from, g.at + 1)}?:`; from = g.at + 1; }
    });
    matches.push(`(${held ? '' : '?:'}${text}${rule.match!.slice(from)})`);
  }
  return { match: matches.join('|'), captures };
}

// `keep`: the repository keys another grammar may include by name. `whole`: every run of a list is joined, and the text of
// a rule stands in as many joined rules as it has different neighbours; without it, only rules that have the same
// neighbour in every list are, so that each text still stands once and the grammar only gets smaller.
// `runOf`: what a rule's producer says the joined run it stands in is. A joined rule whose parts all say the same is that;
// else it is named by the keys of its first and last part.
export function joinMatchRules<T extends Rules>(tm: T, keep: Set<string>, whole: boolean, runOf: (rule: Rule) => string | undefined): T {
  const out: T = JSON.parse(JSON.stringify(tm)), repo = out.repository as Record<string, Rule>;
  const lists: { patterns: Rule[] }[] = [];
  const visit = (x: unknown): void => {
    if (!x || typeof x !== 'object') return;
    Object.values(x).forEach(visit);
    if (!Array.isArray(x) && Array.isArray((x as Rule).patterns)) lists.push(x as { patterns: Rule[] });
  };
  visit(out);
  const idOf = (item: Rule | undefined) => (item === undefined ? '' : JSON.stringify(item));
  const rules = new Map<string, { key?: string; rule: Rule; pattern: Pattern; before: Set<string>; after: Set<string> }>();
  for (const { patterns } of lists) patterns.forEach((item, i) => {
    const id = idOf(item), key = item.include?.startsWith('#') ? item.include.slice(1) : undefined, rule = key === undefined ? item : repo[key];
    let r = rules.get(id);
    if (!r) {
      const pattern = joinable(rule);
      if (!pattern) return;
      rules.set(id, r = { ...(key !== undefined ? { key } : {}), rule, pattern, before: new Set(), after: new Set() });
    }
    r.before.add(idOf(patterns[i - 1]));
    r.after.add(idOf(patterns[i + 1]));
  });
  const freed = new Set<string>();
  for (const list of lists) {
    const runs: Rule[][] = [];
    for (const item of list.patterns) {
      const a = rules.get(idOf(runs.at(-1)?.at(-1))), b = rules.get(idOf(item));
      if (a && b && a.pattern.starts === b.pattern.starts && (whole || (a.after.size === 1 && b.before.size === 1))) runs.at(-1)!.push(item);
      else runs.push([item]);
    }
    list.patterns = runs.map(run => {
      if (run.length === 1) return run[0];
      const parts = run.map(item => rules.get(idOf(item))!);
      const runs = new Set(parts.map(p => runOf(p.rule))), [common] = runs, first = parts[0].key, last = parts.at(-1)!.key;
      for (const { key } of parts) if (key !== undefined) freed.add(key);
      const role = (runs.size === 1 ? common : undefined) ?? (first !== undefined && last !== undefined ? `${first}-to-${last}` : undefined);
      return { ...joined(parts), ...(role !== undefined ? { role } : {}) };
    });
  }
  // a rule that stood in joined runs only
  const left = JSON.stringify(out);
  for (const k of freed) if (!keep.has(k) && !left.includes(`"#${k}"`)) delete repo[k];
  return out;
}
