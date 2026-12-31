-- Remove the orphaned legacy underwriting trigger from the live schema.
-- Its apply_underwriting() function reads fields that calculate_underwriting()
-- does not return, causing every loan_applications INSERT to fail with:
--   record "result" has no field "credit_score"
--
-- Assisted drafts must remain pending for lender comparison. Do not recreate
-- this legacy trigger or infer a lender decision before a lender is selected.
-- Keep the function itself untouched in case an operator needs to inspect it;
-- only detach the failing trigger from application writes.

BEGIN;

DROP TRIGGER IF EXISTS loan_underwriting ON public.loan_applications;

COMMIT;
