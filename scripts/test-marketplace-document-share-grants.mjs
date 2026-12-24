import { PGlite } from "@electric-sql/pglite";
import assert from "node:assert/strict";

const db = new PGlite();
const handoff = "11111111-1111-4111-8111-111111111111";
const user = "22222222-2222-4222-8222-222222222222";
const requestPortal = "33333333-3333-4333-8333-333333333333";
const requestApi = "44444444-4444-4444-8444-444444444444";
const fingerprint = "a".repeat(64);
const sha = "b".repeat(64);
const docs = [
  ["55555555-5555-4555-8555-555555555551", "NRC", null, "FRONT"],
  ["55555555-5555-4555-8555-555555555552", "NRC", null, "BACK"],
  ["55555555-5555-4555-8555-555555555553", "BANK_STATEMENT", null, null],
  ["55555555-5555-4555-8555-555555555554", "INTRODUCTORY_LETTER", null, null],
  ["55555555-5555-4555-8555-555555555555", "PAYSLIP", "2026-08-01", null],
  ["55555555-5555-4555-8555-555555555556", "PAYSLIP", "2026-09-01", null],
  ["55555555-5555-4555-8555-555555555557", "PAYSLIP", "2026-10-01", null],
];
const objects = docs.map((_, i) => `66666666-6666-4666-8666-66666666666${i+1}`);
let checks = 0;
const pass = (label, condition) => {
  assert.ok(condition, label);
  checks++;
  console.log("PASS: " + label);
};
const rejects = async (label, operation) => {
  await assert.rejects(operation);
  checks++;
  console.log("PASS: " + label);
};

try {
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role bypassrls;
    create schema auth;
    create schema private;
    create schema storage;
    create function auth.jwt() returns jsonb language sql as $$
      select coalesce(nullif(current_setting('request.jwt.claims',true),''),'{}')::jsonb
    $$;
    create table auth.users(id uuid primary key);
    create table public.application_handoffs(
      id uuid primary key,user_id uuid not null,lender_name text not null,
      authorized_at timestamptz not null,authorization_version text not null,
      authorization_signature text not null
    );
    create table public.kyc_documents(
      id uuid primary key,user_id uuid not null,document_type text not null,
      document_side text,
      pay_period date,storage_path text not null,validation_status text not null
    );
    create table storage.objects(
      id uuid primary key,bucket_id text not null,name text not null,
      version text not null,metadata jsonb not null
    );
    insert into auth.users values ('${user}');
    insert into public.application_handoffs values
      ('${handoff}','${user}','Test lender',now(),'handoff-v1','synthetic-signature');
  `);

  for (let i = 0; i < docs.length; i++) {
    const [id,type,period,side] = docs[i];
    await db.query(`
      insert into public.kyc_documents(id,user_id,document_type,document_side,pay_period,storage_path,validation_status)
      values ($1,$2,$3,$4,$5,$6,'VALID')
    `, [id,user,type,side,period,`${user}/${i+1}.pdf`]);
    await db.query(`
      insert into storage.objects(id,bucket_id,name,version,metadata)
      values ($1,'kyc-documents',$2,'object-v1','{"size":1024}'::jsonb)
    `, [objects[i],`${user}/${i+1}.pdf`]);
  }

  await db.exec(`
    create function private.marketplace_kyc_release_context(
      p_handoff_id uuid,p_lender_name text,p_nonce uuid default null
    ) returns jsonb language sql security definer set search_path='' as $$
      select jsonb_build_object(
        'source_fingerprint','${fingerprint}',
        'documents',(
          select jsonb_agg(jsonb_build_object(
            'document_id',d.id,'id',o.id,'version',o.version,'path',d.storage_path,
            'type',d.document_type,'side',d.document_side,'period',d.pay_period,
            'size',(o.metadata->>'size')::bigint
          ) order by d.document_type,d.pay_period,d.id)
          from public.kyc_documents d
          join storage.objects o on o.bucket_id='kyc-documents' and o.name=d.storage_path
          where d.user_id=(select user_id from public.application_handoffs where id=p_handoff_id)
            and d.validation_status='VALID'
        )
      )
    $$;
  `);

  for (const path of [
    "supabase/migrations/20261203191548_marketplace_document_share_ledger.sql",
    "supabase/migrations/20261203191554_financial_assessment_history.sql",
    "supabase/migrations/20261203191559_marketplace_document_share_grants.sql",
    "supabase/migrations/20261222214819_align_marketplace_document_sharing_with_seven_document_release.sql",
  ]) {
    const fs = await import("node:fs/promises");
    const sql = await fs.readFile(new URL("../" + path, import.meta.url), "utf8");
    try {
      await db.exec(sql);
    } catch (error) {
      const position = Number(error?.position);
      console.error("MIGRATION_SQL_ERROR", {
        path,
        message: error?.message,
        code: error?.code,
        position: error?.position,
        detail: error?.detail,
        hint: error?.hint,
        nearby: Number.isFinite(position) && position > 0
          ? sql.slice(Math.max(0, position - 160), position + 160)
          : undefined,
      });
      throw error;
    }
  }

  // Keep the source-of-truth boundary deterministic in this isolated test.
  await db.exec(`
    create or replace function private.marketplace_kyc_release_context(
      p_handoff_id uuid,p_lender_name text,p_nonce uuid default null
    ) returns jsonb language sql security definer set search_path='' as $$
      select jsonb_build_object(
        'source_fingerprint','${fingerprint}',
        'documents',(
          select jsonb_agg(jsonb_build_object(
            'document_id',d.id,'id',o.id,'version',o.version,'path',d.storage_path,
            'type',d.document_type,'side',d.document_side,'period',d.pay_period,
            'size',(o.metadata->>'size')::bigint
          ) order by d.document_type,d.pay_period,d.id)
          from public.kyc_documents d
          join storage.objects o on o.bucket_id='kyc-documents' and o.name=d.storage_path
          where d.user_id=(select user_id from public.application_handoffs where id=p_handoff_id)
            and d.validation_status='VALID'
        )
      )
    $$;
  `);

  const items = docs.map(([documentId,type,period,side],i)=>({
    document_id:documentId,
    storage_object_id:objects[i],
    storage_object_version:"object-v1",
    sha256:sha,
    document_type:type,
    document_side:side,
    pay_period:period,
    size_bytes:1024
  }));
  await db.query("select set_config('request.jwt.claims',$1,false)",[JSON.stringify({role:"service_role"})]);
  await db.exec("set role service_role");

  const issue = async (channel, requestId, evidence=items) =>
    (await db.query(`
      select public.issue_marketplace_document_share_grant(
        $1,'Test lender',$2,$3,$4,$5::jsonb
      ) as result
    `,[handoff,channel,requestId,fingerprint,JSON.stringify(evidence)])).rows[0].result;

  const portal = await issue("portal",requestPortal);
  pass("portal grant issued with a short expiry", portal.access_channel==="portal" &&
    Date.parse(portal.expires_at)-Date.parse(portal.issued_at)===600000);
  const portalCheck = (await db.query(
    "select public.validate_marketplace_document_share_grant($1,'portal') as result",
    [portal.grant_id]
  )).rows[0].result;
  pass("portal grant revalidates the current handoff and seven exact document versions",
    portalCheck.document_count===7 && portalCheck.source_fingerprint===fingerprint);

  const api = await issue("api",requestApi);
  pass("API grant is independently scoped from portal grant",api.access_channel==="api" && api.grant_id!==portal.grant_id);
  await rejects("portal grant cannot be replayed on API channel",()=>
    db.query("select public.validate_marketplace_document_share_grant($1,'api')",[portal.grant_id]));

  const item = (await db.query(
    "select id from private.marketplace_document_share_items where grant_id=$1 limit 1",
    [portal.grant_id]
  )).rows[0].id;
  await db.query(`
    select public.record_marketplace_document_share_event(
      $1,'document_downloaded','portal','handshake_staff','aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',$2,$3,'{"result":"allowed"}'
    )
  `,[portal.grant_id,requestPortal,item]);
  await db.query(`
    select public.record_marketplace_document_share_event(
      $1,'grant_consumed','portal','handshake_staff','aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',$2,null,'{"result":"complete"}'
    )
  `,[portal.grant_id,requestPortal]);
  await rejects("consumed portal grant cannot be reused",()=>
    db.query("select public.validate_marketplace_document_share_grant($1,'portal')",[portal.grant_id]));

  const revoked = await issue("api","77777777-7777-4777-8777-777777777777");
  await db.query(`
    select public.record_marketplace_document_share_event(
      $1,'grant_revoked','api','marketplace_service','bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',$2,null,'{"reason_code":"consent_withdrawn"}'
    )
  `,[revoked.grant_id,"77777777-7777-4777-8777-777777777777"]);
  await rejects("revoked API grant cannot be revalidated",()=>
    db.query("select public.validate_marketplace_document_share_grant($1,'api')",[revoked.grant_id]));

  const malformed = items.map(x=>({...x}));
  malformed[0].sha256 = "not-a-sha";
  await rejects("malformed document hash cannot receive a grant",()=>
    issue("portal","88888888-8888-4888-8888-888888888888",malformed));
  const stale = items.map(x=>({...x}));
  stale[0].storage_object_version = "old-version";
  await rejects("stale Storage object version cannot receive a grant",()=>
    issue("portal","99999999-9999-4999-8999-999999999999",stale));

  const privilege = (await db.query(`
    select has_function_privilege('anon','public.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)','execute') as anon_issue,
           has_function_privilege('authenticated','public.validate_marketplace_document_share_grant(uuid,text)','execute') as user_validate,
           has_function_privilege('service_role','public.issue_marketplace_document_share_grant(uuid,text,text,uuid,text,jsonb)','execute') as service_issue
  `)).rows[0];
  pass("only service_role can invoke the source grant functions",
    !privilege.anon_issue && !privilege.user_validate && privilege.service_issue);

  const eventPrivileges=(await db.query(`
    select has_table_privilege('service_role','private.marketplace_document_share_events','update') as can_update,
           has_table_privilege('service_role','private.marketplace_document_share_events','delete') as can_delete
  `)).rows[0];
  pass("document access event history remains append-only",!eventPrivileges.can_update&&!eventPrivileges.can_delete);

  console.log("PASS: "+checks+" document-sharing grant checks");
} finally {
  await db.close();
}
