import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import type {
  AuthUser,
  BackupDownloadTicketResponse,
  BackupEncryptionMode,
  CloneContainerPayload,
  CloneContainerResult,
  ContainerBackupDownloadTicketPayload,
  ContainerBackupItem,
  ContainerBackupKind,
  ContainerBackupOverviewResponse,
  ContainerSummaryForBackup,
  CreateContainerBackupPayload,
  DockerContainer,
  LxcContainer,
  RestoreContainerBackupPayload,
  RestoreContainerBackupResult,
} from '../types/lxc.ts';
import {
  BACKUP_STREAM_CHUNK_SIZE,
  BackupWrongPasswordError,
  createBackupEncryptStream,
  decryptBackupFileStreaming,
  inspectBackupFileEncrypted,
} from './backupCrypto.ts';
import { uploadBackupToRemote } from './backupRemote.ts';
import {
  BackupValidationError,
  RESTORE_CHUNK_SIZE_BYTES,
  backupService,
} from './backupService.ts';
import { dockerService } from './dockerService.ts';
import { lxcService } from './lxcService.ts';
import { systemLogService } from './systemLogService.ts';

const execFileAsync = promisify(execFile);

const LXC_NAME_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/;
const DOCKER_NAME_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/;
const IPV4_OR_CIDR_REGEX =
  /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\/(?:[1-9]|[12]\d|3[0-2]))?$/;

const CONTAINER_TICKET_TTL_MS = 60_000;

interface ContainerBackupMetadataFile {
  formatVersion: 1;
  app: 'gerenciador-de-lxc';
  kind: ContainerBackupKind;
  containerName: string;
  driverMode: string;
  createdAt: string;
  image: string | null;
  backingStore: string | null;
  includesVolumes: boolean;
  lxcRecord?: LxcContainer;
  dockerRecord?: DockerContainer;
  dockerMeta?: Record<string, unknown> | null;
}

interface StoredContainerIndex {
  schemaVersion: 1;
  items: Record<string, Omit<ContainerBackupItem, 'sizeBytes'>>;
}

interface ContainerDownloadTicketEntry {
  ticket: string;
  mode: 'stored' | 'live';
  backupId?: string;
  kind?: ContainerBackupKind;
  containerName?: string;
  filename: string;
  encrypted: boolean;
  password: string | null;
  stopTemporarily: boolean;
  includeVolumes: boolean;
  expiresAt: number;
}

const containerDownloadTickets = new Map<string, ContainerDownloadTicketEntry>();

function pruneContainerTickets(): void {
  const now = Date.now();
  for (const [k, entry] of containerDownloadTickets.entries()) {
    if (entry.expiresAt <= now) {
      containerDownloadTickets.delete(k);
    }
  }
}

function resolveContainersBackupDir(): string {
  return path.join(backupService.getLocalBackupBaseDir(), 'containers');
}

function resolveContainersIndexPath(): string {
  return path.join(resolveContainersBackupDir(), 'containers-index.json');
}

function resolveLxcSandboxStatePath(): string {
  return path.resolve(process.cwd(), '.lxc-local-state.json');
}

function resolveDockerStatePath(): string {
  const custom = process.env.LXC_DOCKER_STATE_FILE?.trim();
  if (custom) return path.resolve(custom);
  if (fs.existsSync('/etc/gerenciador-lxc')) return '/etc/gerenciador-lxc/docker.json';
  return path.resolve(process.cwd(), '.lxc-docker-state.json');
}

function resolveLxcBaseDir(): string {
  const custom = process.env.LXC_PATH?.trim();
  if (custom) return path.resolve(custom);
  return '/var/lib/lxc';
}

function validateKind(raw: unknown): ContainerBackupKind {
  if (raw === 'lxc' || raw === 'docker') return raw;
  throw new BackupValidationError('Tipo de contêiner inválido. Use "lxc" ou "docker".', 400);
}

function validateContainerNameForKind(raw: unknown, kind: ContainerBackupKind, label: string): string {
  const name = typeof raw === 'string' ? raw.trim() : '';
  const regex = kind === 'lxc' ? LXC_NAME_REGEX : DOCKER_NAME_REGEX;
  if (!name || !regex.test(name)) {
    throw new BackupValidationError(
      `${label} inválido para contêiner ${kind.toUpperCase()}. Use letras, números, "-" ou "_" (sem espaços).`,
      400
    );
  }
  return name;
}

function validateOptionalIp(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!IPV4_OR_CIDR_REGEX.test(trimmed)) {
    throw new BackupValidationError(
      'Endereço IPv4 inválido. Use formato 192.168.1.50 ou 192.168.1.50/24.',
      400
    );
  }
  return trimmed;
}

function resolveContainerEncryption(
  mode: BackupEncryptionMode | undefined,
  explicitPassword: string | undefined
): { encrypted: boolean; password: string | null } {
  const effective = mode || 'none';
  if (effective === 'none') {
    return { encrypted: false, password: null };
  }
  if (effective === 'server-default') {
    const saved = backupService.getDefaultEncryptionPassword();
    if (!saved) {
      throw new BackupValidationError(
        'Nenhuma senha padrão de criptografia está salva no servidor. Configure-a na aba "Programado e Cópias no Servidor" ou informe uma senha manual.',
        400
      );
    }
    return { encrypted: true, password: saved };
  }
  const pwd = (explicitPassword || '').trim();
  if (pwd.length < 6) {
    throw new BackupValidationError('A senha de criptografia deve ter pelo menos 6 caracteres.', 400);
  }
  return { encrypted: true, password: pwd };
}

function buildContainerBackupFilename(
  kind: ContainerBackupKind,
  containerName: string,
  encrypted: boolean
): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const safeName = containerName.replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 48);
  return `${kind}-${safeName}-${stamp}${encrypted ? '.tar.gz.enc' : '.tar.gz'}`;
}

function readContainersIndex(): StoredContainerIndex {
  const idxPath = resolveContainersIndexPath();
  if (!fs.existsSync(idxPath)) {
    return { schemaVersion: 1, items: {} };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(idxPath, 'utf-8')) as Partial<StoredContainerIndex>;
    return {
      schemaVersion: 1,
      items: parsed.items && typeof parsed.items === 'object' ? parsed.items : {},
    };
  } catch {
    return { schemaVersion: 1, items: {} };
  }
}

function writeContainersIndexAtomic(index: StoredContainerIndex): void {
  const dir = resolveContainersBackupDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const idxPath = resolveContainersIndexPath();
  const tmpPath = `${idxPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(index, null, 2) + '\n', {
    encoding: 'utf-8',
    mode: 0o600,
  });
  fs.renameSync(tmpPath, idxPath);
}

function hashFileStreaming(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const rs = fs.createReadStream(filePath, { highWaterMark: BACKUP_STREAM_CHUNK_SIZE });
    rs.on('data', (chunk) => hash.update(chunk));
    rs.on('error', reject);
    rs.on('end', () => resolve(hash.digest('hex')));
  });
}

function generateRandomMac(): string {
  const b = crypto.randomBytes(3);
  const hex = (n: number) => n.toString(16).padStart(2, '0');
  return `00:16:3e:${hex(b[0])}:${hex(b[1])}:${hex(b[2])}`;
}

function listStoredContainerBackups(): ContainerBackupItem[] {
  const dir = resolveContainersBackupDir();
  if (!fs.existsSync(dir)) return [];
  const index = readContainersIndex();
  let filenames: string[];
  try {
    filenames = fs.readdirSync(dir);
  } catch {
    return [];
  }

  const results: ContainerBackupItem[] = [];
  for (const filename of filenames) {
    if (!filename.endsWith('.tar.gz') && !filename.endsWith('.tar.gz.enc')) continue;
    if (filename.startsWith('.')) continue;
    const fullPath = path.join(dir, filename);
    try {
      const stat = fs.statSync(fullPath);
      if (!stat.isFile()) continue;
      const meta = index.items[filename];
      const inferredKind: ContainerBackupKind = filename.startsWith('docker-') ? 'docker' : 'lxc';
      const inferredName = filename
        .replace(/^(lxc|docker)-/, '')
        .replace(/-\d{8}-\d{6}\.tar\.gz(\.enc)?$/, '');
      results.push({
        id: meta?.id || filename,
        kind: meta?.kind || inferredKind,
        containerName: meta?.containerName || inferredName || 'container',
        filename,
        sizeBytes: stat.size,
        encrypted: meta ? meta.encrypted : filename.endsWith('.enc'),
        createdAt: meta?.createdAt || stat.mtime.toISOString(),
        sha256: meta?.sha256 || null,
        image: meta?.image || null,
        includesVolumes: meta ? meta.includesVolumes : true,
        backingStore: meta?.backingStore || null,
        driverMode: meta?.driverMode || 'unknown',
      });
    } catch {
      // ignore unreadable file
    }
  }

  return results.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

async function runTarStreamToOutput(
  tarArgs: string[],
  outputStream: Writable,
  password: string | null
): Promise<void> {
  const tarProc = spawn('tar', tarArgs, {
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stderrBuf = '';
  tarProc.stderr.on('data', (chunk: Buffer) => {
    if (stderrBuf.length < 4000) stderrBuf += chunk.toString('utf-8');
  });

  const tarExitPromise = new Promise<void>((resolve, reject) => {
    tarProc.on('error', (err) => reject(err));
    tarProc.on('close', (code) => {
      // tar exit code 1 can mean "file changed as we read it", >1 is fatal
      if (code === 0 || code === 1) {
        resolve();
      } else {
        reject(
          new BackupValidationError(
            `Falha ao compactar contêiner com tar (código ${code}): ${stderrBuf.trim().slice(0, 300)}`,
            500
          )
        );
      }
    });
  });

  const gzip = zlib.createGzip({ level: 6, chunkSize: BACKUP_STREAM_CHUNK_SIZE });
  const pipePromise = password
    ? pipeline(tarProc.stdout, gzip, createBackupEncryptStream(password), outputStream)
    : pipeline(tarProc.stdout, gzip, outputStream);

  await Promise.all([pipePromise, tarExitPromise]);
}

async function verifyTarGzSafeAndExtract(tarGzPath: string, extractDir: string): Promise<string[]> {
  let listOut = '';
  try {
    const res = await execFileAsync('tar', ['-tzf', tarGzPath], {
      maxBuffer: 20 * 1024 * 1024,
      timeout: 120_000,
    });
    listOut = res.stdout;
  } catch (err) {
    throw new BackupValidationError(
      `Arquivo de backup de contêiner inválido ou corrompido: ${err instanceof Error ? err.message : String(err)}`,
      400
    );
  }

  const entries = listOut
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  if (entries.length === 0) {
    throw new BackupValidationError('O arquivo de backup do contêiner está vazio.', 400);
  }

  for (const entry of entries) {
    const normalized = entry.replace(/\\/g, '/');
    if (
      normalized.startsWith('/') ||
      normalized.includes('\0') ||
      normalized.split('/').includes('..')
    ) {
      throw new BackupValidationError(
        `Caminho inseguro detectado dentro do backup de contêiner: "${entry}".`,
        400
      );
    }
  }

  await execFileAsync('tar', ['--sparse', '--no-same-owner', '-xzf', tarGzPath, '-C', extractDir], {
    maxBuffer: 10 * 1024 * 1024,
    timeout: 600_000,
  });

  return entries;
}

function assertConfinedDirectPath(baseDir: string, childName: string, label: string): string {
  const absBase = path.resolve(baseDir);
  const resolved = path.resolve(absBase, childName);
  if (resolved === absBase || !resolved.startsWith(absBase + path.sep)) {
    throw new BackupValidationError(`Caminho inválido ou fora do escopo permitido em ${label}.`, 400);
  }
  return resolved;
}

function assertExtractedNonSymlink(extractDir: string, entryPath: string, label: string): void {
  const absExtract = fs.realpathSync(path.resolve(extractDir));
  const stat = fs.lstatSync(entryPath);
  if (stat.isSymbolicLink()) {
    throw new BackupValidationError(
      `Link simbólico inesperado detectado no backup em "${label}".`,
      400
    );
  }
  const realTarget = fs.realpathSync(entryPath);
  if (realTarget !== absExtract && !realTarget.startsWith(absExtract + path.sep)) {
    throw new BackupValidationError(
      `Conteúdo do backup em "${label}" aponta para fora da área isolada.`,
      400
    );
  }
}

function rewriteLxcConfigForTarget(
  configContent: string,
  oldName: string,
  newName: string,
  lxcBaseDir: string,
  newIpv4Cidr: string | null,
  regenerateMac: boolean
): string {
  const oldBasePath = path.join(lxcBaseDir, oldName);
  const newBasePath = path.join(lxcBaseDir, newName);
  const lines = configContent.split('\n');
  let sawUts = false;
  let sawIpv4 = false;
  let sawHwaddr = false;
  const rewritten: string[] = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (/^lxc\.uts\.name\s*=/.test(trimmed)) {
      rewritten.push(`lxc.uts.name = ${newName}`);
      sawUts = true;
      continue;
    }
    if (/^lxc\.net\.0\.hwaddr\s*=/.test(trimmed)) {
      rewritten.push(regenerateMac ? `lxc.net.0.hwaddr = ${generateRandomMac()}` : rawLine);
      sawHwaddr = true;
      continue;
    }
    if (/^lxc\.net\.0\.ipv4\.address\s*=/.test(trimmed)) {
      sawIpv4 = true;
      if (newIpv4Cidr) {
        const cidr = newIpv4Cidr.includes('/') ? newIpv4Cidr : `${newIpv4Cidr}/24`;
        rewritten.push(`lxc.net.0.ipv4.address = ${cidr}`);
      } else if (oldName === newName) {
        rewritten.push(rawLine);
      }
      // If cloning to a new name without specifying a new IPv4, omit duplicate static IP so it won't collide on LAN
      continue;
    }

    // Rewrite rootfs/log paths referencing old container directory
    if (oldName !== newName && rawLine.includes(oldBasePath)) {
      rewritten.push(rawLine.split(oldBasePath).join(newBasePath));
      continue;
    }
    if (oldName !== newName && /^lxc\.console\.logfile\s*=/.test(trimmed)) {
      rewritten.push(rawLine.replace(new RegExp(`${oldName}\\.log$`), `${newName}.log`));
      continue;
    }
    rewritten.push(rawLine);
  }

  if (!sawUts) {
    rewritten.push(`lxc.uts.name = ${newName}`);
  }
  if (regenerateMac && !sawHwaddr) {
    rewritten.push(`lxc.net.0.hwaddr = ${generateRandomMac()}`);
  }
  if (newIpv4Cidr && !sawIpv4) {
    const cidr = newIpv4Cidr.includes('/') ? newIpv4Cidr : `${newIpv4Cidr}/24`;
    rewritten.push(`lxc.net.0.ipv4.address = ${cidr}`);
  }

  return rewritten.join('\n');
}

// ---------------------------------------------------------------------------
// Sandbox State Helpers (used cleanly when host LXC / Docker daemons absent)
// ---------------------------------------------------------------------------

function readLxcSandboxRecords(): LxcContainer[] {
  const filePath = resolveLxcSandboxStatePath();
  if (!fs.existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    return Array.isArray(parsed) ? (parsed as LxcContainer[]) : [];
  } catch {
    return [];
  }
}

function writeLxcSandboxRecordsAtomic(records: LxcContainer[]): void {
  const filePath = resolveLxcSandboxStatePath();
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(records, null, 2) + '\n', {
    encoding: 'utf-8',
    mode: 0o600,
  });
  fs.renameSync(tmpPath, filePath);
}

interface DockerStateShape {
  schemaVersion: 1;
  defaultDataBaseDir: string;
  containerMeta: Record<string, Record<string, unknown>>;
  sandboxDaemon: Record<string, unknown>;
  sandboxContainers: DockerContainer[];
  sandboxImages: Array<Record<string, unknown>>;
  sandboxNetworks: Array<Record<string, unknown>>;
}

function readDockerStateRaw(): DockerStateShape | null {
  const filePath = resolveDockerStatePath();
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf-8')) as DockerStateShape;
  } catch {
    return null;
  }
}

async function readOrInitDockerStateRaw(): Promise<DockerStateShape> {
  const existing = readDockerStateRaw();
  if (existing) return existing;
  const overview = await dockerService.getOverview();
  const initialized: DockerStateShape = {
    schemaVersion: 1,
    defaultDataBaseDir: overview.daemonConfig.defaultDataBaseDir || '/srv/docker/containers',
    containerMeta: {},
    sandboxDaemon: overview.daemonConfig as unknown as Record<string, unknown>,
    sandboxContainers: overview.containers.map((c) => ({ ...c })),
    sandboxImages: overview.images as unknown as Array<Record<string, unknown>>,
    sandboxNetworks: overview.networkDetails as unknown as Array<Record<string, unknown>>,
  };
  writeDockerStateRawAtomic(initialized);
  return initialized;
}

function writeDockerStateRawAtomic(state: DockerStateShape): void {
  const filePath = resolveDockerStatePath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2) + '\n', {
    encoding: 'utf-8',
    mode: 0o600,
  });
  fs.renameSync(tmpPath, filePath);
}

// ---------------------------------------------------------------------------
// Container Streaming Archive Builder (LXC & Docker)
// ---------------------------------------------------------------------------

async function streamContainerArchiveToOutput(options: {
  kind: ContainerBackupKind;
  containerName: string;
  outputStream: Writable;
  password: string | null;
  stopTemporarily: boolean;
  includeVolumes: boolean;
}): Promise<{
  image: string | null;
  backingStore: string | null;
  driverMode: string;
  includesVolumes: boolean;
}> {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glxc-ct-bkp-'));

  try {
    if (options.kind === 'lxc') {
      const lxcList = await lxcService.listContainers();
      const target = lxcList.containers.find((c) => c.name === options.containerName);
      if (!target) {
        throw new BackupValidationError(
          `Contêiner LXC "${options.containerName}" não encontrado.`,
          404
        );
      }

      const meta: ContainerBackupMetadataFile = {
        formatVersion: 1,
        app: 'gerenciador-de-lxc',
        kind: 'lxc',
        containerName: target.name,
        driverMode: lxcList.driver,
        createdAt: new Date().toISOString(),
        image: target.image,
        backingStore: target.backingStore,
        includesVolumes: true,
        lxcRecord: target,
      };
      fs.writeFileSync(
        path.join(workDir, 'container-backup.json'),
        JSON.stringify(meta, null, 2) + '\n',
        { mode: 0o600 }
      );

      if (lxcList.driver === 'lxc-legacy-cli') {
        const lxcBaseDir = resolveLxcBaseDir();
        const containerDir = path.join(lxcBaseDir, target.name);
        if (!fs.existsSync(containerDir)) {
          throw new BackupValidationError(
            `Diretório do contêiner LXC não encontrado em ${containerDir}.`,
            404
          );
        }

        const wasRunning = target.state === 'RUNNING';
        let stoppedForSnapshot = false;
        if (wasRunning && options.stopTemporarily) {
          await lxcService.stopContainer(target.name);
          stoppedForSnapshot = true;
        }

        try {
          await runTarStreamToOutput(
            ['--sparse', '-cf', '-', '-C', workDir, 'container-backup.json', '-C', lxcBaseDir, target.name],
            options.outputStream,
            options.password
          );
        } finally {
          if (stoppedForSnapshot) {
            await lxcService.startContainer(target.name).catch(() => {});
          }
        }
      } else {
        // Sandbox / preview fallback: include metadata + any sandbox files for this container
        const tarArgs = ['-cf', '-', '-C', workDir, 'container-backup.json'];
        const sandboxFilesDir = path.resolve(process.cwd(), '.lxc-sandbox-files', 'containers', target.name);
        if (fs.existsSync(sandboxFilesDir)) {
          tarArgs.push('-C', path.resolve(process.cwd(), '.lxc-sandbox-files', 'containers'), target.name);
        }
        await runTarStreamToOutput(tarArgs, options.outputStream, options.password);
      }

      return {
        image: target.image,
        backingStore: target.backingStore,
        driverMode: lxcList.driver,
        includesVolumes: true,
      };
    }

    // --- DOCKER BACKUP ---
    const dockerOv = await dockerService.getOverview();
    const target = dockerOv.containers.find((c) => c.name === options.containerName);
    if (!target) {
      throw new BackupValidationError(
        `Contêiner Docker "${options.containerName}" não encontrado.`,
        404
      );
    }

    const dockerState = readDockerStateRaw();
    const storedMeta = dockerState?.containerMeta?.[target.name] ?? null;

    const meta: ContainerBackupMetadataFile = {
      formatVersion: 1,
      app: 'gerenciador-de-lxc',
      kind: 'docker',
      containerName: target.name,
      driverMode: dockerOv.driver,
      createdAt: new Date().toISOString(),
      image: target.image,
      backingStore: target.diskQuotaMode || null,
      includesVolumes: options.includeVolumes,
      dockerRecord: target,
      dockerMeta: storedMeta,
    };
    fs.writeFileSync(
      path.join(workDir, 'container-backup.json'),
      JSON.stringify(meta, null, 2) + '\n',
      { mode: 0o600 }
    );

    if (dockerOv.driver === 'docker-cli') {
      const tempTag = `gerenciador-lxc-bkp-${crypto.randomBytes(6).toString('hex')}:snapshot`;
      try {
        // 1. Capture full container inspect JSON
        const inspectRes = await execFileAsync('docker', ['inspect', target.name], {
          maxBuffer: 10 * 1024 * 1024,
          timeout: 30_000,
        });
        fs.writeFileSync(path.join(workDir, 'inspect.json'), inspectRes.stdout, { mode: 0o600 });

        // 2. Commit container writable filesystem layer into a consistent image snapshot
        await execFileAsync('docker', ['commit', target.name, tempTag], {
          timeout: 300_000,
        });

        // 3. Save committed image to disk tar (docker save)
        const imageTarPath = path.join(workDir, 'image.tar');
        await execFileAsync('docker', ['save', '-o', imageTarPath, tempTag], {
          timeout: 600_000,
        });

        const tarMembers = ['container-backup.json', 'inspect.json', 'image.tar'];

        // 4. Optional: archive managed data directory if present
        if (options.includeVolumes && target.dataPath && fs.existsSync(target.dataPath)) {
          const volTarPath = path.join(workDir, 'volumes.tar.gz');
          await execFileAsync(
            'tar',
            ['--sparse', '-czf', volTarPath, '-C', target.dataPath, '.'],
            { timeout: 600_000 }
          );
          tarMembers.push('volumes.tar.gz');
        }

        await runTarStreamToOutput(
          ['-cf', '-', '-C', workDir, ...tarMembers],
          options.outputStream,
          options.password
        );
      } finally {
        await execFileAsync('docker', ['rmi', '-f', tempTag], { timeout: 30_000 }).catch(() => {});
      }
    } else {
      // Sandbox / preview fallback
      const tarMembers = ['container-backup.json'];
      if (options.includeVolumes && target.dataPath && fs.existsSync(target.dataPath)) {
        const volTarPath = path.join(workDir, 'volumes.tar.gz');
        await execFileAsync(
          'tar',
          ['-czf', volTarPath, '-C', target.dataPath, '.'],
          { timeout: 120_000 }
        ).catch(() => {});
        if (fs.existsSync(volTarPath)) {
          tarMembers.push('volumes.tar.gz');
        }
      }
      await runTarStreamToOutput(
        ['-cf', '-', '-C', workDir, ...tarMembers],
        options.outputStream,
        options.password
      );
    }

    return {
      image: target.image,
      backingStore: target.diskQuotaMode || null,
      driverMode: dockerOv.driver,
      includesVolumes: options.includeVolumes,
    };
  } finally {
    try {
      fs.rmSync(workDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

// ---------------------------------------------------------------------------
// Public Container Backup & Clone Service
// ---------------------------------------------------------------------------

export const containerBackupService = {
  async getOverview(): Promise<ContainerBackupOverviewResponse> {
    pruneContainerTickets();
    const [lxcList, dockerOv] = await Promise.all([
      lxcService.listContainers().catch(() => ({ containers: [] as LxcContainer[], driver: 'sandbox-store' })),
      dockerService.getOverview().catch(() => ({ containers: [] as DockerContainer[], driver: 'sandbox-store' })),
    ]);

    const containers: ContainerSummaryForBackup[] = [];

    for (const ct of lxcList.containers) {
      containers.push({
        kind: 'lxc',
        name: ct.name,
        state: ct.state,
        image: ct.image,
        ipv4: ct.ipv4,
        detail: `${ct.backingStore} · ${ct.filesystem} · ${ct.diskQuota}`,
      });
    }

    for (const ct of dockerOv.containers) {
      const portsSummary =
        ct.ports && ct.ports.length > 0
          ? ct.ports.slice(0, 2).map((p) => `${p.hostPort}:${p.containerPort}`).join(', ')
          : ct.network;
      containers.push({
        kind: 'docker',
        name: ct.name,
        state: ct.state,
        image: ct.image,
        ipv4: ct.ipv4,
        detail: portsSummary,
      });
    }

    const backups = listStoredContainerBackups();
    const totalBackupsSizeBytes = backups.reduce((sum, item) => sum + item.sizeBytes, 0);
    const remote = backupService.getResolvedRemoteDestination();

    return {
      containers,
      backups,
      backupDir: resolveContainersBackupDir(),
      totalBackupsSizeBytes,
      hasRemoteDestination: Boolean(remote && remote.type !== 'none'),
      remoteType: remote ? remote.type : 'none',
      hasDefaultPassword: Boolean(backupService.getDefaultEncryptionPassword()),
      chunkSizeBytes: RESTORE_CHUNK_SIZE_BYTES,
    };
  },

  // -------------------------------------------------------------------------
  // Clone Container (LXC & Docker)
  // -------------------------------------------------------------------------

  async cloneContainer(
    payload: CloneContainerPayload,
    actor: AuthUser
  ): Promise<CloneContainerResult> {
    const startedAt = Date.now();
    const kind = validateKind(payload?.kind);
    const sourceName = validateContainerNameForKind(payload?.sourceName, kind, 'Nome de origem');
    const targetName = validateContainerNameForKind(payload?.targetName, kind, 'Nome da cópia');
    if (sourceName === targetName) {
      throw new BackupValidationError(
        'O nome da cópia deve ser diferente do contêiner de origem.',
        400
      );
    }

    const newIpv4Cidr = validateOptionalIp(payload?.newIpv4Cidr);
    const copyData = payload?.copyData !== false;
    const omitHostPorts = payload?.omitHostPorts !== false;
    const stopTemporarily = payload?.stopTemporarily !== false;
    const startAfterClone = Boolean(payload?.startAfterClone);

    if (kind === 'lxc') {
      const lxcList = await lxcService.listContainers();
      const source = lxcList.containers.find((c) => c.name === sourceName);
      if (!source) {
        throw new BackupValidationError(`Contêiner LXC "${sourceName}" não encontrado.`, 404);
      }
      if (lxcList.containers.some((c) => c.name === targetName)) {
        throw new BackupValidationError(`Já existe um contêiner LXC chamado "${targetName}".`, 409);
      }

      if (lxcList.driver === 'lxc-legacy-cli') {
        const lxcBaseDir = resolveLxcBaseDir();
        const srcDir = path.join(lxcBaseDir, sourceName);
        const destDir = path.join(lxcBaseDir, targetName);
        if (!fs.existsSync(srcDir)) {
          throw new BackupValidationError(`Diretório ${srcDir} não encontrado.`, 404);
        }

        const wasRunning = source.state === 'RUNNING';
        let stoppedSrc = false;
        if (wasRunning && stopTemporarily) {
          await lxcService.stopContainer(sourceName);
          stoppedSrc = true;
        }

        try {
          try {
            await execFileAsync('lxc-copy', ['-P', lxcBaseDir, '-n', sourceName, '-N', targetName], {
              timeout: 600_000,
            });
          } catch {
            // Safe sparse copy fallback for loop/dir containers
            if (fs.existsSync(destDir)) {
              fs.rmSync(destDir, { recursive: true, force: true });
            }
            await execFileAsync('cp', ['-a', '--sparse=always', srcDir, destDir], {
              timeout: 600_000,
            });
          }

          const destConfigPath = path.join(destDir, 'config');
          if (fs.existsSync(destConfigPath)) {
            const rawCfg = fs.readFileSync(destConfigPath, 'utf-8');
            const updatedCfg = rewriteLxcConfigForTarget(
              rawCfg,
              sourceName,
              targetName,
              lxcBaseDir,
              newIpv4Cidr,
              true
            );
            fs.writeFileSync(destConfigPath, updatedCfg, { encoding: 'utf-8', mode: 0o640 });
          }
        } catch (err) {
          if (fs.existsSync(destDir)) {
            fs.rmSync(destDir, { recursive: true, force: true });
          }
          throw new BackupValidationError(
            `Falha ao clonar contêiner LXC "${sourceName}": ${err instanceof Error ? err.message : String(err)}`,
            500
          );
        } finally {
          if (stoppedSrc) {
            await lxcService.startContainer(sourceName).catch(() => {});
          }
        }

        let started = false;
        if (startAfterClone) {
          await lxcService.startContainer(targetName);
          started = true;
        }

        const durationMs = Date.now() - startedAt;
        backupService.recordExternalHistory({
          trigger: 'manual',
          action: 'backup',
          filename: null,
          sizeBytes: null,
          durationMs,
          destination: `Clone LXC: ${sourceName} -> ${targetName}`,
          encrypted: false,
          status: 'success',
          message: `Contêiner LXC "${sourceName}" clonado para "${targetName}" por ${actor.username}.`,
        });

        return {
          kind: 'lxc',
          sourceName,
          targetName,
          started,
          durationMs,
          message: `Cópia LXC "${targetName}" criada com sucesso a partir de "${sourceName}".`,
        };
      }

      // LXC sandbox fallback
      const records = readLxcSandboxRecords();
      const idx = records.findIndex((c) => c.name === sourceName);
      if (idx === -1) {
        throw new BackupValidationError(`Contêiner LXC "${sourceName}" não encontrado.`, 404);
      }
      if (records.some((c) => c.name === targetName)) {
        throw new BackupValidationError(`Já existe um contêiner LXC chamado "${targetName}".`, 409);
      }

      const nowIso = new Date().toISOString();
      const cloned: LxcContainer = {
        ...records[idx],
        name: targetName,
        state: startAfterClone ? 'RUNNING' : 'STOPPED',
        ipv4: newIpv4Cidr
          ? newIpv4Cidr.includes('/')
            ? newIpv4Cidr
            : `${newIpv4Cidr}/24`
          : null,
        createdAt: nowIso,
        lastActionAt: nowIso,
      };
      records.unshift(cloned);
      writeLxcSandboxRecordsAtomic(records);

      // Copy sandbox files if present
      const srcFiles = path.resolve(process.cwd(), '.lxc-sandbox-files', 'containers', sourceName);
      const dstFiles = path.resolve(process.cwd(), '.lxc-sandbox-files', 'containers', targetName);
      if (fs.existsSync(srcFiles)) {
        fs.cpSync(srcFiles, dstFiles, { recursive: true, dereference: false });
      }

      const durationMs = Date.now() - startedAt;
      backupService.recordExternalHistory({
        trigger: 'manual',
        action: 'backup',
        filename: null,
        sizeBytes: null,
        durationMs,
        destination: `Clone LXC: ${sourceName} -> ${targetName}`,
        encrypted: false,
        status: 'success',
        message: `Contêiner LXC "${sourceName}" clonado para "${targetName}" por ${actor.username}.`,
      });

      return {
        kind: 'lxc',
        sourceName,
        targetName,
        started: startAfterClone,
        durationMs,
        message: `Cópia LXC "${targetName}" criada com sucesso a partir de "${sourceName}".`,
      };
    }

    // --- DOCKER CLONE ---
    const dockerOv = await dockerService.getOverview();
    const source = dockerOv.containers.find((c) => c.name === sourceName);
    if (!source) {
      throw new BackupValidationError(`Contêiner Docker "${sourceName}" não encontrado.`, 404);
    }
    if (dockerOv.containers.some((c) => c.name === targetName)) {
      throw new BackupValidationError(`Já existe um contêiner Docker chamado "${targetName}".`, 409);
    }

    if (dockerOv.driver === 'docker-cli') {
      const inspectOut = await execFileAsync('docker', ['inspect', sourceName], {
        maxBuffer: 10 * 1024 * 1024,
        timeout: 30_000,
      });
      const inspectArr = JSON.parse(inspectOut.stdout) as Array<Record<string, any>>;
      const spec = inspectArr[0];
      if (!spec) {
        throw new BackupValidationError(`Falha ao inspecionar contêiner Docker "${sourceName}".`, 500);
      }

      const stamp = Date.now();
      const cloneImageTag = `gerenciador-lxc-clone/${targetName.toLowerCase()}:${stamp}`;
      await execFileAsync('docker', ['commit', sourceName, cloneImageTag], { timeout: 300_000 });

      const baseDir = dockerOv.daemonConfig?.defaultDataBaseDir || '/srv/docker-data';
      const newDataPath = path.join(baseDir, targetName);
      if (copyData && source.dataPath && fs.existsSync(source.dataPath)) {
        fs.mkdirSync(newDataPath, { recursive: true, mode: 0o755 });
        fs.cpSync(source.dataPath, newDataPath, { recursive: true, dereference: false });
      }

      const createArgs = buildDockerCreateArgsFromInspect(spec, {
        targetName,
        imageRef: cloneImageTag,
        oldDataPath: source.dataPath || null,
        newDataPath: copyData && source.dataPath ? newDataPath : null,
        newIpv4: newIpv4Cidr ? newIpv4Cidr.split('/')[0] : null,
        omitHostPorts,
      });

      await execFileAsync('docker', createArgs, { timeout: 60_000 });

      // Copy container meta in docker.json
      const rawState = readDockerStateRaw();
      if (rawState && rawState.containerMeta?.[sourceName]) {
        rawState.containerMeta[targetName] = {
          ...rawState.containerMeta[sourceName],
          dataPath: copyData && source.dataPath ? newDataPath : rawState.containerMeta[sourceName].dataPath,
          staticIpv4: newIpv4Cidr ? newIpv4Cidr.split('/')[0] : null,
        };
        writeDockerStateRawAtomic(rawState);
      }

      let started = false;
      if (startAfterClone) {
        await dockerService.powerAction(targetName, 'start');
        started = true;
      }

      const durationMs = Date.now() - startedAt;
      backupService.recordExternalHistory({
        trigger: 'manual',
        action: 'backup',
        filename: null,
        sizeBytes: null,
        durationMs,
        destination: `Clone Docker: ${sourceName} -> ${targetName}`,
        encrypted: false,
        status: 'success',
        message: `Contêiner Docker "${sourceName}" clonado para "${targetName}" por ${actor.username}.`,
      });

      return {
        kind: 'docker',
        sourceName,
        targetName,
        started,
        durationMs,
        message: `Cópia Docker "${targetName}" criada com sucesso a partir de "${sourceName}".`,
      };
    }

    // Docker sandbox fallback
    const state = await readOrInitDockerStateRaw();
    const srcCt = state.sandboxContainers.find((c) => c.name === sourceName);
    if (!srcCt) {
      throw new BackupValidationError(`Contêiner Docker "${sourceName}" não encontrado.`, 404);
    }

    const baseDir = state.defaultDataBaseDir || '/srv/docker-data';
    const newDataPath = path.join(baseDir, targetName);
    const nowIso = new Date().toISOString();
    const clonedDocker: DockerContainer = {
      ...srcCt,
      id: crypto.randomBytes(6).toString('hex'),
      name: targetName,
      state: startAfterClone ? 'RUNNING' : 'STOPPED',
      statusText: startAfterClone ? 'Up 1 second' : 'Created',
      ipv4: newIpv4Cidr ? newIpv4Cidr.split('/')[0] : null,
      dataPath: newDataPath,
      ports: omitHostPorts ? [] : (srcCt.ports ?? []).map((p) => ({ ...p })),
      environmentVars: (srcCt.environmentVars ?? []).map((e) => ({ ...e })),
      mounts: (srcCt.mounts ?? []).map((m) =>
        m.source === srcCt.dataPath ? { ...m, source: newDataPath } : { ...m }
      ),
      createdAt: nowIso,
    };

    state.sandboxContainers.unshift(clonedDocker);
    if (state.containerMeta[sourceName]) {
      state.containerMeta[targetName] = {
        ...state.containerMeta[sourceName],
        dataPath: newDataPath,
        staticIpv4: newIpv4Cidr ? newIpv4Cidr.split('/')[0] : null,
      };
    }
    writeDockerStateRawAtomic(state);

    const durationMs = Date.now() - startedAt;
    backupService.recordExternalHistory({
      trigger: 'manual',
      action: 'backup',
      filename: null,
      sizeBytes: null,
      durationMs,
      destination: `Clone Docker: ${sourceName} -> ${targetName}`,
      encrypted: false,
      status: 'success',
      message: `Contêiner Docker "${sourceName}" clonado para "${targetName}" por ${actor.username}.`,
    });

    return {
      kind: 'docker',
      sourceName,
      targetName,
      started: startAfterClone,
      durationMs,
      message: `Cópia Docker "${targetName}" criada com sucesso a partir de "${sourceName}".`,
    };
  },

  // -------------------------------------------------------------------------
  // Save Container Backup Locally on Server
  // -------------------------------------------------------------------------

  async createStoredBackup(
    payload: CreateContainerBackupPayload,
    actor: AuthUser
  ): Promise<ContainerBackupItem> {
    const startedAt = Date.now();
    const kind = validateKind(payload?.kind);
    const containerName = validateContainerNameForKind(payload?.containerName, kind, 'Contêiner');
    const { encrypted, password } = resolveContainerEncryption(
      payload?.encryptionMode,
      payload?.password
    );
    const stopTemporarily = payload?.stopTemporarily !== false;
    const includeVolumes = payload?.includeVolumes !== false;

    const dir = resolveContainersBackupDir();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

    const filename = buildContainerBackupFilename(kind, containerName, encrypted);
    const tmpPath = path.join(dir, `.${filename}.${crypto.randomBytes(4).toString('hex')}.tmp`);
    const finalPath = path.join(dir, filename);

    let metaInfo: {
      image: string | null;
      backingStore: string | null;
      driverMode: string;
      includesVolumes: boolean;
    };

    try {
      const ws = fs.createWriteStream(tmpPath, {
        mode: 0o600,
        highWaterMark: BACKUP_STREAM_CHUNK_SIZE,
      });
      metaInfo = await streamContainerArchiveToOutput({
        kind,
        containerName,
        outputStream: ws,
        password,
        stopTemporarily,
        includeVolumes,
      });
      fs.renameSync(tmpPath, finalPath);
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // ignore
      }
      throw err;
    }

    const stat = fs.statSync(finalPath);
    const sha256 = await hashFileStreaming(finalPath);
    const createdAt = new Date().toISOString();
    const id = `ctb_${crypto.randomBytes(6).toString('hex')}`;

    const index = readContainersIndex();
    index.items[filename] = {
      id,
      kind,
      containerName,
      filename,
      encrypted,
      createdAt,
      sha256,
      image: metaInfo.image,
      includesVolumes: metaInfo.includesVolumes,
      backingStore: metaInfo.backingStore,
      driverMode: metaInfo.driverMode,
    };
    writeContainersIndexAtomic(index);

    const durationMs = Date.now() - startedAt;
    backupService.recordExternalHistory({
      trigger: 'local-manual',
      action: 'backup',
      filename,
      sizeBytes: stat.size,
      durationMs,
      destination: `Contêiner ${kind.toUpperCase()} (${containerName})`,
      encrypted,
      status: 'success',
      message: `Backup do contêiner ${kind.toUpperCase()} "${containerName}" salvo por ${actor.username}.`,
    });

    return {
      ...index.items[filename],
      sizeBytes: stat.size,
    };
  },

  deleteStoredBackup(idOrFilename: string): void {
    const backups = listStoredContainerBackups();
    const target = backups.find((b) => b.id === idOrFilename || b.filename === idOrFilename);
    if (!target) {
      throw new BackupValidationError('Backup de contêiner não encontrado.', 404);
    }
    const dir = resolveContainersBackupDir();
    const fullPath = path.resolve(dir, path.basename(target.filename));
    if (!fullPath.startsWith(path.resolve(dir) + path.sep)) {
      throw new BackupValidationError('Caminho inválido.', 400);
    }
    if (fs.existsSync(fullPath)) {
      fs.unlinkSync(fullPath);
    }
    const index = readContainersIndex();
    delete index.items[target.filename];
    writeContainersIndexAtomic(index);
  },

  async uploadStoredBackupToRemote(idOrFilename: string): Promise<{
    filename: string;
    destination: string;
    prunedCount: number;
    durationMs: number;
  }> {
    const startedAt = Date.now();
    const remote = backupService.getResolvedRemoteDestination();
    if (!remote || remote.type === 'none') {
      throw new BackupValidationError(
        'Configure e salve um destino remoto na aba "Nuvem e Outro Servidor" antes de enviar.',
        400
      );
    }

    const backups = listStoredContainerBackups();
    const target = backups.find((b) => b.id === idOrFilename || b.filename === idOrFilename);
    if (!target) {
      throw new BackupValidationError('Backup de contêiner não encontrado.', 404);
    }

    const dir = resolveContainersBackupDir();
    const fullPath = path.resolve(dir, path.basename(target.filename));
    if (!fs.existsSync(fullPath)) {
      throw new BackupValidationError('Arquivo de backup não encontrado em disco.', 404);
    }

    const res = await uploadBackupToRemote(remote, fullPath, target.filename);
    const durationMs = Date.now() - startedAt;

    backupService.recordExternalHistory({
      trigger: 'cloud-manual',
      action: 'cloud-upload',
      filename: target.filename,
      sizeBytes: target.sizeBytes,
      durationMs,
      destination: res.destination,
      encrypted: target.encrypted,
      status: 'success',
      message: `Backup do contêiner ${target.kind.toUpperCase()} "${target.containerName}" enviado para ${res.destination}.`,
    });

    return {
      filename: target.filename,
      destination: res.destination,
      prunedCount: res.prunedCount,
      durationMs,
    };
  },

  // -------------------------------------------------------------------------
  // One-Time 60s Streaming Download Tickets for Container Backups
  // -------------------------------------------------------------------------

  issueDownloadTicket(
    payload: ContainerBackupDownloadTicketPayload
  ): BackupDownloadTicketResponse {
    pruneContainerTickets();
    const mode = payload?.mode === 'stored' ? 'stored' : 'live';
    const ticket = crypto.randomBytes(24).toString('hex');

    if (mode === 'stored') {
      const id = typeof payload?.backupId === 'string' ? payload.backupId.trim() : '';
      const backups = listStoredContainerBackups();
      const match = backups.find((b) => b.id === id || b.filename === id);
      if (!match) {
        throw new BackupValidationError('Backup de contêiner não encontrado.', 404);
      }
      containerDownloadTickets.set(ticket, {
        ticket,
        mode: 'stored',
        backupId: match.filename,
        filename: match.filename,
        encrypted: match.encrypted,
        password: null,
        stopTemporarily: false,
        includeVolumes: true,
        expiresAt: Date.now() + CONTAINER_TICKET_TTL_MS,
      });
      return {
        ticket,
        filename: match.filename,
        expiresInSeconds: Math.round(CONTAINER_TICKET_TTL_MS / 1000),
        encrypted: match.encrypted,
      };
    }

    const kind = validateKind(payload?.kind);
    const containerName = validateContainerNameForKind(payload?.containerName, kind, 'Contêiner');
    const { encrypted, password } = resolveContainerEncryption(
      payload?.encryptionMode,
      payload?.password
    );
    const filename = buildContainerBackupFilename(kind, containerName, encrypted);

    containerDownloadTickets.set(ticket, {
      ticket,
      mode: 'live',
      kind,
      containerName,
      filename,
      encrypted,
      password,
      stopTemporarily: payload?.stopTemporarily !== false,
      includeVolumes: payload?.includeVolumes !== false,
      expiresAt: Date.now() + CONTAINER_TICKET_TTL_MS,
    });

    return {
      ticket,
      filename,
      expiresInSeconds: Math.round(CONTAINER_TICKET_TTL_MS / 1000),
      encrypted,
    };
  },

  consumeDownloadTicket(rawTicket: string): ContainerDownloadTicketEntry | null {
    pruneContainerTickets();
    const ticket = rawTicket.trim();
    const entry = containerDownloadTickets.get(ticket);
    if (!entry) return null;
    containerDownloadTickets.delete(ticket);
    if (entry.expiresAt <= Date.now()) return null;
    return entry;
  },

  async streamTicketDownload(
    entry: ContainerDownloadTicketEntry,
    resStream: Writable
  ): Promise<void> {
    if (entry.mode === 'stored' && entry.backupId) {
      const dir = resolveContainersBackupDir();
      const targetPath = path.resolve(dir, path.basename(entry.backupId));
      if (!targetPath.startsWith(path.resolve(dir) + path.sep) || !fs.existsSync(targetPath)) {
        throw new BackupValidationError('Arquivo de backup do contêiner não encontrado.', 404);
      }
      await pipeline(
        fs.createReadStream(targetPath, { highWaterMark: BACKUP_STREAM_CHUNK_SIZE }),
        resStream
      );
      return;
    }

    if (!entry.kind || !entry.containerName) {
      throw new BackupValidationError('Parâmetros do ticket de download inválidos.', 400);
    }

    const startedAt = Date.now();
    await streamContainerArchiveToOutput({
      kind: entry.kind,
      containerName: entry.containerName,
      outputStream: resStream,
      password: entry.password,
      stopTemporarily: entry.stopTemporarily,
      includeVolumes: entry.includeVolumes,
    });

    backupService.recordExternalHistory({
      trigger: 'manual',
      action: 'backup',
      filename: entry.filename,
      sizeBytes: null,
      durationMs: Date.now() - startedAt,
      destination: `Download direto (${entry.kind.toUpperCase()} ${entry.containerName})`,
      encrypted: entry.encrypted,
      status: 'success',
      message: `Backup do contêiner ${entry.kind.toUpperCase()} "${entry.containerName}" transmitido em streaming.`,
    });
  },

  // -------------------------------------------------------------------------
  // Restore Container Backup (from Stored Server Backup OR Uploaded File)
  // -------------------------------------------------------------------------

  async restoreContainerBackup(
    payload: RestoreContainerBackupPayload,
    actor: AuthUser
  ): Promise<RestoreContainerBackupResult> {
    const startedAt = Date.now();
    const password = typeof payload?.password === 'string' ? payload.password : '';
    const overwriteExisting = Boolean(payload?.overwriteExisting);
    const omitHostPorts = payload?.omitHostPorts !== false;
    const restoreVolumes = payload?.restoreVolumes !== false;
    const startAfterRestore = Boolean(payload?.startAfterRestore);
    const newIpv4Cidr = validateOptionalIp(payload?.newIpv4Cidr);

    let sourcePath = '';
    let sourceLabel = '';
    let uploadIdToConsume: string | null = null;

    if (payload?.backupId) {
      const backups = listStoredContainerBackups();
      const match = backups.find(
        (b) => b.id === payload.backupId || b.filename === payload.backupId
      );
      if (!match) {
        throw new BackupValidationError('Backup de contêiner selecionado não foi encontrado.', 404);
      }
      sourcePath = path.resolve(resolveContainersBackupDir(), path.basename(match.filename));
      sourceLabel = match.filename;
    } else if (payload?.uploadId) {
      const upload = backupService.getRestoreUpload(payload.uploadId);
      if (!upload) {
        throw new BackupValidationError(
          'Arquivo enviado expirou ou não foi encontrado. Selecione o arquivo novamente.',
          404
        );
      }
      sourcePath = upload.tempPath;
      sourceLabel = upload.filename;
      uploadIdToConsume = upload.uploadId;
    } else {
      throw new BackupValidationError(
        'Selecione um backup salvo ou envie um arquivo de backup de contêiner.',
        400
      );
    }

    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glxc-ct-restore-'));
    const extractDir = path.join(workDir, 'extracted');
    fs.mkdirSync(extractDir, { recursive: true, mode: 0o700 });

    const encrypted = await inspectBackupFileEncrypted(sourcePath);

    try {
      let tarGzPath = sourcePath;
      if (encrypted) {
        if (!password) {
          throw new BackupWrongPasswordError(
            'Este backup de contêiner está criptografado. Informe a senha para restaurar.'
          );
        }
        const decryptedPath = path.join(workDir, 'decrypted.tar.gz');
        await decryptBackupFileStreaming(sourcePath, decryptedPath, password);
        tarGzPath = decryptedPath;
      }

      await verifyTarGzSafeAndExtract(tarGzPath, extractDir);

      const metaPath = assertConfinedDirectPath(extractDir, 'container-backup.json', 'metadados');
      if (!fs.existsSync(metaPath)) {
        throw new BackupValidationError(
          'Arquivo inválido: metadados "container-backup.json" não encontrados. Use a aba "Manual" para restaurar backups do painel inteiro.',
          400
        );
      }
      assertExtractedNonSymlink(extractDir, metaPath, 'container-backup.json');

      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8')) as ContainerBackupMetadataFile;
      if (meta.formatVersion !== 1 || (meta.kind !== 'lxc' && meta.kind !== 'docker')) {
        throw new BackupValidationError('Formato de metadados de backup de contêiner incompatível.', 400);
      }

      const kind = meta.kind;
      const sourceName = validateContainerNameForKind(
        meta.containerName,
        kind,
        'Nome do contêiner nos metadados do backup'
      );
      const targetName = payload?.targetName?.trim()
        ? validateContainerNameForKind(payload.targetName, kind, 'Nome de destino')
        : sourceName;

      const warnings: string[] = [];
      let overwritten = false;
      let started = false;
      let volumesRestored = false;

      if (kind === 'lxc') {
        const lxcList = await lxcService.listContainers();
        const existing = lxcList.containers.find((c) => c.name === targetName);
        if (existing && !overwriteExisting) {
          throw new BackupValidationError(
            `Já existe um contêiner LXC chamado "${targetName}". Informe outro nome de destino ou marque "Substituir contêiner existente".`,
            409
          );
        }

        if (lxcList.driver === 'lxc-legacy-cli') {
          const lxcBaseDir = resolveLxcBaseDir();
          const extractedCtDir = assertConfinedDirectPath(extractDir, sourceName, 'contêiner LXC extraído');
          if (!fs.existsSync(extractedCtDir)) {
            throw new BackupValidationError(
              `Diretório do contêiner LXC "${sourceName}" não foi encontrado dentro do arquivo de backup.`,
              400
            );
          }
          assertExtractedNonSymlink(extractDir, extractedCtDir, sourceName);

          const destDir = assertConfinedDirectPath(lxcBaseDir, targetName, 'diretório LXC de destino');
          const rollbackDir = path.join(workDir, 'rollback-ct');

          if (existing) {
            if (existing.state === 'RUNNING') {
              await lxcService.stopContainer(targetName);
            }
            if (fs.existsSync(destDir)) {
              fs.renameSync(destDir, rollbackDir);
              overwritten = true;
            }
          }

          try {
            // Move or sparse-copy across filesystems
            try {
              fs.renameSync(extractedCtDir, destDir);
            } catch {
              await execFileAsync('cp', ['-a', '--sparse=always', extractedCtDir, destDir], {
                timeout: 600_000,
              });
            }

            const destConfigPath = path.join(destDir, 'config');
            if (fs.existsSync(destConfigPath)) {
              const rawCfg = fs.readFileSync(destConfigPath, 'utf-8');
              const updatedCfg = rewriteLxcConfigForTarget(
                rawCfg,
                sourceName,
                targetName,
                lxcBaseDir,
                newIpv4Cidr,
                targetName !== sourceName
              );
              fs.writeFileSync(destConfigPath, updatedCfg, { encoding: 'utf-8', mode: 0o640 });
            }
          } catch (swapErr) {
            // Automatic rollback if restore failed
            if (fs.existsSync(destDir)) {
              fs.rmSync(destDir, { recursive: true, force: true });
            }
            if (overwritten && fs.existsSync(rollbackDir)) {
              fs.renameSync(rollbackDir, destDir);
            }
            throw new BackupValidationError(
              `Erro ao restaurar contêiner LXC; o estado anterior foi revertido (${swapErr instanceof Error ? swapErr.message : String(swapErr)}).`,
              500
            );
          }

          volumesRestored = true;
          if (startAfterRestore) {
            await lxcService.startContainer(targetName);
            started = true;
          }
        } else {
          // LXC sandbox restore
          const records = readLxcSandboxRecords();
          const nowIso = new Date().toISOString();
          const restoredRec: LxcContainer = {
            ...(meta.lxcRecord ?? {
              name: targetName,
              state: 'STOPPED',
              image: meta.image || 'debian:trixie',
              ipv4: null,
              bridge: 'br0',
              gateway: '192.168.1.1',
              dns: '192.168.1.1',
              architecture: 'amd64',
              cpuLimit: '1 vCPU',
              memoryLimit: '512 MB',
              swapLimit: '512 MB',
              diskQuota: '8 GB',
              filesystem: 'ext4',
              backingStore: 'loop',
              autostart: false,
              createdAt: nowIso,
              lastActionAt: nowIso,
            }),
            name: targetName,
            state: startAfterRestore ? 'RUNNING' : 'STOPPED',
            ipv4: newIpv4Cidr
              ? newIpv4Cidr.includes('/')
                ? newIpv4Cidr
                : `${newIpv4Cidr}/24`
              : targetName === sourceName
                ? meta.lxcRecord?.ipv4 ?? null
                : null,
            lastActionAt: nowIso,
          };

          const existingIdx = records.findIndex((c) => c.name === targetName);
          if (existingIdx !== -1) {
            records[existingIdx] = restoredRec;
            overwritten = true;
          } else {
            records.unshift(restoredRec);
          }
          writeLxcSandboxRecordsAtomic(records);

          const extractedFiles = assertConfinedDirectPath(extractDir, sourceName, 'arquivos LXC extraídos');
          if (fs.existsSync(extractedFiles)) {
            assertExtractedNonSymlink(extractDir, extractedFiles, sourceName);
            const sandboxContainersBase = path.resolve(process.cwd(), '.lxc-sandbox-files', 'containers');
            const dstFiles = assertConfinedDirectPath(sandboxContainersBase, targetName, 'sandbox de destino');
            fs.mkdirSync(path.dirname(dstFiles), { recursive: true, mode: 0o700 });
            fs.cpSync(extractedFiles, dstFiles, { recursive: true, dereference: false });
          }

          volumesRestored = true;
          started = startAfterRestore;
        }
      } else {
        // --- DOCKER RESTORE ---
        const dockerOv = await dockerService.getOverview();
        const existing = dockerOv.containers.find((c) => c.name === targetName);
        if (existing && !overwriteExisting) {
          throw new BackupValidationError(
            `Já existe um contêiner Docker chamado "${targetName}". Informe outro nome de destino ou marque "Substituir contêiner existente".`,
            409
          );
        }

        if (dockerOv.driver === 'docker-cli') {
          const imageTarPath = assertConfinedDirectPath(extractDir, 'image.tar', 'image.tar');
          const inspectPath = assertConfinedDirectPath(extractDir, 'inspect.json', 'inspect.json');
          if (!fs.existsSync(imageTarPath) || !fs.existsSync(inspectPath)) {
            throw new BackupValidationError(
              'Este backup Docker foi gerado em modo sandbox e não contém imagem OCI ("image.tar") para restauração no daemon Docker real.',
              400
            );
          }
          assertExtractedNonSymlink(extractDir, imageTarPath, 'image.tar');
          assertExtractedNonSymlink(extractDir, inspectPath, 'inspect.json');

          const loadRes = await execFileAsync('docker', ['load', '-i', imageTarPath], {
            timeout: 600_000,
          });
          const loadedMatch = loadRes.stdout.match(/Loaded image(?:\s+ID)?:\s*([^\s\r\n]+)/i);
          const loadedImageRef = loadedMatch?.[1]?.trim();
          if (!loadedImageRef) {
            throw new BackupValidationError(
              `Falha ao identificar imagem carregada pelo docker load: ${loadRes.stdout.trim()}`,
              500
            );
          }

          const inspectArr = JSON.parse(fs.readFileSync(inspectPath, 'utf-8')) as Array<Record<string, any>>;
          const spec = inspectArr[0];
          const baseDir = dockerOv.daemonConfig?.defaultDataBaseDir || '/srv/docker-data';
          const newDataPath = assertConfinedDirectPath(baseDir, targetName, 'volume de dados Docker');
          const volTarPath = assertConfinedDirectPath(extractDir, 'volumes.tar.gz', 'volumes.tar.gz');

          if (restoreVolumes && fs.existsSync(volTarPath)) {
            assertExtractedNonSymlink(extractDir, volTarPath, 'volumes.tar.gz');
            fs.mkdirSync(newDataPath, { recursive: true, mode: 0o755 });
            await verifyTarGzSafeAndExtract(volTarPath, newDataPath);
            volumesRestored = true;
          }

          if (existing) {
            await execFileAsync('docker', ['rm', '-f', targetName], { timeout: 30_000 });
            overwritten = true;
          }

          const createArgs = buildDockerCreateArgsFromInspect(spec, {
            targetName,
            imageRef: loadedImageRef,
            oldDataPath: meta.dockerRecord?.dataPath || null,
            newDataPath: volumesRestored ? newDataPath : null,
            newIpv4: newIpv4Cidr ? newIpv4Cidr.split('/')[0] : null,
            omitHostPorts: targetName !== sourceName ? omitHostPorts : false,
          });

          await execFileAsync('docker', createArgs, { timeout: 60_000 });

          const rawState = readDockerStateRaw();
          if (rawState && meta.dockerMeta) {
            rawState.containerMeta[targetName] = {
              ...meta.dockerMeta,
              dataPath: volumesRestored ? newDataPath : (meta.dockerMeta.dataPath as string),
              staticIpv4: newIpv4Cidr ? newIpv4Cidr.split('/')[0] : null,
            };
            writeDockerStateRawAtomic(rawState);
          }

          if (startAfterRestore) {
            await dockerService.powerAction(targetName, 'start');
            started = true;
          }
        } else {
          // Docker sandbox restore
          const state = await readOrInitDockerStateRaw();
          const nowIso = new Date().toISOString();
          const baseDir = state.defaultDataBaseDir || '/srv/docker-data';
          const newDataPath = path.join(baseDir, targetName);
          const baseRec = meta.dockerRecord;
          if (!baseRec) {
            throw new BackupValidationError('Registro do contêiner Docker ausente no backup.', 400);
          }

          const restoredDocker: DockerContainer = {
            ...baseRec,
            id: crypto.randomBytes(6).toString('hex'),
            name: targetName,
            state: startAfterRestore ? 'RUNNING' : 'STOPPED',
            statusText: startAfterRestore ? 'Up 1 second' : 'Created',
            ipv4: newIpv4Cidr
              ? newIpv4Cidr.split('/')[0]
              : targetName === sourceName
                ? baseRec.ipv4
                : null,
            dataPath: newDataPath,
            ports: targetName !== sourceName && omitHostPorts ? [] : baseRec.ports,
            createdAt: nowIso,
          };

          const existingIdx = state.sandboxContainers.findIndex((c) => c.name === targetName);
          if (existingIdx !== -1) {
            state.sandboxContainers[existingIdx] = restoredDocker;
            overwritten = true;
          } else {
            state.sandboxContainers.unshift(restoredDocker);
          }
          if (meta.dockerMeta) {
            state.containerMeta[targetName] = {
              ...meta.dockerMeta,
              dataPath: newDataPath,
            };
          }
          writeDockerStateRawAtomic(state);
          volumesRestored = restoreVolumes && meta.includesVolumes;
          started = startAfterRestore;
        }
      }

      if (uploadIdToConsume) {
        backupService.consumeRestoreUpload(uploadIdToConsume);
      }

      const durationMs = Date.now() - startedAt;
      backupService.recordExternalHistory({
        trigger: 'manual',
        action: 'restore',
        filename: sourceLabel,
        sizeBytes: fs.existsSync(sourcePath) ? fs.statSync(sourcePath).size : null,
        durationMs,
        destination: `Contêiner ${kind.toUpperCase()}: ${targetName}`,
        encrypted,
        status: 'success',
        message: `Contêiner ${kind.toUpperCase()} "${targetName}" restaurado a partir de "${sourceLabel}" por ${actor.username}.`,
      });

      systemLogService.record({
        level: 'info',
        category: kind === 'docker' ? 'docker' : 'lxc',
        source: 'containerBackupService.restore',
        message: `Contêiner ${kind.toUpperCase()} "${targetName}" restaurado por ${actor.username}.`,
      });

      return {
        kind,
        sourceName,
        targetName,
        overwritten,
        started,
        volumesRestored,
        durationMs,
        warnings,
      };
    } catch (err) {
      if (!(err instanceof BackupWrongPasswordError)) {
        backupService.recordExternalHistory({
          trigger: 'manual',
          action: 'restore',
          filename: sourceLabel || null,
          sizeBytes: null,
          durationMs: Date.now() - startedAt,
          destination: 'Restauração de contêiner',
          encrypted,
          status: 'error',
          message: err instanceof Error ? err.message : String(err),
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
};

// ---------------------------------------------------------------------------
// Helper: Build `docker create` args from `docker inspect` JSON safely
// ---------------------------------------------------------------------------

function buildDockerCreateArgsFromInspect(
  spec: Record<string, any>,
  opts: {
    targetName: string;
    imageRef: string;
    oldDataPath: string | null;
    newDataPath: string | null;
    newIpv4: string | null;
    omitHostPorts: boolean;
  }
): string[] {
  const args: string[] = ['create', '--name', opts.targetName];
  const cfg = spec?.Config ?? {};
  const hostCfg = spec?.HostConfig ?? {};
  const netSettings = spec?.NetworkSettings ?? {};

  if (cfg.Tty) args.push('-t');
  if (cfg.OpenStdin) args.push('-i');
  if (typeof cfg.WorkingDir === 'string' && cfg.WorkingDir.trim()) {
    args.push('-w', cfg.WorkingDir.trim());
  }
  if (typeof cfg.User === 'string' && cfg.User.trim()) {
    args.push('-u', cfg.User.trim());
  }

  // Restart policy
  const rpName = hostCfg?.RestartPolicy?.Name;
  if (typeof rpName === 'string' && rpName && rpName !== 'no') {
    const maxRetry = Number(hostCfg?.RestartPolicy?.MaximumRetryCount) || 0;
    args.push(
      '--restart',
      rpName === 'on-failure' && maxRetry > 0 ? `${rpName}:${maxRetry}` : rpName
    );
  }

  // Environment variables
  if (Array.isArray(cfg.Env)) {
    for (const envEntry of cfg.Env) {
      if (typeof envEntry === 'string' && envEntry.includes('=')) {
        args.push('-e', envEntry);
      }
    }
  }

  // Labels
  if (cfg.Labels && typeof cfg.Labels === 'object') {
    for (const [k, v] of Object.entries(cfg.Labels)) {
      if (typeof k === 'string' && typeof v === 'string') {
        args.push('--label', `${k}=${v}`);
      }
    }
  }

  // Resource limits
  if (Number(hostCfg.Memory) > 0) {
    args.push('--memory', String(hostCfg.Memory));
  }
  if (Number(hostCfg.NanoCpus) > 0) {
    args.push('--cpus', (Number(hostCfg.NanoCpus) / 1e9).toFixed(2));
  }

  // Network & optional static IP
  const netNames = Object.keys(netSettings?.Networks ?? {});
  const primaryNet =
    typeof hostCfg.NetworkMode === 'string' && hostCfg.NetworkMode && hostCfg.NetworkMode !== 'default'
      ? hostCfg.NetworkMode
      : netNames[0] || 'bridge';
  if (primaryNet && primaryNet !== 'bridge') {
    args.push('--network', primaryNet);
  }
  if (opts.newIpv4 && primaryNet !== 'bridge' && primaryNet !== 'host' && primaryNet !== 'none') {
    args.push('--ip', opts.newIpv4);
  }

  // Port bindings (omit when cloning on same host to prevent port conflicts)
  if (!opts.omitHostPorts && hostCfg.PortBindings && typeof hostCfg.PortBindings === 'object') {
    for (const [containerProto, bindings] of Object.entries(hostCfg.PortBindings)) {
      if (!Array.isArray(bindings)) continue;
      for (const b of bindings) {
        const hostIp = b?.HostIp ? `${b.HostIp}:` : '';
        const hostPort = b?.HostPort;
        if (hostPort) {
          args.push('-p', `${hostIp}${hostPort}:${containerProto}`);
        }
      }
    }
  }

  // Bind mounts (remap managed dataPath to cloned/restored container path)
  if (Array.isArray(hostCfg.Binds)) {
    for (const bind of hostCfg.Binds) {
      if (typeof bind !== 'string') continue;
      if (opts.oldDataPath && opts.newDataPath && bind.startsWith(`${opts.oldDataPath}:`)) {
        args.push('-v', `${opts.newDataPath}${bind.slice(opts.oldDataPath.length)}`);
      } else {
        args.push('-v', bind);
      }
    }
  }

  // Entrypoint & Command
  if (Array.isArray(cfg.Entrypoint) && cfg.Entrypoint.length > 0) {
    args.push('--entrypoint', String(cfg.Entrypoint[0]));
  }

  args.push(opts.imageRef);

  if (Array.isArray(cfg.Entrypoint) && cfg.Entrypoint.length > 1) {
    for (const extra of cfg.Entrypoint.slice(1)) {
      args.push(String(extra));
    }
  }
  if (Array.isArray(cfg.Cmd) && cfg.Cmd.length > 0) {
    for (const arg of cfg.Cmd) {
      args.push(String(arg));
    }
  }

  return args;
}
