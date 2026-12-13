import crypto from 'node:crypto';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const BACKUP_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const TOTP_PERIOD_SECONDS = 30;
const TOTP_DIGITS = 6;

export function encodeBase32(buffer: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = '';

  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }

  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }

  return output;
}

export function decodeBase32(input: string): Buffer {
  const cleaned = input.toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];

  for (const char of cleaned) {
    const idx = BASE32_ALPHABET.indexOf(char);
    if (idx === -1) {
      throw new Error('Segredo Base32 inválido.');
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }

  return Buffer.from(bytes);
}

export function generateTotpSecret(byteLength = 20): string {
  return encodeBase32(crypto.randomBytes(byteLength));
}

export function formatBase32Secret(secret: string): string {
  const cleaned = secret.toUpperCase().replace(/[^A-Z2-7]/g, '');
  return cleaned.replace(/(.{4})/g, '$1 ').trim();
}

export function buildOtpAuthUri(issuer: string, accountName: string, secret: string): string {
  const cleanIssuer = issuer.trim() || 'Gerenciador LXC';
  const cleanAccount = accountName.trim() || 'usuario';
  const label = `${encodeURIComponent(cleanIssuer)}:${encodeURIComponent(cleanAccount)}`;
  const params = new URLSearchParams({
    secret,
    issuer: cleanIssuer,
    algorithm: 'SHA1',
    digits: String(TOTP_DIGITS),
    period: String(TOTP_PERIOD_SECONDS),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

export function generateHotpCode(secret: string, counter: number): string {
  const key = decodeBase32(secret);
  const counterBuf = Buffer.alloc(8);
  const high = Math.floor(counter / 0x100000000);
  const low = counter >>> 0;
  counterBuf.writeUInt32BE(high, 0);
  counterBuf.writeUInt32BE(low, 4);

  const hmac = crypto.createHmac('sha1', key).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);

  const mod = 10 ** TOTP_DIGITS;
  return String(binary % mod).padStart(TOTP_DIGITS, '0');
}

export interface TotpVerifyOptions {
  window?: number;
  lastUsedCounter?: number | null;
  nowMs?: number;
}

export interface TotpVerifyResult {
  valid: boolean;
  counter: number | null;
}

export function verifyTotpCode(
  secret: string,
  rawCode: unknown,
  options: TotpVerifyOptions = {}
): TotpVerifyResult {
  if (typeof rawCode !== 'string') {
    return { valid: false, counter: null };
  }
  const normalized = rawCode.replace(/[\s-]/g, '');
  if (!/^\d{6}$/.test(normalized)) {
    return { valid: false, counter: null };
  }

  const window = options.window ?? 1;
  const nowMs = options.nowMs ?? Date.now();
  const currentCounter = Math.floor(nowMs / 1000 / TOTP_PERIOD_SECONDS);
  const providedBuf = Buffer.from(normalized, 'utf-8');

  let matchedCounter: number | null = null;
  for (let delta = -window; delta <= window; delta += 1) {
    const step = currentCounter + delta;
    if (step < 0) continue;
    const expected = generateHotpCode(secret, step);
    const expectedBuf = Buffer.from(expected, 'utf-8');
    if (
      providedBuf.length === expectedBuf.length &&
      crypto.timingSafeEqual(providedBuf, expectedBuf)
    ) {
      matchedCounter = step;
    }
  }

  if (matchedCounter === null) {
    return { valid: false, counter: null };
  }

  if (
    typeof options.lastUsedCounter === 'number' &&
    Number.isFinite(options.lastUsedCounter) &&
    matchedCounter <= options.lastUsedCounter
  ) {
    return { valid: false, counter: null };
  }

  return { valid: true, counter: matchedCounter };
}

export function generateBackupCodes(count = 8): string[] {
  const codes: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const bytes = crypto.randomBytes(8);
    let chars = '';
    for (let j = 0; j < 8; j += 1) {
      chars += BACKUP_CODE_ALPHABET[bytes[j] % BACKUP_CODE_ALPHABET.length];
    }
    codes.push(`${chars.slice(0, 4)}-${chars.slice(4, 8)}`);
  }
  return codes;
}

export function normalizeBackupCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (cleaned.length !== 8) return null;
  return cleaned;
}

export function hashBackupCode(normalizedCode: string, salt: string): string {
  return crypto.scryptSync(normalizedCode, salt, 32).toString('hex');
}

export function verifyBackupCodeHash(
  normalizedCode: string,
  salt: string,
  expectedHex: string
): boolean {
  const actualBuf = crypto.scryptSync(normalizedCode, salt, 32);
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}
