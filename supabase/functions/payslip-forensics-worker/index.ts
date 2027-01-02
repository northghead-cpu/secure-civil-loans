import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.50.0';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? '';
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
const EXPECTED_TOKEN_SHA256 = '036b3f6deaa724ddc2805f3535f8dc2927e275ea080b740e6e4cfb71e8766cbb';
if (SUPABASE_URL !== 'https://zdpeaxkormwjrgllwalq.supabase.co' || !SERVICE_ROLE_KEY) {
  throw new Error('MARKETPLACE_WORKER_CONFIGURATION_REQUIRED');
}

const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const headers = {
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store, private',
  'X-Content-Type-Options': 'nosniff',
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256 = /^[0-9a-f]{64}$/;

const reply = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers });

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', buffer));
  return Array.from(digest, (v) => v.toString(16).padStart(2, '0')).join('');
}

function constantTimeHexEqual(a: string, b: string): boolean {
  if (!SHA256.test(a) || !SHA256.test(b)) return false;
  let mismatch = 0;
  for (let i = 0; i < 64; i++) mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return mismatch === 0;
}

async function authenticated(req: Request): Promise<boolean> {
  const token = req.headers.get('authorization')?.match(/^Bearer ([0-9a-fA-F]{64})$/)?.[1];
  if (!token) return false;
  const digest = await sha256Hex(new TextEncoder().encode(token));
  return constantTimeHexEqual(digest, EXPECTED_TOKEN_SHA256);
}


async function readR2Document(source: Record<string, unknown>): Promise<Uint8Array> {
  const gatewayUrl = Deno.env.get('MARKETPLACE_KYC_GATEWAY_URL') ?? '';
  const serviceToken = Deno.env.get('MARKETPLACE_KYC_SERVICE_TOKEN') ?? '';
  if (
    serviceToken.length < 43 ||
    serviceToken.length > 128 ||
    !/^[A-Za-z0-9_-]+$/.test(serviceToken) ||
    typeof source.document_id !== 'string' || !UUID.test(source.document_id) ||
    typeof source.owner_id !== 'string' || !UUID.test(source.owner_id) ||
    typeof source.path !== 'string' || !source.path.startsWith(source.owner_id + '/') ||
    typeof source.version !== 'string' || source.version.length < 1 || source.version.length > 128 ||
    typeof source.size !== 'number' || !Number.isInteger(source.size) || source.size < 1 || source.size > 5242880
  ) throw new Error('R2_READ_CONFIGURATION_INVALID');

  let target: URL;
  try { target = new URL(gatewayUrl); } catch { throw new Error('R2_GATEWAY_URL_INVALID'); }
  if (target.protocol !== 'https:' || target.pathname !== '/' || target.search || target.hash || target.username || target.password) {
    throw new Error('R2_GATEWAY_URL_INVALID');
  }

  const response = await fetch(new URL('/marketplace/read', target), {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + serviceToken,
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    },
    body: JSON.stringify({
      document_id: source.document_id,
      owner_id: source.owner_id,
      storage_path: source.path,
      version: source.version,
    }),
    signal: AbortSignal.timeout(15000),
    redirect: 'error',
  });
  if (!response.ok) throw new Error(response.status === 409 ? 'R2_SOURCE_CHANGED' : 'R2_SOURCE_UNAVAILABLE');

  const contentLength = response.headers.get('content-length');
  if (contentLength !== null && (!/^\d+$/.test(contentLength) || Number(contentLength) > 5242880)) {
    throw new Error('R2_SOURCE_TOO_LARGE');
  }
  const version = response.headers.get('x-document-version');
  const shaHeader = response.headers.get('x-document-sha256');
  if (version !== source.version || !shaHeader || !SHA256.test(shaHeader)) {
    throw new Error('R2_SOURCE_CHANGED');
  }

  const bytes = new Uint8Array(await response.arrayBuffer());
  if (
    bytes.byteLength < 1 || bytes.byteLength > 5242880 ||
    (contentLength !== null && bytes.byteLength !== Number(contentLength)) ||
    bytes.byteLength !== source.size
  ) throw new Error('R2_SOURCE_SIZE_CHANGED');

  const digest = await sha256Hex(bytes);
  if (digest !== shaHeader || (typeof source.sha256 === 'string' && source.sha256 !== digest)) {
    bytes.fill(0);
    throw new Error('R2_SOURCE_INTEGRITY_FAILED');
  }
  return bytes;
}

async function readJsonBounded(req: Request): Promise<Record<string, unknown>> {
  if (!req.body) throw new Error('BODY_REQUIRED');
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > 32768) {
      await reader.cancel();
      throw new Error('BODY_TOO_LARGE');
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('INVALID_BODY');
  return parsed as Record<string, unknown>;
}

function validResult(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  if (!['review_required', 'no_indicators_detected', 'error'].includes(String(r.status))) return false;
  if (r.authenticity_verified !== false || typeof r.sha256 !== 'string' || !SHA256.test(r.sha256)) return false;
  if (!Array.isArray(r.findings) || r.findings.length > 100) return false;
  if (JSON.stringify(r).length > 30000) return false;
  if (r.status === 'no_indicators_detected' &&
      (r.findings.length !== 0 || !Array.isArray(r.textless_pages) || r.textless_pages.length !== 0)) return false;
  return true;
}

Deno.serve(async (req: Request) => {
  if (req.headers.has('origin')) return reply(403, { error: 'SERVER_ONLY' });
  if (req.method !== 'POST') return reply(405, { error: 'POST_REQUIRED' });
  if (req.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
    return reply(415, { error: 'JSON_REQUIRED' });
  }

  try {
    if (!(await authenticated(req))) return reply(401, { error: 'AUTH_REQUIRED' });
    const body = await readJsonBounded(req);
    const action = body.action;
    if (!['health', 'claim', 'read', 'complete'].includes(String(action))) {
      return reply(400, { error: 'INVALID_ACTION' });
    }

    if (action === 'health') {
      return reply(200, { ok: true, service: 'riverbanc-payslip-forensics', execution: 'on-demand' });
    }

    if (action !== 'claim' && (
      typeof body.id !== 'string' || !UUID.test(body.id) ||
      typeof body.lease !== 'string' || !UUID.test(body.lease)
    )) {
      return reply(400, { error: 'INVALID_LEASE' });
    }

    if (action === 'complete' && !validResult(body.result)) {
      return reply(400, { error: 'INVALID_RESULT' });
    }

    const rpc = async (rpcAction: string, id: string | null = null, lease: string | null = null, result: unknown = null) =>
      await admin.rpc('payslip_forensics_worker', {
        p_action: rpcAction,
        p_job_id: id,
        p_lease: lease,
        p_result: result,
      });

    if (action === 'claim') {
      const { data, error } = await rpc('claim');
      if (error) return reply(409, { error: 'JOB_UNAVAILABLE' });
      return reply(200, data);
    }

    const id = body.id as string;
    const lease = body.lease as string;

    if (action === 'complete') {
      const result = body.result as Record<string, unknown>;
      const storedResult = {
        ...result,
        worker: 'riverbanc-ec2-on-demand',
        engine: 'PDF Forensics Suite 1.2.0 / Riverbanc v1',
      };
      const { data, error } = await rpc('complete', id, lease, storedResult);
      if (error) return reply(409, { error: 'RESULT_NOT_RECORDED' });
      return reply(200, data);
    }

    const { data, error } = await rpc('read', id, lease);
    if (error || !data || typeof data !== 'object') return reply(409, { error: 'SOURCE_UNAVAILABLE' });

    const source = data as Record<string, unknown>;
    if (
      typeof source.path !== 'string' ||
      typeof source.size !== 'number' || !Number.isInteger(source.size) ||
      source.size < 1 || source.size > 5242880 ||
      typeof source.version !== 'string' || source.version.length < 1 ||
      typeof source.document_id !== 'string' || !UUID.test(source.document_id) ||
      typeof source.owner_id !== 'string' || !UUID.test(source.owner_id) ||
      !(
        (source.provider === 'supabase' && source.bucket === 'kyc-documents') ||
        (source.provider === 'cloudflare_r2' && source.bucket === 'riverbanc-marketplace-documents-primary')
      )
    ) {
      return reply(409, { error: 'SOURCE_UNAVAILABLE' });
    }

    let bytes: Uint8Array;
    if (source.provider === 'supabase' && source.bucket === 'kyc-documents') {
      const { data: blob, error: storageError } = await admin.storage.from('kyc-documents').download(source.path);
      if (storageError || !blob || blob.size !== source.size) return reply(409, { error: 'SOURCE_UNAVAILABLE' });
      bytes = new Uint8Array(await blob.arrayBuffer());
      if (bytes.byteLength !== source.size) return reply(409, { error: 'SOURCE_SIZE_CHANGED' });
    } else if (
      source.provider === 'cloudflare_r2' &&
      source.bucket === 'riverbanc-marketplace-documents-primary'
    ) {
      try {
        bytes = await readR2Document(source);
      } catch {
        return reply(409, { error: 'R2_SOURCE_UNAVAILABLE' });
      }
    } else {
      return reply(409, { error: 'SOURCE_UNAVAILABLE' });
    }
    const digest = await sha256Hex(bytes);

    const { error: bindError } = await rpc('bind_hash', id, lease, { sha256: digest });
    if (bindError) return reply(409, { error: 'SOURCE_INTEGRITY_FAILED' });

    const { data: latest, error: recheckError } = await rpc('read', id, lease);
    if (recheckError || !latest || typeof latest !== 'object') return reply(409, { error: 'SOURCE_CHANGED' });
    const current = latest as Record<string, unknown>;
    if (
      current.path !== source.path ||
      current.size !== source.size ||
      current.version !== source.version ||
      current.document_id !== source.document_id ||
      current.owner_id !== source.owner_id ||
      current.provider !== source.provider ||
      current.bucket !== source.bucket ||
      current.sha256 !== digest
    ) {
      return reply(409, { error: 'SOURCE_CHANGED' });
    }

    return new Response(bytes, {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Length': String(bytes.byteLength),
        'Cache-Control': 'no-store, private',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch {
    return reply(400, { error: 'INVALID_REQUEST' });
  }
});
