/** @jsxImportSource @opentui/solid */
import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { useKeyboard } from "@opentui/solid"
import { createMemo, createResource, createSignal, For, Match, Show, Switch, type ParentProps } from "solid-js"
import { UsageRpc, type ClaudeUsage, type Quota, type Usage } from "./rpc.ts"

const DIALOG_INSET = 3
const CONTENT_WIDTH = 54
const BAR_WIDTH = 48

const LABELS: Record<string, string> = {
  premium_interactions: "Premium requests",
  chat: "Chat",
  completions: "Completions",
  five_hour: "Session (5h)",
  seven_day: "Weekly (all)",
  seven_day_opus: "Weekly (Opus)",
  seven_day_sonnet: "Weekly (Sonnet)",
}

type PluginContext = ReturnType<typeof usePlugin>

function dialogTheme(context: PluginContext) {
  const theme = context.theme as PluginContext["theme"] & {
    surface?: (name: string) => PluginContext["theme"]
  }
  return typeof theme.surface === "function" ? theme.surface("dialog") : theme
}

function formatNumber(value: number) {
  return Math.round(value).toLocaleString("en-US")
}

function formatPlan(plan?: string) {
  return plan ? plan.replace(/_/g, " ") : undefined
}

function formatPercent(used: number) {
  const clamped = Math.min(100, Math.max(0, used))
  if (clamped > 0 && clamped < 1) return "<1%"
  return `${Math.round(clamped)}%`
}

function formatMoney(amount: number, currency: string) {
  const whole = Math.abs(amount - Math.round(amount)) < 0.005
  return amount.toLocaleString("en-US", {
    style: "currency",
    currency,
    minimumFractionDigits: whole ? 0 : 2,
    maximumFractionDigits: whole ? 0 : 2,
  })
}

function formatResetDate(date?: string) {
  if (!date) return
  const reset = new Date(date)
  if (Number.isNaN(reset.getTime())) return date
  const days = Math.max(0, Math.ceil((reset.getTime() - Date.now()) / 86_400_000))
  const short = reset.toLocaleDateString(undefined, { month: "short", day: "numeric" })
  return `resets ${short} (${days === 0 ? "today" : `${days}d`})`
}

function formatResetWindow(date?: string) {
  if (!date) return
  const reset = new Date(date)
  if (Number.isNaN(reset.getTime())) return date
  const minutes = Math.max(0, Math.round((reset.getTime() - Date.now()) / 60_000))
  if (minutes === 0) return "now"
  if (minutes < 60) return `in ${minutes}m`
  if (minutes < 1440) {
    const hours = Math.floor(minutes / 60)
    const mins = minutes % 60
    return mins > 0 ? `in ${hours}h ${mins}m` : `in ${hours}h`
  }
  const days = Math.floor(minutes / 1440)
  const hours = Math.floor((minutes % 1440) / 60)
  const day = reset.toLocaleDateString(undefined, { weekday: "short" })
  return `${day} (${hours > 0 ? `${days}d ${hours}h` : `${days}d`})`
}

function formatQuotaDetail(quota: Quota) {
  const used = formatNumber(quota.entitlement - quota.remaining)
  const total = formatNumber(quota.entitlement)
  const overage = quota.overageCount > 0 ? ` (+${formatNumber(quota.overageCount)})` : ""
  return `${used} / ${total}${overage}`
}

function MetricRow(props: { label: string; used: number; detail?: string }) {
  const context = usePlugin()
  const theme = dialogTheme(context)
  const clamped = () => Math.min(100, Math.max(0, props.used))
  const filled = () => Math.round((clamped() / 100) * BAR_WIDTH)
  const color = () =>
    clamped() >= 90
      ? theme.text.feedback.error.base
      : clamped() >= 70
        ? theme.text.feedback.warning.base
        : theme.text.feedback.success.base
  const track = () => (theme.text as { faint?: typeof theme.text.muted }).faint ?? theme.text.muted

  return (
    <box flexDirection="column">
      <box flexDirection="row" justifyContent="space-between" gap={2}>
        <text fg={theme.text.base} flexShrink={0}>
          {props.label}
        </text>
        <Show when={props.detail}>
          <text fg={theme.text.muted} overflow="hidden" wrapMode="none">
            {props.detail}
          </text>
        </Show>
      </box>
      <text>
        <span style={{ fg: color() }}>{"█".repeat(filled())}</span>
        <span style={{ fg: track() }}>{"░".repeat(BAR_WIDTH - filled())}</span>
        <span style={{ fg: theme.text.base }}>{"  " + formatPercent(clamped()).padStart(4)}</span>
      </text>
    </box>
  )
}

function Section(props: ParentProps<{ title: string; meta?: string }>) {
  const context = usePlugin()
  const theme = dialogTheme(context)
  const sep = () => (theme.text as { faint?: typeof theme.text.muted }).faint ?? theme.text.muted

  return (
    <box flexDirection="column" gap={1}>
      <box flexDirection="row" gap={1}>
        <text fg={theme.text.muted} flexShrink={0}>
          <b>{props.title}</b>
        </text>
        <Show when={props.meta}>
          <text fg={theme.text.muted} overflow="hidden" wrapMode="none">
            <span style={{ fg: sep() }}>· </span>
            {props.meta}
          </text>
        </Show>
      </box>
      {props.children}
    </box>
  )
}

function FooterAction(props: {
  title: string
  hotkey?: string
  variant: "primary" | "secondary"
  disabled?: boolean
  onTrigger?: () => void
}) {
  const context = usePlugin()
  const theme = dialogTheme(context)
  const [hovered, setHovered] = createSignal(false)
  const trigger = () => {
    if (props.disabled) return
    props.onTrigger?.()
  }

  return (
    <box
      paddingLeft={1}
      paddingRight={1}
      flexShrink={0}
      backgroundColor={hovered() && !props.disabled ? theme.background.action[props.variant].hovered : undefined}
      onMouseOver={() => setHovered(true)}
      onMouseOut={() => setHovered(false)}
      onMouseUp={trigger}
    >
      <text>
        <span style={{ fg: props.disabled ? theme.text.action.primary.disabled : theme.text.base }}>
          {props.title}
        </span>
        <Show when={props.hotkey}>
          <span style={{ fg: props.disabled ? theme.text.action.primary.disabled : theme.text.muted }}>
            {" " + props.hotkey}
          </span>
        </Show>
      </text>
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

function errorMessage(value: unknown) {
  return isError(value) ? value.error : undefined
}

function isError(value: unknown): value is { error: string } {
  return Boolean(value && typeof value === "object" && "error" in value)
}

function UsageDialog() {
  const context = usePlugin()
  const theme = dialogTheme(context)
  const [usage, { refetch: refetchUsage }] = createResource(() =>
    load<Usage>(() => context.client.rpc(UsageRpc).copilot({})),
  )
  const [claude, { refetch: refetchClaude }] = createResource(() =>
    load<ClaudeUsage>(() => context.client.rpc(UsageRpc).claude({})),
  )

  const loading = () => usage.loading || claude.loading
  const refresh = () => {
    if (loading()) return
    void refetchUsage()
    void refetchClaude()
  }

  useKeyboard((event) => {
    if (event.name !== "r" || event.ctrl || event.meta || event.shift) return
    event.preventDefault()
    refresh()
  })

  const copilotData = () => {
    const value = usage()
    return value && !isError(value) ? value : undefined
  }

  const claudeData = () => {
    const value = claude()
    return value && !isError(value) ? value : undefined
  }

  const copilotMeta = () => {
    const value = copilotData()
    if (!value) return
    return [formatPlan(value.plan), formatResetDate(value.resetDate)].filter(Boolean).join(" · ") || value.source
  }

  const claudeMeta = () => claudeData()?.source

  // Native JSX can evaluate props eagerly. Track both resources explicitly so
  // the dialog gets a fresh view when either request finishes or refreshes.
  const renderView = () => (
    <box flexDirection="column" paddingLeft={DIALOG_INSET} paddingRight={DIALOG_INSET} paddingBottom={1} gap={1}>
      <text fg={theme.text.base}>Usage</text>

      <box flexDirection="column" gap={1}>
        <Section title="GitHub Copilot" meta={copilotMeta()}>
          <Switch>
            <Match when={!usage() && usage.loading}>
              <text fg={theme.text.muted}>Loading…</text>
            </Match>
            <Match when={isError(usage())}>
              <text fg={theme.text.feedback.error.base} wrapMode="word">
                {errorMessage(usage())}
              </text>
              <text fg={theme.text.muted} wrapMode="word">
                Log in with /connect or `gh auth login`.
              </text>
            </Match>
            <Match when={copilotData()}>
              {(value) => {
                const metered = () => value().quotas.filter((quota) => !quota.unlimited)
                return (
                  <Show when={metered().length > 0} fallback={<text fg={theme.text.muted}>All quotas unlimited</text>}>
                    <For each={metered()}>
                      {(quota) => (
                        <MetricRow
                          label={LABELS[quota.id] ?? quota.id}
                          used={100 - quota.percentRemaining}
                          detail={formatQuotaDetail(quota)}
                        />
                      )}
                    </For>
                  </Show>
                )
              }}
            </Match>
          </Switch>
        </Section>

        <text fg={theme.border.base}>{"─".repeat(CONTENT_WIDTH)}</text>

        <Section title="Claude" meta={claudeMeta()}>
          <Switch>
            <Match when={!claude() && claude.loading}>
              <text fg={theme.text.muted}>Loading…</text>
            </Match>
            <Match when={isError(claude())}>
              <text fg={theme.text.feedback.error.base} wrapMode="word">
                {errorMessage(claude())}
              </text>
              <text fg={theme.text.muted} wrapMode="word">
                Log in with /connect or `claude`.
              </text>
            </Match>
            <Match when={claudeData()}>
              {(value) => (
                <Show
                  when={value().windows.length > 0 || value().extra}
                  fallback={<text fg={theme.text.muted}>No usage limits reported</text>}
                >
                  <For each={value().windows}>
                    {(window) => (
                      <MetricRow
                        label={LABELS[window.id] ?? window.id}
                        used={window.utilization}
                        detail={formatResetWindow(window.resetsAt)}
                      />
                    )}
                  </For>
                  <Show when={value().extra}>
                    {(extra) => (
                      <MetricRow
                        label="Extra (monthly)"
                        used={extra().utilization}
                        detail={`${formatMoney(extra().used, extra().currency)} / ${formatMoney(extra().limit, extra().currency)}`}
                      />
                    )}
                  </Show>
                </Show>
              )}
            </Match>
          </Switch>
        </Section>
      </box>

      <box
        marginLeft={-DIALOG_INSET}
        marginRight={-DIALOG_INSET}
        marginBottom={-1}
        paddingLeft={DIALOG_INSET - 1}
        paddingRight={DIALOG_INSET - 1}
        paddingTop={1}
        paddingBottom={1}
        backgroundColor={theme.background.raised.high}
        flexDirection="row"
        justifyContent="space-between"
        gap={2}
        flexShrink={0}
      >
        <box flexDirection="row" gap={1}>
          <FooterAction
            title={loading() ? "refreshing…" : "refresh"}
            hotkey={loading() ? undefined : "r"}
            variant="secondary"
            disabled={loading()}
            onTrigger={refresh}
          />
        </box>
        <box flexDirection="row" gap={1} flexShrink={0}>
          <FooterAction title="close" hotkey="esc" variant="primary" onTrigger={() => context.ui.dialog.clear()} />
        </box>
      </box>
    </box>
  )
  return createMemo(() => {
    usage()
    claude()
    loading()
    return renderView()
  }) as unknown as ReturnType<typeof renderView>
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
                context.ui.dialog.show(() => <UsageDialog />)
                context.ui.dialog.set({ size: "medium" })
              },
            },
          ],
        }))
        return null
      },
    })
  },
})
