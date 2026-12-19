# Diff scan

Scan the diff. Read enclosing functions where needed — bugs in unchanged lines of a touched function are in scope (the
change re-exposes or fails to fix them). Ask: what input, state,
timing, or platform makes this line wrong? Look for inverted/wrong conditions,
off-by-one, null/undefined deref, missing `await`, falsy-zero checks,
wrong-variable copy-paste, error swallowed in catch, unescaped regex metachars.
