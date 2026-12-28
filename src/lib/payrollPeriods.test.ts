import { describe, expect, it } from "vitest";
import { getRecentPayrollPeriods } from "./payrollPeriods";

describe("getRecentPayrollPeriods", () => {
  it("includes the current month and two preceding months", () => {
    expect(getRecentPayrollPeriods(new Date("2026-12-28T16:00:00.000Z"))).toEqual([
      { period: "2026-12-01", label: "December 2026" },
      { period: "2026-11-01", label: "November 2026" },
      { period: "2026-10-01", label: "October 2026" },
    ]);
  });

  it("uses the three most recently completed months before the 23rd", () => {
    expect(getRecentPayrollPeriods(new Date("2026-12-20T10:00:00.000Z"))).toEqual([
      { period: "2026-11-01", label: "November 2026" },
      { period: "2026-10-01", label: "October 2026" },
      { period: "2026-09-01", label: "September 2026" },
    ]);
  });

  it("handles year transitions", () => {
    expect(getRecentPayrollPeriods(new Date("2027-01-28T10:00:00.000Z"))).toEqual([
      { period: "2027-01-01", label: "January 2027" },
      { period: "2026-12-01", label: "December 2026" },
      { period: "2026-11-01", label: "November 2026" },
    ]);
  });

  it("uses the Lusaka calendar date near a UTC month boundary", () => {
    // 22:30 UTC on 31 December is already 00:30 on 1 January in Lusaka.
    expect(getRecentPayrollPeriods(new Date("2026-12-31T22:30:00.000Z"))[0]).toEqual({
      period: "2026-12-01",
      label: "December 2026",
    });
  });

  it("rejects invalid period counts", () => {
    expect(() => getRecentPayrollPeriods(new Date("2026-12-28T16:00:00.000Z"), 0)).toThrow(RangeError);
  });
});
