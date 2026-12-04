import { access, readFile, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { Plugin } from "@opencode/plugin"
import { SubagentsRpc, type AgentFile, type ModelRef, type State } from "./rpc.ts"

// Sets a subagent's model by rewriting `model:` in the frontmatter of the
// Markdown file that defines it. Plugin agent transforms run before config is
// merged, so they cannot override a configured model; the file is the source
// of truth. Agent files are not watched, so the TUI reloads the location after.

const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  )

function globalDir() {
  const base = process.env.XDG_CONFIG_HOME || join(homedir(), ".config")
  return join(base, "opencode")
}

// Highest precedence first: the nearest project `.opencode` up to the
// filesystem root (as OpenCode discovers them), then global.
async function findFile(agentID: string, directory: string) {
  if (agentID.startsWith("/") || agentID.split("/").some((part) => part === ".." || part === "")) return
  const candidates: string[] = []
  for (let dir = resolve(directory); ; dir = dirname(dir)) {
    candidates.push(join(dir, ".opencode", "agents", `${agentID}.md`), join(dir, ".opencode", "agent", `${agentID}.md`))
    if (dirname(dir) === dir) break
  }
  candidates.push(join(globalDir(), "agents", `${agentID}.md`), join(globalDir(), "agent", `${agentID}.md`))
  for (const candidate of candidates) if (await exists(candidate)) return candidate
}

const BOM = "﻿"
const FRONTMATTER = /^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(\r?\n|$)/
const MODEL_KEY = /^["']?model["']?\s*:/

function format(model: ModelRef) {
  const value = `${model.providerID}/${model.id}${model.variant ? `#${model.variant}` : ""}`
  // Plain YAML scalar when safe, otherwise a double-quoted string.
  return /^[\w./+-][\w./#:+-]*$/.test(value) && !value.endsWith(":") ? value : JSON.stringify(value)
}

function parse(value: string): ModelRef | null {
  let raw = value.replace(/\s+#.*$/, "").trim()
  if (/^["']/.test(raw)) raw = raw.slice(1, -1)
  const match = /^([^/]+)\/([^#]+)(?:#(.+))?$/.exec(raw)
  if (!match) return null
  return { providerID: match[1], id: match[2], ...(match[3] ? { variant: match[3] } : {}) }
}

// Index of the `model:` line and the end of its value (indented or blank follow-on lines).
function modelRange(lines: string[]) {
  const start = lines.findIndex((l) => MODEL_KEY.test(l))
  if (start < 0) return
  let end = start + 1
  for (let i = start + 1; i < lines.length; i++) {
    if (/^\s+\S/.test(lines[i])) end = i + 1
    else if (lines[i].trim() !== "") break
  }
  return { start, end }
}

function readModel(text: string): ModelRef | null {
  const match = FRONTMATTER.exec(text.startsWith(BOM) ? text.slice(1) : text)
  if (!match?.[1]) return null
  const lines = match[1].split(/\r?\n/)
  const range = modelRange(lines)
  if (!range) return null
  const inline = lines[range.start].replace(MODEL_KEY, "").trim()
  if (inline) return parse(inline)
  // Expanded form: providerID / model (or id) / variant.
  const field = (name: string) =>
    lines
      .slice(range.start + 1, range.end)
      .map((l) => new RegExp(`^\\s+${name}\\s*:\\s*(.+)$`).exec(l)?.[1]?.replace(/^["']|["']$/g, "").trim())
      .find(Boolean)
  const providerID = field("providerID")
  const id = field("model") ?? field("id")
  if (!providerID || !id) return null
  const variant = field("variant")
  return { providerID, id, ...(variant ? { variant } : {}) }
}

function setModel(input: string, model: ModelRef | null): string {
  const bom = input.startsWith(BOM) ? BOM : ""
  const text = input.slice(bom.length)
  const eol = text.includes("\r\n") ? "\r\n" : "\n"
  const line = model ? `model: ${format(model)}` : undefined
  const match = FRONTMATTER.exec(text)
  if (!match) {
    // Never prepend a second block in front of frontmatter we failed to parse.
    if (text.startsWith("---")) throw new Error("Could not parse the file's frontmatter")
    return line ? `${bom}---${eol}${line}${eol}---${eol}${text}` : input
  }

  const lines = match[1] === undefined ? [] : match[1].split(/\r?\n/)
  const range = modelRange(lines)
  if (range) lines.splice(range.start, range.end - range.start, ...(line ? [line] : []))
  else if (line) {
    const mode = lines.findIndex((l) => /^mode\s*:/.test(l))
    lines.splice(mode >= 0 ? mode + 1 : lines.length, 0, line)
  }
  const body = lines.length ? `${lines.join(eol)}${eol}` : ""
  return `${bom}---${eol}${body}---${match[2]}${text.slice(match[0].length)}`
}

export default Plugin.define({
  id: "jessul01.subagents",
  async setup(ctx) {
    await ctx.rpc.register(SubagentsRpc, {
      state: async () => {
        const result = (await ctx.agent.list()) as unknown
        const list = (Array.isArray(result) ? result : (result as { data?: unknown[] })?.data) ?? []
        const files: State["files"] = {}
        for (const agent of list as Array<{ id: string }>) {
          const path = await findFile(agent.id, ctx.location.directory)
          if (!path) continue
          const entry: AgentFile = { path, model: await readFile(path, "utf8").then(readModel, () => null) }
          files[agent.id] = entry
        }
        return { files }
      },
      set: async (input, context) => {
        const { agentID, model } = input as { agentID: string; model: ModelRef | null }
        const file = await findFile(agentID, ctx.location.directory)
        if (!file)
          return context.error("failed", "No agent file", {
            reason: `${agentID} is not defined by a Markdown agent file, so it cannot be edited here`,
          })
        try {
          const before = await readFile(file, "utf8")
          const after = setModel(before, model)
          if (after !== before) await writeFile(file, after)
        } catch (error) {
          return context.error("failed", "Could not update agent file", {
            reason: `${file}: ${error instanceof Error ? error.message : String(error)}`,
          })
        }
        return { file }
      },
    })
  },
})
