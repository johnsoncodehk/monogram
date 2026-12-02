// node html-inputs.ts <out dir>: the profile's HTML inputs, generated from the repository's own text
// (nothing fetched, no third-party file): the docs and sources of one pinned commit of this
// repository, read with `git show`, so the inputs do not move when the repository does and a
// number recorded today stays comparable with one recorded later (the same reason gen-tm.ts and
// typescript.ts are read at 2632c2c). Three inputs, one per kind of page, because the lexer and
// the parser spend their work differently on each:
//   html-text.html   text and attributes: every docs/*.md as sections of headings, paragraphs
//                    (inline code, links, entities), lists and preformatted text, each element with
//                    class / id / data-* attributes. Many tokens, short text runs.
//   html-raw.html    raw-text elements: the sources as <script> bodies, a stylesheet per doc as a
//                    <style> body, docs as <textarea> bodies and long <title>s, between a few
//                    ordinary elements. Few tokens, long raw-text runs the lexer scans for the close tag.
//   html-dense.html  small elements: tables of the docs' words, one cell per word, with attributes,
//                    comments and void elements. Many nodes per byte, almost no text.
// Writes the three files into <out dir> and checks that the interpreter (html.ts) accepts each: an
// input it rejects fails here, not as a silent REJECT row in the profile.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createParser } from '../../src/interpreter/interpreter.ts';

// The commit the texts are read from (master at the time the inputs were added).
const PIN = 'ac1c16cba5f2452318083e54b10ece7459739059';
const git = (...a: string[]) => execFileSync('git', a, { encoding: 'utf8', maxBuffer: 1 << 26 });
const at = (path: string) => git('show', `${PIN}:${path}`);
const docs = git('ls-tree', '--name-only', PIN, 'docs/').split('\n').filter((f) => f.endsWith('.md')).sort();
const SOURCES = ['src/emit.ts', 'src/api.ts', 'src/cli.ts', 'src/algo-ts.ts', 'src/shape.ts', 'src/targets/target-go.ts', 'src/interpreter/interpreter.ts', 'html.ts', 'typescript.ts'];

// Each input is a few hundred KB: the Go parse costs about 3x the Rust one under Callgrind (run.sh).
const SCRIPT_BYTES = 40_000, TEXTAREA_BYTES = 12_000, DENSE_LINES = 90;
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const attr = (s: string) => esc(s).replace(/"/g, '&quot;');
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'x';
// A raw-text element ends at the first `</name` (any case): break each one the text contains.
const raw = (s: string, tag: string) => s.replace(new RegExp(`</(${tag})`, 'gi'), '<\\/$1');

// Inline markdown: `code`, [text](href), the rest text.
function inline(s: string): string {
  let out = '', i = 0;
  const re = /`([^`]+)`|\[([^\]]+)\]\(([^)\s]+)\)/g;
  for (let m; (m = re.exec(s)); i = re.lastIndex) {
    out += esc(s.slice(i, m.index));
    out += m[1] !== undefined ? `<code class="c">${esc(m[1])}</code>` : `<a href="${attr(m[3]!)}" title="${attr(m[2]!)}" class="ln" rel="noopener">${esc(m[2]!)}</a>`;
  }
  return out + esc(s.slice(i));
}

function text(): string {
  const out: string[] = ['<main class="docs" id="top">'];
  let n = 0;
  for (const d of docs) {
    const base = d.replace(/^docs\/|\.md$/g, '');
    out.push(`<section id="${slug(base)}" class="doc" data-src="${attr(d)}" data-lines="">`);
    let list = false, pre = false, para: string[] = [];
    const flush = () => { if (para.length) { out.push(`<p class="para" data-n="${n++}">${inline(para.join(' '))}</p>`); para = []; } };
    const closeList = () => { if (list) { out.push('</ul>'); list = false; } };
    for (const line of at(d).split('\n')) {
      if (pre) { if (/^```/.test(line)) { out.push('</pre>'); pre = false; } else out.push(esc(line)); continue; }
      let m: RegExpMatchArray | null;
      if (/^```/.test(line)) { flush(); closeList(); out.push(`<pre class="code" data-n="${n++}">`); pre = true; }
      else if ((m = line.match(/^(#{1,6}) (.*)/))) { flush(); closeList(); out.push(`<h${m[1]!.length} id="${slug(base)}-${slug(m[2]!)}-${n++}" class="h">${inline(m[2]!)}</h${m[1]!.length}>`); }
      else if ((m = line.match(/^\s*[-*] (.*)/))) { flush(); if (!list) { out.push('<ul class="list">'); list = true; } out.push(`<li class="item" data-n="${n++}">${inline(m[1]!)}</li>`); }
      else if (line.trim() === '') { flush(); closeList(); }
      else if (!/^\s*\|/.test(line)) para.push(line.trim());
    }
    flush(); closeList(); if (pre) out.push('</pre>');
    out.push('</section>');
  }
  out.push('</main>');
  return out.join('\n') + '\n';
}

function rawText(): string {
  const out: string[] = [];
  out.push(`<title>${raw(docs.map((d) => at(d).split('\n')[0]!.replace(/^#+ */, '')).join(' | '), 'title')}</title>`);
  SOURCES.forEach((f, i) => {
    out.push(`<div class="unit" id="u${i}"><h2>${esc(f)}</h2>`);
    out.push(`<script type="text/plain" data-src="${attr(f)}">${raw(at(f).slice(0, SCRIPT_BYTES), 'script')}</script>`);
    out.push('</div>');
  });
  for (const d of docs) {
    const body = at(d).slice(0, TEXTAREA_BYTES);
    const css = body.split('\n').filter((l) => /^#{1,6} /.test(l)).map((l, i) =>
      `.${slug(l)}-${i} > p:nth-child(${i % 7 + 1}) { margin: ${i % 5}px ${i % 11}px; color: #${((i * 2654435761) >>> 8).toString(16).padStart(6, '0').slice(0, 6)}; }\n@media (min-width: ${300 + i * 7}px) { .${slug(l)}-${i} { display: block; } }`).join('\n');
    out.push(`<style media="all">${raw(css, 'style')}</style>`);
    out.push(`<textarea name="${attr(slug(d))}" rows="40" cols="80">${raw(body, 'textarea')}</textarea>`);
  }
  return out.join('\n') + '\n';
}

function dense(): string {
  const out: string[] = ['<table class="w">'];
  let n = 0;
  for (const d of docs) {
    out.push(`<!-- ${esc(d).replace(/--/g, '-')} -->`, `<tbody id="t-${slug(d)}">`);
    for (const line of at(d).split('\n').slice(0, DENSE_LINES)) {
      const words = line.split(/\s+/).filter(Boolean).slice(0, 6);
      if (!words.length) { out.push('<tr class="gap"><td colspan="8"><br></td></tr>'); continue; }
      out.push(`<tr class="r${n % 2}" data-n="${n++}">` + words.map((w, i) => `<td class="c${i}"><span title="${attr(w)}">${esc(w)}</span></td>`).join('') + '<td><hr><img src="i.png" alt=""></td></tr>');
    }
    out.push('</tbody>');
  }
  out.push('</table>');
  return out.join('\n') + '\n';
}

// The three inputs by file name; also read by test/alloc-work.ts.
export function htmlInputs(): Record<string, string> {
  return { 'html-text.html': text(), 'html-raw.html': rawText(), 'html-dense.html': dense() };
}

if (import.meta.main) {
  const [out] = process.argv.slice(2);
  if (!out) throw new Error('usage: html-inputs.ts <out dir>');
  mkdirSync(out, { recursive: true });
  const { parse } = createParser((await import('../../html.ts')).default);
  for (const [name, src] of Object.entries(htmlInputs())) {
    try { parse(src); } catch (e) { throw new Error(`${name}: html.ts rejects it: ${(e as Error).message}`); }
    writeFileSync(`${out}/${name}`, src);
    console.log(`${name}: ${Buffer.byteLength(src)} bytes, ${src.split('\n').length} lines, from ${PIN.slice(0, 7)}`);
  }
}
