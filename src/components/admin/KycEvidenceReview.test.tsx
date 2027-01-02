import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import KycEvidenceReview from "./KycEvidenceReview";

const mocks = vi.hoisted(() => ({ rpc: vi.fn() }));
vi.mock("@/integrations/supabase/untyped", () => ({
  untypedDb: { rpc: mocks.rpc },
}));

describe("KycEvidenceReview", () => {
  beforeEach(() => mocks.rpc.mockReset());

  it("records an accepted source review and refreshes the final checks", async () => {
    const onUpdated = vi.fn();
    mocks.rpc
      .mockResolvedValueOnce({ data: { state: "not_reviewed" }, error: null })
      .mockResolvedValueOnce({ data: "review-id", error: null })
      .mockResolvedValueOnce({
        data: {
          state: "reviewed",
          review: {
            decision: "accepted",
            review_notes: "The source identity fields match the submitted profile.",
            reviewed_at: "2027-01-02T10:00:00Z",
          },
        },
        error: null,
      });

    render(
      <KycEvidenceReview
        documentId="00000000-0000-4000-8000-000000000001"
        documentType="NRC_FRONT"
        extractionStatus="review_required"
        canRecordReview
        onUpdated={onUpdated}
      />,
    );

    await screen.findByText(/No staff review has been recorded/);
    fireEvent.change(screen.getByLabelText("Evidence decision"), { target: { value: "accepted" } });
    fireEvent.change(screen.getByLabelText(/Review notes/), { target: { value: "The source identity fields match the submitted profile." } });
    fireEvent.click(screen.getByRole("button", { name: "Save document review" }));

    await screen.findByText("Accepted after original evidence review");
    expect(mocks.rpc).toHaveBeenNthCalledWith(2, "record_marketplace_kyc_document_review", {
      p_document_id: "00000000-0000-4000-8000-000000000001",
      p_decision: "accepted",
      p_review_notes: "The source identity fields match the submitted profile.",
    });
    expect(onUpdated).toHaveBeenCalledTimes(1);
  });

  it("does not show a review form until the current extraction and scan are available", async () => {
    mocks.rpc.mockResolvedValueOnce({ data: { state: "processing_required" }, error: null });
    render(
      <KycEvidenceReview
        documentId="00000000-0000-4000-8000-000000000002"
        documentType="BANK_STATEMENT"
        extractionStatus="scan_error"
        canRecordReview
      />,
    );
    await screen.findByText(/current extraction and clean malware scan must be available/);
    expect(screen.queryByRole("button", { name: "Save document review" })).toBeNull();
  });

  it("fails closed when review status cannot be loaded", async () => {
    mocks.rpc.mockResolvedValueOnce({ data: null, error: new Error("denied") });
    render(
      <KycEvidenceReview
        documentId="00000000-0000-4000-8000-000000000003"
        documentType="NRC_BACK"
        extractionStatus="extracted"
        canRecordReview
      />,
    );
    await screen.findByRole("alert");
    expect(screen.queryByRole("button", { name: "Save document review" })).toBeNull();
  });
});
