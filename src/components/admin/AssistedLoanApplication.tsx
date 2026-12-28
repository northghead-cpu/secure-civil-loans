import { useCallback, useEffect, useRef, useState } from "react";
import { untypedDb } from "@/integrations/supabase/untyped";
import { useRBAC } from "@/hooks/useRBAC";
import { readAllRows } from "@/lib/readAllRows";
import { assistedLoanError, type AssistedBorrower, type AssistedProduct } from "@/lib/assistedLoan";
import { calculateLoan } from "@/services/loanCalculationService";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { toast } from "sonner";

export default function AssistedLoanApplication({ onSaved }: { onSaved: (id: string) => void }) {
  const { permissions } = useRBAC();
  const [borrowers, setBorrowers] = useState<AssistedBorrower[]>([]);
  const [products, setProducts] = useState<AssistedProduct[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [borrowerId, setBorrowerId] = useState("");
  const [productId, setProductId] = useState("");
  const [amount, setAmount] = useState("");
  const [term, setTerm] = useState("");
  const [method, setMethod] = useState("phone");
  const [consentedAt, setConsentedAt] = useState("");
  const [notes, setNotes] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const requestId = useRef(crypto.randomUUID());
  const allowed = permissions.canViewLoanApplications && permissions.canEditLoanApplications;
  const load = useCallback(async () => {
    setLoading(true); setFailed(false);
    try {
      const [customers, lenders] = await Promise.all([
        readAllRows<AssistedBorrower>((from, to) => untypedDb.from("profiles").select("user_id,full_name,nrc_number,kyc_status,account_status,net_salary").eq("account_status", "active").in("kyc_status", ["COMPLETED", "VERIFIED"]).order("user_id").range(from, to)),
        readAllRows<AssistedProduct>((from, to) => untypedDb.from("bank_products").select("id,bank_name,active,interest_rate,interest_rate_period,interest_calculation_method,min_term_months,rate_status,min_amount,max_amount,max_term_months").eq("active", true).order("id").range(from, to)),
      ]);
      setBorrowers(customers); setProducts(lenders);
    } catch { setFailed(true); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { if (allowed) void load(); }, [allowed, load]);
  if (!allowed) return null;
  const borrower = borrowers.find(b => b.user_id === borrowerId);
  const product = products.find(p => p.id === productId);
  const validation = assistedLoanError(borrower, product, Number(amount), Number(term));
  const change = (setter: (value: string) => void, value: string) => { setter(value); setConfirmed(false); requestId.current = crypto.randomUUID(); };
  const submit = async () => {
    const consentTime = new Date(consentedAt);
    if (saving || !allowed || validation || !confirmed || notes.trim().length < 10 || !Number.isFinite(consentTime.getTime()) || consentTime.getTime() > Date.now()) return;
    setSaving(true);
    try {
      const { data, error } = await untypedDb.rpc("create_assisted_application_handoff", {
        _user_id: borrowerId, _lender_product_id: productId, _requested_amount: Number(amount), _term_months: Number(term),
        _consent_method: method, _consented_at: consentTime.toISOString(), _consent_notes: notes.trim(), _confirmed: confirmed, _request_id: requestId.current,
      });
      if (error) throw error;
      if (typeof data !== "string") throw new Error("The saved application reference is missing.");
      toast.success("Manual application saved to the lender handoff queue.");
      onSaved(data);
    } catch (error) {
      const code = (error as { code?: string })?.code;
      toast.error(code === "PGRST202" ? "Manual applications are not enabled on this database yet." : (error as { message?: string })?.message || "Application could not be saved. Retry without changing the form.");
    } finally { setSaving(false); }
  };
  return <section aria-label="Manual borrower application" className="space-y-4 border-t border-border pt-5">
    <h2 className="text-xl font-display font-semibold">Create application for a borrower</h2>
    {failed ? <div role="alert">Borrowers and lenders could not load. <Button variant="outline" onClick={() => void load()}>Retry</Button></div> : loading ? <p role="status">Loading borrowers and lenders…</p> : <fieldset disabled={saving} className="space-y-4">
      <div className="grid gap-4 sm:grid-cols-2">
        <div><Label htmlFor="manual-borrower">Borrower</Label><select id="manual-borrower" className="w-full rounded-md border border-input bg-background p-2" value={borrowerId} onChange={e => change(setBorrowerId, e.target.value)}><option value="">Select borrower</option>{borrowers.map(b => <option key={b.user_id} value={b.user_id}>{b.full_name || "Unnamed borrower"} · {b.nrc_number || b.user_id}</option>)}</select></div>
        <div><Label htmlFor="manual-lender">Lender product</Label><select id="manual-lender" className="w-full rounded-md border border-input bg-background p-2" value={productId} onChange={e => change(setProductId, e.target.value)}><option value="">Select lender</option>{products.map(p => <option key={p.id} value={p.id}>{p.bank_name} · {p.interest_rate}% / {p.interest_rate_period === "monthly" ? "month" : "year"} ({p.interest_calculation_method === "flat" ? "flat" : "reducing balance"} · {p.rate_status ?? "unverified"})</option>)}</select></div>
        <div><Label htmlFor="manual-amount">Requested amount (ZMW)</Label><Input id="manual-amount" type="number" min="0.01" step="0.01" value={amount} onChange={e => change(setAmount, e.target.value)} /></div>
        <div><Label htmlFor="manual-term">Repayment term (months)</Label><Input id="manual-term" type="number" min="1" step="1" value={term} onChange={e => change(setTerm, e.target.value)} /></div>
      </div>
      {product && <p className="text-sm text-muted-foreground">Amount: K{product.min_amount?.toLocaleString()}–K{product.max_amount?.toLocaleString()} · Term: {product.min_term_months ?? 1}–{product.max_term_months} months · Pricing: {product.rate_status ?? "unverified"}</p>}
      {validation ? <p role="status" className="text-sm text-muted-foreground">{validation}</p> : <p className="font-medium">Estimated monthly repayment: K{calculateLoan({ principal: Number(amount), interestRate: product?.interest_rate ?? 0, interestRatePeriod: product?.interest_rate_period ?? "annual", interestCalculationMethod: product?.interest_calculation_method ?? "reducing_balance", termMonths: Number(term) }).monthlyRepayment.toFixed(2)}</p>}
      <div className="grid gap-4 sm:grid-cols-2">
        <div><Label htmlFor="manual-consent-method">Consent method</Label><select id="manual-consent-method" className="w-full rounded-md border border-input bg-background p-2" value={method} onChange={e => change(setMethod, e.target.value)}><option value="phone">Phone call</option><option value="verbal">Verbal conversation</option></select></div>
        <div><Label htmlFor="manual-consent-time">Consent date and time (local)</Label><Input id="manual-consent-time" type="datetime-local" value={consentedAt} onChange={e => change(setConsentedAt, e.target.value)} /></div>
      </div>
      <div><Label htmlFor="manual-consent-notes">Consent record</Label><textarea id="manual-consent-notes" className="w-full min-h-24 rounded-md border border-input bg-background p-2 text-sm" maxLength={2000} value={notes} onChange={e => change(setNotes, e.target.value)} /></div>
      <p className="text-sm text-muted-foreground">Record how you confirmed the borrower's identity and their agreement to this lender, amount, term and sharing identity, employment, income, verification results and supporting documents. This does not authorize payroll deductions or constitute loan approval.</p>
      <label className="flex items-start gap-2 text-sm"><Checkbox checked={confirmed} onCheckedChange={value => setConfirmed(value === true)} /><span>I confirmed the borrower's identity and recorded their verbal or phone consent to this selection and information sharing. I confirm these details before saving.</span></label>
      <Button disabled={saving || !!validation || !confirmed || notes.trim().length < 10 || !consentedAt || !Number.isFinite(new Date(consentedAt).getTime()) || new Date(consentedAt).getTime() > Date.now()} onClick={() => void submit()}>{saving ? "Saving application…" : "Confirm and create application"}</Button>
    </fieldset>}
  </section>;
}
