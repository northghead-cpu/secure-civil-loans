export function createWorkerRpc(client) {
  if (!client || typeof client.rpc !== "function") {
    throw new Error("WORKER_DATABASE_CLIENT_REQUIRED");
  }
  const allowed = new Set([
    "marketplace_security_source_page",
    "marketplace_security_source_object",
    "record_marketplace_storage_scan",
    "marketplace_kyc_storage_worker_source_page",
    "marketplace_kyc_storage_worker_source_page_for_user",
    "marketplace_kyc_record_extraction",
    "marketplace_mobile_storage_worker_source_page",
    "marketplace_mobile_storage_worker_source_object",
    "marketplace_mobile_storage_worker_record_scan",
  ]);
  return async function workerRpc(name, args) {
    if (!allowed.has(name)) {
      throw new Error("WORKER_RPC_NOT_ALLOWED");
    }
    const { data, error } = await client.rpc(name, args);
    if (error) throw new Error("WORKER_RPC_FAILED");
    return data;
  };
}
