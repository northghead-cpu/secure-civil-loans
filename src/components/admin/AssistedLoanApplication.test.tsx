import { beforeEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import AssistedLoanApplication from "./AssistedLoanApplication";
const mocks = vi.hoisted(() => ({ edit: true, view: true, read: vi.fn(), rpc: vi.fn() }));
vi.mock("@/hooks/useRBAC", () => ({ useRBAC: () => ({ permissions: { canEditLoanApplications: mocks.edit, canViewLoanApplications: mocks.view } }) }));
vi.mock("@/lib/readAllRows", () => ({ readAllRows: mocks.read }));
vi.mock("@/integrations/supabase/untyped", () => ({ untypedDb: { rpc: mocks.rpc } }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
beforeEach(() => {
  vi.clearAllMocks(); mocks.read.mockReset(); mocks.rpc.mockReset(); mocks.edit = true; mocks.view = true;
  mocks.read.mockResolvedValueOnce([{ user_id: "borrower", full_name: "Synthetic Borrower", kyc_status: "VERIFIED", account_status: "active", net_salary: 3000 }]);
  mocks.read.mockResolvedValueOnce([{ id: "product", bank_name: "Synthetic Lender", active: true, interest_rate: 0, min_amount: 1000, max_amount: 20000, max_term_months: 24 }]);
  mocks.rpc.mockResolvedValue({ data: "handoff-id", error: null });
});
async function fill(method = "phone") {
  await screen.findByRole("option", { name: /Synthetic Borrower/ });
  fireEvent.change(screen.getByLabelText("Verified borrower"), { target: { value: "borrower" } });
  fireEvent.change(screen.getByLabelText("Lender product (optional)"), { target: { value: "product" } });
  fireEvent.change(screen.getByLabelText("Requested amount (ZMW)"), { target: { value: "12000" } });
  fireEvent.change(screen.getByLabelText("Repayment term (months)"), { target: { value: "12" } });
  fireEvent.change(screen.getByLabelText("Consent method"), { target: { value: method } });
  fireEvent.change(screen.getByLabelText("Consent date and time (local)"), { target: { value: "2026-01-01T10:00" } });
  fireEvent.change(screen.getByLabelText("Consent record"), { target: { value: "Identity checked; borrower agreed to this lender, amount, term and information sharing." } });
}
it("records phone consent only after explicit staff confirmation without impersonating a signature", async () => {
  const saved = vi.fn(); render(<AssistedLoanApplication onSaved={saved} />); await fill();
  expect(mocks.rpc).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Confirm and create lender application" })).toBeDisabled();
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.click(screen.getByRole("button", { name: "Confirm and create lender application" }));
  await waitFor(() => expect(saved).toHaveBeenCalledWith("handoff-id", "handoff"));
  expect(mocks.rpc).toHaveBeenCalledWith("create_assisted_application_handoff", expect.objectContaining({ _user_id: "borrower", _lender_product_id: "product", _requested_amount: 12000, _term_months: 12, _consent_method: "phone", _confirmed: true }));
  expect(mocks.rpc.mock.calls[0][1]).not.toHaveProperty("_signature_name");
});
it("supports verbal consent", async () => {
  render(<AssistedLoanApplication onSaved={vi.fn()} />); await fill("verbal");
  fireEvent.click(screen.getByRole("checkbox")); fireEvent.click(screen.getByRole("button", { name: "Confirm and create lender application" }));
  await waitFor(() => expect(mocks.rpc).toHaveBeenCalledWith("create_assisted_application_handoff", expect.objectContaining({ _consent_method: "verbal" })));
});
it("clears confirmation when lender details change", async () => {
  render(<AssistedLoanApplication onSaved={vi.fn()} />); await fill(); fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.change(screen.getByLabelText("Requested amount (ZMW)"), { target: { value: "11000" } });
  expect(screen.getByRole("checkbox")).not.toBeChecked();
  expect(screen.getByRole("button", { name: "Confirm and create lender application" })).toBeDisabled();
});
it("does not offer manual creation to staff without application-edit permission", () => {
  mocks.edit = false; render(<AssistedLoanApplication onSaved={vi.fn()} />);
  expect(screen.queryByLabelText("Verified borrower")).not.toBeInTheDocument(); expect(mocks.read).not.toHaveBeenCalled();
});
it("keeps a stable request reference on a failed save and retries without duplicates", async () => {
  mocks.rpc.mockResolvedValueOnce({ error: { message: "Temporary failure" } });
  const saved = vi.fn(); render(<AssistedLoanApplication onSaved={saved} />); await fill(); fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.click(screen.getByRole("button", { name: "Confirm and create lender application" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Confirm and create lender application" })).toBeEnabled());
  expect(saved).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Confirm and create lender application" }));
  await waitFor(() => expect(saved).toHaveBeenCalled());
  expect(mocks.rpc.mock.calls[0][1]._request_id).toBe(mocks.rpc.mock.calls[1][1]._request_id);
});

it("saves a lender-free draft without recording lender consent", async () => {
  const saved = vi.fn();
  render(<AssistedLoanApplication onSaved={saved} />);
  await screen.findByRole("option", { name: /Synthetic Borrower/ });
  fireEvent.change(screen.getByLabelText("Verified borrower"), {
    target: { value: "borrower" },
  });
  expect(screen.getByLabelText("Verified borrower")).toHaveValue("borrower");
  fireEvent.change(screen.getByLabelText("Requested amount (ZMW)"), {
    target: { value: "12000" },
  });
  fireEvent.change(screen.getByLabelText("Repayment term (months)"), {
    target: { value: "12" },
  });

  expect(screen.queryByLabelText("Consent record")).not.toBeInTheDocument();
  const saveDraft = screen.getByRole("button", { name: "Save application without lender" });
  await waitFor(() => expect(saveDraft).toBeEnabled());
  fireEvent.click(saveDraft);

  await waitFor(() => expect(saved).toHaveBeenCalledWith("handoff-id", "draft"));
  expect(mocks.rpc).toHaveBeenCalledWith(
    "create_assisted_application_draft",
    expect.objectContaining({
      _user_id: "borrower",
      _requested_amount: 12000,
      _term_months: 12,
    }),
  );
  expect(mocks.rpc).not.toHaveBeenCalledWith(
    "create_assisted_application_handoff",
    expect.anything(),
  );
});
