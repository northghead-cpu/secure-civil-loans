import { useState } from "react";
import HandoffQueue from "@/components/admin/HandoffQueue";
import LegacyApplications from "./LegacyApplications";
import AssistedLoanApplication from "@/components/admin/AssistedLoanApplication";
import { useRBAC } from "@/hooks/useRBAC";
import { useSearchParams } from "react-router-dom";
import { Button } from "@/components/ui/button";

export default function UsersApplications() {
  const [view, setView] = useState<"current" | "legacy" | "manual">("current");
  const { permissions } = useRBAC();
  const [, setParams] = useSearchParams();
  const canCreate =
    permissions.canViewLoanApplications && permissions.canEditLoanApplications;

  return (
    <main className="space-y-5">
      <div className="flex flex-wrap gap-3">
        <Button
          variant={view === "current" ? "default" : "outline"}
          onClick={() => setView("current")}
        >
          Current lender handoffs
        </Button>
        <Button
          variant={view === "legacy" ? "default" : "outline"}
          onClick={() => setView("legacy")}
        >
          Application records
        </Button>
        {canCreate && (
          <Button
            variant={view === "manual" ? "default" : "outline"}
            onClick={() => setView("manual")}
          >
            Create borrower application
          </Button>
        )}
      </div>
      {view === "legacy" ? (
        <LegacyApplications />
      ) : view === "manual" && canCreate ? (
        <AssistedLoanApplication
          onSaved={(id, kind) => {
            if (kind === "draft") {
              setParams({});
              setView("legacy");
            } else {
              setParams({ id });
              setView("current");
            }
          }}
        />
      ) : (
        <HandoffQueue />
      )}
    </main>
  );
}
