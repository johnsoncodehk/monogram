// html's curated inputs, ONE list read by two gates: test/html-conformance.ts (the element tree of
// every well-formed fragment against parse5, and the verdicts) and test/portable-cases.ts (the
// portable parsers' accept / reject lists: verdict, CST and tokens against the interpreter).

// Curated WELL-FORMED HTML fragments (B-lite scope: proper nesting, explicit or
// self-closed/void tags), with a DOCTYPE only before the first element.
export const HTML_WELL_FORMED: string[] = [
  '<div></div>',
  '<div>hello</div>',
  '<div class="x" id="y">hi</div>',
  '<div class="a" data-n=5 disabled>hi</div>',
  '<p>a <b>bold</b> and <i>italic</i> c</p>',
  '<ul><li>one</li><li>two</li><li>three</li></ul>',
  '<section><h1>Title</h1><p>Body <a href="/x">link</a>.</p></section>',
  '<br/>',
  '<img src="a.png" alt="pic"/>',
  '<img src="a.png" alt="pic">',
  '<input type="text" placeholder="name" disabled>',
  '<p>line<br>break<br>here</p>',
  '<hr><hr>',
  '<meta charset="utf-8">',
  '<div><span>x</span><span>y</span></div>',
  '<table><tbody><tr><td>1</td><td>2</td></tr></tbody></table>',
  '<nav><a href="/">Home</a> | <a href="/about">About</a></nav>',
  '<button type="submit" class="btn btn-primary">Go</button>',
  '<div><p>nested <strong>deep <em>deeper</em></strong> text</p></div>',
  '<figure><img src="p.jpg"><figcaption>cap</figcaption></figure>',
  '<script>var a = 1 < 2 && b > 3;</script>',
  '<style>.a > .b { color: red; }</style>',
  '<div><!-- a comment --><p>x</p></div>',
  '<p>Price: $5 — 50% off (today)!</p>',
  '<custom-element data-x="1"><slot-content>hi</slot-content></custom-element>',
  // Well-formed (proper nesting, explicit tags). parse5 inserts an implied <tbody> the
  // source omits; the oracle now normalises that synthesised container away, so this is a
  // true source-structure match — not the "B-lite gap" it was previously misfiled as.
  '<table><tr><td>1</td></tr></table>',
  // Optional (omittable) end tags — valid HTML now parsed (markup.optionalEndTags): an
  // element closes implicitly at a trigger sibling start tag (or any ancestor end tag).
  '<ul><li>a<li>b</ul>',
  '<p>a<p>b<p>c',
  '<dl><dt>a<dd>b<dt>c<dd>d</dl>',
  '<select><option>a<option>b</select>',
  '<p>x<div>y</div>',
  // Bare `<` that does not open a tag is TEXT (WHATWG tag-open state: `<` only opens a tag
  // before `[a-zA-Z/!?]`). parse5 keeps these as text; Monogram now matches (was a throw).
  '<p>a < b</p>',
  '<p>5 < 3</p>',
  // A raw-text element (script/style/textarea/title) is NEVER self-closing: a trailing `/>` is
  // IGNORED and the body runs as raw-text to the close tag. parse5 makes a <script> with body
  // "body"; Monogram now matches (the lexer drops the `/`, the parser raw-texts the body).
  '<script src="x"/>body</script>',
  // Its close tag has the name whole; a longer one, or a quote after it, is body.
  '<textarea>a</textareax>b</textarea>', '<script>f("</script" + ">")</script\n>',
  // Tag names are ASCII case-insensitive (WHATWG §13.1.2): an end tag names its element in
  // any case.
  '<a></A>', '<Foo></foo>', '<a.B></a.b>', '<a-b></A-b>',
  '<DIV><Span>x</SPAN></div>',
  // …and so are the optional-end-tag names and their trigger siblings.
  '<UL><LI>a<li>b</Ul>',
  '<P>a<DIV>b</div>',
  // An optional-end element closed by an ANCESTOR's end tag, at each depth.
  '<ul><li>a</ul>',
  '<div><p>a</div>',
  '<table><tr><td>a<td>b<tr><td>c</table>',
  '<div><ul><li>a<p>b</ul></div>',
  // An optional end tag that IS written still closes its own element.
  '<ul><li>a</li><li>b</li></ul>',
  '<p>a</p><p>b</p>',
  // An optional-end element left open at the end of input.
  '<p>a',
  '<li>a<li>b',
  // An attribute name is any run of characters other than ASCII whitespace, `"`, `'`, `<`, `>`, `/`,
  // `=` and NUL (WHATWG §13.2.5.33 attribute name state: those end the name or are parse errors) —
  // not the tag-name pattern. Framework attribute syntaxes are ordinary HTML attribute names.
  '<a _b="1"></a>',
  '<a $b="1"></a>',
  '<a @click="x"></a>',
  '<a :x="1"></a>',
  '<a [p]="1"></a>',
  '<a (e)="1"></a>',
  '<a #r></a>',
  '<a *ngIf="x"></a>',
  '<a v-on:x.y="1"></a>',
  '<a b-c_d.e:f="1"></a>',
  '<a 1b="1" -c></a>',
  '<img _b=1 @c>',
  // A tag's name is WHATWG's tag-name state (§13.2.5.8): it runs from the letter after `<` or `</` to
  // ASCII whitespace, `/` or `>`, so a no-break space, `$`, `=` or a unit beyond ASCII is part of it.
  '<p\u00a0a>t</p\u00a0a>',
  '<a$b>t</a$b>',
  '<a=b>t</a=b>',
  '<x\u00e9>t</x\u00e9>',
  '<svg:rect></svg:rect>',
  '<p>t</p\t>',
  // A DOCTYPE (§13.2.5.53): `<!` and `doctype` in any case up to `>`, before the first element, after comments and
  // white space; its public and system identifiers quoted. parse5 keeps no node for it in a fragment.
  '<!DOCTYPE html><p>x</p>',
  '<!doctype html>\n<!-- c -->\n<div></div>',
  ' <!-- c --> <!DocType html PUBLIC "-//W3C//DTD HTML 4.01//EN" "http://www.w3.org/TR/html4/strict.dtd">\n<p>x</p>',
];

// MALFORMED: an end tag whose name is not its element's. Not in the well-formed language —
// every engine rejects. (Near misses of the accepted cases above: the name differs outright,
// is a strict prefix or extension of the open name, differs after a shared prefix, or the two
// end tags of properly opened elements are crossed.) parse5 cannot be the oracle for a verdict
// (it recovers from anything); the rule is the WHATWG syntax itself (html-conformance.ts, 3).
export const HTML_MALFORMED: string[] = [
  '<a></b>',
  '<aA></a>',
  '<aA> </a>',
  '<a></aA>',
  '<ab></ac>',
  '<div><span></div></span>',
  '<div><span>x</div>',
  '<a><b></a></b>',
  // An optional-end element does not take another element's end tag either: `</div>` and
  // `</span>` close nothing here.
  '<p>a</div>',
  '<div><p>a</span></div>',
  '<ul><li>a</ol>',
  // A non-optional element still requires its end tag.
  '<div>',
  '<div><span></div>',
  // A stray end tag.
  '</a>',
  '<p></p></p>',
  // An attribute name that the tokenizer reports as a parse error (§13.2.5.32 / §13.2.5.33):
  // `=` before the name (unexpected-equals-sign-before-attribute-name), a quote or `<` in it
  // (unexpected-character-in-attribute-name), NUL in it (unexpected-null-character).
  '<a ="1"></a>',
  '<a b"c="1"></a>',
  "<a b'c=\"1\"></a>",
  '<a b<c="1"></a>',
  '<a b\u0000c="1"></a>',
  // The close tag of a raw element without its end: the raw text goes on, and `</div>` is missing (total parsing ends the body
  // there: portable-recovery.ts REPAIR_CASES; the edit fuzzer types into these).
  '<div><textarea>a</te<p>b</p><i>c</i></div>',
  '<div><textarea>a</<p>b</p></div>',
  '<div><title>a</titles><p>b</p></div>',
  '<div><script>"</b>" + "</"</script\n<p>b</p></div>',
  // `</` opens an end tag only before a letter (§13.2.5.7 end tag open state; anything else but `>` is
  // invalid-first-character-of-tag-name: parse5 reads a bogus comment, which this grammar has no
  // token for), and the name is not trimmed: `</ p>`, `</\u00a0p>` close nothing; `<p\u00a0a>` is
  // not `p`, so `</p>` does not end it.
  '<p>t</ p>',
  '<p>t</\u00a0p>',
  '<p\u00a0a>t</p>',
  // A DOCTYPE after the first element or inside one is a parse error (§13.2.6.4.7, "in body": ignored).
  '<p>x</p><!DOCTYPE html>',
  '<div><!DOCTYPE html></div>',
];
