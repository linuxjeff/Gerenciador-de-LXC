import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  IpAllocationEntry,
  IpPoolOverviewResponse,
  IpPoolRangeStatus,
  IpRangePool,
  LxcContainer,
  UpsertIpRangePoolPayload,
} from '../types/lxc.ts';

const IPV4_REGEX =
  /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const BRIDGE_NAME_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,14}$/;
const MAX_RANGE_SIZE = 4096;
const MAX_POOLS = 32;
const MAX_RESERVED_PER_POOL = 256;
const MAX_RETURNED_AVAILABLE_IPS = 512;

export class IpPoolValidationError extends Error {
  statusCode: number;

  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = 'IpPoolValidationError';
    this.statusCode = statusCode;
  }
}

interface StoredIpPoolState {
  schemaVersion: 1;
  pools: IpRangePool[];
}

function resolvePoolFilePath(): string {
  const custom = process.env.LXC_IP_POOL_FILE?.trim();
  if (custom) {
    return path.resolve(custom);
  }
  if (fs.existsSync('/etc/gerenciador-lxc')) {
    return '/etc/gerenciador-lxc/ip-pool.json';
  }
  return path.resolve(process.cwd(), '.lxc-ip-pool.json');
}

export function ipv4ToInt(ip: string): number {
  const parts = ip.split('.').map(Number);
  return (((parts[0] << 24) >>> 0) + ((parts[1] << 16) >>> 0) + ((parts[2] << 8) >>> 0) + parts[3]) >>> 0;
}

export function intToIpv4(num: number): string {
  const u = num >>> 0;
  return `${(u >>> 24) & 255}.${(u >>> 16) & 255}.${(u >>> 8) & 255}.${u & 255}`;
}

export function stripCidr(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const first = raw.split(',')[0]?.trim() ?? '';
  const ip = first.split('/')[0]?.trim() ?? '';
  return IPV4_REGEX.test(ip) ? ip : null;
}

function getSubnetBounds(ipInt: number, prefix: number): { network: number; broadcast: number } {
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  const network = (ipInt & mask) >>> 0;
  const hostMask = (~mask) >>> 0;
  const broadcast = (network | hostMask) >>> 0;
  return { network, broadcast };
}

function isNetworkOrBroadcast(ipInt: number, prefix: number): boolean {
  if (prefix >= 31) return false;
  const { network, broadcast } = getSubnetBounds(ipInt, prefix);
  return ipInt === network || ipInt === broadcast;
}

function readStoredPools(): IpRangePool[] {
  const filePath = resolvePoolFilePath();
  if (!fs.existsSync(filePath)) {
    return [];
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as Partial<StoredIpPoolState>;
    if (!Array.isArray(parsed.pools)) return [];
    const valid: IpRangePool[] = [];
    for (const item of parsed.pools) {
      if (
        !item ||
        typeof item.id !== 'string' ||
        typeof item.name !== 'string' ||
        typeof item.bridge !== 'string' ||
        typeof item.startIp !== 'string' ||
        typeof item.endIp !== 'string' ||
        typeof item.gateway !== 'string' ||
        typeof item.cidrPrefix !== 'number'
      ) {
        continue;
      }
      if (!IPV4_REGEX.test(item.startIp) || !IPV4_REGEX.test(item.endIp) || !IPV4_REGEX.test(item.gateway)) {
        continue;
      }
      valid.push({
        id: item.id,
        name: item.name,
        bridge: BRIDGE_NAME_REGEX.test(item.bridge) ? item.bridge : 'br0',
        startIp: item.startIp,
        endIp: item.endIp,
        cidrPrefix: Math.min(30, Math.max(8, Math.trunc(item.cidrPrefix))),
        gateway: item.gateway,
        dns: typeof item.dns === 'string' && IPV4_REGEX.test(item.dns) ? item.dns : item.gateway,
        reservedIps: Array.isArray(item.reservedIps)
          ? item.reservedIps.filter((ip): ip is string => typeof ip === 'string' && IPV4_REGEX.test(ip))
          : [],
        enabled: item.enabled !== false,
        createdAt: typeof item.createdAt === 'string' ? item.createdAt : new Date().toISOString(),
        updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : new Date().toISOString(),
      });
    }
    return valid;
  } catch {
    return [];
  }
}

function writeStoredPools(pools: IpRangePool[]): void {
  const filePath = resolvePoolFilePath();
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const state: StoredIpPoolState = {
    schemaVersion: 1,
    pools,
  };
  const tmpPath = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, {
    encoding: 'utf-8',
    mode: 0o600,
  });
  fs.renameSync(tmpPath, filePath);
}

function validateUpsertPayload(payload: UpsertIpRangePoolPayload): {
  name: string;
  bridge: string;
  startIp: string;
  endIp: string;
  cidrPrefix: number;
  gateway: string;
  dns: string;
  reservedIps: string[];
  enabled: boolean;
} {
  const name = typeof payload.name === 'string' ? payload.name.trim() : '';
  if (!name || name.length > 80 || /[\r\n\0]/.test(name)) {
    throw new IpPoolValidationError('Informe um nome válido para a faixa de IP (1 a 80 caracteres).');
  }

  const bridge = typeof payload.bridge === 'string' ? payload.bridge.trim() : '';
  if (!BRIDGE_NAME_REGEX.test(bridge)) {
    throw new IpPoolValidationError('Nome de bridge inválido (ex.: br0 ou lxcbr0).');
  }

  const startIp = typeof payload.startIp === 'string' ? payload.startIp.trim() : '';
  const endIp = typeof payload.endIp === 'string' ? payload.endIp.trim() : '';
  if (!IPV4_REGEX.test(startIp)) {
    throw new IpPoolValidationError('IP inicial inválido. Informe um IPv4 válido (ex.: 10.0.5.100).');
  }
  if (!IPV4_REGEX.test(endIp)) {
    throw new IpPoolValidationError('IP final inválido. Informe um IPv4 válido (ex.: 10.0.5.200).');
  }

  const cidrPrefix = Number(payload.cidrPrefix);
  if (!Number.isInteger(cidrPrefix) || cidrPrefix < 8 || cidrPrefix > 30) {
    throw new IpPoolValidationError('Prefixo CIDR inválido. Informe um número inteiro entre 8 e 30 (ex.: 16 ou 24).');
  }

  const startInt = ipv4ToInt(startIp);
  const endInt = ipv4ToInt(endIp);
  if (endInt < startInt) {
    throw new IpPoolValidationError('O IP final deve ser maior ou igual ao IP inicial.');
  }

  const span = endInt - startInt + 1;
  if (span > MAX_RANGE_SIZE) {
    throw new IpPoolValidationError(
      `A faixa contém ${span} endereços. O máximo permitido por faixa é ${MAX_RANGE_SIZE} IPs para manter o painel rápido.`
    );
  }

  const startSubnet = getSubnetBounds(startInt, cidrPrefix);
  const endSubnet = getSubnetBounds(endInt, cidrPrefix);
  if (startSubnet.network !== endSubnet.network) {
    throw new IpPoolValidationError(
      `Os IPs ${startIp} e ${endIp} pertencem a sub-redes /${cidrPrefix} diferentes.`
    );
  }

  const gateway = typeof payload.gateway === 'string' ? payload.gateway.trim() : '';
  if (!IPV4_REGEX.test(gateway)) {
    throw new IpPoolValidationError('Gateway inválido. Informe um IPv4 válido (ex.: 10.0.0.1).');
  }

  const gwSubnet = getSubnetBounds(ipv4ToInt(gateway), cidrPrefix);
  if (gwSubnet.network !== startSubnet.network) {
    throw new IpPoolValidationError(
      `O gateway ${gateway} não pertence à mesma sub-rede /${cidrPrefix} da faixa ${startIp}–${endIp}.`
    );
  }

  const rawDns = typeof payload.dns === 'string' ? payload.dns.trim() : '';
  const dns = rawDns || gateway;
  if (!IPV4_REGEX.test(dns)) {
    throw new IpPoolValidationError('Servidor DNS inválido. Informe um IPv4 válido.');
  }

  const rawReserved = Array.isArray(payload.reservedIps) ? payload.reservedIps : [];
  if (rawReserved.length > MAX_RESERVED_PER_POOL) {
    throw new IpPoolValidationError(`Máximo de ${MAX_RESERVED_PER_POOL} IPs reservados por faixa.`);
  }
  const reservedSet = new Set<string>();
  for (const item of rawReserved) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    if (!IPV4_REGEX.test(trimmed)) {
      throw new IpPoolValidationError(`IP reservado inválido: "${trimmed}".`);
    }
    reservedSet.add(trimmed);
  }

  return {
    name,
    bridge,
    startIp,
    endIp,
    cidrPrefix,
    gateway,
    dns,
    reservedIps: Array.from(reservedSet),
    enabled: payload.enabled !== false,
  };
}

function collectHostInterfacesInfo(): {
  hostAllocations: IpAllocationEntry[];
  detectedBridges: string[];
} {
  const hostAllocations: IpAllocationEntry[] = [];
  const bridgeSet = new Set<string>();
  const ifaces = os.networkInterfaces();

  for (const [ifaceName, addrs] of Object.entries(ifaces)) {
    if (ifaceName === 'lo') continue;
    const isSysBridge =
      ifaceName.startsWith('br') ||
      ifaceName.startsWith('lxcbr') ||
      fs.existsSync(`/sys/class/net/${ifaceName}/bridge`);
    if (isSysBridge) {
      bridgeSet.add(ifaceName);
    }
    if (!Array.isArray(addrs)) continue;
    for (const addr of addrs) {
      if (addr.family === 'IPv4' && !addr.internal && IPV4_REGEX.test(addr.address)) {
        hostAllocations.push({
          ip: addr.address,
          source: 'host',
          owner: `Servidor host (${ifaceName})`,
          bridge: isSysBridge ? ifaceName : null,
        });
      }
    }
  }

  // Also detect DOWN bridges via /sys/class/net (e.g. lxcbr0 or br0)
  try {
    if (fs.existsSync('/sys/class/net')) {
      for (const dev of fs.readdirSync('/sys/class/net')) {
        if (dev === 'lo') continue;
        if (fs.existsSync(`/sys/class/net/${dev}/bridge`)) {
          bridgeSet.add(dev);
        }
      }
    }
  } catch {
    // ignore
  }

  return {
    hostAllocations,
    detectedBridges: Array.from(bridgeSet).sort(),
  };
}

function collectUsedAllocations(
  containers: LxcContainer[],
  pools: IpRangePool[],
  excludeContainerName?: string
): {
  usedMap: Map<string, IpAllocationEntry>;
  usedList: IpAllocationEntry[];
  detectedBridges: string[];
} {
  const usedMap = new Map<string, IpAllocationEntry>();
  const { hostAllocations, detectedBridges } = collectHostInterfacesInfo();

  // 1. Existing LXC containers (highest priority in reporting)
  for (const ct of containers) {
    if (excludeContainerName && ct.name === excludeContainerName) continue;
    const ip = stripCidr(ct.ipv4);
    if (ip && !usedMap.has(ip)) {
      usedMap.set(ip, {
        ip,
        source: 'lxc',
        owner: `Contêiner LXC "${ct.name}"`,
        bridge: ct.bridge,
      });
    }
  }

  // 2. Host server IPs
  for (const h of hostAllocations) {
    if (!usedMap.has(h.ip)) {
      usedMap.set(h.ip, h);
    }
  }

  // 3. Gateways of enabled pools
  for (const pool of pools) {
    if (!pool.enabled) continue;
    if (IPV4_REGEX.test(pool.gateway) && !usedMap.has(pool.gateway)) {
      usedMap.set(pool.gateway, {
        ip: pool.gateway,
        source: 'gateway',
        owner: `Gateway (${pool.name})`,
        bridge: pool.bridge,
      });
    }
  }

  const usedList = Array.from(usedMap.values()).sort(
    (a, b) => ipv4ToInt(a.ip) - ipv4ToInt(b.ip)
  );

  return { usedMap, usedList, detectedBridges };
}

function evaluatePoolStatus(
  pool: IpRangePool,
  globalUsedMap: Map<string, IpAllocationEntry>
): IpPoolRangeStatus {
  const startInt = ipv4ToInt(pool.startIp);
  const endInt = ipv4ToInt(pool.endIp);
  const reservedSet = new Set(pool.reservedIps);
  const availableIps: string[] = [];
  const allocations: IpAllocationEntry[] = [];
  let totalIps = 0;
  let usedCount = 0;
  let availableCount = 0;
  let availableTruncated = false;

  for (let current = startInt; current <= endInt; current += 1) {
    if (isNetworkOrBroadcast(current, pool.cidrPrefix)) {
      continue;
    }
    totalIps += 1;
    const ip = intToIpv4(current);
    const existing = globalUsedMap.get(ip);
    if (existing) {
      usedCount += 1;
      allocations.push(existing);
    } else if (ip === pool.gateway) {
      usedCount += 1;
      allocations.push({
        ip,
        source: 'gateway',
        owner: `Gateway (${pool.name})`,
        bridge: pool.bridge,
      });
    } else if (reservedSet.has(ip)) {
      usedCount += 1;
      allocations.push({
        ip,
        source: 'reserved',
        owner: 'IP reservado na faixa',
        bridge: pool.bridge,
      });
    } else {
      availableCount += 1;
      if (availableIps.length < MAX_RETURNED_AVAILABLE_IPS) {
        availableIps.push(ip);
      } else {
        availableTruncated = true;
      }
    }
  }

  return {
    ...pool,
    totalIps,
    usedCount,
    availableCount,
    availableIps,
    availableTruncated,
    allocations,
  };
}

export const ipPoolService = {
  getConfigFilePath(): string {
    return resolvePoolFilePath();
  },

  listPools(): IpRangePool[] {
    return readStoredPools();
  },

  getOverview(containers: LxcContainer[], excludeContainerName?: string): IpPoolOverviewResponse {
    const rawPools = readStoredPools();
    const { usedMap, usedList, detectedBridges } = collectUsedAllocations(
      containers,
      rawPools,
      excludeContainerName
    );
    const pools = rawPools.map((pool) => evaluatePoolStatus(pool, usedMap));
    const enabledPools = pools.filter((p) => p.enabled);

    const totalConfiguredIps = enabledPools.reduce((sum, p) => sum + p.totalIps, 0);
    const totalUsedIps = enabledPools.reduce((sum, p) => sum + p.usedCount, 0);
    const totalAvailableIps = enabledPools.reduce((sum, p) => sum + p.availableCount, 0);

    const firstWithFree = enabledPools.find((p) => p.availableIps.length > 0) ?? enabledPools[0] ?? null;
    const suggestedIpCidr =
      firstWithFree && firstWithFree.availableIps[0]
        ? `${firstWithFree.availableIps[0]}/${firstWithFree.cidrPrefix}`
        : null;

    return {
      pools,
      usedIps: usedList,
      totalConfiguredIps,
      totalUsedIps,
      totalAvailableIps,
      hasEnabledPools: enabledPools.length > 0,
      suggestedPoolId: firstWithFree?.id ?? null,
      suggestedIpCidr,
      detectedBridges,
      configFilePath: resolvePoolFilePath(),
    };
  },

  createPool(payload: UpsertIpRangePoolPayload): IpRangePool {
    const pools = readStoredPools();
    if (pools.length >= MAX_POOLS) {
      throw new IpPoolValidationError(`Limite máximo de ${MAX_POOLS} faixas de IP atingido.`);
    }
    const validated = validateUpsertPayload(payload);
    const now = new Date().toISOString();
    const created: IpRangePool = {
      id: crypto.randomUUID(),
      ...validated,
      createdAt: now,
      updatedAt: now,
    };
    pools.push(created);
    writeStoredPools(pools);
    return created;
  },

  updatePool(id: string, payload: UpsertIpRangePoolPayload): IpRangePool {
    const pools = readStoredPools();
    const idx = pools.findIndex((p) => p.id === id);
    if (idx === -1) {
      throw new IpPoolValidationError('Faixa de IP não encontrada.', 404);
    }
    const validated = validateUpsertPayload(payload);
    const updated: IpRangePool = {
      ...pools[idx],
      ...validated,
      updatedAt: new Date().toISOString(),
    };
    pools[idx] = updated;
    writeStoredPools(pools);
    return updated;
  },

  deletePool(id: string): void {
    const pools = readStoredPools();
    const next = pools.filter((p) => p.id !== id);
    if (next.length === pools.length) {
      throw new IpPoolValidationError('Faixa de IP não encontrada.', 404);
    }
    writeStoredPools(next);
  },

  /**
   * Finds the first unused IPv4/CIDR either from enabled pools or near a base IP/prefix.
   */
  suggestUnusedIp(
    containers: LxcContainer[],
    fallbackBaseIp: string,
    fallbackPrefix: number
  ): {
    bridge?: string;
    gateway?: string;
    dns?: string;
    suggestedIpCidr: string;
  } {
    const overview = this.getOverview(containers);
    const firstAvailablePool = overview.pools.find((p) => p.enabled && p.availableIps.length > 0);
    if (firstAvailablePool) {
      return {
        bridge: firstAvailablePool.bridge,
        gateway: firstAvailablePool.gateway,
        dns: firstAvailablePool.dns,
        suggestedIpCidr: `${firstAvailablePool.availableIps[0]}/${firstAvailablePool.cidrPrefix}`,
      };
    }

    const usedSet = new Set(overview.usedIps.map((item) => item.ip));
    const octets = fallbackBaseIp.split('.');
    if (octets.length === 4) {
      for (let last = 100; last <= 250; last += 1) {
        const candidate = `${octets[0]}.${octets[1]}.${octets[2]}.${last}`;
        if (!usedSet.has(candidate)) {
          return { suggestedIpCidr: `${candidate}/${fallbackPrefix}` };
        }
      }
      for (let last = 2; last < 100; last += 1) {
        const candidate = `${octets[0]}.${octets[1]}.${octets[2]}.${last}`;
        if (!usedSet.has(candidate)) {
          return { suggestedIpCidr: `${candidate}/${fallbackPrefix}` };
        }
      }
    }

    return { suggestedIpCidr: `${fallbackBaseIp}/${fallbackPrefix}` };
  },

  /**
   * Validates that a static IPv4/CIDR is NOT already in use (by any container, host, gateway,
   * or reservation) and, when enabled IP ranges are configured, belongs to one of those ranges.
   */
  assertIpAvailableForContainer(
    ipv4Cidr: string,
    containers: LxcContainer[],
    options?: { excludeContainerName?: string; bridge?: string }
  ): void {
    const ip = stripCidr(ipv4Cidr);
    if (!ip) {
      throw new IpPoolValidationError('Endereço IPv4/CIDR inválido.');
    }
    const prefixStr = ipv4Cidr.split('/')[1];
    const prefix = Number(prefixStr);
    const rawPools = readStoredPools();
    const { usedMap } = collectUsedAllocations(
      containers,
      rawPools,
      options?.excludeContainerName
    );

    const collision = usedMap.get(ip);
    if (collision) {
      throw new IpPoolValidationError(
        `O endereço IP "${ip}" já está em uso por ${collision.owner}. Selecione um IP disponível.`,
        409
      );
    }

    const enabledPools = rawPools.filter((p) => p.enabled);
    if (enabledPools.length === 0) {
      return;
    }

    const ipInt = ipv4ToInt(ip);
    const matchingPool = enabledPools.find((pool) => {
      const startInt = ipv4ToInt(pool.startIp);
      const endInt = ipv4ToInt(pool.endIp);
      return ipInt >= startInt && ipInt <= endInt;
    });

    if (!matchingPool) {
      const rangeSummary = enabledPools
        .map((p) => `${p.startIp}–${p.endIp}/${p.cidrPrefix}`)
        .join(', ');
      throw new IpPoolValidationError(
        `O endereço IP "${ip}" está fora das faixas utilizáveis cadastradas (${rangeSummary}). Escolha um IP livre dentro de uma faixa ativa.`,
        400
      );
    }

    if (Number.isInteger(prefix) && prefix !== matchingPool.cidrPrefix) {
      throw new IpPoolValidationError(
        `O prefixo /${prefix} não corresponde à faixa "${matchingPool.name}" (esperado /${matchingPool.cidrPrefix}).`,
        400
      );
    }

    if (isNetworkOrBroadcast(ipInt, matchingPool.cidrPrefix)) {
      throw new IpPoolValidationError(
        `O endereço IP "${ip}" é endereço de rede ou broadcast na sub-rede /${matchingPool.cidrPrefix}.`,
        400
      );
    }

    if (matchingPool.reservedIps.includes(ip)) {
      throw new IpPoolValidationError(
        `O endereço IP "${ip}" está marcado como reservado na faixa "${matchingPool.name}". Escolha outro IP disponível.`,
        409
      );
    }
  },
};
