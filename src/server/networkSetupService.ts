import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type {
  DefaultLxcNetworkDriver,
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
  if (!IFACE_REGEX.test(str) || str.includes('..')) {
    throw new NetworkSetupValidationError(
      `${fieldLabel} inválido ("${str || 'vazio'}"). Use até 15 caracteres alfanuméricos, hífen, ponto ou sublinhado.`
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

  const bridgeName = assertIface(rawBridge.name ?? 'br0', 'Nome da bridge');
  const uplinkInterface = assertIface(rawBridge.uplinkInterface ?? 'eth0', 'Interface uplink da bridge');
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

  const bridgeGateway = assertRequiredIpv4(rawBridge.gateway ?? '10.0.0.1', 'Gateway da bridge');
  const bridgeDns = assertOptionalIpv4(rawBridge.dns ?? bridgeGateway, 'DNS da bridge') || bridgeGateway;
  const macvlanGateway = assertRequiredIpv4(rawMacvlan.gateway ?? bridgeGateway, 'Gateway do Macvlan');

  return {
    schemaVersion: 1,
    defaultLxcDriver: defaultLxcDriverRaw,
    bridge: {
      enabled: Boolean(rawBridge.enabled ?? true),
      name: bridgeName,
      uplinkInterface,
      ipv4Cidr: assertOptionalCidr(rawBridge.ipv4Cidr ?? '', 'IPv4/CIDR da bridge'),
      gateway: bridgeGateway,
      dns: bridgeDns,
      stp: Boolean(rawBridge.stp ?? false),
      forwardDelay: forwardDelayNum,
      migrateUplink: Boolean(rawBridge.migrateUplink ?? false),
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
    updateLxcDefaultConf: Boolean(obj.updateLxcDefaultConf ?? true),
    updatedAt: new Date().toISOString(),
  };
}

async function runPythonScript(
  mode: 'validate' | 'apply',
  options?: { migrateUplink?: boolean }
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

  try {
    const { stdout } = await execFileAsync('python3', args, {
      env: getSystemExecEnv(),
      timeout: 30000,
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

    systemLogService.record({
      level: 'info',
      category: 'system',
      source: 'networkSetupService.saveConfig',
      message: `Configuração de rede salva (driver padrão: ${validated.defaultLxcDriver}, bridge: ${validated.bridge.name}, macvlan pai: ${validated.macvlan.parentInterface}).`,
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
      message: `Validação de rede Bridge & Macvlan concluída em ${os.hostname()}: status=${report.overallStatus} (${report.checks.filter((c) => c.status === 'ok').length}/${report.checks.length} OK).`,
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

    if (payload && typeof payload === 'object' && 'bridge' in (payload as Record<string, unknown>)) {
      const validated = validateConfigPayload(payload);
      atomicWriteJson(configPath, validated);
      migrateUplink = validated.bridge.migrateUplink;
    } else if (payload && typeof payload === 'object' && 'migrateUplink' in (payload as Record<string, unknown>)) {
      migrateUplink = Boolean((payload as Record<string, unknown>).migrateUplink);
    }

    const { config, report } = await runPythonScript('apply', { migrateUplink });

    systemLogService.record({
      level: report.overallStatus === 'error' ? 'warn' : 'info',
      category: 'system',
      source: 'networkSetupService.apply',
      message: `Provisionamento Bridge & Macvlan aplicado (${report.actions.length} ação(ões), status=${report.overallStatus}).`,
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
