// The Missions page body (issue #459). Read-only: it fetches GET /api/missions and nothing else, and it has no button that changes anything in a bot or the server.
// Honesty rules the page keeps: a silent agent's mission is "last known", a missing source is "unknown" (never zero), and old beliefs are dimmed and labelled.
import { useEffect, useState } from "react"
import { AlertTriangleIcon, ChevronRightIcon, CircleHelpIcon, ClockIcon, FlagIcon, RouteIcon, ShieldAlertIcon } from "lucide-react"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty"
import { Skeleton } from "@/components/ui/skeleton"
import { Meter } from "@/components/common"
import { DecisionSheet } from "@/components/DecisionTrace"
import { RouteMap } from "@/components/RouteMap"
import { agoText, claimText, CONF_VARIANT, CONN_LABEL, CONN_VARIANT, dur, inText, pct, STATUS_TONE } from "@/lib/mission"
import { cn } from "@/lib/utils"
import { useNow } from "@/useDashboard"
import { BOT_IDS, type BotId, type MAgent, type MissionsData, type MSource } from "@/types"

export function useMissions() {
  const [data, setData] = useState<MissionsData | null>(null)
  const [failedAt, setFailedAt] = useState<number | null>(null)
  const [got, setGot] = useState<number | null>(null)
  useEffect(() => {
    let live = true
    const load = () => fetch("/api/missions").then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status))))).then((d: MissionsData) => { if (live) { setData(d); setGot(Date.now()); setFailedAt(null) } }).catch(() => live && setFailedAt(Date.now()))
    load()
    const t = setInterval(load, 10_000)
    return () => { live = false; clearInterval(t) }
  }, [])
  return { data, failedAt, got }
}

const SOURCE_NOTE: Record<string, string> = { ok: "readable", missing: "not present (unknown)", unreadable: "unreadable", "too-large": "too large to read", empty: "present but empty" }

// ---------------------------------------------------------------- overview: one card per agent, honest about being live or not
function Stat({ label, value, tone }: { label: string; value: string; tone?: "bad" | "warn" }) {
  return (
    <div className="flex min-w-0 flex-col">
      <span className="text-[0.7rem] tracking-wide text-muted-foreground uppercase">{label}</span>
      <span className={cn("text-lg leading-tight font-semibold tabular-nums", tone === "bad" && "text-destructive", tone === "warn" && "text-warning-foreground dark:text-warning")}>{value}</span>
    </div>
  )
}

export function AgentOverview({ a, selected, onSelect }: { a: MAgent; selected: boolean; onSelect: () => void }) {
  const s = a.summary, c = a.connection
  const prog = s.mission.progress
  const known = s.mission.claim !== "unknown"
  return (
    <button type="button" onClick={onSelect} aria-pressed={selected} className={cn("rounded-xl text-left outline-none transition focus-visible:ring-[3px] focus-visible:ring-ring/50", selected ? "ring-2 ring-primary" : "ring-1 ring-foreground/10 hover:ring-foreground/25")}>
      <Card className="h-full ring-0">
        <CardHeader className="gap-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="text-base">{a.name}</CardTitle>
            <Badge variant={CONN_VARIANT[c.state]}><span className={cn("size-1.5 rounded-full", c.state === "live" ? "bg-success" : c.state === "stale" ? "bg-warning" : c.state === "offline" ? "bg-destructive" : "bg-muted-foreground")} />{CONN_LABEL[c.state]}{c.ageMs != null ? ` · ${agoText(c.ageMs)}` : ""}</Badge>
          </div>
          <CardDescription className="flex flex-col gap-0.5">
            <span className="font-medium text-foreground">{s.mission.title ?? (known ? "No active mission" : "Mission unknown")}</span>
            <span>{claimText(s.mission.claim, s.mission.status, a.mission.savedAgeMs)}{c.state === "live" && c.step ? ` · step ${c.step}` : ""}</span>
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          {prog ? <div className="flex flex-col gap-1"><Meter value={prog.done} max={prog.of} tone={c.state === "live" ? "primary" : "warning"} /><span className="text-xs text-muted-foreground">{prog.done} of {prog.of} {prog.unit}{c.state === "live" ? "" : " (as last recorded)"}</span></div> : null}
          <div className="grid grid-cols-3 gap-3">
            <Stat label="Open failures" value={String(s.failures)} tone={s.failures ? "warn" : undefined} />
            <Stat label="Overdue" value={s.overdue ? String(s.overdue) : "0"} tone={s.overdue ? "bad" : undefined} />
            <Stat label="Beliefs fresh" value={s.confidenceShare == null ? "unknown" : pct(s.confidenceShare)} />
          </div>
        </CardContent>
      </Card>
    </button>
  )
}

// ---------------------------------------------------------------- the detail cards
const STAGES = ["prepare", "descend", "extract", "return", "deliver"] as const

function MissionCard({ a, serverNow }: { a: MAgent; serverNow: number }) {
  const m = a.mission
  if (m.state !== "present") return (
    <Card>
      <CardHeader><CardTitle className="flex items-center gap-2"><FlagIcon className="size-4" />Mission</CardTitle></CardHeader>
      <CardContent><Empty className="border border-dashed py-8"><EmptyHeader><EmptyTitle>{m.state === "unknown" ? "Mission unknown" : "No active mission"}</EmptyTitle><EmptyDescription>{m.note}</EmptyDescription></EmptyHeader></Empty>
        {m.history.length > 0 && <History m={m} />}</CardContent>
    </Card>
  )
  const stageIdx = m.trip ? STAGES.indexOf(m.trip.stage as (typeof STAGES)[number]) : -1
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2"><FlagIcon className="size-4" />{m.title}<Badge variant={m.claim === "current" ? "default" : "warning"}>{claimText(m.claim, m.status, m.savedAgeMs)}</Badge></CardTitle>
        <CardDescription>{m.motivation || `Done when: ${m.done}`}</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {m.progress && <div className="flex flex-col gap-1.5"><div className="flex items-baseline justify-between text-sm"><span className="font-medium">{m.progress.done} / {m.progress.of} {m.progress.unit}</span><span className="text-xs text-muted-foreground">phase: {m.phase}</span></div><Meter value={m.progress.done} max={m.progress.of} tone={m.claim === "current" ? "success" : "warning"} /></div>}
        {m.trip && (
          <ol className="grid grid-cols-5 gap-1" aria-label="Iron trip stage">
            {STAGES.map((s, i) => (
              <li key={s} aria-current={i === stageIdx ? "step" : undefined} className={cn("flex flex-col items-center gap-1 rounded-md px-0.5 py-1 text-center text-[0.68rem] leading-tight", i === stageIdx ? "bg-primary text-primary-foreground" : i < stageIdx ? "bg-success/12 text-success" : "bg-muted text-muted-foreground")}>
                <span className="font-semibold">{i + 1}</span>{s}
              </li>
            ))}
          </ol>
        )}
        {m.trip && <p className="text-xs text-muted-foreground">Carrying {m.trip.cargo} raw iron, {m.trip.delivered} delivered so far. Stage began {agoText(Math.max(0, serverNow - m.trip.at))}.</p>}
        <div className="flex flex-col gap-1.5">
          <h4 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">Prerequisites (as saved, rechecked live by the agent)</h4>
          <ul className="flex flex-col gap-1">
            {(m.tree ?? []).slice(1).map((n) => (
              <li key={n.id} className="flex flex-wrap items-center gap-x-2 gap-y-0.5 rounded-md bg-muted/50 px-2.5 py-1.5 text-xs" style={{ marginLeft: (n.depth - 1) * 12 }}>
                <span className={cn("size-2 rounded-full", n.status === "done" ? "bg-success" : n.status === "failed" || n.status === "abandoned" ? "bg-destructive" : "bg-warning")} aria-hidden />
                <span className="font-medium">{n.title ?? n.kind}</span><span className="text-muted-foreground">{n.status === "done" ? "done" : n.phase}: {n.done}</span>
                {n.why && <span className="w-full pl-4 text-muted-foreground">{n.why}</span>}
              </li>
            ))}
            {(m.tree?.length ?? 0) <= 1 && <li className="text-xs text-muted-foreground">This mission has no prerequisite records.</li>}
          </ul>
        </div>
        <div className="flex flex-col gap-2">
          <h4 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">Budget used</h4>
          {(m.budget ?? []).map((b) => (
            <div key={b.key} className="grid grid-cols-[7.5rem_1fr_auto] items-center gap-2 text-xs">
              <span className="truncate text-muted-foreground">{b.label}</span>
              <Meter value={b.used} max={b.limit} tone={b.used / b.limit > 0.8 ? "danger" : b.used / b.limit > 0.5 ? "warning" : "primary"} />
              <span className="tabular-nums">{b.key === "ms" ? `${dur(b.used)} / ${dur(b.limit)}` : `${b.used} / ${b.limit}`}</span>
            </div>
          ))}
          <p className="text-xs text-muted-foreground">{m.deadline != null ? `Deadline ${inText(m.deadlineMs)}` : "No deadline"} · {m.interruptions ?? 0} interruptions · {m.deaths ?? 0} deaths · {m.displaced ?? 0} displaced by other steps</p>
        </div>
        <History m={m} />
      </CardContent>
    </Card>
  )
}
function History({ m }: { m: MAgent["mission"] }) {
  if (!m.history.length) return null
  return (
    <Collapsible>
      <CollapsibleTrigger className="group flex items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground"><ChevronRightIcon className="size-3.5 transition-transform group-data-[state=open]:rotate-90" />Earlier missions ({m.history.length})</CollapsibleTrigger>
      <CollapsibleContent className="mt-2 flex flex-col gap-1.5">
        {m.history.map((h, i) => <div key={i} className="rounded-md bg-muted/50 px-2.5 py-1.5 text-xs"><span className="font-medium">{h.kind}</span> <Badge variant={h.status === "done" ? "success" : "destructive"}>{h.status}</Badge> <span className="text-muted-foreground">{h.why}</span></div>)}
      </CollapsibleContent>
    </Collapsible>
  )
}

function RouteCard({ a }: { a: MAgent }) {
  const c = a.route.counts
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2"><RouteIcon className="size-4" />Route knowledge</CardTitle>
        <CardDescription>{a.route.state === "ok" ? `${c.places ?? 0} places · ${c.verified ?? 0} verified of ${c.routes ?? 0} routes · ${c.hazards ?? 0} hazard${c.hazards === 1 ? "" : "s"} · as last observed, not a live view` : "What this agent has walked and seen"}</CardDescription>
      </CardHeader>
      <CardContent><RouteMap route={a.route} live={a.connection.state === "live"} /></CardContent>
    </Card>
  )
}

function TimelineCard({ a, onOpen, serverNow }: { a: MAgent; onOpen: (cid: string) => void; serverNow: number }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2"><ClockIcon className="size-4" />Timeline</CardTitle>
        <CardDescription>Newest first. Open a decision to trace it from evidence to result to belief.</CardDescription>
      </CardHeader>
      <CardContent>
        {a.timeline.length === 0 ? <Empty className="border border-dashed py-8"><EmptyHeader><EmptyTitle>Nothing recorded</EmptyTitle><EmptyDescription>{a.sources.find((s) => s.name === "trace")?.state === "missing" ? "There is no decision trace for this agent, so its decisions are unknown." : "The trace holds no decisions yet."}</EmptyDescription></EmptyHeader></Empty> : (
          <ol className="flex flex-col">
            {a.timeline.map((t, i) => {
              const inner = (
                <>
                  <span className={cn("mt-1.5 size-2.5 shrink-0 rounded-full", STATUS_TONE[t.status] ?? "bg-muted-foreground/50")} aria-hidden />
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-sm"><span className="font-medium">{t.title}</span><span className="text-xs text-muted-foreground">{t.status}{t.verified ? ` · ${t.verified === "checked" ? "verified" : t.verified === "self" ? "self-reported" : "unchecked"}` : ""}</span>{t.mission && <Badge variant="info">mission</Badge>}</span>
                    {t.detail && <span className="line-clamp-2 text-xs text-muted-foreground">{t.detail}</span>}
                  </span>
                  <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{agoText(t.at == null ? null : Math.max(0, serverNow - t.at))}</span>
                  {t.cid && <ChevronRightIcon className="mt-1 size-4 shrink-0 text-muted-foreground" aria-hidden />}
                </>
              )
              return (
                <li key={i} className="border-b last:border-0">
                  {t.cid ? <button type="button" onClick={() => onOpen(t.cid!)} className="flex min-h-11 w-full items-start gap-3 rounded-md px-1 py-2.5 text-left outline-none hover:bg-muted/60 focus-visible:ring-[3px] focus-visible:ring-ring/50" aria-label={`Open decision ${t.title}, ${t.status}`}>{inner}</button> : <div className="flex min-h-11 items-start gap-3 px-1 py-2.5">{inner}</div>}
                </li>
              )
            })}
          </ol>
        )}
      </CardContent>
    </Card>
  )
}

function FailuresCard({ a, onOpen, serverNow }: { a: MAgent; onOpen: (cid: string) => void; serverNow: number }) {
  const traceMissing = a.sources.find((s) => s.name === "trace")?.state === "missing"
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2"><ShieldAlertIcon className="size-4" />Unresolved failures <Badge variant={a.failures.length ? "warning" : "outline"}>{a.failures.length}</Badge></CardTitle>
        <CardDescription>Steps on hold, missions that ended badly, failed decisions with no later success, and lessons still in force.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-2">
        {a.failures.length === 0 && <p className="rounded-md border border-dashed px-3 py-2 text-xs text-muted-foreground">{traceMissing ? "None found in the records that exist. The decision trace is missing, so failed decisions are unknown." : "None found in the records that exist."}</p>}
        {a.failures.map((f) => {
          const body = (
            <>
              <div className="flex flex-wrap items-center gap-2"><Badge variant={f.kind === "lesson" ? "info" : f.kind === "held-step" ? "warning" : "destructive"}>{f.kind === "held-step" ? "on hold" : f.kind}</Badge><span className="text-sm font-medium">{f.title}</span></div>
              {f.why && <span className="text-xs">{f.why}</span>}
              <span className="text-xs text-muted-foreground">
                {f.last != null ? `last ${agoText(Math.max(0, serverNow - f.last))}` : ""}{f.fails ? ` · ${f.fails} failures` : ""}{f.count ? ` · seen ${f.count} times` : ""}{f.until ? ` · hold ends ${inText(f.until - serverNow)}` : ""}{f.verified === "checked" ? " · verified" : f.kind === "chain" ? " · not independently verified" : ""}
              </span>
              {f.reopensWhen && f.reopensWhen.length > 0 && <span className="text-xs text-muted-foreground">Reopens when: {f.reopensWhen.join(", ")}</span>}
            </>
          )
          return f.cid ? <button key={f.id} type="button" onClick={() => onOpen(f.cid!)} className="flex flex-col gap-1 rounded-lg border px-3 py-2 text-left outline-none hover:bg-muted/60 focus-visible:ring-[3px] focus-visible:ring-ring/50">{body}</button> : <div key={f.id} className="flex flex-col gap-1 rounded-lg border px-3 py-2">{body}</div>
        })}
      </CardContent>
    </Card>
  )
}

function ConfidenceCard({ a, serverNow }: { a: MAgent; serverNow: number }) {
  const c = a.confidence
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2"><CircleHelpIcon className="size-4" />Confidence</CardTitle>
        <CardDescription>{c.state === "ok" ? `${c.fresh} of ${c.total} remembered things are still fresh. Beliefs fade with time unless seen again.` : c.note}</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {c.state === "ok" && <>
          <div className="flex h-2.5 overflow-hidden rounded-full bg-muted" role="img" aria-label={`${c.fresh} fresh, ${c.stale} stale or expired of ${c.total}`}><div className="bg-success" style={{ width: `${100 * c.fresh / c.total}%` }} /><div className="bg-warning" style={{ width: `${100 * c.stale / c.total}%` }} /></div>
          <ul className="flex flex-col gap-1 text-xs">
            {c.rows.map((r) => <li key={r.kind} className="flex items-center justify-between gap-2"><span className="text-muted-foreground">{r.kind}</span><span className="tabular-nums">{r.fresh} fresh{r.stale + r.expired ? <span className="text-warning-foreground dark:text-warning"> · {r.stale + r.expired} stale</span> : null}</span></li>)}
          </ul>
          {c.weakest.length > 0 && <div className="flex flex-col gap-1.5"><h4 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">Doubt these first</h4>
            {c.weakest.slice(0, 5).map((w, i) => <div key={i} className="flex flex-col gap-0.5 rounded-md bg-muted/50 px-2.5 py-1.5 text-xs"><div className="flex items-center gap-2"><Badge variant={CONF_VARIANT[w.state]}>{w.state} {pct(w.conf)}</Badge><span className="text-muted-foreground">{w.kind}{w.src ? ` · ${w.src}` : ""}{w.at != null ? ` · ${agoText(Math.max(0, serverNow - w.at))}` : ""}{w.disputed ? " · disputed" : ""}</span></div><span>{w.text}</span></div>)}
          </div>}
          {c.hiddenPrivate > 0 && <p className="text-xs text-muted-foreground">{c.hiddenPrivate} private belief{c.hiddenPrivate === 1 ? "" : "s"} not shown.</p>}
        </>}
      </CardContent>
    </Card>
  )
}

function CommitmentsCard({ a, serverNow }: { a: MAgent; serverNow: number }) {
  const k = a.commitments
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2"><AlertTriangleIcon className="size-4" />Commitments</CardTitle>
        <CardDescription>{k.state === "ok" ? "What this agent has taken on: its mission and the promises it chose to share." : k.note}</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-2">
        {k.mission && <div className="rounded-lg border px-3 py-2 text-sm"><div className="flex flex-wrap items-center gap-2"><Badge variant="outline">mission</Badge><span className="font-medium">{k.mission.title}</span></div><p className="mt-1 text-xs text-muted-foreground">{k.mission.deadline != null ? `Deadline ${inText(k.mission.deadlineMs)}` : "No deadline"}{k.mission.claim !== "current" ? " (as last saved)" : ""}</p></div>}
        {k.promises.map((p) => (
          <div key={p.id} className={cn("rounded-lg border px-3 py-2 text-sm", p.overdue && "border-destructive/50")}>
            <div className="flex flex-wrap items-center gap-2"><Badge variant={p.status === "kept" ? "success" : p.status === "broken" ? "destructive" : p.overdue ? "destructive" : p.status === "open" ? "warning" : "outline"}>{p.overdue ? "overdue" : p.status}</Badge><span className="font-medium">{p.text}</span></div>
            <p className="mt-1 text-xs text-muted-foreground">{p.to ? `To ${p.to}. ` : ""}{p.due != null ? `Due ${inText(p.due - serverNow)}. ` : "No due time. "}{p.why ? `Closed: ${p.why}` : ""}</p>
          </div>
        ))}
        {k.state === "ok" && k.promises.length === 0 && <p className="rounded-md border border-dashed px-3 py-2 text-xs text-muted-foreground">No shared promises are recorded.</p>}
        {k.privateTotal != null && k.privateTotal > 0 && <p className="text-xs text-muted-foreground">{k.privateOpen} private open promise{k.privateOpen === 1 ? "" : "s"} exist. Their content stays private and is never shown here.</p>}
      </CardContent>
    </Card>
  )
}

function SourcesCard({ sources }: { sources: MSource[] }) {
  return (
    <Collapsible>
      <CollapsibleTrigger className="group flex items-center gap-1.5 text-sm font-medium text-muted-foreground hover:text-foreground"><ChevronRightIcon className="size-4 transition-transform group-data-[state=open]:rotate-90" />Where this page got its facts ({sources.filter((s) => s.state === "ok").length} of {sources.length} sources readable)</CollapsibleTrigger>
      <CollapsibleContent className="mt-3 grid gap-2 sm:grid-cols-2 xl:grid-cols-4">
        {sources.map((s) => (
          <div key={s.name} className="flex items-start justify-between gap-2 rounded-lg border px-3 py-2 text-xs">
            <div className="flex min-w-0 flex-col"><span className="font-medium">{s.name}</span><span className="text-muted-foreground">{SOURCE_NOTE[s.state] ?? s.state}{s.ageMs != null ? ` · updated ${agoText(s.ageMs)}` : ""}</span>{s.note && <span className="text-muted-foreground">{s.note}</span>}</div>
            <Badge variant={s.state === "ok" ? "success" : s.state === "missing" ? "outline" : "destructive"}>{s.state === "ok" ? "ok" : s.state}</Badge>
          </div>
        ))}
      </CollapsibleContent>
    </Collapsible>
  )
}

// ---------------------------------------------------------------- one agent
const SECTIONS = [["mission", "Mission"], ["route", "Route"], ["decisions", "Decisions"], ["beliefs", "Beliefs"]] as const
export function AgentDetail({ a, serverNow }: { a: MAgent; serverNow: number }) {
  const [open, setOpen] = useState<string | null>(null)
  const [tab, setTab] = useState("mission")
  const chain = a.chains.find((c) => c.cid === open) ?? null
  const c = a.connection
  return (
    <div className="flex min-w-0 flex-col gap-4">
      {c.state !== "live" && (
        <Alert variant={c.state === "stale" ? "default" : "destructive"}>
          <AlertTriangleIcon />
          <AlertTitle>{c.state === "unknown" ? `${a.name}: no heartbeat` : c.state === "stale" ? `${a.name}: status is behind` : `${a.name} is silent`}</AlertTitle>
          <AlertDescription>{c.note ? `${c.note}.` : ""}{c.ageMs != null ? ` Last status ${agoText(c.ageMs)}.` : ""} Everything below is the last saved record, not what the agent is doing now.</AlertDescription>
        </Alert>
      )}
      <nav className="sticky top-16 z-[5] -mx-1 grid grid-cols-4 gap-1 rounded-xl bg-background/90 p-1 ring-1 ring-foreground/10 backdrop-blur lg:hidden" aria-label="Sections">
        {SECTIONS.map(([id, label]) => <button key={id} type="button" onClick={() => setTab(id)} aria-pressed={tab === id} className={cn("min-h-11 rounded-lg px-1 text-sm font-medium outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50", tab === id ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-muted")}>{label}</button>)}
      </nav>
      <div className="grid min-w-0 gap-4 lg:grid-cols-2 lg:items-start">
        <div className="flex min-w-0 flex-col gap-4">
          <section aria-label="Mission" className={cn("flex-col gap-4", tab === "mission" ? "flex" : "hidden lg:flex")}><MissionCard a={a} serverNow={serverNow} /><FailuresCard a={a} onOpen={setOpen} serverNow={serverNow} /></section>
          <section aria-label="Decisions" className={cn(tab === "decisions" ? "block" : "hidden lg:block")}><TimelineCard a={a} onOpen={setOpen} serverNow={serverNow} /></section>
        </div>
        <div className="flex min-w-0 flex-col gap-4">
          <section aria-label="Route" className={cn(tab === "route" ? "block" : "hidden lg:block")}><RouteCard a={a} /></section>
          <section aria-label="Beliefs" className={cn("flex-col gap-4", tab === "beliefs" ? "flex" : "hidden lg:flex")}><ConfidenceCard a={a} serverNow={serverNow} /><CommitmentsCard a={a} serverNow={serverNow} /></section>
        </div>
      </div>
      <SourcesCard sources={a.sources} />
      <DecisionSheet chain={chain} onClose={() => setOpen(null)} serverNow={serverNow} />
    </div>
  )
}

export function MissionsBody({ bot, setBot }: { bot: BotId; setBot: (b: BotId) => void }) {
  const { data, failedAt, got } = useMissions()
  const now = useNow()
  if (!data) return failedAt ? <Alert variant="destructive"><AlertTriangleIcon /><AlertTitle>Missions unavailable</AlertTitle><AlertDescription>The dashboard server did not answer. Nothing is known about the agents from here.</AlertDescription></Alert> : <div className="grid gap-4 lg:grid-cols-2"><Skeleton className="h-52" /><Skeleton className="h-52" /></div>
  return (
    <div className="flex min-w-0 flex-col gap-6">
      {failedAt && <Alert variant="destructive"><AlertTriangleIcon /><AlertTitle>Connection lost</AlertTitle><AlertDescription>Showing the last answer from {agoText(got ? now - got : null)}. It may be out of date.</AlertDescription></Alert>}
      <div className="grid gap-4 sm:grid-cols-2" role="group" aria-label="Agents">
        {BOT_IDS.map((id) => data.bots[id] ? <AgentOverview key={id} a={data.bots[id]} selected={bot === id} onSelect={() => setBot(id)} /> : null)}
      </div>
      {data.bots[bot] && !data.bots[bot].error ? <AgentDetail key={bot} a={data.bots[bot]} serverNow={data.at} /> : <Alert variant="destructive"><AlertTriangleIcon /><AlertTitle>Could not read this agent</AlertTitle><AlertDescription>{data.bots[bot]?.error}</AlertDescription></Alert>}
    </div>
  )
}
