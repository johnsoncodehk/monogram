// The nesting limit's prologue and epilogue (parser-ir.ts DepthPlan) as printed text, for the
// targets that print them inside the counted function itself (TS, Go). A counted function enters
// its level first thing and leaves it at every exit; its exits are the `return` statements the rule
// lowerings print, so the epilogue is put at each of them here, once, instead of in every lowering
// string. A return's value is computed BEFORE the level is left (a returned call is still inside
// it), so a call in the value is kept in a temporary. Why not the other spellings: a wrapper
// function around the body is a call more per level in Go (its inliner charges a call it cannot
// inline more than its budget) and a block more in TS (V8's block counts); a `defer` / `finally`
// is a call or a block more too. Rust prints a wrapper instead: its bodies end in tail expressions
// and `?` returns, and its `#[inline(always)]` wrapper costs what the in-body form does.

// One past the closing brace of the block whose `{` is at text[open], skipping string literals
// ("…", '…', `…`: a quote's escapes; a TS template's `${` is not printed in rule bodies) and
// counting braces in code only.
function blockEnd(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"' || c === "'" || c === '`') { i = quoteEnd(text, i); continue; }
    if (c === '/' && text[i + 1] === '/') { i = text.indexOf('\n', i); if (i < 0) return text.length; continue; }
    if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return i + 1;
  }
  throw new Error('depth-print: an unclosed block');
}
// The index of the closing quote of the literal opened at text[i].
function quoteEnd(text: string, i: number): number {
  const q = text[i]!;
  for (let j = i + 1; j < text.length; j++) {
    if (text[j] === '\\' && q !== '`') { j++; continue; }
    if (text[j] === q) return j;
  }
  throw new Error('depth-print: an unclosed string literal');
}

/**
 * The text with each counted function's body (found by its header `head(name)`, a function that
 * starts a line) entering a level first (`prologue`) and leaving it at each of its returns
 * (`ret(value, header)`: the statement that replaces `return value`), the returns of the function literals
 * inside it (`closure`: where one opens, a header the language's literal begins with) left alone.
 * A counted name whose header the text does not hold is the caller's to know: `names` returns the
 * ones found.
 */
export function depthFunctions(text: string, counted: ReadonlySet<string>, head: RegExp, prologue: (header: string) => string, ret: (value: string, header: string) => string, closure: RegExp | RegExp[]): { text: string; names: Set<string> } {
  const spans: { name: string; header: string; open: number; end: number }[] = [];
  const re = new RegExp(head.source, 'gm');
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    const name = m[1]!;
    if (!counted.has(name)) continue;
    const open = text.indexOf('{', m.index + m[0].length - 1);
    spans.push({ name, header: text.slice(m.index, open), open, end: blockEnd(text, open) });
  }
  let out = '', at = 0;
  const names = new Set<string>();
  for (const s of spans) {
    names.add(s.name);
    const body = text.slice(s.open + 1, s.end);
    // a target without function literals in rule bodies (closure: what one would look like) says so loudly when one appears
    if (Array.isArray(closure)) { const bad = closure.find((x) => x.test(body)); if (bad) throw new Error(`depth-print: ${s.name} holds a function literal (${bad}): its returns are not the function's`); }
    out += text.slice(at, s.open + 1) + prologue(s.header) + rewriteReturns(body, (v) => ret(v, s.header), Array.isArray(closure) ? null : closure);
    at = s.end;
  }
  return { text: out + text.slice(at), names };
}

// Each `return value` statement of a function body (its text after the opening brace), the
// returns of function literals inside it left as they are.
function rewriteReturns(body: string, ret: (value: string) => string, closure: RegExp | null): string {
  let out = '', at = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (c === '"' || c === "'" || c === '`') { i = quoteEnd(body, i); continue; }
    if (c === '/' && body[i + 1] === '/') { const e = body.indexOf('\n', i); i = e < 0 ? body.length : e; continue; }
    if (closure !== null && /[\s(,=:!&|{;]/.test(body[i - 1] ?? ' ')) {
      const m = closure.exec(body.slice(i, i + 64));
      if (m !== null && m.index === 0) { i = blockEnd(body, body.indexOf('{', i + m[0].length - 1)) - 1; continue; }
    }
    if (body.startsWith('return', i) && !/[\w$]/.test(body[i - 1] ?? ' ') && !/[\w$]/.test(body[i + 6] ?? ' ')) {
      // the value: up to the `;`, the line's end or the `}` that closes the statement's block, at depth 0
      let j = i + 6, depth = 0;
      for (; j < body.length; j++) {
        const d = body[j]!;
        if (d === '"' || d === "'" || d === '`') { j = quoteEnd(body, j); continue; }
        if (d === '(' || d === '[' || d === '{') depth++;
        else if (d === ')' || d === ']' || (d === '}' && depth > 0)) depth--;
        else if (depth === 0 && (d === ';' || d === '}' || d === '\n')) break;
      }
      const value = body.slice(i + 6, j).trim();
      if (value === '') throw new Error('depth-print: a return without a value in a counted function');
      out += body.slice(at, i) + ret(value);
      at = j;
      i = j - 1;
    }
  }
  return out + body.slice(at);
}
/** Whether a returned value is a constant or a local (no call: leaving the level before it is computed changes nothing). */
export const plainValue = (v: string): boolean => /^(?:-?\d+|true|false|None|null|[A-Za-z_$][\w$]*(?:\{\})?(?:\s*,\s*(?:-?\d+|true|false|[A-Za-z_$][\w$]*(?:\{\})?))*)$/.test(v);
/** A returned value's top-level parts (split at the commas outside brackets): a Go return of several values. */
export function valueParts(v: string): string[] {
  const out: string[] = [];
  let depth = 0, at = 0;
  for (let i = 0; i < v.length; i++) {
    const c = v[i]!;
    if (c === '"' || c === "'" || c === '`') { i = quoteEnd(v, i); continue; }
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    else if (c === ',' && depth === 0) { out.push(v.slice(at, i).trim()); at = i + 1; }
  }
  out.push(v.slice(at).trim());
  return out;
}
