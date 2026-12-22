// The XML oracle: expat (Python's standard `pyexpat`, on the CI image), the parser behind most XML
// tools, and the same EVENTS read off our tree. Used by test/xml-conformance.ts.
// A document is decoded here (its encoding declaration is a fact of the bytes, not of the text a grammar reads); expat
// gets the text as UTF-8.
import { execFileSync } from 'node:child_process';
import type { CstNode, CstLeaf } from '../src/interpreter/interpreter.ts';

const PYTHON = process.env.MONOGRAM_PYTHON ?? 'python3';
/** One construct of a document in source order: its kind, its offset (UTF-16 units) and its strings. */
export type XmlEvent = [kind: string, at: number, ...parts: string[]];
export interface Verdict { ok: boolean; error?: string; events: XmlEvent[] }

const SCRIPT = `
import sys, json, pyexpat
out = []
for text in json.load(sys.stdin):
    ev = []
    data = text.encode('utf-8', 'surrogatepass')
    p = pyexpat.ParserCreate('utf-8')
    p.ordered_attributes = True; p.specified_attributes = True; p.buffer_text = False
    at = lambda: p.CurrentByteIndex
    p.StartElementHandler = lambda n, a: ev.append(['start', at(), n] + a)
    p.EndElementHandler = lambda n: ev.append(['end', at(), n])
    p.ProcessingInstructionHandler = lambda t, d: ev.append(['pi', at(), t, d])
    p.CommentHandler = lambda d: ev.append(['comment', at(), d])
    p.StartCdataSectionHandler = lambda: ev.append(['cdata', at()])
    p.EndCdataSectionHandler = lambda: ev.append(['cdend', at()])
    p.CharacterDataHandler = lambda d: ev.append(['text', at(), d])
    p.StartDoctypeDeclHandler = lambda n, s, u, i: ev.append(['doctype', at(), n])
    p.EndDoctypeDeclHandler = lambda: ev.append(['dtend', at()])
    p.XmlDeclHandler = lambda v, e, s: ev.append(['xml', at(), v or '', e or ''])
    # the events come from another parser than the verdict: with a default handler, expat hands an entity reference over
    # instead of its replacement text
    q = pyexpat.ParserCreate('utf-8')
    try:
        q.Parse(data, True); r = {'ok': True}
    except pyexpat.ExpatError as e:
        r = {'ok': False, 'error': pyexpat.ErrorString(e.code)}
    if r['ok']:
        p.DefaultHandler = lambda d: ev.append(['text', at(), d]) if d[0] == '&' else None
        p.Parse(data, True)
    r['events'] = ev; out.append(r)
sys.stdout.write(json.dumps({'version': pyexpat.EXPAT_VERSION, 'results': out}))
`;

/** expat's verdict and events on each text, and its version. */
export function expat(texts: string[]): { version: string; results: Verdict[] } {
  return JSON.parse(execFileSync(PYTHON, ['-I', '-c', SCRIPT], { input: JSON.stringify(texts), maxBuffer: 1 << 30, encoding: 'utf8' }));
}

/** The text of an XML entity's bytes, or null where they are not text in the encoding they declare. */
export function decodeXml(bytes: Uint8Array): string | null {
  const b = bytes, latin = Buffer.from(b.subarray(0, 200)).toString('latin1');
  const enc = b[0] === 0xff && b[1] === 0xfe ? 'utf-16le' : b[0] === 0xfe && b[1] === 0xff ? 'utf-16be'
    : b[0] === 0x3c && b[1] === 0 ? 'utf-16le' : b[0] === 0 && b[1] === 0x3c ? 'utf-16be'
    : /^(?:\xef\xbb\xbf)?<\?xml[^>]*?\sencoding\s*=\s*["']([A-Za-z][\w.-]*)["']/.exec(latin)?.[1] ?? 'utf-8';
  try { return new TextDecoder(enc, { fatal: true }).decode(b); } catch { return null; }
}

const PREDEFINED: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
const resolve = (ref: string): string => ref.startsWith('&#') ? String.fromCodePoint(ref[2] === 'x' ? parseInt(ref.slice(3, -1), 16) : +ref.slice(2, -1)) : PREDEFINED[ref.slice(1, -1)] ?? ref;
const lines = (s: string) => s.replace(/\r\n?/g, '\n');

/** The events of our tree. */
export function treeEvents(root: CstNode, src: string): XmlEvent[] {
  const out: XmlEvent[] = [];
  const walk = (n: CstNode): void => {
    if (n.rule === 'Element') {
      const kids = n.children, names = kids.filter((k): k is CstLeaf => 'tokenType' in k && k.tokenType === 'Name');
      const attrs = kids.filter((k): k is CstNode => 'children' in k && k.rule === 'Attr').flatMap((a) => {
        const nm = a.children[0] as CstLeaf, val = (a.children[1] as CstNode).children[1] as CstLeaf;   // [AttrName, Value ['=', AttrValue]]
        return [src.slice(nm.offset, nm.end), lines(src.slice(val.offset + 1, val.end - 1)).replace(/[\t\n]/g, ' ').replace(/&[^;]*;/g, resolve)];
      });
      const name = (l: CstLeaf) => src.slice(l.offset, l.end);
      out.push(['start', n.offset, name(names[0]), ...attrs]);
      for (const k of kids) if ('children' in k && k.rule !== 'Attr') walk(k);
      // expat reports the end of an empty-element tag at the tag's start or end (its version decides): the name only
      if (names[1]) out.push(['end', names[1].offset - 2, name(names[1])]); else out.push(['end', -1, name(names[0])]);
      return;
    }
    for (const k of n.children) {
      if ('children' in k) { walk(k); continue; }
      const t = src.slice(k.offset, k.end);
      switch (k.tokenType) {
        case 'Comment': out.push(['comment', k.offset, lines(t.slice(4, -3))]); break;
        case 'PI': { const m = /^<\?([^\s?]+)\s*([^]*)\?>$/.exec(t)!; out.push(['pi', k.offset, m[1], lines(m[2])]); break; }
        case 'CData': out.push(['cdata', k.offset]); if (t.length > 12) out.push(['text', k.offset + 9, lines(t.slice(9, -3))]); out.push(['cdend', k.end - 3]); break;
        case 'XMLDecl': out.push(['xml', k.offset, /version\s*=\s*.([\d.]+)/.exec(t)![1], /encoding\s*=\s*.([\w.-]+)/.exec(t)?.[1] ?? '']); break;
        case 'Doctype': out.push(['doctype', k.offset, /^<!DOCTYPE\s+([^\s[>]+)/.exec(t)![1]]); break;
        case 'Reference': out.push(['text', k.offset, resolve(t)]); break;
        case 'Text': case 'Blank': out.push(['text', k.offset, lines(t)]); break;
      }
    }
  };
  walk(root);
  return out;
}

/** Events in the form the two sides are compared in: text runs joined (the split into runs is each parser's own), no text
 * outside the document element, no offset where expat's is not the construct's start; expat's byte offsets as UTF-16 ones. */
export function normalize(events: XmlEvent[], src: string, bytes: boolean): string[] {
  let map: Int32Array | undefined;
  if (bytes && /[^\0-\x7f]/.test(src)) {
    map = new Int32Array(Buffer.byteLength(src) + 1); let b = 0;
    for (let i = 0; i < src.length;) { const c = src.codePointAt(i)!, u = c > 0xffff ? 2 : 1, n = c < 0x80 ? 1 : c < 0x800 ? 2 : c > 0xffff ? 4 : 3; map[b] = i; b += n; i += u; }
    map[b] = src.length;
  }
  const out: string[] = []; let depth = 0, text = '', inDoctype = false;
  const flush = () => { if (text && depth) out.push(`text ${JSON.stringify(text)}`); text = ''; };
  for (const [k, at0, ...s] of events) {
    if (k === 'doctype') inDoctype = true;
    if (k === 'dtend') { inDoctype = false; continue; }
    if (k === 'start') inDoctype = false;
    if (inDoctype && k !== 'doctype') { if (bytes) continue; inDoctype = false; }
    if (k === 'text') { text += s[0]; continue; }
    flush();
    if (k === 'end') { depth--; out.push(`end ${s[0]}`); continue; }
    const at = map ? map[at0] : at0;
    if (k === 'start') depth++;
    // expat reports a doctype where its external id or subset begins
    out.push(`${k} ${k === 'doctype' ? '' : at} ${JSON.stringify(s)}`);
  }
  return out;
}

/** The first event two normalized lists differ in, or null. What the declarations of a document decide is not compared, a
 * grammar does not read them: the text of an entity in an attribute value, and, under an ATTLIST, a value's white space. */
export function firstDifference(ours: string[], expats: string[], src: string): string | null {
  const attlist = /<!ATTLIST/.test(src);
  const parse = (e: string): string[] => JSON.parse(e.slice(e.indexOf(' ', 6) + 1));
  const same = (a: string, b: string): boolean => {
    if (a === b) return true;
    if (!a.startsWith('start ') || !b.startsWith('start ') || a.split(' ')[1] !== b.split(' ')[1]) return false;
    const x = parse(a), y = parse(b), trim = (v: string) => (attlist ? v.replace(/ +/g, ' ').trim() : v);
    return x.length === y.length && x.every((v, i) => (i && i % 2 === 0 && /&[^#;\s]+;/.test(v)) || trim(v) === trim(y[i]));
  };
  for (let i = 0; i < Math.max(ours.length, expats.length); i++) if (ours[i] === undefined || expats[i] === undefined || !same(ours[i], expats[i])) return `ours ${ours[i]?.slice(0, 120)} | expat ${expats[i]?.slice(0, 120)}`;
  return null;
}
