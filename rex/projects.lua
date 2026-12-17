-- Helpers shared by the open_project, open_worktree and open_opencode_session
-- actions.

local M = {}

M.SHELL_FLAVOR = "com.superlogical.terminal.shell"
M.TERMINAL = "com.superlogical.terminal"
M.HOME = os.getenv("HOME") or ""

function M.expand(path)
	if path == "~" or path:sub(1, 2) == "~/" then
		path = M.HOME .. path:sub(2)
	end
	return (path:gsub("/+$", ""))
end

function M.tilde(path)
	if path:sub(1, #M.HOME + 1) == M.HOME .. "/" then
		return "~" .. path:sub(#M.HOME + 1)
	end
	return path
end

function M.basename(path)
	return path:match("([^/]+)$") or path
end

function M.must(value, err)
	if value == nil then
		error(err, 0)
	end
	return value
end

-- Each pane types its command into a shell, so quitting the program leaves a
-- shell behind. A nil command is a plain shell.
function M.pane(path, command, label)
	local options = { cwd = path }
	if command then
		options.initial_input = command .. "\n"
	end
	return rex.layout.block({ flavor = M.SHELL_FLAVOR, label = label, options = options })
end

function M.check_dir(path)
	if path:sub(1, 1) ~= "/" then
		error("Path must be absolute or start with ~: " .. path, 0)
	end
	local result = rex.exec({ "test", "-d", path })
	if result == nil or result.code ~= 0 then
		error("Not a directory: " .. path, 0)
	end
end

-- Opens path in a new session with a single shell tab and switches to it. The
-- shell runs command when one is given, as do the other open_* functions.
function M.open_session(path, label, command)
	M.check_dir(path)
	local created = M.must(rex.call("session.create", {
		label = label or M.basename(path),
		initial_windows = { { layout = M.pane(path, command) } },
	}))
	local switched = pcall(rex.client.queue, "session.select", { session_id = created.session_id })
	return { where = "session", session_id = created.session_id, path = path, switched = switched }
end

-- Opens path in a focused floating pane over the current tab, running a shell.
function M.open_float(path, label, command)
	M.check_dir(path)
	local created = M.must(rex.session.new_layer({
		bounds = { 0.05, 0.05, 0.9, 0.9 },
		focus = true,
		layout = M.pane(path, command, label),
	}))
	return { where = "float", layer_id = created.layer_id, block_id = (created.block_ids or {})[1], path = path }
end

-- Opens path in a new tab in the current session, running a shell.
function M.open_tab(path, label, command)
	M.check_dir(path)
	local created = M.must(rex.session.new_window({
		window_label = label,
		layout = M.pane(path, command),
	}))
	return { where = "tab", window_id = created.window_id, block_id = (created.block_ids or {})[1], path = path }
end

function M.open_in(where, path, label, command)
	if where == "float" then
		return M.open_float(path, label, command)
	elseif where == "tab" then
		return M.open_tab(path, label, command)
	elseif where == "session" then
		return M.open_session(path, label, command)
	end
	error("where must be float, tab or session, not " .. tostring(where), 0)
end

local PLACES = {
	{ id = "float", title = "Floating pane", subtitle = "Over this tab", icon = "terminal" },
	{ id = "tab", title = "New tab", subtitle = "In this session", icon = "plus" },
	{ id = "session", title = "New session", subtitle = "1 tab in a new session", icon = "code" },
}

-- Asks where to open label: a floating pane, a tab or a session. Without a
-- current session only a new session makes sense, so nothing is asked.
-- Returns nil when the person cancelled.
function M.choose_place(ctx, label)
	if ctx.session_id == nil then
		return "session"
	end
	return M.pick({ title = "Open " .. label .. " in", items = PLACES })
end

-- Asks with rex.ui.pick and returns the answer, or nil when the person
-- cancelled. Any other reason for not getting an answer is an error.
function M.pick(spec)
	if rex.ui == nil then
		error(spec.title .. " needs rex.ui, which this Rex server is too old for. Restart the Rex server to finish updating.", 0)
	end
	local answer, why, detail = rex.ui.pick(spec)
	if answer == nil and why ~= "cancelled" then
		error(spec.title .. ": no answer (" .. tostring(why) .. (detail and (": " .. detail) or "") .. ")", 0)
	end
	return answer
end

-- Feeds one line of `git worktree list --porcelain` into list. Returns false
-- for lines that aren't part of that output.
function M.read_worktree_line(list, line)
	local current = list[#list]
	if line:match("^worktree ") then
		table.insert(list, { path = line:sub(10) })
	elseif current == nil then
		return false
	elseif line:match("^branch ") then
		current.branch = (line:sub(8):gsub("^refs/heads/", ""))
	elseif line:match("^HEAD ") then
		current.head = line:sub(6, 12)
	elseif line == "bare" or line:match("^prunable") then
		current.skip = true
	end
	return true
end

local function cwd_of(block_id)
	local proc = rex.block.call(M.TERMINAL, "process", { block_id = block_id })
	local fg = proc and proc.foreground or {}
	if fg.cwd then
		return fg.cwd
	end
	-- Some programs (e.g. top) hide their cwd; fall back to the shell's.
	for _, ancestor in ipairs(proc and proc.ancestors or {}) do
		if ancestor.cwd then
			return ancestor.cwd
		end
	end
	return nil
end

-- Prints the pane's worktree root, then `git worktree list --porcelain`.
local LIST_SCRIPT = [[
PATH="/opt/homebrew/bin:$PATH"
git -C "$1" rev-parse --show-toplevel && git -C "$1" worktree list --porcelain
]]

-- Returns the usable worktrees (main one first) of the repo the focused pane
-- is in, and the path of the worktree the pane is in. what names the action
-- in errors.
function M.repo_worktrees(ctx, what)
	local block_id = M.must(ctx.block_id, what .. " needs a focused pane in a git repo")
	local cwd = M.must(cwd_of(block_id), "Could not read the pane's working directory")
	local r, err = rex.exec({ "sh", "-c", LIST_SCRIPT, "sh", cwd })
	if r == nil then
		error("Could not list worktrees: " .. tostring(err), 0)
	end
	if r.code ~= 0 then
		error("Not in a git repo: " .. M.tilde(cwd), 0)
	end
	local current = r.stdout:match("^[^\n]+")
	local worktrees = {}
	for line in r.stdout:gmatch("[^\n]+") do
		M.read_worktree_line(worktrees, line)
	end
	return M.usable_worktrees(worktrees), current
end

-- Drops bare and prunable worktrees, keeping the main one first.
function M.usable_worktrees(list)
	local kept = {}
	for _, w in ipairs(list) do
		if not w.skip then
			table.insert(kept, w)
		end
	end
	return kept
end

function M.worktree_title(w)
	return w.branch or ("detached at " .. (w.head or "?"))
end

-- rex.ui.pick items for a repo's worktrees, the main one (root) first.
-- current, when given, is the path of the worktree to mark as current.
function M.worktree_items(worktrees, root, current)
	local items = {}
	for i, w in ipairs(worktrees) do
		local inside = w.path:sub(1, #root + 1) == root .. "/"
		local tags = {}
		if i == 1 then
			table.insert(tags, "main")
		end
		if w.path == current then
			table.insert(tags, "current")
		end
		table.insert(items, {
			id = w.path,
			title = M.worktree_title(w),
			subtitle = inside and w.path:sub(#root + 2) or M.tilde(w.path),
			icon = "branch",
			detail = #tags > 0 and table.concat(tags, ", ") or nil,
		})
	end
	return items
end

return M
