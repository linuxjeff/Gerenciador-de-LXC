import { ZipArchive } from 'archiver';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import yauzl from 'yauzl';
import type {
  AuthUser,
  BackupDownloadTicketPayload,
  BackupDownloadTicketResponse,
  BackupEncryptionMode,
  BackupHistoryAction,
  BackupHistoryEntry,
  BackupInventory,
  BackupInventoryCategory,
  BackupOverviewResponse,
  BackupRemoteConfigPublic,
  BackupRemoteType,
  BackupRestoreExecutePayload,
  BackupRestoreResult,
  BackupRestoreUploadCompleteResponse,
  BackupRestoreUploadInitResponse,
  BackupScheduleConfigPublic,
  BackupScheduleFrequency,
  BackupTriggerSource,
  LocalBackupCopy,
  UpdateBackupRemoteConfigPayload,
  UpdateBackupSchedulePayload,
} from '../types/lxc.ts';
import {
  BACKUP_STREAM_CHUNK_SIZE,
  BackupCryptoError,
  BackupWrongPasswordError,
  createBackupEncryptStream,
  decryptBackupFileStreaming,
  decryptPortableSecretBundle,
  decryptSecretAtRest,
  encryptPortableSecretBundle,
  encryptSecretAtRest,
  inspectBackupFileEncrypted,
} from './backupCrypto.ts';
import {
  BackupRemoteError,
  assertSafeExternalUrl,
  normalizeCloudFolderPath,
  parseAndValidateGoogleServiceAccountJson,
  resolveMegaS4Endpoint,
  testRemoteDestination,
  uploadBackupToRemote,
  validateGoogleDriveId,
  validateMegaS4Bucket,
  validateMegaS4Region,
  validateOneDriveDriveId,
  validateOneDriveTenantId,
  validateRemoteFolderPath,
  type ResolvedRemoteConfig,
} from './backupRemote.ts';
import { sessionStore } from './sessionStore.ts';
import { systemLogService } from './systemLogService.ts';

export const RESTORE_CHUNK_SIZE_BYTES = 16 * 1024 * 1024; // 16 MB chunks
const DOWNLOAD_TICKET_TTL_MS = 60_000; // 60 seconds
const RESTORE_UPLOAD_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours
const MAX_HISTORY_ENTRIES = 100;
const SCHEDULER_POLL_MS = 30_000;
const BACKUP_FILE_PREFIX = 'gerenciador-lxc-backup-';

export class BackupValidationError extends Error {
  statusCode: number;
  code?: string;

  constructor(message: string, statusCode = 400, code?: string) {
    super(message);
    this.name = 'BackupValidationError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

interface StoredRemoteConfig {
  type: BackupRemoteType;
  retentionCount: number;
  gdrive: {
    authMode: 'oauth' | 'service-account';
    clientId: string;
    clientSecretEnc: string;
    refreshTokenEnc: string;
    serviceAccountJsonEnc: string;
    serviceAccountEmail: string;
    folderId: string;
    sharedDriveId: string;
  };
  onedrive: {
    tenantId: string;
    clientId: string;
    clientSecretEnc: string;
    refreshTokenEnc: string;
    folderPath: string;
    driveId: string;
  };
  dropbox: {
    appKey: string;
    appSecretEnc: string;
    refreshTokenEnc: string;
    accessTokenEnc: string;
    folderPath: string;
  };
  mega: {
    mode: 's4' | 'webdav';
    s4Region: string;
    s4Endpoint: string;
    s4Bucket: string;
    s4Prefix: string;
    s4AccessKeyId: string;
    s4SecretAccessKeyEnc: string;
    webdavUrl: string;
    webdavUsername: string;
    webdavPasswordEnc: string;
  };
  s3: {
    endpoint: string;
    region: string;
    bucket: string;
    prefix: string;
    accessKeyId: string;
    secretAccessKeyEnc: string;
    forcePathStyle: boolean;
  };
  webdav: {
    url: string;
    username: string;
    passwordEnc: string;
  };
  folder: {
    path: string;
  };
  http: {
    url: string;
    method: 'PUT' | 'POST';
    bearerTokenEnc: string;
  };
  updatedAt: string | null;
}

interface StoredScheduleConfig {
  enabled: boolean;
  frequency: BackupScheduleFrequency;
  timeOfDay: string;
  weekdays: number[];
  intervalHours: number;
  keepLocalCount: number;
  encryptByDefault: boolean;
  defaultPasswordEnc: string;
  uploadToRemote: boolean;
  lastRunAt: string | null;
  nextRunAt: string | null;
  updatedAt: string | null;
}

interface StoredLocalBackupMeta {
  id: string;
  filename: string;
  trigger: BackupTriggerSource;
  encrypted: boolean;
  createdAt: string;
  sha256: string | null;
}

interface PortableBackupSecretsV1 {
  gdrive: {
    clientSecret: string;
    refreshToken: string;
    serviceAccountJson: string;
  };
  onedrive: {
    clientSecret: string;
    refreshToken: string;
  };
  dropbox: {
    appSecret: string;
    refreshToken: string;
    accessToken: string;
  };
  mega: {
    s4SecretAccessKey: string;
    webdavPassword: string;
  };
  s3: {
    secretAccessKey: string;
  };
  webdav: {
    password: string;
  };
  http: {
    bearerToken: string;
  };
  schedule: {
    defaultPassword: string;
  };
}

interface StoredBackupConfigFile {
  schemaVersion: 1;
  remote: StoredRemoteConfig;
  schedule: StoredScheduleConfig;
  localMeta: Record<string, StoredLocalBackupMeta>;
  history: BackupHistoryEntry[];
  portableSecretsEnc?: string;
}

interface BackupManifestEntry {
  archivePath: string;
  kind: 'db' | 'tls' | 'attachment';
  targetId: string;
  relativePath?: string;
  sha256: string;
  sizeBytes: number;
}

interface BackupManifestV2 {
  formatVersion: 2;
  app: 'gerenciador-de-lxc';
  createdAt: string;
  encrypted: boolean;
  secretsScrubbed: boolean;
  summary: {
    filesCount: number;
    recordsCount: number;
    totalSizeBytes: number;
  };
  files: BackupManifestEntry[];
}

interface DownloadTicketEntry {
  ticket: string;
  mode: 'live' | 'local';
  localFilename?: string;
  filename: string;
  encrypted: boolean;
  password: string | null;
  expiresAt: number;
}

interface RestoreUploadSession {
  uploadId: string;
  filename: string;
  totalBytes: number;
  tempPath: string;
  receivedBytes: number;
  completed: boolean;
  encrypted: boolean;
  createdAt: number;
  updatedAt: number;
}

const downloadTickets = new Map<string, DownloadTicketEntry>();
const restoreUploads = new Map<string, RestoreUploadSession>();
let schedulerTimer: ReturnType<typeof setInterval> | null = null;
let scheduledRunInProgress = false;

// ---------------------------------------------------------------------------
// Data Path Resolution (matches all existing Gerenciador de LXC services)
// ---------------------------------------------------------------------------

function useProductionEtcDir(): boolean {
  return fs.existsSync('/etc/gerenciador-lxc');
}

function resolveBackupConfigFilePath(): string {
  const custom = process.env.LXC_BACKUP_CONFIG_FILE?.trim();
  if (custom) return path.resolve(custom);
  if (useProductionEtcDir()) return '/etc/gerenciador-lxc/backup-config.json';
  return path.resolve(process.cwd(), '.lxc-backup-config.json');
}

function resolveLocalBackupDir(): string {
  const custom = process.env.LXC_BACKUP_DIR?.trim();
  if (custom) return path.resolve(custom);
  if (useProductionEtcDir()) return '/var/backups/gerenciador-lxc';
  return path.resolve(process.cwd(), '.lxc-backups');
}

interface ManagedDataFileSpec {
  id: string;
  archiveName: string;
  categoryId: string;
  categoryLabel: string;
  resolvePath: () => string;
  countRecords: (parsed: unknown) => number;
}

function getManagedDataFileSpecs(): ManagedDataFileSpec[] {
  const etc = useProductionEtcDir();
  return [
    {
      id: 'auth',
      archiveName: 'auth.json',
      categoryId: 'auth',
      categoryLabel: 'Usuários, 2FA e políticas de sessão',
      resolvePath: () =>
        process.env.LXC_AUTH_FILE?.trim()
          ? path.resolve(process.env.LXC_AUTH_FILE.trim())
          : etc
            ? '/etc/gerenciador-lxc/auth.json'
            : path.resolve(process.cwd(), '.lxc-auth.json'),
      countRecords: (p) => (Array.isArray((p as { users?: unknown[] })?.users) ? (p as { users: unknown[] }).users.length : 0),
    },
    {
      id: 'firewall',
      archiveName: 'firewall.json',
      categoryId: 'firewall',
      categoryLabel: 'Regras de Firewall e políticas',
      resolvePath: () =>
        process.env.LXC_FIREWALL_FILE?.trim()
          ? path.resolve(process.env.LXC_FIREWALL_FILE.trim())
          : etc
            ? '/etc/gerenciador-lxc/firewall.json'
            : path.resolve(process.cwd(), '.lxc-firewall.json'),
      countRecords: (p) => {
        const rec = p as { rules?: unknown[]; containerPolicies?: Record<string, unknown> };
        const rules = Array.isArray(rec?.rules) ? rec.rules.length : 0;
        const policies = rec?.containerPolicies ? Object.keys(rec.containerPolicies).length : 0;
        return rules + policies;
      },
    },
    {
      id: 'docker',
      archiveName: 'docker.json',
      categoryId: 'docker',
      categoryLabel: 'Metadados e configurações Docker',
      resolvePath: () =>
        process.env.LXC_DOCKER_STATE_FILE?.trim()
          ? path.resolve(process.env.LXC_DOCKER_STATE_FILE.trim())
          : etc
            ? '/etc/gerenciador-lxc/docker.json'
            : path.resolve(process.cwd(), '.lxc-docker-state.json'),
      countRecords: (p) => {
        const rec = p as {
          containerMeta?: Record<string, unknown>;
          sandboxContainers?: unknown[];
          sandboxNetworks?: unknown[];
        };
        return (
          (rec?.containerMeta ? Object.keys(rec.containerMeta).length : 0) +
          (Array.isArray(rec?.sandboxContainers) ? rec.sandboxContainers.length : 0) +
          (Array.isArray(rec?.sandboxNetworks) ? rec.sandboxNetworks.length : 0)
        );
      },
    },
    {
      id: 'ip-pool',
      archiveName: 'ip-pool.json',
      categoryId: 'network',
      categoryLabel: 'Pools de IP e configuração de rede',
      resolvePath: () =>
        process.env.LXC_IP_POOL_FILE?.trim()
          ? path.resolve(process.env.LXC_IP_POOL_FILE.trim())
          : etc
            ? '/etc/gerenciador-lxc/ip-pool.json'
            : path.resolve(process.cwd(), '.lxc-ip-pool.json'),
      countRecords: (p) => (Array.isArray((p as { pools?: unknown[] })?.pools) ? (p as { pools: unknown[] }).pools.length : 0),
    },
    {
      id: 'network-setup',
      archiveName: 'network-setup.json',
      categoryId: 'network',
      categoryLabel: 'Pools de IP e configuração de rede',
      resolvePath: () =>
        process.env.LXC_NETWORK_SETUP_FILE?.trim()
          ? path.resolve(process.env.LXC_NETWORK_SETUP_FILE.trim())
          : etc
            ? '/etc/gerenciador-lxc/network-setup.json'
            : path.resolve(process.cwd(), '.lxc-network-setup.json'),
      countRecords: () => 1,
    },
    {
      id: 'lxc-daemon',
      archiveName: 'lxc-daemon.json',
      categoryId: 'lxc',
      categoryLabel: 'Configurações e estado LXC',
      resolvePath: () =>
        process.env.LXC_DAEMON_CONFIG_FILE?.trim()
          ? path.resolve(process.env.LXC_DAEMON_CONFIG_FILE.trim())
          : etc
            ? '/etc/gerenciador-lxc/lxc-daemon.json'
            : path.resolve(process.cwd(), '.lxc-daemon.json'),
      countRecords: () => 1,
    },
    {
      id: 'lxc-catalog-cache',
      archiveName: 'lxc-catalog-cache.json',
      categoryId: 'lxc',
      categoryLabel: 'Configurações e estado LXC',
      resolvePath: () =>
        process.env.LXC_CATALOG_CACHE_FILE?.trim()
          ? path.resolve(process.env.LXC_CATALOG_CACHE_FILE.trim())
          : etc
            ? '/etc/gerenciador-lxc/lxc-catalog-cache.json'
            : path.resolve(process.cwd(), '.lxc-catalog-cache.json'),
      countRecords: (p) => (Array.isArray((p as { images?: unknown[] })?.images) ? (p as { images: unknown[] }).images.length : 0),
    },
    {
      id: 'lxc-local-state',
      archiveName: 'lxc-local-state.json',
      categoryId: 'lxc',
      categoryLabel: 'Configurações e estado LXC',
      resolvePath: () => path.resolve(process.cwd(), '.lxc-local-state.json'),
      countRecords: (p) => (Array.isArray(p) ? p.length : 0),
    },
    {
      id: 'ufw-sandbox',
      archiveName: 'ufw-sandbox.json',
      categoryId: 'firewall',
      categoryLabel: 'Regras de Firewall e políticas',
      resolvePath: () => path.resolve(process.cwd(), '.lxc-ufw-sandbox.json'),
      countRecords: (p) => (Array.isArray((p as { rules?: unknown[] })?.rules) ? (p as { rules: unknown[] }).rules.length : 0),
    },
    {
      id: 'backup-config',
      archiveName: 'backup-config.json',
      categoryId: 'backup',
      categoryLabel: 'Políticas de Backup e Agendamento',
      resolvePath: () => resolveBackupConfigFilePath(),
      countRecords: (p) => (Array.isArray((p as { history?: unknown[] })?.history) ? (p as { history: unknown[] }).history.length : 1),
    },
  ];
}

function resolveTlsDir(): string {
  const fromEnv = process.env.LXC_TLS_DIR?.trim();
  if (fromEnv) return path.resolve(fromEnv);
  if (typeof process.getuid === 'function' && process.getuid() === 0 && useProductionEtcDir()) {
    return '/etc/gerenciador-lxc/tls';
  }
  return path.resolve(process.cwd(), '.lxc-tls');
}

function resolveAttachmentsRootDir(): string {
  return path.resolve(process.cwd(), '.lxc-sandbox-files');
}

// ---------------------------------------------------------------------------
// Persistent Config Load/Save
// ---------------------------------------------------------------------------

function createDefaultConfig(): StoredBackupConfigFile {
  return {
    schemaVersion: 1,
    remote: {
      type: 'none',
      retentionCount: 7,
      gdrive: {
        authMode: 'oauth',
        clientId: '',
        clientSecretEnc: '',
        refreshTokenEnc: '',
        serviceAccountJsonEnc: '',
        serviceAccountEmail: '',
        folderId: '',
        sharedDriveId: '',
      },
      onedrive: {
        tenantId: 'common',
        clientId: '',
        clientSecretEnc: '',
        refreshTokenEnc: '',
        folderPath: '/Backups',
        driveId: '',
      },
      dropbox: {
        appKey: '',
        appSecretEnc: '',
        refreshTokenEnc: '',
        accessTokenEnc: '',
        folderPath: '/Backups',
      },
      mega: {
        mode: 's4',
        s4Region: 'eu-central-1',
        s4Endpoint: '',
        s4Bucket: '',
        s4Prefix: 'gerenciador-lxc',
        s4AccessKeyId: '',
        s4SecretAccessKeyEnc: '',
        webdavUrl: '',
        webdavUsername: '',
        webdavPasswordEnc: '',
      },
      s3: {
        endpoint: '',
        region: 'us-east-1',
        bucket: '',
        prefix: 'gerenciador-lxc',
        accessKeyId: '',
        secretAccessKeyEnc: '',
        forcePathStyle: true,
      },
      webdav: {
        url: '',
        username: '',
        passwordEnc: '',
      },
      folder: {
        path: '',
      },
      http: {
        url: '',
        method: 'PUT',
        bearerTokenEnc: '',
      },
      updatedAt: null,
    },
    schedule: {
      enabled: false,
      frequency: 'daily',
      timeOfDay: '03:00',
      weekdays: [0, 3], // Sunday & Wednesday
      intervalHours: 12,
      keepLocalCount: 7,
      encryptByDefault: true,
      defaultPasswordEnc: '',
      uploadToRemote: false,
      lastRunAt: null,
      nextRunAt: null,
      updatedAt: null,
    },
    localMeta: {},
    history: [],
  };
}

function mergeConfigWithDefaults(parsed: Partial<StoredBackupConfigFile>): StoredBackupConfigFile {
  const defaults = createDefaultConfig();
  return {
    schemaVersion: 1,
    remote: {
      ...defaults.remote,
      ...(parsed.remote ?? {}),
      gdrive: { ...defaults.remote.gdrive, ...(parsed.remote?.gdrive ?? {}) },
      onedrive: { ...defaults.remote.onedrive, ...(parsed.remote?.onedrive ?? {}) },
      dropbox: { ...defaults.remote.dropbox, ...(parsed.remote?.dropbox ?? {}) },
      mega: { ...defaults.remote.mega, ...(parsed.remote?.mega ?? {}) },
      s3: { ...defaults.remote.s3, ...(parsed.remote?.s3 ?? {}) },
      webdav: { ...defaults.remote.webdav, ...(parsed.remote?.webdav ?? {}) },
      folder: { ...defaults.remote.folder, ...(parsed.remote?.folder ?? {}) },
      http: { ...defaults.remote.http, ...(parsed.remote?.http ?? {}) },
    },
    schedule: {
      ...defaults.schedule,
      ...(parsed.schedule ?? {}),
      weekdays: Array.isArray(parsed.schedule?.weekdays)
        ? parsed.schedule.weekdays.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
        : defaults.schedule.weekdays,
    },
    localMeta: parsed.localMeta && typeof parsed.localMeta === 'object' ? parsed.localMeta : {},
    history: Array.isArray(parsed.history) ? parsed.history.slice(0, MAX_HISTORY_ENTRIES) : [],
  };
}

function readConfigFile(): StoredBackupConfigFile {
  const filePath = resolveBackupConfigFilePath();
  const defaults = createDefaultConfig();
  if (!fs.existsSync(filePath)) return defaults;
  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    const parsed = JSON.parse(raw) as Partial<StoredBackupConfigFile>;
    return mergeConfigWithDefaults(parsed);
  } catch {
    return defaults;
  }
}

function writeConfigFileAtomic(config: StoredBackupConfigFile): void {
  const filePath = resolveBackupConfigFilePath();
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  // Never persist transient portableSecretsEnc on host disk
  const toPersist: StoredBackupConfigFile = { ...config };
  delete toPersist.portableSecretsEnc;
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(toPersist, null, 2) + '\n', {
    encoding: 'utf-8',
    mode: 0o600,
  });
  fs.renameSync(tmpPath, filePath);
}

function scrubSecretsFromBackupConfig(config: StoredBackupConfigFile): StoredBackupConfigFile {
  const scrubbed: StoredBackupConfigFile = {
    ...config,
    remote: {
      ...config.remote,
      gdrive: {
        ...config.remote.gdrive,
        clientSecretEnc: '',
        refreshTokenEnc: '',
        serviceAccountJsonEnc: '',
      },
      onedrive: {
        ...config.remote.onedrive,
        clientSecretEnc: '',
        refreshTokenEnc: '',
      },
      dropbox: {
        ...config.remote.dropbox,
        appSecretEnc: '',
        refreshTokenEnc: '',
        accessTokenEnc: '',
      },
      mega: {
        ...config.remote.mega,
        s4SecretAccessKeyEnc: '',
        webdavPasswordEnc: '',
      },
      s3: { ...config.remote.s3, secretAccessKeyEnc: '' },
      webdav: { ...config.remote.webdav, passwordEnc: '' },
      http: { ...config.remote.http, bearerTokenEnc: '' },
    },
    schedule: {
      ...config.schedule,
      defaultPasswordEnc: '',
    },
  };
  delete scrubbed.portableSecretsEnc;
  return scrubbed;
}

function buildPortableEncryptedBackupConfig(
  config: StoredBackupConfigFile,
  backupPassword: string
): StoredBackupConfigFile {
  const portableSecrets: PortableBackupSecretsV1 = {
    gdrive: {
      clientSecret: decryptSecretAtRest(config.remote.gdrive.clientSecretEnc),
      refreshToken: decryptSecretAtRest(config.remote.gdrive.refreshTokenEnc),
      serviceAccountJson: decryptSecretAtRest(config.remote.gdrive.serviceAccountJsonEnc),
    },
    onedrive: {
      clientSecret: decryptSecretAtRest(config.remote.onedrive.clientSecretEnc),
      refreshToken: decryptSecretAtRest(config.remote.onedrive.refreshTokenEnc),
    },
    dropbox: {
      appSecret: decryptSecretAtRest(config.remote.dropbox.appSecretEnc),
      refreshToken: decryptSecretAtRest(config.remote.dropbox.refreshTokenEnc),
      accessToken: decryptSecretAtRest(config.remote.dropbox.accessTokenEnc),
    },
    mega: {
      s4SecretAccessKey: decryptSecretAtRest(config.remote.mega.s4SecretAccessKeyEnc),
      webdavPassword: decryptSecretAtRest(config.remote.mega.webdavPasswordEnc),
    },
    s3: {
      secretAccessKey: decryptSecretAtRest(config.remote.s3.secretAccessKeyEnc),
    },
    webdav: {
      password: decryptSecretAtRest(config.remote.webdav.passwordEnc),
    },
    http: {
      bearerToken: decryptSecretAtRest(config.remote.http.bearerTokenEnc),
    },
    schedule: {
      defaultPassword: decryptSecretAtRest(config.schedule.defaultPasswordEnc),
    },
  };

  // Strip host-bound ciphertext and embed password-authenticated portable envelope
  const base = scrubSecretsFromBackupConfig(config);
  base.portableSecretsEnc = encryptPortableSecretBundle(portableSecrets, backupPassword);
  return base;
}

function toPublicRemoteConfig(remote: StoredRemoteConfig): BackupRemoteConfigPublic {
  return {
    type: remote.type,
    retentionCount: remote.retentionCount,
    gdrive: {
      authMode: remote.gdrive.authMode === 'service-account' ? 'service-account' : 'oauth',
      clientId: remote.gdrive.clientId,
      hasClientSecret: Boolean(remote.gdrive.clientSecretEnc),
      hasRefreshToken: Boolean(remote.gdrive.refreshTokenEnc),
      hasServiceAccountJson: Boolean(remote.gdrive.serviceAccountJsonEnc),
      serviceAccountEmail: remote.gdrive.serviceAccountEmail,
      folderId: remote.gdrive.folderId,
      sharedDriveId: remote.gdrive.sharedDriveId,
    },
    onedrive: {
      tenantId: remote.onedrive.tenantId || 'common',
      clientId: remote.onedrive.clientId,
      hasClientSecret: Boolean(remote.onedrive.clientSecretEnc),
      hasRefreshToken: Boolean(remote.onedrive.refreshTokenEnc),
      folderPath: remote.onedrive.folderPath || '/Backups',
      driveId: remote.onedrive.driveId,
    },
    dropbox: {
      appKey: remote.dropbox.appKey,
      hasAppSecret: Boolean(remote.dropbox.appSecretEnc),
      hasRefreshToken: Boolean(remote.dropbox.refreshTokenEnc),
      hasAccessToken: Boolean(remote.dropbox.accessTokenEnc),
      folderPath: remote.dropbox.folderPath || '/Backups',
    },
    mega: {
      mode: remote.mega.mode === 'webdav' ? 'webdav' : 's4',
      s4Region: remote.mega.s4Region || 'eu-central-1',
      s4Endpoint: remote.mega.s4Endpoint,
      s4Bucket: remote.mega.s4Bucket,
      s4Prefix: remote.mega.s4Prefix,
      s4AccessKeyId: remote.mega.s4AccessKeyId,
      hasS4SecretAccessKey: Boolean(remote.mega.s4SecretAccessKeyEnc),
      webdavUrl: remote.mega.webdavUrl,
      webdavUsername: remote.mega.webdavUsername,
      hasWebdavPassword: Boolean(remote.mega.webdavPasswordEnc),
    },
    s3: {
      endpoint: remote.s3.endpoint,
      region: remote.s3.region,
      bucket: remote.s3.bucket,
      prefix: remote.s3.prefix,
      accessKeyId: remote.s3.accessKeyId,
      hasSecretAccessKey: Boolean(remote.s3.secretAccessKeyEnc),
      forcePathStyle: remote.s3.forcePathStyle,
    },
    webdav: {
      url: remote.webdav.url,
      username: remote.webdav.username,
      hasPassword: Boolean(remote.webdav.passwordEnc),
    },
    folder: {
      path: remote.folder.path,
    },
    http: {
      url: remote.http.url,
      method: remote.http.method,
      hasBearerToken: Boolean(remote.http.bearerTokenEnc),
    },
    updatedAt: remote.updatedAt,
  };
}

function toPublicScheduleConfig(schedule: StoredScheduleConfig): BackupScheduleConfigPublic {
  return {
    enabled: schedule.enabled,
    frequency: schedule.frequency,
    timeOfDay: schedule.timeOfDay,
    weekdays: [...schedule.weekdays].sort((a, b) => a - b),
    intervalHours: schedule.intervalHours,
    keepLocalCount: schedule.keepLocalCount,
    encryptByDefault: schedule.encryptByDefault,
    hasDefaultPassword: Boolean(schedule.defaultPasswordEnc),
    uploadToRemote: schedule.uploadToRemote,
    localBackupDir: resolveLocalBackupDir(),
    lastRunAt: schedule.lastRunAt,
    nextRunAt: schedule.enabled ? schedule.nextRunAt : null,
    updatedAt: schedule.updatedAt,
  };
}

function resolveRemoteSecrets(remote: StoredRemoteConfig): ResolvedRemoteConfig {
  return {
    type: remote.type,
    retentionCount: remote.retentionCount,
    gdrive: {
      authMode: remote.gdrive.authMode === 'service-account' ? 'service-account' : 'oauth',
      clientId: remote.gdrive.clientId,
      clientSecret: decryptSecretAtRest(remote.gdrive.clientSecretEnc),
      refreshToken: decryptSecretAtRest(remote.gdrive.refreshTokenEnc),
      serviceAccountJson: decryptSecretAtRest(remote.gdrive.serviceAccountJsonEnc),
      folderId: remote.gdrive.folderId,
      sharedDriveId: remote.gdrive.sharedDriveId,
    },
    onedrive: {
      tenantId: remote.onedrive.tenantId || 'common',
      clientId: remote.onedrive.clientId,
      clientSecret: decryptSecretAtRest(remote.onedrive.clientSecretEnc),
      refreshToken: decryptSecretAtRest(remote.onedrive.refreshTokenEnc),
      folderPath: remote.onedrive.folderPath || '/Backups',
      driveId: remote.onedrive.driveId,
    },
    dropbox: {
      appKey: remote.dropbox.appKey,
      appSecret: decryptSecretAtRest(remote.dropbox.appSecretEnc),
      refreshToken: decryptSecretAtRest(remote.dropbox.refreshTokenEnc),
      accessToken: decryptSecretAtRest(remote.dropbox.accessTokenEnc),
      folderPath: remote.dropbox.folderPath || '/Backups',
    },
    mega: {
      mode: remote.mega.mode === 'webdav' ? 'webdav' : 's4',
      s4Region: remote.mega.s4Region || 'eu-central-1',
      s4Endpoint: remote.mega.s4Endpoint,
      s4Bucket: remote.mega.s4Bucket,
      s4Prefix: remote.mega.s4Prefix,
      s4AccessKeyId: remote.mega.s4AccessKeyId,
      s4SecretAccessKey: decryptSecretAtRest(remote.mega.s4SecretAccessKeyEnc),
      webdavUrl: remote.mega.webdavUrl,
      webdavUsername: remote.mega.webdavUsername,
      webdavPassword: decryptSecretAtRest(remote.mega.webdavPasswordEnc),
    },
    s3: {
      endpoint: remote.s3.endpoint,
      region: remote.s3.region,
      bucket: remote.s3.bucket,
      prefix: remote.s3.prefix,
      accessKeyId: remote.s3.accessKeyId,
      secretAccessKey: decryptSecretAtRest(remote.s3.secretAccessKeyEnc),
      forcePathStyle: remote.s3.forcePathStyle,
    },
    webdav: {
      url: remote.webdav.url,
      username: remote.webdav.username,
      password: decryptSecretAtRest(remote.webdav.passwordEnc),
    },
    folder: {
      path: remote.folder.path,
    },
    http: {
      url: remote.http.url,
      method: remote.http.method,
      bearerToken: decryptSecretAtRest(remote.http.bearerTokenEnc),
    },
  };
}

function recordHistory(entry: Omit<BackupHistoryEntry, 'id' | 'timestamp'>): BackupHistoryEntry {
  const cfg = readConfigFile();
  const full: BackupHistoryEntry = {
    id: `bkp_${crypto.randomBytes(6).toString('hex')}`,
    timestamp: new Date().toISOString(),
    ...entry,
  };
  cfg.history = [full, ...cfg.history].slice(0, MAX_HISTORY_ENTRIES);
  writeConfigFileAtomic(cfg);
  return full;
}

// ---------------------------------------------------------------------------
// Schedule Next Run Computation
// ---------------------------------------------------------------------------

function parseTimeOfDay(raw: string): { hour: number; minute: number } {
  const match = /^(\d{1,2}):(\d{2})$/.exec(raw.trim());
  if (!match) {
    throw new BackupValidationError('Horário inválido. Use o formato HH:MM (ex.: 03:00).', 400);
  }
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    throw new BackupValidationError('Horário fora do intervalo permitido (00:00 a 23:59).', 400);
  }
  return { hour, minute };
}

function computeNextRunIso(schedule: StoredScheduleConfig, fromDate = new Date()): string | null {
  if (!schedule.enabled) return null;

  if (schedule.frequency === 'interval') {
    const hours = Math.max(1, Math.min(168, Math.round(schedule.intervalHours || 12)));
    return new Date(fromDate.getTime() + hours * 60 * 60 * 1000).toISOString();
  }

  const { hour, minute } = parseTimeOfDay(schedule.timeOfDay || '03:00');
  const candidate = new Date(fromDate.getTime());
  candidate.setSeconds(0, 0);
  candidate.setHours(hour, minute, 0, 0);

  if (schedule.frequency === 'daily') {
    if (candidate.getTime() <= fromDate.getTime()) {
      candidate.setDate(candidate.getDate() + 1);
    }
    return candidate.toISOString();
  }

  // Weekly
  const validDays =
    schedule.weekdays.length > 0 ? Array.from(new Set(schedule.weekdays)).sort((a, b) => a - b) : [0];
  for (let offset = 0; offset <= 7; offset += 1) {
    const probe = new Date(candidate.getTime());
    probe.setDate(candidate.getDate() + offset);
    if (validDays.includes(probe.getDay()) && probe.getTime() > fromDate.getTime()) {
      return probe.toISOString();
    }
  }
  candidate.setDate(candidate.getDate() + 7);
  return candidate.toISOString();
}

// ---------------------------------------------------------------------------
// File Hashing & Recursive Directory Enumeration
// ---------------------------------------------------------------------------

function hashFileStreaming(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const rs = fs.createReadStream(filePath, { highWaterMark: BACKUP_STREAM_CHUNK_SIZE });
    rs.on('data', (chunk) => hash.update(chunk));
    rs.on('error', reject);
    rs.on('end', () => resolve(hash.digest('hex')));
  });
}

function walkFilesRecursive(
  baseDir: string,
  maxDepth = 8
): Array<{ absPath: string; relPosixPath: string; sizeBytes: number }> {
  const results: Array<{ absPath: string; relPosixPath: string; sizeBytes: number }> = [];
  if (!fs.existsSync(baseDir)) return results;

  const visit = (dir: string, relPrefix: string, depth: number) => {
    if (depth > maxDepth) return;
    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of dirents) {
      if (d.isSymbolicLink()) continue; // never follow symlinks into host filesystem
      const fullPath = path.join(dir, d.name);
      const relPath = relPrefix ? `${relPrefix}/${d.name}` : d.name;
      if (d.isDirectory()) {
        visit(fullPath, relPath, depth + 1);
      } else if (d.isFile()) {
        try {
          const stat = fs.statSync(fullPath);
          results.push({ absPath: fullPath, relPosixPath: relPath, sizeBytes: stat.size });
        } catch {
          // ignore vanished temp file
        }
      }
    }
  };

  visit(baseDir, '', 0);
  return results;
}

function listLocalBackupCopies(config?: StoredBackupConfigFile): LocalBackupCopy[] {
  const dir = resolveLocalBackupDir();
  if (!fs.existsSync(dir)) return [];
  const cfg = config ?? readConfigFile();
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return [];
  }

  const copies: LocalBackupCopy[] = [];
  for (const filename of entries) {
    if (
      !filename.startsWith(BACKUP_FILE_PREFIX) ||
      (!filename.endsWith('.zip') && !filename.endsWith('.zip.enc'))
    ) {
      continue;
    }
    const fullPath = path.join(dir, filename);
    try {
      const stat = fs.statSync(fullPath);
      if (!stat.isFile()) continue;
      const meta = cfg.localMeta[filename];
      const encrypted = meta ? meta.encrypted : filename.endsWith('.enc');
      copies.push({
        id: meta?.id || filename,
        filename,
        sizeBytes: stat.size,
        encrypted,
        createdAt: meta?.createdAt || stat.mtime.toISOString(),
        trigger: meta?.trigger || 'local-manual',
        sha256: meta?.sha256 || null,
      });
    } catch {
      // ignore unreadable entry
    }
  }

  return copies.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

function buildInventory(config?: StoredBackupConfigFile): BackupInventory {
  const categoryMap = new Map<string, BackupInventoryCategory>();
  const ensureCat = (id: string, label: string): BackupInventoryCategory => {
    let existing = categoryMap.get(id);
    if (!existing) {
      existing = { id, label, filesCount: 0, recordsCount: 0, sizeBytes: 0 };
      categoryMap.set(id, existing);
    }
    return existing;
  };

  let databaseSizeBytes = 0;
  let attachmentsSizeBytes = 0;
  let totalFiles = 0;
  let totalRecords = 0;

  for (const spec of getManagedDataFileSpecs()) {
    const filePath = spec.resolvePath();
    if (!fs.existsSync(filePath)) continue;
    try {
      const stat = fs.statSync(filePath);
      if (!stat.isFile()) continue;
      let recs = 0;
      try {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
        recs = spec.countRecords(parsed);
      } catch {
        recs = 0;
      }
      const cat = ensureCat(spec.categoryId, spec.categoryLabel);
      cat.filesCount += 1;
      cat.recordsCount += recs;
      cat.sizeBytes += stat.size;
      databaseSizeBytes += stat.size;
      totalFiles += 1;
      totalRecords += recs;
    } catch {
      // ignore
    }
  }

  // TLS certificates
  const tlsFiles = walkFilesRecursive(resolveTlsDir(), 2);
  if (tlsFiles.length > 0) {
    const cat = ensureCat('tls', 'Certificados HTTPS / TLS');
    for (const f of tlsFiles) {
      cat.filesCount += 1;
      cat.recordsCount += 1;
      cat.sizeBytes += f.sizeBytes;
      attachmentsSizeBytes += f.sizeBytes;
      totalFiles += 1;
      totalRecords += 1;
    }
  }

  // Attachments / sandbox files
  const attachmentFiles = walkFilesRecursive(resolveAttachmentsRootDir(), 8);
  if (attachmentFiles.length > 0) {
    const cat = ensureCat('attachments', 'Arquivos e anexos gerenciados');
    for (const f of attachmentFiles) {
      cat.filesCount += 1;
      cat.recordsCount += 1;
      cat.sizeBytes += f.sizeBytes;
      attachmentsSizeBytes += f.sizeBytes;
      totalFiles += 1;
      totalRecords += 1;
    }
  }

  // Production LXC container configs (lightweight /var/lib/lxc/*/config definitions)
  if (fs.existsSync('/var/lib/lxc')) {
    try {
      const lxcDirs = fs.readdirSync('/var/lib/lxc', { withFileTypes: true });
      for (const d of lxcDirs) {
        if (!d.isDirectory()) continue;
        const confPath = path.join('/var/lib/lxc', d.name, 'config');
        if (fs.existsSync(confPath)) {
          const stat = fs.statSync(confPath);
          if (stat.isFile()) {
            const cat = ensureCat('lxc', 'Configurações e estado LXC');
            cat.filesCount += 1;
            cat.recordsCount += 1;
            cat.sizeBytes += stat.size;
            attachmentsSizeBytes += stat.size;
            totalFiles += 1;
            totalRecords += 1;
          }
        }
      }
    } catch {
      // ignore permission errors if non-root
    }
  }

  const localCopies = listLocalBackupCopies(config);
  const localBackupsSizeBytes = localCopies.reduce((sum, item) => sum + item.sizeBytes, 0);

  return {
    filesCount: totalFiles,
    recordsCount: totalRecords,
    databaseSizeBytes,
    attachmentsSizeBytes,
    totalSizeBytes: databaseSizeBytes + attachmentsSizeBytes,
    localBackupsCount: localCopies.length,
    localBackupsSizeBytes,
    categories: Array.from(categoryMap.values()),
  };
}

// ---------------------------------------------------------------------------
// Consistent Snapshot Staging + Streaming ZIP64 Generation
// ---------------------------------------------------------------------------

interface StagedSnapshot {
  stagingDir: string;
  manifest: BackupManifestV2;
  files: Array<{ diskPath: string; archivePath: string }>;
  cleanup: () => void;
}

async function createConsistentSnapshot(
  encrypted: boolean,
  backupPassword: string | null = null
): Promise<StagedSnapshot> {
  const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glxc-snap-'));
  const filesToArchive: Array<{ diskPath: string; archivePath: string }> = [];
  const manifestEntries: BackupManifestEntry[] = [];
  let totalRecords = 0;
  let totalSizeBytes = 0;

  try {
    const dbStageDir = path.join(stagingDir, 'data');
    fs.mkdirSync(dbStageDir, { recursive: true, mode: 0o700 });

    for (const spec of getManagedDataFileSpecs()) {
      const srcPath = spec.resolvePath();
      if (!fs.existsSync(srcPath)) continue;
      const stat = fs.statSync(srcPath);
      if (!stat.isFile()) continue;

      const destPath = path.join(dbStageDir, spec.archiveName);
      if (spec.id === 'backup-config') {
        const liveCfg = readConfigFile();
        if (!encrypted) {
          // Scrub 100% of cloud credentials & saved encryption password from unencrypted backups
          const scrubbed = scrubSecretsFromBackupConfig(liveCfg);
          fs.writeFileSync(destPath, JSON.stringify(scrubbed, null, 2) + '\n', {
            encoding: 'utf-8',
            mode: 0o600,
          });
        } else if (backupPassword) {
          // Package secrets inside password-authenticated portable AES-256-GCM envelope
          // so cross-server migration works without ever writing plaintext secrets to disk
          const portableCfg = buildPortableEncryptedBackupConfig(liveCfg, backupPassword);
          fs.writeFileSync(destPath, JSON.stringify(portableCfg, null, 2) + '\n', {
            encoding: 'utf-8',
            mode: 0o600,
          });
        } else {
          fs.copyFileSync(srcPath, destPath);
        }
      } else {
        fs.copyFileSync(srcPath, destPath);
      }

      const destStat = fs.statSync(destPath);
      let recs = 0;
      try {
        recs = spec.countRecords(JSON.parse(fs.readFileSync(destPath, 'utf-8')));
      } catch {
        recs = 0;
      }

      const sha256 = await hashFileStreaming(destPath);
      const archivePath = `data/${spec.archiveName}`;
      filesToArchive.push({ diskPath: destPath, archivePath });
      manifestEntries.push({
        archivePath,
        kind: 'db',
        targetId: spec.id,
        sha256,
        sizeBytes: destStat.size,
      });
      totalRecords += recs;
      totalSizeBytes += destStat.size;
    }

    // TLS directory snapshot
    const tlsDir = resolveTlsDir();
    const tlsFiles = walkFilesRecursive(tlsDir, 2);
    if (tlsFiles.length > 0) {
      const tlsStageDir = path.join(stagingDir, 'tls');
      fs.mkdirSync(tlsStageDir, { recursive: true, mode: 0o700 });
      for (const f of tlsFiles) {
        // Protect private TLS keys in unencrypted exports
        if (!encrypted && f.relPosixPath.toLowerCase().endsWith('.key')) {
          continue;
        }
        const destPath = path.join(tlsStageDir, f.relPosixPath);
        fs.mkdirSync(path.dirname(destPath), { recursive: true, mode: 0o700 });
        fs.copyFileSync(f.absPath, destPath);
        const sha256 = await hashFileStreaming(destPath);
        const archivePath = `tls/${f.relPosixPath}`;
        filesToArchive.push({ diskPath: destPath, archivePath });
        manifestEntries.push({
          archivePath,
          kind: 'tls',
          targetId: 'tls',
          relativePath: f.relPosixPath,
          sha256,
          sizeBytes: f.sizeBytes,
        });
        totalRecords += 1;
        totalSizeBytes += f.sizeBytes;
      }
    }

    // Attachments (streamed directly from disk in 64 KB chunks; hashed beforehand)
    const attachmentsDir = resolveAttachmentsRootDir();
    const attachmentFiles = walkFilesRecursive(attachmentsDir, 8);
    for (const f of attachmentFiles) {
      const sha256 = await hashFileStreaming(f.absPath);
      const archivePath = `attachments/files/${f.relPosixPath}`;
      filesToArchive.push({ diskPath: f.absPath, archivePath });
      manifestEntries.push({
        archivePath,
        kind: 'attachment',
        targetId: 'sandbox-files',
        relativePath: f.relPosixPath,
        sha256,
        sizeBytes: f.sizeBytes,
      });
      totalRecords += 1;
      totalSizeBytes += f.sizeBytes;
    }

    // Production LXC container configs (snapshot copy so live edits cannot race)
    if (fs.existsSync('/var/lib/lxc')) {
      try {
        const lxcStageDir = path.join(stagingDir, 'lxc-configs');
        const lxcDirs = fs.readdirSync('/var/lib/lxc', { withFileTypes: true });
        for (const d of lxcDirs) {
          if (!d.isDirectory() || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/.test(d.name)) continue;
          const confPath = path.join('/var/lib/lxc', d.name, 'config');
          if (!fs.existsSync(confPath)) continue;
          const stat = fs.statSync(confPath);
          if (!stat.isFile()) continue;
          fs.mkdirSync(lxcStageDir, { recursive: true, mode: 0o700 });
          const destPath = path.join(lxcStageDir, `${d.name}.conf`);
          fs.copyFileSync(confPath, destPath);
          const sha256 = await hashFileStreaming(destPath);
          const archivePath = `attachments/lxc-configs/${d.name}.conf`;
          filesToArchive.push({ diskPath: destPath, archivePath });
          manifestEntries.push({
            archivePath,
            kind: 'attachment',
            targetId: 'lxc-config',
            relativePath: `${d.name}.conf`,
            sha256,
            sizeBytes: stat.size,
          });
          totalRecords += 1;
          totalSizeBytes += stat.size;
        }
      } catch {
        // ignore if /var/lib/lxc unreadable
      }
    }

    const manifest: BackupManifestV2 = {
      formatVersion: 2,
      app: 'gerenciador-de-lxc',
      createdAt: new Date().toISOString(),
      encrypted,
      secretsScrubbed: !encrypted,
      summary: {
        filesCount: manifestEntries.length,
        recordsCount: totalRecords,
        totalSizeBytes,
      },
      files: manifestEntries,
    };

    const manifestPath = path.join(stagingDir, 'manifest.json');
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', {
      encoding: 'utf-8',
      mode: 0o600,
    });
    filesToArchive.unshift({ diskPath: manifestPath, archivePath: 'manifest.json' });

    return {
      stagingDir,
      manifest,
      files: filesToArchive,
      cleanup: () => {
        try {
          fs.rmSync(stagingDir, { recursive: true, force: true });
        } catch {
          // ignore
        }
      },
    };
  } catch (err) {
    try {
      fs.rmSync(stagingDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    throw err;
  }
}

function buildBackupFilename(encrypted: boolean): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `${BACKUP_FILE_PREFIX}${stamp}${encrypted ? '.zip.enc' : '.zip'}`;
}

async function streamSnapshotToOutput(
  snapshot: StagedSnapshot,
  outputStream: Writable,
  password: string | null
): Promise<void> {
  const archive = new ZipArchive({
    zlib: { level: 6 },
    forceZip64: true,
    highWaterMark: BACKUP_STREAM_CHUNK_SIZE,
  });

  const pipelinePromise = password
    ? pipeline(archive, createBackupEncryptStream(password), outputStream)
    : pipeline(archive, outputStream);

  for (const item of snapshot.files) {
    if (!fs.existsSync(item.diskPath)) continue;
    const rs = fs.createReadStream(item.diskPath, { highWaterMark: BACKUP_STREAM_CHUNK_SIZE });
    archive.append(rs, { name: item.archivePath });
  }

  await archive.finalize();
  await pipelinePromise;
}

function resolveEncryptionPassword(
  mode: BackupEncryptionMode | undefined,
  explicitPassword: string | undefined,
  config: StoredBackupConfigFile
): { encrypted: boolean; password: string | null } {
  const effectiveMode = mode || 'none';
  if (effectiveMode === 'none') {
    return { encrypted: false, password: null };
  }
  if (effectiveMode === 'server-default') {
    const saved = decryptSecretAtRest(config.schedule.defaultPasswordEnc);
    if (!saved) {
      throw new BackupValidationError(
        'Nenhuma senha padrão de criptografia está salva no servidor. Configure-a na aba "Programado e Cópias no Servidor" ou digite uma senha manual.',
        400
      );
    }
    return { encrypted: true, password: saved };
  }
  const pwd = (explicitPassword || '').trim();
  if (pwd.length < 6) {
    throw new BackupValidationError(
      'A senha de criptografia do backup deve ter pelo menos 6 caracteres.',
      400
    );
  }
  return { encrypted: true, password: pwd };
}

function pruneLocalBackups(keepCount: number): number {
  if (keepCount <= 0) return 0;
  const dir = resolveLocalBackupDir();
  const cfg = readConfigFile();
  const copies = listLocalBackupCopies(cfg);
  const toDelete = copies.slice(keepCount);
  let removed = 0;
  for (const copy of toDelete) {
    try {
      const fullPath = path.join(dir, copy.filename);
      if (fs.existsSync(fullPath)) fs.unlinkSync(fullPath);
      delete cfg.localMeta[copy.filename];
      removed += 1;
    } catch {
      // ignore
    }
  }
  if (removed > 0) {
    writeConfigFileAtomic(cfg);
  }
  return removed;
}

async function createLocalBackupArchive(options: {
  trigger: BackupTriggerSource;
  encryptionMode: BackupEncryptionMode;
  password?: string;
}): Promise<{ copy: LocalBackupCopy; filePath: string; durationMs: number }> {
  const startedAt = Date.now();
  const cfg = readConfigFile();
  const { encrypted, password } = resolveEncryptionPassword(
    options.encryptionMode,
    options.password,
    cfg
  );

  const localDir = resolveLocalBackupDir();
  fs.mkdirSync(localDir, { recursive: true, mode: 0o700 });

  const filename = buildBackupFilename(encrypted);
  const tmpPath = path.join(
    localDir,
    `.${filename}.${crypto.randomBytes(4).toString('hex')}.tmp`
  );
  const finalPath = path.join(localDir, filename);

  const snapshot = await createConsistentSnapshot(encrypted, password);
  try {
    const outStream = fs.createWriteStream(tmpPath, {
      mode: 0o600,
      highWaterMark: BACKUP_STREAM_CHUNK_SIZE,
    });
    await streamSnapshotToOutput(snapshot, outStream, password);
    fs.renameSync(tmpPath, finalPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  } finally {
    snapshot.cleanup();
  }

  const stat = fs.statSync(finalPath);
  const sha256 = await hashFileStreaming(finalPath);
  const createdAt = new Date().toISOString();
  const id = `loc_${crypto.randomBytes(6).toString('hex')}`;

  const freshCfg = readConfigFile();
  freshCfg.localMeta[filename] = {
    id,
    filename,
    trigger: options.trigger,
    encrypted,
    createdAt,
    sha256,
  };
  writeConfigFileAtomic(freshCfg);

  if (freshCfg.schedule.keepLocalCount > 0) {
    pruneLocalBackups(freshCfg.schedule.keepLocalCount);
  }

  const durationMs = Date.now() - startedAt;
  const copy: LocalBackupCopy = {
    id,
    filename,
    sizeBytes: stat.size,
    encrypted,
    createdAt,
    trigger: options.trigger,
    sha256,
  };

  return { copy, filePath: finalPath, durationMs };
}

// ---------------------------------------------------------------------------
// Streaming ZIP Extraction & Integrity Validation + Atomic Restore w/ Rollback
// ---------------------------------------------------------------------------

function normalizeSafeArchiveEntryPath(rawName: string): string {
  const normalized = rawName.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized || normalized.includes('\0') || normalized.includes(':')) {
    throw new BackupValidationError(`Entrada inválida no arquivo ZIP: "${rawName}".`, 400);
  }
  const segments = normalized.split('/').filter(Boolean);
  for (const seg of segments) {
    if (seg === '.' || seg === '..') {
      throw new BackupValidationError(`Caminho perigoso detectado no arquivo ZIP: "${rawName}".`, 400);
    }
  }
  return segments.join('/');
}

async function extractZipStreamingToDir(zipPath: string, extractDir: string): Promise<string[]> {
  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true, autoClose: true }, (openErr, zipfile) => {
      if (openErr || !zipfile) {
        reject(
          new BackupValidationError(
            'O arquivo enviado não é um arquivo ZIP válido ou está corrompido.',
            400
          )
        );
        return;
      }

      const extractedPaths: string[] = [];
      let entryCount = 0;
      let totalExtractedBytes = 0;
      const MAX_ENTRIES = 10_000;
      const MAX_EXTRACTED_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB ceiling against ZIP bombs
      let failed = false;

      const fail = (err: Error) => {
        if (failed) return;
        failed = true;
        try {
          zipfile.close();
        } catch {
          // ignore
        }
        reject(err);
      };

      zipfile.on('error', (err) => fail(err));
      zipfile.on('end', () => {
        if (!failed) resolve(extractedPaths);
      });

      zipfile.on('entry', (entry: yauzl.Entry) => {
        if (failed) return;
        entryCount += 1;
        if (entryCount > MAX_ENTRIES) {
          fail(new BackupValidationError('Arquivo ZIP excede o número máximo de entradas suportado.', 400));
          return;
        }

        // Skip directory entries
        if (/\/$/.test(entry.fileName)) {
          zipfile.readEntry();
          return;
        }

        // Reject Unix symlinks inside ZIP (externalFileAttributes mode 0o120000)
        const unixMode = (entry.externalFileAttributes >>> 16) & 0o170000;
        if (unixMode === 0o120000) {
          fail(new BackupValidationError(`Links simbólicos não são permitidos em backups ("${entry.fileName}").`, 400));
          return;
        }

        let safeRel: string;
        try {
          safeRel = normalizeSafeArchiveEntryPath(entry.fileName);
        } catch (err) {
          fail(err instanceof Error ? err : new Error(String(err)));
          return;
        }

        const destPath = path.resolve(extractDir, safeRel);
        const absRoot = path.resolve(extractDir);
        if (destPath !== absRoot && !destPath.startsWith(absRoot + path.sep)) {
          fail(new BackupValidationError(`Tentativa de escape de diretório detectada: "${entry.fileName}".`, 400));
          return;
        }

        fs.mkdirSync(path.dirname(destPath), { recursive: true, mode: 0o700 });

        zipfile.openReadStream(entry, (streamErr, readStream) => {
          if (streamErr || !readStream) {
            fail(streamErr || new Error(`Falha ao ler "${safeRel}" do arquivo ZIP.`));
            return;
          }

          const writeStream = fs.createWriteStream(destPath, {
            mode: 0o600,
            highWaterMark: BACKUP_STREAM_CHUNK_SIZE,
          });

          readStream.on('data', (chunk: Buffer) => {
            totalExtractedBytes += chunk.length;
            if (totalExtractedBytes > MAX_EXTRACTED_BYTES) {
              readStream.destroy();
              writeStream.destroy();
              fail(
                new BackupValidationError(
                  'O conteúdo descompactado do backup excedeu o limite seguro de tamanho (proteção contra ZIP bomb).',
                  400
                )
              );
            }
          });
          readStream.on('error', fail);
          writeStream.on('error', fail);
          writeStream.on('finish', () => {
            if (failed) return;
            extractedPaths.push(safeRel);
            zipfile.readEntry();
          });
          readStream.pipe(writeStream);
        });
      });

      zipfile.readEntry();
    });
  });
}

function validateJsonFileContent(filePath: string, label: string): unknown {
  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    return JSON.parse(raw);
  } catch {
    throw new BackupValidationError(`Arquivo JSON corrompido no backup: "${label}".`, 400);
  }
}

function validateTlsAttachmentSignature(filePath: string, relPath: string): void {
  const lower = relPath.toLowerCase();
  if (lower.endsWith('.json')) {
    validateJsonFileContent(filePath, relPath);
    return;
  }
  const headBuf = Buffer.alloc(256);
  const fd = fs.openSync(filePath, 'r');
  let bytesRead = 0;
  try {
    bytesRead = fs.readSync(fd, headBuf, 0, headBuf.length, 0);
  } finally {
    fs.closeSync(fd);
  }
  const head = headBuf.subarray(0, bytesRead).toString('utf-8');
  if (lower.endsWith('.crt') || lower.endsWith('.pem')) {
    if (!head.includes('-----BEGIN ')) {
      throw new BackupValidationError(`Assinatura PEM inválida no certificado "${relPath}".`, 400);
    }
  } else if (lower.endsWith('.key')) {
    if (!head.includes('-----BEGIN ') || !head.includes('PRIVATE KEY')) {
      throw new BackupValidationError(`Assinatura PEM inválida na chave privada "${relPath}".`, 400);
    }
  }
}

interface StoredAuthRecordMinimal {
  id: string;
  username: string;
  enabled: boolean;
  allowedContainers: string[] | null;
  tokenInvalidBefore: number;
  permissions?: { usersManage?: boolean };
  [key: string]: unknown;
}

function ensureAdminAndSessionPreserved(
  restoredAuthPath: string,
  liveAuthPath: string,
  currentAdmin: AuthUser,
  currentSessionJti?: string
): { preservedCurrentAdmin: boolean; warnings: string[] } {
  const warnings: string[] = [];
  const restored = validateJsonFileContent(restoredAuthPath, 'auth.json') as {
    schemaVersion?: number;
    users?: StoredAuthRecordMinimal[];
    [key: string]: unknown;
  };
  if (!restored || !Array.isArray(restored.users)) {
    throw new BackupValidationError('Arquivo auth.json do backup possui estrutura inválida.', 400);
  }

  let liveUsers: StoredAuthRecordMinimal[] = [];
  if (fs.existsSync(liveAuthPath)) {
    try {
      const liveParsed = JSON.parse(fs.readFileSync(liveAuthPath, 'utf-8')) as {
        users?: StoredAuthRecordMinimal[];
      };
      if (Array.isArray(liveParsed.users)) liveUsers = liveParsed.users;
    } catch {
      liveUsers = [];
    }
  }

  const liveCurrentRecord = liveUsers.find((u) => u.id === currentAdmin.id);
  const currentSession = currentSessionJti ? sessionStore.getSession(currentSessionJti) : null;
  let preservedCurrentAdmin = false;

  // Keep current file-based admin active so their active session stays working seamlessly
  if (!currentAdmin.envManaged && liveCurrentRecord) {
    const existingIdx = restored.users.findIndex(
      (u) => u.id === liveCurrentRecord.id || u.username.toLowerCase() === liveCurrentRecord.username.toLowerCase()
    );
    if (existingIdx === -1) {
      restored.users.push({
        ...liveCurrentRecord,
        enabled: true,
        allowedContainers: null,
        permissions: { ...(liveCurrentRecord.permissions ?? {}), usersManage: true },
        tokenInvalidBefore: currentSession
          ? Math.min(liveCurrentRecord.tokenInvalidBefore || 0, Math.max(0, currentSession.createdAt - 1000))
          : 0,
      });
      preservedCurrentAdmin = true;
      warnings.push(
        `A conta administradora atual ("${currentAdmin.username}") não existia no backup e foi preservada para manter sua sessão ativa.`
      );
    } else {
      const target = restored.users[existingIdx];
      const safeTokenInvalidBefore = currentSession
        ? Math.min(target.tokenInvalidBefore || 0, Math.max(0, currentSession.createdAt - 1000))
        : 0;
      const needsFix =
        target.id !== liveCurrentRecord.id ||
        !target.enabled ||
        !target.permissions?.usersManage ||
        target.allowedContainers !== null ||
        (target.tokenInvalidBefore || 0) > safeTokenInvalidBefore;
      if (needsFix) {
        restored.users[existingIdx] = {
          ...target,
          id: liveCurrentRecord.id,
          enabled: true,
          allowedContainers: null,
          permissions: { ...(target.permissions ?? {}), usersManage: true },
          tokenInvalidBefore: safeTokenInvalidBefore,
        };
        preservedCurrentAdmin = true;
      }
    }
  }

  // Guarantee at least one active global admin exists after restore
  const hasActiveGlobalAdmin = restored.users.some(
    (u) => u.enabled && u.permissions?.usersManage && !u.allowedContainers
  );
  if (!hasActiveGlobalAdmin) {
    const fallbackAdmin = liveUsers.find(
      (u) => u.enabled && u.permissions?.usersManage && !u.allowedContainers
    );
    if (fallbackAdmin) {
      restored.users.push({ ...fallbackAdmin });
      preservedCurrentAdmin = true;
      warnings.push(
        `O backup não continha nenhum administrador global ativo; a conta "${fallbackAdmin.username}" foi preservada automaticamente.`
      );
    } else if (!currentAdmin.envManaged) {
      throw new BackupValidationError(
        'O backup não possui nenhum administrador global ativo. Restauração cancelada para evitar bloqueio de acesso.',
        400
      );
    }
  }

  fs.writeFileSync(restoredAuthPath, JSON.stringify(restored, null, 2) + '\n', {
    encoding: 'utf-8',
    mode: 0o600,
  });

  return { preservedCurrentAdmin, warnings };
}

function writeFileAtomicallyFromSource(sourcePath: string, destPath: string): void {
  const dir = path.dirname(destPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const tmpDest = `${destPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.restore.tmp`;
  fs.copyFileSync(sourcePath, tmpDest);
  try {
    fs.chmodSync(tmpDest, 0o600);
  } catch {
    // ignore chmod error on non-POSIX filesystems
  }
  fs.renameSync(tmpDest, destPath);
}

// ---------------------------------------------------------------------------
// Cleanup Sweeper for Expired Tickets & Abandoned Chunked Uploads
// ---------------------------------------------------------------------------

function pruneTransientState(): void {
  const now = Date.now();
  for (const [key, entry] of downloadTickets.entries()) {
    if (entry.expiresAt <= now) {
      downloadTickets.delete(key);
    }
  }
  for (const [id, upload] of restoreUploads.entries()) {
    if (now - upload.updatedAt > RESTORE_UPLOAD_TTL_MS) {
      try {
        if (fs.existsSync(upload.tempPath)) fs.unlinkSync(upload.tempPath);
      } catch {
        // ignore
      }
      restoreUploads.delete(id);
    }
  }
}

// ---------------------------------------------------------------------------
// Scheduled Runner (24/7 Background Service)
// ---------------------------------------------------------------------------

async function runScheduledBackupJob(trigger: BackupTriggerSource = 'scheduled'): Promise<{
  copy: LocalBackupCopy;
  remoteMessage: string | null;
}> {
  if (scheduledRunInProgress) {
    throw new BackupValidationError('Já existe um backup em execução no servidor. Aguarde a conclusão.', 409);
  }
  scheduledRunInProgress = true;
  const startedAt = Date.now();

  try {
    const cfg = readConfigFile();
    const encryptionMode: BackupEncryptionMode =
      cfg.schedule.encryptByDefault && cfg.schedule.defaultPasswordEnc ? 'server-default' : 'none';

    const { copy, filePath, durationMs } = await createLocalBackupArchive({
      trigger,
      encryptionMode,
    });

    recordHistory({
      trigger,
      action: 'backup',
      filename: copy.filename,
      sizeBytes: copy.sizeBytes,
      durationMs,
      destination: `Servidor local (${resolveLocalBackupDir()})`,
      encrypted: copy.encrypted,
      status: 'success',
      message: `Cópia local criada com sucesso (${copy.encrypted ? 'criptografada AES-256-GCM' : 'ZIP64'}).`,
    });

    let remoteMessage: string | null = null;
    if (cfg.schedule.uploadToRemote && cfg.remote.type !== 'none') {
      const uploadStart = Date.now();
      try {
        const resolvedRemote = resolveRemoteSecrets(cfg.remote);
        const result = await uploadBackupToRemote(resolvedRemote, filePath, copy.filename);
        remoteMessage = `Enviado para ${result.destination}${result.prunedCount > 0 ? ` (${result.prunedCount} cópia(s) antiga(s) removida(s))` : ''}.`;
        recordHistory({
          trigger,
          action: 'cloud-upload',
          filename: copy.filename,
          sizeBytes: copy.sizeBytes,
          durationMs: Date.now() - uploadStart,
          destination: result.destination,
          encrypted: copy.encrypted,
          status: 'success',
          message: remoteMessage,
        });
      } catch (remoteErr) {
        const msg = remoteErr instanceof Error ? remoteErr.message : String(remoteErr);
        recordHistory({
          trigger,
          action: 'cloud-upload',
          filename: copy.filename,
          sizeBytes: copy.sizeBytes,
          durationMs: Date.now() - uploadStart,
          destination: cfg.remote.type.toUpperCase(),
          encrypted: copy.encrypted,
          status: 'error',
          message: msg,
        });
        remoteMessage = `Cópia local criada, mas o envio remoto falhou: ${msg}`;
      }
    }

    const updatedCfg = readConfigFile();
    const now = new Date();
    updatedCfg.schedule.lastRunAt = now.toISOString();
    updatedCfg.schedule.nextRunAt = computeNextRunIso(updatedCfg.schedule, now);
    writeConfigFileAtomic(updatedCfg);

    systemLogService.record({
      level: 'info',
      category: 'security',
      source: 'backupService.runScheduledBackupJob',
      message: `Backup ${trigger === 'scheduled' ? 'programado' : 'manual'} concluído: ${copy.filename} (${copy.sizeBytes} bytes).`,
    });

    return { copy, remoteMessage };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    recordHistory({
      trigger,
      action: 'backup',
      filename: null,
      sizeBytes: null,
      durationMs: Date.now() - startedAt,
      destination: `Servidor local (${resolveLocalBackupDir()})`,
      encrypted: false,
      status: 'error',
      message: msg,
    });
    systemLogService.record({
      level: 'error',
      category: 'security',
      source: 'backupService.runScheduledBackupJob',
      message: `Falha no backup ${trigger}: ${msg}`,
    });
    throw err;
  } finally {
    scheduledRunInProgress = false;
  }
}

// ---------------------------------------------------------------------------
// Validated Remote Config Builder (shared by updateRemoteConfig & testRemoteConfig)
// ---------------------------------------------------------------------------

const VALID_REMOTE_TYPES: BackupRemoteType[] = [
  'none',
  'gdrive',
  'onedrive',
  'dropbox',
  'mega',
  's3',
  'webdav',
  'folder',
  'http',
];

function applySecretUpdate(
  currentEnc: string,
  incomingPlaintext: string | undefined,
  clearFlag: boolean | undefined
): string {
  if (clearFlag) return '';
  if (incomingPlaintext !== undefined && incomingPlaintext.trim()) {
    return encryptSecretAtRest(incomingPlaintext.trim());
  }
  return currentEnc;
}

async function buildValidatedRemoteConfig(
  current: StoredRemoteConfig,
  payload: UpdateBackupRemoteConfigPayload,
  forPersistence: boolean
): Promise<StoredRemoteConfig> {
  if (!VALID_REMOTE_TYPES.includes(payload.type)) {
    throw new BackupValidationError('Tipo de destino remoto inválido.', 400);
  }

  const retention =
    payload.retentionCount !== undefined
      ? Math.max(0, Math.min(365, Math.round(Number(payload.retentionCount) || 0)))
      : current.retentionCount;

  const next: StoredRemoteConfig = {
    ...current,
    type: payload.type,
    retentionCount: retention,
    gdrive: { ...current.gdrive },
    onedrive: { ...current.onedrive },
    dropbox: { ...current.dropbox },
    mega: { ...current.mega },
    s3: { ...current.s3 },
    webdav: { ...current.webdav },
    folder: { ...current.folder },
    http: { ...current.http },
    updatedAt: forPersistence ? new Date().toISOString() : current.updatedAt,
  };

  if (payload.gdrive) {
    const g = payload.gdrive;
    const authMode =
      g.authMode === 'service-account'
        ? 'service-account'
        : g.authMode === 'oauth'
          ? 'oauth'
          : next.gdrive.authMode;

    let serviceAccountJsonEnc = next.gdrive.serviceAccountJsonEnc;
    let serviceAccountEmail = next.gdrive.serviceAccountEmail;
    if (g.clearServiceAccountJson) {
      serviceAccountJsonEnc = '';
      serviceAccountEmail = '';
    } else if (g.serviceAccountJson !== undefined && g.serviceAccountJson.trim()) {
      const parsedSa = parseAndValidateGoogleServiceAccountJson(g.serviceAccountJson);
      serviceAccountJsonEnc = encryptSecretAtRest(g.serviceAccountJson.trim());
      serviceAccountEmail = parsedSa.clientEmail;
    }

    next.gdrive = {
      authMode,
      clientId: g.clientId !== undefined ? g.clientId.trim() : next.gdrive.clientId,
      clientSecretEnc: applySecretUpdate(
        next.gdrive.clientSecretEnc,
        g.clientSecret,
        g.clearClientSecret
      ),
      refreshTokenEnc: applySecretUpdate(
        next.gdrive.refreshTokenEnc,
        g.refreshToken,
        g.clearRefreshToken
      ),
      serviceAccountJsonEnc,
      serviceAccountEmail,
      folderId:
        g.folderId !== undefined
          ? validateGoogleDriveId(g.folderId, 'Folder ID do Google Drive')
          : next.gdrive.folderId,
      sharedDriveId:
        g.sharedDriveId !== undefined
          ? validateGoogleDriveId(g.sharedDriveId, 'Shared Drive ID do Google Drive')
          : next.gdrive.sharedDriveId,
    };
  }

  if (payload.onedrive) {
    const od = payload.onedrive;
    next.onedrive = {
      tenantId:
        od.tenantId !== undefined
          ? validateOneDriveTenantId(od.tenantId)
          : next.onedrive.tenantId || 'common',
      clientId: od.clientId !== undefined ? od.clientId.trim() : next.onedrive.clientId,
      clientSecretEnc: applySecretUpdate(
        next.onedrive.clientSecretEnc,
        od.clientSecret,
        od.clearClientSecret
      ),
      refreshTokenEnc: applySecretUpdate(
        next.onedrive.refreshTokenEnc,
        od.refreshToken,
        od.clearRefreshToken
      ),
      folderPath:
        od.folderPath !== undefined
          ? normalizeCloudFolderPath(od.folderPath, '/Backups', 'pasta do OneDrive')
          : next.onedrive.folderPath || '/Backups',
      driveId:
        od.driveId !== undefined
          ? validateOneDriveDriveId(od.driveId)
          : next.onedrive.driveId,
    };
  }

  if (payload.dropbox) {
    const dbx = payload.dropbox;
    next.dropbox = {
      appKey: dbx.appKey !== undefined ? dbx.appKey.trim() : next.dropbox.appKey,
      appSecretEnc: applySecretUpdate(
        next.dropbox.appSecretEnc,
        dbx.appSecret,
        dbx.clearAppSecret
      ),
      refreshTokenEnc: applySecretUpdate(
        next.dropbox.refreshTokenEnc,
        dbx.refreshToken,
        dbx.clearRefreshToken
      ),
      accessTokenEnc: applySecretUpdate(
        next.dropbox.accessTokenEnc,
        dbx.accessToken,
        dbx.clearAccessToken
      ),
      folderPath:
        dbx.folderPath !== undefined
          ? normalizeCloudFolderPath(dbx.folderPath, '/Backups', 'pasta do Dropbox')
          : next.dropbox.folderPath || '/Backups',
    };
  }

  if (payload.mega) {
    const m = payload.mega;
    const mode = m.mode === 'webdav' ? 'webdav' : m.mode === 's4' ? 's4' : next.mega.mode;
    const s4Region =
      m.s4Region !== undefined
        ? validateMegaS4Region(m.s4Region)
        : next.mega.s4Region || 'eu-central-1';
    const rawBucket = m.s4Bucket !== undefined ? m.s4Bucket.trim() : next.mega.s4Bucket;
    const s4Bucket = rawBucket ? validateMegaS4Bucket(rawBucket) : '';
    const s4Endpoint = m.s4Endpoint !== undefined ? m.s4Endpoint.trim() : next.mega.s4Endpoint;
    const webdavUrl = m.webdavUrl !== undefined ? m.webdavUrl.trim() : next.mega.webdavUrl;

    if (m.s4Endpoint !== undefined && s4Endpoint) {
      await assertSafeExternalUrl(s4Endpoint, 'endpoint MEGA S4');
    }
    if (m.webdavUrl !== undefined && webdavUrl) {
      await assertSafeExternalUrl(webdavUrl, 'URL WebDAV do MEGA');
    }

    next.mega = {
      mode,
      s4Region,
      s4Endpoint,
      s4Bucket,
      s4Prefix: m.s4Prefix !== undefined ? m.s4Prefix.trim() : next.mega.s4Prefix,
      s4AccessKeyId:
        m.s4AccessKeyId !== undefined ? m.s4AccessKeyId.trim() : next.mega.s4AccessKeyId,
      s4SecretAccessKeyEnc: applySecretUpdate(
        next.mega.s4SecretAccessKeyEnc,
        m.s4SecretAccessKey,
        m.clearS4SecretAccessKey
      ),
      webdavUrl,
      webdavUsername:
        m.webdavUsername !== undefined ? m.webdavUsername.trim() : next.mega.webdavUsername,
      webdavPasswordEnc: applySecretUpdate(
        next.mega.webdavPasswordEnc,
        m.webdavPassword,
        m.clearWebdavPassword
      ),
    };
  }

  if (payload.s3) {
    next.s3 = {
      ...next.s3,
      endpoint: payload.s3.endpoint !== undefined ? payload.s3.endpoint.trim() : next.s3.endpoint,
      region:
        payload.s3.region !== undefined ? payload.s3.region.trim() || 'us-east-1' : next.s3.region,
      bucket: payload.s3.bucket !== undefined ? payload.s3.bucket.trim() : next.s3.bucket,
      prefix: payload.s3.prefix !== undefined ? payload.s3.prefix.trim() : next.s3.prefix,
      accessKeyId:
        payload.s3.accessKeyId !== undefined ? payload.s3.accessKeyId.trim() : next.s3.accessKeyId,
      forcePathStyle:
        payload.s3.forcePathStyle !== undefined
          ? Boolean(payload.s3.forcePathStyle)
          : next.s3.forcePathStyle,
      secretAccessKeyEnc: applySecretUpdate(
        next.s3.secretAccessKeyEnc,
        payload.s3.secretAccessKey,
        payload.s3.clearSecretAccessKey
      ),
    };
    if (payload.s3.endpoint !== undefined && next.s3.endpoint) {
      await assertSafeExternalUrl(next.s3.endpoint, 'endpoint S3');
    }
  }

  if (payload.webdav) {
    next.webdav = {
      ...next.webdav,
      url: payload.webdav.url !== undefined ? payload.webdav.url.trim() : next.webdav.url,
      username:
        payload.webdav.username !== undefined ? payload.webdav.username.trim() : next.webdav.username,
      passwordEnc: applySecretUpdate(
        next.webdav.passwordEnc,
        payload.webdav.password,
        payload.webdav.clearPassword
      ),
    };
    if (payload.webdav.url !== undefined && next.webdav.url) {
      await assertSafeExternalUrl(next.webdav.url, 'URL WebDAV');
    }
  }

  if (payload.folder) {
    next.folder = {
      path: payload.folder.path !== undefined ? payload.folder.path.trim() : next.folder.path,
    };
  }

  if (payload.http) {
    next.http = {
      ...next.http,
      url: payload.http.url !== undefined ? payload.http.url.trim() : next.http.url,
      method:
        payload.http.method === 'POST'
          ? 'POST'
          : payload.http.method === 'PUT'
            ? 'PUT'
            : next.http.method,
      bearerTokenEnc: applySecretUpdate(
        next.http.bearerTokenEnc,
        payload.http.bearerToken,
        payload.http.clearBearerToken
      ),
    };
    if (payload.http.url !== undefined && next.http.url) {
      await assertSafeExternalUrl(next.http.url, 'URL HTTP/HTTPS');
    }
  }

  // Validate active remote configuration strictly before persisting or testing
  if (next.type === 'gdrive') {
    next.gdrive.folderId = validateGoogleDriveId(next.gdrive.folderId, 'Folder ID do Google Drive');
    next.gdrive.sharedDriveId = validateGoogleDriveId(
      next.gdrive.sharedDriveId,
      'Shared Drive ID do Google Drive'
    );
    if (next.gdrive.authMode === 'service-account' && next.gdrive.serviceAccountJsonEnc) {
      const saPlain = decryptSecretAtRest(next.gdrive.serviceAccountJsonEnc);
      if (saPlain) {
        const parsedSa = parseAndValidateGoogleServiceAccountJson(saPlain);
        next.gdrive.serviceAccountEmail = parsedSa.clientEmail;
      }
    }
  } else if (next.type === 'onedrive') {
    next.onedrive.tenantId = validateOneDriveTenantId(next.onedrive.tenantId);
    next.onedrive.driveId = validateOneDriveDriveId(next.onedrive.driveId);
    next.onedrive.folderPath = normalizeCloudFolderPath(
      next.onedrive.folderPath,
      '/Backups',
      'pasta do OneDrive'
    );
  } else if (next.type === 'dropbox') {
    next.dropbox.folderPath = normalizeCloudFolderPath(
      next.dropbox.folderPath,
      '/Backups',
      'pasta do Dropbox'
    );
  } else if (next.type === 'mega') {
    if (next.mega.mode === 's4') {
      next.mega.s4Region = validateMegaS4Region(next.mega.s4Region);
      if (next.mega.s4Bucket) {
        next.mega.s4Bucket = validateMegaS4Bucket(next.mega.s4Bucket);
      }
      if (next.mega.s4Endpoint) {
        await assertSafeExternalUrl(next.mega.s4Endpoint, 'endpoint MEGA S4');
      } else {
        // Ensure synthesized endpoint URL format is valid
        new URL(resolveMegaS4Endpoint(next.mega.s4Region));
      }
    } else if (next.mega.webdavUrl) {
      await assertSafeExternalUrl(next.mega.webdavUrl, 'URL WebDAV do MEGA');
    }
  } else if (next.type === 's3' && next.s3.endpoint) {
    await assertSafeExternalUrl(next.s3.endpoint, 'endpoint S3');
  } else if (next.type === 'webdav' && next.webdav.url) {
    await assertSafeExternalUrl(next.webdav.url, 'URL WebDAV');
  } else if (next.type === 'http' && next.http.url) {
    await assertSafeExternalUrl(next.http.url, 'URL HTTP/HTTPS');
  } else if (next.type === 'folder' && next.folder.path) {
    next.folder.path = validateRemoteFolderPath(next.folder.path);
  }

  return next;
}

// ---------------------------------------------------------------------------
// Public Backup Service API
// ---------------------------------------------------------------------------

export const backupService = {
  startScheduler(): void {
    if (schedulerTimer) return;
    const cfg = readConfigFile();
    if (cfg.schedule.enabled && !cfg.schedule.nextRunAt) {
      cfg.schedule.nextRunAt = computeNextRunIso(cfg.schedule, new Date());
      writeConfigFileAtomic(cfg);
    }

    schedulerTimer = setInterval(() => {
      pruneTransientState();
      if (scheduledRunInProgress) return;
      const current = readConfigFile();
      if (!current.schedule.enabled || !current.schedule.nextRunAt) return;
      const dueMs = Date.parse(current.schedule.nextRunAt);
      if (Number.isFinite(dueMs) && Date.now() >= dueMs) {
        void runScheduledBackupJob('scheduled').catch(() => {
          // Error already logged and recorded in history
        });
      }
    }, SCHEDULER_POLL_MS);
    schedulerTimer.unref?.();
  },

  stopScheduler(): void {
    if (schedulerTimer) {
      clearInterval(schedulerTimer);
      schedulerTimer = null;
    }
  },

  getOverview(): BackupOverviewResponse {
    pruneTransientState();
    const cfg = readConfigFile();
    return {
      inventory: buildInventory(cfg),
      remote: toPublicRemoteConfig(cfg.remote),
      schedule: toPublicScheduleConfig(cfg.schedule),
      localCopies: listLocalBackupCopies(cfg),
      history: cfg.history,
      chunkSizeBytes: RESTORE_CHUNK_SIZE_BYTES,
    };
  },

  issueDownloadTicket(payload: BackupDownloadTicketPayload): BackupDownloadTicketResponse {
    pruneTransientState();
    const cfg = readConfigFile();
    const mode = payload?.mode === 'local' ? 'local' : 'live';
    const ticket = crypto.randomBytes(24).toString('hex');

    if (mode === 'local') {
      const localId = typeof payload?.localBackupId === 'string' ? payload.localBackupId.trim() : '';
      const copies = listLocalBackupCopies(cfg);
      const match = copies.find((c) => c.id === localId || c.filename === localId);
      if (!match) {
        throw new BackupValidationError('Cópia local de backup não encontrada.', 404);
      }
      downloadTickets.set(ticket, {
        ticket,
        mode: 'local',
        localFilename: match.filename,
        filename: match.filename,
        encrypted: match.encrypted,
        password: null,
        expiresAt: Date.now() + DOWNLOAD_TICKET_TTL_MS,
      });
      return {
        ticket,
        filename: match.filename,
        expiresInSeconds: Math.round(DOWNLOAD_TICKET_TTL_MS / 1000),
        encrypted: match.encrypted,
      };
    }

    const { encrypted, password } = resolveEncryptionPassword(
      payload?.encryptionMode,
      payload?.password,
      cfg
    );
    const filename = buildBackupFilename(encrypted);
    downloadTickets.set(ticket, {
      ticket,
      mode: 'live',
      filename,
      encrypted,
      password,
      expiresAt: Date.now() + DOWNLOAD_TICKET_TTL_MS,
    });

    return {
      ticket,
      filename,
      expiresInSeconds: Math.round(DOWNLOAD_TICKET_TTL_MS / 1000),
      encrypted,
    };
  },

  consumeDownloadTicket(rawTicket: string): DownloadTicketEntry | null {
    pruneTransientState();
    const ticket = rawTicket.trim();
    const entry = downloadTickets.get(ticket);
    if (!entry) return null;
    downloadTickets.delete(ticket);
    if (entry.expiresAt <= Date.now()) return null;
    return entry;
  },

  async streamTicketDownload(
    entry: DownloadTicketEntry,
    resStream: Writable
  ): Promise<void> {
    const startedAt = Date.now();
    if (entry.mode === 'local' && entry.localFilename) {
      const baseDir = resolveLocalBackupDir();
      const targetPath = path.resolve(baseDir, path.basename(entry.localFilename));
      if (!targetPath.startsWith(path.resolve(baseDir) + path.sep) || !fs.existsSync(targetPath)) {
        throw new BackupValidationError('Arquivo de backup local não encontrado.', 404);
      }
      await pipeline(
        fs.createReadStream(targetPath, { highWaterMark: BACKUP_STREAM_CHUNK_SIZE }),
        resStream
      );
      return;
    }

    const snapshot = await createConsistentSnapshot(entry.encrypted, entry.password);
    try {
      await streamSnapshotToOutput(snapshot, resStream, entry.password);
      recordHistory({
        trigger: 'manual',
        action: 'backup',
        filename: entry.filename,
        sizeBytes: snapshot.manifest.summary.totalSizeBytes,
        durationMs: Date.now() - startedAt,
        destination: 'Download direto no navegador',
        encrypted: entry.encrypted,
        status: 'success',
        message: `Backup transmitido em streaming (${snapshot.manifest.summary.filesCount} arquivos, ${entry.encrypted ? 'criptografado AES-256-GCM' : 'ZIP64 sem senha — segredos removidos'}).`,
      });
    } finally {
      snapshot.cleanup();
    }
  },

  async createLocalCopy(payload: {
    encryptionMode?: BackupEncryptionMode;
    password?: string;
  }): Promise<LocalBackupCopy> {
    const { copy, durationMs } = await createLocalBackupArchive({
      trigger: 'local-manual',
      encryptionMode: payload.encryptionMode || 'none',
      password: payload.password,
    });
    recordHistory({
      trigger: 'local-manual',
      action: 'backup',
      filename: copy.filename,
      sizeBytes: copy.sizeBytes,
      durationMs,
      destination: `Servidor local (${resolveLocalBackupDir()})`,
      encrypted: copy.encrypted,
      status: 'success',
      message: `Cópia local salva no servidor (${copy.encrypted ? 'criptografada AES-256-GCM' : 'ZIP64'}).`,
    });
    return copy;
  },

  deleteLocalCopy(idOrFilename: string): void {
    const cfg = readConfigFile();
    const copies = listLocalBackupCopies(cfg);
    const target = copies.find((c) => c.id === idOrFilename || c.filename === idOrFilename);
    if (!target) {
      throw new BackupValidationError('Cópia local de backup não encontrada.', 404);
    }
    const baseDir = resolveLocalBackupDir();
    const fullPath = path.resolve(baseDir, path.basename(target.filename));
    if (!fullPath.startsWith(path.resolve(baseDir) + path.sep)) {
      throw new BackupValidationError('Caminho inválido para exclusão.', 400);
    }
    if (fs.existsSync(fullPath)) {
      fs.unlinkSync(fullPath);
    }
    delete cfg.localMeta[target.filename];
    writeConfigFileAtomic(cfg);
  },

  // -------------------------------------------------------------------------
  // Chunked Restore Upload (16 MB blocks, resumable/retryable)
  // -------------------------------------------------------------------------

  initRestoreUpload(rawFilename: unknown, rawTotalBytes: unknown): BackupRestoreUploadInitResponse {
    pruneTransientState();
    const MAX_ACTIVE_UPLOAD_SESSIONS = 8;
    const MAX_DECLARED_RESTORE_BYTES = 256 * 1024 * 1024 * 1024; // 256 GiB practical upper safety ceiling
    if (restoreUploads.size >= MAX_ACTIVE_UPLOAD_SESSIONS) {
      throw new BackupValidationError(
        'Muitas sessões de restauração simultâneas em andamento. Aguarde ou cancele uma sessão anterior.',
        429
      );
    }
    const filename =
      typeof rawFilename === 'string' && rawFilename.trim()
        ? path.basename(rawFilename.trim()).slice(0, 200)
        : 'backup.zip';
    const totalBytes = Number(rawTotalBytes);
    if (!Number.isSafeInteger(totalBytes) || totalBytes <= 0 || totalBytes > MAX_DECLARED_RESTORE_BYTES) {
      throw new BackupValidationError('Informe um arquivo de backup válido para restaurar.', 400);
    }

    const uploadsDir = path.join(os.tmpdir(), 'glxc-restore-uploads');
    fs.mkdirSync(uploadsDir, { recursive: true, mode: 0o700 });
    const uploadId = `upl_${crypto.randomBytes(12).toString('hex')}`;
    const tempPath = path.join(uploadsDir, `${uploadId}.part`);
    fs.writeFileSync(tempPath, Buffer.alloc(0), { mode: 0o600 });

    restoreUploads.set(uploadId, {
      uploadId,
      filename,
      totalBytes,
      tempPath,
      receivedBytes: 0,
      completed: false,
      encrypted: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    return {
      uploadId,
      chunkSizeBytes: RESTORE_CHUNK_SIZE_BYTES,
    };
  },

  async writeRestoreChunk(
    uploadId: string,
    rawOffset: number,
    inputStream: Readable
  ): Promise<{ uploadId: string; receivedBytes: number; chunkBytes: number }> {
    const session = restoreUploads.get(uploadId);
    if (!session) {
      throw new BackupValidationError(
        'Sessão de envio de restauração não encontrada ou expirada. Selecione o arquivo novamente.',
        404
      );
    }
    if (!Number.isSafeInteger(rawOffset) || rawOffset < 0 || rawOffset >= session.totalBytes) {
      throw new BackupValidationError('Deslocamento (offset) de bloco inválido.', 400);
    }

    const maxAllowedChunk = Math.min(
      RESTORE_CHUNK_SIZE_BYTES + 1024 * 1024,
      session.totalBytes - rawOffset
    );
    let chunkBytes = 0;

    await new Promise<void>((resolve, reject) => {
      const ws = fs.createWriteStream(session.tempPath, {
        flags: 'r+',
        start: rawOffset,
        highWaterMark: BACKUP_STREAM_CHUNK_SIZE,
      });

      let settled = false;
      const done = (err?: Error) => {
        if (settled) return;
        settled = true;
        if (err) {
          ws.destroy();
          reject(err);
        } else {
          resolve();
        }
      };

      inputStream.on('data', (chunk: Buffer) => {
        chunkBytes += chunk.length;
        if (chunkBytes > maxAllowedChunk) {
          inputStream.unpipe(ws);
          inputStream.resume();
          done(
            new BackupValidationError(
              'Bloco excede o tamanho máximo permitido ou ultrapassa o tamanho total declarado.',
              413
            )
          );
        }
      });
      inputStream.on('error', (err) => done(err));
      ws.on('error', (err) => done(err));
      ws.on('finish', () => done());
      inputStream.pipe(ws);
    });

    const stat = fs.statSync(session.tempPath);
    session.receivedBytes = Math.max(session.receivedBytes, rawOffset + chunkBytes, stat.size);
    session.updatedAt = Date.now();
    return {
      uploadId,
      receivedBytes: session.receivedBytes,
      chunkBytes,
    };
  },

  async completeRestoreUpload(uploadId: string): Promise<BackupRestoreUploadCompleteResponse> {
    const session = restoreUploads.get(uploadId);
    if (!session || !fs.existsSync(session.tempPath)) {
      throw new BackupValidationError('Arquivo temporário de restauração não encontrado.', 404);
    }
    const stat = fs.statSync(session.tempPath);
    if (stat.size <= 0) {
      throw new BackupValidationError('Arquivo de backup enviado está vazio.', 400);
    }
    const encrypted = await inspectBackupFileEncrypted(session.tempPath);
    session.completed = true;
    session.encrypted = encrypted;
    session.receivedBytes = stat.size;
    session.updatedAt = Date.now();

    return {
      uploadId,
      filename: session.filename,
      sizeBytes: stat.size,
      encrypted,
      ready: true,
    };
  },

  cancelRestoreUpload(uploadId: string): void {
    const session = restoreUploads.get(uploadId);
    if (!session) return;
    try {
      if (fs.existsSync(session.tempPath)) fs.unlinkSync(session.tempPath);
    } catch {
      // ignore
    }
    restoreUploads.delete(uploadId);
  },

  async executeRestore(
    payload: BackupRestoreExecutePayload,
    currentAdmin: AuthUser,
    currentSessionJti?: string
  ): Promise<BackupRestoreResult> {
    const startedAt = Date.now();
    const restoreUsers = Boolean(payload?.restoreUsers);
    const password = typeof payload?.password === 'string' ? payload.password : '';

    let sourcePath = '';
    let sourceLabel = '';
    let uploadSessionToClean: RestoreUploadSession | null = null;

    if (payload?.localBackupId) {
      const cfg = readConfigFile();
      const copies = listLocalBackupCopies(cfg);
      const target = copies.find(
        (c) => c.id === payload.localBackupId || c.filename === payload.localBackupId
      );
      if (!target) {
        throw new BackupValidationError('Cópia local selecionada não foi encontrada.', 404);
      }
      sourcePath = path.resolve(resolveLocalBackupDir(), path.basename(target.filename));
      sourceLabel = target.filename;
    } else if (payload?.uploadId) {
      const session = restoreUploads.get(payload.uploadId);
      if (!session || !fs.existsSync(session.tempPath)) {
        throw new BackupValidationError(
          'Arquivo de restauração expirado ou não encontrado. Envie o arquivo novamente.',
          404
        );
      }
      sourcePath = session.tempPath;
      sourceLabel = session.filename;
      uploadSessionToClean = session;
    } else {
      throw new BackupValidationError('Selecione um arquivo enviado ou uma cópia local para restaurar.', 400);
    }

    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glxc-restore-work-'));
    const extractDir = path.join(workDir, 'extracted');
    const rollbackDir = path.join(workDir, 'rollback');
    fs.mkdirSync(extractDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(rollbackDir, { recursive: true, mode: 0o700 });

    const encrypted = await inspectBackupFileEncrypted(sourcePath);

    try {
      let zipToExtractPath = sourcePath;
      if (encrypted) {
        if (!password) {
          throw new BackupWrongPasswordError(
            'Este backup está criptografado. Informe a senha para descriptografar e restaurar.'
          );
        }
        const decryptedPath = path.join(workDir, 'decrypted.zip');
        await decryptBackupFileStreaming(sourcePath, decryptedPath, password);
        zipToExtractPath = decryptedPath;
      }

      const extractedFiles = await extractZipStreamingToDir(zipToExtractPath, extractDir);
      if (extractedFiles.length === 0) {
        throw new BackupValidationError('O arquivo de backup está vazio.', 400);
      }

      const dataSpecs = getManagedDataFileSpecs();
      const specById = new Map(dataSpecs.map((s) => [s.id, s]));
      const specByArchiveName = new Map(dataSpecs.map((s) => [s.archiveName, s]));

      const manifestPath = path.join(extractDir, 'manifest.json');
      let manifestVersion = 'legacy-zip';
      let restoredRecords = 0;
      const restorePlan: Array<{ srcPath: string; destPath: string; specId: string }> = [];

      if (fs.existsSync(manifestPath)) {
        const manifest = validateJsonFileContent(manifestPath, 'manifest.json') as Partial<BackupManifestV2>;
        if (manifest.formatVersion !== 2 || !Array.isArray(manifest.files)) {
          throw new BackupValidationError('manifest.json inválido ou versão incompatível.', 400);
        }
        manifestVersion = `v${manifest.formatVersion}`;

        for (const entry of manifest.files) {
          const safeRel = normalizeSafeArchiveEntryPath(entry.archivePath);
          const stagedFile = path.resolve(extractDir, safeRel);
          if (!fs.existsSync(stagedFile)) {
            throw new BackupValidationError(
              `Integridade comprometida: arquivo "${safeRel}" listado no manifest.json está ausente.`,
              400
            );
          }
          const actualHash = await hashFileStreaming(stagedFile);
          if (entry.sha256 && actualHash !== entry.sha256) {
            throw new BackupValidationError(
              `Falha na verificação SHA-256 do arquivo "${safeRel}". Backup corrompido ou adulterado.`,
              400
            );
          }

          if (entry.kind === 'db') {
            const spec = specById.get(entry.targetId);
            if (!spec) continue;
            const parsed = validateJsonFileContent(stagedFile, safeRel);
            restoredRecords += spec.countRecords(parsed);
            if (spec.id === 'auth' && !restoreUsers) continue;
            restorePlan.push({
              srcPath: stagedFile,
              destPath: spec.resolvePath(),
              specId: spec.id,
            });
          } else if (entry.kind === 'tls' && entry.relativePath) {
            const safeTlsRel = normalizeSafeArchiveEntryPath(entry.relativePath);
            validateTlsAttachmentSignature(stagedFile, safeTlsRel);
            const tlsBase = resolveTlsDir();
            const destPath = path.resolve(tlsBase, safeTlsRel);
            if (destPath.startsWith(path.resolve(tlsBase) + path.sep)) {
              restorePlan.push({ srcPath: stagedFile, destPath, specId: 'tls' });
              restoredRecords += 1;
            }
          } else if (entry.kind === 'attachment' && entry.targetId === 'sandbox-files' && entry.relativePath) {
            const safeAttRel = normalizeSafeArchiveEntryPath(entry.relativePath);
            const attBase = resolveAttachmentsRootDir();
            const destPath = path.resolve(attBase, safeAttRel);
            if (destPath.startsWith(path.resolve(attBase) + path.sep)) {
              restorePlan.push({ srcPath: stagedFile, destPath, specId: 'attachment' });
              restoredRecords += 1;
            }
          }
        }
      } else {
        // Legacy ZIP compatibility (flat or data/*.json)
        for (const rel of extractedFiles) {
          const baseName = path.posix.basename(rel);
          const spec = specByArchiveName.get(baseName);
          if (!spec) continue;
          const stagedFile = path.resolve(extractDir, rel);
          const parsed = validateJsonFileContent(stagedFile, rel);
          restoredRecords += spec.countRecords(parsed);
          if (spec.id === 'auth' && !restoreUsers) continue;
          restorePlan.push({
            srcPath: stagedFile,
            destPath: spec.resolvePath(),
            specId: spec.id,
          });
        }
      }

      if (restorePlan.length === 0) {
        throw new BackupValidationError(
          'Nenhum dado compatível do Gerenciador de LXC foi encontrado neste backup.',
          400
        );
      }

      // Preserve current admin & active session if restoring auth.json
      let preservedCurrentAdmin = false;
      const warnings: string[] = [];
      const authItem = restorePlan.find((item) => item.specId === 'auth');
      if (authItem && restoreUsers) {
        const authCheck = ensureAdminAndSessionPreserved(
          authItem.srcPath,
          authItem.destPath,
          currentAdmin,
          currentSessionJti
        );
        preservedCurrentAdmin = authCheck.preservedCurrentAdmin;
        warnings.push(...authCheck.warnings);
      }

      // Handle backup-config.json restore:
      // 1) Encrypted backup with portableSecretsEnc -> decrypt in RAM and re-encrypt with destination master key
      // 2) Unencrypted backup (scrubbed) -> preserve existing destination secrets
      const backupCfgItem = restorePlan.find((item) => item.specId === 'backup-config');
      if (backupCfgItem) {
        const liveCfg = readConfigFile();
        const rawIncoming = validateJsonFileContent(
          backupCfgItem.srcPath,
          'backup-config.json'
        ) as Partial<StoredBackupConfigFile>;
        const incoming = mergeConfigWithDefaults(rawIncoming);

        const reencryptOrFallback = (
          portablePlaintext: string | undefined,
          incomingEnc: string,
          liveEnc: string
        ): string => {
          if (portablePlaintext && portablePlaintext.trim()) {
            return encryptSecretAtRest(portablePlaintext);
          }
          if (incomingEnc) {
            // If encrypted under same server key, re-encrypt cleanly; if undecryptable on new host, keep live fallback
            const dec = decryptSecretAtRest(incomingEnc);
            if (dec) return encryptSecretAtRest(dec);
          }
          return liveEnc;
        };

        const portable =
          encrypted && password && typeof rawIncoming.portableSecretsEnc === 'string'
            ? decryptPortableSecretBundle<PortableBackupSecretsV1>(
                rawIncoming.portableSecretsEnc,
                password
              )
            : null;

        const restoredCfg: StoredBackupConfigFile = {
          ...incoming,
          schemaVersion: 1,
          remote: {
            ...incoming.remote,
            gdrive: {
              ...incoming.remote.gdrive,
              clientSecretEnc: reencryptOrFallback(
                portable?.gdrive?.clientSecret,
                incoming.remote.gdrive.clientSecretEnc,
                !encrypted ? liveCfg.remote.gdrive.clientSecretEnc : ''
              ),
              refreshTokenEnc: reencryptOrFallback(
                portable?.gdrive?.refreshToken,
                incoming.remote.gdrive.refreshTokenEnc,
                !encrypted ? liveCfg.remote.gdrive.refreshTokenEnc : ''
              ),
              serviceAccountJsonEnc: reencryptOrFallback(
                portable?.gdrive?.serviceAccountJson,
                incoming.remote.gdrive.serviceAccountJsonEnc,
                !encrypted ? liveCfg.remote.gdrive.serviceAccountJsonEnc : ''
              ),
            },
            onedrive: {
              ...incoming.remote.onedrive,
              clientSecretEnc: reencryptOrFallback(
                portable?.onedrive?.clientSecret,
                incoming.remote.onedrive.clientSecretEnc,
                !encrypted ? liveCfg.remote.onedrive.clientSecretEnc : ''
              ),
              refreshTokenEnc: reencryptOrFallback(
                portable?.onedrive?.refreshToken,
                incoming.remote.onedrive.refreshTokenEnc,
                !encrypted ? liveCfg.remote.onedrive.refreshTokenEnc : ''
              ),
            },
            dropbox: {
              ...incoming.remote.dropbox,
              appSecretEnc: reencryptOrFallback(
                portable?.dropbox?.appSecret,
                incoming.remote.dropbox.appSecretEnc,
                !encrypted ? liveCfg.remote.dropbox.appSecretEnc : ''
              ),
              refreshTokenEnc: reencryptOrFallback(
                portable?.dropbox?.refreshToken,
                incoming.remote.dropbox.refreshTokenEnc,
                !encrypted ? liveCfg.remote.dropbox.refreshTokenEnc : ''
              ),
              accessTokenEnc: reencryptOrFallback(
                portable?.dropbox?.accessToken,
                incoming.remote.dropbox.accessTokenEnc,
                !encrypted ? liveCfg.remote.dropbox.accessTokenEnc : ''
              ),
            },
            mega: {
              ...incoming.remote.mega,
              s4SecretAccessKeyEnc: reencryptOrFallback(
                portable?.mega?.s4SecretAccessKey,
                incoming.remote.mega.s4SecretAccessKeyEnc,
                !encrypted ? liveCfg.remote.mega.s4SecretAccessKeyEnc : ''
              ),
              webdavPasswordEnc: reencryptOrFallback(
                portable?.mega?.webdavPassword,
                incoming.remote.mega.webdavPasswordEnc,
                !encrypted ? liveCfg.remote.mega.webdavPasswordEnc : ''
              ),
            },
            s3: {
              ...incoming.remote.s3,
              secretAccessKeyEnc: reencryptOrFallback(
                portable?.s3?.secretAccessKey,
                incoming.remote.s3.secretAccessKeyEnc,
                !encrypted ? liveCfg.remote.s3.secretAccessKeyEnc : ''
              ),
            },
            webdav: {
              ...incoming.remote.webdav,
              passwordEnc: reencryptOrFallback(
                portable?.webdav?.password,
                incoming.remote.webdav.passwordEnc,
                !encrypted ? liveCfg.remote.webdav.passwordEnc : ''
              ),
            },
            http: {
              ...incoming.remote.http,
              bearerTokenEnc: reencryptOrFallback(
                portable?.http?.bearerToken,
                incoming.remote.http.bearerTokenEnc,
                !encrypted ? liveCfg.remote.http.bearerTokenEnc : ''
              ),
            },
          },
          schedule: {
            ...incoming.schedule,
            defaultPasswordEnc: reencryptOrFallback(
              portable?.schedule?.defaultPassword,
              incoming.schedule.defaultPasswordEnc,
              !encrypted ? liveCfg.schedule.defaultPasswordEnc : ''
            ),
          },
        };
        delete restoredCfg.portableSecretsEnc;

        fs.writeFileSync(backupCfgItem.srcPath, JSON.stringify(restoredCfg, null, 2) + '\n', {
          encoding: 'utf-8',
          mode: 0o600,
        });
      }

      // Snapshot current live files for automatic rollback on any write failure
      const rollbackMap: Array<{ destPath: string; existed: boolean; backupPath: string }> = [];
      for (let i = 0; i < restorePlan.length; i += 1) {
        const item = restorePlan[i];
        const backupPath = path.join(rollbackDir, `rb_${i}`);
        const existed = fs.existsSync(item.destPath);
        if (existed) {
          fs.copyFileSync(item.destPath, backupPath);
        }
        rollbackMap.push({ destPath: item.destPath, existed, backupPath });
      }

      // Atomic swap with automatic rollback
      try {
        for (const item of restorePlan) {
          writeFileAtomicallyFromSource(item.srcPath, item.destPath);
        }
      } catch (swapErr) {
        for (const rb of rollbackMap) {
          try {
            if (rb.existed && fs.existsSync(rb.backupPath)) {
              writeFileAtomicallyFromSource(rb.backupPath, rb.destPath);
            } else if (!rb.existed && fs.existsSync(rb.destPath)) {
              fs.unlinkSync(rb.destPath);
            }
          } catch {
            // Best-effort rollback per file
          }
        }
        throw new BackupValidationError(
          `Erro durante a troca atômica dos arquivos; o estado anterior foi restaurado automaticamente (${swapErr instanceof Error ? swapErr.message : String(swapErr)}).`,
          500
        );
      }

      // Success: clean up uploaded temp file now
      if (uploadSessionToClean) {
        try {
          if (fs.existsSync(uploadSessionToClean.tempPath)) {
            fs.unlinkSync(uploadSessionToClean.tempPath);
          }
        } catch {
          // ignore
        }
        restoreUploads.delete(uploadSessionToClean.uploadId);
      }

      const durationMs = Date.now() - startedAt;
      recordHistory({
        trigger: 'manual',
        action: 'restore',
        filename: sourceLabel,
        sizeBytes: fs.existsSync(sourcePath) ? fs.statSync(sourcePath).size : null,
        durationMs,
        destination: 'Sistema local (troca atômica)',
        encrypted,
        status: 'success',
        message: `Restauração concluída (${restorePlan.length} arquivos, ${restoredRecords} registros, ${restoreUsers ? 'usuários restaurados' : 'usuários atuais mantidos'}).`,
      });

      systemLogService.record({
        level: 'info',
        category: 'security',
        source: 'backupService.executeRestore',
        message: `Backup "${sourceLabel}" restaurado por ${currentAdmin.username} (${restorePlan.length} arquivos).`,
      });

      return {
        restoredFiles: restorePlan.length,
        restoredRecords,
        usersRestored: restoreUsers && Boolean(authItem),
        preservedCurrentAdmin,
        manifestVersion,
        warnings,
        durationMs,
      };
    } catch (err) {
      // IMPORTANT: On wrong password, keep upload temp file so user can immediately retry without re-uploading!
      if (!(err instanceof BackupWrongPasswordError)) {
        const msg = err instanceof Error ? err.message : String(err);
        recordHistory({
          trigger: 'manual',
          action: 'restore',
          filename: sourceLabel || null,
          sizeBytes: null,
          durationMs: Date.now() - startedAt,
          destination: 'Sistema local',
          encrypted,
          status: 'error',
          message: msg,
        });
      }
      throw err;
    } finally {
      try {
        fs.rmSync(workDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  },

  // -------------------------------------------------------------------------
  // Cloud / Remote Destination Management
  // -------------------------------------------------------------------------

  async updateRemoteConfig(
    payload: UpdateBackupRemoteConfigPayload
  ): Promise<BackupRemoteConfigPublic> {
    const cfg = readConfigFile();
    const next = await buildValidatedRemoteConfig(cfg.remote, payload, true);
    cfg.remote = next;
    writeConfigFileAtomic(cfg);
    return toPublicRemoteConfig(cfg.remote);
  },

  async testRemoteConfig(overridePayload?: UpdateBackupRemoteConfigPayload): Promise<string> {
    const startedAt = Date.now();
    const cfg = readConfigFile();
    const candidate = overridePayload
      ? await buildValidatedRemoteConfig(cfg.remote, overridePayload, false)
      : cfg.remote;

    const resolved = resolveRemoteSecrets(candidate);
    try {
      const msg = await testRemoteDestination(resolved);
      recordHistory({
        trigger: 'cloud-manual',
        action: 'test',
        filename: null,
        sizeBytes: null,
        durationMs: Date.now() - startedAt,
        destination: resolved.type.toUpperCase(),
        encrypted: false,
        status: 'success',
        message: msg,
      });
      return msg;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      recordHistory({
        trigger: 'cloud-manual',
        action: 'test',
        filename: null,
        sizeBytes: null,
        durationMs: Date.now() - startedAt,
        destination: resolved.type.toUpperCase(),
        encrypted: false,
        status: 'error',
        message: msg,
      });
      throw err;
    }
  },

  async uploadBackupNow(): Promise<{
    filename: string;
    sizeBytes: number;
    destination: string;
    encrypted: boolean;
    prunedCount: number;
    durationMs: number;
  }> {
    const startedAt = Date.now();
    const cfg = readConfigFile();
    if (cfg.remote.type === 'none') {
      throw new BackupValidationError('Configure e salve um destino remoto antes de enviar.', 400);
    }

    const encryptionMode: BackupEncryptionMode =
      cfg.schedule.encryptByDefault && cfg.schedule.defaultPasswordEnc ? 'server-default' : 'none';
    const { encrypted, password } = resolveEncryptionPassword(encryptionMode, undefined, cfg);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glxc-cloud-up-'));
    const filename = buildBackupFilename(encrypted);
    const archivePath = path.join(tmpDir, filename);
    const snapshot = await createConsistentSnapshot(encrypted, password);

    try {
      const ws = fs.createWriteStream(archivePath, {
        mode: 0o600,
        highWaterMark: BACKUP_STREAM_CHUNK_SIZE,
      });
      await streamSnapshotToOutput(snapshot, ws, password);
      const stat = fs.statSync(archivePath);

      const resolvedRemote = resolveRemoteSecrets(cfg.remote);
      const uploaded = await uploadBackupToRemote(resolvedRemote, archivePath, filename);
      const durationMs = Date.now() - startedAt;

      recordHistory({
        trigger: 'cloud-manual',
        action: 'cloud-upload',
        filename,
        sizeBytes: stat.size,
        durationMs,
        destination: uploaded.destination,
        encrypted,
        status: 'success',
        message: `Backup enviado para ${uploaded.destination}${uploaded.prunedCount > 0 ? ` (${uploaded.prunedCount} antiga(s) limpa(s))` : ''}.`,
      });

      return {
        filename,
        sizeBytes: stat.size,
        destination: uploaded.destination,
        encrypted,
        prunedCount: uploaded.prunedCount,
        durationMs,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      recordHistory({
        trigger: 'cloud-manual',
        action: 'cloud-upload',
        filename,
        sizeBytes: null,
        durationMs: Date.now() - startedAt,
        destination: cfg.remote.type.toUpperCase(),
        encrypted,
        status: 'error',
        message: msg,
      });
      throw err;
    } finally {
      snapshot.cleanup();
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  },

  // -------------------------------------------------------------------------
  // Schedule & Local Retention Management
  // -------------------------------------------------------------------------

  updateScheduleConfig(payload: UpdateBackupSchedulePayload): BackupScheduleConfigPublic {
    const cfg = readConfigFile();
    const next: StoredScheduleConfig = {
      ...cfg.schedule,
      updatedAt: new Date().toISOString(),
    };

    if (typeof payload.enabled === 'boolean') next.enabled = payload.enabled;
    if (payload.frequency && ['daily', 'weekly', 'interval'].includes(payload.frequency)) {
      next.frequency = payload.frequency;
    }
    if (payload.timeOfDay !== undefined) {
      const { hour, minute } = parseTimeOfDay(payload.timeOfDay);
      next.timeOfDay = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
    }
    if (Array.isArray(payload.weekdays)) {
      const cleaned = Array.from(
        new Set(payload.weekdays.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))
      ).sort((a, b) => a - b);
      if (next.frequency === 'weekly' && cleaned.length === 0) {
        throw new BackupValidationError('Selecione ao menos um dia da semana para o backup semanal.', 400);
      }
      next.weekdays = cleaned;
    }
    if (payload.intervalHours !== undefined) {
      const hrs = Math.round(Number(payload.intervalHours));
      if (!Number.isInteger(hrs) || hrs < 1 || hrs > 168) {
        throw new BackupValidationError('O intervalo em horas deve ser entre 1 e 168 horas.', 400);
      }
      next.intervalHours = hrs;
    }
    if (payload.keepLocalCount !== undefined) {
      const keep = Math.round(Number(payload.keepLocalCount));
      if (!Number.isInteger(keep) || keep < 1 || keep > 100) {
        throw new BackupValidationError('A quantidade de cópias locais mantidas deve ser entre 1 e 100.', 400);
      }
      next.keepLocalCount = keep;
    }
    if (typeof payload.encryptByDefault === 'boolean') {
      next.encryptByDefault = payload.encryptByDefault;
    }
    if (payload.clearDefaultPassword) {
      next.defaultPasswordEnc = '';
    } else if (payload.defaultPassword !== undefined && payload.defaultPassword.trim()) {
      const pwd = payload.defaultPassword.trim();
      if (pwd.length < 6) {
        throw new BackupValidationError('A senha padrão de criptografia deve ter ao menos 6 caracteres.', 400);
      }
      next.defaultPasswordEnc = encryptSecretAtRest(pwd);
    }
    if (typeof payload.uploadToRemote === 'boolean') {
      next.uploadToRemote = payload.uploadToRemote;
    }

    next.nextRunAt = computeNextRunIso(next, new Date());
    cfg.schedule = next;
    writeConfigFileAtomic(cfg);

    if (next.keepLocalCount > 0) {
      pruneLocalBackups(next.keepLocalCount);
    }

    return toPublicScheduleConfig(next);
  },

  async runScheduleNow(): Promise<{ copy: LocalBackupCopy; remoteMessage: string | null }> {
    return runScheduledBackupJob('local-manual');
  },

  clearHistory(): void {
    const cfg = readConfigFile();
    cfg.history = [];
    writeConfigFileAtomic(cfg);
  },

  // Internal shared helpers for containerBackupService
  getLocalBackupBaseDir(): string {
    return resolveLocalBackupDir();
  },

  getDefaultEncryptionPassword(): string | null {
    const cfg = readConfigFile();
    if (!cfg.schedule.defaultPasswordEnc) return null;
    return decryptSecretAtRest(cfg.schedule.defaultPasswordEnc) || null;
  },

  getResolvedRemoteDestination(): ReturnType<typeof resolveRemoteSecrets> | null {
    const cfg = readConfigFile();
    if (cfg.remote.type === 'none') return null;
    return resolveRemoteSecrets(cfg.remote);
  },

  recordExternalHistory(entry: Omit<BackupHistoryEntry, 'id' | 'timestamp'>): void {
    recordHistory(entry);
  },

  getRestoreUpload(uploadId: string): RestoreUploadSession | null {
    pruneTransientState();
    const session = restoreUploads.get(uploadId);
    if (!session || !fs.existsSync(session.tempPath)) return null;
    return session;
  },

  consumeRestoreUpload(uploadId: string): void {
    const session = restoreUploads.get(uploadId);
    if (!session) return;
    try {
      if (fs.existsSync(session.tempPath)) fs.unlinkSync(session.tempPath);
    } catch {
      // ignore
    }
    restoreUploads.delete(uploadId);
  },
};

export { BackupCryptoError, BackupRemoteError, BackupWrongPasswordError };
