import { useCallback, useEffect, useState, type FormEvent } from "react";
import { untypedDb } from "@/integrations/supabase/untyped";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

type Finding = { code: string; detail: string };
type IssuerReview = {
  decision: "issuer_confirmed" | "not_confirmed" | "referred";
  verification_method: string;
  issuer_name: string;
  review_notes: string;
  reviewed_at: string;
};
type Result = {
  status: string;
  checked_at?: string;
  result?: { findings?: Finding[]; textless_pages?: number[] };
  issuer_review?: IssuerReview | null;
};

const labels: Record<string, string> = {
  pending: "Queued for the on-demand forensic worker.",
  processing: "The forensic worker is processing this document.",
  review_required: "Manual review required. Structural indicators need inspection; they are not proof of manipulation.",
  no_indicators_detected: "No structural manipulation indicators detected. This does not prove authenticity.",
  unsupported: "This file type is not supported by the PDF forensic scanner.",
  error: "The analysis failed. Retry the one-shot check.",
  stale: "The document changed since analysis. Run a new check.",
  not_checked: "No manipulation check has been run for this document.",
};

export function PayslipForensics({
  documentId,
  userId,
  canRecordIssuerReview,
  onUpdated,
}: {
  documentId: string;
  userId: string;
  canRecordIssuerReview: boolean;
  onUpdated?: () => void | Promise<void>;
}) {
  const [result, setResult] = useState<Result | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [decision, setDecision] = useState("");
  const [method, setMethod] = useState("employer_payroll_office");
  const [issuer, setIssuer] = useState("");
  const [notes, setNotes] = useState("");

  const load = useCallback(async () => {
    setBusy(true);
    setError("");
    try {
      const response = await untypedDb.rpc("get_payslip_forensics", {
        p_document_id: documentId,
      });
      if (response.error || !response.data) throw response.error ?? new Error("NO_RESULT");
      setResult(response.data as Result);
    } catch {
      setError("Forensic status could not be loaded. Refresh the staff MFA session.");
    } finally {
      setBusy(false);
    }
  }, [documentId]);

  useEffect(() => { void load(); }, [load]);

  const request = async () => {
    if (!canRecordIssuerReview || busy) return;
    setBusy(true);
    setError("");
    try {
      const queued = await untypedDb.rpc("request_payslip_forensics", {
        p_document_id: documentId,
      });
      if (queued.error) throw queued.error;

      // The KYC one-shot trigger also dispatches the bounded payslip-forensics oneshot.
      const dispatched = await supabase.functions.invoke("marketplace-kyc-processing-trigger", {
        body: { user_id: userId },
      });
      if (dispatched.error || dispatched.data?.accepted !== true) {
        throw new Error("FORENSICS_DISPATCH_FAILED");
      }
      await load();
      await onUpdated?.();
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "";
      setError(
        message === "FORENSICS_DISPATCH_FAILED"
          ? "The check is queued, but the on-demand worker could not be dispatched. Retry secure processing."
          : "The check could not be queued. Confirm the current payslip, KYC review status and compliance MFA session.",
      );
    } finally {
      setBusy(false);
    }
  };

  const recordIssuerReview = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || !decision || issuer.trim().length < 2 || notes.trim().length < 10) return;
    setBusy(true);
    setError("");
    try {
      const saved = await untypedDb.rpc("record_payslip_forensics_review", {
        p_document_id: documentId,
        p_decision: decision,
        p_verification_method: method,
        p_issuer_name: issuer.trim(),
        p_review_notes: notes.trim(),
      });
      if (saved.error) throw saved.error;
      setDecision("");
      setNotes("");
      await load();
      await onUpdated?.();
    } catch {
      setError("Issuer verification could not be saved. A current forensic result, clean scan and Compliance MFA session are required.");
    } finally {
      setBusy(false);
    }
  };

  const canReviewCurrentResult =
    canRecordIssuerReview &&
    !!result?.checked_at &&
    ["review_required", "no_indicators_detected"].includes(result.status);

  return (
    <section className="mt-3 space-y-2" aria-label="Payslip manipulation review">
      <div className="flex flex-wrap gap-2">
        {canRecordIssuerReview && (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void request()}>
            {busy ? "Submitting…" : result?.status && result.status !== "not_checked" ? "Re-run manipulation check" : "Run manipulation check"}
          </Button>
        )}
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => void load()}>
          Refresh result
        </Button>
      </div>

      {result && (
        <div className="rounded-md border p-3 space-y-2">
          <p className="text-sm font-medium">{labels[result.status] ?? "Unknown analysis status."}</p>
          {result.checked_at && (
            <p className="text-xs text-muted-foreground">
              Last checked: {new Date(result.checked_at).toLocaleString()}
            </p>
          )}
          {!!result.result?.findings?.length && (
            <ul className="list-disc pl-5 text-sm">
              {result.result.findings.map((finding, index) => (
                <li key={index}>{finding.code}: {finding.detail}</li>
              ))}
            </ul>
          )}
          {result.issuer_review && (
            <div className="rounded border p-2 text-sm space-y-1">
              <p className="font-medium">Issuer decision: {result.issuer_review.decision.replace(/_/g, " ")}</p>
              <p>Issuer: {result.issuer_review.issuer_name}</p>
              <p>Verification channel: {result.issuer_review.verification_method.replace(/_/g, " ")}</p>
              <p>{result.issuer_review.review_notes}</p>
              <p className="text-xs text-muted-foreground">
                Reviewed: {new Date(result.issuer_review.reviewed_at).toLocaleString()}
              </p>
            </div>
          )}
          {canReviewCurrentResult && (
            <form className="space-y-2 border-t pt-3" onSubmit={recordIssuerReview}>
              <h4 className="text-sm font-semibold">Payroll issuer verification</h4>
              <p className="text-xs text-muted-foreground">
                Structural analysis is not authentication. Verify this exact payslip with the issuing employer or official payroll source before recording a decision.
              </p>
              <label className="block text-sm space-y-1">
                <span>Issuer decision</span>
                <select
                  className="w-full rounded-md border bg-background px-3 py-2"
                  value={decision}
                  onChange={(event) => setDecision(event.target.value)}
                  required
                  disabled={busy}
                >
                  <option value="">Select the verified outcome</option>
                  <option value="issuer_confirmed">Issuer confirmed</option>
                  <option value="not_confirmed">Not confirmed by issuer</option>
                  <option value="referred">Referred for further verification</option>
                </select>
              </label>
              <label className="block text-sm space-y-1">
                <span>Verification channel</span>
                <select
                  className="w-full rounded-md border bg-background px-3 py-2"
                  value={method}
                  onChange={(event) => setMethod(event.target.value)}
                  disabled={busy}
                >
                  <option value="employer_payroll_office">Employer payroll office</option>
                  <option value="official_payroll_portal">Official payroll portal</option>
                  <option value="verified_issuer_contact">Verified issuer contact</option>
                </select>
              </label>
              <label className="block text-sm space-y-1">
                <span>Payroll issuer</span>
                <Input
                  value={issuer}
                  onChange={(event) => setIssuer(event.target.value)}
                  minLength={2}
                  maxLength={180}
                  required
                  disabled={busy}
                  placeholder="Name of employing institution or payroll issuer"
                />
              </label>
              <label className="block text-sm space-y-1">
                <span>Verification notes (minimum 10 characters)</span>
                <textarea
                  className="w-full rounded-md border bg-background p-2 text-sm"
                  value={notes}
                  onChange={(event) => setNotes(event.target.value)}
                  minLength={10}
                  maxLength={2000}
                  required
                  disabled={busy}
                  placeholder="Record how the issuer was contacted and what was confirmed."
                />
              </label>
              <Button size="sm" type="submit" disabled={busy || !decision || issuer.trim().length < 2 || notes.trim().length < 10}>
                {busy ? "Saving…" : "Save issuer verification"}
              </Button>
            </form>
          )}
        </div>
      )}

      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <p className="text-xs text-muted-foreground">
        Advisory structural analysis only. A clear result does not authenticate a payslip or rule out flattened-image edits. Only a source-specific issuer confirmation recorded by Compliance can satisfy the final KYC check.
      </p>
    </section>
  );
}
