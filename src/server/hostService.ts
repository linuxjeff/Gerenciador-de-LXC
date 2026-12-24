import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { promisify } from 'node:util';
import type {
  HostDiskInfo,
  HostMetricsResponse,
  HostNetworkInterface,
  HostServiceStatus,
} from '../types/lxc.ts';
import { lxcService } from './lxcService.ts';
import { detectPrimaryLanIpv4, mdnsService } from './mdnsService.ts';

const execFileAsync = promisify(execFile);

interface CpuCounters {
  idle: number;
  total: number;
}

interface NetCounters {
  rxBytes: number;
  txBytes: number;
}

let prevCpuCounters: CpuCounters | null = null;
let prevNetSample: { timestampMs: number; counters: Map<string, NetCounters> } | null = null;

// Process-lifetime static cache + short TTL caches for expensive subprocess queries
let cachedOsPrettyName: string | null = null;
let cachedDisks: { expiresAt: number; value: HostDiskInfo[] } | null = null;
let cachedServices: { expiresAt: number; value: HostServiceStatus[] } | null = null;
let cachedMetrics: { panelPort: number; expiresAt: number; value: HostMetricsResponse } | null = null;
let inFlightMetrics: Promise<HostMetricsResponse> | null = null;

const SUBPROCESS_CACHE_TTL_MS = 8_000;
const METRICS_COALESCE_TTL_MS = 1_000;

function readOsPrettyName(): string {
  if (cachedOsPrettyName) return cachedOsPrettyName;
  try {
    if (fs.existsSync('/etc/os-release')) {
      const content = fs.readFileSync('/etc/os-release', 'utf-8');
      const match = content.match(/^PRETTY_NAME="?(.*?)"?$/m);
      if (match?.[1]) {
        cachedOsPrettyName = match[1].trim();
        return cachedOsPrettyName;
      }
    }
  } catch {
    // Fallback below
  }
  cachedOsPrettyName = `${os.type()} ${os.release()}`;
  return cachedOsPrettyName;
}

function readProcStatCpu(): CpuCounters | null {
  try {
    const stat = fs.readFileSync('/proc/stat', 'utf-8');
    const firstLine = stat.split('\n')[0] ?? '';
    const parts = firstLine.trim().split(/\s+/);
    if (parts[0] !== 'cpu') return null;

    const nums = parts.slice(1).map((val) => Number(val) || 0);
    const idle = (nums[3] ?? 0) + (nums[4] ?? 0);
    const total = nums.reduce((acc, val) => acc + val, 0);
    return { idle, total };
  } catch {
    return null;
  }
}

function readOsCpusCounters(): CpuCounters {
  const cpus = os.cpus();
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    idle += cpu.times.idle;
    total +=
      cpu.times.user +
      cpu.times.nice +
      cpu.times.sys +
      cpu.times.idle +
      cpu.times.irq;
  }
  return { idle, total };
}

async function sampleCpuUsagePercent(): Promise<number> {
  const current = readProcStatCpu() ?? readOsCpusCounters();

  if (!prevCpuCounters) {
    prevCpuCounters = current;
    await new Promise((resolve) => setTimeout(resolve, 120));
    const next = readProcStatCpu() ?? readOsCpusCounters();
    const totalDiff = next.total - prevCpuCounters.total;
    const idleDiff = next.idle - prevCpuCounters.idle;
    prevCpuCounters = next;
    if (totalDiff <= 0) return 0;
    return Number((((totalDiff - idleDiff) / totalDiff) * 100).toFixed(1));
  }

  const totalDiff = current.total - prevCpuCounters.total;
  const idleDiff = current.idle - prevCpuCounters.idle;
  prevCpuCounters = current;

  if (totalDiff <= 0) {
    const loadRatio = (os.loadavg()[0] / Math.max(1, os.cpus().length)) * 100;
    return Number(Math.min(100, Math.max(0, loadRatio)).toFixed(1));
  }

  const pct = ((totalDiff - idleDiff) / totalDiff) * 100;
  return Number(Math.min(100, Math.max(0, pct)).toFixed(1));
}

function readMemoryMetrics(): {
  memory: HostMetricsResponse['memory'];
  swap: HostMetricsResponse['swap'];
} {
  try {
    const raw = fs.readFileSync('/proc/meminfo', 'utf-8');
    const values = new Map<string, number>();
    for (const line of raw.split('\n')) {
      const match = line.match(/^([A-Za-z0-9_()]+):\s+(\d+)\s*kB/i);
      if (match) {
        values.set(match[1], Number(match[2]) * 1024);
      }
    }

    const totalBytes = values.get('MemTotal') ?? os.totalmem();
    const freeBytes = values.get('MemFree') ?? os.freemem();
    const buffers = values.get('Buffers') ?? 0;
    const cached = (values.get('Cached') ?? 0) + (values.get('SReclaimable') ?? 0);
    const availableBytes =
      values.get('MemAvailable') ?? Math.min(totalBytes, freeBytes + buffers + cached);
    const usedBytes = Math.max(0, totalBytes - availableBytes);
    const usedPercent =
      totalBytes > 0 ? Number(((usedBytes / totalBytes) * 100).toFixed(1)) : 0;

    const swapTotal = values.get('SwapTotal') ?? 0;
    const swapFree = values.get('SwapFree') ?? 0;
    const swapUsed = Math.max(0, swapTotal - swapFree);
    const swapPercent =
      swapTotal > 0 ? Number(((swapUsed / swapTotal) * 100).toFixed(1)) : 0;

    return {
      memory: {
        totalBytes,
        usedBytes,
        availableBytes,
        cachedBytes: cached + buffers,
        usedPercent,
      },
      swap: {
        totalBytes: swapTotal,
        usedBytes: swapUsed,
        freeBytes: swapFree,
        usedPercent: swapPercent,
      },
    };
  } catch {
    const totalBytes = os.totalmem();
    const availableBytes = os.freemem();
    const usedBytes = Math.max(0, totalBytes - availableBytes);
    return {
      memory: {
        totalBytes,
        usedBytes,
        availableBytes,
        cachedBytes: 0,
        usedPercent:
          totalBytes > 0 ? Number(((usedBytes / totalBytes) * 100).toFixed(1)) : 0,
      },
      swap: {
        totalBytes: 0,
        usedBytes: 0,
        freeBytes: 0,
        usedPercent: 0,
      },
    };
  }
}

function parseDfLines(stdout: string): HostDiskInfo[] {
  const lines = stdout.trim().split('\n').slice(1);
  const seenMounts = new Set<string>();
  const disks: HostDiskInfo[] = [];

  for (const line of lines) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 6) continue;
    const filesystem = parts[0];
    const totalKb = Number(parts[1]) || 0;
    const usedKb = Number(parts[2]) || 0;
    const availKb = Number(parts[3]) || 0;
    const mountPoint = parts.slice(5).join(' ');

    if (totalKb <= 0) continue;
    if (
      mountPoint.startsWith('/proc') ||
      mountPoint.startsWith('/sys') ||
      mountPoint.startsWith('/dev') ||
      mountPoint.startsWith('/run')
    ) {
      continue;
    }
    if (seenMounts.has(mountPoint)) continue;
    seenMounts.add(mountPoint);

    const totalBytes = totalKb * 1024;
    const usedBytes = usedKb * 1024;
    const availableBytes = availKb * 1024;
    const usedPercent = Number(((usedBytes / totalBytes) * 100).toFixed(1));

    disks.push({
      filesystem,
      mountPoint,
      totalBytes,
      usedBytes,
      availableBytes,
      usedPercent,
    });
  }

  return disks.sort((a, b) =>
    a.mountPoint === '/' ? -1 : b.mountPoint === '/' ? 1 : a.mountPoint.localeCompare(b.mountPoint)
  );
}

async function readDiskPartitions(): Promise<HostDiskInfo[]> {
  let stdout = '';
  try {
    const res = await execFileAsync(
      'df',
      ['-kP', '-x', 'tmpfs', '-x', 'devtmpfs', '-x', 'squashfs'],
      { timeout: 3000 }
    );
    stdout = res.stdout;
  } catch (error) {
    if (error && typeof error === 'object' && 'stdout' in error) {
      stdout = String((error as { stdout?: unknown }).stdout ?? '');
    }
  }

  let disks = stdout ? parseDfLines(stdout) : [];
  if (disks.length > 0) {
    return disks;
  }

  try {
    const resRoot = await execFileAsync('df', ['-kP', '/'], { timeout: 2000 });
    disks = parseDfLines(resRoot.stdout);
    if (disks.length > 0) return disks;
  } catch {
    // Fallback to fs.statfsSync
  }

  try {
    const stat = fs.statfsSync('/');
    const totalBytes = Number(stat.blocks) * Number(stat.bsize);
    const availableBytes = Number(stat.bavail) * Number(stat.bsize);
    const freeBytes = Number(stat.bfree) * Number(stat.bsize);
    const usedBytes = Math.max(0, totalBytes - freeBytes);
    if (totalBytes > 0) {
      return [
        {
          filesystem: 'rootfs',
          mountPoint: '/',
          totalBytes,
          usedBytes,
          availableBytes,
          usedPercent: Number(((usedBytes / totalBytes) * 100).toFixed(1)),
        },
      ];
    }
  } catch {
    // Ignore
  }

  return [];
}

function readNetworkInterfaces(): {
  interfaces: HostNetworkInterface[];
  primaryIp: string | null;
} {
  const procCounters = new Map<string, NetCounters>();
  try {
    const raw = fs.readFileSync('/proc/net/dev', 'utf-8');
    for (const line of raw.split('\n').slice(2)) {
      const colonIdx = line.indexOf(':');
      if (colonIdx === -1) continue;
      const iface = line.slice(0, colonIdx).trim();
      const nums = line
        .slice(colonIdx + 1)
        .trim()
        .split(/\s+/)
        .map((n) => Number(n) || 0);
      if (nums.length >= 9) {
        procCounters.set(iface, {
          rxBytes: nums[0],
          txBytes: nums[8],
        });
      }
    }
  } catch {
    // Proc net unavailable
  }

  const nowMs = Date.now();
  const elapsedSec =
    prevNetSample && nowMs > prevNetSample.timestampMs
      ? (nowMs - prevNetSample.timestampMs) / 1000
      : 0;

  const osIfaces = os.networkInterfaces();
  const allNames = new Set<string>([
    ...Object.keys(osIfaces),
    ...Array.from(procCounters.keys()),
  ]);

  let primaryIp: string | null = null;
  const interfaces: HostNetworkInterface[] = [];

  for (const name of allNames) {
    const entries = osIfaces[name] ?? [];
    const ipv4Entry = entries.find((item) => item.family === 'IPv4');
    const macEntry = entries.find((item) => item.mac && item.mac !== '00:00:00:00:00:00');
    const isLoopback = name === 'lo' || Boolean(ipv4Entry?.internal);
    const isBridge =
      fs.existsSync(`/sys/class/net/${name}/bridge`) ||
      /^(br|lxcbr|virbr)\d*/.test(name);

    let isUp = Boolean(ipv4Entry);
    try {
      const operstate = fs.readFileSync(`/sys/class/net/${name}/operstate`, 'utf-8').trim();
      if (operstate === 'up' || operstate === 'unknown') {
        isUp = true;
      } else if (operstate === 'down') {
        isUp = false;
      }
    } catch {
      // Keep inferred state
    }

    if (!isLoopback && ipv4Entry?.address && !primaryIp) {
      primaryIp = ipv4Entry.address;
    }

    const counters = procCounters.get(name) ?? { rxBytes: 0, txBytes: 0 };
    const prevCounter = prevNetSample?.counters.get(name);

    const rxBytesPerSec =
      elapsedSec > 0 && prevCounter && counters.rxBytes >= prevCounter.rxBytes
        ? Math.round((counters.rxBytes - prevCounter.rxBytes) / elapsedSec)
        : 0;
    const txBytesPerSec =
      elapsedSec > 0 && prevCounter && counters.txBytes >= prevCounter.txBytes
        ? Math.round((counters.txBytes - prevCounter.txBytes) / elapsedSec)
        : 0;

    interfaces.push({
      name,
      ipv4: ipv4Entry ? `${ipv4Entry.address}` : null,
      mac: macEntry?.mac ?? null,
      isBridge,
      isUp,
      rxBytes: counters.rxBytes,
      txBytes: counters.txBytes,
      rxBytesPerSec,
      txBytesPerSec,
    });
  }

  prevNetSample = { timestampMs: nowMs, counters: procCounters };

  interfaces.sort((a, b) => {
    if (a.name === 'lo') return 1;
    if (b.name === 'lo') return -1;
    if (a.isBridge !== b.isBridge) return a.isBridge ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  return { interfaces, primaryIp: detectPrimaryLanIpv4() ?? primaryIp };
}

async function checkSystemdUnit(
  unit: string,
  description: string,
  hasSystemd: boolean
): Promise<HostServiceStatus> {
  if (!hasSystemd) {
    if (unit === 'gerenciador-lxc.service') {
      return { name: unit, description, status: 'active' };
    }
    return { name: unit, description, status: 'not-systemd' };
  }

  try {
    const { stdout } = await execFileAsync('systemctl', ['is-active', unit], {
      timeout: 2000,
    });
    const state = stdout.trim();
    if (state === 'active') return { name: unit, description, status: 'active' };
    if (state === 'failed') return { name: unit, description, status: 'failed' };
    return { name: unit, description, status: 'inactive' };
  } catch (error) {
    const out =
      error && typeof error === 'object' && 'stdout' in error
        ? String((error as { stdout?: unknown }).stdout ?? '').trim()
        : '';
    if (out === 'failed') return { name: unit, description, status: 'failed' };
    if (unit === 'gerenciador-lxc.service') {
      return { name: unit, description, status: 'active' };
    }
    return { name: unit, description, status: 'inactive' };
  }
}

async function readServicesStatus(): Promise<HostServiceStatus[]> {
  const hasSystemd = fs.existsSync('/run/systemd/system');
  const units: Array<[string, string]> = [
    ['gerenciador-lxc.service', 'Painel Web Gerenciador de LXC'],
    ['avahi-daemon.service', 'Descoberta mDNS (.local)'],
    ['lxc.service', 'Daemon e inicialização de contêineres LXC'],
    ['lxc-net.service', 'Bridge e DHCP interno (lxcbr0)'],
    ['ssh.service', 'Servidor OpenSSH do host'],
  ];

  return Promise.all(
    units.map(([unit, desc]) => checkSystemdUnit(unit, desc, hasSystemd))
  );
}

async function readDiskPartitionsCached(): Promise<HostDiskInfo[]> {
  const now = Date.now();
  if (cachedDisks && cachedDisks.expiresAt > now) {
    return cachedDisks.value;
  }
  const value = await readDiskPartitions();
  cachedDisks = { expiresAt: Date.now() + SUBPROCESS_CACHE_TTL_MS, value };
  return value;
}

async function readServicesStatusCached(): Promise<HostServiceStatus[]> {
  const now = Date.now();
  if (cachedServices && cachedServices.expiresAt > now) {
    return cachedServices.value;
  }
  const value = await readServicesStatus();
  cachedServices = { expiresAt: Date.now() + SUBPROCESS_CACHE_TTL_MS, value };
  return value;
}

export const hostService = {
  async getHostMetrics(panelPort: number): Promise<HostMetricsResponse> {
    const now = Date.now();
    if (cachedMetrics && cachedMetrics.panelPort === panelPort && cachedMetrics.expiresAt > now) {
      return cachedMetrics.value;
    }
    if (inFlightMetrics) {
      return inFlightMetrics;
    }

    inFlightMetrics = (async () => {
      const [cpuUsagePercent, disks, services] = await Promise.all([
        sampleCpuUsagePercent(),
        readDiskPartitionsCached(),
        readServicesStatusCached(),
      ]);

      const driverInfo = lxcService.getDriverInfo();
      const { memory, swap } = readMemoryMetrics();
      const { interfaces, primaryIp } = readNetworkInterfaces();
      const cpus = os.cpus();
      const [load1m, load5m, load15m] = os.loadavg();

      const result: HostMetricsResponse = {
        collectedAt: new Date().toISOString(),
        hostname: os.hostname(),
        osName: readOsPrettyName(),
        kernel: os.release(),
        arch: os.arch(),
        uptimeSeconds: Math.floor(os.uptime()),
        primaryIp,
        panelPort,
        driver: driverInfo.driver,
        driverLabel: driverInfo.driverLabel,
        mdns: mdnsService.getStatus(),
        cpu: {
          model: cpus[0]?.model?.trim() || 'CPU Linux',
          cores: Math.max(1, cpus.length),
          usagePercent: cpuUsagePercent,
          load1m: Number(load1m.toFixed(2)),
          load5m: Number(load5m.toFixed(2)),
          load15m: Number(load15m.toFixed(2)),
        },
        memory,
        swap,
        disks,
        network: interfaces,
        services,
      };
      cachedMetrics = {
        panelPort,
        expiresAt: Date.now() + METRICS_COALESCE_TTL_MS,
        value: result,
      };
      return result;
    })();

    try {
      return await inFlightMetrics;
    } finally {
      inFlightMetrics = null;
    }
  },
};
