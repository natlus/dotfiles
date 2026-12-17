--!strict
local wm = omniwm

-- Named workspaces: switch & move-and-follow
-- Kept in init.luau because settings.luau only has switchWorkspace.0..8 (workspaces 1-9),
-- while S and T are workspaces 10 and 11.
local workspaces = {
    { key = "C", name = "8", label = "C" },
    { key = "S", name = "10", label = "S" },
    { key = "T", name = "11", label = "T" },
}
for _, ws in workspaces do
    wm.keymap.set("Option+" .. ws.key, function()
        wm.dispatch("workspace", "focus-name", ws.name)
    end, { label = "Switch to workspace " .. ws.label })

    wm.keymap.set("Option+Shift+" .. ws.key, function(ctx)
        if ctx.windowId then
            wm.dispatch("window", "move-to-workspace", ctx.windowId, ws.name)
        end
        wm.dispatch("workspace", "focus-name", ws.name)
    end, { label = "Move window to workspace " .. ws.label })
end

-- Service mode (Escape exits automatically)
local serviceMode = wm.keymap.mode("service")
wm.keymap.set("Option+Shift+Semicolon", serviceMode, { label = "Service mode" })

local function serviceCmd(key: string, label: string, action: ConfigAction)
    wm.keymap.set(key, function()
        wm.dispatch(action)
        wm.dispatch(wm.cmd.exitKeyboardMode())
    end, { mode = "service", label = label })
end

serviceCmd("R", "Balance sizes", wm.cmd.balanceSizes())
serviceCmd("F", "Toggle floating", wm.cmd.toggleFocusedWindowFloating())
serviceCmd("T", "Toggle tabbed column", wm.cmd.toggleColumnTabbed())
serviceCmd("W", "Rescue offscreen windows", wm.cmd.rescueOffscreenWindows())
serviceCmd("S", "Open settings", wm.cmd.openSettings())
serviceCmd("P", "Pause/resume shortcuts", wm.cmd.toggleShortcutPause())
serviceCmd("C", "Center visible columns", wm.cmd.centerVisibleColumns())

wm.keymap.set("A", function()
    wm.dispatch("rule", "apply")
    wm.dispatch(wm.cmd.exitKeyboardMode())
end, { mode = "service", label = "Re-apply app rules" })
