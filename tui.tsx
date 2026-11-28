/** @jsxImportSource @opentui/solid */
// Subscription usage in the OpenCode sidebar for the selected Claude or OpenAI provider.
// Claude data: GET https://api.anthropic.com/api/oauth/usage with the Claude Code OAuth token
// from ~/.claude/.credentials.json (read fresh on every fetch). When it is near expiry or
// rejected, the plugin refreshes it itself (same endpoint + locks as Claude Code) and
// writes the rotated tokens back, so Claude Code never has to be opened.
import { Plugin } from "@opencode/plugin/tui"
import { createSignal, For, onMount, Show } from "solid-js"
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { fetchChatGPTUsage } from "./chatgpt"

const CREDENTIALS = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), ".credentials.json")
const POLL_MS = 2 * 60_000 // background refresh for the selected provider
const MIN_GAP_MS = 30_000 // throttle for event-triggered refreshes

type Row = { label: string; percent: number; resetsAt?: string; severity?: string }
type State = { rows: Row[]; extra?: string; fetchedAt?: number; error?: string; loading: boolean }

// --- OAuth refresh (mirrors Claude Code 2.1.x) ---------------------------------
// Claude Code serialises refreshes with two proper-lockfile style mkdir locks:
// <claudeDir>/.oauth_refresh.lock and the legacy <realpath(claudeDir)>.lock (stale after 60s).
// We take the same locks, re-read the file inside them (another process may already have
// refreshed), and write the rotated refresh token back so Claude Code keeps working.
const TOKEN_URL = "https://platform.claude.com/v1/oauth/token"
const CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e"
const LOCK_STALE_MS = 60_000
const EXPIRY_MARGIN_MS = 5 * 60_000

const readCreds = async () => JSON.parse(await readFile(CREDENTIALS, "utf8"))

async function acquireLock(path: string): Promise<boolean> {
  for (let i = 0; i < 6; i++) {
    try {
      await mkdir(path)
      return true
    } catch (e: any) {
      if (e?.code !== "EEXIST") throw e
      const st = await stat(path).catch(() => undefined)
      if (st && Date.now() - st.mtimeMs > LOCK_STALE_MS) {
        await rm(path, { recursive: true, force: true })
        continue
      }
      await new Promise((r) => setTimeout(r, 1000 + Math.random() * 1000))
    }
  }
  return false
}

async function refreshToken(staleAccessToken?: string): Promise<string> {
  const dir = dirname(CREDENTIALS)
  const locks = [join(dir, ".oauth_refresh.lock"), `${await realpath(dir).catch(() => dir)}.lock`]
  const held: string[] = []
  try {
    for (const l of locks) {
      if (!(await acquireLock(l))) throw new Error("token refresh busy – retrying next poll")
      held.push(l)
    }
    const creds = await readCreds()
    const o = creds?.claudeAiOauth
    if (!o?.refreshToken) throw new Error("no Claude login in ~/.claude – run `claude /login`")
    // Someone else refreshed while we waited for the lock.
    if (o.accessToken !== staleAccessToken && o.expiresAt - Date.now() > EXPIRY_MARGIN_MS) return o.accessToken

    const res = await fetch(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "refresh_token",
        refresh_token: o.refreshToken,
        client_id: o.clientId ?? CLIENT_ID,
        scope: (o.scopes ?? []).join(" "),
      }),
      signal: AbortSignal.timeout(30_000),
    })
    if (!res.ok) {
      if (res.status === 400 || res.status === 401) throw new Error("login revoked – run `claude /login`")
      throw new Error(`token refresh HTTP ${res.status}`)
    }
    const t: any = await res.json()
    const next = {
      ...o,
      accessToken: t.access_token,
      refreshToken: t.refresh_token ?? o.refreshToken,
      expiresAt: Date.now() + t.expires_in * 1000,
      ...(typeof t.refresh_token_expires_in === "number" && {
        refreshTokenExpiresAt: Math.min(
          o.refreshTokenExpiresAt ?? Infinity,
          Date.now() + t.refresh_token_expires_in * 1000,
        ),
      }),
      ...(t.scope && { scopes: String(t.scope).split(" ").filter(Boolean) }),
    }
    // Re-read right before writing so concurrent edits to other keys (mcpOAuth) survive.
    const latest = await readCreds()
    latest.claudeAiOauth = next
    const tmp = `${CREDENTIALS}.tmp-${process.pid}`
    await writeFile(tmp, JSON.stringify(latest), { mode: 0o600 })
    await rename(tmp, CREDENTIALS)
    return next.accessToken
  } finally {
    for (const l of held.reverse()) await rm(l, { recursive: true, force: true }).catch(() => {})
  }
}

async function getToken(): Promise<string> {
  const o = (await readCreds())?.claudeAiOauth
  if (!o?.accessToken) throw new Error("no Claude login in ~/.claude – run `claude /login`")
  if (o.expiresAt && o.expiresAt - Date.now() < EXPIRY_MARGIN_MS) return refreshToken(o.accessToken)
  return o.accessToken
}

const callUsage = (token: string) =>
  fetch("https://api.anthropic.com/api/oauth/usage", {
    headers: {
      Authorization: `Bearer ${token}`,
      "anthropic-beta": "oauth-2025-04-20",
      "User-Agent": "claude-code/opencode-usage-plugin",
    },
    signal: AbortSignal.timeout(15_000),
  })

async function fetchClaudeUsage(): Promise<{ rows: Row[]; extra?: string }> {
  let token = await getToken()
  let res = await callUsage(token)
  if (res.status === 401) {
    token = await refreshToken(token)
    res = await callUsage(token)
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const d: any = await res.json()

  const rows: Row[] = []
  if (Array.isArray(d.limits) && d.limits.length) {
    for (const l of d.limits) {
      const label =
        l.kind === "session"
          ? "Session"
          : l.kind === "weekly_all"
            ? "Week (all)"
            : `Week ${l.scope?.model?.display_name ?? l.scope?.surface ?? l.kind}`
      rows.push({ label, percent: Number(l.percent ?? 0), resetsAt: l.resets_at, severity: l.severity })
    }
  } else {
    const add = (label: string, w: any) =>
      w && rows.push({ label, percent: Number(w.utilization ?? 0), resetsAt: w.resets_at })
    add("Session", d.five_hour)
    add("Week (all)", d.seven_day)
    add("Week Opus", d.seven_day_opus)
    add("Week Sonnet", d.seven_day_sonnet)
  }

  let extra: string | undefined
  const e = d.extra_usage
  if (e) {
    if (e.is_enabled) {
      const dp = e.decimal_places ?? 2
      const fmt = (v: number) => (v / 10 ** dp).toFixed(dp)
      extra = `Extra: ${fmt(e.used_credits ?? 0)}/${fmt(e.monthly_limit ?? 0)} ${e.currency ?? ""}`.trim()
    } else extra = "Extra usage: off"
  }
  return { rows, extra }
}

function usagePanel(name: string, fetchUsage: () => Promise<{ rows: Row[]; extra?: string }>) {
  const [state, setState] = createSignal<State>({ rows: [], loading: false })
  let inflight: Promise<void> | undefined

  const refresh = (force = false) => {
    if (inflight) return inflight
    const last = state().fetchedAt ?? 0
    if (!force && Date.now() - last < MIN_GAP_MS) return
    setState((s) => ({ ...s, loading: true }))
    inflight = fetchUsage()
      .then((r) => setState({ ...r, fetchedAt: Date.now(), loading: false }))
      .catch((err) =>
        setState((s) => ({ ...s, error: String(err?.message ?? err), fetchedAt: Date.now(), loading: false })),
      )
      .finally(() => (inflight = undefined))
    return inflight
  }
  return { name, state, refresh }
}

function bar(percent: number, width = 10) {
  const filled = Math.max(0, Math.min(width, Math.round((percent / 100) * width)))
  return { filled: "█".repeat(filled), empty: "─".repeat(width - filled) }
}

function resetLabel(iso?: string) {
  if (!iso) return ""
  const t = new Date(iso)
  const ms = t.getTime() - Date.now()
  if (Number.isNaN(ms)) return ""
  if (ms <= 0) return "resets now"
  const h = Math.floor(ms / 3_600_000)
  const m = Math.floor((ms % 3_600_000) / 60_000)
  const time = t.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false })
  if (h < 24) return `resets ${time} (${h ? `${h}h ` : ""}${m}m)`
  const day = t.toLocaleDateString([], { weekday: "short" })
  return `resets ${day} ${time}`
}

export default Plugin.define({
  id: "local.provider-usage",
  setup(context) {
    const claude = usagePanel("Claude", fetchClaudeUsage)
    const chatgpt = usagePanel("ChatGPT", fetchChatGPTUsage)
    const selectedPanel = () => {
      switch (context.ui.model.current()?.providerID) {
        case "claude-agent":
          return claude
        case "openai":
          return chatgpt
      }
    }

    const timer = setInterval(() => selectedPanel()?.refresh(), POLL_MS)
    const stopEvents = context.data.on("session.execution.succeeded", () => selectedPanel()?.refresh())

    const showUsage = async (panel: ReturnType<typeof usagePanel> | undefined) => {
      if (!panel) {
        context.ui.toast.show({
          title: "Provider usage",
          message: "Select a Claude Agent or OpenAI model to check subscription usage.",
          variant: "info",
        })
        return
      }
      await panel.refresh(true)
      const s = panel.state()
      const summary = s.rows.map((r) => `${r.label}: ${Math.round(r.percent)}%`).join(" · ")
      context.ui.toast.show({
        title: `${panel.name} usage`,
        message: s.error ?? (summary || "No limits returned"),
        variant: s.error ? "error" : "info",
      })
    }

    const shortcuts = [
      { name: "provider-usage", title: "Refresh selected provider usage", panel: selectedPanel },
      { name: "claude-usage", title: "Refresh Claude usage", panel: () => claude },
      { name: "chatgpt-usage", title: "Refresh ChatGPT usage", panel: () => chatgpt },
    ]
    context.keymap.layer(() => ({
      mode: "global",
      commands: shortcuts.map(({ name, title, panel }) => ({
        id: `local.provider-usage.${name}`,
        title,
        group: "Provider usage",
        palette: true,
        slash: { name },
        run: () => showUsage(panel()),
      })),
    }))

    const colorFor = (r: Row) => {
      const fb = context.theme.text.feedback
      if (r.severity === "critical" || r.percent >= 90) return fb.error.base
      if (r.severity === "warning" || r.percent >= 70) return fb.warning.base
      return context.theme.text.base
    }

    const Panel = (props: { panel: ReturnType<typeof usagePanel> }) => {
      const { name, state, refresh } = props.panel
      onMount(() => { void refresh() })
      return (
        <box flexDirection="column">
          <text fg={context.theme.text.base}>
            <b>{`${name} usage`}</b>
          </text>
          <Show when={state().loading && state().rows.length === 0 && !state().error}>
            <text fg={context.theme.text.muted}>loading…</text>
          </Show>
          <Show when={!state().loading && state().fetchedAt && state().rows.length === 0 && !state().error}>
            <text fg={context.theme.text.muted}>No limits returned</text>
          </Show>
          <For each={state().rows}>
            {(r) => (
              <box flexDirection="column">
                <text fg={colorFor(r)}>
                  {r.label.padEnd(11)}
                  {bar(r.percent).filled}
                  <span fg={context.theme.text.faint}>{bar(r.percent).empty}</span>
                  {` ${String(Math.round(r.percent)).padStart(3)}%`}
                </text>
                <Show when={r.resetsAt}>
                  <text fg={context.theme.text.muted}>{`  ${resetLabel(r.resetsAt)}`}</text>
                </Show>
              </box>
            )}
          </For>
          <Show when={state().extra}>
            <text fg={context.theme.text.muted}>{state().extra}</text>
          </Show>
          <Show when={state().error}>
            <text fg={context.theme.text.feedback.error.base}>{`! ${state().error}`}</text>
          </Show>
          <Show when={state().fetchedAt}>
            <text fg={context.theme.text.faint}>
              {`updated ${new Date(state().fetchedAt!).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false })}${state().loading ? " …" : ""}`}
            </text>
          </Show>
        </box>
      )
    }

    const unslot = context.ui.slot({
      append: "sidebar.content",
      render: () => (
        <Show when={selectedPanel()} keyed>
          {(panel) => <Panel panel={panel} />}
        </Show>
      ),
    })

    return () => {
      clearInterval(timer)
      stopEvents()
      unslot()
    }
  },
})
