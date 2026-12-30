import { calculateLoan } from "@/services/loanCalculationService";
export type AssistedBorrower = { user_id: string; full_name: string | null; nrc_number: string | null; kyc_status: string | null; account_status: string; net_salary: number | null };
export type AssistedProduct = { id: string; bank_name: string | null; active: boolean | null; interest_rate: number | null; interest_rate_period?: "annual" | "monthly" | null; interest_calculation_method?: "reducing_balance" | "flat" | null; min_term_months?: number | null; rate_status?: "unverified" | "indicative" | "partner_confirmed" | null; min_amount: number | null; max_amount: number | null; max_term_months: number | null };
export function assistedLoanError(borrower: AssistedBorrower | undefined, product: AssistedProduct | undefined, amount: number, term: number): string | null {
  if (!borrower || borrower.account_status !== "active" || !["COMPLETED", "VERIFIED"].includes(borrower.kyc_status ?? "")) return "Select a borrower with completed KYC clearance.";
  if (!product?.active || product.interest_rate == null || product.interest_rate < 0 || product.min_amount == null || product.max_amount == null || product.max_term_months == null) return "Select an available lender product with complete terms.";
  if (!Number.isFinite(amount) || amount <= 0 || amount < product.min_amount || amount > product.max_amount) return "The amount must be within the selected lender's limits.";
  if (!Number.isInteger(term) || term < (product.min_term_months ?? 1) || term > product.max_term_months) return "The repayment term must be within the selected lender's limits.";
  if (borrower.net_salary == null || !Number.isFinite(borrower.net_salary) || borrower.net_salary <= 0) return "A verified net salary is required.";
  if (calculateLoan({ principal: amount, interestRate: product.interest_rate, interestRatePeriod: product.interest_rate_period ?? "annual", interestCalculationMethod: product.interest_calculation_method ?? "reducing_balance", termMonths: term }).monthlyRepayment > borrower.net_salary / 3) return "The estimated repayment exceeds one-third of net salary.";
  return null;
}

export function assistedLoanDraftError(borrower: AssistedBorrower | undefined, amount: number, term: number): string | null {
  if (!borrower || borrower.account_status !== "active" || !["COMPLETED", "VERIFIED"].includes(borrower.kyc_status ?? "")) return "Select a borrower with completed KYC clearance.";
  if (!Number.isFinite(amount) || amount <= 0) return "Enter a valid requested amount.";
  if (!Number.isInteger(term) || term < 1 || term > 120) return "Enter a repayment term between 1 and 120 months.";
  return null;
}
