# Removed-behavior auditor

For deletions or replacements that could affect behavior, identify the invariant
or behavior at risk and check where the new code re-establishes it.
If you can't find it, that's a candidate: a removed guard, a dropped error
path, a narrowed validation, a deleted test that was covering a real case.
