import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { promisify } from 'node:util';
import type {
  FileEntry,
  FileListResponse,
  FileTargetKind,
  FileUploadResult,
  LxcDriverMode,
} from '../types/lxc.ts';
import { logService } from './logService.ts';
import { LxcValidationError, lxcService, validateContainerName } from './lxcService.ts';

const execFileAsync = promisify(execFile);

const MAX_UPLOAD_MB = Math.max(10, Math.min(2048, Number(process.env.LXC_MAX_UPLOAD_MB) || 512));
export const MAX_UPLOAD_BYTES = MAX_UPLOAD_MB * 1024 * 1024;

const SANDBOX_FILES_ROOT = path.resolve(process.cwd(), '.lxc-sandbox-files');
const LXC_BASE_DIR = '/var/lib/lxc';
const BLOCKED_SYSTEM_PREFIXES = ['/proc', '/sys', '/dev'];
const PROTECTED_HOST_PREFIXES = [
  '/etc/gerenciador-lxc',
  '/opt/gerenciador-lxc',
  '/var/backups/gerenciador-lxc',
  '/etc/shadow',
  '/etc/gshadow',
  '/etc/sudoers',
  '/etc/sudoers.d',
];
const PROTECTED_LOCAL_SECRET_FILES = new Set([
  '.lxc-auth.json',
  '.lxc-sessions.json',
  '.lxc-backup-master.key',
  '.lxc-backup-config.json',
  '.lxc-tls',
]);

export class FileTransferError extends Error {
  statusCode: number;

  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = 'FileTransferError';
    this.statusCode = statusCode;
  }
}

export function validateFilename(raw: unknown): string {
  const name = typeof raw === 'string' ? raw.trim() : '';
  if (!name || name.length > 255) {
    throw new FileTransferError('Nome de arquivo ou pasta inválido (1 a 255 caracteres).', 400);
  }
  if (
    name === '.' ||
    name === '..' ||
    name.includes('/') ||
    name.includes('\\') ||
    /[\0\r\n]/.test(name)
  ) {
    throw new FileTransferError(
      'Nome inválido. Não utilize barras (/ ou \\), ".." ou caracteres de controle.',
      400
    );
  }
  return name;
}

export function normalizeVirtualPath(raw: unknown, defaultPath = '/root'): string {
  const input = typeof raw === 'string' && raw.trim() ? raw.trim() : defaultPath;
  if (/[\0\r\n]/.test(input)) {
    throw new FileTransferError('Caminho contém caracteres inválidos.', 400);
  }
  const normalized = path.posix.resolve('/', input.replace(/\\/g, '/'));
  return normalized;
}

function assertNotKernelPseudoFs(virtualPath: string): void {
  for (const prefix of BLOCKED_SYSTEM_PREFIXES) {
    if (virtualPath === prefix || virtualPath.startsWith(`${prefix}/`)) {
      throw new FileTransferError(
        `Operação não permitida em diretório virtual do sistema (${prefix}).`,
        403
      );
    }
  }
}

function assertNotProtectedHostPath(diskPath: string): void {
  const checkCandidate = (candidate: string) => {
    const resolved = path.posix.resolve('/', candidate);
    for (const prefix of PROTECTED_HOST_PREFIXES) {
      if (resolved === prefix || resolved.startsWith(`${prefix}/`)) {
        throw new FileTransferError(
          `Acesso bloqueado por segurança ao caminho protegido do servidor (${prefix}).`,
          403
        );
      }
    }
    const cwd = path.resolve(process.cwd());
    if (resolved.startsWith(cwd + path.sep)) {
      const relFirst = resolved.slice(cwd.length + 1).split(path.sep)[0] ?? '';
      if (PROTECTED_LOCAL_SECRET_FILES.has(relFirst)) {
        throw new FileTransferError(
          'Acesso bloqueado por segurança aos arquivos internos de credenciais do painel.',
          403
        );
      }
    }
  };

  checkCandidate(diskPath);

  // Also resolve symlinks on existing target or nearest ancestor to prevent symlink bypasses
  let probe = diskPath;
  while (!fs.existsSync(probe) && probe !== path.dirname(probe)) {
    probe = path.dirname(probe);
  }
  if (fs.existsSync(probe)) {
    try {
      const realProbe = fs.realpathSync(probe);
      checkCandidate(realProbe);
    } catch {
      // ignore unresolvable probe
    }
  }
}

function resolveConfinedPath(baseDir: string, virtualPath: string): string {
  const absBase = path.resolve(baseDir);
  const rel = virtualPath.replace(/^\/+/, '');
  const resolved = path.resolve(absBase, rel);
  if (resolved !== absBase && !resolved.startsWith(absBase + path.sep)) {
    throw new FileTransferError('Caminho fora do diretório permitido.', 403);
  }
  return resolved;
}

function assertRealpathInside(baseDir: string, targetPath: string): void {
  const absBase = path.resolve(baseDir);
  if (!fs.existsSync(absBase)) {
    fs.mkdirSync(absBase, { recursive: true });
  }
  const realBase = fs.realpathSync(absBase);
  let probe = targetPath;
  while (!fs.existsSync(probe) && probe !== path.dirname(probe)) {
    probe = path.dirname(probe);
  }
  if (fs.existsSync(probe)) {
    const realProbe = fs.realpathSync(probe);
    if (realProbe !== realBase && !realProbe.startsWith(realBase + path.sep)) {
      throw new FileTransferError('Acesso bloqueado: link simbólico fora do escopo.', 403);
    }
  }
}

function ensureSandboxDir(target: FileTargetKind, containerName: string | null): string {
  const baseDir =
    target === 'host'
      ? path.join(SANDBOX_FILES_ROOT, 'host')
      : path.join(SANDBOX_FILES_ROOT, 'containers', validateContainerName(containerName || ''));

  const rootDir = path.join(baseDir, 'root');
  if (!fs.existsSync(rootDir)) {
    fs.mkdirSync(rootDir, { recursive: true });
    fs.mkdirSync(path.join(baseDir, 'tmp'), { recursive: true });
    fs.mkdirSync(path.join(baseDir, 'opt'), { recursive: true });

    const readmePath = path.join(rootDir, 'LEIAME.txt');
    if (!fs.existsSync(readmePath)) {
      const label =
        target === 'host'
          ? 'Servidor Host (modo preview)'
          : `Contêiner ${containerName} (modo preview)`;
      fs.writeFileSync(
        readmePath,
        `${label}\nEnvie arquivos arrastando para esta janela ou usando o botão Enviar Arquivos.\nEm produção no Debian 13, os arquivos são gravados diretamente no sistema de arquivos real.\n`,
        'utf-8'
      );
    }
  }
  return baseDir;
}

function formatModeBits(mode: number): string {
  const perms = (mode & 0o777).toString(8).padStart(3, '0');
  const map = ['---', '--x', '-w-', '-wx', 'r--', 'r-x', 'rw-', 'rwx'];
  return perms
    .split('')
    .map((digit) => map[Number(digit)] ?? '---')
    .join('');
}

function listLocalFilesystemDir(
  dirOnDisk: string,
  virtualDir: string,
  confinedBase?: string
): FileEntry[] {
  if (confinedBase) {
    assertRealpathInside(confinedBase, dirOnDisk);
  }
  if (!fs.existsSync(dirOnDisk)) {
    throw new FileTransferError(`Diretório "${virtualDir}" não encontrado.`, 404);
  }
  const dirStat = fs.statSync(dirOnDisk);
  if (!dirStat.isDirectory()) {
    throw new FileTransferError(`"${virtualDir}" não é um diretório.`, 400);
  }

  const dirents = fs.readdirSync(dirOnDisk, { withFileTypes: true });
  const entries: FileEntry[] = [];

  for (const dirent of dirents) {
    const fullDiskPath = path.join(dirOnDisk, dirent.name);
    let stat: fs.Stats | null = null;
    try {
      stat = fs.lstatSync(fullDiskPath);
    } catch {
      continue;
    }

    const entryType: FileEntry['type'] = dirent.isDirectory()
      ? 'directory'
      : dirent.isFile()
        ? 'file'
        : dirent.isSymbolicLink()
          ? 'symlink'
          : 'other';

    entries.push({
      name: dirent.name,
      path: path.posix.join(virtualDir, dirent.name),
      type: entryType,
      sizeBytes: entryType === 'directory' ? 0 : stat.size,
      modifiedAt: stat.mtime.toISOString(),
      permissions: formatModeBits(stat.mode),
    });
  }

  entries.sort((a, b) => {
    if (a.type === 'directory' && b.type !== 'directory') return -1;
    if (b.type === 'directory' && a.type !== 'directory') return 1;
    return a.name.localeCompare(b.name);
  });

  return entries;
}

async function execContainerShell(
  driver: LxcDriverMode,
  containerName: string,
  script: string,
  args: string[]
): Promise<{ stdout: string; stderr: string }> {
  const cmd = driver === 'lxc-legacy-cli' ? 'lxc-attach' : 'lxc';
  const cmdArgs =
    driver === 'lxc-legacy-cli'
      ? ['-n', containerName, '--', '/bin/sh', '-c', script, '_', ...args]
      : ['exec', containerName, '--', '/bin/sh', '-c', script, '_', ...args];

  return execFileAsync(cmd, cmdArgs, {
    timeout: 15000,
    maxBuffer: 4 * 1024 * 1024,
  });
}

async function listRunningContainerDir(
  driver: LxcDriverMode,
  containerName: string,
  virtualDir: string
): Promise<FileEntry[]> {
  // Portable POSIX listing using stat when GNU/BusyBox stat exists, with ls fallback
  const script = `
DIR="$1"
if [ ! -d "$DIR" ]; then
  echo "__ERR_NOT_FOUND__" >&2
  exit 44
fi
cd "$DIR" || exit 1
for item in .* *; do
  [ "$item" = "." ] || [ "$item" = ".." ] && continue
  [ -e "$item" ] || [ -L "$item" ] || continue
  if [ -L "$item" ]; then
    t="symlink"
  elif [ -d "$item" ]; then
    t="directory"
  elif [ -f "$item" ]; then
    t="file"
  else
    t="other"
  fi
  size=$(stat -c '%s' -- "$item" 2>/dev/null || wc -c < "$item" 2>/dev/null || echo 0)
  mtime=$(stat -c '%Y' -- "$item" 2>/dev/null || echo 0)
  perm=$(stat -c '%A' -- "$item" 2>/dev/null | cut -c2-10 || echo "---------")
  printf '%s\t%s\t%s\t%s\t%s\n' "$t" "$size" "$mtime" "$perm" "$item"
done
`;

  try {
    const { stdout } = await execContainerShell(driver, containerName, script, [virtualDir]);
    const entries: FileEntry[] = [];
    for (const line of stdout.split('\n')) {
      if (!line) continue;
      const parts = line.split('\t');
      if (parts.length < 5) continue;
      const [typeRaw, sizeRaw, mtimeRaw, perms, ...nameParts] = parts;
      const name = nameParts.join('\t');
      if (!name || name === '.' || name === '..') continue;
      const type: FileEntry['type'] =
        typeRaw === 'directory' || typeRaw === 'file' || typeRaw === 'symlink'
          ? typeRaw
          : 'other';
      const mtimeSec = Number(mtimeRaw);
      entries.push({
        name,
        path: path.posix.join(virtualDir, name),
        type,
        sizeBytes: type === 'directory' ? 0 : Number(sizeRaw) || 0,
        modifiedAt:
          Number.isFinite(mtimeSec) && mtimeSec > 0
            ? new Date(mtimeSec * 1000).toISOString()
            : new Date().toISOString(),
        permissions: perms || '---------',
      });
    }

    entries.sort((a, b) => {
      if (a.type === 'directory' && b.type !== 'directory') return -1;
      if (b.type === 'directory' && a.type !== 'directory') return 1;
      return a.name.localeCompare(b.name);
    });
    return entries;
  } catch (error) {
    const stderr =
      error && typeof error === 'object' && 'stderr' in error
        ? String((error as { stderr?: unknown }).stderr ?? '')
        : '';
    if (stderr.includes('__ERR_NOT_FOUND__')) {
      throw new FileTransferError(`Diretório "${virtualDir}" não existe no contêiner.`, 404);
    }
    throw new FileTransferError(
      `Falha ao listar arquivos do contêiner "${containerName}".`,
      500
    );
  }
}

function getStoppedLegacyRootfsDir(containerName: string): string | null {
  const safeName = validateContainerName(containerName);
  const rootfs = path.resolve(LXC_BASE_DIR, safeName, 'rootfs');
  if (!rootfs.startsWith(LXC_BASE_DIR + path.sep)) return null;
  if (fs.existsSync(path.join(rootfs, 'etc')) || fs.existsSync(path.join(rootfs, 'bin'))) {
    return rootfs;
  }
  return null;
}

function pipeStreamWithLimit(
  input: Readable,
  output: Writable,
  onEnd: () => Promise<void> | void,
  onAbort: () => void
): Promise<number> {
  return new Promise((resolve, reject) => {
    let totalBytes = 0;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      onAbort();
      reject(err);
    };

    output.on('error', (err) => {
      fail(err instanceof Error ? err : new Error('Erro ao gravar dados do arquivo.'));
    });

    input.on('data', (chunk: Buffer) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_UPLOAD_BYTES) {
        input.pause();
        fail(
          new FileTransferError(
            `Arquivo excede o limite máximo de ${MAX_UPLOAD_MB} MB.`,
            413
          )
        );
        return;
      }
      if (output.writable) {
        const ok = output.write(chunk);
        if (!ok) {
          input.pause();
          output.once('drain', () => {
            if (!settled) input.resume();
          });
        }
      }
    });

    input.on('end', () => {
      if (settled) return;
      Promise.resolve(onEnd())
        .then(() => {
          if (!settled) {
            settled = true;
            resolve(totalBytes);
          }
        })
        .catch((err) => {
          fail(err instanceof Error ? err : new Error('Erro ao finalizar gravação do arquivo.'));
        });
    });

    input.on('error', (err) => {
      fail(err instanceof Error ? err : new Error('Conexão de upload interrompida.'));
    });

    input.on('aborted', () => {
      fail(new FileTransferError('Upload cancelado pelo navegador.', 499));
    });
  });
}

async function resolveContext(target: FileTargetKind, rawContainerName?: string | null) {
  if (target === 'host') {
    const info = await lxcService.listContainers();
    return { driver: info.driver, container: null };
  }

  let safeName: string;
  try {
    safeName = validateContainerName(rawContainerName || '');
  } catch (err) {
    throw new FileTransferError(
      err instanceof Error ? err.message : 'Nome do contêiner inválido.',
      400
    );
  }

  try {
    return await lxcService.getTerminalContext(safeName);
  } catch (err) {
    if (err instanceof LxcValidationError) {
      throw new FileTransferError(err.message, err.statusCode);
    }
    throw new FileTransferError(`Contêiner "${safeName}" não encontrado.`, 404);
  }
}

export const fileService = {
  async listDirectory(
    target: FileTargetKind,
    rawContainerName: string | null,
    rawPath: string
  ): Promise<FileListResponse> {
    const virtualDir = normalizeVirtualPath(rawPath, '/root');
    assertNotKernelPseudoFs(virtualDir);

    const ctx = await resolveContext(target, rawContainerName);

    if (ctx.driver === 'sandbox-store') {
      const baseDir = ensureSandboxDir(target, ctx.container?.name ?? null);
      const diskDir = resolveConfinedPath(baseDir, virtualDir);
      const entries = listLocalFilesystemDir(diskDir, virtualDir, baseDir);
      return {
        target,
        containerName: ctx.container?.name ?? null,
        currentPath: virtualDir,
        driver: ctx.driver,
        maxUploadBytes: MAX_UPLOAD_BYTES,
        entries,
      };
    }

    if (target === 'host') {
      const hostDiskDir = path.resolve('/', virtualDir.replace(/^\/+/, ''));
      assertNotProtectedHostPath(hostDiskDir);
      const entries = listLocalFilesystemDir(hostDiskDir, virtualDir);
      return {
        target: 'host',
        containerName: null,
        currentPath: virtualDir,
        driver: ctx.driver,
        maxUploadBytes: MAX_UPLOAD_BYTES,
        entries,
      };
    }

    const container = ctx.container!;
    if (container.state === 'RUNNING') {
      const entries = await listRunningContainerDir(ctx.driver, container.name, virtualDir);
      return {
        target: 'container',
        containerName: container.name,
        currentPath: virtualDir,
        driver: ctx.driver,
        maxUploadBytes: MAX_UPLOAD_BYTES,
        entries,
      };
    }

    if (ctx.driver === 'lxc-legacy-cli') {
      const rootfs = getStoppedLegacyRootfsDir(container.name);
      if (rootfs) {
        const diskDir = resolveConfinedPath(rootfs, virtualDir);
        const entries = listLocalFilesystemDir(diskDir, virtualDir, rootfs);
        return {
          target: 'container',
          containerName: container.name,
          currentPath: virtualDir,
          driver: ctx.driver,
          maxUploadBytes: MAX_UPLOAD_BYTES,
          entries,
        };
      }
    }

    throw new FileTransferError(
      `O contêiner "${container.name}" está parado. Inicie-o para explorar ou enviar arquivos.`,
      409
    );
  },

  async uploadFileStream(
    target: FileTargetKind,
    rawContainerName: string | null,
    rawDirPath: string,
    rawFilename: string,
    inputStream: Readable
  ): Promise<FileUploadResult> {
    const virtualDir = normalizeVirtualPath(rawDirPath, '/root');
    const filename = validateFilename(rawFilename);
    const virtualFilePath = path.posix.join(virtualDir, filename);
    assertNotKernelPseudoFs(virtualDir);
    assertNotKernelPseudoFs(virtualFilePath);

    const ctx = await resolveContext(target, rawContainerName);

    const writeToLocalFile = async (targetFileOnDisk: string, confinedBase?: string) => {
      const dirOnDisk = path.dirname(targetFileOnDisk);
      if (confinedBase) {
        assertRealpathInside(confinedBase, dirOnDisk);
      }
      fs.mkdirSync(dirOnDisk, { recursive: true });
      if (confinedBase) {
        assertRealpathInside(confinedBase, targetFileOnDisk);
      }

      const tempFile = `${targetFileOnDisk}.uploading-${Date.now()}`;
      const ws = fs.createWriteStream(tempFile, { mode: 0o644 });

      const sizeBytes = await pipeStreamWithLimit(
        inputStream,
        ws,
        () =>
          new Promise<void>((resolve, reject) => {
            ws.once('error', reject);
            ws.once('finish', () => {
              try {
                fs.renameSync(tempFile, targetFileOnDisk);
                resolve();
              } catch (err) {
                reject(err);
              }
            });
            ws.end();
          }),
        () => {
          ws.destroy();
          if (fs.existsSync(tempFile)) {
            try {
              fs.unlinkSync(tempFile);
            } catch {
              // Ignore cleanup error
            }
          }
        }
      );

      return sizeBytes;
    };

    if (ctx.driver === 'sandbox-store') {
      const baseDir = ensureSandboxDir(target, ctx.container?.name ?? null);
      const targetDiskPath = resolveConfinedPath(baseDir, virtualFilePath);
      const sizeBytes = await writeToLocalFile(targetDiskPath, baseDir);
      if (ctx.container) {
        logService.recordLifecycleEvent(
          ctx.container.name,
          'system',
          `[arquivos] Enviado "${virtualFilePath}" (${sizeBytes} bytes).`,
          'lifecycle'
        );
      }
      return {
        uploaded: true,
        target,
        containerName: ctx.container?.name ?? null,
        path: virtualFilePath,
        filename,
        sizeBytes,
      };
    }

    if (target === 'host') {
      const hostTargetPath = path.resolve('/', virtualFilePath.replace(/^\/+/, ''));
      assertNotProtectedHostPath(hostTargetPath);
      const sizeBytes = await writeToLocalFile(hostTargetPath);
      return {
        uploaded: true,
        target: 'host',
        containerName: null,
        path: virtualFilePath,
        filename,
        sizeBytes,
      };
    }

    const container = ctx.container!;
    if (container.state === 'RUNNING') {
      const cmd = ctx.driver === 'lxc-legacy-cli' ? 'lxc-attach' : 'lxc';
      const cmdArgs =
        ctx.driver === 'lxc-legacy-cli'
          ? [
              '-n',
              container.name,
              '--',
              '/bin/sh',
              '-c',
              'mkdir -p -- "$1" && cat > "$2"',
              '_',
              virtualDir,
              virtualFilePath,
            ]
          : [
              'exec',
              container.name,
              '--',
              '/bin/sh',
              '-c',
              'mkdir -p -- "$1" && cat > "$2"',
              '_',
              virtualDir,
              virtualFilePath,
            ];

      const child = spawn(cmd, cmdArgs, {
        shell: false,
        stdio: ['pipe', 'ignore', 'pipe'],
      });

      let stderrText = '';
      child.stderr?.on('data', (d: Buffer) => {
        stderrText += d.toString('utf-8');
      });

      const exitPromise = new Promise<number | null>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', (code) => resolve(code));
      });

      const sizeBytes = await pipeStreamWithLimit(
        inputStream,
        child.stdin!,
        async () => {
          child.stdin?.end();
          const code = await exitPromise;
          if (code !== 0) {
            throw new FileTransferError(
              stderrText.trim() || `Falha ao gravar arquivo no contêiner "${container.name}".`,
              500
            );
          }
        },
        () => {
          if (!child.killed) child.kill('SIGTERM');
        }
      );

      logService.recordLifecycleEvent(
        container.name,
        'system',
        `[arquivos] Enviado "${virtualFilePath}" (${sizeBytes} bytes).`,
        'lifecycle'
      );

      return {
        uploaded: true,
        target: 'container',
        containerName: container.name,
        path: virtualFilePath,
        filename,
        sizeBytes,
      };
    }

    if (ctx.driver === 'lxc-legacy-cli') {
      const rootfs = getStoppedLegacyRootfsDir(container.name);
      if (rootfs) {
        const targetDiskPath = resolveConfinedPath(rootfs, virtualFilePath);
        const sizeBytes = await writeToLocalFile(targetDiskPath, rootfs);
        return {
          uploaded: true,
          target: 'container',
          containerName: container.name,
          path: virtualFilePath,
          filename,
          sizeBytes,
        };
      }
    }

    throw new FileTransferError(
      `O contêiner "${container.name}" está parado. Inicie-o para enviar arquivos.`,
      409
    );
  },

  async createDirectory(
    target: FileTargetKind,
    rawContainerName: string | null,
    rawParentPath: string,
    rawFolderName: string
  ): Promise<{ path: string }> {
    const parentDir = normalizeVirtualPath(rawParentPath, '/root');
    const folderName = validateFilename(rawFolderName);
    const fullPath = path.posix.join(parentDir, folderName);
    assertNotKernelPseudoFs(parentDir);
    assertNotKernelPseudoFs(fullPath);

    const ctx = await resolveContext(target, rawContainerName);

    if (ctx.driver === 'sandbox-store') {
      const baseDir = ensureSandboxDir(target, ctx.container?.name ?? null);
      const diskPath = resolveConfinedPath(baseDir, fullPath);
      assertRealpathInside(baseDir, diskPath);
      fs.mkdirSync(diskPath, { recursive: true });
      return { path: fullPath };
    }

    if (target === 'host') {
      const hostDiskPath = path.resolve('/', fullPath.replace(/^\/+/, ''));
      assertNotProtectedHostPath(hostDiskPath);
      fs.mkdirSync(hostDiskPath, { recursive: true });
      return { path: fullPath };
    }

    const container = ctx.container!;
    if (container.state === 'RUNNING') {
      await execContainerShell(ctx.driver, container.name, 'mkdir -p -- "$1"', [fullPath]);
      return { path: fullPath };
    }

    if (ctx.driver === 'lxc-legacy-cli') {
      const rootfs = getStoppedLegacyRootfsDir(container.name);
      if (rootfs) {
        const diskPath = resolveConfinedPath(rootfs, fullPath);
        assertRealpathInside(rootfs, diskPath);
        fs.mkdirSync(diskPath, { recursive: true });
        return { path: fullPath };
      }
    }

    throw new FileTransferError(
      `O contêiner "${container.name}" está parado. Inicie-o para criar pastas.`,
      409
    );
  },

  async deletePath(
    target: FileTargetKind,
    rawContainerName: string | null,
    rawTargetPath: string
  ): Promise<void> {
    const virtualPath = normalizeVirtualPath(rawTargetPath, '/root');
    assertNotKernelPseudoFs(virtualPath);
    if (
      virtualPath === '/' ||
      virtualPath === '/root' ||
      virtualPath === '/etc' ||
      virtualPath === '/bin' ||
      virtualPath === '/usr' ||
      virtualPath === '/var' ||
      virtualPath === '/lib'
    ) {
      throw new FileTransferError(
        `Remoção bloqueada para diretório crítico do sistema ("${virtualPath}").`,
        403
      );
    }

    const ctx = await resolveContext(target, rawContainerName);

    if (ctx.driver === 'sandbox-store') {
      const baseDir = ensureSandboxDir(target, ctx.container?.name ?? null);
      const diskPath = resolveConfinedPath(baseDir, virtualPath);
      assertRealpathInside(baseDir, diskPath);
      if (!fs.existsSync(diskPath)) {
        throw new FileTransferError('Arquivo ou pasta não encontrado.', 404);
      }
      fs.rmSync(diskPath, { recursive: true, force: true });
      return;
    }

    if (target === 'host') {
      const hostDiskPath = path.resolve('/', virtualPath.replace(/^\/+/, ''));
      assertNotProtectedHostPath(hostDiskPath);
      if (!fs.existsSync(hostDiskPath)) {
        throw new FileTransferError('Arquivo ou pasta não encontrado.', 404);
      }
      fs.rmSync(hostDiskPath, { recursive: true, force: true });
      return;
    }

    const container = ctx.container!;
    if (container.state === 'RUNNING') {
      await execContainerShell(ctx.driver, container.name, 'rm -rf -- "$1"', [virtualPath]);
      return;
    }

    if (ctx.driver === 'lxc-legacy-cli') {
      const rootfs = getStoppedLegacyRootfsDir(container.name);
      if (rootfs) {
        const diskPath = resolveConfinedPath(rootfs, virtualPath);
        assertRealpathInside(rootfs, diskPath);
        fs.rmSync(diskPath, { recursive: true, force: true });
        return;
      }
    }

    throw new FileTransferError(
      `O contêiner "${container.name}" está parado. Inicie-o para remover arquivos.`,
      409
    );
  },

  async openDownloadStream(
    target: FileTargetKind,
    rawContainerName: string | null,
    rawFilePath: string
  ): Promise<{ filename: string; stream: Readable; sizeBytes?: number; cleanup?: () => void }> {
    const virtualPath = normalizeVirtualPath(rawFilePath, '/root');
    assertNotKernelPseudoFs(virtualPath);
    const filename = validateFilename(path.posix.basename(virtualPath));

    const ctx = await resolveContext(target, rawContainerName);

    const openLocal = (diskPath: string, confinedBase?: string) => {
      if (confinedBase) {
        assertRealpathInside(confinedBase, diskPath);
      }
      if (!fs.existsSync(diskPath)) {
        throw new FileTransferError('Arquivo não encontrado.', 404);
      }
      const stat = fs.statSync(diskPath);
      if (!stat.isFile()) {
        throw new FileTransferError('Somente arquivos podem ser baixados.', 400);
      }
      const stream = fs.createReadStream(diskPath);
      return {
        filename,
        stream,
        sizeBytes: stat.size,
        cleanup: () => {
          if (!stream.destroyed) stream.destroy();
        },
      };
    };

    if (ctx.driver === 'sandbox-store') {
      const baseDir = ensureSandboxDir(target, ctx.container?.name ?? null);
      const diskPath = resolveConfinedPath(baseDir, virtualPath);
      return openLocal(diskPath, baseDir);
    }

    if (target === 'host') {
      const hostDiskPath = path.resolve('/', virtualPath.replace(/^\/+/, ''));
      assertNotProtectedHostPath(hostDiskPath);
      return openLocal(hostDiskPath);
    }

    const container = ctx.container!;
    if (container.state === 'RUNNING') {
      const check = await execContainerShell(
        ctx.driver,
        container.name,
        '[ -f "$1" ] && stat -c "%s" -- "$1" 2>/dev/null || echo "__NO_FILE__"',
        [virtualPath]
      );
      if (check.stdout.trim() === '__NO_FILE__') {
        throw new FileTransferError('Arquivo não encontrado no contêiner.', 404);
      }
      const sizeNum = Number(check.stdout.trim());

      const cmd = ctx.driver === 'lxc-legacy-cli' ? 'lxc-attach' : 'lxc';
      const cmdArgs =
        ctx.driver === 'lxc-legacy-cli'
          ? ['-n', container.name, '--', 'cat', '--', virtualPath]
          : ['exec', container.name, '--', 'cat', '--', virtualPath];

      const child = spawn(cmd, cmdArgs, {
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      child.stderr?.resume();
      child.once('error', (err) => {
        if (!child.stdout.destroyed) {
          child.stdout.destroy(err);
        }
      });

      return {
        filename,
        stream: child.stdout,
        sizeBytes: Number.isFinite(sizeNum) ? sizeNum : undefined,
        cleanup: () => {
          if (!child.stdout.destroyed) {
            child.stdout.destroy();
          }
          if (!child.killed && child.exitCode === null) {
            child.kill('SIGTERM');
          }
        },
      };
    }

    if (ctx.driver === 'lxc-legacy-cli') {
      const rootfs = getStoppedLegacyRootfsDir(container.name);
      if (rootfs) {
        const diskPath = resolveConfinedPath(rootfs, virtualPath);
        return openLocal(diskPath, rootfs);
      }
    }

    throw new FileTransferError(
      `O contêiner "${container.name}" está parado. Inicie-o para baixar arquivos.`,
      409
    );
  },
};
