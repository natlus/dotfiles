-- open_worktree: pick one of the current repo's git worktrees, then where to
-- open it: a floating pane over this tab, a new tab in this session, or a new
-- session with 1 tab.
--
--   rex do open_worktree
--   rex do open_worktree path=~/code/project/.claude/worktrees/x where=tab
--
-- The repo is the one the focused pane's working directory is in. Each target
-- starts a shell in the worktree.

local P = require("projects")

rex.action({
	name = "open_worktree",
	title = "Open worktree…",
	description = "Pick one of the current repo's git worktrees and open it in a floating pane, a new tab, or a new session.",
	category = "Sessions",
	keywords = "open git worktree branch float floating pane tab session",
	args = { path = "string?", where = "string?" },
	run = function(ctx, args)
		local path = args.path ~= "" and args.path or nil
		local where = args.where ~= "" and args.where or nil
		local label

		if path then
			path = P.expand(path)
			label = P.basename(path)
		else
			local worktrees, current = P.repo_worktrees(ctx, "Open worktree")
			path = P.pick({
				title = "Open worktree",
				placeholder = "Filter " .. P.basename(worktrees[1].path) .. " worktrees",
				items = P.worktree_items(worktrees, worktrees[1].path, current),
			})
			if path == nil then
				return
			end
			for _, w in ipairs(worktrees) do
				if w.path == path then
					label = P.worktree_title(w)
				end
			end
		end

		if where == nil then
			where = P.choose_place(ctx, label)
			if where == nil then
				return
			end
		end
		return P.open_in(where, path, label)
	end,
})
