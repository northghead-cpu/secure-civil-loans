import { describe, expect, it } from "vitest";
import { mergePermissions, ROLE_LABELS, ROLE_PERMISSIONS } from "@/hooks/useRBAC";

describe("staff RBAC operating model", () => {
  it("limits user and role administration to Super Administrators", () => {
    expect(ROLE_PERMISSIONS.super_admin.canManageUsers).toBe(true);
    expect(ROLE_PERMISSIONS.super_admin.canAssignRoles).toBe(true);
    for (const role of ["admin", "data_entry_team", "compliance_team"] as const) {
      expect(ROLE_PERMISSIONS[role].canManageUsers).toBe(false);
      expect(ROLE_PERMISSIONS[role].canAssignRoles).toBe(false);
      expect(ROLE_PERMISSIONS[role].canDeactivateUsers).toBe(false);
    }
  });

  it("gives both existing Customer Support assignments the same processing scope", () => {
    expect(ROLE_LABELS.admin).toBe("Customer Support");
    expect(ROLE_LABELS.data_entry_team).toBe("Customer Support");
    expect(ROLE_PERMISSIONS.data_entry_team).toEqual(ROLE_PERMISSIONS.admin);
    expect(ROLE_PERMISSIONS.admin.canViewLoanApplications).toBe(true);
    expect(ROLE_PERMISSIONS.admin.canEditLoanApplications).toBe(true);
    expect(ROLE_PERMISSIONS.admin.canUploadDocuments).toBe(true);
    expect(ROLE_PERMISSIONS.admin.canApproveChanges).toBe(false);
    expect(ROLE_PERMISSIONS.admin.canManageLenderProducts).toBe(false);
    expect(ROLE_PERMISSIONS.admin.canViewFinancials).toBe(false);
  });


  it("allows the database-supported Customer Support and Compliance combination", () => {
    expect(mergePermissions(["admin", "data_entry_team"]).canEditLoanApplications).toBe(true);
    const combined = mergePermissions(["admin", "compliance_team"]);
    expect(combined.canEditProfiles).toBe(true);
    expect(combined.canUploadDocuments).toBe(true);
    expect(combined.canApproveChanges).toBe(true);
    expect(combined.canManageUsers).toBe(false);
    expect(combined.canAssignRoles).toBe(false);
    expect(mergePermissions(["data_entry_team", "compliance_team"]).canEditProfiles).toBe(true);
  });

  it("still fails closed when operational staff are combined with a privileged role", () => {
    const conflicting = mergePermissions(["admin", "super_admin"]);
    expect(conflicting.canViewLoanApplications).toBe(false);
    expect(conflicting.canApproveChanges).toBe(false);
    expect(conflicting.canManageUsers).toBe(false);
    expect(mergePermissions(["compliance_team", "super_user"]).canEditProfiles).toBe(false);
  });

  it("keeps KYC decisions and audit review with Compliance", () => {
    expect(ROLE_LABELS.compliance_team).toBe("Compliance Officer");
    expect(ROLE_PERMISSIONS.compliance_team.canViewProfiles).toBe(true);
    expect(ROLE_PERMISSIONS.compliance_team.canViewLoanApplications).toBe(true);
    expect(ROLE_PERMISSIONS.compliance_team.canViewAuditLogs).toBe(true);
    expect(ROLE_PERMISSIONS.compliance_team.canApproveChanges).toBe(true);
    expect(ROLE_PERMISSIONS.compliance_team.canEditLoanApplications).toBe(false);
    expect(ROLE_PERMISSIONS.compliance_team.canManageUsers).toBe(false);
  });

  it("keeps operational business administration out of Customer Support and Compliance", () => {
    for (const role of ["admin", "data_entry_team", "compliance_team"] as const) {
      expect(ROLE_PERMISSIONS[role].canManageLenderProducts).toBe(false);
      expect(ROLE_PERMISSIONS[role].canManageCommissions).toBe(false);
      expect(ROLE_PERMISSIONS[role].canViewFinancials).toBe(false);
      expect(ROLE_PERMISSIONS[role].canManagePayouts).toBe(false);
      expect(ROLE_PERMISSIONS[role].canManageAutomations).toBe(false);
      expect(ROLE_PERMISSIONS[role].canChangeSystemSettings).toBe(false);
    }
  });
});
