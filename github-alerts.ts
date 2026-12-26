/**
 * GitHub alerts: picks up the records left by the shared GitHub workflow
 * (.github/workflows/github-alerts.yml) and sends each one as a bare link,
 * either to the people it names or to one WhatsApp group.
 *
 * Everything with side effects is injected, so this file needs neither
 * Baileys nor the network. Setup guide: docs/github-alerts.md
 */
import fs from 'fs'

const REPO_RE = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*\/[A-Za-z0-9_.-]+$/
const ALERT_RE = /^wa-alert\.v1\.(issues|pull)\.(\d+)\.(top|issuecomment-\d+|discussion_r\d+|pullrequestreview-\d+)\.([a-z\d_+-]+)$/
const OVERLAP_MS = 10 * 60_000 // re-read window: artifacts can be listed late
const MAX_ATTEMPTS = 5
const MAX_SENDS_PER_POLL = 20
const MAX_PAGES = 10
const PAGE_SIZE = 100

export interface GithubAlertsConfig {
  /** GitHub username → phone number with country code. Direct messages only. */
  members?: Record<string, string>
  /** "owner/name" → where its alerts go. */
  repos?: Record<string, { sendTo?: 'direct' | { group: string } }>
}

export interface Alert {
  url: string
  logins: string[]
}

interface RepoState {
  since: string
  /** "<jid> <url>" → created_at of the newest alert already handled for it. */
  done: Record<string, string>
  /** Same key → failed attempts so far. */
  failed: Record<string, number>
}

interface State {
  /** Invite code → group ID, so an invite is looked up once. */
  groups: Record<string, string>
  repos: Record<string, RepoState>
}

export interface GithubAlertsDeps {
  configFile: string
  stateFile: string
  isConnected: () => boolean
  send: (jid: string, text: string) => Promise<unknown>
  /** Group ID for an invite code. Must look up that one group only. */
  resolveInvite: (code: string) => Promise<string>
  getToken: (refresh: boolean) => string | null
  log: (msg: string) => void
  fetch?: typeof fetch
  now?: () => number
}

/** Rebuild the link from an artifact name. Anything unexpected returns null. */
export function parseAlertName(repo: string, name: string): Alert | null {
  const m = ALERT_RE.exec(name)
  if (!m) return null
  const [, kind, number, anchor, logins] = m
  return {
    url: `https://github.com/${repo}/${kind}/${number}${anchor === 'top' ? '' : `#${anchor}`}`,
    logins: logins.split('+').filter(Boolean),
  }
}

export function phoneToJid(phone: unknown): string | null {
  if (typeof phone !== 'string') return null
  if (/^\d+@(s\.whatsapp\.net|lid)$/.test(phone)) return phone
  if (!/^\+?[\d\s().-]+$/.test(phone)) return null
  const digits = phone.replace(/\D/g, '')
  return /^[1-9]\d{6,14}$/.test(digits) ? `${digits}@s.whatsapp.net` : null
}

export function parseGroupTarget(group: unknown): { jid: string } | { invite: string } | null {
  if (typeof group !== 'string') return null
  const value = group.trim()
  if (/^[\d-]+@g\.us$/.test(value)) return { jid: value }
  const link = /^(?:https?:\/\/)?chat\.whatsapp\.com\/([A-Za-z0-9]{8,})(?:[/?#].*)?$/.exec(value)
  return link ? { invite: link[1] } : null
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T
  } catch (err: any) {
    if (err?.code === 'ENOENT') return null
    throw err
  }
}

export function createGithubAlerts(deps: GithubAlertsDeps): { poll: () => Promise<void> } {
  const doFetch = deps.fetch ?? fetch
  const now = deps.now ?? Date.now
  const etags = new Map<string, string>()
  const lastProblem = new Map<string, string>()
  let running = false

  // The same problem repeats on every poll, so log it only when it changes.
  function problem(scope: string, msg: string): void {
    if (lastProblem.get(scope) === msg) return
    lastProblem.set(scope, msg)
    deps.log(`github alerts: ${scope}: ${msg}`)
  }

  function saveState(state: State): void {
    const tmp = `${deps.stateFile}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(tmp, deps.stateFile)
  }

  async function request(url: string, etag?: string): Promise<Response> {
    const call = (token: string | null) => doFetch(url, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'claude-whatsapp',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(etag ? { 'If-None-Match': etag } : {}),
      },
      signal: AbortSignal.timeout(20_000),
    })
    const res = await call(deps.getToken(false))
    return res.status === 401 ? call(deps.getToken(true)) : res
  }

  /** Alerts created at or after `since`, oldest first. Null when unchanged. */
  async function listAlerts(repo: string, since: number): Promise<Array<Alert & { createdAt: string }> | null> {
    const found: Array<Alert & { createdAt: string }> = []
    for (let page = 1; page <= MAX_PAGES; page++) {
      const res = await request(
        `https://api.github.com/repos/${repo}/actions/artifacts?per_page=${PAGE_SIZE}&page=${page}`,
        page === 1 ? etags.get(repo) : undefined,
      )
      if (res.status === 304) return null
      if (!res.ok) {
        const hint = [401, 403, 404].includes(res.status)
          ? ' (check the repo name, and that `gh auth login` or GITHUB_ALERTS_TOKEN can read it)'
          : ''
        throw new Error(`GitHub answered ${res.status}${hint}`)
      }
      const artifacts = ((await res.json()) as any).artifacts ?? []
      if (page === 1) {
        const etag = res.headers.get('etag')
        if (etag) etags.set(repo, etag)
        else etags.delete(repo)
      }
      for (const a of artifacts) {
        if (a.expired || Date.parse(a.created_at) < since) continue
        const alert = parseAlertName(repo, String(a.name))
        if (alert) found.push({ ...alert, createdAt: a.created_at })
      }
      // GitHub lists newest first, so an old last entry means we have them all.
      const last = artifacts[artifacts.length - 1]
      if (artifacts.length < PAGE_SIZE || Date.parse(last.created_at) < since) break
    }
    return found.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
  }

  async function groupJid(group: unknown, state: State): Promise<string> {
    const target = parseGroupTarget(group)
    if (!target) throw new Error('"group" must be a chat.whatsapp.com invite link or an ID ending in @g.us')
    if ('jid' in target) return target.jid
    if (!Object.hasOwn(state.groups, target.invite)) {
      state.groups[target.invite] = await deps.resolveInvite(target.invite)
      saveState(state)
    }
    return state.groups[target.invite]
  }

  async function pollRepo(repo: string, config: GithubAlertsConfig, state: State): Promise<void> {
    if (!REPO_RE.test(repo)) throw new Error('write the repo as owner/name')
    // First sight of a repo starts from now instead of replaying old alerts.
    if (!Object.hasOwn(state.repos, repo)) {
      state.repos[repo] = { since: new Date(now()).toISOString(), done: {}, failed: {} }
      saveState(state)
    }
    const repoState = state.repos[repo]
    const since = Date.parse(repoState.since)

    const sendTo = config.repos?.[repo]?.sendTo ?? 'direct'
    let group: string | null = null
    if (sendTo !== 'direct') {
      try {
        group = await groupJid(sendTo?.group, state)
      } catch (err: any) {
        throw new Error(`can't use this group: ${err?.message ?? err}`)
      }
    }
    const phones = new Map(Object.entries(config.members ?? {}).map(([k, v]) => [k.toLowerCase(), v]))

    const alerts = await listAlerts(repo, since)
    if (!alerts) return

    let sends = 0
    let oldestPending = Infinity
    let newest = since
    for (const alert of alerts) {
      const createdAt = Date.parse(alert.createdAt)
      newest = Math.max(newest, createdAt)
      const targets = group
        ? [group]
        : alert.logins.map((login) => {
            const jid = phoneToJid(phones.get(login))
            if (!jid) problem(`${repo} ${login}`, 'no valid phone number under "members", so not alerted')
            return jid
          })
      for (const jid of new Set(targets)) {
        if (!jid) continue
        // One link reaches one chat once, even if a pull request was opened
        // with a mention, an assignee and a reviewer at the same moment.
        const key = `${jid} ${alert.url}`
        if (Object.hasOwn(repoState.done, key)) {
          if (createdAt > Date.parse(repoState.done[key])) repoState.done[key] = alert.createdAt
          continue
        }
        if (sends >= MAX_SENDS_PER_POLL || !deps.isConnected()) {
          oldestPending = Math.min(oldestPending, createdAt)
          continue
        }
        sends++
        try {
          await deps.send(jid, alert.url)
          repoState.done[key] = alert.createdAt
          delete repoState.failed[key]
        } catch (err: any) {
          // A dropped connection is not the recipient's fault: try again later.
          const attempts = (repoState.failed[key] ?? 0) + (deps.isConnected() ? 1 : 0)
          if (attempts >= MAX_ATTEMPTS) {
            deps.log(`github alerts: ${repo}: gave up on one alert after ${attempts} attempts: ${err?.message ?? err}`)
            repoState.done[key] = alert.createdAt
            delete repoState.failed[key]
          } else {
            repoState.failed[key] = attempts
            oldestPending = Math.min(oldestPending, createdAt)
          }
        }
        // Save after every send, so a crash can't repeat a message.
        saveState(state)
      }
    }

    if (oldestPending < Infinity) etags.delete(repo) // or a 304 would hide them
    const next = Math.max(since, Math.min(oldestPending, newest - OVERLAP_MS))
    repoState.since = new Date(next).toISOString()
    for (const [key, at] of Object.entries(repoState.done)) {
      if (Date.parse(at) < next) delete repoState.done[key]
    }
    saveState(state)
  }

  async function poll(): Promise<void> {
    if (running || !deps.isConnected()) return
    running = true
    try {
      const config = readJson<GithubAlertsConfig>(deps.configFile)
      if (!config) return // not set up
      const saved = readJson<Partial<State>>(deps.stateFile)
      const state: State = { groups: saved?.groups ?? {}, repos: saved?.repos ?? {} }
      const repos = Object.keys(config.repos ?? {})
      for (const known of Object.keys(state.repos)) {
        if (!repos.includes(known)) delete state.repos[known]
      }
      for (const repo of repos) {
        try {
          await pollRepo(repo, config, state)
          lastProblem.delete(repo)
        } catch (err: any) {
          etags.delete(repo)
          problem(repo, err?.message ?? String(err))
        }
      }
      lastProblem.delete('settings')
    } catch (err: any) {
      problem('settings', err?.message ?? String(err))
    } finally {
      running = false
    }
  }

  return { poll }
}
