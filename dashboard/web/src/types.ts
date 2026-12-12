export type BotId = "ozo" | "smeo"
export const BOT_IDS: BotId[] = ["ozo", "smeo"]

export type BotStatus = {
  at: string
  bot: string
  role?: string
  step?: string | null
  hp: number
  food: number
  time: number
  sleeping: boolean
  me?: [number, number, number]
  bag?: Record<string, number>
  armor?: (string | { name?: string })[]
  spawnable?: number
  torches?: number
  lookingAt?: { block: string; dist: number } | null
  /** slot-level inventory (mineflayer slot numbers: 5-8 armor, 9-35 main, 36-44 hotbar, 45 offhand); published by the bot */
  /** experience: level, total points, progress 0..1 toward the next level; published by the bot's senses module */
  xp?: { level: number; points: number; progress: number } | null
  inv?: { slots: { s: number; n: string; c: number; d?: number }[]; held: number }
  _img?: { top?: number; pov?: number; slice?: number }
}

export type BotSnap = {
  id: BotId
  name: string
  viewerPort: number
  status: BotStatus | null
  goal: string | null
  plan: string | null
}

export type LogEntry = { id: number; bot: BotId; t: string | null; kind: string; text: string }

// /api/progress (dashboard/progress.js)
export type RoadmapItem = { id: string; phase: string; title: string; status: "done" | "open" | "unmeasured"; needs: string | null }
export type RoadmapPhase = { id: string; name: string; blurb: string; total: number; measured: number; done: number; items: RoadmapItem[] }
export type BuildRow = {
  id: string
  kind: string
  label: string
  pos: number[] | null
  by?: string | null
  at?: string | null
  depth?: number | null
  chests?: number
  hasReset?: boolean
  detail?: string
  status: "passes" | "faults" | "unchecked" | "built" | "working" | "digging"
  inspection: { at: string | null; faults: number; warns: number; headline: string[] } | null
}
export type GameDay = { day: number; iron: number; ingots: number; tunnels: number; deaths: number; armor: string | null; commits: string[]; done: boolean }
export type RealDay = {
  date: string
  journal: boolean
  deaths: number | null
  stalledMin: number | null
  alarms: number | null
  flagsHigh: number | null
  commits: number | null
  activeMin: number | null
  /** minutes the bot was online that day, from the journal's event times; null when unknown */
  onlineMin: number | null
  topSteps: { id: string; minutes: number; runs: number; fail: number }[]
  iron: number | null
  ingots: number | null
  diamonds: number | null
  items: number | null
}
export type BotProgress = {
  id: BotId
  name: string
  roadmap: { source: "bot" | "live" | "stale"; at: string | null; phases: RoadmapPhase[] } | null
  inspectionAt: string | null
  ownBuilds: BuildRow[]
  gameDays: GameDay[] | null
  days: RealDay[]
  hasJournal: boolean
}
export type Progress = {
  generatedAt: string
  phases: { id: string; name: string; blurb: string }[]
  registry: { found: boolean; shared: boolean }
  builds: BuildRow[]
  bots: Record<BotId, BotProgress>
}

// /api/missions (dashboard/missioncast.js, issue #459). Read-only; every field is an allow-listed, redacted copy of what a bot wrote. null always means "not recorded", never "zero".
export type Conn = "live" | "stale" | "offline" | "unknown"
export type SourceState = "ok" | "missing" | "unreadable" | "too-large" | "empty"
export type MConf = "fresh" | "stale" | "expired" | "unknown"
export type MSource = { name: string; state: SourceState; ageMs: number | null; note: string | null }
export type MEvidence = { at: number | null; src: string | null; kind: string | null; text: string | null }
export type MTreeNode = { id: string; parent: string | null; depth: number; kind: string | null; title: string | null; status: string; phase: string; done: string; steps: string[]; why: string | null; pausedBy: string | null }
export type MBudget = { key: string; label: string; used: number; limit: number }
export type MMission = {
  state: "present" | "none" | "unknown"
  claim: "current" | "stale" | "lastKnown" | "idle"
  note?: string
  savedAt?: number | null; savedAgeMs?: number | null
  history: { id: string | null; kind: string | null; status: string | null; why: string | null; at: number | null }[]
  dropped?: number
  id?: string; kind?: string | null; title?: string | null; motivation?: string | null; status?: string; phase?: string; pausedBy?: string | null; why?: string | null
  done?: string; progress?: { done: number; of: number; unit: string } | null
  trip?: { stage: string; cargo: number; delivered: number; baseline: number; at: number } | null
  created?: number; updated?: number; deadline?: number | null; deadlineMs?: number | null; deadlinePassed?: boolean
  budget?: MBudget[]; deaths?: number; interruptions?: number; displaced?: number; ep?: string | null
  resume?: { step: string; phase: string; at: number } | null
  tree?: MTreeNode[]
}
export type MNode = { id: string; name: string | null; kind: string | null; x: number; y?: number | null; z: number; conf: number | null; state: MConf; ageMs?: number | null; source: "map" | "travel" | "leg"; lost?: boolean }
export type MEdge = { a: string; b: string; mode: string | null; status: "verified" | "scouted" | "blocked" | "dead" | "walked" | "stale"; trips: number; ok: number; fail: number; secs: number | null; length: number | null; ageMs: number | null; source: "map" | "travel" }
export type MRoute = {
  state: "ok" | "empty" | "unknown"; note?: string | null
  nodes: MNode[]; edges: MEdge[]
  hazards: { kind: string | null; x: number; z: number; n: number; conf: number | null; state: MConf; note: string | null }[]
  resources: { res: string; x: number; z: number; n: number; conf: number | null; state: MConf; ageMs: number | null }[]
  pos: { x: number; z: number; ageMs: number | null } | null
  bounds: { x0: number; x1: number; z0: number; z1: number } | null
  counts: Partial<Record<"places" | "routes" | "verified" | "blocked" | "staleRoutes" | "hazards" | "resourceSites", number>>
  sources: { world: MSource; travel: MSource }
}
export type MBelief = { kind: "episode" | "lesson" | "change" | "map"; link: "step" | "time"; at: number | null; text: string; count?: number; conf?: number | null; state?: MConf; rule?: string; by?: string; evidence?: MEvidence[] }
export type MChain = {
  cid: string; ep: string | null; at: number | null; end: number | null; ageMs: number | null
  action: string | null; by: string | null; goal: string | null; planner: string | null; why: string | null; resumes: string | null; resumedBy: string | null
  status: "success" | "failure" | "partial" | "aborted" | "unknown" | "interrupted" | "unfinished"; mission: boolean
  evidence: { observedBy: string | null; facts: Record<string, unknown> | null; complete: boolean }
  alternatives: null | {
    candidates: { id: string | null; action: string | null }[]
    exclusions: { cand: string | null; rule: string | null; why: string | null }[]
    forecasts: { cand: string | null; p: number | null; basis: string | null; cost: Record<string, unknown> | null; gain: Record<string, unknown> | null }[]
    selection: { chosen: string | null; basis: string | null; margin: number | null; of?: number } | null
  }
  skill: { skill: string | null; version?: number | null; expect: Record<string, unknown> | null } | null
  result: { status: string; verified: "none" | "self" | "checked"; why: string | null; ms?: number | null; evidence: Record<string, unknown> | null } | null
  interruptions: { at: number | null; reason: string | null; by: string | null; resumable?: boolean; why: string | null }[]
  beliefs: MBelief[]; beliefState: "recorded" | "none-recorded" | "pending" | "unknown"; gaps: string[]
}
export type MTimeline = { at: number | null; kind: "decision" | "interruption" | "mission"; cid?: string; title: string; status: string; verified?: string | null; detail: string | null; mission?: boolean; beliefs?: number }
export type MFailure = { kind: "held-step" | "mission" | "chain" | "lesson"; id: string; title: string; why: string | null; last: number | null; cid?: string; code?: string; cls?: string; fails?: number; until?: number | null; reopensWhen?: string[]; count?: number; conf?: number | null; state?: MConf; verified?: string | null }
export type MPromise = { id: string; text: string | null; to: string | null; made: number | null; due: number | null; status: string; overdue: boolean; closed: number | null; why: string | null; evidence: MEvidence[] }
export type MConfidence = {
  state: "ok" | "unknown"; total: number; fresh: number; stale: number; share: number | null; note: string | null; hiddenPrivate: number
  rows: { kind: string; fresh: number; stale: number; expired: number; unknown: number }[]
  weakest: { kind: string; text: string; conf: number | null; state: MConf; src?: string | null; at: number | null; disputed?: boolean }[]
}
export type MAgent = {
  id: BotId; name: string; error?: string
  connection: { state: Conn; at: number | null; ageMs: number | null; note: string | null; step: string | null; sleeping: boolean | null }
  summary: {
    mission: { title: string | null; phase?: string; status?: string; claim: string; progress?: { done: number; of: number; unit: string } | null }
    failures: number; overdue: number; openPromises: number; staleBeliefs: number | null; confidenceShare: number | null
    lastDecisionAgeMs: number | null; lastDecision: { action: string | null; status: string } | null
  }
  mission: MMission; route: MRoute; timeline: MTimeline[]; chains: MChain[]; confidence: MConfidence
  commitments: { state: "ok" | "unknown"; note: string | null; mission: null | { title: string | null | undefined; deadline: number | null | undefined; deadlineMs: number | null | undefined; status: string | undefined; claim: string; budget: MBudget[] | undefined }; promises: MPromise[]; privateOpen: number | null; privateTotal: number | null }
  failures: MFailure[]; sources: MSource[]
}
export type MissionsData = { v: number; at: number; readOnly: true; bots: Record<BotId, MAgent> }
