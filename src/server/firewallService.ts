import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  ContainerFirewallPolicy,
  CreateFirewallRulePayload,
  FirewallAction,
  FirewallDefaultPolicy,
  FirewallDirection,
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

const CONTAINER_NAME_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/;
const IPV4_OR_CIDR_REGEX =
  /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\/(?:[0-9]|[12]\d|3[0-2]))?$/;
const ALLOWED_DIRECTIONS = new Set<FirewallDirection>(['IN', 'OUT', 'FORWARD']);
const ALLOWED_PROTOCOLS = new Set<FirewallProtocol>(['tcp', 'udp', 'icmp', 'all']);
const ALLOWED_ACTIONS = new Set<FirewallAction>(['ACCEPT', 'DROP', 'REJECT']);
const ALLOWED_DEFAULT_POLICIES = new Set<FirewallDefaultPolicy>(['ACCEPT', 'DROP']);

const FILTER_CHAIN = 'LXC_PANEL_FWD';
const NAT_CHAIN = 'LXC_PANEL_NAT';

let lastSyncAt: string | null = null;
let lastSyncError: string | null = null;
let lastAppliedToKernel = false;
let cachedIptablesAvailable: boolean | null = null;

export class FirewallValidationError extends Error {
  statusCode: number;

  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = 'FirewallValidationError';
    this.statusCode = statusCode;
  }
}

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
      throw new FirewallValidationError('Intervalo de portas inválido. Use o formato inicio:fim (ex: 8000:8080).', 400);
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
      throw new FirewallValidationError('Intervalo de portas inválido (1 a 65535, início menor que fim).', 400);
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

function buildIptablesArgsPlan(
  store: StoredFirewallFile,
  containers: LxcContainer[]
): { filterArgs: string[][]; natArgs: string[][]; preview: string[] } {
  const containerIpMap = new Map<string, string>();
  for (const c of containers) {
    const ip = stripCidr(c.ipv4);
    if (ip) {
      containerIpMap.set(c.name, ip);
    }
  }

  const filterArgs: string[][] = [];
  const natArgs: string[][] = [];
  const preview: string[] = [];

  // Always allow established/related return traffic first inside managed chain
  const conntrackArgs = [
    '-A',
    FILTER_CHAIN,
    '-m',
    'conntrack',
    '--ctstate',
    'ESTABLISHED,RELATED',
    '-j',
    'ACCEPT',
  ];
  filterArgs.push(conntrackArgs);
  preview.push(`iptables ${conntrackArgs.join(' ')}`);

  // Apply explicit enabled rules
  for (const rule of store.rules) {
    if (!rule.enabled) continue;
    const containerIp = containerIpMap.get(rule.containerName);
    if (!containerIp) continue;

    if (rule.direction === 'FORWARD') {
      if (rule.protocol !== 'tcp' && rule.protocol !== 'udp') continue;
      if (!rule.hostPort || !rule.port) continue;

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
      natArgs.push(dnatArgs);
      preview.push(`iptables ${dnatArgs.join(' ')}`);

      // Also allow the forwarded packet through FILTER_CHAIN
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
      filterArgs.push(fwdAllowArgs);
      preview.push(`iptables ${fwdAllowArgs.join(' ')}`);
      continue;
    }

    const args = ['-A', FILTER_CHAIN];
    if (rule.direction === 'IN') {
      args.push('-d', containerIp);
      if (rule.remoteCidr && rule.remoteCidr !== '0.0.0.0/0') {
        args.push('-s', rule.remoteCidr);
      }
    } else {
      args.push('-s', containerIp);
      if (rule.remoteCidr && rule.remoteCidr !== '0.0.0.0/0') {
        args.push('-d', rule.remoteCidr);
      }
    }

    if (rule.protocol !== 'all') {
      args.push('-p', rule.protocol);
      if ((rule.protocol === 'tcp' || rule.protocol === 'udp') && rule.port) {
        args.push('--dport', rule.port);
      }
    }

    args.push('-j', rule.action);
    filterArgs.push(args);
    preview.push(`iptables ${args.join(' ')}`);
  }

  // Apply per-container default DROP policies at the end of FILTER_CHAIN
  for (const policy of store.policies) {
    const containerIp = containerIpMap.get(policy.containerName);
    if (!containerIp) continue;
    if (policy.inboundPolicy === 'DROP') {
      const inDrop = ['-A', FILTER_CHAIN, '-d', containerIp, '-j', 'DROP'];
      filterArgs.push(inDrop);
      preview.push(`iptables ${inDrop.join(' ')}`);
    }
    if (policy.outboundPolicy === 'DROP') {
      const outDrop = ['-A', FILTER_CHAIN, '-s', containerIp, '-j', 'DROP'];
      filterArgs.push(outDrop);
      preview.push(`iptables ${outDrop.join(' ')}`);
    }
  }

  return { filterArgs, natArgs, preview };
}

async function runIptables(args: string[]): Promise<void> {
  await execFileAsync('iptables', args, { timeout: 8000 });
}

async function checkIptablesAvailable(): Promise<boolean> {
  if (cachedIptablesAvailable !== null) return cachedIptablesAvailable;
  try {
    await runIptables(['-L', 'FORWARD', '-n']);
    cachedIptablesAvailable = true;
  } catch {
    cachedIptablesAvailable = false;
  }
  return cachedIptablesAvailable;
}

async function ensureManagedChainsAndSync(
  store: StoredFirewallFile,
  containers: LxcContainer[],
  driver: string
): Promise<{ applied: boolean; preview: string[]; error: string | null }> {
  const plan = buildIptablesArgsPlan(store, containers);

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

  try {
    // 1. Ensure filter chain exists and is hooked at top of FORWARD
    try {
      await runIptables(['-N', FILTER_CHAIN]);
    } catch {
      // Chain already exists
    }
    try {
      await runIptables(['-C', 'FORWARD', '-j', FILTER_CHAIN]);
    } catch {
      await runIptables(['-I', 'FORWARD', '1', '-j', FILTER_CHAIN]);
    }
    await runIptables(['-F', FILTER_CHAIN]);

    for (const args of plan.filterArgs) {
      await runIptables(args);
    }

    // 2. Ensure nat chain exists and is hooked at top of PREROUTING
    try {
      await runIptables(['-t', 'nat', '-N', NAT_CHAIN]);
    } catch {
      // Chain already exists
    }
    try {
      await runIptables(['-t', 'nat', '-C', 'PREROUTING', '-j', NAT_CHAIN]);
    } catch {
      await runIptables(['-t', 'nat', '-I', 'PREROUTING', '1', '-j', NAT_CHAIN]);
    }
    await runIptables(['-t', 'nat', '-F', NAT_CHAIN]);

    for (const args of plan.natArgs) {
      await runIptables(args);
    }

    lastSyncAt = new Date().toISOString();
    lastSyncError = null;
    lastAppliedToKernel = true;
    return { applied: true, preview: plan.preview, error: null };
  } catch (error) {
    const msg =
      error instanceof Error ? error.message : 'Falha ao sincronizar regras com o iptables.';
    lastSyncAt = new Date().toISOString();
    lastSyncError = msg;
    lastAppliedToKernel = false;
    return { applied: false, preview: plan.preview, error: msg };
  }
}

export const firewallService = {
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

    const plan = buildIptablesArgsPlan(
      { schemaVersion: 1, policies: filteredPolicies, rules: filteredRules },
      visibleContainers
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

    if (!ALLOWED_DEFAULT_POLICIES.has(inboundPolicy) || !ALLOWED_DEFAULT_POLICIES.has(outboundPolicy)) {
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
