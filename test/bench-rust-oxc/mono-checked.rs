
// ---- monogram's half of test/bench-rust-oxc/checked.sh (appended to a parser emitted with `checks`; checked-main.rs follows): parse, or parse and report the early
// errors, over the same tree; oxc-checked.rs is the same driver of oxc, option by option ----
//   mono-checked <file> <script|module> <parse|check>   one timing line, BENCH_MODE as in bench-tail.rs
//   mono-checked --accept <file> <script|module>        whether the parse, and the parse with its check, find no error
//   mono-checked --count <file> <script|module> <parse|check>   one call of `counted` (callgrind collects that function)
//   mono-checked --verdicts <runs>                      per run of the file verdicts.ts writes: the verdict of each of the two
type Kept = CstBuilder;
/// Whether the text has no error (`checked`: no early error either).
fn work(src: &str, goal: &str, checked: bool, kept: &mut Kept) -> bool {
    let (g, c) = if goal == "module" { (Goal::Module, CheckGoal::Module) } else { (Goal::Script, CheckGoal::Script) };
    let Ok(root) = parse_with_goal(src, kept, Some(g)) else { return false };
    std::hint::black_box(root);
    !checked || std::hint::black_box(check(src, kept, root, CheckContext { goal: c, ..Default::default() })).is_empty()
}
fn fresh() -> Kept { Kept::default() }
fn work_reuse(src: &str, goal: &str, checked: bool, kept: &mut Kept) -> bool { work(src, goal, checked, kept) }
const VERDICTS: &[&str] = &["parse", "check"];
fn verdict(src: &str, goal: &str, what: &str) -> bool { work(src, goal, what == "check", &mut fresh()) }
