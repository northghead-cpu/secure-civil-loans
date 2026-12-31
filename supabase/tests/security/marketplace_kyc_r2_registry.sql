-- Migration regression tests are run by the PGlite storage-security harness.
-- Keep production inventory out of this fixture; only deterministic synthetic identities.
do $test$
declare
  v_user uuid := 'f3090000-0000-4000-8000-000000000001';
begin
  if not private.marketplace_kyc_r2_path_valid(v_user,'NRC','FRONT',v_user::text||'/nrc-front-1760000000001.pdf') then
    raise exception 'FAIL R2 NRC front path';
  end if;
  if private.marketplace_kyc_r2_path_valid(v_user,'NRC','FRONT',v_user::text||'/nrc-back-1760000000001.pdf') then
    raise exception 'FAIL cross-side path accepted';
  end if;
  if private.marketplace_kyc_r2_path_valid(v_user,'PAYSLIP',null,'f3090000-0000-4000-8000-000000000002/payslip-1760000000001.pdf') then
    raise exception 'FAIL cross-user R2 path accepted';
  end if;
end;
$test$;
