// A top-down map of what one agent knows about getting around: places, walked or verified routes, hazards and resource sites, as last observed. It draws only what the server sent.
// Dim and dashed means old or unverified; nothing here is a live view of the world. A table of the same routes sits below for screen readers and for small screens.
import { useMemo } from "react"
import { Badge } from "@/components/ui/badge"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty"
import { agoText } from "@/lib/mission"
import type { MEdge, MRoute } from "@/types"
import { ChevronRightIcon } from "lucide-react"

const W = 360, H = 260, PAD = 26
const EDGE: Record<MEdge["status"], { stroke: string; dash?: string; width: number; label: string }> = {
  verified: { stroke: "var(--success)", width: 2.6, label: "verified route" },
  scouted: { stroke: "var(--muted-foreground)", dash: "5 3", width: 1.8, label: "scouted, not yet verified" },
  walked: { stroke: "var(--info)", width: 1.8, label: "walked leg" },
  stale: { stroke: "var(--muted-foreground)", dash: "1.5 3", width: 1.6, label: "old walked leg" },
  blocked: { stroke: "var(--destructive)", dash: "6 3", width: 2, label: "blocked" },
  dead: { stroke: "var(--destructive)", dash: "2 3", width: 2, label: "dead route" },
}
const RES_COLOR: Record<string, string> = { iron: "var(--chart-3)", coal: "var(--foreground)", diamond: "var(--chart-1)", gold: "var(--warning)", copper: "var(--chart-4)", wood: "var(--success)", water: "var(--info)", lava: "var(--destructive)" }

export function RouteMap({ route, live }: { route: MRoute; live: boolean }) {
  const view = useMemo(() => {
    const b = route.bounds
    if (!b) return null
    const dx = Math.max(b.x1 - b.x0, 20), dz = Math.max(b.z1 - b.z0, 20)
    const s = Math.min((W - 2 * PAD) / dx, (H - 2 * PAD) / dz)
    const cx = (b.x0 + b.x1) / 2, cz = (b.z0 + b.z1) / 2
    return { px: (x: number) => W / 2 + (x - cx) * s, pz: (z: number) => H / 2 + (z - cz) * s, scale: s }
  }, [route.bounds])
  const byId = useMemo(() => new Map(route.nodes.map((n) => [n.id, n])), [route.nodes])
  if (route.state !== "ok" || !view) {
    return (
      <Empty className="border border-dashed py-8">
        <EmptyHeader>
          <EmptyTitle>{route.state === "unknown" ? "Route knowledge unknown" : "No routes recorded yet"}</EmptyTitle>
          <EmptyDescription>{route.note ?? "Nothing readable says where this agent has been."}</EmptyDescription>
        </EmptyHeader>
      </Empty>
    )
  }
  const named = route.nodes.filter((n) => n.name)
  const c = route.counts
  return (
    <div className="flex flex-col gap-3">
      <svg viewBox={`0 0 ${W} ${H}`} className="aspect-[36/26] w-full rounded-lg border bg-muted/40" role="img"
        aria-label={`Top-down map: ${c.places ?? 0} places, ${c.routes ?? 0} routes of which ${c.verified ?? 0} verified, ${c.hazards ?? 0} hazards, ${c.resourceSites ?? 0} resource sites. North is up.`}>
        <defs><pattern id="mgrid" width="30" height="30" patternUnits="userSpaceOnUse"><path d="M30 0H0V30" fill="none" stroke="currentColor" strokeOpacity="0.07" /></pattern></defs>
        <rect width={W} height={H} fill="url(#mgrid)" className="text-foreground" />
        {route.edges.map((e, i) => {
          const a = byId.get(e.a), b = byId.get(e.b), st = EDGE[e.status] ?? EDGE.scouted
          if (!a || !b) return null
          return <line key={i} x1={view.px(a.x)} y1={view.pz(a.z)} x2={view.px(b.x)} y2={view.pz(b.z)} stroke={st.stroke} strokeWidth={st.width} strokeDasharray={st.dash} strokeLinecap="round" opacity={e.status === "stale" ? 0.6 : 0.95} />
        })}
        {route.hazards.map((h, i) => (
          <path key={i} d={`M${view.px(h.x)} ${view.pz(h.z) - 6}L${view.px(h.x) + 5.5} ${view.pz(h.z) + 4}L${view.px(h.x) - 5.5} ${view.pz(h.z) + 4}Z`} fill="var(--destructive)" opacity={h.state === "fresh" ? 0.95 : 0.4}><title>{`${h.kind ?? "hazard"} ×${h.n}, ${h.state}`}</title></path>
        ))}
        {route.nodes.map((n) => (
          <g key={n.id} opacity={n.state === "stale" || n.state === "expired" ? 0.55 : 1}>
            <circle cx={view.px(n.x)} cy={view.pz(n.z)} r={n.name ? 6 : 3} fill={n.kind === "camp" || n.kind === "home" ? "var(--primary)" : "var(--background)"} stroke="var(--foreground)" strokeWidth="1.4" strokeDasharray={n.state === "stale" ? "2 2" : undefined} />
            {n.name && <text x={view.px(n.x)} y={view.pz(n.z) - 8} textAnchor="middle" fontSize="12" fontWeight="600" fill="var(--foreground)" stroke="var(--background)" strokeWidth="3.5" paintOrder="stroke">{n.name}</text>}
          </g>
        ))}
        {route.resources.map((r, i) => (
          <rect key={i} x={(view.px(r.x) + 9) - 4} y={(view.pz(r.z) + 9) - 4} width="8" height="8" transform={`rotate(45 ${(view.px(r.x) + 9)} ${(view.pz(r.z) + 9)})`} fill={RES_COLOR[r.res] ?? "var(--muted-foreground)"} opacity={r.state === "fresh" ? 0.95 : 0.4} stroke="var(--background)" strokeWidth="1"><title>{`${r.res} ×${r.n}, ${r.state}`}</title></rect>
        ))}
        {route.pos && (
          <g opacity={live ? 1 : 0.7}>
            <circle cx={view.px(route.pos.x)} cy={view.pz(route.pos.z)} r="7" fill="none" stroke="var(--info)" strokeWidth="1.5" strokeDasharray={live ? undefined : "2 2"} />
            <circle cx={view.px(route.pos.x)} cy={view.pz(route.pos.z)} r="3" fill="var(--info)" />
            <title>{live ? "Current position" : `Last seen ${agoText(route.pos.ageMs)}`}</title>
          </g>
        )}
        <text x={W - 10} y="16" textAnchor="end" fontSize="9" fill="var(--muted-foreground)">N ↑</text>
      </svg>
      <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground" aria-label="Map legend">
        <li className="flex items-center gap-1.5"><span className="h-0.5 w-5 rounded bg-success" />verified</li>
        <li className="flex items-center gap-1.5"><span className="h-0.5 w-5 border-t-2 border-dashed border-muted-foreground" />scouted</li>
        <li className="flex items-center gap-1.5"><span className="h-0.5 w-5 bg-info" />walked</li>
        <li className="flex items-center gap-1.5"><span className="h-0.5 w-5 border-t-2 border-dashed border-destructive" />blocked</li>
        <li className="flex items-center gap-1.5"><span className="size-2 rotate-45 bg-chart-3" />resource</li>
        <li className="flex items-center gap-1.5"><span className="size-0 border-x-4 border-b-[7px] border-x-transparent border-b-destructive" />hazard</li>
        <li className="flex items-center gap-1.5"><span className="size-2.5 rounded-full border-2 border-info" />{live ? "agent" : "last seen"}</li>
        <li>dim = old belief</li>
      </ul>
      <Collapsible>
        <CollapsibleTrigger className="group flex items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground"><ChevronRightIcon className="size-3.5 transition-transform group-data-[state=open]:rotate-90" />Routes and sites as a list ({route.edges.length} routes, {named.length} named places)</CollapsibleTrigger>
        <CollapsibleContent className="mt-2 flex flex-col gap-1.5">
          {route.edges.map((e, i) => (
            <div key={i} className="flex flex-wrap items-center gap-x-2 gap-y-0.5 rounded-md bg-muted/50 px-2.5 py-1.5 text-xs">
              <span className="font-medium">{byId.get(e.a)?.name ?? "point"} → {byId.get(e.b)?.name ?? "point"}</span>
              <Badge variant={e.status === "verified" ? "success" : e.status === "blocked" || e.status === "dead" ? "destructive" : "outline"}>{EDGE[e.status]?.label ?? e.status}</Badge>
              <span className="text-muted-foreground">{e.ok}/{e.trips} trips ok{e.secs != null ? ` · ${Math.round(e.secs)} s each` : ""}{e.length != null ? ` · ${e.length} blocks` : ""} · {agoText(e.ageMs)}</span>
            </div>
          ))}
          {route.edges.length === 0 && <p className="text-xs text-muted-foreground">No walked or verified routes are recorded.</p>}
        </CollapsibleContent>
      </Collapsible>
    </div>
  )
}
