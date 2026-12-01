export const INCIDENT_SOURCES = ["github", "sentry", "aikido"] as const;
export type IncidentSource = (typeof INCIDENT_SOURCES)[number];
export const SOURCE_LABEL: Record<string, string> = { github: "GitHub", sentry: "Sentry", aikido: "Aikido", application: "Riverbanc" };
export interface SourceSyncResult { source: IncidentSource; ok: boolean; code?: string; fetched: number; imported: number }

/** Plain-language status for one source after a pull. Never echoes provider text. */
export function describeSourceResult(r: SourceSyncResult): string {
  const name = SOURCE_LABEL[r.source] ?? r.source;
  if (r.ok) return r.imported > 0 ? `${name}: ${r.imported} new of ${r.fetched} open` : `${name}: no new reports (${r.fetched} open)`;
  switch (r.code) {
    case "NOT_CONFIGURED": return `${name}: not connected yet`;
    case "PROVIDER_AUTH": return `${name}: access was refused — check the connection`;
    default: return `${name}: could not be reached`;
  }
}
