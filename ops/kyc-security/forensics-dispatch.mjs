import { mkdir, open, link, unlink, lstat, readFile, chmod } from "node:fs/promises";
import { join } from "node:path";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_FUTURE_MS = 5 * 60 * 1000;

function parseMarker(raw, nowMs) {
  let value;
  try { value = JSON.parse(raw); } catch { throw Error("FORENSICS_DISPATCH_MARKER_INVALID"); }
  if (
    !value || typeof value !== "object" || Array.isArray(value) ||
    Object.keys(value).sort().join(",") !== "request_id,requested_at,user_id" ||
    !UUID.test(value.request_id ?? "") || !UUID.test(value.user_id ?? "") ||
    typeof value.requested_at !== "string"
  ) throw Error("FORENSICS_DISPATCH_MARKER_INVALID");

  const requestedAt = Date.parse(value.requested_at);
  if (!Number.isFinite(requestedAt) || requestedAt > nowMs + MAX_FUTURE_MS || nowMs - requestedAt > MAX_AGE_MS) {
    throw Error("FORENSICS_DISPATCH_MARKER_EXPIRED");
  }
  return value;
}

async function inspectExisting(target, nowMs) {
  let metadata;
  try { metadata = await lstat(target); } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > 2048 || (metadata.mode & 0o022) !== 0) {
    throw Error("FORENSICS_DISPATCH_MARKER_UNSAFE");
  }
  return Boolean(parseMarker(await readFile(target, "utf8"), nowMs).request_id);
}

export async function writeForensicsDispatchMarker({
  directory = "/run/riverbanc-kyc-dispatch",
  requestId,
  userId,
  requestedAt = new Date().toISOString(),
  now = () => Date.now(),
}) {
  if (!UUID.test(requestId ?? "") || !UUID.test(userId ?? "")) throw Error("FORENSICS_DISPATCH_ID_REQUIRED");
  const nowMs = now();
  const requestedTimestamp = Date.parse(requestedAt);
  if (typeof requestedAt !== "string" || !Number.isFinite(requestedTimestamp) ||
      requestedTimestamp > nowMs + MAX_FUTURE_MS || nowMs - requestedTimestamp > MAX_AGE_MS) {
    throw Error("FORENSICS_DISPATCH_TIME_INVALID");
  }

  await mkdir(directory, { recursive: true, mode: 0o770 });
  const target = join(directory, "forensics.request.json");
  if (await inspectExisting(target, nowMs)) return { accepted: true, alreadyPending: true };

  const temporary = join(directory, ".forensics-" + requestId + ".tmp");
  let handle;
  try {
    handle = await open(temporary, "wx", 0o640);
    await handle.writeFile(JSON.stringify({
      request_id: requestId, user_id: userId, requested_at: requestedAt,
    }), "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    // Both systemd oneshots use UMask=0077; grant only the shared group read access.
    await chmod(temporary, 0o640);
    await link(temporary, target);
    return { accepted: true, alreadyPending: false };
  } catch (error) {
    if (error?.code === "EEXIST" && await inspectExisting(target, now())) {
      return { accepted: true, alreadyPending: true };
    }
    throw error;
  } finally {
    if (handle) await handle.close().catch(() => {});
    await unlink(temporary).catch((error) => { if (error?.code !== "ENOENT") throw error; });
  }
}
