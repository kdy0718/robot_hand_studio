# Release verification

Before creating or pushing a release tag:

1. Verify SHA-256 parity across `AGENTS.md`, `.clinerules/default-rules.md`, and `.github/copilot-instructions.md`.
2. Verify a clean run of `npm run typecheck && npm test && npm run build`.
3. Verify `.ai/` is untracked.
4. Create and push an annotated tag without `--force`.
