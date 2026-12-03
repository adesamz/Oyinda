import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { env } from '../../config/env.js';
import { decryptField, encryptField } from '../../lib/crypto.js';

/**
 * Encrypted object storage (envelope encryption). Each object gets a random 256-bit data key; the data key is
 * wrapped with the master key held by the KMS adapter (local key in development, HSM/KMS in production).
 * Object keys are random and never derived from user input, so path traversal is impossible.
 */
const KEY_RE = /^[a-f0-9]{48}$/;
const relPath = (key: string) => {
  if (!KEY_RE.test(key)) throw new Error('Invalid storage key');
  return [key.slice(0, 2), key.slice(2, 4), key];
};
const pathFor = (key: string) => join(resolve(env().STORAGE_DIR), ...relPath(key));

/** Where the ciphertext lives. Only ciphertext ever reaches a backend. */
interface Backend { put(key: string, ct: Buffer): Promise<void>; get(key: string): Promise<Buffer>; del(key: string): Promise<void> }

const local: Backend = {
  async put(key, ct) {
    const p = pathFor(key);
    await mkdir(join(p, '..'), { recursive: true, mode: 0o700 });
    await writeFile(p, ct, { mode: 0o600 });
  },
  get: (key) => readFile(pathFor(key)),
  del: (key) => rm(pathFor(key), { force: true }),
};

/**
 * Supabase Storage, through its REST API with the service-role key (server side only). The bucket is private: it is
 * created private if missing, and the API refuses to use a bucket that has been made public.
 */
function supabase(): Backend {
  const e = env();
  const base = `${e.SUPABASE_URL!.replace(/\/+$/, '')}/storage/v1`;
  const bucket = e.SUPABASE_STORAGE_BUCKET;
  const headers = { authorization: `Bearer ${e.SUPABASE_SERVICE_ROLE_KEY}`, apikey: e.SUPABASE_SERVICE_ROLE_KEY! };
  const fail = async (what: string, r: Response) => new Error(`Supabase Storage ${what} failed: HTTP ${r.status} ${(await r.text().catch(() => '')).slice(0, 200)}`);
  let ready: Promise<void> | undefined;
  const ensureBucket = () => (ready ??= (async () => {
    const r = await fetch(`${base}/bucket/${bucket}`, { headers });
    if (r.ok) {
      if ((await r.json()).public) throw new Error(`Supabase Storage bucket ${bucket} is public; documents need a private bucket`);
      return;
    }
    const c = await fetch(`${base}/bucket`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ id: bucket, name: bucket, public: false, file_size_limit: Math.ceil(e.MAX_UPLOAD_MB * 1.01 * 1024 * 1024) + 1024 }) });
    if (!c.ok) throw await fail('bucket creation', c);
  })().catch((err) => { ready = undefined; throw err; }));
  const url = (key: string) => `${base}/object/${bucket}/${relPath(key).join('/')}`;
  return {
    async put(key, ct) {
      await ensureBucket();
      const r = await fetch(url(key), { method: 'POST', headers: { ...headers, 'content-type': 'application/octet-stream', 'x-upsert': 'false' }, body: new Uint8Array(ct) });
      if (!r.ok) throw await fail('upload', r);
    },
    async get(key) {
      await ensureBucket();
      const r = await fetch(url(key), { headers });
      if (!r.ok) throw await fail('download', r);
      return Buffer.from(await r.arrayBuffer());
    },
    async del(key) {
      await ensureBucket();
      const r = await fetch(`${base}/object/${bucket}`, { method: 'DELETE', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ prefixes: [relPath(key).join('/')] }) });
      if (!r.ok && r.status !== 404) throw await fail('delete', r);
    },
  };
}

let cachedBackend: { kind: string; b: Backend } | undefined;
const backend = (): Backend => {
  const kind = env().STORAGE_BACKEND;
  if (cachedBackend?.kind !== kind) cachedBackend = { kind, b: kind === 'supabase' ? supabase() : local };
  return cachedBackend.b;
};
/** Tests only: forget the cached backend after changing the configuration. */
export const resetStorageBackend = () => { cachedBackend = undefined; };

export async function putObject(data: Buffer) {
  const key = randomBytes(24).toString('hex');
  const dataKey = randomBytes(32);
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', dataKey, iv);
  const ct = Buffer.concat([c.update(data), c.final()]);
  await backend().put(key, ct);
  return { storageKey: key, wrappedKey: encryptField(dataKey.toString('base64')), iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), keyId: env().DATA_KEY_ID };
}

export async function getObject(v: { storage_key: string; enc_wrapped_key: string; enc_iv: string; enc_tag: string }) {
  const ct = await backend().get(v.storage_key);
  const d = createDecipheriv('aes-256-gcm', Buffer.from(decryptField(v.enc_wrapped_key), 'base64'), Buffer.from(v.enc_iv, 'base64'));
  d.setAuthTag(Buffer.from(v.enc_tag, 'base64'));
  return Buffer.concat([d.update(ct), d.final()]);
}

export async function deleteObject(key: string) {
  await backend().del(key);
}
