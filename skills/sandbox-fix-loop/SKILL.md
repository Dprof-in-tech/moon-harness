---
name: sandbox-fix-loop
description: Autonomous code fix loop in the sandbox VM. Reproduce a bug, patch an allowlisted repo, run tests, and open a draft GitHub PR (never merge). Use when the user asks to fix a code bug, implement a patch, or ship a draft PR from sandbox work.
---

# Sandbox fix loop

Trust level **L1** (`src/lib/sandbox/config.ts`): sandbox VM tools plus
**draft PR only**. No merge. `L0` means no sandbox tools at all.

Requires `SANDBOX_FIX_LOOP_ENABLED=true`, `SANDBOX_GITHUB_TOKEN` on the
host (never on the VM), and the target repo listed in
`SANDBOX_FIX_LOOP_REPOS` (comma-separated `owner/name`). An empty list
allows no repo.

## Workflow

1. **Gather context**: incident memory, linked chat, knowledge pages.
2. **Seed the repo** on the VM. Do not `git clone` GitHub URLs on the VM.
   - Call `sandbox_seed_repo` with `repo: owner/name`, `destPath`, and an
     optional `base` (default `main`).
   - The host clones with credentials and pushes a bundle over SFTP. The VM
     never holds a token.
3. **Branch**: `git checkout -b fix/<short-description>` in `destPath`.
4. **Reproduce**: a minimal command or test that fails for the reported issue.
5. **Patch**: the smallest correct diff, following the repo's conventions.
6. **Verify**: run the repo's own tests and type checks.
7. **Draft PR**: call `sandbox_draft_pr` with `repo`, `branch`, `title`,
   `body`, and `workspacePath` (the same directory as `destPath`).

## Rules

- Never merge a PR. Draft only; people review and merge.
- Never work on a repo outside the allowlist.
- Never authenticate to GitHub from the VM.
- If tests cannot pass, stop and report what failed. Do not open a draft PR on
  a broken branch unless the user asked for a work-in-progress draft.
