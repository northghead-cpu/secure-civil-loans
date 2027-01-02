import { beforeEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import UsersKYC from "./UsersKYC";

const mocks = vi.hoisted(() => ({
  edit: true, upload: true, role: "admin", read: vi.fn(), rpc: vi.fn(), invoke: vi.fn(), single: vi.fn(),
}));
vi.mock("@/hooks/useRBAC", () => ({ useRBAC: () => ({
  hasRole: (role: string) => role === mocks.role,
  permissions: { canEditProfiles: mocks.edit, canUploadDocuments: mocks.upload },
}) }));
vi.mock("@/lib/readAllRows", () => ({ readAllRows: mocks.read }));
vi.mock("@/integrations/supabase/client", () => ({ supabase: { functions: { invoke: mocks.invoke } } }));
vi.mock("@/integrations/supabase/untyped", () => ({ untypedDb: {
  rpc: mocks.rpc,
  from: () => ({ select: () => ({ eq: () => ({ single: mocks.single }) }) }),
} }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() } }));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.edit = true; mocks.upload = true; mocks.role = "admin";
  mocks.read.mockResolvedValue([{ user_id: "borrower", full_name: "Test Borrower", nrc_number: null, kyc_status: "PENDING", kyc_review_revision: "revision-a" }]);
  mocks.single.mockResolvedValue({ data: { full_name: "Test Borrower", kyc_review_revision: "revision-a" }, error: null });
  mocks.rpc.mockResolvedValue({ error: null });
  mocks.invoke.mockResolvedValue({ data: { user_id: "new-borrower", audit_recorded: true }, error: null });
});

function confirmMissingItems() {
  for (const input of screen.getAllByLabelText("Skip / Not required — reason")) {
    fireEvent.change(input, { target: { value: "Customer will supply this during review" } });
  }
  fireEvent.click(screen.getByRole("checkbox"));
}

it("lets authorized Customer Support update an existing KYC profile through the existing RPC", async () => {
  render(<UsersKYC />);
  await screen.findByRole("option", { name: /Test Borrower/ });
  fireEvent.change(screen.getByLabelText("Customer"), { target: { value: "borrower" } });
  await waitFor(() => expect(screen.getByLabelText("Full legal name")).toHaveValue("Test Borrower"));
  fireEvent.change(screen.getByLabelText("Full legal name"), { target: { value: "Updated Borrower" } });
  expect(mocks.rpc).not.toHaveBeenCalled();
  confirmMissingItems();
  fireEvent.click(screen.getByRole("button", { name: "Create profile and submit for review" }));
  await waitFor(() => expect(mocks.rpc).toHaveBeenCalledWith("submit_assisted_kyc", expect.objectContaining({
    _user_id: "borrower", _expected_revision: "revision-a", _details: expect.objectContaining({ fullName: "Updated Borrower" }),
  })));
  expect(mocks.invoke).not.toHaveBeenCalled();
});

it("uses the existing server function to create a customer only after manual confirmation", async () => {
  render(<UsersKYC />);
  await screen.findByLabelText("Customer email");
  fireEvent.change(screen.getByLabelText("Customer email"), { target: { value: "synthetic@example.com" } });
  fireEvent.change(screen.getByLabelText("Full legal name"), { target: { value: "Synthetic Customer" } });
  expect(mocks.invoke).not.toHaveBeenCalled();
  confirmMissingItems();
  fireEvent.click(screen.getByRole("button", { name: "Create profile and submit for review" }));
  await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("admin-create-customer", { body: { email: "synthetic@example.com", fullName: "Synthetic Customer" } }));
  await waitFor(() => expect(mocks.rpc).toHaveBeenCalledWith("submit_assisted_kyc", expect.objectContaining({ _user_id: "new-borrower" })));
});

it("does not offer profile intake without edit and document-upload permissions", async () => {
  mocks.edit = false;
  render(<UsersKYC />);
  await screen.findByText("Test Borrower");
  expect(screen.queryByLabelText("Customer email")).not.toBeInTheDocument();
});

it("does not offer intake when document-upload permission is absent", async () => {
  mocks.upload = false;
  render(<UsersKYC />);
  await screen.findByText("Test Borrower");
  expect(screen.queryByLabelText("Customer email")).not.toBeInTheDocument();
});

it("exposes completed-profile reassessment only to Super Admin", async () => {
  mocks.role = "super_admin";
  mocks.read.mockResolvedValue([{
    user_id: "legacy-borrower", full_name: "Legacy Borrower",
    nrc_number: "123456/78/9", kyc_status: "COMPLETED",
    kyc_review_revision: "legacy-revision",
  }]);
  mocks.single.mockResolvedValue({
    data: {
      full_name: "Legacy Borrower", nrc_number: "123456/78/9",
      phone: "+260971234567", employer: "Ministry",
      employee_number: "EMP-1", kyc_review_revision: "legacy-revision",
    },
    error: null,
  });
  render(<UsersKYC />);
  await screen.findByRole("option", { name: /Legacy Borrower.*COMPLETED/ });
  fireEvent.change(screen.getByLabelText("Customer"), { target: { value: "legacy-borrower" } });
  await screen.findByText(/Previously approved profile — full reassessment required/);
  expect(screen.getByLabelText(/Reason for reassessment/i)).toBeInTheDocument();
  expect(screen.getByRole("button", { name: /Submit full reassessment for review/i })).toBeDisabled();
});
