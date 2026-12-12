// Small formatting helpers for the Missions page. Ages come from the server, computed against its clock, so a phone with a wrong clock still reads them right.
import type { Conn, MConf } from "@/types"

export function dur(ms: number | null | undefined): string {
  if (ms == null) return "unknown"
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 90) return `${s}s`
  if (s < 5400) return `${Math.round(s / 60)} min`
  if (s < 36 * 3600) return `${(s / 3600).toFixed(1)} h`
  return `${(s / 86400).toFixed(1)} days`
}
export const agoText = (ms: number | null | undefined) => (ms == null ? "never recorded" : `${dur(ms)} ago`)
export const inText = (ms: number | null | undefined) => (ms == null ? "no deadline" : ms >= 0 ? `in ${dur(ms)}` : `${dur(-ms)} overdue`)
/** Age of a record at the time of the server's reading, given the server's clock and a record time. */
export const ageAt = (serverNow: number, t: number | null | undefined) => (t == null ? null : Math.max(0, serverNow - t))

export const CONN_LABEL: Record<Conn, string> = { live: "Live", stale: "Stale", offline: "Offline", unknown: "Unknown" }
export const CONN_VARIANT: Record<Conn, "success" | "warning" | "destructive" | "outline"> = { live: "success", stale: "warning", offline: "destructive", unknown: "outline" }
export const CONF_VARIANT: Record<MConf, "success" | "warning" | "destructive" | "outline"> = { fresh: "success", stale: "warning", expired: "destructive", unknown: "outline" }
export const STATUS_TONE: Record<string, string> = {
  success: "bg-success", failure: "bg-destructive", partial: "bg-warning", aborted: "bg-destructive", interrupted: "bg-warning", unfinished: "bg-muted-foreground/50", unknown: "bg-muted-foreground/50", start: "bg-primary",
}
export const pct = (x: number | null | undefined) => (x == null ? "unknown" : `${Math.round(x * 100)}%`)

/** What a mission claim may say, in words. A silent agent never gets a bare "active". */
export function claimText(claim: string, status: string | undefined, savedAgeMs: number | null | undefined): string {
  const st = status ?? "mission"
  if (claim === "current") return `${st} now`
  if (claim === "stale") return `${st} at last save, ${agoText(savedAgeMs)} (checkpoint is old)`
  if (claim === "lastKnown") return `last known ${st}, saved ${agoText(savedAgeMs)}`
  if (claim === "unknown") return "unknown: no mission record"
  return "no mission"
}
