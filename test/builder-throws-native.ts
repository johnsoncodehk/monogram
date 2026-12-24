// The Go and Rust programs of test/builder-throws.ts: a document's builder panics at its n-th call inside an edit, for every n until the edit
// has fewer calls, and the caller catches it (recover, catch_unwind). The document then has the new text. In Go the next read parses that text
// again; in Rust, where a read has the document shared, every read but the text's panics until the next edit, also one of nothing. What is then
// read must be a fresh document's of that text, at once and after another edit, never the tree of the text before.
//
// Each program is the emitted parser with this file's harness and the texts. It prints a line per wrong answer and the number of panics last.
const lit = (s: string): string => JSON.stringify(s);   // (ASCII texts: a JSON string is a Go and a Rust literal)

export const throwsRust = (texts: readonly string[]): string => `
thread_local! { static FUSE: std::cell::Cell<i64> = const { std::cell::Cell::new(0) }; }
fn fuse(n: i64) { FUSE.with(|f| f.set(n)); }
fn hit() { FUSE.with(|f| { f.set(f.get() - 1); if f.get() == 0 { panic!("the caller's builder"); } }); }
#[derive(Default)]
struct Fused { inner: CstBuilder }
impl Builder for Fused {
    type H = i32;
    const SUPPORTS_SHIFT: bool = true;
    fn dummy_h() -> i32 { 0 }
    fn shift(&mut self, h: i32, bd: isize, td: isize) -> i32 { hit(); Builder::shift(&mut self.inner, h, bd, td) }
    fn should_reclaim(&self, root: i32, baseline: usize) -> bool { Builder::should_reclaim(&self.inner, root, baseline) }
    fn arena_len(&self) -> usize { Builder::arena_len(&self.inner) }
    fn root_kid_at(&self, root: i32, idx: usize) -> i32 { Builder::root_kid_at(&self.inner, root, idx) }
    fn rule_id_of(&self, h: i32) -> u16 { Builder::rule_id_of(&self.inner, h) }
    fn validate_entries(&self, e: &[EntryMeta], root: i32, t: &[Tok]) { Builder::validate_entries(&self.inner, e, root, t) }
    fn checkpoint(&self) -> (usize, usize) { self.inner.checkpoint() }
    fn restore(&mut self, ck: (usize, usize)) { self.inner.restore(ck) }
    fn leaf(&mut self, scratch: &mut Vec<i32>, tt: u16, ti: u32, off: u32, end: u32) -> bool { hit(); self.inner.leaf(scratch, tt, ti, off, end) }
    fn finish(&mut self, scratch: &mut Vec<i32>, sb: usize, rule_id: u16, fallback_off: u32, tok_start: u32, tok_end: u32, toks: &[Tok]) -> (i32, u32, bool) {
        hit(); self.inner.finish(scratch, sb, rule_id, fallback_off, tok_start, tok_end, toks)
    }
    fn node(&mut self, scratch: &mut Vec<i32>, sb: usize, rule_id: u16, off: u32, end: u32, tok_start: u32, tok_end: u32) {
        hit(); self.inner.node(scratch, sb, rule_id, off, end, tok_start, tok_end)
    }
    fn span_of(&self, h: i32, toks: &[Tok]) -> (u32, u32) { self.inner.span_of(h, toks) }
    fn head_span(&self, h: i32, toks: &[Tok]) -> (u32, u32) { self.inner.head_span(h, toks) }
    fn tok_range(&self, h: i32) -> (u32, u32) { self.inner.tok_range(h) }
    fn toks(&self) -> Option<&Vec<Tok>> { self.inner.toks() }
    fn toks_mut(&mut self) -> Option<&mut Vec<Tok>> { self.inner.toks_mut() }
}
fn read(d: &Doc<Fused>) -> String {
    format!("{:?} {:?}", d.root_handle().map(|h| cst_json_with(&d.builder().inner, h)), d.lex_error().map(|e| e.to_string()))
}
fn caught<T>(f: impl FnOnce() -> T) -> Option<T> { std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)).ok() }
fn same(d: &Doc<Fused>, at: &str) {
    let (got, want) = (caught(|| read(d)), read(&Doc::new_with(d.text().to_string(), Fused::default())));
    if got.as_ref() != Some(&want) { println!("{}: {:?} instead of {}", at, got, want); }
    if let Some(a) = d.alignment() { if a.stream_eq != Some(true) { println!("{}: the tokens are not a fresh lex's", at); } }
}
fn main() {
    std::panic::set_hook(Box::new(|_| {}));
    let e = |start: usize, end: usize, text: &str| Edit { start, end, text: text.into() };
    let mut throws = 0;
    for text in [${texts.map(lit).join(', ')}] { for kind in 0..3 { for n in 1.. {
        let len = text.len();
        let first = match kind { 0 => vec![e(len / 2, len / 2, " ")], 1 => vec![e(len, len, "\\n"), e(0, 0, "\\n")], _ => vec![e(len, len, "\\u{1}")] };
        let mut d = Doc::new_with(text.to_string(), Fused::default());
        d.set_validate(true);
        fuse(n);
        if caught(|| d.edit(&first)).is_some() { fuse(0); break; }
        throws += 1;
        let at = format!("{:?}, edit {}, call {}", text, kind, n);
        if d.text() == text { println!("{}: the text is not the edited one", at); }
        if caught(|| d.root_handle()).is_some() || caught(|| d.lex_error().is_some()).is_some() || caught(|| d.builder().arena_len()).is_some() || d.alignment().is_some() { println!("{}: a read answers", at); }
        if throws % 3 == 0 { fuse(1); if caught(|| d.edit(&[])).is_some() { println!("{}: the second panic is not handed on", at); } }
        fuse(0);
        if throws % 3 != 1 { if caught(|| d.edit(&[])).is_none() { println!("{}: the edit of nothing panics", at); } same(&d, &format!("{}, then an edit of nothing", at)); }
        for (start, ins) in [(1, " "), (len, "\\n")] { if caught(|| d.edit(&[e(start, start, ins)])).is_none() { println!("{}: an edit at {} panics", at, start); } same(&d, &format!("{}, then an edit at {}", at, start)); }
    } } }
    println!("{}", throws);
}
`;

export const throwsGo = (texts: readonly string[]): string => `package main

import (
	"fmt"
	"strings"
)

type fused struct {
	Nodes []Node
	Kids  []int32
}

var fuse int

func (b *fused) as(f func(*CstBuilder)) {
	cb := &CstBuilder{Nodes: b.Nodes, Kids: b.Kids}
	f(cb)
	b.Nodes, b.Kids = cb.Nodes, cb.Kids
}
func hit() {
	if fuse--; fuse == 0 { panic("the caller's builder") }
}
func (b *fused) Checkpoint() (nb, kb int) { return len(b.Nodes), len(b.Kids) }
func (b *fused) Restore(nb, kb int)       { b.Nodes = b.Nodes[:nb]; b.Kids = b.Kids[:kb] }
func (b *fused) Leaf(scratch *[]int32, ttId uint16, tokIdx, off, end uint32) bool {
	hit()
	*scratch = append(*scratch, encodeLeaf(tokIdx, uint8(ttId)))
	return true
}
func (b *fused) Finish(scratch *[]int32, sb int, ruleId uint16, fallbackOff, tokStart, tokEnd uint32, toks []Tok) (h int32, off uint32, ok bool) {
	hit()
	b.as(func(cb *CstBuilder) { h, off, ok = cb.Finish(scratch, sb, ruleId, fallbackOff, tokStart, tokEnd, toks) })
	return
}
func (b *fused) Node(scratch *[]int32, sb int, ruleId uint16, off, end, tokStart, tokEnd uint32) {
	hit()
	b.as(func(cb *CstBuilder) { cb.Node(scratch, sb, ruleId, off, end, tokStart, tokEnd) })
}
func (b *fused) SpanOf(h int32, toks []Tok) (off, end uint32) {
	b.as(func(cb *CstBuilder) { off, end = cb.SpanOf(h, toks) })
	return
}
func (b *fused) HeadSpan(h int32, toks []Tok) (off, end uint32) {
	b.as(func(cb *CstBuilder) { off, end = cb.HeadSpan(h, toks) })
	return
}
func (b *fused) Shift(h int32, byteDelta, tokDelta int) int32 {
	hit()
	b.as(func(cb *CstBuilder) { h = cb.Shift(h, byteDelta, tokDelta) })
	return h
}

// read: the document's tree (its tokens a fresh lex's) and its lexer error; the root is asked first, as a caller does.
func read(x Document) string {
	d, tree := x.(*DocWith), "none"
	if root := d.Root(); root >= 0 {
		toks, _ := lexAll(d.Text())
		var buf strings.Builder
		b := d.b.(*fused)
		writeJSONWith(b.Nodes, b.Kids, toks, root, &buf)
		tree = buf.String()
	}
	if err := d.LexError(); err != nil { return tree + " " + err.Error() }
	return tree
}
func caught(f func()) (threw bool) {
	defer func() { threw = recover() != nil }()
	f()
	return
}
func same(d Document, at string) {
	got, want := "", read(NewDocWith(d.Text(), &fused{}))
	if caught(func() { got = read(d) }) || got != want { fmt.Printf("%s: %q instead of %q\\n", at, got, want) }
	if a := d.Align(); a != nil && (a.StreamEq == nil || !*a.StreamEq) { fmt.Println(at + ": the tokens are not a fresh lex's") }
}
func main() {
	throws := 0
	for _, text := range []string{${texts.map(lit).join(', ')}} {
		for kind := 0; kind < 3; kind++ {
			for n := 1; ; n++ {
				size := len(text)
				first := [][]Edit{{{size / 2, size / 2, " "}}, {{size, size, "\\n"}, {0, 0, "\\n"}}, {{size, size, "\\x01"}}}[kind]
				d := NewDocWith(text, &fused{})
				d.SetValidate(true)
				fuse = n
				if !caught(func() { d.Edit(first) }) { fuse = 0; break }
				throws++
				at := fmt.Sprintf("%q, edit %d, call %d", text, kind, n)
				if d.Text() == text { fmt.Println(at + ": the text is not the edited one") }
				if throws%3 == 0 {
					fuse = 1
					if !caught(func() { d.Root() }) { fmt.Println(at + ": the second panic is not handed on") }
				}
				fuse = 0
				if throws%3 != 1 { same(d, at+", then read") }
				for i, start := range []int{1, size} {
					if caught(func() { d.Edit([]Edit{{start, start, []string{" ", "\\n"}[i]}}) }) { fmt.Printf("%s: an edit at %d panics\\n", at, start) }
					same(d, fmt.Sprintf("%s, then an edit at %d", at, start))
				}
			}
		}
	}
	fmt.Println(throws)
}
`;
