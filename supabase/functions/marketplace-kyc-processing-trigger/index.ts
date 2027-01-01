import { createClient } from "https://esm.sh/@supabase/supabase-js@2.50.0";
import { createKycProcessingTrigger } from "./handler.mjs";

const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
if (supabaseUrl !== "https://zdpeaxkormwjrgllwalq.supabase.co") {
  throw new Error("MARKETPLACE_PROJECT_REQUIRED");
}
const publicKey = Deno.env.get("SUPABASE_PUBLISHABLE_KEY")
  ?? Deno.env.get("SUPABASE_ANON_KEY")
  ?? "";
const gatewayUrl = Deno.env.get("MARKETPLACE_KYC_GATEWAY_URL") ?? "https://mobile-gateway.riverbanc.co.zm";
const serviceToken = Deno.env.get("MARKETPLACE_KYC_SERVICE_TOKEN") ?? "";

Deno.serve(createKycProcessingTrigger({
  supabaseUrl,
  publicKey,
  gatewayUrl,
  serviceToken,
  createClient,
}));
