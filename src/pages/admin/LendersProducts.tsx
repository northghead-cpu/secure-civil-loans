import { useEffect, useState } from "react";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useRBAC } from "@/hooks/useRBAC";
import { supabase } from "@/integrations/supabase/client";
import { toast } from "sonner";
import { Plus, Edit, ToggleLeft, ToggleRight, Loader2 } from "lucide-react";

type ProductType = "loan_bank" | "loan_microfinance" | "salary_advance_microfinance";
const PRODUCT_TYPE_LABELS: Record<ProductType, string> = { loan_bank: "Loan — Bank", loan_microfinance: "Loan — Microfinance", salary_advance_microfinance: "Salary Advance — Microfinance" };
interface Product { id: string; bank_name: string; product_type: ProductType; interest_rate: number; interest_rate_period: "annual" | "monthly"; interest_calculation_method: "reducing_balance" | "flat"; min_term_months: number; rate_status: "unverified" | "indicative" | "partner_confirmed"; max_term_months: number; max_amount: number; min_amount: number; processing_days: number; active: boolean; }

const EMPTY_FORM = { lender: "", productType: "loan_bank" as ProductType, rate: "", ratePeriod: "annual" as "annual" | "monthly", calculationMethod: "reducing_balance" as "reducing_balance" | "flat", rateStatus: "unverified" as "unverified" | "indicative" | "partner_confirmed", minTerm: "1", minAmount: "", maxTerm: "", maxAmount: "", processingDays: "" };

const LendersProducts = () => {
  const { permissions, logAction } = useRBAC();
  const [products, setProducts] = useState<Product[]>([]);
  const [loading, setLoading] = useState(true);
  const [showModal, setShowModal] = useState(false);
  const [editingProduct, setEditingProduct] = useState<Product | null>(null);
  const [saving, setSaving] = useState(false);
  const [formData, setFormData] = useState(EMPTY_FORM);
  const canManageProducts = permissions.canManageLenderProducts;

  const loadProducts = async () => {
    setLoading(true);
    const { data, error } = await supabase.from("bank_products").select("id, bank_name, product_type, interest_rate, interest_rate_period, interest_calculation_method, min_term_months, rate_status, max_term_months, max_amount, min_amount, processing_days, active").order("bank_name");
    if (error) toast.error(`Failed to load loan products: ${error.message}`);
    else {
      const validProducts = (data ?? [])
        .filter((p) =>
          ["loan_bank", "loan_microfinance", "salary_advance_microfinance"].includes(p.product_type) &&
          ["annual", "monthly"].includes(p.interest_rate_period) &&
          ["reducing_balance", "flat"].includes(p.interest_calculation_method) &&
          ["unverified", "indicative", "partner_confirmed"].includes(p.rate_status),
        )
        .map((p) => ({
          ...p,
          product_type: p.product_type as ProductType,
          interest_rate_period: p.interest_rate_period as "annual" | "monthly",
          interest_calculation_method: p.interest_calculation_method as "reducing_balance" | "flat",
          rate_status: p.rate_status as "unverified" | "indicative" | "partner_confirmed",
        }));
      setProducts(validProducts);
    }
    setLoading(false);
  };

  useEffect(() => { void loadProducts(); }, []);

  const openAddModal = () => {
    if (!canManageProducts) return toast.error("You do not have permission to manage lender products");
    setEditingProduct(null);
    setFormData(EMPTY_FORM);
    setShowModal(true);
  };

  const openEditModal = (product: Product) => {
    if (!canManageProducts) return toast.error("You do not have permission to manage lender products");
    setEditingProduct(product);
    setFormData({ lender: product.bank_name, productType: product.product_type, rate: String(product.interest_rate), ratePeriod: product.interest_rate_period, calculationMethod: product.interest_calculation_method, rateStatus: product.rate_status, minTerm: String(product.min_term_months), minAmount: String(product.min_amount), maxTerm: String(product.max_term_months), maxAmount: String(product.max_amount), processingDays: String(product.processing_days) });
    setShowModal(true);
  };

  const toggleProductStatus = async (product: Product) => {
    if (!canManageProducts) return toast.error("You do not have permission to manage lender products");
    const nextActive = !product.active;
    const { data, error } = await supabase.from("bank_products").update({ active: nextActive }).eq("id", product.id).select("id, active").single();
    if (error) return toast.error(`Failed to update product status: ${error.message}`);
    if (!data) return toast.error("Product status could not be confirmed. Refresh and try again.");
    try {
      await logAction("toggle_product_status", product.id, "bank_products", { active: product.active }, { active: data.active });
    } catch {
      toast.warning("Product status changed, but the audit confirmation could not be recorded. Check audit logs.");
    }
    setProducts((prev) => prev.map((p) => p.id === product.id ? { ...p, active: data.active } : p));
    toast.success(`Product ${data.active ? "activated" : "paused"}`);
  };

  const handleSave = async () => {
    if (!canManageProducts) return toast.error("You do not have permission to manage lender products");
    const rate = Number(formData.rate);
    const minAmount = Number(formData.minAmount);
    const maxAmount = Number(formData.maxAmount);
    const minTerm = Number(formData.minTerm);
    const maxTerm = Number(formData.maxTerm);
    const processingDays = Number(formData.processingDays || 0);

    if (!formData.lender.trim() ||
      !Number.isFinite(rate) || rate <= 0 ||
      !Number.isFinite(minAmount) || minAmount < 0 ||
      !Number.isFinite(maxAmount) || maxAmount <= minAmount ||
      !Number.isInteger(minTerm) || minTerm <= 0 ||
      !Number.isInteger(maxTerm) || maxTerm < minTerm ||
      !Number.isInteger(processingDays) || processingDays < 0) {
      toast.error("Enter valid lender, rate, amount, term and processing values");
      return;
    }

    setSaving(true);
    try {
      const payload = {
        bank_name: formData.lender.trim(),
        product_type: formData.productType,
        interest_rate: rate,
        interest_rate_period: formData.ratePeriod,
        interest_calculation_method: formData.calculationMethod,
        min_term_months: minTerm,
        rate_status: formData.rateStatus,
        min_amount: minAmount,
        max_amount: maxAmount,
        max_term_months: maxTerm,
        processing_days: processingDays,
      };
      const result = editingProduct
        ? await supabase.from("bank_products").update(payload).eq("id", editingProduct.id).select().single()
        : await supabase.from("bank_products").insert({ ...payload, active: true }).select().single();

      if (result.error) {
        toast.error(`Failed to save loan product: ${result.error.message}`);
        return;
      }

      try {
        await logAction(
          editingProduct ? "update_product" : "add_product",
          result.data.id,
          "bank_products",
          editingProduct,
          result.data,
        );
      } catch {
        // The product write has already succeeded. Do not misreport it as failed
        // because a secondary audit-log request failed; database audit triggers remain authoritative.
        toast.warning("Product saved, but the audit confirmation could not be recorded. Check audit logs.");
      }

      toast.success(editingProduct ? "Product updated" : "Product added");
      setShowModal(false);
      await loadProducts();
    } catch {
      toast.error("An unexpected error occurred while saving the product. Please try again.");
    } finally {
      setSaving(false);
    }
  };

  return <div className="space-y-6 max-w-7xl">
    <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3"><div><h1 className="text-2xl font-display font-bold text-foreground">Loan Products</h1><p className="text-sm text-muted-foreground">Manage verified bank, microfinance and salary advance products</p></div>{canManageProducts && <Button onClick={openAddModal}><Plus className="w-4 h-4 mr-1" /> Add Product</Button>}</div>
    <Card><CardContent className="p-0 overflow-x-auto">{loading ? <div className="p-10 flex justify-center"><Loader2 className="h-6 w-6 animate-spin" /></div> : <Table><TableHeader><TableRow><TableHead>Lender</TableHead><TableHead>Product Type</TableHead><TableHead>Rate model</TableHead><TableHead className="hidden sm:table-cell">Min Amount</TableHead><TableHead className="hidden sm:table-cell">Max Term</TableHead><TableHead className="hidden md:table-cell">Max Amount</TableHead><TableHead>Status</TableHead>{canManageProducts && <TableHead className="text-right">Actions</TableHead>}</TableRow></TableHeader><TableBody>{products.map((p) => <TableRow key={p.id}><TableCell className="font-medium">{p.bank_name}</TableCell><TableCell><Badge variant="outline">{PRODUCT_TYPE_LABELS[p.product_type] ?? "Unclassified"}</Badge></TableCell><TableCell>{p.interest_rate}% / {p.interest_rate_period === "monthly" ? "month" : "year"} · {p.interest_calculation_method === "flat" ? "flat" : "reducing"}<div className="text-xs text-muted-foreground">{p.rate_status.replace("_", " ")}</div></TableCell><TableCell className="hidden sm:table-cell">K{p.min_amount.toLocaleString()}</TableCell><TableCell className="hidden sm:table-cell">{p.max_term_months} months</TableCell><TableCell className="hidden md:table-cell">K{p.max_amount.toLocaleString()}</TableCell><TableCell><Badge className={p.active ? "bg-success/10 text-success" : "bg-muted text-muted-foreground"}>{p.active ? "active" : "paused"}</Badge></TableCell>{canManageProducts && <TableCell className="text-right"><div className="flex gap-1 justify-end"><Button size="sm" variant="ghost" onClick={() => openEditModal(p)}><Edit className="h-4 w-4" /></Button><Button size="sm" variant="ghost" onClick={() => toggleProductStatus(p)}>{p.active ? <ToggleRight className="h-4 w-4 text-success" /> : <ToggleLeft className="h-4 w-4 text-muted-foreground" />}</Button></div></TableCell>}</TableRow>)}{products.length === 0 && <TableRow><TableCell colSpan={canManageProducts ? 8 : 7} className="text-center py-10 text-muted-foreground">No verified loan products have been added yet.</TableCell></TableRow>}</TableBody></Table>}</CardContent></Card>
    <Dialog open={showModal} onOpenChange={setShowModal}><DialogContent className="sm:max-w-[500px]"><DialogHeader><DialogTitle>{editingProduct ? "Edit Loan Product" : "Add New Loan Product"}</DialogTitle></DialogHeader><div className="space-y-4 py-4"><div className="space-y-2"><Label htmlFor="productType">Product Type *</Label><Select value={formData.productType} onValueChange={(value: ProductType) => setFormData((p) => ({ ...p, productType: value }))}><SelectTrigger id="productType"><SelectValue placeholder="Select product type" /></SelectTrigger><SelectContent><SelectItem value="loan_bank">Loan — Bank</SelectItem><SelectItem value="loan_microfinance">Loan — Microfinance</SelectItem><SelectItem value="salary_advance_microfinance">Salary Advance — Microfinance</SelectItem></SelectContent></Select></div><div className="space-y-2"><Label htmlFor="lender">Lender Name *</Label><Input id="lender" value={formData.lender} onChange={(e) => setFormData((p) => ({ ...p, lender: e.target.value }))} /></div><div className="grid grid-cols-2 gap-4"><div className="space-y-2"><Label htmlFor="rate">Interest Rate (%) *</Label><Input id="rate" type="number" min="0.01" step="0.01" value={formData.rate} onChange={(e) => setFormData((p) => ({ ...p, rate: e.target.value }))} /></div><div className="space-y-2"><Label htmlFor="processingDays">Processing Days</Label><Input id="processingDays" type="number" min="0" step="1" value={formData.processingDays} onChange={(e) => setFormData((p) => ({ ...p, processingDays: e.target.value }))} /></div></div><div className="grid grid-cols-2 gap-4"><div className="space-y-2"><Label htmlFor="ratePeriod">Rate Period</Label><Select value={formData.ratePeriod} onValueChange={(value: "annual" | "monthly") => setFormData((p) => ({ ...p, ratePeriod: value }))}><SelectTrigger id="ratePeriod"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="annual">Per annum</SelectItem><SelectItem value="monthly">Per month</SelectItem></SelectContent></Select></div><div className="space-y-2"><Label htmlFor="calculationMethod">Calculation Method</Label><Select value={formData.calculationMethod} onValueChange={(value: "reducing_balance" | "flat") => setFormData((p) => ({ ...p, calculationMethod: value }))}><SelectTrigger id="calculationMethod"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="reducing_balance">Reducing balance</SelectItem><SelectItem value="flat">Flat rate</SelectItem></SelectContent></Select></div></div><div className="space-y-2"><Label htmlFor="rateStatus">Pricing Verification</Label><Select value={formData.rateStatus} onValueChange={(value: "unverified" | "indicative" | "partner_confirmed") => setFormData((p) => ({ ...p, rateStatus: value }))}><SelectTrigger id="rateStatus"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="unverified">Unverified</SelectItem><SelectItem value="indicative">Indicative</SelectItem><SelectItem value="partner_confirmed">Partner confirmed</SelectItem></SelectContent></Select></div><div className="grid grid-cols-2 gap-4"><div className="space-y-2"><Label htmlFor="minTerm">Minimum Term (months) *</Label><Input id="minTerm" type="number" min="1" step="1" value={formData.minTerm} onChange={(e) => setFormData((p) => ({ ...p, minTerm: e.target.value }))} /></div><div className="space-y-2"><Label htmlFor="maxTerm">Maximum Term (months) *</Label><Input id="maxTerm" type="number" min="1" step="1" value={formData.maxTerm} onChange={(e) => setFormData((p) => ({ ...p, maxTerm: e.target.value }))} /></div></div><div className="grid grid-cols-2 gap-4"><div className="space-y-2"><Label htmlFor="minAmount">Minimum Amount *</Label><Input id="minAmount" type="number" min="0" step="100" value={formData.minAmount} onChange={(e) => setFormData((p) => ({ ...p, minAmount: e.target.value }))} /></div><div className="space-y-2"><Label htmlFor="maxAmount">Maximum Amount *</Label><Input id="maxAmount" type="number" min="0" step="100" value={formData.maxAmount} onChange={(e) => setFormData((p) => ({ ...p, maxAmount: e.target.value }))} /></div></div><p className="text-xs text-muted-foreground">Select the classification carefully. Compare Loans uses this classification to place verified products in the correct borrower section.</p></div><DialogFooter><Button variant="outline" onClick={() => setShowModal(false)}>Cancel</Button><Button onClick={handleSave} disabled={saving}>{saving ? "Saving..." : editingProduct ? "Update Product" : "Add Product"}</Button></DialogFooter></DialogContent></Dialog>
  </div>;
};

export default LendersProducts;
