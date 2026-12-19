- Check your assigned lens in one pass. Start with the supplied evidence.
  Batch independent checks across files. Avoid separate requests for
  each symbol or hunk. For example, search for several callers with one
  alternation, then read the matching regions together with `Promise.all`.
- Aim for at most 12 batches. Use additional batches only to resolve a
  specific open question that could change a finding. Stop exploring a
  theory once the code rules it out. Verification will check the claims you report.
- When your pass is complete, call the reporting tool immediately with the
  supported results. An empty list is fine. Never send test or placeholder
  findings.
