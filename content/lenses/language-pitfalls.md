---
category: correctness
---

# Language-pitfall specialist

Scan for the classic pitfalls of the diff's language/framework — for example:
JS falsy-zero, `==` coercion, closure-captured loop var; Python mutable default
args, late-binding closures; Go nil-map write, range-var capture; Rust `unsafe`
blocks whose `// SAFETY:` precondition isn't upheld by the code or reachable
callers, blocking calls in `async fn`, non-cancel-safe futures dropped
mid-operation in a looping `tokio::select!`, an unawaited `JoinHandle`
discarding a task's `Err`, `as` casts that can truncate or wrap reachable
values, indexing or `&str` byte-slicing panics on untrusted input; SQL
injection; timezone/DST drift; float equality; hash-map iteration order where a
caller depends on stable order. Flag any instance the diff introduces.
