import { PGlite } from "@electric-sql/pglite";
import fs from "node:fs/promises";
import assert from "node:assert/strict";

const db = new PGlite();
const userId = "11111111-1111-4111-8111-111111111111";
const handoffId = "22222222-2222-4222-8222-222222222222";
const documentId = "33333333-3333-4333-8333-333333333333";
const objectId = "44444444-4444-4444-8444-444444444444";
const requestId = "55555555-5555-4555-8555-555555555555";
const fingerprint = "a".repeat(64);
const sha256 = "b".repeat(64);
let checks = 0;

function pass(label, condition) {
  assert.ok(condition, label);
  checks++;
  console.log("PASS: " + label);
}

async function rejects(label, operation) {
  await assert.rejects(operation);
  checks++;
  console.log("PASS: " + label);
}

try {
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role bypassrls;
    create schema auth;
    create schema private;
    create table auth.users(id uuid primary key);
    create table public.application_handoffs(id uuid primary key);
    create table public.kyc_documents(
      id uuid primary key,
      user_id uuid not null,
      document_type text not null,
      pay_period date,
      validation_status text not null
    );
    insert into auth.users(id) values ('${userId}');
    insert into public.application_handoffs(id) values ('${handoffId}');
    insert into public.kyc_documents(id,user_id,document_type,pay_period,validation_status)
      values ('${documentId}','${userId}','PAYSLIP','2026-11-01','VALID');
  `);

  for (const path of [
    "supabase/migrations/20261203120000_marketplace_document_share_ledger.sql",
    "supabase/migrations/20261203121000_financial_assessment_history.sql",
  ]) {
    await db.exec(await fs.readFile(new URL("../" + path, import.meta.url), "utf8"));
  }

  const tables = [
    "private.marketplace_document_share_grants",
    "private.marketplace_document_share_items",
    "private.marketplace_document_share_events",
    "private.financial_assessment_runs",
    "private.financial_assessment_evidence",
  ];

  for (const table of tables) {
    const row = (await db.query(
      "select relrowsecurity from pg_class where oid = $1::regclass",
      [table],
    )).rows[0];
    pass(table + " has row-level security enabled", row.relrowsecurity === true);
    const grants = (await db.query(
      "select has_table_privilege('anon',$1,'select') as anon_read, " +
      "has_table_privilege('authenticated',$1,'select') as user_read, " +
      "has_table_privilege('service_role',$1,'select') as service_read",
      [table],
    )).rows[0];
    pass(table + " is not directly readable by anon/authenticated", !grants.anon_read && !grants.user_read);
    pass(table + " is readable by service_role", grants.service_read);
  }

  await db.exec("set role service_role");
  const grant = (await db.query(`
    insert into private.marketplace_document_share_grants
      (handoff_id,lender_name,access_channel,request_id,authorization_version,authorized_at,source_fingerprint,expires_at)
    values
      ('${handoffId}','Test lender','portal','${requestId}','handoff-v1',now(),'${fingerprint}',now()+interval '5 minutes')
    returning id
  `)).rows[0];

  const item = (await db.query(`
    insert into private.marketplace_document_share_items
      (grant_id,document_id,storage_object_id,storage_object_version,sha256,document_type,pay_period,size_bytes)
    values
      ('${grant.id}','${documentId}','${objectId}','object-v1','${sha256}','PAYSLIP','2026-11-01',1024)
    returning id
  `)).rows[0];

  await db.query(`
    insert into private.marketplace_document_share_events
      (grant_id,grant_item_id,event_type,access_channel,actor_type,request_id,correlation_id,metadata)
    values
      ('${grant.id}','${item.id}','document_downloaded','portal','handshake_staff','${requestId}','${requestId}','{"result":"allowed"}')
  `);

  const assessment = (await db.query(`
    insert into private.financial_assessment_runs
      (user_id,source_generation,assessment_kind,application_handoff_id,status,parser_version,calculation_version,is_preliminary,source_fingerprint,result_summary)
    values
      ('${userId}',1,'lender_handoff','${handoffId}','review_required','parser-1','calc-1',false,'${fingerprint}','{"gross":12000,"net":9000,"notACreditDecision":true}')
    returning id
  `)).rows[0];

  await db.query(`
    insert into private.financial_assessment_evidence
      (assessment_id,document_id,storage_object_id,storage_object_version,sha256,document_type,pay_period,validation_status)
    values
      ('${assessment.id}','${documentId}','${objectId}','object-v1','${sha256}','PAYSLIP','2026-11-01','VALID')
  `);

  pass("portal document grant, exact-version item and access event can be recorded", true);
  pass("financial assessment snapshot and exact source evidence can be recorded", true);

  await rejects("unsupported lender access channel is rejected", () =>
    db.query(`
      insert into private.marketplace_document_share_grants
        (handoff_id,lender_name,access_channel,request_id,authorization_version,authorized_at,source_fingerprint,expires_at)
      values
        ('${handoffId}','Test lender','public-link',gen_random_uuid(),'handoff-v1',now(),'${fingerprint}',now()+interval '5 minutes')
    `),
  );

  await rejects("grant expiry beyond ten minutes is rejected", () =>
    db.query(`
      insert into private.marketplace_document_share_grants
        (handoff_id,lender_name,access_channel,request_id,authorization_version,authorized_at,source_fingerprint,expires_at)
      values
        ('${handoffId}','Test lender','api',gen_random_uuid(),'handoff-v1',now(),'${fingerprint}',now()+interval '20 minutes')
    `),
  );

  await rejects("malformed document hash is rejected", () =>
    db.query(`
      insert into private.marketplace_document_share_items
        (grant_id,document_id,storage_object_id,storage_object_version,sha256,document_type,size_bytes)
      values
        ('${grant.id}',gen_random_uuid(),gen_random_uuid(),'object-v2','not-a-hash','PAYSLIP',1024)
    `),
  );

  await rejects("duplicate document within one grant is rejected", () =>
    db.query(`
      insert into private.marketplace_document_share_items
        (grant_id,document_id,storage_object_id,storage_object_version,sha256,document_type,size_bytes)
      values
        ('${grant.id}','${documentId}',gen_random_uuid(),'object-v2','${sha256}','PAYSLIP',1024)
    `),
  );

  await rejects("duplicate evidence for one document in an assessment is rejected", () =>
    db.query(`
      insert into private.financial_assessment_evidence
        (assessment_id,document_id,storage_object_id,storage_object_version,sha256,document_type,validation_status)
      values
        ('${assessment.id}','${documentId}',gen_random_uuid(),'object-v2','${sha256}','PAYSLIP','VALID')
    `),
  );

  await rejects("non-object assessment result summary is rejected", () =>
    db.query(`
      insert into private.financial_assessment_runs
        (user_id,source_generation,assessment_kind,status,parser_version,calculation_version,source_fingerprint,result_summary)
      values
        ('${userId}',2,'customer_preview','preliminary','parser-1','calc-1','${fingerprint}','[]')
    `),
  );

  await db.query(`
    update private.marketplace_document_share_grants
      set status='revoked',revoked_at=clock_timestamp()
    where id='${grant.id}'
  `);
  const revoked = (await db.query(
    "select status,revoked_at from private.marketplace_document_share_grants where id=$1",
    [grant.id],
  )).rows[0];
  pass("grant revocation is recorded without deleting its audit history", revoked.status === "revoked" && revoked.revoked_at !== null);

  const eventPrivileges = (await db.query(`
    select has_table_privilege('service_role','private.marketplace_document_share_events','update') as can_update,
           has_table_privilege('service_role','private.marketplace_document_share_events','delete') as can_delete
  `)).rows[0];
  pass("document access events are append-only for service_role", !eventPrivileges.can_update && !eventPrivileges.can_delete);

  console.log("PASS: " + checks + " Marketplace database foundation checks");
} finally {
  await db.close();
}
