import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { openPrivateStorageDocument } from "./privateStorageDocuments";

const mocks = vi.hoisted(() => ({
  download: vi.fn(),
  from: vi.fn(),
  getSession: vi.fn(),
}));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: { getSession: mocks.getSession },
    storage: { from: mocks.from },
  },
}));
vi.mock("@/integrations/supabase/config", () => ({
  getSupabaseConfig: () => ({
    url: "https://zdpeaxkormwjrgllwalq.supabase.co",
    publishableKey: "test-publishable-key",
  }),
}));

const OWNER = "f3090000-0000-4000-8000-000000000001";
const DOCUMENT = "f3090000-0000-4000-8000-000000000002";
let popup: {
  opener: unknown;
  document: { body: { textContent: string } };
  location: { href: string };
  close: ReturnType<typeof vi.fn>;
  closed: boolean;
};

beforeEach(() => {
  vi.useFakeTimers();
  mocks.download.mockReset();
  mocks.from.mockReset().mockReturnValue({ download: mocks.download });
  mocks.getSession.mockReset().mockResolvedValue({
    data: { session: null }, error: null
  });
  mocks.download.mockResolvedValue({
    data: new Blob(["synthetic"], { type: "application/pdf" }), error: null
  });
  popup = {
    opener: {},
    document: { body: { textContent: "" } },
    location: { href: "" },
    close: vi.fn(),
    closed: false,
  };
  vi.spyOn(window, "open").mockReturnValue(popup as unknown as Window);
  Object.defineProperty(URL, "createObjectURL", {
    configurable: true, value: vi.fn().mockReturnValue("blob:local-only")
  });
  Object.defineProperty(URL, "revokeObjectURL", {
    configurable: true, value: vi.fn()
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("retains session-bound Storage access for unregistered legacy objects", async () => {
  await openPrivateStorageDocument("kyc-documents", OWNER + "/legacy.pdf");
  expect(mocks.from).toHaveBeenCalledWith("kyc-documents");
  expect(mocks.download).toHaveBeenCalledWith(OWNER + "/legacy.pdf", {}, { cache: "no-store" });
  expect(popup.opener).toBeNull();
  expect(popup.location.href).toBe("blob:local-only");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:local-only");
});

it("routes registered KYC reads through the authenticated provider-aware Edge Function", async () => {
  mocks.getSession.mockResolvedValue({
    data: { session: { access_token: "synthetic-user-access-token" } }, error: null
  });
  const fetchMock = vi.fn(async () => new Response(new TextEncoder().encode("%PDF-synthetic"), {
    status: 200,
    headers: { "content-type": "application/pdf", "content-length": "14" }
  }));
  vi.stubGlobal("fetch", fetchMock);
  await openPrivateStorageDocument("kyc-documents", OWNER + "/payslip-1760000000001.pdf",
    "view", "Payslip", DOCUMENT);
  expect(mocks.from).not.toHaveBeenCalled();
  const [url, options] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
  expect(url).toBe("https://zdpeaxkormwjrgllwalq.supabase.co/functions/v1/marketplace-kyc-document-read");
  expect(new Headers(options.headers).get("authorization")).toBe("Bearer synthetic-user-access-token");
  expect(JSON.parse(String(options.body))).toEqual({ document_id: DOCUMENT });
  expect(popup.location.href).toBe("blob:local-only");
});

it("does not read a document when pop-ups are blocked", async () => {
  vi.mocked(window.open).mockReturnValue(null);
  await expect(openPrivateStorageDocument("kyc-documents", OWNER + "/legacy.pdf")).rejects.toThrow("pop-ups");
  expect(mocks.download).not.toHaveBeenCalled();
});

it("closes the blank window and exposes no URL when storage denies access", async () => {
  mocks.download.mockResolvedValue({ data: null, error: { message: "denied" } });
  await expect(openPrivateStorageDocument("kyc-documents", "other/file.pdf")).rejects.toThrow("unavailable");
  expect(popup.close).toHaveBeenCalled();
  expect(URL.createObjectURL).not.toHaveBeenCalled();
});

it.each(["text/html", "image/svg+xml", "application/javascript"])(
  "refuses active content with MIME %s", async (type) => {
    mocks.download.mockResolvedValue({ data: new Blob(["synthetic"], { type }), error: null });
    await expect(openPrivateStorageDocument("kyc-documents", OWNER + "/active")).rejects.toThrow("unavailable");
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  }
);

it("closes registered-document access when the Edge Function denies the JWT", async () => {
  mocks.getSession.mockResolvedValue({
    data: { session: { access_token: "synthetic-user-access-token" } }, error: null
  });
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "DOCUMENT_NOT_FOUND" }), {
    status: 404, headers: { "content-type": "application/json" }
  })));
  await expect(openPrivateStorageDocument("kyc-documents", OWNER + "/payslip.pdf", "view", "Payslip", DOCUMENT))
    .rejects.toThrow("unavailable");
  expect(popup.close).toHaveBeenCalled();
  expect(URL.createObjectURL).not.toHaveBeenCalled();
});

it("does not create a URL if the viewer was closed during the fetch", async () => {
  popup.closed = true;
  await openPrivateStorageDocument("kyc-documents", OWNER + "/legacy.pdf");
  expect(URL.createObjectURL).not.toHaveBeenCalled();
});

it("downloads receipts without opening a signed remote URL", async () => {
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  await openPrivateStorageDocument("payment-receipts", OWNER + "/receipt.pdf", "download", "receipt.pdf");
  expect(window.open).not.toHaveBeenCalled();
  expect(click).toHaveBeenCalledOnce();
  expect(document.querySelector("a")).toBeNull();
});
