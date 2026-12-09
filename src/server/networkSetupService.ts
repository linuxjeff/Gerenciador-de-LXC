import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type {
  BridgeAddressMode,
  DefaultLxcNetworkDriver,
  HostNicConfig,
  HostNicMode,
  LinuxBridgeConfig,
  MacvlanMode,
  NetworkDriverSetupConfig,
  NetworkSetupOverviewResponse,
  NetworkValidationReport,
} from '../types/lxc.ts';
import { systemLogService } from './systemLogService.ts';

const execFileAsync = promisify(execFile);

const IFACE_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,14}$/;
const DOCKER_NET_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/;
const IPV4_REGEX =
  /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const IPV4_CIDR_REGEX =
  /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\/(?:[1-9]|[12]\d|3[0-2])$/;
const ALLOWED_MACVLAN_MODES = new Set<MacvlanMode>(['bridge', 'vepa', 'private', 'passthru']);
const ALLOWED_LXC_DRIVERS = new Set<DefaultLxcNetworkDriver>(['bridge', 'macvlan']);
const ALLOWED_HOST_NIC_MODES = new Set<HostNicMode>([
  'static',
  'dhcp',
  'manual',
  'bridge-port',
  'disabled',
]);
const ALLOWED_BRIDGE_ADDRESS_MODES = new Set<BridgeAddressMode>(['static', 'dhcp', 'manual']);

const SYSTEM_SBIN_PATHS = [
  '/usr/local/sbin',
  '/usr/local/bin',
  '/usr/sbin',
  '/usr/bin',
  '/sbin',
  '/bin',
];

export class NetworkSetupValidationError extends Error {
  statusCode: number;

  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = 'NetworkSetupValidationError';
    this.statusCode = statusCode;
  }
}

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

function resolveConfigFilePath(): string {
  const custom = process.env.LXC_NETWORK_SETUP_FILE?.trim();
  if (custom) {
    return path.resolve(custom);
  }
  if (fs.existsSync('/etc/gerenciador-lxc')) {
    return '/etc/gerenciador-lxc/network-setup.json';
  }
  return path.resolve(process.cwd(), '.lxc-network-setup.json');
}

function resolveReportFilePath(): string {
  const custom = process.env.LXC_NETWORK_REPORT_FILE?.trim();
  if (custom) {
    return path.resolve(custom);
  }
  if (fs.existsSync('/etc/gerenciador-lxc')) {
    return '/etc/gerenciador-lxc/network-validation.json';
  }
  return path.resolve(process.cwd(), '.lxc-network-validation.json');
}

function resolveScriptPath(): string {
  const envCustom = process.env.LXC_NETWORK_SCRIPT_PATH?.trim();
  if (envCustom && fs.existsSync(envCustom)) {
    return path.resolve(envCustom);
  }

  const currentFileDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(currentFileDir, 'scripts', 'setup-network.py'),
    '/opt/gerenciador-lxc/scripts/setup-network.py',
    path.resolve(process.cwd(), 'packaging', 'deb', 'scripts', 'setup-network.py'),
    path.resolve(currentFileDir, '..', '..', 'packaging', 'deb', 'scripts', 'setup-network.py'),
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  return '/opt/gerenciador-lxc/scripts/setup-network.py';
}

function atomicWriteJson(filePath: string, payload: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tempPath, `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: 'utf-8',
    mode: 0o600,
  });
  try {
    fs.chmodSync(tempPath, 0o600);
  } catch {
    // ignore chmod error on non-POSIX FS
  }
  fs.renameSync(tempPath, filePath);
}

function assertIface(value: unknown, fieldLabel: string): string {
  const str = typeof value === 'string' ? value.trim() : '';
  if (!IFACE_REGEX.test(str) || str.includes('..') || str === 'lo') {
    throw new NetworkSetupValidationError(
      `${fieldLabel} inválido ("${str || 'vazio'}"). Use até 15 caracteres alfanuméricos, hífen, ponto ou sublinhado (exceto "lo").`
    );
  }
  return str;
}

function assertDockerNetName(value: unknown, fieldLabel: string): string {
  const str = typeof value === 'string' ? value.trim() : '';
  if (!DOCKER_NET_REGEX.test(str)) {
    throw new NetworkSetupValidationError(
      `${fieldLabel} inválido ("${str || 'vazio'}"). Use letras, números, ponto, hífen ou sublinhado (até 63 caracteres).`
    );
  }
  return str;
}

function assertOptionalIpv4(value: unknown, fieldLabel: string): string {
  const str = typeof value === 'string' ? value.trim() : '';
  if (!str) return '';
  if (!IPV4_REGEX.test(str)) {
    throw new NetworkSetupValidationError(`${fieldLabel} deve ser um IPv4 válido (ex.: 10.0.0.1).`);
  }
  return str;
}

function assertRequiredIpv4(value: unknown, fieldLabel: string): string {
  const str = assertOptionalIpv4(value, fieldLabel);
  if (!str) {
    throw new NetworkSetupValidationError(`${fieldLabel} é obrigatório.`);
  }
  return str;
}

function assertOptionalDnsList(value: unknown, fieldLabel: string): string {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return '';
  const tokens = raw.split(/[\s,;]+/).filter(Boolean);
  const unique: string[] = [];
  for (const token of tokens) {
    if (!IPV4_REGEX.test(token)) {
      throw new NetworkSetupValidationError(
        `${fieldLabel} inválido ("${token}"). Informe um ou mais IPv4 separados por espaço (ex.: 1.1.1.1 8.8.8.8).`
      );
    }
    if (!unique.includes(token)) unique.push(token);
  }
  return unique.join(' ');
}

function assertOptionalCidr(value: unknown, fieldLabel: string): string {
  const str = typeof value === 'string' ? value.trim() : '';
  if (!str) return '';
  if (!IPV4_CIDR_REGEX.test(str)) {
    throw new NetworkSetupValidationError(
      `${fieldLabel} deve estar no formato IPv4/CIDR (ex.: 10.0.5.0/16).`
    );
  }
  return str;
}

function assertRequiredCidr(value: unknown, fieldLabel: string): string {
  const str = assertOptionalCidr(value, fieldLabel);
  if (!str) {
    throw new NetworkSetupValidationError(`${fieldLabel} é obrigatório (ex.: 10.0.0.0/16).`);
  }
  return str;
}

function assertOptionalMtu(value: unknown, fieldLabel: string): number | null {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  if (!Number.isInteger(num) || num < 576 || num > 9000) {
    throw new NetworkSetupValidationError(`${fieldLabel} deve ser um inteiro entre 576 e 9000.`);
  }
  return num;
}

function sanitizeDescription(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 80);
}

function validateBridgesList(rawList: unknown): LinuxBridgeConfig[] {
  if (!Array.isArray(rawList)) return [];
  const bridges: LinuxBridgeConfig[] = [];
  const seenNames = new Set<string>();
  const portOwner = new Map<string, string>();

  for (const rawItem of rawList) {
    if (!rawItem || typeof rawItem !== 'object') {
      throw new NetworkSetupValidationError('Entrada de bridge Linux inválida.');
    }
    const item = rawItem as Record<string, unknown>;
    const name = assertIface(item.name, 'Nome da bridge');
    if (seenNames.has(name)) {
      throw new NetworkSetupValidationError(`Nome de bridge duplicado: "${name}".`);
    }
    seenNames.add(name);

    const addressMode = String(item.addressMode ?? 'static').trim().toLowerCase() as BridgeAddressMode;
    if (!ALLOWED_BRIDGE_ADDRESS_MODES.has(addressMode)) {
      throw new NetworkSetupValidationError(
        `Modo de endereçamento inválido na bridge "${name}". Use static, dhcp ou manual.`
      );
    }

    const rawPorts = Array.isArray(item.ports) ? item.ports : [];
    const ports: string[] = [];
    for (const rawPort of rawPorts) {
      const port = assertIface(rawPort, `Porta da bridge ${name}`);
      if (port === name) {
        throw new NetworkSetupValidationError(`A bridge "${name}" não pode ser porta de si mesma.`);
      }
      if (!ports.includes(port)) {
        const existingOwner = portOwner.get(port);
        if (existingOwner && existingOwner !== name && Boolean(item.enabled ?? true)) {
          throw new NetworkSetupValidationError(
            `A placa "${port}" está vinculada simultaneamente às bridges "${existingOwner}" e "${name}". Vincule cada placa a apenas uma bridge.`
          );
        }
        if (Boolean(item.enabled ?? true)) {
          portOwner.set(port, name);
        }
        ports.push(port);
      }
    }

    const ipv4Cidr = assertOptionalCidr(item.ipv4Cidr ?? '', `IPv4/CIDR da bridge ${name}`);
    if (addressMode === 'static' && Boolean(item.enabled ?? true) && !ipv4Cidr) {
      throw new NetworkSetupValidationError(
        `A bridge "${name}" em modo estático requer um endereço IPv4/CIDR (ex.: 10.0.5.0/16).`
      );
    }
    const gateway = assertOptionalIpv4(item.gateway ?? '', `Gateway da bridge ${name}`);
    const dns = assertOptionalDnsList(item.dns ?? '', `DNS da bridge ${name}`);

    const forwardDelay = Number(item.forwardDelay ?? 0);
    if (!Number.isInteger(forwardDelay) || forwardDelay < 0 || forwardDelay > 30) {
      throw new NetworkSetupValidationError(
        `Forward delay da bridge "${name}" deve ser um inteiro entre 0 e 30.`
      );
    }

    const maxwait = Number(item.maxwait ?? 0);
    if (!Number.isInteger(maxwait) || maxwait < 0 || maxwait > 30) {
      throw new NetworkSetupValidationError(
        `bridge_maxwait da bridge "${name}" deve ser um inteiro entre 0 e 30.`
      );
    }

    bridges.push({
      name,
      enabled: Boolean(item.enabled ?? true),
      autoStart: Boolean(item.autoStart ?? true),
      ports,
      addressMode,
      ipv4Cidr: addressMode === 'static' ? ipv4Cidr : '',
      gateway: addressMode === 'static' ? gateway : '',
      dns: addressMode === 'static' ? dns : '',
      stp: Boolean(item.stp ?? false),
      forwardDelay,
      maxwait,
      mtu: assertOptionalMtu(item.mtu, `MTU da bridge ${name}`),
      description: sanitizeDescription(item.description),
    });
  }

  return bridges;
}

function validateHostInterfacesList(
  rawList: unknown,
  bridges: LinuxBridgeConfig[]
): HostNicConfig[] {
  if (!Array.isArray(rawList)) return [];
  const nics: HostNicConfig[] = [];
  const seenNames = new Set<string>();
  const bridgeNames = new Set(bridges.map((b) => b.name));

  for (const rawItem of rawList) {
    if (!rawItem || typeof rawItem !== 'object') {
      throw new NetworkSetupValidationError('Entrada de placa de rede inválida.');
    }
    const item = rawItem as Record<string, unknown>;
    const name = assertIface(item.name, 'Nome da placa de rede');
    if (seenNames.has(name)) {
      throw new NetworkSetupValidationError(`Placa de rede duplicada na configuração: "${name}".`);
    }
    seenNames.add(name);

    const mode = String(item.mode ?? 'manual').trim().toLowerCase() as HostNicMode;
    if (!ALLOWED_HOST_NIC_MODES.has(mode)) {
      throw new NetworkSetupValidationError(
        `Modo inválido na placa "${name}". Use static, dhcp, manual, bridge-port ou disabled.`
      );
    }

    let bridgeName = '';
    if (mode === 'bridge-port') {
      bridgeName = assertIface(item.bridgeName, `Bridge de destino da placa ${name}`);
      if (bridges.length > 0 && !bridgeNames.has(bridgeName)) {
        throw new NetworkSetupValidationError(
          `A placa "${name}" aponta para a bridge "${bridgeName}", que não existe na lista de bridges.`
        );
      }
    }

    const ipv4Cidr =
      mode === 'static'
        ? assertRequiredCidr(item.ipv4Cidr ?? '', `IPv4/CIDR da placa ${name}`)
        : '';
    const gateway =
      mode === 'static' ? assertOptionalIpv4(item.gateway ?? '', `Gateway da placa ${name}`) : '';
    const dns =
      mode === 'static' ? assertOptionalDnsList(item.dns ?? '', `DNS da placa ${name}`) : '';

    nics.push({
      name,
      mode,
      autoStart: mode === 'disabled' ? false : Boolean(item.autoStart ?? true),
      ipv4Cidr,
      gateway,
      dns,
      mtu: assertOptionalMtu(item.mtu, `MTU da placa ${name}`),
      bridgeName,
      description: sanitizeDescription(item.description),
    });
  }

  return nics;
}

function validateConfigPayload(raw: unknown): NetworkDriverSetupConfig {
  if (!raw || typeof raw !== 'object') {
    throw new NetworkSetupValidationError('Payload de configuração de rede inválido.');
  }
  const obj = raw as Record<string, unknown>;
  const rawBridge = (obj.bridge && typeof obj.bridge === 'object'
    ? obj.bridge
    : {}) as Record<string, unknown>;
  const rawMacvlan = (obj.macvlan && typeof obj.macvlan === 'object'
    ? obj.macvlan
    : {}) as Record<string, unknown>;

  const defaultLxcDriverRaw = String(obj.defaultLxcDriver ?? 'bridge').trim().toLowerCase() as DefaultLxcNetworkDriver;
  if (!ALLOWED_LXC_DRIVERS.has(defaultLxcDriverRaw)) {
    throw new NetworkSetupValidationError('Driver padrão LXC inválido. Escolha "bridge" ou "macvlan".');
  }

  const macvlanModeRaw = String(rawMacvlan.mode ?? 'bridge').trim().toLowerCase() as MacvlanMode;
  if (!ALLOWED_MACVLAN_MODES.has(macvlanModeRaw)) {
    throw new NetworkSetupValidationError(
      'Modo Macvlan inválido. Opções válidas: bridge, vepa, private ou passthru.'
    );
  }

  const forwardDelayNum = Number(rawBridge.forwardDelay ?? 0);
  if (!Number.isInteger(forwardDelayNum) || forwardDelayNum < 0 || forwardDelayNum > 30) {
    throw new NetworkSetupValidationError('Forward delay da bridge deve ser um número inteiro entre 0 e 30.');
  }

  const validatedBridges = Array.isArray(obj.bridges) ? validateBridgesList(obj.bridges) : undefined;
  const validatedHostInterfaces = Array.isArray(obj.hostInterfaces)
    ? validateHostInterfacesList(obj.hostInterfaces, validatedBridges ?? [])
    : undefined;

  // Keep bridge ports & hostInterfaces synchronized when both are supplied
  if (validatedBridges && validatedHostInterfaces) {
    const bridgeMap = new Map(validatedBridges.map((b) => [b.name, b]));
    for (const nic of validatedHostInterfaces) {
      if (nic.mode === 'bridge-port' && nic.bridgeName) {
        const target = bridgeMap.get(nic.bridgeName);
        if (target && !target.ports.includes(nic.name)) {
          target.ports.push(nic.name);
        }
      } else {
        for (const brItem of validatedBridges) {
          brItem.ports = brItem.ports.filter((p) => p !== nic.name);
        }
      }
    }
  }

  const primaryBridgeFromList =
    validatedBridges?.find((b) => b.enabled && b.name === String(rawBridge.name ?? '')) ??
    validatedBridges?.find((b) => b.enabled);

  const bridgeName = assertIface(
    primaryBridgeFromList?.name ?? rawBridge.name ?? 'br0',
    'Nome da bridge'
  );
  const uplinkInterface = assertIface(
    primaryBridgeFromList?.ports[0] ?? rawBridge.uplinkInterface ?? 'eth0',
    'Interface uplink da bridge'
  );
  const parentInterface = assertIface(
    rawMacvlan.parentInterface ?? uplinkInterface,
    'Interface pai do Macvlan'
  );
  const hostShimName = assertIface(rawMacvlan.hostShimName ?? 'macvlan-host', 'Nome do shim Macvlan');

  if (hostShimName === parentInterface || hostShimName === bridgeName) {
    throw new NetworkSetupValidationError(
      'O nome da interface shim Macvlan não pode ser igual à interface pai nem à bridge.'
    );
  }

  const bridgeGateway = assertRequiredIpv4(
    primaryBridgeFromList?.gateway || rawBridge.gateway || '10.0.0.1',
    'Gateway da bridge'
  );
  const bridgeDns =
    assertOptionalDnsList(
      primaryBridgeFromList?.dns || rawBridge.dns || '1.1.1.1 8.8.8.8',
      'DNS da bridge'
    ) || '1.1.1.1 8.8.8.8';
  const macvlanGateway = assertRequiredIpv4(rawMacvlan.gateway ?? bridgeGateway, 'Gateway do Macvlan');

  return {
    schemaVersion: 1,
    defaultLxcDriver: defaultLxcDriverRaw,
    bridge: {
      enabled: Boolean(rawBridge.enabled ?? true),
      name: bridgeName,
      uplinkInterface,
      ipv4Cidr: assertOptionalCidr(
        primaryBridgeFromList?.addressMode === 'static'
          ? primaryBridgeFromList.ipv4Cidr
          : (rawBridge.ipv4Cidr ?? ''),
        'IPv4/CIDR da bridge'
      ),
      gateway: bridgeGateway,
      dns: bridgeDns,
      stp: Boolean(primaryBridgeFromList?.stp ?? rawBridge.stp ?? false),
      forwardDelay: primaryBridgeFromList?.forwardDelay ?? forwardDelayNum,
      migrateUplink: Boolean(rawBridge.migrateUplink ?? true),
      persistConfig: Boolean(rawBridge.persistConfig ?? true),
      dockerBridgeName: assertDockerNetName(
        rawBridge.dockerBridgeName ?? 'lxc-bridge',
        'Nome da rede Docker bridge'
      ),
      dockerBridgeSubnet: assertRequiredCidr(
        rawBridge.dockerBridgeSubnet ?? '172.26.0.0/24',
        'Sub-rede Docker bridge'
      ),
      dockerBridgeGateway: assertRequiredIpv4(
        rawBridge.dockerBridgeGateway ?? '172.26.0.1',
        'Gateway Docker bridge'
      ),
    },
    macvlan: {
      enabled: Boolean(rawMacvlan.enabled ?? true),
      parentInterface,
      mode: macvlanModeRaw,
      hostShimEnabled: Boolean(rawMacvlan.hostShimEnabled ?? false),
      hostShimName,
      hostShimIpCidr: assertOptionalCidr(rawMacvlan.hostShimIpCidr ?? '', 'IPv4/CIDR do shim Macvlan'),
      dockerMacvlanEnabled: Boolean(rawMacvlan.dockerMacvlanEnabled ?? true),
      dockerMacvlanName: assertDockerNetName(
        rawMacvlan.dockerMacvlanName ?? 'lxc-macvlan',
        'Nome da rede Docker Macvlan'
      ),
      subnet: assertRequiredCidr(rawMacvlan.subnet ?? '10.0.0.0/16', 'Sub-rede Macvlan'),
      gateway: macvlanGateway,
      ipRange: assertOptionalCidr(rawMacvlan.ipRange ?? '', 'Faixa IP Docker Macvlan'),
      auxHostIp: assertOptionalIpv4(rawMacvlan.auxHostIp ?? '', 'IP auxiliar reservado do host'),
    },
    hostInterfaces: validatedHostInterfaces,
    bridges: validatedBridges,
    applyHostInterfaces: Boolean(obj.applyHostInterfaces ?? false),
    updateLxcDefaultConf: Boolean(obj.updateLxcDefaultConf ?? true),
    updatedAt: new Date().toISOString(),
  };
}

async function runPythonScript(
  mode: 'validate' | 'apply',
  options?: { migrateUplink?: boolean; applyHostInterfaces?: boolean }
): Promise<{ config: NetworkDriverSetupConfig; report: NetworkValidationReport }> {
  const scriptPath = resolveScriptPath();
  const configPath = resolveConfigFilePath();
  const reportPath = resolveReportFilePath();

  if (!fs.existsSync(scriptPath)) {
    throw new NetworkSetupValidationError(
      `Script de rede não encontrado em ${scriptPath}.`,
      500
    );
  }

  const args = [
    scriptPath,
    '--mode',
    mode,
    '--config',
    configPath,
    '--report',
    reportPath,
    '--json',
  ];
  if (mode === 'apply' && options?.migrateUplink) {
    args.push('--migrate-uplink');
  }
  if (mode === 'apply' && options?.applyHostInterfaces) {
    args.push('--apply-host-interfaces');
  }

  try {
    const { stdout } = await execFileAsync('python3', args, {
      env: getSystemExecEnv(),
      timeout: 35000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const parsed = JSON.parse(stdout) as {
      config: NetworkDriverSetupConfig;
      report: NetworkValidationReport;
    };
    return parsed;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new NetworkSetupValidationError(
      `Falha ao executar o script de rede (${mode}): ${message}`,
      500
    );
  }
}

export const networkSetupService = {
  getScriptPath(): string {
    return resolveScriptPath();
  },

  getConfigFilePath(): string {
    return resolveConfigFilePath();
  },

  async getOverview(): Promise<NetworkSetupOverviewResponse> {
    const { config, report } = await runPythonScript('validate');
    return {
      config,
      report,
      scriptPath: resolveScriptPath(),
      configFilePath: resolveConfigFilePath(),
    };
  },

  async saveConfig(payload: unknown): Promise<NetworkSetupOverviewResponse> {
    const validated = validateConfigPayload(payload);
    const configPath = resolveConfigFilePath();
    atomicWriteJson(configPath, validated);

    const nicCount = validated.hostInterfaces?.length ?? 0;
    const bridgeCount = validated.bridges?.length ?? 1;
    systemLogService.record({
      level: 'info',
      category: 'system',
      source: 'networkSetupService.saveConfig',
      message: `Configuração de rede salva (${nicCount} placa(s), ${bridgeCount} bridge(s), driver padrão: ${validated.defaultLxcDriver}, bridge principal: ${validated.bridge.name}).`,
    });

    const { config, report } = await runPythonScript('validate');
    return {
      config,
      report,
      scriptPath: resolveScriptPath(),
      configFilePath: configPath,
    };
  },

  async validate(): Promise<NetworkSetupOverviewResponse> {
    const { config, report } = await runPythonScript('validate');
    systemLogService.record({
      level: report.overallStatus === 'error' ? 'warn' : 'info',
      category: 'system',
      source: 'networkSetupService.validate',
      message: `Validação de placas e redes concluída em ${os.hostname()}: status=${report.overallStatus} (${report.checks.filter((c) => c.status === 'ok').length}/${report.checks.length} OK).`,
    });
    return {
      config,
      report,
      scriptPath: resolveScriptPath(),
      configFilePath: resolveConfigFilePath(),
    };
  },

  async apply(payload?: unknown): Promise<NetworkSetupOverviewResponse> {
    const configPath = resolveConfigFilePath();
    let migrateUplink = false;
    let applyHostInterfaces = false;

    if (payload && typeof payload === 'object' && 'bridge' in (payload as Record<string, unknown>)) {
      const validated = validateConfigPayload(payload);
      atomicWriteJson(configPath, validated);
      migrateUplink = validated.bridge.migrateUplink;
      applyHostInterfaces = Boolean(
        validated.applyHostInterfaces ||
          (validated.hostInterfaces && validated.hostInterfaces.length > 0) ||
          (validated.bridges && validated.bridges.length > 0)
      );
    } else if (payload && typeof payload === 'object') {
      const p = payload as Record<string, unknown>;
      if ('migrateUplink' in p) migrateUplink = Boolean(p.migrateUplink);
      if ('applyHostInterfaces' in p) applyHostInterfaces = Boolean(p.applyHostInterfaces);
    }

    const { config, report } = await runPythonScript('apply', {
      migrateUplink,
      applyHostInterfaces,
    });

    systemLogService.record({
      level: report.overallStatus === 'error' ? 'warn' : 'info',
      category: 'system',
      source: 'networkSetupService.apply',
      message: `Provisionamento de rede aplicado (${report.actions.length} ação(ões), modo=${applyHostInterfaces ? 'multi-placa' : 'bridge'}, status=${report.overallStatus}).`,
      details: report.actions.length > 0 ? { actions: report.actions } : undefined,
    });

    return {
      config,
      report,
      scriptPath: resolveScriptPath(),
      configFilePath: configPath,
    };
  },
};
