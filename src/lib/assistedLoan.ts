import { calculateMonthlyPayment } from "@/services/loanCalculationService";
export type AssistedBorrower = { user_id: string; full_name: string | null; nrc_number: string | null; kyc_status: string | null; account_status: string; net_salary: number | null };
export type AssistedProduct = { id: string; bank_name: string | null; active: boolean | null; interest_rate: number | null; min_amount: number | null; max_amount: number | null; max_term_months: number | null };
export function assistedLoanError(borrower: AssistedBorrower | undefined, product: AssistedProduct | undefined, amount: number, term: number): string | null {
  if (!borrower || borrower.account_status !== "active" || !["COMPLETED", "VERIFIED"].includes(borrower.kyc_status ?? "")) return "Select a borrower with completed KYC clearance.";
  if (!product?.active || product.interest_rate == null || product.interest_rate < 0 || product.min_amount == null || product.max_amount == null || product.max_term_months == null) return "Select an available lender product with complete terms.";
  if (!Number.isFinite(amount) || amount <= 0 || amount < product.min_amount || amount > product.max_amount) return "The amount must be within the selected lender's limits.";
  if (!Number.isInteger(term) || term <= 0 || term > product.max_term_months) return "The repayment term must be within the selected lender's limits.";
  if (borrower.net_salary == null || !Number.isFinite(borrower.net_salary) || borrower.net_salary <= 0) return "A verified net salary is required.";
  if (calculateMonthlyPayment(amount, product.interest_rate, term) > borrower.net_salary / 3) return "The estimated repayment exceeds one-third of net salary.";
  return null;
}
