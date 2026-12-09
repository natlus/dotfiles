---
description: Handle a PR's review comments [pr number or url; defaults to this branch]
---

These are the open review comments on the pull request:

!`~/.config/opencode/scripts/pr-comments.sh $ARGUMENTS`

Go through the unresolved threads and any review or conversation comments that ask for a change. Fix the ones that are right; for the rest, say why you'd leave them. Check each claim against the code before acting on it: reviewers, especially bots, are sometimes wrong or describe pre-existing behaviour.

Don't reply on GitHub, commit or push. Finish with a short list of each comment and what you did about it.
