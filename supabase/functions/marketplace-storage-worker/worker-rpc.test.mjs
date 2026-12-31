import { describe, expect, it, vi } from "vitest";
import { createWorkerRpc } from "./worker-rpc.mjs";

describe("marketplace storage worker private RPC boundary", () => {
  it("routes page, object and scan recording through the private schema", async () => {
    const rpc = vi.fn(async (name, args) => ({ data: { name, args }, error: null }));
    const schema = vi.fn(() => ({ rpc }));
    const workerRpc = createWorkerRpc({ schema });
    const pageArgs = { p_after: null, p_before: "2026-12-31T12:00:00Z" };
    const objectArgs = { p_id: "f3090000-0000-4000-8000-000000000001" };
    const scanArgs = {
      p_id: "f3090000-0000-4000-8000-000000000001",
      p_version: "etag-1",
    };

    await workerRpc("marketplace_security_source_page", pageArgs);
    await workerRpc("marketplace_security_source_object", objectArgs);
    await workerRpc("record_marketplace_storage_scan", scanArgs);

    expect(schema).toHaveBeenCalledTimes(1);
    expect(schema).toHaveBeenCalledWith("private");
    expect(rpc.mock.calls).toEqual([
      ["marketplace_security_source_page", pageArgs],
      ["marketplace_security_source_object", objectArgs],
      ["record_marketplace_storage_scan", scanArgs],
    ]);
  });

  it("rejects RPCs outside the explicit worker allowlist", async () => {
    const rpc = vi.fn();
    const workerRpc = createWorkerRpc({ schema: () => ({ rpc }) });
    await expect(workerRpc("delete_everything", {})).rejects.toThrow("WORKER_RPC_NOT_ALLOWED");
    expect(rpc).not.toHaveBeenCalled();
  });

  it("fails closed when the private schema RPC returns an error", async () => {
    const rpc = vi.fn(async () => ({ data: null, error: new Error("permission denied") }));
    const workerRpc = createWorkerRpc({ schema: () => ({ rpc }) });
    await expect(
      workerRpc("marketplace_security_source_object", { p_id: "x" }),
    ).rejects.toThrow("WORKER_RPC_FAILED");
  });
});
