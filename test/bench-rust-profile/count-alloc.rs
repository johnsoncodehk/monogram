
// ---- counting global allocator and getrusage, for the count builds (count-tail.rs, shape-count-tail.rs; NOT the profiled ones) ----
use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering::Relaxed};

struct CountAlloc;
static ARMED: AtomicBool = AtomicBool::new(false);
static A_MALLOC: AtomicU64 = AtomicU64::new(0);
static A_REALLOC: AtomicU64 = AtomicU64::new(0);
static A_FREE: AtomicU64 = AtomicU64::new(0);
static A_BYTES: AtomicU64 = AtomicU64::new(0); // bytes requested by alloc + bytes of growth by realloc
static A_LIVE: AtomicI64 = AtomicI64::new(0);
static A_PEAK: AtomicI64 = AtomicI64::new(0);
// Copy model of realloc: the new buffer is allocated while the old one is alive (old + new), and
// the old size is copied. A_PEAK above counts a realloc as growing in place.
static A_PEAK_COPY: AtomicI64 = AtomicI64::new(0);
static A_COPIED: AtomicU64 = AtomicU64::new(0);
fn a_live(d: i64) {
    let v = A_LIVE.fetch_add(d, Relaxed) + d;
    A_PEAK.fetch_max(v, Relaxed);
    A_PEAK_COPY.fetch_max(v, Relaxed);
}
// Minor / major page faults and max RSS of this process (getrusage, RUSAGE_SELF).
#[repr(C)]
struct Rusage { ut: [i64; 2], st: [i64; 2], maxrss: i64, ixrss: i64, idrss: i64, isrss: i64, minflt: i64, majflt: i64, rest: [i64; 8] }
extern "C" { fn getrusage(who: i32, u: *mut Rusage) -> i32; }
fn rusage() -> (i64, i64, i64) {
    let mut u = Rusage { ut: [0; 2], st: [0; 2], maxrss: 0, ixrss: 0, idrss: 0, isrss: 0, minflt: 0, majflt: 0, rest: [0; 8] };
    unsafe { getrusage(0, &mut u); }
    (u.minflt, u.majflt, u.maxrss)
}
unsafe impl GlobalAlloc for CountAlloc {
    unsafe fn alloc(&self, l: Layout) -> *mut u8 {
        if ARMED.load(Relaxed) { A_MALLOC.fetch_add(1, Relaxed); A_BYTES.fetch_add(l.size() as u64, Relaxed); a_live(l.size() as i64); }
        System.alloc(l)
    }
    unsafe fn alloc_zeroed(&self, l: Layout) -> *mut u8 {
        if ARMED.load(Relaxed) { A_MALLOC.fetch_add(1, Relaxed); A_BYTES.fetch_add(l.size() as u64, Relaxed); a_live(l.size() as i64); }
        System.alloc_zeroed(l)
    }
    unsafe fn dealloc(&self, p: *mut u8, l: Layout) {
        if ARMED.load(Relaxed) { A_FREE.fetch_add(1, Relaxed); a_live(-(l.size() as i64)); }
        System.dealloc(p, l)
    }
    unsafe fn realloc(&self, p: *mut u8, l: Layout, n: usize) -> *mut u8 {
        if ARMED.load(Relaxed) {
            A_REALLOC.fetch_add(1, Relaxed);
            if n > l.size() { A_BYTES.fetch_add((n - l.size()) as u64, Relaxed); A_COPIED.fetch_add(l.size() as u64, Relaxed); }
            A_PEAK_COPY.fetch_max(A_LIVE.load(Relaxed) + n as i64, Relaxed);
            a_live(n as i64 - l.size() as i64);
        }
        System.realloc(p, l, n)
    }
}
#[global_allocator]
static GLOBAL: CountAlloc = CountAlloc;
