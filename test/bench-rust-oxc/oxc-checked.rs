// oxc's half of test/bench-rust-oxc/checked.sh (crate test/oxc-parse-bench with its feature `semantic`; checked-main.rs is appended):
// the parser alone, or the parser and its semantic pass with syntax-error checking, which is how oxc reports the errors its parser
// leaves (the documentation of ParserReturn). The scopes, symbols and references it builds are dropped inside the timed work,
// but for BENCH_MODE=once.
// The text is JavaScript (SourceType::script or mjs), so that its checks for JavaScript run; `ts` would turn some of them off.
// Regular-expression patterns are not parsed: that is the default of ParseOptions, and the emitted `check` leaves them out too.
use oxc_allocator::Allocator;
use oxc_parser::{ParseOptions, Parser};
use oxc_semantic::SemanticBuilder;
use oxc_span::SourceType;

type Kept = Allocator;
fn run(src: &str, goal: &str, checked: bool, patterns: bool, kept: &Kept) -> bool {
    let st = if goal == "module" { SourceType::mjs() } else { SourceType::script() };
    let ret = std::hint::black_box(Parser::new(kept, src, st).with_options(ParseOptions { parse_regular_expression: patterns, ..ParseOptions::default() }).parse());
    if ret.panicked || !ret.errors.is_empty() { return false; }
    if !checked { return true; }
    let made = std::hint::black_box(SemanticBuilder::new().with_check_syntax_error(true).build(&ret.program));
    let ok = made.errors.is_empty();
    // (BENCH_MODE=once: the clock stops before what was built is dropped; this is a result a caller can keep, as the tree)
    if ONCE.load(std::sync::atomic::Ordering::Relaxed) { std::mem::forget(made); }
    ok
}
fn work(src: &str, goal: &str, checked: bool, kept: &mut Kept) -> bool { run(src, goal, checked, false, kept) }
fn fresh() -> Kept { Allocator::default() }
fn work_reuse(src: &str, goal: &str, checked: bool, kept: &mut Kept) -> bool { kept.reset(); work(src, goal, checked, kept) }
const VERDICTS: &[&str] = &["parse", "check", "check+patterns"];
fn verdict(src: &str, goal: &str, what: &str) -> bool { run(src, goal, what != "parse", what == "check+patterns", &fresh()) }
