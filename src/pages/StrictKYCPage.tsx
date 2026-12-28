import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { z } from "zod";
import { supabase } from "@/integrations/supabase/client";
import { untypedDb } from "@/integrations/supabase/untyped";
import { useAuth } from "@/hooks/useAuth";
import {
  parsePayslip,
  type PayrollParseResult,
} from "@/services/payrollParsingService";
import { parseNRC, parseNRCText, type IDParseResult } from "@/services/idDocumentParsingService";
import {
  getRequiredPayslipPeriods,
  validatePayslipPeriod,
} from "@/services/payslipPeriodValidationService";
import { buildKycDocumentRecords } from "@/services/kycDocumentRecordService";
import Navbar from "@/components/Navbar";
import Footer from "@/components/Footer";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { Progress } from "@/components/ui/progress";
import {
  Upload,
  FileText,
  FileSignature,
  CheckCircle2,
  ArrowRight,
  ArrowLeft,
  Loader2,
  ShieldCheck,
} from "lucide-react";
import { toast } from "sonner";

interface PayslipSlot {
  file: File | null;
  result: PayrollParseResult | null;
  validating: boolean;
  pdfVerified?: boolean;
}
const emptySlot = (): PayslipSlot => ({
  file: null,
  result: null,
  validating: false,
});
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const ALLOWED_UPLOAD_TYPES = new Set([
  "image/png",
  "image/jpeg",
]);

const StrictKYCPage = () => {
  const navigate = useNavigate();
  const {
    user,
    profile,
    loading: authLoading,
    profileLoading,
    refreshProfile,
  } = useAuth();
  const [currentStep, setCurrentStep] = useState(1);
  const [dateError, setDateError] = useState(false);
  const [dateAttempt, setDateAttempt] = useState(0);
  const [applicationDate, setApplicationDate] = useState<Date | null>(null);
  const [nrcFrontFile, setNrcFrontFile] = useState<File | null>(null);
  const [nrcBackFile, setNrcBackFile] = useState<File | null>(null);
  const [nrcResult, setNrcResult] = useState<IDParseResult | null>(null);
  const [payslips, setPayslips] = useState<PayslipSlot[]>([
    emptySlot(),
    emptySlot(),
    emptySlot(),
  ]);
  const [introductoryLetter, setIntroductoryLetter] = useState<File | null>(
    null,
  );
  const [submitting, setSubmitting] = useState(false);
  const [parsingIdentity, setParsingIdentity] = useState(false);
  const [consentAccepted, setConsentAccepted] = useState(false);
  const [signatureName, setSignatureName] = useState("");
  const [formData, setFormData] = useState({
    fullName: "",
    nrcNumber: "",
    phone: "",
    employer: "",
    employeeNumber: "",
  });

  useEffect(() => {
    if (user) refreshProfile();
  }, [user, refreshProfile]);
  useEffect(() => {
    if (authLoading || profileLoading) return;
    if (!user) {
      navigate("/login", { replace: true });
      return;
    }
    if (
      (profile?.kyc_status === "VERIFIED" ||
        profile?.kyc_status === "COMPLETED") &&
      profile?.consent_accepted
    )
      navigate("/profile", { replace: true });
  }, [user, profile, authLoading, profileLoading, navigate]);
  useEffect(() => {
    if (!user) return;
    let cancelled = false;
    const loadServerDate = async () => {
      setDateError(false);
      const { data, error } = await supabase.rpc(
        "current_application_date" as never,
      );
      if (cancelled) return;
      if (error || !data) {
        setDateError(true);
        return;
      }
      const date = new Date(`${String(data)}T12:00:00.000Z`);
      if (!Number.isNaN(date.getTime())) setApplicationDate(date);
      else setDateError(true);
    };
    void loadServerDate().catch(() => {
      if (!cancelled) setDateError(true);
    });
    return () => {
      cancelled = true;
    };
  }, [user, dateAttempt]);

  const requiredPeriods = useMemo(
    () => (applicationDate ? getRequiredPayslipPeriods(applicationDate) : []),
    [applicationDate],
  );
  const acceptedPeriodKeys = useMemo(
    () =>
      payslips.flatMap((slot) => {
        const period = slot.result?.pay_period;
        if (!period || !slot.result?.success || !applicationDate) return [];
        const validation = validatePayslipPeriod(
          period,
          applicationDate,
          slot.result.confidence,
        );
        return validation.valid && validation.detected
          ? [validation.detected.key]
          : [];
      }),
    [payslips, applicationDate],
  );
  const allPeriodsPresent =
    requiredPeriods.length === 3 &&
    new Set(acceptedPeriodKeys).size === 3 &&
    requiredPeriods.every((p) => acceptedPeriodKeys.includes(p.key));
  const progress = (currentStep / 3) * 100;

  const handleIdentity = async (side: "FRONT" | "BACK", file: File | null) => {
    if (!file) return;
    const setSideFile = side === "FRONT" ? setNrcFrontFile : setNrcBackFile;
    setSideFile(null);
    setNrcResult(null);
    if (file.size > MAX_FILE_BYTES) { toast.error("NRC document exceeds the 5MB limit."); return; }
    if (!(ALLOWED_UPLOAD_TYPES.has(file.type) || file.type === "application/pdf")) { toast.error("Use a PDF, JPG or PNG file."); return; }
    setSideFile(file);
    if (file.type === "application/pdf") {
      try {
        const body = new FormData();
        body.set("file", file);
        body.set("employeeNumber", formData.employeeNumber.trim());
        const kind = side === "FRONT" ? "nrc-front" : "nrc-back";
        const { data, error } = await supabase.functions.invoke("upload-kyc-document?kind=" + kind + "&extract_only=1", { body });
        if (error) throw error;
        const result = parseNRCText(String(data?.text ?? ""));
        if (result.success) {
          setNrcResult(result);
          setFormData((current) => ({
            ...current,
            fullName: current.fullName || result.full_name || "",
            nrcNumber: current.nrcNumber || result.document_number || "",
          }));
          toast.success("PDF opened using the employee number; readable NRC text extracted.");
        } else {
          toast.warning("PDF opened, but no readable NRC text was found. The original is retained for staff review.");
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : "PDF text extraction failed";
        toast.warning("PDF retained for staff review. " + message);
      }
      return;
    }
    setParsingIdentity(true);
    try {
      const result = await parseNRC(file);
      if (!result.success) { toast.warning("NRC image retained. OCR could not read it; staff will review the original."); return; }
      setNrcResult(result);
      setFormData((current) => ({ ...current, fullName: current.fullName || result.full_name || "", nrcNumber: current.nrcNumber || result.document_number || "" }));
      toast.success("NRC received and OCR-checked.");
    } catch { toast.warning("NRC image retained for staff review because OCR failed."); }
    finally { setParsingIdentity(false); }
  };

  const handlePayslip = async (index: number, file: File | null) => {
    setPayslips((current) => current.map((slot, i) => (i === index ? emptySlot() : slot)));
    if (!file) {
      setPayslips((current) =>
        current.map((slot, i) => (i === index ? emptySlot() : slot)),
      );
      return;
    }
    if (file.size > MAX_FILE_BYTES) {
      toast.error("Payslip exceeds the 5MB limit.");
      return;
    }
    if (!ALLOWED_UPLOAD_TYPES.has(file.type) && file.type !== "application/pdf") {
      toast.error("Use a PDF, JPG or PNG payslip.");
      return;
    }
    setPayslips((current) =>
      current.map((slot, i) =>
        i === index ? { file, result: null, validating: true, pdfVerified: false } : slot,
      ),
    );
    try {
      let result: PayrollParseResult;
      let pdfVerified = false;
      if (file.type === "application/pdf") {
        const expected = requiredPeriods[index];
        if (!expected || !formData.employeeNumber.trim()) {
          throw new Error("Enter your employee number before validating a PDF payslip.");
        }
        const body = new FormData();
        body.set("file", file);
        body.set("employeeNumber", formData.employeeNumber.trim());
        body.set("payPeriod", `${expected.year}-${String(expected.month).padStart(2, "0")}-01`);
        const { data, error } = await supabase.functions.invoke(
          "upload-kyc-document?kind=payslip&validate_only=1",
          { body },
        );
        if (error || data?.valid !== true || typeof data?.pay_period !== "string") {
          throw new Error(data?.error ?? "PDF could not be matched to your employee number and required payroll month.");
        }
        const monthName = new Date(Date.UTC(expected.year, expected.month - 1, 1)).toLocaleString("en", { month: "long", timeZone: "UTC" });
        result = {
          gross_salary: null, total_deductions: null, net_salary: null,
          employer: null, employee_number: null, pay_period: `${monthName} ${expected.year}`,
          full_name: null, raw_text: "", confidence: 100, success: true,
          review_flags: [{ code: "PDF_FIELDS_REVIEW", message: "PDF identity and payroll month were verified by the secure server. Salary fields require staff review." }],
        };
        pdfVerified = true;
      } else {
        result = await parsePayslip(file);
      }
      const validation = applicationDate
        ? validatePayslipPeriod(
            result.pay_period,
            applicationDate,
            result.confidence,
          )
        : null;
      if (!result.success || !validation?.valid) {
        setPayslips((current) =>
          current.map((slot, i) => (i === index ? emptySlot() : slot)),
        );
        toast.error(
          `Payslip rejected: ${validation?.reason ?? result.error ?? "OCR validation failed."}`,
        );
        return;
      }
      if (
        payslips.some(
          (slot, slotIndex) =>
            slotIndex !== index &&
            slot.result?.pay_period &&
            validatePayslipPeriod(
              slot.result.pay_period,
              applicationDate!,
              slot.result.confidence,
            ).detected?.key === validation.detected!.key,
        )
      ) {
        setPayslips((current) =>
          current.map((slot, i) => (i === index ? emptySlot() : slot)),
        );
        toast.error(
          `Payslip rejected: ${validation.detected!.key} is already uploaded.`,
        );
        return;
      }
      setPayslips((current) =>
        current.map((slot, i) =>
          i === index ? { file, result, validating: false, pdfVerified } : slot,
        ),
      );
      if (result.employer)
        setFormData((current) => ({
          ...current,
          employer: current.employer || result.employer || "",
        }));
      if (result.employee_number)
        setFormData((current) => ({
          ...current,
          employeeNumber:
            current.employeeNumber || result.employee_number || "",
        }));
      toast.success(`Payslip accepted for ${validation.detected!.key}.`);
    } catch (err) {
      setPayslips((current) =>
        current.map((slot, i) => (i === index ? emptySlot() : slot)),
      );
      toast.error(err instanceof Error ? err.message : "Payslip validation failed. The document was not accepted.");
    }
  };

  const submit = async () => {
    if (!user || !applicationDate) {
      toast.error("Application date is not available.");
      return;
    }
    const schema = z.object({
      fullName: z.string().trim().min(2).max(100),
      nrcNumber: z
        .string()
        .trim()
        .regex(/^\d{6}\/\d{2}\/\d{1}$/),
      phone: z
        .string()
        .trim()
        .regex(/^\+?[0-9\s-]{9,20}$/),
      employer: z.string().trim().min(2).max(150),
      employeeNumber: z.string().trim().min(1).max(50),
      signatureName: z.string().trim().min(2).max(100),
    });
    const parsed = schema.safeParse({ ...formData, signatureName });
    if (!parsed.success) {
      toast.error(
        "Please complete all required identity and employment fields.",
      );
      return;
    }
    if (!nrcFrontFile || !nrcBackFile) {
      toast.error("Both the front and back of your NRC are required.");
      return;
    }
    if (!allPeriodsPresent) {
      toast.error("Upload the three latest available monthly payslips. The current month is accepted from the 23rd.");
      return;
    }
    if (!introductoryLetter) {
      toast.error(
        "Your government-issued employment introductory letter is required.",
      );
      return;
    }
    if (
      introductoryLetter.size > MAX_FILE_BYTES ||
      !(ALLOWED_UPLOAD_TYPES.has(introductoryLetter.type) || introductoryLetter.type === "application/pdf")
    ) {
      toast.error("Unsupported or oversized introductory letter.");
      return;
    }
    if (!consentAccepted) {
      toast.error("Please confirm your verification submission.");
      return;
    }
    if (
      signatureName.trim().toLowerCase() !==
      formData.fullName.trim().toLowerCase()
    ) {
      toast.error("Your signature must match your full name.");
      return;
    }
    const { data: bankStatement, error: bankStatementError } = await untypedDb
      .from("kyc_documents")
      .select("id")
      .eq("user_id", user.id)
      .eq("document_type", "BANK_STATEMENT")
      .eq("validation_status", "PENDING")
      .maybeSingle();
    if (bankStatementError || !bankStatement) {
      toast.error("A Riverbanc admin must upload your bank statement before you can submit verification.");
      return;
    }
    setSubmitting(true);
    try {
      const files = [
        { documentType: "NRC" as const, documentSide: "FRONT" as const, field: "nrc-front", file: nrcFrontFile },
        { documentType: "NRC" as const, documentSide: "BACK" as const, field: "nrc-back", file: nrcBackFile },
        ...payslips.map((slot) => ({
          documentType: "PAYSLIP" as const,
          documentSide: undefined,
          field: "payslip",
          file: slot.file!,
          ocrPeriod: slot.result?.pay_period ?? null,
          ocrConfidence: slot.pdfVerified ? null : (slot.result?.confidence ?? null),
        })),
        {
          documentType: "INTRODUCTORY_LETTER" as const,
          documentSide: undefined,
          field: "introductory-letter",
          file: introductoryLetter,
        },
      ];
      const uploadedDocuments = [];
      for (const document of files) {
        const { data, error } = await supabase.functions.invoke(
          `upload-kyc-document?kind=${encodeURIComponent(document.field)}`,
          document.file.type === "application/pdf"
            ? (() => { const body = new FormData(); body.set("file", document.file); body.set("employeeNumber", formData.employeeNumber.trim()); if ("ocrPeriod" in document && document.ocrPeriod) body.set("payPeriod", document.ocrPeriod); return { body }; })()
            : { body: document.file, headers: { "Content-Type": document.file.type } },
        );
        if (error || typeof data?.path !== "string") {
          const formats = document.field === "introductory-letter"
            ? "a flat PDF up to 100 pages, or a JPG/PNG up to 4 megapixels"
            : "a JPG/PNG up to 4 megapixels";
          throw new Error(`Could not validate ${document.field}. Use ${formats}; files must be under 5 MB.`);
        }
        uploadedDocuments.push({ ...document, storagePath: data.path });
      }
      const documentRecords = buildKycDocumentRecords({
        userId: user.id,
        uploads: uploadedDocuments.map(
          ({ documentType, documentSide, storagePath, ocrPeriod, ocrConfidence }) => ({
            documentType,
            documentSide,
            storagePath,
            ocrPeriod,
            ocrConfidence,
          }),
        ),
      });
      const { error: submissionError } = await untypedDb.rpc(
        "submit_kyc_verification",
        {
          _details: parsed.data,
          _documents: documentRecords,
        },
      );
      if (submissionError) throw submissionError;
      await refreshProfile();
      toast.success("Verification submitted for review.");
      navigate("/profile?verification=submitted", { replace: true });
    } catch (error) {
      const { logger } = await import("@/lib/logger");
      logger.error("Strict KYC submission failed", {
        name: error instanceof Error ? error.name : typeof error,
      });
      toast.error(
        "We could not confirm submission. Your files remain selected; retry or check your dashboard before submitting again.",
      );
    } finally {
      setSubmitting(false);
    }
  };

  if (dateError)
    return (
      <main className="mx-auto max-w-lg p-8 pt-24" role="alert">
        <h1 className="text-xl font-semibold">Verification could not load</h1>
        <p className="my-4">
          We could not establish the application date. Your verification has not
          been submitted.
        </p>
        <Button onClick={() => setDateAttempt((value) => value + 1)}>
          Try again
        </Button>
      </main>
    );
  if (authLoading || profileLoading || !user || !applicationDate)
    return (
      <div className="min-h-screen bg-background flex items-center justify-center">
        <Loader2 className="w-8 h-8 animate-spin text-muted-foreground" />
      </div>
    );
  return (
    <div className="min-h-screen bg-background">
      <Navbar />
      <main className="pt-24 pb-16">
        <div className="container mx-auto px-4 lg:px-8 max-w-4xl">
          <div className="mb-8">
            <Progress value={progress} className="h-2" />
            <p className="mt-3 text-sm text-muted-foreground">
              Step {currentStep} of 3
            </p>
          </div>
          {currentStep === 1 && (
            <section className="space-y-6">
              <div>
                <h1 className="text-3xl font-display font-bold">Identity</h1>
                <p className="text-muted-foreground mt-2">
                  Verify your NRC. Riverbanc admins upload the bank statement for your verification.
                </p>
                <p className="text-sm text-muted-foreground mt-2">
                  Upload both sides as PDF, JPG or PNG (up to 5MB). Images are OCR-checked; unreadable files remain available for staff review.
                </p>
              </div>
              <div className="grid md:grid-cols-2 gap-4">
                <div>
                  <Label htmlFor="kyc-fullName">Full name</Label>
                  <Input
                    id="kyc-fullName"
                    className="mt-1.5"
                    value={formData.fullName}
                    onChange={(e) =>
                      setFormData({ ...formData, fullName: e.target.value })
                    }
                  />
                </div>
                <div>
                  <Label htmlFor="kyc-nrcNumber">NRC number</Label>
                  <Input
                    id="kyc-nrcNumber"
                    className="mt-1.5"
                    placeholder="123456/78/1"
                    value={formData.nrcNumber}
                    onChange={(e) =>
                      setFormData({ ...formData, nrcNumber: e.target.value })
                    }
                  />
                </div>
              </div>
              <div>
                <Label htmlFor="kyc-phone">Phone number</Label>
                <Input
                  id="kyc-phone"
                  className="mt-1.5"
                  value={formData.phone}
                  onChange={(e) =>
                    setFormData({ ...formData, phone: e.target.value })
                  }
                />
              </div>
              <div>
                <Label htmlFor="kyc-employeeNumber">Employee number (used to open protected PDFs)</Label>
                <Input
                  id="kyc-employeeNumber"
                  className="mt-1.5"
                  value={formData.employeeNumber}
                  onChange={(e) =>
                    setFormData((current) => ({
                      ...current,
                      employeeNumber: e.target.value,
                    }))
                  }
                />
              </div>
              <div className="grid md:grid-cols-2 gap-4">
                {(["FRONT", "BACK"] as const).map((side) => {
                  const selectedFile = side === "FRONT" ? nrcFrontFile : nrcBackFile;
                  return (
                    <div key={side} className="rounded-xl border border-border/60 p-4">
                      <Label>NRC {side === "FRONT" ? "front" : "back"}</Label>
                      <label className="mt-2 border-2 border-dashed border-border rounded-xl p-5 text-center cursor-pointer block focus-within:ring-2 focus-within:ring-ring">
                        <input type="file" accept=".pdf,.png,.jpg,.jpeg" className="sr-only"
                          onChange={(e) => handleIdentity(side, e.target.files?.[0] || null)} />
                        <Upload className="w-8 h-8 mx-auto mb-2 text-muted-foreground" />
                        {selectedFile ? <p className="text-sm font-medium">{selectedFile.name}</p> :
                          <p className="text-sm text-muted-foreground">Upload NRC {side.toLowerCase()}</p>}
                      </label>
                    </div>
                  );
                })}
              </div>
              {parsingIdentity && (
                <p className="text-sm text-muted-foreground">
                  Checking identity document with OCR…
                </p>
              )}
              <Button
                disabled={!nrcFrontFile || !nrcBackFile || parsingIdentity}
                onClick={() => setCurrentStep(2)}
              >
                Continue <ArrowRight className="w-4 h-4" />
              </Button>
            </section>
          )}
          {currentStep === 2 && (
            <section className="space-y-6">
              <div>
                <h1 className="text-3xl font-display font-bold">
                  Employment evidence
                </h1>
                <p className="text-muted-foreground mt-2">
                  The three latest available payroll-month payslips are mandatory. From the 23rd,
                  the current month is included. OCR determines the period; filenames are never trusted.
                </p>
              </div>
              <div className="rounded-xl border border-border/60 bg-muted/20 p-4">
                <p className="text-sm font-medium">Required periods</p>
                <p className="text-xs text-muted-foreground mt-1">Payslips must be JPG or PNG images up to 5MB. Convert PDF pages to images first.</p>
                <div className="mt-2 flex flex-wrap gap-2">
                  {requiredPeriods.map((period) => (
                    <span
                      key={period.key}
                      className={`rounded-full border px-3 py-1 text-sm ${acceptedPeriodKeys.includes(period.key) ? "border-success/40 bg-success/10" : "border-border bg-background"}`}
                    >
                      {period.key}{" "}
                      {acceptedPeriodKeys.includes(period.key) && (
                        <CheckCircle2 className="inline w-4 h-4 ml-1" />
                      )}
                    </span>
                  ))}
                </div>
              </div>
              <div className="grid md:grid-cols-3 gap-4">
                {payslips.map((slot, index) => (
                  <div
                    key={index}
                    className="rounded-xl border border-border/60 p-4"
                  >
                    <Label>Payslip {index + 1}</Label>
                    <label className="mt-2 border-2 border-dashed border-border rounded-xl p-5 text-center cursor-pointer block focus-within:ring-2 focus-within:ring-ring">
                      <input
                        type="file"
                        accept=".pdf,.png,.jpg,.jpeg"
                        className="sr-only"
                        onChange={(e) =>
                          handlePayslip(index, e.target.files?.[0] || null)
                        }
                      />
                      <FileText className="w-8 h-8 mx-auto mb-2 text-muted-foreground" />
                      {slot.validating ? (
                        <Loader2 className="w-5 h-5 animate-spin mx-auto" />
                      ) : slot.result?.pay_period ? (
                        <>
                          <p className="text-sm font-medium">
                            {slot.result.pay_period}
                          </p>
                          <p className="text-xs text-success mt-1">
                            {slot.pdfVerified ? "PDF identity and month verified; salary fields pending review" : "Accepted by OCR"}
                          </p>
                        </>
                      ) : (
                        <p className="text-sm text-muted-foreground">
                          Upload payslip
                        </p>
                      )}
                    </label>
                    {!!slot.result?.review_flags?.length && (
                      <div className="mt-2 text-xs" role="status">
                        <p>Consistency checks require staff review:</p>
                        <ul className="list-disc pl-4">{slot.result.review_flags.map(flag => <li key={flag.code}>{flag.message}</li>)}</ul>
                      </div>
                    )}
                  </div>
                ))}
              </div>
              <div className="grid md:grid-cols-2 gap-4">
                <div>
                  <Label htmlFor="kyc-employer">Employer</Label>
                  <Input
                    id="kyc-employer"
                    className="mt-1.5"
                    value={formData.employer}
                    onChange={(e) =>
                      setFormData({ ...formData, employer: e.target.value })
                    }
                  />
                </div>
              </div>
              <div className="rounded-xl border border-border/60 bg-card p-4">
                <p className="text-sm font-medium flex items-center gap-2">
                  <ShieldCheck className="w-4 h-4" /> Government employment
                  introductory letter
                </p>
                <p className="text-xs text-muted-foreground mt-1">
                  Upload the government-issued letter provided by your employer.
                  Riverbanc does not create or author this document.
                  {" "}PDF, JPG and PNG are accepted, up to 5MB.
                </p>
                <label className="mt-3 border-2 border-dashed border-border rounded-xl p-5 text-center cursor-pointer block focus-within:ring-2 focus-within:ring-ring">
                  <input
                    type="file"
                    accept=".png,.jpg,.jpeg,.pdf"
                    className="sr-only"
                    onChange={(e) =>
                      setIntroductoryLetter(e.target.files?.[0] || null)
                    }
                  />
                  <FileSignature className="w-8 h-8 mx-auto mb-2 text-muted-foreground" />
                  {introductoryLetter ? (
                    <p className="text-sm font-medium">
                      {introductoryLetter.name}
                    </p>
                  ) : (
                    <p className="text-sm text-muted-foreground">
                      Upload government-issued letter
                    </p>
                  )}
                </label>
              </div>
              <div className="flex gap-3">
                <Button variant="outline" onClick={() => setCurrentStep(1)}>
                  <ArrowLeft className="w-4 h-4" /> Back
                </Button>
                <Button
                  disabled={!allPeriodsPresent || !introductoryLetter}
                  onClick={() => setCurrentStep(3)}
                >
                  Continue <ArrowRight className="w-4 h-4" />
                </Button>
              </div>
            </section>
          )}
          {currentStep === 3 && (
            <section className="space-y-6">
              <div>
                <h1 className="text-3xl font-display font-bold">
                  Review & authorize
                </h1>
                <p className="text-muted-foreground mt-2">
                  Review your information before sending it to Riverbanc for
                  identity and employment verification. Subscription and
                  lender-sharing authorizations are requested separately.
                </p>
              </div>
              <div className="rounded-xl border border-border/60 bg-card p-5 space-y-2">
                <p className="text-sm">
                  <strong>Name:</strong> {formData.fullName}
                </p>
                <p className="text-sm">
                  <strong>Employer:</strong> {formData.employer}
                </p>
                <p className="text-sm">
                  <strong>Payslips:</strong> {new Set(acceptedPeriodKeys).size}
                  /3 accepted
                </p>
                <p className="text-sm">
                  <strong>Introductory letter:</strong>{" "}
                  {introductoryLetter ? "Received" : "Missing"}
                </p>
              </div>
              <label className="flex items-start gap-3">
                <Checkbox
                  checked={consentAccepted}
                  onCheckedChange={(checked) =>
                    setConsentAccepted(checked === true)
                  }
                />
                <span className="text-sm text-muted-foreground">
                  I confirm this information is accurate and request identity
                  and employment verification. This does not authorize a payroll
                  deduction or sharing with a particular lender.
                </span>
              </label>
              <div>
                <Label htmlFor="kyc-signature">Full legal name</Label>
                <Input
                  id="kyc-signature"
                  className="mt-1.5"
                  value={signatureName}
                  onChange={(e) => setSignatureName(e.target.value)}
                />
              </div>
              <div className="flex gap-3">
                <Button variant="outline" onClick={() => setCurrentStep(2)}>
                  <ArrowLeft className="w-4 h-4" /> Back
                </Button>
                <Button
                  disabled={
                    submitting || !consentAccepted || !signatureName.trim()
                  }
                  onClick={submit}
                >
                  {submitting ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <CheckCircle2 className="w-4 h-4" />
                  )}{" "}
                  Submit verification
                </Button>
              </div>
            </section>
          )}
        </div>
      </main>
      <Footer />
    </div>
  );
};
export default StrictKYCPage;
