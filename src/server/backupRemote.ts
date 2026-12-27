import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';

export interface ResolvedRemoteConfig {
  type: 'none' | 'gdrive' | 'onedrive' | 'dropbox' | 'mega' | 's3' | 'webdav' | 'folder' | 'http';
  retentionCount: number;
  gdrive: {
    authMode: 'oauth' | 'service-account';
    clientId: string;
    clientSecret: string;
    refreshToken: string;
    serviceAccountJson: string;
    folderId: string;
    sharedDriveId: string;
  };
  onedrive: {
    tenantId: string;
    clientId: string;
    clientSecret: string;
    refreshToken: string;
    folderPath: string;
    driveId: string;
  };
  dropbox: {
    appKey: string;
    appSecret: string;
    refreshToken: string;
    accessToken: string;
    folderPath: string;
  };
  mega: {
    mode: 's4' | 'webdav';
    s4Region: string;
    s4Endpoint: string;
    s4Bucket: string;
    s4Prefix: string;
    s4AccessKeyId: string;
    s4SecretAccessKey: string;
    webdavUrl: string;
    webdavUsername: string;
    webdavPassword: string;
  };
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
// Shared Cloud Provider Validation & Chunked Streaming Helpers
// ---------------------------------------------------------------------------

const GDRIVE_CHUNK_SIZE = 8 * 1024 * 1024; // 8 MiB (multiple of 256 KiB)
const ONEDRIVE_CHUNK_SIZE = 10 * 1024 * 1024; // 10 MiB (exact multiple of 320 KiB)
const DROPBOX_CHUNK_SIZE = 8 * 1024 * 1024; // 8 MiB

function isSystemBackupFilename(name: string): boolean {
  return (
    name.startsWith(BACKUP_FILE_PREFIX) &&
    (name.endsWith('.zip') || name.endsWith('.zip.enc'))
  );
}

function parseJsonResponse<T>(body: string, context: string): T {
  try {
    return JSON.parse(body) as T;
  } catch {
    throw new BackupRemoteError(`Resposta inválida (JSON) de ${context}.`, 502);
  }
}

function extractRemoteErrorSummary(body: string): string {
  const trimmed = body.trim();
  if (!trimmed) return '';
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (typeof parsed.error_description === 'string' && parsed.error_description.trim()) {
      return parsed.error_description.trim().slice(0, 220);
    }
    if (typeof parsed.error_summary === 'string' && parsed.error_summary.trim()) {
      return parsed.error_summary.trim().slice(0, 220);
    }
    if (typeof parsed.error === 'string' && parsed.error.trim()) {
      return parsed.error.trim().slice(0, 220);
    }
    if (parsed.error && typeof parsed.error === 'object') {
      const nested = parsed.error as Record<string, unknown>;
      if (typeof nested.message === 'string' && nested.message.trim()) {
        return nested.message.trim().slice(0, 220);
      }
      if (typeof nested.code === 'string' && nested.code.trim()) {
        return nested.code.trim().slice(0, 220);
      }
    }
    if (typeof parsed.message === 'string' && parsed.message.trim()) {
      return parsed.message.trim().slice(0, 220);
    }
  } catch {
    // Plain text / HTML error body
  }
  return trimmed.replace(/\s+/g, ' ').slice(0, 200);
}

async function assertAllowedHttpsHost(
  rawUrl: string,
  allowedHostSuffixes: string[],
  label: string
): Promise<ValidatedExternalTarget> {
  const validated = await assertSafeExternalTarget(rawUrl, label);
  if (validated.url.protocol !== 'https:') {
    throw new BackupRemoteError(`Apenas HTTPS é permitido em ${label}.`, 400);
  }
  const hostname = validated.url.hostname.toLowerCase();
  const isAllowed = allowedHostSuffixes.some(
    (suffix) => hostname === suffix || hostname.endsWith(`.${suffix}`)
  );
  if (!isAllowed) {
    throw new BackupRemoteError(
      `Host não autorizado em ${label} (${hostname}).`,
      400
    );
  }
  return validated;
}

export function normalizeCloudFolderPath(
  rawPath: string | undefined,
  defaultPath: string,
  label: string
): string {
  const trimmed = (rawPath ?? '').trim();
  if (!trimmed) return defaultPath;
  if (/[\0\r\n\\]/.test(trimmed)) {
    throw new BackupRemoteError(`Caracteres inválidos detectados em ${label}.`, 400);
  }
  const segments = trimmed.split('/').filter(Boolean);
  for (const seg of segments) {
    if (seg === '.' || seg === '..') {
      throw new BackupRemoteError(`O caminho em ${label} não pode conter "." ou "..".`, 400);
    }
  }
  return segments.length === 0 ? '/' : `/${segments.join('/')}`;
}

export function validateGoogleDriveId(rawId: string | undefined, label: string): string {
  const trimmed = (rawId ?? '').trim();
  if (!trimmed) return '';
  if (!/^[a-zA-Z0-9_-]{3,128}$/.test(trimmed)) {
    throw new BackupRemoteError(
      `${label} inválido. Use apenas letras, números, "-" ou "_" (3 a 128 caracteres).`,
      400
    );
  }
  return trimmed;
}

export interface ParsedGoogleServiceAccount {
  clientEmail: string;
  privateKey: string;
  tokenUri: string;
}

export function parseAndValidateGoogleServiceAccountJson(
  rawJson: string
): ParsedGoogleServiceAccount {
  const trimmed = rawJson.trim();
  if (!trimmed) {
    throw new BackupRemoteError('Informe o JSON da Service Account do Google Drive.', 400);
  }
  if (trimmed.length > 64 * 1024) {
    throw new BackupRemoteError('O JSON da Service Account excede o tamanho máximo permitido (64 KB).', 400);
  }
  let parsed: Record<string, unknown>;
  try {
    const obj = JSON.parse(trimmed);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      throw new Error('not object');
    }
    parsed = obj as Record<string, unknown>;
  } catch {
    throw new BackupRemoteError('JSON da Service Account do Google Drive malformado.', 400);
  }

  if (parsed.type !== 'service_account') {
    throw new BackupRemoteError(
      'JSON inválido: o campo "type" deve ser "service_account".',
      400
    );
  }

  const clientEmail = typeof parsed.client_email === 'string' ? parsed.client_email.trim() : '';
  if (!clientEmail || clientEmail.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clientEmail)) {
    throw new BackupRemoteError(
      'JSON da Service Account inválido: campo "client_email" ausente ou malformado.',
      400
    );
  }

  const privateKey = typeof parsed.private_key === 'string' ? parsed.private_key : '';
  if (!privateKey.includes('-----BEGIN ') || !privateKey.includes('PRIVATE KEY-----')) {
    throw new BackupRemoteError(
      'JSON da Service Account inválido: campo "private_key" PEM ausente ou inválido.',
      400
    );
  }

  try {
    const keyObj = crypto.createPrivateKey({ key: privateKey, format: 'pem' });
    if (keyObj.asymmetricKeyType !== 'rsa') {
      throw new Error('not rsa');
    }
  } catch {
    throw new BackupRemoteError(
      'Chave privada RSA da Service Account inválida ou corrompida.',
      400
    );
  }

  const rawTokenUri =
    typeof parsed.token_uri === 'string' && parsed.token_uri.trim()
      ? parsed.token_uri.trim()
      : 'https://oauth2.googleapis.com/token';

  let parsedTokenUrl: URL;
  try {
    parsedTokenUrl = new URL(rawTokenUri);
  } catch {
    throw new BackupRemoteError('Campo "token_uri" inválido no JSON da Service Account.', 400);
  }
  const tokenHost = parsedTokenUrl.hostname.toLowerCase();
  if (
    parsedTokenUrl.protocol !== 'https:' ||
    (tokenHost !== 'oauth2.googleapis.com' && !tokenHost.endsWith('.googleapis.com'))
  ) {
    throw new BackupRemoteError(
      'Campo "token_uri" da Service Account deve apontar exclusivamente para https://*.googleapis.com.',
      400
    );
  }

  return {
    clientEmail,
    privateKey,
    tokenUri: parsedTokenUrl.toString(),
  };
}

export function validateOneDriveTenantId(rawTenant: string | undefined): string {
  const trimmed = (rawTenant ?? '').trim() || 'common';
  const isWellKnown = trimmed === 'common' || trimmed === 'consumers' || trimmed === 'organizations';
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed);
  const isDomain =
    trimmed.length <= 253 &&
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i.test(trimmed);
  if (!isWellKnown && !isUuid && !isDomain) {
    throw new BackupRemoteError(
      'Tenant ID do Microsoft OneDrive / Entra ID inválido. Use "common", um UUID do Entra ID ou o domínio corporativo.',
      400
    );
  }
  return trimmed;
}

export function validateOneDriveDriveId(rawDriveId: string | undefined): string {
  const trimmed = (rawDriveId ?? '').trim();
  if (!trimmed) return '';
  if (!/^[a-zA-Z0-9._!-]{3,128}$/.test(trimmed)) {
    throw new BackupRemoteError(
      'Drive ID do OneDrive / SharePoint inválido (use apenas letras, números, ".", "_", "!" ou "-").',
      400
    );
  }
  return trimmed;
}

export function validateMegaS4Region(rawRegion: string | undefined): string {
  const trimmed = (rawRegion ?? '').trim().toLowerCase() || 'eu-central-1';
  if (!/^[a-z0-9][a-z0-9-]{1,31}$/.test(trimmed)) {
    throw new BackupRemoteError(
      'Região MEGA S4 inválida (ex.: eu-central-1, eu-central-2, ca-central-1, ap-southeast-1).',
      400
    );
  }
  return trimmed;
}

export function validateMegaS4Bucket(rawBucket: string | undefined): string {
  const trimmed = (rawBucket ?? '').trim();
  if (!trimmed) {
    throw new BackupRemoteError('Informe o nome do bucket MEGA S4.', 400);
  }
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(trimmed) || trimmed.includes('..')) {
    throw new BackupRemoteError(
      'Nome do bucket MEGA S4 inválido (3 a 63 caracteres: letras minúsculas, números, "-" ou ".").',
      400
    );
  }
  return trimmed;
}

export function resolveMegaS4Endpoint(region: string, customEndpoint?: string): string {
  const cleaned = (customEndpoint ?? '').trim();
  if (cleaned) return cleaned;
  return `https://s3.${region}.s4.mega.io`;
}

// ---------------------------------------------------------------------------
// 5. Google Drive (OAuth 2.0 Refresh Token & Service Account RS256 JWT)
// ---------------------------------------------------------------------------

async function getGoogleDriveAccessToken(
  cfg: ResolvedRemoteConfig['gdrive']
): Promise<{ accessToken: string; identityLabel: string }> {
  if (cfg.authMode === 'service-account') {
    const sa = parseAndValidateGoogleServiceAccountJson(cfg.serviceAccountJson);
    const tokenTarget = await assertAllowedHttpsHost(
      sa.tokenUri,
      ['googleapis.com'],
      'endpoint OAuth do Google'
    );
    const nowSec = Math.floor(Date.now() / 1000);
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
    const claim = Buffer.from(
      JSON.stringify({
        iss: sa.clientEmail,
        scope: 'https://www.googleapis.com/auth/drive',
        aud: sa.tokenUri,
        iat: nowSec,
        exp: nowSec + 3600,
      })
    ).toString('base64url');
    const signingInput = `${header}.${claim}`;
    const signature = crypto
      .sign('RSA-SHA256', Buffer.from(signingInput, 'utf-8'), sa.privateKey)
      .toString('base64url');
    const assertion = `${signingInput}.${signature}`;

    const formBody = new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }).toString();

    const res = await sendStreamingHttpRequest(tokenTarget.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': String(Buffer.byteLength(formBody)),
      },
      body: formBody,
      timeoutMs: 25_000,
      pinnedTarget: { address: tokenTarget.resolvedAddress, family: tokenTarget.resolvedFamily },
    });

    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw new BackupRemoteError(
        `Falha na autenticação Service Account do Google Drive (HTTP ${res.statusCode}): ${extractRemoteErrorSummary(res.body)}`,
        400
      );
    }

    const parsed = parseJsonResponse<{ access_token?: string }>(res.body, 'Google OAuth2');
    if (!parsed.access_token) {
      throw new BackupRemoteError('Google OAuth2 não retornou access_token para a Service Account.', 502);
    }
    return { accessToken: parsed.access_token, identityLabel: sa.clientEmail };
  }

  // OAuth 2.0 Refresh Token (24/7 autonomous)
  const clientId = cfg.clientId.trim();
  const clientSecret = cfg.clientSecret.trim();
  const refreshToken = cfg.refreshToken.trim();
  if (!clientId || !clientSecret || !refreshToken) {
    throw new BackupRemoteError(
      'Preencha Client ID, Client Secret e Refresh Token para conectar ao Google Drive (OAuth 2.0).',
      400
    );
  }

  const tokenTarget = await assertAllowedHttpsHost(
    'https://oauth2.googleapis.com/token',
    ['googleapis.com'],
    'endpoint OAuth2 do Google'
  );

  const formBody = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
    grant_type: 'refresh_token',
  }).toString();

  const res = await sendStreamingHttpRequest(tokenTarget.url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Content-Length': String(Buffer.byteLength(formBody)),
    },
    body: formBody,
    timeoutMs: 25_000,
    pinnedTarget: { address: tokenTarget.resolvedAddress, family: tokenTarget.resolvedFamily },
  });

  if (res.statusCode < 200 || res.statusCode >= 300) {
    throw new BackupRemoteError(
      `Falha ao renovar token OAuth 2.0 do Google Drive (HTTP ${res.statusCode}): ${extractRemoteErrorSummary(res.body)}`,
      400
    );
  }

  const parsed = parseJsonResponse<{ access_token?: string }>(res.body, 'Google OAuth2');
  if (!parsed.access_token) {
    throw new BackupRemoteError('Google OAuth2 não retornou access_token.', 502);
  }
  return { accessToken: parsed.access_token, identityLabel: 'OAuth 2.0' };
}

async function testGoogleDriveConnection(cfg: ResolvedRemoteConfig['gdrive']): Promise<string> {
  const folderId = validateGoogleDriveId(cfg.folderId, 'Folder ID do Google Drive');
  const sharedDriveId = validateGoogleDriveId(cfg.sharedDriveId, 'Shared Drive ID do Google Drive');
  const { accessToken, identityLabel } = await getGoogleDriveAccessToken(cfg);

  const apiTarget = await assertAllowedHttpsHost(
    'https://www.googleapis.com/drive/v3/about?fields=user(emailAddress,displayName)',
    ['googleapis.com'],
    'Google Drive API'
  );
  const pinnedTarget = { address: apiTarget.resolvedAddress, family: apiTarget.resolvedFamily };
  const authHeader = `Bearer ${sanitizeHeaderValue(accessToken, 'token Google Drive')}`;

  const aboutRes = await sendStreamingHttpRequest(apiTarget.url, {
    method: 'GET',
    headers: { Authorization: authHeader },
    timeoutMs: 20_000,
    pinnedTarget,
  });

  if (aboutRes.statusCode < 200 || aboutRes.statusCode >= 300) {
    throw new BackupRemoteError(
      `Google Drive recusou a autenticação (HTTP ${aboutRes.statusCode}): ${extractRemoteErrorSummary(aboutRes.body)}`,
      400
    );
  }

  const aboutData = parseJsonResponse<{ user?: { emailAddress?: string; displayName?: string } }>(
    aboutRes.body,
    'Google Drive'
  );
  const account = aboutData.user?.emailAddress || aboutData.user?.displayName || identityLabel;
  const notes: string[] = [];

  if (sharedDriveId) {
    const driveUrl = new URL(
      `https://www.googleapis.com/drive/v3/drives/${encodeURIComponent(sharedDriveId)}?fields=id,name`
    );
    const driveRes = await sendStreamingHttpRequest(driveUrl, {
      method: 'GET',
      headers: { Authorization: authHeader },
      timeoutMs: 20_000,
      pinnedTarget,
    });
    if (driveRes.statusCode < 200 || driveRes.statusCode >= 300) {
      throw new BackupRemoteError(
        `Shared Drive "${sharedDriveId}" inacessível (HTTP ${driveRes.statusCode}): ${extractRemoteErrorSummary(driveRes.body)}`,
        400
      );
    }
    const driveJson = parseJsonResponse<{ name?: string }>(driveRes.body, 'Google Shared Drive');
    notes.push(`Drive Compartilhado: ${driveJson.name || sharedDriveId}`);
  }

  if (folderId) {
    const folderUrl = new URL(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(folderId)}?fields=id,name,mimeType,trashed&supportsAllDrives=true`
    );
    const folderRes = await sendStreamingHttpRequest(folderUrl, {
      method: 'GET',
      headers: { Authorization: authHeader },
      timeoutMs: 20_000,
      pinnedTarget,
    });
    if (folderRes.statusCode < 200 || folderRes.statusCode >= 300) {
      throw new BackupRemoteError(
        `Pasta "${folderId}" não encontrada ou sem permissão no Google Drive (HTTP ${folderRes.statusCode}): ${extractRemoteErrorSummary(folderRes.body)}`,
        400
      );
    }
    const folderJson = parseJsonResponse<{ name?: string; mimeType?: string; trashed?: boolean }>(
      folderRes.body,
      'pasta do Google Drive'
    );
    if (folderJson.trashed) {
      throw new BackupRemoteError(`A pasta "${folderJson.name || folderId}" está na lixeira do Google Drive.`, 400);
    }
    if (folderJson.mimeType !== 'application/vnd.google-apps.folder') {
      throw new BackupRemoteError(`O ID "${folderId}" no Google Drive não corresponde a uma pasta.`, 400);
    }
    notes.push(`pasta "${folderJson.name || folderId}"`);
  }

  return `Conexão com Google Drive validada (${account}${notes.length > 0 ? ` · ${notes.join(' · ')}` : ''}).`;
}

async function uploadToGoogleDrive(
  cfg: ResolvedRemoteConfig['gdrive'],
  filePath: string,
  filename: string,
  retentionCount: number
): Promise<{ destination: string; prunedCount: number }> {
  const folderId = validateGoogleDriveId(cfg.folderId, 'Folder ID do Google Drive');
  const sharedDriveId = validateGoogleDriveId(cfg.sharedDriveId, 'Shared Drive ID do Google Drive');
  const safeName = path.basename(filename);
  const stat = fs.statSync(filePath);
  if (stat.size <= 0) {
    throw new BackupRemoteError('Arquivo de backup vazio não pode ser enviado ao Google Drive.', 400);
  }

  const { accessToken } = await getGoogleDriveAccessToken(cfg);
  const authHeader = `Bearer ${sanitizeHeaderValue(accessToken, 'token Google Drive')}`;

  // Step 1: Initiate resumable upload session
  const initTarget = await assertAllowedHttpsHost(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true',
    ['googleapis.com'],
    'Google Drive Resumable Upload'
  );

  const metadata: Record<string, unknown> = { name: safeName };
  if (folderId) {
    metadata.parents = [folderId];
  }
  const metaBody = JSON.stringify(metadata);

  const initRes = await sendStreamingHttpRequest(initTarget.url, {
    method: 'POST',
    headers: {
      Authorization: authHeader,
      'Content-Type': 'application/json; charset=UTF-8',
      'Content-Length': String(Buffer.byteLength(metaBody)),
      'X-Upload-Content-Type': 'application/octet-stream',
      'X-Upload-Content-Length': String(stat.size),
    },
    body: metaBody,
    timeoutMs: 30_000,
    pinnedTarget: { address: initTarget.resolvedAddress, family: initTarget.resolvedFamily },
  });

  if (initRes.statusCode < 200 || initRes.statusCode >= 300) {
    throw new BackupRemoteError(
      `Falha ao iniciar sessão resumível no Google Drive (HTTP ${initRes.statusCode}): ${extractRemoteErrorSummary(initRes.body)}`,
      502
    );
  }

  const rawLocation = Array.isArray(initRes.headers.location)
    ? initRes.headers.location[0]
    : initRes.headers.location;
  if (!rawLocation) {
    throw new BackupRemoteError('Google Drive não retornou cabeçalho Location para upload resumível.', 502);
  }

  // Strictly restrict upload Location to https://*.googleapis.com + anti-SSRF DNS pin
  const uploadTarget = await assertAllowedHttpsHost(
    rawLocation,
    ['googleapis.com'],
    'Location de upload do Google Drive'
  );
  const uploadPinned = { address: uploadTarget.resolvedAddress, family: uploadTarget.resolvedFamily };

  // Step 2: Stream file in 8 MiB chunks without buffering whole file or chunk into RAM
  let offset = 0;
  let completed = false;
  while (offset < stat.size) {
    const chunkEnd = Math.min(stat.size - 1, offset + GDRIVE_CHUNK_SIZE - 1);
    const chunkLen = chunkEnd - offset + 1;
    const chunkStream = fs.createReadStream(filePath, {
      start: offset,
      end: chunkEnd,
      highWaterMark: 64 * 1024,
    });

    const putRes = await sendStreamingHttpRequest(uploadTarget.url, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(chunkLen),
        'Content-Range': `bytes ${offset}-${chunkEnd}/${stat.size}`,
      },
      body: chunkStream,
      timeoutMs: 180_000,
      pinnedTarget: uploadPinned,
    });

    if (putRes.statusCode === 200 || putRes.statusCode === 201) {
      completed = true;
      break;
    }
    if (putRes.statusCode === 308) {
      const rangeHeader = Array.isArray(putRes.headers.range)
        ? putRes.headers.range[0]
        : putRes.headers.range;
      const rangeMatch = rangeHeader ? /bytes=0-(\d+)/i.exec(rangeHeader) : null;
      if (rangeMatch) {
        const acknowledgedEnd = Number(rangeMatch[1]);
        if (Number.isSafeInteger(acknowledgedEnd) && acknowledgedEnd >= offset) {
          offset = acknowledgedEnd + 1;
          continue;
        }
      }
      offset = chunkEnd + 1;
      continue;
    }

    throw new BackupRemoteError(
      `Falha ao enviar bloco ao Google Drive (HTTP ${putRes.statusCode}): ${extractRemoteErrorSummary(putRes.body)}`,
      502
    );
  }

  if (!completed) {
    throw new BackupRemoteError('Upload resumível para o Google Drive terminou sem confirmação final.', 502);
  }

  // Step 3: Retention cleanup (only system backup files)
  let prunedCount = 0;
  if (retentionCount > 0) {
    try {
      const qParts = [`name contains '${BACKUP_FILE_PREFIX}'`, 'trashed = false'];
      if (folderId) {
        qParts.push(`'${folderId}' in parents`);
      }
      const listUrl = new URL('https://www.googleapis.com/drive/v3/files');
      listUrl.searchParams.set('q', qParts.join(' and '));
      listUrl.searchParams.set('orderBy', 'createdTime desc');
      listUrl.searchParams.set('pageSize', '100');
      listUrl.searchParams.set('fields', 'files(id,name,createdTime)');
      listUrl.searchParams.set('supportsAllDrives', 'true');
      listUrl.searchParams.set('includeItemsFromAllDrives', 'true');
      if (sharedDriveId) {
        listUrl.searchParams.set('corpora', 'drive');
        listUrl.searchParams.set('driveId', sharedDriveId);
      }

      const apiTarget = await assertAllowedHttpsHost(
        listUrl.toString(),
        ['googleapis.com'],
        'Google Drive API'
      );
      const apiPinned = { address: apiTarget.resolvedAddress, family: apiTarget.resolvedFamily };
      const listRes = await sendStreamingHttpRequest(apiTarget.url, {
        method: 'GET',
        headers: { Authorization: authHeader },
        timeoutMs: 25_000,
        pinnedTarget: apiPinned,
      });

      if (listRes.statusCode >= 200 && listRes.statusCode < 300) {
        const listJson = parseJsonResponse<{
          files?: Array<{ id: string; name: string; createdTime?: string }>;
        }>(listRes.body, 'lista Google Drive');
        const managed = (listJson.files ?? [])
          .filter((f) => f.id && f.name && isSystemBackupFilename(f.name))
          .sort((a, b) => {
            const byDate = (b.createdTime || '').localeCompare(a.createdTime || '');
            return byDate !== 0 ? byDate : b.name.localeCompare(a.name);
          });

        for (const stale of managed.slice(retentionCount)) {
          const delUrl = new URL(
            `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(stale.id)}?supportsAllDrives=true`
          );
          const delRes = await sendStreamingHttpRequest(delUrl, {
            method: 'DELETE',
            headers: { Authorization: authHeader },
            timeoutMs: 20_000,
            pinnedTarget: apiPinned,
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
    destination: folderId ? `Google Drive (pasta ${folderId})` : 'Google Drive',
    prunedCount,
  };
}

// ---------------------------------------------------------------------------
// 6. Microsoft OneDrive / SharePoint (Microsoft Graph API, 10 MiB chunks)
// ---------------------------------------------------------------------------

async function getOneDriveAccessToken(cfg: ResolvedRemoteConfig['onedrive']): Promise<string> {
  const tenantId = validateOneDriveTenantId(cfg.tenantId);
  const clientId = cfg.clientId.trim();
  const clientSecret = cfg.clientSecret.trim();
  const refreshToken = cfg.refreshToken.trim();

  if (!clientId || !refreshToken) {
    throw new BackupRemoteError(
      'Preencha Client ID e Refresh Token para conectar ao Microsoft OneDrive / SharePoint.',
      400
    );
  }

  const tokenTarget = await assertAllowedHttpsHost(
    `https://login.microsoftonline.com/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`,
    ['login.microsoftonline.com'],
    'Microsoft Entra ID OAuth2'
  );

  const params = new URLSearchParams({
    client_id: clientId,
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    scope: 'https://graph.microsoft.com/Files.ReadWrite offline_access',
  });
  if (clientSecret) {
    params.set('client_secret', clientSecret);
  }
  const body = params.toString();

  const res = await sendStreamingHttpRequest(tokenTarget.url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Content-Length': String(Buffer.byteLength(body)),
    },
    body,
    timeoutMs: 25_000,
    pinnedTarget: { address: tokenTarget.resolvedAddress, family: tokenTarget.resolvedFamily },
  });

  if (res.statusCode < 200 || res.statusCode >= 300) {
    throw new BackupRemoteError(
      `Falha ao renovar token do OneDrive / SharePoint (HTTP ${res.statusCode}): ${extractRemoteErrorSummary(res.body)}`,
      400
    );
  }

  const parsed = parseJsonResponse<{ access_token?: string }>(res.body, 'Microsoft OAuth2');
  if (!parsed.access_token) {
    throw new BackupRemoteError('Microsoft OAuth2 não retornou access_token.', 502);
  }
  return parsed.access_token;
}

function encodeGraphPathSegments(folderPath: string, filename?: string): string {
  const segments = folderPath.split('/').filter(Boolean);
  if (filename) segments.push(filename);
  return segments.map((seg) => encodeURIComponent(seg)).join('/');
}

async function testOneDriveConnection(cfg: ResolvedRemoteConfig['onedrive']): Promise<string> {
  const driveId = validateOneDriveDriveId(cfg.driveId);
  const folderPath = normalizeCloudFolderPath(cfg.folderPath, '/Backups', 'pasta do OneDrive');
  const accessToken = await getOneDriveAccessToken(cfg);
  const driveBase = driveId ? `/drives/${encodeURIComponent(driveId)}` : '/me/drive';

  const target = await assertAllowedHttpsHost(
    `https://graph.microsoft.com/v1.0${driveBase}?$select=id,name,driveType,owner`,
    ['graph.microsoft.com'],
    'Microsoft Graph API'
  );

  const res = await sendStreamingHttpRequest(target.url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${sanitizeHeaderValue(accessToken, 'token OneDrive')}`,
    },
    timeoutMs: 20_000,
    pinnedTarget: { address: target.resolvedAddress, family: target.resolvedFamily },
  });

  if (res.statusCode < 200 || res.statusCode >= 300) {
    throw new BackupRemoteError(
      `OneDrive / SharePoint recusou acesso (HTTP ${res.statusCode}): ${extractRemoteErrorSummary(res.body)}`,
      400
    );
  }

  const json = parseJsonResponse<{
    name?: string;
    driveType?: string;
    owner?: { user?: { displayName?: string; email?: string } };
  }>(res.body, 'Microsoft Graph');
  const owner = json.owner?.user?.email || json.owner?.user?.displayName || json.name || 'OneDrive';
  const kind = json.driveType === 'documentLibrary' ? 'SharePoint' : 'OneDrive';
  return `Conexão com ${kind} validada (${owner} · pasta ${folderPath}).`;
}

async function uploadToOneDrive(
  cfg: ResolvedRemoteConfig['onedrive'],
  filePath: string,
  filename: string,
  retentionCount: number
): Promise<{ destination: string; prunedCount: number }> {
  const driveId = validateOneDriveDriveId(cfg.driveId);
  const folderPath = normalizeCloudFolderPath(cfg.folderPath, '/Backups', 'pasta do OneDrive');
  const safeName = path.basename(filename);
  const stat = fs.statSync(filePath);
  if (stat.size <= 0) {
    throw new BackupRemoteError('Arquivo de backup vazio não pode ser enviado ao OneDrive.', 400);
  }

  const accessToken = await getOneDriveAccessToken(cfg);
  const authHeader = `Bearer ${sanitizeHeaderValue(accessToken, 'token OneDrive')}`;
  const driveBase = driveId ? `/drives/${encodeURIComponent(driveId)}` : '/me/drive';
  const encodedItemPath = encodeGraphPathSegments(folderPath, safeName);

  // Step 1: Create Graph Upload Session
  const sessionTarget = await assertAllowedHttpsHost(
    `https://graph.microsoft.com/v1.0${driveBase}/root:/${encodedItemPath}:/createUploadSession`,
    ['graph.microsoft.com'],
    'Microsoft Graph Upload Session'
  );
  const graphPinned = { address: sessionTarget.resolvedAddress, family: sessionTarget.resolvedFamily };

  const sessionBody = JSON.stringify({
    item: {
      '@microsoft.graph.conflictBehavior': 'replace',
      name: safeName,
    },
  });

  const sessionRes = await sendStreamingHttpRequest(sessionTarget.url, {
    method: 'POST',
    headers: {
      Authorization: authHeader,
      'Content-Type': 'application/json',
      'Content-Length': String(Buffer.byteLength(sessionBody)),
    },
    body: sessionBody,
    timeoutMs: 30_000,
    pinnedTarget: graphPinned,
  });

  if (sessionRes.statusCode < 200 || sessionRes.statusCode >= 300) {
    throw new BackupRemoteError(
      `Falha ao criar sessão de upload no OneDrive / SharePoint (HTTP ${sessionRes.statusCode}): ${extractRemoteErrorSummary(sessionRes.body)}`,
      502
    );
  }

  const sessionJson = parseJsonResponse<{ uploadUrl?: string }>(sessionRes.body, 'OneDrive createUploadSession');
  if (!sessionJson.uploadUrl) {
    throw new BackupRemoteError('OneDrive não retornou uploadUrl na sessão de envio.', 502);
  }

  // Validate pre-authenticated uploadUrl against anti-SSRF + HTTPS
  const uploadTarget = await assertSafeExternalTarget(
    sessionJson.uploadUrl,
    'uploadUrl do OneDrive / SharePoint'
  );
  if (uploadTarget.url.protocol !== 'https:') {
    throw new BackupRemoteError('uploadUrl do OneDrive deve utilizar HTTPS.', 400);
  }
  const uploadPinned = { address: uploadTarget.resolvedAddress, family: uploadTarget.resolvedFamily };

  // Step 2: Stream 10 MiB chunks (multiple of 320 KiB) without Authorization header
  let offset = 0;
  let completed = false;
  while (offset < stat.size) {
    const chunkEnd = Math.min(stat.size - 1, offset + ONEDRIVE_CHUNK_SIZE - 1);
    const chunkLen = chunkEnd - offset + 1;
    const chunkStream = fs.createReadStream(filePath, {
      start: offset,
      end: chunkEnd,
      highWaterMark: 64 * 1024,
    });

    const putRes = await sendStreamingHttpRequest(uploadTarget.url, {
      method: 'PUT',
      headers: {
        'Content-Length': String(chunkLen),
        'Content-Range': `bytes ${offset}-${chunkEnd}/${stat.size}`,
      },
      body: chunkStream,
      timeoutMs: 180_000,
      pinnedTarget: uploadPinned,
    });

    if (putRes.statusCode === 200 || putRes.statusCode === 201) {
      completed = true;
      break;
    }
    if (putRes.statusCode === 202) {
      offset = chunkEnd + 1;
      continue;
    }

    throw new BackupRemoteError(
      `Falha ao enviar bloco para o OneDrive / SharePoint (HTTP ${putRes.statusCode}): ${extractRemoteErrorSummary(putRes.body)}`,
      502
    );
  }

  if (!completed) {
    throw new BackupRemoteError('Envio ao OneDrive / SharePoint terminou sem confirmação final.', 502);
  }

  // Step 3: Retention cleanup
  let prunedCount = 0;
  if (retentionCount > 0) {
    try {
      const childrenUrl =
        folderPath === '/'
          ? new URL(`https://graph.microsoft.com/v1.0${driveBase}/root/children?$select=id,name,createdDateTime&$top=200`)
          : new URL(
              `https://graph.microsoft.com/v1.0${driveBase}/root:/${encodeGraphPathSegments(folderPath)}:/children?$select=id,name,createdDateTime&$top=200`
            );

      const listRes = await sendStreamingHttpRequest(childrenUrl, {
        method: 'GET',
        headers: { Authorization: authHeader },
        timeoutMs: 25_000,
        pinnedTarget: graphPinned,
      });

      if (listRes.statusCode >= 200 && listRes.statusCode < 300) {
        const listJson = parseJsonResponse<{
          value?: Array<{ id: string; name: string; createdDateTime?: string }>;
        }>(listRes.body, 'lista OneDrive');
        const managed = (listJson.value ?? [])
          .filter((item) => item.id && item.name && isSystemBackupFilename(item.name))
          .sort((a, b) => {
            const byDate = (b.createdDateTime || '').localeCompare(a.createdDateTime || '');
            return byDate !== 0 ? byDate : b.name.localeCompare(a.name);
          });

        for (const stale of managed.slice(retentionCount)) {
          const delUrl = new URL(
            `https://graph.microsoft.com/v1.0${driveBase}/items/${encodeURIComponent(stale.id)}`
          );
          const delRes = await sendStreamingHttpRequest(delUrl, {
            method: 'DELETE',
            headers: { Authorization: authHeader },
            timeoutMs: 20_000,
            pinnedTarget: graphPinned,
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
    destination: driveId
      ? `OneDrive / SharePoint (${folderPath})`
      : `OneDrive (${folderPath})`,
    prunedCount,
  };
}

// ---------------------------------------------------------------------------
// 7. Dropbox (OAuth 2.0 Refresh Token / Access Token, 8 MiB chunked session)
// ---------------------------------------------------------------------------

function encodeDropboxApiArg(payload: unknown): string {
  return JSON.stringify(payload).replace(/[\u007f-\uffff]/g, (ch) => {
    return `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`;
  });
}

async function getDropboxAccessToken(cfg: ResolvedRemoteConfig['dropbox']): Promise<string> {
  const refreshToken = cfg.refreshToken.trim();
  const appKey = cfg.appKey.trim();
  const appSecret = cfg.appSecret.trim();
  const directAccessToken = cfg.accessToken.trim();

  if (refreshToken) {
    if (!appKey || !appSecret) {
      throw new BackupRemoteError(
        'Para usar Refresh Token 24/7 no Dropbox, informe também App Key e App Secret.',
        400
      );
    }
    const tokenTarget = await assertAllowedHttpsHost(
      'https://api.dropboxapi.com/oauth2/token',
      ['api.dropboxapi.com'],
      'Dropbox OAuth2'
    );
    const basic = Buffer.from(`${appKey}:${appSecret}`).toString('base64');
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    }).toString();

    const res = await sendStreamingHttpRequest(tokenTarget.url, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${basic}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': String(Buffer.byteLength(body)),
      },
      body,
      timeoutMs: 25_000,
      pinnedTarget: { address: tokenTarget.resolvedAddress, family: tokenTarget.resolvedFamily },
    });

    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw new BackupRemoteError(
        `Falha ao renovar token OAuth do Dropbox (HTTP ${res.statusCode}): ${extractRemoteErrorSummary(res.body)}`,
        400
      );
    }

    const parsed = parseJsonResponse<{ access_token?: string }>(res.body, 'Dropbox OAuth2');
    if (!parsed.access_token) {
      throw new BackupRemoteError('Dropbox OAuth2 não retornou access_token.', 502);
    }
    return parsed.access_token;
  }

  if (directAccessToken) {
    return directAccessToken;
  }

  throw new BackupRemoteError(
    'Informe App Key + App Secret + Refresh Token (recomendado 24/7) ou um Access Token do Dropbox.',
    400
  );
}

async function testDropboxConnection(cfg: ResolvedRemoteConfig['dropbox']): Promise<string> {
  const folderPath = normalizeCloudFolderPath(cfg.folderPath, '/Backups', 'pasta do Dropbox');
  const accessToken = await getDropboxAccessToken(cfg);
  const apiTarget = await assertAllowedHttpsHost(
    'https://api.dropboxapi.com/2/users/get_current_account',
    ['api.dropboxapi.com'],
    'Dropbox API'
  );

  const res = await sendStreamingHttpRequest(apiTarget.url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${sanitizeHeaderValue(accessToken, 'token Dropbox')}`,
      'Content-Length': '0',
    },
    timeoutMs: 20_000,
    pinnedTarget: { address: apiTarget.resolvedAddress, family: apiTarget.resolvedFamily },
  });

  if (res.statusCode < 200 || res.statusCode >= 300) {
    throw new BackupRemoteError(
      `Dropbox recusou a autenticação (HTTP ${res.statusCode}): ${extractRemoteErrorSummary(res.body)}`,
      400
    );
  }

  const account = parseJsonResponse<{
    email?: string;
    name?: { display_name?: string };
  }>(res.body, 'Dropbox');
  const label = account.email || account.name?.display_name || 'conta válida';
  return `Conexão com Dropbox validada (${label} · pasta ${folderPath}).`;
}

async function uploadToDropbox(
  cfg: ResolvedRemoteConfig['dropbox'],
  filePath: string,
  filename: string,
  retentionCount: number
): Promise<{ destination: string; prunedCount: number }> {
  const folderPath = normalizeCloudFolderPath(cfg.folderPath, '/Backups', 'pasta do Dropbox');
  const safeName = path.basename(filename);
  const remotePath = folderPath === '/' ? `/${safeName}` : `${folderPath}/${safeName}`;
  const stat = fs.statSync(filePath);
  if (stat.size <= 0) {
    throw new BackupRemoteError('Arquivo de backup vazio não pode ser enviado ao Dropbox.', 400);
  }

  const accessToken = await getDropboxAccessToken(cfg);
  const authHeader = `Bearer ${sanitizeHeaderValue(accessToken, 'token Dropbox')}`;

  const contentTarget = await assertAllowedHttpsHost(
    'https://content.dropboxapi.com/2/files/upload',
    ['content.dropboxapi.com'],
    'Dropbox Content API'
  );
  const contentPinned = { address: contentTarget.resolvedAddress, family: contentTarget.resolvedFamily };

  if (stat.size <= DROPBOX_CHUNK_SIZE) {
    // Direct streaming upload for files <= 8 MiB
    const stream = fs.createReadStream(filePath, { highWaterMark: 64 * 1024 });
    const res = await sendStreamingHttpRequest(contentTarget.url, {
      method: 'POST',
      headers: {
        Authorization: authHeader,
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(stat.size),
        'Dropbox-API-Arg': encodeDropboxApiArg({
          path: remotePath,
          mode: 'overwrite',
          autorename: false,
          mute: true,
        }),
      },
      body: stream,
      timeoutMs: 180_000,
      pinnedTarget: contentPinned,
    });

    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw new BackupRemoteError(
        `Falha ao enviar arquivo ao Dropbox (HTTP ${res.statusCode}): ${extractRemoteErrorSummary(res.body)}`,
        502
      );
    }
  } else {
    // Chunked 8 MiB upload session (start -> append_v2 -> finish)
    const firstEnd = Math.min(stat.size - 1, DROPBOX_CHUNK_SIZE - 1);
    const firstLen = firstEnd + 1;
    const startRes = await sendStreamingHttpRequest(
      new URL('https://content.dropboxapi.com/2/files/upload_session/start'),
      {
        method: 'POST',
        headers: {
          Authorization: authHeader,
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(firstLen),
          'Dropbox-API-Arg': encodeDropboxApiArg({ close: false }),
        },
        body: fs.createReadStream(filePath, { start: 0, end: firstEnd, highWaterMark: 64 * 1024 }),
        timeoutMs: 180_000,
        pinnedTarget: contentPinned,
      }
    );

    if (startRes.statusCode < 200 || startRes.statusCode >= 300) {
      throw new BackupRemoteError(
        `Falha ao iniciar sessão de upload no Dropbox (HTTP ${startRes.statusCode}): ${extractRemoteErrorSummary(startRes.body)}`,
        502
      );
    }

    const startJson = parseJsonResponse<{ session_id?: string }>(startRes.body, 'Dropbox upload_session/start');
    if (!startJson.session_id) {
      throw new BackupRemoteError('Dropbox não retornou session_id ao iniciar sessão de upload.', 502);
    }
    const sessionId = startJson.session_id;
    let offset = firstLen;

    while (offset < stat.size) {
      const remaining = stat.size - offset;
      const isLast = remaining <= DROPBOX_CHUNK_SIZE;
      const chunkLen = isLast ? remaining : DROPBOX_CHUNK_SIZE;
      const chunkEnd = offset + chunkLen - 1;
      const chunkStream = fs.createReadStream(filePath, {
        start: offset,
        end: chunkEnd,
        highWaterMark: 64 * 1024,
      });

      if (!isLast) {
        const appendRes = await sendStreamingHttpRequest(
          new URL('https://content.dropboxapi.com/2/files/upload_session/append_v2'),
          {
            method: 'POST',
            headers: {
              Authorization: authHeader,
              'Content-Type': 'application/octet-stream',
              'Content-Length': String(chunkLen),
              'Dropbox-API-Arg': encodeDropboxApiArg({
                cursor: { session_id: sessionId, offset },
                close: false,
              }),
            },
            body: chunkStream,
            timeoutMs: 180_000,
            pinnedTarget: contentPinned,
          }
        );
        if (appendRes.statusCode < 200 || appendRes.statusCode >= 300) {
          throw new BackupRemoteError(
            `Falha ao enviar bloco para o Dropbox (HTTP ${appendRes.statusCode}): ${extractRemoteErrorSummary(appendRes.body)}`,
            502
          );
        }
      } else {
        const finishRes = await sendStreamingHttpRequest(
          new URL('https://content.dropboxapi.com/2/files/upload_session/finish'),
          {
            method: 'POST',
            headers: {
              Authorization: authHeader,
              'Content-Type': 'application/octet-stream',
              'Content-Length': String(chunkLen),
              'Dropbox-API-Arg': encodeDropboxApiArg({
                cursor: { session_id: sessionId, offset },
                commit: {
                  path: remotePath,
                  mode: 'overwrite',
                  autorename: false,
                  mute: true,
                },
              }),
            },
            body: chunkStream,
            timeoutMs: 180_000,
            pinnedTarget: contentPinned,
          }
        );
        if (finishRes.statusCode < 200 || finishRes.statusCode >= 300) {
          throw new BackupRemoteError(
            `Falha ao finalizar upload no Dropbox (HTTP ${finishRes.statusCode}): ${extractRemoteErrorSummary(finishRes.body)}`,
            502
          );
        }
      }

      offset += chunkLen;
    }
  }

  // Retention cleanup via list_folder + delete_v2
  let prunedCount = 0;
  if (retentionCount > 0) {
    try {
      const apiTarget = await assertAllowedHttpsHost(
        'https://api.dropboxapi.com/2/files/list_folder',
        ['api.dropboxapi.com'],
        'Dropbox API'
      );
      const apiPinned = { address: apiTarget.resolvedAddress, family: apiTarget.resolvedFamily };

      type DropboxEntry = {
        '.tag'?: string;
        name?: string;
        path_lower?: string;
        path_display?: string;
        server_modified?: string;
        client_modified?: string;
      };
      const entries: DropboxEntry[] = [];

      const listBody = JSON.stringify({
        path: folderPath === '/' ? '' : folderPath,
        recursive: false,
      });
      let listRes = await sendStreamingHttpRequest(apiTarget.url, {
        method: 'POST',
        headers: {
          Authorization: authHeader,
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(listBody)),
        },
        body: listBody,
        timeoutMs: 25_000,
        pinnedTarget: apiPinned,
      });

      let pages = 0;
      while (listRes.statusCode >= 200 && listRes.statusCode < 300 && pages < 10) {
        pages += 1;
        const page = parseJsonResponse<{
          entries?: DropboxEntry[];
          has_more?: boolean;
          cursor?: string;
        }>(listRes.body, 'Dropbox list_folder');
        if (Array.isArray(page.entries)) {
          entries.push(...page.entries);
        }
        if (!page.has_more || !page.cursor) break;
        const contBody = JSON.stringify({ cursor: page.cursor });
        listRes = await sendStreamingHttpRequest(
          new URL('https://api.dropboxapi.com/2/files/list_folder/continue'),
          {
            method: 'POST',
            headers: {
              Authorization: authHeader,
              'Content-Type': 'application/json',
              'Content-Length': String(Buffer.byteLength(contBody)),
            },
            body: contBody,
            timeoutMs: 25_000,
            pinnedTarget: apiPinned,
          }
        );
      }

      const managed = entries
        .filter((e) => e['.tag'] === 'file' && e.name && isSystemBackupFilename(e.name))
        .sort((a, b) => {
          const byDate = (b.server_modified || b.client_modified || '').localeCompare(
            a.server_modified || a.client_modified || ''
          );
          return byDate !== 0 ? byDate : (b.name || '').localeCompare(a.name || '');
        });

      for (const stale of managed.slice(retentionCount)) {
        const delPath = stale.path_lower || stale.path_display;
        if (!delPath) continue;
        const delBody = JSON.stringify({ path: delPath });
        const delRes = await sendStreamingHttpRequest(
          new URL('https://api.dropboxapi.com/2/files/delete_v2'),
          {
            method: 'POST',
            headers: {
              Authorization: authHeader,
              'Content-Type': 'application/json',
              'Content-Length': String(Buffer.byteLength(delBody)),
            },
            body: delBody,
            timeoutMs: 20_000,
            pinnedTarget: apiPinned,
          }
        );
        if (delRes.statusCode >= 200 && delRes.statusCode < 300) {
          prunedCount += 1;
        }
      }
    } catch {
      // Best-effort retention cleanup
    }
  }

  return {
    destination: `Dropbox (${folderPath})`,
    prunedCount,
  };
}

// ---------------------------------------------------------------------------
// 8. MEGA (S4 Object Storage via SigV4 / Personal-Pro via MEGAcmd WebDAV)
// ---------------------------------------------------------------------------

function mapMegaToS3Config(cfg: ResolvedRemoteConfig['mega']): ResolvedRemoteConfig['s3'] {
  const region = validateMegaS4Region(cfg.s4Region);
  const bucket = validateMegaS4Bucket(cfg.s4Bucket);
  const endpoint = resolveMegaS4Endpoint(region, cfg.s4Endpoint);
  return {
    endpoint,
    region,
    bucket,
    prefix: cfg.s4Prefix,
    accessKeyId: cfg.s4AccessKeyId,
    secretAccessKey: cfg.s4SecretAccessKey,
    forcePathStyle: true,
  };
}

async function testMegaConnection(cfg: ResolvedRemoteConfig['mega']): Promise<string> {
  if (cfg.mode === 'webdav') {
    const msg = await testWebDavConnection({
      url: cfg.webdavUrl,
      username: cfg.webdavUsername,
      password: cfg.webdavPassword,
    });
    return msg.replace(/^Servidor WebDAV/, 'MEGA (via WebDAV)');
  }
  const s3Mapped = mapMegaToS3Config(cfg);
  const msg = await testS3Connection(s3Mapped);
  return msg.replace(/^Conexão S3 validada/, 'Conexão MEGA S4 validada');
}

async function uploadToMega(
  cfg: ResolvedRemoteConfig['mega'],
  filePath: string,
  filename: string,
  retentionCount: number
): Promise<{ destination: string; prunedCount: number }> {
  if (cfg.mode === 'webdav') {
    const res = await uploadToWebDav(
      {
        url: cfg.webdavUrl,
        username: cfg.webdavUsername,
        password: cfg.webdavPassword,
      },
      filePath,
      filename,
      retentionCount
    );
    return {
      destination: res.destination.replace(/^WebDAV/, 'MEGA WebDAV'),
      prunedCount: res.prunedCount,
    };
  }
  const s3Mapped = mapMegaToS3Config(cfg);
  const res = await uploadToS3(s3Mapped, filePath, filename, retentionCount);
  return {
    destination: res.destination.replace(/^S3 /, 'MEGA S4 '),
    prunedCount: res.prunedCount,
  };
}

// ---------------------------------------------------------------------------
// Unified Remote Dispatcher
// ---------------------------------------------------------------------------

export async function testRemoteDestination(cfg: ResolvedRemoteConfig): Promise<string> {
  switch (cfg.type) {
    case 'none':
      throw new BackupRemoteError('Selecione um tipo de destino remoto antes de testar a conexão.', 400);
    case 'gdrive':
      return testGoogleDriveConnection(cfg.gdrive);
    case 'onedrive':
      return testOneDriveConnection(cfg.onedrive);
    case 'dropbox':
      return testDropboxConnection(cfg.dropbox);
    case 'mega':
      return testMegaConnection(cfg.mega);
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
    case 'gdrive':
      return uploadToGoogleDrive(cfg.gdrive, filePath, filename, cfg.retentionCount);
    case 'onedrive':
      return uploadToOneDrive(cfg.onedrive, filePath, filename, cfg.retentionCount);
    case 'dropbox':
      return uploadToDropbox(cfg.dropbox, filePath, filename, cfg.retentionCount);
    case 'mega':
      return uploadToMega(cfg.mega, filePath, filename, cfg.retentionCount);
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
