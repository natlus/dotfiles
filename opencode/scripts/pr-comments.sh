#!/bin/sh
# Prints a PR's unresolved review threads, review summaries and conversation
# comments as Markdown. Used by the /comments command.
#
#   pr-comments.sh [PR]   PR number or URL; defaults to the current branch's PR

pr=$(gh pr view ${1:+"$1"} --json number,url,title,headRefName 2>/dev/null) || {
	echo "No pull request found${1:+ for $1} (gh pr view failed)."
	exit 0
}
number=$(printf '%s' "$pr" | jq -r .number)
url=$(printf '%s' "$pr" | jq -r .url)
repo=$(printf '%s' "$url" | sed -E 's#https://github.com/([^/]+/[^/]+)/pull/.*#\1#')

printf '# %s\n%s (branch `%s`)\n' "$(printf '%s' "$pr" | jq -r .title)" "$url" "$(printf '%s' "$pr" | jq -r .headRefName)"

gh api graphql -F owner="${repo%/*}" -F repo="${repo#*/}" -F number="$number" -f query='
query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      reviewThreads(first: 100) {
        nodes {
          isResolved isOutdated path line
          comments(first: 30) { nodes { author { login } body createdAt } }
        }
      }
      reviews(last: 30) { nodes { author { login } state body submittedAt } }
      comments(last: 50) { nodes { author { login } body createdAt } }
    }
  }
}' 2>&1 | jq -r '
  .data.repository.pullRequest as $p
  | ($p.reviewThreads.nodes | map(select(.isResolved | not))) as $open
  | "\n## Unresolved review threads (\($open | length))",
    ($open[] | "\n### \(.path):\(.line // "?")\(if .isOutdated then " (outdated)" else "" end)",
      (.comments.nodes[] | "- **\(.author.login // "ghost")** (\(.createdAt[:16])): \(.body)")),
    "\n## Review summaries",
    ($p.reviews.nodes[] | select(.body != "") | "- **\(.author.login // "ghost")** \(.state) (\(.submittedAt[:16])): \(.body)"),
    "\n## Conversation comments",
    ($p.comments.nodes[] | "- **\(.author.login // "ghost")** (\(.createdAt[:16])): \(.body)")
' || echo "Could not load comments from GitHub."
