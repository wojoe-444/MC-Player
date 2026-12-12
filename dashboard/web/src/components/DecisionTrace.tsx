// The drilldown for one decision: what was observed -> what was weighed and chosen -> what happened (and whether anyone checked) -> what the agent now believes.
// Every stage says what is missing instead of leaving a blank: "not recorded" is a different thing from "nothing".
import type { ReactNode } from "react"
import { Badge } from "@/components/ui/badge"
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import { useIsMobile } from "@/hooks/use-mobile"
import { agoText, CONF_VARIANT, pct } from "@/lib/mission"
import { cn } from "@/lib/utils"
import type { MChain } from "@/types"

const GAP_TEXT: Record<string, string> = {
  "no-observation": "no observation was recorded before this decision",
  "no-decision": "no decision record",
  "no-outcome": "no outcome recorded yet",
  "outcome-not-checked": "the result was not independently checked",
  "no-forecast": "no forecast was recorded for the options",
  "no-selection": "no selection record",
  "forecast-without-p": "a forecast has no probability",
  "selection-not-a-candidate": "the chosen option is not in the candidate list",
}
const VERIFIED_TEXT = { none: "not checked by anyone", self: "self-reported by the code that acted", checked: "checked against the world afterwards" } as const
const STATUS_VARIANT = { success: "success", failure: "destructive", partial: "warning", aborted: "destructive", interrupted: "warning", unfinished: "outline", unknown: "outline" } as const

function Stage({ n, title, children, last }: { n: number; title: string; children: ReactNode; last?: boolean }) {
  return (
    <section className="relative flex gap-3 pb-6" aria-label={title}>
      <div className="flex flex-col items-center">
        <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-primary text-xs font-semibold text-primary-foreground" aria-hidden>{n}</span>
        {!last && <span className="mt-1 w-px flex-1 bg-border" aria-hidden />}
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <h3 className="text-sm font-semibold">{title}</h3>
        {children}
      </div>
    </section>
  )
}
const Missing = ({ children }: { children: ReactNode }) => <p className="rounded-md border border-dashed px-2.5 py-1.5 text-xs text-muted-foreground">{children}</p>

const flat = (v: unknown): string => (Array.isArray(v) ? v.join(",") : v && typeof v === "object" ? Object.entries(v as Record<string, unknown>).map(([a, b]) => `${a} ${flat(b)}`).join(", ") : String(v))

function KV({ data }: { data: Record<string, unknown> | null | undefined }) {
  const rows = Object.entries(data ?? {})
  if (!rows.length) return null
  return (
    <dl className="flex flex-wrap gap-1.5">
      {rows.map(([k, v]) => (
        <div key={k} className="flex min-w-0 max-w-full gap-1 rounded-md bg-muted px-2 py-0.5 text-xs"><dt className="text-muted-foreground">{k}</dt><dd className="min-w-0 break-words font-medium">{flat(v)}</dd></div>
      ))}
    </dl>
  )
}

export function DecisionSheet({ chain, onClose, serverNow }: { chain: MChain | null; onClose: () => void; serverNow: number }) {
  const mobile = useIsMobile()
  const c = chain
  return (
    <Sheet open={!!c} onOpenChange={(o) => !o && onClose()}>
      <SheetContent side={mobile ? "bottom" : "right"} className={cn("gap-0 overflow-y-auto", mobile ? "max-h-[88dvh] rounded-t-2xl" : "sm:max-w-lg")}>
        {c && (
          <>
            <SheetHeader className="border-b">
              <SheetTitle className="flex flex-wrap items-center gap-2 pr-8">{c.action ?? "decision"} <Badge variant={STATUS_VARIANT[c.status] ?? "outline"}>{c.status}</Badge></SheetTitle>
              <SheetDescription>{c.goal ? `For ${c.goal}. ` : ""}Decided {agoText(c.at == null ? null : Math.max(0, serverNow - c.at))} by {c.by ?? "unknown"}{c.planner ? ` (${c.planner})` : ""}.</SheetDescription>
            </SheetHeader>
            <div className="p-4">
              <Stage n={1} title="Evidence: what was seen">
                {c.evidence.complete ? (<>
                  <p className="text-xs text-muted-foreground">Observed by {c.evidence.observedBy ?? "an unnamed source"} before the decision.</p>
                  <KV data={c.evidence.facts} />
                  {!c.evidence.facts || !Object.keys(c.evidence.facts).length ? <Missing>The observation held no readable facts.</Missing> : null}
                </>) : <Missing>No observation was recorded for this decision, so what it was based on is not known.</Missing>}
              </Stage>
              <Stage n={2} title="Decision: what was weighed">
                {c.why && <p className="text-sm">{c.why}</p>}
                {c.alternatives ? (
                  <div className="flex flex-col gap-1.5">
                    {c.alternatives.candidates.map((o) => {
                      const ex = c.alternatives!.exclusions.find((x) => x.cand === o.id), f = c.alternatives!.forecasts.find((x) => x.cand === o.id)
                      const chosen = c.alternatives!.selection?.chosen === o.id
                      return (
                        <div key={o.id} className={cn("flex flex-col gap-1 rounded-md border px-2.5 py-1.5 text-xs", chosen && "border-primary bg-primary/5", ex && "opacity-70")}>
                          <div className="flex flex-wrap items-center gap-2"><span className="font-medium">{o.action}</span>{chosen && <Badge>chosen</Badge>}{ex && <Badge variant="outline">excluded: {ex.rule}</Badge>}{f && <span className="text-muted-foreground">p {f.p == null ? "not recorded" : pct(f.p)} · {f.basis ?? "basis unknown"}</span>}</div>
                          {ex?.why && <span className="text-muted-foreground">{ex.why}</span>}
                          {f && (f.cost || f.gain) && <KV data={{ ...(f.cost ? { cost: f.cost } : {}), ...(f.gain ? { gain: f.gain } : {}) }} />}
                        </div>
                      )
                    })}
                    {c.alternatives.selection && <p className="text-xs text-muted-foreground">Selected by {c.alternatives.selection.basis ?? "an unrecorded rule"}{c.alternatives.selection.margin != null ? `, margin ${c.alternatives.selection.margin}` : ""}.</p>}
                  </div>
                ) : <Missing>No alternatives were recorded. Only the chosen action is known, not what else was possible.</Missing>}
                {c.skill?.expect && <div className="flex flex-col gap-1"><span className="text-xs text-muted-foreground">It expected:</span><KV data={c.skill.expect} /></div>}
                {c.resumes && <p className="text-xs text-muted-foreground">Picks up the interrupted decision <code>{c.resumes}</code>.</p>}
              </Stage>
              <Stage n={3} title="Result: what happened">
                {c.result ? (<>
                  <div className="flex flex-wrap items-center gap-2 text-xs"><Badge variant={STATUS_VARIANT[c.result.status as keyof typeof STATUS_VARIANT] ?? "outline"}>{c.result.status}</Badge><Badge variant={c.result.verified === "checked" ? "success" : "warning"}>{VERIFIED_TEXT[c.result.verified]}</Badge>{c.result.ms != null && <span className="text-muted-foreground">{Math.round(c.result.ms / 1000)} s</span>}</div>
                  {c.result.why && <p className="text-sm">{c.result.why}</p>}
                  <KV data={c.result.evidence} />
                </>) : c.interruptions.length ? null : <Missing>No result yet. The decision is unfinished, or its end was never recorded.</Missing>}
                {c.interruptions.map((i, k) => <p key={k} className="rounded-md bg-warning/15 px-2.5 py-1.5 text-xs">Interrupted ({i.reason}){i.resumable ? ", resumable" : ""}{i.why ? `: ${i.why}` : ""}{c.resumedBy ? `. Resumed by ${c.resumedBy}.` : ". Not resumed."}</p>)}
              </Stage>
              <Stage n={4} title="Belief: what changed afterwards" last>
                {c.beliefState === "pending" && <Missing>Nothing to learn from yet: the decision has no result.</Missing>}
                {c.beliefState === "unknown" && <Missing>No belief store is readable for this agent, so whether it learned anything is unknown.</Missing>}
                {c.beliefState === "none-recorded" && <Missing>The belief stores are readable, and none recorded a change linked to this decision. That is not proof that nothing was learned.</Missing>}
                {c.beliefs.map((b, i) => (
                  <div key={i} className="flex flex-col gap-1 rounded-md border px-2.5 py-1.5 text-xs">
                    <div className="flex flex-wrap items-center gap-2"><Badge variant="secondary">{b.kind}</Badge><Badge variant={b.link === "step" ? "info" : "outline"}>{b.link === "step" ? "same step" : "same time window only"}</Badge>{b.state && <Badge variant={CONF_VARIANT[b.state]}>{b.state}{b.conf != null ? ` ${pct(b.conf)}` : ""}</Badge>}{b.at != null && <span className="text-muted-foreground">{agoText(Math.max(0, serverNow - b.at))}</span>}</div>
                    <span className="text-sm">{b.text}</span>
                    {b.rule && <span className="text-muted-foreground">rule: {b.rule}{b.by ? ` · source: ${b.by}` : ""}</span>}
                    {b.evidence?.map((e, k) => <span key={k} className="text-muted-foreground">evidence: {e.text}</span>)}
                  </div>
                ))}
                {c.gaps.length > 0 && <p className="text-xs text-muted-foreground">Gaps in this record: {c.gaps.map((g) => GAP_TEXT[g] ?? g).join("; ")}.</p>}
              </Stage>
            </div>
          </>
        )}
      </SheetContent>
    </Sheet>
  )
}
