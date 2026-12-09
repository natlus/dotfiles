---
description: Rebase this branch and resolve conflicts in the background [base; defaults to origin's default branch]
agent: build
model: github-copilot/claude-sonnet-5.5
subagent: true
---

Rebase the current branch onto the latest $ARGUMENTS (fetch it first). If no base is given, use the remote's default branch (`git symbolic-ref --short refs/remotes/origin/HEAD`).

You start without the conversation this branch was built in, so before resolving conflicts read what the branch is for: its commits (`git log <base>..HEAD`) and, if there is one, its PR description (`gh pr view`). Resolve conflicts so both this branch's intent and the base's changes survive. Then run the repo's checks for the files you touched.

If the branch is already on origin and everything passes, push with `--force-with-lease`. Stop without pushing if a conflict needed a judgement call you're unsure about, or if checks fail for reasons the rebase didn't cause.

Report briefly: which files conflicted, how you resolved each one, the check results, and whether you pushed.
