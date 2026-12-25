import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { promisify } from 'node:util';
import type {
  GenerateSelfSignedTlsPayload,
  InstallCustomTlsPayload,
  TlsCertificateInfo,
  TlsCertificateSource,
  TlsKeyAlgorithm,
  TlsStatusResponse,
} from '../types/lxc.ts';
import { mdnsService } from './mdnsService.ts';
import { systemLogService } from './systemLogService.ts';

const execFileAsync = promisify(execFile);

const MAX_CERT_BYTES = 64 * 1024;
const MAX_CA_BYTES = 64 * 1024;
const MAX_KEY_BYTES = 32 * 1024;

const HOSTNAME_REGEX =
  /^(?:\*\.)?[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;
const SAFE_ORG_REGEX = /^[a-zA-Z0-9 .,_()\-À-ÿ]{1,64}$/;
const ALLOWED_KEY_ALGORITHMS = new Set<TlsKeyAlgorithm>(['ecdsa-p256', 'rsa-2048', 'rsa-4096']);

interface PersistedTlsConfig {
  schemaVersion: 1;
  enabled: boolean;
  source: TlsCertificateSource;
  httpsPort: number;
  hasCaChain: boolean;
  installedAt: string;
  installedBy: string;
  updatedAt: string;
}

export interface ActiveTlsCredentials {
  key: string;
  cert: string;
  ca?: string;
  httpsPort: number;
  info: TlsCertificateInfo;
}

export class TlsValidationError extends Error {
  statusCode: number;

  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = 'TlsValidationError';
    this.statusCode = statusCode;
  }
}

function isRunningAsRoot(): boolean {
  return typeof process.getuid === 'function' && process.getuid() === 0;
}

function resolveTlsDir(): string {
  const fromEnv = process.env.LXC_TLS_DIR?.trim();
  if (fromEnv) {
    return path.resolve(fromEnv);
  }
  if (isRunningAsRoot() && fs.existsSync('/etc/gerenciador-lxc')) {
    return '/etc/gerenciador-lxc/tls';
  }
  return path.resolve(process.cwd(), '.lxc-tls');
}

function resolveDefaultHttpsPort(_httpPort?: number): number {
  const fromEnv = Number(process.env.LXC_HTTPS_PORT);
  if (Number.isInteger(fromEnv) && fromEnv >= 1 && fromEnv <= 65535) {
    return fromEnv;
  }
  return 443;
}

function validatePort(raw: unknown, fallback: number): number {
  if (raw === undefined || raw === null || raw === '') {
    return fallback;
  }
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 1 || num > 65535) {
    throw new TlsValidationError('Porta HTTPS inválida. Informe um número entre 1 e 65535.');
  }
  return num;
}

function ensureDirWithMode(dir: string, dirMode: number): void {
  fs.mkdirSync(dir, { recursive: true, mode: dirMode });
  try {
    fs.chmodSync(dir, dirMode);
  } catch {
    // ignore chmod failure on non-POSIX filesystems
  }
}

function atomicWriteFile(filePath: string, content: string, mode: number, dirMode = 0o700): void {
  const dir = path.dirname(filePath);
  ensureDirWithMode(dir, dirMode);
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  fs.writeFileSync(tmpPath, content, { encoding: 'utf-8', mode });
  try {
    fs.chmodSync(tmpPath, mode);
  } catch {
    // ignore
  }
  fs.renameSync(tmpPath, filePath);
}

function extractPemCertificates(pem: string): string[] {
  const matches = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g);
  return matches ? matches.map((block) => `${block.trim()}\n`) : [];
}

function parseSubjectCommonName(subject: string): string {
  const match = subject.match(/(?:^|\n|,)\s*CN=([^\n,]+)/);
  return match?.[1]?.trim() || subject.replace(/\n/g, ', ').trim() || 'Desconhecido';
}

function parseSubjectAltNames(subjectAltName?: string): string[] {
  if (!subjectAltName) return [];
  return subjectAltName
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => item.replace(/^(?:DNS|IP Address):/i, '').trim())
    .filter(Boolean);
}

function inspectCertificateInfo(
  certPem: string,
  keyPem: string,
  meta: {
    source: TlsCertificateSource;
    hasCaChain: boolean;
    installedAt: string;
    installedBy: string;
  }
): TlsCertificateInfo {
  const x509 = new crypto.X509Certificate(certPem);
  const validFromDate = new Date(x509.validFrom);
  const validToDate = new Date(x509.validTo);
  const now = Date.now();
  const daysRemaining = Math.floor((validToDate.getTime() - now) / (1000 * 60 * 60 * 24));

  let keyType = x509.publicKey.asymmetricKeyType || 'unknown';
  try {
    const keyObj = crypto.createPrivateKey(keyPem);
    const details = keyObj.asymmetricKeyDetails;
    if (keyObj.asymmetricKeyType === 'rsa' && details?.modulusLength) {
      keyType = `RSA ${details.modulusLength}`;
    } else if (keyObj.asymmetricKeyType === 'ec' && details?.namedCurve) {
      keyType = `ECDSA (${details.namedCurve})`;
    } else if (keyObj.asymmetricKeyType) {
      keyType = keyObj.asymmetricKeyType.toUpperCase();
    }
  } catch {
    // fallback to publicKey type
  }

  return {
    source: meta.source,
    commonName: parseSubjectCommonName(x509.subject),
    subject: x509.subject.replace(/\n/g, ', '),
    issuer: x509.issuer.replace(/\n/g, ', '),
    serialNumber: x509.serialNumber,
    validFrom: Number.isNaN(validFromDate.getTime()) ? x509.validFrom : validFromDate.toISOString(),
    validTo: Number.isNaN(validToDate.getTime()) ? x509.validTo : validToDate.toISOString(),
    daysRemaining,
    isExpired: validToDate.getTime() <= now,
    isSelfSigned: x509.subject === x509.issuer,
    fingerprint256: x509.fingerprint256,
    sans: parseSubjectAltNames(x509.subjectAltName),
    keyType,
    hasCaChain: meta.hasCaChain,
    installedAt: meta.installedAt,
    installedBy: meta.installedBy,
  };
}

function validatePemBundle(
  rawCertPem: unknown,
  rawKeyPem: unknown,
  rawCaPem?: unknown
): {
  leafCertPem: string;
  fullChainPem: string;
  keyPem: string;
  caPem: string;
  x509: crypto.X509Certificate;
} {
  if (typeof rawCertPem !== 'string' || !rawCertPem.trim()) {
    throw new TlsValidationError('Envie ou cole o certificado TLS em formato PEM.');
  }
  if (typeof rawKeyPem !== 'string' || !rawKeyPem.trim()) {
    throw new TlsValidationError('Envie ou cole a chave privada correspondente em formato PEM.');
  }

  const certPem = rawCertPem.replace(/\r\n/g, '\n').trim();
  const keyPem = rawKeyPem.replace(/\r\n/g, '\n').trim();
  const caPem = typeof rawCaPem === 'string' ? rawCaPem.replace(/\r\n/g, '\n').trim() : '';

  if (Buffer.byteLength(certPem, 'utf-8') > MAX_CERT_BYTES) {
    throw new TlsValidationError('Certificado excede o tamanho máximo permitido (64 KB).');
  }
  if (Buffer.byteLength(keyPem, 'utf-8') > MAX_KEY_BYTES) {
    throw new TlsValidationError('Chave privada excede o tamanho máximo permitido (32 KB).');
  }
  if (caPem && Buffer.byteLength(caPem, 'utf-8') > MAX_CA_BYTES) {
    throw new TlsValidationError('Cadeia intermediária (CA) excede o tamanho máximo permitido (64 KB).');
  }

  const certBlocks = extractPemCertificates(certPem);
  if (certBlocks.length === 0) {
    throw new TlsValidationError(
      'Formato de certificado inválido. Esperado bloco -----BEGIN CERTIFICATE-----.'
    );
  }

  if (!/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(keyPem)) {
    throw new TlsValidationError(
      'Formato de chave privada inválido. Esperado bloco PEM -----BEGIN PRIVATE KEY-----.'
    );
  }
  if (/ENCRYPTED PRIVATE KEY|Proc-Type:\s*4,ENCRYPTED/i.test(keyPem)) {
    throw new TlsValidationError(
      'Chave privada protegida por senha não é suportada. Descriptografe a chave antes de enviar.'
    );
  }

  let x509: crypto.X509Certificate;
  try {
    x509 = new crypto.X509Certificate(certBlocks[0]);
  } catch {
    throw new TlsValidationError('Não foi possível interpretar o certificado X.509 enviado.');
  }

  const validToMs = new Date(x509.validTo).getTime();
  if (!Number.isNaN(validToMs) && validToMs <= Date.now()) {
    throw new TlsValidationError(
      `O certificado enviado já está expirado (expirou em ${new Date(validToMs).toLocaleDateString('pt-BR')}).`
    );
  }

  // Validate any bundled intermediate certs and optional CA chain
  const extraBlocks = [...certBlocks.slice(1)];
  let normalizedCaPem = '';
  if (caPem) {
    const caBlocks = extractPemCertificates(caPem);
    if (caBlocks.length === 0) {
      throw new TlsValidationError(
        'Cadeia intermediária (CA) inválida. Esperado formato PEM -----BEGIN CERTIFICATE-----.'
      );
    }
    for (const block of caBlocks) {
      try {
        new crypto.X509Certificate(block);
      } catch {
        throw new TlsValidationError('Um dos certificados na cadeia intermediária (CA) é inválido.');
      }
    }
    normalizedCaPem = caBlocks.join('\n');
    extraBlocks.push(...caBlocks);
  }

  let privateKeyObj: crypto.KeyObject;
  try {
    privateKeyObj = crypto.createPrivateKey({ key: keyPem, format: 'pem' });
  } catch {
    throw new TlsValidationError(
      'Chave privada PEM inválida ou corrompida (verifique se não exige senha).'
    );
  }

  // Verify mathematically that the private key matches the certificate public key
  try {
    const certPubSpki = x509.publicKey.export({ type: 'spki', format: 'pem' });
    const keyPubSpki = crypto.createPublicKey(privateKeyObj).export({ type: 'spki', format: 'pem' });
    if (certPubSpki !== keyPubSpki) {
      throw new TlsValidationError(
        'A chave privada informada não corresponde ao certificado enviado.'
      );
    }
  } catch (err) {
    if (err instanceof TlsValidationError) throw err;
    throw new TlsValidationError(
      'Falha ao verificar correspondência criptográfica entre o certificado e a chave privada.'
    );
  }

  const fullChainPem = [certBlocks[0], ...extraBlocks].join('\n');

  // Verify OpenSSL / Node TLS context accepts the bundle cleanly
  try {
    tls.createSecureContext({
      key: `${keyPem}\n`,
      cert: fullChainPem,
      ...(normalizedCaPem ? { ca: normalizedCaPem } : {}),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'erro desconhecido';
    throw new TlsValidationError(`Falha na validação TLS do conjunto certificado/chave: ${msg}`);
  }

  return {
    leafCertPem: certBlocks[0],
    fullChainPem,
    keyPem: `${keyPem}\n`,
    caPem: normalizedCaPem,
    x509,
  };
}

function detectSuggestedSans(): { commonName: string; sans: string[] } {
  const mdnsHost = (process.env.LXC_MDNS_HOSTNAME || 'gerenciador-lxc.local')
    .trim()
    .toLowerCase();
  const hostName = os.hostname().trim().toLowerCase();
  const sans = new Set<string>();
  if (HOSTNAME_REGEX.test(mdnsHost)) sans.add(mdnsHost);
  if (hostName && HOSTNAME_REGEX.test(hostName)) sans.add(hostName);
  sans.add('localhost');
  sans.add('127.0.0.1');

  const ifaces = os.networkInterfaces();
  for (const [name, entries] of Object.entries(ifaces)) {
    if (!entries || name === 'lo') continue;
    for (const entry of entries) {
      if (entry.family === 'IPv4' && !entry.internal && !entry.address.startsWith('169.254.')) {
        sans.add(entry.address);
      }
    }
  }

  return {
    commonName: HOSTNAME_REGEX.test(mdnsHost) ? mdnsHost : 'gerenciador-lxc.local',
    sans: Array.from(sans),
  };
}

function sanitizeSanList(commonName: string, rawSans?: unknown): string[] {
  const result = new Set<string>();
  result.add(commonName);

  if (Array.isArray(rawSans)) {
    for (const entry of rawSans) {
      if (typeof entry !== 'string') continue;
      const cleaned = entry.trim().toLowerCase();
      if (!cleaned) continue;
      if (net.isIP(cleaned) !== 0 || HOSTNAME_REGEX.test(cleaned)) {
        result.add(cleaned);
      } else {
        throw new TlsValidationError(
          `Entrada SAN inválida: "${entry}". Informe apenas domínios (ex.: painel.local) ou IPs válidos.`
        );
      }
    }
  }

  if (result.size > 32) {
    throw new TlsValidationError('Limite máximo de 32 entradas SAN excedido.');
  }

  return Array.from(result);
}

function syncAvahiServiceProtocol(
  httpsEnabled: boolean,
  activePort: number,
  forceReload = true
): void {
  if (!isRunningAsRoot()) return;
  const avahiDir = '/etc/avahi';
  const avahiServicesDir = '/etc/avahi/services';
  const avahiFile = `${avahiServicesDir}/gerenciador-lxc.service`;
  if (!fs.existsSync(avahiServicesDir)) return;
  try {
    let changed = false;

    // Always guarantee /etc/avahi and /etc/avahi/services remain world-readable/traversable (0755)
    // so the unprivileged `avahi` daemon user can load service XML definitions.
    for (const dirPath of [avahiDir, avahiServicesDir]) {
      try {
        const mode = fs.statSync(dirPath).mode & 0o777;
        if (mode !== 0o755) {
          fs.chmodSync(dirPath, 0o755);
          changed = true;
        }
      } catch {
        // ignore
      }
    }

    const serviceType = httpsEnabled ? '_https._tcp' : '_http._tcp';
    const mdnsHost = (process.env.LXC_MDNS_HOSTNAME || 'gerenciador-lxc.local').trim().toLowerCase();
    const xml = `<?xml version="1.0" standalone='no'?><!--*-nxml-*-->
<!DOCTYPE service-group SYSTEM "avahi-service.dtd">
<service-group>
  <name replace-wildcards="yes">Gerenciador de LXC</name>
  <service>
    <type>${serviceType}</type>
    <host-name>${mdnsHost}</host-name>
    <port>${activePort}</port>
    <txt-record>path=/</txt-record>
  </service>
</service-group>
`;
    const previous = fs.existsSync(avahiFile) ? fs.readFileSync(avahiFile, 'utf-8') : null;
    if (previous !== xml) {
      atomicWriteFile(avahiFile, xml, 0o644, 0o755);
      changed = true;
    } else {
      try {
        const fileMode = fs.statSync(avahiFile).mode & 0o777;
        if (fileMode !== 0o644) {
          fs.chmodSync(avahiFile, 0o644);
          changed = true;
        }
      } catch {
        // ignore
      }
    }

    if (!changed && !forceReload) {
      return;
    }

    void (async () => {
      try {
        // Prefer SIGHUP reload (avoids dropping active D-Bus clients like avahi-publish)
        await execFileAsync('systemctl', ['reload', 'avahi-daemon.service'], { timeout: 5000 });
      } catch {
        try {
          await execFileAsync('systemctl', ['reload-or-restart', 'avahi-daemon.service'], {
            timeout: 5000,
          });
        } catch {
          // ignore if systemd/avahi is absent
        }
      } finally {
        setTimeout(() => {
          mdnsService.refresh();
        }, 1200);
      }
    })();
  } catch {
    // ignore avahi update failures
  }
}

class TlsCertificateService {
  private liveProtocol: 'http' | 'https' = 'http';
  private activeHttpPort = Number(process.env.LXC_PANEL_PORT) || 80;
  private liveSwitchSupported = false;

  configureRuntime(opts: {
    httpPort: number;
    liveProtocol: 'http' | 'https';
    liveSwitchSupported: boolean;
  }): void {
    this.activeHttpPort = opts.httpPort;
    this.liveProtocol = opts.liveProtocol;
    this.liveSwitchSupported = opts.liveSwitchSupported;
  }

  setLiveProtocol(protocol: 'http' | 'https'): void {
    this.liveProtocol = protocol;
  }

  getLiveProtocol(): 'http' | 'https' {
    return this.liveProtocol;
  }

  syncAvahiRuntime(httpsEnabled: boolean, activePort: number, forceReload = false): void {
    syncAvahiServiceProtocol(httpsEnabled, activePort, forceReload);
  }

  private getFilePaths(): {
    dir: string;
    configPath: string;
    certPath: string;
    keyPath: string;
    caPath: string;
  } {
    const dir = resolveTlsDir();
    return {
      dir,
      configPath: path.join(dir, 'tls-config.json'),
      certPath: path.join(dir, 'server.crt'),
      keyPath: path.join(dir, 'server.key'),
      caPath: path.join(dir, 'ca-chain.crt'),
    };
  }

  private readConfig(): PersistedTlsConfig | null {
    const { configPath } = this.getFilePaths();
    if (!fs.existsSync(configPath)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf-8')) as Partial<PersistedTlsConfig>;
      if (typeof parsed.enabled !== 'boolean') return null;
      return {
        schemaVersion: 1,
        enabled: parsed.enabled,
        source: parsed.source === 'self-signed' ? 'self-signed' : 'custom',
        httpsPort:
          typeof parsed.httpsPort === 'number' && parsed.httpsPort >= 1 && parsed.httpsPort <= 65535
            ? parsed.httpsPort
            : resolveDefaultHttpsPort(this.activeHttpPort),
        hasCaChain: Boolean(parsed.hasCaChain),
        installedAt: typeof parsed.installedAt === 'string' ? parsed.installedAt : new Date().toISOString(),
        installedBy: typeof parsed.installedBy === 'string' ? parsed.installedBy : 'admin',
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
      };
    } catch {
      return null;
    }
  }

  private writeConfig(cfg: PersistedTlsConfig): void {
    const { configPath } = this.getFilePaths();
    atomicWriteFile(configPath, `${JSON.stringify(cfg, null, 2)}\n`, 0o600);
  }

  getActiveCredentials(): ActiveTlsCredentials | null {
    const cfg = this.readConfig();
    if (!cfg || !cfg.enabled) return null;

    const { certPath, keyPath, caPath } = this.getFilePaths();
    if (!fs.existsSync(certPath) || !fs.existsSync(keyPath)) return null;

    try {
      const cert = fs.readFileSync(certPath, 'utf-8');
      const key = fs.readFileSync(keyPath, 'utf-8');
      const ca = fs.existsSync(caPath) ? fs.readFileSync(caPath, 'utf-8') : undefined;
      const info = inspectCertificateInfo(cert, key, {
        source: cfg.source,
        hasCaChain: Boolean(ca && ca.trim()),
        installedAt: cfg.installedAt,
        installedBy: cfg.installedBy,
      });

      // Validate TLS context before binding
      tls.createSecureContext({ key, cert, ...(ca ? { ca } : {}) });
      return {
        key,
        cert,
        ca,
        httpsPort: cfg.httpsPort,
        info,
      };
    } catch {
      return null;
    }
  }

  getStatus(): TlsStatusResponse {
    const { dir } = this.getFilePaths();
    const cfg = this.readConfig();
    const creds = this.getActiveCredentials();
    const suggested = detectSuggestedSans();
    const httpsEnabled = Boolean(cfg?.enabled && creds);
    const httpsPort = cfg?.httpsPort ?? resolveDefaultHttpsPort(this.activeHttpPort);

    return {
      httpsEnabled,
      httpDisabled: httpsEnabled,
      liveProtocol: this.liveProtocol,
      httpsPort,
      httpPort: this.activeHttpPort,
      liveSwitchSupported: this.liveSwitchSupported,
      previewNotice:
        !this.liveSwitchSupported && httpsEnabled
          ? `Certificado salvo e validado com sucesso. Neste ambiente de preview a porta ${this.activeHttpPort} permanece ativa para visualização; no servidor Debian 13 (produção), o HTTP comum é desativado automaticamente e apenas HTTPS (porta ${httpsPort}) permanece ativo.`
          : null,
      tlsDir: dir,
      suggestedCommonName: suggested.commonName,
      suggestedSans: suggested.sans,
      certificate: creds?.info ?? null,
      updatedAt: cfg?.updatedAt ?? null,
    };
  }

  getPublicCertificatePem(): { filename: string; pem: string } | null {
    const { certPath } = this.getFilePaths();
    const cfg = this.readConfig();
    if (!cfg?.enabled || !fs.existsSync(certPath)) return null;
    const pem = fs.readFileSync(certPath, 'utf-8');
    return {
      filename: 'gerenciador-lxc-tls.crt',
      pem,
    };
  }

  installCustomCertificate(
    payload: InstallCustomTlsPayload,
    actorUsername: string
  ): TlsStatusResponse {
    const defaultHttpsPort = resolveDefaultHttpsPort(this.activeHttpPort);
    const httpsPort = validatePort(payload?.httpsPort, defaultHttpsPort);
    const validated = validatePemBundle(payload?.certPem, payload?.keyPem, payload?.caPem);

    const { certPath, keyPath, caPath } = this.getFilePaths();
    atomicWriteFile(certPath, validated.fullChainPem, 0o644);
    atomicWriteFile(keyPath, validated.keyPem, 0o600);
    if (validated.caPem) {
      atomicWriteFile(caPath, validated.caPem, 0o644);
    } else {
      fs.rmSync(caPath, { force: true });
    }

    const now = new Date().toISOString();
    this.writeConfig({
      schemaVersion: 1,
      enabled: true,
      source: 'custom',
      httpsPort,
      hasCaChain: Boolean(validated.caPem),
      installedAt: now,
      installedBy: actorUsername,
      updatedAt: now,
    });

    syncAvahiServiceProtocol(true, httpsPort);

    const status = this.getStatus();
    systemLogService.record({
      level: 'info',
      category: 'security',
      source: 'tlsService.installCustom',
      message: `Certificado TLS personalizado instalado por "${actorUsername}" (CN: ${status.certificate?.commonName ?? '?'}, porta HTTPS ${httpsPort}). HTTP comum marcado como desativado.`,
      details: {
        actor: actorUsername,
        source: 'custom',
        httpsPort,
        commonName: status.certificate?.commonName ?? null,
        validTo: status.certificate?.validTo ?? null,
        fingerprint256: status.certificate?.fingerprint256 ?? null,
      },
    });
    return status;
  }

  async generateSelfSignedCertificate(
    payload: GenerateSelfSignedTlsPayload,
    actorUsername: string
  ): Promise<TlsStatusResponse> {
    const defaultHttpsPort = resolveDefaultHttpsPort(this.activeHttpPort);
    const httpsPort = validatePort(payload?.httpsPort, defaultHttpsPort);

    const rawCn = typeof payload?.commonName === 'string' ? payload.commonName.trim().toLowerCase() : '';
    const commonName = rawCn || detectSuggestedSans().commonName;
    if (net.isIP(commonName) === 0 && !HOSTNAME_REGEX.test(commonName)) {
      throw new TlsValidationError(
        'Nome comum (CN) inválido. Informe um domínio (ex.: gerenciador-lxc.local) ou IPv4 válido.'
      );
    }

    const rawOrg =
      typeof payload?.organization === 'string' && payload.organization.trim()
        ? payload.organization.trim()
        : 'Gerenciador de LXC';
    if (!SAFE_ORG_REGEX.test(rawOrg)) {
      throw new TlsValidationError(
        'Nome da organização contém caracteres inválidos (use apenas letras, números e pontuação simples, até 64 caracteres).'
      );
    }

    const rawDays = payload?.validityDays ?? 825;
    const validityDays = Number(rawDays);
    if (!Number.isInteger(validityDays) || validityDays < 30 || validityDays > 3650) {
      throw new TlsValidationError('Validade deve ser entre 30 e 3650 dias.');
    }

    const keyAlgorithm: TlsKeyAlgorithm = ALLOWED_KEY_ALGORITHMS.has(
      payload?.keyAlgorithm as TlsKeyAlgorithm
    )
      ? (payload.keyAlgorithm as TlsKeyAlgorithm)
      : 'ecdsa-p256';

    const defaultSans = detectSuggestedSans().sans;
    const sansInput =
      Array.isArray(payload?.sans) && payload.sans.length > 0 ? payload.sans : defaultSans;
    const sans = sanitizeSanList(commonName, sansInput);

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lxc-tls-gen-'));
    try {
      fs.chmodSync(tempDir, 0o700);
      const opensslConfPath = path.join(tempDir, 'openssl.cnf');
      const keyOutPath = path.join(tempDir, 'server.key');
      const certOutPath = path.join(tempDir, 'server.crt');

      const altNamesLines: string[] = [];
      let dnsIdx = 1;
      let ipIdx = 1;
      for (const entry of sans) {
        if (net.isIP(entry) !== 0) {
          altNamesLines.push(`IP.${ipIdx} = ${entry}`);
          ipIdx += 1;
        } else {
          altNamesLines.push(`DNS.${dnsIdx} = ${entry}`);
          dnsIdx += 1;
        }
      }

      const confContent = [
        '[req]',
        'default_md = sha256',
        'prompt = no',
        'distinguished_name = dn',
        'x509_extensions = v3_ext',
        '',
        '[dn]',
        `CN = ${commonName}`,
        `O = ${rawOrg}`,
        '',
        '[v3_ext]',
        'basicConstraints = critical, CA:FALSE',
        'keyUsage = critical, digitalSignature, keyEncipherment',
        'extendedKeyUsage = serverAuth',
        'subjectKeyIdentifier = hash',
        'authorityKeyIdentifier = keyid,issuer',
        'subjectAltName = @alt_names',
        '',
        '[alt_names]',
        ...altNamesLines,
        '',
      ].join('\n');

      fs.writeFileSync(opensslConfPath, confContent, { encoding: 'utf-8', mode: 0o600 });

      const opensslArgs = ['req', '-x509', '-nodes', '-days', String(validityDays)];
      if (keyAlgorithm === 'ecdsa-p256') {
        opensslArgs.push('-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1');
      } else if (keyAlgorithm === 'rsa-4096') {
        opensslArgs.push('-newkey', 'rsa:4096');
      } else {
        opensslArgs.push('-newkey', 'rsa:2048');
      }
      opensslArgs.push(
        '-keyout',
        keyOutPath,
        '-out',
        certOutPath,
        '-config',
        opensslConfPath,
        '-extensions',
        'v3_ext'
      );

      try {
        await execFileAsync('openssl', opensslArgs, {
          timeout: 20000,
          shell: false,
        });
      } catch (err) {
        const e = err as { stderr?: string; message?: string };
        throw new TlsValidationError(
          `Falha ao gerar certificado autoassinado via OpenSSL: ${e.stderr?.trim() || e.message || String(err)}`,
          500
        );
      }

      const certPem = fs.readFileSync(certOutPath, 'utf-8');
      const keyPem = fs.readFileSync(keyOutPath, 'utf-8');
      const validated = validatePemBundle(certPem, keyPem);

      const { certPath, keyPath, caPath } = this.getFilePaths();
      atomicWriteFile(certPath, validated.fullChainPem, 0o644);
      atomicWriteFile(keyPath, validated.keyPem, 0o600);
      fs.rmSync(caPath, { force: true });

      const now = new Date().toISOString();
      this.writeConfig({
        schemaVersion: 1,
        enabled: true,
        source: 'self-signed',
        httpsPort,
        hasCaChain: false,
        installedAt: now,
        installedBy: actorUsername,
        updatedAt: now,
      });

      syncAvahiServiceProtocol(true, httpsPort);

      const status = this.getStatus();
      systemLogService.record({
        level: 'info',
        category: 'security',
        source: 'tlsService.generateSelfSigned',
        message: `Certificado autoassinado (${keyAlgorithm}, ${validityDays} dias) gerado e ativado por "${actorUsername}" (CN: ${commonName}, porta HTTPS ${httpsPort}). HTTP comum marcado como desativado.`,
        details: {
          actor: actorUsername,
          source: 'self-signed',
          commonName,
          sans,
          keyAlgorithm,
          validityDays,
          httpsPort,
          fingerprint256: status.certificate?.fingerprint256 ?? null,
        },
      });
      return status;
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }

  disableTls(actorUsername: string): TlsStatusResponse {
    const { certPath, keyPath, caPath } = this.getFilePaths();
    const prev = this.readConfig();
    const now = new Date().toISOString();

    fs.rmSync(keyPath, { force: true });
    fs.rmSync(certPath, { force: true });
    fs.rmSync(caPath, { force: true });

    this.writeConfig({
      schemaVersion: 1,
      enabled: false,
      source: prev?.source ?? 'custom',
      httpsPort: prev?.httpsPort ?? resolveDefaultHttpsPort(this.activeHttpPort),
      hasCaChain: false,
      installedAt: prev?.installedAt ?? now,
      installedBy: prev?.installedBy ?? actorUsername,
      updatedAt: now,
    });

    syncAvahiServiceProtocol(false, this.activeHttpPort);

    systemLogService.record({
      level: 'warn',
      category: 'security',
      source: 'tlsService.disable',
      message: `Certificado TLS removido por "${actorUsername}". HTTP comum reabilitado na porta ${this.activeHttpPort}.`,
      details: {
        actor: actorUsername,
        httpPort: this.activeHttpPort,
      },
    });

    return this.getStatus();
  }
}

export const tlsService = new TlsCertificateService();
