import {
  createContext,
  useContext,
  useEffect,
  useState,
  ReactNode,
  useCallback,
} from "react";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/hooks/useAuth";

export type AppRole =
  | "admin"
  | "super_admin"
  | "super_user"
  | "compliance_team"
  | "data_entry_team"
  | "user";

export interface RBACPermissions {
  canViewProfiles: boolean;
  canEditProfiles: boolean;
  canEditProfileIdentity: boolean; // full_name, nrc_number only
  canEditProfileEmployment: boolean; // employer, employee_number, salary
  canEditLoanApplications: boolean;
  canExportData: boolean;
  canViewAuditLogs: boolean;
  canViewLoanApplications: boolean;
  canChangeSystemSettings: boolean;
  canManageUsers: boolean;
  canAssignRoles: boolean;
  canDeactivateUsers: boolean;
  canDeleteRecords: boolean;
  canApproveChanges: boolean;
  canUploadDocuments: boolean;

  // Admin capability model. These are intentionally separate from legacy
  // permissions so existing consumers can be migrated without changing
  // authorization semantics in one step.
  canManageLenderProducts: boolean;
  canManageCommissions: boolean;
  canViewFinancials: boolean;
  canManagePayouts: boolean;
  canManageAutomations: boolean;
  canManageRoles: boolean;
  canExportCustomerData: boolean;
  canPerformCreditChecks: boolean;
}

export const ROLE_PERMISSIONS: Record<AppRole, RBACPermissions> = {
  super_admin: {
    canViewProfiles: true, canEditProfiles: true, canEditProfileIdentity: true,
    canEditProfileEmployment: true, canEditLoanApplications: true, canExportData: true,
    canViewAuditLogs: true, canViewLoanApplications: true, canChangeSystemSettings: true,
    canManageUsers: true, canAssignRoles: true, canDeactivateUsers: true,
    canDeleteRecords: true, canApproveChanges: true, canUploadDocuments: true,
    canManageLenderProducts: true, canManageCommissions: true, canViewFinancials: true,
    canManagePayouts: true, canManageAutomations: true, canManageRoles: true,
    canExportCustomerData: true, canPerformCreditChecks: true,
  },
  // "admin" is the existing database role used for Customer Support.
  // "data_entry_team" is retained as a compatibility alias for existing staff.
  admin: {
    canViewProfiles: true, canEditProfiles: true, canEditProfileIdentity: true,
    canEditProfileEmployment: true, canEditLoanApplications: true, canExportData: false,
    canViewAuditLogs: false, canViewLoanApplications: true, canChangeSystemSettings: false,
    canManageUsers: false, canAssignRoles: false, canDeactivateUsers: false,
    canDeleteRecords: false, canApproveChanges: false, canUploadDocuments: true,
    canManageLenderProducts: false, canManageCommissions: false, canViewFinancials: false,
    canManagePayouts: false, canManageAutomations: false, canManageRoles: false,
    canExportCustomerData: false, canPerformCreditChecks: false,
  },
  super_user: {
    canViewProfiles: true, canEditProfiles: false, canEditProfileIdentity: false,
    canEditProfileEmployment: false, canEditLoanApplications: false, canExportData: false,
    canViewAuditLogs: false, canViewLoanApplications: true, canChangeSystemSettings: false,
    canManageUsers: false, canAssignRoles: false, canDeactivateUsers: false,
    canDeleteRecords: false, canApproveChanges: false, canUploadDocuments: false,
    canManageLenderProducts: false, canManageCommissions: false, canViewFinancials: false,
    canManagePayouts: false, canManageAutomations: false, canManageRoles: false,
    canExportCustomerData: false, canPerformCreditChecks: false,
  },
  compliance_team: {
    canViewProfiles: true, canEditProfiles: false, canEditProfileIdentity: false,
    canEditProfileEmployment: false, canEditLoanApplications: false, canExportData: false,
    canViewAuditLogs: true, canViewLoanApplications: true, canChangeSystemSettings: false,
    canManageUsers: false, canAssignRoles: false, canDeactivateUsers: false,
    canDeleteRecords: false, canApproveChanges: true, canUploadDocuments: false,
    canManageLenderProducts: false, canManageCommissions: false, canViewFinancials: false,
    canManagePayouts: false, canManageAutomations: false, canManageRoles: false,
    canExportCustomerData: false, canPerformCreditChecks: false,
  },
  data_entry_team: {
    canViewProfiles: true, canEditProfiles: true, canEditProfileIdentity: true,
    canEditProfileEmployment: true, canEditLoanApplications: true, canExportData: false,
    canViewAuditLogs: false, canViewLoanApplications: true, canChangeSystemSettings: false,
    canManageUsers: false, canAssignRoles: false, canDeactivateUsers: false,
    canDeleteRecords: false, canApproveChanges: false, canUploadDocuments: true,
    canManageLenderProducts: false, canManageCommissions: false, canViewFinancials: false,
    canManagePayouts: false, canManageAutomations: false, canManageRoles: false,
    canExportCustomerData: false, canPerformCreditChecks: false,
  },
  user: {
    canViewProfiles: true, canEditProfiles: false, canEditProfileIdentity: false,
    canEditProfileEmployment: false, canEditLoanApplications: false, canExportData: false,
    canViewAuditLogs: false, canViewLoanApplications: false, canChangeSystemSettings: false,
    canManageUsers: false, canAssignRoles: false, canDeactivateUsers: false,
    canDeleteRecords: false, canApproveChanges: false, canUploadDocuments: true,
    canManageLenderProducts: false, canManageCommissions: false, canViewFinancials: false,
    canManagePayouts: false, canManageAutomations: false, canManageRoles: false,
    canExportCustomerData: false, canPerformCreditChecks: false,
  },
};

// Fields that data_entry_team can edit
export const DATA_ENTRY_EDITABLE_FIELDS = ["full_name", "nrc_number", "employer", "employee_number", "salary"];

// Fields that super_user can edit on profiles
export const SUPER_USER_PROFILE_FIELDS = [
  "full_name",
  "nrc_number",
  "phone",
  "email",
  "employer",
  "employee_number",
  "salary",
];

interface RBACContextType {
  roles: AppRole[];
  permissions: RBACPermissions;
  loading: boolean;
  highestRole: AppRole | null;
  hasRole: (role: AppRole) => boolean;
  logAction: (
    action: string,
    recordId?: string,
    tableName?: string,
    oldValue?: unknown,
    newValue?: unknown,
  ) => Promise<void>;
}

const defaultPermissions: RBACPermissions = {
  canViewProfiles: false,
  canEditProfiles: false,
  canEditProfileIdentity: false,
  canEditProfileEmployment: false,
  canEditLoanApplications: false,
  canExportData: false,
  canViewAuditLogs: false,
  canViewLoanApplications: false,
  canChangeSystemSettings: false,
  canManageUsers: false,
  canAssignRoles: false,
  canDeactivateUsers: false,
  canDeleteRecords: false,
  canApproveChanges: false,
  canUploadDocuments: false,
  canManageLenderProducts: false,
  canManageCommissions: false,
  canViewFinancials: false,
  canManagePayouts: false,
  canManageAutomations: false,
  canManageRoles: false,
  canExportCustomerData: false,
  canPerformCreditChecks: false,
};

const RBACContext = createContext<RBACContextType>({
  roles: [],
  permissions: defaultPermissions,
  loading: true,
  highestRole: null,
  hasRole: () => false,
  logAction: async () => {},
});

const ROLE_PRIORITY: AppRole[] = [
  "super_admin",
  "admin",
  "super_user",
  "compliance_team",
  "data_entry_team",
  "user",
];

export function mergePermissions(roles: AppRole[]): RBACPermissions {
  // Customer Support's two legacy assignments are one operating role.
  // Any cross-functional staff-role combination fails closed to prevent
  // privilege accumulation (for example, Customer Support + Compliance).
  const staffGroups = new Set(
    roles
      .map((role) => {
        if (role === "admin" || role === "data_entry_team") return "customer_support";
        if (role === "user") return null;
        return role;
      })
      .filter((role): role is string => role !== null),
  );
  if (staffGroups.size > 1) return { ...defaultPermissions };

  const merged = { ...defaultPermissions };
  for (const role of roles) {
    const perms = ROLE_PERMISSIONS[role];
    if (!perms) continue;
    for (const key of Object.keys(merged) as (keyof RBACPermissions)[]) {
      if (perms[key]) merged[key] = true;
    }
  }
  return merged;
}

export const RBACProvider = ({ children }: { children: ReactNode }) => {
  const { user } = useAuth();
  const [roles, setRoles] = useState<AppRole[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;

    if (!user) {
      setRoles([]);
      setLoading(false);
      return () => {
        cancelled = true;
      };
    }

    // Fail closed during session changes: never expose the previous user's
    // permissions while the current user's role lookup is pending.
    setRoles([]);
    setLoading(true);

    const fetchRoles = async () => {
      try {
        const { data, error } = await supabase
          .from("user_roles")
          .select("role")
          .eq("user_id", user.id);

        if (error) throw error;

        const userRoles = (data?.map((r) => r.role) ?? []) as AppRole[];
        if (!cancelled) setRoles(userRoles);
      } catch {
        // A failed lookup grants no permissions and must not strand guards
        // in a permanent loading state.
        if (!cancelled) setRoles([]);
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void fetchRoles();
    return () => {
      cancelled = true;
    };
  }, [user]);

  const permissions = mergePermissions(roles);
  const highestRole = ROLE_PRIORITY.find((r) => roles.includes(r)) ?? null;

  const hasRole = useCallback((role: AppRole) => roles.includes(role), [roles]);

  interface AuditLogParams {
    _user_id: string;
    _role: AppRole | "unknown";
    _action: string;
    _record_id: string | null;
    _table_name: string | null;
    _old_value: string | null;
    _new_value: string | null;
  }

  const logAction = useCallback(
    async (
      action: string,
      recordId?: string,
      tableName?: string,
      oldValue?: unknown,
      newValue?: unknown,
    ) => {
      if (!user) return;
      const payload: AuditLogParams = {
        _user_id: user.id,
        _role: highestRole ?? "unknown",
        _action: action,
        _record_id: recordId ?? null,
        _table_name: tableName ?? null,
        _old_value: oldValue ? JSON.stringify(oldValue) : null,
        _new_value: newValue ? JSON.stringify(newValue) : null,
      };

      await supabase.rpc("log_audit", payload);
    },
    [user, highestRole],
  );

  return (
    <RBACContext.Provider
      value={{ roles, permissions, loading, highestRole, hasRole, logAction }}
    >
      {children}
    </RBACContext.Provider>
  );
};

export const useRBAC = () => useContext(RBACContext);

// Role display helpers
export const ROLE_LABELS: Record<string, string> = {
  super_admin: "Super Administrator",
  admin: "Customer Support",
  super_user: "Legacy Read-Only Staff",
  compliance_team: "Compliance Officer",
  data_entry_team: "Customer Support",
  user: "User",
};

export const ROLE_DESCRIPTIONS: Record<string, string> = {
  super_admin: "Full platform access and exclusive authority to manage users, roles, and system configuration.",
  admin: "Customer Support: process loan applications, handle customer records and documents, and submit consented applications after compliance clearance. No user administration or business-finance administration.",
  super_user: "Legacy read-only role. Not assignable for new staff accounts.",
  compliance_team: "Independently review KYC evidence, record verification decisions, and inspect audit history. No loan-processing or lender-submission authority.",
  data_entry_team: "Legacy Customer Support assignment with the same operational permissions as Customer Support.",
  user: "Borrower access to personal profile, documents, and loan applications.",
};
