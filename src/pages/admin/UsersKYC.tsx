import FinancialAnalysisPreview from "@/components/admin/FinancialAnalysisPreview";
import AssistedFinancialReview from "@/components/admin/AssistedFinancialReview";
import KycEvidenceReview from "@/components/admin/KycEvidenceReview";
import AssistedKycIntake from "@/components/admin/AssistedKycIntake";
import ManualBankStatementUpload from "@/components/admin/ManualBankStatementUpload";
import { useCallback, useEffect, useRef, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { untypedDb } from "@/integrations/supabase/untyped";
import { useRBAC } from "@/hooks/useRBAC";
import { readAllRows } from "@/lib/readAllRows";
import { downloadPrivateKycDocument, openPrivateStorageDocument } from "@/lib/privateStorageDocuments";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { toast } from "sonner";
import type { PayslipReviewFlag } from "@/services/smartZambiaPayslip";
import { PayslipForensics } from "@/components/PayslipForensics";
type Profile = {
  user_id: string;
  created_at: string;
  full_name: string | null;
  nrc_number: string | null;
  employee_number: string | null;
  kyc_status: string | null;
  kyc_submitted_at: string | null;
  kyc_signature: string | null;
  kyc_review_revision: string;
};
type Document = {
  id: string;
  document_type: string;
  document_side: string | null;
  storage_path: string;
  validation_status: string;
  pay_period: string | null;
  rejection_reason: string | null;
  intake_source: string | null;
};
type KycFinalChecks = {
  ready: boolean;
  blockers: string[];
  active_document_count: number;
  active_payslip_count: number;
  forensic_issuer_confirmations: number;
  document_reviews_accepted: number;
  financial_analysis_state: string;
  financial_analysis_result: string;
  financial_review_recorded: boolean;
  processing_ready: boolean;
};
const finalCheckLabels: Record<string, string> = {
  PROFILE_NOT_IN_REVIEW: "The submitted profile must remain in the compliance review queue.",
  REQUIRED_KYC_DOCUMENTS_MISSING_OR_DUPLICATED: "Exactly seven current documents are required: NRC front and back, one bank statement, three distinct payslip periods and one introductory letter.",
  MALWARE_SCAN_OR_EXTRACTION_NOT_CURRENT: "All active documents need current version-matched clean scans and saved extraction results.",
  FINANCIAL_ANALYSIS_NOT_CURRENT: "Automatic financial analysis must finish for the current document generation.",
  STAFF_FINANCIAL_REVIEW_REQUIRED: "A staff member must reconcile the three payslips and bank statement, record payroll and external debt, assess living expenses and save notes.",
  STAFF_FINANCIAL_REVIEW_STALE: "The financial review is stale because a source document or version changed.",
  SEVEN_DOCUMENT_REVIEWS_REQUIRED: "Compliance must inspect and accept all seven original documents against their current extracted fields.",
  THREE_PAYSLIP_ISSUER_CONFIRMATIONS_REQUIRED: "The payroll issuer must independently confirm all three current payslips.",
};
type KycExtraction = {
  document_id: string;
  document_type: string;
  document_side: string | null;
  pay_period: string | null;
  validation_status: string;
  extraction_status: "extracted" | "review_required" | "infected" | "scan_error" | "unsupported" | null;
  fields: Record<string, unknown>;
  confidence: number;
  issues: string[];
  engine: string | null;
  extracted_at: string | null;
};
const displayFieldLabel = (key: string) =>
  key.replace(/_/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
const displayFieldValue = (value: unknown): string => {
  if (value === null || value === undefined || value === "") return "Not extracted";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  try {
    return JSON.stringify(value);
  } catch {
    return "Unavailable";
  }
};
export default function UsersKYC() {
  const { hasRole, permissions } = useRBAC();
  const canPerformIntake = permissions.canEditProfiles && permissions.canUploadDocuments;
  const canInspectDocuments = hasRole("admin") || hasRole("data_entry_team") || hasRole("compliance_team") || hasRole("super_admin");
  const canReviewKyc = hasRole("compliance_team") || hasRole("super_admin");
  const canViewExtractions = hasRole("admin") || hasRole("compliance_team") || hasRole("super_admin");
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [selected, setSelected] = useState<Profile | null>(null);
  const [documents, setDocuments] = useState<Document[]>([]);
  const [extractions, setExtractions] = useState<KycExtraction[]>([]);
  const [extractionsLoading, setExtractionsLoading] = useState(false);
  const [extractionError, setExtractionError] = useState(false);
  const [documentRefreshVersion, setDocumentRefreshVersion] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [documentError, setDocumentError] = useState(false);
  const [documentsLoading, setDocumentsLoading] = useState(false);
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [processingKyc, setProcessingKyc] = useState(false);
  const [processingAccepted, setProcessingAccepted] = useState(false);
  const [finalChecks, setFinalChecks] = useState<KycFinalChecks | null>(null);
  const [finalChecksLoading, setFinalChecksLoading] = useState(false);
  const [finalChecksError, setFinalChecksError] = useState(false);
  const [payrollChecks, setPayrollChecks] = useState<Record<string, { busy: boolean; flags?: PayslipReviewFlag[]; confidence?: number | null; method?: string; extracted?: { name: string | null; employee: string | null; period: string | null; gross: number | null; deductions: number | null; net: number | null }; error?: string }>>({});
  const selectionGeneration = useRef(0);
  const checkPayslip = async (document: Document) => {
    if (!selected) return;
    const expected = selected;
    const generation = selectionGeneration.current;
    setPayrollChecks(current => ({ ...current, [document.id]: { busy: true } }));
    try {
      const data = await downloadPrivateKycDocument(document.id);
      if (!data || data.size > 5 * 1024 * 1024) throw new Error("Evidence could not be downloaded or exceeds the 5 MB analysis limit.");
      if (generation !== selectionGeneration.current) return;
      const [{ reviewPayslip }, { parseSmartZambiaPayslip }] = await Promise.all([
        import("@/services/payslipReviewService"),
        import("@/services/smartZambiaPayslip"),
      ]);
      let flags: PayslipReviewFlag[] = [];
      let confidence: number | null = null;
      let method = "";
      let extracted: { name: string | null; employee: string | null; period: string | null; gross: number | null; deductions: number | null; net: number | null } | undefined;
      if (["image/png", "image/jpeg"].includes(data.type)) {
        const { parsePayslip } = await import("@/services/payrollParsingService");
        const parsed = await parsePayslip(new File([data], "payslip", { type: data.type }));
        confidence = parsed.confidence;
        method = "Tesseract OCR";
        flags = reviewPayslip(parsed, { name: expected.full_name, nrc: expected.nrc_number, period: document.pay_period });
        extracted = { name: parsed.full_name, employee: parsed.employee_number, period: parsed.pay_period, gross: parsed.gross_salary, deductions: parsed.total_deductions, net: parsed.net_salary };
        if (!parsed.success) throw new Error(parsed.error || "OCR could not read this image.");
      } else if (data.type === "application/pdf") {
        const form = new FormData();
        form.append("file", new File([data], "payslip.pdf", { type: "application/pdf" }));
        form.append("employeeNumber", expected.employee_number || "");
        form.append("payPeriod", document.pay_period || "");
        const { data: extraction, error: extractionError } = await supabase.functions.invoke(
          "upload-kyc-document?kind=payslip&extract_only=1&target_user_id=" + encodeURIComponent(expected.user_id),
          { body: form },
        );
        if (extractionError || !extraction?.text) throw new Error("PDF has no extractable text. OCR for scanned PDF pages is not yet available.");
        method = "Native PDF text extraction (not OCR)";
        const parsed = parseSmartZambiaPayslip(extraction.text, 100);
        if (parsed) {
          flags = parsed.review_flags;
          extracted = { name: parsed.full_name, employee: parsed.employee_number, period: parsed.pay_period, gross: parsed.gross_salary, deductions: parsed.total_deductions, net: parsed.net_salary };
          if (expected.full_name && parsed.full_name && expected.full_name.trim().toLowerCase() !== parsed.full_name.trim().toLowerCase()) flags.push({ code: "NAME_MISMATCH", message: "Extracted name differs from the profile." });
          if (document.pay_period && parsed.pay_period && !parsed.pay_period.toLowerCase().includes(new Date(document.pay_period + "T00:00:00").toLocaleString("en", { month: "long" }).toLowerCase())) flags.push({ code: "PERIOD_MISMATCH", message: "Extracted pay month differs from the selected document month." });
        } else {
          flags = [{ code: "UNRECOGNIZED_LAYOUT", message: "Text was extracted, but the document does not match the configured Smart Zambia layout. Manual review is required." }];
        }
      } else {
        throw new Error("Unsupported document type for OCR analysis.");
      }
      if (generation !== selectionGeneration.current) return;
      setPayrollChecks(current => ({ ...current, [document.id]: { busy: false, flags, confidence, method, extracted } }));
    } catch (error) {
      if (generation !== selectionGeneration.current) return;
      setPayrollChecks(current => ({ ...current, [document.id]: { busy: false, error: error instanceof Error ? error.message : "Analysis failed." } }));
    }
  };
  const load = useCallback(async () => {
    setLoading(true);
    setError(false);
    try {
      setProfiles(
        await readAllRows<Profile>((from, to) =>
          untypedDb
            .from("profiles")
            .select(
              "user_id,created_at,full_name,nrc_number,employee_number,kyc_status,kyc_submitted_at,kyc_signature,kyc_review_revision",
            )
            .order("created_at", { ascending: false })
            .range(from, to),
        ),
      );
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    const generation = ++selectionGeneration.current;
    setPayrollChecks({});
    setProcessingAccepted(false);
    if (!selected) return;
    let active = true;
    setDocuments([]);
    setDocumentsLoading(true);
    setDocumentError(false);
    setReason("");
    void readAllRows<Document>((from, to) =>
      untypedDb
        .from("kyc_documents")
        .select(
          "id,document_type,document_side,storage_path,validation_status,pay_period,rejection_reason,intake_source,storage_provider,storage_bucket,storage_version,storage_etag",
        )
        .eq("user_id", selected.user_id)
        .order("id")
        .range(from, to),
    )
      .then((rows) => {
        if (active) setDocuments(rows);
      })
      .catch(() => {
        if (active) setDocumentError(true);
      })
      .finally(() => {
        if (active) setDocumentsLoading(false);
      });
    return () => {
      active = false;
      selectionGeneration.current = generation + 1;
    };
  }, [selected, documentRefreshVersion]);

  const selectedUserId = selected?.user_id;
  const refreshFinalChecks = useCallback(async (userId: string) => {
    setFinalChecksLoading(true);
    setFinalChecksError(false);
    try {
      const response = await untypedDb.rpc("get_marketplace_kyc_final_checks", {
        p_user_id: userId,
      });
      if (
        response.error ||
        !response.data ||
        typeof (response.data as { ready?: unknown }).ready !== "boolean" ||
        !Array.isArray((response.data as { blockers?: unknown }).blockers)
      ) {
        throw response.error ?? new Error("FINAL_CHECKS_UNAVAILABLE");
      }
      setFinalChecks(response.data as KycFinalChecks);
    } catch {
      setFinalChecks(null);
      setFinalChecksError(true);
    } finally {
      setFinalChecksLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!selectedUserId || !selected?.kyc_submitted_at || !canReviewKyc) {
      setFinalChecks(null);
      setFinalChecksLoading(false);
      setFinalChecksError(false);
      return;
    }
    void refreshFinalChecks(selectedUserId);
  }, [
    selectedUserId,
    selected?.kyc_submitted_at,
    selected?.kyc_status,
    documents.length,
    extractions.length,
    extractionsLoading,
    documentRefreshVersion,
    canReviewKyc,
    refreshFinalChecks,
  ]);

  useEffect(() => {
    let active = true;
    if (!selectedUserId || !canViewExtractions) {
      setExtractions([]);
      setExtractionsLoading(false);
      setExtractionError(false);
      return;
    }

    setExtractions([]);
    setExtractionsLoading(true);
    setExtractionError(false);
    void (async () => {
      try {
        const { data, error } = await untypedDb.rpc(
          "get_marketplace_kyc_document_extractions",
          { p_user_id: selectedUserId },
        );
        if (error) throw error;
        if (active) {
          setExtractions(Array.isArray(data) ? data as KycExtraction[] : []);
        }
      } catch {
        if (active) setExtractionError(true);
      } finally {
        if (active) setExtractionsLoading(false);
      }
    })();

    return () => {
      active = false;
    };
  }, [selectedUserId, documentRefreshVersion, canViewExtractions]);

  const startKycProcessing = async () => {
    if (!selected || !canReviewKyc || processingKyc || !selected.kyc_submitted_at) return;
    setProcessingKyc(true);
    setProcessingAccepted(false);
    try {
      const { data, error } = await supabase.functions.invoke(
        "marketplace-kyc-processing-trigger",
        { body: { user_id: selected.user_id } },
      );
      if (error || data?.accepted !== true) {
        throw error ?? new Error("Processing request was not accepted.");
      }
      setProcessingAccepted(true);
      toast.success("Secure KYC processing request accepted.");
    } catch {
      toast.error("KYC processing could not be queued. Check the submission and your compliance MFA session.");
    } finally {
      setProcessingKyc(false);
    }
  };
  const refreshKycExtractions = () => {
    setProcessingAccepted(false);
    setDocumentRefreshVersion((version) => version + 1);
  };
  const openDocument = async (document: Document) => {
    try {
      await openPrivateStorageDocument("kyc-documents", document.storage_path, "view", "Riverbanc_KYC_document", document.id);
    } catch {
      toast.error(
        "Document could not be opened. Retry or contact an administrator.",
      );
    }
  };
  const review = async (status: "COMPLETED" | "REJECTED") => {
    if (!selected || saving || !selected.kyc_review_revision) return;
    setSaving(true);
    try {
      const { error } = await untypedDb.rpc("review_kyc_verification", {
        _user_id: selected.user_id,
        _status: status,
        _reason: reason.trim() || null,
        _expected_revision: selected.kyc_review_revision,
      });
      if (error) throw error;
      toast.success(
        status === "COMPLETED"
          ? "Verification completed"
          : "Verification returned for correction",
      );
      setSelected(null);
      await load();
    } catch (e) {
      if ((e as { message?: string })?.message?.includes("submission changed")) {
        setSelected(null);
        await load();
      }
      toast.error(
        (e as { message?: string })?.message || "Review could not be saved",
      );
    } finally {
      setSaving(false);
    }
  };
  const needsProcessingCount = documents.filter((document) => {
    const result = extractions.find((item) => item.document_id === document.id);
    return !result || result.extraction_status !== "extracted";
  }).length;
  const counts = {
    review: profiles.filter((p) => p.kyc_status === "IN_REVIEW").length,
    verified: profiles.filter((p) =>
      ["COMPLETED", "VERIFIED"].includes(p.kyc_status || ""),
    ).length,
    rejected: profiles.filter((p) => p.kyc_status === "REJECTED").length,
  };
  return (
    <main className="space-y-5">
      <h1 className="text-2xl font-semibold">
        Identity and employment verification
      </h1>
      <p>
        In review: {error ? "Unavailable" : counts.review} · Verified:{" "}
        {error ? "Unavailable" : counts.verified} · Returned:{" "}
        {error ? "Unavailable" : counts.rejected}
      </p>
      {canPerformIntake && <AssistedKycIntake customers={profiles} onSaved={load} allowLegacyReassessment={hasRole("super_admin")} />}
      <Button variant="outline" disabled={loading} onClick={() => void load()}>
        Refresh
      </Button>
      {error ? (
        <p role="alert">
          Verification records could not load. Use Refresh to retry.
        </p>
      ) : loading ? (
        <p role="status">Loading verification records…</p>
      ) : (
        <Card>
          <CardContent className="p-4 space-y-3">
            {profiles
              .filter(
                (p) =>
                  p.kyc_submitted_at ||
                  ["PENDING", "IN_REVIEW", "REJECTED", "COMPLETED", "VERIFIED"].includes(
                    p.kyc_status || "",
                  ),
              )
              .map((p) => (
                <div
                  key={p.user_id}
                  className="flex flex-wrap items-center justify-between gap-3 border-b py-3"
                >
                  <div>
                    <p className="font-medium">
                      {p.full_name || "Unnamed customer"}
                    </p>
                    <p className="text-sm text-muted-foreground">
                      {p.kyc_status} ·{" "}
                      {p.kyc_submitted_at
                        ? new Date(p.kyc_submitted_at).toLocaleString()
                        : "No submission time recorded"}
                    </p>
                  </div>
                  <Button variant="outline" onClick={() => setSelected(p)}>
                    Review evidence
                  </Button>
                </div>
              ))}
            {profiles.length === 0 && <p>No verification records.</p>}
          </CardContent>
        </Card>
      )}
      <Dialog
        open={!!selected}
        onOpenChange={(open) => {
          if (!open && !saving) setSelected(null);
        }}
      >
        <DialogContent className="max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Verification evidence</DialogTitle>
            <DialogDescription>Review the submitted evidence before recording a verification decision.</DialogDescription>
          </DialogHeader>
          {selected && (
            <>
              <p>
                {selected.full_name} · {selected.nrc_number}
              </p>
              <p className="text-sm">
                Submission signature: {selected.kyc_signature || "Not recorded"}
              </p>
              {canPerformIntake && !["COMPLETED", "VERIFIED"].includes(selected.kyc_status || "") && (
                <ManualBankStatementUpload
                  userId={selected.user_id}
                  employeeNumber={selected.employee_number}
                  onUploaded={() => setDocumentRefreshVersion((version) => version + 1)}
                />
              )}
              {canInspectDocuments && <FinancialAnalysisPreview key={selected.user_id} userId={selected.user_id} />}
              {canInspectDocuments && selected.kyc_submitted_at && (
                <AssistedFinancialReview
                  key={selected.user_id + "-staff-financial-review"}
                  userId={selected.user_id}
                  onReviewSaved={() => refreshFinalChecks(selected.user_id)}
                />
              )}
              {canReviewKyc && selected.kyc_submitted_at && (
                <section className="rounded border p-3 space-y-2" aria-label="Final KYC approval checks" aria-live="polite">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="font-semibold">Final KYC approval checks</h3>
                    <Button type="button" size="sm" variant="outline" disabled={finalChecksLoading} onClick={() => void refreshFinalChecks(selected.user_id)}>
                      Refresh approval checks
                    </Button>
                  </div>
                  {finalChecksLoading ? (
                    <p role="status" className="text-sm text-muted-foreground">Checking current document, financial and payslip evidence…</p>
                  ) : finalChecksError || !finalChecks ? (
                    <p role="alert" className="text-sm text-destructive">The approval gate could not be verified. KYC approval remains disabled.</p>
                  ) : finalChecks.ready ? (
                    <p className="text-sm font-medium">All required documents, scans, financial reconciliation and payroll issuer checks are current. Compliance may make the final KYC decision.</p>
                  ) : (
                    <>
                      <p className="text-sm font-medium">Approval is blocked until every required check is complete.</p>
                      <ul className="list-disc pl-5 space-y-1 text-sm">
                        {finalChecks.blockers.map((blocker) => (
                          <li key={blocker}>{finalCheckLabels[blocker] ?? blocker}</li>
                        ))}
                      </ul>
                    </>
                  )}
                  {finalChecks && (
                    <p className="text-xs text-muted-foreground">
                      Financial job: {finalChecks.financial_analysis_state} / {finalChecks.financial_analysis_result}. Staff financial review: {finalChecks.financial_review_recorded ? "current" : "outstanding"}. Document reviews: {finalChecks.document_reviews_accepted}/7. Payslip issuer confirmations: {finalChecks.forensic_issuer_confirmations}/3.
                    </p>
                  )}
                </section>
              )}
              {documentsLoading ? (
                <p>Loading evidence…</p>
              ) : documentError ? (
                <p role="alert">
                  Evidence could not load. Close and reopen to retry.
                </p>
              ) : (
                <div className="space-y-2">
                  {canViewExtractions && (
                    <section className="rounded border p-3 space-y-2" aria-live="polite">
                      <h3 className="font-medium">Automated KYC extraction</h3>
                      {extractionsLoading ? (
                        <p className="text-sm text-muted-foreground">Loading saved extraction results…</p>
                      ) : extractionError ? (
                        <p role="alert" className="text-sm">Extraction results could not be loaded. Refresh the evidence before making a decision.</p>
                      ) : (
                        <p className="text-sm text-muted-foreground">
                          {extractions.length} document extraction result{extractions.length === 1 ? "" : "s"} saved for this submission. All identity matches and document authenticity still require human verification.
                        </p>
                      )}
                      {canReviewKyc && selected.kyc_submitted_at && !extractionsLoading && !extractionError && documents.length > 0 && needsProcessingCount > 0 && (
                        <Button
                          size="sm"
                          disabled={processingKyc || documentsLoading || documentError}
                          onClick={() => void startKycProcessing()}
                        >
                          {processingKyc ? "Queueing secure processing…" : "Run / re-run secure KYC processing"}
                        </Button>
                      )}
                      {canReviewKyc && selected.kyc_submitted_at && !extractionsLoading && !extractionError && documents.length > 0 && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={processingKyc || documentsLoading}
                          onClick={refreshKycExtractions}
                        >
                          Refresh extraction results
                        </Button>
                      )}
                      {processingAccepted && (
                        <p role="status" className="text-sm text-muted-foreground">
                          One-shot processing request accepted. Refresh these results after the worker finishes. Extraction is advisory; a compliance officer must verify the original evidence.
                        </p>
                      )}
                    </section>
                  )}
                  {documents.map((d) => {
                    const extraction = extractions.find((result) => result.document_id === d.id);
                    return (
                    <div key={d.id} className="rounded border p-3 space-y-2">
                      <p>
                        {d.document_type}{d.document_side ? " · " + d.document_side : ""} {d.pay_period} · {d.validation_status}
                      </p>
                      {d.intake_source === "super_admin_assisted" && <p className="text-xs text-muted-foreground">Uploaded on behalf of the customer by a super admin.</p>}
                      {d.rejection_reason && (
                        <p className="text-sm">{d.rejection_reason}</p>
                      )}
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => void openDocument(d)}
                      >
                        Open {d.document_type.toLowerCase().replace(/_/g, " ")}{" "}
                        evidence
                      </Button>
                      {canViewExtractions && (
                        <section className="mt-3 space-y-2 rounded bg-muted/40 p-3" aria-label={`Automated extraction for ${d.document_type}`}>
                          {!extraction ? (
                            <p className="text-sm text-muted-foreground">
                              {extractionsLoading ? "Extraction pending…" : extractionError ? "Extraction status unavailable." : "No saved extraction result for this document yet."}
                            </p>
                          ) : (
                            <>
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <p className="text-sm font-medium">
                                  Extraction: {displayFieldLabel(extraction.extraction_status || "pending")}
                                </p>
                                <p className="text-xs text-muted-foreground">
                                  OCR confidence: {Number.isFinite(extraction.confidence) ? `${extraction.confidence.toFixed(1)}%` : "Not available"}
                                </p>
                              </div>
                              {extraction.engine && <p className="text-xs text-muted-foreground">Engine: {extraction.engine}</p>}
                              {Object.keys(extraction.fields || {}).length > 0 ? (
                                <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-2 text-sm">
                                  {Object.entries(extraction.fields).map(([key, value]) => (
                                    <div key={key} className="min-w-0">
                                      <dt className="text-xs text-muted-foreground">{displayFieldLabel(key)}</dt>
                                      <dd className="break-words">{displayFieldValue(value)}</dd>
                                    </div>
                                  ))}
                                </dl>
                              ) : (
                                <p className="text-sm text-muted-foreground">No structured fields could be extracted.</p>
                              )}
                              {extraction.issues?.length > 0 && (
                                <div className="space-y-1">
                                  <p className="text-xs font-medium">Review flags</p>
                                  <ul className="list-disc pl-5 text-xs">
                                    {extraction.issues.map((issue) => <li key={issue}>{displayFieldLabel(issue)}</li>)}
                                  </ul>
                                </div>
                              )}
                              {extraction.extracted_at && (
                                <p className="text-xs text-muted-foreground">Processed {new Date(extraction.extracted_at).toLocaleString()}</p>
                              )}
                            </>
                          )}
                        </section>
                      )}
                      {canReviewKyc && selected.kyc_submitted_at && (
                        <KycEvidenceReview
                          key={d.id + "-evidence-review"}
                          documentId={d.id}
                          documentType={d.document_type + (d.document_side ? "_" + d.document_side : "")}
                          extractionStatus={extraction?.extraction_status ?? null}
                          canRecordReview={canReviewKyc}
                          onUpdated={() => refreshFinalChecks(selected.user_id)}
                        />
                      )}
                      {d.document_type === "PAYSLIP" && canInspectDocuments && (
                        <div className="mt-3 space-y-2">
                          <PayslipForensics
                            key={d.id}
                            documentId={d.id}
                            userId={selected.user_id}
                            canRecordIssuerReview={canReviewKyc}
                            onUpdated={() => refreshFinalChecks(selected.user_id)}
                          />
                          <Button size="sm" variant="outline" disabled={payrollChecks[d.id]?.busy} onClick={() => void checkPayslip(d)}>
                            {payrollChecks[d.id]?.busy ? "Checking payslip…" : "Run OCR / consistency analysis"}
                          </Button>
                          <p className="text-xs text-muted-foreground">Advisory OCR checks only. Inspect the original and verify with the issuer; these checks do not authenticate a payslip or make a lending decision.</p>
                          {payrollChecks[d.id]?.error && <p role="alert">{payrollChecks[d.id]?.error}</p>}
                          {payrollChecks[d.id]?.method && <p className="text-sm font-medium">{payrollChecks[d.id]?.method}{payrollChecks[d.id]?.confidence != null ? " · OCR confidence " + payrollChecks[d.id]?.confidence?.toFixed(1) + "%" : " · Confidence score not applicable"}</p>}
                          {payrollChecks[d.id]?.extracted && <dl className="grid grid-cols-2 gap-2 text-sm">{Object.entries({Name:payrollChecks[d.id].extracted!.name, "Employee number":payrollChecks[d.id].extracted!.employee, "Pay period":payrollChecks[d.id].extracted!.period, "Gross (ZMW)":payrollChecks[d.id].extracted!.gross, "Deductions (ZMW)":payrollChecks[d.id].extracted!.deductions, "Net (ZMW)":payrollChecks[d.id].extracted!.net}).map(([label,value])=><div key={label}><dt className="text-muted-foreground">{label}</dt><dd>{value ?? "Not extracted"}</dd></div>)}</dl>}
                          {payrollChecks[d.id]?.flags && (
                            payrollChecks[d.id].flags!.length ? <ul className="list-disc pl-5 text-sm">{payrollChecks[d.id].flags!.map(flag => <li key={flag.code}>{flag.message}</li>)}</ul>
                              : <p className="text-sm">No inconsistencies detected by these checks. Authenticity remains unverified.</p>
                          )}
                        </div>
                      )}
                    </div>
                    );
                  })}
                  {!documents.length && (
                    <p>No submitted evidence is recorded.</p>
                  )}
                </div>
              )}
              {canReviewKyc && selected.kyc_status === "IN_REVIEW" && (
                <>
                  <label htmlFor="review-reason">
                    Reason for correction (required when returning)
                  </label>
                  <textarea
                    id="review-reason"
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                    className="w-full border rounded p-2"
                    maxLength={2000}
                  />
                  {!finalChecks?.ready && (
                    <p className="text-sm text-muted-foreground">
                      Verify KYC remains disabled until every final check above passes. Returning a submission for correction is still available.
                    </p>
                  )}
                  <div className="flex gap-3">
                    <Button
                      disabled={
                        saving ||
                        documentsLoading ||
                        documentError ||
                        (canViewExtractions && (extractionsLoading || extractionError)) ||
                        finalChecksLoading ||
                        finalChecksError ||
                        !finalChecks?.ready ||
                        !documents.length ||
                        ["COMPLETED", "VERIFIED"].includes(
                          selected.kyc_status || "",
                        )
                      }
                      onClick={() => void review("COMPLETED")}
                    >
                      Verify KYC
                    </Button>
                    <Button
                      variant="outline"
                      disabled={
                        saving ||
                        documentsLoading ||
                        documentError ||
                        reason.trim().length < 5
                      }
                      onClick={() => void review("REJECTED")}
                    >
                      Return for correction
                    </Button>
                  </div>
                </>
              )}
            </>
          )}
        </DialogContent>
      </Dialog>
    </main>
  );
}
