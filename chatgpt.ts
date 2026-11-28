import { spawn } from "node:child_process"
import { homedir } from "node:os"
import { createInterface } from "node:readline"

type Window = { usedPercent: number; windowDurationMins?: number | null; resetsAt?: number | null }
type Bucket = { limitName?: string | null; primary?: Window | null; secondary?: Window | null }
type Limits = { rateLimits?: Bucket; rateLimitsByLimitId?: Record<string, Bucket> | null }

// Use Codex's supported account API. Codex owns its login and token refresh;
// OpenCode doesn't need to read or copy any credentials.
function readLimits(): Promise<Limits> {
  return new Promise((resolve, reject) => {
    const child = spawn("codex", ["app-server", "--listen", "stdio://"], {
      cwd: homedir(),
      stdio: ["pipe", "pipe", "ignore"],
    })
    const lines = createInterface({ input: child.stdout })
    let settled = false
    const fail = (message: string) => {
      if (settled) return
      settled = true
      lines.close()
      child.stdin.destroy()
      child.kill("SIGKILL")
      reject(new Error(message))
    }
    const send = (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`)
    const timeout = setTimeout(() => {
      if (settled) child.kill("SIGKILL")
      else fail("Codex usage request timed out")
    }, 15_000)

    child.on("error", (err: NodeJS.ErrnoException) =>
      fail(err.code === "ENOENT" ? "Codex CLI not found on PATH" : "Could not start the Codex CLI"),
    )
    child.stdin.on("error", () => fail("Could not connect to Codex"))
    child.stdout.on("error", () => fail("Could not read the Codex response"))
    child.on("close", () => {
      clearTimeout(timeout)
      fail("Codex exited before returning usage")
    })
    lines.on("line", (line) => {
      // Ignore notifications and unrelated (or non-JSON) output.
      let msg: { id?: number; method?: string; error?: { message?: string }; result?: Limits }
      try {
        msg = JSON.parse(line)
      } catch {
        return
      }
      if (settled || !msg || msg.method || (msg.id !== 0 && msg.id !== 1)) return
      if (msg.error || !msg.result) {
        const needsLogin = /authenticat|unauthoriz|not logged|sign.in|\b401\b/i.test(msg.error?.message ?? "")
        fail(needsLogin ? "Sign in to Codex with ChatGPT: codex login" : "Could not read ChatGPT limits from Codex")
      } else if (msg.id === 0) {
        send({ method: "initialized", params: {} })
        send({ id: 1, method: "account/rateLimits/read" })
      } else {
        settled = true
        lines.close()
        child.stdin.end()
        resolve(msg.result)
      }
    })
    send({
      id: 0,
      method: "initialize",
      params: { clientInfo: { name: "opencode-usage", title: "OpenCode Usage", version: "1.0.0" } },
    })
  })
}

function windowLabel(minutes: number | null | undefined, fallback: string) {
  if (!minutes || minutes < 0) return fallback
  if (minutes === 7 * 24 * 60) return "Week"
  if (minutes % (24 * 60) === 0) return `${minutes / (24 * 60)}d`
  if (minutes % 60 === 0) return `${minutes / 60}h`
  return `${minutes}m`
}

export async function fetchChatGPTUsage() {
  const limits = await readLimits()
  const buckets = Object.entries(limits.rateLimitsByLimitId ?? {})
  if (!buckets.length && limits.rateLimits) buckets.push(["codex", limits.rateLimits])
  const rows = []
  for (const [id, bucket] of buckets) {
    if (!bucket) continue
    for (const [window, fallback] of [[bucket.primary, "Primary"], [bucket.secondary, "Secondary"]] as const) {
      if (!window || !Number.isFinite(window.usedPercent)) continue
      const date = typeof window.resetsAt === "number" && window.resetsAt > 0
        ? new Date(window.resetsAt * 1000)
        : undefined
      const duration = windowLabel(window.windowDurationMins, fallback)
      rows.push({
        label: id === "codex" ? duration : `${bucket.limitName || id} ${duration}`,
        percent: window.usedPercent,
        resetsAt: date && Number.isFinite(date.getTime()) ? date.toISOString() : undefined,
      })
    }
  }
  if (!rows.length) throw new Error("No ChatGPT subscription limits returned by Codex")
  return { rows }
}
