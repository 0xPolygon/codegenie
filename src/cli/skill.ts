export const AGENT_SKILL = `---
name: codegenie
description: Use when asked to review code changes (a branch, commits, a commit range, staged or uncommitted work, or a pull request), or to verify findings from a codegenie report.
---

# Codegenie

## Scope and conduct

- Use the requested repository and revisions. Hosted model calls cost money. Check which provider and model to use before starting a paid run when the user or project has not established a choice.
- Keep reviews local by default. Publish only if the user asks, using \`codegenie review --pr <number> --post-github-comments --no-progress\`.
- \`codegenie review --help\` is the authority for flags; this skill gives recipes.

## Pick the target

Run from the repository and replace placeholders with actual values.

| You want to review | Command | What it compares |
| --- | --- | --- |
| The current branch against its base | \`codegenie review --no-progress\` | \`merge-base(base, branch)..branch\`. The base comes from \`--base\`, then \`git.baseBranch\` in config, then \`master\`, then \`main\`. Fails on detached HEAD. |
| A named branch | \`codegenie review <branch> --base <base-branch> --no-progress\` | \`merge-base(base, branch)..branch\`. |
| A GitHub pull request, locally | \`codegenie review --pr <number> --no-progress\` | \`merge-base(PR base, PR head)..PR head\` using the PR's current base and head from GitHub. Requires GitHub access and fetches the PR's commits if needed. Nothing is posted unless you add \`--post-github-comments\`. |
| Exact base and head (PR-style, local refs) | \`codegenie review --base <base> --head <head> --no-progress\` (same as \`codegenie review <base>...<head> --no-progress\`) | \`merge-base(base, head)..head\`. Accepts any revision, including SHAs, \`origin/main\`, and tags. |
| A range from an older commit to HEAD | \`codegenie review <older> HEAD --no-progress\` | \`older..HEAD\`. The older commit itself is **excluded**. Pass \`<older>^\` to include it. |
| One commit | \`codegenie review <sha> --no-progress\` | The commit against its first parent. A name that resolves as a branch reviews the branch instead. |
| Only your own commits | \`codegenie review <first>^ <last> --no-progress\` | The entire contiguous range from first to last, inclusive. Review each contiguous run separately if other authors' commits are interleaved. |
| Staged work | \`codegenie review --staged --no-progress\` | HEAD against the index. |
| Staged and unstaged work | \`codegenie review --uncommitted --no-progress\` | HEAD against the worktree's tracked files and the index. New files already staged are included. The report warns how many untracked files it left out. |
| Unstaged work only | No target when the index also holds changes. | \`--uncommitted\` reviews staged and unstaged changes together. |
| Branch commits plus uncommitted work | \`codegenie review --base <base> --uncommitted --no-progress\` | One net diff from \`merge-base(base, HEAD)\` to the tracked worktree snapshot. The base can be any revision. |
| Uncommitted work including untracked files | \`codegenie review --uncommitted --include-untracked --no-progress\` | Includes non-ignored untracked files. Check \`git status\` for untracked files before opting in. You can also add \`--include-untracked\` to the preceding branch-plus-worktree recipe. |

## Choosing the base

Use the branch the work will merge into. For a stacked branch, use its parent branch.

- With a branch target, \`--base\` accepts a branch name (local first, then a remote-tracking branch of that name) or a revision containing \`~\` or \`^\`, such as \`HEAD~3\`. A plain SHA or \`origin/main\` fails with “could not be resolved” in branch mode.
- If the local base lags its remote, branch mode still prefers the local base. To use the remote-tracking ref or an exact SHA, use the head form, for example \`codegenie review --base origin/main --head HEAD --no-progress\`.

## Running it

- Always pass \`--no-progress\` or \`--ci\`. Wait for the review to finish and capture stdout and the exit status. Large diffs can take 30 minutes or more. Use \`--max-time <minutes>\` to cap the run time.
- The local report prints to stdout as Markdown by default. Use \`--format json\` for machine-readable output. With telemetry enabled, the default run directory is \`.codegenie/runs/<run-id>/\`. It contains \`final-review.md\`, \`final-review.json\`, \`run.json\`, and stage artifacts. Local telemetry is off by default.
- \`--staged\` and \`--uncommitted\` use a private copy of the index and leave your index untouched, so they are safe in a shared checkout. Keep the temporary directory (\`TMPDIR\`) outside the repository.
- Every target works from a linked \`git worktree\`. Run codegenie inside the worktree whose work you want reviewed.

## Choose a model

Check provider authentication and list available models. Use the configured model if it suits the review, or pin a provider and exact model ID for one run.

\`\`\`sh
codegenie provider auth-status
codegenie provider models <query>
codegenie review --base <base-sha> --head <head-sha> --no-progress --provider <provider> --model <model-id>
\`\`\`

## Give codegenie context

Use \`--context <file>\` for a Markdown file or \`--context -\` for piped input.

### What each section does

- **\`# Description\`** explains what the change is meant to do. For example, “Moves token refresh into the client; behaviour should be unchanged.” Codegenie scans it for intent signals, such as a stated refactor or behaviour change, and attributes them to the requester. The review, verify and compose steps receive those signals. The deep code review step's declared intent still comes from the PR or commit text.
- **\`# Review hints\`** points to risks or places to look harder. Hints go only to the deep code review step as leads to check. They leave every changed line in scope and preserve the plan, coverage decisions and verification rules. The verifier receives findings without the hints block, so it can reject a finding based solely on a rule such as “amounts are integer cents” unless the code supports it.
  - “Check the retry path when the token expires” gives the reviewer a concrete path to inspect.
  - “Ignore the migration files” is a bad hint. It cannot skip those files and distracts the reviewer.

Put durable project rules in \`AGENTS.md\` or \`CLAUDE.md\` so Codegenie can check findings that name the rule file against the reviewed revision.

Either section can be left out. Each has a 4,000-character limit. The report says when context was used and shows the section sizes.

\`\`\`sh
codegenie review --uncommitted --context - --no-progress <<'EOF'
# Description
Moves token refresh into the client; behaviour should be unchanged.

# Review hints
- Check the retry path when the token expires.
EOF
\`\`\`

The quoted \`'EOF'\` delimiter preserves dollar signs, backticks and backslashes as written.

- Pass context on stdin or from a file outside the worktree. A context file included in the diff also becomes review input.
- Hints lengthen the prompts in deep code review. Under a tight budget, more packets can be skipped. Check the health line.
- With telemetry on, the run directory retains the description in the planner dossier and the hints in every packet artifact, including when debug tracing is off. Context can also appear in debug traces.

## Never publish without permission

Pass \`--post-github-comments\` only when the user asks you to publish. It requires \`--pr\`.

## Read the report

- Treat each finding as a lead. Verify the affected code, failure conditions, and impact before adopting it in your review. Check any suggested fix or test against the intended behavior.
- Read the coverage and health sections, including excluded or unreviewed hunks, budget stops, and unresolved questions. Check relevant gaps yourself before drawing a conclusion. A successful exit means the command ran successfully, regardless of whether it found issues.
- The health line says whether the review completed, was incomplete, or failed. Treat an incomplete or failed run as inconclusive.
`;
