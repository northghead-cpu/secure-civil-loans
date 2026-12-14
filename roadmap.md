# Roadmap

- [x] KYC profile editing: align the page with existing staff permissions and test create/update and access boundaries.
- [ ] KYC production save verification — blocked: requires the affected staff member's authorized session on the external backend; no account/role changes or production test writes were made.

- [x] Email audit: provider, auth emails, reset flow, receipts
- [x] Resend-specific audit (connection, auth SMTP, receipt function, redirects)
- [ ] Wire Resend / branded auth emails — blocked: needs a sending domain verified in Resend, plus Resend SMTP enabled in auth settings
- [ ] Receipt emails — blocked: no confirmed-payment record or receipt function exists; needs the payment source of truth
- [ ] Production redirects — blocked: riverbanc.co.zm must be attached and allow-listed

- [ ] Staff KYC-to-loan workflow: preserve existing KYC intake permissions and add manual borrower/lender selection for staff with application-edit permission.
- [ ] Staff loan workflow production verification — requires the Marketplace database functions and authorized staff sessions; do not grant roles by email.
- [ ] Capture lender-specific verbal / phone consent with timestamp, staff attribution and confirmation; never manufacture a borrower signature.
