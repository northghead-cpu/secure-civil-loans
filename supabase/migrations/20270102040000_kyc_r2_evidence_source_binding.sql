-- Bind R2 KYC extraction records to their registered document id, just like scans and reads.
-- The marketplace storage worker records storage_object_id = document_id for the private R2 bucket.
do $migration$
declare
  v_signature text;
  v_original text;
  v_revised text;
  v_pattern text := $pattern$and[[:space:]]+\([[:space:]]*\(src\.provider='cloudflare_r2'[[:space:]]+and[[:space:]]+e\.storage_object_id[[:space:]]+is[[:space:]]+null\)[[:space:]]+or[[:space:]]+\(src\.provider='supabase'[[:space:]]+and[[:space:]]+e\.storage_object_id=src\.source_id\)[[:space:]]*\)$pattern$;
  v_count integer := 0;
begin
  foreach v_signature in array array[
    'private.marketplace_kyc_document_reviews_current(uuid)',
    'public.get_marketplace_kyc_document_review(uuid)',
    'public.get_marketplace_kyc_final_checks(uuid)',
    'public.record_marketplace_kyc_document_review(uuid,text,text)'
  ]
  loop
    select pg_get_functiondef(v_signature::regprocedure) into v_original;
    v_revised := regexp_replace(v_original, v_pattern, 'and e.storage_object_id=src.source_id', 'g');
    if v_revised is distinct from v_original then
      execute v_revised;
      v_count := v_count + 1;
    end if;
  end loop;

  if v_count <> 4 then
    raise exception 'Expected to update 4 R2 extraction review predicates; updated %',v_count;
  end if;
end;
$migration$;

select pg_notify('pgrst','reload schema');
