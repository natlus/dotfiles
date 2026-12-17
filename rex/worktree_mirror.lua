-- worktree_mirror: create a git worktree on a new branch from the remote's
-- default branch (or from base, or on the branch itself if it already exists
-- locally), then ask where to open it:
--
-- - tab: a new tab in this session running the calling agent in the worktree.
-- - session: a new session named after the branch, with 1 tab running the
--   calling agent in the worktree, and switch to it.
-- - none: only create the worktree and branch.
--
--   rex do worktree_mirror name=my-feature
--   rex do worktree_mirror --args '{"name":"my-feature","task":"Fix …"}'
--   rex do worktree_mirror --args '{"name":"my-feature","mode":"tab"}'
--   rex do worktree_mirror --args '{"name":"my-feature","base":"other-branch"}'
--
-- Without a name, the palette asks for one. Without a mode, the palette asks
-- where to open the worktree; cancelling either question creates nothing.
-- These prompts are for interactive use only: agent calls (resume/attach)
-- must pass name and mode, having asked the user in their own UI.
-- With a task, the agent in the worktree starts with it as its first prompt.
-- With resume (the calling claude or opencode conversation ID), a fork of that
-- conversation continues in the worktree instead, unless the worktree isn't
-- opened. The calling agent keeps running.

local P = require("projects")

local TERMINAL = "com.superlogical.terminal"
local SHELL_FLAVOR = "com.superlogical.terminal.shell"
local WORKTREES_DIR = ".claude/worktrees"
-- Typed into each mirrored pane inside the repo before its command runs.
local SETUP_COMMAND = "~/.config/rex/worktree-setup.sh"
-- How each agent CLI takes an initial prompt, keyed by process name.
local AGENT_TASK_FLAGS = { claude = "", codex = "", opencode = "--prompt " }
-- Builds of an agent that run under another process name.
local AGENT_ALIASES = { ["opencode-native"] = "opencode" }
-- How each agent CLI resumes a conversation by ID (a fork of it, see
-- resume_launch).
local AGENT_RESUME_FLAGS = { claude = "--resume ", opencode = "--session " }
-- The agent command is typed into the new pane, and the terminal driver
-- drops typed input past about 1 KiB per line (MAX_CANON on macOS); see
-- input_line. Longer tasks are written to this file in the worktree, kept out
-- of git through info/exclude, and the agent is told to read it.
local MAX_INLINE_TASK = 500
local TASK_FILE = ".rex-task.md"

local function quote(s)
	return "'" .. (s:gsub("'", "'\\''")) .. "'"
end

-- Runs a shell command and returns its trimmed output and exit status.
-- The Rex app doesn't inherit the login shell's PATH, so Homebrew tools that
-- git shells out to (e.g. git-lfs) would otherwise be missing.
local function run(cmd)
	local r, err = rex.exec({ "sh", "-c", 'PATH="/opt/homebrew/bin:$PATH"; ' .. cmd .. " 2>&1" })
	if r == nil then
		return err, 1
	end
	return (r.stdout:gsub("%s+$", "")), r.code
end

local function git(dir, args)
	local out, code = run("git -C " .. quote(dir) .. " " .. args)
	if code ~= 0 then
		return nil, out
	end
	return out
end

local function must(value, err)
	if value == nil then
		error(err, 0)
	end
	return value
end

-- Below MAX_CANON (1024 on macOS, newline included), with some margin.
local MAX_INPUT_LINE = 900

-- The line typed into a new pane to run steps. A line the terminal driver
-- would cut short (see MAX_INLINE_TASK) is written to a script that the pane's
-- shell sources instead, so variables like $rex_fork still work. The script
-- removes itself first.
local function input_line(steps)
	local line = table.concat(steps, " && ")
	if #line <= MAX_INPUT_LINE then
		return line .. "\n"
	end
	local path, code = run('mktemp "${TMPDIR:-/tmp}/rex-launch.XXXXXX"')
	if code ~= 0 then
		error("Could not create the launch script: " .. path, 0)
	end
	local r, err = rex.exec({
		"sh",
		"-c",
		'printf "rm -f %s\\n%s\\n" "$1" "$2" > "$3"',
		"sh",
		quote(path),
		line,
		path,
	})
	if r == nil or r.code ~= 0 then
		error("Could not write the launch script: " .. (r and ((r.stdout or "") .. (r.stderr or "")) or tostring(err)), 0)
	end
	return ". " .. quote(path) .. "\n"
end

-- session_id is needed for a block outside the session the action runs in.
local function process_of(block_id, session_id)
	local proc = rex.block.call(TERMINAL, "process", { block_id = block_id, session_id = session_id })
	local fg = proc and proc.foreground or {}
	-- Some programs (e.g. top) hide their cwd; fall back to the shell's.
	if fg.cwd == nil then
		for _, ancestor in ipairs(proc and proc.ancestors or {}) do
			if ancestor.cwd then
				fg.cwd = ancestor.cwd
				break
			end
		end
	end
	return fg
end

-- Which agent CLI a process is, and the command that starts it, or nil.
-- Claude Code's process is named after its version (e.g. 2.1.326), so argv0
-- is checked as well as the name.
local function agent_of(fg)
	for _, command in ipairs({ fg.name or "", (fg.argv0 or ""):match("[^/]*$") }) do
		local name = AGENT_ALIASES[command] or command
		if AGENT_TASK_FLAGS[name] then
			return name, command
		end
	end
	return nil
end
-- The full command line of a pane's foreground program, or nil when the pane
-- sits at a shell prompt (login shells have an argv0 starting with "-").
local function command_of(fg)
	if fg.pid == nil or (fg.argv0 or ""):sub(1, 1) == "-" then
		return nil
	end
	local cmd, code = run("ps -o command= -p " .. fg.pid)
	if code ~= 0 or cmd == "" then
		return nil
	end
	-- Don't re-run whatever triggered this action.
	if cmd:match("^rex%s") or cmd:match("/rex%s") then
		return nil
	end
	return cmd
end

-- The agent to start in a worktree pane: the one in the source pane, or the
-- first agent running in this session when the source pane isn't one.
local function find_agent(source_process, view)
	local agent, command = agent_of(source_process)
	if agent then
		return agent, command
	end
	for _, w in ipairs(view.windows or {}) do
		for _, layer in ipairs(w.layers or {}) do
			for _, b in ipairs(layer.blocks or {}) do
				if b.creator_name == TERMINAL then
					agent, command = agent_of(process_of(b.block_id, view.session_id))
					if agent then
						return agent, command
					end
				end
			end
		end
	end
	return nil
end

-- Sessions this action attached to for a view, so it can detach from them.
local attached = {}

-- A session's view. Calls on a session this action isn't attached to are
-- refused, so it attaches first when needed.
local function view_of(session_id)
	local view = rex.call("session.view", { session_id = session_id })
	if view == nil then
		local r = must(rex.call("session.attach", { session_id = session_id }))
		attached[session_id] = true
		view = r.view
	end
	return must(view, "Could not read session " .. session_id)
end

-- `claude attach` takes the short ID that `claude agents` shows.
local function attach_id(session_id)
	return session_id:sub(1, 8)
end

-- A Claude Code background session runs in the Claude daemon, not in a pane.
-- Returns the Rex pane where the user follows it, as { session_id, block_id }:
-- a pane attached to it with `claude attach`, or else a `claude agents` pane.
local function viewer_of(claude_session)
	local short = attach_id(claude_session)
	local exact, fallback
	for _, s in ipairs(must(rex.call("session.list", {})).sessions or {}) do
		for _, w in ipairs(view_of(s.session_id).windows or {}) do
			for _, layer in ipairs(w.layers or {}) do
				for _, b in ipairs(layer.blocks or {}) do
					if not exact and b.creator_name == TERMINAL then
						local fg = process_of(b.block_id, s.session_id)
						local cmd = agent_of(fg) == "claude" and command_of(fg) or ""
						local target = cmd:match("%sattach%s+(%S+)")
						local here = { session_id = s.session_id, block_id = b.block_id }
						if target and (target == short or claude_session:sub(1, #target) == target) then
							exact = here
						elseif fallback == nil and cmd:match("%sagents") then
							fallback = here
						end
					end
				end
			end
		end
		if exact then
			break
		end
	end
	local viewer = exact or fallback
	for session_id in pairs(attached) do
		if not (viewer and viewer.session_id == session_id) then
			rex.call("session.detach", { session_id = session_id })
			attached[session_id] = nil
		end
	end
	return viewer
end

local function ask_name()
	local name, why = rex.ui.input({
		title = "New worktree",
		placeholder = "Branch name",
		confirm = "Create worktree",
	})
	if name == nil and why ~= "cancelled" then
		error("New worktree: no answer (" .. tostring(why) .. ")", 0)
	end
	name = name and name:match("^%s*(.-)%s*$")
	return name ~= "" and name or nil
end

-- Asks where to open the worktree, for the palette/keybinding. Agents ask the
-- user in their own UI and pass mode. Returns nil when the person cancelled.
local function ask_mode(src, name)
	local agent = find_agent(src.process, view_of(src.session_id))
	local runs = agent and ("starts " .. agent) or "a shell"
	return P.pick({
		title = "Open " .. name .. " in",
		items = {
			{ id = "tab", title = "New tab", subtitle = "In this session, " .. runs, icon = "plus" },
			{ id = "session", title = "New session", subtitle = "1 tab in a new session, " .. runs, icon = "code" },
			{ id = "none", title = "Don't open", subtitle = "Only create the worktree and branch", icon = "branch" },
		},
	})
end

-- Looks up the human-readable title of a Claude Code session from its JSONL
-- transcript (preferring a user-set custom-title over the generated ai-title).
local function claude_session_title(session_id)
	local out, code = run(
		'for f in "$HOME/.claude/projects/"*/'
			.. quote(session_id .. ".jsonl")
			.. '; do [ -f "$f" ] || continue; '
			.. "jq -rs '([.[] | select(.type == \"custom-title\") | .customTitle] | last) // ([.[] | select(.type == \"ai-title\") | .aiTitle] | last) // empty' \"$f\"; break; done"
	)
	if code ~= 0 or out == "" then
		return nil
	end
	return out:gsub("%s+", " "):match("^%s*(.-)%s*$")
end

-- Returns the title of the calling Claude Code or OpenCode session, if one is
-- available, so the new Rex tab/session can reuse it instead of the branch name.
local function session_title(src)
	if src.attach then
		return claude_session_title(src.attach)
	end
	if not src.resume then
		return nil
	end
	local agent, command = agent_of(src.process)
	if agent == "opencode" then
		local out, code = run(
			command .. " api session.get --param sessionID=" .. quote(src.resume) .. " | jq -r '.data.title // empty'"
		)
		if code ~= 0 or out == "" or out:match("^New session %- ") then
			return nil
		end
		return out:gsub("%s+", " "):match("^%s*(.-)%s*$")
	elseif agent == "claude" then
		return claude_session_title(src.resume)
	end
	return nil
end

-- Where a new branch starts: base if given (fetched first; a branch that only
-- exists on origin resolves to origin/<base>), otherwise the remote's default
-- branch, so commits from whatever the source checkout is on don't leak in.
-- Fetch failures (offline, no remote) are ignored. nil means the current HEAD.
local function start_point(root, base)
	local function fetch(branch)
		run("GIT_TERMINAL_PROMPT=0 git -C " .. quote(root) .. " fetch --quiet origin " .. quote(branch))
	end
	local function resolves(ref)
		return git(root, "rev-parse --verify --quiet " .. quote(ref .. "^{commit}")) ~= nil
	end
	if base then
		fetch((base:gsub("^origin/", "")))
		if not resolves(base) and resolves("origin/" .. base) then
			return "origin/" .. base
		end
		return base
	end
	local default = git(root, "symbolic-ref --quiet --short refs/remotes/origin/HEAD")
	if not default then
		return nil
	end
	fetch((default:gsub("^origin/", "")))
	return default
end

-- Creates the worktree and branch, copies env files, and writes a long task
-- to the task file. Returns what both ways of opening the worktree need.
local function create_worktree(src, args)
	local name = args.name
	local source_cwd = src.process.cwd
	local source_root = must(git(source_cwd, "rev-parse --show-toplevel"))

	local common_dir = must(git(source_root, "rev-parse --path-format=absolute --git-common-dir"))
	local main_root = common_dir:gsub("/%.git/?$", "")
	local worktree = main_root .. "/" .. WORKTREES_DIR .. "/" .. name

	must(git(source_root, "check-ref-format --branch " .. quote(name)))
	local branch_exists = git(source_root, "show-ref --verify --quiet " .. quote("refs/heads/" .. name)) ~= nil
	if branch_exists then
		must(git(source_root, "worktree add " .. quote(worktree) .. " " .. quote(name)))
	else
		local from = start_point(source_root, args.base)
		must(git(
			source_root,
			"worktree add --no-track -b " .. quote(name) .. " " .. quote(worktree) .. (from and " " .. quote(from) or "")
		))
	end

	-- Gitignored env files at the repo root (e.g. .env.local) don't come with
	-- the checkout.
	local env_files = git(source_root, "ls-files --others --ignored --exclude-standard -- '.env*'") or ""
	for file in env_files:gmatch("[^\n]+") do
		local target = worktree .. "/" .. file
		run("mkdir -p " .. quote(target:match("^(.*)/")) .. " && cp -p " .. quote(source_root .. "/" .. file) .. " " .. quote(target))
	end

	local function remap(cwd)
		if cwd and git(cwd, "rev-parse --show-toplevel") == source_root then
			return worktree .. cwd:sub(#source_root + 1), true
		end
		return cwd or worktree, false
	end

	local label = args.title and args.title:gsub("%s+", " "):match("^%s*(.-)%s*$") or nil
	if not label or label == "" then
		label = session_title(src)
	end
	if not label or label == "" then
		label = name
	end

	local task = args.task ~= "" and args.task or nil
	if task and #task > MAX_INLINE_TASK then
		local path = worktree .. "/" .. TASK_FILE
		local exclude = must(git(worktree, "rev-parse --path-format=absolute --git-path info/exclude"))
		local r, err = rex.exec({
			"sh",
			"-c",
			'printf "%s\\n" "$1" > "$2" && mkdir -p "$(dirname "$3")" && '
				.. '{ grep -qxF "/$4" "$3" 2>/dev/null || printf "/%s\\n" "$4" >> "$3"; }',
			"sh",
			task,
			path,
			exclude,
			TASK_FILE,
		})
		if r == nil or r.code ~= 0 then
			error("Could not write the task file: " .. (r and ((r.stdout or "") .. (r.stderr or "")) or tostring(err)), 0)
		end
		task = "Task: " .. label .. ". Read the full brief in " .. path .. " and carry it out."
	end

	return {
		name = name,
		label = label,
		source_block = src.block_id,
		source_process = src.process,
		resume = src.resume,
		attach = src.attach,
		worktree = worktree,
		branch_exists = branch_exists,
		task = task,
		remap = remap,
	}
end

-- The window holding a block, from a session view.
local function window_of(view, block_id)
	for _, w in ipairs(view.windows or {}) do
		for _, layer in ipairs(w.layers or {}) do
			for _, b in ipairs(layer.blocks or {}) do
				if b.block_id == block_id then
					return w
				end
			end
		end
	end
	return nil
end

-- Native OpenCode leaves --prompt in the editor. Submit after setup, then attach.
local function opencode_launch(command, id, task)
	local attach = command .. " --session " .. id
	if not task then
		return attach
	end
	return command .. " api session.prompt --param sessionID=" .. id
		.. ' -d "$(jq -cn --arg text ' .. quote(task)
		.. [[ '{text:$text,resume:true}')" >/dev/null && ]] .. attach
end

-- Forks the conversation of the agent that asked for the worktree and resumes
-- the fork in the worktree, so the context carries over while the original
-- agent keeps running where it was. Returns the steps to run before the setup
-- command and the command that starts the agent. Claude Code forks on resume
-- (--fork-session); OpenCode sessions are forked through its API, and the
-- fork is moved to the worktree since sessions remember their directory.
local function resume_launch(wt, cwd)
	local agent, command = agent_of(wt.source_process)
	local pre, id = {}, quote(wt.resume)
	if agent == "opencode" then
		local body = '{"directory":"' .. cwd:gsub('[\\"]', "\\%0") .. '"}'
		table.insert(
			pre,
			"rex_fork=$("
				.. command
				.. " api session.fork --param sessionID="
				.. id
				.. " -d '{}' | jq -r '.data.id // empty') && [ -n \"$rex_fork\" ]"
		)
		table.insert(pre, command .. ' api session.move --param sessionID="$rex_fork" -d ' .. quote(body) .. " >/dev/null")
		local title_body = '{"title":"' .. wt.label:gsub('[\\"]', "\\%0") .. '"}'
		table.insert(pre, command .. ' api session.update --param sessionID="$rex_fork" -d ' .. quote(title_body) .. " >/dev/null")
		id = '"$rex_fork"'
	elseif agent == "claude" then
		id = id .. " --fork-session"
	end
	local note = "This is a fork of your conversation, opened in the git worktree "
		.. cwd
		.. " (branch "
		.. wt.name
		.. ") in a new Rex pane. The original conversation keeps running separately in its old pane; leave it be. worktree_mirror already succeeded: don't run it again. Work here from now on. "
		.. (wt.task and ("Next: " .. wt.task) or "Continue where you left off.")
	if agent == "opencode" then
		return pre, opencode_launch(command, id, note)
	end
	return pre, command .. " " .. AGENT_RESUME_FLAGS[agent] .. id .. " " .. AGENT_TASK_FLAGS[agent] .. quote(note)
end

-- The steps typed into a new pane in the worktree: setup, then the agent.
-- Returns them with the agent CLI that will run there, if any.
local function pane_steps(wt, cwd, in_repo, agent, command)
	local steps, launch = {}, nil
	if wt.attach then
		launch, agent = "claude attach " .. quote(attach_id(wt.attach)), "claude"
	elseif wt.resume then
		steps, launch = resume_launch(wt, cwd)
	elseif agent == "opencode" then
		local body = '$(jq -cn --arg title ' .. quote(wt.label) .. ' --arg dir ' .. quote(cwd)
			.. [[ '{title:$title,location:{directory:$dir}}')]]
		table.insert(
			steps,
			"rex_ses=$("
				.. command
				.. ' api session.create -d "' .. body .. '"'
				.. " | jq -r '.data.id // empty') && [ -n \"$rex_ses\" ]"
		)
		launch = opencode_launch(command, '"$rex_ses"', wt.task)
	elseif agent then
		launch = command .. (wt.task and (" " .. AGENT_TASK_FLAGS[agent] .. quote(wt.task)) or "")
	end
	if in_repo then
		table.insert(steps, SETUP_COMMAND)
	end
	if launch then
		table.insert(steps, launch)
	end
	return steps, agent
end

-- Builds the single agent block layout for a new tab or session in the worktree.
local function agent_pane_layout(src, wt)
	local view = src.session_id and view_of(src.session_id) or { windows = {} }
	local agent, command = find_agent(wt.source_process, view)

	local cwd, in_repo = wt.remap(wt.source_process.cwd)
	local steps
	steps, agent = pane_steps(wt, cwd, in_repo, agent, command)
	local options = { cwd = cwd }
	if #steps > 0 then
		options.initial_input = input_line(steps)
	end
	local layout = { block = { flavor = SHELL_FLAVOR, label = wt.label, options = options } }
	return layout, agent
end

-- tab: start one agent in the worktree in a new tab in this session.
local function open_tab(src, wt)
	local layout, agent = agent_pane_layout(src, wt)
	local created = must(rex.call("session.new_window", {
		session_id = src.session_id,
		window_label = wt.label,
		layout = layout,
	}))
	return {
		mode = "tab",
		session_id = src.session_id,
		window_id = created.window_id,
		block_id = (created.block_ids or {})[1],
		worktree = wt.worktree,
		branch = wt.name,
		label = wt.label,
		existing_branch = wt.branch_exists,
		task_agent = (wt.task and agent) or nil,
		resumed_agent = (wt.resume and agent) or nil,
		attached = wt.attach and true or nil,
	}
end

-- session: create a new session named after the session title (or branch) with
-- 1 tab running the agent in the worktree, and switch to it.
local function open_session(src, wt)
	local layout, agent = agent_pane_layout(src, wt)
	local windows = { { window_label = wt.label, layout = layout } }
	local created = must(rex.call("session.create", {
		label = "\238\156\165 " .. wt.label,
		initial_windows = windows,
	}))
	local session_id = created.session_id
	local switched = pcall(rex.client.queue, "session.select", { session_id = session_id })

	return {
		mode = "session",
		session_id = session_id,
		window_id = created.initial_windows and created.initial_windows[1] and created.initial_windows[1].window_id or nil,
		block_id = created.initial_windows and created.initial_windows[1] and (created.initial_windows[1].block_ids or {})[1] or nil,
		worktree = wt.worktree,
		branch = wt.name,
		label = wt.label,
		existing_branch = wt.branch_exists,
		switched = switched,
		task_agent = (wt.task and agent) or nil,
		resumed_agent = (wt.resume and agent) or nil,
		attached = wt.attach and true or nil,
	}
end

rex.action({
	name = "worktree_mirror",
	title = "New worktree…",
	description = "Create a git worktree on a new or existing branch, then choose where to open it: a new tab, a new session (1 tab with the agent), or nowhere. With resume, the calling agent's conversation moves into the worktree. A Claude Code background session passes attach and cwd instead, and the worktree opens showing it.",
	category = "Sessions",
	keywords = "git worktree branch session tab",
	args = {
		name = "string?",
		title = "string?",
		task = "string?",
		base = "string?",
		mode = "string?",
		resume = "string?",
		attach = "string?",
		cwd = "string?",
	},
	run = function(ctx, args)
		local resume = args.resume ~= "" and args.resume or nil
		local attach = args.attach ~= "" and args.attach or nil
		local src
		if attach then
			-- A Claude Code background session: no pane of its own, so it names
			-- its directory, and the worktree opens where the user follows it.
			if resume then
				error("Pass either resume or attach, not both", 0)
			end
			local cwd = must(args.cwd ~= "" and args.cwd or nil, "attach needs cwd, the agent's working directory")
			local viewer = viewer_of(attach) or {}
			src = { session_id = viewer.session_id, block_id = viewer.block_id, process = { cwd = cwd }, attach = attach }
		else
			local block_id = must(ctx.block_id, "worktree_mirror needs a pane to start from")
			src = { session_id = ctx.session_id, block_id = block_id, process = process_of(block_id), resume = resume }
			must(src.process.cwd, "Could not read the pane's working directory")
			if resume then
				local agent = agent_of(src.process)
				if not (agent and AGENT_RESUME_FLAGS[agent]) then
					error("resume only works when called from a claude or opencode pane", 0)
				end
			end
		end
		must(git(src.process.cwd, "rev-parse --show-toplevel"))

		-- Agents (resume/attach) ask the user themselves and pass both answers;
		-- the palette prompts are only for interactive use.
		local name = args.name ~= "" and args.name or nil
		local mode = args.mode ~= "" and args.mode or nil
		if (resume or attach) and not (name and mode) then
			error("name and mode are required with resume or attach", 0)
		end
		if name == nil then
			name = ask_name()
			if name == nil then
				return { cancelled = true }
			end
		end
		must(git(src.process.cwd, "check-ref-format --branch " .. quote(name)))

		if mode == nil then
			mode = ask_mode(src, name)
			if mode == nil then
				return { cancelled = true }
			end
		end
		if mode ~= "tab" and mode ~= "session" and mode ~= "none" then
			error("mode must be tab, session or none, not " .. mode, 0)
		end
		if mode == "tab" and src.session_id == nil then
			error("No Rex pane shows this agent, so there's no session to open a tab in", 0)
		end

		-- A background agent continues on its own, so a task isn't passed on.
		local wt = create_worktree(src, {
			name = name,
			title = args.title ~= "" and args.title or nil,
			task = (not attach) and args.task or nil,
			base = args.base ~= "" and args.base or nil,
		})
		if mode == "none" then
			return {
				mode = "none",
				session_id = src.session_id,
				worktree = wt.worktree,
				branch = wt.name,
				existing_branch = wt.branch_exists,
			}
		end
		if mode == "session" then
			return open_session(src, wt)
		end
		return open_tab(src, wt)
	end,
})
