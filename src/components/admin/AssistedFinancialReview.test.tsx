import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import AssistedFinancialReview from "./AssistedFinancialReview";

const { rpc } = vi.hoisted(() => ({ rpc: vi.fn() }));
vi.mock("@/integrations/supabase/untyped", () => ({
  untypedDb: { rpc },
}));

beforeEach(() => {
  rpc.mockReset();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("AssistedFinancialReview", () => {
  it("keeps automatic figures unknown while analysis is waiting for document security evidence", async () => {
    rpc.mockImplementation((name: string) => Promise.resolve({
      data: name === "get_financial_analysis_preview"
        ? { state: "pending", current: false, retryPending: true, assessment: null }
        : { state: "not_reviewed" },
      error: null,
    }));
    render(<AssistedFinancialReview userId="borrower" onFinancialsChange={vi.fn()} />);
    expect(await screen.findByText(/awaiting document-security evidence/i)).toBeInTheDocument();
    expect(screen.getByText(/Blank bank figures remain unknown/i)).toBeInTheDocument();
  });

  it("does not feed preliminary document figures into affordability calculations", async () => {
    const onFinancialsChange = vi.fn();
    rpc.mockImplementation((name: string) => Promise.resolve({
      data: name === "get_financial_analysis_preview"
        ? { state: "done", current: true, assessment: {
            gross: 8000, net: 6000, payrollDebt: 1000,
            externalDebtLowerBound: 500, documentReviewPending: true,
          }}
        : { state: "not_reviewed" },
      error: null,
    }));
    render(<AssistedFinancialReview userId="borrower" onFinancialsChange={onFinancialsChange} />);
    await screen.findByText(/current but preliminary/i);
    await waitFor(() => expect(onFinancialsChange).toHaveBeenLastCalledWith({
      netSalary: null,
      deductions: null,
    }));
  });

  it("saves reconciled staff figures and feeds net pay plus external repayments to the calculator", async () => {
    const onFinancialsChange = vi.fn();
    let saved = false;
    rpc.mockImplementation((name: string) => {
      if (name === "save_assisted_financial_review") {
        saved = true;
        return Promise.resolve({ data: "review-id", error: null });
      }
      if (name === "get_assisted_financial_review") {
        return Promise.resolve({
          data: saved
            ? { state: "reviewed", review: {
                id: "review-id",
                grossSalary: 10000,
                netSalary: 7000,
                payrollDeductions: 3000,
                externalMonthlyRepayments: 500,
                estimatedMonthlyExpenses: null,
                sourceScanStatus: "clean",
                reviewNotes: null,
                reviewedAt: "2026-12-30T10:00:00Z",
              }}
            : { state: "not_reviewed" },
          error: null,
        });
      }
      return Promise.resolve({
        data: { state: "pending", current: false, retryPending: true },
        error: null,
      });
    });

    render(<AssistedFinancialReview userId="borrower" onFinancialsChange={onFinancialsChange} />);
    fireEvent.change(await screen.findByLabelText("Gross monthly salary (K)"), { target: { value: "10000" } });
    fireEvent.change(screen.getByLabelText("Net take-home pay (K)"), { target: { value: "7000" } });
    fireEvent.change(screen.getByLabelText("Total payslip deductions (K)"), { target: { value: "3000" } });
    fireEvent.change(screen.getByLabelText("External monthly loan repayments (K)"), { target: { value: "500" } });
    fireEvent.click(screen.getByRole("button", { name: "Save financial review" }));

    await waitFor(() => expect(rpc).toHaveBeenCalledWith("save_assisted_financial_review", expect.objectContaining({
      _user_id: "borrower",
      _gross_salary: 10000,
      _net_salary: 7000,
      _payroll_deductions: 3000,
      _external_monthly_repayments: 500,
    })));
    await waitFor(() => expect(onFinancialsChange).toHaveBeenLastCalledWith({
      netSalary: 7000,
      deductions: 500,
    }));
    expect(await screen.findByText(/Manually verified/i)).toBeInTheDocument();
    expect(screen.getByText(/Source scan clean/i)).toBeInTheDocument();
  });

  it("does not submit when payslip totals do not reconcile", async () => {
    rpc.mockImplementation((name: string) => Promise.resolve({
      data: name === "get_financial_analysis_preview"
        ? { state: "pending", current: false, retryPending: false }
        : { state: "not_reviewed" },
      error: null,
    }));
    render(<AssistedFinancialReview userId="borrower" onFinancialsChange={vi.fn()} />);
    fireEvent.change(await screen.findByLabelText("Gross monthly salary (K)"), { target: { value: "10000" } });
    fireEvent.change(screen.getByLabelText("Net take-home pay (K)"), { target: { value: "7000" } });
    fireEvent.change(screen.getByLabelText("Total payslip deductions (K)"), { target: { value: "2000" } });
    fireEvent.click(screen.getByRole("button", { name: "Save financial review" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/must equal net salary/i);
    expect(rpc).not.toHaveBeenCalledWith("save_assisted_financial_review", expect.anything());
  });
});
