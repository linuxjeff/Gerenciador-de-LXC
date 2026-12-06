import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import type {
  ContainerLogEntry,
  LogSourceType,
  LogStreamChannel,
} from '../types/lxc.ts';

const MAX_HISTORY_PER_CONTAINER = 200;
const LXC_LOG_BASE_DIR = '/var/log/lxc';
const CONTAINER_NAME_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/;
const DOCKER_NAME_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/;

const emitter = new EventEmitter();
emitter.setMaxListeners(100);

const historyByContainer = new Map<string, ContainerLogEntry[]>();
let sequenceCounter = 0;

function nextId(): string {
  sequenceCounter += 1;
  return `${Date.now()}-${sequenceCounter}`;
}

function validateName(rawName: string): string {
  const trimmed = rawName.trim();
  if (!CONTAINER_NAME_REGEX.test(trimmed)) {
    throw new Error('Nome de contêiner inválido.');
  }
  return trimmed;
}

function validateDockerLogName(rawName: string): string {
  const trimmed = rawName.trim();
  if (!DOCKER_NAME_REGEX.test(trimmed)) {
    throw new Error('Nome de contêiner Docker inválido.');
  }
  return trimmed;
}

function resolveLxcLogFile(name: string): string {
  const validName = validateName(name);
  const resolved = path.resolve(LXC_LOG_BASE_DIR, `${validName}.log`);
  if (!resolved.startsWith(`${LXC_LOG_BASE_DIR}${path.sep}`)) {
    throw new Error('Caminho de log inválido.');
  }
  return resolved;
}

function ensureInitialHistory(name: string): ContainerLogEntry[] {
  const existing = historyByContainer.get(name);
  if (existing) return existing;

  const baseTime = Date.now() - 180_000;
  const makeSeed = (
    offsetMs: number,
    stream: LogStreamChannel,
    source: LogSourceType,
    message: string
  ): ContainerLogEntry => ({
    id: nextId(),
    containerName: name,
    timestamp: new Date(baseTime + offsetMs).toISOString(),
    stream,
    source,
    message,
  });

  const seeded: ContainerLogEntry[] =
    name === 'web-nginx-prod'
      ? [
          makeSeed(0, 'system', 'console', `[lxc] Inicializando contêiner ${name} (br0 · ext4 loop)`),
          makeSeed(1400, 'stdout', 'journal', 'systemd[1]: Started nginx.service - A high performance web server.'),
          makeSeed(3200, 'stdout', 'journal', 'nginx[412]: 192.168.1.1 - GET /api/health 200 OK (1.2ms)'),
          makeSeed(6500, 'stderr', 'journal', 'nginx[412]: [warn] 412#412: worker_connections using default 512 limit'),
        ]
      : name === 'db-postgres-16'
        ? [
            makeSeed(0, 'system', 'console', `[lxc] Inicializando contêiner ${name} (br0 · xfs loop)`),
            makeSeed(1200, 'stdout', 'journal', 'postgres[310]: database system is ready to accept connections'),
            makeSeed(4100, 'stdout', 'journal', 'postgres[310]: checkpoint complete: wrote 12 buffers (0.1%)'),
          ]
        : [
            makeSeed(0, 'system', 'console', `[lxc] Canal de console pronto para ${name}`),
            makeSeed(900, 'stdout', 'journal', `init: aguardando eventos de execução para ${name}`),
          ];

  historyByContainer.set(name, seeded);
  return seeded;
}

function pushEntry(
  name: string,
  stream: LogStreamChannel,
  source: LogSourceType,
  message: string
): ContainerLogEntry {
  const entry: ContainerLogEntry = {
    id: nextId(),
    containerName: name,
    timestamp: new Date().toISOString(),
    stream,
    source,
    message,
  };

  const list = ensureInitialHistory(name);
  list.push(entry);
  if (list.length > MAX_HISTORY_PER_CONTAINER) {
    list.splice(0, list.length - MAX_HISTORY_PER_CONTAINER);
  }

  emitter.emit(`log:${name}`, entry);
  return entry;
}

function pipeProcessLines(
  child: ChildProcess,
  containerName: string,
  source: LogSourceType,
  emit: (entry: ContainerLogEntry) => void
) {
  if (child.stdout) {
    const outRl = readline.createInterface({ input: child.stdout });
    outRl.on('line', (line) => {
      if (!line.trim()) return;
      emit({
        id: nextId(),
        containerName,
        timestamp: new Date().toISOString(),
        stream: 'stdout',
        source,
        message: line,
      });
    });
  }

  if (child.stderr) {
    const errRl = readline.createInterface({ input: child.stderr });
    errRl.on('line', (line) => {
      if (!line.trim()) return;
      emit({
        id: nextId(),
        containerName,
        timestamp: new Date().toISOString(),
        stream: 'stderr',
        source,
        message: line,
      });
    });
  }
}

export const logService = {
  recordLifecycleEvent(
    rawName: string,
    stream: LogStreamChannel,
    message: string,
    source: LogSourceType = 'lifecycle'
  ): void {
    const name = validateName(rawName);
    pushEntry(name, stream, source, message);
  },

  subscribeContainerLogs(
    rawName: string,
    options: {
      isLegacyLxc: boolean;
      isRunning: boolean;
    },
    onEntry: (entry: ContainerLogEntry) => void
  ): () => void {
    const name = validateName(rawName);
    const children: ChildProcess[] = [];
    let closed = false;

    const history = ensureInitialHistory(name);
    for (const entry of history) {
      onEntry(entry);
    }

    const onLiveEvent = (entry: ContainerLogEntry) => {
      if (!closed) {
        onEntry(entry);
      }
    };
    emitter.on(`log:${name}`, onLiveEvent);

    if (options.isLegacyLxc) {
      try {
        const logFile = resolveLxcLogFile(name);
        if (fs.existsSync(logFile)) {
          const tailProc = spawn('tail', ['-n', '80', '-F', logFile], {
            shell: false,
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          children.push(tailProc);
          pipeProcessLines(tailProc, name, 'console', (entry) => {
            if (!closed) onEntry(entry);
          });
          tailProc.on('error', () => {
            // Ignore stream spawn error
          });
        }
      } catch {
        // Ignore invalid/inaccessible log path
      }

      if (options.isRunning) {
        const journalProc = spawn(
          'lxc-attach',
          [
            '-n',
            name,
            '--',
            'journalctl',
            '-f',
            '-n',
            '50',
            '--no-pager',
            '-o',
            'short-iso',
          ],
          {
            shell: false,
            stdio: ['ignore', 'pipe', 'pipe'],
          }
        );
        children.push(journalProc);
        pipeProcessLines(journalProc, name, 'journal', (entry) => {
          if (!closed) onEntry(entry);
        });

        journalProc.on('exit', (code) => {
          if (closed || code === 0) return;
          // Fallback for Alpine or non-systemd guests using syslog/messages
          const syslogProc = spawn(
            'lxc-attach',
            [
              '-n',
              name,
              '--',
              'sh',
              '-c',
              'tail -n 50 -F /var/log/syslog /var/log/messages 2>/dev/null',
            ],
            {
              shell: false,
              stdio: ['ignore', 'pipe', 'pipe'],
            }
          );
          children.push(syslogProc);
          pipeProcessLines(syslogProc, name, 'journal', (entry) => {
            if (!closed) onEntry(entry);
          });
          syslogProc.on('error', () => {});
        });

        journalProc.on('error', () => {
          // Ignore if lxc-attach fails
        });
      }
    }

    return () => {
      closed = true;
      emitter.off(`log:${name}`, onLiveEvent);
      for (const child of children) {
        if (!child.killed) {
          child.kill('SIGTERM');
        }
      }
    };
  },

  recordDockerLifecycleEvent(
    rawName: string,
    stream: LogStreamChannel,
    message: string,
    source: LogSourceType = 'lifecycle'
  ): void {
    const name = validateDockerLogName(rawName);
    const key = `docker:${name}`;
    const entry: ContainerLogEntry = {
      id: nextId(),
      containerName: name,
      timestamp: new Date().toISOString(),
      stream,
      source,
      message,
    };
    const existing = historyByContainer.get(key) ?? [];
    existing.push(entry);
    if (existing.length > MAX_HISTORY_PER_CONTAINER) {
      existing.splice(0, existing.length - MAX_HISTORY_PER_CONTAINER);
    }
    historyByContainer.set(key, existing);
    emitter.emit(`log:${key}`, entry);
  },

  subscribeDockerLogs(
    rawName: string,
    options: {
      isDockerCli: boolean;
      isRunning: boolean;
    },
    onEntry: (entry: ContainerLogEntry) => void
  ): () => void {
    const name = validateDockerLogName(rawName);
    const key = `docker:${name}`;
    const children: ChildProcess[] = [];
    let closed = false;

    let history = historyByContainer.get(key);
    if (!history) {
      const baseTime = Date.now() - 120_000;
      history = [
        {
          id: nextId(),
          containerName: name,
          timestamp: new Date(baseTime).toISOString(),
          stream: 'system',
          source: 'console',
          message: `[docker] Stream conectado ao contêiner "${name}".`,
        },
        {
          id: nextId(),
          containerName: name,
          timestamp: new Date(baseTime + 1200).toISOString(),
          stream: 'stdout',
          source: 'console',
          message: options.isRunning
            ? `[${name}] Serviço ativo e escutando requisições.`
            : `[${name}] Contêiner parado no momento.`,
        },
      ];
      historyByContainer.set(key, history);
    }

    for (const entry of history) {
      onEntry(entry);
    }

    const onLiveEvent = (entry: ContainerLogEntry) => {
      if (!closed) {
        onEntry(entry);
      }
    };
    emitter.on(`log:${key}`, onLiveEvent);

    if (options.isDockerCli) {
      const dockerProc = spawn('docker', ['logs', '-f', '--tail', '80', name], {
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      children.push(dockerProc);
      pipeProcessLines(dockerProc, name, 'console', (entry) => {
        if (!closed) onEntry(entry);
      });
      dockerProc.on('error', () => {
        // Ignore spawn failure
      });
    }

    return () => {
      closed = true;
      emitter.off(`log:${key}`, onLiveEvent);
      for (const child of children) {
        if (!child.killed) {
          child.kill('SIGTERM');
        }
      }
    };
  },
};

