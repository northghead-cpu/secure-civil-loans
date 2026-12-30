export interface LoanCalculationInput {
  principal: number;
  annualRate?: number;
  interestRate?: number;
  interestRatePeriod?: "annual" | "monthly";
  interestCalculationMethod?: "reducing_balance" | "flat";
  termMonths: number;
  takeHomePay?: number | null;
  existingDeductions?: number | null;
}

export interface LoanCalculationResult {
  monthlyRepayment: number;
  totalRepayment: number;
  totalInterest: number;
  remainingIncome: number | null;
  repaymentToIncomePercent: number | null;
}

export const calculateMonthlyPayment = (principal: number, annualRate: number, termMonths: number): number => {
  if (!Number.isFinite(principal) || principal < 0) throw new Error("Principal must be a non-negative number");
  if (!Number.isFinite(annualRate) || annualRate < 0) throw new Error("Annual rate must be a non-negative number");
  if (!Number.isInteger(termMonths) || termMonths <= 0) throw new Error("Term must be a positive whole number of months");
  if (principal === 0) return 0;
  const monthlyRate = annualRate / 100 / 12;
  if (monthlyRate === 0) return principal / termMonths;
  const growth = Math.pow(1 + monthlyRate, termMonths);
  return principal * (monthlyRate * growth) / (growth - 1);
};

export const calculateLoan = (input: LoanCalculationInput): LoanCalculationResult => {
  if (!Number.isFinite(input.principal) || input.principal < 0) throw new Error("Principal must be a non-negative number");
  if (!Number.isInteger(input.termMonths) || input.termMonths <= 0) throw new Error("Term must be a positive whole number of months");
  const rate = input.interestRate ?? input.annualRate ?? 0;
  if (!Number.isFinite(rate) || rate < 0) throw new Error("Interest rate must be a non-negative number");
  const period = input.interestRatePeriod ?? "annual";
  const method = input.interestCalculationMethod ?? "reducing_balance";
  const monthlyRate = period === "monthly" ? rate / 100 : rate / 100 / 12;
  if (period !== "monthly" && period !== "annual") throw new Error("Unsupported interest rate period");
  if (method !== "flat" && method !== "reducing_balance") throw new Error("Unsupported interest calculation method");
  const monthlyRepayment = method === "flat"
    ? (input.principal + input.principal * monthlyRate * input.termMonths) / input.termMonths
    : calculateMonthlyPayment(input.principal, period === "monthly" ? rate * 12 : rate, input.termMonths);
  const totalRepayment = monthlyRepayment * input.termMonths;
  const totalInterest = method === "flat"
    ? input.principal * monthlyRate * input.termMonths
    : Math.max(0, totalRepayment - input.principal);
  const takeHomePay = input.takeHomePay ?? null;
  const existingDeductions = input.existingDeductions ?? null;
  const availableIncome =
    takeHomePay == null ||
    existingDeductions == null ||
    !Number.isFinite(takeHomePay) ||
    !Number.isFinite(existingDeductions) ||
    takeHomePay < 0 ||
    existingDeductions < 0
      ? null
      : Math.max(0, takeHomePay - existingDeductions);
  return {
    monthlyRepayment,
    totalRepayment,
    totalInterest,
    remainingIncome: availableIncome == null ? null : availableIncome - monthlyRepayment,
    repaymentToIncomePercent: availableIncome == null || availableIncome <= 0 ? null : (monthlyRepayment / availableIncome) * 100,
  };
};
