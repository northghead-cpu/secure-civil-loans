import { describe, expect, it } from "vitest";
import { assistedLoanError, type AssistedBorrower, type AssistedProduct } from "./assistedLoan";
const borrower: AssistedBorrower = { user_id: "borrower", full_name: "Test Borrower", nrc_number: "test", account_status: "active", kyc_status: "VERIFIED", net_salary: 3000 };
const product: AssistedProduct = { id: "lender", bank_name: "Test Lender", active: true, interest_rate: 0, min_amount: 1000, max_amount: 20000, max_term_months: 24 };
describe("manual loan safeguards", () => {
  it("requires completed KYC before staff can select a lender", () => expect(assistedLoanError({ ...borrower, kyc_status: "IN_REVIEW" }, product, 12000, 12)).toMatch(/KYC/));
  it("accepts exactly one third of net salary", () => expect(assistedLoanError(borrower, product, 12000, 12)).toBeNull());
  it("rejects repayment above one third of net salary", () => expect(assistedLoanError(borrower, product, 12001, 12)).toMatch(/one-third/));
  it("rejects unavailable lenders", () => expect(assistedLoanError(borrower, { ...product, active: false }, 12000, 12)).toMatch(/available/));
  it("requires an active borrower", () => expect(assistedLoanError({ ...borrower, account_status: "suspended" }, product, 12000, 12)).not.toBeNull());
  it("requires a recorded net salary", () => expect(assistedLoanError({ ...borrower, net_salary: null }, product, 12000, 12)).toMatch(/net salary/));
  it("does not exceed lender amount limits", () => expect(assistedLoanError(borrower, product, 21000, 24)).toMatch(/amount/));
  it("does not exceed lender term limits", () => expect(assistedLoanError(borrower, product, 12000, 25)).toMatch(/term/));
});
