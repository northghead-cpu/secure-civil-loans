
- Client session caps live in src/lib/sessionPolicy.ts (pure, tested) and are defence in depth only; server-side session timebox/inactivity must be set in Auth settings — why: localStorage cannot enforce security.
- Scope: "Riverbanc" means this Marketplace application and its Supabase project `zdpeaxkormwjrgllwalq`. Handshake is a separate application; only change it when the user explicitly names Handshake.
- Match frontend permission merging to the database's compatible Support/Compliance group, keeping privileged combinations fail-closed; KYC intake uses existing edit/upload capabilities and server authorization, never email-based overrides.
- Staff-assisted applications use the capability-gated application page and an MFA-protected transactional RPC; record consent separately from signatures and reuse the existing handoff queue so staff do not bypass borrower consent, clearance, or lender-controlled decisions.
