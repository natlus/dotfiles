import { execFile } from "node:child_process"
import { Plugin } from "@opencode/plugin"
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { UsageRpc, type ClaudeUsage, type Quota, type Usage } from "./rpc.ts"

type Snapshot = {
  unlimited?: boolean
  entitlement?: number
  remaining?: number
  quota_remaining?: number
  percent_remaining?: number
  overage_count?: number
  overage_permitted?: boolean
}

function ghToken(): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile("gh", ["auth", "token"], { timeout: 5_000 }, (error, stdout) =>
      resolve(error ? undefined : stdout.trim() || undefined),
    )
  })
}

function pickToken(credential: unknown): string | undefined {
  if (!credential || typeof credential !== "object") return
  const value = credential as Record<string, unknown>
  // Copilot OAuth stores the GitHub token as `refresh` and the short-lived Copilot token as `access`.
  for (const key of ["refresh", "key", "token", "access"]) {
    const candidate = value[key]
    if (typeof candidate === "string" && candidate) return candidate
  }
}

function apiBase(credential: unknown) {
  const value = (credential ?? {}) as Record<string, unknown>
  const raw = value.enterpriseUrl ?? (value.metadata as Record<string, unknown> | undefined)?.enterpriseUrl
  if (typeof raw !== "string" || !raw) return "https://api.github.com"
  const host = raw.replace(/^https?:\/\//, "").replace(/\/.*$/, "")
  return `https://api.${host}`
}

function claudeCodeCredentials(): Promise<string | undefined> {
  return new Promise((resolve) => {
    const parse = (raw?: string) => {
      try {
        const token = JSON.parse(raw ?? "")?.claudeAiOauth?.accessToken
        return typeof token === "string" && token ? token : undefined
      } catch {
        return undefined
      }
    }
    execFile(
      "security",
      ["find-generic-password", "-s", "Claude Code-credentials", "-w"],
      { timeout: 5_000 },
      async (error, stdout) => {
        const fromKeychain = error ? undefined : parse(stdout.trim())
        if (fromKeychain) return resolve(fromKeychain)
        const file = await readFile(join(homedir(), ".claude", ".credentials.json"), "utf8").catch(() => undefined)
        resolve(parse(file))
      },
    )
  })
}

type ClaudeWindowBody = { utilization?: number | null; resets_at?: string | null } | null

const CLAUDE_WINDOWS = ["five_hour", "seven_day", "seven_day_opus", "seven_day_sonnet"] as const

export default Plugin.define({
  id: "jessul01.usage",
  async setup(ctx) {
    const candidates = async () => {
      const list: Array<{ source: string; token: string; base: string }> = []
      const connection = await ctx.integration.connection.active("github-copilot").catch(() => undefined)
      const credential = connection ? await ctx.integration.connection.resolve(connection).catch(() => undefined) : undefined
      const fromCredential = pickToken(credential)
      if (fromCredential) list.push({ source: "OpenCode Copilot login", token: fromCredential, base: apiBase(credential) })
      if (process.env.GITHUB_TOKEN)
        list.push({ source: "GITHUB_TOKEN", token: process.env.GITHUB_TOKEN, base: "https://api.github.com" })
      const gh = await ghToken()
      if (gh) list.push({ source: "gh CLI", token: gh, base: "https://api.github.com" })
      return list
    }

    await ctx.rpc.register(UsageRpc, {
      copilot: async (_input, context) => {
        const list = await candidates()
        if (list.length === 0) return context.error("failed", "No GitHub token", { reason: "No GitHub token found" })
        const errors: string[] = []
        for (const candidate of list) {
          const response = await fetch(`${candidate.base}/copilot_internal/user`, {
            signal: context.signal,
            headers: {
              Authorization: `token ${candidate.token}`,
              Accept: "application/json",
              "X-GitHub-Api-Version": "2025-04-01",
              "User-Agent": "opencode-usage",
            },
          }).catch((error: unknown) => error as Error)
          if (response instanceof Error) {
            errors.push(`${candidate.source}: ${response.message}`)
            continue
          }
          if (!response.ok) {
            errors.push(`${candidate.source}: HTTP ${response.status}`)
            continue
          }
          const body = (await response.json()) as {
            copilot_plan?: string
            quota_reset_date_utc?: string
            quota_reset_date?: string
            quota_snapshots?: Record<string, Snapshot>
          }
          const quotas: Quota[] = Object.entries(body.quota_snapshots ?? {}).map(([id, snapshot]) => ({
            id,
            unlimited: snapshot.unlimited === true,
            entitlement: snapshot.entitlement ?? 0,
            remaining: snapshot.quota_remaining ?? snapshot.remaining ?? 0,
            percentRemaining: snapshot.percent_remaining ?? 100,
            overageCount: snapshot.overage_count ?? 0,
            overagePermitted: snapshot.overage_permitted === true,
          }))
          quotas.sort((a, b) => Number(a.unlimited) - Number(b.unlimited))
          const usage: Usage = {
            source: candidate.source,
            plan: body.copilot_plan,
            resetDate: body.quota_reset_date_utc ?? body.quota_reset_date,
            quotas,
          }
          return usage
        }
        return context.error("failed", "Copilot usage request failed", { reason: errors.join("; ") })
      },
      claude: async (_input, context) => {
        const list: Array<{ source: string; token: string }> = []
        const connection = await ctx.integration.connection.active("anthropic").catch(() => undefined)
        const credential = connection ? await ctx.integration.connection.resolve(connection).catch(() => undefined) : undefined
        const access = (credential as Record<string, unknown> | undefined)?.access
        if (typeof access === "string" && access) list.push({ source: "OpenCode Anthropic login", token: access })
        if (process.env.CLAUDE_CODE_OAUTH_TOKEN)
          list.push({ source: "CLAUDE_CODE_OAUTH_TOKEN", token: process.env.CLAUDE_CODE_OAUTH_TOKEN })
        const claudeCode = await claudeCodeCredentials()
        if (claudeCode) list.push({ source: "Claude Code login", token: claudeCode })
        if (list.length === 0)
          return context.error("failed", "No Claude token", { reason: "No Claude OAuth token found" })
        const errors: string[] = []
        for (const candidate of list) {
          const response = await fetch("https://api.anthropic.com/api/oauth/usage", {
            signal: context.signal,
            headers: {
              Authorization: `Bearer ${candidate.token}`,
              Accept: "application/json",
              "anthropic-beta": "oauth-2025-04-20",
              "User-Agent": "opencode-usage",
            },
          }).catch((error: unknown) => error as Error)
          if (response instanceof Error) {
            errors.push(`${candidate.source}: ${response.message}`)
            continue
          }
          if (!response.ok) {
            errors.push(`${candidate.source}: HTTP ${response.status}`)
            continue
          }
          const body = (await response.json()) as Record<string, ClaudeWindowBody> & {
            extra_usage?: {
              is_enabled?: boolean
              monthly_limit?: number | null
              used_credits?: number | null
              utilization?: number | null
              currency?: string
              decimal_places?: number
            } | null
          }
          const windows = CLAUDE_WINDOWS.flatMap((id) => {
            const window = body[id] as ClaudeWindowBody
            if (!window || typeof window.utilization !== "number") return []
            return [{ id, utilization: window.utilization, resetsAt: window.resets_at ?? undefined }]
          })
          const extra = body.extra_usage
          const scale = 10 ** (extra?.decimal_places ?? 2)
          const usage: ClaudeUsage = {
            source: candidate.source,
            windows,
            extra:
              extra?.is_enabled && typeof extra.monthly_limit === "number"
                ? {
                    used: (extra.used_credits ?? 0) / scale,
                    limit: extra.monthly_limit / scale,
                    currency: extra.currency ?? "USD",
                    utilization: extra.utilization ?? 0,
                  }
                : undefined,
          }
          return usage
        }
        return context.error("failed", "Claude usage request failed", { reason: errors.join("; ") })
      },
    })
  },
})
