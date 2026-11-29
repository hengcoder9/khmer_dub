// How many voice-clone workers ("lanes") this PC can run at once (pure, unit tested).
// Each lane is its own process with its own copy of the model. More lanes than the graphics card holds do not
// run faster: Windows moves the overflow into shared system memory, which is many times slower, and fills the RAM.

export type CloneEngineId = 'voxcpm2' | 'f5'

/** What one lane uses (measured: VoxCPM2 ≈ 7–8 GB VRAM and ≈ 9 GB RAM per process). */
export const LANE_COST: Record<CloneEngineId, { vramMiB: number; ramGB: number }> = {
  voxcpm2: { vramMiB: 7000, ramGB: 9 },
  f5: { vramMiB: 3000, ramGB: 4 }
}

export interface LanePlan {
  requested: number
  used: number
  /** most lanes this PC can hold */
  limit: number
  /** why fewer lanes than asked, if so */
  reason?: 'vram' | 'ram' | 'cpu'
}

/**
 * @param vramMiB total graphics memory (0 = no NVIDIA GPU: runs on the CPU)
 * @param ramGB total system memory
 */
export function planCloneLanes(requested: number, engine: CloneEngineId, vramMiB: number, ramGB: number): LanePlan {
  const want = Math.max(1, Math.min(4, Math.round(requested) || 1))
  const cost = LANE_COST[engine]
  // the desktop and the app keep ~0.5 GB of VRAM; leave 40 % of the RAM for Windows, the app and other work
  const byVram = vramMiB > 0 ? Math.max(1, Math.floor((vramMiB - 512) / cost.vramMiB)) : 1
  const byRam = ramGB > 0 ? Math.max(1, Math.floor((ramGB * 0.6) / cost.ramGB)) : 4
  const limit = Math.min(4, byVram, byRam)
  const used = Math.min(want, limit)
  const reason = used < want ? (vramMiB <= 0 ? 'cpu' : byVram <= byRam ? 'vram' : 'ram') : undefined
  return { requested: want, used, limit, reason }
}
