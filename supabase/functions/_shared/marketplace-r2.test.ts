import { describe, expect, it } from "vitest";
import { sha256Hex } from "./marketplace-r2.ts";

describe("marketplace R2 SHA-256 helper", () => {
  it("hashes a sliced byte view using an ArrayBuffer-backed digest input", async () => {
    const source = new TextEncoder().encode("xabcdy");
    const sliced = source.subarray(1, 5);
    expect(sliced.byteOffset).toBeGreaterThan(0);
    await expect(sha256Hex(sliced)).resolves.toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });
});
