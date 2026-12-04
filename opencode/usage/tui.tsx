/** @jsxImportSource @opentui/solid */
import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { createResource, For, Match, Switch } from "solid-js"
import { UsageRpc, type ClaudeUsage, type ClaudeWindow, type Quota, type Usage } from "./rpc.ts"

const LABELS: Record<string, string> = {
  premium_interactions: "Premium requests",
  chat: "Chat",
  completions: "Completions",
  five_hour: "Current session (5h)",
  seven_day: "Weekly (all models)",
  seven_day_opus: "Weekly (Opus)",
  seven_day_sonnet: "Weekly (Sonnet)",
}

const BAR_WIDTH = 30

function formatNumber(value: number) {
  return Math.round(value).toLocaleString("en-US")
}

function formatReset(date?: string) {
  if (!date) return
  const reset = new Date(date)
  if (Number.isNaN(reset.getTime())) return date
  const days = Math.max(0, Math.ceil((reset.getTime() - Date.now()) / 86_400_000))
  return `${reset.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" })} (in ${days} day${days === 1 ? "" : "s"})`
}

function formatResetTime(date?: string) {
  if (!date) return
  const reset = new Date(date)
  if (Number.isNaN(reset.getTime())) return date
  const minutes = Math.max(0, Math.round((reset.getTime() - Date.now()) / 60_000))
  const relative =
    minutes >= 1440
      ? `${Math.floor(minutes / 1440)}d ${Math.floor((minutes % 1440) / 60)}h`
      : `${Math.floor(minutes / 60)}h ${minutes % 60}m`
  return `${reset.toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" })} (in ${relative})`
}

function Bar(props: { used: number }) {
  const context = usePlugin()
  const theme = context.theme
  const used = () => Math.min(100, Math.max(0, props.used))
  const filled = () => Math.round((used() / 100) * BAR_WIDTH)
  const color = () =>
    used() >= 90
      ? theme.text.feedback.error.base
      : used() >= 70
        ? theme.text.feedback.warning.base
        : theme.text.feedback.success.base
  return (
    <text>
      <span style={{ fg: color() }}>{"█".repeat(filled())}</span>
      <span style={{ fg: theme.text.muted }}>{"░".repeat(BAR_WIDTH - filled())}</span>
      <span style={{ fg: theme.text.base }}> {used().toFixed(1)}% used</span>
    </text>
  )
}

function ClaudeWindowRow(props: { window: ClaudeWindow }) {
  const context = usePlugin()
  const theme = context.theme
  return (
    <box flexDirection="column" paddingTop={1}>
      <text fg={theme.text.base}>
        <b>{LABELS[props.window.id] ?? props.window.id}</b>
      </text>
      <Bar used={props.window.utilization} />
      {formatResetTime(props.window.resetsAt) ? (
        <text fg={theme.text.muted}>Resets {formatResetTime(props.window.resetsAt)}</text>
      ) : null}
    </box>
  )
}

function QuotaRow(props: { quota: Quota }) {
  const context = usePlugin()
  const theme = context.theme
  const used = () => 100 - props.quota.percentRemaining
  const label = LABELS[props.quota.id] ?? props.quota.id

  return (
    <box flexDirection="column" paddingTop={1}>
      <text fg={theme.text.base}>
        <b>{label}</b>
      </text>
      <Switch>
        <Match when={props.quota.unlimited}>
          <text fg={theme.text.muted}>Unlimited</text>
        </Match>
        <Match when={true}>
          <Bar used={used()} />
          <text fg={theme.text.muted}>
            {formatNumber(props.quota.entitlement - props.quota.remaining)} / {formatNumber(props.quota.entitlement)}{" "}
            used · {formatNumber(props.quota.remaining)} remaining
            {props.quota.overageCount > 0 ? ` · ${formatNumber(props.quota.overageCount)} overage` : ""}
            {props.quota.overagePermitted ? "" : " · overage disabled"}
          </text>
        </Match>
      </Switch>
    </box>
  )
}

async function load<T>(call: () => Promise<unknown>): Promise<T | { error: string }> {
  // The server plugin loads lazily per location, so the first call can hit `rpc.unavailable`.
  for (let attempt = 0; ; attempt++) {
    try {
      return (await call()) as T
    } catch (error) {
      const { type, data, message } = error as { type?: string; message?: string; data?: { reason?: string } }
      const unavailable = type === "rpc.unavailable" || /RPC is unavailable/.test(message ?? "")
      if (unavailable && attempt < 20) {
        await new Promise((resolve) => setTimeout(resolve, 250))
        continue
      }
      return { error: data?.reason ?? (error instanceof Error ? error.message : String(error)) }
    }
  }
}

function UsageDialog() {
  const context = usePlugin()
  const theme = context.theme
  const [usage] = createResource(() => load<Usage>(() => context.client.rpc(UsageRpc).copilot({})))
  const [claude] = createResource(() => load<ClaudeUsage>(() => context.client.rpc(UsageRpc).claude({})))

  return (
    <box flexDirection="column" paddingLeft={2} paddingRight={2} paddingBottom={1}>
      <text fg={theme.text.base}>
        <b>GitHub Copilot usage</b>
      </text>
      <Switch>
        <Match when={usage.loading}>
          <text fg={theme.text.muted}>Loading…</text>
        </Match>
        <Match when={usage() && "error" in usage()!}>
          <text fg={theme.text.feedback.error.base}>{(usage() as { error: string }).error}</text>
          <text fg={theme.text.muted}>Log in to GitHub Copilot with /connect or run `gh auth login`.</text>
        </Match>
        <Match when={usage() as Usage | undefined}>
          {(value) => (
            <box flexDirection="column">
              <text fg={theme.text.muted}>
                Plan: {value().plan ?? "unknown"}
                {formatReset(value().resetDate) ? ` · Resets ${formatReset(value().resetDate)}` : ""}
              </text>
              <For each={value().quotas.filter((quota) => !quota.unlimited)}>{(quota) => <QuotaRow quota={quota} />}</For>
              <text fg={theme.text.muted} paddingTop={1}>
                Source: {value().source}
              </text>
            </box>
          )}
        </Match>
      </Switch>
      <text fg={theme.text.base} paddingTop={1}>
        <b>Claude usage</b>
      </text>
      <Switch>
        <Match when={claude.loading}>
          <text fg={theme.text.muted}>Loading…</text>
        </Match>
        <Match when={claude() && "error" in claude()!}>
          <text fg={theme.text.feedback.error.base}>{(claude() as { error: string }).error}</text>
          <text fg={theme.text.muted}>Log in to Anthropic with /connect or run `claude` and sign in.</text>
        </Match>
        <Match when={claude() as ClaudeUsage | undefined}>
          {(value) => (
            <box flexDirection="column">
              {value().windows.length === 0 ? <text fg={theme.text.muted}>No plan usage limits reported</text> : null}
              <For each={value().windows}>{(window) => <ClaudeWindowRow window={window} />}</For>
              {value().extra
                ? (() => {
                    const extra = value().extra!
                    const money = (amount: number) =>
                      amount.toLocaleString("en-US", { style: "currency", currency: extra.currency })
                    return (
                      <box flexDirection="column" paddingTop={1}>
                        <text fg={theme.text.base}>
                          <b>Extra usage (monthly)</b>
                        </text>
                        <Bar used={extra.utilization} />
                        <text fg={theme.text.muted}>
                          {money(extra.used)} / {money(extra.limit)} spent
                        </text>
                      </box>
                    )
                  })()
                : null}
              <text fg={theme.text.muted} paddingTop={1}>
                Source: {value().source}
              </text>
            </box>
          )}
        </Match>
      </Switch>
    </box>
  )
}

export default Plugin.define({
  id: "jessul01.usage.tui",
  setup(context) {
    return context.ui.slot({
      append: "app",
      render: () => {
        context.keymap.layer(() => ({
          mode: "global",
          commands: [
            {
              id: "jessul01.usage.show",
              title: "Show usage limits",
              group: "Usage",
              palette: true,
              slash: { name: "usg" },
              run: () => {
                context.ui.dialog.set({ size: "medium" })
                context.ui.dialog.show(() => <UsageDialog />)
              },
            },
          ],
        }))
        return null
      },
    })
  },
})
