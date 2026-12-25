export function formatDuration(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 1) return "less than 1s";
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
}
