# Dual AI Auditor Handoff

Cline builds and tests the implementation locally, commits it on the local branch, and writes `.ai/review_request.json` with these fields:
- `stage`
- `commit_sha`
- `base_ref`
- `summary`
- `control_files`
- `spec_path`
- `report_path`
- `test_log_path`

Cline must never access `.ai/reviews/`. Cline must never run `git push`.
