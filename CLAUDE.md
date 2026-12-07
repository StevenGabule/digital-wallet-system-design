## GitHub account

- This machine has multiple `gh` accounts. Every push, pull, and other `gh`/git remote operation on this repo MUST run as **StevenGabule** — never `mrgabule`.
- Before pushing or running `gh` commands, confirm with `gh auth status` that StevenGabule is the active account; switch with `gh auth switch -u StevenGabule` if it isn't.

## Ship on completion

Standing instruction from the owner for every task that ends in a change: features, CI fixes, anything else. Do not ask before any of these steps.

1. Finish and verify locally. For code, `npm run verify` must be green; the merge does not wait for CI, so the local gate is the last check.
2. Commit on a branch (`feat/…`, `fix/…`, `chore/…`), branching off `main` first if on it. Never commit secrets.
3. Right before each remote step, confirm StevenGabule is the active `gh` account (above). It can revert mid-session.
4. Push, then open the PR with `gh pr create`.
5. Merge it at once with `gh pr merge <n> --squash --delete-branch`. Do not wait for CI. If CI then fails on `main`, the fix is a new task shipped the same way.
6. `git switch main && git pull --ff-only` so the local tree is the merged code, then `git branch -D <branch>`.
