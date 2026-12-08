import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  BackingStoreType,
  BatchImageUpdateItem,
  BatchImageUpdateResult,
  ContainerFilesystem,
  LxcCachedImage,
  LxcContainer,
  LxcDaemonConfig,
  LxcDriverMode,
  LxcImageUpdateResult,
  LxcLogLevel,
  LxcNetType,
  LxcOverviewResponse,
  LxcResourceUsage,
  PullLxcImagePayload,
  UpdateLxcDaemonConfigPayload,
} from '../types/lxc.ts';
import { LxcValidationError, lxcService } from './lxcService.ts';
import { systemLogService } from './systemLogService.ts';

const execFileAsync = promisify(execFile);

const LXC_CONF_PATH = '/etc/lxc/lxc.conf';
const LXC_DEFAULT_CONF_PATH = '/etc/lxc/default.conf';
const LXC_CACHE_DOWNLOAD_DIR = '/var/cache/lxc/download';

const DISTRO_TOKEN_REGEX = /^[a-z0-9][a-z0-9._-]{0,31}$/i;
const ARCH_REGEX = /^(amd64|i386|arm64|armhf|armel|ppc64el|s390x|riscv64)$/;
const BRIDGE_NAME_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,14}$/;
const APPARMOR_REGEX = /^[a-zA-Z0-9._/@:-]{1,64}$/;
const SIZE_LIMIT_REGEX = /^(\d{1,5})\s*(M|MB|G|GB)$/i;
const CPU_LIMIT_REGEX = /^(\d{1,2})(?:\s*vCPUs?)?$/i;

const ALLOWED_BACKING_STORES = new Set<BackingStoreType>([
  'loop',
  'dir',
  'btrfs',
  'zfs',
  'lvm',
]);
const ALLOWED_FILESYSTEMS = new Set<ContainerFilesystem>(['ext4', 'xfs', 'btrfs', 'dir']);
const ALLOWED_NET_TYPES = new Set<LxcNetType>(['veth', 'phys', 'macvlan', 'empty', 'none']);
const ALLOWED_LOG_LEVELS = new Set<LxcLogLevel>([
  'ERROR',
  'WARN',
  'INFO',
  'NOTICE',
  'DEBUG',
  'TRACE',
]);

const FORBIDDEN_HOST_PREFIXES = [
  '/etc',
  '/proc',
  '/sys',
  '/dev',
  '/boot',
  '/usr',
  '/bin',
  '/sbin',
  '/lib',
  '/lib64',
  '/run',
  '/root',
];

interface StoredLxcSystemState {
  schemaVersion: 1;
  daemon: {
    lxcPath: string;
    defaultBridge: string;
    defaultNetType: LxcNetType;
    defaultBackingStore: BackingStoreType;
    defaultFilesystem: ContainerFilesystem;
    defaultDiskQuota: string;
    defaultMemoryLimit: string;
    defaultCpuLimit: string;
    defaultAutostart: boolean;
    apparmorProfile: string;
    logLevel: LxcLogLevel;
  };
  cachedImages: Omit<LxcCachedImage, 'inUseCount'>[];
}

const DEFAULT_DAEMON_VALUES: StoredLxcSystemState['daemon'] = {
  lxcPath: '/var/lib/lxc',
  defaultBridge: 'br0',
  defaultNetType: 'veth',
  defaultBackingStore: 'loop',
  defaultFilesystem: 'ext4',
  defaultDiskQuota: '10 GB',
  defaultMemoryLimit: '512 MB',
  defaultCpuLimit: '1 vCPU',
  defaultAutostart: false,
  apparmorProfile: 'generated',
  logLevel: 'WARN',
};

const SEED_CACHED_IMAGES: Omit<LxcCachedImage, 'inUseCount'>[] = [
  {
    id: 'debian/trixie/amd64/default',
    distro: 'debian',
    release: 'trixie',
    arch: 'amd64',
    variant: 'default',
    sizeBytes: 132 * 1024 * 1024,
    cachePath: '/var/cache/lxc/download/debian/trixie/amd64/default',
    cachedAt: '2026-11-18T10:20:00.000Z',
  },
  {
    id: 'alpine/3.20/amd64/default',
    distro: 'alpine',
    release: '3.20',
    arch: 'amd64',
    variant: 'default',
    sizeBytes: 11 * 1024 * 1024,
    cachePath: '/var/cache/lxc/download/alpine/3.20/amd64/default',
    cachedAt: '2026-11-24T11:00:00.000Z',
  },
  {
    id: 'ubuntu/noble/amd64/default',
    distro: 'ubuntu',
    release: 'noble',
    arch: 'amd64',
    variant: 'default',
    sizeBytes: 168 * 1024 * 1024,
    cachePath: '/var/cache/lxc/download/ubuntu/noble/amd64/default',
    cachedAt: '2026-11-26T15:40:00.000Z',
  },
];

// Previous CPU nanoseconds per container to compute live delta CPU %
const prevCpuSamples = new Map<string, { cpuNs: number; sampledAtMs: number }>();

function resolveStateFilePath(): string {
  const custom = process.env.LXC_DAEMON_CONFIG_FILE?.trim();
  if (custom) {
    return path.resolve(custom);
  }
  if (fs.existsSync('/etc/gerenciador-lxc')) {
    return '/etc/gerenciador-lxc/lxc-daemon.json';
  }
  return path.resolve(process.cwd(), '.lxc-daemon.json');
}

function readStoredState(): StoredLxcSystemState {
  const filePath = resolveStateFilePath();
  if (fs.existsSync(filePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as Partial<StoredLxcSystemState>;
      const d = parsed.daemon;
      return {
        schemaVersion: 1,
        daemon: {
          lxcPath:
            typeof d?.lxcPath === 'string' && d.lxcPath.startsWith('/')
              ? d.lxcPath
              : DEFAULT_DAEMON_VALUES.lxcPath,
          defaultBridge:
            typeof d?.defaultBridge === 'string' && BRIDGE_NAME_REGEX.test(d.defaultBridge)
              ? d.defaultBridge
              : DEFAULT_DAEMON_VALUES.defaultBridge,
          defaultNetType:
            d?.defaultNetType && ALLOWED_NET_TYPES.has(d.defaultNetType)
              ? d.defaultNetType
              : DEFAULT_DAEMON_VALUES.defaultNetType,
          defaultBackingStore:
            d?.defaultBackingStore && ALLOWED_BACKING_STORES.has(d.defaultBackingStore)
              ? d.defaultBackingStore
              : DEFAULT_DAEMON_VALUES.defaultBackingStore,
          defaultFilesystem:
            d?.defaultFilesystem && ALLOWED_FILESYSTEMS.has(d.defaultFilesystem)
              ? d.defaultFilesystem
              : DEFAULT_DAEMON_VALUES.defaultFilesystem,
          defaultDiskQuota:
            typeof d?.defaultDiskQuota === 'string' && d.defaultDiskQuota.trim()
              ? d.defaultDiskQuota.trim()
              : DEFAULT_DAEMON_VALUES.defaultDiskQuota,
          defaultMemoryLimit:
            typeof d?.defaultMemoryLimit === 'string' && d.defaultMemoryLimit.trim()
              ? d.defaultMemoryLimit.trim()
              : DEFAULT_DAEMON_VALUES.defaultMemoryLimit,
          defaultCpuLimit:
            typeof d?.defaultCpuLimit === 'string' && d.defaultCpuLimit.trim()
              ? d.defaultCpuLimit.trim()
              : DEFAULT_DAEMON_VALUES.defaultCpuLimit,
          defaultAutostart: Boolean(d?.defaultAutostart),
          apparmorProfile:
            typeof d?.apparmorProfile === 'string' && APPARMOR_REGEX.test(d.apparmorProfile)
              ? d.apparmorProfile
              : DEFAULT_DAEMON_VALUES.apparmorProfile,
          logLevel:
            d?.logLevel && ALLOWED_LOG_LEVELS.has(d.logLevel)
              ? d.logLevel
              : DEFAULT_DAEMON_VALUES.logLevel,
        },
        cachedImages: Array.isArray(parsed.cachedImages)
          ? parsed.cachedImages
          : [...SEED_CACHED_IMAGES],
      };
    } catch {
      // Fall through to defaults
    }
  }

  return {
    schemaVersion: 1,
    daemon: { ...DEFAULT_DAEMON_VALUES },
    cachedImages: [...SEED_CACHED_IMAGES],
  };
}

function writeStoredState(state: StoredLxcSystemState): void {
  const filePath = resolveStateFilePath();
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const tmpPath = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, {
    encoding: 'utf-8',
    mode: 0o600,
  });
  fs.renameSync(tmpPath, filePath);
}

function validateHostStoragePath(rawPath: string, fieldLabel: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed.startsWith('/')) {
    throw new LxcValidationError(`${fieldLabel} deve ser um caminho absoluto começando com "/".`);
  }
  if (trimmed.includes('\0') || trimmed.includes('\n') || trimmed.includes('\r')) {
    throw new LxcValidationError(`${fieldLabel} contém caracteres inválidos.`);
  }
  if (trimmed.split('/').includes('..')) {
    throw new LxcValidationError(`${fieldLabel} não pode conter travessia de diretório ("..").`);
  }
  const normalized = path.posix.normalize(trimmed).replace(/\/+$/, '') || '/';
  if (normalized === '/') {
    throw new LxcValidationError(`${fieldLabel} não pode apontar para a raiz "/".`);
  }
  for (const forbidden of FORBIDDEN_HOST_PREFIXES) {
    if (normalized === forbidden || normalized.startsWith(`${forbidden}/`)) {
      throw new LxcValidationError(
        `${fieldLabel} não pode usar o diretório protegido do sistema "${forbidden}".`
      );
    }
  }
  return normalized;
}

function parseBytesString(raw: string): number | null {
  const match = raw.trim().match(SIZE_LIMIT_REGEX);
  if (!match) return null;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const unit = match[2].toUpperCase();
  if (unit.startsWith('G')) return amount * 1024 * 1024 * 1024;
  return amount * 1024 * 1024;
}

function formatNormalizedSize(raw: string, fieldLabel: string): string {
  const match = raw.trim().match(SIZE_LIMIT_REGEX);
  if (!match) {
    throw new LxcValidationError(`${fieldLabel} inválido. Use formato como "512 MB" ou "10 GB".`);
  }
  const amount = Number(match[1]);
  if (!Number.isInteger(amount) || amount < 1 || amount > 40960) {
    throw new LxcValidationError(`${fieldLabel} fora da faixa permitida.`);
  }
  const unit = match[2].toUpperCase().startsWith('G') ? 'GB' : 'MB';
  return `${amount} ${unit}`;
}

function formatNormalizedCpu(raw: string): string {
  const match = raw.trim().match(CPU_LIMIT_REGEX);
  if (!match) {
    throw new LxcValidationError('Limite padrão de CPU inválido. Use de 1 a 32 vCPUs.');
  }
  const count = Number(match[1]);
  if (!Number.isInteger(count) || count < 1 || count > 32) {
    throw new LxcValidationError('Limite padrão de CPU deve estar entre 1 e 32 vCPUs.');
  }
  return count === 1 ? '1 vCPU' : `${count} vCPUs`;
}

function getHostLxcArch(): string {
  switch (os.arch()) {
    case 'x64':
      return 'amd64';
    case 'arm64':
      return 'arm64';
    case 'arm':
      return 'armhf';
    case 'ia32':
      return 'i386';
    default:
      return 'amd64';
  }
}

function statFilesystemUsage(targetPath: string): {
  totalBytes: number | null;
  usedBytes: number | null;
  freeBytes: number | null;
} {
  let probe = targetPath;
  while (probe && probe !== '/' && !fs.existsSync(probe)) {
    probe = path.posix.dirname(probe);
  }
  try {
    const stats = fs.statfsSync(probe || '/');
    const blockSize = Number(stats.bsize);
    const total = Number(stats.blocks) * blockSize;
    const avail = Number(stats.bavail) * blockSize;
    const used = Math.max(0, total - Number(stats.bfree) * blockSize);
    return {
      totalBytes: Number.isFinite(total) ? total : null,
      usedBytes: Number.isFinite(used) ? used : null,
      freeBytes: Number.isFinite(avail) ? avail : null,
    };
  } catch {
    return { totalBytes: null, usedBytes: null, freeBytes: null };
  }
}

function parseKeyValueConf(content: string): Map<string, string> {
  const result = new Map<string, string>();
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    const val = line.slice(eqIdx + 1).trim();
    if (key) result.set(key, val);
  }
  return result;
}

function upsertConfKeys(existingContent: string, updates: Record<string, string>): string {
  const lines = existingContent ? existingContent.split(/\r?\n/) : [];
  const applied = new Set<string>();
  const outLines = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return line;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) return line;
    const key = trimmed.slice(0, eqIdx).trim();
    if (Object.prototype.hasOwnProperty.call(updates, key)) {
      applied.add(key);
      return `${key} = ${updates[key]}`;
    }
    return line;
  });

  for (const [key, val] of Object.entries(updates)) {
    if (!applied.has(key)) {
      outLines.push(`${key} = ${val}`);
    }
  }

  return `${outLines.join('\n').replace(/\n+$/, '')}\n`;
}

async function detectLxcVersion(): Promise<{ installed: boolean; version: string | null }> {
  try {
    const { stdout } = await execFileAsync('lxc-ls', ['--version'], { timeout: 3000 });
    const ver = stdout.trim();
    return { installed: true, version: ver || 'LXC' };
  } catch {
    return { installed: false, version: null };
  }
}

function hashSeed(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

function buildSandboxUsage(container: LxcContainer): LxcResourceUsage {
  const seed = hashSeed(container.name);
  const memLimitBytes = parseBytesString(container.memoryLimit);
  const diskQuotaBytes = parseBytesString(container.diskQuota);
  const isRunning = container.state === 'RUNNING';

  const cpuPercent = isRunning ? Number((0.8 + ((seed % 58) / 10)).toFixed(1)) : 0;
  const memRatio = 0.24 + ((seed % 42) / 100);
  const memoryUsedBytes = isRunning
    ? memLimitBytes
      ? Math.round(memLimitBytes * memRatio)
      : (96 + (seed % 180)) * 1024 * 1024
    : 0;
  const memoryPercent =
    isRunning && memLimitBytes && memLimitBytes > 0
      ? Math.min(100, Math.round((memoryUsedBytes / memLimitBytes) * 100))
      : isRunning
        ? null
        : 0;

  const diskRatio = 0.14 + ((seed % 34) / 100);
  const diskUsedBytes = diskQuotaBytes
    ? Math.round(diskQuotaBytes * diskRatio)
    : (480 + (seed % 1600)) * 1024 * 1024;

  return {
    cpuPercent,
    memoryUsedBytes,
    memoryLimitBytes: memLimitBytes,
    memoryPercent,
    diskUsedBytes,
    diskQuotaBytes,
  };
}

async function readRealContainerUsage(
  container: LxcContainer,
  lxcPath: string
): Promise<LxcResourceUsage> {
  const memLimitBytes = parseBytesString(container.memoryLimit);
  const diskQuotaBytes = parseBytesString(container.diskQuota);
  const isRunning = container.state === 'RUNNING';

  let cpuPercent = 0;
  let memoryUsedBytes = 0;
  let diskUsedBytes = 0;

  if (isRunning) {
    // 1) Read RAM and CPU from cgroups v2 first (fast, zero process spawn), fallback to lxc-info
    const cgDirs = [
      `/sys/fs/cgroup/lxc.payload.${container.name}`,
      `/sys/fs/cgroup/lxc/${container.name}`,
    ];
    let gotCgroupMem = false;
    let gotCgroupCpu = false;

    for (const cgDir of cgDirs) {
      if (!gotCgroupMem) {
        try {
          const memRaw = fs.readFileSync(path.join(cgDir, 'memory.current'), 'utf-8').trim();
          const parsed = Number(memRaw);
          if (Number.isFinite(parsed) && parsed >= 0) {
            memoryUsedBytes = parsed;
            gotCgroupMem = true;
          }
        } catch {
          // ignore
        }
      }
      if (!gotCgroupCpu) {
        try {
          const statRaw = fs.readFileSync(path.join(cgDir, 'cpu.stat'), 'utf-8');
          const match = statRaw.match(/^usage_usec\s+(\d+)/m);
          if (match) {
            const cpuNs = Number(match[1]) * 1000;
            const nowMs = Date.now();
            const prev = prevCpuSamples.get(container.name);
            prevCpuSamples.set(container.name, { cpuNs, sampledAtMs: nowMs });
            if (prev && nowMs > prev.sampledAtMs && cpuNs >= prev.cpuNs) {
              const deltaCpuMs = (cpuNs - prev.cpuNs) / 1e6;
              const deltaWallMs = nowMs - prev.sampledAtMs;
              cpuPercent = Number(Math.min(400, (deltaCpuMs / deltaWallMs) * 100).toFixed(1));
            }
            gotCgroupCpu = true;
          }
        } catch {
          // ignore
        }
      }
    }

    if (!gotCgroupMem) {
      try {
        const { stdout } = await execFileAsync('lxc-info', ['-P', lxcPath, '-n', container.name, '-H'], {
          timeout: 3000,
        });
        const memMatch = stdout.match(/^Memory use:\s+(\d+)/m);
        if (memMatch) {
          memoryUsedBytes = Number(memMatch[1]);
        }
      } catch {
        // ignore
      }
    }
  }

  // 2) Disk usage of container directory / loop image
  const ctDir = path.posix.join(lxcPath, container.name);
  try {
    const rootdevFile = path.posix.join(ctDir, 'rootdev');
    const rootImgLegacy = path.posix.join(ctDir, 'rootdev.img');
    const loopFile = fs.existsSync(rootdevFile)
      ? rootdevFile
      : fs.existsSync(rootImgLegacy)
        ? rootImgLegacy
        : null;
    if (loopFile) {
      const st = fs.statSync(loopFile);
      // Actual allocated blocks on disk (sparse-aware)
      diskUsedBytes = st.blocks ? st.blocks * 512 : st.size;
    } else if (fs.existsSync(ctDir)) {
      const { stdout } = await execFileAsync('du', ['-sb', ctDir], { timeout: 3500 });
      const firstToken = stdout.trim().split(/\s+/)[0];
      const parsed = Number(firstToken);
      if (Number.isFinite(parsed) && parsed >= 0) {
        diskUsedBytes = parsed;
      }
    }
  } catch {
    // ignore
  }

  const memoryPercent =
    isRunning && memLimitBytes && memLimitBytes > 0
      ? Math.min(100, Math.round((memoryUsedBytes / memLimitBytes) * 100))
      : isRunning
        ? null
        : 0;

  return {
    cpuPercent,
    memoryUsedBytes,
    memoryLimitBytes: memLimitBytes,
    memoryPercent,
    diskUsedBytes,
    diskQuotaBytes,
  };
}

function countImageReferences(
  containers: LxcContainer[],
  distro: string,
  release: string
): number {
  const keyColon = `${distro}:${release}`.toLowerCase();
  const keySlash = `${distro}/${release}`.toLowerCase();
  return containers.filter((c) => {
    const img = c.image.toLowerCase();
    return img === keyColon || img === keySlash || img.includes(keyColon);
  }).length;
}

async function scanRealCachedImages(containers: LxcContainer[]): Promise<LxcCachedImage[]> {
  if (!fs.existsSync(LXC_CACHE_DOWNLOAD_DIR)) {
    return [];
  }
  const results: LxcCachedImage[] = [];

  try {
    const distros = fs.readdirSync(LXC_CACHE_DOWNLOAD_DIR, { withFileTypes: true });
    for (const dEnt of distros) {
      if (!dEnt.isDirectory()) continue;
      const dPath = path.join(LXC_CACHE_DOWNLOAD_DIR, dEnt.name);
      for (const rEnt of fs.readdirSync(dPath, { withFileTypes: true })) {
        if (!rEnt.isDirectory()) continue;
        const rPath = path.join(dPath, rEnt.name);
        for (const aEnt of fs.readdirSync(rPath, { withFileTypes: true })) {
          if (!aEnt.isDirectory()) continue;
          const aPath = path.join(rPath, aEnt.name);
          for (const vEnt of fs.readdirSync(aPath, { withFileTypes: true })) {
            if (!vEnt.isDirectory()) continue;
            const vPath = path.join(aPath, vEnt.name);
            let sizeBytes = 0;
            try {
              const { stdout } = await execFileAsync('du', ['-sb', vPath], { timeout: 2500 });
              sizeBytes = Number(stdout.trim().split(/\s+/)[0]) || 0;
            } catch {
              // ignore
            }
            const stat = fs.statSync(vPath);
            results.push({
              id: `${dEnt.name}/${rEnt.name}/${aEnt.name}/${vEnt.name}`,
              distro: dEnt.name,
              release: rEnt.name,
              arch: aEnt.name,
              variant: vEnt.name,
              sizeBytes,
              cachePath: vPath,
              cachedAt: stat.mtime.toISOString(),
              inUseCount: countImageReferences(containers, dEnt.name, rEnt.name),
            });
          }
        }
      }
    }
  } catch {
    // ignore scan errors
  }

  return results;
}

function readDaemonConfigFromHost(driver: LxcDriverMode, versionInfo: { installed: boolean; version: string | null }): LxcDaemonConfig {
  const stored = readStoredState().daemon;
  let lxcPath = stored.lxcPath;
  let defaultBridge = stored.defaultBridge;
  let defaultNetType: LxcNetType = stored.defaultNetType;
  let apparmorProfile = stored.apparmorProfile;

  if (driver !== 'sandbox-store') {
    if (fs.existsSync(LXC_CONF_PATH)) {
      try {
        const parsed = parseKeyValueConf(fs.readFileSync(LXC_CONF_PATH, 'utf-8'));
        const hostPath = parsed.get('lxc.lxcpath');
        if (hostPath && hostPath.startsWith('/')) {
          lxcPath = hostPath;
        }
      } catch {
        // ignore
      }
    }
    if (fs.existsSync(LXC_DEFAULT_CONF_PATH)) {
      try {
        const parsed = parseKeyValueConf(fs.readFileSync(LXC_DEFAULT_CONF_PATH, 'utf-8'));
        const link = parsed.get('lxc.net.0.link');
        if (link && BRIDGE_NAME_REGEX.test(link)) {
          defaultBridge = link;
        }
        const netType = parsed.get('lxc.net.0.type') as LxcNetType | undefined;
        if (netType && ALLOWED_NET_TYPES.has(netType)) {
          defaultNetType = netType;
        }
        const aa = parsed.get('lxc.apparmor.profile');
        if (aa && APPARMOR_REGEX.test(aa)) {
          apparmorProfile = aa;
        }
      } catch {
        // ignore
      }
    }
  }

  const diskStats = statFilesystemUsage(lxcPath);

  return {
    lxcPath,
    defaultBridge,
    defaultNetType,
    defaultBackingStore: stored.defaultBackingStore,
    defaultFilesystem: stored.defaultFilesystem,
    defaultDiskQuota: stored.defaultDiskQuota,
    defaultMemoryLimit: stored.defaultMemoryLimit,
    defaultCpuLimit: stored.defaultCpuLimit,
    defaultAutostart: stored.defaultAutostart,
    apparmorProfile,
    logLevel: stored.logLevel,
    lxcConfPath: LXC_CONF_PATH,
    defaultConfPath: LXC_DEFAULT_CONF_PATH,
    lxcInstalled: driver !== 'sandbox-store' || versionInfo.installed,
    lxcVersion: versionInfo.version ?? (driver === 'sandbox-store' ? '6.0.4 (preview)' : null),
    lxcPathTotalBytes: diskStats.totalBytes,
    lxcPathUsedBytes: diskStats.usedBytes,
    lxcPathFreeBytes: diskStats.freeBytes,
  };
}

export const lxcSystemService = {
  async getOverview(allowedContainers: string[] | null): Promise<LxcOverviewResponse> {
    const [listResult, versionInfo] = await Promise.all([
      lxcService.listContainers(),
      detectLxcVersion(),
    ]);

    const daemonConfig = readDaemonConfigFromHost(listResult.driver, versionInfo);

    const visibleContainers =
      allowedContainers === null
        ? listResult.containers
        : listResult.containers.filter((c) => allowedContainers.includes(c.name));

    const enrichedContainers = await Promise.all(
      visibleContainers.map(async (container) => {
        const usage =
          listResult.driver === 'sandbox-store'
            ? buildSandboxUsage(container)
            : await readRealContainerUsage(container, daemonConfig.lxcPath);
        return {
          ...container,
          dataPath: path.posix.join(daemonConfig.lxcPath, container.name),
          usage,
        };
      })
    );

    let images: LxcCachedImage[] = [];
    if (allowedContainers === null) {
      if (listResult.driver === 'sandbox-store') {
        const stored = readStoredState();
        images = stored.cachedImages.map((img) => ({
          ...img,
          inUseCount: countImageReferences(listResult.containers, img.distro, img.release),
        }));
      } else {
        images = await scanRealCachedImages(listResult.containers);
      }
    }

    return {
      driver: listResult.driver,
      driverLabel: listResult.driverLabel,
      daemonConfig,
      containers: enrichedContainers,
      images,
    };
  },

  async pullCachedImage(payload: PullLxcImagePayload): Promise<LxcCachedImage> {
    const distro = (payload.distro ?? '').trim().toLowerCase();
    const release = (payload.release ?? '').trim().toLowerCase();
    const arch = (payload.arch ?? getHostLxcArch()).trim().toLowerCase();
    const variant = (payload.variant ?? 'default').trim().toLowerCase();

    if (!DISTRO_TOKEN_REGEX.test(distro)) {
      throw new LxcValidationError('Distro inválida. Ex.: debian, ubuntu, alpine, rockylinux.');
    }
    if (!DISTRO_TOKEN_REGEX.test(release)) {
      throw new LxcValidationError('Versão/release inválida. Ex.: trixie, bookworm, noble, 3.20.');
    }
    if (!ARCH_REGEX.test(arch)) {
      throw new LxcValidationError(`Arquitetura não suportada: "${arch}".`);
    }
    if (!DISTRO_TOKEN_REGEX.test(variant)) {
      throw new LxcValidationError('Variante inválida. Use "default" ou "cloud".');
    }

    const listResult = await lxcService.listContainers();
    const imageId = `${distro}/${release}/${arch}/${variant}`;
    const cachePath = path.posix.join(LXC_CACHE_DOWNLOAD_DIR, distro, release, arch, variant);

    if (listResult.driver === 'lxc-legacy-cli') {
      const downloadScript = '/usr/share/lxc/templates/lxc-download';
      if (!fs.existsSync(downloadScript)) {
        throw new LxcValidationError(
          'Template lxc-download não encontrado. Instale o pacote lxc-templates.',
          500
        );
      }
      // Pre-populate /var/cache/lxc/download via official lxc-download into a temp staging dir
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lxc-img-cache-'));
      const tmpRootfs = path.join(tmpRoot, 'rootfs');
      fs.mkdirSync(tmpRootfs, { recursive: true });
      // lxc-download expects <path>/config to exist (normally created by lxc-create) before running sed
      fs.writeFileSync(path.join(tmpRoot, 'config'), '', 'utf-8');
      const downloadArgs = [
        `--path=${tmpRoot}`,
        `--rootfs=${tmpRootfs}`,
        '--name=__cache_pull__',
        '--dist',
        distro,
        '--release',
        release,
        '--arch',
        arch,
        '--variant',
        variant,
      ];
      const pullStartedAt = Date.now();
      try {
        const { stdout, stderr } = await execFileAsync(downloadScript, downloadArgs, {
          timeout: 180000,
          env: {
            ...process.env,
            PATH: `/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:${process.env.PATH || ''}`,
          },
        });
        systemLogService.recordCommand({
          category: 'lxc',
          source: 'lxcSystemService.pullCachedImage',
          cmd: downloadScript,
          args: downloadArgs,
          ok: true,
          exitCode: 0,
          durationMs: Date.now() - pullStartedAt,
          stdout: stdout.trim(),
          stderr: stderr.trim(),
          successLevel: 'info',
        });
      } catch (error) {
        const e = error as { code?: number; stdout?: string; stderr?: string; message?: string };
        const msg = e.stderr?.trim() || e.message || 'Falha ao baixar imagem LXC.';
        systemLogService.recordCommand({
          category: 'lxc',
          source: 'lxcSystemService.pullCachedImage',
          cmd: downloadScript,
          args: downloadArgs,
          ok: false,
          exitCode: typeof e.code === 'number' ? e.code : null,
          durationMs: Date.now() - pullStartedAt,
          stdout: e.stdout?.trim(),
          stderr: msg,
        });
        throw new LxcValidationError(`Falha ao baixar template "${distro}:${release}": ${msg}`, 502);
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }

      let sizeBytes = 0;
      if (fs.existsSync(cachePath)) {
        try {
          const { stdout } = await execFileAsync('du', ['-sb', cachePath], { timeout: 3000 });
          sizeBytes = Number(stdout.trim().split(/\s+/)[0]) || 0;
        } catch {
          // ignore
        }
      }

      return {
        id: imageId,
        distro,
        release,
        arch,
        variant,
        sizeBytes,
        cachePath,
        cachedAt: new Date().toISOString(),
        inUseCount: countImageReferences(listResult.containers, distro, release),
      };
    }

    // Sandbox persistence
    const state = readStoredState();
    const existing = state.cachedImages.find((item) => item.id === imageId);
    if (existing) {
      return {
        ...existing,
        inUseCount: countImageReferences(listResult.containers, distro, release),
      };
    }

    const estimatedMb = distro === 'alpine' ? 12 : distro === 'debian' ? 134 : 165;
    const entry: Omit<LxcCachedImage, 'inUseCount'> = {
      id: imageId,
      distro,
      release,
      arch,
      variant,
      sizeBytes: estimatedMb * 1024 * 1024,
      cachePath,
      cachedAt: new Date().toISOString(),
    };
    state.cachedImages.unshift(entry);
    writeStoredState(state);

    return {
      ...entry,
      inUseCount: countImageReferences(listResult.containers, distro, release),
    };
  },

  async updateCachedImage(rawId: string): Promise<LxcImageUpdateResult> {
    const id = rawId.trim();
    const parts = id.split('/');
    if (parts.length !== 4) {
      throw new LxcValidationError('Identificador de imagem LXC inválido.');
    }
    const [distro, release, arch, variant] = parts;
    if (
      !DISTRO_TOKEN_REGEX.test(distro) ||
      !DISTRO_TOKEN_REGEX.test(release) ||
      !ARCH_REGEX.test(arch) ||
      !DISTRO_TOKEN_REGEX.test(variant)
    ) {
      throw new LxcValidationError('Identificador de imagem LXC contém caracteres não permitidos.');
    }

    const listResult = await lxcService.listContainers();
    const cachePath = path.posix.join(LXC_CACHE_DOWNLOAD_DIR, distro, release, arch, variant);

    if (listResult.driver === 'lxc-legacy-cli') {
      const downloadScript = '/usr/share/lxc/templates/lxc-download';
      if (!fs.existsSync(downloadScript)) {
        throw new LxcValidationError(
          'Template lxc-download não encontrado. Instale o pacote lxc-templates.',
          500
        );
      }

      const prevMtimeMs = fs.existsSync(cachePath) ? fs.statSync(cachePath).mtimeMs : 0;
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lxc-img-update-'));
      const tmpRootfs = path.join(tmpRoot, 'rootfs');
      fs.mkdirSync(tmpRootfs, { recursive: true });
      // lxc-download expects <path>/config to exist before running sed at the end of template setup
      fs.writeFileSync(path.join(tmpRoot, 'config'), '', 'utf-8');
      const updateArgs = [
        `--path=${tmpRoot}`,
        `--rootfs=${tmpRootfs}`,
        '--name=__cache_update__',
        '--dist',
        distro,
        '--release',
        release,
        '--arch',
        arch,
        '--variant',
        variant,
        '--flush-cache',
      ];
      const updateStartedAt = Date.now();
      try {
        const { stdout, stderr } = await execFileAsync(downloadScript, updateArgs, {
          timeout: 180000,
          env: {
            ...process.env,
            PATH: `/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:${process.env.PATH || ''}`,
          },
        });
        systemLogService.recordCommand({
          category: 'lxc',
          source: 'lxcSystemService.updateCachedImage',
          cmd: downloadScript,
          args: updateArgs,
          ok: true,
          exitCode: 0,
          durationMs: Date.now() - updateStartedAt,
          stdout: stdout.trim(),
          stderr: stderr.trim(),
          successLevel: 'info',
        });
      } catch (error) {
        const e = error as { code?: number; stdout?: string; stderr?: string; message?: string };
        const msg = e.stderr?.trim() || e.message || 'Falha ao atualizar imagem LXC.';
        systemLogService.recordCommand({
          category: 'lxc',
          source: 'lxcSystemService.updateCachedImage',
          cmd: downloadScript,
          args: updateArgs,
          ok: false,
          exitCode: typeof e.code === 'number' ? e.code : null,
          durationMs: Date.now() - updateStartedAt,
          stdout: e.stdout?.trim(),
          stderr: msg,
        });
        throw new LxcValidationError(
          `Falha ao atualizar template "${distro}:${release}": ${msg}`,
          502
        );
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }

      let sizeBytes = 0;
      let cachedAt = new Date().toISOString();
      if (fs.existsSync(cachePath)) {
        try {
          const { stdout } = await execFileAsync('du', ['-sb', cachePath], { timeout: 3000 });
          sizeBytes = Number(stdout.trim().split(/\s+/)[0]) || 0;
          cachedAt = fs.statSync(cachePath).mtime.toISOString();
        } catch {
          // ignore
        }
      }

      const updated = !prevMtimeMs || fs.existsSync(cachePath);
      return {
        image: {
          id,
          distro,
          release,
          arch,
          variant,
          sizeBytes,
          cachePath,
          cachedAt,
          inUseCount: countImageReferences(listResult.containers, distro, release),
        },
        updated,
        message: `Template ${distro}:${release} (${arch}) atualizado no cache local.`,
      };
    }

    const state = readStoredState();
    const idx = state.cachedImages.findIndex((item) => item.id === id);
    if (idx === -1) {
      throw new LxcValidationError(`Imagem em cache "${id}" não encontrada.`, 404);
    }

    const current = state.cachedImages[idx];
    const refreshed: Omit<LxcCachedImage, 'inUseCount'> = {
      ...current,
      cachedAt: new Date().toISOString(),
    };
    state.cachedImages[idx] = refreshed;
    writeStoredState(state);

    return {
      image: {
        ...refreshed,
        inUseCount: countImageReferences(listResult.containers, distro, release),
      },
      updated: true,
      message: `Template ${distro}:${release} (${arch}) atualizado no cache local.`,
    };
  },

  async updateAllCachedImages(): Promise<BatchImageUpdateResult> {
    const overview = await this.getOverview(null);
    const results: BatchImageUpdateItem[] = [];
    let updatedCount = 0;
    let upToDateCount = 0;
    let failedCount = 0;

    for (const img of overview.images) {
      const label = `${img.distro}:${img.release} (${img.arch})`;
      try {
        const res = await this.updateCachedImage(img.id);
        if (res.updated) {
          updatedCount += 1;
        } else {
          upToDateCount += 1;
        }
        results.push({
          id: img.id,
          label,
          engine: 'lxc',
          updated: res.updated,
          ok: true,
          message: res.message,
        });
      } catch (error) {
        failedCount += 1;
        results.push({
          id: img.id,
          label,
          engine: 'lxc',
          updated: false,
          ok: false,
          message: error instanceof Error ? error.message : 'Erro ao atualizar imagem LXC.',
        });
      }
    }

    return {
      engine: 'lxc',
      total: overview.images.length,
      updatedCount,
      upToDateCount,
      failedCount,
      results,
    };
  },

  async removeCachedImage(rawId: string): Promise<void> {
    const id = rawId.trim();
    const parts = id.split('/');
    if (parts.length !== 4) {
      throw new LxcValidationError('Identificador de imagem LXC inválido.');
    }
    const [distro, release, arch, variant] = parts;
    if (
      !DISTRO_TOKEN_REGEX.test(distro) ||
      !DISTRO_TOKEN_REGEX.test(release) ||
      !ARCH_REGEX.test(arch) ||
      !DISTRO_TOKEN_REGEX.test(variant)
    ) {
      throw new LxcValidationError('Identificador de imagem LXC contém caracteres não permitidos.');
    }

    const listResult = await lxcService.listContainers();
    const inUseCount = countImageReferences(listResult.containers, distro, release);
    if (inUseCount > 0) {
      throw new LxcValidationError(
        `A imagem "${distro}:${release}" está referenciada por ${inUseCount} contêiner(es) LXC. Remova os contêineres antes ou mantenha o cache.`,
        409
      );
    }

    if (listResult.driver !== 'sandbox-store') {
      const targetDir = path.resolve(LXC_CACHE_DOWNLOAD_DIR, distro, release, arch, variant);
      if (!targetDir.startsWith(`${LXC_CACHE_DOWNLOAD_DIR}${path.sep}`)) {
        throw new LxcValidationError('Caminho de cache inválido.');
      }
      if (!fs.existsSync(targetDir)) {
        throw new LxcValidationError(`Imagem em cache "${id}" não encontrada.`, 404);
      }
      fs.rmSync(targetDir, { recursive: true, force: true });
      return;
    }

    const state = readStoredState();
    const next = state.cachedImages.filter((item) => item.id !== id);
    if (next.length === state.cachedImages.length) {
      throw new LxcValidationError(`Imagem em cache "${id}" não encontrada.`, 404);
    }
    state.cachedImages = next;
    writeStoredState(state);
  },

  async updateDaemonConfig(
    payload: UpdateLxcDaemonConfigPayload
  ): Promise<{ daemonConfig: LxcDaemonConfig; warning: string | null }> {
    const lxcPath = validateHostStoragePath(payload.lxcPath ?? '', 'Diretório lxc.lxcpath');
    const defaultBridge = (payload.defaultBridge ?? '').trim();
    if (!BRIDGE_NAME_REGEX.test(defaultBridge)) {
      throw new LxcValidationError('Bridge padrão inválida. Ex.: br0 ou lxcbr0.');
    }
    if (!ALLOWED_NET_TYPES.has(payload.defaultNetType)) {
      throw new LxcValidationError('Tipo de rede padrão inválido.');
    }
    if (!ALLOWED_BACKING_STORES.has(payload.defaultBackingStore)) {
      throw new LxcValidationError('Backing store padrão inválido.');
    }
    if (!ALLOWED_FILESYSTEMS.has(payload.defaultFilesystem)) {
      throw new LxcValidationError('Sistema de arquivos padrão inválido.');
    }
    if (!ALLOWED_LOG_LEVELS.has(payload.logLevel)) {
      throw new LxcValidationError('Nível de log LXC inválido.');
    }
    const apparmorProfile = (payload.apparmorProfile ?? 'generated').trim();
    if (!APPARMOR_REGEX.test(apparmorProfile)) {
      throw new LxcValidationError('Perfil AppArmor inválido.');
    }

    const defaultDiskQuota = formatNormalizedSize(
      payload.defaultDiskQuota ?? '10 GB',
      'Cota de disco padrão'
    );
    const defaultMemoryLimit = formatNormalizedSize(
      payload.defaultMemoryLimit ?? '512 MB',
      'Memória RAM padrão'
    );
    const defaultCpuLimit = formatNormalizedCpu(payload.defaultCpuLimit ?? '1 vCPU');

    const state = readStoredState();
    state.daemon = {
      lxcPath,
      defaultBridge,
      defaultNetType: payload.defaultNetType,
      defaultBackingStore: payload.defaultBackingStore,
      defaultFilesystem: payload.defaultFilesystem,
      defaultDiskQuota,
      defaultMemoryLimit,
      defaultCpuLimit,
      defaultAutostart: Boolean(payload.defaultAutostart),
      apparmorProfile,
      logLevel: payload.logLevel,
    };
    writeStoredState(state);

    const listResult = await lxcService.listContainers();
    const versionInfo = await detectLxcVersion();
    let warning: string | null = null;

    if (listResult.driver !== 'sandbox-store') {
      try {
        if (!fs.existsSync(lxcPath)) {
          fs.mkdirSync(lxcPath, { recursive: true, mode: 0o755 });
        }
        const etcLxcDir = path.dirname(LXC_CONF_PATH);
        if (!fs.existsSync(etcLxcDir)) {
          fs.mkdirSync(etcLxcDir, { recursive: true, mode: 0o755 });
        }

        const existingLxcConf = fs.existsSync(LXC_CONF_PATH)
          ? fs.readFileSync(LXC_CONF_PATH, 'utf-8')
          : '# Configurado pelo Gerenciador de LXC\n';
        const nextLxcConf = upsertConfKeys(existingLxcConf, {
          'lxc.lxcpath': lxcPath,
        });
        fs.writeFileSync(LXC_CONF_PATH, nextLxcConf, { encoding: 'utf-8', mode: 0o644 });

        const existingDefaultConf = fs.existsSync(LXC_DEFAULT_CONF_PATH)
          ? fs.readFileSync(LXC_DEFAULT_CONF_PATH, 'utf-8')
          : '# Configurado pelo Gerenciador de LXC\n';
        const nextDefaultConf = upsertConfKeys(existingDefaultConf, {
          'lxc.net.0.type': payload.defaultNetType,
          'lxc.net.0.link': defaultBridge,
          'lxc.net.0.flags': 'up',
          'lxc.apparmor.profile': apparmorProfile,
        });
        fs.writeFileSync(LXC_DEFAULT_CONF_PATH, nextDefaultConf, {
          encoding: 'utf-8',
          mode: 0o644,
        });
      } catch (error) {
        warning =
          error instanceof Error
            ? `Padrões do painel salvos, mas não foi possível gravar em /etc/lxc/: ${error.message}`
            : 'Padrões do painel salvos, mas não foi possível gravar em /etc/lxc/.';
      }
    }

    return {
      daemonConfig: readDaemonConfigFromHost(listResult.driver, versionInfo),
      warning,
    };
  },
};
