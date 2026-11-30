import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AuthSessionResponse, AuthStatusResponse, AuthUser } from '../types/lxc.ts';

interface StoredAuthRecord {
  username: string;
  salt: string;
  passwordHash: string;
  createdAt: string;
  updatedAt: string;
}

interface SessionTokenPayload {
  sub: string;
  jti: string;
  iat: number;
  exp: number;
}

interface WsTicketEntry {
  username: string;
  expiresAt: number;
}

const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const WS_TICKET_TTL_MS = 30 * 1000;
const RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000;
const RATE_LIMIT_MAX_FAILURES = 10;
const USERNAME_REGEX = /^[a-zA-Z0-9._-]{3,32}$/;

const SESSION_SECRET =
  process.env.LXC_SESSION_SECRET && process.env.LXC_SESSION_SECRET.trim().length >= 16
    ? process.env.LXC_SESSION_SECRET.trim()
    : crypto.randomBytes(32).toString('hex');

const revokedJtis = new Map<string, number>();
const wsTickets = new Map<string, WsTicketEntry>();
const loginFailures = new Map<string, number[]>();
let minTokenIssuedAt = 0;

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

function readStoredRecord(): StoredAuthRecord | null {
  const filePath = resolveAuthFilePath();
  if (!fs.existsSync(filePath)) {
    return null;
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    const parsed = JSON.parse(raw) as Partial<StoredAuthRecord>;
    if (
      typeof parsed.username === 'string' &&
      typeof parsed.salt === 'string' &&
      typeof parsed.passwordHash === 'string' &&
      parsed.username.length > 0 &&
      parsed.salt.length > 0 &&
      parsed.passwordHash.length > 0
    ) {
      return {
        username: parsed.username,
        salt: parsed.salt,
        passwordHash: parsed.passwordHash,
        createdAt: parsed.createdAt || new Date().toISOString(),
        updatedAt: parsed.updatedAt || new Date().toISOString(),
      };
    }
    return null;
  } catch {
    return null;
  }
}

function writeStoredRecord(record: StoredAuthRecord, exclusive = false): void {
  const filePath = resolveAuthFilePath();
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const content = JSON.stringify(record, null, 2) + '\n';
  if (exclusive) {
    fs.writeFileSync(filePath, content, { encoding: 'utf-8', mode: 0o600, flag: 'wx' });
  } else {
    fs.writeFileSync(filePath, content, { encoding: 'utf-8', mode: 0o600 });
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

function validateUsernameAndPassword(usernameRaw: unknown, passwordRaw: unknown): {
  username: string;
  password: string;
} {
  const username = typeof usernameRaw === 'string' ? usernameRaw.trim() : '';
  const password = typeof passwordRaw === 'string' ? passwordRaw : '';

  if (!USERNAME_REGEX.test(username)) {
    throw new AuthError(
      'O nome de usuário deve ter entre 3 e 32 caracteres (letras, números, ponto, hífen ou sublinhado).',
      400
    );
  }
  if (password.length < 6 || password.length > 128) {
    throw new AuthError('A senha deve ter entre 6 e 128 caracteres.', 400);
  }
  return { username, password };
}

function signToken(username: string): { token: string; expiresAt: string } {
  const now = Date.now();
  const exp = now + SESSION_TTL_MS;
  const payload: SessionTokenPayload = {
    sub: username,
    jti: crypto.randomBytes(16).toString('hex'),
    iat: now,
    exp,
  };
  const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf-8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(encodedPayload)
    .digest('base64url');
  return {
    token: `${encodedPayload}.${sig}`,
    expiresAt: new Date(exp).toISOString(),
  };
}

function verifyToken(token: string): SessionTokenPayload | null {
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

    const now = Date.now();
    if (parsed.exp <= now) return null;
    if (parsed.iat < minTokenIssuedAt) return null;
    if (revokedJtis.has(parsed.jti)) return null;

    return parsed as SessionTokenPayload;
  } catch {
    return null;
  }
}

function pruneTransientMaps(): void {
  const now = Date.now();
  for (const [jti, exp] of revokedJtis.entries()) {
    if (exp <= now) revokedJtis.delete(jti);
  }
  for (const [ticket, entry] of wsTickets.entries()) {
    if (entry.expiresAt <= now) wsTickets.delete(ticket);
  }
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
  loginFailures.set(clientKey, attempts);
}

function recordFailure(clientKey: string): void {
  const now = Date.now();
  const attempts = (loginFailures.get(clientKey) ?? []).filter(
    (ts) => now - ts < RATE_LIMIT_WINDOW_MS
  );
  attempts.push(now);
  loginFailures.set(clientKey, attempts);
}

function clearFailures(clientKey: string): void {
  loginFailures.delete(clientKey);
}

export const authService = {
  getStatus(bearerToken: string | null): AuthStatusResponse {
    pruneTransientMaps();
    const envCreds = getEnvCredentials();
    const stored = envCreds ? null : readStoredRecord();
    const envManaged = Boolean(envCreds);
    const needsSetup = !envCreds && !stored;

    if (!bearerToken || needsSetup) {
      return {
        authenticated: false,
        needsSetup,
        envManaged,
        user: null,
      };
    }

    const verified = verifyToken(bearerToken);
    if (!verified) {
      return {
        authenticated: false,
        needsSetup,
        envManaged,
        user: null,
      };
    }

    return {
      authenticated: true,
      needsSetup: false,
      envManaged,
      user: { username: verified.sub },
    };
  },

  verifyBearerToken(bearerToken: string | null): AuthUser | null {
    if (!bearerToken) return null;
    const envCreds = getEnvCredentials();
    const stored = envCreds ? null : readStoredRecord();
    if (!envCreds && !stored) return null;

    const verified = verifyToken(bearerToken);
    if (!verified) return null;
    return { username: verified.sub };
  },

  setupInitialAdmin(usernameRaw: unknown, passwordRaw: unknown): AuthSessionResponse {
    if (getEnvCredentials()) {
      throw new AuthError(
        'As credenciais de acesso já estão definidas via variáveis de ambiente do servidor.',
        409
      );
    }
    if (readStoredRecord()) {
      throw new AuthError(
        'O usuário administrador já foi configurado. Faça login com suas credenciais.',
        409
      );
    }

    const { username, password } = validateUsernameAndPassword(usernameRaw, passwordRaw);
    const salt = crypto.randomBytes(16).toString('hex');
    const passwordHash = hashPassword(password, salt);
    const nowIso = new Date().toISOString();

    try {
      writeStoredRecord(
        {
          username,
          salt,
          passwordHash,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
        true
      );
    } catch {
      throw new AuthError('O administrador já foi configurado por outra requisição.', 409);
    }

    const { token, expiresAt } = signToken(username);
    return {
      token,
      user: { username },
      envManaged: false,
      expiresAt,
    };
  },

  login(usernameRaw: unknown, passwordRaw: unknown, clientKey: string): AuthSessionResponse {
    checkRateLimit(clientKey);

    const username = typeof usernameRaw === 'string' ? usernameRaw.trim() : '';
    const password = typeof passwordRaw === 'string' ? passwordRaw : '';

    if (!username || !password) {
      recordFailure(clientKey);
      throw new AuthError('Informe usuário e senha para entrar.', 400);
    }

    const envCreds = getEnvCredentials();
    if (envCreds) {
      const userOk = safeEqualText(username, envCreds.username);
      const passOk = safeEqualText(password, envCreds.password);
      if (!userOk || !passOk) {
        recordFailure(clientKey);
        throw new AuthError('Usuário ou senha inválidos.', 401);
      }
      clearFailures(clientKey);
      const { token, expiresAt } = signToken(envCreds.username);
      return {
        token,
        user: { username: envCreds.username },
        envManaged: true,
        expiresAt,
      };
    }

    const stored = readStoredRecord();
    if (!stored) {
      throw new AuthError(
        'Nenhum administrador cadastrado. Conclua a configuração inicial primeiro.',
        409
      );
    }

    const userOk = safeEqualText(username, stored.username);
    const passOk = verifyScryptPassword(password, stored.salt, stored.passwordHash);
    if (!userOk || !passOk) {
      recordFailure(clientKey);
      throw new AuthError('Usuário ou senha inválidos.', 401);
    }

    clearFailures(clientKey);
    const { token, expiresAt } = signToken(stored.username);
    return {
      token,
      user: { username: stored.username },
      envManaged: false,
      expiresAt,
    };
  },

  changePassword(
    authenticatedUsername: string,
    currentPasswordRaw: unknown,
    newPasswordRaw: unknown
  ): AuthSessionResponse {
    if (getEnvCredentials()) {
      throw new AuthError(
        'As credenciais estão configuradas via LXC_ADMIN_PASSWORD no ambiente do servidor.',
        409
      );
    }

    const stored = readStoredRecord();
    if (!stored) {
      throw new AuthError('Registro de administrador não encontrado.', 404);
    }

    const currentPassword = typeof currentPasswordRaw === 'string' ? currentPasswordRaw : '';
    if (!verifyScryptPassword(currentPassword, stored.salt, stored.passwordHash)) {
      throw new AuthError('A senha atual está incorreta.', 401);
    }

    const { password: newPassword } = validateUsernameAndPassword(
      authenticatedUsername,
      newPasswordRaw
    );
    const newSalt = crypto.randomBytes(16).toString('hex');
    const newHash = hashPassword(newPassword, newSalt);

    writeStoredRecord({
      ...stored,
      salt: newSalt,
      passwordHash: newHash,
      updatedAt: new Date().toISOString(),
    });

    minTokenIssuedAt = Date.now();
    const { token, expiresAt } = signToken(stored.username);
    return {
      token,
      user: { username: stored.username },
      envManaged: false,
      expiresAt,
    };
  },

  logout(bearerToken: string | null): void {
    if (!bearerToken) return;
    const verified = verifyToken(bearerToken);
    if (verified) {
      revokedJtis.set(verified.jti, verified.exp);
    }
  },

  issueWsTicket(username: string): string {
    pruneTransientMaps();
    const ticket = crypto.randomBytes(24).toString('hex');
    wsTickets.set(ticket, {
      username,
      expiresAt: Date.now() + WS_TICKET_TTL_MS,
    });
    return ticket;
  },

  consumeWsTicket(ticket: string | null): AuthUser | null {
    if (!ticket) return null;
    pruneTransientMaps();
    const entry = wsTickets.get(ticket);
    if (!entry) return null;
    wsTickets.delete(ticket);
    if (entry.expiresAt <= Date.now()) {
      return null;
    }
    return { username: entry.username };
  },
};
