import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { PayslipForensics } from "./PayslipForensics";

const mocks = vi.hoisted(() => ({ rpc: vi.fn(), invoke: vi.fn() }));
vi.mock("@/integrations/supabase/untyped", () => ({ untypedDb: { rpc: mocks.rpc } }));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: { functions: { invoke: mocks.invoke } },
}));

describe("PayslipForensics", () => {
  beforeEach(() => { mocks.rpc.mockReset(); mocks.invoke.mockReset(); });

  it("records a source-specific issuer confirmation", async () => {
    const onUpdated = vi.fn();
    mocks.rpc
      .mockResolvedValueOnce({ data: { status: "review_required", checked_at: "2027-01-02T09:00:00Z", result: { findings: [{ code: "FONT_ANOMALY", detail: "Font table requires review." }] }, issuer_review: null }, error: null })
      .mockResolvedValueOnce({ data: "issuer-review-id", error: null })
      .mockResolvedValueOnce({ data: { status: "review_required", checked_at: "2027-01-02T09:00:00Z", result: { findings: [] }, issuer_review: { decision: "issuer_confirmed", verification_method: "employer_payroll_office", issuer_name: "Ministry Payroll Office", review_notes: "The payroll office confirmed this pay period and net salary.", reviewed_at: "2027-01-02T10:00:00Z" } }, error: null });

    render(
      <PayslipForensics
        documentId="00000000-0000-4000-8000-000000000011"
        userId="00000000-0000-4000-8000-000000000099"
        canRecordIssuerReview
        onUpdated={onUpdated}
      />,
    );

    await screen.findByText(/Manual review required/);
    fireEvent.change(screen.getByLabelText("Issuer decision"), { target: { value: "issuer_confirmed" } });
    fireEvent.change(screen.getByLabelText("Payroll issuer"), { target: { value: "Ministry Payroll Office" } });
    fireEvent.change(screen.getByLabelText(/Verification notes/), { target: { value: "The payroll office confirmed this pay period and net salary." } });
    fireEvent.click(screen.getByRole("button", { name: "Save issuer verification" }));

    await screen.findByText("Issuer decision: issuer confirmed");
    expect(mocks.rpc).toHaveBeenNthCalledWith(2, "record_payslip_forensics_review", {
      p_document_id: "00000000-0000-4000-8000-000000000011",
      p_decision: "issuer_confirmed",
      p_verification_method: "employer_payroll_office",
      p_issuer_name: "Ministry Payroll Office",
      p_review_notes: "The payroll office confirmed this pay period and net salary.",
    });
    expect(onUpdated).toHaveBeenCalledTimes(1);
  });

  it("queues a check and wakes the bounded worker", async () => {
    mocks.rpc
      .mockResolvedValueOnce({ data: { status: "not_checked" }, error: null })
      .mockResolvedValueOnce({ data: "job-id", error: null })
      .mockResolvedValueOnce({ data: { status: "pending" }, error: null });
    mocks.invoke.mockResolvedValueOnce({ data: { accepted: true }, error: null });

    render(
      <PayslipForensics
        documentId="00000000-0000-4000-8000-000000000012"
        userId="00000000-0000-4000-8000-000000000099"
        canRecordIssuerReview
      />,
    );

    await screen.findByText(/No manipulation check has been run/);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Run manipulation check" }));
    });
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith(
      "marketplace-kyc-processing-trigger",
      { body: { user_id: "00000000-0000-4000-8000-000000000099" } },
    ));
  });
});
