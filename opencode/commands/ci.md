---
description: Find out why a PR's CI checks fail and fix it [pr number or url; defaults to this branch]
---

This is the pull request's CI status, with the failed log lines of up to four failing jobs:

!`~/.config/opencode/scripts/pr-ci.sh $ARGUMENTS`

Find out why the failing checks fail, and whether this branch caused it or it's flaky or already broken on main. If the branch caused it, fix it and confirm with the matching local check. If not, tell me what you found instead of changing code. If checks are still pending, say which ones and stop.

Don't commit or push.
