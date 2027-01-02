import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, stat, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeForensicsDispatchMarker } from "./forensics-dispatch.mjs";

const REQUEST = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const USER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const NOW = Date.parse("2027-01-02T10:00:00.000Z");

async function withDirectory(run) {
  const directory = await mkdtemp(join(tmpdir(), "riverbanc-forensics-dispatch-"));
  try { await run(directory); } finally { await rm(directory, { recursive: true, force: true }); }
}

test("writes a private atomic dispatch marker for a valid submitted borrower", async () => {
  await withDirectory(async (directory) => {
    const result = await writeForensicsDispatchMarker({
      directory, requestId: REQUEST, userId: USER,
      requestedAt: new Date(NOW).toISOString(), now: () => NOW,
    });
    assert.deepEqual(result, { accepted: true, alreadyPending: false });
    const path = join(directory, "forensics.request.json");
    const marker = JSON.parse(await readFile(path, "utf8"));
    assert.deepEqual(marker, {
      request_id: REQUEST,
      user_id: USER,
      requested_at: new Date(NOW).toISOString(),
    });
    assert.equal((await stat(path)).mode & 0o777, 0o640);
  });
});

test("coalesces a concurrent wake without overwriting the pending event", async () => {
  await withDirectory(async (directory) => {
    await writeForensicsDispatchMarker({
      directory, requestId: REQUEST, userId: USER,
      requestedAt: new Date(NOW).toISOString(), now: () => NOW,
    });
    const result = await writeForensicsDispatchMarker({
      directory,
      requestId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      userId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      requestedAt: new Date(NOW + 1000).toISOString(),
      now: () => NOW + 1000,
    });
    assert.deepEqual(result, { accepted: true, alreadyPending: true });
    const marker = JSON.parse(await readFile(join(directory, "forensics.request.json"), "utf8"));
    assert.equal(marker.request_id, REQUEST);
  });
});

test("rejects invalid ids and stale requested-at values", async () => {
  await withDirectory(async (directory) => {
    await assert.rejects(
      writeForensicsDispatchMarker({ directory, requestId: "bad", userId: USER, now: () => NOW }),
      /FORENSICS_DISPATCH_ID_REQUIRED/,
    );
    await assert.rejects(
      writeForensicsDispatchMarker({
        directory, requestId: REQUEST, userId: USER,
        requestedAt: "2026-12-31T00:00:00.000Z", now: () => NOW,
      }),
      /FORENSICS_DISPATCH_TIME_INVALID/,
    );
  });
});
