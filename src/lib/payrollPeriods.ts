export type PayrollPeriod = { period: string; label: string };

/**
 * Mirrors public.required_payslip_periods using the Lusaka calendar:
 * on/after the 23rd include the current month; before the 23rd use the
 * three most recently completed months.
 */
export function getRecentPayrollPeriods(now: Date = new Date(), count = 3): PayrollPeriod[] {
  if (!Number.isInteger(count) || count < 1 || count > 24) {
    throw new RangeError("Payroll period count must be an integer between 1 and 24.");
  }

  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Africa/Lusaka",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const year = Number(parts.find((part) => part.type === "year")?.value);
  const month = Number(parts.find((part) => part.type === "month")?.value);
  const day = Number(parts.find((part) => part.type === "day")?.value);
  const firstMonthOffset = day >= 23 ? 0 : 1;

  return Array.from({ length: count }, (_, index) => {
    const date = new Date(Date.UTC(year, month - 1 - firstMonthOffset - index, 1));
    return {
      period: date.toISOString().slice(0, 10),
      label: date.toLocaleDateString("en-ZM", {
        month: "long",
        year: "numeric",
        timeZone: "UTC",
      }),
    };
  });
}
