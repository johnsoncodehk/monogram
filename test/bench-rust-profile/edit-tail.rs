// ---- edit-session driver (appended to the emitted library, emitted with total parsing) ----
// edit-tail <open|keys> <doc|total> <file> <at> <rounds> <open> <typed>: one edit session of
// test/bench-targets/edit-sessions.ts through the Rust target's document, the same edits as
// test/bench-targets/go-edit.go (which says what `open` and `keys` measure). Callgrind collects
// exactly the #[inline(never)] function of the mode (--toggle-collect=*mono_edit_keys* or
// *mono_edit_open*; test/bench-rust-profile/run.sh, phase edit-sessions). A counting global
// allocator, armed only inside that function, gives its allocator calls (alloc + realloc) and the
// bytes they requested (a realloc counts its growth); its few instructions per call are counted on
// both sides of a profile alike.
// Prints "<ACCEPT|REJECT> keys=<n> mallocs=<n> bytes=<n>": ACCEPT when the document's last text has
// a tree and no diagnostic.
use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering::Relaxed};

struct EditCountAlloc;
static E_ARMED: AtomicBool = AtomicBool::new(false);
static E_CALLS: AtomicU64 = AtomicU64::new(0);
static E_BYTES: AtomicU64 = AtomicU64::new(0);
unsafe impl GlobalAlloc for EditCountAlloc {
    unsafe fn alloc(&self, l: Layout) -> *mut u8 {
        if E_ARMED.load(Relaxed) { E_CALLS.fetch_add(1, Relaxed); E_BYTES.fetch_add(l.size() as u64, Relaxed); }
        System.alloc(l)
    }
    unsafe fn alloc_zeroed(&self, l: Layout) -> *mut u8 {
        if E_ARMED.load(Relaxed) { E_CALLS.fetch_add(1, Relaxed); E_BYTES.fetch_add(l.size() as u64, Relaxed); }
        System.alloc_zeroed(l)
    }
    unsafe fn dealloc(&self, p: *mut u8, l: Layout) { System.dealloc(p, l) }
    unsafe fn realloc(&self, p: *mut u8, l: Layout, n: usize) -> *mut u8 {
        if E_ARMED.load(Relaxed) { E_CALLS.fetch_add(1, Relaxed); if n > l.size() { E_BYTES.fetch_add((n - l.size()) as u64, Relaxed); } }
        System.realloc(p, l, n)
    }
}
#[global_allocator]
static EDIT_GLOBAL: EditCountAlloc = EditCountAlloc;

enum EditDoc { Strict(Doc), Total(TotalDoc) }
impl EditDoc {
    fn open(kind: &str, text: String) -> EditDoc {
        if kind == "doc" { EditDoc::Strict(Doc::new(text)) } else { EditDoc::Total(TotalDoc::new(text)) }
    }
    fn edit(&mut self, e: Edit) {
        match self {
            EditDoc::Strict(d) => { d.edit(std::slice::from_ref(&e)); }
            EditDoc::Total(d) => { d.edit(std::slice::from_ref(&e)); }
        }
    }
    fn ok(&self) -> bool {
        match self { EditDoc::Strict(d) => d.root_handle().is_some(), EditDoc::Total(d) => d.errors().is_empty() }
    }
}

#[inline(never)]
fn mono_edit_open(kind: &str, text: String) -> EditDoc {
    E_ARMED.store(true, Relaxed);
    let d = EditDoc::open(kind, text);
    E_ARMED.store(false, Relaxed);
    d
}

#[inline(never)]
fn mono_edit_keys(d: &mut EditDoc, at: usize, rounds: usize, typed: &str) -> usize {
    E_ARMED.store(true, Relaxed);
    let mut n = 0;
    for _ in 0..rounds {
        for i in 0..typed.len() {
            d.edit(Edit { start: at + i, end: at + i, text: typed[i..i + 1].to_string() });
            n += 1;
        }
        for i in (0..typed.len()).rev() {
            d.edit(Edit { start: at + i, end: at + i + 1, text: String::new() });
            n += 1;
        }
    }
    E_ARMED.store(false, Relaxed);
    n
}

fn edit_main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() != 8 {
        eprintln!("usage: edit-tail <open|keys> <doc|total> <file> <at> <rounds> <open> <typed>");
        std::process::exit(2);
    }
    let (mode, kind, path, typed) = (args[1].as_str(), args[2].as_str(), args[3].as_str(), args[7].as_str());
    let at: usize = args[4].parse().unwrap();
    let rounds: usize = args[5].parse().unwrap();
    let open_n: usize = args[6].parse().unwrap();
    assert!(open_n > 0 && open_n < typed.len(), "open is a count of typed characters inside the session");
    assert!(kind == "doc" || kind == "total", "kind is doc or total");
    let text = std::fs::read_to_string(path).unwrap();
    let (d, n) = match mode {
        "keys" => {
            let mut d = EditDoc::open(kind, text);
            let n = mono_edit_keys(&mut d, at, rounds, typed);
            (d, n)
        }
        "open" => {
            let state = format!("{}{}{}", &text[..at], &typed[..open_n], &text[at..]);
            let d = mono_edit_open(kind, state);
            // (a state of the other kind is refused: edit-sessions.ts)
            assert!(d.ok() == (kind == "doc"), "the open state is accepted={}, not a state of a {} session", d.ok(), kind);
            (d, 0)
        }
        _ => panic!("unknown mode {}", mode),
    };
    println!("{} keys={} mallocs={} bytes={}", if d.ok() { "ACCEPT" } else { "REJECT" }, n, E_CALLS.load(Relaxed), E_BYTES.load(Relaxed));
    std::mem::forget(d);
}

fn main() {
    // As in prof-tail.rs: a large reserved stack for the recursive-descent parser.
    std::thread::Builder::new().stack_size(1 << 30).spawn(edit_main).unwrap().join().unwrap();
}
