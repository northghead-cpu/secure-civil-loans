import { describe, expect, it } from "vitest";
import { calculateLoan, calculateMonthlyPayment } from "./loanCalculationService";

describe("loan calculation service", () => {
  it("calculates amortizing repayments", () => {
    expect(calculateMonthlyPayment(100000, 12, 12)).toBeCloseTo(8884.88, 2);
  });
  it("calculates monthly flat-rate repayments on original principal", () => {
    const result = calculateLoan({ principal: 100000, interestRate: 2.1, interestRatePeriod: "monthly", interestCalculationMethod: "flat", termMonths: 12 });
    expect(result.monthlyRepayment).toBeCloseTo(10433.3333, 2);
    expect(result.totalInterest).toBeCloseTo(25200, 2);
    expect(result.totalRepayment).toBeCloseTo(125200, 2);
  });
  it("preserves annual reducing-balance defaults for existing products", () => {
    const result = calculateLoan({ principal: 100000, annualRate: 12, termMonths: 12 });
    expect(result.monthlyRepayment).toBeCloseTo(8884.88, 2);
  });
  it("rejects invalid principal and term values for flat-rate products", () => {
    expect(() => calculateLoan({ principal: -1, interestRate: 2.1, interestRatePeriod: "monthly", interestCalculationMethod: "flat", termMonths: 12 })).toThrow();
    expect(() => calculateLoan({ principal: 100000, interestRate: 2.1, interestRatePeriod: "monthly", interestCalculationMethod: "flat", termMonths: 0 })).toThrow();
  });
  it("handles zero interest without changing the principal", () => {
    expect(calculateMonthlyPayment(120000, 0, 12)).toBe(10000);
  });
  it("returns total interest and remaining income from real supplied inputs", () => {
    const result = calculateLoan({ principal: 100000, annualRate: 12, termMonths: 12, takeHomePay: 30000, existingDeductions: 5000 });
    expect(result.totalRepayment).toBeCloseTo(106618.5464, 2);
    expect(result.totalInterest).toBeCloseTo(6618.5464, 2);
    expect(result.remainingIncome).toBeCloseTo(16115.1211, 2);
    expect(result.repaymentToIncomePercent).toBeCloseTo(35.5395, 3);
  });
  it("rejects invalid terms and rates", () => {
    expect(() => calculateMonthlyPayment(100000, -1, 12)).toThrow();
    expect(() => calculateMonthlyPayment(100000, 12, 0)).toThrow();
  });
  it("does not calculate remaining income when existing repayments are unknown", () => {
    const result = calculateLoan({ principal: 5000, interestRate: 5, interestRatePeriod: "annual", interestCalculationMethod: "reducing_balance", termMonths: 6, takeHomePay: 3500, existingDeductions: null });
    expect(result.monthlyRepayment).toBeGreaterThan(0);
    expect(result.remainingIncome).toBeNull();
    expect(result.repaymentToIncomePercent).toBeNull();
  });
  it("calculates remaining income from net pay less known external repayments", () => {
    const result = calculateLoan({ principal: 5000, interestRate: 5, interestRatePeriod: "annual", interestCalculationMethod: "reducing_balance", termMonths: 6, takeHomePay: 3500, existingDeductions: 500 });
    expect(result.remainingIncome).toBeCloseTo(3000 - result.monthlyRepayment, 2);
    expect(result.repaymentToIncomePercent).toBeCloseTo((result.monthlyRepayment / 3000) * 100, 2);
  });
  it("accepts explicitly verified zero external repayments", () => {
    const result = calculateLoan({ principal: 5000, interestRate: 5, interestRatePeriod: "annual", interestCalculationMethod: "reducing_balance", termMonths: 6, takeHomePay: 3500, existingDeductions: 0 });
    expect(result.remainingIncome).toBeCloseTo(3500 - result.monthlyRepayment, 2);
  });
  it("does not infer available income when take-home pay is missing", () => {
    const result = calculateLoan({ principal: 5000, interestRate: 5, interestRatePeriod: "annual", interestCalculationMethod: "reducing_balance", termMonths: 6, takeHomePay: null, existingDeductions: 0 });
    expect(result.remainingIncome).toBeNull();
    expect(result.repaymentToIncomePercent).toBeNull();
  });

});
