import { execFile, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  BatchImageUpdateItem,
  BatchImageUpdateResult,
  CreateDockerContainerPayload,
  CreateDockerLanNetworkPayload,
  DockerContainer,
  DockerContainerState,
  DockerDaemonConfig,
  DockerDiskQuotaMode,
  DockerDriverMode,
  DockerEnvVar,
  DockerHostInterfaceOption,
  DockerImageInfo,
  DockerImagePullJob,
  DockerImageUpdateResult,
  DockerLanDriver,
  DockerLanNetworkSuggestion,
  DockerMountMapping,
  DockerNetworkInfo,
  DockerOverviewResponse,
  DockerPortMapping,
  DockerResourceUsage,
  DockerRestartPolicy,
  UpdateDockerContainerPayload,
  UpdateDockerDaemonConfigPayload,
} from '../types/lxc.ts';
import { suggestCuratedRepositoriesForMissing } from './dockerCatalogService.ts';
import { logService } from './logService.ts';
import { lxcService } from './lxcService.ts';
import { systemLogService } from './systemLogService.ts';

const execFileAsync = promisify(execFile);

const DOCKER_NAME_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/;
const IFACE_NAME_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,14}$/;
const IMAGE_REF_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{0,180}$/;
const ENV_KEY_REGEX = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const CPUSET_REGEX = /^[0-9]+([,-][0-9]+)*$/;
const IPV4_REGEX =
  /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const IPV4_CIDR_REGEX =
  /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}\/([1-9]|[12]\d|3[0-2])$/;
const LOG_SIZE_REGEX = /^[1-9][0-9]{0,4}[kmgKMG]$/;
const LOG_FILE_REGEX = /^[1-9][0-9]{0,2}$/;
const BUILTIN_DOCKER_NETWORKS = new Set(['bridge', 'host', 'none']);
const SHELL_BASE_IMAGE_REPOS = new Set([
  'debian',
  'ubuntu',
  'alpine',
  'busybox',
  'archlinux',
  'fedora',
  'rockylinux',
  'almalinux',
  'centos',
  'kalilinux',
  'opensuse',
  'amazonlinux',
  'oraclelinux',
  'voidlinux',
  'gentoo',
]);
const SHELL_ONLY_COMMANDS = new Set([
  'sh',
  '/bin/sh',
  'bash',
  '/bin/bash',
  'ash',
  '/bin/ash',
  'zsh',
  '/bin/zsh',
]);

const ALLOWED_RESTART_POLICIES: readonly DockerRestartPolicy[] = [
  'no',
  'always',
  'unless-stopped',
  'on-failure',
];
const ALLOWED_STORAGE_DRIVERS = ['overlay2', 'btrfs', 'zfs', 'vfs', 'fuse-overlayfs'] as const;
const FORBIDDEN_HOST_PATHS = new Set([
  '/',
  '/bin',
  '/boot',
  '/dev',
  '/etc',
  '/etc/gerenciador-lxc',
  '/lib',
  '/lib64',
  '/opt',
  '/proc',
  '/root',
  '/root/.ssh',
  '/run',
  '/sbin',
  '/sys',
  '/usr',
  '/var',
]);

const FORBIDDEN_HOST_PREFIXES = [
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

const DAEMON_JSON_PATH = '/etc/docker/daemon.json';

export class DockerValidationError extends Error {
  statusCode: number;

  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = 'DockerValidationError';
    this.statusCode = statusCode;
  }
}

interface StoredContainerMeta {
  dataPath: string;
  dataMountTarget: string;
  diskQuota: string;
  diskQuotaMode: DockerDiskQuotaMode;
  loopImagePath?: string;
  cpuWeight: number;
  ioWeight: number;
  cpusetCpus: string;
  pidsLimit: string;
  keepInteractiveTty?: boolean;
  staticIpv4?: string | null;
}

interface StoredSandboxDaemon {
  dataRoot: string;
  defaultDataBaseDir: string;
  storageDriver: string;
  logMaxSize: string;
  logMaxFile: string;
  liveRestore: boolean;
}

interface StoredDockerStateFile {
  schemaVersion: 1;
  defaultDataBaseDir: string;
  containerMeta: Record<string, StoredContainerMeta>;
  sandboxDaemon: StoredSandboxDaemon;
  sandboxContainers: DockerContainer[];
  sandboxImages: DockerImageInfo[];
  sandboxNetworks: DockerNetworkInfo[];
}

function buildDefaultSandboxNetworks(): DockerNetworkInfo[] {
  return [
    {
      id: 'net-bridge',
      name: 'bridge',
      driver: 'bridge',
      scope: 'local',
      subnet: '172.17.0.0/16',
      gateway: '172.17.0.1',
      ipRange: null,
      parentInterface: null,
      isBuiltin: true,
      isLan: false,
      supportsStaticIp: false,
      containersCount: 2,
    },
    {
      id: 'net-host',
      name: 'host',
      driver: 'host',
      scope: 'local',
      subnet: null,
      gateway: null,
      ipRange: null,
      parentInterface: null,
      isBuiltin: true,
      isLan: false,
      supportsStaticIp: false,
      containersCount: 0,
    },
    {
      id: 'net-none',
      name: 'none',
      driver: 'null',
      scope: 'local',
      subnet: null,
      gateway: null,
      ipRange: null,
      parentInterface: null,
      isBuiltin: true,
      isLan: false,
      supportsStaticIp: false,
      containersCount: 0,
    },
    {
      id: 'net-app',
      name: 'app-net',
      driver: 'bridge',
      scope: 'local',
      subnet: '172.24.0.0/16',
      gateway: '172.24.0.1',
      ipRange: null,
      parentInterface: null,
      isBuiltin: false,
      isLan: false,
      supportsStaticIp: true,
      containersCount: 0,
    },
  ];
}

function resolveStateFilePath(): string {
  const custom = process.env.LXC_DOCKER_STATE_FILE?.trim();
  if (custom) {
    return path.resolve(custom);
  }
  if (fs.existsSync('/etc/gerenciador-lxc')) {
    return '/etc/gerenciador-lxc/docker.json';
  }
  return path.resolve(process.cwd(), '.lxc-docker-state.json');
}

function buildDefaultSandboxState(): StoredDockerStateFile {
  const now = new Date().toISOString();
  const earlier = new Date(Date.now() - 1000 * 60 * 60 * 24 * 5).toISOString();
  return {
    schemaVersion: 1,
    defaultDataBaseDir: '/srv/docker/containers',
    containerMeta: {},
    sandboxDaemon: {
      dataRoot: '/var/lib/docker',
      defaultDataBaseDir: '/srv/docker/containers',
      storageDriver: 'overlay2',
      logMaxSize: '10m',
      logMaxFile: '3',
      liveRestore: true,
    },
    sandboxContainers: [
      {
        id: 'dck-a1f2b3c4d5e6',
        name: 'nginx-proxy',
        image: 'nginx:alpine',
        state: 'RUNNING',
        statusText: 'Up 5 days',
        ipv4: '172.17.0.2',
        network: 'bridge',
        restartPolicy: 'unless-stopped',
        command: 'nginx -g "daemon off;"',
        cpuLimit: '1 vCPU',
        cpuWeight: 1024,
        cpusetCpus: '',
        memoryLimit: '256 MB',
        swapLimit: '128 MB',
        pidsLimit: '128',
        ioWeight: 500,
        dataPath: '/srv/docker/containers/nginx-proxy',
        dataMountTarget: '/usr/share/nginx/html',
        diskQuota: '5G',
        diskQuotaMode: 'loop-volume',
        mounts: [
          {
            id: 'mnt-nginx-conf',
            source: '/srv/docker/containers/nginx-proxy/conf.d',
            target: '/etc/nginx/conf.d',
            readOnly: false,
          },
        ],
        ports: [
          { id: 'prt-8080', hostPort: 8080, containerPort: 80, protocol: 'tcp' },
          { id: 'prt-8443', hostPort: 8443, containerPort: 443, protocol: 'tcp' },
        ],
        environmentVars: [{ id: 'env-tz-1', key: 'TZ', value: 'America/Sao_Paulo' }],
        usage: {
          cpuPercent: 1.4,
          memoryUsedBytes: 28 * 1024 * 1024,
          memoryLimitBytes: 256 * 1024 * 1024,
          memoryPercent: 10.9,
          diskUsedBytes: 420 * 1024 * 1024,
          diskQuotaBytes: 5 * 1024 * 1024 * 1024,
          netRxBytes: 148 * 1024 * 1024,
          netTxBytes: 312 * 1024 * 1024,
          pidsCurrent: 6,
        },
        createdAt: earlier,
        lastActionAt: earlier,
      },
      {
        id: 'dck-f9e8d7c6b5a4',
        name: 'postgres-app',
        image: 'postgres:16-alpine',
        state: 'RUNNING',
        statusText: 'Up 3 days',
        ipv4: '172.17.0.3',
        network: 'bridge',
        restartPolicy: 'always',
        command: 'docker-entrypoint.sh postgres',
        cpuLimit: '1.5 vCPUs',
        cpuWeight: 1024,
        cpusetCpus: '0-1',
        memoryLimit: '768 MB',
        swapLimit: '256 MB',
        pidsLimit: '256',
        ioWeight: 700,
        dataPath: '/srv/docker/containers/postgres-app',
        dataMountTarget: '/var/lib/postgresql/data',
        diskQuota: '20G',
        diskQuotaMode: 'loop-volume',
        mounts: [],
        ports: [{ id: 'prt-5432', hostPort: 5432, containerPort: 5432, protocol: 'tcp' }],
        environmentVars: [
          { id: 'env-pg-db', key: 'POSTGRES_DB', value: 'app_prod' },
          { id: 'env-pg-user', key: 'POSTGRES_USER', value: 'app' },
        ],
        usage: {
          cpuPercent: 4.8,
          memoryUsedBytes: 214 * 1024 * 1024,
          memoryLimitBytes: 768 * 1024 * 1024,
          memoryPercent: 27.9,
          diskUsedBytes: 2.8 * 1024 * 1024 * 1024,
          diskQuotaBytes: 20 * 1024 * 1024 * 1024,
          netRxBytes: 64 * 1024 * 1024,
          netTxBytes: 91 * 1024 * 1024,
          pidsCurrent: 19,
        },
        createdAt: earlier,
        lastActionAt: now,
      },
      {
        id: 'dck-112233445566',
        name: 'redis-cache',
        image: 'redis:7-alpine',
        state: 'STOPPED',
        statusText: 'Exited (0) 2 hours ago',
        ipv4: null,
        network: 'bridge',
        restartPolicy: 'unless-stopped',
        command: 'redis-server --appendonly yes',
        cpuLimit: '0.5 vCPU',
        cpuWeight: 512,
        cpusetCpus: '',
        memoryLimit: '256 MB',
        swapLimit: '0 MB',
        pidsLimit: '64',
        ioWeight: 400,
        dataPath: '/srv/docker/containers/redis-cache',
        dataMountTarget: '/data',
        diskQuota: '4G',
        diskQuotaMode: 'loop-volume',
        mounts: [],
        ports: [{ id: 'prt-6379', hostPort: 6379, containerPort: 6379, protocol: 'tcp' }],
        environmentVars: [],
        usage: {
          cpuPercent: 0,
          memoryUsedBytes: 0,
          memoryLimitBytes: 256 * 1024 * 1024,
          memoryPercent: 0,
          diskUsedBytes: 185 * 1024 * 1024,
          diskQuotaBytes: 4 * 1024 * 1024 * 1024,
          netRxBytes: 0,
          netTxBytes: 0,
          pidsCurrent: 0,
        },
        createdAt: earlier,
        lastActionAt: now,
      },
    ],
    sandboxImages: [
      {
        id: 'sha256:9c7a54a9a43c',
        repository: 'nginx',
        tag: 'alpine',
        sizeBytes: 43 * 1024 * 1024,
        createdAt: earlier,
        inUseCount: 1,
      },
      {
        id: 'sha256:4f8d2b11e6c0',
        repository: 'postgres',
        tag: '16-alpine',
        sizeBytes: 248 * 1024 * 1024,
        createdAt: earlier,
        inUseCount: 1,
      },
      {
        id: 'sha256:7d12e89ab410',
        repository: 'redis',
        tag: '7-alpine',
        sizeBytes: 41 * 1024 * 1024,
        createdAt: earlier,
        inUseCount: 1,
      },
    ],
    sandboxNetworks: buildDefaultSandboxNetworks(),
  };
}

function readStateFile(): StoredDockerStateFile {
  const filePath = resolveStateFilePath();
  if (!fs.existsSync(filePath)) {
    return buildDefaultSandboxState();
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    const parsed = JSON.parse(raw) as Partial<StoredDockerStateFile>;
    const fallback = buildDefaultSandboxState();
    return {
      schemaVersion: 1,
      defaultDataBaseDir:
        typeof parsed.defaultDataBaseDir === 'string' && parsed.defaultDataBaseDir.startsWith('/')
          ? parsed.defaultDataBaseDir
          : fallback.defaultDataBaseDir,
      containerMeta:
        parsed.containerMeta && typeof parsed.containerMeta === 'object'
          ? parsed.containerMeta
          : {},
      sandboxDaemon:
        parsed.sandboxDaemon && typeof parsed.sandboxDaemon === 'object'
          ? { ...fallback.sandboxDaemon, ...parsed.sandboxDaemon }
          : fallback.sandboxDaemon,
      sandboxContainers: Array.isArray(parsed.sandboxContainers)
        ? parsed.sandboxContainers
        : fallback.sandboxContainers,
      sandboxImages: Array.isArray(parsed.sandboxImages)
        ? parsed.sandboxImages
        : fallback.sandboxImages,
      sandboxNetworks:
        Array.isArray(parsed.sandboxNetworks) && parsed.sandboxNetworks.length > 0
          ? parsed.sandboxNetworks
          : fallback.sandboxNetworks,
    };
  } catch {
    return buildDefaultSandboxState();
  }
}

function writeStateFileAtomic(state: StoredDockerStateFile): void {
  const filePath = resolveStateFilePath();
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2) + '\n', {
    encoding: 'utf-8',
    mode: 0o600,
  });
  fs.renameSync(tmpPath, filePath);
}

export function validateDockerName(rawName: unknown): string {
  const name = typeof rawName === 'string' ? rawName.trim() : '';
  if (!DOCKER_NAME_REGEX.test(name)) {
    throw new DockerValidationError(
      'Nome do contêiner Docker inválido. Use 1-63 caracteres (letras, números, ponto, hífen ou sublinhado, começando por letra ou número).'
    );
  }
  return name;
}

function validateImageRef(raw: unknown): string {
  const ref = typeof raw === 'string' ? raw.trim() : '';
  if (
    !ref ||
    ref.startsWith('-') ||
    ref.includes('..') ||
    /\s/.test(ref) ||
    !IMAGE_REF_REGEX.test(ref)
  ) {
    throw new DockerValidationError(
      'Referência de imagem Docker inválida (ex.: nginx:alpine, postgres:16-alpine, ghcr.io/org/app:latest).'
    );
  }
  return ref;
}

function validateHostPath(raw: unknown, label: string): string {
  const input = typeof raw === 'string' ? raw.trim() : '';
  if (
    !input ||
    !input.startsWith('/') ||
    /[\0\r\n]/.test(input) ||
    input.includes('..') ||
    /[;&|`$<>]/.test(input)
  ) {
    throw new DockerValidationError(
      `${label} deve ser um caminho absoluto válido no host sem ".." ou caracteres especiais.`
    );
  }
  const normalized = path.posix.normalize(input).replace(/\/+$/, '') || '/';
  if (
    FORBIDDEN_HOST_PATHS.has(normalized) ||
    FORBIDDEN_HOST_PREFIXES.some(
      (prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`)
    )
  ) {
    throw new DockerValidationError(
      `${label} não pode apontar para o diretório protegido do sistema "${normalized}".`
    );
  }
  return normalized;
}

function validateContainerMountTarget(raw: unknown): string {
  const input = typeof raw === 'string' ? raw.trim() : '';
  if (!input) return '/data';
  if (
    !input.startsWith('/') ||
    /[\0\r\n]/.test(input) ||
    input.includes('..') ||
    /[;&|`$<>]/.test(input)
  ) {
    throw new DockerValidationError(
      'O ponto de montagem dentro do contêiner deve ser um caminho absoluto (ex.: /data).'
    );
  }
  const normalized = path.posix.normalize(input).replace(/\/+$/, '') || '/';
  if (normalized === '/') {
    throw new DockerValidationError('O destino do volume dentro do contêiner não pode ser "/".');
  }
  return normalized;
}

function parseCpuLimit(raw: unknown): { label: string; numeric: number | null } {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text || text.toLowerCase() === 'ilimitado' || text === '0') {
    return { label: 'Ilimitado', numeric: null };
  }
  const match = text.match(/^([0-9]+(?:\.[0-9]+)?)\s*(?:vcpus?|cpus?)?$/i);
  if (!match) {
    throw new DockerValidationError(
      'Limite de CPU inválido. Use valores como "0.5 vCPU", "1 vCPU", "2 vCPUs" ou "Ilimitado".'
    );
  }
  const num = Number(match[1]);
  if (!Number.isFinite(num) || num < 0.1 || num > 128) {
    throw new DockerValidationError('O limite de CPU deve estar entre 0.1 e 128 vCPUs.');
  }
  const rounded = Math.round(num * 100) / 100;
  return {
    label: `${rounded} ${rounded === 1 ? 'vCPU' : 'vCPUs'}`,
    numeric: rounded,
  };
}

function parseMemoryBytes(
  raw: unknown,
  allowZero = false,
  fieldLabel = 'RAM'
): { label: string; bytes: number | null } {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text || text.toLowerCase() === 'ilimitado') {
    return { label: 'Ilimitado', bytes: null };
  }
  const match = text.match(/^([0-9]+(?:\.[0-9]+)?)\s*(m|mb|mib|g|gb|gib)?$/i);
  if (!match) {
    throw new DockerValidationError(
      `Limite de ${fieldLabel} inválido. Use formatos como "256 MB", "512 MB", "1 GB" ou "Ilimitado".`
    );
  }
  const value = Number(match[1]);
  const unit = (match[2] || 'MB').toLowerCase();
  if (!Number.isFinite(value) || value < 0) {
    throw new DockerValidationError(`Valor inválido para ${fieldLabel}.`);
  }
  if (value === 0) {
    if (allowZero) {
      return { label: '0 MB', bytes: 0 };
    }
    return { label: 'Ilimitado', bytes: null };
  }
  const isGb = unit.startsWith('g');
  const bytes = Math.round(value * (isGb ? 1024 * 1024 * 1024 : 1024 * 1024));
  if (bytes < 16 * 1024 * 1024) {
    throw new DockerValidationError(`O limite mínimo de ${fieldLabel} é 16 MB.`);
  }
  if (bytes > 512 * 1024 * 1024 * 1024) {
    throw new DockerValidationError(`O limite máximo suportado de ${fieldLabel} é 512 GB.`);
  }
  const formatted = isGb ? `${Math.round(value * 100) / 100} GB` : `${Math.round(value)} MB`;
  return { label: formatted, bytes };
}

function parseDiskQuota(raw: unknown): { label: string; gb: number | null; bytes: number | null } {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text || text.toLowerCase() === 'ilimitado' || text === '0' || text === '0G') {
    return { label: 'Ilimitado', gb: null, bytes: null };
  }
  const match = text.match(/^([0-9]+)\s*(g|gb|gib)?$/i);
  if (!match) {
    throw new DockerValidationError(
      'Tamanho de disco inválido. Use um valor inteiro em GB (ex.: 5G, 10G, 20G) ou "Ilimitado".'
    );
  }
  const gb = Number(match[1]);
  if (!Number.isInteger(gb) || gb < 1 || gb > 4096) {
    throw new DockerValidationError('A cota de disco deve estar entre 1 GB e 4096 GB.');
  }
  return { label: `${gb}G`, gb, bytes: gb * 1024 * 1024 * 1024 };
}

function validateRestartPolicy(raw: unknown): DockerRestartPolicy {
  const val = typeof raw === 'string' ? raw.trim() : 'unless-stopped';
  if ((ALLOWED_RESTART_POLICIES as readonly string[]).includes(val)) {
    return val as DockerRestartPolicy;
  }
  throw new DockerValidationError('Política de reinício inválida.');
}

function validateDiskQuotaMode(raw: unknown, hasQuota: boolean): DockerDiskQuotaMode {
  if (!hasQuota) return 'none';
  if (raw === 'storage-opt' || raw === 'loop-volume' || raw === 'none') {
    return raw === 'none' ? 'loop-volume' : raw;
  }
  return 'loop-volume';
}

function validateNetwork(raw: unknown): string {
  const val = typeof raw === 'string' ? raw.trim() : 'bridge';
  if (!val) return 'bridge';
  if (!DOCKER_NAME_REGEX.test(val)) {
    throw new DockerValidationError('Nome da rede Docker inválido.');
  }
  return val;
}

function validateStaticIpv4(raw: unknown): string | null {
  const val = typeof raw === 'string' ? raw.trim() : '';
  if (!val) return null;
  if (!IPV4_REGEX.test(val)) {
    throw new DockerValidationError('Endereço IPv4 estático inválido.');
  }
  return val;
}

function validatePorts(raw: unknown): DockerPortMapping[] {
  if (!Array.isArray(raw)) return [];
  const result: DockerPortMapping[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Partial<DockerPortMapping>;
    const hostPort = Number(rec.hostPort);
    const containerPort = Number(rec.containerPort);
    if (
      !Number.isInteger(hostPort) ||
      hostPort < 1 ||
      hostPort > 65535 ||
      !Number.isInteger(containerPort) ||
      containerPort < 1 ||
      containerPort > 65535
    ) {
      throw new DockerValidationError('As portas mapeadas devem ser inteiros entre 1 e 65535.');
    }
    const protocol = rec.protocol === 'udp' ? 'udp' : 'tcp';
    let hostIp: string | undefined;
    if (typeof rec.hostIp === 'string' && rec.hostIp.trim()) {
      const ip = rec.hostIp.trim();
      if (!IPV4_REGEX.test(ip)) {
        throw new DockerValidationError(`IP de bind inválido na porta ${hostPort}: "${ip}".`);
      }
      hostIp = ip;
    }
    result.push({
      id: typeof rec.id === 'string' && rec.id ? rec.id : `prt-${crypto.randomBytes(4).toString('hex')}`,
      hostIp,
      hostPort,
      containerPort,
      protocol,
    });
  }
  return result;
}

function validateMounts(raw: unknown): DockerMountMapping[] {
  if (!Array.isArray(raw)) return [];
  const result: DockerMountMapping[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Partial<DockerMountMapping>;
    const sourceRaw = typeof rec.source === 'string' ? rec.source.trim() : '';
    const targetRaw = typeof rec.target === 'string' ? rec.target.trim() : '';
    if (!sourceRaw && !targetRaw) continue;
    const source = sourceRaw.startsWith('/')
      ? validateHostPath(sourceRaw, 'Origem do volume')
      : validateDockerName(sourceRaw);
    const target = validateContainerMountTarget(targetRaw);
    result.push({
      id: typeof rec.id === 'string' && rec.id ? rec.id : `mnt-${crypto.randomBytes(4).toString('hex')}`,
      source,
      target,
      readOnly: Boolean(rec.readOnly),
    });
  }
  return result;
}

function validateEnvVars(raw: unknown): DockerEnvVar[] {
  if (!Array.isArray(raw)) return [];
  const result: DockerEnvVar[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Partial<DockerEnvVar>;
    const key = typeof rec.key === 'string' ? rec.key.trim() : '';
    const value = typeof rec.value === 'string' ? rec.value : '';
    if (!key) continue;
    if (!ENV_KEY_REGEX.test(key)) {
      throw new DockerValidationError(`Nome de variável de ambiente inválido: "${key}".`);
    }
    if (/[\0\r\n]/.test(value)) {
      throw new DockerValidationError(`Valor inválido na variável "${key}".`);
    }
    result.push({
      id: typeof rec.id === 'string' && rec.id ? rec.id : `env-${crypto.randomBytes(4).toString('hex')}`,
      key,
      value,
    });
  }
  return result;
}

function splitCommandArgs(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (/[\0\r\n]/.test(trimmed)) {
    throw new DockerValidationError('Comando customizado contém caracteres inválidos.');
  }
  const tokens: string[] = [];
  let current = '';
  let hasToken = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
    } else if (quote === '"') {
      if (ch === '\\' && i + 1 < trimmed.length && (trimmed[i + 1] === '"' || trimmed[i + 1] === '\\')) {
        i += 1;
        current += trimmed[i];
      } else if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }
    } else if (ch === '\\' && i + 1 < trimmed.length) {
      i += 1;
      current += trimmed[i];
      hasToken = true;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
    } else if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
    } else {
      current += ch;
      hasToken = true;
    }
  }
  if (hasToken) tokens.push(current);
  return tokens;
}

function formatCommandArgs(argv: string[]): string {
  return argv
    .map((arg) => {
      if (arg === '') return '""';
      if (/^[a-zA-Z0-9._/:=@+,-]+$/.test(arg)) return arg;
      return `"${arg.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
    })
    .join(' ');
}

function commandArraysEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

async function getImageDefaultCmd(image: string): Promise<string[] | null> {
  if (!image.trim()) return null;
  const res = await execCmd(
    'docker',
    ['image', 'inspect', '--format', '{{json .Config.Cmd}}', image],
    5000
  );
  if (!res.ok) return null;
  try {
    const parsed = JSON.parse(res.stdout.trim());
    if (Array.isArray(parsed) && parsed.length > 0 && parsed.every((item) => typeof item === 'string')) {
      return parsed;
    }
  } catch {
    return null;
  }
  return null;
}

function isCorruptedUnquotedCmd(
  actualCmd: string[] | null | undefined,
  imageDefaultCmd: string[] | null
): boolean {
  if (!actualCmd || actualCmd.length === 0 || !imageDefaultCmd || imageDefaultCmd.length === 0) {
    return false;
  }
  if (commandArraysEqual(actualCmd, imageDefaultCmd)) {
    return false;
  }
  const unquotedBroken = splitCommandArgs(imageDefaultCmd.join(' '));
  return commandArraysEqual(actualCmd, unquotedBroken);
}

function clampInt(raw: unknown, min: number, max: number, fallback: number): number {
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

function validatePidsLimit(raw: unknown): string {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text || text.toLowerCase() === 'ilimitado' || text === '0' || text === '-1') {
    return 'Ilimitado';
  }
  const num = Number(text);
  if (!Number.isInteger(num) || num < 8 || num > 65536) {
    throw new DockerValidationError('Limite de PIDs deve ser entre 8 e 65536 (ou Ilimitado).');
  }
  return String(num);
}

function validateCpuset(raw: unknown): string {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return '';
  if (!CPUSET_REGEX.test(text)) {
    throw new DockerValidationError(
      'Cpuset inválido. Use índices de núcleo separados por vírgula ou hífen (ex.: 0, 0-1).'
    );
  }
  return text;
}

function buildDaemonJsonPreview(cfg: {
  dataRoot: string;
  storageDriver: string;
  logMaxSize: string;
  logMaxFile: string;
  liveRestore: boolean;
}): string {
  const obj: Record<string, unknown> = {
    'data-root': cfg.dataRoot,
    'storage-driver': cfg.storageDriver,
    'live-restore': cfg.liveRestore,
    'log-driver': 'json-file',
    'log-opts': {
      'max-size': cfg.logMaxSize,
      'max-file': cfg.logMaxFile,
    },
  };
  return JSON.stringify(obj, null, 2);
}

function parseHumanBytes(raw: string): number {
  const cleaned = raw.trim();
  const match = cleaned.match(/^([0-9]+(?:\.[0-9]+)?)\s*(B|kB|KB|KiB|MB|MiB|GB|GiB|TB|TiB)?$/i);
  if (!match) return 0;
  const val = Number(match[1]);
  const unit = (match[2] || 'B').toLowerCase();
  if (!Number.isFinite(val)) return 0;
  if (unit === 'b') return Math.round(val);
  if (unit === 'kb') return Math.round(val * 1000);
  if (unit === 'kib') return Math.round(val * 1024);
  if (unit === 'mb') return Math.round(val * 1000 * 1000);
  if (unit === 'mib') return Math.round(val * 1024 * 1024);
  if (unit === 'gb') return Math.round(val * 1000 * 1000 * 1000);
  if (unit === 'gib') return Math.round(val * 1024 * 1024 * 1024);
  if (unit === 'tb') return Math.round(val * 1000 * 1000 * 1000 * 1000);
  if (unit === 'tib') return Math.round(val * 1024 * 1024 * 1024 * 1024);
  return Math.round(val);
}

async function execCmd(
  bin: string,
  args: string[],
  timeoutMs = 30000
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, {
      timeout: timeoutMs,
      maxBuffer: 12 * 1024 * 1024,
    });
    return { ok: true, stdout: stdout ?? '', stderr: stderr ?? '' };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      stdout: e.stdout ?? '',
      stderr: e.stderr || e.message || 'Comando falhou.',
    };
  }
}

const DOCKER_PULL_IDLE_TIMEOUT_MS = 10 * 60 * 1000; // 10 min without any output/activity
const DOCKER_PULL_MAX_DURATION_MS = 60 * 60 * 1000; // 60 min absolute ceiling
const PULL_JOB_RETENTION_MS = 30 * 60 * 1000;

interface InternalDockerPullJob {
  id: string;
  imageRef: string;
  status: DockerImagePullJob['status'];
  progressPct: number | null;
  layersTotal: number;
  layersDone: number;
  currentStage: string;
  lastLine: string;
  startedAtMs: number;
  updatedAtMs: number;
  finishedAtMs: number | null;
  image: DockerImageInfo | null;
  error: string | null;
  child: ChildProcess | null;
  cancelled: boolean;
}

const dockerPullJobs = new Map<string, InternalDockerPullJob>();

function serializePullJob(job: InternalDockerPullJob): DockerImagePullJob {
  const endMs = job.finishedAtMs ?? Date.now();
  return {
    id: job.id,
    imageRef: job.imageRef,
    status: job.status,
    progressPct: job.progressPct,
    layersTotal: job.layersTotal,
    layersDone: job.layersDone,
    currentStage: job.currentStage,
    lastLine: job.lastLine,
    startedAt: new Date(job.startedAtMs).toISOString(),
    updatedAt: new Date(job.updatedAtMs).toISOString(),
    finishedAt: job.finishedAtMs ? new Date(job.finishedAtMs).toISOString() : null,
    elapsedMs: Math.max(0, endMs - job.startedAtMs),
    image: job.image,
    error: job.error,
  };
}

function pruneOldPullJobs(): void {
  const now = Date.now();
  for (const [id, job] of dockerPullJobs.entries()) {
    if (job.status !== 'running' && job.finishedAtMs && now - job.finishedAtMs > PULL_JOB_RETENTION_MS) {
      dockerPullJobs.delete(id);
    }
  }
}

function formatDockerPullError(
  imageRef: string,
  rawDetail: string,
  reason: 'failed' | 'idle-timeout' | 'max-timeout' | 'cancelled'
): string {
  if (reason === 'cancelled') {
    return `Download da imagem "${imageRef}" cancelado pelo usuário.`;
  }
  if (reason === 'idle-timeout') {
    return `Download de "${imageRef}" ficou sem progresso por mais de 10 minutos e foi interrompido. Verifique a conexão com a internet/Docker Hub e tente novamente (as camadas já baixadas são reaproveitadas pelo Docker).`;
  }
  if (reason === 'max-timeout') {
    return `Download de "${imageRef}" excedeu o limite máximo de 60 minutos. Tente novamente para retomar a partir das camadas já salvas no cache do Docker.`;
  }

  const detail = rawDetail.trim() || 'falha desconhecida no daemon Docker.';
  const lower = detail.toLowerCase();
  const repoPart = imageRef.includes(':')
    ? imageRef.slice(0, imageRef.lastIndexOf(':'))
    : imageRef;
  let hint = '';

  if (lower.includes('no space left on device')) {
    hint = ' Dica: o disco onde o Docker armazena imagens está sem espaço livre. Libere espaço ou mova o diretório de dados do Docker.';
  } else if (lower.includes('toomanyrequests') || lower.includes('too many requests')) {
    hint = ' Dica: limite de downloads anônimos do Docker Hub atingido neste IP. Aguarde alguns minutos ou faça login via "docker login" no servidor.';
  } else if (
    lower.includes('pull access denied') ||
    lower.includes('repository does not exist')
  ) {
    const suggestions = suggestCuratedRepositoriesForMissing(repoPart);
    if (suggestions.length > 0) {
      hint = ` Dica: "${repoPart}" precisa do prefixo do autor no Docker Hub. Tente usar "${suggestions[0]}" ou busque no Catálogo Docker Hub.`;
    } else if (!repoPart.includes('/')) {
      hint = ` Dica: "${repoPart}" não é uma imagem oficial raiz do Docker Hub. Imagens da comunidade usam o formato "autor/imagem:tag" (ex.: "jellyfin/jellyfin:latest"). Use a busca do Catálogo Docker Hub.`;
    }
  } else if (lower.includes('manifest unknown') || lower.includes('manifest for')) {
    hint = ` Dica: a tag/versão informada não existe para "${repoPart}". Abra o Catálogo Docker Hub e escolha uma tag válida (como "latest").`;
  } else if (
    lower.includes('i/o timeout') ||
    lower.includes('tls handshake timeout') ||
    lower.includes('no such host') ||
    lower.includes('temporary failure in name resolution') ||
    lower.includes('connection reset') ||
    lower.includes('context deadline exceeded')
  ) {
    hint = ' Dica: houve oscilação de rede ou DNS ao conectar ao Docker Hub. Tente novamente (o Docker reaproveita as camadas já baixadas).';
  }

  return `Erro ao baixar imagem "${imageRef}": ${detail}${hint}`;
}

interface PullProgressUpdate {
  layersTotal: number;
  layersDone: number;
  progressPct: number | null;
  currentStage: string;
  lastLine: string;
}

function runDockerPullStreaming(
  imageRef: string,
  options?: {
    onSpawn?: (child: ChildProcess) => void;
    onProgress?: (update: PullProgressUpdate) => void;
    isCancelled?: () => boolean;
  }
): Promise<{
  ok: boolean;
  errorReason?: 'failed' | 'idle-timeout' | 'max-timeout' | 'cancelled';
  stderr: string;
}> {
  return new Promise((resolve) => {
    const child = spawn('docker', ['pull', imageRef], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, LC_ALL: 'C' },
    });
    options?.onSpawn?.(child);

    let settled = false;
    let errorReason: 'failed' | 'idle-timeout' | 'max-timeout' | 'cancelled' | undefined;
    let stderrAcc = '';
    let stdoutTail = '';
    let lineBuffer = '';

    // Track per-layer status from docker pull output
    const layerState = new Map<string, 'pending' | 'downloading' | 'extracting' | 'done'>();

    const emitProgress = (lastLine: string) => {
      const total = layerState.size;
      let done = 0;
      let extracting = 0;
      let downloading = 0;
      let weighted = 0;
      for (const st of layerState.values()) {
        if (st === 'done') {
          done += 1;
          weighted += 1;
        } else if (st === 'extracting') {
          extracting += 1;
          weighted += 0.7;
        } else if (st === 'downloading') {
          downloading += 1;
          weighted += 0.35;
        } else {
          weighted += 0.05;
        }
      }

      let currentStage = 'Conectando ao registry...';
      if (lastLine.startsWith('Digest:') || lastLine.startsWith('Status:')) {
        currentStage = 'Finalizando e validando imagem...';
      } else if (total > 0) {
        if (done === total) {
          currentStage = `Camadas concluídas (${done}/${total}) — finalizando...`;
        } else if (extracting > 0) {
          currentStage = `Extraindo camadas (${done}/${total} concluídas)...`;
        } else if (downloading > 0) {
          currentStage = `Baixando camadas (${done}/${total} concluídas)...`;
        } else {
          currentStage = `Preparando camadas (${done}/${total})...`;
        }
      } else if (lastLine.includes('Pulling from')) {
        currentStage = 'Consultando manifesto da imagem...';
      }

      const progressPct =
        total > 0 ? Math.min(99, Math.max(2, Math.round((weighted / total) * 100))) : null;

      options?.onProgress?.({
        layersTotal: total,
        layersDone: done,
        progressPct,
        currentStage,
        lastLine: lastLine.slice(0, 180),
      });
    };

    const processLine = (raw: string) => {
      const cleaned = raw.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').trim();
      if (!cleaned) return;

      const layerMatch = cleaned.match(/^([a-f0-9]{6,20}):\s+(.+)$/i);
      if (layerMatch) {
        const id = layerMatch[1];
        const msg = layerMatch[2];
        const lower = msg.toLowerCase();
        if (lower.startsWith('pull complete') || lower.startsWith('already exists')) {
          layerState.set(id, 'done');
        } else if (lower.startsWith('extracting') || lower.startsWith('verifying checksum') || lower.startsWith('download complete')) {
          layerState.set(id, 'extracting');
        } else if (lower.startsWith('downloading')) {
          layerState.set(id, 'downloading');
        } else if (!layerState.has(id)) {
          layerState.set(id, 'pending');
        }
      }
      emitProgress(cleaned);
    };

    const consumeChunk = (chunk: Buffer, isStderr: boolean) => {
      resetIdleTimer();
      const text = chunk.toString('utf-8');
      if (isStderr) {
        stderrAcc = (stderrAcc + text).slice(-8192);
      } else {
        stdoutTail = (stdoutTail + text).slice(-4096);
      }

      lineBuffer += text;
      const parts = lineBuffer.split(/[\r\n]+/);
      lineBuffer = parts.pop() ?? '';
      for (const part of parts) {
        processLine(part);
      }
    };

    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    const resetIdleTimer = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        if (!settled) {
          errorReason = 'idle-timeout';
          try {
            child.kill('SIGTERM');
          } catch {
            // ignore
          }
        }
      }, DOCKER_PULL_IDLE_TIMEOUT_MS);
    };

    const maxTimer = setTimeout(() => {
      if (!settled) {
        errorReason = 'max-timeout';
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
      }
    }, DOCKER_PULL_MAX_DURATION_MS);

    resetIdleTimer();

    const finish = (ok: boolean, detail: string) => {
      if (settled) return;
      settled = true;
      if (idleTimer) clearTimeout(idleTimer);
      clearTimeout(maxTimer);
      if (lineBuffer.trim()) {
        processLine(lineBuffer);
        lineBuffer = '';
      }
      resolve({
        ok,
        errorReason: ok ? undefined : errorReason ?? (options?.isCancelled?.() ? 'cancelled' : 'failed'),
        stderr: detail,
      });
    };

    child.stdout?.on('data', (chunk: Buffer) => consumeChunk(chunk, false));
    child.stderr?.on('data', (chunk: Buffer) => consumeChunk(chunk, true));

    child.once('error', (err) => {
      finish(false, err.message || 'Falha ao iniciar processo docker pull.');
    });

    child.once('close', (code, signal) => {
      if (code === 0) {
        finish(true, '');
        return;
      }
      if (options?.isCancelled?.()) {
        errorReason = 'cancelled';
        finish(false, 'Cancelado pelo usuário.');
        return;
      }
      const combined = stderrAcc.trim() || stdoutTail.trim();
      const fallback = signal
        ? `Processo encerrado pelo sinal ${signal}.`
        : `docker pull encerrou com código ${code ?? 'desconhecido'}.`;
      finish(false, combined || fallback);
    });
  });
}

async function getDiskStatsForPath(targetPath: string): Promise<{
  totalBytes: number | null;
  usedBytes: number | null;
  freeBytes: number | null;
}> {
  let probe = targetPath;
  while (probe !== '/' && !fs.existsSync(probe)) {
    probe = path.posix.dirname(probe);
  }
  const res = await execCmd('df', ['-B1', '--output=size,used,avail', probe], 5000);
  if (!res.ok) return { totalBytes: null, usedBytes: null, freeBytes: null };
  const lines = res.stdout.trim().split('\n');
  const last = lines[lines.length - 1]?.trim().split(/\s+/);
  if (!last || last.length < 3) return { totalBytes: null, usedBytes: null, freeBytes: null };
  const totalBytes = Number(last[0]);
  const usedBytes = Number(last[1]);
  const freeBytes = Number(last[2]);
  return {
    totalBytes: Number.isFinite(totalBytes) ? totalBytes : null,
    usedBytes: Number.isFinite(usedBytes) ? usedBytes : null,
    freeBytes: Number.isFinite(freeBytes) ? freeBytes : null,
  };
}

async function getDirectoryUsageBytes(dirPath: string): Promise<number> {
  if (!dirPath || !fs.existsSync(dirPath)) return 0;
  const res = await execCmd('du', ['-sb', dirPath], 5000);
  if (!res.ok) return 0;
  const firstToken = res.stdout.trim().split(/\s+/)[0];
  const bytes = Number(firstToken);
  return Number.isFinite(bytes) ? bytes : 0;
}

interface DockerEnvironmentInfo {
  driver: DockerDriverMode;
  driverLabel: string;
  dockerInstalled: boolean;
  daemonRunning: boolean;
  daemonMessage: string | null;
  dockerVersion: string | null;
  activeDataRoot: string;
  activeStorageDriver: string;
  pquotaSupported: boolean;
}

async function detectDockerEnvironment(): Promise<DockerEnvironmentInfo> {
  const versionRes = await execCmd('docker', ['--version'], 4000);
  if (versionRes.ok) {
    const versionMatch = versionRes.stdout.match(/Docker version\s+([^,\s]+)/i);
    const dockerVersion = versionMatch?.[1] ?? versionRes.stdout.trim();
    const infoRes = await execCmd('docker', ['info', '--format', '{{json .}}'], 8000);
    if (infoRes.ok) {
      try {
        const parsed = JSON.parse(infoRes.stdout) as {
          DockerRootDir?: string;
          Driver?: string;
          DriverStatus?: Array<[string, string]>;
          ServerVersion?: string;
        };
        const driverName = parsed.Driver || 'overlay2';
        const backingFs =
          parsed.DriverStatus?.find(([k]) => k.toLowerCase().includes('backing filesystem'))?.[1] ||
          '';
        const pquotaSupported =
          driverName === 'btrfs' ||
          driverName === 'zfs' ||
          (driverName === 'overlay2' && backingFs.toLowerCase().includes('xfs'));
        return {
          driver: 'docker-cli',
          driverLabel: `Docker Engine ${parsed.ServerVersion || dockerVersion}`,
          dockerInstalled: true,
          daemonRunning: true,
          daemonMessage: null,
          dockerVersion: parsed.ServerVersion || dockerVersion,
          activeDataRoot: parsed.DockerRootDir || '/var/lib/docker',
          activeStorageDriver: driverName,
          pquotaSupported,
        };
      } catch {
        // Fall through
      }
    }
    return {
      driver: 'docker-unavailable',
      driverLabel: 'Docker CLI instalado (daemon parado)',
      dockerInstalled: true,
      daemonRunning: false,
      daemonMessage:
        'O daemon docker.service não está respondendo. Inicie com: sudo systemctl enable --now docker',
      dockerVersion,
      activeDataRoot: '/var/lib/docker',
      activeStorageDriver: 'overlay2',
      pquotaSupported: false,
    };
  }

  // Check if we are on a real Linux LXC host without Docker installed vs sandbox preview
  const lxcInfo = await lxcService.listContainers();
  if (lxcInfo.driver !== 'sandbox-store') {
    return {
      driver: 'docker-unavailable',
      driverLabel: 'Docker não instalado no host',
      dockerInstalled: false,
      daemonRunning: false,
      daemonMessage:
        'Docker não foi encontrado neste servidor Debian. A instalação é opcional: execute "sudo apt update && sudo apt install -y docker.io docker-compose-v2" e recarregue esta aba.',
      dockerVersion: null,
      activeDataRoot: '/var/lib/docker',
      activeStorageDriver: 'overlay2',
      pquotaSupported: false,
    };
  }

  return {
    driver: 'sandbox-store',
    driverLabel: 'Sandbox Preview (simulação persistente)',
    dockerInstalled: true,
    daemonRunning: true,
    daemonMessage: null,
    dockerVersion: '26.1.5+dfsg1 (Debian 13 preview)',
    activeDataRoot: '/var/lib/docker',
    activeStorageDriver: 'overlay2',
    pquotaSupported: true,
  };
}

function readRealDaemonJson(fallbackDataRoot: string, fallbackDriver: string): {
  dataRoot: string;
  storageDriver: string;
  logMaxSize: string;
  logMaxFile: string;
  liveRestore: boolean;
  rawObject: Record<string, unknown>;
} {
  let rawObject: Record<string, unknown> = {};
  if (fs.existsSync(DAEMON_JSON_PATH)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(DAEMON_JSON_PATH, 'utf-8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        rawObject = parsed as Record<string, unknown>;
      }
    } catch {
      rawObject = {};
    }
  }
  const logOpts =
    rawObject['log-opts'] && typeof rawObject['log-opts'] === 'object'
      ? (rawObject['log-opts'] as Record<string, unknown>)
      : {};
  return {
    dataRoot:
      typeof rawObject['data-root'] === 'string' && rawObject['data-root'].trim()
        ? rawObject['data-root'].trim()
        : fallbackDataRoot,
    storageDriver:
      typeof rawObject['storage-driver'] === 'string' && rawObject['storage-driver'].trim()
        ? rawObject['storage-driver'].trim()
        : fallbackDriver,
    logMaxSize:
      typeof logOpts['max-size'] === 'string' && logOpts['max-size'].trim()
        ? logOpts['max-size'].trim()
        : '10m',
    logMaxFile:
      typeof logOpts['max-file'] === 'string' && logOpts['max-file'].trim()
        ? logOpts['max-file'].trim()
        : '3',
    liveRestore: rawObject['live-restore'] !== false,
    rawObject,
  };
}

function ipv4ToInt(ip: string): number {
  const parts = ip.split('.').map(Number);
  return (
    (((parts[0] << 24) >>> 0) +
      ((parts[1] << 16) >>> 0) +
      ((parts[2] << 8) >>> 0) +
      parts[3]) >>>
    0
  );
}

function intToIpv4(num: number): string {
  const u = num >>> 0;
  return `${(u >>> 24) & 255}.${(u >>> 16) & 255}.${(u >>> 8) & 255}.${u & 255}`;
}

function parseCidrInfo(cidr: string): {
  ip: string;
  prefix: number;
  networkInt: number;
  broadcastInt: number;
  networkCidr: string;
} {
  const trimmed = cidr.trim();
  if (!IPV4_CIDR_REGEX.test(trimmed)) {
    throw new DockerValidationError(
      `Sub-rede CIDR inválida ("${trimmed}"). Use o formato IPv4/prefixo (ex.: 10.0.0.0/16 ou 192.168.1.0/24).`
    );
  }
  const [ip, prefixStr] = trimmed.split('/');
  const prefix = Number(prefixStr);
  const ipInt = ipv4ToInt(ip);
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  const networkInt = (ipInt & mask) >>> 0;
  const broadcastInt = (networkInt | (~mask >>> 0)) >>> 0;
  return {
    ip,
    prefix,
    networkInt,
    broadcastInt,
    networkCidr: `${intToIpv4(networkInt)}/${prefix}`,
  };
}

function isIpInCidr(ip: string, cidr: string): boolean {
  if (!IPV4_REGEX.test(ip) || !IPV4_CIDR_REGEX.test(cidr)) return false;
  const parsed = parseCidrInfo(cidr);
  const target = ipv4ToInt(ip);
  return target > parsed.networkInt && target < parsed.broadcastInt;
}

function isLikelyShellOnlyImage(image: string, command: string): boolean {
  const trimmedCmd = command.trim();
  if (trimmedCmd) {
    const firstToken = trimmedCmd.split(/\s+/)[0]?.replace(/^["']|["']$/g, '') ?? '';
    return SHELL_ONLY_COMMANDS.has(firstToken);
  }
  const withoutDigest = image.split('@')[0] ?? image;
  const withoutTag = withoutDigest.includes(':')
    ? withoutDigest.slice(0, withoutDigest.lastIndexOf(':'))
    : withoutDigest;
  const repoSegment = withoutTag.split('/').pop()?.toLowerCase() ?? '';
  return SHELL_BASE_IMAGE_REPOS.has(repoSegment);
}

async function ensureLoopKernelModules(): Promise<void> {
  await execCmd('modprobe', ['loop'], 4000);
  await execCmd('modprobe', ['ext4'], 4000);
}

async function prepareLoopDiskVolume(
  name: string,
  dataPath: string,
  sizeGb: number
): Promise<string> {
  const parentDir = path.posix.dirname(dataPath);
  const loopImgPath = path.posix.join(parentDir, `.${name}.disk.img`);
  fs.mkdirSync(dataPath, { recursive: true, mode: 0o755 });

  // Check if already mounted
  const mountCheck = await execCmd('mountpoint', ['-q', dataPath], 4000);
  if (mountCheck.ok) {
    return loopImgPath;
  }

  await ensureLoopKernelModules();

  if (!fs.existsSync(loopImgPath)) {
    const trunc = await execCmd('truncate', ['-s', `${sizeGb}G`, loopImgPath], 10000);
    if (!trunc.ok) {
      throw new DockerValidationError(
        `Falha ao criar arquivo de disco virtual (${sizeGb}G): ${trunc.stderr}`,
        500
      );
    }
    const mkfs = await execCmd('mkfs.ext4', ['-F', '-q', loopImgPath], 30000);
    if (!mkfs.ok) {
      throw new DockerValidationError(
        `Falha ao formatar volume ext4 de ${sizeGb}G: ${mkfs.stderr}`,
        500
      );
    }
  }

  const mnt = await execCmd('mount', ['-o', 'loop', loopImgPath, dataPath], 10000);
  if (!mnt.ok) {
    throw new DockerValidationError(
      `Falha ao montar volume de disco em "${dataPath}": ${mnt.stderr}`,
      500
    );
  }
  return loopImgPath;
}

async function ensureContainerLoopVolumeMounted(
  name: string,
  state: StoredDockerStateFile
): Promise<void> {
  const meta = state.containerMeta[name];
  if (!meta || meta.diskQuotaMode !== 'loop-volume' || !meta.dataPath) return;
  const parentDir = path.posix.dirname(meta.dataPath);
  const loopImgPath = meta.loopImagePath || path.posix.join(parentDir, `.${name}.disk.img`);
  if (!fs.existsSync(loopImgPath)) return;

  const mountCheck = await execCmd('mountpoint', ['-q', meta.dataPath], 4000);
  if (mountCheck.ok) return;

  await ensureLoopKernelModules();
  fs.mkdirSync(meta.dataPath, { recursive: true, mode: 0o755 });
  const mnt = await execCmd('mount', ['-o', 'loop', loopImgPath, meta.dataPath], 10000);
  if (!mnt.ok) {
    systemLogService.record({
      level: 'warn',
      category: 'docker',
      source: 'dockerService.ensureContainerLoopVolumeMounted',
      message: `Aviso ao remontar volume loop de "${name}" em ${meta.dataPath}: ${mnt.stderr.trim()}`,
    });
  }
}

async function expandLoopDiskVolume(
  dataPath: string,
  loopImagePath: string,
  newSizeGb: number
): Promise<void> {
  if (!fs.existsSync(loopImagePath)) {
    throw new DockerValidationError(
      `Arquivo de imagem loop não encontrado em "${loopImagePath}".`,
      404
    );
  }
  await ensureLoopKernelModules();
  const trunc = await execCmd('truncate', ['-s', `${newSizeGb}G`, loopImagePath], 10000);
  if (!trunc.ok) {
    throw new DockerValidationError(`Erro ao expandir arquivo de disco: ${trunc.stderr}`, 500);
  }
  const losetupFind = await execCmd('losetup', ['-j', loopImagePath], 5000);
  const loopDev = losetupFind.ok ? losetupFind.stdout.split(':')[0]?.trim() : '';
  if (loopDev && loopDev.startsWith('/dev/loop')) {
    await execCmd('losetup', ['-c', loopDev], 5000);
    const resize = await execCmd('resize2fs', [loopDev], 30000);
    if (!resize.ok) {
      throw new DockerValidationError(`Erro no resize2fs online: ${resize.stderr}`, 500);
    }
  } else {
    await execCmd('e2fsck', ['-f', '-p', loopImagePath], 30000);
    const resize = await execCmd('resize2fs', [loopImagePath], 30000);
    if (!resize.ok) {
      throw new DockerValidationError(`Erro no resize2fs offline: ${resize.stderr}`, 500);
    }
    if (fs.existsSync(dataPath)) {
      await execCmd('mount', ['-o', 'loop', loopImagePath, dataPath], 8000);
    }
  }
}

async function unmountLoopIfPresent(dataPath: string): Promise<void> {
  if (!dataPath || !fs.existsSync(dataPath)) return;
  const check = await execCmd('mountpoint', ['-q', dataPath], 4000);
  if (check.ok) {
    await execCmd('umount', [dataPath], 10000);
  }
}

function validateNetworkAndStaticIp(
  network: string,
  staticIpv4: string | null,
  networkDetails: DockerNetworkInfo[],
  existingContainers: DockerContainer[] = [],
  excludeContainerName?: string
): DockerNetworkInfo | null {
  const netInfo = networkDetails.find((n) => n.name === network) ?? null;
  if (!staticIpv4) return netInfo;

  if (BUILTIN_DOCKER_NETWORKS.has(network)) {
    throw new DockerValidationError(
      `A rede Docker padrão "${network}" não aceita IP fixo (--ip). Para dar um IP da rede do servidor ao contêiner Docker, crie/selecione uma rede LAN (macvlan) na aba "Rede e Portas".`,
      400
    );
  }

  if (netInfo && !netInfo.supportsStaticIp) {
    throw new DockerValidationError(
      `A rede "${network}" não possui sub-rede IPAM configurada para aceitar IPv4 fixo.`,
      400
    );
  }

  if (netInfo?.subnet && !isIpInCidr(staticIpv4, netInfo.subnet)) {
    throw new DockerValidationError(
      `O IP ${staticIpv4} não pertence à sub-rede ${netInfo.subnet} da rede "${network}".`,
      400
    );
  }

  if (netInfo?.gateway && staticIpv4 === netInfo.gateway) {
    throw new DockerValidationError(
      `O IP ${staticIpv4} coincide com o gateway da rede "${network}". Escolha outro endereço livre.`,
      400
    );
  }

  const conflict = existingContainers.find((c) => {
    if (excludeContainerName && c.name.toLowerCase() === excludeContainerName.toLowerCase()) {
      return false;
    }
    if (c.network !== network) return false;
    return c.staticIpv4 === staticIpv4 || c.ipv4 === staticIpv4;
  });
  if (conflict) {
    throw new DockerValidationError(
      `O IP ${staticIpv4} já está em uso pelo contêiner Docker "${conflict.name}" na rede "${network}". Escolha outro endereço livre.`,
      409
    );
  }

  return netInfo;
}

function stripDockerFlagPair(args: string[], flag: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === flag) {
      i += 1;
      continue;
    }
    out.push(args[i]);
  }
  return out;
}

async function execDockerWithCgroupFallback(
  args: string[],
  timeoutMs: number
): Promise<{ ok: boolean; stdout: string; stderr: string; strippedFlags: string[] }> {
  const first = await execCmd('docker', args, timeoutMs);
  if (first.ok) {
    return { ...first, strippedFlags: [] };
  }

  const lowerErr = first.stderr.toLowerCase();
  const strippedFlags: string[] = [];
  let retryArgs = [...args];

  if (
    retryArgs.includes('--blkio-weight') &&
    (lowerErr.includes('blkio') ||
      lowerErr.includes('io.bfq') ||
      lowerErr.includes('bfq') ||
      lowerErr.includes('weight'))
  ) {
    retryArgs = stripDockerFlagPair(retryArgs, '--blkio-weight');
    strippedFlags.push('--blkio-weight');
  }

  if (
    retryArgs.includes('--memory-swap') &&
    (lowerErr.includes('memory-swap') ||
      lowerErr.includes('swap limit') ||
      lowerErr.includes('memory.swap'))
  ) {
    retryArgs = stripDockerFlagPair(retryArgs, '--memory-swap');
    strippedFlags.push('--memory-swap');
  }

  if (strippedFlags.length === 0) {
    return { ...first, strippedFlags: [] };
  }

  systemLogService.record({
    level: 'warn',
    category: 'docker',
    source: 'dockerService.execDockerWithCgroupFallback',
    message: `Kernel/cgroup v2 recusou ${strippedFlags.join(', ')}; repetindo operação Docker automaticamente sem esses parâmetros.`,
  });

  const retry = await execCmd('docker', retryArgs, timeoutMs);
  return { ...retry, strippedFlags };
}

function buildRunArgs(
  name: string,
  params: {
    image: string;
    restartPolicy: DockerRestartPolicy;
    command: string;
    keepInteractiveTty: boolean;
    cpuNumeric: number | null;
    cpuWeight: number;
    cpusetCpus: string;
    memoryBytes: number | null;
    swapBytes: number | null;
    pidsLimit: string;
    ioWeight: number;
    dataPath: string;
    dataMountTarget: string;
    diskQuotaGb: number | null;
    diskQuotaMode: DockerDiskQuotaMode;
    mounts: DockerMountMapping[];
    network: string;
    networkInfo?: DockerNetworkInfo | null;
    staticIpv4: string | null;
    ports: DockerPortMapping[];
    environmentVars: DockerEnvVar[];
  },
  subcommand: 'run' | 'create'
): string[] {
  const args: string[] = [subcommand];
  if (subcommand === 'run') {
    args.push('-d');
  }
  if (params.keepInteractiveTty) {
    args.push('-t', '-i');
  }
  args.push('--name', name);
  args.push('--restart', params.restartPolicy);

  if (params.cpuNumeric !== null) {
    args.push('--cpus', String(params.cpuNumeric));
  }
  if (params.cpuWeight > 0 && params.cpuWeight !== 1024) {
    args.push('--cpu-shares', String(params.cpuWeight));
  }
  if (params.cpusetCpus) {
    args.push('--cpuset-cpus', params.cpusetCpus);
  }
  if (params.memoryBytes !== null) {
    args.push('--memory', String(params.memoryBytes));
    if (params.swapBytes !== null) {
      // Docker --memory-swap is total (RAM + Swap)
      args.push('--memory-swap', String(params.memoryBytes + params.swapBytes));
    } else {
      args.push('--memory-swap', '-1');
    }
  }
  if (params.pidsLimit !== 'Ilimitado') {
    args.push('--pids-limit', params.pidsLimit);
  }
  // Avoid passing --blkio-weight when default (500) because Debian 13 cgroup v2 without BFQ can reject it
  if (params.ioWeight >= 10 && params.ioWeight <= 1000 && params.ioWeight !== 500) {
    args.push('--blkio-weight', String(params.ioWeight));
  }

  if (params.diskQuotaMode === 'storage-opt' && params.diskQuotaGb !== null) {
    args.push('--storage-opt', `size=${params.diskQuotaGb}G`);
  }

  if (params.network && params.network !== 'bridge') {
    args.push('--network', params.network);
  }
  if (params.staticIpv4 && !BUILTIN_DOCKER_NETWORKS.has(params.network)) {
    args.push('--ip', params.staticIpv4);
  }

  const isDirectLanOrHost =
    params.network === 'host' ||
    params.network === 'none' ||
    Boolean(params.networkInfo?.isLan);

  if (!isDirectLanOrHost) {
    for (const p of params.ports) {
      const prefix = p.hostIp ? `${p.hostIp}:` : '';
      args.push('-p', `${prefix}${p.hostPort}:${p.containerPort}/${p.protocol}`);
    }
  }

  if (params.dataPath && params.dataMountTarget) {
    args.push('-v', `${params.dataPath}:${params.dataMountTarget}`);
  }

  for (const m of params.mounts) {
    if (m.target === params.dataMountTarget) continue;
    args.push('-v', `${m.source}:${m.target}${m.readOnly ? ':ro' : ''}`);
  }

  for (const env of params.environmentVars) {
    args.push('-e', `${env.key}=${env.value}`);
  }

  args.push(params.image);

  const cmdArgs = splitCommandArgs(params.command);
  if (cmdArgs.length > 0) {
    args.push(...cmdArgs);
  }

  return args;
}

interface DockerStatsRaw {
  Name?: string;
  ID?: string;
  CPUPerc?: string;
  MemUsage?: string;
  MemPerc?: string;
  NetIO?: string;
  PIDs?: string;
}

interface DockerInspectRaw {
  Id?: string;
  Name?: string;
  Created?: string;
  Config?: {
    Image?: string;
    Env?: string[];
    Cmd?: string[];
    Tty?: boolean;
    OpenStdin?: boolean;
  };
  State?: {
    Status?: string;
    Running?: boolean;
    Paused?: boolean;
    Restarting?: boolean;
    OOMKilled?: boolean;
    ExitCode?: number;
    Error?: string;
    StartedAt?: string;
    FinishedAt?: string;
  };
  HostConfig?: {
    NanoCpus?: number;
    CpuShares?: number;
    CpusetCpus?: string;
    Memory?: number;
    MemorySwap?: number;
    PidsLimit?: number | null;
    BlkioWeight?: number;
    NetworkMode?: string;
    RestartPolicy?: { Name?: string };
    StorageOpt?: Record<string, string> | null;
    PortBindings?: Record<string, Array<{ HostIp?: string; HostPort?: string }> | null>;
  };
  Mounts?: Array<{
    Type?: string;
    Source?: string;
    Destination?: string;
    RW?: boolean;
  }>;
  NetworkSettings?: {
    IPAddress?: string;
    Networks?: Record<
      string,
      {
        IPAddress?: string;
        IPAMConfig?: { IPv4Address?: string } | null;
      }
    >;
  };
}

function formatBytesLimit(bytes: number): string {
  if (!bytes || bytes <= 0) return 'Ilimitado';
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 1 && Math.abs(gb - Math.round(gb * 10) / 10) < 0.01) {
    return `${Math.round(gb * 10) / 10} GB`;
  }
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

function mapDockerState(rawState?: DockerInspectRaw['State']): DockerContainerState {
  if (rawState?.Paused) return 'PAUSED';
  if (rawState?.Restarting) return 'RESTARTING';
  if (rawState?.Running) return 'RUNNING';
  return 'STOPPED';
}

async function verifyContainerRunningAfterStart(
  name: string,
  delayMs = 750
): Promise<{ ok: boolean; reason: string | null }> {
  await new Promise((resolve) => setTimeout(resolve, delayMs));
  const inspectRes = await execCmd('docker', ['inspect', name], 8000);
  if (!inspectRes.ok) {
    return { ok: true, reason: null };
  }

  let item: DockerInspectRaw | null = null;
  try {
    const arr = JSON.parse(inspectRes.stdout) as DockerInspectRaw[];
    item = arr[0] ?? null;
  } catch {
    return { ok: true, reason: null };
  }
  if (!item) return { ok: true, reason: null };

  const st = item.State;
  const running = Boolean(st?.Running) && !st?.Restarting;
  if (running) {
    return { ok: true, reason: null };
  }

  const exitCode = typeof st?.ExitCode === 'number' ? st.ExitCode : null;
  const stateError = (st?.Error || '').trim();
  const oomKilled = Boolean(st?.OOMKilled);
  const hasTty = Boolean(item.Config?.Tty && item.Config?.OpenStdin);

  const logsRes = await execCmd('docker', ['logs', '--tail', '15', name], 5000);
  const combinedLogs = [logsRes.stdout, logsRes.stderr]
    .map((s) => s.trim())
    .filter(Boolean)
    .join('\n')
    .replace(/\r/g, '')
    .slice(-420);

  let reason: string;
  if (oomKilled) {
    reason = `O contêiner "${name}" iniciou mas foi encerrado por falta de memória RAM (OOMKilled). Aumente o limite de RAM em "Configurar".`;
  } else if (stateError) {
    reason = `O contêiner "${name}" falhou ao iniciar: ${stateError}`;
  } else if (exitCode === 0 && !hasTty) {
    reason = `O contêiner "${name}" iniciou e encerrou imediatamente (código 0) porque a imagem "${item.Config?.Image || ''}" não tem um serviço contínuo e está sem terminal interativo (-it). Abra "Configurar" e marque "Manter terminal ativo em segundo plano (-it)" ou defina um comando persistente.`;
  } else if (st?.Restarting) {
    reason = `O contêiner "${name}" entrou em loop de reinicialização (código ${exitCode ?? '?'}).${combinedLogs ? ` Últimos logs: ${combinedLogs}` : ' Abra os Logs do contêiner para ver o erro interno.'}`;
  } else {
    reason = `O contêiner "${name}" encerrou logo após iniciar (código ${exitCode ?? '?'}).${combinedLogs ? ` Últimos logs: ${combinedLogs}` : ' Abra os Logs do contêiner para investigar.'}`;
  }

  systemLogService.record({
    level: 'warn',
    category: 'docker',
    source: 'dockerService.verifyContainerRunningAfterStart',
    message: reason,
    details: {
      container: name,
      image: item.Config?.Image ?? null,
      exitCode,
      stateError: stateError || null,
      oomKilled,
      tty: Boolean(item.Config?.Tty),
      openStdin: Boolean(item.Config?.OpenStdin),
      restarting: Boolean(st?.Restarting),
    },
  });

  return { ok: false, reason };
}

async function listRealDockerContainers(stateFile: StoredDockerStateFile): Promise<DockerContainer[]> {
  const psRes = await execCmd('docker', ['ps', '-a', '--no-trunc', '--format', '{{.ID}}\t{{.Status}}'], 8000);
  if (!psRes.ok || !psRes.stdout.trim()) return [];

  const statusById = new Map<string, string>();
  const ids: string[] = [];
  for (const line of psRes.stdout.trim().split('\n')) {
    const [id, statusText] = line.split('\t');
    if (id) {
      ids.push(id.trim());
      statusById.set(id.trim(), statusText?.trim() || '');
    }
  }
  if (ids.length === 0) return [];

  const [inspectRes, statsRes] = await Promise.all([
    execCmd('docker', ['inspect', ...ids], 10000),
    execCmd('docker', ['stats', '--no-stream', '--format', '{{json .}}'], 12000),
  ]);

  if (!inspectRes.ok) return [];

  const statsByName = new Map<string, DockerStatsRaw>();
  if (statsRes.ok && statsRes.stdout.trim()) {
    for (const line of statsRes.stdout.trim().split('\n')) {
      try {
        const stat = JSON.parse(line) as DockerStatsRaw;
        if (stat.Name) {
          statsByName.set(stat.Name.replace(/^\//, ''), stat);
        }
      } catch {
        // Ignore malformed line
      }
    }
  }

  let inspected: DockerInspectRaw[] = [];
  try {
    inspected = JSON.parse(inspectRes.stdout) as DockerInspectRaw[];
  } catch {
    return [];
  }

  const containers: DockerContainer[] = [];
  for (const item of inspected) {
    const name = (item.Name || '').replace(/^\//, '');
    if (!name) continue;
    const id = (item.Id || '').slice(0, 12);
    const meta = stateFile.containerMeta[name];
    const state = mapDockerState(item.State);

    const nanoCpus = item.HostConfig?.NanoCpus || 0;
    const cpuNum = nanoCpus > 0 ? Math.round((nanoCpus / 1e9) * 100) / 100 : null;
    const cpuLimit = cpuNum !== null ? `${cpuNum} ${cpuNum === 1 ? 'vCPU' : 'vCPUs'}` : 'Ilimitado';

    const memBytes = item.HostConfig?.Memory || 0;
    const memoryLimit = formatBytesLimit(memBytes);
    const memSwapRaw = item.HostConfig?.MemorySwap ?? 0;
    let swapLimit = 'Ilimitado';
    if (memBytes > 0 && memSwapRaw > 0) {
      const swapOnly = Math.max(0, memSwapRaw - memBytes);
      swapLimit = swapOnly === 0 ? '0 MB' : formatBytesLimit(swapOnly);
    }

    const networkMode = item.HostConfig?.NetworkMode || 'bridge';
    const normalizedNetwork = networkMode === 'default' ? 'bridge' : networkMode;
    let ipv4: string | null = item.NetworkSettings?.IPAddress || null;
    let staticIpv4: string | null = meta?.staticIpv4 ?? null;
    if (item.NetworkSettings?.Networks) {
      const targetNetObj = item.NetworkSettings.Networks[normalizedNetwork];
      if (targetNetObj?.IPAMConfig?.IPv4Address) {
        staticIpv4 = targetNetObj.IPAMConfig.IPv4Address;
      }
      if (!ipv4 && targetNetObj?.IPAddress) {
        ipv4 = targetNetObj.IPAddress;
      }
      if (!ipv4) {
        const firstNet = Object.values(item.NetworkSettings.Networks).find((n) => n?.IPAddress);
        ipv4 = firstNet?.IPAddress || null;
      }
      if (!staticIpv4) {
        const firstStatic = Object.values(item.NetworkSettings.Networks).find(
          (n) => n?.IPAMConfig?.IPv4Address
        );
        staticIpv4 = firstStatic?.IPAMConfig?.IPv4Address || null;
      }
    }

    const ports: DockerPortMapping[] = [];
    const bindings = item.HostConfig?.PortBindings || {};
    for (const [containerKey, hostList] of Object.entries(bindings)) {
      const [cPortStr, protoRaw] = containerKey.split('/');
      const cPort = Number(cPortStr);
      const protocol = protoRaw === 'udp' ? 'udp' : 'tcp';
      if (!Number.isInteger(cPort) || !Array.isArray(hostList)) continue;
      for (const b of hostList) {
        const hPort = Number(b.HostPort);
        if (!Number.isInteger(hPort)) continue;
        ports.push({
          id: `prt-${hPort}-${cPort}-${protocol}`,
          hostIp: b.HostIp && b.HostIp !== '0.0.0.0' ? b.HostIp : undefined,
          hostPort: hPort,
          containerPort: cPort,
          protocol,
        });
      }
    }

    const rawMounts = item.Mounts || [];
    const primaryDataPath =
      meta?.dataPath ||
      rawMounts[0]?.Source ||
      path.posix.join(stateFile.defaultDataBaseDir, name);
    const primaryDataTarget = meta?.dataMountTarget || rawMounts[0]?.Destination || '/data';

    const mounts: DockerMountMapping[] = rawMounts
      .filter((m) => m.Source && m.Destination && m.Destination !== primaryDataTarget)
      .map((m, idx) => ({
        id: `mnt-${idx}-${m.Destination}`,
        source: m.Source!,
        target: m.Destination!,
        readOnly: m.RW === false,
      }));

    const environmentVars: DockerEnvVar[] = (item.Config?.Env || [])
      .filter((entry) => entry.includes('=') && !entry.startsWith('PATH='))
      .map((entry, idx) => {
        const eqIdx = entry.indexOf('=');
        return {
          id: `env-${idx}`,
          key: entry.slice(0, eqIdx),
          value: entry.slice(eqIdx + 1),
        };
      });

    const storageOptSize = item.HostConfig?.StorageOpt?.size || '';
    const diskQuota = meta?.diskQuota || (storageOptSize ? storageOptSize.toUpperCase() : 'Ilimitado');
    const diskQuotaMode: DockerDiskQuotaMode =
      meta?.diskQuotaMode || (storageOptSize ? 'storage-opt' : 'none');
    const quotaParsed = parseDiskQuota(diskQuota);

    const rawStat = statsByName.get(name);
    let cpuPercent = 0;
    let memoryUsedBytes = 0;
    let memoryLimitBytes: number | null = memBytes > 0 ? memBytes : null;
    let memoryPercent: number | null = null;
    let netRxBytes = 0;
    let netTxBytes = 0;
    let pidsCurrent = 0;

    if (rawStat && state === 'RUNNING') {
      cpuPercent = Number.parseFloat((rawStat.CPUPerc || '0').replace('%', '')) || 0;
      if (rawStat.MemUsage && rawStat.MemUsage.includes('/')) {
        const [usedPart, limitPart] = rawStat.MemUsage.split('/');
        memoryUsedBytes = parseHumanBytes(usedPart);
        const parsedLim = parseHumanBytes(limitPart);
        if (!memoryLimitBytes && parsedLim > 0) {
          memoryLimitBytes = parsedLim;
        }
      }
      memoryPercent = Number.parseFloat((rawStat.MemPerc || '0').replace('%', '')) || 0;
      if (rawStat.NetIO && rawStat.NetIO.includes('/')) {
        const [rxPart, txPart] = rawStat.NetIO.split('/');
        netRxBytes = parseHumanBytes(rxPart);
        netTxBytes = parseHumanBytes(txPart);
      }
      pidsCurrent = Number.parseInt(rawStat.PIDs || '0', 10) || 0;
    }

    const diskUsedBytes = await getDirectoryUsageBytes(primaryDataPath);

    const rpName = (item.HostConfig?.RestartPolicy?.Name || 'no') as DockerRestartPolicy;
    const restartPolicy: DockerRestartPolicy = (ALLOWED_RESTART_POLICIES as readonly string[]).includes(
      rpName
    )
      ? rpName
      : 'no';

    const pidsRaw = item.HostConfig?.PidsLimit;
    const pidsLimit =
      meta?.pidsLimit ||
      (typeof pidsRaw === 'number' && pidsRaw > 0 ? String(pidsRaw) : 'Ilimitado');

    const keepInteractiveTty =
      Boolean(item.Config?.Tty && item.Config?.OpenStdin) || Boolean(meta?.keepInteractiveTty);
    const exitCode =
      state === 'STOPPED' || state === 'RESTARTING'
        ? typeof item.State?.ExitCode === 'number'
          ? item.State.ExitCode
          : null
        : null;
    const stateError = item.State?.Error?.trim() ? item.State.Error.trim() : null;
    const oomKilled = Boolean(item.State?.OOMKilled);

    containers.push({
      id,
      name,
      image: item.Config?.Image || 'unknown',
      state,
      statusText: statusById.get(item.Id || '') || item.State?.Status || state,
      ipv4: ipv4 || staticIpv4 || null,
      staticIpv4,
      network: normalizedNetwork,
      restartPolicy,
      command: Array.isArray(item.Config?.Cmd) ? formatCommandArgs(item.Config!.Cmd!) : '',
      keepInteractiveTty,
      exitCode,
      stateError,
      oomKilled,
      cpuLimit,
      cpuWeight: item.HostConfig?.CpuShares || meta?.cpuWeight || 1024,
      cpusetCpus: item.HostConfig?.CpusetCpus || meta?.cpusetCpus || '',
      memoryLimit,
      swapLimit,
      pidsLimit,
      ioWeight: item.HostConfig?.BlkioWeight || meta?.ioWeight || 500,
      dataPath: primaryDataPath,
      dataMountTarget: primaryDataTarget,
      diskQuota,
      diskQuotaMode,
      mounts,
      ports,
      environmentVars,
      usage: {
        cpuPercent,
        memoryUsedBytes,
        memoryLimitBytes,
        memoryPercent,
        diskUsedBytes,
        diskQuotaBytes: quotaParsed.bytes,
        netRxBytes,
        netTxBytes,
        pidsCurrent,
      },
      createdAt: item.Created || new Date().toISOString(),
      lastActionAt: item.State?.StartedAt || item.Created || new Date().toISOString(),
    });
  }

  return containers.sort((a, b) => a.name.localeCompare(b.name));
}

async function listRealDockerImages(containers: DockerContainer[]): Promise<DockerImageInfo[]> {
  const res = await execCmd(
    'docker',
    ['images', '--no-trunc', '--format', '{{.ID}}\t{{.Repository}}\t{{.Tag}}\t{{.Size}}\t{{.CreatedAt}}'],
    8000
  );
  if (!res.ok || !res.stdout.trim()) return [];
  const usedCounts = new Map<string, number>();
  for (const c of containers) {
    usedCounts.set(c.image, (usedCounts.get(c.image) ?? 0) + 1);
  }
  const seen = new Set<string>();
  const images: DockerImageInfo[] = [];
  for (const line of res.stdout.trim().split('\n')) {
    const [id, repository, tag, sizeStr, createdAt] = line.split('\t');
    if (!id) continue;
    const key = `${id}-${repository}:${tag}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const fullRef = tag && tag !== '<none>' ? `${repository}:${tag}` : repository;
    images.push({
      id: id.trim().slice(0, 19),
      repository: repository || '<none>',
      tag: tag || '<none>',
      sizeBytes: parseHumanBytes(sizeStr || '0B'),
      createdAt: createdAt || '',
      inUseCount: usedCounts.get(fullRef) ?? 0,
    });
  }
  return images;
}

interface DockerNetworkInspectRaw {
  Id?: string;
  Name?: string;
  Driver?: string;
  Scope?: string;
  IPAM?: {
    Config?: Array<{
      Subnet?: string;
      Gateway?: string;
      IPRange?: string;
      AuxiliaryAddresses?: Record<string, string>;
    }>;
  };
  Options?: Record<string, string> | null;
  Containers?: Record<string, { Name?: string; IPv4Address?: string }> | null;
}

function getInterfaceMasterBridge(ifaceName: string): string | null {
  const clean = ifaceName.trim();
  if (!clean || !IFACE_NAME_REGEX.test(clean)) return null;
  const masterPath = `/sys/class/net/${clean}/master`;
  try {
    const target = fs.readlinkSync(masterPath);
    const masterName = path.basename(target);
    if (masterName && IFACE_NAME_REGEX.test(masterName) && masterName !== clean) {
      return masterName;
    }
  } catch {
    // not enslaved to a bridge/bond
  }
  return null;
}

async function listRealDockerNetworksDetailed(): Promise<{
  networks: string[];
  networkDetails: DockerNetworkInfo[];
}> {
  const lsRes = await execCmd('docker', ['network', 'ls', '--no-trunc', '--format', '{{.ID}}'], 5000);
  if (!lsRes.ok || !lsRes.stdout.trim()) {
    return {
      networks: ['bridge', 'host', 'none'],
      networkDetails: buildDefaultSandboxNetworks().filter((n) => n.isBuiltin),
    };
  }
  const ids = lsRes.stdout
    .trim()
    .split('\n')
    .map((id) => id.trim())
    .filter(Boolean);
  if (ids.length === 0) {
    return {
      networks: ['bridge', 'host', 'none'],
      networkDetails: buildDefaultSandboxNetworks().filter((n) => n.isBuiltin),
    };
  }

  const inspectRes = await execCmd('docker', ['network', 'inspect', ...ids], 8000);
  if (!inspectRes.ok || !inspectRes.stdout.trim()) {
    const namesRes = await execCmd('docker', ['network', 'ls', '--format', '{{.Name}}'], 5000);
    const names = namesRes.ok
      ? Array.from(
          new Set([
            'bridge',
            'host',
            'none',
            ...namesRes.stdout
              .trim()
              .split('\n')
              .map((n) => n.trim())
              .filter(Boolean),
          ])
        )
      : ['bridge', 'host', 'none'];
    return {
      networks: names,
      networkDetails: names.map((name) => ({
        id: name,
        name,
        driver: name === 'host' ? 'host' : name === 'none' ? 'null' : 'bridge',
        scope: 'local',
        subnet: null,
        gateway: null,
        ipRange: null,
        parentInterface: null,
        parentMasterBridge: null,
        isBuiltin: BUILTIN_DOCKER_NETWORKS.has(name),
        isLan: false,
        supportsStaticIp: !BUILTIN_DOCKER_NETWORKS.has(name),
        containersCount: 0,
      })),
    };
  }

  let parsed: DockerNetworkInspectRaw[] = [];
  try {
    parsed = JSON.parse(inspectRes.stdout) as DockerNetworkInspectRaw[];
  } catch {
    parsed = [];
  }

  const details: DockerNetworkInfo[] = [];
  for (const item of parsed) {
    const name = (item.Name || '').trim();
    if (!name) continue;
    const driver = (item.Driver || 'bridge').trim();
    const cfg = item.IPAM?.Config?.[0];
    const subnet = cfg?.Subnet?.trim() || null;
    const gateway = cfg?.Gateway?.trim() || null;
    const ipRange = cfg?.IPRange?.trim() || null;
    const parentInterface = item.Options?.parent?.trim() || null;
    const isBuiltin = BUILTIN_DOCKER_NETWORKS.has(name);
    const isLan = driver === 'macvlan' || driver === 'ipvlan';
    const parentMasterBridge =
      isLan && parentInterface ? getInterfaceMasterBridge(parentInterface) : null;
    const supportsStaticIp = !isBuiltin && Boolean(subnet);
    const containersCount = item.Containers ? Object.keys(item.Containers).length : 0;

    details.push({
      id: (item.Id || name).slice(0, 12),
      name,
      driver,
      scope: (item.Scope || 'local').trim(),
      subnet,
      gateway,
      ipRange,
      parentInterface,
      parentMasterBridge,
      isBuiltin,
      isLan,
      supportsStaticIp,
      containersCount,
    });
  }

  details.sort((a, b) => {
    if (a.isLan !== b.isLan) return a.isLan ? -1 : 1;
    if (a.isBuiltin !== b.isBuiltin) return a.isBuiltin ? 1 : -1;
    return a.name.localeCompare(b.name);
  });

  const networks = Array.from(new Set(['bridge', 'host', 'none', ...details.map((d) => d.name)]));
  return { networks, networkDetails: details };
}

async function repairBridgeSlaveLanNetworkReal(
  networkName: string
): Promise<{ network: DockerNetworkInfo; repaired: boolean; oldParent: string | null; newParent: string | null }> {
  const inspectRes = await execCmd('docker', ['network', 'inspect', networkName], 8000);
  if (!inspectRes.ok || !inspectRes.stdout.trim()) {
    throw new DockerValidationError(`Rede Docker "${networkName}" não encontrada.`, 404);
  }
  const parsed = JSON.parse(inspectRes.stdout) as DockerNetworkInspectRaw[];
  const net = parsed[0];
  if (!net) {
    throw new DockerValidationError(`Rede Docker "${networkName}" não encontrada.`, 404);
  }

  const driver = (net.Driver || '').trim().toLowerCase();
  const oldParent = net.Options?.parent?.trim() || null;
  if ((driver !== 'macvlan' && driver !== 'ipvlan') || !oldParent) {
    const list = await listRealDockerNetworksDetailed();
    const current = list.networkDetails.find((n) => n.name === networkName);
    if (!current) {
      throw new DockerValidationError(`Rede Docker "${networkName}" não encontrada.`, 404);
    }
    return { network: current, repaired: false, oldParent, newParent: oldParent };
  }

  const masterBridge = getInterfaceMasterBridge(oldParent);
  if (!masterBridge) {
    const list = await listRealDockerNetworksDetailed();
    const current = list.networkDetails.find((n) => n.name === networkName);
    if (!current) {
      throw new DockerValidationError(`Rede Docker "${networkName}" não encontrada.`, 404);
    }
    return { network: current, repaired: false, oldParent, newParent: oldParent };
  }

  const cfg = net.IPAM?.Config?.[0];
  const subnet = cfg?.Subnet?.trim() || '';
  const gateway = cfg?.Gateway?.trim() || '';
  const ipRange = cfg?.IPRange?.trim() || '';
  const auxAddresses = cfg?.AuxiliaryAddresses || {};
  const ipvlanMode = net.Options?.ipvlan_mode?.trim() || '';

  // Find all containers (running or stopped) attached to this network
  const attached: Array<{ name: string; staticIp: string | null; wasRunning: boolean }> = [];
  const psRes = await execCmd(
    'docker',
    ['ps', '-a', '--filter', `network=${networkName}`, '--format', '{{.Names}}'],
    8000
  );
  const candidateNames = new Set<string>();
  if (psRes.ok && psRes.stdout.trim()) {
    for (const n of psRes.stdout.trim().split('\n')) {
      if (n.trim()) candidateNames.add(n.trim());
    }
  }
  if (net.Containers) {
    for (const c of Object.values(net.Containers)) {
      if (c?.Name?.trim()) candidateNames.add(c.Name.trim());
    }
  }

  for (const ctName of candidateNames) {
    const ctInsp = await execCmd('docker', ['inspect', ctName], 5000);
    let staticIp: string | null = null;
    let wasRunning = false;
    if (ctInsp.ok && ctInsp.stdout.trim()) {
      try {
        const ctArr = JSON.parse(ctInsp.stdout) as Array<{
          State?: { Running?: boolean };
          NetworkSettings?: {
            Networks?: Record<
              string,
              { IPAMConfig?: { IPv4Address?: string }; IPAddress?: string }
            >;
          };
        }>;
        const ctObj = ctArr[0];
        wasRunning = Boolean(ctObj?.State?.Running);
        const netEp = ctObj?.NetworkSettings?.Networks?.[networkName];
        const candidateIp =
          netEp?.IPAMConfig?.IPv4Address?.trim() || netEp?.IPAddress?.trim() || '';
        if (candidateIp && IPV4_REGEX.test(candidateIp)) {
          staticIp = candidateIp;
        }
      } catch {
        // ignore parse errors
      }
    }
    attached.push({ name: ctName, staticIp, wasRunning });
    if (wasRunning) {
      await execCmd('docker', ['stop', ctName], 15000);
    }
    await execCmd('docker', ['network', 'disconnect', '-f', networkName, ctName], 10000);
  }

  // Also force-disconnect any remaining container IDs listed in network inspect
  if (net.Containers) {
    for (const cid of Object.keys(net.Containers)) {
      await execCmd('docker', ['network', 'disconnect', '-f', networkName, cid], 8000);
    }
  }

  const rmRes = await execCmd('docker', ['network', 'rm', networkName], 15000);
  if (!rmRes.ok) {
    throw new DockerValidationError(
      `Não foi possível recriar a rede "${networkName}" para trocar a interface pai "${oldParent}" por "${masterBridge}": ${rmRes.stderr.trim()}`,
      400
    );
  }

  await execCmd('modprobe', [driver], 4000);

  const createArgs = ['network', 'create', '--driver', driver];
  if (subnet) createArgs.push(`--subnet=${subnet}`);
  if (gateway) createArgs.push(`--gateway=${gateway}`);
  if (ipRange) createArgs.push(`--ip-range=${ipRange}`);
  for (const [k, v] of Object.entries(auxAddresses)) {
    if (k && v && IPV4_REGEX.test(v)) {
      createArgs.push(`--aux-address=${k}=${v}`);
    }
  }
  createArgs.push('-o', `parent=${masterBridge}`);
  if (driver === 'ipvlan') {
    createArgs.push('-o', `ipvlan_mode=${ipvlanMode || 'l2'}`);
  }
  createArgs.push(networkName);

  const createRes = await execCmd('docker', createArgs, 15000);
  if (!createRes.ok) {
    throw new DockerValidationError(
      `Falha ao recriar rede LAN "${networkName}" sobre "${masterBridge}": ${createRes.stderr.trim()}`,
      400
    );
  }

  // Reconnect previously attached containers
  for (const item of attached) {
    const connArgs = ['network', 'connect'];
    if (item.staticIp) {
      connArgs.push('--ip', item.staticIp);
    }
    connArgs.push(networkName, item.name);
    await execCmd('docker', connArgs, 10000);
  }

  systemLogService.record({
    level: 'info',
    category: 'docker',
    source: 'dockerService.repairLanNetwork',
    message: `Rede Docker LAN "${networkName}" (${driver}) corrigida automaticamente: interface pai alterada de "${oldParent}" (porta da bridge ${masterBridge}) para "${masterBridge}".`,
  });

  const refreshed = await listRealDockerNetworksDetailed();
  const updated = refreshed.networkDetails.find((n) => n.name === networkName);
  if (!updated) {
    throw new DockerValidationError(`Rede "${networkName}" recriada, mas não encontrada ao inspecionar.`, 500);
  }
  return { network: updated, repaired: true, oldParent, newParent: masterBridge };
}

function pickNextFreeIpInSubnet(
  subnetCidr: string,
  anchorIp: string,
  usedIps: Set<string>
): string | null {
  try {
    const { networkInt, broadcastInt } = parseCidrInfo(subnetCidr);
    const anchorInt = IPV4_REGEX.test(anchorIp) ? ipv4ToInt(anchorIp) : networkInt + 10;
    const startInt = Math.max(networkInt + 1, Math.min(broadcastInt - 1, anchorInt + 1));

    for (let offset = 0; offset < 254; offset += 1) {
      const candidateInt = startInt + offset;
      if (candidateInt >= broadcastInt) break;
      const ip = intToIpv4(candidateInt);
      if (!usedIps.has(ip)) return ip;
    }

    for (let candidateInt = networkInt + 2; candidateInt < broadcastInt; candidateInt += 1) {
      if (candidateInt - (networkInt + 2) > 254) break;
      const ip = intToIpv4(candidateInt);
      if (!usedIps.has(ip)) return ip;
    }
  } catch {
    // ignore
  }
  return null;
}

async function detectHostLanNetworkSuggestion(
  networkDetails: DockerNetworkInfo[],
  dockerContainers: DockerContainer[]
): Promise<DockerLanNetworkSuggestion | null> {
  const [routeRes, ipAddrRes] = await Promise.all([
    execCmd('ip', ['route', 'show', 'default'], 4000),
    execCmd('ip', ['-j', 'addr'], 4000),
  ]);

  let defaultIface = '';
  let defaultGateway = '';
  if (routeRes.ok && routeRes.stdout.trim()) {
    const firstLine = routeRes.stdout.trim().split('\n')[0] || '';
    const gwMatch = firstLine.match(/\bvia\s+([0-9.]+)/);
    const devMatch = firstLine.match(/\bdev\s+([^\s]+)/);
    if (gwMatch?.[1] && IPV4_REGEX.test(gwMatch[1])) defaultGateway = gwMatch[1];
    if (devMatch?.[1]) defaultIface = devMatch[1];
  }

  const availableInterfaces: DockerHostInterfaceOption[] = [];
  const usedIps = new Set<string>();
  let hostIp = '';
  let hostPrefix = 24;

  if (ipAddrRes.ok && ipAddrRes.stdout.trim()) {
    try {
      const items = JSON.parse(ipAddrRes.stdout) as Array<{
        ifname?: string;
        operstate?: string;
        flags?: string[];
        master?: string;
        linkinfo?: { info_kind?: string };
        addr_info?: Array<{ family?: string; local?: string; prefixlen?: number }>;
      }>;
      for (const item of items) {
        const name = (item.ifname || '').trim();
        if (!name || name === 'lo') continue;
        if (
          name.startsWith('veth') ||
          name.startsWith('docker') ||
          name.startsWith('br-') ||
          name.startsWith('lxcbr') ||
          name.startsWith('virbr')
        ) {
          continue;
        }
        const isBridge =
          item.linkinfo?.info_kind === 'bridge' ||
          fs.existsSync(`/sys/class/net/${name}/bridge`);
        const masterBridge =
          (typeof item.master === 'string' && item.master.trim() ? item.master.trim() : null) ||
          getInterfaceMasterBridge(name);
        const v4 = (item.addr_info || []).find(
          (a) => a.family === 'inet' && a.local && IPV4_REGEX.test(a.local) && a.prefixlen
        );
        if (v4?.local) usedIps.add(v4.local);
        const isUp =
          item.operstate === 'UP' ||
          (Array.isArray(item.flags) && item.flags.includes('UP'));
        const isDefault = Boolean(defaultIface && name === defaultIface);

        availableInterfaces.push({
          name,
          ipv4Cidr: v4?.local && v4.prefixlen ? `${v4.local}/${v4.prefixlen}` : null,
          isBridge,
          isDefaultRoute: isDefault,
          isUp,
          masterBridge,
        });

        if (isDefault && v4?.local && v4.prefixlen) {
          hostIp = v4.local;
          hostPrefix = v4.prefixlen;
        }
      }
    } catch {
      // fallback below
    }
  }

  if (!hostIp) {
    const osIfaces = os.networkInterfaces();
    for (const [name, addrs] of Object.entries(osIfaces)) {
      if (
        name === 'lo' ||
        name.startsWith('veth') ||
        name.startsWith('docker') ||
        name.startsWith('br-') ||
        name.startsWith('lxcbr') ||
        name.startsWith('virbr')
      ) {
        continue;
      }
      const v4 = (addrs || []).find(
        (a) => a.family === 'IPv4' && !a.internal && IPV4_REGEX.test(a.address)
      );
      if (!v4) continue;
      usedIps.add(v4.address);
      const prefix = v4.cidr?.includes('/') ? Number(v4.cidr.split('/')[1]) : 24;
      if (!defaultIface) defaultIface = name;
      if (name === defaultIface || !hostIp) {
        hostIp = v4.address;
        hostPrefix = Number.isInteger(prefix) ? prefix : 24;
      }
      if (!availableInterfaces.some((i) => i.name === name)) {
        availableInterfaces.push({
          name,
          ipv4Cidr: `${v4.address}/${Number.isInteger(prefix) ? prefix : 24}`,
          isBridge: fs.existsSync(`/sys/class/net/${name}/bridge`) || name.startsWith('br'),
          isDefaultRoute: name === defaultIface,
          isUp: true,
        });
      }
    }
  }

  if (!defaultIface || !hostIp) return null;

  const { networkCidr, networkInt } = parseCidrInfo(`${hostIp}/${hostPrefix}`);
  const gateway = defaultGateway || intToIpv4(networkInt + 1);
  usedIps.add(hostIp);
  usedIps.add(gateway);

  for (const c of dockerContainers) {
    if (c.ipv4 && IPV4_REGEX.test(c.ipv4)) usedIps.add(c.ipv4);
    if (c.staticIpv4 && IPV4_REGEX.test(c.staticIpv4)) usedIps.add(c.staticIpv4);
  }

  // Also avoid colliding with existing LXC containers on the same LAN
  try {
    const lxcList = await lxcService.listContainers();
    for (const ct of lxcList.containers) {
      const ipOnly = (ct.ipv4 || '').split(',')[0]?.split('/')[0]?.trim() || '';
      if (ipOnly && IPV4_REGEX.test(ipOnly)) {
        usedIps.add(ipOnly);
      }
    }
  } catch {
    // best-effort collision avoidance
  }

  const defaultMaster = getInterfaceMasterBridge(defaultIface);
  const resolvedParentIface = defaultMaster || defaultIface;

  const existingHealthyLan = networkDetails.find(
    (n) =>
      n.isLan &&
      !n.parentMasterBridge &&
      (n.parentInterface === resolvedParentIface ||
        (n.subnet && n.subnet === networkCidr))
  );

  const brokenLan = networkDetails.find(
    (n) =>
      n.isLan &&
      Boolean(n.parentMasterBridge) &&
      (n.parentMasterBridge === resolvedParentIface ||
        (n.subnet && n.subnet === networkCidr))
  );

  const safeIfaceSlug = resolvedParentIface.replace(/[^a-zA-Z0-9_.-]/g, '-');
  const suggestedNetworkName = existingHealthyLan?.name || `lan-${safeIfaceSlug}`;
  const suggestedContainerIp = pickNextFreeIpInSubnet(networkCidr, hostIp, usedIps);

  availableInterfaces.sort((a, b) => {
    const aSlave = Boolean(a.masterBridge);
    const bSlave = Boolean(b.masterBridge);
    if (aSlave !== bSlave) return aSlave ? 1 : -1;
    if (a.isDefaultRoute !== b.isDefaultRoute) return a.isDefaultRoute ? -1 : 1;
    if (a.isBridge !== b.isBridge) return a.isBridge ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  return {
    parentInterface: resolvedParentIface,
    hostIp,
    subnet: networkCidr,
    prefixLength: hostPrefix,
    gateway,
    suggestedNetworkName,
    existingLanNetworkName: existingHealthyLan?.name ?? null,
    brokenLanNetworkName: brokenLan?.name ?? null,
    brokenLanParentInterface: brokenLan?.parentInterface ?? null,
    suggestedContainerIp,
    availableInterfaces,
  };
}

function buildSandboxLanSuggestion(
  networkDetails: DockerNetworkInfo[],
  containers: DockerContainer[]
): DockerLanNetworkSuggestion {
  const existingLan = networkDetails.find((n) => n.isLan) ?? null;
  const used = new Set<string>(['10.0.0.1', '10.0.5.0', '10.0.5.1']);
  for (const c of containers) {
    if (c.ipv4 && IPV4_REGEX.test(c.ipv4)) used.add(c.ipv4);
    if (c.staticIpv4 && IPV4_REGEX.test(c.staticIpv4)) used.add(c.staticIpv4);
  }
  const suggestedContainerIp = pickNextFreeIpInSubnet('10.0.0.0/16', '10.0.5.0', used);
  return {
    parentInterface: 'br0',
    hostIp: '10.0.5.0',
    subnet: '10.0.0.0/16',
    prefixLength: 16,
    gateway: '10.0.0.1',
    suggestedNetworkName: existingLan?.name || 'lan-br0',
    existingLanNetworkName: existingLan?.name ?? null,
    suggestedContainerIp,
    availableInterfaces: [
      {
        name: 'br0',
        ipv4Cidr: '10.0.5.0/16',
        isBridge: true,
        isDefaultRoute: true,
        isUp: true,
      },
      {
        name: 'enp3s0f0',
        ipv4Cidr: null,
        isBridge: false,
        isDefaultRoute: false,
        isUp: true,
        masterBridge: 'br0',
      },
    ],
  };
}

function jitterSandboxUsage(container: DockerContainer): DockerResourceUsage {
  if (container.state !== 'RUNNING') {
    return {
      ...container.usage,
      cpuPercent: 0,
      memoryUsedBytes: 0,
      memoryPercent: container.usage.memoryLimitBytes ? 0 : null,
      pidsCurrent: 0,
    };
  }
  const memParsed = parseMemoryBytes(container.memoryLimit, false, 'RAM');
  const quotaParsed = parseDiskQuota(container.diskQuota);
  const deltaCpu = (Math.random() - 0.48) * 0.6;
  const cpuPercent = Math.max(0.1, Math.min(98, Math.round((container.usage.cpuPercent + deltaCpu) * 10) / 10));
  const limitBytes = memParsed.bytes;
  const baseMem = Math.max(18 * 1024 * 1024, container.usage.memoryUsedBytes || 36 * 1024 * 1024);
  const memUsed = limitBytes ? Math.min(Math.round(limitBytes * 0.92), baseMem) : baseMem;
  const memPct = limitBytes ? Math.round((memUsed / limitBytes) * 1000) / 10 : null;
  return {
    ...container.usage,
    cpuPercent,
    memoryUsedBytes: memUsed,
    memoryLimitBytes: limitBytes,
    memoryPercent: memPct,
    diskQuotaBytes: quotaParsed.bytes,
  };
}

function syncSandboxImageCounts(state: StoredDockerStateFile): void {
  const counts = new Map<string, number>();
  for (const c of state.sandboxContainers) {
    counts.set(c.image, (counts.get(c.image) ?? 0) + 1);
  }
  for (const img of state.sandboxImages) {
    const ref = `${img.repository}:${img.tag}`;
    img.inUseCount = counts.get(ref) ?? 0;
  }
}

export const dockerService = {
  async getOverview(): Promise<DockerOverviewResponse> {
    const env = await detectDockerEnvironment();
    const state = readStateFile();

    if (env.driver === 'docker-cli') {
      const daemonFile = readRealDaemonJson(env.activeDataRoot, env.activeStorageDriver);
      const [diskStats, containers, netData] = await Promise.all([
        getDiskStatsForPath(daemonFile.dataRoot),
        listRealDockerContainers(state),
        listRealDockerNetworksDetailed(),
      ]);
      const [images, lanSuggestion] = await Promise.all([
        listRealDockerImages(containers),
        detectHostLanNetworkSuggestion(netData.networkDetails, containers),
      ]);

      const daemonConfig: DockerDaemonConfig = {
        dataRoot: daemonFile.dataRoot,
        defaultDataBaseDir: state.defaultDataBaseDir,
        storageDriver: daemonFile.storageDriver,
        storageDriverActive: env.activeStorageDriver,
        logMaxSize: daemonFile.logMaxSize,
        logMaxFile: daemonFile.logMaxFile,
        liveRestore: daemonFile.liveRestore,
        daemonJsonPath: DAEMON_JSON_PATH,
        dockerInstalled: true,
        dockerVersion: env.dockerVersion,
        pquotaSupported: env.pquotaSupported,
        dataRootTotalBytes: diskStats.totalBytes,
        dataRootUsedBytes: diskStats.usedBytes,
        dataRootFreeBytes: diskStats.freeBytes,
        daemonJsonPreview: buildDaemonJsonPreview(daemonFile),
      };

      return {
        driver: 'docker-cli',
        driverLabel: env.driverLabel,
        daemonRunning: true,
        daemonMessage: null,
        daemonConfig,
        networks: netData.networks,
        networkDetails: netData.networkDetails,
        lanSuggestion,
        containers,
        images,
      };
    }

    if (env.driver === 'docker-unavailable') {
      const daemonFile = readRealDaemonJson(env.activeDataRoot, env.activeStorageDriver);
      const diskStats = await getDiskStatsForPath(daemonFile.dataRoot);
      const daemonConfig: DockerDaemonConfig = {
        dataRoot: daemonFile.dataRoot,
        defaultDataBaseDir: state.defaultDataBaseDir,
        storageDriver: daemonFile.storageDriver,
        storageDriverActive: env.activeStorageDriver,
        logMaxSize: daemonFile.logMaxSize,
        logMaxFile: daemonFile.logMaxFile,
        liveRestore: daemonFile.liveRestore,
        daemonJsonPath: DAEMON_JSON_PATH,
        dockerInstalled: env.dockerInstalled,
        dockerVersion: env.dockerVersion,
        pquotaSupported: env.pquotaSupported,
        dataRootTotalBytes: diskStats.totalBytes,
        dataRootUsedBytes: diskStats.usedBytes,
        dataRootFreeBytes: diskStats.freeBytes,
        daemonJsonPreview: buildDaemonJsonPreview(daemonFile),
      };
      return {
        driver: 'docker-unavailable',
        driverLabel: env.driverLabel,
        daemonRunning: false,
        daemonMessage: env.daemonMessage,
        daemonConfig,
        networks: ['bridge', 'host', 'none'],
        networkDetails: buildDefaultSandboxNetworks().filter((n) => n.isBuiltin),
        lanSuggestion: null,
        containers: [],
        images: [],
      };
    }

    // Sandbox preview store
    syncSandboxImageCounts(state);
    const containers = state.sandboxContainers.map((c) => ({
      ...c,
      usage: jitterSandboxUsage(c),
    }));
    const networkDetails = state.sandboxNetworks.map((net) => ({
      ...net,
      containersCount: containers.filter((c) => c.network === net.name).length,
    }));
    const lanSuggestion = buildSandboxLanSuggestion(networkDetails, containers);
    const diskStats = await getDiskStatsForPath('/');

    const daemonConfig: DockerDaemonConfig = {
      dataRoot: state.sandboxDaemon.dataRoot,
      defaultDataBaseDir: state.sandboxDaemon.defaultDataBaseDir,
      storageDriver: state.sandboxDaemon.storageDriver,
      storageDriverActive: state.sandboxDaemon.storageDriver,
      logMaxSize: state.sandboxDaemon.logMaxSize,
      logMaxFile: state.sandboxDaemon.logMaxFile,
      liveRestore: state.sandboxDaemon.liveRestore,
      daemonJsonPath: DAEMON_JSON_PATH,
      dockerInstalled: true,
      dockerVersion: env.dockerVersion,
      pquotaSupported: true,
      dataRootTotalBytes: diskStats.totalBytes ?? 120 * 1024 * 1024 * 1024,
      dataRootUsedBytes: diskStats.usedBytes ?? 34 * 1024 * 1024 * 1024,
      dataRootFreeBytes: diskStats.freeBytes ?? 86 * 1024 * 1024 * 1024,
      daemonJsonPreview: buildDaemonJsonPreview(state.sandboxDaemon),
    };

    return {
      driver: 'sandbox-store',
      driverLabel: env.driverLabel,
      daemonRunning: true,
      daemonMessage: null,
      daemonConfig,
      networks: Array.from(new Set(['bridge', 'host', 'none', ...networkDetails.map((n) => n.name)])),
      networkDetails,
      lanSuggestion,
      containers,
      images: state.sandboxImages,
    };
  },

  async createLanNetwork(payload: CreateDockerLanNetworkPayload): Promise<DockerNetworkInfo> {
    const env = await detectDockerEnvironment();
    if (env.driver === 'docker-unavailable') {
      throw new DockerValidationError(
        env.daemonMessage || 'Docker não está ativo neste servidor.',
        503
      );
    }

    const parentInterface =
      typeof payload?.parentInterface === 'string' ? payload.parentInterface.trim() : '';
    if (!IFACE_NAME_REGEX.test(parentInterface) || parentInterface === 'lo' || parentInterface.includes('..')) {
      throw new DockerValidationError(
        'Interface de rede pai inválida (ex.: br0 ou enp3s0f0).'
      );
    }

    const driverRaw = (payload?.driver || 'macvlan').trim().toLowerCase() as DockerLanDriver;
    if (driverRaw !== 'macvlan' && driverRaw !== 'ipvlan') {
      throw new DockerValidationError('Driver de rede LAN inválido. Use "macvlan" ou "ipvlan".');
    }

    const defaultName = `lan-${parentInterface.replace(/[^a-zA-Z0-9_.-]/g, '-')}`;
    const name = validateDockerName(payload?.name?.trim() || defaultName);
    if (BUILTIN_DOCKER_NETWORKS.has(name)) {
      throw new DockerValidationError(
        `O nome "${name}" é reservado pelo Docker. Escolha outro nome (ex.: ${defaultName}).`
      );
    }

    const subnetInfo = parseCidrInfo(payload?.subnet || '');
    const gateway = typeof payload?.gateway === 'string' ? payload.gateway.trim() : '';
    if (!IPV4_REGEX.test(gateway)) {
      throw new DockerValidationError('Gateway inválido. Informe um IPv4 válido (ex.: 10.0.0.1).');
    }
    if (!isIpInCidr(gateway, subnetInfo.networkCidr)) {
      throw new DockerValidationError(
        `O gateway ${gateway} não pertence à sub-rede ${subnetInfo.networkCidr}.`
      );
    }

    let ipRange: string | null = null;
    if (typeof payload?.ipRange === 'string' && payload.ipRange.trim()) {
      const rangeInfo = parseCidrInfo(payload.ipRange.trim());
      if (
        rangeInfo.prefix < subnetInfo.prefix ||
        rangeInfo.networkInt < subnetInfo.networkInt ||
        rangeInfo.broadcastInt > subnetInfo.broadcastInt
      ) {
        throw new DockerValidationError(
          `A faixa IP (${rangeInfo.networkCidr}) deve estar contida dentro da sub-rede ${subnetInfo.networkCidr}.`
        );
      }
      ipRange = rangeInfo.networkCidr;
    }

    let auxHostIp: string | null = null;
    if (typeof payload?.auxHostIp === 'string' && payload.auxHostIp.trim()) {
      const candidate = payload.auxHostIp.trim();
      if (!IPV4_REGEX.test(candidate)) {
        throw new DockerValidationError('IP reservado do servidor (aux-address) inválido.');
      }
      if (isIpInCidr(candidate, subnetInfo.networkCidr) && candidate !== gateway) {
        auxHostIp = candidate;
      }
    }

    if (env.driver === 'docker-cli') {
      const existingNet = await execCmd('docker', ['network', 'inspect', name], 5000);
      if (existingNet.ok) {
        const netData = await listRealDockerNetworksDetailed();
        const found = netData.networkDetails.find((n) => n.name === name);
        if (found) {
          if (found.isLan && found.parentMasterBridge) {
            const repaired = await repairBridgeSlaveLanNetworkReal(name);
            return repaired.network;
          }
          return found;
        }
      }

      // If requested parentInterface is a bridge slave (e.g. enp3s0f0 enslaved to br0),
      // Linux kernel refuses macvlan/ipvlan on it with EBUSY — redirect to its master bridge!
      let effectiveParent = parentInterface;
      const slaveMaster = getInterfaceMasterBridge(parentInterface);
      if (slaveMaster) {
        systemLogService.record({
          level: 'info',
          category: 'docker',
          source: 'dockerService.createLanNetwork',
          message: `Interface "${parentInterface}" é porta da bridge "${slaveMaster}"; usando "${slaveMaster}" como interface pai da rede "${name}" para evitar erro "device or resource busy".`,
        });
        effectiveParent = slaveMaster;
      }

      const ifaceCheck = await execCmd('ip', ['link', 'show', 'dev', effectiveParent], 4000);
      if (!ifaceCheck.ok) {
        throw new DockerValidationError(
          `A interface de rede "${effectiveParent}" não existe neste servidor.`,
          400
        );
      }

      await execCmd('modprobe', [driverRaw], 4000);

      const args = [
        'network',
        'create',
        '--driver',
        driverRaw,
        `--subnet=${subnetInfo.networkCidr}`,
        `--gateway=${gateway}`,
        '-o',
        `parent=${effectiveParent}`,
      ];
      if (driverRaw === 'ipvlan') {
        args.push('-o', 'ipvlan_mode=l2');
      }
      if (ipRange) {
        args.push(`--ip-range=${ipRange}`);
      }
      if (auxHostIp) {
        args.push(`--aux-address=host=${auxHostIp}`);
      }
      args.push(name);

      const createRes = await execCmd('docker', args, 15000);
      if (!createRes.ok) {
        const rawErr = createRes.stderr.trim();
        if (rawErr.toLowerCase().includes('pool overlaps with other one')) {
          // If an existing LAN network on the same subnet is broken (attached to a bridge slave),
          // repair it automatically and return it so the user isn't blocked!
          const existingList = await listRealDockerNetworksDetailed();
          const overlappingBroken = existingList.networkDetails.find(
            (n) => n.isLan && n.subnet === subnetInfo.networkCidr && Boolean(n.parentMasterBridge)
          );
          if (overlappingBroken) {
            const repaired = await repairBridgeSlaveLanNetworkReal(overlappingBroken.name);
            return repaired.network;
          }
          throw new DockerValidationError(
            `Já existe outra rede Docker usando a sub-rede ${subnetInfo.networkCidr}. Selecione essa rede existente na lista ou remova-a na aba Redes antes de criar outra.`,
            409
          );
        }
        throw new DockerValidationError(
          `Falha ao criar rede LAN Docker "${name}": ${rawErr}`,
          400
        );
      }

      systemLogService.record({
        level: 'info',
        category: 'docker',
        source: 'dockerService.createLanNetwork',
        message: `Rede Docker LAN "${name}" (${driverRaw}) criada sobre ${effectiveParent} (${subnetInfo.networkCidr}, gw ${gateway}).`,
      });

      const netData = await listRealDockerNetworksDetailed();
      const created = netData.networkDetails.find((n) => n.name === name);
      if (!created) {
        throw new DockerValidationError('Rede criada, mas não localizada ao inspecionar.', 500);
      }
      return created;
    }

    // Sandbox store mode
    const state = readStateFile();
    const existing = state.sandboxNetworks.find((n) => n.name === name);
    if (existing) return existing;

    const created: DockerNetworkInfo = {
      id: `net-${crypto.randomBytes(5).toString('hex')}`,
      name,
      driver: driverRaw,
      scope: 'local',
      subnet: subnetInfo.networkCidr,
      gateway,
      ipRange,
      parentInterface,
      isBuiltin: false,
      isLan: true,
      supportsStaticIp: true,
      containersCount: 0,
    };
    state.sandboxNetworks.push(created);
    writeStateFileAtomic(state);
    return created;
  },

  async deleteNetwork(rawName: string): Promise<void> {
    const env = await detectDockerEnvironment();
    if (env.driver === 'docker-unavailable') {
      throw new DockerValidationError(
        env.daemonMessage || 'Docker não está ativo neste servidor.',
        503
      );
    }
    const name = validateDockerName(rawName);
    if (BUILTIN_DOCKER_NETWORKS.has(name)) {
      throw new DockerValidationError(
        `A rede padrão "${name}" do Docker não pode ser removida.`,
        400
      );
    }

    if (env.driver === 'docker-cli') {
      const res = await execCmd('docker', ['network', 'rm', name], 12000);
      if (!res.ok) {
        throw new DockerValidationError(
          `Não foi possível remover a rede "${name}": ${res.stderr.trim()}`,
          400
        );
      }
      systemLogService.record({
        level: 'info',
        category: 'docker',
        source: 'dockerService.deleteNetwork',
        message: `Rede Docker "${name}" removida.`,
      });
      return;
    }

    const state = readStateFile();
    const inUse = state.sandboxContainers.some((c) => c.network === name);
    if (inUse) {
      throw new DockerValidationError(
        `A rede "${name}" está em uso por um ou mais contêineres. Altere a rede dos contêineres antes de removê-la.`,
        409
      );
    }
    const next = state.sandboxNetworks.filter((n) => n.name !== name);
    if (next.length === state.sandboxNetworks.length) {
      throw new DockerValidationError(`Rede Docker "${name}" não encontrada.`, 404);
    }
    state.sandboxNetworks = next;
    writeStateFileAtomic(state);
  },

  async repairLanNetwork(rawName: string): Promise<DockerNetworkInfo> {
    const env = await detectDockerEnvironment();
    if (env.driver === 'docker-unavailable') {
      throw new DockerValidationError(
        env.daemonMessage || 'Docker não está ativo neste servidor.',
        503
      );
    }
    const name = validateDockerName(rawName);
    if (BUILTIN_DOCKER_NETWORKS.has(name)) {
      throw new DockerValidationError(`A rede padrão "${name}" não requer reparo.`, 400);
    }
    if (env.driver === 'docker-cli') {
      const result = await repairBridgeSlaveLanNetworkReal(name);
      return result.network;
    }
    const state = readStateFile();
    const found = state.sandboxNetworks.find((n) => n.name === name);
    if (!found) {
      throw new DockerValidationError(`Rede Docker "${name}" não encontrada.`, 404);
    }
    if (found.parentMasterBridge) {
      found.parentInterface = found.parentMasterBridge;
      found.parentMasterBridge = null;
      writeStateFileAtomic(state);
    }
    return found;
  },

  async createContainer(payload: CreateDockerContainerPayload): Promise<DockerContainer> {
    const env = await detectDockerEnvironment();
    if (env.driver === 'docker-unavailable') {
      throw new DockerValidationError(
        env.daemonMessage || 'Docker não está ativo neste servidor.',
        503
      );
    }

    const state = readStateFile();
    const name = validateDockerName(payload?.name);
    const image = validateImageRef(payload?.image);
    const restartPolicy = validateRestartPolicy(payload?.restartPolicy);
    const command = typeof payload?.command === 'string' ? payload.command.trim().slice(0, 512) : '';
    const keepInteractiveTty =
      typeof payload?.keepInteractiveTty === 'boolean'
        ? payload.keepInteractiveTty
        : isLikelyShellOnlyImage(image, command);
    const cpu = parseCpuLimit(payload?.cpuLimit ?? '1 vCPU');
    const cpuWeight = clampInt(payload?.cpuWeight, 2, 10000, 1024);
    const cpusetCpus = validateCpuset(payload?.cpusetCpus);
    const memory = parseMemoryBytes(payload?.memoryLimit ?? '512 MB', false, 'RAM');
    const swap = parseMemoryBytes(payload?.swapLimit ?? '256 MB', true, 'Swap');
    const pidsLimit = validatePidsLimit(payload?.pidsLimit ?? '256');
    const ioWeight = clampInt(payload?.ioWeight, 10, 1000, 500);

    const baseDir =
      env.driver === 'sandbox-store'
        ? state.sandboxDaemon.defaultDataBaseDir
        : state.defaultDataBaseDir;
    const defaultDataPath = path.posix.join(baseDir, name);
    const dataPath = validateHostPath(payload?.dataPath || defaultDataPath, 'Local de dados do contêiner');
    const dataMountTarget = validateContainerMountTarget(payload?.dataMountTarget || '/data');
    const disk = parseDiskQuota(payload?.diskQuota ?? '10G');
    const diskQuotaMode = validateDiskQuotaMode(payload?.diskQuotaMode, disk.gb !== null);

    const network = validateNetwork(payload?.network ?? 'bridge');
    const staticIpv4 = validateStaticIpv4(payload?.staticIpv4);
    const ports = validatePorts(payload?.ports);
    const mounts = validateMounts(payload?.mounts);
    const environmentVars = validateEnvVars(payload?.environmentVars);
    const startAfterCreate = payload?.startAfterCreate !== false;

    const currentNetworks =
      env.driver === 'docker-cli'
        ? (await listRealDockerNetworksDetailed()).networkDetails
        : state.sandboxNetworks;
    const currentContainers =
      env.driver === 'docker-cli'
        ? await listRealDockerContainers(state)
        : state.sandboxContainers;
    const networkInfo = validateNetworkAndStaticIp(
      network,
      staticIpv4,
      currentNetworks,
      currentContainers
    );

    if (env.driver === 'docker-cli') {
      if (networkInfo?.isLan && networkInfo.parentMasterBridge) {
        await repairBridgeSlaveLanNetworkReal(network);
      }
      let loopImagePath: string | undefined;
      if (diskQuotaMode === 'loop-volume' && disk.gb !== null) {
        loopImagePath = await prepareLoopDiskVolume(name, dataPath, disk.gb);
      } else {
        fs.mkdirSync(dataPath, { recursive: true, mode: 0o755 });
      }

      const args = buildRunArgs(
        name,
        {
          image,
          restartPolicy,
          command,
          keepInteractiveTty,
          cpuNumeric: cpu.numeric,
          cpuWeight,
          cpusetCpus,
          memoryBytes: memory.bytes,
          swapBytes: swap.bytes,
          pidsLimit,
          ioWeight,
          dataPath,
          dataMountTarget,
          diskQuotaGb: disk.gb,
          diskQuotaMode,
          mounts,
          network,
          networkInfo,
          staticIpv4,
          ports,
          environmentVars,
        },
        startAfterCreate ? 'run' : 'create'
      );

      const localImageCheck = await execCmd('docker', ['image', 'inspect', image], 5000);
      const imageWasCached = localImageCheck.ok;

      const res = await execDockerWithCgroupFallback(args, imageWasCached ? 90000 : 180000);
      if (!res.ok) {
        throw new DockerValidationError(
          `Erro ao criar contêiner Docker "${name}": ${res.stderr.trim()}`,
          400
        );
      }

      state.containerMeta[name] = {
        dataPath,
        dataMountTarget,
        diskQuota: disk.label,
        diskQuotaMode,
        loopImagePath,
        cpuWeight,
        ioWeight,
        cpusetCpus,
        pidsLimit,
        keepInteractiveTty,
        staticIpv4,
      };
      writeStateFileAtomic(state);

      logService.recordDockerLifecycleEvent(
        name,
        'system',
        `[docker] Contêiner "${name}" criado (${image}${imageWasCached ? ' · imagem local reutilizada, download ignorado' : ' · imagem baixada do registry'} · rede: ${network}${staticIpv4 ? ` (${staticIpv4})` : ''} · dados: ${dataPath} · disco: ${disk.label}).`
      );

      if (startAfterCreate) {
        await verifyContainerRunningAfterStart(name, 750);
      }

      const overview = await this.getOverview();
      const created = overview.containers.find((c) => c.name === name);
      if (!created) {
        throw new DockerValidationError('Contêiner criado, mas não localizado ao inspecionar.', 500);
      }
      return created;
    }

    // Sandbox store mode
    if (state.sandboxContainers.some((c) => c.name.toLowerCase() === name.toLowerCase())) {
      throw new DockerValidationError(`Já existe um contêiner Docker com o nome "${name}".`, 409);
    }

    const nowIso = new Date().toISOString();
    const usedIps = new Set(
      state.sandboxContainers.flatMap((c) => [c.ipv4, c.staticIpv4]).filter((v): v is string => Boolean(v))
    );
    let assignedIp: string | null = null;
    if (startAfterCreate && network !== 'none') {
      if (staticIpv4) {
        assignedIp = staticIpv4;
      } else if (network === 'host') {
        assignedIp = '127.0.0.1';
      } else if (networkInfo?.subnet) {
        assignedIp = pickNextFreeIpInSubnet(networkInfo.subnet, networkInfo.gateway || '', usedIps);
      } else {
        for (let octet = 4; octet < 250; octet += 1) {
          const candidate = `172.17.0.${octet}`;
          if (!usedIps.has(candidate)) {
            assignedIp = candidate;
            break;
          }
        }
      }
    }

    const created: DockerContainer = {
      id: `dck-${crypto.randomBytes(6).toString('hex')}`,
      name,
      image,
      state: startAfterCreate ? 'RUNNING' : 'STOPPED',
      statusText: startAfterCreate ? 'Up 1 second' : 'Created',
      ipv4: assignedIp ?? staticIpv4 ?? null,
      staticIpv4,
      network,
      restartPolicy,
      command,
      keepInteractiveTty,
      exitCode: null,
      stateError: null,
      oomKilled: false,
      cpuLimit: cpu.label,
      cpuWeight,
      cpusetCpus,
      memoryLimit: memory.label,
      swapLimit: swap.label,
      pidsLimit,
      ioWeight,
      dataPath,
      dataMountTarget,
      diskQuota: disk.label,
      diskQuotaMode,
      mounts,
      ports: networkInfo?.isLan || network === 'host' || network === 'none' ? [] : ports,
      environmentVars,
      usage: {
        cpuPercent: startAfterCreate ? 0.8 : 0,
        memoryUsedBytes: startAfterCreate ? 34 * 1024 * 1024 : 0,
        memoryLimitBytes: memory.bytes,
        memoryPercent:
          startAfterCreate && memory.bytes
            ? Math.round(((34 * 1024 * 1024) / memory.bytes) * 1000) / 10
            : 0,
        diskUsedBytes: 64 * 1024 * 1024,
        diskQuotaBytes: disk.bytes,
        netRxBytes: 0,
        netTxBytes: 0,
        pidsCurrent: startAfterCreate ? 5 : 0,
      },
      createdAt: nowIso,
      lastActionAt: nowIso,
    };

    state.sandboxContainers.push(created);

    // Ensure image exists in sandbox image list
    const [repoPart, tagPart] = image.includes(':')
      ? [image.slice(0, image.lastIndexOf(':')), image.slice(image.lastIndexOf(':') + 1)]
      : [image, 'latest'];
    if (!state.sandboxImages.some((i) => i.repository === repoPart && i.tag === tagPart)) {
      state.sandboxImages.push({
        id: `sha256:${crypto.randomBytes(6).toString('hex')}`,
        repository: repoPart,
        tag: tagPart,
        sizeBytes: 112 * 1024 * 1024,
        createdAt: nowIso,
        inUseCount: 1,
      });
    }
    syncSandboxImageCounts(state);
    writeStateFileAtomic(state);

    logService.recordDockerLifecycleEvent(
      name,
      'system',
      `[docker] Contêiner "${name}" criado (${image} · rede: ${network}${staticIpv4 ? ` (${staticIpv4})` : ''} · dados: ${dataPath} · cota: ${disk.label}).`
    );

    return created;
  },

  async powerAction(
    rawName: string,
    action: 'start' | 'stop' | 'restart' | 'pause' | 'unpause'
  ): Promise<DockerContainer> {
    const env = await detectDockerEnvironment();
    if (env.driver === 'docker-unavailable') {
      throw new DockerValidationError(
        env.daemonMessage || 'Docker não está ativo neste servidor.',
        503
      );
    }
    const name = validateDockerName(rawName);

    if (env.driver === 'docker-cli') {
      const state = readStateFile();
      let repairedNetworkName: string | null = null;
      let repairedCorruptedCmd = false;
      if (action === 'start' || action === 'restart') {
        await ensureContainerLoopVolumeMounted(name, state);

        // Single inspect to check both bridge-slave LAN networks and any previously corrupted unquoted Cmd
        const inspectRes = await execCmd('docker', ['inspect', name], 8000);
        let inspectedItem: DockerInspectRaw | null = null;
        if (inspectRes.ok) {
          try {
            const parsed = JSON.parse(inspectRes.stdout) as DockerInspectRaw[];
            inspectedItem = parsed[0] ?? null;
          } catch {
            inspectedItem = null;
          }
        }

        const containerNetName = inspectedItem?.HostConfig?.NetworkMode?.trim() || '';
        if (containerNetName && !BUILTIN_DOCKER_NETWORKS.has(containerNetName)) {
          const netList = await listRealDockerNetworksDetailed();
          const netObj = netList.networkDetails.find((n) => n.name === containerNetName);
          if (netObj?.isLan && netObj.parentMasterBridge) {
            await repairBridgeSlaveLanNetworkReal(containerNetName);
            repairedNetworkName = containerNetName;
          }
        }

        const containerImage = inspectedItem?.Config?.Image || '';
        const containerCmd = inspectedItem?.Config?.Cmd;
        if (containerImage && Array.isArray(containerCmd) && containerCmd.length > 0) {
          const imageDefaultCmd = await getImageDefaultCmd(containerImage);
          if (isCorruptedUnquotedCmd(containerCmd, imageDefaultCmd)) {
            repairedCorruptedCmd = true;
            systemLogService.record({
              level: 'warn',
              category: 'docker',
              source: `dockerService.powerAction.${action}`,
              message: `Comando corrompido por aspas ausentes detectado em "${name}" (${containerCmd.join(' ')}); recriando contêiner automaticamente com o CMD padrão da imagem "${containerImage}".`,
            });
          }
        }
      }

      const recreateExistingContainer = async (
        clearCorruptedCmd: boolean
      ): Promise<{ ok: boolean; stdout: string; stderr: string }> => {
        const preList = await listRealDockerContainers(state);
        const targetCt = preList.find((c) => c.name === name);
        if (!targetCt) {
          return { ok: false, stdout: '', stderr: `Contêiner "${name}" não encontrado para recriação.` };
        }
        const refreshedNets = (await listRealDockerNetworksDetailed()).networkDetails;
        const targetNetInfo = refreshedNets.find((n) => n.name === targetCt.network) ?? null;
        const cpu = parseCpuLimit(targetCt.cpuLimit);
        const memory = parseMemoryBytes(targetCt.memoryLimit, false, 'RAM');
        const swap = parseMemoryBytes(targetCt.swapLimit, true, 'Swap');
        const disk = parseDiskQuota(targetCt.diskQuota);

        let effectiveCommand = targetCt.command;
        if (clearCorruptedCmd) {
          effectiveCommand = '';
        } else {
          const imageDefaultCmd = await getImageDefaultCmd(targetCt.image);
          const parsedCmd = splitCommandArgs(targetCt.command);
          if (
            imageDefaultCmd &&
            (commandArraysEqual(parsedCmd, imageDefaultCmd) ||
              isCorruptedUnquotedCmd(parsedCmd, imageDefaultCmd))
          ) {
            effectiveCommand = '';
          }
        }

        await execCmd('docker', ['rm', '-f', name], 15000);
        const runArgs = buildRunArgs(
          name,
          {
            image: targetCt.image,
            restartPolicy: targetCt.restartPolicy,
            command: effectiveCommand,
            keepInteractiveTty: Boolean(targetCt.keepInteractiveTty),
            cpuNumeric: cpu.numeric,
            cpuWeight: targetCt.cpuWeight,
            cpusetCpus: targetCt.cpusetCpus,
            memoryBytes: memory.bytes,
            swapBytes: swap.bytes,
            pidsLimit: targetCt.pidsLimit,
            ioWeight: targetCt.ioWeight,
            dataPath: targetCt.dataPath,
            dataMountTarget: targetCt.dataMountTarget,
            diskQuotaGb: disk.gb,
            diskQuotaMode: targetCt.diskQuotaMode,
            mounts: targetCt.mounts,
            network: targetCt.network,
            networkInfo: targetNetInfo,
            staticIpv4: targetCt.staticIpv4 ?? null,
            ports: targetCt.ports,
            environmentVars: targetCt.environmentVars,
          },
          'run'
        );
        return execDockerWithCgroupFallback(runArgs, 60000);
      };

      let res: { ok: boolean; stdout: string; stderr: string };
      if (repairedCorruptedCmd && (action === 'start' || action === 'restart')) {
        res = await recreateExistingContainer(true);
      } else {
        res = await execCmd('docker', [action, name], 30000);

        // If the network was just recreated in-place and Docker still references the old network ID
        // inside a stopped container's HostConfig, seamlessly recreate the container keeping its data.
        if (
          !res.ok &&
          (action === 'start' || action === 'restart') &&
          (repairedNetworkName || /network\s+[a-f0-9]+\s+not found/i.test(res.stderr))
        ) {
          res = await recreateExistingContainer(false);
        }
      }

      if (!res.ok) {
        const stderrClean = res.stderr.trim();
        systemLogService.record({
          level: 'error',
          category: 'docker',
          source: `dockerService.powerAction.${action}`,
          message: `Falha ao executar "${action}" no contêiner "${name}": ${stderrClean}`,
        });
        if (/failed to create the (macvlan|ipvlan) port.*device or resource busy/i.test(stderrClean)) {
          throw new DockerValidationError(
            `Conflito na rede LAN do contêiner "${name}" (${stderrClean}). A interface pai da rede macvlan/ipvlan está ocupada por uma bridge Linux ou por outro driver incompatível (macvlan vs ipvlan). Abra a aba Redes do Docker e clique em "Corrigir" ou recrie a rede apontando para a bridge principal (ex.: br0).`,
            400
          );
        }
        throw new DockerValidationError(
          `Erro ao executar "${action}" no contêiner "${name}": ${stderrClean}`,
          400
        );
      }
      const repairNotes: string[] = [];
      if (repairedNetworkName) {
        repairNotes.push(`rede "${repairedNetworkName}" reparada automaticamente`);
      }
      if (repairedCorruptedCmd) {
        repairNotes.push('comando padrão da imagem restaurado automaticamente');
      }
      logService.recordDockerLifecycleEvent(
        name,
        'system',
        `[docker] Ação "${action}" executada em "${name}"${repairNotes.length > 0 ? ` (${repairNotes.join('; ')})` : ''}.`
      );

      if (action === 'start' || action === 'restart') {
        const check = await verifyContainerRunningAfterStart(name, 750);
        if (!check.ok && check.reason) {
          throw new DockerValidationError(check.reason, 400);
        }
      }

      const overview = await this.getOverview();
      const found = overview.containers.find((c) => c.name === name);
      if (!found) {
        throw new DockerValidationError(`Contêiner "${name}" não encontrado.`, 404);
      }
      return found;
    }

    const state = readStateFile();
    const target = state.sandboxContainers.find((c) => c.name === name);
    if (!target) {
      throw new DockerValidationError(`Contêiner Docker "${name}" não encontrado.`, 404);
    }

    const nowIso = new Date().toISOString();
    if (action === 'start' || action === 'restart' || action === 'unpause') {
      target.state = 'RUNNING';
      target.statusText = action === 'restart' ? 'Up 1 second' : 'Up just now';
      target.exitCode = null;
      target.stateError = null;
      if (!target.ipv4 && target.network !== 'none') {
        target.ipv4 = target.staticIpv4 || (target.network === 'host' ? '127.0.0.1' : '172.17.0.12');
      }
      target.usage = {
        ...target.usage,
        cpuPercent: 1.2,
        memoryUsedBytes: 42 * 1024 * 1024,
        pidsCurrent: 8,
      };
    } else if (action === 'pause') {
      if (target.state !== 'RUNNING') {
        throw new DockerValidationError('Apenas contêineres em execução podem ser pausados.');
      }
      target.state = 'PAUSED';
      target.statusText = 'Up (Paused)';
    } else if (action === 'stop') {
      target.state = 'STOPPED';
      target.statusText = 'Exited (0) just now';
      target.ipv4 = target.staticIpv4 ?? null;
      target.usage = {
        ...target.usage,
        cpuPercent: 0,
        memoryUsedBytes: 0,
        memoryPercent: target.usage.memoryLimitBytes ? 0 : null,
        pidsCurrent: 0,
      };
    }

    target.lastActionAt = nowIso;
    writeStateFileAtomic(state);
    logService.recordDockerLifecycleEvent(
      name,
      'system',
      `[docker] Ação "${action}" aplicada ao contêiner "${name}" (estado: ${target.state}).`
    );
    return target;
  },

  async updateContainer(
    rawName: string,
    payload: UpdateDockerContainerPayload
  ): Promise<DockerContainer> {
    const env = await detectDockerEnvironment();
    if (env.driver === 'docker-unavailable') {
      throw new DockerValidationError(
        env.daemonMessage || 'Docker não está ativo neste servidor.',
        503
      );
    }

    const name = validateDockerName(rawName);
    const overview = await this.getOverview();
    const existing = overview.containers.find((c) => c.name === name);
    if (!existing) {
      throw new DockerValidationError(`Contêiner Docker "${name}" não encontrado.`, 404);
    }

    const image = payload.image !== undefined ? validateImageRef(payload.image) : existing.image;
    const restartPolicy =
      payload.restartPolicy !== undefined
        ? validateRestartPolicy(payload.restartPolicy)
        : existing.restartPolicy;
    const command =
      payload.command !== undefined ? payload.command.trim().slice(0, 512) : existing.command;
    const keepInteractiveTty =
      payload.keepInteractiveTty !== undefined
        ? Boolean(payload.keepInteractiveTty)
        : Boolean(existing.keepInteractiveTty);
    const cpu = parseCpuLimit(payload.cpuLimit ?? existing.cpuLimit);
    const cpuWeight =
      payload.cpuWeight !== undefined
        ? clampInt(payload.cpuWeight, 2, 10000, existing.cpuWeight)
        : existing.cpuWeight;
    const cpusetCpus =
      payload.cpusetCpus !== undefined ? validateCpuset(payload.cpusetCpus) : existing.cpusetCpus;
    const memory = parseMemoryBytes(payload.memoryLimit ?? existing.memoryLimit, false, 'RAM');
    const swap = parseMemoryBytes(payload.swapLimit ?? existing.swapLimit, true, 'Swap');
    const pidsLimit =
      payload.pidsLimit !== undefined ? validatePidsLimit(payload.pidsLimit) : existing.pidsLimit;
    const ioWeight =
      payload.ioWeight !== undefined
        ? clampInt(payload.ioWeight, 10, 1000, existing.ioWeight)
        : existing.ioWeight;
    const dataPath =
      payload.dataPath !== undefined
        ? validateHostPath(payload.dataPath, 'Local de dados do contêiner')
        : existing.dataPath;
    const dataMountTarget =
      payload.dataMountTarget !== undefined
        ? validateContainerMountTarget(payload.dataMountTarget)
        : existing.dataMountTarget;
    const disk = parseDiskQuota(payload.diskQuota ?? existing.diskQuota);
    const diskQuotaMode = validateDiskQuotaMode(
      payload.diskQuotaMode ?? existing.diskQuotaMode,
      disk.gb !== null
    );
    const network =
      payload.network !== undefined ? validateNetwork(payload.network) : existing.network;
    const staticIpv4 =
      payload.staticIpv4 !== undefined
        ? validateStaticIpv4(payload.staticIpv4)
        : network === existing.network
          ? (existing.staticIpv4 ?? null)
          : null;
    const ports = payload.ports !== undefined ? validatePorts(payload.ports) : existing.ports;
    const mounts = payload.mounts !== undefined ? validateMounts(payload.mounts) : existing.mounts;
    const environmentVars =
      payload.environmentVars !== undefined
        ? validateEnvVars(payload.environmentVars)
        : existing.environmentVars;

    const networkInfo = validateNetworkAndStaticIp(
      network,
      staticIpv4,
      overview.networkDetails,
      overview.containers,
      name
    );

    if (env.driver === 'docker-cli') {
      const state = readStateFile();
      const imageDefaultCmd = await getImageDefaultCmd(image);
      const requestedCmdArgs = splitCommandArgs(command);
      const corruptedCmdDetected = isCorruptedUnquotedCmd(requestedCmdArgs, imageDefaultCmd);
      const effectiveCommand =
        corruptedCmdDetected ||
        (imageDefaultCmd !== null && commandArraysEqual(requestedCmdArgs, imageDefaultCmd))
          ? ''
          : command;

      const structuralChanged =
        corruptedCmdDetected ||
        image !== existing.image ||
        command !== existing.command ||
        keepInteractiveTty !== Boolean(existing.keepInteractiveTty) ||
        dataPath !== existing.dataPath ||
        dataMountTarget !== existing.dataMountTarget ||
        network !== existing.network ||
        (staticIpv4 ?? null) !== (existing.staticIpv4 ?? null) ||
        diskQuotaMode !== existing.diskQuotaMode ||
        JSON.stringify(ports) !== JSON.stringify(existing.ports) ||
        JSON.stringify(mounts) !== JSON.stringify(existing.mounts) ||
        JSON.stringify(environmentVars) !== JSON.stringify(existing.environmentVars);

      if (!structuralChanged) {
        const updateArgs = ['update', '--restart', restartPolicy];
        if (cpu.numeric !== null) updateArgs.push('--cpus', String(cpu.numeric));
        if (cpuWeight > 0 && cpuWeight !== 1024) updateArgs.push('--cpu-shares', String(cpuWeight));
        if (cpusetCpus) updateArgs.push('--cpuset-cpus', cpusetCpus);
        if (memory.bytes !== null) {
          updateArgs.push('--memory', String(memory.bytes));
          updateArgs.push(
            '--memory-swap',
            swap.bytes !== null ? String(memory.bytes + swap.bytes) : '-1'
          );
        }
        if (pidsLimit !== 'Ilimitado') {
          updateArgs.push('--pids-limit', pidsLimit);
        }
        if (ioWeight >= 10 && ioWeight <= 1000 && ioWeight !== 500) {
          updateArgs.push('--blkio-weight', String(ioWeight));
        }
        updateArgs.push(name);

        const res = await execDockerWithCgroupFallback(updateArgs, 20000);
        if (!res.ok) {
          throw new DockerValidationError(
            `Erro ao atualizar limites do contêiner "${name}": ${res.stderr.trim()}`,
            400
          );
        }
      } else {
        if (networkInfo?.isLan && networkInfo.parentMasterBridge) {
          await repairBridgeSlaveLanNetworkReal(network);
        }
        const shouldStartAfterRecreate =
          existing.state === 'RUNNING' || existing.state === 'RESTARTING';
        let loopImagePath = state.containerMeta[name]?.loopImagePath;
        if (diskQuotaMode === 'loop-volume' && disk.gb !== null) {
          loopImagePath = await prepareLoopDiskVolume(name, dataPath, disk.gb);
        } else {
          fs.mkdirSync(dataPath, { recursive: true, mode: 0o755 });
        }

        await execCmd('docker', ['stop', name], 20000);
        const rmRes = await execCmd('docker', ['rm', '-f', name], 20000);
        if (!rmRes.ok) {
          throw new DockerValidationError(
            `Erro ao recriar contêiner "${name}": ${rmRes.stderr.trim()}`,
            400
          );
        }

        const runArgs = buildRunArgs(
          name,
          {
            image,
            restartPolicy,
            command: effectiveCommand,
            keepInteractiveTty,
            cpuNumeric: cpu.numeric,
            cpuWeight,
            cpusetCpus,
            memoryBytes: memory.bytes,
            swapBytes: swap.bytes,
            pidsLimit,
            ioWeight,
            dataPath,
            dataMountTarget,
            diskQuotaGb: disk.gb,
            diskQuotaMode,
            mounts,
            network,
            networkInfo,
            staticIpv4,
            ports,
            environmentVars,
          },
          shouldStartAfterRecreate ? 'run' : 'create'
        );
        const recreateRes = await execDockerWithCgroupFallback(runArgs, 180000);
        if (!recreateRes.ok) {
          throw new DockerValidationError(
            `Erro ao recriar contêiner "${name}" com nova configuração: ${recreateRes.stderr.trim()}`,
            400
          );
        }

        if (shouldStartAfterRecreate) {
          const check = await verifyContainerRunningAfterStart(name, 750);
          if (!check.ok && check.reason) {
            throw new DockerValidationError(check.reason, 400);
          }
        }

        state.containerMeta[name] = {
          dataPath,
          dataMountTarget,
          diskQuota: disk.label,
          diskQuotaMode,
          loopImagePath,
          cpuWeight,
          ioWeight,
          cpusetCpus,
          pidsLimit,
          keepInteractiveTty,
          staticIpv4,
        };
      }

      state.containerMeta[name] = {
        ...(state.containerMeta[name] ?? {}),
        dataPath,
        dataMountTarget,
        diskQuota: disk.label,
        diskQuotaMode,
        cpuWeight,
        ioWeight,
        cpusetCpus,
        pidsLimit,
        keepInteractiveTty,
        staticIpv4,
      };
      writeStateFileAtomic(state);

      logService.recordDockerLifecycleEvent(
        name,
        'system',
        `[docker] Configuração de "${name}" atualizada (rede: ${network}${staticIpv4 ? ` · IP: ${staticIpv4}` : ''} · CPU: ${cpu.label} · RAM: ${memory.label} · Disco: ${disk.label}).`
      );

      const refreshed = await this.getOverview();
      const updated = refreshed.containers.find((c) => c.name === name);
      if (!updated) {
        throw new DockerValidationError(`Contêiner "${name}" não encontrado após atualização.`, 500);
      }
      return updated;
    }

    // Sandbox store mode
    const state = readStateFile();
    const idx = state.sandboxContainers.findIndex((c) => c.name === name);
    if (idx === -1) {
      throw new DockerValidationError(`Contêiner Docker "${name}" não encontrado.`, 404);
    }
    const prev = state.sandboxContainers[idx];
    const nowIso = new Date().toISOString();
    const updated: DockerContainer = {
      ...prev,
      image,
      restartPolicy,
      command,
      keepInteractiveTty,
      cpuLimit: cpu.label,
      cpuWeight,
      cpusetCpus,
      memoryLimit: memory.label,
      swapLimit: swap.label,
      pidsLimit,
      ioWeight,
      dataPath,
      dataMountTarget,
      diskQuota: disk.label,
      diskQuotaMode,
      mounts,
      network,
      staticIpv4,
      ipv4: staticIpv4 ?? (network === prev.network ? prev.ipv4 : null),
      ports: networkInfo?.isLan || network === 'host' || network === 'none' ? [] : ports,
      environmentVars,
      usage: {
        ...prev.usage,
        memoryLimitBytes: memory.bytes,
        diskQuotaBytes: disk.bytes,
      },
      lastActionAt: nowIso,
    };
    state.sandboxContainers[idx] = updated;
    syncSandboxImageCounts(state);
    writeStateFileAtomic(state);

    logService.recordDockerLifecycleEvent(
      name,
      'system',
      `[docker] Configuração de "${name}" atualizada (rede: ${network}${staticIpv4 ? ` · IP: ${staticIpv4}` : ''} · CPU: ${cpu.label} · RAM: ${memory.label} · Disco: ${disk.label}).`
    );

    return updated;
  },

  async expandContainerDisk(rawName: string, newSizeGbRaw: unknown): Promise<DockerContainer> {
    const env = await detectDockerEnvironment();
    if (env.driver === 'docker-unavailable') {
      throw new DockerValidationError(
        env.daemonMessage || 'Docker não está ativo neste servidor.',
        503
      );
    }

    const name = validateDockerName(rawName);
    const newSizeGb = Number(newSizeGbRaw);
    if (!Number.isInteger(newSizeGb) || newSizeGb < 1 || newSizeGb > 4096) {
      throw new DockerValidationError('Informe um novo tamanho inteiro entre 1 GB e 4096 GB.');
    }

    const overview = await this.getOverview();
    const existing = overview.containers.find((c) => c.name === name);
    if (!existing) {
      throw new DockerValidationError(`Contêiner Docker "${name}" não encontrado.`, 404);
    }

    const currentQuota = parseDiskQuota(existing.diskQuota);
    if (currentQuota.gb !== null && newSizeGb <= currentQuota.gb) {
      throw new DockerValidationError(
        `O novo tamanho (${newSizeGb}G) deve ser maior que a cota atual (${currentQuota.gb}G).`
      );
    }

    const state = readStateFile();

    if (env.driver === 'docker-cli') {
      const meta = state.containerMeta[name];
      if (meta?.loopImagePath && fs.existsSync(meta.loopImagePath)) {
        await expandLoopDiskVolume(meta.dataPath, meta.loopImagePath, newSizeGb);
      } else if (existing.diskQuotaMode === 'loop-volume') {
        const imgPath = await prepareLoopDiskVolume(name, existing.dataPath, newSizeGb);
        state.containerMeta[name] = {
          ...(meta ?? {
            dataPath: existing.dataPath,
            dataMountTarget: existing.dataMountTarget,
            diskQuota: `${newSizeGb}G`,
            diskQuotaMode: 'loop-volume',
            cpuWeight: existing.cpuWeight,
            ioWeight: existing.ioWeight,
            cpusetCpus: existing.cpusetCpus,
            pidsLimit: existing.pidsLimit,
          }),
          loopImagePath: imgPath,
        };
      }

      state.containerMeta[name] = {
        ...(state.containerMeta[name] ?? {
          dataPath: existing.dataPath,
          dataMountTarget: existing.dataMountTarget,
          diskQuota: `${newSizeGb}G`,
          diskQuotaMode: existing.diskQuotaMode === 'none' ? 'loop-volume' : existing.diskQuotaMode,
          cpuWeight: existing.cpuWeight,
          ioWeight: existing.ioWeight,
          cpusetCpus: existing.cpusetCpus,
          pidsLimit: existing.pidsLimit,
        }),
        diskQuota: `${newSizeGb}G`,
      };
      writeStateFileAtomic(state);

      logService.recordDockerLifecycleEvent(
        name,
        'system',
        `[docker] Disco do contêiner "${name}" expandido para ${newSizeGb}G.`
      );

      const refreshed = await this.getOverview();
      const updated = refreshed.containers.find((c) => c.name === name);
      if (!updated) {
        throw new DockerValidationError(`Contêiner "${name}" não encontrado.`, 404);
      }
      return updated;
    }

    // Sandbox store mode
    const idx = state.sandboxContainers.findIndex((c) => c.name === name);
    if (idx === -1) {
      throw new DockerValidationError(`Contêiner Docker "${name}" não encontrado.`, 404);
    }
    const target = state.sandboxContainers[idx];
    target.diskQuota = `${newSizeGb}G`;
    if (target.diskQuotaMode === 'none') {
      target.diskQuotaMode = 'loop-volume';
    }
    target.usage.diskQuotaBytes = newSizeGb * 1024 * 1024 * 1024;
    target.lastActionAt = new Date().toISOString();
    writeStateFileAtomic(state);

    logService.recordDockerLifecycleEvent(
      name,
      'system',
      `[docker] Disco do contêiner "${name}" expandido para ${newSizeGb}G.`
    );
    return target;
  },

  async deleteContainer(rawName: string, removeData = false): Promise<void> {
    const env = await detectDockerEnvironment();
    if (env.driver === 'docker-unavailable') {
      throw new DockerValidationError(
        env.daemonMessage || 'Docker não está ativo neste servidor.',
        503
      );
    }
    const name = validateDockerName(rawName);
    const state = readStateFile();

    if (env.driver === 'docker-cli') {
      const res = await execCmd('docker', ['rm', '-f', name], 30000);
      if (!res.ok) {
        throw new DockerValidationError(
          `Erro ao remover contêiner "${name}": ${res.stderr.trim()}`,
          400
        );
      }
      const meta = state.containerMeta[name];
      if (removeData && meta?.dataPath) {
        try {
          const safePath = validateHostPath(meta.dataPath, 'Local de dados');
          await unmountLoopIfPresent(safePath);
          if (meta.loopImagePath && fs.existsSync(meta.loopImagePath)) {
            fs.rmSync(meta.loopImagePath, { force: true });
          }
          if (fs.existsSync(safePath)) {
            fs.rmSync(safePath, { recursive: true, force: true });
          }
        } catch {
          // Keep removal resilient even if path already deleted
        }
      }
      delete state.containerMeta[name];
      writeStateFileAtomic(state);
      logService.recordDockerLifecycleEvent(
        name,
        'system',
        `[docker] Contêiner "${name}" removido${removeData ? ' (incluindo pasta de dados)' : ' (dados preservados)'}.`
      );
      return;
    }

    const exists = state.sandboxContainers.some((c) => c.name === name);
    if (!exists) {
      throw new DockerValidationError(`Contêiner Docker "${name}" não encontrado.`, 404);
    }
    state.sandboxContainers = state.sandboxContainers.filter((c) => c.name !== name);
    syncSandboxImageCounts(state);
    writeStateFileAtomic(state);
    logService.recordDockerLifecycleEvent(
      name,
      'system',
      `[docker] Contêiner "${name}" removido${removeData ? ' (incluindo dados)' : ' (dados preservados)'}.`
    );
  },

  listPullJobs(): DockerImagePullJob[] {
    pruneOldPullJobs();
    return Array.from(dockerPullJobs.values())
      .sort((a, b) => b.startedAtMs - a.startedAtMs)
      .slice(0, 10)
      .map(serializePullJob);
  },

  getPullJob(id: string): DockerImagePullJob | null {
    pruneOldPullJobs();
    const job = dockerPullJobs.get(id);
    return job ? serializePullJob(job) : null;
  },

  cancelPullJob(id: string): DockerImagePullJob {
    const job = dockerPullJobs.get(id);
    if (!job) {
      throw new DockerValidationError('Tarefa de download de imagem não encontrada.', 404);
    }
    if (job.status === 'running') {
      job.cancelled = true;
      job.status = 'cancelled';
      job.currentStage = 'Cancelando download...';
      job.error = formatDockerPullError(job.imageRef, '', 'cancelled');
      job.finishedAtMs = Date.now();
      job.updatedAtMs = job.finishedAtMs;
      if (job.child) {
        try {
          job.child.kill('SIGTERM');
        } catch {
          // ignore
        }
      }
    }
    return serializePullJob(job);
  },

  async startPullJob(rawImage: unknown): Promise<DockerImagePullJob> {
    pruneOldPullJobs();
    const env = await detectDockerEnvironment();
    if (env.driver === 'docker-unavailable') {
      throw new DockerValidationError(
        env.daemonMessage || 'Docker não está ativo neste servidor.',
        503
      );
    }
    const imageRef = validateImageRef(rawImage);

    // Deduplicate if the same image is already being downloaded
    for (const existing of dockerPullJobs.values()) {
      if (existing.status === 'running' && existing.imageRef === imageRef) {
        return serializePullJob(existing);
      }
    }

    const nowMs = Date.now();
    const job: InternalDockerPullJob = {
      id: `dpull_${crypto.randomBytes(6).toString('hex')}`,
      imageRef,
      status: 'running',
      progressPct: 0,
      layersTotal: 0,
      layersDone: 0,
      currentStage: 'Iniciando download no Docker...',
      lastLine: `docker pull ${imageRef}`,
      startedAtMs: nowMs,
      updatedAtMs: nowMs,
      finishedAtMs: null,
      image: null,
      error: null,
      child: null,
      cancelled: false,
    };
    dockerPullJobs.set(job.id, job);

    if (env.driver !== 'docker-cli') {
      // Sandbox simulation
      const state = readStateFile();
      const [repository, tag] = imageRef.includes(':')
        ? [imageRef.slice(0, imageRef.lastIndexOf(':')), imageRef.slice(imageRef.lastIndexOf(':') + 1)]
        : [imageRef, 'latest'];
      let img = state.sandboxImages.find((i) => i.repository === repository && i.tag === tag);
      if (!img) {
        img = {
          id: `sha256:${crypto.randomBytes(6).toString('hex')}`,
          repository,
          tag,
          sizeBytes: 96 * 1024 * 1024,
          createdAt: new Date().toISOString(),
          inUseCount: 0,
        };
        state.sandboxImages.push(img);
        writeStateFileAtomic(state);
      }
      job.status = 'completed';
      job.progressPct = 100;
      job.layersTotal = 1;
      job.layersDone = 1;
      job.currentStage = 'Download concluído (sandbox).';
      job.image = img;
      job.finishedAtMs = Date.now();
      job.updatedAtMs = job.finishedAtMs;
      return serializePullJob(job);
    }

    // Run real streaming docker pull in background (no HTTP or 240s hard timeout!)
    void (async () => {
      try {
        const res = await runDockerPullStreaming(imageRef, {
          onSpawn: (child) => {
            job.child = child;
          },
          onProgress: (upd) => {
            if (job.status !== 'running') return;
            job.layersTotal = upd.layersTotal;
            job.layersDone = upd.layersDone;
            job.progressPct = upd.progressPct;
            job.currentStage = upd.currentStage;
            job.lastLine = upd.lastLine;
            job.updatedAtMs = Date.now();
          },
          isCancelled: () => job.cancelled,
        });

        job.child = null;

        if (!res.ok) {
          if (job.cancelled || res.errorReason === 'cancelled') {
            job.status = 'cancelled';
            job.error = formatDockerPullError(imageRef, res.stderr, 'cancelled');
          } else {
            job.status = 'failed';
            job.error = formatDockerPullError(imageRef, res.stderr, res.errorReason ?? 'failed');
          }
          job.finishedAtMs = Date.now();
          job.updatedAtMs = job.finishedAtMs;
          systemLogService.record({
            level: 'warn',
            category: 'docker',
            source: 'dockerService.startPullJob',
            message: job.error,
          });
          return;
        }

        const overview = await this.getOverview();
        const [repo, tag] = imageRef.includes(':')
          ? [imageRef.slice(0, imageRef.lastIndexOf(':')), imageRef.slice(imageRef.lastIndexOf(':') + 1)]
          : [imageRef, 'latest'];
        const found = overview.images.find((i) => i.repository === repo && i.tag === tag);
        job.image = found ?? {
          id: `sha256:${crypto.randomBytes(6).toString('hex')}`,
          repository: repo,
          tag,
          sizeBytes: 0,
          createdAt: new Date().toISOString(),
          inUseCount: 0,
        };
        job.status = 'completed';
        job.progressPct = 100;
        if (job.layersTotal > 0) {
          job.layersDone = job.layersTotal;
        }
        job.currentStage = 'Imagem baixada e pronta para uso.';
        job.finishedAtMs = Date.now();
        job.updatedAtMs = job.finishedAtMs;
        systemLogService.record({
          level: 'info',
          category: 'docker',
          source: 'dockerService.startPullJob',
          message: `Imagem Docker "${imageRef}" baixada com sucesso (${Math.round((job.finishedAtMs - job.startedAtMs) / 1000)}s).`,
        });
      } catch (err) {
        job.child = null;
        job.status = 'failed';
        job.error =
          err instanceof Error
            ? `Erro ao baixar imagem "${imageRef}": ${err.message}`
            : `Erro inesperado ao baixar imagem "${imageRef}".`;
        job.finishedAtMs = Date.now();
        job.updatedAtMs = job.finishedAtMs;
      }
    })();

    return serializePullJob(job);
  },

  async pullImage(rawImage: unknown): Promise<DockerImageInfo> {
    const env = await detectDockerEnvironment();
    if (env.driver === 'docker-unavailable') {
      throw new DockerValidationError(
        env.daemonMessage || 'Docker não está ativo neste servidor.',
        503
      );
    }
    const imageRef = validateImageRef(rawImage);

    if (env.driver === 'docker-cli') {
      const res = await runDockerPullStreaming(imageRef);
      if (!res.ok) {
        throw new DockerValidationError(
          formatDockerPullError(imageRef, res.stderr, res.errorReason ?? 'failed'),
          400
        );
      }
      const overview = await this.getOverview();
      const [repo, tag] = imageRef.includes(':')
        ? [imageRef.slice(0, imageRef.lastIndexOf(':')), imageRef.slice(imageRef.lastIndexOf(':') + 1)]
        : [imageRef, 'latest'];
      const found = overview.images.find((i) => i.repository === repo && i.tag === tag);
      return (
        found ?? {
          id: `sha256:${crypto.randomBytes(6).toString('hex')}`,
          repository: repo,
          tag,
          sizeBytes: 0,
          createdAt: new Date().toISOString(),
          inUseCount: 0,
        }
      );
    }

    const state = readStateFile();
    const [repository, tag] = imageRef.includes(':')
      ? [imageRef.slice(0, imageRef.lastIndexOf(':')), imageRef.slice(imageRef.lastIndexOf(':') + 1)]
      : [imageRef, 'latest'];
    const existing = state.sandboxImages.find(
      (i) => i.repository === repository && i.tag === tag
    );
    if (existing) {
      return existing;
    }
    const created: DockerImageInfo = {
      id: `sha256:${crypto.randomBytes(6).toString('hex')}`,
      repository,
      tag,
      sizeBytes: 96 * 1024 * 1024,
      createdAt: new Date().toISOString(),
      inUseCount: 0,
    };
    state.sandboxImages.push(created);
    writeStateFileAtomic(state);
    return created;
  },

  async updateImage(rawImage: unknown): Promise<DockerImageUpdateResult> {
    const env = await detectDockerEnvironment();
    if (env.driver === 'docker-unavailable') {
      throw new DockerValidationError(
        env.daemonMessage || 'Docker não está ativo neste servidor.',
        503
      );
    }
    const imageRef = validateImageRef(rawImage);
    const [repository, tag] = imageRef.includes(':')
      ? [imageRef.slice(0, imageRef.lastIndexOf(':')), imageRef.slice(imageRef.lastIndexOf(':') + 1)]
      : [imageRef, 'latest'];

    if (env.driver === 'docker-cli') {
      const beforeInspect = await execCmd(
        'docker',
        ['image', 'inspect', '--format', '{{.Id}}', imageRef],
        5000
      );
      const prevId = beforeInspect.ok ? beforeInspect.stdout.trim() : '';

      const res = await runDockerPullStreaming(imageRef);
      if (!res.ok) {
        throw new DockerValidationError(
          formatDockerPullError(imageRef, res.stderr, res.errorReason ?? 'failed'),
          400
        );
      }

      const afterInspect = await execCmd(
        'docker',
        ['image', 'inspect', '--format', '{{.Id}}', imageRef],
        5000
      );
      const nextId = afterInspect.ok ? afterInspect.stdout.trim() : '';
      const updated = !prevId || (Boolean(nextId) && prevId !== nextId);

      const overview = await this.getOverview();
      const found = overview.images.find((i) => i.repository === repository && i.tag === tag);
      const image: DockerImageInfo = found ?? {
        id: nextId ? nextId.slice(0, 19) : `sha256:${crypto.randomBytes(6).toString('hex')}`,
        repository,
        tag,
        sizeBytes: 0,
        createdAt: new Date().toISOString(),
        inUseCount: 0,
      };

      return {
        image,
        updated,
        message: updated
          ? `Nova versão da imagem ${repository}:${tag} baixada.`
          : `Imagem ${repository}:${tag} já está na versão mais recente.`,
      };
    }

    const state = readStateFile();
    const existingIdx = state.sandboxImages.findIndex(
      (i) => i.repository === repository && i.tag === tag
    );
    const nowIso = new Date().toISOString();
    let updatedImg: DockerImageInfo;

    if (existingIdx !== -1) {
      const prev = state.sandboxImages[existingIdx];
      updatedImg = {
        ...prev,
        id: `sha256:${crypto.randomBytes(6).toString('hex')}`,
        createdAt: nowIso,
      };
      state.sandboxImages[existingIdx] = updatedImg;
    } else {
      updatedImg = {
        id: `sha256:${crypto.randomBytes(6).toString('hex')}`,
        repository,
        tag,
        sizeBytes: 96 * 1024 * 1024,
        createdAt: nowIso,
        inUseCount: 0,
      };
      state.sandboxImages.push(updatedImg);
    }

    syncSandboxImageCounts(state);
    writeStateFileAtomic(state);

    return {
      image: updatedImg,
      updated: true,
      message: `Imagem ${repository}:${tag} atualizada no repositório local.`,
    };
  },

  async updateAllImages(): Promise<BatchImageUpdateResult> {
    const overview = await this.getOverview();
    const updatable = overview.images.filter(
      (img) =>
        img.repository &&
        img.repository !== '<none>' &&
        img.tag &&
        img.tag !== '<none>'
    );

    const results: BatchImageUpdateItem[] = [];
    let updatedCount = 0;
    let upToDateCount = 0;
    let failedCount = 0;

    for (const img of updatable) {
      const ref = `${img.repository}:${img.tag}`;
      try {
        const res = await this.updateImage(ref);
        if (res.updated) {
          updatedCount += 1;
        } else {
          upToDateCount += 1;
        }
        results.push({
          id: res.image.id,
          label: ref,
          engine: 'docker',
          updated: res.updated,
          ok: true,
          message: res.message,
        });
      } catch (error) {
        failedCount += 1;
        results.push({
          id: img.id,
          label: ref,
          engine: 'docker',
          updated: false,
          ok: false,
          message: error instanceof Error ? error.message : 'Erro ao atualizar imagem Docker.',
        });
      }
    }

    return {
      engine: 'docker',
      total: updatable.length,
      updatedCount,
      upToDateCount,
      failedCount,
      results,
    };
  },

  async removeImage(rawId: string): Promise<void> {
    const env = await detectDockerEnvironment();
    if (env.driver === 'docker-unavailable') {
      throw new DockerValidationError(
        env.daemonMessage || 'Docker não está ativo neste servidor.',
        503
      );
    }
    const imageId = rawId.trim();
    if (!imageId || imageId.startsWith('-') || !/^[a-zA-Z0-9:._/-]{4,128}$/.test(imageId)) {
      throw new DockerValidationError('ID de imagem Docker inválido.');
    }

    if (env.driver === 'docker-cli') {
      const res = await execCmd('docker', ['rmi', imageId], 30000);
      if (!res.ok) {
        throw new DockerValidationError(
          `Não foi possível remover a imagem: ${res.stderr.trim()}`,
          400
        );
      }
      return;
    }

    const state = readStateFile();
    const found = state.sandboxImages.find((i) => i.id === imageId);
    if (!found) {
      throw new DockerValidationError('Imagem Docker não encontrada.', 404);
    }
    syncSandboxImageCounts(state);
    if (found.inUseCount > 0) {
      throw new DockerValidationError(
        `A imagem "${found.repository}:${found.tag}" está em uso por ${found.inUseCount} contêiner(es). Remova os contêineres antes.`,
        409
      );
    }
    state.sandboxImages = state.sandboxImages.filter((i) => i.id !== imageId);
    writeStateFileAtomic(state);
  },

  async updateDaemonConfig(
    payload: UpdateDockerDaemonConfigPayload
  ): Promise<{ daemonConfig: DockerDaemonConfig; restarted: boolean; warning: string | null }> {
    const env = await detectDockerEnvironment();
    const state = readStateFile();

    const dataRoot = validateHostPath(payload?.dataRoot, 'Diretório data-root do Docker');
    const defaultDataBaseDir = validateHostPath(
      payload?.defaultDataBaseDir,
      'Diretório base padrão dos contêineres'
    );
    const storageDriver =
      typeof payload?.storageDriver === 'string' ? payload.storageDriver.trim() : 'overlay2';
    if (!(ALLOWED_STORAGE_DRIVERS as readonly string[]).includes(storageDriver)) {
      throw new DockerValidationError(
        `Storage driver inválido. Use: ${ALLOWED_STORAGE_DRIVERS.join(', ')}.`
      );
    }
    const logMaxSize =
      typeof payload?.logMaxSize === 'string' ? payload.logMaxSize.trim() : '10m';
    if (!LOG_SIZE_REGEX.test(logMaxSize)) {
      throw new DockerValidationError(
        'Tamanho máximo de log inválido (ex.: 10m, 25m, 100m, 1g).'
      );
    }
    const logMaxFile =
      typeof payload?.logMaxFile === 'string' ? payload.logMaxFile.trim() : '3';
    if (!LOG_FILE_REGEX.test(logMaxFile)) {
      throw new DockerValidationError('Quantidade de arquivos de log deve ser entre 1 e 999.');
    }
    const liveRestore = payload?.liveRestore !== false;
    const restartDaemon = Boolean(payload?.restartDaemon);

    state.defaultDataBaseDir = defaultDataBaseDir;

    if (env.driver === 'sandbox-store') {
      state.sandboxDaemon = {
        dataRoot,
        defaultDataBaseDir,
        storageDriver,
        logMaxSize,
        logMaxFile,
        liveRestore,
      };
      writeStateFileAtomic(state);
      const overview = await this.getOverview();
      return {
        daemonConfig: overview.daemonConfig,
        restarted: restartDaemon,
        warning: null,
      };
    }

    // Real Linux host: write /etc/docker/daemon.json preserving unknown user keys
    const existingDaemon = readRealDaemonJson(env.activeDataRoot, env.activeStorageDriver);
    const merged: Record<string, unknown> = {
      ...existingDaemon.rawObject,
      'data-root': dataRoot,
      'storage-driver': storageDriver,
      'live-restore': liveRestore,
      'log-driver': 'json-file',
      'log-opts': {
        ...(existingDaemon.rawObject['log-opts'] &&
        typeof existingDaemon.rawObject['log-opts'] === 'object'
          ? (existingDaemon.rawObject['log-opts'] as Record<string, unknown>)
          : {}),
        'max-size': logMaxSize,
        'max-file': logMaxFile,
      },
    };

    try {
      fs.mkdirSync(path.dirname(DAEMON_JSON_PATH), { recursive: true, mode: 0o755 });
      fs.mkdirSync(dataRoot, { recursive: true, mode: 0o755 });
      fs.mkdirSync(defaultDataBaseDir, { recursive: true, mode: 0o755 });

      const tmp = `${DAEMON_JSON_PATH}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(merged, null, 2) + '\n', {
        encoding: 'utf-8',
        mode: 0o644,
      });
      fs.renameSync(tmp, DAEMON_JSON_PATH);
    } catch (err) {
      throw new DockerValidationError(
        `Falha ao gravar ${DAEMON_JSON_PATH}: ${err instanceof Error ? err.message : 'sem permissão.'}`,
        500
      );
    }

    writeStateFileAtomic(state);

    let restarted = false;
    let warning: string | null = null;
    if (restartDaemon && env.dockerInstalled) {
      const restartRes = await execCmd('systemctl', ['restart', 'docker'], 30000);
      if (restartRes.ok) {
        restarted = true;
      } else {
        warning = `Arquivo ${DAEMON_JSON_PATH} salvo, mas o reinício do docker.service retornou: ${restartRes.stderr.trim()}`;
      }
    } else if (dataRoot !== env.activeDataRoot || storageDriver !== env.activeStorageDriver) {
      warning =
        'Alterações de data-root ou storage-driver passam a valer após reiniciar o serviço docker (systemctl restart docker).';
    }

    const overview = await this.getOverview();
    return {
      daemonConfig: overview.daemonConfig,
      restarted,
      warning,
    };
  },

  async getStreamContext(rawName: string): Promise<{
    isDockerCli: boolean;
    isRunning: boolean;
    container: DockerContainer;
    driver: DockerDriverMode;
  }> {
    const name = validateDockerName(rawName);
    const overview = await this.getOverview();
    const found = overview.containers.find((c) => c.name === name);
    if (!found) {
      throw new DockerValidationError(`Contêiner Docker "${name}" não encontrado.`, 404);
    }
    return {
      isDockerCli: overview.driver === 'docker-cli',
      isRunning: found.state === 'RUNNING',
      container: found,
      driver: overview.driver,
    };
  },
};
