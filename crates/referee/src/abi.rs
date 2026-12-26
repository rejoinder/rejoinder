//! Glue-free wasm ABI (DESIGN §4): `alloc(len) → ptr`, `call(op, ptr, len) → (len << 32) | ptr`.
//! No imports, no wasm-bindgen: the same module loads in pages, workers and service workers with `fetch` +
//! `WebAssembly.instantiate`. `alloc` starts a call — it discards every earlier buffer and returns room for the input;
//! the host writes the input, calls, and copies the reply (status byte first, see [`crate::ops`]) out before the next
//! `alloc`, so nothing is ever freed by the host.
//! A trap (out of memory, or a bug) leaves the instance unusable: the host starts a fresh instance; a trap is not a
//! verdict on the input (it may be device-dependent), so the event stays pending rather than being blamed.
use core::alloc::{GlobalAlloc, Layout};
use core::arch::wasm32;

/// A bump arena: allocations bump a pointer, freeing the newest block rolls it back, and `alloc` (the export)
/// resets it — memory high-water is one call's worth. Nothing in the referee or its dependencies may keep heap data
/// across calls (no lazy statics): the reset would reclaim it. The one exception, a resident word list, sits below
/// the floor the reset returns to.
struct Arena;

static mut TOP: usize = 0;
/// Where `alloc` resets to: the heap base, or just past a resident word list.
static mut FLOOR: usize = 0;
static mut WORDS: Option<(usize, usize, [u8; 32])> = None;

unsafe extern "C" {
    static __heap_base: u8;
}

fn base() -> usize {
    unsafe { if FLOOR == 0 { &raw const __heap_base as usize } else { FLOOR } }
}

fn grow_to(end: usize) -> bool {
    let have = wasm32::memory_size(0) * 65536;
    end <= have || wasm32::memory_grow(0, (end - have).div_ceil(65536)) != usize::MAX
}

unsafe impl GlobalAlloc for Arena {
    unsafe fn alloc(&self, l: Layout) -> *mut u8 {
        unsafe {
            if TOP == 0 {
                TOP = base();
            }
            let start = (TOP + l.align() - 1) & !(l.align() - 1);
            match start.checked_add(l.size()) {
                Some(end) if grow_to(end) => {
                    TOP = end;
                    start as *mut u8
                }
                _ => core::ptr::null_mut(),
            }
        }
    }
    unsafe fn dealloc(&self, p: *mut u8, l: Layout) {
        unsafe {
            if p as usize + l.size() == TOP {
                TOP = p as usize;
            }
        }
    }
    unsafe fn realloc(&self, p: *mut u8, l: Layout, new: usize) -> *mut u8 {
        unsafe {
            if p as usize + l.size() == TOP {
                match (p as usize).checked_add(new) {
                    Some(end) if grow_to(end) => {
                        TOP = end;
                        return p;
                    }
                    _ => return core::ptr::null_mut(),
                }
            }
            let q = self.alloc(Layout::from_size_align_unchecked(new, l.align()));
            if !q.is_null() {
                core::ptr::copy_nonoverlapping(p, q, l.size().min(new));
            }
            q
        }
    }
}

#[global_allocator]
static ARENA: Arena = Arena;

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    wasm32::unreachable()
}

#[unsafe(no_mangle)]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    unsafe {
        TOP = base();
        ARENA.alloc(Layout::from_size_align_unchecked(len.max(1), 8))
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn call(op: u32, ptr: *const u8, len: usize) -> u64 {
    let input = unsafe { core::slice::from_raw_parts(ptr, len) };
    let resident = unsafe { WORDS };
    // SAFETY: a resident list lies below FLOOR, which no later allocation reaches, and is never written again.
    let list = resident.map(|(p, n, hash)| crate::game::Words { text: unsafe { core::slice::from_raw_parts(p as *const u8, n) }, hash });
    let out = if op == crate::ops::Op::LoadWordList as u32 {
        if resident.is_some() {
            alloc::vec![crate::Error::Illegal as u8]
        } else {
            let out = crate::ops::call(op, input, None);
            if out[0] == 0 {
                let mut hash = [0u8; 32];
                hash.copy_from_slice(&out[1..33]);
                unsafe {
                    WORDS = Some((ptr as usize, len, hash));
                    FLOOR = (ptr as usize + len + 7) & !7;
                }
            }
            out
        }
    } else {
        crate::ops::call(op, input, list.as_ref())
    };
    let (p, n) = (out.as_ptr() as u64, out.len() as u64);
    core::mem::forget(out);
    (n << 32) | p
}
