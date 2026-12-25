import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  LxcDiagnosticCommandOutput,
  SystemDiagnosticsReport,
  SystemLogCategory,
  SystemLogEntry,
  SystemLogLevel,
  SystemLogsResponse,
} from '../types/lxc.ts';

const execFileAsync = promisify(execFile);

const MAX_BUFFERED_ENTRIES = 600;
const MAX_OUTPUT_CHARS = 8192;
const MAX_LOG_FILE_BYTES = 2 * 1024 * 1024; // 2 MB rolling cap

const emitter = new EventEmitter();
emitter.setMaxListeners(50);

let sequence = 0;
let loadedFromDisk = false;
const entriesBuffer: SystemLogEntry[] = [];

const SENSITIVE_KEY_PATTERN = /(password|passwd|secret|token|cookie|authorization|hash|salt|privatekey|keypem)/i;

function resolveLogFilePath(): string {
  const custom = process.env.LXC_SYSTEM_LOG_FILE?.trim();
  if (custom) return path.resolve(custom);
  if (fs.existsSync('/var/log')) {
    const dir = '/var/log/gerenciador-lxc';
    try {
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true, mode: 0o750 });
      }
      fs.accessSync(dir, fs.constants.W_OK);
      return path.join(dir, 'panel.jsonl');
    } catch {
      // Fallback to local workspace file when not running as root
    }
  }
  return path.resolve(process.cwd(), '.panel-logs.jsonl');
}

function redactText(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  let text = raw
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]')
    .replace(/(password|passwd|token|secret)\s*[:=]\s*["']?[^\s"',;}{]+["']?/gi, '$1=[REDACTED]');
  if (text.length > MAX_OUTPUT_CHARS) {
    text = `${text.slice(0, MAX_OUTPUT_CHARS)}\n... [truncado: ${raw.length} caracteres no total]`;
  }
  return text;
}

function sanitizeValue(value: unknown, depth = 0): unknown {
  if (depth > 4) return '[depth-limit]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactText(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    return value.slice(0, 40).map((item) => sanitizeValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 40)) {
      if (SENSITIVE_KEY_PATTERN.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = sanitizeValue(v, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

function ensureLoadedFromDisk(): void {
  if (loadedFromDisk) return;
  loadedFromDisk = true;
  const filePath = resolveLogFilePath();
  if (!fs.existsSync(filePath)) return;
  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    const lines = raw.split('\n').filter((line) => line.trim().length > 0);
    const tail = lines.slice(-Math.min(300, MAX_BUFFERED_ENTRIES));
    for (const line of tail) {
      try {
        const parsed = JSON.parse(line) as SystemLogEntry;
        if (parsed && typeof parsed.id === 'string' && typeof parsed.message === 'string') {
          entriesBuffer.push(parsed);
        }
      } catch {
        // skip malformed line
      }
    }
  } catch {
    // ignore read failure
  }
}

function persistEntry(entry: SystemLogEntry): void {
  const filePath = resolveLogFilePath();
  try {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o750 });
    }
    if (fs.existsSync(filePath)) {
      const stat = fs.statSync(filePath);
      if (stat.size >= MAX_LOG_FILE_BYTES) {
        const rotated = `${filePath}.1`;
        try {
          fs.renameSync(filePath, rotated);
        } catch {
          fs.truncateSync(filePath, 0);
        }
      }
    }
    fs.appendFileSync(filePath, `${JSON.stringify(entry)}\n`, {
      encoding: 'utf-8',
      mode: 0o600,
    });
  } catch {
    // Never crash app if log file cannot be written
  }
}

function nextEntryId(): string {
  sequence += 1;
  return `sys-${Date.now()}-${sequence}`;
}

export interface RecordSystemLogInput {
  level: SystemLogLevel;
  category: SystemLogCategory;
  source: string;
  message: string;
  command?: string;
  exitCode?: number | null;
  durationMs?: number;
  stdout?: string;
  stderr?: string;
  details?: Record<string, unknown>;
}

async function runDiagCommand(
  label: string,
  cmd: string,
  args: string[],
  timeoutMs = 6000
): Promise<LxcDiagnosticCommandOutput> {
  const startedAt = Date.now();
  const cmdDisplay = [cmd, ...args].join(' ');
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
    });
    return {
      label,
      command: cmdDisplay,
      ok: true,
      exitCode: 0,
      durationMs: Date.now() - startedAt,
      stdout: redactText(stdout.trim()) ?? '',
      stderr: redactText(stderr.trim()) ?? '',
    };
  } catch (err) {
    const e = err as {
      code?: number | string;
      stdout?: string;
      stderr?: string;
      message?: string;
    };
    const exitCode = typeof e.code === 'number' ? e.code : null;
    const stdout = typeof e.stdout === 'string' ? e.stdout.trim() : '';
    const stderrRaw =
      typeof e.stderr === 'string' && e.stderr.trim()
        ? e.stderr.trim()
        : e.message || String(err);
    return {
      label,
      command: cmdDisplay,
      ok: false,
      exitCode,
      durationMs: Date.now() - startedAt,
      stdout: redactText(stdout) ?? '',
      stderr: redactText(stderrRaw) ?? '',
    };
  }
}

function safeReadTextFile(filePath: string, maxChars = 4096): string | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf-8');
    return redactText(raw.slice(0, maxChars)) ?? null;
  } catch (err) {
    return `[erro ao ler ${filePath}: ${err instanceof Error ? err.message : String(err)}]`;
  }
}

function safeListDir(dirPath: string): string[] {
  try {
    if (!fs.existsSync(dirPath)) return [`(diretório não existe: ${dirPath})`];
    const items = fs.readdirSync(dirPath, { withFileTypes: true });
    if (items.length === 0) return ['(vazio)'];
    return items.slice(0, 100).map((ent) => {
      const kind = ent.isDirectory() ? 'dir' : ent.isSymbolicLink() ? 'link' : 'file';
      const hasConfig =
        ent.isDirectory() && fs.existsSync(path.join(dirPath, ent.name, 'config'));
      return `${ent.name} [${kind}${hasConfig ? ', config OK' : ''}]`;
    });
  } catch (err) {
    return [`[erro ao listar ${dirPath}: ${err instanceof Error ? err.message : String(err)}]`];
  }
}

function readLxcLogTails(): Array<{ name: string; sizeBytes: number; mtime: string; tail: string }> {
  const dir = '/var/log/lxc';
  if (!fs.existsSync(dir)) return [];
  try {
    const files = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((ent) => ent.isFile())
      .map((ent) => {
        const full = path.join(dir, ent.name);
        const st = fs.statSync(full);
        return { name: ent.name, full, sizeBytes: st.size, mtimeMs: st.mtimeMs, mtime: st.mtime.toISOString() };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, 8);

    return files.map((file) => {
      let tail = '';
      try {
        const raw = fs.readFileSync(file.full, 'utf-8');
        const lines = raw.split(/\r?\n/);
        tail = redactText(lines.slice(-45).join('\n').trim()) ?? '';
      } catch (err) {
        tail = `[erro ao ler: ${err instanceof Error ? err.message : String(err)}]`;
      }
      return {
        name: file.name,
        sizeBytes: file.sizeBytes,
        mtime: file.mtime,
        tail,
      };
    });
  } catch {
    return [];
  }
}

function readConfiguredLxcPath(): string {
  try {
    if (fs.existsSync('/etc/lxc/lxc.conf')) {
      const content = fs.readFileSync('/etc/lxc/lxc.conf', 'utf-8');
      for (const rawLine of content.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const eq = line.indexOf('=');
        if (eq === -1) continue;
        const key = line.slice(0, eq).trim();
        const val = line.slice(eq + 1).trim();
        if (key === 'lxc.lxcpath' && val.startsWith('/')) {
          return val;
        }
      }
    }
  } catch {
    // fallback
  }
  return '/var/lib/lxc';
}

export const systemLogService = {
  record(input: RecordSystemLogInput): SystemLogEntry {
    ensureLoadedFromDisk();
    const entry: SystemLogEntry = {
      id: nextEntryId(),
      timestamp: new Date().toISOString(),
      level: input.level,
      category: input.category,
      source: input.source.slice(0, 120),
      message: redactText(input.message) ?? '',
      command: input.command ? redactText(input.command) : undefined,
      exitCode: input.exitCode !== undefined ? input.exitCode : undefined,
      durationMs:
        typeof input.durationMs === 'number' && Number.isFinite(input.durationMs)
          ? Math.round(input.durationMs)
          : undefined,
      stdout: input.stdout !== undefined && input.stdout !== '' ? redactText(input.stdout) : undefined,
      stderr: input.stderr !== undefined && input.stderr !== '' ? redactText(input.stderr) : undefined,
      details: input.details
        ? (sanitizeValue(input.details) as Record<string, unknown>)
        : undefined,
    };

    entriesBuffer.push(entry);
    if (entriesBuffer.length > MAX_BUFFERED_ENTRIES) {
      entriesBuffer.splice(0, entriesBuffer.length - MAX_BUFFERED_ENTRIES);
    }

    persistEntry(entry);
    emitter.emit('entry', entry);
    return entry;
  },

  recordCommand(params: {
    category: SystemLogCategory;
    source: string;
    cmd: string;
    args: string[];
    ok: boolean;
    exitCode?: number | null;
    durationMs: number;
    stdout?: string;
    stderr?: string;
    message?: string;
    details?: Record<string, unknown>;
    successLevel?: SystemLogLevel;
  }): SystemLogEntry {
    const command = [params.cmd, ...params.args].join(' ');
    const level: SystemLogLevel = params.ok
      ? params.successLevel ?? 'debug'
      : 'error';
    const message =
      params.message ??
      (params.ok
        ? `Comando concluído: ${params.cmd} (${params.durationMs}ms)`
        : `Falha ao executar ${params.cmd} (código ${params.exitCode ?? 'desconhecido'})`);

    return this.record({
      level,
      category: params.category,
      source: params.source,
      message,
      command,
      exitCode: params.exitCode ?? (params.ok ? 0 : null),
      durationMs: params.durationMs,
      stdout: params.stdout,
      stderr: params.stderr,
      details: params.details,
    });
  },

  list(filters?: {
    category?: string;
    level?: string;
    search?: string;
    limit?: number;
  }): SystemLogsResponse {
    ensureLoadedFromDisk();
    const limit = Math.min(MAX_BUFFERED_ENTRIES, Math.max(10, Number(filters?.limit) || 300));
    const cat = filters?.category?.trim().toLowerCase() || '';
    const lvl = filters?.level?.trim().toLowerCase() || '';
    const q = filters?.search?.trim().toLowerCase() || '';

    const filtered = entriesBuffer.filter((entry) => {
      if (cat && cat !== 'all' && entry.category !== cat) return false;
      if (lvl && lvl !== 'all' && entry.level !== lvl) return false;
      if (q) {
        const hay = [
          entry.source,
          entry.message,
          entry.command ?? '',
          entry.stdout ?? '',
          entry.stderr ?? '',
          entry.details ? JSON.stringify(entry.details) : '',
        ]
          .join('\n')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    // Return newest first for fast debugging
    const slice = filtered.slice(-limit).reverse();
    return {
      entries: slice,
      totalBuffered: entriesBuffer.length,
      logFilePath: resolveLogFilePath(),
    };
  },

  clear(): void {
    ensureLoadedFromDisk();
    entriesBuffer.length = 0;
    const filePath = resolveLogFilePath();
    try {
      if (fs.existsSync(filePath)) {
        fs.truncateSync(filePath, 0);
      }
    } catch {
      // ignore
    }
    this.record({
      level: 'info',
      category: 'system',
      source: 'systemLogService',
      message: 'Histórico de logs do painel limpo pelo administrador.',
    });
  },

  subscribe(listener: (entry: SystemLogEntry) => void): () => void {
    emitter.on('entry', listener);
    return () => {
      emitter.off('entry', listener);
    };
  },

  async collectDiagnostics(lxcDriver: string, lxcDriverLabel: string): Promise<{
    report: SystemDiagnosticsReport;
    textReport: string;
  }> {
    ensureLoadedFromDisk();
    const lxcPath = readConfiguredLxcPath();
    const uid = typeof process.getuid === 'function' ? process.getuid() : null;
    const gid = typeof process.getgid === 'function' ? process.getgid() : null;

    const commandsToRun: Array<Promise<LxcDiagnosticCommandOutput>> = [
      runDiagCommand('Versão do LXC', 'lxc-ls', ['--version']),
      runDiagCommand('Lista LXC completa (lxc-ls -f)', 'lxc-ls', [
        '-f',
        '-F',
        'NAME,STATE,IPV4,AUTOSTART',
      ]),
      runDiagCommand('Lista LXC simples (lxc-ls -1)', 'lxc-ls', ['-1']),
      runDiagCommand('Lista LXC com caminho explícito (-P)', 'lxc-ls', ['-P', lxcPath, '-f']),
      runDiagCommand('Interfaces de rede (ip -brief addr)', 'ip', ['-brief', 'addr']),
      runDiagCommand('Rota padrão (ip route)', 'ip', ['route', 'show', 'default']),
      runDiagCommand('Logs do serviço systemd (journalctl)', 'journalctl', [
        '-u',
        'gerenciador-lxc',
        '-n',
        '80',
        '--no-pager',
      ]),
      runDiagCommand('Versão/Data-Root do Docker', 'docker', [
        'info',
        '--format',
        '{{.ServerVersion}} | {{.DockerRootDir}}',
      ]),
      runDiagCommand('Serviço Avahi (mDNS)', 'systemctl', ['is-active', 'avahi-daemon.service']),
      runDiagCommand('Resolução mDNS (avahi-resolve)', 'avahi-resolve', [
        '-4',
        '-n',
        (process.env.LXC_MDNS_HOSTNAME || 'gerenciador-lxc.local').trim().toLowerCase(),
      ]),
      runDiagCommand('Logs do Avahi (journalctl)', 'journalctl', [
        '-u',
        'avahi-daemon',
        '-n',
        '25',
        '--no-pager',
      ]),
    ];

    const commands = await Promise.all(commandsToRun);
    const lxcLogFiles = readLxcLogTails();

    const report: SystemDiagnosticsReport = {
      generatedAt: new Date().toISOString(),
      hostname: os.hostname(),
      platform: os.platform(),
      release: os.release(),
      arch: os.arch(),
      nodeVersion: process.version,
      uid,
      gid,
      isRoot: uid === 0,
      cwd: process.cwd(),
      lxcDriver,
      lxcDriverLabel,
      lxcPath,
      lxcConfContent: safeReadTextFile('/etc/lxc/lxc.conf'),
      lxcDefaultConfContent: safeReadTextFile('/etc/lxc/default.conf'),
      lxcPathEntries: safeListDir(lxcPath),
      varLibLxcEntries: lxcPath === '/var/lib/lxc' ? safeListDir('/var/lib/lxc') : safeListDir('/var/lib/lxc'),
      lxcLogFiles,
      commands,
      recentLogsCount: entriesBuffer.length,
    };

    const textReport = this.formatTextReport(report, entriesBuffer.slice(-80));

    this.record({
      level: 'info',
      category: 'system',
      source: 'diagnostics',
      message: `Diagnóstico LXC/Sistema coletado (driver: ${lxcDriver}, lxc.lxcpath: ${lxcPath}, entradas em disco: ${report.lxcPathEntries.length}).`,
      details: {
        lxcDriver,
        lxcPath,
        isRoot: report.isRoot,
        lxcPathEntriesCount: report.lxcPathEntries.length,
      },
    });

    return { report, textReport };
  },

  formatTextReport(report: SystemDiagnosticsReport, recentLogs: SystemLogEntry[]): string {
    const lines: string[] = [
      '=== RELATÓRIO DE DIAGNÓSTICO · GERENCIADOR DE LXC ===',
      `Gerado em: ${report.generatedAt}`,
      `Host: ${report.hostname} (${report.platform} ${report.release} · ${report.arch})`,
      `Node.js: ${report.nodeVersion} · UID/GID: ${report.uid ?? 'n/a'}/${report.gid ?? 'n/a'} (root=${report.isRoot})`,
      `CWD: ${report.cwd}`,
      `Driver LXC detectado: ${report.lxcDriver} (${report.lxcDriverLabel})`,
      `lxc.lxcpath configurado: ${report.lxcPath}`,
      '',
      `--- Diretório ${report.lxcPath} ---`,
      ...report.lxcPathEntries.map((item) => `  - ${item}`),
      '',
    ];

    if (report.lxcPath !== '/var/lib/lxc') {
      lines.push('--- Diretório /var/lib/lxc ---');
      lines.push(...report.varLibLxcEntries.map((item) => `  - ${item}`));
      lines.push('');
    }

    lines.push('--- /etc/lxc/lxc.conf ---');
    lines.push(report.lxcConfContent ?? '(não encontrado)');
    lines.push('');
    lines.push('--- /etc/lxc/default.conf ---');
    lines.push(report.lxcDefaultConfContent ?? '(não encontrado)');
    lines.push('');

    lines.push('--- COMANDOS DE DIAGNÓSTICO ---');
    for (const cmd of report.commands) {
      lines.push(
        `\n[${cmd.ok ? 'OK' : 'FALHA'}] ${cmd.label} (${cmd.durationMs}ms · exit=${cmd.exitCode ?? 'null'})`
      );
      lines.push(`$ ${cmd.command}`);
      if (cmd.stdout) lines.push(`STDOUT:\n${cmd.stdout}`);
      if (cmd.stderr) lines.push(`STDERR:\n${cmd.stderr}`);
    }

    if (report.lxcLogFiles.length > 0) {
      lines.push('\n--- ARQUIVOS EM /var/log/lxc ---');
      for (const file of report.lxcLogFiles) {
        lines.push(`\n## ${file.name} (${file.sizeBytes} bytes · ${file.mtime})`);
        lines.push(file.tail || '(vazio)');
      }
    }

    lines.push(`\n--- ÚLTIMOS ${recentLogs.length} EVENTOS DO PAINEL ---`);
    for (const entry of recentLogs) {
      const header = `[${entry.timestamp}] [${entry.level.toUpperCase()}] [${entry.category}] (${entry.source}) ${entry.message}`;
      lines.push(header);
      if (entry.command) {
        lines.push(
          `  CMD: ${entry.command} (exit=${entry.exitCode ?? 'n/a'}, ${entry.durationMs ?? 0}ms)`
        );
      }
      if (entry.stdout) lines.push(`  STDOUT: ${entry.stdout}`);
      if (entry.stderr) lines.push(`  STDERR: ${entry.stderr}`);
      if (entry.details) lines.push(`  DETAILS: ${JSON.stringify(entry.details)}`);
    }

    return lines.join('\n');
  },
};
