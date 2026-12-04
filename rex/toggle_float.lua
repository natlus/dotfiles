-- toggle_float: toggle a named floating pane in the active tab.
--
--   rex do toggle_float name=nvim command=nvim
--   rex do toggle_float name=lazygit command=lazygit
--   rex do toggle_float name=shell
--
-- If a floating pane with a block labeled `name` exists in the active tab:
--   - if it is visible and focused, minimize it
--   - otherwise, restore, raise, and focus it
-- If none exists, create one in the current pane's working directory.

local P = require("projects")

local function cwd_of(block_id)
	if block_id == nil then
		return nil
	end
	local proc = rex.block.call(P.TERMINAL, "process", { block_id = block_id })
	local fg = proc and proc.foreground or {}
	if fg.cwd then
		return fg.cwd
	end
	for _, ancestor in ipairs(proc and proc.ancestors or {}) do
		if ancestor.cwd then
			return ancestor.cwd
		end
	end
	return nil
end

local function find_active_window(view)
	for _, w in ipairs(view.windows or {}) do
		if w.window_id == view.active_window_id then
			return w
		end
	end
	return nil
end

local function layer_has_block(layer, block_id)
	if block_id == nil then
		return false
	end
	for _, b in ipairs(layer.blocks or {}) do
		if b.block_id == block_id then
			return true
		end
	end
	return false
end

local function find_named_float(window, name)
	for _, layer in ipairs(window.layers or {}) do
		if layer.kind == "floating" then
			for _, b in ipairs(layer.blocks or {}) do
				if b.label == name then
					return layer
				end
			end
		end
	end
	return nil
end

rex.action({
	name = "toggle_float",
	title = "Toggle Floating Pane",
	description = "Toggle a named floating pane in the active tab, creating it if it doesn't exist.",
	category = "Layout",
	keywords = "float floating pane toggle nvim lazygit shell",
	args = { name = "string", command = "string?" },
	run = function(ctx, args)
		local session_id = P.must(ctx.session_id, "toggle_float needs an active session")
		local view = P.must(rex.call("session.view", { session_id = session_id }))
		local window = P.must(find_active_window(view), "No active window")

		local layer = find_named_float(window, args.name)
		if layer ~= nil then
			local focused = layer.state ~= "minimized" and layer_has_block(layer, window.focused_block_id)
			if focused then
				P.must(rex.call("session.set_layer_state", {
					session_id = session_id,
					layer_id = layer.layer_id,
					state = "minimized",
				}))
			else
				P.must(rex.call("session.set_layer_state", {
					session_id = session_id,
					layer_id = layer.layer_id,
					state = "normal",
					focus = true,
				}))
			end
			return
		end

		local cwd = cwd_of(window.focused_block_id or ctx.block_id) or P.HOME
		local command = args.command ~= "" and args.command or nil
		P.must(rex.call("session.new_layer", {
			session_id = session_id,
			window_id = window.window_id,
			bounds = { 0.05, 0.05, 0.9, 0.9 },
			focus = true,
			layout = P.pane(cwd, command, args.name),
		}))
	end,
})
