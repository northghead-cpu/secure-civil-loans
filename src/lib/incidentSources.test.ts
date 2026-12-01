import { describe, expect, it } from "vitest";
import { describeSourceResult } from "./incidentSources";

describe("incident source pull results", () => {
  it("reports only newly imported reports as new", () => {
    expect(describeSourceResult({ source: "github", ok: true, fetched: 5, imported: 2 })).toBe("GitHub: 2 new of 5 open");
  });
  it("says no new reports when everything was already imported", () => {
    expect(describeSourceResult({ source: "sentry", ok: true, fetched: 3, imported: 0 })).toBe("Sentry: no new reports (3 open)");
  });
  it("flags an unconfigured source instead of claiming success", () => {
    expect(describeSourceResult({ source: "aikido", ok: false, code: "NOT_CONFIGURED", fetched: 0, imported: 0 })).toBe("Aikido: not connected yet");
  });
  it("distinguishes refused access from an unreachable provider", () => {
    expect(describeSourceResult({ source: "sentry", ok: false, code: "PROVIDER_AUTH", fetched: 0, imported: 0 })).toMatch(/refused/);
    expect(describeSourceResult({ source: "sentry", ok: false, code: "PROVIDER_ERROR", fetched: 0, imported: 0 })).toMatch(/could not be reached/);
  });
});
