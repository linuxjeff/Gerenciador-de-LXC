import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';

export interface ResolvedRemoteConfig {
  type: 'none' | 's3' | 'webdav' | 'folder' | 'http';
  retentionCount: number;
  s3: {
    endpoint: string;
    region: string;
    bucket: string;
    prefix: string;
    accessKeyId: string;
    secretAccessKey: string;
    forcePathStyle: boolean;
  };
  webdav: {
    url: string;
    username: string;
    password: string;
  };
  folder: {
    path: string;
  };
  http: {
    url: string;
    method: 'PUT' | 'POST';
    bearerToken: string;
  };
}

export class BackupRemoteError extends Error {
  statusCode: number;

  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = 'BackupRemoteError';
    this.statusCode = statusCode;
  }
}

const S3_MULTIPART_THRESHOLD = 10 * 1024 * 1024; // 10 MB
const S3_PART_SIZE = 8 * 1024 * 1024; // 8 MB per part (minimum AWS S3 part size is 5 MB)
const BACKUP_FILE_PREFIX = 'gerenciador-lxc-backup-';

const FORBIDDEN_FOLDER_PREFIXES = [
  '/proc',
  '/sys',
  '/dev',
  '/etc',
  '/usr',
  '/bin',
  '/sbin',
  '/lib',
  '/lib64',
  '/boot',
  '/var/lib/lxc',
];

function isPrivateOrBlockedIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b, c] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // 192.0.0.0/24, 192.0.2.0/24
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmark
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function expandIpv6Hextets(rawIp: string): number[] | null {
  let ip = rawIp.toLowerCase().split('%')[0];
  // Convert trailing embedded dotted IPv4 (e.g. ::ffff:127.0.0.1) into two 16-bit hex groups
  const lastColon = ip.lastIndexOf(':');
  if (lastColon !== -1 && ip.slice(lastColon + 1).includes('.')) {
    const ipv4Part = ip.slice(lastColon + 1);
    const octets = ipv4Part.split('.').map(Number);
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return null;
    }
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    ip = `${ip.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const doubleColonParts = ip.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseGroups = (segment: string): number[] | null => {
    if (!segment) return [];
    const tokens = segment.split(':');
    const out: number[] = [];
    for (const token of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
      out.push(parseInt(token, 16));
    }
    return out;
  };

  if (doubleColonParts.length === 2) {
    const left = parseGroups(doubleColonParts[0]);
    const right = parseGroups(doubleColonParts[1]);
    if (!left || !right) return null;
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    return [...left, ...new Array<number>(missing).fill(0), ...right];
  }

  const all = parseGroups(ip);
  if (!all || all.length !== 8) return null;
  return all;
}

function hextetsToIpv4(hi: number, lo: number): string {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

function isPrivateOrBlockedIpv6(rawIp: string): boolean {
  const groups = expandIpv6Hextets(rawIp);
  if (!groups) return true; // Fail closed on unparseable IPv6

  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
  const allZeroPrefix5 = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;

  // :: (unspecified) and ::1 (loopback)
  if (allZeroPrefix5 && g5 === 0 && g6 === 0 && (g7 === 0 || g7 === 1)) {
    return true;
  }

  // ::ffff:0:0/96 (IPv4-mapped IPv6 — covers both ::ffff:127.0.0.1 and URL-normalized ::ffff:7f00:1)
  if (allZeroPrefix5 && g5 === 0xffff) {
    return isPrivateOrBlockedIpv4(hextetsToIpv4(g6, g7));
  }

  // ::ffff:0:0:0/96 (IPv4-translated) and ::0:0/96 (IPv4-compatible)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && (g4 === 0xffff || g4 === 0) && g5 === 0) {
    return isPrivateOrBlockedIpv4(hextetsToIpv4(g6, g7));
  }

  // 64:ff9b::/96 & 64:ff9b:1::/48 (NAT64 embedded IPv4)
  if (g0 === 0x0064 && g1 === 0xff9b) {
    if (g2 === 0x0001) return true; // local-use NAT64
    if (g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
      return isPrivateOrBlockedIpv4(hextetsToIpv4(g6, g7));
    }
  }

  // 2002::/16 (6to4 embedded IPv4 in g1:g2)
  if (g0 === 0x2002) {
    return isPrivateOrBlockedIpv4(hextetsToIpv4(g1, g2));
  }

  // 2001:0000::/32 (Teredo) and 2001:db8::/32 (documentation)
  if (g0 === 0x2001 && (g1 === 0x0000 || g1 === 0x0db8)) return true;

  // 100::/64 (discard-only)
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true;

  // fc00::/7 (Unique Local Address)
  if ((g0 & 0xfe00) === 0xfc00) return true;

  // fe80::/10 (Link-local) and fec0::/10 (deprecated site-local)
  if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0) return true;

  // ff00::/8 (Multicast)
  if ((g0 & 0xff00) === 0xff00) return true;

  return false;
}

function isBlockedIpAddress(ip: string): boolean {
  const clean = ip.split('%')[0];
  const kind = net.isIP(clean);
  if (kind === 4) return isPrivateOrBlockedIpv4(clean);
  if (kind === 6) return isPrivateOrBlockedIpv6(clean);
  return true;
}

export interface ValidatedExternalTarget {
  url: URL;
  resolvedAddress: string;
  resolvedFamily: 4 | 6;
}

function sanitizeHeaderValue(value: string, label: string): string {
  if (/[\r\n\0]/.test(value)) {
    throw new BackupRemoteError(`Caracteres inválidos detectados em ${label}.`, 400);
  }
  return value;
}

export async function assertSafeExternalTarget(
  rawUrl: string,
  label: string
): Promise<ValidatedExternalTarget> {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new BackupRemoteError(`Informe o endereço (${label}).`, 400);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new BackupRemoteError(`Endereço inválido para ${label}. Use http:// ou https://.`, 400);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new BackupRemoteError(
      `Protocolo não permitido em ${label}. Utilize apenas http:// ou https://.`,
      400
    );
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (
    !hostname ||
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname === 'metadata.google.internal' ||
    hostname === 'metadata' ||
    hostname === '169.254.169.254'
  ) {
    throw new BackupRemoteError(
      `Endereço local ou de metadados bloqueado por segurança em ${label} (${hostname}).`,
      400
    );
  }

  const ipKind = net.isIP(hostname);
  if (ipKind !== 0) {
    if (isBlockedIpAddress(hostname)) {
      throw new BackupRemoteError(
        `Endereço IP local/privado ou de metadados bloqueado por segurança em ${label} (${hostname}).`,
        400
      );
    }
    return {
      url: parsed,
      resolvedAddress: hostname,
      resolvedFamily: ipKind === 6 ? 6 : 4,
    };
  }

  try {
    const records = await dns.lookup(hostname, { all: true, verbatim: true });
    if (!records || records.length === 0) {
      throw new BackupRemoteError(`Não foi possível resolver o host "${hostname}" em ${label}.`, 400);
    }
    for (const rec of records) {
      if (isBlockedIpAddress(rec.address)) {
        throw new BackupRemoteError(
          `O host "${hostname}" resolve para endereço local/privado bloqueado (${rec.address}).`,
          400
        );
      }
    }
    const primary = records[0];
    return {
      url: parsed,
      resolvedAddress: primary.address,
      resolvedFamily: primary.family === 6 ? 6 : 4,
    };
  } catch (err) {
    if (err instanceof BackupRemoteError) throw err;
    throw new BackupRemoteError(
      `Falha ao validar DNS do host "${hostname}" em ${label}: ${err instanceof Error ? err.message : String(err)}`,
      400
    );
  }
}

export async function assertSafeExternalUrl(rawUrl: string, label: string): Promise<URL> {
  const target = await assertSafeExternalTarget(rawUrl, label);
  return target.url;
}

export function validateRemoteFolderPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed || /[\0\r\n]/.test(trimmed)) {
    throw new BackupRemoteError('Informe um caminho de pasta válido (ex.: /mnt/backups ou \\\\SERVIDOR\\Backups).', 400);
  }
  const isUnc = trimmed.startsWith('\\\\') && trimmed.length > 4;
  if (isUnc) {
    if (trimmed.includes('..')) {
      throw new BackupRemoteError('Caminho de rede não pode conter "..".', 400);
    }
    return trimmed;
  }
  if (!trimmed.startsWith('/')) {
    throw new BackupRemoteError(
      'Informe um caminho absoluto no Linux (ex.: /mnt/backups) ou caminho UNC (\\\\SERVIDOR\\Backups).',
      400
    );
  }
  const resolved = path.posix.resolve(trimmed);
  if (resolved === '/') {
    throw new BackupRemoteError('Não é permitido usar a raiz "/" como destino de backup.', 400);
  }
  for (const blocked of FORBIDDEN_FOLDER_PREFIXES) {
    if (resolved === blocked || resolved.startsWith(`${blocked}/`)) {
      throw new BackupRemoteError(
        `Diretório de sistema "${blocked}" não pode ser usado como destino de backup.`,
        400
      );
    }
  }
  return resolved;
}

// ---------------------------------------------------------------------------
// Low-level streaming HTTP/HTTPS request helper (DNS-pinned to prevent rebinding)
// ---------------------------------------------------------------------------

interface RawHttpResponse {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function sendStreamingHttpRequest(
  url: URL,
  options: {
    method: string;
    headers: Record<string, string>;
    body?: string | Buffer | fs.ReadStream;
    timeoutMs?: number;
    pinnedTarget?: { address: string; family: 4 | 6 };
  }
): Promise<RawHttpResponse> {
  return new Promise((resolve, reject) => {
    const cleanHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(options.headers)) {
      if (/[\r\n\0]/.test(k) || /[\r\n\0]/.test(v)) {
        reject(new BackupRemoteError('Cabeçalho HTTP inválido na requisição remota.', 400));
        return;
      }
      cleanHeaders[k] = v;
    }

    const isHttps = url.protocol === 'https:';
    const pinned = options.pinnedTarget;
    const pinnedLookup: http.RequestOptions['lookup'] = pinned
      ? ((
          _hostname: string,
          lookupOpts: unknown,
          cb?: (err: NodeJS.ErrnoException | null, address: string | Array<{ address: string; family: number }>, family?: number) => void
        ) => {
          if (typeof lookupOpts === 'function') {
            (lookupOpts as (err: NodeJS.ErrnoException | null, address: string, family: number) => void)(
              null,
              pinned.address,
              pinned.family
            );
            return;
          }
          if (lookupOpts && typeof lookupOpts === 'object' && (lookupOpts as { all?: boolean }).all) {
            cb?.(null, [{ address: pinned.address, family: pinned.family }]);
            return;
          }
          cb?.(null, pinned.address, pinned.family);
        }) as http.RequestOptions['lookup']
      : undefined;

    const baseRequestOptions: https.RequestOptions = {
      method: options.method,
      headers: cleanHeaders,
      timeout: options.timeoutMs ?? 60_000,
      ...(pinnedLookup ? { lookup: pinnedLookup } : {}),
      ...(isHttps ? { servername: url.hostname.replace(/^\[|\]$/g, '') } : {}),
    };

    const req = isHttps
      ? https.request(url, baseRequestOptions, handleResponse)
      : http.request(url, baseRequestOptions, handleResponse);

    function handleResponse(res: http.IncomingMessage) {
      const chunks: Buffer[] = [];
      let total = 0;
      const maxCapture = 256 * 1024;
      res.on('data', (chunk: Buffer) => {
        if (total < maxCapture) {
          chunks.push(chunk);
          total += chunk.length;
        }
      });
      res.on('end', () => {
        resolve({
          statusCode: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf-8'),
        });
      });
      res.on('error', reject);
    }

    req.on('timeout', () => {
      req.destroy(new Error('Tempo esgotado na comunicação com o servidor remoto.'));
    });
    req.on('error', reject);

    if (!options.body) {
      req.end();
      return;
    }

    if (typeof options.body === 'string' || Buffer.isBuffer(options.body)) {
      req.end(options.body);
      return;
    }

    options.body.on('error', (err) => {
      req.destroy(err);
    });
    options.body.pipe(req);
  });
}

// ---------------------------------------------------------------------------
// 1. S3-Compatible (AWS SigV4 + Streaming Multipart Upload)
// ---------------------------------------------------------------------------

function hmacSha256(key: string | Buffer, data: string): Buffer {
  return crypto.createHmac('sha256', key).update(data, 'utf-8').digest();
}

function sha256Hex(data: string | Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function encodeS3UriPath(rawPath: string): string {
  return rawPath
    .split('/')
    .map((segment) =>
      encodeURIComponent(segment).replace(
        /[!'()*]/g,
        (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
      )
    )
    .join('/');
}

function buildS3Url(
  cfg: ResolvedRemoteConfig['s3'],
  objectKey: string,
  queryParams?: Record<string, string>
): URL {
  const baseStr = cfg.endpoint.trim()
    ? cfg.endpoint.trim()
    : `https://s3.${cfg.region || 'us-east-1'}.amazonaws.com`;
  const baseUrl = new URL(baseStr);
  const bucket = cfg.bucket.trim();
  const cleanKey = objectKey.replace(/^\/+/, '');

  let targetUrl: URL;
  if (cfg.forcePathStyle || cfg.endpoint.trim()) {
    const basePath = baseUrl.pathname.replace(/\/+$/, '');
    const fullPath = cleanKey
      ? `${basePath}/${encodeS3UriPath(bucket)}/${encodeS3UriPath(cleanKey)}`
      : `${basePath}/${encodeS3UriPath(bucket)}`;
    targetUrl = new URL(baseUrl.origin + fullPath);
  } else {
    targetUrl = new URL(`${baseUrl.protocol}//${bucket}.${baseUrl.host}/${encodeS3UriPath(cleanKey)}`);
  }

  if (queryParams) {
    const sortedKeys = Object.keys(queryParams).sort();
    for (const k of sortedKeys) {
      targetUrl.searchParams.set(k, queryParams[k]);
    }
  }
  return targetUrl;
}

function signS3Request(
  method: string,
  url: URL,
  cfg: ResolvedRemoteConfig['s3'],
  extraHeaders: Record<string, string>,
  payloadHash: string
): Record<string, string> {
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const region = (cfg.region || 'us-east-1').trim();
  const service = 's3';

  const normalizedHeaders: Record<string, string> = {
    host: url.host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  };
  for (const [k, v] of Object.entries(extraHeaders)) {
    normalizedHeaders[k.toLowerCase()] = v.trim();
  }

  const sortedHeaderKeys = Object.keys(normalizedHeaders).sort();
  const canonicalHeaders = sortedHeaderKeys
    .map((k) => `${k}:${normalizedHeaders[k].replace(/\s+/g, ' ')}\n`)
    .join('');
  const signedHeaders = sortedHeaderKeys.join(';');

  const queryEntries = Array.from(url.searchParams.entries()).sort(([a], [b]) =>
    a.localeCompare(b)
  );
  const canonicalQuery = queryEntries
    .map(
      ([k, v]) =>
        `${encodeURIComponent(k).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}=${encodeURIComponent(v).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`
    )
    .join('&');

  const canonicalRequest = [
    method.toUpperCase(),
    url.pathname || '/',
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = hmacSha256(`AWS4${cfg.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = crypto
    .createHmac('sha256', kSigning)
    .update(stringToSign, 'utf-8')
    .digest('hex');

  return {
    ...normalizedHeaders,
    authorization: `AWS4-HMAC-SHA256 Credential=${cfg.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

function validateS3Config(cfg: ResolvedRemoteConfig['s3']): void {
  if (!cfg.bucket.trim()) {
    throw new BackupRemoteError('Informe o nome do bucket S3.', 400);
  }
  if (!cfg.accessKeyId.trim() || !cfg.secretAccessKey.trim()) {
    throw new BackupRemoteError('Informe Access Key ID e Secret Access Key do destino S3.', 400);
  }
}

function buildS3ObjectKey(prefix: string, filename: string): string {
  const cleanPrefix = prefix.trim().replace(/^\/+|\/+$/g, '');
  return cleanPrefix ? `${cleanPrefix}/${filename}` : filename;
}

async function testS3Connection(cfg: ResolvedRemoteConfig['s3']): Promise<string> {
  validateS3Config(cfg);
  const url = buildS3Url(cfg, '', {
    'list-type': '2',
    'max-keys': '1',
    ...(cfg.prefix.trim() ? { prefix: `${cfg.prefix.trim().replace(/^\/+|\/+$/g, '')}/` } : {}),
  });
  const validated = await assertSafeExternalTarget(url.toString(), 'endpoint S3');
  const pinnedTarget = { address: validated.resolvedAddress, family: validated.resolvedFamily };
  const headers = signS3Request('GET', url, cfg, {}, sha256Hex(''));
  const res = await sendStreamingHttpRequest(url, {
    method: 'GET',
    headers,
    timeoutMs: 20_000,
    pinnedTarget,
  });
  if (res.statusCode < 200 || res.statusCode >= 300) {
    throw new BackupRemoteError(
      `Falha ao conectar ao bucket S3 "${cfg.bucket}" (HTTP ${res.statusCode}): ${res.body.slice(0, 220)}`,
      400
    );
  }
  return `Conexão S3 validada com sucesso no bucket "${cfg.bucket}" (${cfg.region || 'us-east-1'}).`;
}

async function uploadToS3(
  cfg: ResolvedRemoteConfig['s3'],
  filePath: string,
  filename: string,
  retentionCount: number
): Promise<{ destination: string; prunedCount: number }> {
  validateS3Config(cfg);
  const stat = fs.statSync(filePath);
  const objectKey = buildS3ObjectKey(cfg.prefix, filename);
  const baseUrl = buildS3Url(cfg, objectKey);
  const validated = await assertSafeExternalTarget(baseUrl.toString(), 'endpoint S3');
  const pinnedTarget = { address: validated.resolvedAddress, family: validated.resolvedFamily };

  if (stat.size < S3_MULTIPART_THRESHOLD) {
    const headers = signS3Request(
      'PUT',
      baseUrl,
      cfg,
      {
        'content-type': 'application/octet-stream',
        'content-length': String(stat.size),
      },
      'UNSIGNED-PAYLOAD'
    );
    const stream = fs.createReadStream(filePath, { highWaterMark: 64 * 1024 });
    const res = await sendStreamingHttpRequest(baseUrl, {
      method: 'PUT',
      headers,
      body: stream,
      timeoutMs: 120_000,
      pinnedTarget,
    });
    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw new BackupRemoteError(
        `Erro ao enviar backup para S3 (HTTP ${res.statusCode}): ${res.body.slice(0, 220)}`,
        502
      );
    }
  } else {
    // S3 Multipart Upload in 8 MB parts
    const initUrl = buildS3Url(cfg, objectKey, { uploads: '' });
    const initHeaders = signS3Request(
      'POST',
      initUrl,
      cfg,
      { 'content-type': 'application/octet-stream' },
      sha256Hex('')
    );
    const initRes = await sendStreamingHttpRequest(initUrl, {
      method: 'POST',
      headers: initHeaders,
      timeoutMs: 30_000,
      pinnedTarget,
    });
    if (initRes.statusCode < 200 || initRes.statusCode >= 300) {
      throw new BackupRemoteError(
        `Falha ao iniciar Multipart Upload S3 (HTTP ${initRes.statusCode}): ${initRes.body.slice(0, 220)}`,
        502
      );
    }
    const uploadIdMatch = initRes.body.match(/<UploadId>([^<]+)<\/UploadId>/i);
    const uploadId = uploadIdMatch?.[1]?.trim();
    if (!uploadId) {
      throw new BackupRemoteError('Resposta S3 sem UploadId ao iniciar Multipart Upload.', 502);
    }

    const uploadedParts: Array<{ partNumber: number; etag: string }> = [];
    try {
      const totalParts = Math.ceil(stat.size / S3_PART_SIZE);
      for (let partNumber = 1; partNumber <= totalParts; partNumber += 1) {
        const start = (partNumber - 1) * S3_PART_SIZE;
        const end = Math.min(stat.size - 1, start + S3_PART_SIZE - 1);
        const partLength = end - start + 1;

        const partUrl = buildS3Url(cfg, objectKey, {
          partNumber: String(partNumber),
          uploadId,
        });
        const partHeaders = signS3Request(
          'PUT',
          partUrl,
          cfg,
          { 'content-length': String(partLength) },
          'UNSIGNED-PAYLOAD'
        );
        const partStream = fs.createReadStream(filePath, {
          start,
          end,
          highWaterMark: 64 * 1024,
        });
        const partRes = await sendStreamingHttpRequest(partUrl, {
          method: 'PUT',
          headers: partHeaders,
          body: partStream,
          timeoutMs: 180_000,
          pinnedTarget,
        });
        if (partRes.statusCode < 200 || partRes.statusCode >= 300) {
          throw new BackupRemoteError(
            `Falha na parte ${partNumber}/${totalParts} do S3 Multipart (HTTP ${partRes.statusCode}).`,
            502
          );
        }
        const etag = String(partRes.headers.etag || '').replace(/^"|"$/g, '');
        if (!etag) {
          throw new BackupRemoteError(`ETag ausente na parte ${partNumber} do S3 Multipart.`, 502);
        }
        uploadedParts.push({ partNumber, etag });
      }

      const xmlBody = `<CompleteMultipartUpload>${uploadedParts
        .map((p) => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>"${p.etag}"</ETag></Part>`)
        .join('')}</CompleteMultipartUpload>`;
      const completeUrl = buildS3Url(cfg, objectKey, { uploadId });
      const completeHeaders = signS3Request(
        'POST',
        completeUrl,
        cfg,
        {
          'content-type': 'application/xml',
          'content-length': String(Buffer.byteLength(xmlBody, 'utf-8')),
        },
        sha256Hex(xmlBody)
      );
      const completeRes = await sendStreamingHttpRequest(completeUrl, {
        method: 'POST',
        headers: completeHeaders,
        body: xmlBody,
        timeoutMs: 60_000,
        pinnedTarget,
      });
      if (completeRes.statusCode < 200 || completeRes.statusCode >= 300) {
        throw new BackupRemoteError(
          `Falha ao concluir S3 Multipart Upload (HTTP ${completeRes.statusCode}): ${completeRes.body.slice(0, 220)}`,
          502
        );
      }
    } catch (err) {
      // Abort incomplete multipart upload on failure
      try {
        const abortUrl = buildS3Url(cfg, objectKey, { uploadId });
        const abortHeaders = signS3Request('DELETE', abortUrl, cfg, {}, sha256Hex(''));
        await sendStreamingHttpRequest(abortUrl, {
          method: 'DELETE',
          headers: abortHeaders,
          timeoutMs: 15_000,
          pinnedTarget,
        });
      } catch {
        // ignore abort error
      }
      throw err;
    }
  }

  let prunedCount = 0;
  if (retentionCount > 0) {
    try {
      const cleanPrefix = cfg.prefix.trim().replace(/^\/+|\/+$/g, '');
      const keyPrefix = cleanPrefix ? `${cleanPrefix}/${BACKUP_FILE_PREFIX}` : BACKUP_FILE_PREFIX;
      const listUrl = buildS3Url(cfg, '', {
        'list-type': '2',
        prefix: keyPrefix,
      });
      const listHeaders = signS3Request('GET', listUrl, cfg, {}, sha256Hex(''));
      const listRes = await sendStreamingHttpRequest(listUrl, {
        method: 'GET',
        headers: listHeaders,
        timeoutMs: 20_000,
        pinnedTarget,
      });
      if (listRes.statusCode >= 200 && listRes.statusCode < 300) {
        const matches = Array.from(listRes.body.matchAll(/<Key>([^<]+)<\/Key>/g))
          .map((m) => m[1])
          .filter((k) => k.endsWith('.zip') || k.endsWith('.zip.enc'))
          .sort((a, b) => b.localeCompare(a));
        for (const staleKey of matches.slice(retentionCount)) {
          const delUrl = buildS3Url(cfg, staleKey);
          const delHeaders = signS3Request('DELETE', delUrl, cfg, {}, sha256Hex(''));
          const delRes = await sendStreamingHttpRequest(delUrl, {
            method: 'DELETE',
            headers: delHeaders,
            timeoutMs: 15_000,
            pinnedTarget,
          });
          if (delRes.statusCode >= 200 && delRes.statusCode < 300) {
            prunedCount += 1;
          }
        }
      }
    } catch {
      // Retention cleanup is best-effort
    }
  }

  return {
    destination: `S3 (${cfg.bucket}/${objectKey})`,
    prunedCount,
  };
}

// ---------------------------------------------------------------------------
// 2. WebDAV / NAS (Streaming PUT)
// ---------------------------------------------------------------------------

function buildWebDavAuthHeader(cfg: ResolvedRemoteConfig['webdav']): Record<string, string> {
  if (!cfg.username.trim() && !cfg.password) return {};
  const token = Buffer.from(`${cfg.username}:${cfg.password}`, 'utf-8').toString('base64');
  return { Authorization: `Basic ${token}` };
}

async function testWebDavConnection(cfg: ResolvedRemoteConfig['webdav']): Promise<string> {
  const validated = await assertSafeExternalTarget(cfg.url, 'URL WebDAV');
  const url = validated.url;
  const pinnedTarget = { address: validated.resolvedAddress, family: validated.resolvedFamily };
  const headers: Record<string, string> = {
    ...buildWebDavAuthHeader(cfg),
    Depth: '0',
  };
  let res = await sendStreamingHttpRequest(url, {
    method: 'PROPFIND',
    headers,
    timeoutMs: 20_000,
    pinnedTarget,
  });
  if (res.statusCode === 405) {
    res = await sendStreamingHttpRequest(url, {
      method: 'OPTIONS',
      headers: buildWebDavAuthHeader(cfg),
      timeoutMs: 20_000,
      pinnedTarget,
    });
  }
  if (res.statusCode < 200 || res.statusCode >= 300) {
    throw new BackupRemoteError(
      `Falha ao conectar ao servidor WebDAV (HTTP ${res.statusCode}). Verifique URL, usuário e senha.`,
      400
    );
  }
  return `Conexão WebDAV validada com sucesso (${url.host}).`;
}

async function uploadToWebDav(
  cfg: ResolvedRemoteConfig['webdav'],
  filePath: string,
  filename: string,
  retentionCount: number
): Promise<{ destination: string; prunedCount: number }> {
  const validated = await assertSafeExternalTarget(cfg.url, 'URL WebDAV');
  const baseUrl = validated.url;
  const pinnedTarget = { address: validated.resolvedAddress, family: validated.resolvedFamily };
  const baseStr = baseUrl.toString().replace(/\/+$/, '');
  const targetUrl = new URL(`${baseStr}/${encodeURIComponent(filename)}`);
  const stat = fs.statSync(filePath);

  const stream = fs.createReadStream(filePath, { highWaterMark: 64 * 1024 });
  const res = await sendStreamingHttpRequest(targetUrl, {
    method: 'PUT',
    headers: {
      ...buildWebDavAuthHeader(cfg),
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(stat.size),
    },
    body: stream,
    timeoutMs: 300_000,
    pinnedTarget,
  });

  if (res.statusCode < 200 || res.statusCode >= 300) {
    throw new BackupRemoteError(
      `Falha ao enviar backup via WebDAV (HTTP ${res.statusCode}): ${res.body.slice(0, 200)}`,
      502
    );
  }

  let prunedCount = 0;
  if (retentionCount > 0) {
    try {
      const listRes = await sendStreamingHttpRequest(baseUrl, {
        method: 'PROPFIND',
        headers: { ...buildWebDavAuthHeader(cfg), Depth: '1' },
        timeoutMs: 20_000,
        pinnedTarget,
      });
      if (listRes.statusCode >= 200 && listRes.statusCode < 300) {
        const names = Array.from(listRes.body.matchAll(/<[^>]*href[^>]*>([^<]+)<\/[^>]*href>/gi))
          .map((m) => {
            try {
              return decodeURIComponent(m[1].split('/').filter(Boolean).pop() || '');
            } catch {
              return '';
            }
          })
          .filter(
            (name) =>
              name.startsWith(BACKUP_FILE_PREFIX) &&
              (name.endsWith('.zip') || name.endsWith('.zip.enc'))
          );
        const uniqueSorted = Array.from(new Set(names)).sort((a, b) => b.localeCompare(a));
        for (const staleName of uniqueSorted.slice(retentionCount)) {
          const delUrl = new URL(`${baseStr}/${encodeURIComponent(staleName)}`);
          const delRes = await sendStreamingHttpRequest(delUrl, {
            method: 'DELETE',
            headers: buildWebDavAuthHeader(cfg),
            timeoutMs: 15_000,
            pinnedTarget,
          });
          if (delRes.statusCode >= 200 && delRes.statusCode < 300) {
            prunedCount += 1;
          }
        }
      }
    } catch {
      // Best-effort retention cleanup
    }
  }

  return {
    destination: `WebDAV (${baseUrl.host})`,
    prunedCount,
  };
}

// ---------------------------------------------------------------------------
// 3. Network / External Folder (Atomic tmp -> rename)
// ---------------------------------------------------------------------------

async function testFolderConnection(cfg: ResolvedRemoteConfig['folder']): Promise<string> {
  const folderPath = validateRemoteFolderPath(cfg.path);
  try {
    fs.mkdirSync(folderPath, { recursive: true });
    const probeFile = path.join(
      folderPath,
      `.glxc-write-test-${crypto.randomBytes(6).toString('hex')}.tmp`
    );
    fs.writeFileSync(probeFile, 'ok\n', 'utf-8');
    fs.unlinkSync(probeFile);
    return `Pasta de destino acessível e gravável (${folderPath}).`;
  } catch (err) {
    throw new BackupRemoteError(
      `Não foi possível gravar na pasta "${folderPath}": ${err instanceof Error ? err.message : String(err)}`,
      400
    );
  }
}

async function uploadToFolder(
  cfg: ResolvedRemoteConfig['folder'],
  filePath: string,
  filename: string,
  retentionCount: number
): Promise<{ destination: string; prunedCount: number }> {
  const folderPath = validateRemoteFolderPath(cfg.path);
  fs.mkdirSync(folderPath, { recursive: true });

  const safeName = path.basename(filename);
  const tmpDest = path.join(
    folderPath,
    `.${safeName}.${crypto.randomBytes(4).toString('hex')}.tmp`
  );
  const finalDest = path.join(folderPath, safeName);

  try {
    await pipeline(
      fs.createReadStream(filePath, { highWaterMark: 64 * 1024 }),
      fs.createWriteStream(tmpDest, { mode: 0o600, highWaterMark: 64 * 1024 })
    );
    fs.renameSync(tmpDest, finalDest);
  } catch (err) {
    try {
      if (fs.existsSync(tmpDest)) fs.unlinkSync(tmpDest);
    } catch {
      // ignore
    }
    throw new BackupRemoteError(
      `Falha ao gravar backup em "${folderPath}": ${err instanceof Error ? err.message : String(err)}`,
      500
    );
  }

  let prunedCount = 0;
  if (retentionCount > 0) {
    try {
      const existing = fs
        .readdirSync(folderPath)
        .filter(
          (name) =>
            name.startsWith(BACKUP_FILE_PREFIX) &&
            (name.endsWith('.zip') || name.endsWith('.zip.enc'))
        )
        .sort((a, b) => b.localeCompare(a));
      for (const stale of existing.slice(retentionCount)) {
        try {
          fs.unlinkSync(path.join(folderPath, stale));
          prunedCount += 1;
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
  }

  return {
    destination: `Pasta (${folderPath})`,
    prunedCount,
  };
}

// ---------------------------------------------------------------------------
// 4. HTTP / HTTPS Server (PUT / POST + Bearer token)
// ---------------------------------------------------------------------------

async function testHttpConnection(cfg: ResolvedRemoteConfig['http']): Promise<string> {
  const validated = await assertSafeExternalTarget(cfg.url, 'URL HTTP/HTTPS');
  const url = validated.url;
  const pinnedTarget = { address: validated.resolvedAddress, family: validated.resolvedFamily };
  const headers: Record<string, string> = {};
  if (cfg.bearerToken.trim()) {
    headers.Authorization = `Bearer ${sanitizeHeaderValue(cfg.bearerToken.trim(), 'token Bearer')}`;
  }
  let res = await sendStreamingHttpRequest(url, {
    method: 'HEAD',
    headers,
    timeoutMs: 20_000,
    pinnedTarget,
  });
  if (res.statusCode === 405) {
    res = await sendStreamingHttpRequest(url, {
      method: 'OPTIONS',
      headers,
      timeoutMs: 20_000,
      pinnedTarget,
    });
  }
  if (res.statusCode >= 300 && res.statusCode < 400) {
    throw new BackupRemoteError(
      `O servidor HTTP retornou redirecionamento (HTTP ${res.statusCode}). Informe diretamente a URL final.`,
      400
    );
  }
  if (res.statusCode === 401 || res.statusCode === 403) {
    throw new BackupRemoteError(
      `Servidor HTTP rejeitou as credenciais (HTTP ${res.statusCode}). Verifique o token Bearer.`,
      400
    );
  }
  if (res.statusCode >= 500 || res.statusCode === 0) {
    throw new BackupRemoteError(
      `Servidor HTTP respondeu com erro (HTTP ${res.statusCode}).`,
      400
    );
  }
  return `Servidor HTTP/HTTPS acessível (${url.host}, HTTP ${res.statusCode}).`;
}

async function uploadToHttp(
  cfg: ResolvedRemoteConfig['http'],
  filePath: string,
  filename: string
): Promise<{ destination: string; prunedCount: number }> {
  const validated = await assertSafeExternalTarget(cfg.url, 'URL HTTP/HTTPS');
  const baseUrl = validated.url;
  const pinnedTarget = { address: validated.resolvedAddress, family: validated.resolvedFamily };
  const method = cfg.method === 'POST' ? 'POST' : 'PUT';
  const targetUrl =
    method === 'PUT' && baseUrl.pathname.endsWith('/')
      ? new URL(`${baseUrl.toString()}${encodeURIComponent(filename)}`)
      : baseUrl;

  const stat = fs.statSync(filePath);
  const safeFilenameHeader = sanitizeHeaderValue(path.basename(filename), 'nome do arquivo');
  const headers: Record<string, string> = {
    'Content-Type': 'application/octet-stream',
    'Content-Length': String(stat.size),
    'X-Backup-Filename': safeFilenameHeader,
  };
  if (cfg.bearerToken.trim()) {
    headers.Authorization = `Bearer ${sanitizeHeaderValue(cfg.bearerToken.trim(), 'token Bearer')}`;
  }

  const stream = fs.createReadStream(filePath, { highWaterMark: 64 * 1024 });
  const res = await sendStreamingHttpRequest(targetUrl, {
    method,
    headers,
    body: stream,
    timeoutMs: 300_000,
    pinnedTarget,
  });

  if (res.statusCode < 200 || res.statusCode >= 300) {
    throw new BackupRemoteError(
      `Servidor HTTP rejeitou o envio do backup (HTTP ${res.statusCode}): ${res.body.slice(0, 200)}`,
      502
    );
  }

  return {
    destination: `HTTP ${method} (${baseUrl.host})`,
    prunedCount: 0,
  };
}

// ---------------------------------------------------------------------------
// Unified Remote Dispatcher
// ---------------------------------------------------------------------------

export async function testRemoteDestination(cfg: ResolvedRemoteConfig): Promise<string> {
  switch (cfg.type) {
    case 'none':
      throw new BackupRemoteError('Selecione um tipo de destino remoto antes de testar a conexão.', 400);
    case 's3':
      return testS3Connection(cfg.s3);
    case 'webdav':
      return testWebDavConnection(cfg.webdav);
    case 'folder':
      return testFolderConnection(cfg.folder);
    case 'http':
      return testHttpConnection(cfg.http);
  }
}

export async function uploadBackupToRemote(
  cfg: ResolvedRemoteConfig,
  filePath: string,
  filename: string
): Promise<{ destination: string; prunedCount: number }> {
  switch (cfg.type) {
    case 'none':
      throw new BackupRemoteError('Nenhum destino remoto configurado para envio.', 400);
    case 's3':
      return uploadToS3(cfg.s3, filePath, filename, cfg.retentionCount);
    case 'webdav':
      return uploadToWebDav(cfg.webdav, filePath, filename, cfg.retentionCount);
    case 'folder':
      return uploadToFolder(cfg.folder, filePath, filename, cfg.retentionCount);
    case 'http':
      return uploadToHttp(cfg.http, filePath, filename);
  }
}
