import crypto from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  BackingStoreType,
  ContainerFilesystem,
  ContainerState,
  ContainersListResponse,
  CreateContainerPayload,
  LxcContainer,
  LxcContainerConfig,
  LxcCustomParam,
  LxcDistroOption,
  LxcDriverMode,
  LxcEnvVar,
  LxcLogLevel,
  LxcMountEntry,
  LxcNetType,
  NetworkDefaultsResponse,
  UpdateContainerConfigPayload,
} from '../types/lxc.ts';
import { IpPoolValidationError, ipPoolService } from './ipPoolService.ts';
import { logService } from './logService.ts';
import { systemLogService } from './systemLogService.ts';

const execFileAsync = promisify(execFile);

const SYSTEM_SBIN_PATHS = [
  '/usr/local/sbin',
  '/usr/local/bin',
  '/usr/sbin',
  '/usr/bin',
  '/sbin',
  '/bin',
];

function getSystemExecEnv(): NodeJS.ProcessEnv {
  const existing = (process.env.PATH || '').split(':').filter(Boolean);
  const merged: string[] = [];
  for (const dir of [...SYSTEM_SBIN_PATHS, ...existing]) {
    if (!merged.includes(dir)) merged.push(dir);
  }
  return {
    ...process.env,
    PATH: merged.join(':'),
    LC_ALL: process.env.LC_ALL || 'C.UTF-8',
  };
}

const CONTAINER_NAME_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/;
const BRIDGE_NAME_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,14}$/;
const IPV4_CIDR_REGEX =
  /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\/(?:[1-9]|[12]\d|3[0-2])$/;
const IPV4_REGEX =
  /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const MAC_ADDRESS_REGEX = /^([0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}$/;
const ARCH_REGEX = /^(amd64|i386|arm64|armhf|armel|ppc64el|s390x|riscv64)$/;
const ARCH_ALIAS_MAP: Record<string, string> = {
  amd64: 'amd64',
  x86_64: 'amd64',
  'x86-64': 'amd64',
  linux64: 'amd64',
  x64: 'amd64',
  i386: 'i386',
  i686: 'i386',
  x86: 'i386',
  ia32: 'i386',
  linux32: 'i386',
  arm64: 'arm64',
  aarch64: 'arm64',
  armv8: 'arm64',
  armhf: 'armhf',
  armv7l: 'armhf',
  arm: 'armhf',
  armel: 'armel',
  armv5tel: 'armel',
  ppc64el: 'ppc64el',
  ppc64le: 'ppc64el',
  s390x: 's390x',
  riscv64: 'riscv64',
};

function normalizeLxcArchitecture(raw: string | undefined | null, fallback = 'amd64'): string {
  const withoutComment = (raw ?? '').split('#')[0] ?? '';
  const cleaned = withoutComment.trim().toLowerCase();
  if (!cleaned) return fallback;
  return ARCH_ALIAS_MAP[cleaned] ?? cleaned;
}

function ensureContainerLogDirectory(logFilePath?: string | null): void {
  if (!isRunningAsRoot()) return;
  try {
    fs.mkdirSync(LXC_LOG_BASE_DIR, { recursive: true, mode: 0o755 });
  } catch {
    // ignore mkdir failure
  }
  const trimmed = (logFilePath ?? '').trim();
  if (!trimmed) return;
  const resolved = path.resolve(trimmed);
  if (resolved.startsWith(`${LXC_LOG_BASE_DIR}${path.sep}`)) {
    try {
      fs.mkdirSync(path.dirname(resolved), { recursive: true, mode: 0o755 });
    } catch {
      // ignore mkdir failure
    }
  }
}
const CPUSET_REGEX = /^[0-9]+(?:[-,][0-9]+)*$/;
const ENV_KEY_REGEX = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const CUSTOM_LXC_KEY_REGEX = /^lxc\.[a-z0-9_.-]{1,64}$/;

const ALLOWED_FILESYSTEMS = new Set<ContainerFilesystem>(['ext4', 'xfs', 'btrfs', 'dir']);
const ALLOWED_BACKING_STORES = new Set<BackingStoreType>([
  'loop',
  'lvm',
  'dir',
  'btrfs',
  'zfs',
]);
const ALLOWED_LOG_LEVELS = new Set<LxcLogLevel>([
  'ERROR',
  'WARN',
  'INFO',
  'NOTICE',
  'DEBUG',
  'TRACE',
]);
const ALLOWED_NET_TYPES = new Set<LxcNetType>(['veth', 'phys', 'macvlan', 'empty', 'none']);
const LXC_BASE_DIR = '/var/lib/lxc';
const LXC_LOG_BASE_DIR = '/var/log/lxc';
const STATE_FILE_PATH = path.resolve(process.cwd(), '.lxc-local-state.json');

const CURATED_DISTROS: LxcDistroOption[] = [
  {
    id: 'debian|trixie|default',
    distro: 'debian',
    release: 'trixie',
    arch: 'amd64',
    variant: 'default',
    label: 'Debian 13 (trixie) · default',
  },
  {
    id: 'debian|bookworm|default',
    distro: 'debian',
    release: 'bookworm',
    arch: 'amd64',
    variant: 'default',
    label: 'Debian 12 (bookworm) · default',
  },
  {
    id: 'ubuntu|noble|default',
    distro: 'ubuntu',
    release: 'noble',
    arch: 'amd64',
    variant: 'default',
    label: 'Ubuntu 24.04 LTS (noble) · default',
  },
  {
    id: 'alpine|3.20|default',
    distro: 'alpine',
    release: '3.20',
    arch: 'amd64',
    variant: 'default',
    label: 'Alpine Linux 3.20 · default',
  },
  {
    id: 'rockylinux|9|default',
    distro: 'rockylinux',
    release: '9',
    arch: 'amd64',
    variant: 'default',
    label: 'Rocky Linux 9 · default',
  },
];

const SEED_CONTAINERS: LxcContainer[] = [
  {
    name: 'web-nginx-prod',
    state: 'RUNNING',
    image: 'debian:trixie',
    ipv4: '192.168.1.101/24',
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
    autostart: true,
    createdAt: '2026-11-20T09:15:00.000Z',
    lastActionAt: '2026-11-29T08:00:00.000Z',
  },
  {
    name: 'db-postgres-16',
    state: 'RUNNING',
    image: 'debian:trixie',
    ipv4: '192.168.1.102/24',
    bridge: 'br0',
    gateway: '192.168.1.1',
    dns: '192.168.1.1',
    architecture: 'amd64',
    cpuLimit: '2 vCPU',
    memoryLimit: '1024 MB',
    swapLimit: '512 MB',
    diskQuota: '20 GB',
    filesystem: 'xfs',
    backingStore: 'loop',
    autostart: true,
    createdAt: '2026-11-18T14:30:00.000Z',
    lastActionAt: '2026-11-28T22:10:00.000Z',
  },
  {
    name: 'worker-redis-queue',
    state: 'STOPPED',
    image: 'alpine:3.20',
    ipv4: '192.168.1.103/24',
    bridge: 'br0',
    gateway: '192.168.1.1',
    dns: '192.168.1.1',
    architecture: 'amd64',
    cpuLimit: '1 vCPU',
    memoryLimit: '256 MB',
    swapLimit: '256 MB',
    diskQuota: '4 GB',
    filesystem: 'btrfs',
    backingStore: 'btrfs',
    autostart: false,
    createdAt: '2026-11-24T11:05:00.000Z',
    lastActionAt: '2026-11-27T17:45:00.000Z',
  },
  {
    name: 'staging-node-api',
    state: 'STOPPED',
    image: 'debian:trixie',
    ipv4: null,
    bridge: 'lxcbr0',
    gateway: null,
    dns: null,
    architecture: 'amd64',
    cpuLimit: '1 vCPU',
    memoryLimit: '512 MB',
    swapLimit: '0 MB',
    diskQuota: 'Compartilhada',
    filesystem: 'dir',
    backingStore: 'dir',
    autostart: false,
    createdAt: '2026-11-25T16:40:00.000Z',
    lastActionAt: '2026-11-29T09:30:00.000Z',
  },
];

export class LxcValidationError extends Error {
  statusCode: number;

  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = 'LxcValidationError';
    this.statusCode = statusCode;
  }
}

export function validateContainerName(name: string): string {
  const trimmed = name.trim();
  if (!CONTAINER_NAME_REGEX.test(trimmed)) {
    throw new LxcValidationError(
      'Nome inválido. Use apenas letras, números, hífen ou sublinhado (1 a 63 caracteres, iniciando com letra ou número).'
    );
  }
  return trimmed;
}

function getConfiguredLxcBaseDir(): string {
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
          return val.replace(/\/+$/, '') || LXC_BASE_DIR;
        }
      }
    }
  } catch {
    // fallback to default /var/lib/lxc
  }
  return LXC_BASE_DIR;
}

function isRunningAsRoot(): boolean {
  return typeof process.getuid === 'function' && process.getuid() === 0;
}

interface LxcCmdExecResult {
  stdout: string;
  stderr: string;
  durationMs: number;
}

async function runLxcCommand(
  source: string,
  cmd: string,
  args: string[],
  timeoutMs = 15000,
  successLevel: 'debug' | 'info' = 'info'
): Promise<LxcCmdExecResult> {
  const startedAt = Date.now();
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
      env: getSystemExecEnv(),
    });
    const durationMs = Date.now() - startedAt;
    systemLogService.recordCommand({
      category: 'lxc',
      source,
      cmd,
      args,
      ok: true,
      exitCode: 0,
      durationMs,
      stdout: stdout.trim(),
      stderr: stderr.trim(),
      successLevel,
    });
    return { stdout, stderr, durationMs };
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    const e = err as { code?: number | string; stdout?: string; stderr?: string; message?: string };
    const exitCode = typeof e.code === 'number' ? e.code : null;
    const stdout = typeof e.stdout === 'string' ? e.stdout.trim() : '';
    const stderr =
      typeof e.stderr === 'string' && e.stderr.trim()
        ? e.stderr.trim()
        : e.message || String(err);
    systemLogService.recordCommand({
      category: 'lxc',
      source,
      cmd,
      args,
      ok: false,
      exitCode,
      durationMs,
      stdout,
      stderr,
    });
    throw err;
  }
}

function resolveContainerDir(name: string): string {
  const validName = validateContainerName(name);
  const baseDir = getConfiguredLxcBaseDir();
  const resolved = path.resolve(baseDir, validName);
  if (!resolved.startsWith(`${baseDir}${path.sep}`)) {
    throw new LxcValidationError('Caminho de contêiner inválido.');
  }
  return resolved;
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

function parseCpuCount(rawCpu?: string): number {
  const match = (rawCpu ?? '1 vCPU').trim().match(/^(\d{1,2})/);
  const count = match ? Number(match[1]) : 1;
  if (!Number.isInteger(count) || count < 1 || count > 32) {
    throw new LxcValidationError('Quantidade de vCPUs deve estar entre 1 e 32.');
  }
  return count;
}

function parseMemoryMbToBytes(rawValue: string | undefined, defaultLabel: string, allowZero: boolean): {
  label: string;
  bytes: number;
} {
  const normalized = (rawValue ?? defaultLabel).trim().toUpperCase();
  if (normalized === '0' || normalized === '0 MB' || normalized === '0 M') {
    if (!allowZero) {
      throw new LxcValidationError('A memória RAM deve ser maior que 0.');
    }
    return { label: '0 MB', bytes: 0 };
  }

  const match = normalized.match(/^(\d{1,5})\s*(M|MB|G|GB)$/);
  if (!match) {
    throw new LxcValidationError(
      `Valor de memória inválido ("${rawValue}"). Use valores como 256 MB, 512 MB, 1024 MB ou 2048 MB.`
    );
  }

  const num = Number(match[1]);
  const unit = match[2];
  const mb = unit.startsWith('G') ? num * 1024 : num;
  if (!Number.isInteger(mb) || mb < 64 || mb > 65536) {
    throw new LxcValidationError('Memória fora do intervalo permitido (64 MB a 64 GB).');
  }

  return {
    label: `${mb} MB`,
    bytes: mb * 1024 * 1024,
  };
}

function parseDiskQuota(rawQuota?: string): { gigabytes: number; display: string; cliSize: string } {
  const normalized = (rawQuota ?? '8 GB').trim().toUpperCase();
  const match = normalized.match(/^(\d{1,4})\s*(G|GB)$/);
  if (!match) {
    throw new LxcValidationError(
      'Cota de disco inválida. Informe um valor inteiro em GB (ex.: 8 GB, 16 GB).'
    );
  }
  const gigabytes = Number(match[1]);
  if (!Number.isInteger(gigabytes) || gigabytes < 1 || gigabytes > 500) {
    throw new LxcValidationError('A cota de disco deve ficar entre 1 GB e 500 GB.');
  }
  return {
    gigabytes,
    display: `${gigabytes} GB`,
    cliSize: `${gigabytes}G`,
  };
}

function extractDiskGb(diskQuota: string): number | null {
  const match = diskQuota.trim().toUpperCase().match(/^(\d{1,4})\s*(G|GB)$/);
  return match ? Number(match[1]) : null;
}

function parseFilesystem(rawFs?: string): ContainerFilesystem {
  const fsValue = (rawFs ?? 'ext4').trim().toLowerCase() as ContainerFilesystem;
  if (!ALLOWED_FILESYSTEMS.has(fsValue)) {
    throw new LxcValidationError(
      'Filesystem inválido. Opções permitidas: ext4, xfs, btrfs ou dir.'
    );
  }
  return fsValue;
}

function parseBackingStore(
  rawStore: string | undefined,
  filesystem: ContainerFilesystem
): BackingStoreType {
  if (filesystem === 'dir') {
    return 'dir';
  }
  const fallback: BackingStoreType = filesystem === 'btrfs' ? 'btrfs' : 'loop';
  const storeValue = (rawStore ?? fallback).trim().toLowerCase() as BackingStoreType;
  if (!ALLOWED_BACKING_STORES.has(storeValue)) {
    throw new LxcValidationError(
      'Backend de armazenamento inválido. Opções permitidas: loop, lvm, dir, btrfs ou zfs.'
    );
  }
  return storeValue;
}

const ALLOWED_MACVLAN_MODES = new Set(['bridge', 'vepa', 'private', 'passthru'] as const);

function validateNetworkFields(payload: CreateContainerPayload): {
  netType: 'veth' | 'macvlan';
  macvlanMode: 'bridge' | 'vepa' | 'private' | 'passthru';
  bridge: string;
  ipv4Cidr: string | null;
  gateway: string | null;
  dns: string | null;
} {
  const netTypeRaw = (payload.netType ?? 'veth').trim().toLowerCase();
  if (netTypeRaw !== 'veth' && netTypeRaw !== 'macvlan') {
    throw new LxcValidationError('Driver de rede inválido. Use "veth" (Bridge) ou "macvlan".');
  }
  const netType = netTypeRaw as 'veth' | 'macvlan';

  const macvlanModeRaw = (payload.macvlanMode ?? 'bridge').trim().toLowerCase() as
    | 'bridge'
    | 'vepa'
    | 'private'
    | 'passthru';
  if (!ALLOWED_MACVLAN_MODES.has(macvlanModeRaw)) {
    throw new LxcValidationError(
      'Modo Macvlan inválido. Opções permitidas: bridge, vepa, private ou passthru.'
    );
  }

  const bridge = (payload.bridge ?? 'br0').trim();
  if (!BRIDGE_NAME_REGEX.test(bridge)) {
    throw new LxcValidationError(
      netType === 'macvlan'
        ? 'Nome de interface pai inválido para Macvlan (ex.: enp3s0f0).'
        : 'Nome de bridge inválido (ex.: br0 ou lxcbr0).'
    );
  }

  const rawIp = (payload.ipv4Cidr ?? '').trim();
  const rawGw = (payload.gateway ?? '').trim();
  const rawDns = (payload.dns ?? '').trim();

  if (!rawIp && !rawGw && !rawDns) {
    return { netType, macvlanMode: macvlanModeRaw, bridge, ipv4Cidr: null, gateway: null, dns: null };
  }

  if (!IPV4_CIDR_REGEX.test(rawIp)) {
    throw new LxcValidationError(
      'IPv4 do contêiner inválido. Informe no formato CIDR (ex.: 192.168.1.100/24).'
    );
  }

  if (!IPV4_REGEX.test(rawGw)) {
    throw new LxcValidationError('Gateway inválido. Informe um IPv4 válido (ex.: 192.168.1.1).');
  }

  const dns = rawDns || rawGw;
  if (!IPV4_REGEX.test(dns)) {
    throw new LxcValidationError('DNS inválido. Informe um IPv4 válido (ex.: 192.168.1.1).');
  }

  return { netType, macvlanMode: macvlanModeRaw, bridge, ipv4Cidr: rawIp, gateway: rawGw, dns };
}

let cachedDriverMode: LxcDriverMode | null = null;
let cachedDriverAt = 0;
const DRIVER_CACHE_TTL_MS = 60_000;

function detectDriver(): LxcDriverMode {
  const now = Date.now();
  if (cachedDriverMode && now - cachedDriverAt < DRIVER_CACHE_TTL_MS) {
    return cachedDriverMode;
  }

  let detected: LxcDriverMode = 'sandbox-store';
  if (fs.existsSync('/usr/bin/lxc-ls') || fs.existsSync('/usr/local/bin/lxc-ls')) {
    detected = 'lxc-legacy-cli';
  } else if (fs.existsSync('/usr/bin/lxc') || fs.existsSync('/usr/local/bin/lxc')) {
    detected = 'incus-lxd-cli';
  } else {
    try {
      execFileSync('which', ['lxc-ls'], { stdio: 'ignore', timeout: 1500 });
      detected = 'lxc-legacy-cli';
    } catch {
      try {
        execFileSync('which', ['lxc'], { stdio: 'ignore', timeout: 1500 });
        detected = 'incus-lxd-cli';
      } catch {
        detected = 'sandbox-store';
      }
    }
  }

  cachedDriverMode = detected;
  cachedDriverAt = now;
  return detected;
}

function getDriverLabel(driver: LxcDriverMode): string {
  switch (driver) {
    case 'incus-lxd-cli':
      return 'Host LXD / Incus CLI';
    case 'lxc-legacy-cli':
      return 'Host LXC Clássico (Debian 13)';
    case 'sandbox-store':
      return 'Armazenamento Local (Pronto para Debian 13 LXC)';
  }
}

interface StoredAdvancedConfig {
  hostname?: string;
  startOrder?: number;
  startDelay?: number;
  startGroup?: string;
  ttyMax?: number;
  ptyMax?: number;
  logLevel?: LxcLogLevel;
  consoleLogfile?: string;
  cpuWeight?: number;
  cpusetCpus?: string;
  ioWeight?: number;
  pidsMax?: string;
  rootfsOptions?: string;
  netType?: LxcNetType;
  netName?: string;
  netFlags?: 'up' | 'down';
  hwaddr?: string;
  mtu?: string;
  apparmorProfile?: string;
  allowNesting?: boolean;
  mountAuto?: string;
  capDrop?: string;
  mountEntries?: LxcMountEntry[];
  environmentVars?: LxcEnvVar[];
  customParams?: LxcCustomParam[];
}

interface StoredContainerRecord extends Partial<LxcContainer> {
  advancedConfig?: StoredAdvancedConfig;
}

function normalizeContainerRecord(item: StoredContainerRecord): LxcContainer {
  const filesystem = ALLOWED_FILESYSTEMS.has(item.filesystem as ContainerFilesystem)
    ? (item.filesystem as ContainerFilesystem)
    : 'ext4';
  const backingStore = ALLOWED_BACKING_STORES.has(item.backingStore as BackingStoreType)
    ? (item.backingStore as BackingStoreType)
    : filesystem === 'dir'
      ? 'dir'
      : 'loop';

  return {
    name: item.name ?? 'sem-nome',
    state: item.state ?? 'STOPPED',
    image: item.image ?? 'debian:trixie',
    ipv4: item.ipv4 ?? null,
    bridge: item.bridge ?? 'br0',
    gateway: item.gateway ?? null,
    dns: item.dns ?? null,
    architecture: item.architecture ?? 'amd64',
    cpuLimit: item.cpuLimit ?? '1 vCPU',
    memoryLimit: item.memoryLimit ?? '512 MB',
    swapLimit: item.swapLimit ?? '512 MB',
    diskQuota: item.diskQuota ?? '8 GB',
    filesystem,
    backingStore,
    autostart: Boolean(item.autostart),
    createdAt: item.createdAt ?? new Date().toISOString(),
    lastActionAt: item.lastActionAt ?? new Date().toISOString(),
  };
}

function readRawLocalRecords(): StoredContainerRecord[] {
  if (!fs.existsSync(STATE_FILE_PATH)) {
    fs.writeFileSync(STATE_FILE_PATH, JSON.stringify(SEED_CONTAINERS, null, 2), 'utf-8');
    return structuredClone(SEED_CONTAINERS);
  }
  const raw = fs.readFileSync(STATE_FILE_PATH, 'utf-8');
  const parsed = JSON.parse(raw) as StoredContainerRecord[];
  return Array.isArray(parsed) ? parsed : [];
}

function readLocalState(): LxcContainer[] {
  return readRawLocalRecords().map(normalizeContainerRecord);
}

function writeLocalRecords(records: StoredContainerRecord[]): void {
  fs.writeFileSync(STATE_FILE_PATH, JSON.stringify(records, null, 2), 'utf-8');
}

function writeLocalState(containers: LxcContainer[]): void {
  const existingByName = new Map(
    readRawLocalRecords()
      .filter((r): r is StoredContainerRecord & { name: string } => Boolean(r.name))
      .map((r) => [r.name, r.advancedConfig])
  );
  const merged: StoredContainerRecord[] = containers.map((container) => {
    const existingAdvanced = existingByName.get(container.name);
    return existingAdvanced ? { ...container, advancedConfig: existingAdvanced } : container;
  });
  writeLocalRecords(merged);
}

function generatePrivateIp(existing: LxcContainer[]): string {
  const usedOctets = new Set(
    existing
      .map((item) => item.ipv4?.split('/')[0]?.split('.').pop())
      .filter((octet): octet is string => Boolean(octet))
  );
  for (let octet = 110; octet < 240; octet += 1) {
    if (!usedOctets.has(String(octet))) {
      return `192.168.1.${octet}/24`;
    }
  }
  return '192.168.1.250/24';
}

interface RawLxdEntry {
  name?: string;
  status?: string;
  architecture?: string;
  created_at?: string;
  config?: Record<string, string>;
  devices?: Record<string, Record<string, string>>;
  state?: {
    network?: Record<
      string,
      {
        addresses?: Array<{ family?: string; address?: string; scope?: string }>;
      }
    >;
  };
}

function mapStatus(status?: string): ContainerState {
  const upper = (status ?? '').toUpperCase();
  if (upper === 'RUNNING') return 'RUNNING';
  if (upper === 'FROZEN') return 'FROZEN';
  return 'STOPPED';
}

function extractLxdIpv4(entry: RawLxdEntry): string | null {
  const networks = entry.state?.network;
  if (!networks) return null;
  for (const [iface, details] of Object.entries(networks)) {
    if (iface === 'lo') continue;
    const addr = details.addresses?.find(
      (item) => item.family === 'inet' && item.scope === 'global'
    );
    if (addr?.address) return addr.address;
  }
  return null;
}

const rootdevFsCache = new Map<string, { size: number; ctimeMs: number; fs: ContainerFilesystem }>();

function inspectLegacyRootdev(containerName: string): {
  diskQuota: string;
  filesystem: ContainerFilesystem;
  backingStore: BackingStoreType;
} {
  try {
    const ctDir = resolveContainerDir(containerName);
    const rootdevPath = path.join(ctDir, 'rootdev');
    if (fs.existsSync(rootdevPath)) {
      const stat = fs.statSync(rootdevPath);
      const gb = Math.max(1, Math.round(stat.size / (1024 * 1024 * 1024)));
      const cached = rootdevFsCache.get(rootdevPath);
      let detectedFs: ContainerFilesystem = 'ext4';
      if (cached && cached.size === stat.size && cached.ctimeMs === stat.ctimeMs) {
        detectedFs = cached.fs;
      } else {
        try {
          const blkidOut = execFileSync('blkid', ['-o', 'value', '-s', 'TYPE', rootdevPath], {
            encoding: 'utf-8',
            timeout: 3000,
          }).trim();
          if (blkidOut === 'xfs' || blkidOut === 'btrfs' || blkidOut === 'ext4') {
            detectedFs = blkidOut;
          }
        } catch {
          // default to ext4
        }
        rootdevFsCache.set(rootdevPath, {
          size: stat.size,
          ctimeMs: stat.ctimeMs,
          fs: detectedFs,
        });
        if (rootdevFsCache.size > 256) {
          const oldest = rootdevFsCache.keys().next().value;
          if (oldest) rootdevFsCache.delete(oldest);
        }
      }
      return {
        diskQuota: `${gb} GB`,
        filesystem: detectedFs,
        backingStore: 'loop',
      };
    }
  } catch {
    // ignore inspection failure
  }

  return {
    diskQuota: 'Compartilhada',
    filesystem: 'dir',
    backingStore: 'dir',
  };
}

function inspectLegacyConfigSummary(containerName: string): {
  bridge: string;
  gateway: string | null;
  ipv4: string | null;
  architecture: string;
  cpuLimit: string;
  memoryLimit: string;
  swapLimit: string;
  autostart: boolean | null;
} {
  const defaults = {
    bridge: 'br0',
    gateway: null as string | null,
    ipv4: null as string | null,
    architecture: getHostLxcArch(),
    cpuLimit: 'Host',
    memoryLimit: 'Host',
    swapLimit: 'Host',
    autostart: null as boolean | null,
  };

  try {
    const configPath = path.join(resolveContainerDir(containerName), 'config');
    if (!fs.existsSync(configPath)) return defaults;
    const raw = fs.readFileSync(configPath, 'utf-8');
    for (const rawLine of raw.split('\n')) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eqIdx = line.indexOf('=');
      if (eqIdx <= 0) continue;
      const key = line.slice(0, eqIdx).trim();
      const val = line.slice(eqIdx + 1).trim();

      if (key === 'lxc.net.0.link' && val) defaults.bridge = val;
      else if (key === 'lxc.net.0.ipv4.gateway' && val) defaults.gateway = val;
      else if (key === 'lxc.net.0.ipv4.address' && val) defaults.ipv4 = val;
      else if (key === 'lxc.arch' && val) defaults.architecture = normalizeLxcArchitecture(val, defaults.architecture);
      else if (key === 'lxc.start.auto') defaults.autostart = val === '1';
      else if (key === 'lxc.cgroup2.cpu.max' && val) {
        const [q, p] = val.split(/\s+/);
        if (q === 'max') defaults.cpuLimit = 'Ilimitado';
        else if (Number(q) > 0 && Number(p || 100000) > 0) {
          defaults.cpuLimit = `${Math.max(1, Math.round(Number(q) / Number(p || 100000)))} vCPU`;
        }
      } else if (key === 'lxc.cgroup2.memory.max' && val) {
        defaults.memoryLimit = parseMemoryBytesToLabel(val, defaults.memoryLimit);
      } else if (key === 'lxc.cgroup2.memory.swap.max' && val) {
        defaults.swapLimit = parseMemoryBytesToLabel(val, defaults.swapLimit);
      }
    }
  } catch {
    // ignore read failure
  }

  return defaults;
}

function buildContainerFromDisk(name: string, state: ContainerState = 'STOPPED'): LxcContainer {
  const storage = inspectLegacyRootdev(name);
  const cfg = inspectLegacyConfigSummary(name);
  let createdAt = new Date().toISOString();
  try {
    const st = fs.statSync(resolveContainerDir(name));
    createdAt = (st.birthtimeMs > 0 ? st.birthtime : st.mtime).toISOString();
  } catch {
    // ignore stat failure
  }
  return {
    name,
    state,
    image: 'debian:trixie',
    ipv4: cfg.ipv4,
    bridge: cfg.bridge,
    gateway: cfg.gateway,
    dns: cfg.gateway,
    architecture: cfg.architecture,
    cpuLimit: cfg.cpuLimit,
    memoryLimit: cfg.memoryLimit,
    swapLimit: cfg.swapLimit,
    diskQuota: storage.diskQuota,
    filesystem: storage.filesystem,
    backingStore: storage.backingStore,
    autostart: cfg.autostart ?? false,
    createdAt,
    lastActionAt: new Date().toISOString(),
  };
}

function parseLegacyLxcLsOutput(stdout: string): LxcContainer[] {
  const lines = stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return [];

  const rows = lines.filter((line) => {
    if (/^NAME\s+STATE\b/i.test(line)) return false;
    if (/^[-=\s]+$/.test(line)) return false;
    return true;
  });

  return rows.map((line) => {
    const parts = line.split(/\s+/);
    const name = parts[0] ?? 'sem-nome';
    const state = mapStatus(parts[1]);
    const lastToken = parts.length >= 4 ? parts[parts.length - 1] : '';
    const ipTokens = parts.length >= 4 ? parts.slice(2, -1) : parts.slice(2);
    const firstValidIp = ipTokens
      .map((tok) => tok.replace(/,$/, ''))
      .find((tok) => tok && tok !== '-');
    const runtimeIp = firstValidIp ?? null;
    const autostartCol = lastToken === '1' || lastToken.toLowerCase() === 'yes';
    const storage = inspectLegacyRootdev(name);
    const cfg = inspectLegacyConfigSummary(name);

    return {
      name,
      state,
      image: 'debian:trixie',
      ipv4: runtimeIp ?? cfg.ipv4,
      bridge: cfg.bridge,
      gateway: cfg.gateway,
      dns: cfg.gateway,
      architecture: cfg.architecture,
      cpuLimit: cfg.cpuLimit,
      memoryLimit: cfg.memoryLimit,
      swapLimit: cfg.swapLimit,
      diskQuota: storage.diskQuota,
      filesystem: storage.filesystem,
      backingStore: storage.backingStore,
      autostart: cfg.autostart ?? autostartCol,
      createdAt: new Date().toISOString(),
      lastActionAt: new Date().toISOString(),
    };
  });
}

function parseImageRef(image: string): { distro: string; release: string; variant: string } {
  if (image.includes('|')) {
    const [distroRaw, releaseRaw, variantRaw] = image.split('|');
    return {
      distro: (distroRaw || 'debian').replace(/[^a-zA-Z0-9_-]/g, ''),
      release: (releaseRaw || 'trixie').replace(/[^a-zA-Z0-9._-]/g, ''),
      variant: (variantRaw || 'default').replace(/[^a-zA-Z0-9._-]/g, ''),
    };
  }
  const [distroRaw, releaseRaw] = image.split(':');
  return {
    distro: (distroRaw || 'debian').replace(/[^a-zA-Z0-9_-]/g, ''),
    release: (releaseRaw || 'trixie').replace(/[^a-zA-Z0-9._-]/g, ''),
    variant: 'default',
  };
}

function configureGuestNetworkFiles(
  mountPoint: string,
  ipCidr: string,
  gateway: string,
  dns: string
): void {
  const systemdNetDir = path.join(mountPoint, 'etc', 'systemd', 'network');
  if (fs.existsSync(systemdNetDir)) {
    for (const file of fs.readdirSync(systemdNetDir)) {
      if (file.endsWith('.network')) {
        fs.rmSync(path.join(systemdNetDir, file), { force: true });
      }
    }
    fs.writeFileSync(
      path.join(systemdNetDir, 'eth0.network'),
      `[Match]\nName=eth0\n\n[Network]\nAddress=${ipCidr}\nDNS=${dns}\n\n[Route]\nGateway=${gateway}\nGatewayOnLink=yes\n`,
      'utf-8'
    );
  }

  const alpineRelease = path.join(mountPoint, 'etc', 'alpine-release');
  const devuanVersion = path.join(mountPoint, 'etc', 'devuan_version');
  const ifupdownFile = path.join(mountPoint, 'etc', 'network', 'interfaces');
  const hasIfupdown = fs.existsSync(ifupdownFile);
  if (fs.existsSync(alpineRelease) || fs.existsSync(devuanVersion) || hasIfupdown) {
    const netDir = path.join(mountPoint, 'etc', 'network');
    fs.mkdirSync(netDir, { recursive: true });
    fs.writeFileSync(
      path.join(netDir, 'interfaces'),
      `auto lo\niface lo inet loopback\n\nauto eth0\niface eth0 inet static\n    address ${ipCidr}\n    gateway ${gateway}\n    dns-nameservers ${dns}\n`,
      'utf-8'
    );
  }

  const nmDir = path.join(mountPoint, 'etc', 'NetworkManager', 'system-connections');
  const sysconfigDir = path.join(mountPoint, 'etc', 'sysconfig', 'network-scripts');
  if (fs.existsSync(nmDir)) {
    for (const file of fs.readdirSync(nmDir)) {
      fs.rmSync(path.join(nmDir, file), { force: true });
    }
    const nmFile = path.join(nmDir, 'eth0.nmconnection');
    fs.writeFileSync(
      nmFile,
      `[connection]\nid=eth0\ntype=ethernet\ninterface-name=eth0\nautoconnect=true\n\n[ipv4]\nmethod=manual\naddresses=${ipCidr}\ngateway=${gateway}\ndns=${dns};\n\n[ipv6]\nmethod=ignore\n`,
      { encoding: 'utf-8', mode: 0o600 }
    );
  } else if (fs.existsSync(sysconfigDir)) {
    const [addr, prefix] = ipCidr.split('/');
    fs.writeFileSync(
      path.join(sysconfigDir, 'ifcfg-eth0'),
      `DEVICE=eth0\nBOOTPROTO=none\nONBOOT=yes\nIPADDR=${addr}\nPREFIX=${prefix}\nGATEWAY=${gateway}\nDNS1=${dns}\n`,
      'utf-8'
    );
  }

  const etcDir = path.join(mountPoint, 'etc');
  fs.mkdirSync(etcDir, { recursive: true });
  const resolvPath = path.join(etcDir, 'resolv.conf');
  fs.rmSync(resolvPath, { force: true });
  const resolvLines = [`nameserver ${dns}`];
  if (dns !== '1.1.1.1' && dns !== '8.8.8.8') {
    resolvLines.push('nameserver 1.1.1.1');
  }
  fs.writeFileSync(resolvPath, `${resolvLines.join('\n')}\n`, 'utf-8');
}

function generateMacAddress(): string {
  const bytes = crypto.randomBytes(3);
  return `00:16:3e:${bytes[0].toString(16).padStart(2, '0')}:${bytes[1]
    .toString(16)
    .padStart(2, '0')}:${bytes[2].toString(16).padStart(2, '0')}`;
}

function sanitizeSingleLine(value: unknown, fieldName: string, maxLen = 256): string {
  if (typeof value !== 'string') {
    throw new LxcValidationError(`Valor inválido para ${fieldName}.`);
  }
  const trimmed = value.trim();
  if (trimmed.length > maxLen) {
    throw new LxcValidationError(`${fieldName} excede o limite de ${maxLen} caracteres.`);
  }
  if (/[\r\n\0]/.test(trimmed)) {
    throw new LxcValidationError(`${fieldName} não pode conter quebras de linha.`);
  }
  return trimmed;
}

function parseIntInRange(
  value: unknown,
  fieldName: string,
  min: number,
  max: number,
  fallback: number
): number {
  if (value === undefined || value === null || value === '') return fallback;
  const num = Number(value);
  if (!Number.isInteger(num) || num < min || num > max) {
    throw new LxcValidationError(`${fieldName} deve ser um inteiro entre ${min} e ${max}.`);
  }
  return num;
}

function parseFlexibleCpuLimit(rawCpu: string): { label: string; count: number | null } {
  const trimmed = rawCpu.trim();
  if (!trimmed || /^ilimitad[oa]$/i.test(trimmed) || /^unlimited$/i.test(trimmed) || trimmed === 'Host') {
    return { label: 'Ilimitado', count: null };
  }
  const count = parseCpuCount(trimmed);
  return { label: `${count} vCPU`, count };
}

function parseFlexibleMemoryLimit(
  rawValue: string,
  allowZero: boolean
): { label: string; bytes: number | null } {
  const trimmed = rawValue.trim();
  if (!trimmed || /^ilimitad[oa]$/i.test(trimmed) || /^unlimited$/i.test(trimmed) || trimmed === 'Host' || trimmed === 'max') {
    return { label: 'Ilimitado', bytes: null };
  }
  return parseMemoryMbToBytes(trimmed, allowZero ? '0 MB' : '512 MB', allowZero);
}

function parseMemoryBytesToLabel(rawBytes: string | undefined, fallback: string): string {
  if (!rawBytes) return fallback;
  const trimmed = rawBytes.trim().toLowerCase();
  if (!trimmed || trimmed === 'max') return 'Ilimitado';
  if (/^\d+$/.test(trimmed)) {
    const mb = Math.round(Number(trimmed) / (1024 * 1024));
    return `${mb} MB`;
  }
  const match = trimmed.match(/^(\d+)\s*(m|mb|g|gb)$/i);
  if (match) {
    const n = Number(match[1]);
    return match[2].toLowerCase().startsWith('g') ? `${n * 1024} MB` : `${n} MB`;
  }
  return fallback;
}

const MANAGED_LEGACY_KEYS = new Set([
  'lxc.uts.name',
  'lxc.arch',
  'lxc.start.auto',
  'lxc.start.order',
  'lxc.start.delay',
  'lxc.group',
  'lxc.tty.max',
  'lxc.pty.max',
  'lxc.log.level',
  'lxc.console.logfile',
  'lxc.cgroup2.cpu.max',
  'lxc.cgroup2.cpu.weight',
  'lxc.cgroup2.cpuset.cpus',
  'lxc.cgroup2.memory.max',
  'lxc.cgroup2.memory.swap.max',
  'lxc.cgroup2.io.weight',
  'lxc.cgroup2.pids.max',
  'lxc.rootfs.options',
  'lxc.net.0.type',
  'lxc.net.0.macvlan.mode',
  'lxc.net.0.link',
  'lxc.net.0.name',
  'lxc.net.0.flags',
  'lxc.net.0.hwaddr',
  'lxc.net.0.mtu',
  'lxc.net.0.ipv4.address',
  'lxc.net.0.ipv4.gateway',
  'lxc.apparmor.profile',
  'lxc.apparmor.allow_nesting',
  'lxc.mount.auto',
  'lxc.cap.drop',
  'lxc.mount.entry',
  'lxc.environment',
]);

const RESERVED_READONLY_KEYS = new Set([
  'lxc.include',
  'lxc.rootfs.path',
  'lxc.rootfs.mount',
  'lxc.init.cmd',
  'lxc.mount.fstab',
  'lxc.seccomp.profile',
  'lxc.selinux.context',
  'lxc.aa_profile',
  'lxc.cap.keep',
]);

const FORBIDDEN_LXC_KEY_PREFIXES = [
  'lxc.hook.',
  'lxc.cgroup.devices.',
  'lxc.cgroup2.devices.',
  'lxc.namespace.share.',
];

const FORBIDDEN_LXC_MOUNT_EXACT = new Set([
  '/',
  '/bin',
  '/boot',
  '/dev',
  '/etc',
  '/lib',
  '/lib64',
  '/opt',
  '/proc',
  '/root',
  '/run',
  '/sbin',
  '/sys',
  '/usr',
  '/var',
]);

const FORBIDDEN_LXC_MOUNT_PREFIXES = [
  '/proc',
  '/sys',
  '/dev',
  '/etc/gerenciador-lxc',
  '/opt/gerenciador-lxc',
  '/var/backups/gerenciador-lxc',
  '/etc/shadow',
  '/etc/gshadow',
  '/etc/sudoers',
  '/etc/sudoers.d',
  '/root/.ssh',
];

function isBlockedLxcConfigKey(key: string): boolean {
  return (
    RESERVED_READONLY_KEYS.has(key) ||
    FORBIDDEN_LXC_KEY_PREFIXES.some((prefix) => key.startsWith(prefix))
  );
}

function assertSafeLxcMountSource(source: string): void {
  if (!source.startsWith('/') || source.includes('..') || /[\0\r\n]/.test(source)) {
    throw new LxcValidationError(
      `Origem de montagem inválida ("${source}"). Informe um caminho absoluto no host sem "..".`
    );
  }
  const normalized = path.posix.normalize(source).replace(/\/+$/, '') || '/';
  if (
    FORBIDDEN_LXC_MOUNT_EXACT.has(normalized) ||
    FORBIDDEN_LXC_MOUNT_PREFIXES.some(
      (prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`)
    )
  ) {
    throw new LxcValidationError(
      `Origem de montagem "${normalized}" bloqueada por segurança (diretório sensível do host).`,
      403
    );
  }
}

function buildConfigPreview(config: Omit<LxcContainerConfig, 'rawPreview'>): string {
  const lines: string[] = [
    `# Configuração LXC gerenciada pelo Gerenciador de LXC (Debian 13)`,
    `lxc.include = /usr/share/lxc/config/common.conf`,
    `lxc.uts.name = ${config.hostname || config.name}`,
    `lxc.arch = ${config.architecture}`,
    `lxc.rootfs.path = ${config.backingStore === 'dir' ? `/var/lib/lxc/${config.name}/rootfs` : `${config.backingStore}:/var/lib/lxc/${config.name}/rootdev`}`,
  ];

  if (config.rootfsOptions) {
    lines.push(`lxc.rootfs.options = ${config.rootfsOptions}`);
  }

  lines.push('', '# --- Inicialização e Console ---');
  lines.push(`lxc.start.auto = ${config.autostart ? '1' : '0'}`);
  lines.push(`lxc.start.order = ${config.startOrder}`);
  lines.push(`lxc.start.delay = ${config.startDelay}`);
  if (config.startGroup) lines.push(`lxc.group = ${config.startGroup}`);
  lines.push(`lxc.tty.max = ${config.ttyMax}`);
  lines.push(`lxc.pty.max = ${config.ptyMax}`);
  lines.push(`lxc.log.level = ${config.logLevel}`);
  if (config.consoleLogfile) lines.push(`lxc.console.logfile = ${config.consoleLogfile}`);

  lines.push('', '# --- Hardware e Cgroups v2 ---');
  const cpuParsed = parseFlexibleCpuLimit(config.cpuLimit);
  if (cpuParsed.count !== null) {
    lines.push(`lxc.cgroup2.cpu.max = ${cpuParsed.count * 100000} 100000`);
  }
  lines.push(`lxc.cgroup2.cpu.weight = ${config.cpuWeight}`);
  if (config.cpusetCpus) lines.push(`lxc.cgroup2.cpuset.cpus = ${config.cpusetCpus}`);

  const memParsed = parseFlexibleMemoryLimit(config.memoryLimit, false);
  lines.push(
    `lxc.cgroup2.memory.max = ${memParsed.bytes !== null ? memParsed.bytes : 'max'}`
  );
  const swapParsed = parseFlexibleMemoryLimit(config.swapLimit, true);
  lines.push(
    `lxc.cgroup2.memory.swap.max = ${swapParsed.bytes !== null ? swapParsed.bytes : 'max'}`
  );
  lines.push(`lxc.cgroup2.io.weight = ${config.ioWeight}`);
  lines.push(`lxc.cgroup2.pids.max = ${config.pidsMax || 'max'}`);

  lines.push('', '# --- Rede (lxc.net.0) ---');
  lines.push(`lxc.net.0.type = ${config.netType}`);
  if (config.netType === 'macvlan') {
    lines.push('lxc.net.0.macvlan.mode = bridge');
  }
  if (config.netType !== 'none' && config.netType !== 'empty') {
    lines.push(`lxc.net.0.link = ${config.bridge}`);
    lines.push(`lxc.net.0.name = ${config.netName || 'eth0'}`);
    lines.push(`lxc.net.0.flags = ${config.netFlags}`);
    if (config.hwaddr) lines.push(`lxc.net.0.hwaddr = ${config.hwaddr}`);
    if (config.mtu) lines.push(`lxc.net.0.mtu = ${config.mtu}`);
    if (config.useStaticIp && config.ipv4Cidr) {
      lines.push(`lxc.net.0.ipv4.address = ${config.ipv4Cidr}`);
      if (config.gateway) lines.push(`lxc.net.0.ipv4.gateway = ${config.gateway}`);
    }
  }

  lines.push('', '# --- Segurança e Montagens ---');
  if (config.apparmorProfile) lines.push(`lxc.apparmor.profile = ${config.apparmorProfile}`);
  lines.push(`lxc.apparmor.allow_nesting = ${config.allowNesting ? '1' : '0'}`);
  if (config.mountAuto) lines.push(`lxc.mount.auto = ${config.mountAuto}`);
  if (config.capDrop) lines.push(`lxc.cap.drop = ${config.capDrop}`);

  for (const entry of config.mountEntries) {
    lines.push(
      `lxc.mount.entry = ${entry.source} ${entry.target} ${entry.fstype || 'none'} ${entry.options || 'bind,create=dir,rw'} 0 0`
    );
  }
  for (const env of config.environmentVars) {
    lines.push(`lxc.environment = ${env.key}=${env.value}`);
  }

  if (config.customParams.length > 0) {
    lines.push('', '# --- Parâmetros Personalizados ---');
    for (const item of config.customParams) {
      lines.push(`${item.key} = ${item.value}`);
    }
  }

  return `${lines.join('\n')}\n`;
}

function defaultConfigFromContainer(
  container: LxcContainer,
  driver: LxcDriverMode,
  advanced?: StoredAdvancedConfig
): LxcContainerConfig {
  const base: Omit<LxcContainerConfig, 'rawPreview'> = {
    name: container.name,
    hostname: advanced?.hostname ?? container.name,
    image: container.image,
    architecture: container.architecture || 'amd64',
    state: container.state,
    driver,
    configFilePath:
      driver === 'lxc-legacy-cli'
        ? `/var/lib/lxc/${container.name}/config`
        : `.lxc-local-state.json (${container.name})`,
    autostart: container.autostart,
    startOrder: advanced?.startOrder ?? 0,
    startDelay: advanced?.startDelay ?? 0,
    startGroup: advanced?.startGroup ?? '',
    ttyMax: advanced?.ttyMax ?? 4,
    ptyMax: advanced?.ptyMax ?? 1024,
    logLevel: advanced?.logLevel ?? 'WARN',
    consoleLogfile: advanced?.consoleLogfile ?? `/var/log/lxc/${container.name}.log`,
    cpuLimit: container.cpuLimit || '1 vCPU',
    cpuWeight: advanced?.cpuWeight ?? 100,
    cpusetCpus: advanced?.cpusetCpus ?? '',
    memoryLimit: container.memoryLimit || '512 MB',
    swapLimit: container.swapLimit || '512 MB',
    ioWeight: advanced?.ioWeight ?? 100,
    pidsMax: advanced?.pidsMax ?? 'max',
    diskQuota: container.diskQuota,
    filesystem: container.filesystem,
    backingStore: container.backingStore,
    rootfsOptions: advanced?.rootfsOptions ?? '',
    netType: advanced?.netType ?? 'veth',
    bridge: container.bridge || 'br0',
    netName: advanced?.netName ?? 'eth0',
    netFlags: advanced?.netFlags ?? 'up',
    hwaddr: advanced?.hwaddr ?? generateMacAddress(),
    mtu: advanced?.mtu ?? '',
    useStaticIp: Boolean(container.ipv4),
    ipv4Cidr: container.ipv4 ?? '192.168.1.100/24',
    gateway: container.gateway ?? '192.168.1.1',
    dns: container.dns ?? container.gateway ?? '192.168.1.1',
    apparmorProfile: advanced?.apparmorProfile ?? 'generated',
    allowNesting: advanced?.allowNesting ?? false,
    mountAuto: advanced?.mountAuto ?? 'proc:mixed sys:ro cgroup:mixed',
    capDrop: advanced?.capDrop ?? '',
    mountEntries: advanced?.mountEntries ?? [],
    environmentVars: advanced?.environmentVars ?? [],
    customParams: advanced?.customParams ?? [],
  };

  return {
    ...base,
    rawPreview: buildConfigPreview(base),
  };
}

function parseLegacyConfigToModel(
  container: LxcContainer,
  configText: string,
  configPath: string
): LxcContainerConfig {
  const base = defaultConfigFromContainer(container, 'lxc-legacy-cli');
  base.configFilePath = configPath;
  const singles = new Map<string, string>();
  const mountEntries: LxcMountEntry[] = [];
  const environmentVars: LxcEnvVar[] = [];
  const customParams: LxcCustomParam[] = [];
  const capDrops: string[] = [];

  for (const rawLine of configText.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    const val = line.slice(eqIdx + 1).trim();

    if (key === 'lxc.mount.entry') {
      const tokens = val.split(/\s+/);
      if (tokens.length >= 2) {
        mountEntries.push({
          id: crypto.randomUUID(),
          source: tokens[0],
          target: tokens[1],
          fstype: tokens[2] || 'none',
          options: tokens[3] || 'bind,create=dir,rw',
        });
      }
      continue;
    }

    if (key === 'lxc.environment') {
      const envEq = val.indexOf('=');
      if (envEq > 0) {
        environmentVars.push({
          id: crypto.randomUUID(),
          key: val.slice(0, envEq).trim(),
          value: val.slice(envEq + 1).trim(),
        });
      }
      continue;
    }

    if (key === 'lxc.cap.drop') {
      if (val) capDrops.push(val);
      continue;
    }

    if (MANAGED_LEGACY_KEYS.has(key)) {
      singles.set(key, val);
    } else if (!RESERVED_READONLY_KEYS.has(key) && CUSTOM_LXC_KEY_REGEX.test(key) && !key.startsWith('lxc.hook.')) {
      customParams.push({
        id: crypto.randomUUID(),
        key,
        value: val,
      });
    }
  }

  base.hostname = singles.get('lxc.uts.name') || container.name;
  const rawParsedArch = singles.get('lxc.arch');
  base.architecture = normalizeLxcArchitecture(rawParsedArch, base.architecture);
  if (rawParsedArch && rawParsedArch.trim() !== base.architecture) {
    systemLogService.record({
      level: 'debug',
      category: 'lxc',
      source: 'lxcService.parseConfig',
      message: `Arquitetura lxc.arch normalizada ao ler "${container.name}": "${rawParsedArch}" -> "${base.architecture}".`,
      details: {
        container: container.name,
        rawArch: rawParsedArch,
        normalizedArch: base.architecture,
      },
    });
  }
  if (singles.has('lxc.start.auto')) {
    base.autostart = singles.get('lxc.start.auto') === '1';
  }
  base.startOrder = Number(singles.get('lxc.start.order') ?? 0) || 0;
  base.startDelay = Number(singles.get('lxc.start.delay') ?? 0) || 0;
  base.startGroup = singles.get('lxc.group') ?? '';
  base.ttyMax = Number(singles.get('lxc.tty.max') ?? 4) || 4;
  base.ptyMax = Number(singles.get('lxc.pty.max') ?? 1024) || 1024;
  const parsedLog = (singles.get('lxc.log.level') ?? 'WARN').toUpperCase() as LxcLogLevel;
  base.logLevel = ALLOWED_LOG_LEVELS.has(parsedLog) ? parsedLog : 'WARN';
  base.consoleLogfile = singles.get('lxc.console.logfile') ?? base.consoleLogfile;

  const cpuMax = singles.get('lxc.cgroup2.cpu.max');
  if (cpuMax) {
    const [quotaStr, periodStr] = cpuMax.split(/\s+/);
    if (quotaStr === 'max') {
      base.cpuLimit = 'Ilimitado';
    } else {
      const quota = Number(quotaStr);
      const period = Number(periodStr || 100000);
      if (quota > 0 && period > 0) {
        base.cpuLimit = `${Math.max(1, Math.round(quota / period))} vCPU`;
      }
    }
  }
  base.cpuWeight = Number(singles.get('lxc.cgroup2.cpu.weight') ?? 100) || 100;
  base.cpusetCpus = singles.get('lxc.cgroup2.cpuset.cpus') ?? '';
  base.memoryLimit = parseMemoryBytesToLabel(singles.get('lxc.cgroup2.memory.max'), base.memoryLimit);
  base.swapLimit = parseMemoryBytesToLabel(singles.get('lxc.cgroup2.memory.swap.max'), base.swapLimit);
  base.ioWeight = Number(singles.get('lxc.cgroup2.io.weight') ?? 100) || 100;
  base.pidsMax = singles.get('lxc.cgroup2.pids.max') ?? 'max';
  base.rootfsOptions = singles.get('lxc.rootfs.options') ?? '';

  const parsedNetType = (singles.get('lxc.net.0.type') ?? 'veth') as LxcNetType;
  base.netType = ALLOWED_NET_TYPES.has(parsedNetType) ? parsedNetType : 'veth';
  base.bridge = singles.get('lxc.net.0.link') ?? base.bridge;
  base.netName = singles.get('lxc.net.0.name') ?? 'eth0';
  base.netFlags = singles.get('lxc.net.0.flags') === 'down' ? 'down' : 'up';
  base.hwaddr = singles.get('lxc.net.0.hwaddr') ?? base.hwaddr;
  base.mtu = singles.get('lxc.net.0.mtu') ?? '';
  const staticIp = singles.get('lxc.net.0.ipv4.address');
  if (staticIp) {
    base.useStaticIp = true;
    base.ipv4Cidr = staticIp;
    base.gateway = singles.get('lxc.net.0.ipv4.gateway') ?? base.gateway;
  } else {
    base.useStaticIp = Boolean(container.ipv4);
  }

  base.apparmorProfile = singles.get('lxc.apparmor.profile') ?? 'generated';
  base.allowNesting = singles.get('lxc.apparmor.allow_nesting') === '1';
  base.mountAuto = singles.get('lxc.mount.auto') ?? base.mountAuto;
  base.capDrop = capDrops.join(' ');
  base.mountEntries = mountEntries;
  base.environmentVars = environmentVars;
  base.customParams = customParams;

  return {
    ...base,
    rawPreview: configText,
  };
}

function validateUpdateConfigPayload(
  payload: UpdateContainerConfigPayload
): Omit<LxcContainerConfig, 'state' | 'driver' | 'configFilePath' | 'diskQuota' | 'filesystem' | 'backingStore' | 'rawPreview'> & {
  expandDiskGb?: number;
  applyGuestNetwork: boolean;
  restartIfRunning: boolean;
} {
  const name = validateContainerName(payload.name ?? '');
  const hostname = validateContainerName(payload.hostname || name);
  const image = sanitizeSingleLine(payload.image || 'debian:trixie', 'Imagem', 100);
  if (!/^[a-zA-Z0-9._:|/-]+$/.test(image)) {
    throw new LxcValidationError('Identificador de imagem inválido.');
  }

  const rawArchitecture = sanitizeSingleLine(payload.architecture || 'amd64', 'Arquitetura', 40);
  const architecture = normalizeLxcArchitecture(rawArchitecture, 'amd64');
  if (!ARCH_REGEX.test(architecture)) {
    systemLogService.record({
      level: 'warn',
      category: 'lxc',
      source: 'lxcService.validateConfig',
      message: `Validação de arquitetura rejeitada para "${name}": valor recebido "${rawArchitecture}" (normalizado: "${architecture}").`,
      details: {
        container: name,
        rawArchitecture,
        normalizedArchitecture: architecture,
        allowedArchitectures: ['amd64', 'arm64', 'i386', 'armhf', 'armel', 'ppc64el', 's390x', 'riscv64'],
      },
    });
    throw new LxcValidationError(
      `Arquitetura inválida "${rawArchitecture}" (ex.: amd64, arm64, i386, armhf).`
    );
  }
  if (rawArchitecture && rawArchitecture !== architecture) {
    systemLogService.record({
      level: 'info',
      category: 'lxc',
      source: 'lxcService.validateConfig',
      message: `Arquitetura normalizada ao salvar "${name}": "${rawArchitecture}" -> "${architecture}".`,
      details: {
        container: name,
        rawArchitecture,
        normalizedArchitecture: architecture,
      },
    });
  }

  const startOrder = parseIntInRange(payload.startOrder, 'Ordem de autostart', 0, 10000, 0);
  const startDelay = parseIntInRange(payload.startDelay, 'Atraso de autostart', 0, 3600, 0);
  const startGroup = sanitizeSingleLine(payload.startGroup ?? '', 'Grupo de autostart', 64);
  if (startGroup && !/^[a-zA-Z0-9_.,-]+$/.test(startGroup)) {
    throw new LxcValidationError('Grupo de autostart inválido.');
  }

  const ttyMax = parseIntInRange(payload.ttyMax, 'Número de TTYs', 0, 16, 4);
  const ptyMax = parseIntInRange(payload.ptyMax, 'Número de PTYs', 1, 4096, 1024);

  const rawLogLevel = sanitizeSingleLine(payload.logLevel || 'WARN', 'Nível de log', 16).toUpperCase() as LxcLogLevel;
  if (!ALLOWED_LOG_LEVELS.has(rawLogLevel)) {
    throw new LxcValidationError('Nível de log inválido.');
  }

  const consoleLogfile = sanitizeSingleLine(payload.consoleLogfile ?? '', 'Arquivo de log do console', 200);
  if (consoleLogfile) {
    const resolvedLog = path.resolve(consoleLogfile);
    if (!resolvedLog.startsWith(`${LXC_LOG_BASE_DIR}${path.sep}`)) {
      throw new LxcValidationError('O arquivo de log do console deve residir em /var/log/lxc/.');
    }
  }

  const cpuParsed = parseFlexibleCpuLimit(payload.cpuLimit ?? '1 vCPU');
  const cpuWeight = parseIntInRange(payload.cpuWeight, 'Peso de CPU', 1, 10000, 100);
  const cpusetCpus = sanitizeSingleLine(payload.cpusetCpus ?? '', 'Afinidade de CPU (cpuset)', 64);
  if (cpusetCpus && !CPUSET_REGEX.test(cpusetCpus)) {
    throw new LxcValidationError('Formato de cpuset inválido. Use índices como "0", "0-1" ou "0,2".');
  }

  const memParsed = parseFlexibleMemoryLimit(payload.memoryLimit ?? '512 MB', false);
  const swapParsed = parseFlexibleMemoryLimit(payload.swapLimit ?? '512 MB', true);
  const ioWeight = parseIntInRange(payload.ioWeight, 'Peso de I/O', 1, 10000, 100);
  const pidsMax = sanitizeSingleLine(payload.pidsMax || 'max', 'Limite de PIDs', 16);
  if (pidsMax !== 'max') {
    parseIntInRange(pidsMax, 'Limite de PIDs', 16, 1000000, 1024);
  }

  const rootfsOptions = sanitizeSingleLine(payload.rootfsOptions ?? '', 'Opções de montagem RootFS', 160);
  if (rootfsOptions && !/^[a-zA-Z0-9_,=.-]+$/.test(rootfsOptions)) {
    throw new LxcValidationError('Opções de montagem RootFS contêm caracteres inválidos.');
  }

  let expandDiskGb: number | undefined;
  if (payload.expandDiskGb !== undefined && payload.expandDiskGb !== null && String(payload.expandDiskGb) !== '') {
    expandDiskGb = parseIntInRange(payload.expandDiskGb, 'Novo tamanho do disco (GB)', 1, 500, 8);
  }

  const netType = sanitizeSingleLine(payload.netType || 'veth', 'Tipo de rede', 16) as LxcNetType;
  if (!ALLOWED_NET_TYPES.has(netType)) {
    throw new LxcValidationError('Tipo de interface de rede inválido.');
  }

  const bridge = sanitizeSingleLine(payload.bridge || 'br0', 'Bridge', 15);
  if (netType !== 'none' && netType !== 'empty' && !BRIDGE_NAME_REGEX.test(bridge)) {
    throw new LxcValidationError('Nome de bridge inválido.');
  }

  const netName = sanitizeSingleLine(payload.netName || 'eth0', 'Nome da interface', 15);
  if (netName && !BRIDGE_NAME_REGEX.test(netName)) {
    throw new LxcValidationError('Nome da interface no guest inválido (ex.: eth0).');
  }

  const netFlags = payload.netFlags === 'down' ? 'down' : 'up';
  const hwaddr = sanitizeSingleLine(payload.hwaddr ?? '', 'Endereço MAC', 20);
  if (hwaddr && !MAC_ADDRESS_REGEX.test(hwaddr)) {
    throw new LxcValidationError('Endereço MAC inválido. Use o formato 00:16:3e:xx:xx:xx.');
  }

  const mtu = sanitizeSingleLine(payload.mtu ?? '', 'MTU', 8);
  if (mtu) {
    parseIntInRange(mtu, 'MTU', 576, 9000, 1500);
  }

  const useStaticIp = Boolean(payload.useStaticIp);
  let ipv4Cidr = sanitizeSingleLine(payload.ipv4Cidr ?? '', 'IPv4 / CIDR', 32);
  let gateway = sanitizeSingleLine(payload.gateway ?? '', 'Gateway', 32);
  let dns = sanitizeSingleLine(payload.dns ?? '', 'DNS', 32);

  if (useStaticIp && netType !== 'none' && netType !== 'empty') {
    if (!IPV4_CIDR_REGEX.test(ipv4Cidr)) {
      throw new LxcValidationError('IPv4 inválido. Use formato CIDR (ex.: 192.168.1.100/24).');
    }
    if (!IPV4_REGEX.test(gateway)) {
      throw new LxcValidationError('Gateway IPv4 inválido.');
    }
    dns = dns || gateway;
    if (!IPV4_REGEX.test(dns)) {
      throw new LxcValidationError('Servidor DNS IPv4 inválido.');
    }
  } else if (!useStaticIp) {
    ipv4Cidr = '';
    gateway = '';
    dns = '';
  }

  const apparmorProfile = sanitizeSingleLine(payload.apparmorProfile ?? 'generated', 'Perfil AppArmor', 96);
  const allowNesting = Boolean(payload.allowNesting);
  const mountAuto = sanitizeSingleLine(payload.mountAuto ?? '', 'lxc.mount.auto', 160);
  const capDrop = sanitizeSingleLine(payload.capDrop ?? '', 'lxc.cap.drop', 256);

  const rawMounts = Array.isArray(payload.mountEntries) ? payload.mountEntries : [];
  const mountEntries: LxcMountEntry[] = rawMounts
    .filter((m) => m && (m.source?.trim() || m.target?.trim()))
    .map((m) => {
      const source = sanitizeSingleLine(m.source ?? '', 'Origem da montagem', 240);
      const target = sanitizeSingleLine(m.target ?? '', 'Destino da montagem', 240);
      const fstype = sanitizeSingleLine(m.fstype || 'none', 'Tipo de montagem', 32);
      const options = sanitizeSingleLine(m.options || 'bind,create=dir,rw', 'Opções de montagem', 120);
      if (!source || !target || /\s/.test(source) || /\s/.test(target) || target.startsWith('/') || target.includes('..')) {
        throw new LxcValidationError(
          `Montagem inválida ("${source}" -> "${target}"). O destino no contêiner deve ser relativo (ex.: mnt/dados) e sem espaços.`
        );
      }
      assertSafeLxcMountSource(source);
      if (/\s/.test(fstype) || /\s/.test(options)) {
        throw new LxcValidationError('Tipo e opções de montagem não podem conter espaços.');
      }
      return {
        id: typeof m.id === 'string' && m.id ? m.id : crypto.randomUUID(),
        source,
        target,
        fstype,
        options,
      };
    });

  const rawEnvs = Array.isArray(payload.environmentVars) ? payload.environmentVars : [];
  const environmentVars: LxcEnvVar[] = rawEnvs
    .filter((e) => e && (e.key?.trim() || e.value?.trim()))
    .map((e) => {
      const key = sanitizeSingleLine(e.key ?? '', 'Chave de variável de ambiente', 64);
      const value = sanitizeSingleLine(e.value ?? '', `Valor de ${key}`, 256);
      if (!ENV_KEY_REGEX.test(key)) {
        throw new LxcValidationError(`Nome de variável de ambiente inválido ("${key}").`);
      }
      return {
        id: typeof e.id === 'string' && e.id ? e.id : crypto.randomUUID(),
        key,
        value,
      };
    });

  const rawCustoms = Array.isArray(payload.customParams) ? payload.customParams : [];
  const customParams: LxcCustomParam[] = rawCustoms
    .filter((p) => p && (p.key?.trim() || p.value?.trim()))
    .map((p) => {
      const key = sanitizeSingleLine(p.key ?? '', 'Chave LXC', 80).toLowerCase();
      const value = sanitizeSingleLine(p.value ?? '', `Valor de ${key}`, 256);
      if (!CUSTOM_LXC_KEY_REGEX.test(key)) {
        throw new LxcValidationError(
          `Chave LXC inválida ("${key}"). Deve iniciar com "lxc." e conter apenas letras, números, ponto, hífen ou sublinhado.`
        );
      }
      if (isBlockedLxcConfigKey(key)) {
        throw new LxcValidationError(
          `A chave "${key}" é gerenciada diretamente pelo sistema ou bloqueada por segurança.`,
          403
        );
      }
      if (MANAGED_LEGACY_KEYS.has(key)) {
        throw new LxcValidationError(
          `A chave "${key}" já possui campo dedicado nas abas acima; edite-a diretamente na aba correspondente.`
        );
      }
      return {
        id: typeof p.id === 'string' && p.id ? p.id : crypto.randomUUID(),
        key,
        value,
      };
    });

  return {
    name,
    hostname,
    image,
    architecture,
    autostart: Boolean(payload.autostart),
    startOrder,
    startDelay,
    startGroup,
    ttyMax,
    ptyMax,
    logLevel: rawLogLevel,
    consoleLogfile,
    cpuLimit: cpuParsed.label,
    cpuWeight,
    cpusetCpus,
    memoryLimit: memParsed.label,
    swapLimit: swapParsed.label,
    ioWeight,
    pidsMax,
    rootfsOptions,
    expandDiskGb,
    netType,
    bridge,
    netName,
    netFlags,
    hwaddr,
    mtu,
    useStaticIp,
    ipv4Cidr,
    gateway,
    dns,
    applyGuestNetwork: Boolean(payload.applyGuestNetwork),
    apparmorProfile,
    allowNesting,
    mountAuto,
    capDrop,
    mountEntries,
    environmentVars,
    customParams,
    restartIfRunning: Boolean(payload.restartIfRunning),
  };
}

function inspectHostNetInterfacesForStart(): { bridges: string[]; others: string[] } {
  const bridges: string[] = [];
  const others: string[] = [];
  try {
    if (!fs.existsSync('/sys/class/net')) return { bridges, others };
    for (const entry of fs.readdirSync('/sys/class/net')) {
      if (!entry || entry === 'lo') continue;
      if (fs.existsSync(path.join('/sys/class/net', entry, 'bridge'))) {
        bridges.push(entry);
      } else if (!entry.startsWith('veth') && !entry.startsWith('docker')) {
        others.push(entry);
      }
    }
  } catch {
    // ignore sysfs read errors
  }
  return { bridges: bridges.sort(), others: others.sort() };
}

const SAFE_LOOP_FS_MODULES = ['ext4', 'xfs', 'btrfs'] as const;
const ALLOWED_FS_TYPE_REGEX = /^(ext2|ext3|ext4|xfs|btrfs|f2fs)$/;
const LOOP_MOUNT_FAILURE_REGEX =
  /lxc_mount_rootfs|Failed to mount rootfs|Failed to determine FSType|loop_mount/i;

function resolveLoopRootfsImagePath(ctDir: string, rootfsPathRaw: string): string | null {
  const trimmed = rootfsPathRaw.trim();
  if (trimmed.toLowerCase().startsWith('loop:')) {
    const candidate = trimmed.slice(5).trim();
    if (candidate) {
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return candidate;
        }
      } catch {
        // ignore stat errors
      }
    }
  }
  const defaultRootdev = path.join(ctDir, 'rootdev');
  try {
    if (fs.existsSync(defaultRootdev) && fs.statSync(defaultRootdev).isFile()) {
      return defaultRootdev;
    }
  } catch {
    // ignore stat errors
  }
  return null;
}

async function detectBlockDeviceFsType(imagePath: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('blkid', ['-o', 'value', '-s', 'TYPE', imagePath], {
      timeout: 5000,
      env: getSystemExecEnv(),
    });
    const fsType = stdout.trim().toLowerCase();
    return ALLOWED_FS_TYPE_REGEX.test(fsType) ? fsType : null;
  } catch {
    return null;
  }
}

async function loadKernelModuleQuiet(moduleName: string): Promise<boolean> {
  try {
    await execFileAsync('modprobe', [moduleName], {
      timeout: 5000,
      env: getSystemExecEnv(),
    });
    return true;
  } catch {
    return false;
  }
}

function getMountedBlockDevices(): Set<string> {
  const mounted = new Set<string>();
  try {
    const raw = fs.readFileSync('/proc/mounts', 'utf-8');
    for (const line of raw.split('\n')) {
      const dev = line.trim().split(/\s+/)[0];
      if (dev) mounted.add(dev);
    }
  } catch {
    // ignore /proc/mounts read errors
  }
  return mounted;
}

async function detachUnmountedStaleLoopDevices(imagePath: string): Promise<string[]> {
  const detached: string[] = [];
  try {
    const { stdout } = await execFileAsync('losetup', ['-j', imagePath], {
      timeout: 5000,
      env: getSystemExecEnv(),
    });
    const mountedDevs = getMountedBlockDevices();
    for (const rawLine of stdout.split('\n')) {
      const dev = rawLine.split(':')[0]?.trim();
      if (!dev || !/^\/dev\/loop\d+$/.test(dev)) continue;
      if (mountedDevs.has(dev)) continue;
      await execFileAsync('losetup', ['-d', dev], {
        timeout: 5000,
        env: getSystemExecEnv(),
      })
        .then(() => {
          detached.push(dev);
        })
        .catch(() => {});
    }
  } catch {
    // losetup -j failed or no loop devices attached
  }
  return detached;
}

async function prepareLoopRootfsForStart(
  name: string,
  imagePath: string
): Promise<{ detectedFsType: string | null }> {
  await loadKernelModuleQuiet('loop');

  const detectedFsType = await detectBlockDeviceFsType(imagePath);
  if (detectedFsType) {
    await loadKernelModuleQuiet(detectedFsType);
  } else {
    for (const fsMod of SAFE_LOOP_FS_MODULES) {
      await loadKernelModuleQuiet(fsMod);
    }
  }

  await execFileAsync('udevadm', ['settle', '--timeout=3'], {
    timeout: 4000,
    env: getSystemExecEnv(),
  }).catch(() => {});

  // Touch /dev/loop-control so loop device nodes are instantiated before lxc-start runs
  await execFileAsync('losetup', ['-f'], {
    timeout: 5000,
    env: getSystemExecEnv(),
  }).catch(() => {});

  const detached = await detachUnmountedStaleLoopDevices(imagePath);
  if (detached.length > 0) {
    systemLogService.record({
      level: 'info',
      category: 'lxc',
      source: 'lxcService.prepareLoopRootfsForStart',
      message: `Dispositivos loop órfãos liberados antes de iniciar "${name}": ${detached.join(', ')}.`,
      details: { name, imagePath, detached, detectedFsType },
    });
  }

  return { detectedFsType };
}

async function warmupLoopImageMount(
  name: string,
  imagePath: string,
  detectedFsType: string | null
): Promise<boolean> {
  const mountTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lxc-loop-warmup-'));
  try {
    const mountArgs = detectedFsType
      ? ['-t', detectedFsType, '-o', 'loop', imagePath, mountTmp]
      : ['-o', 'loop', imagePath, mountTmp];
    await runLxcCommand('mount-loop-warmup', 'mount', mountArgs, 15000, 'debug');
    await execFileAsync('sync', [], { timeout: 10000, env: getSystemExecEnv() }).catch(() => {});
    await runLxcCommand('umount-loop-warmup', 'umount', [mountTmp], 15000, 'debug');
    await detachUnmountedStaleLoopDevices(imagePath);
    systemLogService.record({
      level: 'info',
      category: 'lxc',
      source: 'lxcService.warmupLoopImageMount',
      message: `Montagem temporária de recuperação executada para "${name}" (${detectedFsType ?? 'auto'}). Tentando iniciar novamente.`,
      details: { name, imagePath, detectedFsType },
    });
    return true;
  } catch (err) {
    await execFileAsync('umount', [mountTmp], {
      timeout: 8000,
      env: getSystemExecEnv(),
    }).catch(() => {});
    systemLogService.record({
      level: 'warn',
      category: 'lxc',
      source: 'lxcService.warmupLoopImageMount',
      message: `Falha na montagem de recuperação do rootdev de "${name}": ${
        err instanceof Error ? err.message : String(err)
      }`,
      details: { name, imagePath, detectedFsType },
    });
    return false;
  } finally {
    try {
      if (fs.existsSync(mountTmp)) {
        fs.rmSync(mountTmp, { recursive: true, force: true });
      }
    } catch {
      // ignore temp dir cleanup error
    }
  }
}

async function executeLxcStartAttempt(
  lxcBaseDir: string,
  name: string
): Promise<{ ok: true } | { ok: false; err: unknown; detailedReasons: string[]; fullStartLog: string }> {
  const startLogFile = path.join(
    os.tmpdir(),
    `lxc-start-${name}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.log`
  );

  try {
    await runLxcCommand(
      'lxc-start',
      'lxc-start',
      ['-P', lxcBaseDir, '-n', name, '-d', '-o', startLogFile, '-l', 'WARN'],
      15000,
      'info'
    );
    return { ok: true };
  } catch (err) {
    let detailedReasons: string[] = [];
    let fullStartLog = '';
    try {
      if (fs.existsSync(startLogFile)) {
        fullStartLog = fs.readFileSync(startLogFile, 'utf-8').trim();
        detailedReasons = fullStartLog
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(
            (l) =>
              /\b(ERROR|FATAL|CRIT)\b/.test(l) &&
              !l.includes('wait_on_daemonized_start') &&
              !l.includes('lxc_start_main')
          )
          .slice(-6);
      }
    } catch {
      // ignore temp log read error
    }
    return { ok: false, err, detailedReasons, fullStartLog };
  } finally {
    try {
      if (fs.existsSync(startLogFile)) fs.unlinkSync(startLogFile);
    } catch {
      // ignore cleanup error
    }
  }
}

async function startLxcLegacyContainer(lxcBaseDir: string, name: string): Promise<void> {
  const ctDir = path.join(lxcBaseDir, name);
  const configPath = path.join(ctDir, 'config');
  let loopImagePath: string | null = null;
  let detectedLoopFsType: string | null = null;

  if (isRunningAsRoot() && fs.existsSync(configPath)) {
    ensureContainerLogDirectory();
    const raw = fs.readFileSync(configPath, 'utf-8');
    let netType = '';
    let netLink = '';
    let rootfsPath = '';
    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq === -1) continue;
      const key = line.slice(0, eq).trim();
      const val = line.slice(eq + 1).trim();
      if (key === 'lxc.net.0.type') netType = val.toLowerCase();
      if (key === 'lxc.net.0.link') netLink = val;
      if (key === 'lxc.rootfs.path') rootfsPath = val;
      if ((key === 'lxc.console.logfile' || key === 'lxc.log.file') && val) {
        ensureContainerLogDirectory(val);
      }
    }

    loopImagePath = resolveLoopRootfsImagePath(ctDir, rootfsPath);
    if (loopImagePath) {
      const prep = await prepareLoopRootfsForStart(name, loopImagePath);
      detectedLoopFsType = prep.detectedFsType;
    }

    if ((netType === 'veth' || netType === 'macvlan') && netLink && BRIDGE_NAME_REGEX.test(netLink)) {
      const sysIfaceDir = path.join('/sys/class/net', netLink);
      if (!fs.existsSync(sysIfaceDir)) {
        const { bridges, others } = inspectHostNetInterfacesForStart();
        const hintParts: string[] = [];
        if (bridges.length > 0) hintParts.push(`bridges existentes: ${bridges.join(', ')}`);
        if (others.length > 0) hintParts.push(`interfaces físicas: ${others.join(', ')}`);
        const hint = hintParts.length > 0 ? ` (${hintParts.join(' · ')})` : '';
        const msg =
          netType === 'veth'
            ? `Não foi possível iniciar "${name}": a bridge "${netLink}" não existe neste servidor${hint}. Crie a bridge em "Contêineres LXC → Bridge & Macvlan" ou edite a rede do contêiner para Macvlan.`
            : `Não foi possível iniciar "${name}": a interface pai Macvlan "${netLink}" não existe neste servidor${hint}.`;
        systemLogService.record({
          level: 'error',
          category: 'lxc',
          source: 'lxcService.startContainer',
          message: msg,
          details: { name, netType, netLink, bridges, others },
        });
        logService.recordLifecycleEvent(name, 'stderr', `[lxc-start] ${msg}`);
        throw new LxcValidationError(msg, 400);
      }

      if (netType === 'macvlan') {
        await execFileAsync('modprobe', ['macvlan'], {
          timeout: 5000,
          env: getSystemExecEnv(),
        }).catch(() => {});
      }

      try {
        const operstate = fs.readFileSync(path.join(sysIfaceDir, 'operstate'), 'utf-8').trim().toLowerCase();
        if (operstate === 'down') {
          await execFileAsync('ip', ['link', 'set', netLink, 'up'], {
            timeout: 5000,
            env: getSystemExecEnv(),
          }).catch(() => {});
        }
      } catch {
        // ignore operstate read errors
      }
    }
  }

  let attempt = await executeLxcStartAttempt(lxcBaseDir, name);

  // If lxc_mount_rootfs fails on a loop rootdev (e.g. after reboot before FS/loop warm-up or dirty journal),
  // perform a clean mount+umount warm-up (which loads FS module into /proc/filesystems & replays journal) and retry once.
  if (!attempt.ok && isRunningAsRoot() && loopImagePath) {
    const combinedFailure = `${attempt.fullStartLog} ${attempt.detailedReasons.join(' ')}`;
    if (LOOP_MOUNT_FAILURE_REGEX.test(combinedFailure)) {
      logService.recordLifecycleEvent(
        name,
        'system',
        `[lxc-start] Falha ao montar rootdev loop. Executando preparação automática do módulo/sistema de arquivos (${detectedLoopFsType ?? 'auto'}) e tentando novamente...`
      );
      const warmed = await warmupLoopImageMount(name, loopImagePath, detectedLoopFsType);
      if (warmed) {
        attempt = await executeLxcStartAttempt(lxcBaseDir, name);
      }
    }
  }

  if (!attempt.ok) {
    const { err, detailedReasons, fullStartLog } = attempt;
    if (fullStartLog) {
      systemLogService.record({
        level: 'error',
        category: 'lxc',
        source: 'lxcService.startContainer',
        message: `Detalhes internos de falha ao iniciar "${name}": ${
          detailedReasons[0] || fullStartLog.slice(0, 300)
        }`,
        details: { name, lxcStartLog: fullStartLog.slice(0, 4000) },
      });
      logService.recordLifecycleEvent(
        name,
        'stderr',
        `[lxc-start] Falha ao iniciar:\n${(detailedReasons.length > 0 ? detailedReasons : fullStartLog.split('\n').slice(-10)).join('\n')}`
      );
    }

    if (detailedReasons.length > 0) {
      throw new LxcValidationError(
        `Falha ao iniciar o contêiner "${name}": ${detailedReasons.join(' | ').slice(0, 600)}`,
        500
      );
    }
    throw err;
  }
}

export const lxcService = {
  async ensureHostLoopSupport(): Promise<void> {
    if (!isRunningAsRoot() || detectDriver() !== 'lxc-legacy-cli') {
      return;
    }

    const loadedModules: string[] = [];
    for (const mod of ['loop', ...SAFE_LOOP_FS_MODULES]) {
      const ok = await loadKernelModuleQuiet(mod);
      if (ok) {
        loadedModules.push(mod);
      }
    }

    await execFileAsync('losetup', ['-f'], {
      timeout: 5000,
      env: getSystemExecEnv(),
    }).catch(() => {});

    // Persist available loop & filesystem modules so Debian loads them early on every reboot
    const modulesLoadDir = '/etc/modules-load.d';
    if (loadedModules.length > 0 && fs.existsSync(modulesLoadDir)) {
      const confPath = path.join(modulesLoadDir, 'gerenciador-lxc-storage.conf');
      const desired =
        '# Modulos de disco virtual (loop) e sistemas de arquivos para conteineres LXC\n' +
        loadedModules.join('\n') +
        '\n';
      try {
        const current = fs.existsSync(confPath) ? fs.readFileSync(confPath, 'utf-8') : '';
        if (current !== desired) {
          fs.writeFileSync(confPath, desired, { encoding: 'utf-8', mode: 0o644 });
        }
      } catch {
        // Ignore read-only /etc environments
      }
    }
  },
  async listDistros(): Promise<LxcDistroOption[]> {
    const templateBin = '/usr/share/lxc/templates/lxc-download';
    const hostArch = getHostLxcArch();

    if (fs.existsSync(templateBin)) {
      try {
        const { stdout } = await execFileAsync(
          templateBin,
          ['--list', '--arch', hostArch],
          { timeout: 15000 }
        );
        const options: LxcDistroOption[] = [];
        for (const rawLine of stdout.split('\n')) {
          const line = rawLine.trim();
          if (!line || line.startsWith('-') || line.startsWith('DIST')) continue;
          const parts = line.split(/\s+/);
          const distro = parts[0];
          const release = parts[1];
          const arch = parts[2];
          const variant = parts[3] || 'default';
          if (distro && release && arch === hostArch) {
            options.push({
              id: `${distro}|${release}|${variant}`,
              distro,
              release,
              arch,
              variant,
              label: `${distro} ${release} (${variant})`,
            });
          }
        }
        if (options.length > 0) return options;
      } catch {
        // fallback to curated distros
      }
    }

    return CURATED_DISTROS;
  },

  async getNetworkDefaults(): Promise<NetworkDefaultsResponse> {
    let containers: LxcContainer[] = [];
    try {
      const list = await this.listContainers();
      containers = list.containers;
    } catch {
      containers = [];
    }

    let bridge = 'br0';
    let gateway = '192.168.1.1';
    let baseIp = '192.168.1.100';
    let prefix = 24;

    try {
      const { stdout: routeOut } = await execFileAsync(
        'ip',
        ['route', 'show', 'default'],
        { timeout: 3000, env: getSystemExecEnv() }
      );
      const defaultLine = routeOut
        .split('\n')
        .find((line) => line.includes('default')) ?? '';
      const tokens = defaultLine.trim().split(/\s+/);
      const viaIdx = tokens.indexOf('via');
      const devIdx = tokens.indexOf('dev');
      if (viaIdx >= 0 && tokens[viaIdx + 1]) {
        gateway = tokens[viaIdx + 1];
      }
      const iface = devIdx >= 0 && tokens[devIdx + 1] ? tokens[devIdx + 1] : 'br0';

      try {
        const { stdout: addrOut } = await execFileAsync(
          'ip',
          ['-4', '-o', 'addr', 'show', 'dev', iface],
          { timeout: 3000, env: getSystemExecEnv() }
        );
        const cidrMatch = addrOut.match(/inet\s+(\d+\.\d+\.\d+\.\d+)\/(\d+)/);
        if (cidrMatch?.[1] && cidrMatch?.[2]) {
          const ip = cidrMatch[1];
          const pfx = Number(cidrMatch[2]);
          const isLinkLocal = ip.startsWith('169.254.') || ip.startsWith('127.');
          if (!isLinkLocal && Number.isInteger(pfx) && pfx >= 8 && pfx <= 30) {
            const octets = ip.split('.');
            baseIp = `${octets[0]}.${octets[1]}.${octets[2]}.100`;
            prefix = pfx;
          }
        }
      } catch {
        // keep fallback CIDR
      }

      bridge = iface.startsWith('br') ? iface : 'br0';
    } catch {
      // keep fallback network values
    }

    const suggested = ipPoolService.suggestUnusedIp(containers, baseIp, prefix);
    return {
      bridge: suggested.bridge ?? bridge,
      suggestedIpCidr: suggested.suggestedIpCidr,
      gateway: suggested.gateway ?? gateway,
      dns: suggested.dns ?? suggested.gateway ?? gateway,
    };
  },

  getDriverInfo(): { driver: LxcDriverMode; driverLabel: string } {
    const driver = detectDriver();
    return {
      driver,
      driverLabel: getDriverLabel(driver),
    };
  },

  async listContainers(): Promise<ContainersListResponse> {
    const driver = detectDriver();

    if (driver === 'lxc-legacy-cli') {
      const lxcBaseDir = getConfiguredLxcBaseDir();
      try {
        const { stdout } = await runLxcCommand(
          'lxcService.listContainers',
          'lxc-ls',
          ['-P', lxcBaseDir, '-f', '-F', 'NAME,STATE,IPV4,AUTOSTART'],
          8000,
          'debug'
        );
        const containers = parseLegacyLxcLsOutput(stdout);
        const listedNames = new Set(containers.map((c) => c.name));

        // Reconcile against disk directories containing a config file so containers never go invisible
        if (fs.existsSync(lxcBaseDir)) {
          try {
            const diskEntries = fs.readdirSync(lxcBaseDir, { withFileTypes: true });
            const missingOnLs: string[] = [];
            for (const ent of diskEntries) {
              if (!ent.isDirectory()) continue;
              if (!CONTAINER_NAME_REGEX.test(ent.name)) continue;
              if (listedNames.has(ent.name)) continue;
              const cfgFile = path.join(lxcBaseDir, ent.name, 'config');
              if (fs.existsSync(cfgFile)) {
                missingOnLs.push(ent.name);
                containers.push(buildContainerFromDisk(ent.name, 'STOPPED'));
              }
            }
            if (missingOnLs.length > 0) {
              systemLogService.record({
                level: 'warn',
                category: 'lxc',
                source: 'lxcService.listContainers',
                message: `lxc-ls não retornou ${missingOnLs.length} contêiner(es) presente(s) em ${lxcBaseDir}; reconciliado diretamente pelo disco.`,
                details: {
                  lxcBaseDir,
                  missingOnLs,
                  listedByLxcLs: Array.from(listedNames),
                },
              });
            }
          } catch (scanErr) {
            systemLogService.record({
              level: 'warn',
              category: 'lxc',
              source: 'lxcService.listContainers',
              message: `Não foi possível inspecionar diretório ${lxcBaseDir}: ${
                scanErr instanceof Error ? scanErr.message : String(scanErr)
              }`,
            });
          }
        }

        return {
          driver,
          driverLabel: getDriverLabel(driver),
          containers,
        };
      } catch (err) {
        systemLogService.record({
          level: 'warn',
          category: 'lxc',
          source: 'lxcService.listContainers',
          message: `Falha ao listar via lxc-ls (${lxcBaseDir}); aplicando fallback: ${
            err instanceof Error ? err.message : String(err)
          }`,
        });
      }
    }

    if (driver === 'incus-lxd-cli') {
      try {
        const { stdout } = await execFileAsync('lxc', ['list', '--format', 'json'], {
          timeout: 8000,
        });
        const rawList = JSON.parse(stdout) as RawLxdEntry[];
        const containers: LxcContainer[] = rawList.map((entry) => ({
          name: entry.name ?? 'sem-nome',
          state: mapStatus(entry.status),
          image: entry.config?.['image.description'] ?? entry.config?.['image.os'] ?? 'lxc-image',
          ipv4: extractLxdIpv4(entry),
          bridge: 'lxdbr0',
          gateway: null,
          dns: null,
          architecture: entry.architecture ?? 'amd64',
          cpuLimit: entry.config?.['limits.cpu'] ? `${entry.config['limits.cpu']} vCPU` : 'Ilimitado',
          memoryLimit: entry.config?.['limits.memory'] ?? 'Ilimitado',
          swapLimit: 'Padrão',
          diskQuota: entry.devices?.root?.size ?? 'Ilimitado',
          filesystem: 'ext4',
          backingStore: 'dir',
          autostart: entry.config?.['boot.autostart'] === 'true',
          createdAt: entry.created_at ?? new Date().toISOString(),
          lastActionAt: new Date().toISOString(),
        }));
        return {
          driver,
          driverLabel: getDriverLabel(driver),
          containers,
        };
      } catch {
        // Fallback cleanly if lxc daemon socket is inaccessible
      }
    }

    const containers = readLocalState();
    return {
      driver: 'sandbox-store',
      driverLabel: getDriverLabel('sandbox-store'),
      containers,
    };
  },

  async startContainer(rawName: string): Promise<LxcContainer> {
    const name = validateContainerName(rawName);
    const driver = detectDriver();

    if (driver === 'lxc-legacy-cli') {
      const lxcBaseDir = getConfiguredLxcBaseDir();
      try {
        await startLxcLegacyContainer(lxcBaseDir, name);
        logService.recordLifecycleEvent(
          name,
          'stdout',
          `[lxc-start] Contêiner ${name} iniciado via Debian 13 LXC.`
        );
        const list = await this.listContainers();
        const found = list.containers.find((c) => c.name === name);
        if (found) return found;
      } catch (err) {
        if (err instanceof LxcValidationError) {
          throw err;
        }
        if (isRunningAsRoot()) {
          const e = err as { stderr?: string; message?: string };
          const detail = e.stderr?.trim() || e.message || String(err);
          throw new LxcValidationError(
            `Falha ao iniciar o contêiner "${name}": ${detail.slice(0, 600)}`,
            500
          );
        }
        // Fallback when running without root/host LXC access
      }
    }

    if (driver === 'incus-lxd-cli') {
      try {
        await execFileAsync('lxc', ['start', name], { timeout: 15000 });
        logService.recordLifecycleEvent(name, 'stdout', `[lxc] Contêiner ${name} iniciado.`);
        const list = await this.listContainers();
        const found = list.containers.find((c) => c.name === name);
        if (found) return found;
      } catch {
        // Fallback when daemon is unreachable
      }
    }

    const containers = readLocalState();
    const target = containers.find((c) => c.name === name);
    if (!target) {
      throw new LxcValidationError(`Contêiner "${name}" não encontrado.`, 404);
    }

    target.state = 'RUNNING';
    target.ipv4 = target.ipv4 ?? generatePrivateIp(containers);
    target.lastActionAt = new Date().toISOString();
    writeLocalState(containers);
    logService.recordLifecycleEvent(
      name,
      'stdout',
      `[systemd] Contêiner ${name} iniciado (${target.ipv4 ?? 'sem IP'} · bridge ${target.bridge}).`,
      'console'
    );
    return target;
  },

  async stopContainer(rawName: string): Promise<LxcContainer> {
    const name = validateContainerName(rawName);
    const driver = detectDriver();

    if (driver === 'lxc-legacy-cli') {
      const lxcBaseDir = getConfiguredLxcBaseDir();
      try {
        await runLxcCommand('lxc-stop', 'lxc-stop', ['-P', lxcBaseDir, '-n', name], 15000, 'info');
        logService.recordLifecycleEvent(
          name,
          'system',
          `[lxc-stop] Contêiner ${name} encerrado.`
        );
        const list = await this.listContainers();
        const found = list.containers.find((c) => c.name === name);
        if (found) return found;
      } catch (err) {
        if (isRunningAsRoot()) {
          const e = err as { stderr?: string; message?: string };
          const detail = e.stderr?.trim() || e.message || String(err);
          throw new LxcValidationError(
            `Falha ao parar o contêiner "${name}": ${detail.slice(0, 320)}`,
            500
          );
        }
        // Fallback when running without root/host LXC access
      }
    }

    if (driver === 'incus-lxd-cli') {
      try {
        await execFileAsync('lxc', ['stop', name], { timeout: 15000 });
        logService.recordLifecycleEvent(name, 'system', `[lxc] Contêiner ${name} parado.`);
        const list = await this.listContainers();
        const found = list.containers.find((c) => c.name === name);
        if (found) return found;
      } catch {
        // Fallback when daemon is unreachable
      }
    }

    const containers = readLocalState();
    const target = containers.find((c) => c.name === name);
    if (!target) {
      throw new LxcValidationError(`Contêiner "${name}" não encontrado.`, 404);
    }

    target.state = 'STOPPED';
    target.lastActionAt = new Date().toISOString();
    writeLocalState(containers);
    logService.recordLifecycleEvent(
      name,
      'stderr',
      `[systemd] Sinal SIGTERM enviado: contêiner ${name} parado com segurança.`,
      'console'
    );
    return target;
  },

  async restartContainer(rawName: string): Promise<LxcContainer> {
    const name = validateContainerName(rawName);
    const driver = detectDriver();

    if (driver === 'lxc-legacy-cli') {
      const lxcBaseDir = getConfiguredLxcBaseDir();
      try {
        await runLxcCommand('lxc-stop', 'lxc-stop', ['-P', lxcBaseDir, '-n', name], 15000, 'info');
        await startLxcLegacyContainer(lxcBaseDir, name);
        logService.recordLifecycleEvent(
          name,
          'stdout',
          `[lxc-restart] Contêiner ${name} reiniciado.`
        );
        const list = await this.listContainers();
        const found = list.containers.find((c) => c.name === name);
        if (found) return found;
      } catch (err) {
        if (isRunningAsRoot()) {
          const e = err as { stderr?: string; message?: string };
          const detail = e.stderr?.trim() || e.message || String(err);
          throw new LxcValidationError(
            `Falha ao reiniciar o contêiner "${name}": ${detail.slice(0, 320)}`,
            500
          );
        }
        // Fallback when running without root/host LXC access
      }
    }

    if (driver === 'incus-lxd-cli') {
      try {
        await execFileAsync('lxc', ['restart', name], { timeout: 15000 });
        logService.recordLifecycleEvent(name, 'stdout', `[lxc] Contêiner ${name} reiniciado.`);
        const list = await this.listContainers();
        const found = list.containers.find((c) => c.name === name);
        if (found) return found;
      } catch {
        // Fallback when daemon is unreachable
      }
    }

    const containers = readLocalState();
    const target = containers.find((c) => c.name === name);
    if (!target) {
      throw new LxcValidationError(`Contêiner "${name}" não encontrado.`, 404);
    }

    target.state = 'RUNNING';
    target.ipv4 = target.ipv4 ?? generatePrivateIp(containers);
    target.lastActionAt = new Date().toISOString();
    writeLocalState(containers);
    logService.recordLifecycleEvent(
      name,
      'stdout',
      `[systemd] Contêiner ${name} reiniciado (${target.ipv4 ?? 'sem IP'} · cgroups v2 ${target.cpuLimit} / ${target.memoryLimit}).`,
      'console'
    );
    return target;
  },

  async createContainer(payload: CreateContainerPayload): Promise<LxcContainer> {
    const name = validateContainerName(payload.name ?? '');
    const image = (payload.image ?? '').trim();
    if (!image || image.length > 80 || !/^[a-zA-Z0-9._:|/-]+$/.test(image)) {
      throw new LxcValidationError(
        'Imagem inválida. Exemplo válido: debian:trixie, ubuntu:noble ou alpine:3.20.'
      );
    }

    const cpuCount = parseCpuCount(payload.cpuLimit);
    const cpuLimit = `${cpuCount} vCPU`;
    const ram = parseMemoryMbToBytes(payload.memoryLimit, '1024 MB', false);
    const swap = parseMemoryMbToBytes(payload.swapLimit, '512 MB', true);
    const { display: diskQuota, cliSize } = parseDiskQuota(payload.diskQuota);
    const filesystem = parseFilesystem(payload.filesystem);
    const backingStore = parseBackingStore(payload.backingStore, filesystem);
    const network = validateNetworkFields(payload);
    const autostart = Boolean(payload.autostart);
    const startAfterCreate = payload.startAfterCreate !== false;

    const existingList = await this.listContainers();
    if (existingList.containers.some((c) => c.name === name)) {
      throw new LxcValidationError(`Já existe um contêiner chamado "${name}".`, 409);
    }
    if (network.ipv4Cidr) {
      try {
        ipPoolService.assertIpAvailableForContainer(network.ipv4Cidr, existingList.containers, {
          bridge: network.bridge,
        });
      } catch (err) {
        if (err instanceof IpPoolValidationError) {
          throw new LxcValidationError(err.message, err.statusCode);
        }
        throw err;
      }
    }

    const driver = detectDriver();

    if (driver === 'lxc-legacy-cli') {
      const lxcBaseDir = getConfiguredLxcBaseDir();
      try {
        const { distro, release, variant } = parseImageRef(image);
        const hostArch = getHostLxcArch();
        const cachedDir = path.join(
          '/var/cache/lxc/download',
          distro,
          release,
          hostArch,
          variant
        );
        const hasLocalCache =
          fs.existsSync(path.join(cachedDir, 'rootfs.tar.xz')) &&
          fs.existsSync(path.join(cachedDir, 'meta.tar.xz'));

        const templateArgs = [
          '-t',
          'download',
          '--',
          '-d',
          distro,
          '-r',
          release,
          '-a',
          hostArch,
          '--variant',
          variant,
        ];
        if (hasLocalCache) {
          templateArgs.push('--force-cache');
        }

        const args = ['-P', lxcBaseDir, '-n', name, '-B', backingStore];
        if (backingStore === 'loop' || backingStore === 'lvm') {
          args.push('--fssize', cliSize);
          if (filesystem !== 'dir') {
            args.push('--fstype', filesystem);
          }
        }
        args.push(...templateArgs);

        systemLogService.record({
          level: 'info',
          category: 'lxc',
          source: 'lxcService.createContainer',
          message: `Iniciando criação do contêiner LXC "${name}" (${distro}:${release}/${hostArch}, backing=${backingStore}, cacheLocal=${hasLocalCache}).`,
          details: { name, distro, release, hostArch, variant, backingStore, filesystem, cliSize, lxcBaseDir, hasLocalCache },
        });

        if (backingStore === 'loop') {
          // Ensure kernel loop and filesystem modules are loaded before lxc-create probes /proc/filesystems
          await execFileAsync('modprobe', ['loop'], { timeout: 5000, env: getSystemExecEnv() }).catch(() => {});
          if (filesystem !== 'dir') {
            await execFileAsync('modprobe', [filesystem], { timeout: 5000, env: getSystemExecEnv() }).catch(() => {});
          }
        }

        const ctDir = resolveContainerDir(name);
        try {
          await runLxcCommand(
            'lxc-create',
            'lxc-create',
            args,
            hasLocalCache ? 90000 : 180000,
            'info'
          );
        } catch (createErr) {
          const ce = createErr as { stderr?: string; message?: string };
          const errText = `${ce.stderr || ''} ${ce.message || ''}`;
          const isLoopFsTypeBug =
            backingStore === 'loop' &&
            filesystem !== 'dir' &&
            /Failed to determine FSType|loop_mount|Failed to mount rootfs/i.test(errText);

          if (!isLoopFsTypeBug) {
            throw createErr;
          }

          systemLogService.record({
            level: 'warn',
            category: 'lxc',
            source: 'lxcService.createContainer',
            message: `lxc-create -B loop falhou com erro de detecção de FSType no loop device (bug conhecido no LXC 6.0.4). Executando criação alternativa com -B dir + formatação explícita (${filesystem}) do rootdev.`,
            details: { name, cliSize, filesystem, lxcBaseDir },
          });

          // Clean partial failed container directory before recreating cleanly
          await execFileAsync('lxc-destroy', ['-P', lxcBaseDir, '-n', name, '-f'], {
            timeout: 15000,
            env: getSystemExecEnv(),
          }).catch(() => {});
          if (fs.existsSync(ctDir)) {
            fs.rmSync(ctDir, { recursive: true, force: true });
          }

          // Step A: Create container with -B dir (never hits loop_mount during template extract)
          const dirArgs = ['-P', lxcBaseDir, '-n', name, '-B', 'dir', ...templateArgs];
          await runLxcCommand(
            'lxc-create (fallback-dir)',
            'lxc-create',
            dirArgs,
            hasLocalCache ? 90000 : 180000,
            'info'
          );

          // Step B: Allocate sparse rootdev, format explicitly with non-interactive force flag, copy rootfs
          const rootdevImg = path.join(ctDir, 'rootdev');
          const rootfsDir = path.join(ctDir, 'rootfs');
          const mountTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lxc-loop-build-'));
          try {
            await runLxcCommand('truncate-rootdev', 'truncate', ['-s', cliSize, rootdevImg], 15000, 'debug');

            const mkfsCmd =
              filesystem === 'xfs'
                ? { bin: 'mkfs.xfs', args: ['-f', '-q', rootdevImg] }
                : filesystem === 'btrfs'
                  ? { bin: 'mkfs.btrfs', args: ['-f', '-q', rootdevImg] }
                  : { bin: 'mkfs.ext4', args: ['-F', '-q', rootdevImg] };

            await runLxcCommand(`mkfs.${filesystem}`, mkfsCmd.bin, mkfsCmd.args, 60000, 'info');

            await runLxcCommand(
              'mount-loop-build',
              'mount',
              ['-t', filesystem, '-o', 'loop', rootdevImg, mountTmp],
              15000,
              'debug'
            );

            await runLxcCommand(
              'copy-rootfs-to-loop',
              'cp',
              ['-a', `${rootfsDir}/.`, `${mountTmp}/`],
              120000,
              'debug'
            );

            await execFileAsync('sync', [], { timeout: 15000, env: getSystemExecEnv() }).catch(() => {});
            await runLxcCommand('umount-loop-build', 'umount', [mountTmp], 15000, 'debug');
          } catch (loopBuildErr) {
            await execFileAsync('umount', [mountTmp], { timeout: 10000, env: getSystemExecEnv() }).catch(() => {});
            fs.rmSync(mountTmp, { recursive: true, force: true });
            await execFileAsync('lxc-destroy', ['-P', lxcBaseDir, '-n', name, '-f'], {
              timeout: 15000,
              env: getSystemExecEnv(),
            }).catch(() => {});
            if (fs.existsSync(ctDir)) {
              fs.rmSync(ctDir, { recursive: true, force: true });
            }
            throw loopBuildErr;
          } finally {
            if (fs.existsSync(mountTmp)) {
              fs.rmSync(mountTmp, { recursive: true, force: true });
            }
          }

          // Step C: Remove dir rootfs and switch lxc.rootfs.path to loop:<rootdev>
          fs.rmSync(rootfsDir, { recursive: true, force: true });
          const cfgPathForLoop = path.join(ctDir, 'config');
          if (fs.existsSync(cfgPathForLoop)) {
            const rawCfg = fs.readFileSync(cfgPathForLoop, 'utf-8');
            const updatedLines = rawCfg
              .split('\n')
              .filter((line) => !line.trim().startsWith('lxc.rootfs.path'));
            updatedLines.unshift(`lxc.rootfs.path = loop:${rootdevImg}`);
            fs.writeFileSync(cfgPathForLoop, updatedLines.join('\n'), 'utf-8');
          }

          systemLogService.record({
            level: 'info',
            category: 'lxc',
            source: 'lxcService.createContainer',
            message: `Disco virtual loop (${cliSize} · ${filesystem}) criado e populado com sucesso para "${name}".`,
            details: { name, rootdevImg, cliSize, filesystem },
          });
        }

        logService.recordLifecycleEvent(
          name,
          'stdout',
          hasLocalCache
            ? `[lxc-create] Contêiner ${name} criado usando imagem em cache local (${distro}:${release}/${hostArch} — download ignorado).`
            : `[lxc-create] Contêiner ${name} criado com download de ${distro}:${release}/${hostArch}.`,
          'console'
        );

        const configPath = path.join(ctDir, 'config');
        const existingConfig = fs.existsSync(configPath)
          ? fs.readFileSync(configPath, 'utf-8')
          : '';
        const cleanedConfig = existingConfig
          .split('\n')
          .filter((line) => !line.includes('lxc.net.0'))
          .join('\n');

        const cpuQuota = cpuCount * 100000;
        const macAddr = generateMacAddress();

        if (network.netType === 'macvlan') {
          await execFileAsync('modprobe', ['macvlan'], {
            timeout: 5000,
            env: getSystemExecEnv(),
          }).catch(() => {});
        }

        const netLines =
          network.netType === 'macvlan'
            ? [
                'lxc.net.0.type = macvlan',
                `lxc.net.0.macvlan.mode = ${network.macvlanMode}`,
                `lxc.net.0.link = ${network.bridge}`,
                'lxc.net.0.flags = up',
                `lxc.net.0.hwaddr = ${macAddr}`,
              ]
            : [
                'lxc.net.0.type = veth',
                `lxc.net.0.link = ${network.bridge}`,
                'lxc.net.0.flags = up',
                `lxc.net.0.hwaddr = ${macAddr}`,
              ];
        if (network.ipv4Cidr && network.gateway) {
          netLines.push(`lxc.net.0.ipv4.address = ${network.ipv4Cidr}`);
          netLines.push(`lxc.net.0.ipv4.gateway = ${network.gateway}`);
        }

        const extraBlock = [
          '',
          '# --- Limites de Hardware (Cgroups v2) ---',
          `lxc.cgroup2.cpu.max = ${cpuQuota} 100000`,
          `lxc.cgroup2.memory.max = ${ram.bytes}`,
          `lxc.cgroup2.memory.swap.max = ${swap.bytes}`,
          '',
          network.netType === 'macvlan' ? '# --- Rede Macvlan ---' : '# --- Rede em Ponte ---',
          ...netLines,
          '',
          '# --- Inicialização Automática ---',
          `lxc.start.auto = ${autostart ? '1' : '0'}`,
          '',
        ].join('\n');

        fs.writeFileSync(configPath, `${cleanedConfig}${extraBlock}`, 'utf-8');

        if (network.ipv4Cidr && network.gateway && network.dns) {
          const rootdevImg = path.join(ctDir, 'rootdev');
          const rootfsDir = path.join(ctDir, 'rootfs');
          if (fs.existsSync(rootdevImg)) {
            const mountTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lxc-net-'));
            try {
              const mountArgs =
                filesystem !== 'dir'
                  ? ['-t', filesystem, '-o', 'loop', rootdevImg, mountTmp]
                  : ['-o', 'loop', rootdevImg, mountTmp];
              await runLxcCommand('mount-loop', 'mount', mountArgs, 10000, 'debug');
              configureGuestNetworkFiles(
                mountTmp,
                network.ipv4Cidr,
                network.gateway,
                network.dns
              );
            } catch (mountErr) {
              systemLogService.record({
                level: 'warn',
                category: 'lxc',
                source: 'lxcService.createContainer',
                message: `Contêiner "${name}" criado, mas falhou ao configurar rede estática no rootdev: ${
                  mountErr instanceof Error ? mountErr.message : String(mountErr)
                }`,
              });
            } finally {
              await execFileAsync('umount', [mountTmp], { timeout: 10000 }).catch(() => {});
              fs.rmSync(mountTmp, { recursive: true, force: true });
            }
          } else if (fs.existsSync(rootfsDir)) {
            configureGuestNetworkFiles(
              rootfsDir,
              network.ipv4Cidr,
              network.gateway,
              network.dns
            );
          }
        }

        if (startAfterCreate) {
          try {
            await startLxcLegacyContainer(lxcBaseDir, name);
          } catch (startErr) {
            const e = startErr as { stderr?: string; message?: string };
            systemLogService.record({
              level: 'error',
              category: 'lxc',
              source: 'lxcService.createContainer',
              message: `Contêiner "${name}" foi criado em ${ctDir}, mas falhou ao iniciar automaticamente: ${
                e.stderr?.trim() || e.message || String(startErr)
              }`,
            });
          }
        }

        const list = await this.listContainers();
        const found = list.containers.find((c) => c.name === name);
        if (found) {
          return {
            ...found,
            image: `${distro}:${release}`,
            bridge: network.bridge,
            gateway: network.gateway,
            dns: network.dns,
            cpuLimit,
            memoryLimit: ram.label,
            swapLimit: swap.label,
            diskQuota: backingStore === 'dir' ? 'Compartilhada' : diskQuota,
            filesystem,
            backingStore,
          };
        }

        systemLogService.record({
          level: 'warn',
          category: 'lxc',
          source: 'lxcService.createContainer',
          message: `Contêiner "${name}" criado, mas não apareceu na consulta imediata de lxc-ls; retornando registro direto do disco.`,
          details: { name, ctDir, configExists: fs.existsSync(configPath) },
        });
        return {
          ...buildContainerFromDisk(name, 'STOPPED'),
          image: `${distro}:${release}`,
          bridge: network.bridge,
          gateway: network.gateway,
          dns: network.dns,
          cpuLimit,
          memoryLimit: ram.label,
          swapLimit: swap.label,
          diskQuota: backingStore === 'dir' ? 'Compartilhada' : diskQuota,
          filesystem,
          backingStore,
        };
      } catch (err) {
        const e = err as { stderr?: string; stdout?: string; message?: string };
        const detail = e.stderr?.trim() || e.message || String(err);
        systemLogService.record({
          level: 'error',
          category: 'lxc',
          source: 'lxcService.createContainer',
          message: `Erro ao criar contêiner LXC "${name}": ${detail}`,
          stderr: e.stderr?.trim(),
          stdout: e.stdout?.trim(),
          details: { name, image, backingStore, filesystem, isRoot: isRunningAsRoot(), lxcBaseDir },
        });
        if (isRunningAsRoot()) {
          throw new LxcValidationError(
            `Falha ao criar contêiner LXC "${name}" no host: ${detail.slice(0, 320)}`,
            500
          );
        }
        // Fallback only when running unprivileged in preview without host LXC access
      }
    }

    if (driver === 'incus-lxd-cli') {
      try {
        await execFileAsync(
          'lxc',
          ['launch', image, name, '--device', `root,size=${cliSize}`],
          { timeout: 30000 }
        );
        const list = await this.listContainers();
        const found = list.containers.find((c) => c.name === name);
        if (found) return found;
      } catch {
        // Fallback when daemon is unreachable
      }
    }

    const containers = readLocalState();
    if (containers.some((c) => c.name === name)) {
      throw new LxcValidationError(`Já existe um contêiner chamado "${name}".`, 409);
    }

    const { distro, release } = parseImageRef(image);
    const now = new Date().toISOString();
    const created: LxcContainer = {
      name,
      state: startAfterCreate ? 'RUNNING' : 'STOPPED',
      image: `${distro}:${release}`,
      ipv4: network.ipv4Cidr ?? (startAfterCreate ? generatePrivateIp(containers) : null),
      bridge: network.bridge,
      gateway: network.gateway,
      dns: network.dns,
      architecture: getHostLxcArch(),
      cpuLimit,
      memoryLimit: ram.label,
      swapLimit: swap.label,
      diskQuota: backingStore === 'dir' ? 'Compartilhada' : diskQuota,
      filesystem,
      backingStore,
      autostart,
      createdAt: now,
      lastActionAt: now,
    };

    containers.unshift(created);
    writeLocalState(containers);
    logService.recordLifecycleEvent(
      name,
      'stdout',
      `[lxc-create] Contêiner ${name} criado (${created.image} · ${created.diskQuota} ${created.filesystem}/${created.backingStore} · bridge ${created.bridge}).`,
      'console'
    );
    return created;
  },

  async getStreamContext(rawName: string): Promise<{ isLegacyLxc: boolean; isRunning: boolean }> {
    const name = validateContainerName(rawName);
    const driver = detectDriver();
    const list = await this.listContainers();
    const found = list.containers.find((c) => c.name === name);
    if (!found) {
      throw new LxcValidationError(`Contêiner "${name}" não encontrado.`, 404);
    }
    return {
      isLegacyLxc: driver === 'lxc-legacy-cli',
      isRunning: found.state === 'RUNNING',
    };
  },

  async getTerminalContext(
    rawName: string
  ): Promise<{ driver: LxcDriverMode; container: LxcContainer }> {
    const name = validateContainerName(rawName);
    const list = await this.listContainers();
    const found = list.containers.find((c) => c.name === name);
    if (!found) {
      throw new LxcValidationError(`Contêiner "${name}" não encontrado.`, 404);
    }
    return {
      driver: list.driver,
      container: found,
    };
  },

  async expandContainerDisk(rawName: string, newSizeGb: number): Promise<LxcContainer> {
    const name = validateContainerName(rawName);
    if (!Number.isInteger(newSizeGb) || newSizeGb < 2 || newSizeGb > 500) {
      throw new LxcValidationError(
        'Informe um novo tamanho inteiro entre 2 GB e 500 GB.'
      );
    }

    const driver = detectDriver();

    if (driver === 'lxc-legacy-cli') {
      try {
        const ctDir = resolveContainerDir(name);
        const imgPath = path.join(ctDir, 'rootdev');
        if (!fs.existsSync(imgPath)) {
          throw new LxcValidationError(
            'Este contêiner não usa disco dedicado (loop/rootdev) para expansão.',
            400
          );
        }

        const curBytes = fs.statSync(imgPath).size;
        const targetBytes = newSizeGb * 1024 * 1024 * 1024;
        if (targetBytes <= curBytes) {
          throw new LxcValidationError(
            `O novo tamanho (${newSizeGb} GB) deve ser estritamente maior que o atual.`
          );
        }

        const { stdout: infoOut } = await execFileAsync('lxc-info', ['-n', name, '-s'], {
          timeout: 5000,
        });
        const wasRunning = infoOut.toUpperCase().includes('RUNNING');

        let fsType = 'ext4';
        try {
          const { stdout: blkidOut } = await execFileAsync(
            'blkid',
            ['-o', 'value', '-s', 'TYPE', imgPath],
            { timeout: 3000 }
          );
          fsType = blkidOut.trim() || 'ext4';
        } catch {
          fsType = 'ext4';
        }

        if (wasRunning) {
          await execFileAsync('lxc-stop', ['-n', name], { timeout: 20000 });
        }

        await execFileAsync('truncate', ['-s', `${newSizeGb}G`, imgPath], {
          timeout: 10000,
        });

        if (fsType === 'ext2' || fsType === 'ext3' || fsType === 'ext4') {
          await execFileAsync('e2fsck', ['-f', '-p', imgPath], { timeout: 60000 }).catch(
            () => {}
          );
          await execFileAsync('resize2fs', [imgPath], { timeout: 60000 });
        } else if (fsType === 'xfs' || fsType === 'btrfs') {
          const { stdout: loopOut } = await execFileAsync(
            'losetup',
            ['--find', '--show', imgPath],
            { timeout: 10000 }
          );
          const loopDev = loopOut.trim();
          const mntDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lxc-grow-'));
          try {
            await execFileAsync('mount', [loopDev, mntDir], { timeout: 10000 });
            if (fsType === 'xfs') {
              await execFileAsync('xfs_growfs', [mntDir], { timeout: 30000 });
            } else {
              await execFileAsync('btrfs', ['filesystem', 'resize', 'max', mntDir], {
                timeout: 30000,
              });
            }
          } finally {
            await execFileAsync('umount', [mntDir], { timeout: 10000 }).catch(() => {});
            fs.rmSync(mntDir, { recursive: true, force: true });
            await execFileAsync('losetup', ['-d', loopDev], { timeout: 10000 }).catch(
              () => {}
            );
          }
        }

        if (wasRunning) {
          await startLxcLegacyContainer(getConfiguredLxcBaseDir(), name);
        }

        const list = await this.listContainers();
        const found = list.containers.find((c) => c.name === name);
        if (found) return found;
      } catch (error) {
        if (error instanceof LxcValidationError) {
          throw error;
        }
        // Fallback in preview environment
      }
    }

    const containers = readLocalState();
    const target = containers.find((c) => c.name === name);
    if (!target) {
      throw new LxcValidationError(`Contêiner "${name}" não encontrado.`, 404);
    }

    if (target.backingStore === 'dir') {
      throw new LxcValidationError(
        'Contêineres com backend "dir" compartilham o rootfs e não possuem disco virtual isolado para expansão.'
      );
    }

    const currentGb = extractDiskGb(target.diskQuota) ?? 0;
    if (newSizeGb <= currentGb) {
      throw new LxcValidationError(
        `O novo tamanho (${newSizeGb} GB) deve ser estritamente maior que o tamanho atual (${target.diskQuota}).`
      );
    }

    target.diskQuota = `${newSizeGb} GB`;
    target.lastActionAt = new Date().toISOString();
    writeLocalState(containers);
    logService.recordLifecycleEvent(
      name,
      'stdout',
      `[resize] Disco virtual de ${name} expandido para ${target.diskQuota} (${target.filesystem}).`,
      'console'
    );
    return target;
  },

  async getContainerConfig(rawName: string): Promise<LxcContainerConfig> {
    const name = validateContainerName(rawName);
    const driver = detectDriver();

    if (driver === 'lxc-legacy-cli') {
      try {
        const list = await this.listContainers();
        const found = list.containers.find((c) => c.name === name);
        if (found) {
          const ctDir = resolveContainerDir(name);
          const configPath = path.join(ctDir, 'config');
          if (fs.existsSync(configPath)) {
            const rawText = fs.readFileSync(configPath, 'utf-8');
            return parseLegacyConfigToModel(found, rawText, configPath);
          }
          return defaultConfigFromContainer(found, driver);
        }
      } catch {
        // Fallback cleanly in preview environment
      }
    }

    if (driver === 'incus-lxd-cli') {
      try {
        const list = await this.listContainers();
        const found = list.containers.find((c) => c.name === name);
        if (found) {
          return defaultConfigFromContainer(found, driver);
        }
      } catch {
        // Fallback cleanly
      }
    }

    const records = readRawLocalRecords();
    const record = records.find((c) => c.name === name);
    if (!record) {
      throw new LxcValidationError(`Contêiner "${name}" não encontrado.`, 404);
    }
    return defaultConfigFromContainer(
      normalizeContainerRecord(record),
      'sandbox-store',
      record.advancedConfig
    );
  },

  async updateContainerConfig(
    rawName: string,
    payload: UpdateContainerConfigPayload,
    options?: { allowHostPrivilegedConfig?: boolean }
  ): Promise<{ container: LxcContainer; config: LxcContainerConfig }> {
    const currentName = validateContainerName(rawName);
    const validated = validateUpdateConfigPayload(payload);

    if (options?.allowHostPrivilegedConfig === false) {
      const currentCfg = await this.getContainerConfig(currentName);
      const normalizeMountsForCompare = (items: LxcMountEntry[]) =>
        items.map((m) => `${m.source}|${m.target}|${m.fstype}|${m.options}`).sort().join('\n');
      const normalizeCustomsForCompare = (items: LxcCustomParam[]) =>
        items.map((c) => `${c.key}=${c.value}`).sort().join('\n');

      const changedPrivileged =
        validated.apparmorProfile !== currentCfg.apparmorProfile ||
        validated.allowNesting !== currentCfg.allowNesting ||
        validated.mountAuto !== currentCfg.mountAuto ||
        validated.capDrop !== currentCfg.capDrop ||
        validated.rootfsOptions !== currentCfg.rootfsOptions ||
        normalizeMountsForCompare(validated.mountEntries) !==
          normalizeMountsForCompare(currentCfg.mountEntries) ||
        normalizeCustomsForCompare(validated.customParams) !==
          normalizeCustomsForCompare(currentCfg.customParams);

      if (changedPrivileged) {
        throw new LxcValidationError(
          'Apenas administradores globais podem alterar montagens do host, perfil AppArmor, capabilities ou parâmetros avançados de isolamento LXC.',
          403
        );
      }
    }

    if (
      validated.useStaticIp &&
      validated.ipv4Cidr &&
      validated.netType !== 'none' &&
      validated.netType !== 'empty'
    ) {
      const currentList = await this.listContainers();
      try {
        ipPoolService.assertIpAvailableForContainer(validated.ipv4Cidr, currentList.containers, {
          excludeContainerName: currentName,
          bridge: validated.bridge,
        });
      } catch (err) {
        if (err instanceof IpPoolValidationError) {
          throw new LxcValidationError(err.message, err.statusCode);
        }
        throw err;
      }
    }

    const driver = detectDriver();

    if (driver === 'lxc-legacy-cli') {
      try {
        const list = await this.listContainers();
        const existing = list.containers.find((c) => c.name === currentName);
        if (existing) {
          let activeName = currentName;
          const isRunning = existing.state === 'RUNNING';
          const needsRename = validated.name !== currentName;

          if (needsRename) {
            if (list.containers.some((c) => c.name === validated.name)) {
              throw new LxcValidationError(
                `Já existe um contêiner chamado "${validated.name}".`,
                409
              );
            }
            if (isRunning) {
              await execFileAsync('lxc-stop', ['-n', currentName], { timeout: 20000 });
            }
            const oldDir = resolveContainerDir(currentName);
            const newDir = resolveContainerDir(validated.name);
            fs.renameSync(oldDir, newDir);
            activeName = validated.name;
          } else if (isRunning && validated.restartIfRunning) {
            await execFileAsync('lxc-stop', ['-n', activeName], { timeout: 20000 });
          }

          if (
            validated.expandDiskGb &&
            existing.backingStore !== 'dir'
          ) {
            const currentGb = extractDiskGb(existing.diskQuota) ?? 0;
            if (validated.expandDiskGb > currentGb) {
              await this.expandContainerDisk(activeName, validated.expandDiskGb);
            }
          }

          const ctDir = resolveContainerDir(activeName);
          const configPath = path.join(ctDir, 'config');
          const oldConfigText = fs.existsSync(configPath)
            ? fs.readFileSync(configPath, 'utf-8')
            : '';

          const preservedLines = oldConfigText
            .split('\n')
            .filter((line) => {
              const trimmed = line.trim();
              if (!trimmed || trimmed.startsWith('#')) return false;
              const eqIdx = trimmed.indexOf('=');
              if (eqIdx <= 0) return false;
              const key = trimmed.slice(0, eqIdx).trim();
              return RESERVED_READONLY_KEYS.has(key) || key.startsWith('lxc.hook.');
            })
            .map((line) =>
              needsRename ? line.replaceAll(`/${currentName}/`, `/${activeName}/`) : line
            );

          const fullModel: Omit<LxcContainerConfig, 'rawPreview'> = {
            ...validated,
            name: activeName,
            state: existing.state,
            driver,
            configFilePath: configPath,
            diskQuota:
              validated.expandDiskGb && existing.backingStore !== 'dir'
                ? `${validated.expandDiskGb} GB`
                : existing.diskQuota,
            filesystem: existing.filesystem,
            backingStore: existing.backingStore,
          };

          const generated = buildConfigPreview(fullModel)
            .split('\n')
            .filter((line) => !line.startsWith('lxc.include') && !line.startsWith('lxc.rootfs.path'))
            .join('\n');

          const finalConfigText = `${preservedLines.join('\n')}\n\n${generated}`;
          ensureContainerLogDirectory(validated.consoleLogfile);
          fs.writeFileSync(configPath, finalConfigText, 'utf-8');

          if (
            validated.applyGuestNetwork &&
            validated.useStaticIp &&
            validated.ipv4Cidr &&
            validated.gateway &&
            validated.dns
          ) {
            const rootdevImg = path.join(ctDir, 'rootdev');
            const rootfsDir = path.join(ctDir, 'rootfs');
            if (fs.existsSync(rootdevImg)) {
              const mountTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lxc-net-edit-'));
              try {
                await execFileAsync('mount', ['-o', 'loop', rootdevImg, mountTmp], {
                  timeout: 10000,
                });
                configureGuestNetworkFiles(
                  mountTmp,
                  validated.ipv4Cidr,
                  validated.gateway,
                  validated.dns
                );
              } finally {
                await execFileAsync('umount', [mountTmp], { timeout: 10000 }).catch(() => {});
                fs.rmSync(mountTmp, { recursive: true, force: true });
              }
            } else if (fs.existsSync(rootfsDir)) {
              configureGuestNetworkFiles(
                rootfsDir,
                validated.ipv4Cidr,
                validated.gateway,
                validated.dns
              );
            }
          }

          if ((needsRename && isRunning) || (isRunning && validated.restartIfRunning)) {
            await startLxcLegacyContainer(getConfiguredLxcBaseDir(), activeName);
          } else if (isRunning) {
            const cpuParsed = parseFlexibleCpuLimit(validated.cpuLimit);
            const memParsed = parseFlexibleMemoryLimit(validated.memoryLimit, false);
            const swapParsed = parseFlexibleMemoryLimit(validated.swapLimit, true);
            await execFileAsync(
              'lxc-cgroup',
              [
                '-n',
                activeName,
                'cpu.max',
                cpuParsed.count !== null ? `${cpuParsed.count * 100000} 100000` : 'max 100000',
              ],
              { timeout: 5000 }
            ).catch(() => {});
            await execFileAsync(
              'lxc-cgroup',
              [
                '-n',
                activeName,
                'memory.max',
                memParsed.bytes !== null ? String(memParsed.bytes) : 'max',
              ],
              { timeout: 5000 }
            ).catch(() => {});
            await execFileAsync(
              'lxc-cgroup',
              [
                '-n',
                activeName,
                'memory.swap.max',
                swapParsed.bytes !== null ? String(swapParsed.bytes) : 'max',
              ],
              { timeout: 5000 }
            ).catch(() => {});
          }

          logService.recordLifecycleEvent(
            activeName,
            'stdout',
            `[config] Parâmetros de ${activeName} atualizados (${validated.cpuLimit} / ${validated.memoryLimit} · ${validated.bridge}).`,
            'console'
          );

          const refreshed = await this.listContainers();
          const updatedContainer = refreshed.containers.find((c) => c.name === activeName);
          if (updatedContainer) {
            const updatedConfig = await this.getContainerConfig(activeName);
            return { container: updatedContainer, config: updatedConfig };
          }
        }
      } catch (error) {
        if (error instanceof LxcValidationError) {
          throw error;
        }
        // Fallback in preview environment
      }
    }

    const records = readRawLocalRecords();
    const idx = records.findIndex((r) => r.name === currentName);
    if (idx === -1) {
      throw new LxcValidationError(`Contêiner "${currentName}" não encontrado.`, 404);
    }

    if (validated.name !== currentName && records.some((r) => r.name === validated.name)) {
      throw new LxcValidationError(`Já existe um contêiner chamado "${validated.name}".`, 409);
    }

    const existing = normalizeContainerRecord(records[idx]);
    let nextDiskQuota = existing.diskQuota;
    if (validated.expandDiskGb && existing.backingStore !== 'dir') {
      const curGb = extractDiskGb(existing.diskQuota) ?? 0;
      if (validated.expandDiskGb < curGb) {
        throw new LxcValidationError(
          `Não é possível reduzir a cota de disco (${existing.diskQuota}) para ${validated.expandDiskGb} GB.`
        );
      }
      nextDiskQuota = `${validated.expandDiskGb} GB`;
    }

    const updatedContainer: LxcContainer = {
      ...existing,
      name: validated.name,
      image: validated.image,
      architecture: validated.architecture,
      cpuLimit: validated.cpuLimit,
      memoryLimit: validated.memoryLimit,
      swapLimit: validated.swapLimit,
      diskQuota: nextDiskQuota,
      bridge: validated.bridge,
      ipv4:
        validated.netType === 'none' || validated.netType === 'empty'
          ? null
          : validated.useStaticIp
            ? validated.ipv4Cidr
            : existing.state === 'RUNNING'
              ? existing.ipv4 ?? generatePrivateIp(records.map(normalizeContainerRecord))
              : null,
      gateway: validated.useStaticIp ? validated.gateway : null,
      dns: validated.useStaticIp ? validated.dns : null,
      autostart: validated.autostart,
      lastActionAt: new Date().toISOString(),
    };

    const advancedConfig: StoredAdvancedConfig = {
      hostname: validated.hostname,
      startOrder: validated.startOrder,
      startDelay: validated.startDelay,
      startGroup: validated.startGroup,
      ttyMax: validated.ttyMax,
      ptyMax: validated.ptyMax,
      logLevel: validated.logLevel,
      consoleLogfile: validated.consoleLogfile,
      cpuWeight: validated.cpuWeight,
      cpusetCpus: validated.cpusetCpus,
      ioWeight: validated.ioWeight,
      pidsMax: validated.pidsMax,
      rootfsOptions: validated.rootfsOptions,
      netType: validated.netType,
      netName: validated.netName,
      netFlags: validated.netFlags,
      hwaddr: validated.hwaddr,
      mtu: validated.mtu,
      apparmorProfile: validated.apparmorProfile,
      allowNesting: validated.allowNesting,
      mountAuto: validated.mountAuto,
      capDrop: validated.capDrop,
      mountEntries: validated.mountEntries,
      environmentVars: validated.environmentVars,
      customParams: validated.customParams,
    };

    records[idx] = { ...updatedContainer, advancedConfig };
    writeLocalRecords(records);

    logService.recordLifecycleEvent(
      updatedContainer.name,
      'stdout',
      `[config] Parâmetros salvos: ${updatedContainer.cpuLimit} / ${updatedContainer.memoryLimit} / SWAP ${updatedContainer.swapLimit} · rede ${updatedContainer.bridge} (${updatedContainer.ipv4 ?? 'DHCP'}) · AppArmor ${advancedConfig.apparmorProfile}.`,
      'console'
    );

    const updatedConfig = defaultConfigFromContainer(
      updatedContainer,
      'sandbox-store',
      advancedConfig
    );

    return {
      container: updatedContainer,
      config: updatedConfig,
    };
  },

  async deleteContainer(rawName: string): Promise<void> {
    const name = validateContainerName(rawName);
    const driver = detectDriver();

    if (driver === 'lxc-legacy-cli') {
      const lxcBaseDir = getConfiguredLxcBaseDir();
      try {
        await runLxcCommand('lxc-destroy', 'lxc-destroy', ['-P', lxcBaseDir, '-n', name, '-f'], 15000, 'info');
        return;
      } catch (err) {
        if (isRunningAsRoot()) {
          const e = err as { stderr?: string; message?: string };
          const detail = e.stderr?.trim() || e.message || String(err);
          throw new LxcValidationError(
            `Falha ao remover o contêiner "${name}": ${detail.slice(0, 320)}`,
            500
          );
        }
        // Fallback when running without root/host LXC access
      }
    }

    if (driver === 'incus-lxd-cli') {
      try {
        await execFileAsync('lxc', ['delete', '--force', name], { timeout: 15000 });
        return;
      } catch {
        // Fallback when daemon is unreachable
      }
    }

    const records = readRawLocalRecords();
    const next = records.filter((c) => c.name !== name);
    if (next.length === records.length) {
      throw new LxcValidationError(`Contêiner "${name}" não encontrado.`, 404);
    }
    writeLocalRecords(next);
  },
};
