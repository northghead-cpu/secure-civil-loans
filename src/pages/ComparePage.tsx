import { useEffect, useMemo, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { Helmet } from "react-helmet-async";
import { motion } from "framer-motion";
import Navbar from "@/components/Navbar";
import Footer from "@/components/Footer";
import LenderHandoffModal, {
  type HandoffOffer,
} from "@/components/LenderHandoffModal";
import OfferCalculator from "@/components/OfferCalculator";
import AssistedFinancialReview from "@/components/admin/AssistedFinancialReview";
import { calculateLoan } from "@/services/loanCalculationService";
import { LampContainer } from "@/components/ui/lamp";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ArrowRight, CheckCircle2, Info, Loader2 } from "lucide-react";
import { useAuth } from "@/hooks/useAuth";
import { useRBAC } from "@/hooks/useRBAC";
import { supabase } from "@/integrations/supabase/client";

type ProductType =
  "loan_bank" | "loan_microfinance" | "salary_advance_microfinance";
interface LoanOffer extends HandoffOffer {
  processingTime?: string;
  ratePeriod: "annual" | "monthly";
  calculationMethod: "reducing_balance" | "flat";
  rateStatus: "unverified" | "indicative" | "partner_confirmed";
  productType: ProductType;
}
interface BankProduct {
  id: string;
  bank_name: string;
  product_type: ProductType;
  interest_rate: number;
  interest_rate_period: "annual" | "monthly";
  interest_calculation_method: "reducing_balance" | "flat";
  min_term_months: number;
  rate_status: "unverified" | "indicative" | "partner_confirmed";
  min_amount: number;
  max_amount: number;
  max_term_months: number;
  processing_days: number;
}
const PRODUCT_TYPE_LABELS: Record<ProductType, string> = {
  loan_bank: "Bank",
  loan_microfinance: "Microfinance",
  salary_advance_microfinance: "Salary Advance — Microfinance",
};

const ComparePage = () => {
  const [searchParams] = useSearchParams();
  const staffBorrowerId = searchParams.get("staff_borrower");
  const staffMode = Boolean(staffBorrowerId);
  const requestedAmount = Number(searchParams.get("amount"));
  const requestedTerm = Number(searchParams.get("term"));
  const [amount, setAmount] = useState([
    Number.isFinite(requestedAmount) && requestedAmount > 0
      ? requestedAmount
      : 100000,
  ]);
  const [sortBy, setSortBy] = useState("rate");
  const [termFilter, setTermFilter] = useState(
    Number.isInteger(requestedTerm) && requestedTerm > 0
      ? String(requestedTerm)
      : "all",
  );
  const [providerFilter, setProviderFilter] = useState("all");
  const [selectedOffer, setSelectedOffer] = useState<LoanOffer | null>(null);
  const [products, setProducts] = useState<BankProduct[]>([]);
  const [productsLoading, setProductsLoading] = useState(true);
  const [productsError, setProductsError] = useState<string | null>(null);
  const [income, setIncome] = useState<{
    netSalary: number | null;
    deductions: number | null;
  }>({ netSalary: null, deductions: null });
  const [comparisonBorrowerName, setComparisonBorrowerName] = useState<string | null>(null);
  const navigate = useNavigate();
  const { user, profile, loading, profileLoading, refreshProfile } = useAuth();
  const { hasRole, loading: rbacLoading } = useRBAC();
  const [accessCheckComplete, setAccessCheckComplete] = useState(false);

  useEffect(() => {
    let cancelled = false;
    if (loading || rbacLoading) return;
    if (!user) {
      navigate("/login?next=%2Fcompare", { replace: true });
      return;
    }
    const checkKycAccess = async () => {
      try {
        const isAdmin =
          hasRole("super_admin") || hasRole("admin") || hasRole("super_user");

        if (staffMode) {
          if (!isAdmin || !staffBorrowerId) {
            setProductsError("Staff-assisted comparisons require an authorized admin session.");
            setAccessCheckComplete(true);
            return;
          }
          const { data: borrowerProfile, error: borrowerError } = await supabase
            .from("profiles")
            .select("user_id,full_name,kyc_status,account_status")
            .eq("user_id", staffBorrowerId)
            .maybeSingle();
          if (cancelled) return;
          if (borrowerError) throw borrowerError;
          if (
            !borrowerProfile ||
            borrowerProfile.account_status !== "active" ||
            !["VERIFIED", "COMPLETED"].includes(borrowerProfile.kyc_status ?? "")
          ) {
            setProductsError("Only active borrowers with verified profiles can be compared.");
            setAccessCheckComplete(true);
            return;
          }
          setProductsError(null);
          setComparisonBorrowerName(borrowerProfile.full_name || "Verified borrower");
          setAccessCheckComplete(true);
          return;
        }

        const { data: latestProfile, error: profileError } = await supabase
          .from("profiles")
          .select("kyc_status")
          .eq("user_id", user.id)
          .maybeSingle();
        if (cancelled) return;
        if (profileError) throw profileError;
        const status = latestProfile?.kyc_status;
        if (!isAdmin && status !== "VERIFIED" && status !== "COMPLETED") {
          navigate("/apply", { replace: true });
          return;
        }
        void refreshProfile().catch(() => undefined);
        setAccessCheckComplete(true);
      } catch {
        if (!cancelled) {
          setProductsError(
            staffMode
              ? "We couldn't verify the selected borrower's profile. Please refresh and try again."
              : "We couldn't verify your profile status. Please refresh and try again.",
          );
          setAccessCheckComplete(true);
        }
      }
    };
    void checkKycAccess();
    return () => {
      cancelled = true;
    };
  }, [user, loading, rbacLoading, refreshProfile, hasRole, navigate, staffMode, staffBorrowerId]);

  useEffect(() => {
    if (!user) return;
    let cancelled = false;
    const loadProducts = async () => {
      setProductsLoading(true);
      setProductsError((current) =>
        current?.includes("profile") || current?.includes("admin session")
          ? current
          : null,
      );
      const { data, error } = await supabase
        .from("bank_products")
        .select(
          "id, bank_name, product_type, interest_rate, interest_rate_period, interest_calculation_method, min_term_months, rate_status, min_amount, max_amount, max_term_months, processing_days",
        )
        .eq("active", true)
        .order("interest_rate", { ascending: true });
      if (cancelled) return;
      if (error) {
        setProductsError("We couldn't load current lender offers. Please try again.");
        setProducts([]);
      } else {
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
      setProductsLoading(false);
    };
    void loadProducts();
    return () => {
      cancelled = true;
    };
  }, [user]);

  useEffect(() => {
    if (staffMode) return;
    const incomeUserId = user?.id;
    const eligible =
      profile?.kyc_status === "VERIFIED" || profile?.kyc_status === "COMPLETED";
    if (!user || !incomeUserId || !accessCheckComplete || !eligible) return;
    let cancelled = false;
    const loadVerifiedIncome = async () => {
      const { data } = await supabase
        .from("loan_applications")
        .select("net_salary, deductions, created_at")
        .eq("user_id", incomeUserId)
        .eq("verification_passed", true)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (!cancelled && data) {
        setIncome({ netSalary: data.net_salary, deductions: data.deductions });
      }
    };
    void loadVerifiedIncome();
    return () => {
      cancelled = true;
    };
  }, [user, profile?.kyc_status, staffMode, accessCheckComplete]);

  const matchesFilters = (p: BankProduct) => {
    const min = p.min_amount ?? 0;
    const max = p.max_amount ?? Number.MAX_SAFE_INTEGER;
    const maxTerm = p.max_term_months ?? 0;
    const minTerm = p.min_term_months ?? 1;
    const requested = termFilter === "all" ? maxTerm : Number(termFilter);
    return (
      Number.isFinite(amount[0]) &&
      amount[0] > 0 &&
      amount[0] >= min &&
      amount[0] <= max &&
      maxTerm >= requested &&
      requested >= minTerm
    );
  };

  const makeOffer = (p: BankProduct): LoanOffer => {
    const term =
      termFilter === "all" ? (p.max_term_months ?? 0) : Number(termFilter);
    const rate = p.interest_rate ?? 0;
    const ratePeriod = p.interest_rate_period ?? "annual";
    const calculationMethod = p.interest_calculation_method ?? "reducing_balance";
    const rateStatus = p.rate_status ?? "unverified";
    const calculation = calculateLoan({
      principal: amount[0],
      interestRate: rate,
      interestRatePeriod: ratePeriod,
      interestCalculationMethod: calculationMethod,
      termMonths: term,
      takeHomePay: income.netSalary,
      existingDeductions: income.deductions,
    });
    return {
      id: p.id,
      lender: p.bank_name || "Participating financial institution",
      rate,
      ratePeriod,
      calculationMethod,
      rateStatus,
      maxAmount: p.max_amount ?? 0,
      term,
      monthlyPayment: calculation.monthlyRepayment,
      totalCost: calculation.totalRepayment,
      processingTime:
        p.processing_days != null
          ? `${p.processing_days} business day${p.processing_days === 1 ? "" : "s"}`
          : undefined,
      productType: p.product_type,
    };
  };

  const offers = useMemo<LoanOffer[]>(
    () =>
      products
        .filter((p) => p.product_type !== "salary_advance_microfinance")
        .filter((p) => {
          const sectionMatches =
            providerFilter === "all" ||
            (providerFilter === "bank" && p.product_type === "loan_bank") ||
            (providerFilter === "microfinance" &&
              p.product_type === "loan_microfinance");
          return sectionMatches && matchesFilters(p);
        })
        .map(makeOffer),
    [products, amount, termFilter, providerFilter, income],
  );
  const salaryAdvanceOffers = useMemo<LoanOffer[]>(
    () =>
      products
        .filter(
          (p) =>
            p.product_type === "salary_advance_microfinance" &&
            matchesFilters(p),
        )
        .map(makeOffer),
    [products, amount, termFilter, income],
  );
  const sortedOffers = (items: LoanOffer[]) =>
    [...items].sort((a, b) =>
      sortBy === "rate"
        ? (a.rate * (a.ratePeriod === "monthly" ? 12 : 1)) -
          (b.rate * (b.ratePeriod === "monthly" ? 12 : 1))
        : sortBy === "monthly"
          ? a.monthlyPayment - b.monthlyPayment
          : a.totalCost - b.totalCost,
    );

  const renderOffers = (
    items: LoanOffer[],
    emptyTitle: string,
    emptyDescription: string,
  ) => {
    const filtered = sortedOffers(items);
    return filtered.length === 0 ? (
      <motion.div className="rounded-2xl border border-border/60 bg-card p-8 sm:p-12 text-center card-elevated">
        <div className="mx-auto mb-5 flex h-12 w-12 items-center justify-center rounded-full bg-primary/10">
          <Info className="h-6 w-6 text-primary" />
        </div>
        <Badge variant="outline" className="mb-4">
          Participating lender products
        </Badge>
        <h2 className="text-2xl font-display font-semibold text-foreground">
          {emptyTitle}
        </h2>
        <p className="mx-auto mt-3 max-w-xl text-muted-foreground leading-relaxed">
          {emptyDescription}
        </p>
        <div className="mx-auto mt-5 inline-flex items-center gap-2 rounded-full border border-border/60 bg-background px-3 py-1.5 text-sm text-muted-foreground">
          <CheckCircle2 className="h-4 w-4 text-primary" />
          {staffMode ? "Borrower profile verified" : "Your profile is verified"}
        </div>
      </motion.div>
    ) : (
      <div className="space-y-4">
        {filtered.map((offer) => (
          <motion.div
            key={offer.id}
            className="bg-card rounded-xl p-6 border border-border/50 card-elevated"
          >
            <div className="flex flex-col lg:flex-row lg:items-center gap-6">
              <div className="flex-1">
                <div className="flex flex-wrap items-center gap-2 mb-2">
                  <h2 className="font-display font-semibold text-foreground text-base">
                    {offer.lender}
                  </h2>
                  <Badge variant="outline">
                    {PRODUCT_TYPE_LABELS[offer.productType]}
                  </Badge>
                </div>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                  {offer.processingTime && (
                    <span>Processing: {offer.processingTime}</span>
                  )}
                  {offer.rateStatus !== "partner_confirmed" && (
                    <span className="font-medium text-amber-700">
                      Indicative terms — lender confirmation pending
                    </span>
                  )}
                  <span>Maximum: K{offer.maxAmount.toLocaleString()}</span>
                </div>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-6 lg:gap-10 text-center">
                <div>
                  <p className="text-2xl font-display font-bold text-foreground">
                    {offer.rate}%
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {offer.ratePeriod === "monthly" ? "Monthly" : "Annual"} ·{" "}
                    {offer.calculationMethod === "flat" ? "Flat" : "Reducing balance"}
                  </p>
                </div>
                <div>
                  <p className="text-2xl font-display font-bold text-foreground">
                    {offer.term} mo
                  </p>
                  <p className="text-xs text-muted-foreground">Term</p>
                </div>
                <div className="col-span-2 sm:col-span-1">
                  <p className="text-sm font-medium text-muted-foreground">
                    Live calculation below
                  </p>
                </div>
              </div>
              {staffMode ? (
                <Badge variant="secondary">Comparison only</Badge>
              ) : (
                <Button onClick={() => setSelectedOffer(offer)}>
                  View offer <ArrowRight className="w-4 h-4" />
                </Button>
              )}
            </div>
            <OfferCalculator
              amount={amount[0]}
              rate={offer.rate}
              ratePeriod={offer.ratePeriod}
              calculationMethod={offer.calculationMethod}
              rateStatus={offer.rateStatus}
              termMonths={offer.term}
              takeHomePay={income.netSalary}
              existingDeductions={income.deductions}
            />
          </motion.div>
        ))}
      </div>
    );
  };

  if (
    loading ||
    profileLoading ||
    !user ||
    !accessCheckComplete ||
    productsLoading
  )
    return (
      <div className="min-h-screen bg-background flex items-center justify-center">
        <Loader2 className="w-8 h-8 animate-spin text-muted-foreground" />
      </div>
    );

  return (
    <div className="min-h-screen bg-background">
      <Helmet>
        <title>Compare Loan Options — Riverbanc</title>
        <meta
          name="description"
          content="Compare verified loans and salary advances from participating financial institutions through Riverbanc."
        />
        <link rel="canonical" href="https://www.riverbanc.co.zm/compare" />
      </Helmet>
      <Navbar />
      <main className="pt-24 pb-16">
        <LampContainer className="h-48 bg-background">
          <span />
        </LampContainer>
        <motion.div
          className="container mx-auto px-4 lg:px-8 mt-6"
          initial={{ opacity: 0, y: 16 }}
          animate={{ opacity: 1, y: 0 }}
        >
          <div className="max-w-3xl">
            {staffMode && (
              <Badge variant="outline" className="mb-3">
                Admin-assisted comparison
              </Badge>
            )}
            <h1 className="text-3xl md:text-4xl font-display font-bold text-foreground mb-2">
              {staffMode
                ? `Compare loan options for ${comparisonBorrowerName ?? "borrower"}`
                : "Compare Loan Options"}
            </h1>
            <p className="text-muted-foreground text-lg">
              {staffMode
                ? "Review the available lender products and repayment estimates on behalf of this verified borrower."
                : "Choose the type of borrowing you need, then compare available products and their repayment estimates from participating financial institutions."}
            </p>
            {staffMode && (
              <p className="mt-3 rounded-lg border border-border bg-muted/30 p-3 text-sm text-muted-foreground">
                Comparison only. This page does not create a lender handoff,
                record borrower consent or submit an application to a lender.
              </p>
            )}
          </div>
        </motion.div>
        <div className="container mx-auto px-4 lg:px-8 mt-6">
          {staffMode && staffBorrowerId && (
            <AssistedFinancialReview
              userId={staffBorrowerId}
              onFinancialsChange={setIncome}
            />
          )}
          <Tabs
            defaultValue="loans"
            onValueChange={() => {
              setProviderFilter("all");
              setTermFilter("all");
            }}
          >
            <TabsList className="grid w-full max-w-xl grid-cols-2 mb-6">
              <TabsTrigger value="loans">Loans</TabsTrigger>
              <TabsTrigger value="salary-advance">Salary Advance</TabsTrigger>
            </TabsList>
            <div className="bg-card rounded-xl p-6 border border-border/50 card-elevated mb-8">
              <div className="grid md:grid-cols-4 gap-6 items-end">
                <div>
                  <label className="text-sm font-medium text-foreground mb-2 block">
                    Amount: K{amount[0].toLocaleString()}
                  </label>
                  <Input
                    aria-label="Requested amount in ZMW"
                    type="number"
                    min="1"
                    step="1"
                    value={amount[0]}
                    onChange={(event) => setAmount([Number(event.target.value)])}
                  />
                  <p className="mt-1 text-xs text-muted-foreground">
                    Enter the amount you need. Product limits are shown in each
                    offer.
                  </p>
                </div>
                <div>
                  <label className="text-sm font-medium text-foreground mb-2 block">
                    Term
                  </label>
                  <Select value={termFilter} onValueChange={setTermFilter}>
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">Product maximum term</SelectItem>
                      {Array.from(
                        {
                          length: Math.max(
                            1,
                            ...products.map((product) => product.max_term_months),
                          ),
                        },
                        (_, index) => (
                          <SelectItem key={index + 1} value={String(index + 1)}>
                            {index + 1} month{index ? "s" : ""}
                          </SelectItem>
                        ),
                      )}
                    </SelectContent>
                  </Select>
                </div>
                <div>
                  <label className="text-sm font-medium text-foreground mb-2 block">
                    Sort By
                  </label>
                  <Select value={sortBy} onValueChange={setSortBy}>
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="rate">Nominal Annual Rate</SelectItem>
                      <SelectItem value="monthly">Monthly Payment</SelectItem>
                      <SelectItem value="total">Total Cost</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <TabsContent value="loans" className="m-0">
                  <label className="text-sm font-medium text-foreground mb-2 block">
                    Provider
                  </label>
                  <Select
                    value={providerFilter}
                    onValueChange={setProviderFilter}
                  >
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">Banks & Microfinance</SelectItem>
                      <SelectItem value="bank">Banks only</SelectItem>
                      <SelectItem value="microfinance">
                        Microfinance only
                      </SelectItem>
                    </SelectContent>
                  </Select>
                </TabsContent>
                <TabsContent value="salary-advance" className="m-0">
                  <div className="rounded-lg border border-border/60 bg-muted/30 px-3 py-2 text-sm text-muted-foreground">
                    Microfinance institutions only
                  </div>
                </TabsContent>
              </div>
            </div>
            <TabsContent value="loans" className="m-0">
              {productsError ? (
                <div className="rounded-2xl border border-destructive/30 bg-destructive/5 p-8 text-center">
                  <Info className="h-6 w-6 mx-auto mb-3 text-destructive" />
                  <h2 className="text-xl font-display font-semibold">
                    Offers temporarily unavailable
                  </h2>
                  <p className="mt-2 text-sm text-muted-foreground">
                    {productsError}
                  </p>
                  <Button
                    variant="outline"
                    className="mt-5"
                    onClick={() => window.location.reload()}
                  >
                    Try again
                  </Button>
                </div>
              ) : (
                renderOffers(
                  offers,
                  "No matching loan offers yet",
                  "No participating bank or microfinance institution currently has a verified loan product matching this amount and term.",
                )
              )}
            </TabsContent>
            <TabsContent value="salary-advance" className="m-0">
              {productsError ? (
                <div className="rounded-2xl border border-destructive/30 bg-destructive/5 p-8 text-center">
                  <Info className="h-6 w-6 mx-auto mb-3 text-destructive" />
                  <h2 className="text-xl font-display font-semibold">
                    Offers temporarily unavailable
                  </h2>
                  <p className="mt-2 text-sm text-muted-foreground">
                    {productsError}
                  </p>
                  <Button
                    variant="outline"
                    className="mt-5"
                    onClick={() => window.location.reload()}
                  >
                    Try again
                  </Button>
                </div>
              ) : (
                renderOffers(
                  salaryAdvanceOffers,
                  "No salary advances available yet",
                  "No participating microfinance institution currently has a verified salary advance matching this amount and term.",
                )
              )}
            </TabsContent>
          </Tabs>
          <p className="mt-8 text-center text-xs text-muted-foreground">
            Riverbanc is a technology platform, not a bank or lender.
            Participating financial institutions provide the products and make
            lending decisions.
          </p>
        </div>
      </main>
      <Footer />
      {!staffMode && (
        <LenderHandoffModal
          open={Boolean(selectedOffer)}
          offer={selectedOffer}
          requestedAmount={amount[0]}
          onClose={() => setSelectedOffer(null)}
        />
      )}
    </div>
  );
};
export default ComparePage;
