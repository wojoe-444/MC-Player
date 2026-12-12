// Missions: per-agent mission status, route knowledge, timeline, confidence, commitments, unresolved failures and the evidence behind each decision (issue #459, roadmap #439 R3).
// Read-only by construction: the body fetches GET /api/missions and renders it. There is nothing on this page that writes to a bot, a file or the server.
import { PageHeader } from "@/components/common"
import { MissionsBody } from "@/components/MissionsPanel"
import { useBotSelection } from "@/bot"

export function Missions() {
  const { bot, setBot } = useBotSelection()
  return (
    <>
      <PageHeader title="Missions" description="What each agent is trying to do, where it knows how to go, how sure it is, and the evidence behind each decision. A record, not a remote control: silent agents are shown as last known." />
      <MissionsBody bot={bot} setBot={setBot} />
    </>
  )
}
