import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import dgram from 'node:dgram';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  ContainerFirewallPolicy,
  CreateFirewallRulePayload,
  FirewallAction,
  FirewallContainerDiagnostic,
  FirewallDefaultPolicy,
  FirewallDiagnosticsResponse,
  FirewallDirection,
  FirewallEffectiveStatus,
  FirewallProbePayload,
  FirewallProbeResult,
  FirewallProtocol,
  FirewallRule,
  FirewallStateResponse,
  LxcContainer,
  UpdateFirewallRulePayload,
} from '../types/lxc.ts';
import { lxcService } from './lxcService.ts';

const execFileAsync = promisify(execFile);

interface StoredFirewallFile {
  schemaVersion: 1;
  policies: ContainerFirewallPolicy[];
  rules: FirewallRule[];
}

interface ContainerRuntimeMeta {
  name: string;
  state: string;
  ipv4: string | null;
  pid: number | null;
  netType: string;
  bridge: string | null;
  vethInterface: string | null;
}

interface CounterTotals {
  packets: number;
  bytes: number;
}

const CONTAINER_NAME_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/;
const IFACE_NAME_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,14}$/;
const IPV4_OR_CIDR_REGEX =
  /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\/(?:[0-9]|[12]\d|3[0-2]))?$/;
const ALLOWED_DIRECTIONS = new Set<FirewallDirection>(['IN', 'OUT', 'FORWARD']);
const ALLOWED_PROTOCOLS = new Set<FirewallProtocol>(['tcp', 'udp', 'icmp', 'all']);
const ALLOWED_ACTIONS = new Set<FirewallAction>(['ACCEPT', 'DROP', 'REJECT']);
const ALLOWED_DEFAULT_POLICIES = new Set<FirewallDefaultPolicy>(['ACCEPT', 'DROP']);

const FILTER_CHAIN = 'LXC_PANEL_FWD';
const HOST_IN_CHAIN = 'LXC_PANEL_IN';
const HOST_OUT_CHAIN = 'LXC_PANEL_OUT';
const NAT_CHAIN = 'LXC_PANEL_NAT';
const NETNS_IN_CHAIN = 'LXC_PANEL_IN';
const NETNS_OUT_CHAIN = 'LXC_PANEL_OUT';

const RECONCILE_INTERVAL_MS = 20_000;

let lastSyncAt: string | null = null;
let lastSyncError: string | null = null;
let lastAppliedToKernel = false;
let cachedIptablesAvailable: boolean | null = null;
let cachedIp6tablesAvailable: boolean | null = null;
let cachedNsenterAvailable: boolean | null = null;

let syncChainPromise: Promise<void> = Promise.resolve();
let reconcilerTimer: ReturnType<typeof setInterval> | null = null;
const postStartTimers = new Map<string, ReturnType<typeof setTimeout>>();
const lastAppliedRuntimeFingerprint = new Map<string, string>();

export class FirewallValidationError extends Error {
  statusCode: number;

  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = 'FirewallValidationError';
    this.statusCode = statusCode;
  }
}

function getSystemExecEnv(): NodeJS.ProcessEnv {
  const basePath = process.env.PATH ?? '';
  const extraPaths = [
    '/usr/local/sbin',
    '/usr/sbin',
    '/sbin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
  ];
  const merged = Array.from(
    new Set([...extraPaths, ...basePath.split(':').filter(Boolean)])
  ).join(':');
  return {
    ...process.env,
    PATH: merged,
    LC_ALL: 'C',
    LANG: 'C',
  };
}

function resolveBin(name: string, candidates: string[]): string {
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return name;
}

const IPTABLES_BIN = () => resolveBin('iptables', ['/usr/sbin/iptables', '/sbin/iptables', '/usr/bin/iptables']);
const IP6TABLES_BIN = () =>
  resolveBin('ip6tables', ['/usr/sbin/ip6tables', '/sbin/ip6tables', '/usr/bin/ip6tables']);
const NSENTER_BIN = () => resolveBin('nsenter', ['/usr/bin/nsenter', '/bin/nsenter', '/usr/sbin/nsenter']);
const MODPROBE_BIN = () => resolveBin('modprobe', ['/usr/sbin/modprobe', '/sbin/modprobe']);
const SYSCTL_BIN = () => resolveBin('sysctl', ['/usr/sbin/sysctl', '/sbin/sysctl']);
const LXC_INFO_BIN = () => resolveBin('lxc-info', ['/usr/bin/lxc-info', '/usr/local/bin/lxc-info']);

function resolveFirewallFilePath(): string {
  const custom = process.env.LXC_FIREWALL_FILE?.trim();
  if (custom) {
    return path.resolve(custom);
  }
  if (fs.existsSync('/etc/gerenciador-lxc')) {
    return '/etc/gerenciador-lxc/firewall.json';
  }
  return path.resolve(process.cwd(), '.lxc-firewall.json');
}

function resolveLxcBaseDir(): string {
  const envDir = process.env.LXC_PATH?.trim();
  if (envDir) return path.resolve(envDir);
  return '/var/lib/lxc';
}

function readFirewallStore(): StoredFirewallFile {
  const filePath = resolveFirewallFilePath();
  if (!fs.existsSync(filePath)) {
    return { schemaVersion: 1, policies: [], rules: [] };
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    const parsed = JSON.parse(raw) as Partial<StoredFirewallFile>;
    const policies = Array.isArray(parsed.policies) ? parsed.policies : [];
    const rules = Array.isArray(parsed.rules) ? parsed.rules : [];
    return {
      schemaVersion: 1,
      policies: policies.filter(
        (p): p is ContainerFirewallPolicy =>
          Boolean(p) &&
          typeof p.containerName === 'string' &&
          CONTAINER_NAME_REGEX.test(p.containerName)
      ),
      rules: rules.filter(
        (r): r is FirewallRule =>
          Boolean(r) &&
          typeof r.id === 'string' &&
          typeof r.containerName === 'string' &&
          CONTAINER_NAME_REGEX.test(r.containerName)
      ),
    };
  } catch {
    return { schemaVersion: 1, policies: [], rules: [] };
  }
}

function writeFirewallStoreAtomic(store: StoredFirewallFile): void {
  const filePath = resolveFirewallFilePath();
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const content = JSON.stringify(store, null, 2) + '\n';
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, content, { encoding: 'utf-8', mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

function validateContainerName(raw: unknown): string {
  const name = typeof raw === 'string' ? raw.trim() : '';
  if (!CONTAINER_NAME_REGEX.test(name)) {
    throw new FirewallValidationError('Nome de contêiner inválido.', 400);
  }
  return name;
}

function validatePortSpec(raw: unknown, allowRange: boolean, required: boolean): string {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) {
    if (required) {
      throw new FirewallValidationError('Informe a porta para este tipo de regra.', 400);
    }
    return '';
  }

  if (allowRange && value.includes(':')) {
    const parts = value.split(':');
    if (parts.length !== 2) {
      throw new FirewallValidationError(
        'Intervalo de portas inválido. Use o formato inicio:fim (ex: 8000:8080).',
        400
      );
    }
    const start = Number(parts[0]);
    const end = Number(parts[1]);
    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < 1 ||
      end > 65535 ||
      start >= end
    ) {
      throw new FirewallValidationError(
        'Intervalo de portas inválido (1 a 65535, início menor que fim).',
        400
      );
    }
    return `${start}:${end}`;
  }

  const single = Number(value);
  if (!Number.isInteger(single) || single < 1 || single > 65535) {
    throw new FirewallValidationError('Porta inválida. Informe um número entre 1 e 65535.', 400);
  }
  return String(single);
}

function validateRemoteCidr(raw: unknown): string {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value || value === '*' || value.toLowerCase() === 'any') {
    return '0.0.0.0/0';
  }
  if (!IPV4_OR_CIDR_REGEX.test(value)) {
    throw new FirewallValidationError(
      'Endereço IP/CIDR inválido. Use um IPv4 ou faixa CIDR (ex: 192.168.1.0/24 ou 0.0.0.0/0).',
      400
    );
  }
  return value;
}

function sanitizeComment(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\r\n\t"'`$\\]/g, ' ').trim().slice(0, 80);
}

function stripCidr(ipv4: string | null): string | null {
  if (!ipv4) return null;
  const ip = ipv4.split('/')[0]?.trim() || '';
  return /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/.test(
    ip
  )
    ? ip
    : null;
}

function readSysctlFile(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, 'utf-8').trim();
  } catch {
    return null;
  }
}

async function runExec(bin: string, args: string[], timeout = 8000): Promise<string> {
  const { stdout } = await execFileAsync(bin, args, {
    timeout,
    env: getSystemExecEnv(),
    maxBuffer: 2 * 1024 * 1024,
  });
  return stdout;
}

async function runHostIptables(args: string[]): Promise<string> {
  return runExec(IPTABLES_BIN(), ['-w', '5', ...args]);
}

async function runHostIp6tables(args: string[]): Promise<string> {
  return runExec(IP6TABLES_BIN(), ['-w', '5', ...args]);
}

async function runNetnsIptables(pid: number, ipv6: boolean, args: string[]): Promise<string> {
  const bin = ipv6 ? IP6TABLES_BIN() : IPTABLES_BIN();
  return runExec(NSENTER_BIN(), ['-t', String(pid), '-n', '--', bin, '-w', '5', ...args]);
}

async function checkIptablesAvailable(): Promise<boolean> {
  if (cachedIptablesAvailable !== null) return cachedIptablesAvailable;
  try {
    await runHostIptables(['-L', 'FORWARD', '-n']);
    cachedIptablesAvailable = true;
  } catch {
    cachedIptablesAvailable = false;
  }
  return cachedIptablesAvailable;
}

async function checkIp6tablesAvailable(): Promise<boolean> {
  if (cachedIp6tablesAvailable !== null) return cachedIp6tablesAvailable;
  try {
    await runHostIp6tables(['-L', 'FORWARD', '-n']);
    cachedIp6tablesAvailable = true;
  } catch {
    cachedIp6tablesAvailable = false;
  }
  return cachedIp6tablesAvailable;
}

async function checkNsenterAvailable(): Promise<boolean> {
  if (cachedNsenterAvailable !== null) return cachedNsenterAvailable;
  try {
    await runExec(NSENTER_BIN(), ['--version'], 3000);
    cachedNsenterAvailable = true;
  } catch {
    cachedNsenterAvailable = false;
  }
  return cachedNsenterAvailable;
}

function readContainerNetConfigFromDisk(containerName: string): {
  netType: string;
  bridge: string | null;
} {
  const configPath = path.join(resolveLxcBaseDir(), containerName, 'config');
  try {
    const content = fs.readFileSync(configPath, 'utf-8');
    let netType = 'veth';
    let bridge: string | null = null;
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq === -1) continue;
      const key = line.slice(0, eq).trim();
      const val = line.slice(eq + 1).trim();
      if (key === 'lxc.net.0.type' && val) {
        netType = val.toLowerCase();
      } else if (key === 'lxc.net.0.link' && val && IFACE_NAME_REGEX.test(val)) {
        bridge = val;
      }
    }
    return { netType, bridge };
  } catch {
    return { netType: 'veth', bridge: null };
  }
}

async function inspectContainerRuntimes(
  containers: LxcContainer[],
  driver: string
): Promise<Map<string, ContainerRuntimeMeta>> {
  const map = new Map<string, ContainerRuntimeMeta>();
  const isLive = driver !== 'sandbox-store';

  await Promise.all(
    containers.map(async (c) => {
      const diskNet = isLive
        ? readContainerNetConfigFromDisk(c.name)
        : { netType: 'veth', bridge: c.bridge || 'br0' };

      const meta: ContainerRuntimeMeta = {
        name: c.name,
        state: c.state,
        ipv4: stripCidr(c.ipv4),
        pid: null,
        netType: diskNet.netType,
        bridge: diskNet.bridge || (c.bridge && IFACE_NAME_REGEX.test(c.bridge) ? c.bridge : null),
        vethInterface: null,
      };

      if (isLive && c.state === 'RUNNING') {
        try {
          const out = await runExec(LXC_INFO_BIN(), ['-n', c.name], 4000);
          for (const line of out.split(/\r?\n/)) {
            const pidMatch = line.match(/^PID:\s*(\d+)/);
            if (pidMatch) {
              const pidNum = Number(pidMatch[1]);
              if (Number.isInteger(pidNum) && pidNum > 1) {
                meta.pid = pidNum;
              }
            }
            const linkMatch = line.match(/^Link:\s*([a-zA-Z0-9._-]+)/);
            if (linkMatch && IFACE_NAME_REGEX.test(linkMatch[1])) {
              meta.vethInterface = linkMatch[1];
            }
            if (!meta.ipv4) {
              const ipMatch = line.match(/^IP:\s*(\d+\.\d+\.\d+\.\d+)/);
              if (ipMatch) {
                meta.ipv4 = stripCidr(ipMatch[1]);
              }
            }
          }
        } catch {
          // Container may have stopped between list and info
        }
      }

      map.set(c.name, meta);
    })
  );

  return map;
}

function hasAnyContainerProtection(store: StoredFirewallFile): boolean {
  if (store.rules.some((r) => r.enabled)) return true;
  return store.policies.some(
    (p) => p.inboundPolicy === 'DROP' || p.outboundPolicy === 'DROP'
  );
}

function containerHasProtection(store: StoredFirewallFile, containerName: string): boolean {
  if (store.rules.some((r) => r.enabled && r.containerName === containerName)) return true;
  const pol = store.policies.find((p) => p.containerName === containerName);
  return Boolean(pol && (pol.inboundPolicy === 'DROP' || pol.outboundPolicy === 'DROP'));
}

async function ensureBridgeNetfilterSupport(shouldEnable: boolean): Promise<void> {
  if (!shouldEnable) return;

  const brIp4Path = '/proc/sys/net/bridge/bridge-nf-call-iptables';
  const brIp6Path = '/proc/sys/net/bridge/bridge-nf-call-ip6tables';

  if (!fs.existsSync(brIp4Path)) {
    try {
      await runExec(MODPROBE_BIN(), ['br_netfilter'], 5000);
    } catch {
      // Module may be unavailable in restricted/containerized kernels
    }
  }

  if (fs.existsSync(brIp4Path) && readSysctlFile(brIp4Path) !== '1') {
    try {
      await runExec(SYSCTL_BIN(), ['-w', 'net.bridge.bridge-nf-call-iptables=1'], 5000);
    } catch {
      // Ignore if kernel rejects sysctl
    }
  }

  if (fs.existsSync(brIp6Path) && readSysctlFile(brIp6Path) !== '1') {
    try {
      await runExec(SYSCTL_BIN(), ['-w', 'net.bridge.bridge-nf-call-ip6tables=1'], 5000);
    } catch {
      // Ignore if IPv6 bridge netfilter is unavailable
    }
  }

  // Persist across reboots on Debian 13 hosts
  try {
    if (fs.existsSync('/etc/modules-load.d')) {
      const modFile = '/etc/modules-load.d/gerenciador-lxc-firewall.conf';
      const desiredMod = '# Modulo br_netfilter para firewall de conteineres em bridge L2\nbr_netfilter\n';
      if (!fs.existsSync(modFile) || fs.readFileSync(modFile, 'utf-8') !== desiredMod) {
        fs.writeFileSync(modFile, desiredMod, { encoding: 'utf-8', mode: 0o644 });
      }
    }
  } catch {
    // Non-fatal
  }

  try {
    if (fs.existsSync('/etc/sysctl.d')) {
      const sysctlFile = '/etc/sysctl.d/99-gerenciador-lxc-firewall.conf';
      const desiredSysctl =
        '# Filtragem de pacotes em bridge Linux para o firewall de conteineres LXC\n' +
        'net.bridge.bridge-nf-call-iptables = 1\n' +
        'net.bridge.bridge-nf-call-ip6tables = 1\n';
      if (!fs.existsSync(sysctlFile) || fs.readFileSync(sysctlFile, 'utf-8') !== desiredSysctl) {
        fs.writeFileSync(sysctlFile, desiredSysctl, { encoding: 'utf-8', mode: 0o644 });
      }
    }
  } catch {
    // Non-fatal
  }
}

async function ensureJumpAtTop(
  execIpt: (args: string[]) => Promise<string>,
  parentChain: string,
  childChain: string,
  table?: string
): Promise<void> {
  const tablePrefix = table ? ['-t', table] : [];

  try {
    await execIpt([...tablePrefix, '-N', childChain]);
  } catch {
    // Chain already exists
  }

  let isAtPositionOneOnly = false;
  try {
    const out = await execIpt([...tablePrefix, '-L', parentChain, '-n', '--line-numbers']);
    const jumpLines: number[] = [];
    for (const line of out.split(/\r?\n/)) {
      const m = line.match(/^(\d+)\s+(\S+)\s+/);
      if (m && m[2] === childChain) {
        jumpLines.push(Number(m[1]));
      }
    }
    if (jumpLines.length === 1 && jumpLines[0] === 1) {
      isAtPositionOneOnly = true;
    } else if (jumpLines.length > 0) {
      // Remove existing jumps (highest line number first) so we can re-insert cleanly at position 1
      for (const lineNum of jumpLines.sort((a, b) => b - a)) {
        try {
          await execIpt([...tablePrefix, '-D', parentChain, String(lineNum)]);
        } catch {
          // Ignore race
        }
      }
    }
  } catch {
    // Fallback to -C / -I
  }

  if (!isAtPositionOneOnly) {
    await execIpt([...tablePrefix, '-I', parentChain, '1', '-j', childChain]);
  }
}

async function removeJumpAndFlushChain(
  execIpt: (args: string[]) => Promise<string>,
  parentChain: string,
  childChain: string
): Promise<void> {
  try {
    const out = await execIpt(['-L', parentChain, '-n', '--line-numbers']);
    const jumpLines: number[] = [];
    for (const line of out.split(/\r?\n/)) {
      const m = line.match(/^(\d+)\s+(\S+)\s+/);
      if (m && m[2] === childChain) {
        jumpLines.push(Number(m[1]));
      }
    }
    for (const lineNum of jumpLines.sort((a, b) => b - a)) {
      try {
        await execIpt(['-D', parentChain, String(lineNum)]);
      } catch {
        // Ignore
      }
    }
  } catch {
    // Ignore
  }

  try {
    await execIpt(['-F', childChain]);
  } catch {
    // Chain may not exist
  }
}

function appendProtocolAndPortArgs(
  args: string[],
  protocol: FirewallProtocol,
  port: string
): void {
  if (protocol !== 'all') {
    args.push('-p', protocol);
    if ((protocol === 'tcp' || protocol === 'udp') && port) {
      args.push('--dport', port);
    }
  }
}

interface FullFirewallPlan {
  hostFwdV4: string[][];
  hostInV4: string[][];
  hostOutV4: string[][];
  hostNatV4: string[][];
  hostFwdV6: string[][];
  netnsByContainer: Map<
    string,
    {
      pid: number;
      active: boolean;
      inV4: string[][];
      outV4: string[][];
      inV6: string[][];
      outV6: string[][];
    }
  >;
  lxcBridges: string[];
  hasBridgeProtected: boolean;
  preview: string[];
}

function buildFirewallPlan(
  store: StoredFirewallFile,
  runtimeMap: Map<string, ContainerRuntimeMeta>
): FullFirewallPlan {
  const hostFwdV4: string[][] = [];
  const hostInV4: string[][] = [];
  const hostOutV4: string[][] = [];
  const hostNatV4: string[][] = [];
  const hostFwdV6: string[][] = [];
  const netnsByContainer = new Map<
    string,
    {
      pid: number;
      active: boolean;
      inV4: string[][];
      outV4: string[][];
      inV6: string[][];
      outV6: string[][];
    }
  >();
  const preview: string[] = [];

  const lxcBridgeSet = new Set<string>();
  let hasBridgeProtected = false;
  for (const meta of runtimeMap.values()) {
    if (meta.netType === 'veth' && meta.bridge) {
      lxcBridgeSet.add(meta.bridge);
      if (containerHasProtection(store, meta.name)) {
        hasBridgeProtected = true;
      }
    }
  }
  const lxcBridges = Array.from(lxcBridgeSet).sort();

  // Always allow ESTABLISHED,RELATED return traffic at the top of host chains
  const fwdConntrack = [
    '-A',
    FILTER_CHAIN,
    '-m',
    'conntrack',
    '--ctstate',
    'ESTABLISHED,RELATED',
    '-j',
    'ACCEPT',
  ];
  hostFwdV4.push(fwdConntrack);
  preview.push(`iptables ${fwdConntrack.join(' ')}`);

  // Allow DHCP client replies so containers with inbound DROP keep their DHCP lease
  const fwdDhcpReply = [
    '-A',
    FILTER_CHAIN,
    '-p',
    'udp',
    '--sport',
    '67',
    '--dport',
    '68',
    '-j',
    'ACCEPT',
  ];
  hostFwdV4.push(fwdDhcpReply);

  const hostOutConntrack = [
    '-A',
    HOST_OUT_CHAIN,
    '-m',
    'conntrack',
    '--ctstate',
    'ESTABLISHED,RELATED',
    '-j',
    'ACCEPT',
  ];
  hostOutV4.push(hostOutConntrack);

  const hostInConntrack = [
    '-A',
    HOST_IN_CHAIN,
    '-m',
    'conntrack',
    '--ctstate',
    'ESTABLISHED,RELATED',
    '-j',
    'ACCEPT',
  ];
  hostInV4.push(hostInConntrack);

  // Host IPv6 FORWARD chain (mirrors veth rules & blocks unsolicited IPv6 multicast like mDNS ff02::fb)
  hostFwdV6.push([
    '-A',
    FILTER_CHAIN,
    '-m',
    'conntrack',
    '--ctstate',
    'ESTABLISHED,RELATED',
    '-j',
    'ACCEPT',
  ]);
  for (const ndpType of ['133', '134', '135', '136']) {
    hostFwdV6.push([
      '-A',
      FILTER_CHAIN,
      '-p',
      'ipv6-icmp',
      '--icmpv6-type',
      ndpType,
      '-j',
      'ACCEPT',
    ]);
  }
  hostFwdV6.push([
    '-A',
    FILTER_CHAIN,
    '-p',
    'udp',
    '--sport',
    '547',
    '--dport',
    '546',
    '-j',
    'ACCEPT',
  ]);

  // 1. Explicit enabled rules on host chains
  for (const rule of store.rules) {
    if (!rule.enabled) continue;
    const meta = runtimeMap.get(rule.containerName);
    if (!meta) continue;
    const containerIp = meta.ipv4;
    const veth = meta.vethInterface;

    if (rule.direction === 'FORWARD') {
      if (rule.protocol !== 'tcp' && rule.protocol !== 'udp') continue;
      if (!rule.hostPort || !rule.port || !containerIp) continue;

      const dnatArgs = [
        '-t',
        'nat',
        '-A',
        NAT_CHAIN,
        '-p',
        rule.protocol,
        '--dport',
        rule.hostPort,
      ];
      if (rule.remoteCidr && rule.remoteCidr !== '0.0.0.0/0') {
        dnatArgs.push('-s', rule.remoteCidr);
      }
      dnatArgs.push('-j', 'DNAT', '--to-destination', `${containerIp}:${rule.port}`);
      hostNatV4.push(dnatArgs);
      preview.push(`iptables ${dnatArgs.join(' ')}`);

      // Allow forwarded packet through FORWARD (both bridged veth & routed IP)
      if (veth) {
        const fwdVethAllow = [
          '-A',
          FILTER_CHAIN,
          '-m',
          'physdev',
          '--physdev-is-bridged',
          '--physdev-out',
          veth,
          '-p',
          rule.protocol,
          '--dport',
          rule.port,
        ];
        if (rule.remoteCidr && rule.remoteCidr !== '0.0.0.0/0') {
          fwdVethAllow.push('-s', rule.remoteCidr);
        }
        fwdVethAllow.push('-j', 'ACCEPT');
        hostFwdV4.push(fwdVethAllow);
      }

      const fwdAllowArgs = [
        '-A',
        FILTER_CHAIN,
        '-d',
        containerIp,
        '-p',
        rule.protocol,
        '--dport',
        rule.port,
      ];
      if (rule.remoteCidr && rule.remoteCidr !== '0.0.0.0/0') {
        fwdAllowArgs.push('-s', rule.remoteCidr);
      }
      fwdAllowArgs.push('-j', 'ACCEPT');
      hostFwdV4.push(fwdAllowArgs);
      preview.push(`iptables ${fwdAllowArgs.join(' ')}`);

      // Also allow from host OUTPUT -> container
      const outAllowArgs = [
        '-A',
        HOST_OUT_CHAIN,
        '-d',
        containerIp,
        '-p',
        rule.protocol,
        '--dport',
        rule.port,
      ];
      if (rule.remoteCidr && rule.remoteCidr !== '0.0.0.0/0') {
        outAllowArgs.push('-s', rule.remoteCidr);
      }
      outAllowArgs.push('-j', 'ACCEPT');
      hostOutV4.push(outAllowArgs);
      continue;
    }

    if (rule.direction === 'IN') {
      // Bridged L2 match (covers unicast, broadcast like NetBIOS 137/138, and multicast like mDNS 5353)
      if (veth) {
        const vethArgs = [
          '-A',
          FILTER_CHAIN,
          '-m',
          'physdev',
          '--physdev-is-bridged',
          '--physdev-out',
          veth,
        ];
        if (rule.remoteCidr && rule.remoteCidr !== '0.0.0.0/0') {
          vethArgs.push('-s', rule.remoteCidr);
        }
        appendProtocolAndPortArgs(vethArgs, rule.protocol, rule.port);
        vethArgs.push('-j', rule.action);
        hostFwdV4.push(vethArgs);
        preview.push(`iptables ${vethArgs.join(' ')}`);

        // Mirror "any source" TCP/UDP/ALL rules to IPv6 bridged traffic
        if (
          (!rule.remoteCidr || rule.remoteCidr === '0.0.0.0/0') &&
          rule.protocol !== 'icmp'
        ) {
          const v6Args = [
            '-A',
            FILTER_CHAIN,
            '-m',
            'physdev',
            '--physdev-is-bridged',
            '--physdev-out',
            veth,
          ];
          appendProtocolAndPortArgs(v6Args, rule.protocol, rule.port);
          v6Args.push('-j', rule.action);
          hostFwdV6.push(v6Args);
        }
      }

      // Routed & Host->Container match by container IPv4
      if (containerIp) {
        const ipArgs = ['-A', FILTER_CHAIN, '-d', containerIp];
        if (rule.remoteCidr && rule.remoteCidr !== '0.0.0.0/0') {
          ipArgs.push('-s', rule.remoteCidr);
        }
        appendProtocolAndPortArgs(ipArgs, rule.protocol, rule.port);
        ipArgs.push('-j', rule.action);
        hostFwdV4.push(ipArgs);
        if (!veth) {
          preview.push(`iptables ${ipArgs.join(' ')}`);
        }

        // Mirror into host OUTPUT chain so Host -> Container obeys container IN rules
        const hostOutArgs = ['-A', HOST_OUT_CHAIN, '-d', containerIp];
        if (rule.remoteCidr && rule.remoteCidr !== '0.0.0.0/0') {
          hostOutArgs.push('-s', rule.remoteCidr);
        }
        appendProtocolAndPortArgs(hostOutArgs, rule.protocol, rule.port);
        hostOutArgs.push('-j', rule.action);
        hostOutV4.push(hostOutArgs);
      }
    } else {
      // OUT direction
      if (veth) {
        const vethArgs = [
          '-A',
          FILTER_CHAIN,
          '-m',
          'physdev',
          '--physdev-is-bridged',
          '--physdev-in',
          veth,
        ];
        if (rule.remoteCidr && rule.remoteCidr !== '0.0.0.0/0') {
          vethArgs.push('-d', rule.remoteCidr);
        }
        appendProtocolAndPortArgs(vethArgs, rule.protocol, rule.port);
        vethArgs.push('-j', rule.action);
        hostFwdV4.push(vethArgs);
        preview.push(`iptables ${vethArgs.join(' ')}`);

        if (
          (!rule.remoteCidr || rule.remoteCidr === '0.0.0.0/0') &&
          rule.protocol !== 'icmp'
        ) {
          const v6Args = [
            '-A',
            FILTER_CHAIN,
            '-m',
            'physdev',
            '--physdev-is-bridged',
            '--physdev-in',
            veth,
          ];
          appendProtocolAndPortArgs(v6Args, rule.protocol, rule.port);
          v6Args.push('-j', rule.action);
          hostFwdV6.push(v6Args);
        }
      }

      if (containerIp) {
        const ipArgs = ['-A', FILTER_CHAIN, '-s', containerIp];
        if (rule.remoteCidr && rule.remoteCidr !== '0.0.0.0/0') {
          ipArgs.push('-d', rule.remoteCidr);
        }
        appendProtocolAndPortArgs(ipArgs, rule.protocol, rule.port);
        ipArgs.push('-j', rule.action);
        hostFwdV4.push(ipArgs);
        if (!veth) {
          preview.push(`iptables ${ipArgs.join(' ')}`);
        }

        // Mirror into host INPUT chain so Container -> Host obeys container OUT rules
        const hostInArgs = ['-A', HOST_IN_CHAIN, '-s', containerIp];
        if (rule.remoteCidr && rule.remoteCidr !== '0.0.0.0/0') {
          hostInArgs.push('-d', rule.remoteCidr);
        }
        appendProtocolAndPortArgs(hostInArgs, rule.protocol, rule.port);
        hostInArgs.push('-j', rule.action);
        hostInV4.push(hostInArgs);
      }
    }
  }

  // 2. Per-container default DROP policies on host chains
  for (const policy of store.policies) {
    const meta = runtimeMap.get(policy.containerName);
    if (!meta) continue;
    const containerIp = meta.ipv4;
    const veth = meta.vethInterface;

    if (policy.inboundPolicy === 'DROP') {
      if (veth) {
        const vethDrop = [
          '-A',
          FILTER_CHAIN,
          '-m',
          'physdev',
          '--physdev-is-bridged',
          '--physdev-out',
          veth,
          '-j',
          'DROP',
        ];
        hostFwdV4.push(vethDrop);
        preview.push(`iptables ${vethDrop.join(' ')}`);

        const v6Drop = [
          '-A',
          FILTER_CHAIN,
          '-m',
          'physdev',
          '--physdev-is-bridged',
          '--physdev-out',
          veth,
          '-j',
          'DROP',
        ];
        hostFwdV6.push(v6Drop);
      }
      if (containerIp) {
        const inDrop = ['-A', FILTER_CHAIN, '-d', containerIp, '-j', 'DROP'];
        hostFwdV4.push(inDrop);
        preview.push(`iptables ${inDrop.join(' ')}`);

        // Host -> Container default DROP (allowing DHCP replies first)
        hostOutV4.push([
          '-A',
          HOST_OUT_CHAIN,
          '-d',
          containerIp,
          '-p',
          'udp',
          '--sport',
          '67',
          '--dport',
          '68',
          '-j',
          'ACCEPT',
        ]);
        const hostOutDrop = ['-A', HOST_OUT_CHAIN, '-d', containerIp, '-j', 'DROP'];
        hostOutV4.push(hostOutDrop);
        preview.push(`iptables ${hostOutDrop.join(' ')}`);
      }
    }

    if (policy.outboundPolicy === 'DROP') {
      if (veth) {
        hostFwdV4.push([
          '-A',
          FILTER_CHAIN,
          '-m',
          'physdev',
          '--physdev-is-bridged',
          '--physdev-in',
          veth,
          '-p',
          'udp',
          '--sport',
          '68',
          '--dport',
          '67',
          '-j',
          'ACCEPT',
        ]);
        const vethOutDrop = [
          '-A',
          FILTER_CHAIN,
          '-m',
          'physdev',
          '--physdev-is-bridged',
          '--physdev-in',
          veth,
          '-j',
          'DROP',
        ];
        hostFwdV4.push(vethOutDrop);
        preview.push(`iptables ${vethOutDrop.join(' ')}`);

        hostFwdV6.push([
          '-A',
          FILTER_CHAIN,
          '-m',
          'physdev',
          '--physdev-is-bridged',
          '--physdev-in',
          veth,
          '-j',
          'DROP',
        ]);
      }
      if (containerIp) {
        hostFwdV4.push([
          '-A',
          FILTER_CHAIN,
          '-s',
          containerIp,
          '-p',
          'udp',
          '--sport',
          '68',
          '--dport',
          '67',
          '-j',
          'ACCEPT',
        ]);
        const outDrop = ['-A', FILTER_CHAIN, '-s', containerIp, '-j', 'DROP'];
        hostFwdV4.push(outDrop);
        preview.push(`iptables ${outDrop.join(' ')}`);

        hostInV4.push([
          '-A',
          HOST_IN_CHAIN,
          '-s',
          containerIp,
          '-p',
          'udp',
          '--sport',
          '68',
          '--dport',
          '67',
          '-j',
          'ACCEPT',
        ]);
        const hostInDrop = ['-A', HOST_IN_CHAIN, '-s', containerIp, '-j', 'DROP'];
        hostInV4.push(hostInDrop);
        preview.push(`iptables ${hostInDrop.join(' ')}`);
      }
    }
  }

  // 3. Safe LXC bridge fallthrough so enabling br_netfilter never drops ACCEPT-policy containers
  // when Docker or UFW sets FORWARD default policy to DROP
  if (hasBridgeProtected) {
    for (const br of lxcBridges) {
      const safeBridgeAccept = [
        '-A',
        FILTER_CHAIN,
        '-i',
        br,
        '-o',
        br,
        '-m',
        'physdev',
        '--physdev-is-bridged',
        '-j',
        'ACCEPT',
      ];
      hostFwdV4.push(safeBridgeAccept);
      hostFwdV6.push(safeBridgeAccept);
      preview.push(`iptables ${safeBridgeAccept.join(' ')}`);
    }
  }

  // 4. Per-container network namespace plan (works for veth, br0, macvlan, multicast/mDNS, IPv4 & IPv6!)
  for (const meta of runtimeMap.values()) {
    if (!meta.pid || meta.state !== 'RUNNING') continue;

    const ctRules = store.rules.filter((r) => r.enabled && r.containerName === meta.name);
    const ctPolicy = store.policies.find((p) => p.containerName === meta.name);
    const inPol: FirewallDefaultPolicy = ctPolicy?.inboundPolicy ?? 'ACCEPT';
    const outPol: FirewallDefaultPolicy = ctPolicy?.outboundPolicy ?? 'ACCEPT';
    const active = ctRules.length > 0 || inPol === 'DROP' || outPol === 'DROP';

    const inV4: string[][] = [];
    const outV4: string[][] = [];
    const inV6: string[][] = [];
    const outV6: string[][] = [];

    if (active) {
      // NetNS INPUT (IPv4)
      inV4.push(['-A', NETNS_IN_CHAIN, '-i', 'lo', '-j', 'ACCEPT']);
      inV4.push([
        '-A',
        NETNS_IN_CHAIN,
        '-m',
        'conntrack',
        '--ctstate',
        'ESTABLISHED,RELATED',
        '-j',
        'ACCEPT',
      ]);
      inV4.push([
        '-A',
        NETNS_IN_CHAIN,
        '-p',
        'udp',
        '--sport',
        '67',
        '--dport',
        '68',
        '-j',
        'ACCEPT',
      ]);

      // NetNS OUTPUT (IPv4)
      outV4.push(['-A', NETNS_OUT_CHAIN, '-o', 'lo', '-j', 'ACCEPT']);
      outV4.push([
        '-A',
        NETNS_OUT_CHAIN,
        '-m',
        'conntrack',
        '--ctstate',
        'ESTABLISHED,RELATED',
        '-j',
        'ACCEPT',
      ]);

      // NetNS INPUT (IPv6)
      inV6.push(['-A', NETNS_IN_CHAIN, '-i', 'lo', '-j', 'ACCEPT']);
      inV6.push([
        '-A',
        NETNS_IN_CHAIN,
        '-m',
        'conntrack',
        '--ctstate',
        'ESTABLISHED,RELATED',
        '-j',
        'ACCEPT',
      ]);
      for (const ndpType of ['133', '134', '135', '136']) {
        inV6.push([
          '-A',
          NETNS_IN_CHAIN,
          '-p',
          'ipv6-icmp',
          '--icmpv6-type',
          ndpType,
          '-j',
          'ACCEPT',
        ]);
      }
      inV6.push([
        '-A',
        NETNS_IN_CHAIN,
        '-p',
        'udp',
        '--sport',
        '547',
        '--dport',
        '546',
        '-j',
        'ACCEPT',
      ]);

      // NetNS OUTPUT (IPv6)
      outV6.push(['-A', NETNS_OUT_CHAIN, '-o', 'lo', '-j', 'ACCEPT']);
      outV6.push([
        '-A',
        NETNS_OUT_CHAIN,
        '-m',
        'conntrack',
        '--ctstate',
        'ESTABLISHED,RELATED',
        '-j',
        'ACCEPT',
      ]);
      for (const ndpType of ['133', '134', '135', '136']) {
        outV6.push([
          '-A',
          NETNS_OUT_CHAIN,
          '-p',
          'ipv6-icmp',
          '--icmpv6-type',
          ndpType,
          '-j',
          'ACCEPT',
        ]);
      }

      for (const rule of ctRules) {
        if (rule.direction === 'IN' || rule.direction === 'FORWARD') {
          const effectiveProto = rule.protocol;
          const effectivePort = rule.port;
          const effectiveAction = rule.direction === 'FORWARD' ? 'ACCEPT' : rule.action;

          const argsV4 = ['-A', NETNS_IN_CHAIN];
          if (rule.remoteCidr && rule.remoteCidr !== '0.0.0.0/0') {
            argsV4.push('-s', rule.remoteCidr);
          }
          appendProtocolAndPortArgs(argsV4, effectiveProto, effectivePort);
          argsV4.push('-j', effectiveAction);
          inV4.push(argsV4);

          if (
            (!rule.remoteCidr || rule.remoteCidr === '0.0.0.0/0') &&
            effectiveProto !== 'icmp'
          ) {
            const argsV6 = ['-A', NETNS_IN_CHAIN];
            appendProtocolAndPortArgs(argsV6, effectiveProto, effectivePort);
            argsV6.push('-j', effectiveAction);
            inV6.push(argsV6);
          }
        } else if (rule.direction === 'OUT') {
          const argsV4 = ['-A', NETNS_OUT_CHAIN];
          if (rule.remoteCidr && rule.remoteCidr !== '0.0.0.0/0') {
            argsV4.push('-d', rule.remoteCidr);
          }
          appendProtocolAndPortArgs(argsV4, rule.protocol, rule.port);
          argsV4.push('-j', rule.action);
          outV4.push(argsV4);

          if (
            (!rule.remoteCidr || rule.remoteCidr === '0.0.0.0/0') &&
            rule.protocol !== 'icmp'
          ) {
            const argsV6 = ['-A', NETNS_OUT_CHAIN];
            appendProtocolAndPortArgs(argsV6, rule.protocol, rule.port);
            argsV6.push('-j', rule.action);
            outV6.push(argsV6);
          }
        }
      }

      if (inPol === 'DROP') {
        inV4.push(['-A', NETNS_IN_CHAIN, '-j', 'DROP']);
        inV6.push(['-A', NETNS_IN_CHAIN, '-j', 'DROP']);
        preview.push(
          `# [netns ${meta.name} pid=${meta.pid}] INPUT (IPv4+IPv6): ${ctRules.filter((r) => r.direction !== 'OUT').length} regra(s) + DROP padrão`
        );
      }
      if (outPol === 'DROP') {
        outV4.push([
          '-A',
          NETNS_OUT_CHAIN,
          '-p',
          'udp',
          '--sport',
          '68',
          '--dport',
          '67',
          '-j',
          'ACCEPT',
        ]);
        outV4.push(['-A', NETNS_OUT_CHAIN, '-j', 'DROP']);
        outV6.push(['-A', NETNS_OUT_CHAIN, '-j', 'DROP']);
        preview.push(
          `# [netns ${meta.name} pid=${meta.pid}] OUTPUT (IPv4+IPv6): ${ctRules.filter((r) => r.direction === 'OUT').length} regra(s) + DROP padrão`
        );
      }
    }

    netnsByContainer.set(meta.name, {
      pid: meta.pid,
      active,
      inV4,
      outV4,
      inV6,
      outV6,
    });
  }

  return {
    hostFwdV4,
    hostInV4,
    hostOutV4,
    hostNatV4,
    hostFwdV6,
    netnsByContainer,
    lxcBridges,
    hasBridgeProtected,
    preview,
  };
}

function enqueueSync<T>(task: () => Promise<T>): Promise<T> {
  const result = syncChainPromise.then(task, task);
  syncChainPromise = result.then(
    () => undefined,
    () => undefined
  );
  return result;
}

async function applyFirewallPlanToKernel(
  store: StoredFirewallFile,
  containers: LxcContainer[],
  driver: string
): Promise<{ applied: boolean; preview: string[]; error: string | null }> {
  const runtimeMap = await inspectContainerRuntimes(containers, driver);
  const plan = buildFirewallPlan(store, runtimeMap);

  if (driver === 'sandbox-store') {
    lastSyncAt = new Date().toISOString();
    lastSyncError = null;
    lastAppliedToKernel = false;
    return { applied: false, preview: plan.preview, error: null };
  }

  const available = await checkIptablesAvailable();
  if (!available) {
    lastSyncAt = new Date().toISOString();
    lastSyncError =
      'iptables indisponível ou sem privilégio CAP_NET_ADMIN neste ambiente. As regras foram salvas em disco e serão aplicadas no Debian 13.';
    lastAppliedToKernel = false;
    return { applied: false, preview: plan.preview, error: lastSyncError };
  }

  const warnings: string[] = [];

  try {
    // 1. Ensure br_netfilter is loaded and enabled when any bridged LXC container has firewall rules/DROP
    await ensureBridgeNetfilterSupport(plan.hasBridgeProtected);

    // 2. Host IPv4 FILTER chains (FORWARD, INPUT, OUTPUT) — always keep hooked at position 1
    await ensureJumpAtTop(runHostIptables, 'FORWARD', FILTER_CHAIN);
    await runHostIptables(['-F', FILTER_CHAIN]);
    for (const args of plan.hostFwdV4) {
      await runHostIptables(args);
    }

    await ensureJumpAtTop(runHostIptables, 'OUTPUT', HOST_OUT_CHAIN);
    await runHostIptables(['-F', HOST_OUT_CHAIN]);
    for (const args of plan.hostOutV4) {
      await runHostIptables(args);
    }

    await ensureJumpAtTop(runHostIptables, 'INPUT', HOST_IN_CHAIN);
    await runHostIptables(['-F', HOST_IN_CHAIN]);
    for (const args of plan.hostInV4) {
      await runHostIptables(args);
    }

    // 3. Host IPv4 NAT chain (PREROUTING)
    await ensureJumpAtTop(runHostIptables, 'PREROUTING', NAT_CHAIN, 'nat');
    await runHostIptables(['-t', 'nat', '-F', NAT_CHAIN]);
    for (const args of plan.hostNatV4) {
      await runHostIptables(args);
    }

    // 4. Host IPv6 FORWARD chain (mirrors bridged veth rules and blocks unauthorized IPv6 multicast/mDNS)
    const ip6Available = await checkIp6tablesAvailable();
    if (ip6Available) {
      try {
        await ensureJumpAtTop(runHostIp6tables, 'FORWARD', FILTER_CHAIN);
        await runHostIp6tables(['-F', FILTER_CHAIN]);
        for (const args of plan.hostFwdV6) {
          await runHostIp6tables(args);
        }
      } catch (v6Err) {
        warnings.push(
          `ip6tables host: ${v6Err instanceof Error ? v6Err.message : String(v6Err)}`
        );
      }
    }

    // 5. Container Network Namespace enforcement via nsenter (guarantees enforcement on br0, macvlan, multicast & IPv6)
    const nsenterAvailable = await checkNsenterAvailable();
    if (nsenterAvailable) {
      for (const [ctName, nsPlan] of plan.netnsByContainer.entries()) {
        const execV4 = (args: string[]) => runNetnsIptables(nsPlan.pid, false, args);
        const execV6 = (args: string[]) => runNetnsIptables(nsPlan.pid, true, args);

        try {
          if (nsPlan.active) {
            await ensureJumpAtTop(execV4, 'INPUT', NETNS_IN_CHAIN);
            await execV4(['-F', NETNS_IN_CHAIN]);
            for (const args of nsPlan.inV4) {
              await execV4(args);
            }

            await ensureJumpAtTop(execV4, 'OUTPUT', NETNS_OUT_CHAIN);
            await execV4(['-F', NETNS_OUT_CHAIN]);
            for (const args of nsPlan.outV4) {
              await execV4(args);
            }
          } else {
            await removeJumpAndFlushChain(execV4, 'INPUT', NETNS_IN_CHAIN);
            await removeJumpAndFlushChain(execV4, 'OUTPUT', NETNS_OUT_CHAIN);
          }
        } catch (nsErr) {
          warnings.push(
            `netns IPv4 (${ctName}): ${nsErr instanceof Error ? nsErr.message : String(nsErr)}`
          );
        }

        if (ip6Available) {
          try {
            if (nsPlan.active) {
              await ensureJumpAtTop(execV6, 'INPUT', NETNS_IN_CHAIN);
              await execV6(['-F', NETNS_IN_CHAIN]);
              for (const args of nsPlan.inV6) {
                await execV6(args);
              }

              await ensureJumpAtTop(execV6, 'OUTPUT', NETNS_OUT_CHAIN);
              await execV6(['-F', NETNS_OUT_CHAIN]);
              for (const args of nsPlan.outV6) {
                await execV6(args);
              }
            } else {
              await removeJumpAndFlushChain(execV6, 'INPUT', NETNS_IN_CHAIN);
              await removeJumpAndFlushChain(execV6, 'OUTPUT', NETNS_OUT_CHAIN);
            }
          } catch {
            // IPv6 may be disabled inside the container; ignore silently
          }
        }
      }
    }

    // Record applied runtime fingerprints so the background reconciler detects restarts/IP changes
    lastAppliedRuntimeFingerprint.clear();
    for (const [name, meta] of runtimeMap.entries()) {
      lastAppliedRuntimeFingerprint.set(
        name,
        `${meta.state}|${meta.pid ?? ''}|${meta.ipv4 ?? ''}|${meta.vethInterface ?? ''}`
      );
    }

    lastSyncAt = new Date().toISOString();
    lastSyncError = warnings.length > 0 ? warnings.join(' · ') : null;
    lastAppliedToKernel = true;
    return { applied: true, preview: plan.preview, error: lastSyncError };
  } catch (error) {
    const msg =
      error instanceof Error ? error.message : 'Falha ao sincronizar regras com o iptables.';
    lastSyncAt = new Date().toISOString();
    lastSyncError = msg;
    lastAppliedToKernel = false;
    return { applied: false, preview: plan.preview, error: msg };
  }
}

async function ensureManagedChainsAndSync(
  store: StoredFirewallFile,
  containers: LxcContainer[],
  driver: string
): Promise<{ applied: boolean; preview: string[]; error: string | null }> {
  return enqueueSync(() => applyFirewallPlanToKernel(store, containers, driver));
}

function parseBlockedCountersFromOutput(
  iptablesVerboseOutput: string,
  matchPredicate?: (line: string) => boolean
): CounterTotals {
  let packets = 0;
  let bytes = 0;
  for (const rawLine of iptablesVerboseOutput.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('Chain ') || line.startsWith('pkts ')) continue;
    // iptables -L <chain> -n -v -x format:
    // pkts bytes target prot opt in out source destination [extras...]
    const match = line.match(/^(\d+)\s+(\d+)\s+(DROP|REJECT)\b/);
    if (!match) continue;
    if (matchPredicate && !matchPredicate(line)) continue;
    packets += Number(match[1]) || 0;
    bytes += Number(match[2]) || 0;
  }
  return { packets, bytes };
}

function lineMatchesContainer(line: string, ip: string | null, veth: string | null): boolean {
  if (veth && line.includes(veth)) return true;
  if (ip) {
    const escaped = ip.replace(/\./g, '\\.');
    if (new RegExp(`(^|\\s)${escaped}(\\/32)?(\\s|$)`).test(line)) return true;
  }
  return false;
}

async function readChainAtPositionOne(
  execIpt: (args: string[]) => Promise<string>,
  parentChain: string,
  childChain: string
): Promise<{ hooked: boolean; atTop: boolean }> {
  try {
    const out = await execIpt(['-L', parentChain, '-n', '--line-numbers']);
    for (const line of out.split(/\r?\n/)) {
      const m = line.match(/^(\d+)\s+(\S+)\s+/);
      if (m && m[2] === childChain) {
        return { hooked: true, atTop: Number(m[1]) === 1 };
      }
    }
    return { hooked: false, atTop: false };
  } catch {
    return { hooked: false, atTop: false };
  }
}

async function readContainerBlockedTotals(
  meta: ContainerRuntimeMeta,
  iptablesAvailable: boolean,
  ip6tablesAvailable: boolean,
  nsenterAvailable: boolean
): Promise<{
  hostFilterActive: boolean;
  hostBlocked: CounterTotals;
  netnsIpv4Active: boolean;
  netnsIpv6Active: boolean;
  netnsBlocked: CounterTotals;
}> {
  let hostFilterActive = false;
  const hostBlocked: CounterTotals = { packets: 0, bytes: 0 };
  let netnsIpv4Active = false;
  let netnsIpv6Active = false;
  const netnsBlocked: CounterTotals = { packets: 0, bytes: 0 };

  if (iptablesAvailable) {
    const hostOutputs: string[] = [];
    for (const chain of [FILTER_CHAIN, HOST_OUT_CHAIN, HOST_IN_CHAIN]) {
      try {
        hostOutputs.push(await runHostIptables(['-L', chain, '-n', '-v', '-x']));
      } catch {
        // Chain may not exist yet
      }
    }
    if (ip6tablesAvailable && meta.vethInterface) {
      try {
        hostOutputs.push(await runHostIp6tables(['-L', FILTER_CHAIN, '-n', '-v', '-x']));
      } catch {
        // Ignore
      }
    }
    for (const out of hostOutputs) {
      for (const line of out.split(/\r?\n/)) {
        if (lineMatchesContainer(line, meta.ipv4, meta.vethInterface)) {
          hostFilterActive = true;
        }
      }
      const c = parseBlockedCountersFromOutput(out, (line) =>
        lineMatchesContainer(line, meta.ipv4, meta.vethInterface)
      );
      hostBlocked.packets += c.packets;
      hostBlocked.bytes += c.bytes;
    }
  }

  if (nsenterAvailable && meta.pid && meta.state === 'RUNNING') {
    for (const chain of [NETNS_IN_CHAIN, NETNS_OUT_CHAIN]) {
      try {
        const outV4 = await runNetnsIptables(meta.pid, false, ['-L', chain, '-n', '-v', '-x']);
        if (outV4.includes(`Chain ${chain}`)) {
          const ruleLines = outV4
            .split(/\r?\n/)
            .filter((l) => /^\s*\d+\s+\d+\s+/.test(l));
          if (ruleLines.length > 0) {
            netnsIpv4Active = true;
          }
          const c = parseBlockedCountersFromOutput(outV4);
          netnsBlocked.packets += c.packets;
          netnsBlocked.bytes += c.bytes;
        }
      } catch {
        // Chain not present in netns
      }

      if (ip6tablesAvailable) {
        try {
          const outV6 = await runNetnsIptables(meta.pid, true, ['-L', chain, '-n', '-v', '-x']);
          if (outV6.includes(`Chain ${chain}`)) {
            const ruleLines = outV6
              .split(/\r?\n/)
              .filter((l) => /^\s*\d+\s+\d+\s+/.test(l));
            if (ruleLines.length > 0) {
              netnsIpv6Active = true;
            }
            const c = parseBlockedCountersFromOutput(outV6);
            netnsBlocked.packets += c.packets;
            netnsBlocked.bytes += c.bytes;
          }
        } catch {
          // IPv6 disabled or chain absent
        }
      }
    }
  }

  return {
    hostFilterActive,
    hostBlocked,
    netnsIpv4Active,
    netnsIpv6Active,
    netnsBlocked,
  };
}

function runTcpConnectProbe(ip: string, port: number, timeoutMs = 1800): Promise<{
  outcome: 'connected' | 'refused' | 'timeout' | 'error';
  code?: string;
}> {
  return new Promise((resolve) => {
    let settled = false;
    const socket = net.createConnection({ host: ip, port });
    const done = (res: { outcome: 'connected' | 'refused' | 'timeout' | 'error'; code?: string }) => {
      if (settled) return;
      settled = true;
      try {
        socket.destroy();
      } catch {
        // ignore
      }
      resolve(res);
    };

    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done({ outcome: 'connected' }));
    socket.once('timeout', () => done({ outcome: 'timeout' }));
    socket.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ECONNREFUSED') {
        done({ outcome: 'refused', code: err.code });
      } else {
        done({ outcome: 'error', code: err.code });
      }
    });
  });
}

function runUdpProbe(ip: string, port: number): Promise<{
  outcome: 'sent' | 'refused' | 'error';
  code?: string;
}> {
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    let settled = false;
    const timers: ReturnType<typeof setTimeout>[] = [];

    const finish = (res: { outcome: 'sent' | 'refused' | 'error'; code?: string }) => {
      if (settled) return;
      settled = true;
      for (const t of timers) clearTimeout(t);
      try {
        sock.close();
      } catch {
        // ignore
      }
      resolve(res);
    };

    sock.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ECONNREFUSED') {
        finish({ outcome: 'refused', code: err.code });
      } else {
        finish({ outcome: 'error', code: err.code });
      }
    });

    const payload = Buffer.from('lxc-fw-probe');
    const sendOnce = () => {
      if (settled) return;
      sock.send(payload, port, ip, (err) => {
        if (err) {
          const e = err as NodeJS.ErrnoException;
          if (e.code === 'EPERM' || e.code === 'EACCES') {
            finish({ outcome: 'error', code: e.code });
          }
        }
      });
    };

    sendOnce();
    timers.push(setTimeout(sendOnce, 120));
    timers.push(setTimeout(sendOnce, 240));
    timers.push(setTimeout(() => finish({ outcome: 'sent' }), 650));
  });
}

async function runReconcileTick(): Promise<void> {
  const store = readFirewallStore();
  if (!hasAnyContainerProtection(store)) return;

  try {
    const listResp = await lxcService.listContainers();
    if (listResp.driver === 'sandbox-store') return;

    const runtimeMap = await inspectContainerRuntimes(listResp.containers, listResp.driver);
    let needsSync = !lastAppliedToKernel;

    if (!needsSync) {
      for (const [name, meta] of runtimeMap.entries()) {
        if (!containerHasProtection(store, name)) continue;
        const fp = `${meta.state}|${meta.pid ?? ''}|${meta.ipv4 ?? ''}|${meta.vethInterface ?? ''}`;
        if (lastAppliedRuntimeFingerprint.get(name) !== fp) {
          needsSync = true;
          break;
        }
      }
    }

    if (needsSync) {
      await ensureManagedChainsAndSync(store, listResp.containers, listResp.driver);
    }
  } catch {
    // Silent background reconciliation retry on next tick
  }
}

export const firewallService = {
  startReconciler(): void {
    if (reconcilerTimer) return;
    reconcilerTimer = setInterval(() => {
      void runReconcileTick();
    }, RECONCILE_INTERVAL_MS);
    reconcilerTimer.unref?.();
  },

  stopReconciler(): void {
    if (reconcilerTimer) {
      clearInterval(reconcilerTimer);
      reconcilerTimer = null;
    }
    for (const timer of postStartTimers.values()) {
      clearTimeout(timer);
    }
    postStartTimers.clear();
  },

  schedulePostStartSync(containerName: string): void {
    void this.syncAll();
    const existing = postStartTimers.get(containerName);
    if (existing) clearTimeout(existing);
    const followUp = setTimeout(() => {
      postStartTimers.delete(containerName);
      void this.syncAll();
    }, 4500);
    followUp.unref?.();
    postStartTimers.set(containerName, followUp);
  },

  async getState(allowedContainers: string[] | null = null): Promise<FirewallStateResponse> {
    const store = readFirewallStore();
    const listResp = await lxcService.listContainers();
    const visibleContainers =
      allowedContainers && allowedContainers.length > 0
        ? listResp.containers.filter((c) => allowedContainers.includes(c.name))
        : listResp.containers;

    const visibleNameSet = new Set(visibleContainers.map((c) => c.name));
    const filteredPolicies =
      allowedContainers && allowedContainers.length > 0
        ? store.policies.filter((p) => visibleNameSet.has(p.containerName))
        : store.policies;
    const filteredRules =
      allowedContainers && allowedContainers.length > 0
        ? store.rules.filter((r) => visibleNameSet.has(r.containerName))
        : store.rules;

    const runtimeMap = await inspectContainerRuntimes(visibleContainers, listResp.driver);
    const plan = buildFirewallPlan(
      { schemaVersion: 1, policies: filteredPolicies, rules: filteredRules },
      runtimeMap
    );
    const iptablesAvailable =
      listResp.driver === 'sandbox-store' ? false : await checkIptablesAvailable();

    return {
      driver: listResp.driver,
      iptablesAvailable,
      appliedToKernel: lastAppliedToKernel,
      lastSyncAt,
      lastSyncError,
      policies: filteredPolicies,
      rules: filteredRules,
      iptablesPreview: plan.preview,
    };
  },

  async getDiagnostics(
    allowedContainers: string[] | null = null
  ): Promise<FirewallDiagnosticsResponse> {
    const store = readFirewallStore();
    const listResp = await lxcService.listContainers();
    const visibleContainers =
      allowedContainers && allowedContainers.length > 0
        ? listResp.containers.filter((c) => allowedContainers.includes(c.name))
        : listResp.containers;

    const isSandbox = listResp.driver === 'sandbox-store';
    const [iptablesAvailable, ip6tablesAvailable, nsenterAvailable, runtimeMap] = await Promise.all([
      isSandbox ? Promise.resolve(false) : checkIptablesAvailable(),
      isSandbox ? Promise.resolve(false) : checkIp6tablesAvailable(),
      isSandbox ? Promise.resolve(false) : checkNsenterAvailable(),
      inspectContainerRuntimes(visibleContainers, listResp.driver),
    ]);

    const brIp4Val = isSandbox ? null : readSysctlFile('/proc/sys/net/bridge/bridge-nf-call-iptables');
    const brIp6Val = isSandbox ? null : readSysctlFile('/proc/sys/net/bridge/bridge-nf-call-ip6tables');
    const ipFwdVal = isSandbox ? null : readSysctlFile('/proc/sys/net/ipv4/ip_forward');

    const brNetfilterLoaded = brIp4Val !== null;
    const bridgeNfCallIptables = brIp4Val === '1';
    const bridgeNfCallIp6tables = brIp6Val === '1';
    const ipForwardEnabled = ipFwdVal === '1';

    let hostForwardChainAtTop = false;
    let hostInputChainHooked = false;
    let hostOutputChainHooked = false;

    if (iptablesAvailable) {
      const [fwdHook, inHook, outHook] = await Promise.all([
        readChainAtPositionOne(runHostIptables, 'FORWARD', FILTER_CHAIN),
        readChainAtPositionOne(runHostIptables, 'INPUT', HOST_IN_CHAIN),
        readChainAtPositionOne(runHostIptables, 'OUTPUT', HOST_OUT_CHAIN),
      ]);
      hostForwardChainAtTop = fwdHook.atTop;
      hostInputChainHooked = inHook.hooked;
      hostOutputChainHooked = outHook.hooked;
    }

    const containersDiag: FirewallContainerDiagnostic[] = [];

    for (const c of visibleContainers) {
      const meta = runtimeMap.get(c.name) ?? {
        name: c.name,
        state: c.state,
        ipv4: stripCidr(c.ipv4),
        pid: null,
        netType: 'veth',
        bridge: c.bridge || null,
        vethInterface: null,
      };
      const policy = store.policies.find((p) => p.containerName === c.name);
      const inboundPolicy: FirewallDefaultPolicy = policy?.inboundPolicy ?? 'ACCEPT';
      const outboundPolicy: FirewallDefaultPolicy = policy?.outboundPolicy ?? 'ACCEPT';
      const activeRules = store.rules.filter((r) => r.enabled && r.containerName === c.name);
      const needsProtection =
        activeRules.length > 0 || inboundPolicy === 'DROP' || outboundPolicy === 'DROP';

      const totals = isSandbox
        ? {
            hostFilterActive: false,
            hostBlocked: { packets: 0, bytes: 0 },
            netnsIpv4Active: false,
            netnsIpv6Active: false,
            netnsBlocked: { packets: 0, bytes: 0 },
          }
        : await readContainerBlockedTotals(
            meta,
            iptablesAvailable,
            ip6tablesAvailable,
            nsenterAvailable
          );

      const warnings: string[] = [];
      let effectiveStatus: FirewallEffectiveStatus;

      if (isSandbox) {
        effectiveStatus = 'sandbox';
        warnings.push('Modo sandbox (preview): o kernel iptables só é aplicado no Debian 13.');
      } else if (meta.state !== 'RUNNING') {
        effectiveStatus = 'stopped';
        if (needsProtection) {
          warnings.push(
            'Contêiner parado: as regras serão aplicadas automaticamente assim que ele iniciar.'
          );
        }
      } else if (!needsProtection) {
        effectiveStatus = 'inactive';
      } else {
        const netnsOk = totals.netnsIpv4Active;
        const hostOk =
          totals.hostFilterActive &&
          hostForwardChainAtTop &&
          (meta.netType !== 'veth' || bridgeNfCallIptables);

        if (netnsOk && (hostOk || meta.netType === 'macvlan')) {
          effectiveStatus = 'enforced';
        } else if (netnsOk || hostOk) {
          effectiveStatus = 'partial';
        } else {
          effectiveStatus = 'inactive';
        }

        if (!meta.ipv4) {
          warnings.push('Contêiner em execução sem IPv4 detectado — regras por IP no host aguardando endereço.');
        }
        if (meta.netType === 'veth' && !bridgeNfCallIptables) {
          warnings.push(
            'net.bridge.bridge-nf-call-iptables está 0 no host (clique em "Sincronizar iptables" para ativar filtragem na bridge).'
          );
        }
        if (!netnsOk && nsenterAvailable) {
          warnings.push(
            'Regras internas do namespace (netns) ainda não sincronizadas — clique em "Sincronizar iptables".'
          );
        }
        if (meta.netType === 'macvlan' && !netnsOk) {
          warnings.push(
            'Contêiner em modo macvlan exige filtragem via namespace (nsenter), pois o tráfego macvlan não passa pela chain FORWARD do host.'
          );
        }
        if (inboundPolicy === 'DROP' && outboundPolicy === 'ACCEPT') {
          const hasMdnsOutBlock = activeRules.some(
            (r) => r.direction === 'OUT' && r.protocol === 'udp' && r.port === '5353' && r.action !== 'ACCEPT'
          );
          if (!hasMdnsOutBlock) {
            warnings.push(
              'Entrada bloqueada impede consultas recebidas (inclusive mDNS 5353/UDP IPv4/IPv6). Como a Saída está Permitir, anúncios mDNS enviados pelo próprio contêiner ainda podem sair até criar uma regra de Saída bloqueando UDP 5353.'
            );
          }
        }
      }

      containersDiag.push({
        containerName: c.name,
        state: meta.state,
        ipv4: meta.ipv4,
        pid: meta.pid,
        netType: meta.netType,
        bridge: meta.bridge,
        vethInterface: meta.vethInterface,
        inboundPolicy,
        outboundPolicy,
        activeRulesCount: activeRules.length,
        hostFilterActive: totals.hostFilterActive,
        hostBlockedPackets: totals.hostBlocked.packets,
        hostBlockedBytes: totals.hostBlocked.bytes,
        netnsIpv4Active: totals.netnsIpv4Active,
        netnsIpv6Active: totals.netnsIpv6Active,
        netnsBlockedPackets: totals.netnsBlocked.packets,
        netnsBlockedBytes: totals.netnsBlocked.bytes,
        totalBlockedPackets: totals.hostBlocked.packets + totals.netnsBlocked.packets,
        effectiveStatus,
        warnings,
      });
    }

    return {
      driver: listResp.driver,
      iptablesAvailable,
      ip6tablesAvailable,
      nsenterAvailable,
      brNetfilterLoaded,
      bridgeNfCallIptables,
      bridgeNfCallIp6tables,
      ipForwardEnabled,
      hostForwardChainAtTop,
      hostInputChainHooked,
      hostOutputChainHooked,
      lastSyncAt,
      lastSyncError,
      containers: containersDiag,
    };
  },

  async probePort(payload: FirewallProbePayload): Promise<FirewallProbeResult> {
    const containerName = validateContainerName(payload?.containerName);
    const protocol = payload?.protocol === 'udp' ? 'udp' : payload?.protocol === 'tcp' ? 'tcp' : null;
    if (!protocol) {
      throw new FirewallValidationError('Protocolo de teste inválido (use tcp ou udp).', 400);
    }
    const port = Number(payload?.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new FirewallValidationError('Porta inválida para teste (1 a 65535).', 400);
    }

    const listResp = await lxcService.listContainers();
    const target = listResp.containers.find((c) => c.name === containerName);
    if (!target) {
      throw new FirewallValidationError(`Contêiner "${containerName}" não encontrado.`, 404);
    }

    const runtimeMap = await inspectContainerRuntimes([target], listResp.driver);
    const meta = runtimeMap.get(containerName)!;

    if (listResp.driver === 'sandbox-store') {
      return {
        containerName,
        targetIp: meta.ipv4,
        protocol,
        port,
        verdict: 'sandbox',
        blockedPacketsDelta: 0,
        hostBlockedDelta: 0,
        netnsBlockedDelta: 0,
        durationMs: 0,
        summary: 'Ambiente sandbox (sem kernel iptables real)',
        detail:
          'No servidor Debian 13 real, este teste envia pacotes reais à porta e compara o contador DROP/REJECT do kernel antes e depois.',
      };
    }

    if (meta.state !== 'RUNNING' || !meta.ipv4) {
      throw new FirewallValidationError(
        `O contêiner "${containerName}" precisa estar em execução e com IPv4 ativo para testar a porta.`,
        409
      );
    }

    const [iptablesAvailable, ip6tablesAvailable, nsenterAvailable] = await Promise.all([
      checkIptablesAvailable(),
      checkIp6tablesAvailable(),
      checkNsenterAvailable(),
    ]);

    const before = await readContainerBlockedTotals(
      meta,
      iptablesAvailable,
      ip6tablesAvailable,
      nsenterAvailable
    );

    const startedAt = Date.now();
    let probeOutcome: 'connected' | 'refused' | 'timeout' | 'sent' | 'error' = 'sent';
    let probeCode: string | undefined;

    if (protocol === 'tcp') {
      const res = await runTcpConnectProbe(meta.ipv4, port, 1800);
      probeOutcome = res.outcome;
      probeCode = res.code;
    } else {
      const res = await runUdpProbe(meta.ipv4, port);
      probeOutcome = res.outcome;
      probeCode = res.code;
    }
    const durationMs = Date.now() - startedAt;

    const after = await readContainerBlockedTotals(
      meta,
      iptablesAvailable,
      ip6tablesAvailable,
      nsenterAvailable
    );

    const hostBlockedDelta = Math.max(0, after.hostBlocked.packets - before.hostBlocked.packets);
    const netnsBlockedDelta = Math.max(0, after.netnsBlocked.packets - before.netnsBlocked.packets);
    const blockedPacketsDelta = hostBlockedDelta + netnsBlockedDelta;

    if (blockedPacketsDelta > 0) {
      return {
        containerName,
        targetIp: meta.ipv4,
        protocol,
        port,
        verdict: 'blocked',
        blockedPacketsDelta,
        hostBlockedDelta,
        netnsBlockedDelta,
        durationMs,
        summary: `BLOQUEADO PELO FIREWALL (+${blockedPacketsDelta} ${blockedPacketsDelta === 1 ? 'pacote descartado' : 'pacotes descartados'} no kernel)`,
        detail: `Os contadores DROP/REJECT do kernel subiram durante o teste (Host: +${hostBlockedDelta}, NetNS do contêiner: +${netnsBlockedDelta}). O tráfego ${protocol.toUpperCase()} :${port} para ${meta.ipv4} está sendo efetivamente barrado.`,
      };
    }

    if (protocol === 'tcp' && probeOutcome === 'connected') {
      return {
        containerName,
        targetIp: meta.ipv4,
        protocol,
        port,
        verdict: 'allowed',
        blockedPacketsDelta: 0,
        hostBlockedDelta: 0,
        netnsBlockedDelta: 0,
        durationMs,
        summary: `PERMITIDO E ACESSÍVEL (conexão TCP :${port} aceita)`,
        detail: `A conexão TCP com ${meta.ipv4}:${port} completou o handshake sem bloqueio no firewall.`,
      };
    }

    if (probeOutcome === 'refused') {
      return {
        containerName,
        targetIp: meta.ipv4,
        protocol,
        port,
        verdict: 'closed_not_blocked',
        blockedPacketsDelta: 0,
        hostBlockedDelta: 0,
        netnsBlockedDelta: 0,
        durationMs,
        summary: `PASSOU PELO FIREWALL (sem serviço escutando na porta ${port})`,
        detail: `O pacote chegou ao contêiner ${meta.ipv4} e retornou ECONNREFUSED sem incrementar contadores DROP/REJECT. Se esta porta deveria estar bloqueada, clique em "Sincronizar iptables" e teste novamente.`,
      };
    }

    return {
      containerName,
      targetIp: meta.ipv4,
      protocol,
      port,
      verdict: 'unreachable',
      blockedPacketsDelta: 0,
      hostBlockedDelta: 0,
      netnsBlockedDelta: 0,
      durationMs,
      summary:
        protocol === 'udp'
          ? `PACOTE UDP ENVIADO SEM INCREMENTO DE BLOQUEIO`
          : `SEM RESPOSTA / INALCANÇÁVEL (${probeCode || probeOutcome})`,
      detail:
        protocol === 'udp'
          ? `O teste UDP para ${meta.ipv4}:${port} não incrementou os contadores DROP/REJECT do kernel. Isso indica que a porta está liberada ou que as regras ainda não foram aplicadas.`
          : `Não houve resposta de ${meta.ipv4}:${port} e os contadores de bloqueio não subiram (${probeCode || probeOutcome}). Verifique a rota/interface do contêiner.`,
    };
  },

  findRuleById(id: string): FirewallRule | null {
    const store = readFirewallStore();
    return store.rules.find((r) => r.id === id) ?? null;
  },

  async createRule(payload: CreateFirewallRulePayload): Promise<FirewallRule> {
    const containerName = validateContainerName(payload?.containerName);
    const direction = payload?.direction;
    const protocol = payload?.protocol;
    const action = payload?.action;

    if (!ALLOWED_DIRECTIONS.has(direction)) {
      throw new FirewallValidationError('Direção de regra inválida (use IN, OUT ou FORWARD).', 400);
    }
    if (!ALLOWED_PROTOCOLS.has(protocol)) {
      throw new FirewallValidationError('Protocolo inválido (use tcp, udp, icmp ou all).', 400);
    }
    if (!ALLOWED_ACTIONS.has(action)) {
      throw new FirewallValidationError('Ação inválida (use ACCEPT, DROP ou REJECT).', 400);
    }

    if (direction === 'FORWARD' && protocol !== 'tcp' && protocol !== 'udp') {
      throw new FirewallValidationError(
        'Redirecionamento de porta (FORWARD) exige protocolo TCP ou UDP.',
        400
      );
    }

    const isPortProto = protocol === 'tcp' || protocol === 'udp';
    const port = isPortProto
      ? validatePortSpec(payload?.port, direction !== 'FORWARD', direction === 'FORWARD')
      : '';
    const hostPort =
      direction === 'FORWARD' ? validatePortSpec(payload?.hostPort, false, true) : '';
    const remoteCidr = validateRemoteCidr(payload?.remoteCidr);
    const comment = sanitizeComment(payload?.comment);
    const enabled = payload?.enabled !== false;

    const listResp = await lxcService.listContainers();
    if (!listResp.containers.some((c) => c.name === containerName)) {
      throw new FirewallValidationError(`Contêiner "${containerName}" não encontrado.`, 404);
    }

    const nowIso = new Date().toISOString();
    const rule: FirewallRule = {
      id: `fw_${crypto.randomBytes(6).toString('hex')}`,
      containerName,
      direction,
      action: direction === 'FORWARD' ? 'ACCEPT' : action,
      protocol,
      port,
      hostPort,
      remoteCidr,
      comment,
      enabled,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const store = readFirewallStore();
    store.rules.push(rule);
    writeFirewallStoreAtomic(store);
    await ensureManagedChainsAndSync(store, listResp.containers, listResp.driver);
    return rule;
  },

  async updateRule(id: string, payload: UpdateFirewallRulePayload): Promise<FirewallRule> {
    const store = readFirewallStore();
    const idx = store.rules.findIndex((r) => r.id === id);
    if (idx === -1) {
      throw new FirewallValidationError('Regra de firewall não encontrada.', 404);
    }

    const current = store.rules[idx];
    const direction = payload.direction ?? current.direction;
    const protocol = payload.protocol ?? current.protocol;
    const action = payload.action ?? current.action;

    if (!ALLOWED_DIRECTIONS.has(direction)) {
      throw new FirewallValidationError('Direção de regra inválida.', 400);
    }
    if (!ALLOWED_PROTOCOLS.has(protocol)) {
      throw new FirewallValidationError('Protocolo inválido.', 400);
    }
    if (!ALLOWED_ACTIONS.has(action)) {
      throw new FirewallValidationError('Ação inválida.', 400);
    }
    if (direction === 'FORWARD' && protocol !== 'tcp' && protocol !== 'udp') {
      throw new FirewallValidationError(
        'Redirecionamento de porta (FORWARD) exige protocolo TCP ou UDP.',
        400
      );
    }

    const isPortProto = protocol === 'tcp' || protocol === 'udp';
    const port = isPortProto
      ? validatePortSpec(
          payload.port !== undefined ? payload.port : current.port,
          direction !== 'FORWARD',
          direction === 'FORWARD'
        )
      : '';
    const hostPort =
      direction === 'FORWARD'
        ? validatePortSpec(
            payload.hostPort !== undefined ? payload.hostPort : current.hostPort,
            false,
            true
          )
        : '';
    const remoteCidr =
      payload.remoteCidr !== undefined ? validateRemoteCidr(payload.remoteCidr) : current.remoteCidr;
    const comment =
      payload.comment !== undefined ? sanitizeComment(payload.comment) : current.comment;
    const enabled = typeof payload.enabled === 'boolean' ? payload.enabled : current.enabled;

    const updated: FirewallRule = {
      ...current,
      direction,
      action: direction === 'FORWARD' ? 'ACCEPT' : action,
      protocol,
      port,
      hostPort,
      remoteCidr,
      comment,
      enabled,
      updatedAt: new Date().toISOString(),
    };

    store.rules[idx] = updated;
    writeFirewallStoreAtomic(store);

    const listResp = await lxcService.listContainers();
    await ensureManagedChainsAndSync(store, listResp.containers, listResp.driver);
    return updated;
  },

  async deleteRule(id: string): Promise<void> {
    const store = readFirewallStore();
    const exists = store.rules.some((r) => r.id === id);
    if (!exists) {
      throw new FirewallValidationError('Regra de firewall não encontrada.', 404);
    }
    store.rules = store.rules.filter((r) => r.id !== id);
    writeFirewallStoreAtomic(store);

    const listResp = await lxcService.listContainers();
    await ensureManagedChainsAndSync(store, listResp.containers, listResp.driver);
  },

  async setContainerPolicy(
    containerNameRaw: string,
    inboundRaw: unknown,
    outboundRaw: unknown
  ): Promise<ContainerFirewallPolicy> {
    const containerName = validateContainerName(containerNameRaw);
    const inboundPolicy = inboundRaw as FirewallDefaultPolicy;
    const outboundPolicy = outboundRaw as FirewallDefaultPolicy;

    if (
      !ALLOWED_DEFAULT_POLICIES.has(inboundPolicy) ||
      !ALLOWED_DEFAULT_POLICIES.has(outboundPolicy)
    ) {
      throw new FirewallValidationError('Política padrão inválida (use ACCEPT ou DROP).', 400);
    }

    const listResp = await lxcService.listContainers();
    if (!listResp.containers.some((c) => c.name === containerName)) {
      throw new FirewallValidationError(`Contêiner "${containerName}" não encontrado.`, 404);
    }

    const store = readFirewallStore();
    const policy: ContainerFirewallPolicy = {
      containerName,
      inboundPolicy,
      outboundPolicy,
      updatedAt: new Date().toISOString(),
    };
    const idx = store.policies.findIndex((p) => p.containerName === containerName);
    if (idx === -1) {
      store.policies.push(policy);
    } else {
      store.policies[idx] = policy;
    }

    writeFirewallStoreAtomic(store);
    await ensureManagedChainsAndSync(store, listResp.containers, listResp.driver);
    return policy;
  },

  async syncAll(): Promise<{ applied: boolean; error: string | null }> {
    const store = readFirewallStore();
    const listResp = await lxcService.listContainers();
    const res = await ensureManagedChainsAndSync(store, listResp.containers, listResp.driver);
    return { applied: res.applied, error: res.error };
  },

  async renameContainer(oldName: string, newName: string): Promise<void> {
    if (oldName === newName) return;
    const store = readFirewallStore();
    let changed = false;
    for (const p of store.policies) {
      if (p.containerName === oldName) {
        p.containerName = newName;
        changed = true;
      }
    }
    for (const r of store.rules) {
      if (r.containerName === oldName) {
        r.containerName = newName;
        changed = true;
      }
    }
    if (changed) {
      writeFirewallStoreAtomic(store);
      const listResp = await lxcService.listContainers();
      await ensureManagedChainsAndSync(store, listResp.containers, listResp.driver);
    }
  },

  async deleteContainerRules(containerName: string): Promise<void> {
    const store = readFirewallStore();
    const prevCount = store.rules.length + store.policies.length;
    store.rules = store.rules.filter((r) => r.containerName !== containerName);
    store.policies = store.policies.filter((p) => p.containerName !== containerName);
    if (store.rules.length + store.policies.length !== prevCount) {
      writeFirewallStoreAtomic(store);
      const listResp = await lxcService.listContainers();
      await ensureManagedChainsAndSync(store, listResp.containers, listResp.driver);
    }
  },
};
