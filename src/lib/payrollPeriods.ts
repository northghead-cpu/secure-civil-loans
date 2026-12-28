export type PayrollPeriod = { period: string; label: string };

/**
 * Returns the current Lusaka calendar month and the preceding months.
 * Using Africa/Lusaka avoids UTC month-boundary errors for Zambian admins.
 */
export function getRecentPayrollPeriods(now: Date = new Date(), count = 3): PayrollPeriod[] {
  if (!Number.isInteger(count) || count < 1 || count > 24) {
    throw new RangeError("Payroll period count must be an integer between 1 and 24.");
  }

  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Africa/Lusaka",
    year: "numeric",
    month: "2-digit",
  }).formatToParts(now);
  const year = Number(parts.find((part) => part.type === "year")?.value);
  const month = Number(parts.find((part) => part.type === "month")?.value);

  return Array.from({ length: count }, (_, offset) => {
    const date = new Date(Date.UTC(year, month - 1 - offset, 1));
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
