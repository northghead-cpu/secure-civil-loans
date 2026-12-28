// PostgreSQL unit fixture, not a substitute for a Supabase staging migration run.
// No credentials, external connections, customer data, or production writes.
import { PGlite } from "@electric-sql/pglite";
import fs from "node:fs/promises";
const db = new PGlite();
try {
  await db.exec(
    await fs.readFile(
      new URL("../supabase/tests/fixtures/ui_bootstrap.sql", import.meta.url),
      "utf8",
    ),
  );
  console.log("PASS: isolated PostgreSQL schema fixture loaded");
  await db.exec(
    await fs.readFile(
      new URL(
        "../supabase/migrations/20261023081750_marketplace_ui_workflows.sql",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  console.log(
    "PASS: complete workflow migration applied in isolated PostgreSQL",
  );

  // Test-only payday clock: use the 22nd so this legacy workflow fixture
  // remains on the pre-payday branch of the calendar rule.
  await db.exec(`
    create function public.current_application_date() returns date language sql stable
      as 'select date_trunc(''month'',current_date)::date + 21';
    create function public.required_payslip_periods(p_as_of date) returns date[]
      language sql immutable strict as '
        select array_agg((date_trunc(''month'',p_as_of)::date-make_interval(months=>offset_months))::date order by offset_months desc)
        from generate_series(case when extract(day from p_as_of)>=23 then 2 else 3 end,
                             case when extract(day from p_as_of)>=23 then 0 else 1 end,-1) periods(offset_months)';
  `);

  await db.exec(await fs.readFile(new URL("../supabase/migrations/20261105082522_assessment_authorization_and_intake_repairs.sql", import.meta.url), "utf8"));
  console.log("PASS: audit remediation migration applied");

  const results = await db.exec(
    await fs.readFile(
      new URL("../supabase/tests/security/ui_workflows.sql", import.meta.url),
      "utf8",
    ),
  );
  for (const result of results)
    for (const row of result.rows ?? [])
      if (typeof row.result === "string" && row.result.startsWith("PASS:"))
        console.log(row.result);
  console.log("PASS: audit remediation migration applied");
  const securityResults = await db.exec(await fs.readFile(new URL("../supabase/tests/security/audit_remediation.sql", import.meta.url), "utf8"));
  for (const result of securityResults) for (const row of result.rows ?? []) if (typeof row.result === "string") console.log(row.result);
} catch (error) {
  console.error("Database regression failed:", error.message, error.internalQuery ?? "", error.where ?? "");
  process.exitCode = 1;
} finally {
  await db.close();
}
