import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { AuthError, authService } from './src/server/authService.ts';
import { FileTransferError, fileService } from './src/server/fileService.ts';
import { hostService } from './src/server/hostService.ts';
import { logService } from './src/server/logService.ts';
import { LxcValidationError, lxcService } from './src/server/lxcService.ts';
import { mdnsService } from './src/server/mdnsService.ts';
import {
  attachHostTerminalSession,
  attachTerminalSession,
} from './src/server/terminalService.ts';
import type { AuthUser, FileTargetKind } from './src/types/lxc.ts';

const PORT = Number(process.env.LXC_PANEL_PORT) || 3000;
const RELEASE_DIR = path.resolve(process.cwd(), 'release');
const DEFAULT_DEB_FILENAME = 'gerenciador-lxc_1.0.0_all.deb';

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
    const latest = resolveLatestDebFile();
    if (!latest) {
      res.json({ available: false, filename: DEFAULT_DEB_FILENAME, sizeBytes: null });
      return;
    }
    res.json({ available: true, filename: latest.filename, sizeBytes: latest.sizeBytes });
  });

  app.get('/api/package/deb', requireAuth, (_req, res) => {
    const latest = resolveLatestDebFile();
    if (!latest) {
      res.status(404).json({
        error: 'Pacote .deb ainda não foi gerado. Execute "npm run build:deb" no projeto.',
      });
      return;
    }
    res.download(latest.filePath, latest.filename);
  });

  const parseTargetKind = (raw: unknown): FileTargetKind => {
    if (raw === 'container') return 'container';
    return 'host';
  };

  app.get('/api/files/list', requireAuth, async (req, res) => {
    try {
      const target = parseTargetKind(req.query.target);
      const containerName =
        typeof req.query.container === 'string' && req.query.container.trim()
          ? req.query.container.trim()
          : null;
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
  });

  app.post('/api/files/upload', requireAuth, async (req, res) => {
    try {
      const target = parseTargetKind(req.query.target);
      const containerName =
        typeof req.query.container === 'string' && req.query.container.trim()
          ? req.query.container.trim()
          : null;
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
  });

  app.post('/api/files/mkdir', requireAuth, async (req, res) => {
    try {
      const target = parseTargetKind(req.body?.target);
      const containerName =
        typeof req.body?.container === 'string' && req.body.container.trim()
          ? req.body.container.trim()
          : null;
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
  });

  app.get('/api/files/download', requireAuth, async (req, res) => {
    try {
      const target = parseTargetKind(req.query.target);
      const containerName =
        typeof req.query.container === 'string' && req.query.container.trim()
          ? req.query.container.trim()
          : null;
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

      opened.stream.on('error', () => {
        if (!res.headersSent) {
          res.status(500).json({ error: 'Erro durante a leitura do arquivo.' });
        } else {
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
  });

  app.delete('/api/files', requireAuth, async (req, res) => {
    try {
      const target = parseTargetKind(req.query.target);
      const containerName =
        typeof req.query.container === 'string' && req.query.container.trim()
          ? req.query.container.trim()
          : null;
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
    mdnsService.start(PORT);
    const mdns = mdnsService.getStatus();
    console.log(`Gerenciador de LXC em execução na porta ${PORT} (mDNS: ${mdns.url})`);
  });

  const handleShutdown = () => {
    mdnsService.stop();
    httpServer.close(() => {
      process.exit(0);
    });
  };
  process.once('SIGTERM', handleShutdown);
  process.once('SIGINT', handleShutdown);
}

startServer();
