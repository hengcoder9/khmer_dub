/** "about 12 min left" from how long `done` items took; empty until there is enough to judge (pure, unit tested). */
export function timeLeft(elapsedMs: number, done: number, remaining: number): string {
  if (done < 5 || remaining <= 0 || elapsedMs <= 0) return ''
  const min = Math.round(((elapsedMs / done) * remaining) / 60_000)
  if (min < 1) return 'under a minute left'
  if (min < 60) return `about ${min} min left`
  const h = Math.floor(min / 60)
  return `about ${h} h ${min % 60} min left`
}
