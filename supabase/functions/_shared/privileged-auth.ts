/** The client must use the request's bearer token, never a service-role key. */
interface UserClient {
  auth: {
    getUser(
      token: string,
    ): PromiseLike<{ data: { user: { id: string } | null }; error: unknown }>;
  };
  accountForUser(
    userId: string,
  ): PromiseLike<{ data: { account_status: string } | null; error: unknown }>;
  rolesForUser(
    userId: string,
  ): PromiseLike<{ data: { role: string }[] | null; error: unknown }>;
}

type Authorization =
  | { userId: string; role: string; status?: never; code?: never }
  | { userId?: never; status: 401 | 403 | 503; code: string };

/** Validate identity remotely before inspecting any JWT claim. Fail closed. */
function staffRoleGroup(role: string): string | null {
  if (role === "admin" || role === "data_entry_team") return "customer_support";
  if (["super_admin", "compliance_team", "super_user"].includes(role)) return role;
  return null;
}

export async function requirePrivilegedMfa(
  client: UserClient,
  header: string | null,
  allowedRoles: readonly string[] = ["admin", "super_admin"],
): Promise<Authorization> {
  if (!header?.startsWith("Bearer "))
    return { status: 401, code: "AUTH_REQUIRED" };
  const token = header.slice(7);
  try {
    const { data, error } = await client.auth.getUser(token);
    if (error || !data.user) return { status: 401, code: "AUTH_REQUIRED" };
    let claims: Record<string, unknown>;
    try {
      const parts = token.split(".");
      if (parts.length !== 3) return { status: 401, code: "AUTH_REQUIRED" };
      const payload = parts[1].replace(/-/g, "+").replace(/_/g, "/");
      claims = JSON.parse(
        atob(payload.padEnd(Math.ceil(payload.length / 4) * 4, "=")),
      );
      if (
        !claims ||
        typeof claims !== "object" ||
        claims.sub !== data.user.id
      ) {
        return { status: 401, code: "AUTH_REQUIRED" };
      }
    } catch {
      return { status: 401, code: "AUTH_REQUIRED" };
    }
    if ("client_id" in claims) return { status: 403, code: "INTERACTIVE_SESSION_REQUIRED" };
    if (claims.aal !== "aal2") return { status: 403, code: "MFA_REQUIRED" };
    const account = await client.accountForUser(data.user.id);
    if (account.error)
      return { status: 503, code: "AUTHORIZATION_UNAVAILABLE" };
    if (account.data?.account_status !== "active")
      return { status: 403, code: "ACCOUNT_SUSPENDED" };
    const roles = await client.rolesForUser(data.user.id);
    if (roles.error) return { status: 503, code: "AUTHORIZATION_UNAVAILABLE" };
    const staffRoles = roles.data ?? [];
    const roleGroups = new Set(
      staffRoles
        .map((row) => staffRoleGroup(row.role))
        .filter((group): group is string => group !== null),
    );
    if (roleGroups.size > 1) {
      return { status: 403, code: "ROLE_CONFLICT" };
    }
    const role = allowedRoles.find((allowedRole) =>
      staffRoles.some((row) => row.role === allowedRole),
    );
    if (!role) {
      return { status: 403, code: "FORBIDDEN" };
    }
    return { userId: data.user.id, role };
  } catch {
    return { status: 503, code: "AUTHORIZATION_UNAVAILABLE" };
  }
}
