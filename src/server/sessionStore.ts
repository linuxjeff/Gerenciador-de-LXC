import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { SessionTerminationCode } from '../types/lxc.ts';

export interface StoredSessionRecord {
  jti: string;
  userId: string;
  username: string;
  createdAt: number;
  lastActivityAt: number;
  expiresAt: number;
  ip: string;
  userAgent: string;
}

interface StoredSessionsFile {
  schemaVersion: 1;
  sessions: StoredSessionRecord[];
}

interface TerminatedReasonEntry {
  code: SessionTerminationCode;
  message: string;
  expiresAt: number;
}

export type SessionTerminatedListener = (
  jti: string,
  code: SessionTerminationCode,
  message: string
) => void;

export type PolicyUpdatedListener = (affectedUserId: string | null) => void;

const ACTIVITY_THROTTLE_MS = 15_000;
const TERMINATED_REASON_TTL_MS = 15 * 60 * 1000;

let loadedFromDisk = false;
const activeSessions = new Map<string, StoredSessionRecord>();
const terminatedReasons = new Map<string, TerminatedReasonEntry>();
const sessionTerminatedListeners = new Set<SessionTerminatedListener>();
const policyUpdatedListeners = new Set<PolicyUpdatedListener>();

function resolveSessionsFilePath(): string {
  const custom = process.env.LXC_SESSIONS_FILE?.trim();
  if (custom) {
    return path.resolve(custom);
  }
  if (fs.existsSync('/etc/gerenciador-lxc')) {
    return '/etc/gerenciador-lxc/sessions.json';
  }
  return path.resolve(process.cwd(), '.lxc-sessions.json');
}

function ensureLoaded(): void {
  if (loadedFromDisk) return;
  loadedFromDisk = true;
  const filePath = resolveSessionsFilePath();
  if (!fs.existsSync(filePath)) return;
  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    const parsed = JSON.parse(raw) as Partial<StoredSessionsFile>;
    if (!Array.isArray(parsed.sessions)) return;
    const now = Date.now();
    for (const entry of parsed.sessions) {
      if (
        entry &&
        typeof entry.jti === 'string' &&
        typeof entry.userId === 'string' &&
        typeof entry.username === 'string' &&
        typeof entry.createdAt === 'number' &&
        typeof entry.lastActivityAt === 'number' &&
        typeof entry.expiresAt === 'number' &&
        entry.expiresAt > now
      ) {
        activeSessions.set(entry.jti, {
          jti: entry.jti,
          userId: entry.userId,
          username: entry.username,
          createdAt: entry.createdAt,
          lastActivityAt: entry.lastActivityAt,
          expiresAt: entry.expiresAt,
          ip: typeof entry.ip === 'string' ? entry.ip : 'local',
          userAgent: typeof entry.userAgent === 'string' ? entry.userAgent.slice(0, 200) : '',
        });
      }
    }
  } catch {
    // Ignore corrupted sessions file and start clean
  }
}

function persistSessions(): void {
  const filePath = resolveSessionsFilePath();
  const dir = path.dirname(filePath);
  try {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    const payload: StoredSessionsFile = {
      schemaVersion: 1,
      sessions: Array.from(activeSessions.values()),
    };
    const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + '\n', {
      encoding: 'utf-8',
      mode: 0o600,
    });
    fs.renameSync(tmpPath, filePath);
  } catch {
    // Keep in-memory session table authoritative even if disk is momentarily read-only
  }
}

function pruneTerminatedReasons(): void {
  const now = Date.now();
  for (const [jti, entry] of terminatedReasons.entries()) {
    if (entry.expiresAt <= now) {
      terminatedReasons.delete(jti);
    }
  }
}

function notifySessionTerminated(
  jti: string,
  code: SessionTerminationCode,
  message: string
): void {
  for (const listener of sessionTerminatedListeners) {
    try {
      listener(jti, code, message);
    } catch {
      // Never allow listener errors to disrupt session termination
    }
  }
}

export const sessionStore = {
  onSessionTerminated(listener: SessionTerminatedListener): () => void {
    sessionTerminatedListeners.add(listener);
    return () => {
      sessionTerminatedListeners.delete(listener);
    };
  },

  onPolicyUpdated(listener: PolicyUpdatedListener): () => void {
    policyUpdatedListeners.add(listener);
    return () => {
      policyUpdatedListeners.delete(listener);
    };
  },

  emitPolicyUpdated(affectedUserId: string | null): void {
    for (const listener of policyUpdatedListeners) {
      try {
        listener(affectedUserId);
      } catch {
        // Ignore listener errors
      }
    }
  },

  registerSession(record: StoredSessionRecord): void {
    ensureLoaded();
    activeSessions.set(record.jti, {
      ...record,
      userAgent: record.userAgent.slice(0, 200),
    });
    terminatedReasons.delete(record.jti);
    persistSessions();
  },

  getSession(jti: string): StoredSessionRecord | null {
    ensureLoaded();
    return activeSessions.get(jti) ?? null;
  },

  countActiveSessionsForUser(userId: string): number {
    ensureLoaded();
    const now = Date.now();
    let count = 0;
    for (const session of activeSessions.values()) {
      if (session.userId === userId && session.expiresAt > now) {
        count += 1;
      }
    }
    return count;
  },

  listActiveUserIds(): string[] {
    ensureLoaded();
    const ids = new Set<string>();
    const now = Date.now();
    for (const session of activeSessions.values()) {
      if (session.expiresAt > now) {
        ids.add(session.userId);
      }
    }
    return Array.from(ids);
  },

  touchActivity(jti: string, nowMs = Date.now(), force = false): StoredSessionRecord | null {
    ensureLoaded();
    const session = activeSessions.get(jti);
    if (!session) return null;
    if (force || nowMs - session.lastActivityAt >= ACTIVITY_THROTTLE_MS) {
      session.lastActivityAt = nowMs;
      persistSessions();
    }
    return session;
  },

  terminateSession(
    jti: string,
    code: SessionTerminationCode,
    message: string,
    recordReason = true
  ): boolean {
    ensureLoaded();
    const existed = activeSessions.delete(jti);
    if (recordReason) {
      pruneTerminatedReasons();
      terminatedReasons.set(jti, {
        code,
        message,
        expiresAt: Date.now() + TERMINATED_REASON_TTL_MS,
      });
    }
    if (existed) {
      persistSessions();
      notifySessionTerminated(jti, code, message);
    }
    return existed;
  },

  terminateUserSessions(
    userId: string,
    code: SessionTerminationCode,
    message: string,
    excludeJti?: string | null
  ): number {
    ensureLoaded();
    const toRemove: string[] = [];
    for (const session of activeSessions.values()) {
      if (session.userId === userId && session.jti !== excludeJti) {
        toRemove.push(session.jti);
      }
    }
    if (toRemove.length === 0) return 0;

    const reasonExpires = Date.now() + TERMINATED_REASON_TTL_MS;
    for (const jti of toRemove) {
      activeSessions.delete(jti);
      terminatedReasons.set(jti, { code, message, expiresAt: reasonExpires });
    }
    persistSessions();
    for (const jti of toRemove) {
      notifySessionTerminated(jti, code, message);
    }
    return toRemove.length;
  },

  enforceConcurrentLimit(
    userId: string,
    maxConcurrentSessions: number,
    preserveJti?: string | null
  ): number {
    ensureLoaded();
    if (!Number.isInteger(maxConcurrentSessions) || maxConcurrentSessions <= 0) {
      return 0;
    }

    const now = Date.now();
    const userSessions: StoredSessionRecord[] = [];
    for (const session of activeSessions.values()) {
      if (session.userId === userId && session.expiresAt > now) {
        userSessions.push(session);
      }
    }

    if (userSessions.length <= maxConcurrentSessions) {
      return 0;
    }

    // Keep newest sessions (and always preserve the triggering admin/current session if specified)
    userSessions.sort((a, b) => {
      if (preserveJti && a.jti === preserveJti) return -1;
      if (preserveJti && b.jti === preserveJti) return 1;
      if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt;
      return b.lastActivityAt - a.lastActivityAt;
    });

    const excess = userSessions.slice(maxConcurrentSessions);
    const reasonMessage =
      'Sua sessão foi encerrada porque o limite máximo de sessões simultâneas desta conta foi atingido em outro acesso.';
    const reasonExpires = now + TERMINATED_REASON_TTL_MS;

    for (const session of excess) {
      activeSessions.delete(session.jti);
      terminatedReasons.set(session.jti, {
        code: 'SESSION_CONCURRENT_LIMIT',
        message: reasonMessage,
        expiresAt: reasonExpires,
      });
    }
    persistSessions();

    for (const session of excess) {
      notifySessionTerminated(session.jti, 'SESSION_CONCURRENT_LIMIT', reasonMessage);
    }

    return excess.length;
  },

  getTerminationReason(jti: string): { code: SessionTerminationCode; message: string } | null {
    pruneTerminatedReasons();
    const entry = terminatedReasons.get(jti);
    if (!entry) return null;
    return { code: entry.code, message: entry.message };
  },

  sweepExpiredSessions(
    getEffectiveIdleTimeoutMinutes: (userId: string, username: string) => number
  ): number {
    ensureLoaded();
    pruneTerminatedReasons();
    const now = Date.now();
    const expired: Array<{ jti: string; code: SessionTerminationCode; message: string }> = [];

    for (const session of activeSessions.values()) {
      if (session.expiresAt <= now) {
        expired.push({
          jti: session.jti,
          code: 'SESSION_EXPIRED',
          message: 'Sua sessão atingiu o tempo máximo de validade. Faça login novamente.',
        });
        continue;
      }

      const idleMinutes = getEffectiveIdleTimeoutMinutes(session.userId, session.username);
      if (idleMinutes > 0 && now - session.lastActivityAt >= idleMinutes * 60_000) {
        expired.push({
          jti: session.jti,
          code: 'SESSION_IDLE_EXPIRED',
          message: `Sua sessão foi encerrada automaticamente por inatividade (${idleMinutes} min sem interação).`,
        });
      }
    }

    if (expired.length === 0) return 0;

    const reasonExpires = now + TERMINATED_REASON_TTL_MS;
    for (const item of expired) {
      activeSessions.delete(item.jti);
      terminatedReasons.set(item.jti, {
        code: item.code,
        message: item.message,
        expiresAt: reasonExpires,
      });
    }
    persistSessions();

    for (const item of expired) {
      notifySessionTerminated(item.jti, item.code, item.message);
    }

    return expired.length;
  },
};
