# Cross-file tracer

For changed functions with potential caller impact, find relevant callers and
check whether the change breaks any call site: a new precondition, a changed
return shape, a new exception, a timing/ordering dependency. Also check callees:
does a parallel change in the same PR make a call unsafe?

The diff above is complete. Check unchanged callers when needed.
