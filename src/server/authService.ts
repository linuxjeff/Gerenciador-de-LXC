import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AuthPingResponse,
  AuthSessionResponse,
  AuthStatusResponse,
  AuthUser,
  CreateUserPayload,
  EffectiveSessionPolicy,
  GlobalSessionPolicy,
  LoginResponse,
  ManagedUser,
  PasswordChangeReason,
  SessionPolicyOverviewResponse,
  SessionTerminationCode,
  TwoFactorBackupCodesResponse,
  TwoFactorSetupInitResponse,
  UpdateGlobalSessionPolicyPayload,
  UpdateUserPayload,
  UpdateUserSessionPolicyPayload,
  UserPermissions,
} from '../types/lxc.ts';
import {
  DEFAULT_PASSWORD_MAX_AGE_DAYS,
  computePasswordExpiry,
  evaluateStrongPassword,
  normalizePasswordMaxAgeDays,
} from '../utils/passwordPolicy.ts';
import {
  EMPTY_PERMISSIONS,
  FULL_ADMIN_PERMISSIONS,
  normalizePermissions,
} from '../utils/permissions.ts';
import { sessionStore } from './sessionStore.ts';
import { systemLogService } from './systemLogService.ts';
import {
  buildOtpAuthUri,
  formatBase32Secret,
  generateBackupCodes,
  generateTotpSecret,
  hashBackupCode,
  normalizeBackupCode,
  verifyBackupCodeHash,
  verifyTotpCode,
} from './totp.ts';

interface LegacyStoredAuthRecordV1 {
  username: string;
  salt: string;
  passwordHash: string;
  createdAt?: string;
  updatedAt?: string;
}

interface StoredBackupCode {
  salt: string;
  hash: string;
}

interface StoredUserRecord {
  id: string;
  username: string;
  displayName: string;
  salt: string;
  passwordHash: string;
  isPrimaryAdmin: boolean;
  enabled: boolean;
  allowedContainers: string[] | null;
  mustChangePassword: boolean;
  passwordMaxAgeDays: number;
  passwordChangedAt: string;
  twoFactorEnabled: boolean;
  twoFactorSecret: string | null;
  twoFactorEnabledAt: string | null;
  twoFactorBackupCodes: StoredBackupCode[];
  twoFactorRemindAfter: string | null;
  twoFactorLastCounter: number | null;
  sessionIdleTimeoutMinutes: number | null;
  maxConcurrentSessions: number | null;
  permissions: UserPermissions;
  tokenInvalidBefore: number;
  createdAt: string;
  updatedAt: string;
}

interface StoredAuthFileV6 {
  schemaVersion: 6;
  sessionPolicy: GlobalSessionPolicy;
  users: StoredUserRecord[];
}

interface SessionTokenPayload {
  sub: string;
  uid: string;
  jti: string;
  iat: number;
  exp: number;
}

interface WsTicketEntry {
  username: string;
  sessionJti: string;
  expiresAt: number;
}

export interface SessionClientMeta {
  ip?: string;
  userAgent?: string;
}

export type VerifyTokenResult =
  | {
      ok: true;
      user: AuthUser;
      jti: string;
      lastActivityAt: number;
    }
  | {
      ok: false;
      code: SessionTerminationCode;
      message: string;
    };

interface PendingTwoFactorLogin {
  userId: string;
  username: string;
  displayName: string;
  expiresAt: number;
  attempts: number;
}

interface PendingTwoFactorSetup {
  secret: string;
  otpAuthUri: string;
  issuer: string;
  accountName: string;
  expiresAt: number;
}

const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const SESSION_SWEEPER_INTERVAL_MS = 30 * 1000;
const DEFAULT_IDLE_TIMEOUT_MINUTES = 60;
const MIN_IDLE_TIMEOUT_MINUTES = 5;
const MAX_IDLE_TIMEOUT_MINUTES = 720;
const DEFAULT_MAX_CONCURRENT_SESSIONS = 3;
const MIN_CONCURRENT_SESSIONS = 1;
const MAX_CONCURRENT_SESSIONS = 20;
const WS_TICKET_TTL_MS = 30 * 1000;
const TWO_FACTOR_CHALLENGE_TTL_MS = 5 * 60 * 1000;
const TWO_FACTOR_SETUP_TTL_MS = 10 * 60 * 1000;
const TWO_FACTOR_MAX_CHALLENGE_ATTEMPTS = 5;
const TWO_FACTOR_ISSUER = 'Gerenciador LXC';
const RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000;
const RATE_LIMIT_MAX_FAILURES = 10;
const USERNAME_REGEX = /^[a-zA-Z0-9._-]{3,32}$/;
const CONTAINER_NAME_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/;
const BASE32_SECRET_REGEX = /^[A-Z2-7]{16,128}$/;
const ENV_ADMIN_ID = 'env-admin';

const SESSION_SECRET =
  process.env.LXC_SESSION_SECRET && process.env.LXC_SESSION_SECRET.trim().length >= 16
    ? process.env.LXC_SESSION_SECRET.trim()
    : crypto.randomBytes(32).toString('hex');

const revokedJtis = new Map<string, number>();
const wsTickets = new Map<string, WsTicketEntry>();
const loginFailures = new Map<string, number[]>();
const pendingTwoFactorLogins = new Map<string, PendingTwoFactorLogin>();
const pendingTwoFactorSetups = new Map<string, PendingTwoFactorSetup>();
let sweeperTimer: NodeJS.Timeout | null = null;

// Stat-validated in-memory cache for auth.json (avoids synchronous disk reads on every API call
// while staying 100% consistent if auth.json is restored or modified externally on disk)
let authStoreCache: {
  filePath: string;
  mtimeMs: number;
  size: number;
  store: StoredAuthFileV6;
} | null = null;

// Fixed dummy salt/hash used to equalize scrypt timing when username does not exist
const DUMMY_LOGIN_SALT = '00112233445566778899aabbccddeeff';
const DUMMY_LOGIN_HASH = crypto.scryptSync('dummy-timing-equalizer', DUMMY_LOGIN_SALT, 64).toString('hex');

export class AuthError extends Error {
  statusCode: number;

  constructor(message: string, statusCode = 401) {
    super(message);
    this.name = 'AuthError';
    this.statusCode = statusCode;
  }
}

function resolveAuthFilePath(): string {
  const custom = process.env.LXC_AUTH_FILE?.trim();
  if (custom) {
    return path.resolve(custom);
  }
  if (fs.existsSync('/etc/gerenciador-lxc')) {
    return '/etc/gerenciador-lxc/auth.json';
  }
  return path.resolve(process.cwd(), '.lxc-auth.json');
}

function getEnvCredentials(): { username: string; password: string } | null {
  const envPassword = process.env.LXC_ADMIN_PASSWORD;
  if (!envPassword || envPassword.length === 0) {
    return null;
  }
  const envUser = (process.env.LXC_ADMIN_USER || 'admin').trim() || 'admin';
  return { username: envUser, password: envPassword };
}

function defaultGlobalSessionPolicy(): GlobalSessionPolicy {
  return {
    sessionIdleTimeoutMinutes: DEFAULT_IDLE_TIMEOUT_MINUTES,
    maxConcurrentSessions: DEFAULT_MAX_CONCURRENT_SESSIONS,
    updatedAt: new Date().toISOString(),
    updatedBy: null,
  };
}

function isValidIdleTimeoutValue(val: unknown): val is number {
  return (
    typeof val === 'number' &&
    Number.isInteger(val) &&
    (val === 0 || (val >= MIN_IDLE_TIMEOUT_MINUTES && val <= MAX_IDLE_TIMEOUT_MINUTES))
  );
}

function isValidMaxConcurrentValue(val: unknown): val is number {
  return (
    typeof val === 'number' &&
    Number.isInteger(val) &&
    (val === 0 || (val >= MIN_CONCURRENT_SESSIONS && val <= MAX_CONCURRENT_SESSIONS))
  );
}

function validateIdleTimeout(raw: unknown, allowNull: boolean): number | null {
  if (allowNull && (raw === null || raw === undefined)) {
    return null;
  }
  if (!isValidIdleTimeoutValue(raw)) {
    throw new AuthError(
      `O tempo de inatividade deve ser 0 (desativado) ou um número inteiro entre ${MIN_IDLE_TIMEOUT_MINUTES} e ${MAX_IDLE_TIMEOUT_MINUTES} minutos.`,
      400
    );
  }
  return raw;
}

function validateMaxConcurrentSessions(raw: unknown, allowNull: boolean): number | null {
  if (allowNull && (raw === null || raw === undefined)) {
    return null;
  }
  if (!isValidMaxConcurrentValue(raw)) {
    throw new AuthError(
      `O limite de sessões simultâneas deve ser 0 (ilimitado) ou um número inteiro entre ${MIN_CONCURRENT_SESSIONS} e ${MAX_CONCURRENT_SESSIONS}.`,
      400
    );
  }
  return raw;
}

function sanitizeStoredSessionPolicy(raw: unknown): GlobalSessionPolicy {
  const defaults = defaultGlobalSessionPolicy();
  if (!raw || typeof raw !== 'object') {
    return defaults;
  }
  const candidate = raw as Partial<GlobalSessionPolicy>;
  return {
    sessionIdleTimeoutMinutes: isValidIdleTimeoutValue(candidate.sessionIdleTimeoutMinutes)
      ? candidate.sessionIdleTimeoutMinutes
      : defaults.sessionIdleTimeoutMinutes,
    maxConcurrentSessions: isValidMaxConcurrentValue(candidate.maxConcurrentSessions)
      ? candidate.maxConcurrentSessions
      : defaults.maxConcurrentSessions,
    updatedAt:
      typeof candidate.updatedAt === 'string' && candidate.updatedAt
        ? candidate.updatedAt
        : defaults.updatedAt,
    updatedBy: typeof candidate.updatedBy === 'string' && candidate.updatedBy ? candidate.updatedBy : null,
  };
}

function computeEffectiveSessionPolicy(
  userIdle: number | null,
  userMax: number | null,
  globalPolicy: GlobalSessionPolicy
): EffectiveSessionPolicy {
  const idleTimeoutIsCustom = userIdle !== null;
  const maxConcurrentIsCustom = userMax !== null;
  return {
    sessionIdleTimeoutMinutes: idleTimeoutIsCustom
      ? userIdle
      : globalPolicy.sessionIdleTimeoutMinutes,
    maxConcurrentSessions: maxConcurrentIsCustom
      ? userMax
      : globalPolicy.maxConcurrentSessions,
    idleTimeoutIsCustom,
    maxConcurrentIsCustom,
  };
}

function getEffectiveGlobalPolicy(store?: StoredAuthFileV6 | null): GlobalSessionPolicy {
  if (store?.sessionPolicy) {
    return store.sessionPolicy;
  }
  return defaultGlobalSessionPolicy();
}

function makeEnvAuthUser(username: string, globalPolicy: GlobalSessionPolicy): AuthUser {
  const nowIso = new Date().toISOString();
  return {
    id: ENV_ADMIN_ID,
    username,
    displayName: 'Administrador (Ambiente)',
    isPrimaryAdmin: true,
    envManaged: true,
    allowedContainers: null,
    mustChangePassword: false,
    passwordMaxAgeDays: 0,
    passwordChangedAt: nowIso,
    passwordExpiresAt: null,
    passwordExpired: false,
    passwordChangeRequired: false,
    passwordChangeReason: null,
    twoFactorEnabled: false,
    twoFactorEnabledAt: null,
    twoFactorBackupCodesRemaining: 0,
    twoFactorRemindAfter: null,
    sessionIdleTimeoutMinutes: null,
    maxConcurrentSessions: null,
    effectiveSessionPolicy: computeEffectiveSessionPolicy(null, null, globalPolicy),
    activeSessionsCount: sessionStore.countActiveSessionsForUser(ENV_ADMIN_ID),
    permissions: { ...FULL_ADMIN_PERMISSIONS },
  };
}

function normalizeAllowedContainers(raw: unknown): string[] | null {
  if (raw === null || raw === undefined) return null;
  if (!Array.isArray(raw)) {
    throw new AuthError('Lista de contêineres permitidos inválida.', 400);
  }
  const unique = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    if (!CONTAINER_NAME_REGEX.test(trimmed)) {
      throw new AuthError(`Nome de contêiner inválido no escopo do usuário: "${trimmed}".`, 400);
    }
    unique.add(trimmed);
  }
  if (unique.size === 0) {
    return null;
  }
  return Array.from(unique);
}

function toAuthUser(record: StoredUserRecord, globalPolicy: GlobalSessionPolicy): AuthUser {
  const expiry = computePasswordExpiry(record.passwordChangedAt, record.passwordMaxAgeDays);
  const passwordChangeRequired = Boolean(record.mustChangePassword || expiry.expired);
  const passwordChangeReason: PasswordChangeReason = record.mustChangePassword
    ? 'first-login'
    : expiry.expired
      ? 'expired'
      : null;

  return {
    id: record.id,
    username: record.username,
    displayName: record.displayName || record.username,
    isPrimaryAdmin: record.isPrimaryAdmin,
    envManaged: false,
    allowedContainers: record.allowedContainers ? [...record.allowedContainers] : null,
    mustChangePassword: record.mustChangePassword,
    passwordMaxAgeDays: record.passwordMaxAgeDays,
    passwordChangedAt: record.passwordChangedAt,
    passwordExpiresAt: expiry.expiresAt,
    passwordExpired: expiry.expired,
    passwordChangeRequired,
    passwordChangeReason,
    twoFactorEnabled: Boolean(record.twoFactorEnabled && record.twoFactorSecret),
    twoFactorEnabledAt: record.twoFactorEnabled ? record.twoFactorEnabledAt : null,
    twoFactorBackupCodesRemaining: record.twoFactorEnabled
      ? record.twoFactorBackupCodes.length
      : 0,
    twoFactorRemindAfter: record.twoFactorRemindAfter ?? null,
    sessionIdleTimeoutMinutes: record.sessionIdleTimeoutMinutes,
    maxConcurrentSessions: record.maxConcurrentSessions,
    effectiveSessionPolicy: computeEffectiveSessionPolicy(
      record.sessionIdleTimeoutMinutes,
      record.maxConcurrentSessions,
      globalPolicy
    ),
    activeSessionsCount: sessionStore.countActiveSessionsForUser(record.id),
    permissions: normalizePermissions(
      record.permissions,
      record.isPrimaryAdmin ? FULL_ADMIN_PERMISSIONS : EMPTY_PERMISSIONS
    ),
  };
}

function toManagedUser(record: StoredUserRecord, globalPolicy: GlobalSessionPolicy): ManagedUser {
  const expiry = computePasswordExpiry(record.passwordChangedAt, record.passwordMaxAgeDays);
  return {
    id: record.id,
    username: record.username,
    displayName: record.displayName || record.username,
    isPrimaryAdmin: record.isPrimaryAdmin,
    envManaged: false,
    enabled: record.enabled,
    allowedContainers: record.allowedContainers ? [...record.allowedContainers] : null,
    mustChangePassword: record.mustChangePassword,
    passwordMaxAgeDays: record.passwordMaxAgeDays,
    passwordChangedAt: record.passwordChangedAt,
    passwordExpiresAt: expiry.expiresAt,
    passwordExpired: expiry.expired,
    twoFactorEnabled: Boolean(record.twoFactorEnabled && record.twoFactorSecret),
    twoFactorEnabledAt: record.twoFactorEnabled ? record.twoFactorEnabledAt : null,
    sessionIdleTimeoutMinutes: record.sessionIdleTimeoutMinutes,
    maxConcurrentSessions: record.maxConcurrentSessions,
    effectiveSessionPolicy: computeEffectiveSessionPolicy(
      record.sessionIdleTimeoutMinutes,
      record.maxConcurrentSessions,
      globalPolicy
    ),
    activeSessionsCount: sessionStore.countActiveSessionsForUser(record.id),
    permissions: normalizePermissions(
      record.permissions,
      record.isPrimaryAdmin ? FULL_ADMIN_PERMISSIONS : EMPTY_PERMISSIONS
    ),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function writeStoreAtomic(store: StoredAuthFileV6, exclusive = false): void {
  const filePath = resolveAuthFilePath();
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const content = JSON.stringify(store, null, 2) + '\n';
  if (exclusive) {
    fs.writeFileSync(filePath, content, { encoding: 'utf-8', mode: 0o600, flag: 'wx' });
  } else {
    const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmpPath, content, { encoding: 'utf-8', mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  }
  try {
    const stat = fs.statSync(filePath);
    authStoreCache = {
      filePath,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      store: structuredClone(store),
    };
  } catch {
    authStoreCache = null;
  }
}

function sanitizeStoredUser(
  raw: Partial<StoredUserRecord>,
  fromLegacySchemaVersion: number
): StoredUserRecord | null {
  if (
    typeof raw.username !== 'string' ||
    typeof raw.salt !== 'string' ||
    typeof raw.passwordHash !== 'string' ||
    !raw.username.trim() ||
    !raw.salt ||
    !raw.passwordHash
  ) {
    return null;
  }

  const isPrimaryAdmin = Boolean(raw.isPrimaryAdmin);
  const nowIso = new Date().toISOString();
  const createdAt = typeof raw.createdAt === 'string' && raw.createdAt ? raw.createdAt : nowIso;
  const updatedAt = typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : nowIso;

  const rawPerms = (raw.permissions ?? {}) as Partial<Record<string, unknown>>;
  const normalizedPerms = normalizePermissions(
    rawPerms,
    isPrimaryAdmin ? FULL_ADMIN_PERMISSIONS : EMPTY_PERMISSIONS
  );

  // Backfill new v3 firewall permissions cleanly when upgrading from v2 (v1.1.0)
  if (fromLegacySchemaVersion < 3) {
    if (typeof rawPerms.firewallManage !== 'boolean') {
      normalizedPerms.firewallManage = Boolean(
        isPrimaryAdmin || normalizedPerms.usersManage || normalizedPerms.containersConfig
      );
    }
    if (typeof rawPerms.firewallView !== 'boolean') {
      normalizedPerms.firewallView = Boolean(
        normalizedPerms.firewallManage || normalizedPerms.containersView
      );
    }
  }

  // Backfill new v4 Docker permissions cleanly when upgrading from v1/v2/v3 (v1.0.0..v1.2.0)
  // Admins receive full Docker access automatically; non-admin users stay opted-out until granted.
  if (fromLegacySchemaVersion < 4) {
    const isAdmin = Boolean(isPrimaryAdmin || normalizedPerms.usersManage);
    if (typeof rawPerms.dockerConfig !== 'boolean') {
      normalizedPerms.dockerConfig = isAdmin;
    }
    if (typeof rawPerms.dockerManage !== 'boolean') {
      normalizedPerms.dockerManage = isAdmin;
    }
    if (typeof rawPerms.dockerTerminal !== 'boolean') {
      normalizedPerms.dockerTerminal = isAdmin;
    }
    if (typeof rawPerms.dockerView !== 'boolean') {
      normalizedPerms.dockerView = isAdmin;
    }
  }

  let allowedContainers: string[] | null = null;
  if (Array.isArray(raw.allowedContainers)) {
    const validNames = raw.allowedContainers
      .filter((x): x is string => typeof x === 'string' && CONTAINER_NAME_REGEX.test(x.trim()))
      .map((x) => x.trim());
    allowedContainers = validNames.length > 0 ? Array.from(new Set(validNames)) : null;
  }

  const validTwoFactorSecret =
    typeof raw.twoFactorSecret === 'string' &&
    BASE32_SECRET_REGEX.test(raw.twoFactorSecret.trim().toUpperCase())
      ? raw.twoFactorSecret.trim().toUpperCase()
      : null;
  const twoFactorEnabled = Boolean(raw.twoFactorEnabled && validTwoFactorSecret);
  const twoFactorBackupCodes: StoredBackupCode[] = Array.isArray(raw.twoFactorBackupCodes)
    ? raw.twoFactorBackupCodes
        .filter(
          (item): item is StoredBackupCode =>
            Boolean(item) &&
            typeof item.salt === 'string' &&
            item.salt.length > 0 &&
            typeof item.hash === 'string' &&
            item.hash.length > 0
        )
        .map((item) => ({ salt: item.salt, hash: item.hash }))
    : [];

  return {
    id:
      typeof raw.id === 'string' && raw.id.trim().length > 0
        ? raw.id.trim()
        : `usr_${crypto.randomBytes(8).toString('hex')}`,
    username: raw.username.trim(),
    displayName:
      typeof raw.displayName === 'string' && raw.displayName.trim().length > 0
        ? raw.displayName.trim().slice(0, 64)
        : raw.username.trim(),
    salt: raw.salt,
    passwordHash: raw.passwordHash,
    isPrimaryAdmin,
    enabled: raw.enabled !== false,
    allowedContainers,
    // Existing migrated accounts keep mustChangePassword=false unless explicitly set
    mustChangePassword: typeof raw.mustChangePassword === 'boolean' ? raw.mustChangePassword : false,
    passwordMaxAgeDays: normalizePasswordMaxAgeDays(
      raw.passwordMaxAgeDays,
      DEFAULT_PASSWORD_MAX_AGE_DAYS
    ),
    passwordChangedAt:
      typeof raw.passwordChangedAt === 'string' && raw.passwordChangedAt
        ? raw.passwordChangedAt
        : updatedAt,
    twoFactorEnabled,
    twoFactorSecret: twoFactorEnabled ? validTwoFactorSecret : null,
    twoFactorEnabledAt:
      twoFactorEnabled && typeof raw.twoFactorEnabledAt === 'string' && raw.twoFactorEnabledAt
        ? raw.twoFactorEnabledAt
        : null,
    twoFactorBackupCodes: twoFactorEnabled ? twoFactorBackupCodes : [],
    twoFactorRemindAfter:
      typeof raw.twoFactorRemindAfter === 'string' &&
      !Number.isNaN(Date.parse(raw.twoFactorRemindAfter))
        ? raw.twoFactorRemindAfter
        : null,
    twoFactorLastCounter:
      typeof raw.twoFactorLastCounter === 'number' && Number.isFinite(raw.twoFactorLastCounter)
        ? raw.twoFactorLastCounter
        : null,
    sessionIdleTimeoutMinutes: isValidIdleTimeoutValue(raw.sessionIdleTimeoutMinutes)
      ? raw.sessionIdleTimeoutMinutes
      : null,
    maxConcurrentSessions: isValidMaxConcurrentValue(raw.maxConcurrentSessions)
      ? raw.maxConcurrentSessions
      : null,
    permissions: normalizedPerms,
    tokenInvalidBefore:
      typeof raw.tokenInvalidBefore === 'number' && Number.isFinite(raw.tokenInvalidBefore)
        ? raw.tokenInvalidBefore
        : 0,
    createdAt,
    updatedAt,
  };
}

/**
 * Reads auth.json with automatic, zero-downtime migration from v1..v5 to v6 (Session & Idle Control).
 */
function readAuthStore(): StoredAuthFileV6 | null {
  const filePath = resolveAuthFilePath();
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch {
    authStoreCache = null;
    return null;
  }
  if (
    authStoreCache &&
    authStoreCache.filePath === filePath &&
    authStoreCache.mtimeMs === stat.mtimeMs &&
    authStoreCache.size === stat.size
  ) {
    return structuredClone(authStoreCache.store);
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    const parsed = JSON.parse(raw) as Partial<
      {
        schemaVersion?: number;
        sessionPolicy?: GlobalSessionPolicy;
        users?: Partial<StoredUserRecord>[];
      } & LegacyStoredAuthRecordV1
    >;

    // Schema v6 (current) or Schema v2/v3/v4/v5 -> auto-migrate to v6
    if (
      (parsed.schemaVersion === 6 ||
        parsed.schemaVersion === 5 ||
        parsed.schemaVersion === 4 ||
        parsed.schemaVersion === 3 ||
        parsed.schemaVersion === 2) &&
      Array.isArray(parsed.users)
    ) {
      const sourceVersion = parsed.schemaVersion;
      const users = parsed.users
        .map((entry) => sanitizeStoredUser(entry, sourceVersion))
        .filter((u): u is StoredUserRecord => u !== null);
      const sessionPolicy = sanitizeStoredSessionPolicy(parsed.sessionPolicy);
      if (users.length === 0 && !getEnvCredentials()) {
        authStoreCache = null;
        return null;
      }
      const store: StoredAuthFileV6 = { schemaVersion: 6, sessionPolicy, users };
      if (sourceVersion < 6) {
        try {
          writeStoreAtomic(store, false);
        } catch {
          // Keep migrated data in-memory even if directory is momentarily read-only
        }
      } else {
        authStoreCache = {
          filePath,
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          store: structuredClone(store),
        };
      }
      return store;
    }

    // Legacy Schema v1 (v1.0.0 single-admin object) -> auto-migrate preserving hash & salt
    if (
      typeof parsed.username === 'string' &&
      typeof parsed.salt === 'string' &&
      typeof parsed.passwordHash === 'string' &&
      parsed.username.length > 0 &&
      parsed.salt.length > 0 &&
      parsed.passwordHash.length > 0
    ) {
      const nowIso = new Date().toISOString();
      const createdAt = parsed.createdAt || nowIso;
      const updatedAt = parsed.updatedAt || nowIso;
      const migratedStore: StoredAuthFileV6 = {
        schemaVersion: 6,
        sessionPolicy: defaultGlobalSessionPolicy(),
        users: [
          {
            id: `usr_${crypto.randomBytes(8).toString('hex')}`,
            username: parsed.username.trim(),
            displayName: 'Administrador',
            salt: parsed.salt,
            passwordHash: parsed.passwordHash,
            isPrimaryAdmin: true,
            enabled: true,
            allowedContainers: null,
            mustChangePassword: false,
            passwordMaxAgeDays: DEFAULT_PASSWORD_MAX_AGE_DAYS,
            passwordChangedAt: updatedAt,
            twoFactorEnabled: false,
            twoFactorSecret: null,
            twoFactorEnabledAt: null,
            twoFactorBackupCodes: [],
            twoFactorRemindAfter: null,
            twoFactorLastCounter: null,
            sessionIdleTimeoutMinutes: null,
            maxConcurrentSessions: null,
            permissions: { ...FULL_ADMIN_PERMISSIONS },
            tokenInvalidBefore: 0,
            createdAt,
            updatedAt,
          },
        ],
      };
      try {
        writeStoreAtomic(migratedStore, false);
      } catch {
        // Keep migrated data in-memory
      }
      return migratedStore;
    }

    return null;
  } catch {
    return null;
  }
}

function hashPassword(password: string, salt: string): string {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}

function safeEqualText(a: string, b: string): boolean {
  const hashA = crypto.createHash('sha256').update(a, 'utf-8').digest();
  const hashB = crypto.createHash('sha256').update(b, 'utf-8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function verifyScryptPassword(password: string, salt: string, expectedHex: string): boolean {
  const actualBuf = crypto.scryptSync(password, salt, 64);
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

function validateUsername(usernameRaw: unknown): string {
  const username = typeof usernameRaw === 'string' ? usernameRaw.trim() : '';
  if (!USERNAME_REGEX.test(username)) {
    throw new AuthError(
      'O nome de usuário deve ter entre 3 e 32 caracteres (letras, números, ponto, hífen ou sublinhado).',
      400
    );
  }
  return username;
}

function validateStrongPassword(passwordRaw: unknown): string {
  const password = typeof passwordRaw === 'string' ? passwordRaw : '';
  const check = evaluateStrongPassword(password);
  if (!check.valid) {
    throw new AuthError(
      check.errorMessage ??
        'A senha deve ter no mínimo 8 caracteres com maiúscula, minúscula, número e símbolo.',
      400
    );
  }
  return password;
}

function validateDisplayName(raw: unknown, fallbackUsername: string): string {
  if (typeof raw !== 'string') return fallbackUsername;
  const trimmed = raw.trim().slice(0, 64);
  return trimmed || fallbackUsername;
}

function validatePasswordMaxAge(raw: unknown, fallback = DEFAULT_PASSWORD_MAX_AGE_DAYS): number {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const num = Number(raw);
  if (!Number.isFinite(num) || !Number.isInteger(num) || num < 0 || num > 3650) {
    throw new AuthError(
      'A vida útil da senha deve ser um número inteiro entre 0 (sem expiração) e 3650 dias.',
      400
    );
  }
  return num;
}

function signToken(
  user: AuthUser,
  meta?: SessionClientMeta
): { token: string; expiresAt: string; jti: string } {
  const now = Date.now();
  const exp = now + SESSION_TTL_MS;
  const jti = crypto.randomBytes(16).toString('hex');
  const payload: SessionTokenPayload = {
    sub: user.username,
    uid: user.id,
    jti,
    iat: now,
    exp,
  };
  const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf-8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(encodedPayload)
    .digest('base64url');

  sessionStore.registerSession({
    jti,
    userId: user.id,
    username: user.username,
    createdAt: now,
    lastActivityAt: now,
    expiresAt: exp,
    ip: meta?.ip || 'local',
    userAgent: meta?.userAgent || '',
  });

  // Immediately enforce concurrent session limit, preserving this freshly created session
  sessionStore.enforceConcurrentLimit(
    user.id,
    user.effectiveSessionPolicy.maxConcurrentSessions,
    jti
  );

  return {
    token: `${encodedPayload}.${sig}`,
    expiresAt: new Date(exp).toISOString(),
    jti,
  };
}

function parseSignedToken(token: string): SessionTokenPayload | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encodedPayload, providedSig] = parts;
  if (!encodedPayload || !providedSig) return null;

  const expectedSig = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(encodedPayload)
    .digest('base64url');

  const a = Buffer.from(providedSig, 'utf-8');
  const b = Buffer.from(expectedSig, 'utf-8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return null;
  }

  try {
    const parsed = JSON.parse(
      Buffer.from(encodedPayload, 'base64url').toString('utf-8')
    ) as Partial<SessionTokenPayload>;
    if (
      typeof parsed.sub !== 'string' ||
      typeof parsed.jti !== 'string' ||
      typeof parsed.iat !== 'number' ||
      typeof parsed.exp !== 'number'
    ) {
      return null;
    }
    return {
      sub: parsed.sub,
      uid: typeof parsed.uid === 'string' ? parsed.uid : '',
      jti: parsed.jti,
      iat: parsed.iat,
      exp: parsed.exp,
    };
  } catch {
    return null;
  }
}

function resolveLiveUserByUsername(username: string, tokenIssuedAt?: number): AuthUser | null {
  const store = readAuthStore();
  const globalPolicy = getEffectiveGlobalPolicy(store);
  const envCreds = getEnvCredentials();
  if (envCreds && safeEqualText(username, envCreds.username)) {
    return makeEnvAuthUser(envCreds.username, globalPolicy);
  }

  if (!store) return null;

  const matched = store.users.find(
    (u) => u.username.toLowerCase() === username.toLowerCase()
  );
  if (!matched || !matched.enabled) {
    return null;
  }
  if (typeof tokenIssuedAt === 'number' && tokenIssuedAt < matched.tokenInvalidBefore) {
    return null;
  }
  return toAuthUser(matched, globalPolicy);
}

function resolveEffectiveIdleMinutesForSession(userId: string, username: string): number {
  const store = readAuthStore();
  const globalPolicy = getEffectiveGlobalPolicy(store);
  if (userId === ENV_ADMIN_ID) {
    return globalPolicy.sessionIdleTimeoutMinutes;
  }
  const matched = store?.users.find(
    (u) => u.id === userId || u.username.toLowerCase() === username.toLowerCase()
  );
  if (!matched) {
    return globalPolicy.sessionIdleTimeoutMinutes;
  }
  return matched.sessionIdleTimeoutMinutes !== null
    ? matched.sessionIdleTimeoutMinutes
    : globalPolicy.sessionIdleTimeoutMinutes;
}

function resolveEffectiveMaxConcurrentForUserId(
  userId: string,
  store: StoredAuthFileV6 | null
): number {
  const globalPolicy = getEffectiveGlobalPolicy(store);
  if (userId === ENV_ADMIN_ID) {
    return globalPolicy.maxConcurrentSessions;
  }
  const matched = store?.users.find((u) => u.id === userId);
  if (!matched) {
    return globalPolicy.maxConcurrentSessions;
  }
  return matched.maxConcurrentSessions !== null
    ? matched.maxConcurrentSessions
    : globalPolicy.maxConcurrentSessions;
}

function countCustomSessionOverrides(store: StoredAuthFileV6 | null): number {
  if (!store) return 0;
  return store.users.filter(
    (u) => u.sessionIdleTimeoutMinutes !== null || u.maxConcurrentSessions !== null
  ).length;
}

function countActiveAdminManagers(users: StoredUserRecord[], excludeUserId?: string): number {
  let count = getEnvCredentials() ? 1 : 0;
  for (const user of users) {
    if (excludeUserId && user.id === excludeUserId) continue;
    if (user.enabled && user.permissions.usersManage && !user.allowedContainers) {
      count += 1;
    }
  }
  return count;
}

const MAX_TRACKED_RATE_LIMIT_KEYS = 10_000;

function pruneTransientMaps(): void {
  const now = Date.now();
  for (const [jti, exp] of revokedJtis.entries()) {
    if (exp <= now) revokedJtis.delete(jti);
  }
  for (const [ticket, entry] of wsTickets.entries()) {
    if (entry.expiresAt <= now) wsTickets.delete(ticket);
  }
  for (const [challengeToken, entry] of pendingTwoFactorLogins.entries()) {
    if (entry.expiresAt <= now) pendingTwoFactorLogins.delete(challengeToken);
  }
  for (const [userId, entry] of pendingTwoFactorSetups.entries()) {
    if (entry.expiresAt <= now) pendingTwoFactorSetups.delete(userId);
  }
  for (const [key, timestamps] of loginFailures.entries()) {
    const recent = timestamps.filter((ts) => now - ts < RATE_LIMIT_WINDOW_MS);
    if (recent.length === 0) {
      loginFailures.delete(key);
    } else if (recent.length !== timestamps.length) {
      loginFailures.set(key, recent);
    }
  }
}

function clearUserPendingTwoFactor(userId: string): void {
  pendingTwoFactorSetups.delete(userId);
  for (const [token, entry] of pendingTwoFactorLogins.entries()) {
    if (entry.userId === userId) {
      pendingTwoFactorLogins.delete(token);
    }
  }
}

function createHashedBackupCodes(count = 8): {
  plaintext: string[];
  hashed: StoredBackupCode[];
} {
  const plaintext = generateBackupCodes(count);
  const hashed: StoredBackupCode[] = plaintext.map((code) => {
    const normalized = normalizeBackupCode(code)!;
    const salt = crypto.randomBytes(16).toString('hex');
    return {
      salt,
      hash: hashBackupCode(normalized, salt),
    };
  });
  return { plaintext, hashed };
}

function tryConsumeBackupCode(
  record: StoredUserRecord,
  rawCode: unknown
): StoredBackupCode[] | null {
  const normalized = normalizeBackupCode(rawCode);
  if (!normalized || record.twoFactorBackupCodes.length === 0) {
    return null;
  }
  let matchedIndex = -1;
  for (let i = 0; i < record.twoFactorBackupCodes.length; i += 1) {
    const entry = record.twoFactorBackupCodes[i];
    if (verifyBackupCodeHash(normalized, entry.salt, entry.hash)) {
      matchedIndex = i;
    }
  }
  if (matchedIndex === -1) {
    return null;
  }
  return record.twoFactorBackupCodes.filter((_, idx) => idx !== matchedIndex);
}

function checkRateLimit(clientKey: string): void {
  const now = Date.now();
  const attempts = (loginFailures.get(clientKey) ?? []).filter(
    (ts) => now - ts < RATE_LIMIT_WINDOW_MS
  );
  if (attempts.length >= RATE_LIMIT_MAX_FAILURES) {
    throw new AuthError(
      'Muitas tentativas inválidas de login. Aguarde alguns minutos antes de tentar novamente.',
      429
    );
  }
  if (attempts.length > 0) {
    loginFailures.set(clientKey, attempts);
  } else {
    loginFailures.delete(clientKey);
  }
}

function recordFailure(clientKey: string): void {
  const now = Date.now();
  if (!loginFailures.has(clientKey) && loginFailures.size >= MAX_TRACKED_RATE_LIMIT_KEYS) {
    const oldestKey = loginFailures.keys().next().value;
    if (oldestKey !== undefined) {
      loginFailures.delete(oldestKey);
    }
  }
  const attempts = (loginFailures.get(clientKey) ?? []).filter(
    (ts) => now - ts < RATE_LIMIT_WINDOW_MS
  );
  attempts.push(now);
  loginFailures.set(clientKey, attempts);
}

function clearFailures(clientKey: string): void {
  loginFailures.delete(clientKey);
}

export function canAccessContainer(user: AuthUser, containerName: string): boolean {
  if (!user.allowedContainers || user.allowedContainers.length === 0) {
    return true;
  }
  return user.allowedContainers.includes(containerName);
}

export const authService = {
  startSessionSweeper(): void {
    if (sweeperTimer) return;
    const runSweep = () => {
      try {
        pruneTransientMaps();
        sessionStore.sweepExpiredSessions((userId, username) =>
          resolveEffectiveIdleMinutesForSession(userId, username)
        );
      } catch {
        // Never allow background sweep failures to crash the server
      }
    };
    runSweep();
    sweeperTimer = setInterval(runSweep, SESSION_SWEEPER_INTERVAL_MS);
    sweeperTimer.unref();
  },

  stopSessionSweeper(): void {
    if (sweeperTimer) {
      clearInterval(sweeperTimer);
      sweeperTimer = null;
    }
  },

  resolveLiveUserById(userId: string): AuthUser | null {
    const store = readAuthStore();
    const globalPolicy = getEffectiveGlobalPolicy(store);
    const envCreds = getEnvCredentials();
    if (userId === ENV_ADMIN_ID && envCreds) {
      return makeEnvAuthUser(envCreds.username, globalPolicy);
    }
    const matched = store?.users.find((u) => u.id === userId);
    if (!matched || !matched.enabled) return null;
    return toAuthUser(matched, globalPolicy);
  },

  verifyBearerTokenDetailed(
    bearerToken: string | null,
    options?: { touchActivity?: boolean; forceTouch?: boolean }
  ): VerifyTokenResult {
    if (!bearerToken) {
      return {
        ok: false,
        code: 'SESSION_REVOKED',
        message: 'Autenticação necessária.',
      };
    }

    const parsed = parseSignedToken(bearerToken);
    if (!parsed) {
      return {
        ok: false,
        code: 'SESSION_REVOKED',
        message: 'Sessão inválida. Faça login novamente.',
      };
    }

    const now = Date.now();
    const recordedReason = sessionStore.getTerminationReason(parsed.jti);
    if (recordedReason) {
      return {
        ok: false,
        code: recordedReason.code,
        message: recordedReason.message,
      };
    }

    if (revokedJtis.has(parsed.jti)) {
      return {
        ok: false,
        code: 'SESSION_REVOKED',
        message: 'Sua sessão foi encerrada. Faça login novamente.',
      };
    }

    if (parsed.exp <= now) {
      const msg = 'Sua sessão atingiu o tempo máximo de validade. Faça login novamente.';
      sessionStore.terminateSession(parsed.jti, 'SESSION_EXPIRED', msg, true);
      return {
        ok: false,
        code: 'SESSION_EXPIRED',
        message: msg,
      };
    }

    const liveUser = resolveLiveUserByUsername(parsed.sub, parsed.iat);
    if (!liveUser) {
      const msg = 'Sua sessão não é mais válida. Faça login novamente.';
      sessionStore.terminateSession(parsed.jti, 'SESSION_REVOKED', msg, true);
      return {
        ok: false,
        code: 'SESSION_REVOKED',
        message: msg,
      };
    }

    const sessionRecord = sessionStore.getSession(parsed.jti);
    if (!sessionRecord) {
      return {
        ok: false,
        code: 'SESSION_REVOKED',
        message: 'Sua sessão foi encerrada ou expirou. Faça login novamente.',
      };
    }

    const idleMinutes = liveUser.effectiveSessionPolicy.sessionIdleTimeoutMinutes;
    if (idleMinutes > 0 && now - sessionRecord.lastActivityAt >= idleMinutes * 60_000) {
      const msg = `Sua sessão foi encerrada automaticamente por inatividade (${idleMinutes} min sem interação).`;
      sessionStore.terminateSession(parsed.jti, 'SESSION_IDLE_EXPIRED', msg, true);
      return {
        ok: false,
        code: 'SESSION_IDLE_EXPIRED',
        message: msg,
      };
    }

    if (options?.touchActivity !== false) {
      sessionStore.touchActivity(parsed.jti, now, Boolean(options?.forceTouch));
    }

    const latestRecord = sessionStore.getSession(parsed.jti) ?? sessionRecord;
    return {
      ok: true,
      user: {
        ...liveUser,
        activeSessionsCount: sessionStore.countActiveSessionsForUser(liveUser.id),
      },
      jti: parsed.jti,
      lastActivityAt: latestRecord.lastActivityAt,
    };
  },

  getStatus(bearerToken: string | null, backgroundSync = false): AuthStatusResponse {
    pruneTransientMaps();
    const envCreds = getEnvCredentials();
    const store = readAuthStore();
    const envManaged = Boolean(envCreds);
    const needsSetup = !envCreds && (!store || store.users.length === 0);

    if (!bearerToken || needsSetup) {
      return {
        authenticated: false,
        needsSetup,
        envManaged,
        user: null,
      };
    }

    const verified = this.verifyBearerTokenDetailed(bearerToken, {
      touchActivity: !backgroundSync,
    });
    if (!verified.ok) {
      return {
        authenticated: false,
        needsSetup,
        envManaged,
        user: null,
        terminationCode: verified.code,
        terminationReason: verified.message,
      };
    }

    return {
      authenticated: true,
      needsSetup: false,
      envManaged: verified.user.envManaged,
      user: verified.user,
    };
  },

  verifyBearerToken(
    bearerToken: string | null,
    options?: { touchActivity?: boolean; forceTouch?: boolean }
  ): AuthUser | null {
    const res = this.verifyBearerTokenDetailed(bearerToken, options);
    return res.ok ? res.user : null;
  },

  pingSession(bearerToken: string | null): AuthPingResponse {
    const res = this.verifyBearerTokenDetailed(bearerToken, {
      touchActivity: true,
      forceTouch: true,
    });
    if (!res.ok) {
      const err = new AuthError(res.message, 401);
      (err as AuthError & { code?: SessionTerminationCode }).code = res.code;
      throw err;
    }
    return {
      ok: true,
      lastActivityAt: new Date(res.lastActivityAt).toISOString(),
      user: res.user,
      globalSessionPolicy: getEffectiveGlobalPolicy(readAuthStore()),
    };
  },

  setupInitialAdmin(
    usernameRaw: unknown,
    passwordRaw: unknown,
    meta?: SessionClientMeta
  ): AuthSessionResponse {
    if (getEnvCredentials()) {
      throw new AuthError(
        'As credenciais do administrador inicial já estão definidas via variáveis de ambiente do servidor.',
        409
      );
    }
    const existingStore = readAuthStore();
    if (existingStore && existingStore.users.length > 0) {
      throw new AuthError(
        'O usuário administrador já foi configurado. Faça login com suas credenciais.',
        409
      );
    }

    const username = validateUsername(usernameRaw);
    const password = validateStrongPassword(passwordRaw);
    const salt = crypto.randomBytes(16).toString('hex');
    const passwordHash = hashPassword(password, salt);
    const nowIso = new Date().toISOString();
    const globalPolicy = existingStore?.sessionPolicy ?? defaultGlobalSessionPolicy();

    const adminRecord: StoredUserRecord = {
      id: `usr_${crypto.randomBytes(8).toString('hex')}`,
      username,
      displayName: 'Administrador',
      salt,
      passwordHash,
      isPrimaryAdmin: true,
      enabled: true,
      allowedContainers: null,
      mustChangePassword: false,
      passwordMaxAgeDays: DEFAULT_PASSWORD_MAX_AGE_DAYS,
      passwordChangedAt: nowIso,
      twoFactorEnabled: false,
      twoFactorSecret: null,
      twoFactorEnabledAt: null,
      twoFactorBackupCodes: [],
      twoFactorRemindAfter: null,
      twoFactorLastCounter: null,
      sessionIdleTimeoutMinutes: null,
      maxConcurrentSessions: null,
      permissions: { ...FULL_ADMIN_PERMISSIONS },
      tokenInvalidBefore: 0,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    try {
      writeStoreAtomic(
        { schemaVersion: 6, sessionPolicy: globalPolicy, users: [adminRecord] },
        !existingStore
      );
    } catch {
      throw new AuthError('O administrador já foi configurado por outra requisição.', 409);
    }

    const authUser = toAuthUser(adminRecord, globalPolicy);
    const { token, expiresAt } = signToken(authUser, meta);
    return {
      token,
      user: {
        ...authUser,
        activeSessionsCount: sessionStore.countActiveSessionsForUser(authUser.id),
      },
      envManaged: false,
      expiresAt,
    };
  },

  login(
    usernameRaw: unknown,
    passwordRaw: unknown,
    clientKey: string,
    meta?: SessionClientMeta
  ): LoginResponse {
    pruneTransientMaps();
    checkRateLimit(clientKey);

    const username = typeof usernameRaw === 'string' ? usernameRaw.trim() : '';
    const password = typeof passwordRaw === 'string' ? passwordRaw : '';

    if (!username || !password) {
      recordFailure(clientKey);
      throw new AuthError('Informe usuário e senha para entrar.', 400);
    }

    const envCreds = getEnvCredentials();
    const store = readAuthStore();
    const globalPolicy = getEffectiveGlobalPolicy(store);

    if (!envCreds && (!store || store.users.length === 0)) {
      throw new AuthError(
        'Nenhum administrador cadastrado. Conclua a configuração inicial primeiro.',
        409
      );
    }

    if (envCreds && safeEqualText(username, envCreds.username)) {
      if (!safeEqualText(password, envCreds.password)) {
        recordFailure(clientKey);
        throw new AuthError('Usuário ou senha inválidos.', 401);
      }
      clearFailures(clientKey);
      const authUser = makeEnvAuthUser(envCreds.username, globalPolicy);
      const { token, expiresAt } = signToken(authUser, meta);
      return {
        token,
        user: {
          ...authUser,
          activeSessionsCount: sessionStore.countActiveSessionsForUser(authUser.id),
        },
        envManaged: true,
        expiresAt,
      };
    }

    const matched = store?.users.find(
      (u) => u.username.toLowerCase() === username.toLowerCase()
    );

    if (!matched) {
      // Equalize scrypt verification time to prevent username timing enumeration
      verifyScryptPassword(password, DUMMY_LOGIN_SALT, DUMMY_LOGIN_HASH);
      recordFailure(clientKey);
      throw new AuthError('Usuário ou senha inválidos.', 401);
    }

    // Verify password BEFORE checking account-disabled state so unauthenticated callers
    // cannot probe which usernames exist or are disabled
    if (!verifyScryptPassword(password, matched.salt, matched.passwordHash)) {
      recordFailure(clientKey);
      throw new AuthError('Usuário ou senha inválidos.', 401);
    }

    if (!matched.enabled) {
      recordFailure(clientKey);
      throw new AuthError('Esta conta está desativada. Contate um administrador.', 403);
    }

    // If 2FA is enabled, issue a short-lived challenge token instead of a session token
    if (matched.twoFactorEnabled && matched.twoFactorSecret) {
      const challengeToken = crypto.randomBytes(24).toString('hex');
      const expiresAtMs = Date.now() + TWO_FACTOR_CHALLENGE_TTL_MS;
      pendingTwoFactorLogins.set(challengeToken, {
        userId: matched.id,
        username: matched.username,
        displayName: matched.displayName || matched.username,
        expiresAt: expiresAtMs,
        attempts: 0,
      });
      return {
        requiresTwoFactor: true,
        challengeToken,
        username: matched.username,
        displayName: matched.displayName || matched.username,
        expiresAt: new Date(expiresAtMs).toISOString(),
      };
    }

    clearFailures(clientKey);
    const authUser = toAuthUser(matched, globalPolicy);
    const { token, expiresAt } = signToken(authUser, meta);
    return {
      token,
      user: {
        ...authUser,
        activeSessionsCount: sessionStore.countActiveSessionsForUser(authUser.id),
      },
      envManaged: false,
      expiresAt,
    };
  },

  verifyTwoFactorLogin(
    challengeTokenRaw: unknown,
    codeRaw: unknown,
    clientKey: string,
    meta?: SessionClientMeta
  ): AuthSessionResponse {
    pruneTransientMaps();
    checkRateLimit(clientKey);

    const challengeToken = typeof challengeTokenRaw === 'string' ? challengeTokenRaw.trim() : '';
    if (!challengeToken) {
      recordFailure(clientKey);
      throw new AuthError('Desafio de verificação 2FA ausente. Faça login novamente.', 401);
    }

    const challenge = pendingTwoFactorLogins.get(challengeToken);
    if (!challenge || challenge.expiresAt <= Date.now()) {
      pendingTwoFactorLogins.delete(challengeToken);
      recordFailure(clientKey);
      throw new AuthError(
        'Sessão de verificação em dois fatores expirada. Faça login novamente.',
        401
      );
    }

    const store = readAuthStore();
    if (!store) {
      pendingTwoFactorLogins.delete(challengeToken);
      throw new AuthError('Base de usuários não encontrada.', 404);
    }

    const idx = store.users.findIndex((u) => u.id === challenge.userId);
    if (idx === -1) {
      pendingTwoFactorLogins.delete(challengeToken);
      throw new AuthError('Usuário não encontrado. Faça login novamente.', 401);
    }

    const matched = store.users[idx];
    if (!matched.enabled) {
      pendingTwoFactorLogins.delete(challengeToken);
      throw new AuthError('Esta conta está desativada. Contate um administrador.', 403);
    }

    if (!matched.twoFactorEnabled || !matched.twoFactorSecret) {
      pendingTwoFactorLogins.delete(challengeToken);
      throw new AuthError(
        'A verificação em dois fatores desta conta foi alterada. Faça login novamente.',
        409
      );
    }

    const totpCheck = verifyTotpCode(matched.twoFactorSecret, codeRaw, {
      window: 1,
      lastUsedCounter: matched.twoFactorLastCounter,
    });

    if (totpCheck.valid) {
      store.users[idx] = {
        ...matched,
        twoFactorLastCounter: totpCheck.counter,
      };
      writeStoreAtomic(store, false);
    } else {
      const remainingBackupCodes = tryConsumeBackupCode(matched, codeRaw);
      if (remainingBackupCodes === null) {
        challenge.attempts += 1;
        recordFailure(clientKey);
        if (challenge.attempts >= TWO_FACTOR_MAX_CHALLENGE_ATTEMPTS) {
          pendingTwoFactorLogins.delete(challengeToken);
          throw new AuthError(
            'Muitas tentativas incorretas de código 2FA. Faça login novamente.',
            401
          );
        }
        throw new AuthError(
          'Código 2FA inválido. Confira seu aplicativo autenticador ou use um código de recuperação.',
          401
        );
      }
      store.users[idx] = {
        ...matched,
        twoFactorBackupCodes: remainingBackupCodes,
        updatedAt: new Date().toISOString(),
      };
      writeStoreAtomic(store, false);
    }

    pendingTwoFactorLogins.delete(challengeToken);
    clearFailures(clientKey);
    const authUser = toAuthUser(store.users[idx], store.sessionPolicy);
    const { token, expiresAt } = signToken(authUser, meta);
    return {
      token,
      user: {
        ...authUser,
        activeSessionsCount: sessionStore.countActiveSessionsForUser(authUser.id),
      },
      envManaged: false,
      expiresAt,
    };
  },

  beginTwoFactorSetup(authenticatedUser: AuthUser): TwoFactorSetupInitResponse {
    pruneTransientMaps();
    if (authenticatedUser.envManaged) {
      throw new AuthError(
        'A autenticação em dois fatores está disponível para contas gerenciadas pelo painel (não via variável de ambiente).',
        409
      );
    }

    const store = readAuthStore();
    if (!store) {
      throw new AuthError('Registro de usuários não encontrado.', 404);
    }

    const target = store.users.find((u) => u.id === authenticatedUser.id);
    if (!target) {
      throw new AuthError('Usuário autenticado não encontrado.', 404);
    }

    if (target.twoFactorEnabled && target.twoFactorSecret) {
      throw new AuthError(
        'A autenticação em dois fatores já está ativa nesta conta.',
        409
      );
    }

    const secret = generateTotpSecret(20);
    const hostLabel = os.hostname().trim() || 'debian';
    const accountName = `${target.username}@${hostLabel}`;
    const otpAuthUri = buildOtpAuthUri(TWO_FACTOR_ISSUER, accountName, secret);
    const expiresAtMs = Date.now() + TWO_FACTOR_SETUP_TTL_MS;

    pendingTwoFactorSetups.set(target.id, {
      secret,
      otpAuthUri,
      issuer: TWO_FACTOR_ISSUER,
      accountName,
      expiresAt: expiresAtMs,
    });

    return {
      secret,
      formattedSecret: formatBase32Secret(secret),
      otpAuthUri,
      issuer: TWO_FACTOR_ISSUER,
      accountName,
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
  },

  confirmTwoFactorSetup(
    authenticatedUser: AuthUser,
    codeRaw: unknown
  ): TwoFactorBackupCodesResponse {
    pruneTransientMaps();
    if (authenticatedUser.envManaged) {
      throw new AuthError(
        'A autenticação em dois fatores não está disponível para contas gerenciadas por variável de ambiente.',
        409
      );
    }

    const pending = pendingTwoFactorSetups.get(authenticatedUser.id);
    if (!pending || pending.expiresAt <= Date.now()) {
      pendingTwoFactorSetups.delete(authenticatedUser.id);
      throw new AuthError(
        'Sessão de configuração 2FA expirada. Gere um novo QR Code e tente novamente.',
        400
      );
    }

    const totpCheck = verifyTotpCode(pending.secret, codeRaw, { window: 1 });
    if (!totpCheck.valid) {
      throw new AuthError(
        'Código de 6 dígitos inválido. Verifique se o relógio do celular e do servidor estão sincronizados.',
        400
      );
    }

    const store = readAuthStore();
    if (!store) {
      throw new AuthError('Registro de usuários não encontrado.', 404);
    }

    const idx = store.users.findIndex((u) => u.id === authenticatedUser.id);
    if (idx === -1) {
      throw new AuthError('Usuário autenticado não encontrado.', 404);
    }

    const { plaintext, hashed } = createHashedBackupCodes(8);
    const nowIso = new Date().toISOString();

    const updatedRecord: StoredUserRecord = {
      ...store.users[idx],
      twoFactorEnabled: true,
      twoFactorSecret: pending.secret,
      twoFactorEnabledAt: nowIso,
      twoFactorBackupCodes: hashed,
      twoFactorRemindAfter: null,
      twoFactorLastCounter: totpCheck.counter,
      updatedAt: nowIso,
    };

    store.users[idx] = updatedRecord;
    writeStoreAtomic(store, false);
    pendingTwoFactorSetups.delete(authenticatedUser.id);

    return {
      user: toAuthUser(updatedRecord, store.sessionPolicy),
      backupCodes: plaintext,
    };
  },

  regenerateTwoFactorBackupCodes(
    authenticatedUser: AuthUser,
    currentPasswordRaw: unknown,
    codeRaw: unknown
  ): TwoFactorBackupCodesResponse {
    if (authenticatedUser.envManaged) {
      throw new AuthError(
        'Conta gerenciada por variável de ambiente não possui códigos de recuperação 2FA.',
        409
      );
    }

    const store = readAuthStore();
    if (!store) {
      throw new AuthError('Registro de usuários não encontrado.', 404);
    }

    const idx = store.users.findIndex((u) => u.id === authenticatedUser.id);
    if (idx === -1) {
      throw new AuthError('Usuário autenticado não encontrado.', 404);
    }

    const target = store.users[idx];
    if (!target.twoFactorEnabled || !target.twoFactorSecret) {
      throw new AuthError('A autenticação em dois fatores não está ativa nesta conta.', 409);
    }

    const currentPassword = typeof currentPasswordRaw === 'string' ? currentPasswordRaw : '';
    if (!verifyScryptPassword(currentPassword, target.salt, target.passwordHash)) {
      throw new AuthError('A senha atual está incorreta.', 401);
    }

    const totpCheck = verifyTotpCode(target.twoFactorSecret, codeRaw, {
      window: 1,
      lastUsedCounter: target.twoFactorLastCounter,
    });
    if (!totpCheck.valid) {
      throw new AuthError(
        'Informe um código de 6 dígitos válido do aplicativo autenticador para gerar novos códigos de recuperação.',
        401
      );
    }

    const { plaintext, hashed } = createHashedBackupCodes(8);
    const nowIso = new Date().toISOString();
    const updatedRecord: StoredUserRecord = {
      ...target,
      twoFactorBackupCodes: hashed,
      twoFactorLastCounter: totpCheck.counter,
      updatedAt: nowIso,
    };
    store.users[idx] = updatedRecord;
    writeStoreAtomic(store, false);

    return {
      user: toAuthUser(updatedRecord, store.sessionPolicy),
      backupCodes: plaintext,
    };
  },

  disableTwoFactor(
    authenticatedUser: AuthUser,
    currentPasswordRaw: unknown,
    codeRaw: unknown,
    meta?: SessionClientMeta
  ): AuthSessionResponse {
    if (authenticatedUser.envManaged) {
      throw new AuthError(
        'Conta gerenciada por variável de ambiente não utiliza 2FA local.',
        409
      );
    }

    const store = readAuthStore();
    if (!store) {
      throw new AuthError('Registro de usuários não encontrado.', 404);
    }

    const idx = store.users.findIndex((u) => u.id === authenticatedUser.id);
    if (idx === -1) {
      throw new AuthError('Usuário autenticado não encontrado.', 404);
    }

    const target = store.users[idx];
    if (!target.twoFactorEnabled || !target.twoFactorSecret) {
      throw new AuthError('A autenticação em dois fatores já está desativada nesta conta.', 409);
    }

    const currentPassword = typeof currentPasswordRaw === 'string' ? currentPasswordRaw : '';
    if (!verifyScryptPassword(currentPassword, target.salt, target.passwordHash)) {
      throw new AuthError('A senha atual está incorreta.', 401);
    }

    const totpCheck = verifyTotpCode(target.twoFactorSecret, codeRaw, {
      window: 1,
      lastUsedCounter: target.twoFactorLastCounter,
    });
    const backupMatched = totpCheck.valid
      ? null
      : tryConsumeBackupCode(target, codeRaw);

    if (!totpCheck.valid && backupMatched === null) {
      throw new AuthError(
        'Informe um código válido do aplicativo autenticador ou um código de recuperação para desativar o 2FA.',
        401
      );
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const updatedRecord: StoredUserRecord = {
      ...target,
      twoFactorEnabled: false,
      twoFactorSecret: null,
      twoFactorEnabledAt: null,
      twoFactorBackupCodes: [],
      twoFactorRemindAfter: null,
      twoFactorLastCounter: null,
      tokenInvalidBefore: nowMs,
      updatedAt: nowIso,
    };
    store.users[idx] = updatedRecord;
    writeStoreAtomic(store, false);
    clearUserPendingTwoFactor(target.id);

    const authUser = toAuthUser(updatedRecord, store.sessionPolicy);
    const { token, expiresAt, jti } = signToken(authUser, meta);
    sessionStore.terminateUserSessions(
      target.id,
      'SESSION_REVOKED',
      'Suas outras sessões foram encerradas após a desativação do 2FA.',
      jti
    );
    return {
      token,
      user: {
        ...authUser,
        activeSessionsCount: sessionStore.countActiveSessionsForUser(authUser.id),
      },
      envManaged: false,
      expiresAt,
    };
  },

  snoozeTwoFactorReminder(authenticatedUser: AuthUser, daysRaw: unknown = 3): AuthUser {
    if (authenticatedUser.envManaged) {
      return authenticatedUser;
    }

    const store = readAuthStore();
    if (!store) {
      throw new AuthError('Registro de usuários não encontrado.', 404);
    }

    const idx = store.users.findIndex((u) => u.id === authenticatedUser.id);
    if (idx === -1) {
      throw new AuthError('Usuário autenticado não encontrado.', 404);
    }

    const parsedDays = Number(daysRaw);
    const safeDays =
      Number.isInteger(parsedDays) && parsedDays >= 1 && parsedDays <= 30 ? parsedDays : 3;
    const remindAfterIso = new Date(
      Date.now() + safeDays * 24 * 60 * 60 * 1000
    ).toISOString();

    const updatedRecord: StoredUserRecord = {
      ...store.users[idx],
      twoFactorRemindAfter: remindAfterIso,
    };
    store.users[idx] = updatedRecord;
    writeStoreAtomic(store, false);
    return toAuthUser(updatedRecord, store.sessionPolicy);
  },

  changePassword(
    authenticatedUser: AuthUser,
    currentPasswordRaw: unknown,
    newPasswordRaw: unknown,
    meta?: SessionClientMeta
  ): AuthSessionResponse {
    if (authenticatedUser.envManaged) {
      throw new AuthError(
        'As credenciais desta conta estão configuradas via LXC_ADMIN_PASSWORD no ambiente do servidor.',
        409
      );
    }

    const store = readAuthStore();
    if (!store) {
      throw new AuthError('Registro de usuários não encontrado.', 404);
    }

    const idx = store.users.findIndex((u) => u.id === authenticatedUser.id);
    if (idx === -1) {
      throw new AuthError('Usuário autenticado não encontrado.', 404);
    }

    const target = store.users[idx];
    const currentPassword = typeof currentPasswordRaw === 'string' ? currentPasswordRaw : '';
    if (!verifyScryptPassword(currentPassword, target.salt, target.passwordHash)) {
      throw new AuthError('A senha atual está incorreta.', 401);
    }

    const newPassword = validateStrongPassword(newPasswordRaw);
    if (verifyScryptPassword(newPassword, target.salt, target.passwordHash)) {
      throw new AuthError('A nova senha deve ser diferente da senha atual.', 400);
    }

    const newSalt = crypto.randomBytes(16).toString('hex');
    const newHash = hashPassword(newPassword, newSalt);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const updatedRecord: StoredUserRecord = {
      ...target,
      salt: newSalt,
      passwordHash: newHash,
      mustChangePassword: false,
      passwordChangedAt: nowIso,
      tokenInvalidBefore: nowMs,
      updatedAt: nowIso,
    };
    store.users[idx] = updatedRecord;
    writeStoreAtomic(store, false);

    const authUser = toAuthUser(updatedRecord, store.sessionPolicy);
    const { token, expiresAt, jti } = signToken(authUser, meta);
    sessionStore.terminateUserSessions(
      target.id,
      'SESSION_REVOKED',
      'Suas outras sessões foram encerradas após a alteração de senha.',
      jti
    );
    return {
      token,
      user: {
        ...authUser,
        activeSessionsCount: sessionStore.countActiveSessionsForUser(authUser.id),
      },
      envManaged: false,
      expiresAt,
    };
  },

  listUsers(): ManagedUser[] {
    const result: ManagedUser[] = [];
    const envCreds = getEnvCredentials();
    const store = readAuthStore();
    const globalPolicy = getEffectiveGlobalPolicy(store);

    if (envCreds) {
      const nowIso = new Date().toISOString();
      result.push({
        id: ENV_ADMIN_ID,
        username: envCreds.username,
        displayName: 'Administrador (Variável de Ambiente)',
        isPrimaryAdmin: true,
        envManaged: true,
        enabled: true,
        allowedContainers: null,
        mustChangePassword: false,
        passwordMaxAgeDays: 0,
        passwordChangedAt: nowIso,
        passwordExpiresAt: null,
        passwordExpired: false,
        twoFactorEnabled: false,
        twoFactorEnabledAt: null,
        sessionIdleTimeoutMinutes: null,
        maxConcurrentSessions: null,
        effectiveSessionPolicy: computeEffectiveSessionPolicy(null, null, globalPolicy),
        activeSessionsCount: sessionStore.countActiveSessionsForUser(ENV_ADMIN_ID),
        permissions: { ...FULL_ADMIN_PERMISSIONS },
        createdAt: nowIso,
        updatedAt: nowIso,
      });
    }

    if (store) {
      for (const user of store.users) {
        if (envCreds && user.username.toLowerCase() === envCreds.username.toLowerCase()) {
          continue;
        }
        result.push(toManagedUser(user, globalPolicy));
      }
    }

    return result;
  },

  createUser(payload: CreateUserPayload): ManagedUser {
    const username = validateUsername(payload?.username);
    const password = validateStrongPassword(payload?.password);
    const displayName = validateDisplayName(payload?.displayName, username);
    const enabled = payload?.enabled !== false;
    const allowedContainers = normalizeAllowedContainers(payload?.allowedContainers);
    // Default: force password change on first login & 30-day password lifetime
    const mustChangePassword =
      typeof payload?.mustChangePassword === 'boolean' ? payload.mustChangePassword : true;
    const passwordMaxAgeDays = validatePasswordMaxAge(
      payload?.passwordMaxAgeDays,
      DEFAULT_PASSWORD_MAX_AGE_DAYS
    );
    const permissions = normalizePermissions(payload?.permissions, EMPTY_PERMISSIONS);

    // Container-scoped users cannot manage global users, host shell, or global Docker daemon/containers
    if (allowedContainers && allowedContainers.length > 0) {
      permissions.usersManage = false;
      permissions.containersCreate = false;
      permissions.hostTerminal = false;
      permissions.dockerView = false;
      permissions.dockerManage = false;
      permissions.dockerTerminal = false;
      permissions.dockerConfig = false;
    }

    const envCreds = getEnvCredentials();
    if (envCreds && envCreds.username.toLowerCase() === username.toLowerCase()) {
      throw new AuthError(
        `O usuário "${username}" já está reservado pelas variáveis de ambiente do servidor.`,
        409
      );
    }

    const store: StoredAuthFileV6 = readAuthStore() ?? {
      schemaVersion: 6,
      sessionPolicy: defaultGlobalSessionPolicy(),
      users: [],
    };
    if (store.users.some((u) => u.username.toLowerCase() === username.toLowerCase())) {
      throw new AuthError(`Já existe um usuário cadastrado com o login "${username}".`, 409);
    }

    const salt = crypto.randomBytes(16).toString('hex');
    const passwordHash = hashPassword(password, salt);
    const nowIso = new Date().toISOString();

    const record: StoredUserRecord = {
      id: `usr_${crypto.randomBytes(8).toString('hex')}`,
      username,
      displayName,
      salt,
      passwordHash,
      isPrimaryAdmin: false,
      enabled,
      allowedContainers,
      mustChangePassword,
      passwordMaxAgeDays,
      passwordChangedAt: nowIso,
      twoFactorEnabled: false,
      twoFactorSecret: null,
      twoFactorEnabledAt: null,
      twoFactorBackupCodes: [],
      twoFactorRemindAfter: null,
      twoFactorLastCounter: null,
      sessionIdleTimeoutMinutes: null,
      maxConcurrentSessions: null,
      permissions,
      tokenInvalidBefore: 0,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    store.users.push(record);
    writeStoreAtomic(store, false);
    return toManagedUser(record, store.sessionPolicy);
  },

  updateUser(userId: string, payload: UpdateUserPayload): ManagedUser {
    if (userId === ENV_ADMIN_ID) {
      throw new AuthError(
        'O administrador configurado via variável de ambiente deve ser alterado em /etc/default/gerenciador-lxc.',
        409
      );
    }

    const store = readAuthStore();
    if (!store) {
      throw new AuthError('Base de usuários não encontrada.', 404);
    }

    const idx = store.users.findIndex((u) => u.id === userId);
    if (idx === -1) {
      throw new AuthError('Usuário não encontrado.', 404);
    }

    const current = store.users[idx];
    const nextEnabled =
      typeof payload.enabled === 'boolean' ? payload.enabled : current.enabled;
    const nextAllowedContainers =
      payload.allowedContainers !== undefined
        ? normalizeAllowedContainers(payload.allowedContainers)
        : current.allowedContainers;
    const nextPermissions = payload.permissions
      ? normalizePermissions(payload.permissions, current.permissions)
      : { ...current.permissions };

    if (nextAllowedContainers && nextAllowedContainers.length > 0) {
      nextPermissions.usersManage = false;
      nextPermissions.containersCreate = false;
      nextPermissions.hostTerminal = false;
      nextPermissions.dockerView = false;
      nextPermissions.dockerManage = false;
      nextPermissions.dockerTerminal = false;
      nextPermissions.dockerConfig = false;
    }

    const nextDisplayName =
      payload.displayName !== undefined
        ? validateDisplayName(payload.displayName, current.username)
        : current.displayName;
    const nextMustChange =
      typeof payload.mustChangePassword === 'boolean'
        ? payload.mustChangePassword
        : current.mustChangePassword;
    const nextMaxAgeDays =
      payload.passwordMaxAgeDays !== undefined
        ? validatePasswordMaxAge(payload.passwordMaxAgeDays, current.passwordMaxAgeDays)
        : current.passwordMaxAgeDays;

    const wouldStillBeActiveGlobalAdmin =
      nextEnabled && nextPermissions.usersManage && !nextAllowedContainers;
    if (!wouldStillBeActiveGlobalAdmin && countActiveAdminManagers(store.users, current.id) === 0) {
      throw new AuthError(
        'Não é possível desativar, restringir a um contêiner ou remover a administração do último administrador global ativo.',
        409
      );
    }

    const nowMs = Date.now();
    const updated: StoredUserRecord = {
      ...current,
      displayName: nextDisplayName,
      enabled: nextEnabled,
      allowedContainers: nextAllowedContainers,
      mustChangePassword: nextMustChange,
      passwordMaxAgeDays: nextMaxAgeDays,
      permissions: nextPermissions,
      tokenInvalidBefore: !nextEnabled ? nowMs : current.tokenInvalidBefore,
      updatedAt: new Date(nowMs).toISOString(),
    };

    store.users[idx] = updated;
    writeStoreAtomic(store, false);
    if (!nextEnabled) {
      sessionStore.terminateUserSessions(
        current.id,
        'SESSION_REVOKED',
        'Sua conta foi desativada por um administrador.'
      );
    }
    return toManagedUser(updated, store.sessionPolicy);
  },

  resetUserPassword(
    userId: string,
    newPasswordRaw: unknown,
    requireChangeOnNextLogin = true
  ): ManagedUser {
    if (userId === ENV_ADMIN_ID) {
      throw new AuthError(
        'A senha do administrador de ambiente é controlada por LXC_ADMIN_PASSWORD.',
        409
      );
    }

    const store = readAuthStore();
    if (!store) {
      throw new AuthError('Base de usuários não encontrada.', 404);
    }

    const idx = store.users.findIndex((u) => u.id === userId);
    if (idx === -1) {
      throw new AuthError('Usuário não encontrado.', 404);
    }

    const newPassword = validateStrongPassword(newPasswordRaw);
    const newSalt = crypto.randomBytes(16).toString('hex');
    const newHash = hashPassword(newPassword, newSalt);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const updated: StoredUserRecord = {
      ...store.users[idx],
      salt: newSalt,
      passwordHash: newHash,
      mustChangePassword: Boolean(requireChangeOnNextLogin),
      passwordChangedAt: nowIso,
      tokenInvalidBefore: nowMs,
      updatedAt: nowIso,
    };

    store.users[idx] = updated;
    writeStoreAtomic(store, false);
    sessionStore.terminateUserSessions(
      updated.id,
      'SESSION_REVOKED',
      'Sua senha foi redefinida por um administrador. Faça login novamente.'
    );
    return toManagedUser(updated, store.sessionPolicy);
  },

  resetUserTwoFactor(userId: string): ManagedUser {
    if (userId === ENV_ADMIN_ID) {
      throw new AuthError(
        'O administrador configurado via variável de ambiente não utiliza 2FA local.',
        409
      );
    }

    const store = readAuthStore();
    if (!store) {
      throw new AuthError('Base de usuários não encontrada.', 404);
    }

    const idx = store.users.findIndex((u) => u.id === userId);
    if (idx === -1) {
      throw new AuthError('Usuário não encontrado.', 404);
    }

    const current = store.users[idx];
    if (!current.twoFactorEnabled) {
      throw new AuthError('Este usuário não possui autenticação em dois fatores ativa.', 409);
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const updated: StoredUserRecord = {
      ...current,
      twoFactorEnabled: false,
      twoFactorSecret: null,
      twoFactorEnabledAt: null,
      twoFactorBackupCodes: [],
      twoFactorRemindAfter: null,
      twoFactorLastCounter: null,
      tokenInvalidBefore: nowMs,
      updatedAt: nowIso,
    };

    store.users[idx] = updated;
    writeStoreAtomic(store, false);
    clearUserPendingTwoFactor(userId);
    sessionStore.terminateUserSessions(
      userId,
      'SESSION_REVOKED',
      'A verificação em dois fatores desta conta foi redefinida por um administrador.'
    );
    return toManagedUser(updated, store.sessionPolicy);
  },

  deleteUser(userId: string, actorUserId: string): void {
    if (userId === ENV_ADMIN_ID) {
      throw new AuthError(
        'O administrador configurado via variável de ambiente não pode ser removido pelo painel.',
        409
      );
    }
    if (userId === actorUserId) {
      throw new AuthError('Você não pode remover a conta que está utilizando nesta sessão.', 409);
    }

    const store = readAuthStore();
    if (!store) {
      throw new AuthError('Base de usuários não encontrada.', 404);
    }

    const target = store.users.find((u) => u.id === userId);
    if (!target) {
      throw new AuthError('Usuário não encontrado.', 404);
    }

    if (countActiveAdminManagers(store.users, target.id) === 0) {
      throw new AuthError(
        'Não é possível remover o último administrador global ativo do sistema.',
        409
      );
    }

    store.users = store.users.filter((u) => u.id !== userId);
    writeStoreAtomic(store, false);
    sessionStore.terminateUserSessions(
      userId,
      'SESSION_REVOKED',
      'Esta conta foi removida por um administrador.'
    );
  },

  getSessionPolicyOverview(): SessionPolicyOverviewResponse {
    const store = readAuthStore();
    return {
      globalPolicy: getEffectiveGlobalPolicy(store),
      customOverridesCount: countCustomSessionOverrides(store),
    };
  },

  updateGlobalSessionPolicy(
    payload: UpdateGlobalSessionPolicyPayload,
    actor: AuthUser,
    preserveJti?: string | null
  ): SessionPolicyOverviewResponse & { terminatedSessionsCount: number } {
    const nextIdle = validateIdleTimeout(payload?.sessionIdleTimeoutMinutes, false) as number;
    const nextMaxConcurrent = validateMaxConcurrentSessions(
      payload?.maxConcurrentSessions,
      false
    ) as number;

    const existing = readAuthStore();
    const store: StoredAuthFileV6 = existing ?? {
      schemaVersion: 6,
      sessionPolicy: defaultGlobalSessionPolicy(),
      users: [],
    };

    const before = { ...store.sessionPolicy };
    const nowIso = new Date().toISOString();
    const after: GlobalSessionPolicy = {
      sessionIdleTimeoutMinutes: nextIdle,
      maxConcurrentSessions: nextMaxConcurrent,
      updatedAt: nowIso,
      updatedBy: actor.username,
    };

    store.sessionPolicy = after;
    writeStoreAtomic(store, false);

    let terminatedSessionsCount = 0;
    for (const userId of sessionStore.listActiveUserIds()) {
      const effectiveMax = resolveEffectiveMaxConcurrentForUserId(userId, store);
      terminatedSessionsCount += sessionStore.enforceConcurrentLimit(
        userId,
        effectiveMax,
        userId === actor.id ? preserveJti : null
      );
    }

    terminatedSessionsCount += sessionStore.sweepExpiredSessions((userId, username) =>
      resolveEffectiveIdleMinutesForSession(userId, username)
    );

    systemLogService.record({
      level: 'info',
      category: 'auth',
      source: 'session-policy',
      message: `Política global de sessão atualizada por ${actor.username} (inatividade: ${nextIdle === 0 ? 'desativado' : `${nextIdle} min`}, simultâneas: ${nextMaxConcurrent === 0 ? 'ilimitado' : nextMaxConcurrent}).`,
      details: {
        scope: 'global',
        actorId: actor.id,
        actorUsername: actor.username,
        before: {
          sessionIdleTimeoutMinutes: before.sessionIdleTimeoutMinutes,
          maxConcurrentSessions: before.maxConcurrentSessions,
        },
        after: {
          sessionIdleTimeoutMinutes: after.sessionIdleTimeoutMinutes,
          maxConcurrentSessions: after.maxConcurrentSessions,
        },
        terminatedSessionsCount,
      },
    });

    sessionStore.emitPolicyUpdated(null);

    return {
      globalPolicy: after,
      customOverridesCount: countCustomSessionOverrides(store),
      terminatedSessionsCount,
    };
  },

  updateUserSessionPolicy(
    userId: string,
    payload: UpdateUserSessionPolicyPayload,
    actor: AuthUser,
    preserveJti?: string | null
  ): { user: ManagedUser; customOverridesCount: number; terminatedSessionsCount: number } {
    if (userId === ENV_ADMIN_ID) {
      throw new AuthError(
        'O administrador configurado via variável de ambiente segue sempre a política global de sessão.',
        409
      );
    }

    const store = readAuthStore();
    if (!store) {
      throw new AuthError('Base de usuários não encontrada.', 404);
    }

    const idx = store.users.findIndex((u) => u.id === userId);
    if (idx === -1) {
      throw new AuthError('Usuário não encontrado.', 404);
    }

    const nextIdle = validateIdleTimeout(payload?.sessionIdleTimeoutMinutes, true);
    const nextMaxConcurrent = validateMaxConcurrentSessions(
      payload?.maxConcurrentSessions,
      true
    );

    const current = store.users[idx];
    const before = {
      sessionIdleTimeoutMinutes: current.sessionIdleTimeoutMinutes,
      maxConcurrentSessions: current.maxConcurrentSessions,
    };
    const nowIso = new Date().toISOString();

    const updated: StoredUserRecord = {
      ...current,
      sessionIdleTimeoutMinutes: nextIdle,
      maxConcurrentSessions: nextMaxConcurrent,
      updatedAt: nowIso,
    };

    store.users[idx] = updated;
    writeStoreAtomic(store, false);

    const effective = computeEffectiveSessionPolicy(
      nextIdle,
      nextMaxConcurrent,
      store.sessionPolicy
    );

    let terminatedSessionsCount = sessionStore.enforceConcurrentLimit(
      userId,
      effective.maxConcurrentSessions,
      userId === actor.id ? preserveJti : null
    );

    terminatedSessionsCount += sessionStore.sweepExpiredSessions((uid, username) =>
      resolveEffectiveIdleMinutesForSession(uid, username)
    );

    systemLogService.record({
      level: 'info',
      category: 'auth',
      source: 'session-policy',
      message: `Regra individual de sessão de "${updated.username}" atualizada por ${actor.username}.`,
      details: {
        scope: 'user',
        targetUserId: updated.id,
        targetUsername: updated.username,
        actorId: actor.id,
        actorUsername: actor.username,
        before,
        after: {
          sessionIdleTimeoutMinutes: nextIdle,
          maxConcurrentSessions: nextMaxConcurrent,
        },
        effective,
        terminatedSessionsCount,
      },
    });

    sessionStore.emitPolicyUpdated(userId);

    return {
      user: toManagedUser(updated, store.sessionPolicy),
      customOverridesCount: countCustomSessionOverrides(store),
      terminatedSessionsCount,
    };
  },

  renameAllowedContainer(oldName: string, newName: string): void {
    if (oldName === newName) return;
    const store = readAuthStore();
    if (!store) return;
    let changed = false;
    for (const user of store.users) {
      if (user.allowedContainers && user.allowedContainers.includes(oldName)) {
        user.allowedContainers = user.allowedContainers.map((c) =>
          c === oldName ? newName : c
        );
        user.updatedAt = new Date().toISOString();
        changed = true;
      }
    }
    if (changed) {
      writeStoreAtomic(store, false);
    }
  },

  logout(bearerToken: string | null): void {
    if (!bearerToken) return;
    const verified = parseSignedToken(bearerToken);
    if (verified) {
      revokedJtis.set(verified.jti, verified.exp);
      sessionStore.terminateSession(
        verified.jti,
        'SESSION_REVOKED',
        'Sessão encerrada pelo usuário.',
        false
      );
    }
  },

  issueWsTicket(username: string, sessionJti: string): string {
    pruneTransientMaps();
    const ticket = crypto.randomBytes(24).toString('hex');
    wsTickets.set(ticket, {
      username,
      sessionJti,
      expiresAt: Date.now() + WS_TICKET_TTL_MS,
    });
    return ticket;
  },

  consumeWsTicketDetailed(
    ticket: string | null
  ): { user: AuthUser; sessionJti: string } | null {
    if (!ticket) return null;
    pruneTransientMaps();
    const entry = wsTickets.get(ticket);
    if (!entry) return null;
    wsTickets.delete(ticket);
    const now = Date.now();
    if (entry.expiresAt <= now) {
      return null;
    }

    const sessionRecord = sessionStore.getSession(entry.sessionJti);
    if (!sessionRecord || sessionRecord.expiresAt <= now) {
      return null;
    }

    const liveUser = resolveLiveUserByUsername(entry.username);
    if (!liveUser) return null;

    const idleMinutes = liveUser.effectiveSessionPolicy.sessionIdleTimeoutMinutes;
    if (idleMinutes > 0 && now - sessionRecord.lastActivityAt >= idleMinutes * 60_000) {
      sessionStore.terminateSession(
        entry.sessionJti,
        'SESSION_IDLE_EXPIRED',
        `Sua sessão foi encerrada automaticamente por inatividade (${idleMinutes} min sem interação).`,
        true
      );
      return null;
    }

    return {
      user: liveUser,
      sessionJti: entry.sessionJti,
    };
  },

  consumeWsTicket(ticket: string | null): AuthUser | null {
    return this.consumeWsTicketDetailed(ticket)?.user ?? null;
  },
};
