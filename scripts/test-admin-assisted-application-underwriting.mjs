import { PGlite } from "@electric-sql/pglite";
import fs from "node:fs/promises";
import assert from "node:assert/strict";

const db = new PGlite();
const read = (path) => fs.readFile(new URL("../" + path, import.meta.url), "utf8");

try {
  await db.exec(`
    CREATE TABLE public.loan_applications (
      id uuid PRIMARY KEY,
      user_id uuid NOT NULL,
      requested_amount numeric NOT NULL,
      credit_score numeric,
      status text NOT NULL DEFAULT 'pending'
    );

    -- Reproduce the production legacy trigger's invalid record-field access.
    CREATE FUNCTION public.apply_underwriting()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $$
    DECLARE
      result record;
    BEGIN
      SELECT 80::numeric AS score,
             'approve'::text AS decision,
             5.5::numeric AS rate,
             'synthetic'::text AS reason
        INTO result;
      NEW.credit_score := result.credit_score;
      RETURN NEW;
    END;
    $$;

    CREATE TRIGGER loan_underwriting
    BEFORE INSERT ON public.loan_applications
    FOR EACH ROW EXECUTE FUNCTION public.apply_underwriting();

    CREATE FUNCTION public.audit_loan_application_test()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $$ BEGIN RETURN NEW; END; $$;

    CREATE FUNCTION public.preserved_test_trigger()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $preserved$ BEGIN RETURN NEW; END; $preserved$;

    CREATE TRIGGER apply_credit_score
    BEFORE INSERT OR UPDATE ON public.loan_applications
    FOR EACH ROW EXECUTE FUNCTION public.preserved_test_trigger();

    CREATE TRIGGER loan_auto_status
    BEFORE INSERT ON public.loan_applications
    FOR EACH ROW EXECUTE FUNCTION public.preserved_test_trigger();

    CREATE TRIGGER loan_fraud_check
    BEFORE INSERT ON public.loan_applications
    FOR EACH ROW EXECUTE FUNCTION public.preserved_test_trigger();

    CREATE TRIGGER protect_assisted_application_draft
    BEFORE UPDATE ON public.loan_applications
    FOR EACH ROW EXECUTE FUNCTION public.preserved_test_trigger();

    CREATE TRIGGER sanitize_loan_application_insert_trg
    BEFORE INSERT ON public.loan_applications
    FOR EACH ROW EXECUTE FUNCTION public.preserved_test_trigger();

    CREATE TRIGGER sanitize_loan_application_update_trg
    BEFORE UPDATE ON public.loan_applications
    FOR EACH ROW EXECUTE FUNCTION public.preserved_test_trigger();

    CREATE TRIGGER trg_audit_loan_applications
    AFTER INSERT OR DELETE OR UPDATE ON public.loan_applications
    FOR EACH ROW EXECUTE FUNCTION public.audit_loan_application_test();

    CREATE TRIGGER update_loan_applications_updated_at
    BEFORE UPDATE ON public.loan_applications
    FOR EACH ROW EXECUTE FUNCTION public.preserved_test_trigger();
  `);

  await db.exec("BEGIN");
  await assert.rejects(
    db.query(
      "INSERT INTO public.loan_applications (id, user_id, requested_amount) VALUES ($1, $2, $3)",
      [
        "11111111-1111-4111-8111-111111111111",
        "22222222-2222-4222-8222-222222222222",
        5000,
      ],
    ),
    /record "result" has no field "credit_score"/,
    "the fixture must reproduce the production record-field mismatch before remediation",
  );
  await db.exec("ROLLBACK");

  await db.exec(
    await read("supabase/migrations/20261231083220_remove_legacy_loan_underwriting_trigger.sql"),
  );

  const triggers = (
    await db.query(`
      SELECT tgname
      FROM pg_trigger
      WHERE tgrelid = 'public.loan_applications'::regclass
        AND NOT tgisinternal
      ORDER BY tgname
    `)
  ).rows.map((row) => row.tgname);

  assert.deepEqual(
    triggers,
    [
      "apply_credit_score",
      "loan_auto_status",
      "loan_fraud_check",
      "protect_assisted_application_draft",
      "sanitize_loan_application_insert_trg",
      "sanitize_loan_application_update_trg",
      "trg_audit_loan_applications",
      "update_loan_applications_updated_at",
    ],
    "only the obsolete underwriting trigger must be removed; every other application trigger must remain",
  );

  await db.query(
    "INSERT INTO public.loan_applications (id, user_id, requested_amount) VALUES ($1, $2, $3)",
    [
      "11111111-1111-4111-8111-111111111111",
      "22222222-2222-4222-8222-222222222222",
      5000,
    ],
  );

  const saved = (
    await db.query("SELECT status FROM public.loan_applications")
  ).rows[0];
  assert.equal(saved.status, "pending");

  console.log(
    "PASS: the legacy trigger fails before remediation; the migration removes it, preserves all other application triggers, and allows the insert",
  );
} finally {
  await db.close();
}
