import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { untypedDb } from "@/integrations/supabase/untyped";

type FinancialInputs = {
  netSalary: number | null;
  deductions: number | null;
};
type AutomaticPreview = {
  state?: string;
  current?: boolean;
  retryPending?: boolean;
  assessment?: {
    gross?: number | null;
    net?: number | null;
    payrollDebt?: number | null;
    externalDebtLowerBound?: number | null;
    estimatedMonthlyExpenses?: number | null;
    extractionQualityPercent?: number | null;
    documentReviewPending?: boolean;
    issues?: string[];
  } | null;
};
type ManualReview = {
  id: string;
  grossSalary: number;
  netSalary: number;
  payrollDeductions: number;
  externalMonthlyRepayments: number | null;
  estimatedMonthlyExpenses: number | null;
  sourceScanStatus: "clean" | "not_scanned" | "partial";
  reviewNotes: string | null;
  reviewedAt: string;
};
type ReviewResponse = {
  state: "reviewed" | "not_reviewed" | "stale";
  review?: ManualReview;
};

const money = (value: number | null | undefined) =>
  typeof value === "number" && Number.isFinite(value)
    ? new Intl.NumberFormat("en-ZM", {
        style: "currency",
        currency: "ZMW",
        maximumFractionDigits: 2,
      }).format(value)
    : "Unknown";

const optionalNumber = (value: string) =>
  value.trim() === "" ? null : Number(value);

export default function AssistedFinancialReview({
  userId,
  onFinancialsChange,
}: {
  userId: string;
  onFinancialsChange: (values: FinancialInputs) => void;
}) {
  const [automatic, setAutomatic] = useState<AutomaticPreview | null>(null);
  const [review, setReview] = useState<ManualReview | null>(null);
  const [reviewStale, setReviewStale] = useState(false);
  const [gross, setGross] = useState("");
  const [net, setNet] = useState("");
  const [payrollDeductions, setPayrollDeductions] = useState("");
  const [externalRepayments, setExternalRepayments] = useState("");
  const [monthlyExpenses, setMonthlyExpenses] = useState("");
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [savedMessage, setSavedMessage] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const [automaticResult, manualResult] = await Promise.all([
      untypedDb.rpc("get_financial_analysis_preview", { _user_id: userId }),
      untypedDb.rpc("get_assisted_financial_review", { _user_id: userId }),
    ]);
    if (automaticResult.error) throw automaticResult.error;
    if (manualResult.error) throw manualResult.error;

    const automaticData = automaticResult.data as AutomaticPreview;
    const manualData = manualResult.data as ReviewResponse;
    setAutomatic(automaticData);
    const latestReview =
      manualData.state === "reviewed" ? manualData.review ?? null : null;
    setReview(latestReview);
    setReviewStale(manualData.state === "stale");

    if (automaticData.current && automaticData.assessment && !automaticData.assessment.documentReviewPending) {
      onFinancialsChange({
        netSalary: automaticData.assessment.net ?? null,
        deductions: automaticData.assessment.externalDebtLowerBound ?? null,
      });
    } else if (latestReview) {
      onFinancialsChange({
        netSalary: latestReview.netSalary,
        deductions: latestReview.externalMonthlyRepayments,
      });
    } else {
      onFinancialsChange({ netSalary: null, deductions: null });
    }
  }, [userId, onFinancialsChange]);

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        await refresh();
        if (active) setError(null);
      } catch {
        if (active) setError("Financial review could not be loaded. Refresh the page and try again.");
      } finally {
        if (active) {
          setLoading(false);
          timer = setTimeout(() => void poll(), 5000);
        }
      }
    };
    void poll();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [refresh]);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    const grossValue = optionalNumber(gross);
    const netValue = optionalNumber(net);
    const payrollValue = optionalNumber(payrollDeductions);
    const externalValue = optionalNumber(externalRepayments);
    const expensesValue = optionalNumber(monthlyExpenses);

    if (
      grossValue == null ||
      netValue == null ||
      payrollValue == null ||
      !Number.isFinite(grossValue) ||
      !Number.isFinite(netValue) ||
      !Number.isFinite(payrollValue) ||
      (externalValue != null && !Number.isFinite(externalValue)) ||
      (expensesValue != null && !Number.isFinite(expensesValue)) ||
      grossValue <= 0 ||
      netValue <= 0 ||
      netValue > grossValue ||
      payrollValue < 0 ||
      Math.abs(grossValue - payrollValue - netValue) > 0.05 ||
      (externalValue != null && externalValue < 0) ||
      (expensesValue != null && expensesValue < 0)
    ) {
      setError("Enter figures that reconcile: gross salary minus total payslip deductions must equal net salary. Leave unverified bank figures blank.");
      return;
    }

    setBusy(true);
    setError(null);
    setSavedMessage(null);
    try {
      const result = await untypedDb.rpc("save_assisted_financial_review", {
        _user_id: userId,
        _gross_salary: grossValue,
        _net_salary: netValue,
        _payroll_deductions: payrollValue,
        _external_monthly_repayments: externalValue,
        _estimated_monthly_expenses: expensesValue,
        _review_notes: notes.trim() || null,
      });
      if (result.error) throw result.error;
      await refresh();
      setSavedMessage("Staff-reviewed figures saved and audit logged.");
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "";
      setError(
        message.includes("Three distinct valid payslip")
          ? "Three distinct valid payslips are required before saving."
          : message.includes("valid bank statement")
            ? "A valid bank statement is required before saving."
            : message.includes("failed or stale malware scan")
              ? "A source document has a failed or stale malware scan and cannot be used."
              : message.includes("current clean malware scans")
                ? "All three payslips and the bank statement must have current clean malware scans before staff review can be saved."
                : "The financial review could not be saved. Confirm the source documents and your admin MFA session.",
      );
    } finally {
      setBusy(false);
    }
  };

  const autoAssessment =
    automatic?.current && automatic.assessment && !automatic.assessment.documentReviewPending
      ? automatic.assessment
      : null;

  return (
    <section className="mb-8 rounded-xl border border-border/60 bg-card p-5 shadow-sm space-y-4" aria-label="Borrower financial assessment">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="font-semibold text-foreground">Borrower financial assessment</h2>
          <p className="text-sm text-muted-foreground">
            Verified figures feed the repayment calculator and remaining-income estimate.
          </p>
        </div>
        <Badge variant={autoAssessment ? "default" : "outline"}>
          {autoAssessment ? "Automated analysis current" : "Staff review available"}
        </Badge>
      </div>

      {loading && (
        <p className="text-sm text-muted-foreground">Loading financial analysis…</p>
      )}

      {autoAssessment ? (
        <div className="rounded-lg border border-border/60 bg-muted/20 p-4 space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="secondary">Document-derived figures</Badge>
            {autoAssessment.documentReviewPending && <Badge variant="outline">Preliminary</Badge>}
          </div>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-sm">
            <div><p className="text-muted-foreground">Gross salary</p><p className="font-semibold">{money(autoAssessment.gross)}</p></div>
            <div><p className="text-muted-foreground">Take-home pay</p><p className="font-semibold">{money(autoAssessment.net)}</p></div>
            <div><p className="text-muted-foreground">Payroll debt deductions</p><p className="font-semibold">{money(autoAssessment.payrollDebt)}</p></div>
            <div><p className="text-muted-foreground">External repayments (lower bound)</p><p className="font-semibold">{money(autoAssessment.externalDebtLowerBound)}</p></div>
            <div><p className="text-muted-foreground">Estimated living expenses</p><p className="font-semibold">{money(autoAssessment.estimatedMonthlyExpenses)}</p></div>
            <div><p className="text-muted-foreground">Extraction quality</p><p className="font-semibold">{autoAssessment.extractionQualityPercent == null ? "Unknown" : `${autoAssessment.extractionQualityPercent}%`}</p></div>
          </div>
          {!!autoAssessment.issues?.length && (
            <p className="text-xs text-muted-foreground">Review flags: {autoAssessment.issues.join(", ")}</p>
          )}
        </div>
      ) : (
        <div className="rounded-lg border border-amber-500/30 bg-amber-500/5 p-3 text-sm text-muted-foreground">
          {automatic?.current && automatic.assessment?.documentReviewPending
            ? "Automatic extraction is current but preliminary. It is not used for affordability calculations until document review is complete."
            : automatic?.retryPending
              ? "Automatic extraction is awaiting document-security evidence or a worker retry. No financial figures have been inferred."
              : "Automatic document analysis is not yet current. Staff can record figures after checking the borrower’s payslips and bank statement."}
        </div>
      )}

      {reviewStale && !review && (
        <p className="rounded-lg border border-amber-500/30 bg-amber-500/5 p-3 text-sm text-amber-800" role="status">
          The source documents changed after the previous review. Record a new assessment against the current valid documents.
        </p>
      )}

      {review && (
        <div className="rounded-lg border border-border/60 p-4 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <p className="font-medium text-sm">Latest staff-reviewed assessment</p>
            <Badge variant="outline">Manually verified</Badge>
            <Badge variant={review.sourceScanStatus === "clean" ? "secondary" : "outline"}>
              {review.sourceScanStatus === "clean" ? "Source scan clean" : review.sourceScanStatus === "partial" ? "Partial scan evidence" : "Source scan not recorded"}
            </Badge>
          </div>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-sm">
            <div><p className="text-muted-foreground">Gross salary</p><p className="font-semibold">{money(review.grossSalary)}</p></div>
            <div><p className="text-muted-foreground">Take-home pay</p><p className="font-semibold">{money(review.netSalary)}</p></div>
            <div><p className="text-muted-foreground">Payroll deductions</p><p className="font-semibold">{money(review.payrollDeductions)}</p></div>
            <div><p className="text-muted-foreground">External monthly repayments</p><p className="font-semibold">{money(review.externalMonthlyRepayments)}</p></div>
            <div><p className="text-muted-foreground">Estimated living expenses</p><p className="font-semibold">{money(review.estimatedMonthlyExpenses)}</p></div>
          </div>
          <p className="text-xs text-muted-foreground">
            Reviewed {new Date(review.reviewedAt).toLocaleString()} · Source payslips and bank statement are recorded in the audit trail.
          </p>
          {review.sourceScanStatus !== "clean" && (
            <p className="text-xs text-amber-700">
              Human review does not certify malware status. These source documents have not all received a clean automated scan.
            </p>
          )}
        </div>
      )}

      {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
      {savedMessage && <p className="text-sm text-emerald-700" role="status">{savedMessage}</p>}

      <form onSubmit={submit} className="space-y-3 border-t border-border/60 pt-4">
        <div>
          <h3 className="font-medium text-sm">Record staff-reviewed figures</h3>
          <p className="text-xs text-muted-foreground">
            Enter the totals exactly as shown on the three valid payslips. Use the bank statement to identify external monthly loan repayments. All four source documents must have current clean malware scans. Blank bank figures remain unknown, not zero.
          </p>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
          <label className="text-sm space-y-1">
            <span>Gross monthly salary (K)</span>
            <Input inputMode="decimal" type="number" min="0.01" step="0.01" value={gross} onChange={(e) => setGross(e.target.value)} required />
          </label>
          <label className="text-sm space-y-1">
            <span>Net take-home pay (K)</span>
            <Input inputMode="decimal" type="number" min="0.01" step="0.01" value={net} onChange={(e) => setNet(e.target.value)} required />
          </label>
          <label className="text-sm space-y-1">
            <span>Total payslip deductions (K)</span>
            <Input inputMode="decimal" type="number" min="0" step="0.01" value={payrollDeductions} onChange={(e) => setPayrollDeductions(e.target.value)} required />
          </label>
          <label className="text-sm space-y-1">
            <span>External monthly loan repayments (K)</span>
            <Input inputMode="decimal" type="number" min="0" step="0.01" value={externalRepayments} onChange={(e) => setExternalRepayments(e.target.value)} placeholder="Leave blank if unknown" />
          </label>
          <label className="text-sm space-y-1">
            <span>Estimated monthly living expenses (K)</span>
            <Input inputMode="decimal" type="number" min="0" step="0.01" value={monthlyExpenses} onChange={(e) => setMonthlyExpenses(e.target.value)} placeholder="Optional" />
          </label>
        </div>
        <label className="block text-sm space-y-1">
          <span>Review notes (optional)</span>
          <Input value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={1000} placeholder="Record discrepancies or items requiring follow-up" />
        </label>
        <div className="flex flex-wrap items-center gap-3">
          <Button type="submit" disabled={busy || loading}>
            {busy ? "Saving review…" : "Save financial review"}
          </Button>
          <p className="text-xs text-muted-foreground">
            Requires three valid payslips, one valid bank statement, current clean malware scans and an MFA-protected admin session.
          </p>
        </div>
      </form>
      <p className="text-xs text-muted-foreground">
        Payroll deductions are already reflected in net take-home pay. The repayment calculator subtracts only separately identified external repayments, avoiding double-counting payroll deductions. This review is not a credit decision or lender consent.
      </p>
    </section>
  );
}
