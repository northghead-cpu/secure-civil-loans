-- Add explicit lender pricing semantics without changing existing products' current reducing-balance annual interpretation.
ALTER TABLE public.bank_products
  ADD COLUMN IF NOT EXISTS interest_rate_period text NOT NULL DEFAULT 'annual',
  ADD COLUMN IF NOT EXISTS interest_calculation_method text NOT NULL DEFAULT 'reducing_balance',
  ADD COLUMN IF NOT EXISTS min_term_months integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS rate_status text NOT NULL DEFAULT 'unverified';

ALTER TABLE public.bank_products
  DROP CONSTRAINT IF EXISTS bank_products_interest_rate_period_check,
  ADD CONSTRAINT bank_products_interest_rate_period_check
    CHECK (interest_rate_period IN ('annual', 'monthly')),
  DROP CONSTRAINT IF EXISTS bank_products_interest_calculation_method_check,
  ADD CONSTRAINT bank_products_interest_calculation_method_check
    CHECK (interest_calculation_method IN ('flat', 'reducing_balance')),
  DROP CONSTRAINT IF EXISTS bank_products_min_term_months_check,
  ADD CONSTRAINT bank_products_min_term_months_check
    CHECK (min_term_months >= 1 AND min_term_months <= max_term_months),
  DROP CONSTRAINT IF EXISTS bank_products_rate_status_check,
  ADD CONSTRAINT bank_products_rate_status_check
    CHECK (rate_status IN ('unverified', 'indicative', 'partner_confirmed'));

-- LOLC payroll product uses the publicly indicated 2.1% monthly flat benchmark.
-- Mark pricing as indicative pending written lender confirmation; do not represent it as a binding quote.
INSERT INTO public.bank_products (
  bank_name, product_type, interest_rate, interest_rate_period,
  interest_calculation_method, min_term_months, max_term_months,
  min_amount, max_amount, processing_days, active, rate_status
)
SELECT
  'LOLC Finance Zambia', 'loan_microfinance', 2.1, 'monthly',
  'flat', 6, 60, 3000, 400000, 1, true, 'indicative'
WHERE NOT EXISTS (
  SELECT 1 FROM public.bank_products
  WHERE lower(trim(bank_name)) = lower('LOLC Finance Zambia')
    AND product_type = 'loan_microfinance'
);

-- Keep the server-generated handoff authorization consistent with the lender's configured rate basis.
DO $$
DECLARE
  v_signature regprocedure := to_regprocedure('private.authorize_application_handoff_internal(uuid,uuid,numeric,integer,text)');
  v_definition text;
BEGIN
  IF v_signature IS NOT NULL THEN
    v_definition := pg_get_functiondef(v_signature);
    IF position('Annual interest rate: %s%%' in v_definition) > 0 THEN
      v_definition := replace(
        v_definition,
        'Annual interest rate: %s%%',
        'Interest rate: %s%% per ' || quote_literal('') || ' || v_product.interest_rate_period || ' || quote_literal(' (') || ' || v_product.interest_calculation_method || ' || quote_literal(')')
      );
      EXECUTE v_definition;
    END IF;
  END IF;
END;
$$;
