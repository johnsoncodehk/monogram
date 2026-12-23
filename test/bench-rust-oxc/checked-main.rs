
// ---- what the two drivers of checked.sh share: it is compiled into both, so both are timed by the same code ----
static ONCE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

#[inline(never)]
#[no_mangle]
fn counted(src: &str, goal: &str, checked: bool) -> bool { work(src, goal, checked, &mut fresh()) }

/// The page faults of this process so far (Linux; 0 elsewhere): memory an allocator gave back and takes anew costs one a page.
fn faults() -> u64 {
    let stat = std::fs::read_to_string("/proc/self/stat").unwrap_or_default();
    stat.rsplit(')').next().and_then(|x| x.split_whitespace().nth(7)).and_then(|x| x.parse().ok()).unwrap_or(0)
}

fn time_one(path: &str, src: &str, goal: &str, checked: bool) {
    let mode = std::env::var("BENCH_MODE").unwrap_or_default();
    let (ms, n, pages) = if mode == "once" {
        // (the clock stops before the tree is dropped)
        ONCE.store(true, std::sync::atomic::Ordering::Relaxed);
        let mut kept = fresh();
        let before = faults();
        let start = std::time::Instant::now();
        std::hint::black_box(work(src, goal, checked, &mut kept));
        (start.elapsed().as_secs_f64() * 1000.0, 1, faults() - before)
    } else {
        let mut kept = fresh();
        let mut one = || {
            if mode == "reuse" { std::hint::black_box(work_reuse(src, goal, checked, &mut kept)); } else { std::hint::black_box(work(src, goal, checked, &mut fresh())); }
        };
        for _ in 0..3 { one(); }
        let mut n = 0u64;
        let before = faults();
        let start = std::time::Instant::now();
        loop {
            one();
            n += 1;
            if n >= 5 && start.elapsed().as_millis() >= 1000 { break; }
        }
        (start.elapsed().as_secs_f64() * 1000.0 / n as f64, n, (faults() - before) / n)
    };
    println!("{} {:.0}KB  {:.4} ms/parse  {:.1} MB/s  (n={}) faults={}", path, src.len() as f64 / 1024.0, ms, src.len() as f64 / 1000.0 / ms, n, pages);
}

// The runs: per run a line `<goal> <bytes>`, then that many bytes and a line feed. Out: a line per run, a letter per verdict:
// a accepted, r rejected, x the parser panicked.
fn verdicts(path: &str) {
    let all = std::fs::read(path).unwrap();
    let (mut at, mut out) = (0, String::new());
    std::panic::set_hook(Box::new(|_| {}));
    while at < all.len() {
        let nl = at + all[at..].iter().position(|&b| b == b'\n').unwrap();
        let (goal, n) = std::str::from_utf8(&all[at..nl]).unwrap().split_once(' ').unwrap();
        let end = nl + 1 + n.parse::<usize>().unwrap();
        let src = std::str::from_utf8(&all[nl + 1..end]).unwrap();
        for what in VERDICTS {
            out.push(match std::panic::catch_unwind(|| verdict(src, goal, what)) { Ok(true) => 'a', Ok(false) => 'r', Err(_) => 'x' });
        }
        out.push('\n');
        at = end + 1;
    }
    println!("{}", VERDICTS.join(" "));
    print!("{}", out);
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let a: Vec<&str> = args.iter().map(|x| x.as_str()).collect();
    let read = |p: &str| std::fs::read_to_string(p).unwrap();
    match a[..] {
        ["--verdicts", runs] => verdicts(runs),
        ["--accept", path, goal] => { let s = read(path); println!("{} parse={} check={}", path, work(&s, goal, false, &mut fresh()), work(&s, goal, true, &mut fresh())); }
        ["--count", path, goal, what] => { let s = read(path); println!("{} {} no error: {}", path, what, counted(&s, goal, what == "check")); }
        [path, goal, what] => time_one(path, &read(path), goal, what == "check"),
        _ => { eprintln!("usage: see the head of the driver"); std::process::exit(1); }
    }
}
