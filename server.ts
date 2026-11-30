import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { AuthError, authService } from './src/server/authService.ts';
import { hostService } from './src/server/hostService.ts';
import { logService } from './src/server/logService.ts';
import { LxcValidationError, lxcService } from './src/server/lxcService.ts';
import {
  attachHostTerminalSession,
  attachTerminalSession,
} from './src/server/terminalService.ts';
import type { AuthUser } from './src/types/lxc.ts';

const PORT = Number(process.env.LXC_PANEL_PORT) || 3000;
const DEB_FILENAME = 'gerenciador-lxc_1.0.0_all.deb';
const DEB_FILE_PATH = path.resolve(process.cwd(), 'release', DEB_FILENAME);

interface AuthenticatedRequest extends express.Request {
  authUser?: AuthUser;
}

function extractBearerToken(req: express.Request): string | null {
  const authHeader = req.headers.authorization;
  if (!authHeader || typeof authHeader !== 'string') return null;
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || null;
}

function getClientIpKey(req: express.Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  return req.socket.remoteAddress || 'local';
}

function requireAuth(
  req: AuthenticatedRequest,
  res: express.Response,
  next: express.NextFunction
): void {
  const token = extractBearerToken(req);
  const user = authService.verifyBearerToken(token);
  if (!user) {
    res.status(401).json({ error: 'Sessão expirada ou não autenticada. Faça login novamente.' });
    return;
  }
  req.authUser = user;
  next();
}

async function startServer() {
  const app = express();
  const httpServer = http.createServer(app);
  app.use(express.json({ limit: '1mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, service: 'gerenciador-de-lxc' });
  });

  app.get('/api/auth/status', (req, res) => {
    const token = extractBearerToken(req);
    res.json(authService.getStatus(token));
  });

  app.post('/api/auth/setup', (req, res) => {
    try {
      const session = authService.setupInitialAdmin(req.body?.username, req.body?.password);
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
      const session = authService.login(
        req.body?.username,
        req.body?.password,
        getClientIpKey(req)
      );
      res.json(session);
    } catch (error) {
      if (error instanceof AuthError) {
        res.status(error.statusCode).json({ error: error.message });
        return;
      }
      res.status(500).json({ error: 'Erro ao autenticar usuário.' });
    }
  });

  app.post('/api/auth/logout', (req, res) => {
    authService.logout(extractBearerToken(req));
    res.json({ ok: true });
  });

  app.post('/api/auth/change-password', requireAuth, (req: AuthenticatedRequest, res) => {
    try {
      const session = authService.changePassword(
        req.authUser!.username,
        req.body?.currentPassword,
        req.body?.newPassword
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

  app.post('/api/auth/ws-ticket', requireAuth, (req: AuthenticatedRequest, res) => {
    const ticket = authService.issueWsTicket(req.authUser!.username);
    res.json({ ticket });
  });

  app.get('/api/host/metrics', requireAuth, async (_req, res) => {
    try {
      const metrics = await hostService.getHostMetrics(PORT);
      res.json(metrics);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Erro ao coletar métricas do servidor host.';
      res.status(500).json({ error: message });
    }
  });

  app.get('/api/containers', requireAuth, async (_req, res) => {
    try {
      const data = await lxcService.listContainers();
      res.json(data);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Erro ao listar contêineres.';
      res.status(500).json({ error: message });
    }
  });

  app.post('/api/containers', requireAuth, async (req, res) => {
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
  });

  app.post('/api/containers/:name/start', requireAuth, async (req, res) => {
    try {
      const updated = await lxcService.startContainer(req.params.name);
      res.json({ container: updated });
    } catch (error) {
      if (error instanceof LxcValidationError) {
        res.status(error.statusCode).json({ error: error.message });
        return;
      }
      const message = error instanceof Error ? error.message : 'Erro ao iniciar contêiner.';
      res.status(500).json({ error: message });
    }
  });

  app.post('/api/containers/:name/stop', requireAuth, async (req, res) => {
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
  });

  app.post('/api/containers/:name/restart', requireAuth, async (req, res) => {
    try {
      const updated = await lxcService.restartContainer(req.params.name);
      res.json({ container: updated });
    } catch (error) {
      if (error instanceof LxcValidationError) {
        res.status(error.statusCode).json({ error: error.message });
        return;
      }
      const message = error instanceof Error ? error.message : 'Erro ao reiniciar contêiner.';
      res.status(500).json({ error: message });
    }
  });

  app.get('/api/distros', requireAuth, async (_req, res) => {
    try {
      const distros = await lxcService.listDistros();
      res.json({ distros });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Erro ao listar distribuições.';
      res.status(500).json({ error: message });
    }
  });

  app.get('/api/network-defaults', requireAuth, async (_req, res) => {
    try {
      const defaults = await lxcService.getNetworkDefaults();
      res.json(defaults);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Erro ao detectar rede do host.';
      res.status(500).json({ error: message });
    }
  });

  app.get('/api/containers/:name/config', requireAuth, async (req, res) => {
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
  });

  app.put('/api/containers/:name/config', requireAuth, async (req, res) => {
    try {
      const result = await lxcService.updateContainerConfig(req.params.name, req.body ?? {});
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
  });

  app.post('/api/containers/:name/expand-disk', requireAuth, async (req, res) => {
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
  });

  app.get('/api/containers/:name/logs/stream', requireAuth, async (req, res) => {
    try {
      const containerName = req.params.name;
      const context = await lxcService.getStreamContext(containerName);

      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders();

      const unsubscribe = logService.subscribeContainerLogs(
        containerName,
        context,
        (entry) => {
          res.write(`event: log\ndata: ${JSON.stringify(entry)}\n\n`);
        }
      );

      const keepAliveTimer = setInterval(() => {
        res.write(': keepalive\n\n');
      }, 25000);

      req.on('close', () => {
        clearInterval(keepAliveTimer);
        unsubscribe();
        res.end();
      });
    } catch (error) {
      if (error instanceof LxcValidationError) {
        res.status(error.statusCode).json({ error: error.message });
        return;
      }
      const message = error instanceof Error ? error.message : 'Erro ao abrir stream de logs.';
      res.status(500).json({ error: message });
    }
  });

  app.delete('/api/containers/:name', requireAuth, async (req, res) => {
    try {
      await lxcService.deleteContainer(req.params.name);
      res.json({ deleted: true });
    } catch (error) {
      if (error instanceof LxcValidationError) {
        res.status(error.statusCode).json({ error: error.message });
        return;
      }
      const message = error instanceof Error ? error.message : 'Erro ao remover contêiner.';
      res.status(500).json({ error: message });
    }
  });

  app.get('/api/package/deb/status', requireAuth, (_req, res) => {
    try {
      if (!fs.existsSync(DEB_FILE_PATH)) {
        res.json({ available: false, filename: DEB_FILENAME, sizeBytes: null });
        return;
      }
      const stat = fs.statSync(DEB_FILE_PATH);
      res.json({ available: true, filename: DEB_FILENAME, sizeBytes: stat.size });
    } catch {
      res.json({ available: false, filename: DEB_FILENAME, sizeBytes: null });
    }
  });

  app.get('/api/package/deb', requireAuth, (_req, res) => {
    if (!fs.existsSync(DEB_FILE_PATH)) {
      res.status(404).json({
        error: 'Pacote .deb ainda não foi gerado. Execute "npm run build:deb" no projeto.',
      });
      return;
    }
    res.download(DEB_FILE_PATH, DEB_FILENAME);
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        ws: { server: httpServer },
        hmr: process.env.DISABLE_HMR === 'true' ? false : { server: httpServer },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  const terminalWss = new WebSocketServer({
    noServer: true,
    maxPayload: 64 * 1024,
  });

  const existingUpgradeListeners = httpServer.listeners('upgrade').slice();
  httpServer.removeAllListeners('upgrade');

  httpServer.on('upgrade', (req, socket, head) => {
    const parsedUrl = new URL(req.url || '/', 'http://localhost');
    const containerMatch = parsedUrl.pathname.match(/^\/api\/containers\/([^/]+)\/terminal$/);
    const isHostTerminal = parsedUrl.pathname === '/api/host/terminal';

    if (!containerMatch && !isHostTerminal) {
      for (const listener of existingUpgradeListeners) {
        (listener as (...args: unknown[]) => void).call(httpServer, req, socket, head);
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

    const authedUser =
      authService.consumeWsTicket(ticketParam) ||
      authService.verifyBearerToken(headerBearer);

    if (!authedUser) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    const cols = Number(parsedUrl.searchParams.get('cols')) || 80;
    const rows = Number(parsedUrl.searchParams.get('rows')) || 24;

    if (isHostTerminal) {
      terminalWss.handleUpgrade(req, socket, head, (ws) => {
        void attachHostTerminalSession(ws, cols, rows, PORT);
      });
      return;
    }

    const containerName = decodeURIComponent(containerMatch![1]);
    terminalWss.handleUpgrade(req, socket, head, (ws) => {
      void attachTerminalSession(ws, containerName, cols, rows);
    });
  });

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`Gerenciador de LXC em execução na porta ${PORT}`);
  });
}

startServer();
