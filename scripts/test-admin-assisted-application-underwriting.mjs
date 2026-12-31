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

    CREATE TRIGGER trg_audit_loan_applications
    AFTER INSERT ON public.loan_applications
    FOR EACH ROW EXECUTE FUNCTION public.audit_loan_application_test();
  `);

  await db.exec(
    await read("supabase/migrations/20261231070500_remove_legacy_loan_underwriting_trigger.sql"),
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
    ["trg_audit_loan_applications"],
    "the obsolete underwriting trigger must be removed while the audit trigger remains",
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
    "PASS: assisted application insert no longer invokes the stale underwriting trigger; audit trigger is preserved",
  );
} finally {
  await db.close();
}
