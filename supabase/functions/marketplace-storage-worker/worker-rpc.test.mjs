import { describe, expect, it, vi } from "vitest";
import { createWorkerRpc } from "./worker-rpc.mjs";

describe("marketplace storage worker RPC boundary", () => {
  it("calls only the narrow public wrappers for page, object and scan", async () => {
    const rpc = vi.fn(async (name, args) => ({ data: { name, args }, error: null }));
    const workerRpc = createWorkerRpc({ rpc });
    const pageArgs = { p_after: null, p_before: "2026-12-31T12:00:00Z" };
    const objectArgs = { p_id: "f3090000-0000-4000-8000-000000000001" };
    const scanArgs = {
      p_id: "f3090000-0000-4000-8000-000000000001",
      p_version: "etag-1",
    };

    await workerRpc("marketplace_storage_worker_source_page", pageArgs);
    await workerRpc("marketplace_storage_worker_source_object", objectArgs);
    await workerRpc("marketplace_storage_worker_record_scan", scanArgs);

    expect(rpc.mock.calls).toEqual([
      ["marketplace_storage_worker_source_page", pageArgs],
      ["marketplace_storage_worker_source_object", objectArgs],
      ["marketplace_storage_worker_record_scan", scanArgs],
    ]);
  });

  it("rejects RPCs outside the explicit wrapper allowlist", async () => {
    const rpc = vi.fn();
    const workerRpc = createWorkerRpc({ rpc });
    await expect(workerRpc("marketplace_security_source_object", {}))
      .rejects.toThrow("WORKER_RPC_NOT_ALLOWED");
    expect(rpc).not.toHaveBeenCalled();
  });

  it("fails closed when the service-role wrapper returns an error", async () => {
    const rpc = vi.fn(async () => ({ data: null, error: new Error("permission denied") }));
    const workerRpc = createWorkerRpc({ rpc });
    await expect(
      workerRpc("marketplace_storage_worker_source_object", { p_id: "x" }),
    ).rejects.toThrow("WORKER_RPC_FAILED");
  });
});
