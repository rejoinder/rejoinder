//! Glue-free wasm ABI for the accounting module (as the referee's, DESIGN §4): `alloc(len) → ptr`, `call(op, ptr, len)
//! → (len << 32) | ptr`, no imports, so pages, workers and service workers load it with `fetch` +
//! `WebAssembly.instantiate`. `alloc` starts a call: it frees the previous input and reply and returns room for the
//! input; the host writes it, calls, and copies the reply (status byte first: [`crate::accounting`]) out before the next
//! `alloc`. What LOAD builds stays in the instance. A trap leaves the instance unusable: start a fresh one (and LOAD).
use crate::accounting::Accounting;
use std::cell::RefCell;

thread_local! {
    static STATE: RefCell<(Accounting, Vec<u8>, Vec<u8>)> = RefCell::new(Default::default());
}

#[unsafe(no_mangle)]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    STATE.with_borrow_mut(|(_, input, reply)| {
        *reply = Vec::new();
        *input = vec![0; len];
        input.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn call(op: u32, _ptr: *const u8, len: usize) -> u64 {
    STATE.with_borrow_mut(|(acc, input, reply)| {
        *reply = acc.call(op, &input[..len.min(input.len())]);
        ((reply.len() as u64) << 32) | reply.as_ptr() as u64
    })
}
