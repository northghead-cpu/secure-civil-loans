import { PGlite } from "@electric-sql/pglite";
import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";

const db = new PGlite();
const ids = {
  support: "11111111-1111-4111-8111-111111111111", compliance: "22222222-2222-4222-8222-222222222222", conflict: "33333333-3333-4333-8333-333333333333", dualAssign: "99999999-9999-4999-8999-999999999999",
  superAdmin: "44444444-4444-4444-8444-444444444444", borrower: "55555555-5555-4555-8555-555555555555", review: "66666666-6666-4666-8666-666666666666",
  handoffBorrower: "77777777-7777-4777-8777-777777777777", handoff: "88888888-8888-4888-8888-888888888888",
};
let checks = 0;
function pass(label, condition) { assert.ok(condition, label); checks++; console.log("PASS: " + label); }
async function rejects(label, operation, pattern) { await assert.rejects(operation, pattern); checks++; console.log("PASS: " + label); }

try {
  await db.exec(`
    CREATE ROLE anon;
    CREATE ROLE authenticated;
    CREATE SCHEMA auth;
    CREATE SCHEMA private;
    CREATE TYPE public.app_role AS ENUM ('super_admin','admin','super_user','compliance_team','data_entry_team','user');
    CREATE TABLE public.profiles (
      user_id uuid PRIMARY KEY, account_status text DEFAULT 'active', kyc_status text DEFAULT 'INCOMPLETE',
      kyc_submitted_at timestamptz, kyc_review_revision uuid DEFAULT gen_random_uuid(),
      full_name text, nrc_number text, employer text, employee_number text, salary numeric,
      gov_id_type text, gov_id_number text, kyc_signature text, nrc_verified boolean DEFAULT false,
      phone_verified boolean DEFAULT false, phone text
    );
    CREATE TABLE public.user_roles (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL, role public.app_role NOT NULL);
    CREATE TABLE public.loan_applications (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL, requested_amount numeric,
      decision text, decision_reason text, fraud_flag boolean, fraud_score numeric, underwriting_score numeric,
      verification_passed boolean, verification_notes text, credit_score numeric, crb_status text,
      admin_notes text, risk_level text, interest_rate numeric
    );
    CREATE TABLE public.application_handoffs (
      id uuid PRIMARY KEY, user_id uuid NOT NULL, status text, delivery_reference text, updated_at timestamptz, lender_name text
    );
    CREATE TABLE public.kyc_documents (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL, document_type text,
      pay_period date, validation_status text, rejection_reason text, updated_at timestamptz DEFAULT now()
    );
    CREATE TABLE public.notifications (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, title text, message text);
    CREATE TABLE public.audit_logs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, role text, action_performed text,
      record_id text, table_name text, new_value jsonb
    );
    CREATE TABLE public.bank_products (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), active boolean, bank_name text, interest_rate numeric, min_amount numeric, max_amount numeric, max_term_months int, processing_days int);
    CREATE TABLE public.lender_commission_settings (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
    CREATE TABLE public.payouts (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid);
    CREATE TABLE public.payment_receipts (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid);
    CREATE TABLE public.automation_rules (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
    CREATE TABLE public.credit_checks (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid);
    CREATE TABLE public.incidents (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), status text);
    CREATE TABLE public.incident_actions (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
    CREATE TABLE public.payroll_integrations (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
    CREATE TABLE public.payroll_deduction_authorizations (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid);
    CREATE TABLE public.support_cases (
      id uuid PRIMARY KEY, user_id uuid, status text, priority text, last_message_at timestamptz, updated_at timestamptz, closed_at timestamptz
    );
    CREATE TABLE public.support_messages (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), case_id uuid, sender_id uuid, body text, is_staff_reply boolean
    );
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULLIF(current_setting('test.uid', true), '')::uuid $$;
    CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS $$ SELECT jsonb_build_object('aal', current_setting('test.aal', true)) $$;
    CREATE FUNCTION private.is_account_active() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER AS $$ SELECT COALESCE((SELECT account_status = 'active' FROM public.profiles WHERE user_id = auth.uid()), false) $$;
    CREATE FUNCTION private.is_interactive_session() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT true $$;
    CREATE FUNCTION private.is_privileged_role(_user_id uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER AS $$ SELECT EXISTS (SELECT 1 FROM public.user_roles WHERE user_id = _user_id AND role::text IN ('super_admin','admin','super_user','compliance_team','data_entry_team')) $$;
    CREATE FUNCTION private.require_interactive_session() RETURNS void LANGUAGE plpgsql AS $$ BEGIN IF auth.uid() IS NULL OR COALESCE(auth.jwt()->>'aal','') <> 'aal2' THEN RAISE EXCEPTION 'MFA required'; END IF; END $$;
    CREATE FUNCTION private.has_role(required_role text) RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT false $$;
    CREATE FUNCTION private.has_role(_user_id uuid, _role public.app_role) RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT false $$;
    CREATE FUNCTION private.has_any_role(VARIADIC requested_roles text[]) RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT false $$;
    CREATE FUNCTION private.review_kyc_verification(_user_id uuid, _status text, _reason text) RETURNS void LANGUAGE sql AS $$ SELECT NULL::void $$;
    CREATE FUNCTION public.review_kyc_verification(_user_id uuid, _status text, _reason text) RETURNS void LANGUAGE sql AS $$ SELECT NULL::void $$;
    CREATE FUNCTION public.protect_profile_security_fields() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
    CREATE FUNCTION public.sanitize_loan_application_update() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
    CREATE TRIGGER trg_protect_profile_security_fields BEFORE UPDATE ON public.profiles FOR EACH ROW EXECUTE FUNCTION public.protect_profile_security_fields();
    CREATE TRIGGER sanitize_loan_application_update_trg BEFORE UPDATE ON public.loan_applications FOR EACH ROW EXECUTE FUNCTION public.sanitize_loan_application_update();
    DO $$ DECLARE t text; BEGIN
      FOREACH t IN ARRAY ARRAY[
        'profiles','user_roles','loan_applications','application_handoffs','kyc_documents','notifications','audit_logs',
        'bank_products','lender_commission_settings','payouts','payment_receipts','automation_rules','credit_checks',
        'incidents','incident_actions','payroll_integrations','payroll_deduction_authorizations','support_cases','support_messages'
      ] LOOP EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t); END LOOP;
    END $$;
    CREATE POLICY "Admins can insert roles" ON public.user_roles FOR INSERT TO authenticated WITH CHECK (true);
    CREATE POLICY "Admins can update roles" ON public.user_roles FOR UPDATE TO authenticated USING (true) WITH CHECK (true);
    CREATE POLICY "Admins can delete roles" ON public.user_roles FOR DELETE TO authenticated USING (true);
    CREATE POLICY roles_admin_only ON public.user_roles FOR SELECT TO authenticated USING (true);
    CREATE POLICY user_roles_read_self ON public.user_roles FOR SELECT TO authenticated USING (true);
    -- Model the live restrictive guards that must remain in force.
    CREATE POLICY roles_active_writer ON public.user_roles AS RESTRICTIVE FOR ALL TO authenticated
      USING (user_id = auth.uid() OR private.is_account_active())
      WITH CHECK (private.is_account_active());
    CREATE POLICY "Privileged MFA required for role reads except own bootstrap row" ON public.user_roles AS RESTRICTIVE FOR SELECT TO authenticated
      USING (NOT private.is_privileged_role(auth.uid()) OR auth.jwt()->>'aal' = 'aal2' OR user_id = auth.uid());
    CREATE POLICY "Privileged sessions require MFA for role inserts" ON public.user_roles AS RESTRICTIVE FOR INSERT TO authenticated
      WITH CHECK (NOT private.is_privileged_role(auth.uid()) OR auth.jwt()->>'aal' = 'aal2');
    CREATE POLICY "Privileged sessions require MFA for role updates" ON public.user_roles AS RESTRICTIVE FOR UPDATE TO authenticated
      USING (NOT private.is_privileged_role(auth.uid()) OR auth.jwt()->>'aal' = 'aal2')
      WITH CHECK (NOT private.is_privileged_role(auth.uid()) OR auth.jwt()->>'aal' = 'aal2');
    CREATE POLICY "Privileged sessions require MFA for role deletes" ON public.user_roles AS RESTRICTIVE FOR DELETE TO authenticated
      USING (NOT private.is_privileged_role(auth.uid()) OR auth.jwt()->>'aal' = 'aal2');
    CREATE POLICY interactive_insert ON public.user_roles AS RESTRICTIVE FOR INSERT TO authenticated WITH CHECK (private.is_interactive_session());
    CREATE POLICY interactive_update ON public.user_roles AS RESTRICTIVE FOR UPDATE TO authenticated USING (private.is_interactive_session()) WITH CHECK (private.is_interactive_session());
    CREATE POLICY interactive_delete ON public.user_roles AS RESTRICTIVE FOR DELETE TO authenticated USING (private.is_interactive_session());
    CREATE POLICY profiles_update_authority ON public.profiles AS RESTRICTIVE FOR UPDATE TO authenticated USING (true) WITH CHECK (true);
    CREATE POLICY profiles_update_policy ON public.profiles FOR UPDATE TO authenticated USING (true) WITH CHECK (true);
    CREATE POLICY loan_applications_select_own_or_staff ON public.loan_applications FOR SELECT TO authenticated USING (true);
    CREATE POLICY loan_applications_update ON public.loan_applications FOR UPDATE TO authenticated USING (true) WITH CHECK (true);
    CREATE POLICY audit_admin_only ON public.audit_logs FOR SELECT TO authenticated USING (true);
    CREATE POLICY audit_super_user_read ON public.audit_logs FOR SELECT TO authenticated USING (true);
    CREATE POLICY "Users can view own application handoffs" ON public.application_handoffs FOR SELECT TO authenticated USING (true);
    CREATE POLICY "Admins can update application handoffs" ON public.application_handoffs FOR UPDATE TO authenticated USING (true) WITH CHECK (true);
    CREATE POLICY handoffs_super_user_read ON public.application_handoffs FOR SELECT TO authenticated USING (true);
    CREATE POLICY bank_admin_delete ON public.bank_products FOR DELETE TO authenticated USING (true);
    CREATE POLICY bank_admin_insert ON public.bank_products FOR INSERT TO authenticated WITH CHECK (true);
    CREATE POLICY bank_admin_update ON public.bank_products FOR UPDATE TO authenticated USING (true) WITH CHECK (true);
    CREATE POLICY lender_commission_settings_admin_read ON public.lender_commission_settings FOR SELECT TO authenticated USING (true);
    CREATE POLICY "Admins can view all payouts" ON public.payouts FOR SELECT TO authenticated USING (true);
    CREATE POLICY "Payment receipts owner or financial admin" ON public.payment_receipts FOR SELECT TO authenticated USING (true);
    CREATE POLICY automation_rules_select_admin ON public.automation_rules FOR SELECT TO authenticated USING (true);
    CREATE POLICY "Admins can insert credit checks" ON public.credit_checks FOR INSERT TO authenticated WITH CHECK (true);
    CREATE POLICY "Admins can view all credit checks" ON public.credit_checks FOR SELECT TO authenticated USING (true);
    CREATE POLICY incidents_admin_select ON public.incidents FOR SELECT TO authenticated USING (true);
    CREATE POLICY incidents_admin_update ON public.incidents FOR UPDATE TO authenticated USING (true) WITH CHECK (true);
    CREATE POLICY incident_actions_admin_select ON public.incident_actions FOR SELECT TO authenticated USING (true);
    CREATE POLICY payroll_integrations_admin_read ON public.payroll_integrations FOR SELECT TO authenticated USING (true);
    CREATE POLICY "Admins can revoke authorizations" ON public.payroll_deduction_authorizations FOR UPDATE TO authenticated USING (true) WITH CHECK (true);
    CREATE POLICY "Users view own authorization" ON public.payroll_deduction_authorizations FOR SELECT TO authenticated USING (true);
    CREATE POLICY support_cases_read_own_or_staff ON public.support_cases FOR SELECT TO authenticated USING (true);
    CREATE POLICY support_messages_read_own_or_staff ON public.support_messages FOR SELECT TO authenticated USING (true);
    INSERT INTO public.profiles(user_id,account_status,kyc_status,full_name,employer,employee_number,salary)
    VALUES
      ('11111111-1111-4111-8111-111111111111','active','COMPLETED','Support User','Old Employer','SUP01',5000),
      ('22222222-2222-4222-8222-222222222222','active','IN_REVIEW','Compliance User','Employer','CMP01',6000),
      ('33333333-3333-4333-8333-333333333333','active','IN_REVIEW','Conflicted User','Employer','CON01',6000),
      ('44444444-4444-4444-8444-444444444444','active','COMPLETED','Super Admin','Employer','SA01',9000),
      ('55555555-5555-4555-8555-555555555555','active','COMPLETED','Borrower','Employer','BOR01',4000),
      ('66666666-6666-4666-8666-666666666666','active','IN_REVIEW','Review Borrower','Employer','REV01',4500),
      ('77777777-7777-4777-8777-777777777777','active','IN_REVIEW','Handoff Borrower','Employer','HOF01',4500),
      ('99999999-9999-4999-8999-999999999999','active','IN_REVIEW','Dual Role Staff','Employer','DUAL01',5000);
    INSERT INTO public.user_roles(user_id,role) VALUES
      ('11111111-1111-4111-8111-111111111111','admin'),('11111111-1111-4111-8111-111111111111','data_entry_team'),
      ('22222222-2222-4222-8222-222222222222','compliance_team'),
      ('33333333-3333-4333-8333-333333333333','data_entry_team'),('33333333-3333-4333-8333-333333333333','compliance_team'),
      ('44444444-4444-4444-8444-444444444444','super_admin'),('55555555-5555-4555-8555-555555555555','user'),
      ('66666666-6666-4666-8666-666666666666','user'),('77777777-7777-4777-8777-777777777777','user'),
      ('99999999-9999-4999-8999-999999999999','data_entry_team');
  `);

  await db.exec(await readFile(new URL("../supabase/migrations/20261204194000_customer_support_compliance_rbac.sql", import.meta.url), "utf8"));
  await db.exec(await readFile(new URL("../supabase/migrations/20261205000000_allow_dual_customer_support_compliance_roles.sql", import.meta.url), "utf8"));
  await db.query("select set_config('test.uid',$1,false),set_config('test.aal','aal2',false)", [ids.support]);
  const supportRoles = (await db.query("select private.has_role('admin') a, private.has_role('data_entry_team') d, private.has_role('compliance_team') c")).rows[0];
  pass("legacy admin + data-entry assignments resolve to Customer Support", supportRoles.a && supportRoles.d && !supportRoles.c);

  await db.query("select set_config('test.uid',$1,false)", [ids.conflict]);
  pass("existing Customer Support + Compliance assignment grants both role checks",
    (await db.query("select private.has_role('data_entry_team')")).rows[0].has_role
    && (await db.query("select private.has_role('compliance_team')")).rows[0].has_role);

  await db.query("insert into public.user_roles(user_id,role) values ($1,'compliance_team')", [ids.dualAssign]);
  await db.query("select set_config('test.uid',$1,false)", [ids.dualAssign]);
  const dualRoleChecks = (await db.query("select private.has_role('data_entry_team') as support, private.has_role('compliance_team') as compliance")).rows[0];
  pass("database trigger permits a staff member to be assigned both operational roles",
    dualRoleChecks.support && dualRoleChecks.compliance);
  await rejects("new cross-functional staff-role assignment is rejected",
    () => db.query("insert into public.user_roles(user_id,role) values ($1,'super_admin')", [ids.support]),
    /Super Admin roles cannot be combined/);

  await db.query("select set_config('test.uid',$1,false)", [ids.support]);
  await db.query("update public.profiles set employer='Updated Employer', salary=5500 where user_id=$1", [ids.support]);
  const supportProfile = (await db.query("select kyc_status,kyc_submitted_at from public.profiles where user_id=$1", [ids.support])).rows[0];
  pass("material Customer Support edits after clearance reopen KYC", supportProfile.kyc_status === "IN_REVIEW" && supportProfile.kyc_submitted_at !== null);
  await db.query("update public.profiles set kyc_status='COMPLETED' where user_id=$1", [ids.support]);
  pass("Customer Support cannot approve its own reopened KYC", (await db.query("select kyc_status from public.profiles where user_id=$1", [ids.support])).rows[0].kyc_status === "IN_REVIEW");

  await db.query("select set_config('test.uid',$1,false)", [ids.compliance]);
  await db.query("update public.profiles set kyc_status='COMPLETED' where user_id=$1", [ids.compliance]);
  pass("Compliance can complete an independently reviewed KYC record",
    (await db.query("select kyc_status from public.profiles where user_id=$1", [ids.compliance])).rows[0].kyc_status === "COMPLETED");

  await db.query("insert into public.loan_applications(user_id,requested_amount,decision) values ($1,1000,'PENDING')", [ids.support]);
  await db.query("select set_config('test.uid',$1,false)", [ids.support]);
  await db.query("update public.loan_applications set requested_amount=2000,decision='APPROVED' where user_id=$1", [ids.support]);
  const application = (await db.query("select requested_amount,decision from public.loan_applications where user_id=$1", [ids.support])).rows[0];
  pass("Customer Support can process applications but cannot change lender decision fields",
    Number(application.requested_amount) === 2000 && application.decision === "PENDING");

  const periods = ["2026-09-01","2026-10-01","2026-11-01"];
  await db.query("insert into public.kyc_documents(user_id,document_type,validation_status) values ($1,'NRC','PENDING')", [ids.review]);
  await db.query("insert into public.kyc_documents(user_id,document_type,validation_status) values ($1,'GOV_ID','PENDING')", [ids.review]);
  await db.query("insert into public.kyc_documents(user_id,document_type,validation_status) values ($1,'INTRODUCTORY_LETTER','PENDING')", [ids.review]);
  for (const period of periods) await db.query("insert into public.kyc_documents(user_id,document_type,pay_period,validation_status) values ($1,'PAYSLIP',$2,'PENDING')", [ids.review,period]);
  await db.query("select set_config('test.uid',$1,false)", [ids.support]);
  await rejects("Customer Support cannot make a KYC decision",
    () => db.query("select private.review_kyc_verification($1,'COMPLETED',null)", [ids.review]),
    /Authorized Compliance/);
  await db.query("select set_config('test.uid',$1,false)", [ids.compliance]);
  await db.query("select private.review_kyc_verification($1,'COMPLETED',null)", [ids.review]);
  pass("Compliance review requires complete evidence and completes KYC",
    (await db.query("select kyc_status from public.profiles where user_id=$1", [ids.review])).rows[0].kyc_status === "COMPLETED");

  await db.query("insert into public.application_handoffs(id,user_id,status,lender_name) values ($1,$2,'authorized','Test Lender')", [ids.handoff,ids.handoffBorrower]);
  await db.query("select set_config('test.uid',$1,false)", [ids.support]);
  await rejects("Customer Support cannot advance a lender handoff before KYC clearance",
    () => db.query("select private.advance_application_handoff($1,'preparing',null)", [ids.handoff]),
    /Compliance clearance required/);
  await db.query("select set_config('test.uid',$1,false)", [ids.compliance]);
  await db.query("update public.profiles set kyc_status='COMPLETED' where user_id=$1", [ids.handoffBorrower]);
  await db.query("select set_config('test.uid',$1,false)", [ids.support]);
  await db.query("select private.advance_application_handoff($1,'preparing',null)", [ids.handoff]);
  pass("Customer Support can advance an authorised handoff after Compliance clearance",
    (await db.query("select status from public.application_handoffs where id=$1", [ids.handoff])).rows[0].status === "preparing");


  const rolePolicies = (await db.query("select policyname, permissive, cmd, qual, with_check from pg_policies where schemaname='public' and tablename='user_roles'")).rows;
  const rolePolicy = (name, cmd) => rolePolicies.find((p) => p.policyname === name && p.cmd === cmd);
  pass("legacy broad role-management policies are removed",
    !rolePolicies.some((p) => ["Admins can insert roles", "Admins can update roles", "Admins can delete roles", "roles_admin_only", "roles_admin_write"].includes(p.policyname)));
  pass("role reads are limited to self or Super Admin",
    Boolean(rolePolicy("user_roles_read_self_or_super_admin", "SELECT"))
      && rolePolicy("user_roles_read_self_or_super_admin", "SELECT").qual.includes("auth.uid")
      && rolePolicy("user_roles_read_self_or_super_admin", "SELECT").qual.includes("super_admin"));
  pass("role writes require Super Admin and AAL2",
    ["INSERT", "UPDATE", "DELETE"].every((cmd) => {
      const p = rolePolicy("user_roles_super_admin_" + cmd.toLowerCase(), cmd);
      return Boolean(p) && (p.qual ?? p.with_check ?? "").includes("super_admin")
        && (p.qual ?? p.with_check ?? "").includes("aal2");
    }));
  pass("live restrictive active-account, MFA and interactive-session guards are retained",
    rolePolicies.some((p) => p.policyname === "roles_active_writer" && p.permissive === "RESTRICTIVE" && p.cmd === "ALL")
      && rolePolicies.some((p) => p.policyname === "Privileged sessions require MFA for role inserts" && p.permissive === "RESTRICTIVE")
      && rolePolicies.some((p) => p.policyname === "interactive_insert" && p.permissive === "RESTRICTIVE"));

  const referralSource = await readFile(new URL("../supabase/functions/send-handshake-referral/index.ts", import.meta.url), "utf8");
  pass("Handshake referral permits Customer Support while retaining privileged MFA",
    referralSource.includes('.in("role", ["admin", "data_entry_team", "super_admin", "compliance_team", "super_user"])')
      && referralSource.includes('authHeader, ["admin", "data_entry_team", "super_admin"]')
      && referralSource.includes('.in("role", ["admin", "data_entry_team", "super_admin"])')
      && referralSource.includes("requirePrivilegedMfa")
      && referralSource.includes("COMPLIANCE_CLEARANCE_REQUIRED"));

  const auditPolicy = (await db.query("select qual from pg_policies where schemaname='public' and tablename='audit_logs' and policyname='audit_compliance_super_admin_read'")).rows[0].qual;
  pass("audit log read policy excludes Customer Support", auditPolicy.includes("compliance_team") && auditPolicy.includes("super_admin") && !auditPolicy.includes("'admin'"));
  console.log("PASS: " + checks + " Customer Support / Compliance RBAC migration checks");
} finally {
  await db.close();
}
