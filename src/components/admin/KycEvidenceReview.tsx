import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { untypedDb } from "@/integrations/supabase/untyped";

type Decision = "accepted" | "not_confirmed" | "referred";
type Review = {
  decision: Decision;
  review_notes: string;
  reviewed_at: string;
};
type ReviewResponse = {
  state: "reviewed" | "not_reviewed" | "stale" | "processing_required";
  review?: Review;
};

const decisionLabel: Record<Decision, string> = {
  accepted: "Accepted after original evidence review",
  not_confirmed: "Not confirmed",
  referred: "Referred for further checks",
};

export default function KycEvidenceReview({
  documentId,
  documentType,
  extractionStatus,
  canRecordReview,
  onUpdated,
}: {
  documentId: string;
  documentType: string;
  extractionStatus: string | null;
  canRecordReview: boolean;
  onUpdated?: () => void | Promise<void>;
}) {
  const [review, setReview] = useState<Review | null>(null);
  const [state, setState] = useState<ReviewResponse["state"]>("not_reviewed");
  const [decision, setDecision] = useState<Decision | "">("");
  const [notes, setNotes] = useState("");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const response = await untypedDb.rpc("get_marketplace_kyc_document_review", {
        p_document_id: documentId,
      });
      if (response.error || !response.data) throw response.error ?? new Error("NO_REVIEW_RESULT");
      const result = response.data as ReviewResponse;
      if (!["reviewed", "not_reviewed", "stale", "processing_required"].includes(result.state)) {
        throw new Error("INVALID_REVIEW_RESULT");
      }
      setState(result.state);
      setReview(result.state === "reviewed" ? result.review ?? null : null);
    } catch {
      setReview(null);
      setError("Document review status could not be loaded. Refresh the staff MFA session.");
    } finally {
      setLoading(false);
    }
  }, [documentId]);

  useEffect(() => { void load(); }, [load]);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canRecordReview || saving || !decision || notes.trim().length < 10) return;
    setSaving(true);
    setError("");
    try {
      const response = await untypedDb.rpc("record_marketplace_kyc_document_review", {
        p_document_id: documentId,
        p_decision: decision,
        p_review_notes: notes.trim(),
      });
      if (response.error) throw response.error;
      setDecision("");
      setNotes("");
      await load();
      await onUpdated?.();
    } catch {
      setError("The review could not be saved. A current clean scan, matching extraction and Compliance MFA session are required.");
    } finally {
      setSaving(false);
    }
  };

  const extractionReady = extractionStatus === "extracted" || extractionStatus === "review_required";

  return (
    <section className="mt-3 rounded-md border p-3 space-y-2" aria-label={"Manual evidence verification - " + documentType}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-sm font-semibold">Manual evidence verification</h4>
        <Button type="button" size="sm" variant="ghost" disabled={loading} onClick={() => void load()}>
          Refresh review
        </Button>
      </div>
      {loading ? (
        <p role="status" className="text-xs text-muted-foreground">Loading evidence review…</p>
      ) : review ? (
        <div className="rounded bg-muted/30 p-2 space-y-1 text-sm">
          <p className="font-medium">{decisionLabel[review.decision]}</p>
          <p>{review.review_notes}</p>
          <p className="text-xs text-muted-foreground">Reviewed {new Date(review.reviewed_at).toLocaleString()}</p>
        </div>
      ) : state === "stale" ? (
        <p className="text-xs text-amber-700">The source changed since the previous review. A new review is required.</p>
      ) : state === "processing_required" || !extractionReady ? (
        <p className="text-xs text-muted-foreground">A current extraction and clean malware scan must be available before this document can be reviewed.</p>
      ) : (
        <p className="text-xs text-muted-foreground">No staff review has been recorded for this document version.</p>
      )}

      {!error && canRecordReview && extractionReady && state !== "processing_required" && (
        <form className="space-y-2 border-t pt-3" onSubmit={submit}>
          <p className="text-xs text-muted-foreground">
            Open the original evidence. Compare the extracted fields with the borrower profile and the document itself. Acceptance is recorded against this exact file hash and version.
          </p>
          <label className="block space-y-1 text-sm">
            <span>Evidence decision</span>
            <select
              className="w-full rounded-md border bg-background px-3 py-2"
              value={decision}
              onChange={(event) => setDecision(event.target.value as Decision | "")}
              disabled={saving}
              required
            >
              <option value="">Choose a decision</option>
              <option value="accepted">Accept after verification</option>
              <option value="not_confirmed">Not confirmed</option>
              <option value="referred">Refer for further investigation</option>
            </select>
          </label>
          <label className="block space-y-1 text-sm">
            <span>Review notes (minimum 10 characters)</span>
            <Input
              value={notes}
              onChange={(event) => setNotes(event.target.value)}
              minLength={10}
              maxLength={2000}
              required
              disabled={saving}
              placeholder="Record what was checked and how the evidence matches the profile."
            />
          </label>
          <Button type="submit" size="sm" disabled={saving || loading || !decision || notes.trim().length < 10}>
            {saving ? "Saving review…" : "Save document review"}
          </Button>
        </form>
      )}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    </section>
  );
}
