/** Pure mappers from provider payloads to Riverbanc incidents. No PII is copied: titles only. */
export type Severity = "critical" | "high" | "medium" | "low";
export interface NormalizedIncident {
  source: "github" | "sentry" | "aikido";
  externalId: string;
  eventType: string;
  operation: string;
  severity: Severity;
  summary: string;
  correlationId: string | null;
  url: string | null;
  occurredAt: string | null;
}
const str = (v: unknown) => (typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "");
const https = (v: unknown) => { const s = str(v); return s.startsWith("https://") ? s.slice(0, 500) : null; };
export function toSeverity(v: unknown): Severity {
  switch (str(v).toLowerCase()) {
    case "critical": case "fatal": return "critical";
    case "high": case "error": return "high";
    case "medium": case "moderate": case "warning": case "warn": return "medium";
    default: return "low";
  }
}
export function fromSentryIssue(i: Record<string, unknown>): NormalizedIncident | null {
  const id = str(i.id); if (!id) return null;
  return { source: "sentry", externalId: `issue:${id}`, eventType: "issue.unresolved", operation: "sentry_issue",
    severity: toSeverity(i.level), summary: str(i.title) || "Sentry issue", correlationId: str(i.shortId) || id,
    url: https(i.permalink), occurredAt: str(i.firstSeen) || null };
}
export function fromAikidoIssueGroup(i: Record<string, unknown>): NormalizedIncident | null {
  const id = str(i.id); if (!id) return null;
  return { source: "aikido", externalId: `group:${id}`, eventType: "issue_group.open", operation: `aikido_${str(i.type) || "issue"}`.slice(0, 80),
    severity: toSeverity(i.severity), summary: str(i.title) || "Aikido security issue", correlationId: id,
    url: `https://app.aikido.dev/issues/${encodeURIComponent(id)}/detail`, occurredAt: null };
}
export function fromGithubDependabot(a: Record<string, unknown>): NormalizedIncident | null {
  const n = str(a.number); if (!n) return null;
  const adv = (a.security_advisory ?? {}) as Record<string, unknown>;
  return { source: "github", externalId: `dependabot:${n}`, eventType: "dependabot_alert.open", operation: "github_dependabot_alert",
    severity: toSeverity(adv.severity), summary: str(adv.summary) || "Dependabot alert", correlationId: `dependabot#${n}`,
    url: https(a.html_url), occurredAt: str(a.created_at) || null };
}
export function fromGithubCodeScanning(a: Record<string, unknown>): NormalizedIncident | null {
  const n = str(a.number); if (!n) return null;
  const rule = (a.rule ?? {}) as Record<string, unknown>;
  return { source: "github", externalId: `code_scanning:${n}`, eventType: "code_scanning_alert.open", operation: "github_code_scanning_alert",
    severity: toSeverity(rule.security_severity_level ?? rule.severity), summary: str(rule.description) || "Code scanning alert",
    correlationId: `code-scanning#${n}`, url: https(a.html_url), occurredAt: str(a.created_at) || null };
}
export function fromGithubIssue(i: Record<string, unknown>): NormalizedIncident | null {
  const n = str(i.number); if (!n || i.pull_request) return null;
  const labels = Array.isArray(i.labels) ? i.labels.map((l) => str((l as Record<string, unknown>)?.name ?? l).toLowerCase()) : [];
  const sev = labels.find((l) => ["critical", "high", "medium", "low"].includes(l.replace(/^(severity|sev)[:/ -]?/, "")));
  return { source: "github", externalId: `issue:${n}`, eventType: "issue.open", operation: "github_incident_issue",
    severity: toSeverity(sev?.replace(/^(severity|sev)[:/ -]?/, "") ?? "medium"), summary: str(i.title) || "GitHub incident issue",
    correlationId: `#${n}`, url: https(i.html_url), occurredAt: str(i.created_at) || null };
}
