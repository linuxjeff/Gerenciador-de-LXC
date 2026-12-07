import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  LxcCatalogEntry,
  LxcCatalogResponse,
  LxcCatalogSettings,
  LxcCatalogSource,
  LxcDistroOption,
  UpdateLxcCatalogSettingsPayload,
} from '../types/lxc.ts';
import { LxcValidationError } from './lxcService.ts';
import { systemLogService } from './systemLogService.ts';

const execFileAsync = promisify(execFile);

const DOWNLOAD_SCRIPT_PATH = '/usr/share/lxc/templates/lxc-download';
const LINUXCONTAINERS_INDEX_URL = 'https://images.linuxcontainers.org/meta/1.0/index-system';
const SCHEDULER_TICK_MS = 15 * 60 * 1000; // Check staleness every 15 minutes (near-zero CPU)
const MIN_INTERVAL_HOURS = 1;
const MAX_INTERVAL_HOURS = 720; // 30 days
const DEFAULT_INTERVAL_HOURS = 24;

const VALID_TOKEN_REGEX = /^[a-z0-9][a-z0-9._-]{0,47}$/i;
const VALID_ARCH_REGEX = /^(amd64|i386|arm64|armhf|armel|ppc64el|s390x|riscv64)$/;

interface StoredCatalogCache {
  schemaVersion: 1;
  lastUpdatedAt: string | null;
  source: LxcCatalogSource;
  settings: LxcCatalogSettings;
  entries: LxcCatalogEntry[];
}

const BUILTIN_FALLBACK_SPECS: Array<[string, string, string]> = [
  ['almalinux', '8', 'default'],
  ['almalinux', '9', 'default'],
  ['almalinux', '10', 'default'],
  ['alpine', '3.19', 'default'],
  ['alpine', '3.20', 'default'],
  ['alpine', '3.21', 'default'],
  ['alpine', 'edge', 'default'],
  ['amazonlinux', '2', 'default'],
  ['archlinux', 'current', 'default'],
  ['centos', '9-Stream', 'default'],
  ['centos', '10-Stream', 'default'],
  ['debian', 'bullseye', 'default'],
  ['debian', 'bookworm', 'default'],
  ['debian', 'trixie', 'default'],
  ['debian', 'sid', 'default'],
  ['devuan', 'daedalus', 'default'],
  ['fedora', '40', 'default'],
  ['fedora', '41', 'default'],
  ['fedora', '42', 'default'],
  ['gentoo', 'current', 'openrc'],
  ['gentoo', 'current', 'systemd'],
  ['kali', 'current', 'default'],
  ['mint', 'wilma', 'default'],
  ['nixos', 'unstable', 'default'],
  ['opensuse', '15.6', 'default'],
  ['opensuse', 'tumbleweed', 'default'],
  ['oracle', '8', 'default'],
  ['oracle', '9', 'default'],
  ['rockylinux', '8', 'default'],
  ['rockylinux', '9', 'default'],
  ['ubuntu', 'focal', 'default'],
  ['ubuntu', 'jammy', 'default'],
  ['ubuntu', 'noble', 'default'],
  ['ubuntu', 'noble', 'cloud'],
  ['ubuntu', 'oracular', 'default'],
  ['ubuntu', 'plucky', 'default'],
  ['voidlinux', 'current', 'default'],
];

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

function buildFallbackEntries(): LxcCatalogEntry[] {
  const arches = Array.from(new Set([getHostLxcArch(), 'amd64', 'arm64']));
  const entries: LxcCatalogEntry[] = [];
  for (const [distro, release, variant] of BUILTIN_FALLBACK_SPECS) {
    for (const arch of arches) {
      entries.push({
        id: `${distro}/${release}/${arch}/${variant}`,
        distro,
        release,
        arch,
        variant,
        buildDate: null,
        label: `${distro} ${release} (${variant})`,
      });
    }
  }
  return sortAndDedupeEntries(entries);
}

function sortAndDedupeEntries(raw: LxcCatalogEntry[]): LxcCatalogEntry[] {
  const byId = new Map<string, LxcCatalogEntry>();
  for (const item of raw) {
    if (!item || typeof item.distro !== 'string' || typeof item.release !== 'string') continue;
    const distro = item.distro.trim().toLowerCase();
    const release = item.release.trim();
    const arch = item.arch.trim().toLowerCase();
    const variant = (item.variant || 'default').trim().toLowerCase();

    if (
      !VALID_TOKEN_REGEX.test(distro) ||
      !VALID_TOKEN_REGEX.test(release) ||
      !VALID_ARCH_REGEX.test(arch) ||
      !VALID_TOKEN_REGEX.test(variant)
    ) {
      continue;
    }

    const id = `${distro}/${release}/${arch}/${variant}`;
    const existing = byId.get(id);
    if (!existing || (item.buildDate && (!existing.buildDate || item.buildDate > existing.buildDate))) {
      byId.set(id, {
        id,
        distro,
        release,
        arch,
        variant,
        buildDate: item.buildDate ?? null,
        label: `${distro} ${release} (${variant})`,
      });
    }
  }

  return Array.from(byId.values()).sort((a, b) => {
    const dCmp = a.distro.localeCompare(b.distro);
    if (dCmp !== 0) return dCmp;
    const rCmp = a.release.localeCompare(b.release, undefined, { numeric: true });
    if (rCmp !== 0) return rCmp;
    const vCmp = a.variant.localeCompare(b.variant);
    if (vCmp !== 0) return vCmp;
    return a.arch.localeCompare(b.arch);
  });
}

function resolveCacheFilePath(): string {
  const custom = process.env.LXC_CATALOG_CACHE_FILE?.trim();
  if (custom) {
    return path.resolve(custom);
  }
  if (fs.existsSync('/etc/gerenciador-lxc')) {
    return '/etc/gerenciador-lxc/lxc-catalog-cache.json';
  }
  return path.resolve(process.cwd(), '.lxc-catalog-cache.json');
}

function normalizeSettings(raw?: Partial<LxcCatalogSettings>): LxcCatalogSettings {
  const autoRefreshEnabled =
    typeof raw?.autoRefreshEnabled === 'boolean' ? raw.autoRefreshEnabled : true;
  const rawHours = Number(raw?.autoRefreshIntervalHours);
  const autoRefreshIntervalHours =
    Number.isInteger(rawHours) && rawHours >= MIN_INTERVAL_HOURS && rawHours <= MAX_INTERVAL_HOURS
      ? rawHours
      : DEFAULT_INTERVAL_HOURS;
  return {
    autoRefreshEnabled,
    autoRefreshIntervalHours,
  };
}

function readDiskCache(): StoredCatalogCache {
  const filePath = resolveCacheFilePath();
  if (fs.existsSync(filePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as Partial<StoredCatalogCache>;
      const entries = Array.isArray(parsed.entries) ? sortAndDedupeEntries(parsed.entries) : [];
      const source: LxcCatalogSource =
        parsed.source === 'lxc-download-cli' ||
        parsed.source === 'linuxcontainers-https' ||
        parsed.source === 'builtin-fallback'
          ? parsed.source
          : 'builtin-fallback';
      return {
        schemaVersion: 1,
        lastUpdatedAt: typeof parsed.lastUpdatedAt === 'string' ? parsed.lastUpdatedAt : null,
        source,
        settings: normalizeSettings(parsed.settings),
        entries,
      };
    } catch {
      // Ignore corrupt cache file and regenerate cleanly
    }
  }

  return {
    schemaVersion: 1,
    lastUpdatedAt: null,
    source: 'builtin-fallback',
    settings: normalizeSettings(),
    entries: [],
  };
}

function writeDiskCache(state: StoredCatalogCache): void {
  const filePath = resolveCacheFilePath();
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

function parseLxcDownloadListOutput(stdout: string): LxcCatalogEntry[] {
  const entries: LxcCatalogEntry[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('-') || /^DIST\s+RELEASE\b/i.test(line)) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 3) continue;
    const distro = parts[0];
    const release = parts[1];
    const arch = parts[2];
    const variant = parts[3] || 'default';
    const buildDate = parts[4] || null;
    entries.push({
      id: `${distro}/${release}/${arch}/${variant}`,
      distro,
      release,
      arch,
      variant,
      buildDate,
      label: `${distro} ${release} (${variant})`,
    });
  }
  return sortAndDedupeEntries(entries);
}

function parseLinuxContainersIndex(text: string): LxcCatalogEntry[] {
  const entries: LxcCatalogEntry[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split(';');
    if (parts.length < 4) continue;
    const [distro, release, arch, variant, buildDate] = parts;
    entries.push({
      id: `${distro}/${release}/${arch}/${variant || 'default'}`,
      distro,
      release,
      arch,
      variant: variant || 'default',
      buildDate: buildDate || null,
      label: `${distro} ${release} (${variant || 'default'})`,
    });
  }
  return sortAndDedupeEntries(entries);
}

async function fetchLiveCatalogEntries(): Promise<{
  entries: LxcCatalogEntry[];
  source: LxcCatalogSource;
}> {
  const errors: string[] = [];

  // 1) Primary on Debian 13 LXC host: official lxc-download --list
  if (fs.existsSync(DOWNLOAD_SCRIPT_PATH)) {
    const startedAt = Date.now();
    try {
      const { stdout, stderr } = await execFileAsync(DOWNLOAD_SCRIPT_PATH, ['--list'], {
        timeout: 25000,
        maxBuffer: 4 * 1024 * 1024,
      });
      const parsed = parseLxcDownloadListOutput(stdout);
      systemLogService.recordCommand({
        category: 'lxc',
        source: 'lxcCatalogService.fetchLive',
        cmd: DOWNLOAD_SCRIPT_PATH,
        args: ['--list'],
        ok: parsed.length > 0,
        exitCode: 0,
        durationMs: Date.now() - startedAt,
        stdout: `${parsed.length} imagens catalogadas via lxc-download --list`,
        stderr: stderr.trim(),
        successLevel: 'info',
      });
      if (parsed.length > 0) {
        return { entries: parsed, source: 'lxc-download-cli' };
      }
      errors.push('lxc-download --list retornou lista vazia.');
    } catch (err) {
      const e = err as { code?: number; stderr?: string; message?: string };
      const msg = e.stderr?.trim() || e.message || String(err);
      errors.push(`lxc-download --list: ${msg}`);
      systemLogService.recordCommand({
        category: 'lxc',
        source: 'lxcCatalogService.fetchLive',
        cmd: DOWNLOAD_SCRIPT_PATH,
        args: ['--list'],
        ok: false,
        exitCode: typeof e.code === 'number' ? e.code : null,
        durationMs: Date.now() - startedAt,
        stderr: msg,
      });
    }
  }

  // 2) Secondary: direct HTTPS fetch of official images.linuxcontainers.org index-system
  const httpsStartedAt = Date.now();
  try {
    const response = await fetch(LINUXCONTAINERS_INDEX_URL, {
      method: 'GET',
      headers: {
        'User-Agent': 'gerenciador-lxc/1.3 (+https://images.linuxcontainers.org)',
        Accept: 'text/plain',
      },
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} ${response.statusText}`);
    }
    const body = await response.text();
    const parsed = parseLinuxContainersIndex(body);
    if (parsed.length === 0) {
      throw new Error('Índice oficial retornou 0 entradas válidas.');
    }
    systemLogService.record({
      level: 'info',
      category: 'lxc',
      source: 'lxcCatalogService.fetchLive',
      message: `Catálogo LXC sincronizado via images.linuxcontainers.org (${parsed.length} imagens em ${Date.now() - httpsStartedAt}ms).`,
      durationMs: Date.now() - httpsStartedAt,
      details: { count: parsed.length, source: 'linuxcontainers-https' },
    });
    return { entries: parsed, source: 'linuxcontainers-https' };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    errors.push(`images.linuxcontainers.org: ${msg}`);
    systemLogService.record({
      level: 'warn',
      category: 'lxc',
      source: 'lxcCatalogService.fetchLive',
      message: `Falha ao sincronizar catálogo remoto LXC: ${errors.join(' | ')}`,
      durationMs: Date.now() - httpsStartedAt,
    });
  }

  throw new Error(errors.join(' | ') || 'Não foi possível consultar o catálogo remoto de imagens LXC.');
}

let memoryState: StoredCatalogCache | null = null;
let lastRefreshError: string | null = null;
let inFlightRefresh: Promise<LxcCatalogResponse> | null = null;
let schedulerTimer: NodeJS.Timeout | null = null;
let startupTimer: NodeJS.Timeout | null = null;

function ensureLoaded(): StoredCatalogCache {
  if (!memoryState) {
    memoryState = readDiskCache();
  }
  return memoryState;
}

function computeNextRefreshAt(state: StoredCatalogCache): string | null {
  if (!state.settings.autoRefreshEnabled) return null;
  const intervalMs = state.settings.autoRefreshIntervalHours * 60 * 60 * 1000;
  if (!state.lastUpdatedAt) {
    return new Date(Date.now() + intervalMs).toISOString();
  }
  const baseMs = Date.parse(state.lastUpdatedAt);
  if (Number.isNaN(baseMs)) {
    return new Date(Date.now() + intervalMs).toISOString();
  }
  return new Date(baseMs + intervalMs).toISOString();
}

function isCacheStale(state: StoredCatalogCache): boolean {
  if (state.entries.length === 0 || !state.lastUpdatedAt) return true;
  if (!state.settings.autoRefreshEnabled) return false;
  const updatedMs = Date.parse(state.lastUpdatedAt);
  if (Number.isNaN(updatedMs)) return true;
  const maxAgeMs = state.settings.autoRefreshIntervalHours * 60 * 60 * 1000;
  return Date.now() - updatedMs >= maxAgeMs;
}

function buildResponse(state: StoredCatalogCache, fromCache: boolean): LxcCatalogResponse {
  const entries = state.entries.length > 0 ? state.entries : buildFallbackEntries();
  const effectiveSource: LxcCatalogSource =
    state.entries.length > 0 ? state.source : 'builtin-fallback';
  const hostArch = getHostLxcArch();

  const archSet = new Set<string>([hostArch]);
  const distroSet = new Set<string>();
  for (const item of entries) {
    archSet.add(item.arch);
    distroSet.add(item.distro);
  }

  const availableArches = Array.from(archSet).sort((a, b) => {
    if (a === hostArch) return -1;
    if (b === hostArch) return 1;
    return a.localeCompare(b);
  });

  const availableDistros = Array.from(distroSet).sort((a, b) => a.localeCompare(b));

  return {
    entries,
    totalCount: entries.length,
    hostArch,
    availableArches,
    availableDistros,
    lastUpdatedAt: state.lastUpdatedAt,
    nextAutoRefreshAt: computeNextRefreshAt(state),
    source: effectiveSource,
    fromCache,
    refreshing: Boolean(inFlightRefresh),
    lastError: lastRefreshError,
    cacheFilePath: resolveCacheFilePath(),
    settings: { ...state.settings },
  };
}

export const lxcCatalogService = {
  async getCatalog(): Promise<LxcCatalogResponse> {
    const state = ensureLoaded();

    // If no disk cache has ever been populated yet, attempt one live sync synchronously
    // (or coalesce onto any in-flight sync) so the user sees the real catalog right away.
    if (state.entries.length === 0 && !inFlightRefresh) {
      try {
        return await this.refreshCatalog('auto');
      } catch {
        // Fallback entries will be served cleanly below
      }
    } else if (isCacheStale(state) && !inFlightRefresh) {
      // Cache exists but expired: return cached data instantaneously and refresh in background
      void this.refreshCatalog('auto').catch(() => {});
    }

    return buildResponse(ensureLoaded(), true);
  },

  async refreshCatalog(reason: 'manual' | 'auto' | 'startup' = 'manual'): Promise<LxcCatalogResponse> {
    if (inFlightRefresh) {
      return inFlightRefresh;
    }

    const run = async (): Promise<LxcCatalogResponse> => {
      const state = ensureLoaded();
      try {
        const { entries, source } = await fetchLiveCatalogEntries();
        const updated: StoredCatalogCache = {
          schemaVersion: 1,
          lastUpdatedAt: new Date().toISOString(),
          source,
          settings: state.settings,
          entries,
        };
        memoryState = updated;
        lastRefreshError = null;
        try {
          writeDiskCache(updated);
        } catch (writeErr) {
          systemLogService.record({
            level: 'warn',
            category: 'lxc',
            source: 'lxcCatalogService.writeDiskCache',
            message: `Catálogo atualizado em memória, mas não foi possível salvar no disco: ${
              writeErr instanceof Error ? writeErr.message : String(writeErr)
            }`,
          });
        }
        return buildResponse(updated, false);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        lastRefreshError = msg;

        // If manual refresh failed and we have no live entries at all, surface error clearly
        if (reason === 'manual') {
          throw new LxcValidationError(
            `Não foi possível atualizar o catálogo de imagens LXC: ${msg}`,
            502
          );
        }

        // On background/startup failure, keep existing disk cache or fallback cleanly
        return buildResponse(state, true);
      } finally {
        inFlightRefresh = null;
      }
    };

    inFlightRefresh = run();
    return inFlightRefresh;
  },

  updateSettings(payload: UpdateLxcCatalogSettingsPayload): LxcCatalogResponse {
    const state = ensureLoaded();
    let autoRefreshEnabled = state.settings.autoRefreshEnabled;
    let autoRefreshIntervalHours = state.settings.autoRefreshIntervalHours;

    if (payload.autoRefreshEnabled !== undefined) {
      if (typeof payload.autoRefreshEnabled !== 'boolean') {
        throw new LxcValidationError('autoRefreshEnabled deve ser booleano.');
      }
      autoRefreshEnabled = payload.autoRefreshEnabled;
    }

    if (payload.autoRefreshIntervalHours !== undefined) {
      const parsed = Number(payload.autoRefreshIntervalHours);
      if (!Number.isInteger(parsed) || parsed < MIN_INTERVAL_HOURS || parsed > MAX_INTERVAL_HOURS) {
        throw new LxcValidationError(
          `Intervalo de atualização automática deve ser entre ${MIN_INTERVAL_HOURS} e ${MAX_INTERVAL_HOURS} horas.`
        );
      }
      autoRefreshIntervalHours = parsed;
    }

    const updated: StoredCatalogCache = {
      ...state,
      settings: {
        autoRefreshEnabled,
        autoRefreshIntervalHours,
      },
    };
    memoryState = updated;
    writeDiskCache(updated);

    systemLogService.record({
      level: 'info',
      category: 'lxc',
      source: 'lxcCatalogService.updateSettings',
      message: autoRefreshEnabled
        ? `Atualização automática do catálogo LXC ativada a cada ${autoRefreshIntervalHours}h.`
        : 'Atualização automática do catálogo LXC desativada (somente atualização manual).',
      details: { ...updated.settings },
    });

    return buildResponse(updated, true);
  },

  async listDistrosForHostArch(): Promise<LxcDistroOption[]> {
    const catalog = await this.getCatalog();
    const hostArch = catalog.hostArch;
    const hostEntries = catalog.entries.filter((item) => item.arch === hostArch);
    const source = hostEntries.length > 0 ? hostEntries : catalog.entries;
    return source.map((item) => ({
      id: `${item.distro}|${item.release}|${item.variant}`,
      distro: item.distro,
      release: item.release,
      arch: item.arch,
      variant: item.variant,
      label: item.label,
    }));
  },

  startScheduler(): void {
    if (schedulerTimer || startupTimer) return;
    const state = ensureLoaded();

    // Non-blocking startup sync if cache is empty or already expired
    if (state.entries.length === 0 || isCacheStale(state)) {
      startupTimer = setTimeout(() => {
        startupTimer = null;
        void this.refreshCatalog('startup').catch(() => {});
      }, 2500);
      startupTimer.unref();
    }

    schedulerTimer = setInterval(() => {
      const current = ensureLoaded();
      if (current.settings.autoRefreshEnabled && isCacheStale(current) && !inFlightRefresh) {
        void this.refreshCatalog('auto').catch(() => {});
      }
    }, SCHEDULER_TICK_MS);
    schedulerTimer.unref();
  },

  stopScheduler(): void {
    if (startupTimer) {
      clearTimeout(startupTimer);
      startupTimer = null;
    }
    if (schedulerTimer) {
      clearInterval(schedulerTimer);
      schedulerTimer = null;
    }
  },
};
