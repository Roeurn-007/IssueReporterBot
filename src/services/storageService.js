const fs = require('fs');
const path = require('path');
const { config } = require('../config/env');

let bucketReadyPromise = null;

function isSupabaseStorageEnabled() {
  return Boolean(config.supabaseUrl && config.supabaseSecretKey);
}

function authHeaders(extra = {}) {
  return {
    apikey: config.supabaseSecretKey,
    Authorization: `Bearer ${config.supabaseSecretKey}`,
    ...extra,
  };
}

function encodeObjectPath(objectKey) {
  return String(objectKey)
    .replace(/^\/+/, '')
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/');
}

/**
 * Ensure the configured private Supabase Storage bucket exists.
 */
async function ensureStorageBucket() {
  if (!isSupabaseStorageEnabled()) return false;
  if (bucketReadyPromise) return bucketReadyPromise;

  bucketReadyPromise = (async () => {
    const bucket = config.supabaseStorageBucket;
    const checkRes = await fetch(`${config.supabaseUrl}/storage/v1/bucket/${encodeURIComponent(bucket)}`, {
      headers: authHeaders(),
    });
    if (checkRes.ok) return true;

    const createRes = await fetch(`${config.supabaseUrl}/storage/v1/bucket`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ id: bucket, name: bucket, public: false }),
    });
    if (createRes.ok || createRes.status === 409) return true;

    const body = await createRes.text();
    throw new Error(`Failed to ensure Supabase bucket "${bucket}" (${createRes.status}): ${body}`);
  })().catch((err) => {
    bucketReadyPromise = null;
    throw err;
  });

  return bucketReadyPromise;
}

async function uploadFileToStorage(objectKey, buffer, contentType = 'application/octet-stream') {
  if (!isSupabaseStorageEnabled()) return null;
  await ensureStorageBucket();

  const bucket = config.supabaseStorageBucket;
  const url = `${config.supabaseUrl}/storage/v1/object/${encodeURIComponent(bucket)}/${encodeObjectPath(objectKey)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: authHeaders({
      'Content-Type': contentType,
      'x-upsert': 'true',
    }),
    body: buffer,
  });

  if (!res.ok) {
    const msg = await res.text();
    throw new Error(`Supabase Storage upload failed (${res.status}): ${msg}`);
  }
  return `supabase://${bucket}/${objectKey}`;
}

async function downloadFileFromStorage(objectKey) {
  if (!isSupabaseStorageEnabled()) return null;
  const bucket = config.supabaseStorageBucket;
  const url = `${config.supabaseUrl}/storage/v1/object/${encodeURIComponent(bucket)}/${encodeObjectPath(objectKey)}`;
  const res = await fetch(url, { headers: authHeaders() });
  if (res.status === 404) return null;
  if (!res.ok) {
    const msg = await res.text();
    throw new Error(`Supabase Storage download failed (${res.status}): ${msg}`);
  }
  const arr = await res.arrayBuffer();
  return Buffer.from(arr);
}

async function deleteFileFromStorage(objectKey) {
  if (!isSupabaseStorageEnabled() || !objectKey) return false;
  const bucket = config.supabaseStorageBucket;
  const url = `${config.supabaseUrl}/storage/v1/object/${encodeURIComponent(bucket)}/${encodeObjectPath(objectKey)}`;
  const res = await fetch(url, {
    method: 'DELETE',
    headers: authHeaders(),
  });
  return res.ok || res.status === 404;
}

function extractStorageKey(filePath, folder, fallbackName) {
  if (typeof filePath === 'string' && filePath.startsWith('supabase://')) {
    const withoutScheme = filePath.slice('supabase://'.length);
    const slashIdx = withoutScheme.indexOf('/');
    if (slashIdx !== -1) return withoutScheme.slice(slashIdx + 1);
  }
  const name = fallbackName || (filePath ? path.basename(filePath) : '');
  return name ? `${folder}/${name}` : null;
}

/**
 * Return a local readable path for an attachment, restoring from Supabase Storage if local disk was wiped.
 */
async function ensureLocalAttachmentFile(att) {
  if (!att) return null;
  if (att.file_path && !att.file_path.startsWith('supabase://') && fs.existsSync(att.file_path)) {
    return att.file_path;
  }

  const fileName = att.file_name || (att.file_path ? path.basename(att.file_path) : null);
  if (!fileName) return null;

  const localCachePath = path.join(config.paths.screenshots, path.basename(fileName));
  if (fs.existsSync(localCachePath)) {
    return localCachePath;
  }

  if (!isSupabaseStorageEnabled()) return null;
  const objectKey = extractStorageKey(att.file_path, 'screenshots', fileName);
  if (!objectKey) return null;

  try {
    const buf = await downloadFileFromStorage(objectKey);
    if (!buf || buf.length === 0) return null;
    fs.mkdirSync(path.dirname(localCachePath), { recursive: true });
    fs.writeFileSync(localCachePath, buf);
    return localCachePath;
  } catch (err) {
    console.error('[Storage] Failed restoring attachment from Supabase:', err.message);
    return null;
  }
}

/**
 * Return a local readable path for an export file, restoring from Supabase Storage if local disk was wiped.
 */
async function ensureLocalExportFile(record) {
  if (!record) return null;
  if (record.file_path && !record.file_path.startsWith('supabase://') && fs.existsSync(record.file_path)) {
    return record.file_path;
  }

  const fileName = record.filename || (record.file_path ? path.basename(record.file_path) : null);
  if (!fileName) return null;

  const localCachePath = path.join(config.paths.exports, path.basename(fileName));
  if (fs.existsSync(localCachePath)) {
    return localCachePath;
  }

  if (!isSupabaseStorageEnabled()) return null;
  const objectKey = extractStorageKey(record.file_path, 'exports', fileName);
  if (!objectKey) return null;

  try {
    const buf = await downloadFileFromStorage(objectKey);
    if (!buf || buf.length === 0) return null;
    fs.mkdirSync(path.dirname(localCachePath), { recursive: true });
    fs.writeFileSync(localCachePath, buf);
    return localCachePath;
  } catch (err) {
    console.error('[Storage] Failed restoring export from Supabase:', err.message);
    return null;
  }
}

module.exports = {
  isSupabaseStorageEnabled,
  ensureStorageBucket,
  uploadFileToStorage,
  downloadFileFromStorage,
  deleteFileFromStorage,
  extractStorageKey,
  ensureLocalAttachmentFile,
  ensureLocalExportFile,
};
