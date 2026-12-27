import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Transform, type TransformCallback } from 'node:stream';

export const BACKUP_ENVELOPE_MAGIC = Buffer.from('GLXCENC1', 'ascii');
export const BACKUP_ENVELOPE_VERSION = 1;
export const BACKUP_STREAM_CHUNK_SIZE = 64 * 1024; // 64 KB
const BACKUP_HEADER_LENGTH = 70; // 8 magic + 1 ver + 1 flags + 4 chunk + 4 N + 4 r + 4 p + 32 salt + 12 baseNonce
const GCM_TAG_LENGTH = 16;
const CHUNK_HEADER_LENGTH = 5; // 1 byte chunkFlags + 4 bytes uint32BE cipherLen

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;

export class BackupCryptoError extends Error {
  statusCode: number;
  code: string;

  constructor(message: string, statusCode = 400, code = 'BACKUP_CRYPTO_ERROR') {
    super(message);
    this.name = 'BackupCryptoError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export class BackupWrongPasswordError extends BackupCryptoError {
  constructor(
    message = 'Senha incorreta para este backup criptografado. Tente novamente sem precisar reenviar o arquivo.'
  ) {
    super(message, 422, 'WRONG_BACKUP_PASSWORD');
    this.name = 'BackupWrongPasswordError';
  }
}

function deriveChunkNonce(baseNonce: Buffer, chunkIndex: number): Buffer {
  const nonce = Buffer.from(baseNonce);
  const idxBuf = Buffer.alloc(8);
  idxBuf.writeBigUInt64BE(BigInt(chunkIndex), 0);
  for (let i = 0; i < 8; i += 1) {
    nonce[4 + i] ^= idxBuf[i];
  }
  return nonce;
}

function buildChunkAad(headerBytes: Buffer, chunkIndex: number, isFinal: boolean): Buffer {
  const aad = Buffer.alloc(headerBytes.length + 9);
  headerBytes.copy(aad, 0);
  aad.writeBigUInt64BE(BigInt(chunkIndex), headerBytes.length);
  aad[headerBytes.length + 8] = isFinal ? 1 : 0;
  return aad;
}

function buildEnvelopeHeader(salt: Buffer, baseNonce: Buffer): Buffer {
  const header = Buffer.alloc(BACKUP_HEADER_LENGTH);
  BACKUP_ENVELOPE_MAGIC.copy(header, 0);
  header[8] = BACKUP_ENVELOPE_VERSION;
  header[9] = 0; // reserved flags
  header.writeUInt32BE(BACKUP_STREAM_CHUNK_SIZE, 10);
  header.writeUInt32BE(SCRYPT_N, 14);
  header.writeUInt32BE(SCRYPT_R, 18);
  header.writeUInt32BE(SCRYPT_P, 22);
  salt.copy(header, 26);
  baseNonce.copy(header, 58);
  return header;
}

function parseEnvelopeHeader(header: Buffer): {
  chunkSize: number;
  scryptN: number;
  scryptR: number;
  scryptP: number;
  salt: Buffer;
  baseNonce: Buffer;
} {
  if (header.length < BACKUP_HEADER_LENGTH) {
    throw new BackupCryptoError('Arquivo criptografado incompleto ou truncado.', 400);
  }
  if (!header.subarray(0, 8).equals(BACKUP_ENVELOPE_MAGIC)) {
    throw new BackupCryptoError('Cabeçalho de backup criptografado inválido.', 400);
  }
  const version = header[8];
  if (version !== BACKUP_ENVELOPE_VERSION) {
    throw new BackupCryptoError(`Versão de criptografia não suportada (v${version}).`, 400);
  }
  const chunkSize = header.readUInt32BE(10);
  const scryptN = header.readUInt32BE(14);
  const scryptR = header.readUInt32BE(18);
  const scryptP = header.readUInt32BE(22);

  if (chunkSize < 4096 || chunkSize > 1024 * 1024) {
    throw new BackupCryptoError('Tamanho de bloco inválido no cabeçalho criptografado.', 400);
  }
  if (scryptN < 1024 || scryptN > 131072 || scryptR < 1 || scryptR > 32 || scryptP < 1 || scryptP > 16) {
    throw new BackupCryptoError('Parâmetros scrypt inválidos no arquivo criptografado.', 400);
  }

  return {
    chunkSize,
    scryptN,
    scryptR,
    scryptP,
    salt: Buffer.from(header.subarray(26, 58)),
    baseNonce: Buffer.from(header.subarray(58, 70)),
  };
}

/**
 * Streaming AES-256-GCM + scrypt transform stream (64 KB authenticated chunks).
 * Authenticates the full 70-byte binary header, sequential chunk index, and final-chunk flag
 * to block tampering, truncation, and chunk reordering.
 */
export function createBackupEncryptStream(password: string): Transform {
  if (!password || password.length < 4) {
    throw new BackupCryptoError('A senha de criptografia deve ter ao menos 4 caracteres.', 400);
  }

  const salt = crypto.randomBytes(32);
  const baseNonce = crypto.randomBytes(12);
  const header = buildEnvelopeHeader(salt, baseNonce);
  const key = crypto.scryptSync(password, salt, 32, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM,
  });

  let headerEmitted = false;
  let chunkIndex = 0;
  let pendingChunks: Buffer[] = [];
  let pendingLength = 0;

  const encryptChunk = (plaintext: Buffer, isFinal: boolean): Buffer => {
    const nonce = deriveChunkNonce(baseNonce, chunkIndex);
    const aad = buildChunkAad(header, chunkIndex, isFinal);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(aad);
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    const frameHeader = Buffer.alloc(CHUNK_HEADER_LENGTH);
    frameHeader[0] = isFinal ? 1 : 0;
    frameHeader.writeUInt32BE(encrypted.length, 1);
    chunkIndex += 1;
    return Buffer.concat([frameHeader, encrypted, tag]);
  };

  const pullExact = (count: number): Buffer => {
    const out = Buffer.allocUnsafe(count);
    let offset = 0;
    while (offset < count && pendingChunks.length > 0) {
      const head = pendingChunks[0];
      const need = count - offset;
      if (head.length <= need) {
        head.copy(out, offset);
        offset += head.length;
        pendingChunks.shift();
      } else {
        head.copy(out, offset, 0, need);
        pendingChunks[0] = head.subarray(need);
        offset += need;
      }
    }
    pendingLength -= count;
    return out;
  };

  return new Transform({
    highWaterMark: BACKUP_STREAM_CHUNK_SIZE,
    transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback) {
      try {
        if (!headerEmitted) {
          this.push(header);
          headerEmitted = true;
        }
        if (chunk.length > 0) {
          pendingChunks.push(chunk);
          pendingLength += chunk.length;
        }
        // Keep at least 1 byte buffered until flush so the final chunk always carries isFinal=true
        while (pendingLength > BACKUP_STREAM_CHUNK_SIZE) {
          const block = pullExact(BACKUP_STREAM_CHUNK_SIZE);
          this.push(encryptChunk(block, false));
        }
        callback();
      } catch (err) {
        callback(err instanceof Error ? err : new Error(String(err)));
      }
    },
    flush(callback: TransformCallback) {
      try {
        if (!headerEmitted) {
          this.push(header);
          headerEmitted = true;
        }
        const remaining = pendingLength > 0 ? Buffer.concat(pendingChunks, pendingLength) : Buffer.alloc(0);
        pendingChunks = [];
        pendingLength = 0;
        this.push(encryptChunk(remaining, true));
        key.fill(0);
        callback();
      } catch (err) {
        key.fill(0);
        callback(err instanceof Error ? err : new Error(String(err)));
      }
    },
  });
}

async function readExactFromFd(
  fd: number,
  length: number,
  position: number
): Promise<{ buffer: Buffer; bytesRead: number }> {
  const buffer = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) {
    const readCount = fs.readSync(fd, buffer, total, length - total, position + total);
    if (readCount === 0) break;
    total += readCount;
  }
  return { buffer: total === length ? buffer : buffer.subarray(0, total), bytesRead: total };
}

/**
 * Inspects only the first 8 bytes of a file on disk to determine if it uses the GLXCENC1 envelope.
 */
export async function inspectBackupFileEncrypted(filePath: string): Promise<boolean> {
  const fd = fs.openSync(filePath, 'r');
  try {
    const probe = Buffer.alloc(8);
    const bytesRead = fs.readSync(fd, probe, 0, 8, 0);
    return bytesRead === 8 && probe.equals(BACKUP_ENVELOPE_MAGIC);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Streams authenticated decryption of a GLXCENC1 file directly from disk to disk in 64 KB chunks.
 * Verifies every chunk's GCM authentication tag, sequential index, header AAD, and final-chunk flag.
 */
export async function decryptBackupFileStreaming(
  inputPath: string,
  outputPath: string,
  password: string
): Promise<void> {
  if (!password) {
    throw new BackupWrongPasswordError('Informe a senha para descriptografar este backup.');
  }

  const stat = fs.statSync(inputPath);
  if (stat.size < BACKUP_HEADER_LENGTH + CHUNK_HEADER_LENGTH + GCM_TAG_LENGTH) {
    throw new BackupCryptoError('Arquivo criptografado corrompido ou truncado.', 400);
  }

  const fd = fs.openSync(inputPath, 'r');
  let outHandle: fs.promises.FileHandle | null = null;
  let key: Buffer | null = null;

  try {
    const { buffer: headerBuf, bytesRead: headerRead } = await readExactFromFd(
      fd,
      BACKUP_HEADER_LENGTH,
      0
    );
    if (headerRead < BACKUP_HEADER_LENGTH) {
      throw new BackupCryptoError('Cabeçalho do arquivo criptografado incompleto.', 400);
    }

    const parsed = parseEnvelopeHeader(headerBuf);
    key = crypto.scryptSync(password, parsed.salt, 32, {
      N: parsed.scryptN,
      r: parsed.scryptR,
      p: parsed.scryptP,
      maxmem: SCRYPT_MAXMEM,
    });

    let offset = BACKUP_HEADER_LENGTH;
    let chunkIndex = 0;
    let sawFinal = false;

    while (offset < stat.size) {
      const { buffer: frameHdr, bytesRead: frameHdrRead } = await readExactFromFd(
        fd,
        CHUNK_HEADER_LENGTH,
        offset
      );
      if (frameHdrRead < CHUNK_HEADER_LENGTH) {
        throw new BackupCryptoError('Arquivo criptografado truncado no cabeçalho de bloco.', 400);
      }
      offset += CHUNK_HEADER_LENGTH;

      const chunkFlags = frameHdr[0];
      if (chunkFlags !== 0 && chunkFlags !== 1) {
        throw new BackupCryptoError('Marcador de bloco inválido no arquivo criptografado.', 400);
      }
      const isFinal = chunkFlags === 1;
      const cipherLen = frameHdr.readUInt32BE(1);

      if (cipherLen > parsed.chunkSize) {
        throw new BackupCryptoError('Bloco criptografado excede o tamanho máximo declarado.', 400);
      }
      if (offset + cipherLen + GCM_TAG_LENGTH > stat.size) {
        throw new BackupCryptoError('Arquivo criptografado truncado antes do final do bloco.', 400);
      }

      const { buffer: payloadAndTag, bytesRead: bodyRead } = await readExactFromFd(
        fd,
        cipherLen + GCM_TAG_LENGTH,
        offset
      );
      if (bodyRead < cipherLen + GCM_TAG_LENGTH) {
        throw new BackupCryptoError('Falha ao ler bloco criptografado completo.', 400);
      }
      offset += bodyRead;

      const ciphertext = payloadAndTag.subarray(0, cipherLen);
      const authTag = payloadAndTag.subarray(cipherLen);

      const nonce = deriveChunkNonce(parsed.baseNonce, chunkIndex);
      const aad = buildChunkAad(headerBuf, chunkIndex, isFinal);
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
      decipher.setAAD(aad);
      decipher.setAuthTag(authTag);

      let plaintext: Buffer;
      try {
        plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      } catch {
        if (chunkIndex === 0) {
          throw new BackupWrongPasswordError();
        }
        throw new BackupCryptoError(
          'Falha na verificação criptográfica (arquivo corrompido, adulterado ou reordenado).',
          400,
          'BACKUP_INTEGRITY_ERROR'
        );
      }

      if (!outHandle) {
        outHandle = await fs.promises.open(outputPath, 'w', 0o600);
      }
      if (plaintext.length > 0) {
        await outHandle.write(plaintext);
      }
      chunkIndex += 1;

      if (isFinal) {
        sawFinal = true;
        if (offset !== stat.size) {
          throw new BackupCryptoError(
            'Dados extras inesperados após o bloco final autenticado.',
            400,
            'BACKUP_INTEGRITY_ERROR'
          );
        }
        break;
      }
    }

    if (!sawFinal) {
      throw new BackupCryptoError(
        'Backup criptografado incompleto (bloco final ausente ou truncado).',
        400,
        'BACKUP_INTEGRITY_ERROR'
      );
    }

    if (!outHandle) {
      outHandle = await fs.promises.open(outputPath, 'w', 0o600);
    }
    await outHandle.close();
    outHandle = null;
  } catch (err) {
    if (outHandle) {
      try {
        await outHandle.close();
      } catch {
        // ignore
      }
      outHandle = null;
    }
    try {
      if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  } finally {
    if (key) key.fill(0);
    if (outHandle) {
      try {
        await outHandle.close();
      } catch {
        // ignore
      }
    }
    fs.closeSync(fd);
  }
}

// ---------------------------------------------------------------------------
// Server-side secret protection at rest (for saved cloud keys & default pwd)
// ---------------------------------------------------------------------------

let cachedMasterKey: Buffer | null = null;
let cachedMasterKeySource: string | null = null;

function resolveMasterKeyPath(): string {
  if (fs.existsSync('/etc/gerenciador-lxc')) {
    return '/etc/gerenciador-lxc/.backup-master.key';
  }
  return path.resolve(process.cwd(), '.lxc-backup-master.key');
}

function getMasterSecretKey(): Buffer {
  const envSecret =
    process.env.LXC_BACKUP_KEY?.trim() || process.env.LXC_SESSION_SECRET?.trim() || '';
  const sourceTag = envSecret.length >= 16 ? `env:${envSecret}` : `file:${resolveMasterKeyPath()}`;
  if (cachedMasterKey && cachedMasterKeySource === sourceTag) {
    return cachedMasterKey;
  }

  if (envSecret.length >= 16) {
    cachedMasterKey = crypto
      .createHash('sha256')
      .update(`gerenciador-lxc-backup-key:${envSecret}`)
      .digest();
    cachedMasterKeySource = sourceTag;
    return cachedMasterKey;
  }

  const keyPath = resolveMasterKeyPath();
  try {
    if (fs.existsSync(keyPath)) {
      const hex = fs.readFileSync(keyPath, 'utf-8').trim();
      if (/^[a-f0-9]{64}$/i.test(hex)) {
        cachedMasterKey = Buffer.from(hex, 'hex');
        cachedMasterKeySource = sourceTag;
        return cachedMasterKey;
      }
    }
    const generated = crypto.randomBytes(32);
    const dir = path.dirname(keyPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    fs.writeFileSync(keyPath, generated.toString('hex') + '\n', {
      encoding: 'utf-8',
      mode: 0o600,
    });
    cachedMasterKey = generated;
    cachedMasterKeySource = sourceTag;
    return cachedMasterKey;
  } catch {
    cachedMasterKey = crypto.randomBytes(32);
    cachedMasterKeySource = sourceTag;
    return cachedMasterKey;
  }
}

export function encryptSecretAtRest(plaintext: string): string {
  if (!plaintext) return '';
  const key = getMasterSecretKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf-8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
}

export function decryptSecretAtRest(stored: string | null | undefined): string {
  if (!stored) return '';
  if (!stored.startsWith('enc:v1:')) {
    return stored;
  }
  const parts = stored.split(':');
  if (parts.length !== 5) return '';
  try {
    const key = getMasterSecretKey();
    const iv = Buffer.from(parts[2], 'base64');
    const tag = Buffer.from(parts[3], 'base64');
    const data = Buffer.from(parts[4], 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf-8');
  } catch {
    return '';
  }
}

/**
 * Encrypts a JSON-serializable portable secrets bundle using the backup's own
 * password (scrypt + AES-256-GCM) so credentials travel safely inside `.zip.enc`
 * across servers with different master keys without ever writing plaintext to disk.
 */
export function encryptPortableSecretBundle(payload: unknown, backupPassword: string): string {
  if (!backupPassword) {
    throw new BackupCryptoError('Senha de backup obrigatória para empacotar credenciais portáveis.', 400);
  }
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(backupPassword, salt, 32, { N: 16384, r: 8, p: 1 });
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const aad = Buffer.from('glxc-portable-secrets-v1', 'utf-8');
  cipher.setAAD(aad);
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf-8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `portable:v1:${salt.toString('base64')}:${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
}

export function decryptPortableSecretBundle<T = Record<string, unknown>>(
  envelope: string | null | undefined,
  backupPassword: string
): T | null {
  if (!envelope || !envelope.startsWith('portable:v1:') || !backupPassword) {
    return null;
  }
  const parts = envelope.split(':');
  if (parts.length !== 6) return null;
  try {
    const salt = Buffer.from(parts[2], 'base64');
    const iv = Buffer.from(parts[3], 'base64');
    const tag = Buffer.from(parts[4], 'base64');
    const data = Buffer.from(parts[5], 'base64');
    const key = crypto.scryptSync(backupPassword, salt, 32, { N: 16384, r: 8, p: 1 });
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(Buffer.from('glxc-portable-secrets-v1', 'utf-8'));
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(data), decipher.final()]).toString('utf-8');
    return JSON.parse(decrypted) as T;
  } catch {
    return null;
  }
}
