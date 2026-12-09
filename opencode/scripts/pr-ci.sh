#!/bin/sh
# Prints a PR's check status and the failed log lines of its failing GitHub
# Actions jobs. Used by the /ci command.
#
#   pr-ci.sh [PR]   PR number or URL; defaults to the current branch's PR

checks=$(gh pr checks ${1:+"$1"} --json name,state,bucket,link 2>/dev/null)
[ -n "$checks" ] || {
	echo "No checks found${1:+ for $1} (no PR for this branch, or gh pr checks failed)."
	exit 0
}

printf '%s' "$checks" | jq -r '
  "## Checks",
  (group_by(.bucket)[] | "- \(.[0].bucket): \(length)"),
  "",
  (map(select(.bucket == "fail" or .bucket == "pending" or .bucket == "cancel"))[]
    | "- \(.bucket | ascii_upcase) \(.name): \(.link)")'

# Failed log lines for at most 4 failing Actions jobs: the 60 lines before the
# last ##[error] (or the last 60 lines), without timestamps and colour codes.
esc=$(printf '\033')
printf '%s' "$checks" | jq -r '.[] | select(.bucket == "fail") | .name + "\t" + .link' | head -4 |
	while IFS="$(printf '\t')" read -r name link; do
		job=$(printf '%s' "$link" | sed -nE 's#.*/actions/runs/[0-9]+/job/([0-9]+).*#\1#p')
		[ -n "$job" ] || continue
		printf '\n## Failed log: %s\n```\n' "$name"
		gh run view --job "$job" --log-failed 2>&1 | cut -f3- |
			sed -E "s/^[0-9T:.-]+Z //; s/(\\^\\[|${esc})\\[[0-9;]*m//g" |
			awk '{ l[NR] = $0 } /##\[error\]/ && !/Process completed with exit code/ { e = NR }
				END { if (!e) e = NR; for (i = (e > 60 ? e - 60 : 1); i <= e; i++) print l[i] }'
		printf '```\n'
	done
