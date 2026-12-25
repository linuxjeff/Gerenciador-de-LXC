import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { WebSocketServer, type WebSocket } from 'ws';
import { AuthError, authService, canAccessContainer } from './src/server/authService.ts';
import {
  BackupCryptoError,
  BackupRemoteError,
  BackupValidationError,
  BackupWrongPasswordError,
  backupService,
} from './src/server/backupService.ts';
import { containerBackupService } from './src/server/containerBackupService.ts';
import { dockerCatalogService } from './src/server/dockerCatalogService.ts';
import { DockerValidationError, dockerService } from './src/server/dockerService.ts';
import { FileTransferError, fileService } from './src/server/fileService.ts';
import { FirewallValidationError, firewallService } from './src/server/firewallService.ts';
import { hostService } from './src/server/hostService.ts';
import { IpPoolValidationError, ipPoolService } from './src/server/ipPoolService.ts';
import { logService } from './src/server/logService.ts';
import { lxcCatalogService } from './src/server/lxcCatalogService.ts';
import { LxcValidationError, lxcService } from './src/server/lxcService.ts';
import { lxcSystemService } from './src/server/lxcSystemService.ts';
import { mdnsService } from './src/server/mdnsService.ts';
import {
  NetworkSetupValidationError,
  networkSetupService,
} from './src/server/networkSetupService.ts';
import { sessionStore } from './src/server/sessionStore.ts';
import { systemLogService } from './src/server/systemLogService.ts';
import {
  attachDockerTerminalSession,
  attachHostTerminalSession,
  attachTerminalSession,
} from './src/server/terminalService.ts';
import {
  TlsValidationError,
  tlsService,
  type ActiveTlsCredentials,
} from './src/server/tlsService.ts';
import { UfwValidationError, ufwService } from './src/server/ufwService.ts';
import type { AuthUser, FileTargetKind, PermissionKey, SystemLogCategory } from './src/types/lxc.ts';

const PORT =
  Number(process.env.LXC_PANEL_PORT) || (process.env.NODE_ENV === 'production' ? 80 : 3000);
const CONFIGURED_HTTP_PORT = Number(process.env.LXC_PANEL_PORT) || 80;
const LIVE_TLS_SWITCH =
  process.env.LXC_TLS_LIVE_SWITCH === 'true' ||
  (process.env.NODE_ENV === 'production' && process.env.LXC_TLS_PREVIEW_ONLY !== 'true');
const RELEASE_DIR = path.resolve(process.cwd(), 'release');
const DEFAULT_DEB_FILENAME = 'gerenciador-lxc_1.3.0_all.deb';

function resolveLatestDebFile(): { filename: string; filePath: string; sizeBytes: number } | null {
  try {
    if (!fs.existsSync(RELEASE_DIR)) return null;
    const files = fs
      .readdirSync(RELEASE_DIR)
      .filter((name) => /^gerenciador-lxc_[0-9][0-9A-Za-z.+~-]*_all\.deb$/.test(name))
      .map((filename) => {
        const filePath = path.join(RELEASE_DIR, filename);
        const stat = fs.statSync(filePath);
        return { filename, filePath, sizeBytes: stat.size, mtimeMs: stat.mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    if (files.length === 0) return null;
    return {
      filename: files[0].filename,
      filePath: files[0].filePath,
      sizeBytes: files[0].sizeBytes,
    };
  } catch {
    return null;
  }
}

interface AuthenticatedRequest extends express.Request {
  authUser?: AuthUser;
  authSessionJti?: string;
}

function extractBearerToken(req: express.Request): string | null {
  const authHeader = req.headers.authorization;
  if (!authHeader || typeof authHeader !== 'string') return null;
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || null;
}

function isBackgroundSyncRequest(req: express.Request): boolean {
  return String(req.headers['x-background-sync'] ?? '').trim() === '1';
}

const TRUST_PROXY_HEADERS = process.env.LXC_TRUST_PROXY === 'true';

function isLoopbackRemoteAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  const normalized = addr.trim().toLowerCase();
  return (
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === '::ffff:127.0.0.1'
  );
}

export function getClientIpKey(req: express.Request): string {
  const socketIp = req.socket?.remoteAddress || 'local';
  if (TRUST_PROXY_HEADERS && isLoopbackRemoteAddress(socketIp)) {
    const forwarded = req.headers['x-forwarded-for'];
    if (typeof forwarded === 'string' && forwarded.trim()) {
      const candidate = forwarded.split(',')[0].trim();
      if (net.isIP(candidate) !== 0) {
        return candidate;
      }
    }
  }
  return socketIp;
}

function extractClientMeta(req: express.Request): { ip: string; userAgent: string } {
  return {
    ip: getClientIpKey(req),
    userAgent: String(req.headers['user-agent'] ?? '').slice(0, 200),
  };
}

function requireSession(
  req: AuthenticatedRequest,
  res: express.Response,
  next: express.NextFunction
): void {
  const token = extractBearerToken(req);
  const verified = authService.verifyBearerTokenDetailed(token, {
    touchActivity: !isBackgroundSyncRequest(req),
  });
  if (!verified.ok) {
    res.status(401).json({ error: verified.message, code: verified.code });
    return;
  }
  req.authUser = verified.user;
  req.authSessionJti = verified.jti;
  next();
}

function requireAuth(
  req: AuthenticatedRequest,
  res: express.Response,
  next: express.NextFunction
): void {
  const token = extractBearerToken(req);
  const verified = authService.verifyBearerTokenDetailed(token, {
    touchActivity: !isBackgroundSyncRequest(req),
  });
  if (!verified.ok) {
    res.status(401).json({ error: verified.message, code: verified.code });
    return;
  }
  if (verified.user.passwordChangeRequired) {
    res.status(403).json({
      error: 'Troca de senha obrigatória antes de acessar o painel.',
      code: 'PASSWORD_CHANGE_REQUIRED',
    });
    return;
  }
  req.authUser = verified.user;
  req.authSessionJti = verified.jti;
  next();
}

function requireAnyPermission(...permissions: PermissionKey[]) {
  return (req: AuthenticatedRequest, res: express.Response, next: express.NextFunction): void => {
    const user = req.authUser;
    if (!user) {
      res.status(401).json({ error: 'Sessão expirada ou não autenticada.' });
      return;
    }
    const allowed = permissions.some((perm) => Boolean(user.permissions[perm]));
    if (!allowed) {
      res.status(403).json({
        error: 'Sua conta não possui permissão para executar esta ação.',
      });
      return;
    }
    next();
  };
}

function requirePermission(permission: PermissionKey) {
  return requireAnyPermission(permission);
}

function requireContainerAccess(getContainerName: (req: AuthenticatedRequest) => string | null) {
  return (req: AuthenticatedRequest, res: express.Response, next: express.NextFunction): void => {
    const user = req.authUser;
    if (!user) {
      res.status(401).json({ error: 'Sessão expirada ou não autenticada.' });
      return;
    }
    const containerName = getContainerName(req);
    if (!containerName || !canAccessContainer(user, containerName)) {
      res.status(403).json({
        error: 'Sua conta não tem acesso a este contêiner.',
      });
      return;
    }
    next();
  };
}

function enforceFileScope(
  req: AuthenticatedRequest,
  res: express.Response,
  target: FileTargetKind,
  containerName: string | null
): boolean {
  const user = req.authUser;
  if (!user) {
    res.status(401).json({ error: 'Sessão expirada ou não autenticada.' });
    return false;
  }
  if (target === 'host') {
    if (user.allowedContainers !== null || (!user.permissions.hostTerminal && !user.permissions.usersManage)) {
      res.status(403).json({
        error: 'Apenas administradores globais ou contas com acesso administrativo ao host podem acessar arquivos do servidor host.',
      });
      return false;
    }
    return true;
  }
  if (user.allowedContainers !== null) {
    if (!containerName || !canAccessContainer(user, containerName)) {
      res.status(403).json({
        error: 'Sua conta só tem permissão para arquivos do contêiner autorizado.',
      });
      return false;
    }
  }
  return true;
}

function requireGlobalAdmin(
  req: AuthenticatedRequest,
  res: express.Response,
  next: express.NextFunction
): void {
  const user = req.authUser;
  if (!user) {
    res.status(401).json({ error: 'Sessão expirada ou não autenticada.' });
    return;
  }
  if (!user.permissions.usersManage || user.allowedContainers !== null) {
    res.status(403).json({
      error: 'Apenas administradores globais podem alterar esta configuração.',
    });
    return;
  }
  next();
}

const SAFE_REDIRECT_HOST_REGEX =
  /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;

function buildRedirectUrl(
  req: express.Request,
  protocol: 'http' | 'https',
  port: number
): string {
  const rawHost = (req.hostname || '').trim().replace(/^\[|\]$/g, '');
  let host = 'gerenciador-lxc.local';
  if (rawHost && (net.isIP(rawHost) !== 0 || SAFE_REDIRECT_HOST_REGEX.test(rawHost))) {
    host = net.isIP(rawHost) === 6 ? `[${rawHost}]` : rawHost;
  }
  const isDefaultPort =
    (protocol === 'https' && port === 443) || (protocol === 'http' && port === 80);
  return `${protocol}://${host}${isDefaultPort ? '' : `:${port}`}/`;
}

function listenServer(server: http.Server | https.Server, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (err: NodeJS.ErrnoException) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '0.0.0.0');
  });
}

function closeServerGracefully(server: http.Server | https.Server | null): Promise<void> {
  if (!server) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const timeout = setTimeout(finish, 2000);
    try {
      server.close(() => {
        clearTimeout(timeout);
        finish();
      });
      if (typeof server.closeIdleConnections === 'function') {
        server.closeIdleConnections();
      }
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
    } catch {
      clearTimeout(timeout);
      finish();
    }
  });
}

async function startServer() {
  const app = express();
  app.disable('x-powered-by');
  let activeServer: http.Server | https.Server | null = null;
  let activePort = PORT;
  let tlsSwitchInProgress = false;

  app.use(express.json({ limit: '1mb' }));
  app.use(
    (
      err: unknown,
      _req: express.Request,
      res: express.Response,
      next: express.NextFunction
    ) => {
      if (err && typeof err === 'object') {
        const bodyErr = err as { type?: string; status?: number };
        if (bodyErr.type === 'entity.parse.failed' || bodyErr.status === 400) {
          res.status(400).json({ error: 'Corpo JSON inválido na requisição.' });
          return;
        }
        if (bodyErr.type === 'entity.too.large' || bodyErr.status === 413) {
          res.status(413).json({ error: 'Tamanho máximo da requisição excedido.' });
          return;
        }
      }
      next(err);
    }
  );
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
    if (process.env.NODE_ENV === 'production') {
      // Intentionally omits restrictive frame-ancestors so embedded panels/consoles remain compatible
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' ws: wss:; object-src 'none'; base-uri 'self'; form-action 'self'"
      );
    }
    if (req.secure || tlsService.getLiveProtocol() === 'https') {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
  });

  // Lightweight gzip compression for JSON API payloads >= 1 KB
  app.use((req, res, next) => {
    const acceptEncoding = String(req.headers['accept-encoding'] ?? '');
    if (!/\bgzip\b/i.test(acceptEncoding) || !req.path.startsWith('/api/')) {
      next();
      return;
    }
    const origJson = res.json.bind(res);
    res.json = ((body: unknown) => {
      if (res.headersSent || res.getHeader('content-encoding')) {
        return origJson(body);
      }
      try {
        const serialized = JSON.stringify(body);
        if (serialized && Buffer.byteLength(serialized, 'utf-8') >= 1024) {
          const compressed = zlib.gzipSync(Buffer.from(serialized, 'utf-8'), { level: 6 });
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.setHeader('Content-Encoding', 'gzip');
          res.setHeader('Vary', 'Accept-Encoding');
          res.setHeader('Content-Length', String(compressed.length));
          return res.send(compressed);
        }
      } catch {
        // Fallback to standard JSON response
      }
      return origJson(body);
    }) as express.Response['json'];
    next();
  });

  app.use((req: AuthenticatedRequest, res, next) => {
    const urlPath = req.path || req.originalUrl || '';
    if (
      !urlPath.startsWith('/api/') ||
      urlPath === '/api/health' ||
      urlPath === '/api/host/metrics' ||
      urlPath.startsWith('/api/system/logs')
    ) {
      next();
      return;
    }

    const startedAt = Date.now();
    let capturedError: string | undefined;
    const originalJson = res.json.bind(res);
    res.json = ((body: unknown) => {
      if (body && typeof body === 'object' && 'error' in (body as Record<string, unknown>)) {
        const errVal = (body as Record<string, unknown>).error;
        if (typeof errVal === 'string') {
          capturedError = errVal;
        }
      }
      return originalJson(body);
    }) as typeof res.json;

    res.on('finish', () => {
      const durationMs = Date.now() - startedAt;
      const status = res.statusCode;
      const method = req.method.toUpperCase();
      const isMutation = method !== 'GET' && method !== 'HEAD';
      const isKeyRead =
        urlPath === '/api/containers' ||
        urlPath === '/api/lxc/overview' ||
        urlPath === '/api/docker/overview';

      if (urlPath === '/api/auth/ping' && status < 400) {
        return;
      }

      if (status < 400 && !isMutation && !isKeyRead) {
        return;
      }

      const category: SystemLogCategory = urlPath.startsWith('/api/docker')
        ? 'docker'
        : urlPath.startsWith('/api/containers') || urlPath.startsWith('/api/lxc')
          ? 'lxc'
          : urlPath.startsWith('/api/firewall')
            ? 'firewall'
            : urlPath.startsWith('/api/files')
              ? 'files'
              : urlPath.startsWith('/api/security') || urlPath.startsWith('/api/backup')
                ? 'security'
                : urlPath.startsWith('/api/auth') || urlPath.startsWith('/api/users')
                  ? 'auth'
                  : 'api';

      const level = status >= 500 ? 'error' : status >= 400 ? 'warn' : isMutation ? 'info' : 'debug';

      systemLogService.record({
        level,
        category,
        source: `${method} ${urlPath}`,
        message: capturedError
          ? `${method} ${urlPath} -> HTTP ${status}: ${capturedError}`
          : `${method} ${urlPath} -> HTTP ${status} (${durationMs}ms)`,
        durationMs,
        details: {
          method,
          path: urlPath,
          statusCode: status,
          user: req.authUser?.username ?? null,
          scoped: req.authUser ? req.authUser.allowedContainers !== null : null,
        },
      });
    });

    next();
  });

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, service: 'gerenciador-de-lxc' });
  });

  app.get('/api/auth/status', (req, res) => {
    const token = extractBearerToken(req);
    res.json(authService.getStatus(token, isBackgroundSyncRequest(req)));
  });

  app.post('/api/auth/ping', (req, res) => {
    try {
      const result = authService.pingSession(extractBearerToken(req));
      res.json(result);
    } catch (error) {
      if (error instanceof AuthError) {
        const code = (error as AuthError & { code?: string }).code;
        res.status(error.statusCode).json({ error: error.message, ...(code ? { code } : {}) });
        return;
      }
      res.status(500).json({ error: 'Erro ao atualizar atividade da sessão.' });
    }
  });

  app.post('/api/auth/setup', (req, res) => {
    try {
      const session = authService.setupInitialAdmin(
        req.body?.username,
        req.body?.password,
        extractClientMeta(req)
      );
      res.status(201).json(session);
    } catch (error) {
      if (error instanceof AuthError) {
        res.status(error.statusCode).json({ error: error.message });
        return;
      }
      res.status(500).json({ error: 'Erro ao configurar acesso administrador.' });
    }
  });

  app.post('/api/auth/login', (req, res) => {
    try {
      const result = authService.login(
        req.body?.username,
        req.body?.password,
        getClientIpKey(req),
        extractClientMeta(req)
      );
      res.json(result);
    } catch (error) {
      if (error instanceof AuthError) {
        res.status(error.statusCode).json({ error: error.message });
        return;
      }
      res.status(500).json({ error: 'Erro ao autenticar usuário.' });
    }
  });

  app.post('/api/auth/login/verify-2fa', (req, res) => {
    try {
      const session = authService.verifyTwoFactorLogin(
        req.body?.challengeToken,
        req.body?.code,
        getClientIpKey(req),
        extractClientMeta(req)
      );
      res.json(session);
    } catch (error) {
      if (error instanceof AuthError) {
        res.status(error.statusCode).json({ error: error.message });
        return;
      }
      res.status(500).json({ error: 'Erro ao verificar código em dois fatores.' });
    }
  });

  app.post('/api/auth/logout', (req, res) => {
    authService.logout(extractBearerToken(req));
    res.json({ ok: true });
  });

  app.post('/api/auth/change-password', requireSession, (req: AuthenticatedRequest, res) => {
    try {
      const session = authService.changePassword(
        req.authUser!,
        req.body?.currentPassword,
        req.body?.newPassword,
        extractClientMeta(req)
      );
      res.json(session);
    } catch (error) {
      if (error instanceof AuthError) {
        res.status(error.statusCode).json({ error: error.message });
        return;
      }
      res.status(500).json({ error: 'Erro ao alterar senha.' });
    }
  });

  app.post('/api/auth/2fa/setup', requireAuth, (req: AuthenticatedRequest, res) => {
    try {
      const setup = authService.beginTwoFactorSetup(req.authUser!);
      res.json(setup);
    } catch (error) {
      if (error instanceof AuthError) {
        res.status(error.statusCode).json({ error: error.message });
        return;
      }
      res.status(500).json({ error: 'Erro ao iniciar configuração de dois fatores.' });
    }
  });

  app.post('/api/auth/2fa/enable', requireAuth, (req: AuthenticatedRequest, res) => {
    try {
      const result = authService.confirmTwoFactorSetup(req.authUser!, req.body?.code);
      res.json(result);
    } catch (error) {
      if (error instanceof AuthError) {
        res.status(error.statusCode).json({ error: error.message });
        return;
      }
      res.status(500).json({ error: 'Erro ao ativar autenticação em dois fatores.' });
    }
  });

  app.post('/api/auth/2fa/backup-codes', requireAuth, (req: AuthenticatedRequest, res) => {
    try {
      const result = authService.regenerateTwoFactorBackupCodes(
        req.authUser!,
        req.body?.currentPassword,
        req.body?.code
      );
      res.json(result);
    } catch (error) {
      if (error instanceof AuthError) {
        res.status(error.statusCode).json({ error: error.message });
        return;
      }
      res.status(500).json({ error: 'Erro ao regenerar códigos de recuperação.' });
    }
  });

  app.post('/api/auth/2fa/disable', requireAuth, (req: AuthenticatedRequest, res) => {
    try {
      const session = authService.disableTwoFactor(
        req.authUser!,
        req.body?.currentPassword,
        req.body?.code,
        extractClientMeta(req)
      );
      res.json(session);
    } catch (error) {
      if (error instanceof AuthError) {
        res.status(error.statusCode).json({ error: error.message });
        return;
      }
      res.status(500).json({ error: 'Erro ao desativar autenticação em dois fatores.' });
    }
  });

  app.post('/api/auth/2fa/snooze', requireAuth, (req: AuthenticatedRequest, res) => {
    try {
      const user = authService.snoozeTwoFactorReminder(req.authUser!, req.body?.days ?? 3);
      res.json({ user });
    } catch (error) {
      if (error instanceof AuthError) {
        res.status(error.statusCode).json({ error: error.message });
        return;
      }
      res.status(500).json({ error: 'Erro ao adiar lembrete de dois fatores.' });
    }
  });

  app.post(
    '/api/auth/ws-ticket',
    requireAuth,
    (req: AuthenticatedRequest, res) => {
      const ticket = authService.issueWsTicket(req.authUser!.username, req.authSessionJti!);
      res.json({ ticket });
    }
  );

  // User Management & Customizable Permissions (RBAC)
  app.get(
    '/api/users/session-policy',
    requireAuth,
    requireGlobalAdmin,
    (_req, res) => {
      res.json(authService.getSessionPolicyOverview());
    }
  );

  app.put(
    '/api/users/session-policy',
    requireAuth,
    requireGlobalAdmin,
    (req: AuthenticatedRequest, res) => {
      try {
        const result = authService.updateGlobalSessionPolicy(
          req.body ?? {},
          req.authUser!,
          req.authSessionJti
        );
        res.json(result);
      } catch (error) {
        if (error instanceof AuthError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        res.status(500).json({ error: 'Erro ao atualizar política global de sessão.' });
      }
    }
  );

  app.put(
    '/api/users/:id/session-policy',
    requireAuth,
    requireGlobalAdmin,
    (req: AuthenticatedRequest, res) => {
      try {
        const result = authService.updateUserSessionPolicy(
          req.params.id,
          req.body ?? {},
          req.authUser!,
          req.authSessionJti
        );
        res.json(result);
      } catch (error) {
        if (error instanceof AuthError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        res.status(500).json({ error: 'Erro ao atualizar regra individual de sessão.' });
      }
    }
  );

  app.get(
    '/api/users',
    requireAuth,
    requireGlobalAdmin,
    (_req, res) => {
      res.json({ users: authService.listUsers() });
    }
  );

  app.post(
    '/api/users',
    requireAuth,
    requireGlobalAdmin,
    (req, res) => {
      try {
        const user = authService.createUser(req.body ?? {});
        res.status(201).json({ user });
      } catch (error) {
        if (error instanceof AuthError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        res.status(500).json({ error: 'Erro ao criar usuário.' });
      }
    }
  );

  app.put(
    '/api/users/:id',
    requireAuth,
    requireGlobalAdmin,
    (req, res) => {
      try {
        const user = authService.updateUser(req.params.id, req.body ?? {});
        res.json({ user });
      } catch (error) {
        if (error instanceof AuthError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        res.status(500).json({ error: 'Erro ao atualizar usuário.' });
      }
    }
  );

  app.post(
    '/api/users/:id/reset-password',
    requireAuth,
    requireGlobalAdmin,
    (req, res) => {
      try {
        const requireChangeOnNextLogin = req.body?.requireChangeOnNextLogin !== false;
        const user = authService.resetUserPassword(
          req.params.id,
          req.body?.newPassword,
          requireChangeOnNextLogin
        );
        res.json({ user });
      } catch (error) {
        if (error instanceof AuthError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        res.status(500).json({ error: 'Erro ao redefinir senha do usuário.' });
      }
    }
  );

  app.post(
    '/api/users/:id/reset-2fa',
    requireAuth,
    requireGlobalAdmin,
    (req, res) => {
      try {
        const user = authService.resetUserTwoFactor(req.params.id);
        res.json({ user });
      } catch (error) {
        if (error instanceof AuthError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        res.status(500).json({ error: 'Erro ao resetar 2FA do usuário.' });
      }
    }
  );

  app.delete(
    '/api/users/:id',
    requireAuth,
    requireGlobalAdmin,
    (req: AuthenticatedRequest, res) => {
      try {
        authService.deleteUser(req.params.id, req.authUser!.id);
        res.json({ deleted: true });
      } catch (error) {
        if (error instanceof AuthError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        res.status(500).json({ error: 'Erro ao remover usuário.' });
      }
    }
  );

  app.get('/api/host/metrics', requireAuth, requirePermission('hostView'), async (_req, res) => {
    try {
      const metrics = await hostService.getHostMetrics(activePort);
      res.json(metrics);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Erro ao coletar métricas do servidor host.';
      res.status(500).json({ error: message });
    }
  });

  const buildMdnsDiagnosticContext = async () => {
    const tlsStatus = tlsService.getStatus();
    let ufwActive: boolean | null = null;
    let ufwAllowsMdns: boolean | null = null;
    let ufwAllowsActivePort: boolean | null = null;
    try {
      const ufw = await ufwService.getStatus();
      if (!ufw.sandboxMode && ufw.available) {
        ufwActive = ufw.active;
        const allowInRules = ufw.rules.filter(
          (r) => r.direction === 'in' && (r.action === 'allow' || r.action === 'limit')
        );
        ufwAllowsMdns = allowInRules.some(
          (r) =>
            (r.protocol === 'udp' || r.protocol === 'any') &&
            /\b5353\b/.test(r.to)
        );
        const portPattern = new RegExp(`\\b${activePort}\\b`);
        ufwAllowsActivePort = allowInRules.some(
          (r) =>
            (r.protocol === 'tcp' || r.protocol === 'any') &&
            portPattern.test(r.to)
        );
      }
    } catch {
      // ignore ufw probe error
    }
    return {
      httpsEnabled: tlsStatus.httpsEnabled,
      tlsCertCommonName: tlsStatus.certificate?.commonName ?? null,
      tlsCertSans: tlsStatus.certificate?.sans ?? [],
      ufwActive,
      ufwAllowsMdns,
      ufwAllowsActivePort,
    };
  };

  app.get(
    '/api/host/mdns/diagnose',
    requireAuth,
    requirePermission('hostView'),
    async (_req, res) => {
      try {
        const ctx = await buildMdnsDiagnosticContext();
        const diagnostics = await mdnsService.diagnose(ctx);
        res.json(diagnostics);
      } catch (error) {
        const message =
          error instanceof Error ? error.message : 'Erro ao executar diagnóstico mDNS.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.post(
    '/api/host/mdns/repair',
    requireAuth,
    requireGlobalAdmin,
    async (_req, res) => {
      try {
        const ctx = await buildMdnsDiagnosticContext();
        const diagnostics = await mdnsService.repair({
          ...ctx,
          syncAvahiXml: (httpsEnabled, port, forceReload) =>
            tlsService.syncAvahiRuntime(httpsEnabled, port, forceReload),
          allowUfwMdns: async () => {
            await ufwService.addRule({
              action: 'allow',
              direction: 'in',
              protocol: 'udp',
              port: '5353',
              from: 'any',
              comment: `mDNS Avahi (${mdnsService.getHostname()})`,
            });
            return true;
          },
          refreshContext: buildMdnsDiagnosticContext,
        });
        res.json(diagnostics);
      } catch (error) {
        const message =
          error instanceof Error ? error.message : 'Erro ao reparar configuração mDNS.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.get(
    '/api/containers',
    requireAuth,
    requireAnyPermission('containersView', 'filesRead', 'firewallView'),
    async (req: AuthenticatedRequest, res) => {
      try {
        const data = await lxcService.listContainers();
        const visibleContainers = data.containers.filter((c) =>
          canAccessContainer(req.authUser!, c.name)
        );
        res.json({
          ...data,
          containers: visibleContainers,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Erro ao listar contêineres.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.post(
    '/api/containers',
    requireAuth,
    requirePermission('containersCreate'),
    async (req: AuthenticatedRequest, res) => {
      if (req.authUser!.allowedContainers !== null) {
        res.status(403).json({
          error: 'Contas restritas a um contêiner específico não podem criar novos contêineres.',
        });
        return;
      }
      try {
        const created = await lxcService.createContainer(req.body ?? {});
        res.status(201).json({ container: created });
      } catch (error) {
        if (error instanceof LxcValidationError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message = error instanceof Error ? error.message : 'Erro ao criar contêiner.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.post(
    '/api/containers/:name/start',
    requireAuth,
    requirePermission('containersPower'),
    requireContainerAccess((req) => req.params.name),
    async (req, res) => {
      try {
        const updated = await lxcService.startContainer(req.params.name);
        firewallService.schedulePostStartSync(req.params.name);
        res.json({ container: updated });
      } catch (error) {
        if (error instanceof LxcValidationError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message = error instanceof Error ? error.message : 'Erro ao iniciar contêiner.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.post(
    '/api/containers/:name/stop',
    requireAuth,
    requirePermission('containersPower'),
    requireContainerAccess((req) => req.params.name),
    async (req, res) => {
      try {
        const updated = await lxcService.stopContainer(req.params.name);
        res.json({ container: updated });
      } catch (error) {
        if (error instanceof LxcValidationError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message = error instanceof Error ? error.message : 'Erro ao parar contêiner.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.post(
    '/api/containers/:name/restart',
    requireAuth,
    requirePermission('containersPower'),
    requireContainerAccess((req) => req.params.name),
    async (req, res) => {
      try {
        const updated = await lxcService.restartContainer(req.params.name);
        firewallService.schedulePostStartSync(req.params.name);
        res.json({ container: updated });
      } catch (error) {
        if (error instanceof LxcValidationError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message = error instanceof Error ? error.message : 'Erro ao reiniciar contêiner.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.get('/api/distros', requireAuth, requirePermission('containersView'), async (_req, res) => {
    try {
      const distros = await lxcCatalogService.listDistrosForHostArch();
      res.json({ distros });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Erro ao listar distribuições.';
      res.status(500).json({ error: message });
    }
  });

  app.get(
    '/api/lxc/catalog',
    requireAuth,
    requirePermission('containersView'),
    async (req: AuthenticatedRequest, res) => {
      if (req.authUser!.allowedContainers !== null) {
        res.status(403).json({
          error: 'Contas restritas a contêineres específicos não podem consultar o catálogo global de imagens LXC.',
        });
        return;
      }
      try {
        const catalog = await lxcCatalogService.getCatalog();
        res.json(catalog);
      } catch (error) {
        if (error instanceof LxcValidationError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message =
          error instanceof Error ? error.message : 'Erro ao carregar catálogo de imagens LXC.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.post(
    '/api/lxc/catalog/refresh',
    requireAuth,
    requirePermission('containersCreate'),
    async (req: AuthenticatedRequest, res) => {
      if (req.authUser!.allowedContainers !== null) {
        res.status(403).json({
          error: 'Contas restritas a contêineres específicos não podem atualizar o catálogo global de imagens LXC.',
        });
        return;
      }
      try {
        const catalog = await lxcCatalogService.refreshCatalog('manual');
        res.json(catalog);
      } catch (error) {
        if (error instanceof LxcValidationError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message =
          error instanceof Error ? error.message : 'Erro ao atualizar catálogo de imagens LXC.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.put(
    '/api/lxc/catalog/settings',
    requireAuth,
    requirePermission('containersCreate'),
    (req: AuthenticatedRequest, res) => {
      if (req.authUser!.allowedContainers !== null) {
        res.status(403).json({
          error: 'Contas restritas a contêineres específicos não podem alterar configurações do catálogo LXC.',
        });
        return;
      }
      try {
        const catalog = lxcCatalogService.updateSettings(req.body ?? {});
        res.json(catalog);
      } catch (error) {
        if (error instanceof LxcValidationError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message =
          error instanceof Error ? error.message : 'Erro ao salvar configuração de cache do catálogo LXC.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.get('/api/network-defaults', requireAuth, requirePermission('containersView'), async (_req, res) => {
    try {
      const defaults = await lxcService.getNetworkDefaults();
      res.json(defaults);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Erro ao detectar rede do host.';
      res.status(500).json({ error: message });
    }
  });

  app.get(
    '/api/lxc/ip-pools',
    requireAuth,
    requireAnyPermission('containersView', 'containersCreate', 'containersConfig'),
    async (req: AuthenticatedRequest, res) => {
      if (req.authUser!.allowedContainers !== null) {
        res.status(403).json({
          error: 'Contas restritas a contêineres específicos não podem consultar as faixas globais de IP.',
        });
        return;
      }
      try {
        const excludeContainer =
          typeof req.query.excludeContainer === 'string' && req.query.excludeContainer.trim()
            ? req.query.excludeContainer.trim()
            : undefined;
        const list = await lxcService.listContainers();
        const overview = ipPoolService.getOverview(list.containers, excludeContainer);
        res.json(overview);
      } catch (error) {
        const message =
          error instanceof Error ? error.message : 'Erro ao consultar faixas de IP do servidor.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.post(
    '/api/lxc/ip-pools',
    requireAuth,
    requirePermission('containersConfig'),
    async (req: AuthenticatedRequest, res) => {
      if (req.authUser!.allowedContainers !== null) {
        res.status(403).json({
          error: 'Contas restritas a contêineres específicos não podem cadastrar faixas de IP.',
        });
        return;
      }
      try {
        const pool = ipPoolService.createPool(req.body ?? {});
        const list = await lxcService.listContainers();
        const overview = ipPoolService.getOverview(list.containers);
        res.status(201).json({ pool, overview });
      } catch (error) {
        if (error instanceof IpPoolValidationError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message =
          error instanceof Error ? error.message : 'Erro ao cadastrar faixa de IP.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.put(
    '/api/lxc/ip-pools/:id',
    requireAuth,
    requirePermission('containersConfig'),
    async (req: AuthenticatedRequest, res) => {
      if (req.authUser!.allowedContainers !== null) {
        res.status(403).json({
          error: 'Contas restritas a contêineres específicos não podem editar faixas de IP.',
        });
        return;
      }
      try {
        const pool = ipPoolService.updatePool(req.params.id, req.body ?? {});
        const list = await lxcService.listContainers();
        const overview = ipPoolService.getOverview(list.containers);
        res.json({ pool, overview });
      } catch (error) {
        if (error instanceof IpPoolValidationError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message =
          error instanceof Error ? error.message : 'Erro ao atualizar faixa de IP.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.delete(
    '/api/lxc/ip-pools/:id',
    requireAuth,
    requirePermission('containersConfig'),
    async (req: AuthenticatedRequest, res) => {
      if (req.authUser!.allowedContainers !== null) {
        res.status(403).json({
          error: 'Contas restritas a contêineres específicos não podem remover faixas de IP.',
        });
        return;
      }
      try {
        ipPoolService.deletePool(req.params.id);
        const list = await lxcService.listContainers();
        const overview = ipPoolService.getOverview(list.containers);
        res.json({ deleted: true, overview });
      } catch (error) {
        if (error instanceof IpPoolValidationError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message =
          error instanceof Error ? error.message : 'Erro ao remover faixa de IP.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.get(
    '/api/network/setup',
    requireAuth,
    requireAnyPermission('containersView', 'containersCreate', 'containersConfig'),
    async (req: AuthenticatedRequest, res) => {
      if (req.authUser!.allowedContainers !== null) {
        res.status(403).json({
          error: 'Contas restritas a contêineres específicos não podem consultar a configuração de rede do host.',
        });
        return;
      }
      try {
        const overview = await networkSetupService.getOverview();
        res.json(overview);
      } catch (error) {
        if (error instanceof NetworkSetupValidationError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message =
          error instanceof Error
            ? error.message
            : 'Erro ao consultar configuração de bridge e macvlan.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.put(
    '/api/network/setup/config',
    requireAuth,
    requirePermission('containersConfig'),
    async (req: AuthenticatedRequest, res) => {
      if (req.authUser!.allowedContainers !== null) {
        res.status(403).json({
          error: 'Contas restritas a contêineres específicos não podem alterar a configuração de rede do host.',
        });
        return;
      }
      try {
        const overview = await networkSetupService.saveConfig(req.body ?? {});
        res.json(overview);
      } catch (error) {
        if (error instanceof NetworkSetupValidationError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message =
          error instanceof Error
            ? error.message
            : 'Erro ao salvar configuração de bridge e macvlan.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.post(
    '/api/network/setup/validate',
    requireAuth,
    requireAnyPermission('containersView', 'containersCreate', 'containersConfig'),
    async (req: AuthenticatedRequest, res) => {
      if (req.authUser!.allowedContainers !== null) {
        res.status(403).json({
          error: 'Contas restritas a contêineres específicos não podem validar a rede global do host.',
        });
        return;
      }
      try {
        const overview = await networkSetupService.validate();
        res.json(overview);
      } catch (error) {
        if (error instanceof NetworkSetupValidationError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message =
          error instanceof Error
            ? error.message
            : 'Erro ao executar validação de bridge e macvlan.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.post(
    '/api/network/setup/apply',
    requireAuth,
    requirePermission('containersConfig'),
    async (req: AuthenticatedRequest, res) => {
      if (req.authUser!.allowedContainers !== null) {
        res.status(403).json({
          error: 'Contas restritas a contêineres específicos não podem aplicar alterações de rede no host.',
        });
        return;
      }
      try {
        const overview = await networkSetupService.apply(req.body ?? {});
        res.json(overview);
      } catch (error) {
        if (error instanceof NetworkSetupValidationError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message =
          error instanceof Error
            ? error.message
            : 'Erro ao aplicar configuração de bridge e macvlan.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.get(
    '/api/lxc/overview',
    requireAuth,
    requirePermission('containersView'),
    async (req: AuthenticatedRequest, res) => {
      try {
        const overview = await lxcSystemService.getOverview(req.authUser!.allowedContainers);
        res.json(overview);
      } catch (error) {
        if (error instanceof LxcValidationError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message =
          error instanceof Error ? error.message : 'Erro ao consultar visão geral do LXC.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.post(
    '/api/lxc/images/pull',
    requireAuth,
    requirePermission('containersCreate'),
    async (req: AuthenticatedRequest, res) => {
      if (req.authUser!.allowedContainers !== null) {
        res.status(403).json({
          error: 'Contas restritas a um contêiner específico não podem baixar imagens globais do LXC.',
        });
        return;
      }
      try {
        const image = await lxcSystemService.pullCachedImage(req.body ?? {});
        res.status(201).json({ image });
      } catch (error) {
        if (error instanceof LxcValidationError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message = error instanceof Error ? error.message : 'Erro ao baixar imagem LXC.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.post(
    '/api/lxc/images/update-all',
    requireAuth,
    requirePermission('containersCreate'),
    async (req: AuthenticatedRequest, res) => {
      if (req.authUser!.allowedContainers !== null) {
        res.status(403).json({
          error:
            'Contas restritas a um contêiner específico não podem atualizar imagens globais do LXC.',
        });
        return;
      }
      try {
        const result = await lxcSystemService.updateAllCachedImages();
        res.json(result);
      } catch (error) {
        if (error instanceof LxcValidationError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message =
          error instanceof Error ? error.message : 'Erro ao atualizar imagens LXC em lote.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.post(
    '/api/lxc/images/:id/update',
    requireAuth,
    requirePermission('containersCreate'),
    async (req: AuthenticatedRequest, res) => {
      if (req.authUser!.allowedContainers !== null) {
        res.status(403).json({
          error:
            'Contas restritas a um contêiner específico não podem atualizar imagens globais do LXC.',
        });
        return;
      }
      try {
        const result = await lxcSystemService.updateCachedImage(req.params.id);
        res.json(result);
      } catch (error) {
        if (error instanceof LxcValidationError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message = error instanceof Error ? error.message : 'Erro ao atualizar imagem LXC.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.delete(
    '/api/lxc/images/:id',
    requireAuth,
    requirePermission('containersCreate'),
    async (req: AuthenticatedRequest, res) => {
      if (req.authUser!.allowedContainers !== null) {
        res.status(403).json({
          error: 'Contas restritas a um contêiner específico não podem remover imagens globais do LXC.',
        });
        return;
      }
      try {
        await lxcSystemService.removeCachedImage(req.params.id);
        res.json({ deleted: true });
      } catch (error) {
        if (error instanceof LxcValidationError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message = error instanceof Error ? error.message : 'Erro ao remover imagem LXC.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.put(
    '/api/lxc/daemon-config',
    requireAuth,
    requirePermission('containersConfig'),
    async (req: AuthenticatedRequest, res) => {
      if (req.authUser!.allowedContainers !== null) {
        res.status(403).json({
          error: 'Contas restritas a um contêiner específico não podem alterar a configuração global do daemon LXC.',
        });
        return;
      }
      try {
        const result = await lxcSystemService.updateDaemonConfig(req.body ?? {});
        res.json(result);
      } catch (error) {
        if (error instanceof LxcValidationError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message =
          error instanceof Error ? error.message : 'Erro ao salvar configuração global do LXC.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.get(
    '/api/containers/:name/config',
    requireAuth,
    requireAnyPermission('containersConfig', 'containersView'),
    requireContainerAccess((req) => req.params.name),
    async (req, res) => {
      try {
        const config = await lxcService.getContainerConfig(req.params.name);
        res.json({ config });
      } catch (error) {
        if (error instanceof LxcValidationError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message =
          error instanceof Error ? error.message : 'Erro ao ler configuração do contêiner.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.put(
    '/api/containers/:name/config',
    requireAuth,
    requirePermission('containersConfig'),
    requireContainerAccess((req) => req.params.name),
    async (req: AuthenticatedRequest, res) => {
      const requestedNewName =
        typeof req.body?.name === 'string' ? req.body.name.trim() : req.params.name;
      if (req.authUser!.allowedContainers !== null && requestedNewName && requestedNewName !== req.params.name) {
        res.status(403).json({
          error: 'Contas restritas a um contêiner específico não podem renomear o contêiner.',
        });
        return;
      }
      const allowHostPrivilegedConfig = Boolean(
        req.authUser!.allowedContainers === null &&
          (req.authUser!.permissions.usersManage || req.authUser!.permissions.hostTerminal)
      );
      try {
        const result = await lxcService.updateContainerConfig(req.params.name, req.body ?? {}, {
          allowHostPrivilegedConfig,
        });
        if (result.container.name !== req.params.name) {
          authService.renameAllowedContainer(req.params.name, result.container.name);
          await firewallService.renameContainer(req.params.name, result.container.name);
        }
        res.json(result);
      } catch (error) {
        if (error instanceof LxcValidationError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message =
          error instanceof Error ? error.message : 'Erro ao atualizar parâmetros do contêiner.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.post(
    '/api/containers/:name/expand-disk',
    requireAuth,
    requirePermission('containersConfig'),
    requireContainerAccess((req) => req.params.name),
    async (req, res) => {
      try {
        const newSizeGb = Number(req.body?.newSizeGb);
        const updated = await lxcService.expandContainerDisk(req.params.name, newSizeGb);
        res.json({ container: updated });
      } catch (error) {
        if (error instanceof LxcValidationError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message = error instanceof Error ? error.message : 'Erro ao expandir disco.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.get(
    '/api/containers/:name/logs/stream',
    requireAuth,
    requirePermission('containersLogs'),
    requireContainerAccess((req) => req.params.name),
    async (req, res) => {
      try {
        const containerName = req.params.name;
        const context = await lxcService.getStreamContext(containerName);

        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        res.flushHeaders();

        const safeWrite = (chunk: string) => {
          if (res.writableEnded || res.destroyed) return;
          try {
            res.write(chunk);
          } catch {
            // ignore broken client socket
          }
        };

        const unsubscribe = logService.subscribeContainerLogs(
          containerName,
          context,
          (entry) => {
            safeWrite(`event: log\ndata: ${JSON.stringify(entry)}\n\n`);
          }
        );

        const keepAliveTimer = setInterval(() => {
          safeWrite(': keepalive\n\n');
        }, 25000);

        req.on('close', () => {
          clearInterval(keepAliveTimer);
          unsubscribe();
          if (!res.writableEnded) res.end();
        });
      } catch (error) {
        if (error instanceof LxcValidationError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message = error instanceof Error ? error.message : 'Erro ao abrir stream de logs.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.delete(
    '/api/containers/:name',
    requireAuth,
    requirePermission('containersDelete'),
    requireContainerAccess((req) => req.params.name),
    async (req, res) => {
      try {
        await lxcService.deleteContainer(req.params.name);
        await firewallService.deleteContainerRules(req.params.name);
        res.json({ deleted: true });
      } catch (error) {
        if (error instanceof LxcValidationError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message = error instanceof Error ? error.message : 'Erro ao remover contêiner.';
        res.status(500).json({ error: message });
      }
    }
  );

  // Container Firewall Management (iptables LXC_PANEL_FWD / LXC_PANEL_NAT)
  app.get(
    '/api/firewall',
    requireAuth,
    requirePermission('firewallView'),
    async (req: AuthenticatedRequest, res) => {
      try {
        const state = await firewallService.getState(req.authUser!.allowedContainers);
        res.json(state);
      } catch (error) {
        const message =
          error instanceof Error ? error.message : 'Erro ao carregar regras de firewall.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.post(
    '/api/firewall/rules',
    requireAuth,
    requirePermission('firewallManage'),
    async (req: AuthenticatedRequest, res) => {
      const containerName =
        typeof req.body?.containerName === 'string' ? req.body.containerName.trim() : '';
      if (!containerName || !canAccessContainer(req.authUser!, containerName)) {
        res.status(403).json({
          error: 'Sua conta não tem permissão para gerenciar o firewall deste contêiner.',
        });
        return;
      }
      try {
        const rule = await firewallService.createRule(req.body ?? {});
        res.status(201).json({ rule });
      } catch (error) {
        if (error instanceof FirewallValidationError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message =
          error instanceof Error ? error.message : 'Erro ao criar regra de firewall.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.put(
    '/api/firewall/rules/:id',
    requireAuth,
    requirePermission('firewallManage'),
    async (req: AuthenticatedRequest, res) => {
      const existing = firewallService.findRuleById(req.params.id);
      if (!existing) {
        res.status(404).json({ error: 'Regra de firewall não encontrada.' });
        return;
      }
      if (!canAccessContainer(req.authUser!, existing.containerName)) {
        res.status(403).json({
          error: 'Sua conta não tem permissão para alterar regras deste contêiner.',
        });
        return;
      }
      try {
        const rule = await firewallService.updateRule(req.params.id, req.body ?? {});
        res.json({ rule });
      } catch (error) {
        if (error instanceof FirewallValidationError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message =
          error instanceof Error ? error.message : 'Erro ao atualizar regra de firewall.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.delete(
    '/api/firewall/rules/:id',
    requireAuth,
    requirePermission('firewallManage'),
    async (req: AuthenticatedRequest, res) => {
      const existing = firewallService.findRuleById(req.params.id);
      if (!existing) {
        res.status(404).json({ error: 'Regra de firewall não encontrada.' });
        return;
      }
      if (!canAccessContainer(req.authUser!, existing.containerName)) {
        res.status(403).json({
          error: 'Sua conta não tem permissão para remover regras deste contêiner.',
        });
        return;
      }
      try {
        await firewallService.deleteRule(req.params.id);
        res.json({ deleted: true });
      } catch (error) {
        if (error instanceof FirewallValidationError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message =
          error instanceof Error ? error.message : 'Erro ao remover regra de firewall.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.put(
    '/api/firewall/containers/:name/policy',
    requireAuth,
    requirePermission('firewallManage'),
    requireContainerAccess((req) => req.params.name),
    async (req, res) => {
      try {
        const policy = await firewallService.setContainerPolicy(
          req.params.name,
          req.body?.inboundPolicy,
          req.body?.outboundPolicy
        );
        res.json({ policy });
      } catch (error) {
        if (error instanceof FirewallValidationError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message =
          error instanceof Error ? error.message : 'Erro ao atualizar política padrão de firewall.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.post(
    '/api/firewall/sync',
    requireAuth,
    requirePermission('firewallManage'),
    async (_req, res) => {
      try {
        const result = await firewallService.syncAll();
        res.json(result);
      } catch (error) {
        const message =
          error instanceof Error ? error.message : 'Erro ao sincronizar regras com o iptables.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.get(
    '/api/firewall/diagnostics',
    requireAuth,
    requirePermission('firewallView'),
    async (req: AuthenticatedRequest, res) => {
      try {
        const diag = await firewallService.getDiagnostics(req.authUser!.allowedContainers);
        res.json(diag);
      } catch (error) {
        const message =
          error instanceof Error ? error.message : 'Erro ao consultar diagnóstico do firewall.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.post(
    '/api/firewall/probe',
    requireAuth,
    requirePermission('firewallView'),
    async (req: AuthenticatedRequest, res) => {
      const containerName =
        typeof req.body?.containerName === 'string' ? req.body.containerName.trim() : '';
      if (!containerName || !canAccessContainer(req.authUser!, containerName)) {
        res.status(403).json({
          error: 'Sua conta não tem permissão para testar o firewall deste contêiner.',
        });
        return;
      }
      try {
        const result = await firewallService.probePort({
          containerName,
          protocol: req.body?.protocol,
          port: Number(req.body?.port),
        });
        res.json(result);
      } catch (error) {
        if (error instanceof FirewallValidationError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message =
          error instanceof Error ? error.message : 'Erro ao executar teste de bloqueio de porta.';
        res.status(500).json({ error: message });
      }
    }
  );

  // Host UFW Firewall Management (global host scope only)
  app.get(
    '/api/firewall/ufw',
    requireAuth,
    requirePermission('firewallView'),
    async (req: AuthenticatedRequest, res) => {
      if (req.authUser!.allowedContainers !== null) {
        res.status(403).json({
          error: 'O firewall do servidor (UFW) está disponível apenas para contas com acesso global.',
        });
        return;
      }
      try {
        const status = await ufwService.getStatus();
        res.json(status);
      } catch (error) {
        const message =
          error instanceof Error ? error.message : 'Erro ao consultar o status do UFW.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.post(
    '/api/firewall/ufw/toggle',
    requireAuth,
    requirePermission('firewallManage'),
    async (req: AuthenticatedRequest, res) => {
      if (req.authUser!.allowedContainers !== null) {
        res.status(403).json({
          error: 'Apenas contas com acesso global podem alterar o estado do UFW.',
        });
        return;
      }
      try {
        const status = await ufwService.toggleEnabled(req.body ?? {});
        res.json(status);
      } catch (error) {
        if (error instanceof UfwValidationError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message =
          error instanceof Error ? error.message : 'Erro ao ativar/desativar o UFW.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.put(
    '/api/firewall/ufw/defaults',
    requireAuth,
    requirePermission('firewallManage'),
    async (req: AuthenticatedRequest, res) => {
      if (req.authUser!.allowedContainers !== null) {
        res.status(403).json({
          error: 'Apenas contas com acesso global podem alterar as políticas padrão do UFW.',
        });
        return;
      }
      try {
        const status = await ufwService.updateDefaults(req.body ?? {});
        res.json(status);
      } catch (error) {
        if (error instanceof UfwValidationError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message =
          error instanceof Error ? error.message : 'Erro ao atualizar políticas padrão do UFW.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.put(
    '/api/firewall/ufw/logging',
    requireAuth,
    requirePermission('firewallManage'),
    async (req: AuthenticatedRequest, res) => {
      if (req.authUser!.allowedContainers !== null) {
        res.status(403).json({
          error: 'Apenas contas com acesso global podem alterar os logs do UFW.',
        });
        return;
      }
      try {
        const status = await ufwService.setLogging(req.body?.level);
        res.json(status);
      } catch (error) {
        if (error instanceof UfwValidationError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message =
          error instanceof Error ? error.message : 'Erro ao configurar logs do UFW.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.post(
    '/api/firewall/ufw/rules',
    requireAuth,
    requirePermission('firewallManage'),
    async (req: AuthenticatedRequest, res) => {
      if (req.authUser!.allowedContainers !== null) {
        res.status(403).json({
          error: 'Apenas contas com acesso global podem adicionar regras UFW.',
        });
        return;
      }
      try {
        const status = await ufwService.addRule(req.body ?? {});
        res.status(201).json(status);
      } catch (error) {
        if (error instanceof UfwValidationError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message =
          error instanceof Error ? error.message : 'Erro ao criar regra no UFW.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.post(
    '/api/firewall/ufw/presets',
    requireAuth,
    requirePermission('firewallManage'),
    async (req: AuthenticatedRequest, res) => {
      if (req.authUser!.allowedContainers !== null) {
        res.status(403).json({
          error: 'Apenas contas com acesso global podem aplicar modelos UFW.',
        });
        return;
      }
      try {
        const status = await ufwService.applyPreset(req.body ?? {});
        res.json(status);
      } catch (error) {
        if (error instanceof UfwValidationError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message =
          error instanceof Error ? error.message : 'Erro ao aplicar modelo de regras UFW.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.delete(
    '/api/firewall/ufw/rules/:number',
    requireAuth,
    requirePermission('firewallManage'),
    async (req: AuthenticatedRequest, res) => {
      if (req.authUser!.allowedContainers !== null) {
        res.status(403).json({
          error: 'Apenas contas com acesso global podem remover regras UFW.',
        });
        return;
      }
      try {
        const status = await ufwService.deleteRule(req.params.number);
        res.json(status);
      } catch (error) {
        if (error instanceof UfwValidationError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message =
          error instanceof Error ? error.message : 'Erro ao remover regra UFW.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.post(
    '/api/firewall/ufw/reload',
    requireAuth,
    requirePermission('firewallManage'),
    async (req: AuthenticatedRequest, res) => {
      if (req.authUser!.allowedContainers !== null) {
        res.status(403).json({
          error: 'Apenas contas com acesso global podem recarregar o UFW.',
        });
        return;
      }
      try {
        const status = await ufwService.reload();
        res.json(status);
      } catch (error) {
        if (error instanceof UfwValidationError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message = error instanceof Error ? error.message : 'Erro ao recarregar o UFW.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.post(
    '/api/firewall/ufw/reset',
    requireAuth,
    requirePermission('firewallManage'),
    async (req: AuthenticatedRequest, res) => {
      if (req.authUser!.allowedContainers !== null) {
        res.status(403).json({
          error: 'Apenas contas com acesso global podem resetar o UFW.',
        });
        return;
      }
      try {
        const status = await ufwService.reset();
        res.json(status);
      } catch (error) {
        if (error instanceof UfwValidationError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message = error instanceof Error ? error.message : 'Erro ao resetar o UFW.';
        res.status(500).json({ error: message });
      }
    }
  );

  // Docker Container Management (configurable data-root, disk quotas, resources, live stats)
  app.get(
    '/api/docker/overview',
    requireAuth,
    requirePermission('dockerView'),
    async (req: AuthenticatedRequest, res) => {
      try {
        const overview = await dockerService.getOverview();
        if (req.authUser!.allowedContainers !== null) {
          res.json({
            ...overview,
            containers: overview.containers.filter((c) =>
              canAccessContainer(req.authUser!, c.name)
            ),
          });
          return;
        }
        res.json(overview);
      } catch (error) {
        const message =
          error instanceof Error ? error.message : 'Erro ao consultar ambiente Docker.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.post(
    '/api/docker/containers',
    requireAuth,
    requirePermission('dockerManage'),
    async (req: AuthenticatedRequest, res) => {
      if (req.authUser!.allowedContainers !== null) {
        res.status(403).json({
          error: 'Contas restritas a contêineres específicos não podem criar novos contêineres Docker.',
        });
        return;
      }
      try {
        const container = await dockerService.createContainer(req.body ?? {});
        res.status(201).json({ container });
      } catch (error) {
        if (error instanceof DockerValidationError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message =
          error instanceof Error ? error.message : 'Erro ao criar contêiner Docker.';
        res.status(500).json({ error: message });
      }
    }
  );

  for (const action of ['start', 'stop', 'restart', 'pause', 'unpause'] as const) {
    app.post(
      `/api/docker/containers/:name/${action}`,
      requireAuth,
      requirePermission('dockerManage'),
      requireContainerAccess((req) => req.params.name),
      async (req, res) => {
        try {
          const container = await dockerService.powerAction(req.params.name, action);
          res.json({ container });
        } catch (error) {
          if (error instanceof DockerValidationError) {
            res.status(error.statusCode).json({ error: error.message });
            return;
          }
          const message =
            error instanceof Error ? error.message : `Erro ao executar ${action} no contêiner Docker.`;
          res.status(500).json({ error: message });
        }
      }
    );
  }

  app.put(
    '/api/docker/containers/:name',
    requireAuth,
    requirePermission('dockerManage'),
    requireContainerAccess((req) => req.params.name),
    async (req: AuthenticatedRequest, res) => {
      const requestedNewName =
        typeof req.body?.newName === 'string' ? req.body.newName.trim() : '';
      if (
        req.authUser!.allowedContainers !== null &&
        requestedNewName &&
        requestedNewName !== req.params.name
      ) {
        res.status(403).json({
          error: 'Contas restritas a contêineres específicos não podem renomear contêineres Docker.',
        });
        return;
      }
      try {
        const container = await dockerService.updateContainer(req.params.name, req.body ?? {});
        res.json({ container });
      } catch (error) {
        if (error instanceof DockerValidationError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message =
          error instanceof Error ? error.message : 'Erro ao atualizar contêiner Docker.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.post(
    '/api/docker/containers/:name/expand-disk',
    requireAuth,
    requirePermission('dockerManage'),
    requireContainerAccess((req) => req.params.name),
    async (req, res) => {
      try {
        const container = await dockerService.expandContainerDisk(
          req.params.name,
          req.body?.newSizeGb
        );
        res.json({ container });
      } catch (error) {
        if (error instanceof DockerValidationError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message =
          error instanceof Error ? error.message : 'Erro ao expandir disco do contêiner Docker.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.delete(
    '/api/docker/containers/:name',
    requireAuth,
    requirePermission('dockerManage'),
    requireContainerAccess((req) => req.params.name),
    async (req, res) => {
      try {
        const removeData = req.query.removeData === 'true';
        await dockerService.deleteContainer(req.params.name, removeData);
        res.json({ deleted: true });
      } catch (error) {
        if (error instanceof DockerValidationError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message =
          error instanceof Error ? error.message : 'Erro ao remover contêiner Docker.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.get(
    '/api/docker/containers/:name/logs/stream',
    requireAuth,
    requirePermission('dockerView'),
    requireContainerAccess((req) => req.params.name),
    async (req, res) => {
      try {
        const containerName = req.params.name;
        const context = await dockerService.getStreamContext(containerName);

        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        res.flushHeaders();

        const safeWrite = (chunk: string) => {
          if (res.writableEnded || res.destroyed) return;
          try {
            res.write(chunk);
          } catch {
            // ignore broken client socket
          }
        };

        const unsubscribe = logService.subscribeDockerLogs(
          containerName,
          { isDockerCli: context.isDockerCli, isRunning: context.isRunning },
          (entry) => {
            safeWrite(`event: log\ndata: ${JSON.stringify(entry)}\n\n`);
          }
        );

        const keepAliveTimer = setInterval(() => {
          safeWrite(': keepalive\n\n');
        }, 25000);

        req.on('close', () => {
          clearInterval(keepAliveTimer);
          unsubscribe();
          if (!res.writableEnded) res.end();
        });
      } catch (error) {
        if (error instanceof DockerValidationError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message =
          error instanceof Error ? error.message : 'Erro ao abrir stream de logs Docker.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.get(
    '/api/docker/catalog/featured',
    requireAuth,
    requirePermission('dockerView'),
    (req: AuthenticatedRequest, res) => {
      const category =
        typeof req.query.category === 'string' ? req.query.category.trim() : 'all';
      const validCategories = new Set([
        'all',
        'media',
        'web',
        'database',
        'automation',
        'network',
        'cloud',
        'devtools',
      ]);
      const safeCategory = (validCategories.has(category) ? category : 'all') as
        | 'all'
        | 'media'
        | 'web'
        | 'database'
        | 'automation'
        | 'network'
        | 'cloud'
        | 'devtools';
      res.json(dockerCatalogService.getFeatured(safeCategory));
    }
  );

  app.get(
    '/api/docker/catalog/search',
    requireAuth,
    requirePermission('dockerView'),
    async (req: AuthenticatedRequest, res) => {
      try {
        const q = typeof req.query.q === 'string' ? req.query.q : '';
        const data = await dockerCatalogService.searchRepositories(q);
        res.json(data);
      } catch (error) {
        const message =
          error instanceof Error ? error.message : 'Erro ao pesquisar no catálogo Docker Hub.';
        res.status(400).json({ error: message });
      }
    }
  );

  app.get(
    '/api/docker/catalog/tags',
    requireAuth,
    requirePermission('dockerView'),
    async (req: AuthenticatedRequest, res) => {
      try {
        const repo = typeof req.query.repo === 'string' ? req.query.repo : '';
        const filter = typeof req.query.q === 'string' ? req.query.q : '';
        const data = await dockerCatalogService.listRepositoryTags(repo, filter);
        res.json(data);
      } catch (error) {
        const message =
          error instanceof Error ? error.message : 'Erro ao listar versões (tags) da imagem.';
        res.status(400).json({ error: message });
      }
    }
  );

  app.get(
    '/api/docker/images/pull-jobs',
    requireAuth,
    requirePermission('dockerView'),
    (_req, res) => {
      res.json({ jobs: dockerService.listPullJobs() });
    }
  );

  app.post(
    '/api/docker/images/pull-jobs',
    requireAuth,
    requirePermission('dockerManage'),
    async (req: AuthenticatedRequest, res) => {
      if (req.authUser!.allowedContainers !== null) {
        res.status(403).json({
          error:
            'Contas restritas a um contêiner específico não podem baixar imagens globais do Docker.',
        });
        return;
      }
      try {
        const job = await dockerService.startPullJob(req.body?.image);
        res.status(202).json({ job });
      } catch (error) {
        if (error instanceof DockerValidationError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message =
          error instanceof Error ? error.message : 'Erro ao iniciar download de imagem Docker.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.get(
    '/api/docker/images/pull-jobs/:id',
    requireAuth,
    requirePermission('dockerView'),
    (req, res) => {
      const job = dockerService.getPullJob(req.params.id);
      if (!job) {
        res.status(404).json({ error: 'Tarefa de download de imagem não encontrada.' });
        return;
      }
      res.json({ job });
    }
  );

  app.delete(
    '/api/docker/images/pull-jobs/:id',
    requireAuth,
    requirePermission('dockerManage'),
    (req: AuthenticatedRequest, res) => {
      if (req.authUser!.allowedContainers !== null) {
        res.status(403).json({
          error:
            'Contas restritas a um contêiner específico não podem cancelar downloads globais do Docker.',
        });
        return;
      }
      try {
        const job = dockerService.cancelPullJob(req.params.id);
        res.json({ job });
      } catch (error) {
        if (error instanceof DockerValidationError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message =
          error instanceof Error ? error.message : 'Erro ao cancelar download de imagem Docker.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.post(
    '/api/docker/images/pull',
    requireAuth,
    requirePermission('dockerManage'),
    async (req: AuthenticatedRequest, res) => {
      if (req.authUser!.allowedContainers !== null) {
        res.status(403).json({
          error:
            'Contas restritas a um contêiner específico não podem baixar imagens globais do Docker.',
        });
        return;
      }
      req.setTimeout(0);
      res.setTimeout(0);
      try {
        const image = await dockerService.pullImage(req.body?.image);
        res.status(201).json({ image });
      } catch (error) {
        if (error instanceof DockerValidationError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message =
          error instanceof Error ? error.message : 'Erro ao baixar imagem Docker.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.post(
    '/api/docker/images/update',
    requireAuth,
    requirePermission('dockerManage'),
    async (req: AuthenticatedRequest, res) => {
      if (req.authUser!.allowedContainers !== null) {
        res.status(403).json({
          error:
            'Contas restritas a um contêiner específico não podem atualizar imagens globais do Docker.',
        });
        return;
      }
      req.setTimeout(0);
      res.setTimeout(0);
      try {
        const result = await dockerService.updateImage(req.body?.image);
        res.json(result);
      } catch (error) {
        if (error instanceof DockerValidationError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message =
          error instanceof Error ? error.message : 'Erro ao atualizar imagem Docker.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.post(
    '/api/docker/images/update-all',
    requireAuth,
    requirePermission('dockerManage'),
    async (req: AuthenticatedRequest, res) => {
      if (req.authUser!.allowedContainers !== null) {
        res.status(403).json({
          error:
            'Contas restritas a um contêiner específico não podem atualizar imagens globais do Docker.',
        });
        return;
      }
      try {
        const result = await dockerService.updateAllImages();
        res.json(result);
      } catch (error) {
        if (error instanceof DockerValidationError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message =
          error instanceof Error ? error.message : 'Erro ao atualizar imagens Docker em lote.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.delete(
    '/api/docker/images/:id',
    requireAuth,
    requirePermission('dockerManage'),
    async (req: AuthenticatedRequest, res) => {
      if (req.authUser!.allowedContainers !== null) {
        res.status(403).json({
          error:
            'Contas restritas a um contêiner específico não podem remover imagens globais do Docker.',
        });
        return;
      }
      try {
        await dockerService.removeImage(req.params.id);
        res.json({ deleted: true });
      } catch (error) {
        if (error instanceof DockerValidationError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message =
          error instanceof Error ? error.message : 'Erro ao remover imagem Docker.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.put(
    '/api/docker/daemon-config',
    requireAuth,
    requirePermission('dockerConfig'),
    async (req: AuthenticatedRequest, res) => {
      if (req.authUser!.allowedContainers !== null) {
        res.status(403).json({
          error: 'Contas restritas a contêineres específicos não podem alterar configurações globais do daemon Docker.',
        });
        return;
      }
      try {
        const result = await dockerService.updateDaemonConfig(req.body ?? {});
        res.json(result);
      } catch (error) {
        if (error instanceof DockerValidationError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message =
          error instanceof Error ? error.message : 'Erro ao salvar configuração do daemon Docker.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.post(
    '/api/docker/networks/lan',
    requireAuth,
    requirePermission('dockerManage'),
    async (req: AuthenticatedRequest, res) => {
      if (req.authUser!.allowedContainers !== null) {
        res.status(403).json({
          error: 'Contas restritas a contêineres específicos não podem criar redes Docker globais.',
        });
        return;
      }
      try {
        const network = await dockerService.createLanNetwork(req.body ?? {});
        res.status(201).json({ network });
      } catch (error) {
        if (error instanceof DockerValidationError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message =
          error instanceof Error ? error.message : 'Erro ao criar rede LAN Docker.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.delete(
    '/api/docker/networks/:name',
    requireAuth,
    requirePermission('dockerManage'),
    async (req: AuthenticatedRequest, res) => {
      if (req.authUser!.allowedContainers !== null) {
        res.status(403).json({
          error: 'Contas restritas a contêineres específicos não podem remover redes Docker globais.',
        });
        return;
      }
      try {
        await dockerService.deleteNetwork(req.params.name);
        res.json({ deleted: true });
      } catch (error) {
        if (error instanceof DockerValidationError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message =
          error instanceof Error ? error.message : 'Erro ao remover rede Docker.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.post(
    '/api/docker/networks/:name/repair',
    requireAuth,
    requirePermission('dockerManage'),
    async (req: AuthenticatedRequest, res) => {
      if (req.authUser!.allowedContainers !== null) {
        res.status(403).json({
          error: 'Contas restritas a contêineres específicos não podem alterar redes Docker globais.',
        });
        return;
      }
      try {
        const network = await dockerService.repairLanNetwork(req.params.name);
        res.json({ network });
      } catch (error) {
        if (error instanceof DockerValidationError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message =
          error instanceof Error ? error.message : 'Erro ao corrigir rede LAN Docker.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.get(
    '/api/package/deb/status',
    requireAuth,
    requireAnyPermission('hostView', 'usersManage'),
    (req: AuthenticatedRequest, res) => {
      if (req.authUser!.allowedContainers !== null) {
        res.status(403).json({
          error: 'Contas restritas a contêineres específicos não podem consultar pacotes do servidor.',
        });
        return;
      }
      const latest = resolveLatestDebFile();
      if (!latest) {
        res.json({ available: false, filename: DEFAULT_DEB_FILENAME, sizeBytes: null });
        return;
      }
      res.json({ available: true, filename: latest.filename, sizeBytes: latest.sizeBytes });
    }
  );

  app.get(
    '/api/package/deb',
    requireAuth,
    requireAnyPermission('hostView', 'usersManage'),
    (req: AuthenticatedRequest, res) => {
      if (req.authUser!.allowedContainers !== null) {
        res.status(403).json({
          error: 'Contas restritas a contêineres específicos não podem baixar pacotes do servidor.',
        });
        return;
      }
      const latest = resolveLatestDebFile();
      if (!latest) {
        res.status(404).json({
          error: 'Pacote .deb ainda não foi gerado. Execute "npm run build:deb" no projeto.',
        });
        return;
      }
      res.download(latest.filePath, latest.filename);
    }
  );

  const parseTargetKind = (raw: unknown): FileTargetKind => {
    if (raw === 'container') return 'container';
    return 'host';
  };

  app.get(
    '/api/files/list',
    requireAuth,
    requirePermission('filesRead'),
    async (req: AuthenticatedRequest, res) => {
      try {
        const target = parseTargetKind(req.query.target);
        const containerName =
          typeof req.query.container === 'string' && req.query.container.trim()
            ? req.query.container.trim()
            : null;
        if (!enforceFileScope(req, res, target, containerName)) return;
        const dirPath = typeof req.query.path === 'string' ? req.query.path : '/root';
        const result = await fileService.listDirectory(target, containerName, dirPath);
        res.json(result);
      } catch (error) {
        if (error instanceof FileTransferError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message = error instanceof Error ? error.message : 'Erro ao listar arquivos.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.post(
    '/api/files/upload',
    requireAuth,
    requirePermission('filesWrite'),
    async (req: AuthenticatedRequest, res) => {
      try {
        const target = parseTargetKind(req.query.target);
        const containerName =
          typeof req.query.container === 'string' && req.query.container.trim()
            ? req.query.container.trim()
            : null;
        if (!enforceFileScope(req, res, target, containerName)) return;
        const dirPath = typeof req.query.path === 'string' ? req.query.path : '/root';
        const filename = typeof req.query.filename === 'string' ? req.query.filename : '';

        const result = await fileService.uploadFileStream(
          target,
          containerName,
          dirPath,
          filename,
          req
        );
        res.status(201).json(result);
      } catch (error) {
        if (error instanceof FileTransferError) {
          if (!res.headersSent) {
            res.status(error.statusCode).json({ error: error.message });
          }
          return;
        }
        const message = error instanceof Error ? error.message : 'Erro ao enviar arquivo.';
        if (!res.headersSent) {
          res.status(500).json({ error: message });
        }
      }
    }
  );

  app.post(
    '/api/files/mkdir',
    requireAuth,
    requirePermission('filesWrite'),
    async (req: AuthenticatedRequest, res) => {
      try {
        const target = parseTargetKind(req.body?.target);
        const containerName =
          typeof req.body?.container === 'string' && req.body.container.trim()
            ? req.body.container.trim()
            : null;
        if (!enforceFileScope(req, res, target, containerName)) return;
        const parentPath = typeof req.body?.path === 'string' ? req.body.path : '/root';
        const folderName = typeof req.body?.name === 'string' ? req.body.name : '';

        const created = await fileService.createDirectory(
          target,
          containerName,
          parentPath,
          folderName
        );
        res.status(201).json(created);
      } catch (error) {
        if (error instanceof FileTransferError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message = error instanceof Error ? error.message : 'Erro ao criar pasta.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.get(
    '/api/files/download',
    requireAuth,
    requirePermission('filesRead'),
    async (req: AuthenticatedRequest, res) => {
      try {
        const target = parseTargetKind(req.query.target);
        const containerName =
          typeof req.query.container === 'string' && req.query.container.trim()
            ? req.query.container.trim()
            : null;
        if (!enforceFileScope(req, res, target, containerName)) return;
        const filePath = typeof req.query.path === 'string' ? req.query.path : '';

        const opened = await fileService.openDownloadStream(target, containerName, filePath);
        const safeAscii = opened.filename.replace(/["\\\r\n]/g, '_');

        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="${safeAscii}"; filename*=UTF-8''${encodeURIComponent(opened.filename)}`
        );
        if (typeof opened.sizeBytes === 'number' && opened.sizeBytes >= 0) {
          res.setHeader('Content-Length', String(opened.sizeBytes));
        }

        let cleanedUp = false;
        const cleanupDownload = () => {
          if (cleanedUp) return;
          cleanedUp = true;
          try {
            opened.cleanup?.();
          } catch {
            // ignore cleanup errors
          }
        };

        res.on('finish', cleanupDownload);
        res.on('close', cleanupDownload);

        opened.stream.on('error', () => {
          cleanupDownload();
          if (!res.headersSent) {
            res.status(500).json({ error: 'Erro durante a leitura do arquivo.' });
          } else if (!res.writableEnded) {
            res.end();
          }
        });

        opened.stream.pipe(res);
      } catch (error) {
        if (error instanceof FileTransferError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message = error instanceof Error ? error.message : 'Erro ao baixar arquivo.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.delete(
    '/api/files',
    requireAuth,
    requirePermission('filesWrite'),
    async (req: AuthenticatedRequest, res) => {
      try {
        const target = parseTargetKind(req.query.target);
        const containerName =
          typeof req.query.container === 'string' && req.query.container.trim()
            ? req.query.container.trim()
            : null;
        if (!enforceFileScope(req, res, target, containerName)) return;
        const targetPath = typeof req.query.path === 'string' ? req.query.path : '';

        await fileService.deletePath(target, containerName, targetPath);
        res.json({ deleted: true });
      } catch (error) {
        if (error instanceof FileTransferError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message = error instanceof Error ? error.message : 'Erro ao remover item.';
        res.status(500).json({ error: message });
      }
    }
  );

  // System & Diagnostic Logs (global administrators / operators with hostView or containersLogs)
  app.get(
    '/api/system/logs',
    requireAuth,
    requireAnyPermission('hostView', 'containersLogs'),
    (req: AuthenticatedRequest, res) => {
      if (req.authUser!.allowedContainers !== null) {
        res.status(403).json({
          error: 'Contas restritas a um contêiner específico não podem acessar logs globais do sistema.',
        });
        return;
      }
      const result = systemLogService.list({
        category: typeof req.query.category === 'string' ? req.query.category : undefined,
        level: typeof req.query.level === 'string' ? req.query.level : undefined,
        search: typeof req.query.search === 'string' ? req.query.search : undefined,
        limit: typeof req.query.limit === 'string' ? Number(req.query.limit) : undefined,
      });
      res.json(result);
    }
  );

  app.get(
    '/api/system/logs/stream',
    requireAuth,
    requireAnyPermission('hostView', 'containersLogs'),
    (req: AuthenticatedRequest, res) => {
      if (req.authUser!.allowedContainers !== null) {
        res.status(403).json({
          error: 'Contas restritas a um contêiner específico não podem acessar logs globais do sistema.',
        });
        return;
      }

      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders();

      const safeWrite = (chunk: string) => {
        if (res.writableEnded || res.destroyed) return;
        try {
          res.write(chunk);
        } catch {
          // ignore broken client socket
        }
      };

      const unsubscribe = systemLogService.subscribe((entry) => {
        safeWrite(`event: log\ndata: ${JSON.stringify(entry)}\n\n`);
      });

      const keepAliveTimer = setInterval(() => {
        safeWrite(': keepalive\n\n');
      }, 25000);

      req.on('close', () => {
        clearInterval(keepAliveTimer);
        unsubscribe();
        if (!res.writableEnded) res.end();
      });
    }
  );

  app.delete(
    '/api/system/logs',
    requireAuth,
    requireAnyPermission('usersManage', 'containersConfig', 'hostTerminal'),
    (req: AuthenticatedRequest, res) => {
      if (req.authUser!.allowedContainers !== null) {
        res.status(403).json({
          error: 'Contas restritas a um contêiner específico não podem limpar logs globais do sistema.',
        });
        return;
      }
      systemLogService.clear();
      res.json({ cleared: true });
    }
  );

  app.get(
    '/api/system/diagnostics',
    requireAuth,
    requireAnyPermission('hostView', 'containersLogs'),
    async (req: AuthenticatedRequest, res) => {
      if (req.authUser!.allowedContainers !== null) {
        res.status(403).json({
          error: 'Contas restritas a um contêiner específico não podem executar diagnóstico global do sistema.',
        });
        return;
      }
      try {
        const list = await lxcService.listContainers();
        const diagnostics = await systemLogService.collectDiagnostics(
          list.driver,
          list.driverLabel
        );
        res.json(diagnostics);
      } catch (error) {
        const message =
          error instanceof Error ? error.message : 'Erro ao coletar diagnóstico do sistema.';
        res.status(500).json({ error: message });
      }
    }
  );

  const terminalWss = new WebSocketServer({
    noServer: true,
    maxPayload: 64 * 1024,
  });

  interface TrackedSessionSocket {
    ws: WebSocket;
    kind: 'session' | 'terminal';
    userId: string;
  }

  const trackedSessionSockets = new Map<string, Set<TrackedSessionSocket>>();

  const trackSessionSocket = (sessionJti: string, entry: TrackedSessionSocket) => {
    let bucket = trackedSessionSockets.get(sessionJti);
    if (!bucket) {
      bucket = new Set();
      trackedSessionSockets.set(sessionJti, bucket);
    }
    bucket.add(entry);
    const cleanup = () => {
      const set = trackedSessionSockets.get(sessionJti);
      if (!set) return;
      set.delete(entry);
      if (set.size === 0) {
        trackedSessionSockets.delete(sessionJti);
      }
    };
    entry.ws.once('close', cleanup);
    entry.ws.once('error', cleanup);
  };

  const unsubscribeSessionTerminated = sessionStore.onSessionTerminated(
    (jti, code, message) => {
      const bucket = trackedSessionSockets.get(jti);
      if (!bucket || bucket.size === 0) return;
      const closeCode =
        code === 'SESSION_IDLE_EXPIRED'
          ? 4401
          : code === 'SESSION_CONCURRENT_LIMIT'
            ? 4402
            : 4400;
      for (const entry of Array.from(bucket)) {
        try {
          if (entry.ws.readyState === 1) {
            if (entry.kind === 'session') {
              entry.ws.send(
                JSON.stringify({
                  type: 'SESSION_TERMINATED',
                  code,
                  reason: message,
                })
              );
            } else {
              entry.ws.send(
                JSON.stringify({
                  type: 'output',
                  data: `\r\n\x1b[31m[Sessão encerrada] ${message}\x1b[0m\r\n`,
                })
              );
              entry.ws.send(
                JSON.stringify({
                  type: 'error',
                  message,
                })
              );
            }
          }
          entry.ws.close(closeCode, code);
        } catch {
          try {
            entry.ws.terminate();
          } catch {
            // ignore
          }
        }
      }
      trackedSessionSockets.delete(jti);
    }
  );

  const unsubscribePolicyUpdated = sessionStore.onPolicyUpdated((affectedUserId) => {
    const userCache = new Map<string, AuthUser | null>();
    for (const bucket of trackedSessionSockets.values()) {
      for (const entry of bucket) {
        if (entry.kind !== 'session') continue;
        if (affectedUserId !== null && entry.userId !== affectedUserId) continue;
        if (entry.ws.readyState !== 1) continue;
        if (!userCache.has(entry.userId)) {
          userCache.set(entry.userId, authService.resolveLiveUserById(entry.userId));
        }
        const liveUser = userCache.get(entry.userId);
        if (!liveUser) continue;
        try {
          entry.ws.send(
            JSON.stringify({
              type: 'POLICY_UPDATED',
              user: liveUser,
            })
          );
        } catch {
          // ignore broken socket
        }
      }
    }
  });

  const attachTerminalUpgrades = (targetServer: http.Server | https.Server) => {
    const existingUpgradeListeners = targetServer.listeners('upgrade').slice();
    targetServer.removeAllListeners('upgrade');

    targetServer.on('upgrade', (req, socket, head) => {
      const parsedUrl = new URL(req.url || '/', 'http://localhost');
      const isSessionWs = parsedUrl.pathname === '/api/auth/session-ws';
      const containerMatch = parsedUrl.pathname.match(/^\/api\/containers\/([^/]+)\/terminal$/);
      const dockerMatch = parsedUrl.pathname.match(/^\/api\/docker\/containers\/([^/]+)\/terminal$/);
      const isHostTerminal = parsedUrl.pathname === '/api/host/terminal';

      if (!isSessionWs && !containerMatch && !dockerMatch && !isHostTerminal) {
        for (const listener of existingUpgradeListeners) {
          (listener as (...args: unknown[]) => void).call(targetServer, req, socket, head);
        }
        return;
      }

      const originHeader = req.headers.origin;
      if (originHeader) {
        try {
          const originHost = new URL(originHeader).host;
          const forwardedHost = String(req.headers['x-forwarded-host'] ?? '')
            .split(',')[0]
            .trim();
          const hostHeader = String(req.headers.host ?? '').trim();
          if (originHost !== forwardedHost && originHost !== hostHeader) {
            socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
            socket.destroy();
            return;
          }
        } catch {
          socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
          socket.destroy();
          return;
        }
      }

      const ticketParam = parsedUrl.searchParams.get('ticket');
      const authHeader = req.headers.authorization;
      const headerBearer =
        typeof authHeader === 'string'
          ? authHeader.match(/^Bearer\s+(.+)$/i)?.[1]?.trim() || null
          : null;

      let authedUser: AuthUser | null = null;
      let sessionJti: string | null = null;

      const ticketAuth = authService.consumeWsTicketDetailed(ticketParam);
      if (ticketAuth) {
        authedUser = ticketAuth.user;
        sessionJti = ticketAuth.sessionJti;
      } else if (headerBearer) {
        const bearerAuth = authService.verifyBearerTokenDetailed(headerBearer, {
          touchActivity: false,
        });
        if (bearerAuth.ok) {
          authedUser = bearerAuth.user;
          sessionJti = bearerAuth.jti;
        }
      }

      if (!authedUser || !sessionJti) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }

      if (authedUser.passwordChangeRequired) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }

      if (isSessionWs) {
        const connectedUser = authedUser;
        const connectedJti = sessionJti;
        terminalWss.handleUpgrade(req, socket, head, (ws) => {
          trackSessionSocket(connectedJti, {
            ws,
            kind: 'session',
            userId: connectedUser.id,
          });
          try {
            ws.send(JSON.stringify({ type: 'SESSION_READY', user: connectedUser }));
          } catch {
            // ignore
          }
          // Heartbeat messages do NOT renew lastActivityAt on the server
          ws.on('message', (raw) => {
            try {
              const text = typeof raw === 'string' ? raw : raw.toString('utf-8');
              if (text.length > 256) return;
              const msg = JSON.parse(text) as { type?: string };
              if (msg?.type === 'PING' && ws.readyState === 1) {
                ws.send(JSON.stringify({ type: 'PONG' }));
              }
            } catch {
              // ignore malformed keepalive messages
            }
          });
        });
        return;
      }

      const requiredWsPerm: PermissionKey = isHostTerminal
        ? 'hostTerminal'
        : dockerMatch
          ? 'dockerTerminal'
          : 'containersTerminal';
      if (!authedUser.permissions[requiredWsPerm]) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }

      const cols = Number(parsedUrl.searchParams.get('cols')) || 80;
      const rows = Number(parsedUrl.searchParams.get('rows')) || 24;
      const connectedUser = authedUser;
      const connectedJti = sessionJti;

      if (isHostTerminal) {
        if (authedUser.allowedContainers !== null) {
          socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
          socket.destroy();
          return;
        }
        terminalWss.handleUpgrade(req, socket, head, (ws) => {
          trackSessionSocket(connectedJti, {
            ws,
            kind: 'terminal',
            userId: connectedUser.id,
          });
          void attachHostTerminalSession(ws, cols, rows, activePort);
        });
        return;
      }

      if (dockerMatch) {
        let dockerName: string;
        try {
          dockerName = decodeURIComponent(dockerMatch[1]);
        } catch {
          socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
          socket.destroy();
          return;
        }
        if (!canAccessContainer(authedUser, dockerName)) {
          socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
          socket.destroy();
          return;
        }
        terminalWss.handleUpgrade(req, socket, head, (ws) => {
          trackSessionSocket(connectedJti, {
            ws,
            kind: 'terminal',
            userId: connectedUser.id,
          });
          void attachDockerTerminalSession(ws, dockerName, cols, rows);
        });
        return;
      }

      let containerName: string;
      try {
        containerName = decodeURIComponent(containerMatch![1]);
      } catch {
        socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
        socket.destroy();
        return;
      }
      if (!canAccessContainer(authedUser, containerName)) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }
      terminalWss.handleUpgrade(req, socket, head, (ws) => {
        trackSessionSocket(connectedJti, {
          ws,
          kind: 'terminal',
          userId: connectedUser.id,
        });
        void attachTerminalSession(ws, containerName, cols, rows);
      });
    });
  };

  const createHttpsServerFromCreds = (creds: ActiveTlsCredentials): https.Server => {
    const server = https.createServer(
      {
        key: creds.key,
        cert: creds.cert,
        ...(creds.ca ? { ca: creds.ca } : {}),
        minVersion: 'TLSv1.2',
      },
      app
    );
    attachTerminalUpgrades(server);
    return server;
  };

  const prepareSwitchToHttps = async (
    creds: ActiveTlsCredentials
  ): Promise<{ liveSwitched: boolean; finalize: (() => void) | null }> => {
    if (!LIVE_TLS_SWITCH) {
      return { liveSwitched: false, finalize: null };
    }

    // Hot-swap certificate in-place when already running HTTPS on the same port
    if (activeServer instanceof https.Server && activePort === creds.httpsPort) {
      activeServer.setSecureContext({
        key: creds.key,
        cert: creds.cert,
        ...(creds.ca ? { ca: creds.ca } : {}),
        minVersion: 'TLSv1.2',
      });
      tlsService.setLiveProtocol('https');
      mdnsService.setEndpoint('https', creds.httpsPort);
      return { liveSwitched: true, finalize: null };
    }

    // Switching across ports (standard: HTTP 80 -> HTTPS 443, or HTTP -> new HTTPS port)
    if (creds.httpsPort !== activePort) {
      const nextHttpsServer = createHttpsServerFromCreds(creds);
      try {
        await listenServer(nextHttpsServer, creds.httpsPort);
      } catch (err) {
        const e = err as NodeJS.ErrnoException;
        const reason =
          e.code === 'EADDRINUSE'
            ? `A porta HTTPS ${creds.httpsPort} já está em uso por outro processo.`
            : e.code === 'EACCES'
              ? `Sem permissão para abrir a porta HTTPS ${creds.httpsPort} (execute como root ou escolha porta >= 1024).`
              : e.message || String(err);
        throw new TlsValidationError(reason, 400);
      }

      const previousServer = activeServer;
      activeServer = nextHttpsServer;
      activePort = creds.httpsPort;
      tlsService.setLiveProtocol('https');
      mdnsService.setEndpoint('https', creds.httpsPort);

      return {
        liveSwitched: true,
        finalize: () => {
          void closeServerGracefully(previousServer).then(() => {
            console.log(
              `[TLS] HTTPS ativo na porta ${creds.httpsPort}. Servidor HTTP comum encerrado.`
            );
          });
        },
      };
    }

    // Same-port HTTP -> HTTPS transition: close HTTP after JSON response flushes, then bind HTTPS
    const previousServer = activeServer;
    return {
      liveSwitched: true,
      finalize: () => {
        void (async () => {
          await closeServerGracefully(previousServer);
          const nextHttpsServer = createHttpsServerFromCreds(creds);
          try {
            await listenServer(nextHttpsServer, creds.httpsPort);
            activeServer = nextHttpsServer;
            activePort = creds.httpsPort;
            tlsService.setLiveProtocol('https');
            mdnsService.setEndpoint('https', creds.httpsPort);
            console.log(
              `[TLS] HTTPS ativo na porta ${creds.httpsPort}. Servidor HTTP comum encerrado.`
            );
          } catch (err) {
            console.error('[TLS] Falha ao iniciar HTTPS na mesma porta; restaurando HTTP:', err);
            const fallbackHttp = http.createServer(app);
            attachTerminalUpgrades(fallbackHttp);
            await listenServer(fallbackHttp, PORT);
            activeServer = fallbackHttp;
            activePort = PORT;
            tlsService.setLiveProtocol('http');
            mdnsService.setEndpoint('http', PORT);
          }
        })();
      },
    };
  };

  const prepareSwitchToHttp = async (): Promise<{
    liveSwitched: boolean;
    finalize: (() => void) | null;
  }> => {
    if (!LIVE_TLS_SWITCH || !(activeServer instanceof https.Server)) {
      return { liveSwitched: false, finalize: null };
    }

    if (PORT !== activePort) {
      const nextHttpServer = http.createServer(app);
      attachTerminalUpgrades(nextHttpServer);
      await listenServer(nextHttpServer, PORT);
      const previousServer = activeServer;
      activeServer = nextHttpServer;
      activePort = PORT;
      tlsService.setLiveProtocol('http');
      mdnsService.setEndpoint('http', PORT);
      return {
        liveSwitched: true,
        finalize: () => {
          void closeServerGracefully(previousServer).then(() => {
            console.log(`[TLS] HTTPS desativado. Servidor HTTP reativado na porta ${PORT}.`);
          });
        },
      };
    }

    const previousServer = activeServer;
    return {
      liveSwitched: true,
      finalize: () => {
        void (async () => {
          await closeServerGracefully(previousServer);
          const nextHttpServer = http.createServer(app);
          attachTerminalUpgrades(nextHttpServer);
          await listenServer(nextHttpServer, PORT);
          activeServer = nextHttpServer;
          activePort = PORT;
          tlsService.setLiveProtocol('http');
          mdnsService.setEndpoint('http', PORT);
          console.log(`[TLS] HTTPS desativado. Servidor HTTP reativado na porta ${PORT}.`);
        })();
      },
    };
  };

  // HTTPS / TLS Certificate Management (strictly global administrators)
  app.get('/api/security/tls', requireAuth, requireGlobalAdmin, (_req, res) => {
    res.json(tlsService.getStatus());
  });

  app.get('/api/security/tls/certificate.crt', requireAuth, requireGlobalAdmin, (_req, res) => {
    const cert = tlsService.getPublicCertificatePem();
    if (!cert) {
      res.status(404).json({ error: 'Nenhum certificado HTTPS ativo para download.' });
      return;
    }
    res.setHeader('Content-Type', 'application/x-x509-ca-cert; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${cert.filename}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(cert.pem);
  });

  app.post(
    '/api/security/tls/custom',
    requireAuth,
    requireGlobalAdmin,
    async (req: AuthenticatedRequest, res) => {
      if (tlsSwitchInProgress) {
        res.status(409).json({
          error: 'Já existe uma atualização de certificado TLS em andamento. Aguarde alguns segundos.',
        });
        return;
      }
      tlsSwitchInProgress = true;
      try {
        tlsService.installCustomCertificate(req.body ?? {}, req.authUser!.username);
        const creds = tlsService.getActiveCredentials();
        if (!creds) {
          throw new TlsValidationError('Falha ao carregar o certificado recém-instalado.', 500);
        }

        const transition = await prepareSwitchToHttps(creds);
        const updatedStatus = tlsService.getStatus();
        const redirectUrl = transition.liveSwitched
          ? buildRedirectUrl(req, 'https', creds.httpsPort)
          : null;

        if (transition.finalize) {
          res.on('finish', () => {
            setTimeout(() => {
              transition.finalize?.();
            }, 150);
          });
        }

        res.json({
          status: updatedStatus,
          liveSwitched: transition.liveSwitched,
          redirectUrl,
          message: transition.liveSwitched
            ? `Certificado instalado com sucesso! O HTTP comum foi desativado e o painel agora responde somente em HTTPS na porta ${creds.httpsPort}.`
            : `Certificado instalado e validado com sucesso (porta HTTPS ${creds.httpsPort}). Em produção (Debian 13), o HTTP comum é desativado automaticamente.`,
        });
      } catch (error) {
        if (error instanceof TlsValidationError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message =
          error instanceof Error ? error.message : 'Erro ao instalar certificado TLS.';
        res.status(500).json({ error: message });
      } finally {
        tlsSwitchInProgress = false;
      }
    }
  );

  app.post(
    '/api/security/tls/self-signed',
    requireAuth,
    requireGlobalAdmin,
    async (req: AuthenticatedRequest, res) => {
      if (tlsSwitchInProgress) {
        res.status(409).json({
          error: 'Já existe uma atualização de certificado TLS em andamento. Aguarde alguns segundos.',
        });
        return;
      }
      tlsSwitchInProgress = true;
      try {
        await tlsService.generateSelfSignedCertificate(req.body ?? {}, req.authUser!.username);
        const creds = tlsService.getActiveCredentials();
        if (!creds) {
          throw new TlsValidationError('Falha ao carregar o certificado autoassinado gerado.', 500);
        }

        const transition = await prepareSwitchToHttps(creds);
        const updatedStatus = tlsService.getStatus();
        const redirectUrl = transition.liveSwitched
          ? buildRedirectUrl(req, 'https', creds.httpsPort)
          : null;

        if (transition.finalize) {
          res.on('finish', () => {
            setTimeout(() => {
              transition.finalize?.();
            }, 150);
          });
        }

        res.json({
          status: updatedStatus,
          liveSwitched: transition.liveSwitched,
          redirectUrl,
          message: transition.liveSwitched
            ? `Certificado autoassinado gerado e ativado! O HTTP comum foi desativado e o painel agora responde somente em HTTPS na porta ${creds.httpsPort}.`
            : `Certificado autoassinado gerado e validado com sucesso (porta HTTPS ${creds.httpsPort}). Em produção (Debian 13), o HTTP comum é desativado automaticamente.`,
        });
      } catch (error) {
        if (error instanceof TlsValidationError) {
          res.status(error.statusCode).json({ error: error.message });
          return;
        }
        const message =
          error instanceof Error ? error.message : 'Erro ao gerar certificado autoassinado.';
        res.status(500).json({ error: message });
      } finally {
        tlsSwitchInProgress = false;
      }
    }
  );

  app.delete(
    '/api/security/tls',
    requireAuth,
    requireGlobalAdmin,
    async (req: AuthenticatedRequest, res) => {
      if (tlsSwitchInProgress) {
        res.status(409).json({
          error: 'Já existe uma atualização de certificado TLS em andamento. Aguarde alguns segundos.',
        });
        return;
      }
      tlsSwitchInProgress = true;
      try {
        tlsService.disableTls(req.authUser!.username);
        const transition = await prepareSwitchToHttp();
        const updatedStatus = tlsService.getStatus();
        const redirectUrl = transition.liveSwitched ? buildRedirectUrl(req, 'http', PORT) : null;

        if (transition.finalize) {
          res.on('finish', () => {
            setTimeout(() => {
              transition.finalize?.();
            }, 150);
          });
        }

        res.json({
          status: updatedStatus,
          liveSwitched: transition.liveSwitched,
          redirectUrl,
          message: transition.liveSwitched
            ? `Certificado removido. O servidor voltou para HTTP comum na porta ${PORT}.`
            : 'Certificado removido com sucesso.',
        });
      } catch (error) {
        const message =
          error instanceof Error ? error.message : 'Erro ao remover certificado HTTPS.';
        res.status(500).json({ error: message });
      } finally {
        tlsSwitchInProgress = false;
      }
    }
  );

  // -------------------------------------------------------------------------
  // Backup & Restore (Streaming ZIP64, AES-256-GCM, Cloud & 24/7 Scheduler)
  // -------------------------------------------------------------------------

  const sendBackupError = (res: express.Response, error: unknown, fallbackMessage: string) => {
    if (error instanceof BackupWrongPasswordError) {
      res.status(error.statusCode).json({ error: error.message, code: error.code });
      return;
    }
    if (
      error instanceof BackupValidationError ||
      error instanceof BackupCryptoError ||
      error instanceof BackupRemoteError
    ) {
      res.status(error.statusCode).json({ error: error.message });
      return;
    }
    const message = error instanceof Error ? error.message : fallbackMessage;
    res.status(500).json({ error: message });
  };

  app.get('/api/backup/overview', requireAuth, requireGlobalAdmin, (_req, res) => {
    try {
      res.json(backupService.getOverview());
    } catch (error) {
      sendBackupError(res, error, 'Erro ao carregar visão geral de backups.');
    }
  });

  app.post('/api/backup/download-ticket', requireAuth, requireGlobalAdmin, (req, res) => {
    try {
      const result = backupService.issueDownloadTicket(req.body ?? {});
      res.json(result);
    } catch (error) {
      sendBackupError(res, error, 'Erro ao emitir ticket temporário de download.');
    }
  });

  // One-time 60s ticket download route (no session token in URL)
  app.get('/api/backup/download/:ticket', async (req, res) => {
    const entry = backupService.consumeDownloadTicket(req.params.ticket || '');
    if (!entry) {
      res.status(401).json({
        error: 'Ticket de download inválido, já utilizado ou expirado. Gere um novo download.',
      });
      return;
    }

    const safeFilename = path
      .basename(entry.filename)
      .replace(/["\\\r\n]/g, '_');

    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${safeFilename}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    try {
      await backupService.streamTicketDownload(entry, res);
    } catch (error) {
      if (!res.headersSent) {
        sendBackupError(res, error, 'Erro ao transmitir backup em streaming.');
      } else if (!res.writableEnded) {
        res.destroy();
      }
    }
  });

  app.post('/api/backup/local', requireAuth, requireGlobalAdmin, async (req, res) => {
    try {
      const copy = await backupService.createLocalCopy(req.body ?? {});
      res.status(201).json({ copy, overview: backupService.getOverview() });
    } catch (error) {
      sendBackupError(res, error, 'Erro ao salvar cópia local de backup.');
    }
  });

  app.delete('/api/backup/local/:id', requireAuth, requireGlobalAdmin, (req, res) => {
    try {
      backupService.deleteLocalCopy(req.params.id);
      res.json({ deleted: true, overview: backupService.getOverview() });
    } catch (error) {
      sendBackupError(res, error, 'Erro ao excluir cópia local de backup.');
    }
  });

  app.post('/api/backup/restore/init', requireAuth, requireGlobalAdmin, (req, res) => {
    try {
      const result = backupService.initRestoreUpload(req.body?.filename, req.body?.totalBytes);
      res.status(201).json(result);
    } catch (error) {
      sendBackupError(res, error, 'Erro ao iniciar envio de restauração.');
    }
  });

  app.put(
    '/api/backup/restore/chunk/:uploadId',
    requireAuth,
    requireGlobalAdmin,
    async (req, res) => {
      try {
        const offset = Number(req.query.offset);
        const result = await backupService.writeRestoreChunk(req.params.uploadId, offset, req);
        res.json(result);
      } catch (error) {
        sendBackupError(res, error, 'Erro ao receber bloco do arquivo de backup.');
      }
    }
  );

  app.post(
    '/api/backup/restore/complete/:uploadId',
    requireAuth,
    requireGlobalAdmin,
    async (req, res) => {
      try {
        const result = await backupService.completeRestoreUpload(req.params.uploadId);
        res.json(result);
      } catch (error) {
        sendBackupError(res, error, 'Erro ao finalizar envio do arquivo de backup.');
      }
    }
  );

  app.delete('/api/backup/restore/upload/:uploadId', requireAuth, requireGlobalAdmin, (req, res) => {
    try {
      backupService.cancelRestoreUpload(req.params.uploadId);
      res.json({ canceled: true });
    } catch (error) {
      sendBackupError(res, error, 'Erro ao cancelar envio temporário.');
    }
  });

  app.post(
    '/api/backup/restore/execute',
    requireAuth,
    requireGlobalAdmin,
    async (req: AuthenticatedRequest, res) => {
      try {
        const result = await backupService.executeRestore(
          req.body ?? {},
          req.authUser!,
          req.authSessionJti
        );
        res.json({ result, overview: backupService.getOverview() });
      } catch (error) {
        sendBackupError(res, error, 'Erro ao restaurar backup.');
      }
    }
  );

  app.put('/api/backup/remote', requireAuth, requireGlobalAdmin, async (req, res) => {
    try {
      const remote = await backupService.updateRemoteConfig(req.body ?? {});
      res.json({ remote, overview: backupService.getOverview() });
    } catch (error) {
      sendBackupError(res, error, 'Erro ao salvar destino remoto de backup.');
    }
  });

  app.post('/api/backup/remote/test', requireAuth, requireGlobalAdmin, async (req, res) => {
    try {
      const hasOverride = req.body && typeof req.body === 'object' && 'type' in req.body;
      const message = await backupService.testRemoteConfig(hasOverride ? req.body : undefined);
      res.json({ ok: true, message, overview: backupService.getOverview() });
    } catch (error) {
      sendBackupError(res, error, 'Falha ao testar conexão com o destino remoto.');
    }
  });

  app.post('/api/backup/remote/upload-now', requireAuth, requireGlobalAdmin, async (_req, res) => {
    try {
      const upload = await backupService.uploadBackupNow();
      res.json({ upload, overview: backupService.getOverview() });
    } catch (error) {
      sendBackupError(res, error, 'Erro ao enviar backup para o destino remoto.');
    }
  });

  app.put('/api/backup/schedule', requireAuth, requireGlobalAdmin, (req, res) => {
    try {
      const schedule = backupService.updateScheduleConfig(req.body ?? {});
      res.json({ schedule, overview: backupService.getOverview() });
    } catch (error) {
      sendBackupError(res, error, 'Erro ao salvar agendamento de backup.');
    }
  });

  app.post('/api/backup/schedule/run-now', requireAuth, requireGlobalAdmin, async (_req, res) => {
    try {
      const run = await backupService.runScheduleNow();
      res.json({ ...run, overview: backupService.getOverview() });
    } catch (error) {
      sendBackupError(res, error, 'Erro ao executar backup programado agora.');
    }
  });

  app.delete('/api/backup/history', requireAuth, requireGlobalAdmin, (_req, res) => {
    try {
      backupService.clearHistory();
      res.json({ cleared: true, overview: backupService.getOverview() });
    } catch (error) {
      sendBackupError(res, error, 'Erro ao limpar histórico de backups.');
    }
  });

  // Container Backup & Cloning (LXC & Docker)
  app.get('/api/backup/containers/overview', requireAuth, requireGlobalAdmin, async (_req, res) => {
    try {
      const overview = await containerBackupService.getOverview();
      res.json(overview);
    } catch (error) {
      sendBackupError(res, error, 'Erro ao carregar visão geral de backups de contêineres.');
    }
  });

  app.post(
    '/api/backup/containers/clone',
    requireAuth,
    requireGlobalAdmin,
    async (req: AuthenticatedRequest, res) => {
      try {
        const result = await containerBackupService.cloneContainer(req.body ?? {}, req.authUser!);
        const overview = await containerBackupService.getOverview();
        res.status(201).json({ result, overview });
      } catch (error) {
        sendBackupError(res, error, 'Erro ao clonar contêiner.');
      }
    }
  );

  app.post(
    '/api/backup/containers/backup',
    requireAuth,
    requireGlobalAdmin,
    async (req: AuthenticatedRequest, res) => {
      try {
        const backup = await containerBackupService.createStoredBackup(
          req.body ?? {},
          req.authUser!
        );
        const overview = await containerBackupService.getOverview();
        res.status(201).json({ backup, overview });
      } catch (error) {
        sendBackupError(res, error, 'Erro ao criar backup do contêiner.');
      }
    }
  );

  app.post(
    '/api/backup/containers/download-ticket',
    requireAuth,
    requireGlobalAdmin,
    (req, res) => {
      try {
        const ticket = containerBackupService.issueDownloadTicket(req.body ?? {});
        res.json(ticket);
      } catch (error) {
        sendBackupError(res, error, 'Erro ao emitir ticket de download do contêiner.');
      }
    }
  );

  app.get('/api/backup/containers/download/:ticket', async (req, res) => {
    const entry = containerBackupService.consumeDownloadTicket(req.params.ticket || '');
    if (!entry) {
      res.status(401).json({
        error: 'Ticket de download inválido, já utilizado ou expirado. Gere um novo download.',
      });
      return;
    }

    const safeFilename = path.basename(entry.filename).replace(/["\\\r\n]/g, '_');
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${safeFilename}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    try {
      await containerBackupService.streamTicketDownload(entry, res);
    } catch (error) {
      if (!res.headersSent) {
        sendBackupError(res, error, 'Erro ao transmitir backup do contêiner.');
      } else if (!res.writableEnded) {
        res.destroy();
      }
    }
  });

  app.post(
    '/api/backup/containers/restore',
    requireAuth,
    requireGlobalAdmin,
    async (req: AuthenticatedRequest, res) => {
      try {
        const result = await containerBackupService.restoreContainerBackup(
          req.body ?? {},
          req.authUser!
        );
        const overview = await containerBackupService.getOverview();
        res.json({ result, overview });
      } catch (error) {
        sendBackupError(res, error, 'Erro ao restaurar backup do contêiner.');
      }
    }
  );

  app.post(
    '/api/backup/containers/:id/upload-remote',
    requireAuth,
    requireGlobalAdmin,
    async (req, res) => {
      try {
        const upload = await containerBackupService.uploadStoredBackupToRemote(req.params.id);
        const overview = await containerBackupService.getOverview();
        res.json({ upload, overview });
      } catch (error) {
        sendBackupError(res, error, 'Erro ao enviar backup do contêiner para o destino remoto.');
      }
    }
  );

  app.delete('/api/backup/containers/:id', requireAuth, requireGlobalAdmin, async (req, res) => {
    try {
      containerBackupService.deleteStoredBackup(req.params.id);
      const overview = await containerBackupService.getOverview();
      res.json({ deleted: true, overview });
    } catch (error) {
      sendBackupError(res, error, 'Erro ao excluir backup do contêiner.');
    }
  });

  // Return clean JSON 404 for unknown /api/* routes instead of serving SPA index.html
  app.all('/api/*', (_req, res) => {
    res.status(404).json({ error: 'Rota de API não encontrada.' });
  });

  const initialTlsCreds = LIVE_TLS_SWITCH ? tlsService.getActiveCredentials() : null;

  if (process.env.NODE_ENV !== 'production') {
    const devHttpServer = http.createServer(app);
    activeServer = devHttpServer;
    activePort = PORT;
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        ws: { server: devHttpServer },
        hmr: process.env.DISABLE_HMR === 'true' ? false : { server: devHttpServer },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
    attachTerminalUpgrades(devHttpServer);
  } else {
    const serverDir = path.dirname(fileURLToPath(import.meta.url));
    const candidateDistFromModule = path.resolve(serverDir, 'dist');
    const distPath = fs.existsSync(path.join(candidateDistFromModule, 'index.html'))
      ? candidateDistFromModule
      : path.resolve(process.cwd(), 'dist');
    const assetsPath = path.join(distPath, 'assets');
    app.use(
      '/assets',
      express.static(assetsPath, {
        maxAge: '1y',
        immutable: true,
        etag: true,
      })
    );
    app.use(
      express.static(distPath, {
        etag: true,
        setHeaders: (res, filePath) => {
          if (filePath.endsWith('index.html')) {
            res.setHeader('Cache-Control', 'no-cache');
          }
        },
      })
    );
    app.get('*', (_req, res) => {
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(path.join(distPath, 'index.html'));
    });

    if (initialTlsCreds) {
      activeServer = createHttpsServerFromCreds(initialTlsCreds);
      activePort = initialTlsCreds.httpsPort;
    } else {
      const prodHttpServer = http.createServer(app);
      attachTerminalUpgrades(prodHttpServer);
      activeServer = prodHttpServer;
      activePort = PORT;
    }
  }

  // Final Express error middleware (registered last): never leak raw stack traces to clients
  app.use(
    (
      err: unknown,
      req: express.Request,
      res: express.Response,
      _next: express.NextFunction
    ) => {
      if (res.headersSent) return;
      const isApi = (req.path || '').startsWith('/api/');
      systemLogService.record({
        level: 'error',
        category: 'system',
        source: 'express.error',
        message: `Erro não tratado em ${req.method} ${req.path || '/'}`,
        details: {
          error: err instanceof Error ? err.message : String(err),
        },
      });
      if (isApi) {
        res.status(500).json({ error: 'Erro interno ao processar a solicitação.' });
      } else {
        res.status(500).send('Erro interno do servidor.');
      }
    }
  );

  const initialProtocol: 'http' | 'https' = activeServer instanceof https.Server ? 'https' : 'http';
  tlsService.configureRuntime({
    httpPort: LIVE_TLS_SWITCH ? PORT : CONFIGURED_HTTP_PORT,
    liveProtocol: initialProtocol,
    liveSwitchSupported: LIVE_TLS_SWITCH,
  });

  await listenServer(activeServer, activePort);
  authService.startSessionSweeper();
  mdnsService.start(activePort, initialProtocol);
  tlsService.syncAvahiRuntime(initialProtocol === 'https', activePort);
  void lxcService.ensureHostLoopSupport();
  void firewallService.syncAll();
  firewallService.startReconciler();
  lxcCatalogService.startScheduler();
  backupService.startScheduler();
  const mdns = mdnsService.getStatus();
  console.log(
    `Gerenciador de LXC em execução em ${initialProtocol.toUpperCase()} na porta ${activePort} (mDNS: ${mdns.url})${
      initialProtocol === 'https' ? ' · HTTP comum desativado' : ''
    }`
  );
  systemLogService.record({
    level: 'info',
    category: 'system',
    source: 'server.start',
    message: `Gerenciador de LXC iniciado em ${initialProtocol.toUpperCase()} na porta ${activePort} (mDNS: ${mdns.url})${
      initialProtocol === 'https' ? ' · HTTP comum desativado.' : '.'
    }`,
    details: {
      protocol: initialProtocol,
      port: activePort,
      httpDisabled: initialProtocol === 'https',
      node: process.version,
      uid: typeof process.getuid === 'function' ? process.getuid() : null,
      mdnsUrl: mdns.url,
    },
  });

  const handleShutdown = () => {
    authService.stopSessionSweeper();
    unsubscribeSessionTerminated();
    unsubscribePolicyUpdated();
    firewallService.stopReconciler();
    lxcCatalogService.stopScheduler();
    backupService.stopScheduler();
    mdnsService.stop();
    void closeServerGracefully(activeServer).then(() => {
      process.exit(0);
    });
  };
  process.once('SIGTERM', handleShutdown);
  process.once('SIGINT', handleShutdown);
}

startServer();
