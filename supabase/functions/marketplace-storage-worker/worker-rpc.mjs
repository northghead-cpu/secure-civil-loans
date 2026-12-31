export function createWorkerRpc(client) {
  if (!client || typeof client.schema !== "function") {
    throw new Error("WORKER_DATABASE_CLIENT_REQUIRED");
  }
  const db = client.schema("private");
  return async function workerRpc(name, args) {
    if (![
      "marketplace_security_source_page",
      "marketplace_security_source_object",
      "record_marketplace_storage_scan",
    ].includes(name)) {
      throw new Error("WORKER_RPC_NOT_ALLOWED");
    }
    const { data, error } = await db.rpc(name, args);
    if (error) throw new Error("WORKER_RPC_FAILED");
    return data;
  };
}
