import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { appendFile, mkdir, open, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform, PassThrough } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { StringDecoder } from 'node:string_decoder';
import { createGunzip, createGzip } from 'node:zlib';

const magic = Buffer.from('ERWINB02');
const nonceSize = 12;
const headerSize = magic.length + nonceSize;
const tagSize = 16;

export function parseBackupKey(encoded: string | undefined): Buffer {
  if (!encoded || !/^[A-Za-z0-9+/]{43}=$/.test(encoded)) throw new Error('A 32-byte base64 backup key is required.');
  const key = Buffer.from(encoded, 'base64');
  if (key.length !== 32 || key.toString('base64') !== encoded) throw new Error('Invalid backup key encoding.');
  return key;
}

export interface EncryptedArtifactMetadata {
  sha256: string;
  plaintextBytes: number;
  encryptedBytes: number;
}

/** Compress before encryption; no plaintext reaches the filesystem. Atomic
 * publication prevents interrupted attempts being mistaken for complete files. */
export async function writeEncryptedArtifact(file: string, source: AsyncIterable<string | Uint8Array> | Iterable<string | Uint8Array>, key: Buffer, identity: string): Promise<EncryptedArtifactMetadata> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = file + '.' + randomUUID() + '.tmp';
  const nonce = randomBytes(nonceSize);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(identity));
  const digest = createHash('sha256');
  let plaintextBytes = 0;
  const measure = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      plaintextBytes += chunk.byteLength;
      digest.update(chunk);
      callback(null, chunk);
    },
  });
  try {
    await appendFile(temporary, Buffer.concat([magic, nonce]), { flag: 'wx', mode: 0o600 });
    await pipeline(Readable.from(source), measure, createGzip(), cipher, createWriteStream(temporary, { flags: 'a', mode: 0o600 }));
    await appendFile(temporary, cipher.getAuthTag(), { mode: 0o600 });
    const encryptedBytes = (await stat(temporary)).size;
    await rename(temporary, file);
    return { sha256: digest.digest('hex'), plaintextBytes, encryptedBytes };
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** The caller must only commit staged recovery writes after exhausting this
 * iterator; AES-GCM checks authenticity at the end of the stream. */
export async function* readEncryptedArtifact(file: string, key: Buffer, identity: string): AsyncGenerator<Buffer> {
  const handle = await open(file, 'r');
  let size: number;
  let header: Buffer;
  let tag: Buffer;
  try {
    size = (await handle.stat()).size;
    if (size <= headerSize + tagSize) throw new Error('Invalid encrypted backup artifact.');
    header = Buffer.alloc(headerSize);
    tag = Buffer.alloc(tagSize);
    if ((await handle.read(header, 0, headerSize, 0)).bytesRead !== headerSize
      || !header.subarray(0, magic.length).equals(magic)
      || (await handle.read(tag, 0, tagSize, size - tagSize)).bytesRead !== tagSize) {
      throw new Error('Invalid encrypted backup artifact.');
    }
  } finally {
    await handle.close();
  }
  const decipher = createDecipheriv('aes-256-gcm', key, header.subarray(magic.length));
  decipher.setAAD(Buffer.from(identity));
  decipher.setAuthTag(tag);
  const output = new PassThrough();
  const source = createReadStream(file, { start: headerSize, end: size - tagSize - 1 });
  const completed = pipeline(source, decipher, createGunzip(), output);
  // Handle the pipeline rejection even when the consumer abandons iteration.
  void completed.catch(() => undefined);
  try {
    for await (const chunk of output) yield chunk as Buffer;
    await completed;
  } finally {
    output.destroy();
    await completed.catch(() => undefined);
  }
}

/** Strict LF framing preserves U+2028/U+2029 within JSON. Bound the maximum
 * individual record so a corrupt or unexpectedly huge record fails closed. */
export async function* readArtifactJsonl(source: AsyncIterable<Buffer>, maxRecordBytes = 64 * 1024 * 1024): AsyncGenerator<string> {
  const decoder = new StringDecoder('utf8');
  let partial = '';
  for await (const buffer of source) {
    partial += decoder.write(buffer);
    let newline: number;
    while ((newline = partial.indexOf('\n')) >= 0) {
      const line = partial.slice(0, newline);
      partial = partial.slice(newline + 1);
      if (Buffer.byteLength(line) > maxRecordBytes || !line.length) throw new Error('Invalid backup JSONL record.');
      yield line;
    }
    if (Buffer.byteLength(partial) > maxRecordBytes) throw new Error('Backup JSONL record exceeds limit.');
  }
  partial += decoder.end();
  if (partial.length) throw new Error('Truncated backup JSONL record.');
}

export interface VerifiedOffsiteAllowance {
  verifiedAtMs: number;
  /** Remaining free capacity after accounting for other objects and usage. */
  storageBytes: number;
  remainingUploadRequests: number;
  remainingDownloadBytes: number;
  remainingDownloadRequests: number;
  zeroCost: boolean;
}

/** Conservative maximum 35 daily + 13 monthly artifacts, allowance for a
 * complete recovery, and sufficient upload requests. Never infer free service
 * from credentials or a vendor's advertised offer. Runtime has no trusted
 * allowance source by default and therefore keeps local encrypted copies. */
export function evaluateOffsiteAllowance(encryptedBackupBytes: number, allowance?: VerifiedOffsiteAllowance, now = Date.now()): { eligible: boolean; reason: string } {
  if (!Number.isSafeInteger(encryptedBackupBytes) || encryptedBackupBytes <= 0
    || !allowance || !allowance.zeroCost || !Number.isFinite(allowance.verifiedAtMs)
    || now < allowance.verifiedAtMs || now - allowance.verifiedAtMs > 24 * 60 * 60 * 1000) {
    return { eligible: false, reason: 'Free off-site allowance is not verified.' };
  }
  const reserved = encryptedBackupBytes * 50;
  const values = [allowance.storageBytes, allowance.remainingUploadRequests, allowance.remainingDownloadBytes, allowance.remainingDownloadRequests];
  if (!Number.isSafeInteger(reserved) || values.some(value => !Number.isSafeInteger(value) || value < 0)
    || allowance.storageBytes < reserved || allowance.remainingDownloadBytes < reserved
    || allowance.remainingUploadRequests < 50 || allowance.remainingDownloadRequests < 50) {
    return { eligible: false, reason: 'Free allowance cannot cover retention and recovery.' };
  }
  return { eligible: true, reason: 'Free allowance covers the measured artifact projection.' };
}

const developmentKey = Buffer.alloc(32, 91).toString('base64');
export function backupKeyFromEnv(env: NodeJS.ProcessEnv): Buffer {
  const production = env.ERWIN_DEPLOYMENT_MODE?.trim().toLowerCase() === 'production';
  const encoded = env.MAINTENANCE_BACKUP_KEY ?? (production ? undefined : developmentKey);
  if (production && encoded === developmentKey) throw new Error('Development backup key cannot be used in production.');
  return parseBackupKey(encoded);
}

export interface OffsiteBackupAdapter {
  /** A trusted server-side provider adapter must verify an account's actual
   * remaining free allowance and a hard zero-overage cap; never use browser or
   * untrusted manifest values. No concrete provider is configured by default. */
  verifiedAllowance(): Promise<VerifiedOffsiteAllowance | undefined>;
  /** Implementations must enforce a hard cap while transferring and publish
   * the manifest last. No retry on ambiguous external acknowledgements. */
  uploadEncryptedBackup(input: { directory: string; backupId: string; encryptedBytes: number; maxRequests: number }): Promise<void>;
}
export async function copyBackupOffsiteIfFree(input: { adapter?: OffsiteBackupAdapter; directory:string; backupId:string; encryptedBytes:number; artifacts:number; now?:number }) {
  if (!input.adapter) return { status:'not-configured', warning:'Local protection only: free off-site allowance is not verified.' };
  const allowance=await input.adapter.verifiedAllowance().catch(()=>undefined);
  const assessment=evaluateOffsiteAllowance(input.encryptedBytes,allowance,input.now);
  // 50 copies including retention calendar boundaries; allow a PUT, verification HEAD, retrieval GET, and
  // deletion per artifact for conservative request accounting. Existing
  // usage and provider-specific multipart overhead must already be included
  // in the trusted adapter receipt.
  const requests=input.artifacts*50*4;
  if (!assessment.eligible || !allowance || !Number.isSafeInteger(requests) || requests<=0
    || allowance.remainingUploadRequests<requests || allowance.remainingDownloadRequests<requests) {
    return { status:'skipped-unverified', warning:'Local protection only: free storage, requests and recovery allowance not verified.' };
  }
  try {
    await input.adapter.uploadEncryptedBackup({directory:input.directory,backupId:input.backupId,encryptedBytes:input.encryptedBytes,maxRequests:input.artifacts*4});
    return {status:'succeeded',warning:null};
  } catch {
    // Local encrypted backup remains successful; do not retry unknown upload.
    return {status:'failed',warning:'Local backup succeeded; off-site copy failed or is uncertain.'};
  }
}
