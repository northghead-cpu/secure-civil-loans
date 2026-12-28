import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import StrictKYCPage from "./StrictKYCPage";
const mocks = vi.hoisted(() => ({
  rpc: vi.fn(),
  refresh: vi.fn(),
  parse: vi.fn(),
  invoke: vi.fn(),
  error: vi.fn(),
  user: { id: "borrower" },
}));
vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({
    user: mocks.user,
    profile: { kyc_status: "PENDING" },
    loading: false,
    profileLoading: false,
    refreshProfile: mocks.refresh,
  }),
}));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: { rpc: mocks.rpc, functions: { invoke: mocks.invoke } },
}));
vi.mock("@/integrations/supabase/untyped", () => ({
  untypedDb: { rpc: mocks.rpc },
}));
vi.mock("@/components/Navbar", () => ({ default: () => null }));
vi.mock("@/components/Footer", () => ({ default: () => null }));
vi.mock("sonner", () => ({ toast: { error: mocks.error, success: vi.fn() } }));
vi.mock("@/services/payrollParsingService", () => ({
  parsePayslip: mocks.parse,
}));
vi.mock("@/services/idDocumentParsingService", () => ({
  parseNRCText: (text: string) => ({ success: true, full_name: "Test Borrower", document_number: "123456/78/1", raw_text: text }),
  parseNRC: async () => ({
    success: true,
    full_name: "Test Borrower",
    document_number: "123456/78/1",
  }),
  parseGovernmentID: async () => ({ success: true, document_number: "TEST" }),
}));
describe("KYC recovery and replacement", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.rpc.mockResolvedValue({ data: "2026-10-22", error: null });
    mocks.refresh.mockResolvedValue(null);
    mocks.invoke.mockResolvedValue({ data: { text: "NRC TEXT" }, error: null });
    mocks.parse.mockResolvedValue({
      success: true,
      pay_period: "September 2026",
      confidence: 90,
    });
  });
  it("offers a real retry after the application date lookup fails", async () => {
    mocks.rpc.mockResolvedValueOnce({
      data: null,
      error: { message: "offline" },
    });
    render(
      <MemoryRouter>
        <StrictKYCPage />
      </MemoryRouter>,
    );
    await screen.findByText("Verification could not load");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByRole("heading", { name: "Identity" });
    expect(mocks.rpc).toHaveBeenCalledTimes(2);
  });
  it("accepts replacing a payslip with a different file for the same month", async () => {
    const view = render(
      <MemoryRouter>
        <StrictKYCPage />
      </MemoryRouter>,
    );
    await screen.findByRole("heading", { name: "Identity" });
    fireEvent.change(screen.getByLabelText(/Employee number/), { target: { value: "EMP-2048" } });
    const file = new File(["fixture"], "identity.png", {
      type: "image/png",
    });
    let inputs = view.container.querySelectorAll("input[type=file]");
    fireEvent.change(inputs[0], { target: { files: [file] } });
    await screen.findByText("identity.png");
    fireEvent.change(inputs[1], {
      target: {
        files: [
          new File(["fixture"], "government.png", { type: "image/png" }),
        ],
      },
    });
    await screen.findByText("government.png");
    fireEvent.click(screen.getByRole("button", { name: /Continue/ }));
    await screen.findByRole("heading", { name: "Employment evidence" });
    inputs = view.container.querySelectorAll("input[type=file]");
    fireEvent.change(inputs[0], {
      target: {
        files: [
          new File(["fixture"], "first.png", { type: "image/png" }),
        ],
      },
    });
    await waitFor(() =>
      expect(screen.getByText("Accepted by OCR")).toBeInTheDocument(),
    );
    fireEvent.change(inputs[0], {
      target: {
        files: [
          new File(["fixture"], "replacement.png", { type: "image/png" }),
        ],
      },
    });
    await waitFor(() => expect(mocks.parse).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.getByText("Accepted by OCR")).toBeInTheDocument(),
    );
    expect(mocks.error).not.toHaveBeenCalled();
    mocks.invoke.mockResolvedValue({ data: { valid: true, pay_period: "2026-07-01" }, error: null });
    fireEvent.change(inputs[0], {
      target: { files: [new File(["%PDF-1.7"], "replacement.pdf", { type: "application/pdf" })] },
    });
    await screen.findByText("PDF identity and month verified; salary fields pending review");
    expect(mocks.parse).toHaveBeenCalledTimes(2);
    expect(mocks.invoke).toHaveBeenCalledWith(
      "upload-kyc-document?kind=payslip&validate_only=1",
      expect.objectContaining({ body: expect.any(FormData) }),
    );
    const pdfRequest = mocks.invoke.mock.calls.at(-1)?.[1];
    expect(pdfRequest.body.get("employeeNumber")).toBe("EMP-2048");
    expect(pdfRequest.body.get("payPeriod")).toBe("2026-07-01");
    expect(mocks.error).not.toHaveBeenCalled();
  });
  it("collects employee number before a protected NRC PDF is parsed", async () => {
    const view = render(<MemoryRouter><StrictKYCPage /></MemoryRouter>);
    await screen.findByRole("heading", { name: "Identity" });
    const employeeNumber = screen.getByLabelText(/Employee number/);
    fireEvent.change(employeeNumber, { target: { value: "EMP-2048" } });
    const inputs = view.container.querySelectorAll("input[type=file]");
    fireEvent.change(inputs[0], {
      target: { files: [new File(["%PDF-1.7"], "nrc-front.pdf", { type: "application/pdf" })] },
    });
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledTimes(1));
    const request = mocks.invoke.mock.calls[0][1];
    expect(request.body).toBeInstanceOf(FormData);
    expect(request.body.get("employeeNumber")).toBe("EMP-2048");
    expect(request.body.get("file")).toBeInstanceOf(File);
    expect(screen.getByText("nrc-front.pdf")).toBeInTheDocument();
  });

  it("accepts the current-month payslip after the 23rd payday", async () => {
    mocks.rpc.mockResolvedValue({ data: "2026-12-28", error: null });
    mocks.parse.mockResolvedValue({
      success: true,
      pay_period: "December 2026",
      confidence: 95,
    });
    const view = render(<MemoryRouter><StrictKYCPage /></MemoryRouter>);
    await screen.findByRole("heading", { name: "Identity" });
    const nrcInputs = view.container.querySelectorAll("input[type=file]");
    fireEvent.change(nrcInputs[0], { target: { files: [new File(["nrc"], "front.png", { type: "image/png" })] } });
    fireEvent.change(nrcInputs[1], { target: { files: [new File(["nrc"], "back.png", { type: "image/png" })] } });
    await waitFor(() => expect(screen.getByRole("button", { name: /Continue/ })).not.toBeDisabled());
    fireEvent.click(screen.getByRole("button", { name: /Continue/ }));
    await screen.findByRole("heading", { name: "Employment evidence" });
    const payslipInput = view.container.querySelectorAll("input[type=file]")[0];
    fireEvent.change(payslipInput, { target: { files: [new File(["payslip"], "december.png", { type: "image/png" })] } });
    await screen.findByText("Accepted by OCR");
    expect(mocks.error).not.toHaveBeenCalled();
  });
});
