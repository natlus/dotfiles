import { Plugin } from "@opencode/plugin/tui"
import { SubagentsRpc, type ModelRef, type State } from "./rpc.ts"

type Context = Parameters<Parameters<typeof Plugin.define>[0]["setup"]>[0]

type ModelInfo = {
  id: string
  providerID: string
  name: string
  enabled?: boolean
  variants?: Array<{ id: string }>
  time?: { released?: number }
}

type AgentInfo = {
  id: string
  mode: "primary" | "subagent" | "all"
  hidden: boolean
  model?: ModelRef
}

const INHERIT = "\u0000inherit"
const TITLE = "Subagents"

const key = (model: { providerID: string; id: string }) => `${model.providerID}/${model.id}`

const same = (a: ModelRef | null | undefined, b: ModelRef | null | undefined) =>
  (a ? `${key(a)}#${a.variant ?? ""}` : "") === (b ? `${key(b)}#${b.variant ?? ""}` : "")

async function rpc<T>(call: () => Promise<T>): Promise<T> {
  // The server part loads lazily per location, so the first call can hit `rpc.unavailable`.
  for (let attempt = 0; ; attempt++) {
    try {
      return await call()
    } catch (error) {
      const { type, message } = error as { type?: string; message?: string }
      const unavailable = type === "rpc.unavailable" || /RPC is unavailable/.test(message ?? "")
      if (!unavailable || attempt >= 20) throw error
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
  }
}

function errorMessage(error: unknown) {
  const { data, message } = error as { data?: { reason?: string }; message?: string }
  return data?.reason ?? message ?? String(error)
}

function select<T>(
  context: Context,
  options: {
    title: string
    current?: T
    options: readonly {
      title: string
      value: T
      description?: string
      footer?: string
      category?: string
      disabled?: boolean
    }[]
  },
): Promise<T | undefined> {
  let picked: { value: T } | undefined
  return context.ui.dialog
    .select<T>({
      ...options,
      actions: [
        {
          bind: "return",
          title: "ok",
          side: "right",
          onTrigger: (value) => {
            picked = { value }
            context.ui.dialog.clear()
          },
        },
      ],
    })
    .then((value) => (picked ? picked.value : value))
}

async function snapshot(context: Context) {
  const location = context.location ?? context.data.location.default()
  context.data.location.agent.invalidate(location)
  const [state] = await Promise.all([
    rpc(() => context.client.rpc(SubagentsRpc).state({})) as Promise<State>,
    context.data.location.agent.sync(location),
    context.data.location.model.sync(location),
    context.data.location.provider.sync(location),
  ])
  const agents = ((context.data.location.agent.list(location) ?? []) as AgentInfo[])
    .filter((agent) => !agent.hidden && agent.mode !== "primary")
    .toSorted((a, b) => a.id.localeCompare(b.id))
  // Saved in the agent file but not loaded yet.
  const pending = agents.filter((a) => state.files[a.id] && !same(state.files[a.id].model, a.model))
  return { location, state, agents, pending }
}

// Agent files are read when a location loads, so saved changes apply on reload.
async function reload(context: Context, count: number) {
  const confirmed = await context.ui.dialog.confirm({
    title: "Apply subagent models",
    message: `Reload configuration to apply ${count} change${count === 1 ? "" : "s"}? Running sessions continue; pending permission prompts are cancelled.`,
    label: { confirm: "Reload", cancel: "Later" },
  })
  if (!confirmed) {
    context.ui.toast.show({ title: TITLE, message: "Saved. Run /reload to apply.", variant: "info" })
    return
  }
  try {
    await (context.client as unknown as { location: { reload(input: object): Promise<unknown> } }).location.reload({})
  } catch (error) {
    context.ui.toast.show({
      title: TITLE,
      message: `Saved, but reload failed (${errorMessage(error)}). Run /reload to apply.`,
      variant: "warning",
    })
    return
  }
  const { pending } = await snapshot(context)
  if (pending.length === 0) context.ui.toast.show({ title: TITLE, message: "Subagent models applied", variant: "success" })
  else
    context.ui.toast.show({
      title: TITLE,
      message: `Reloaded, but ${pending.map((a) => a.id).join(", ")} still use another model. Another config layer may set it.`,
      variant: "warning",
    })
}

async function run(context: Context) {
  let focus: string | undefined
  let pendingCount = 0
  try {
    for (;;) {
      const { location, state, agents, pending } = await snapshot(context)
      pendingCount = pending.length
      const models = ((context.data.location.model.list(location) ?? []) as ModelInfo[]).filter(
        (m) => m.enabled !== false,
      )
      const providers = new Map(
        ((context.data.location.provider.list(location) ?? []) as Array<{ id: string; name?: string }>).map((p) => [
          p.id,
          p.name ?? p.id,
        ]),
      )
      const provider = (id: string) => providers.get(id) ?? id

      const label = (model: ModelRef | null | undefined) => {
        if (!model) return "Session model (inherited)"
        const info = models.find((m) => m.providerID === model.providerID && m.id === model.id)
        const name = info ? `${info.name} · ${provider(model.providerID)}` : key(model)
        return model.variant ? `${name} · ${model.variant}` : name
      }

      if (agents.length === 0) {
        context.ui.toast.show({ title: TITLE, message: "No subagents are configured.", variant: "info" })
        return
      }

      // Show what the file says, since that is what applies after reload.
      const effective = (agent: AgentInfo) => (state.files[agent.id] ? state.files[agent.id].model : agent.model)
      const describe = (agent: AgentInfo) => {
        const text = label(effective(agent))
        if (!state.files[agent.id]) return `${text} · not an agent file`
        return pending.includes(agent) ? `${text} · reload to apply` : text
      }

      const agentID = await select<string>(context, {
        title: TITLE,
        current: focus ?? agents.find((a) => state.files[a.id])?.id,
        options: agents.map((agent) => ({
          title: agent.id,
          value: agent.id,
          description: describe(agent),
          disabled: !state.files[agent.id],
        })),
      })
      if (!agentID) return
      focus = agentID
      const current = effective(agents.find((a) => a.id === agentID)!)

      const choices = models.toSorted(
        (a, b) =>
          provider(a.providerID).localeCompare(provider(b.providerID)) ||
          (b.time?.released ?? 0) - (a.time?.released ?? 0),
      )
      const picked = await select<string>(context, {
        title: `Model for ${agentID}`,
        current: current ? key(current) : INHERIT,
        options: [
          {
            title: "Session model",
            value: INHERIT,
            description: "Inherit the parent session's model",
            category: "Default",
          },
          ...choices.map((m) => ({
            title: m.name,
            value: key(m),
            description: m.id,
            category: provider(m.providerID),
          })),
        ],
      })
      if (!picked) continue

      let next: ModelRef | null = null
      if (picked !== INHERIT) {
        const model = choices.find((m) => key(m) === picked)!
        let variant: string | undefined
        if (model.variants?.length) {
          const previous = current && key(current) === picked ? current.variant : undefined
          const chosen = await select<string>(context, {
            title: `Variant for ${model.name}`,
            current: previous ?? "",
            options: [
              { title: "Default", value: "", description: "The model's default settings" },
              ...model.variants.map((v) => ({ title: v.id, value: v.id })),
            ],
          })
          if (chosen === undefined) continue
          variant = chosen || undefined
        }
        next = { providerID: model.providerID, id: model.id, ...(variant ? { variant } : {}) }
      }

      try {
        await rpc(() => context.client.rpc(SubagentsRpc).set({ agentID, model: next }))
        context.ui.toast.show({ title: TITLE, message: `${agentID} → ${label(next)}`, variant: "success" })
      } catch (error) {
        context.ui.toast.show({ title: TITLE, message: errorMessage(error), variant: "error" })
      }
    }
  } finally {
    // Recount from disk so saves made in this pass are included.
    const pending = await snapshot(context).then(
      (s) => s.pending.length,
      () => pendingCount,
    )
    if (pending) await reload(context, pending)
  }
}

export default Plugin.define({
  id: "jessul01.subagents.tui",
  setup(context) {
    let running = false
    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "jessul01.subagents.open",
          title: "Switch subagent models",
          group: "Agent",
          palette: true,
          slash: { name: "subagents" },
          run: () => {
            if (running) return
            running = true
            run(context)
              .catch((error) => context.ui.toast.show({ title: TITLE, message: errorMessage(error), variant: "error" }))
              .finally(() => {
                running = false
              })
          },
        },
      ],
    }))
  },
})
