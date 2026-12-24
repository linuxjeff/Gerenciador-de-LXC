import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  ApplyUfwPresetPayload,
  CreateUfwRulePayload,
  ToggleUfwPayload,
  UfwAction,
  UfwDefaultPolicy,
  UfwDefaults,
  UfwDirection,
  UfwLoggingLevel,
  UfwProtocol,
  UfwRule,
  UfwStatusResponse,
} from '../types/lxc.ts';
import { firewallService } from './firewallService.ts';
import { tlsService } from './tlsService.ts';

const execFileAsync = promisify(execFile);

const ALLOWED_ACTIONS = new Set<UfwAction>(['allow', 'deny', 'reject', 'limit']);
const ALLOWED_DIRECTIONS = new Set<UfwDirection>(['in', 'out', 'route']);
const ALLOWED_PROTOCOLS = new Set<UfwProtocol>(['any', 'tcp', 'udp']);
const ALLOWED_DEFAULT_POLICIES = new Set<UfwDefaultPolicy>(['allow', 'deny', 'reject']);
const ALLOWED_LOGGING_LEVELS = new Set<UfwLoggingLevel>(['off', 'low', 'medium', 'high', 'full']);
const ALLOWED_PRESETS = new Set<ApplyUfwPresetPayload['preset']>([
  'ssh',
  'ssh-limit',
  'panel-web',
  'dns-mdns',
]);

const IPV4_OR_CIDR_REGEX =
  /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\/(?:[0-9]|[12]\d|3[0-2]))?$/;
const IPV6_OR_CIDR_REGEX =
  /^[0-9a-fA-F:]+(?:\/(?:[0-9]|[1-9]\d|1[01]\d|12[0-8]))?$/;
const INTERFACE_NAME_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,14}$/;
const SAFE_DELETE_TOKEN_REGEX = /^[a-zA-Z0-9._:/+-]{1,64}$/;

interface SandboxUfwRule {
  id: string;
  action: UfwAction;
  direction: UfwDirection;
  protocol: UfwProtocol;
  port: string;
  from: string;
  to: string;
  interfaceName: string;
  comment: string;
}

interface SandboxUfwStore {
  schemaVersion: 1;
  active: boolean;
  logging: UfwLoggingLevel;
  defaults: UfwDefaults;
  rules: SandboxUfwRule[];
}

export class UfwValidationError extends Error {
  statusCode: number;

  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = 'UfwValidationError';
    this.statusCode = statusCode;
  }
}

function getSystemExecEnv(): NodeJS.ProcessEnv {
  const basePath = process.env.PATH ?? '';
  const extraPaths = ['/usr/local/sbin', '/usr/sbin', '/sbin', '/usr/local/bin', '/usr/bin', '/bin'];
  const merged = Array.from(new Set([...extraPaths, ...basePath.split(':').filter(Boolean)])).join(':');
  return {
    ...process.env,
    PATH: merged,
    LC_ALL: 'C',
    LANG: 'C',
  };
}

function resolveUfwBin(): string {
  for (const candidate of ['/usr/sbin/ufw', '/sbin/ufw', '/usr/bin/ufw']) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return 'ufw';
}

function resolveSandboxFilePath(): string {
  const custom = process.env.LXC_UFW_SANDBOX_FILE?.trim();
  if (custom) {
    return path.resolve(custom);
  }
  return path.resolve(process.cwd(), '.lxc-ufw-sandbox.json');
}

function getPanelPorts(): UfwStatusResponse['panelPorts'] {
  try {
    const tls = tlsService.getStatus();
    return {
      httpPort: tls.httpPort,
      httpsPort: tls.httpsPort,
      httpsEnabled: tls.httpsEnabled,
    };
  } catch {
    return {
      httpPort: Number(process.env.LXC_PANEL_PORT || 80) || 80,
      httpsPort: Number(process.env.LXC_HTTPS_PORT || 443) || 443,
      httpsEnabled: false,
    };
  }
}

function isValidIpv6(value: string): boolean {
  if (!value.includes(':')) return false;
  if (!IPV6_OR_CIDR_REGEX.test(value)) return false;
  const [addr] = value.split('/');
  if (!addr || addr.includes(':::')) return false;
  const doubleColons = addr.match(/::/g);
  if (doubleColons && doubleColons.length > 1) return false;
  return true;
}

function validateAddress(raw: unknown, fieldLabel: string): string {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value || value === '*' || value.toLowerCase() === 'any' || value === '0.0.0.0/0') {
    return 'any';
  }
  if (value.startsWith('-')) {
    throw new UfwValidationError(`${fieldLabel} inválido.`, 400);
  }
  if (IPV4_OR_CIDR_REGEX.test(value) || isValidIpv6(value)) {
    return value;
  }
  throw new UfwValidationError(
    `${fieldLabel} inválido. Use "any", IPv4/CIDR (ex: 192.168.1.0/24) ou IPv6/CIDR.`,
    400
  );
}

function validatePort(raw: unknown, protocol: UfwProtocol): string {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) {
    return '';
  }
  if (value.startsWith('-')) {
    throw new UfwValidationError('Porta inválida.', 400);
  }
  if (value.includes(':')) {
    const parts = value.split(':');
    if (parts.length !== 2) {
      throw new UfwValidationError(
        'Intervalo de portas inválido. Use inicio:fim (ex: 8000:8080).',
        400
      );
    }
    const start = Number(parts[0]);
    const end = Number(parts[1]);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end > 65535 || start >= end) {
      throw new UfwValidationError(
        'Intervalo de portas inválido (1 a 65535, com porta inicial menor que a final).',
        400
      );
    }
    if (protocol === 'any') {
      throw new UfwValidationError(
        'Intervalo de portas no UFW exige protocolo explícito (TCP ou UDP).',
        400
      );
    }
    return `${start}:${end}`;
  }

  const single = Number(value);
  if (!Number.isInteger(single) || single < 1 || single > 65535) {
    throw new UfwValidationError('Porta inválida. Informe um número entre 1 e 65535.', 400);
  }
  return String(single);
}

function validateInterface(raw: unknown): string {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) return '';
  if (!INTERFACE_NAME_REGEX.test(value)) {
    throw new UfwValidationError(
      'Nome de interface inválido (use ex: eth0, ens18, br0).',
      400
    );
  }
  return value;
}

function sanitizeComment(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[^a-zA-Z0-9 .,:_/@()+-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 64);
}

function validateCreatePayload(payload: CreateUfwRulePayload): {
  action: UfwAction;
  direction: UfwDirection;
  protocol: UfwProtocol;
  port: string;
  from: string;
  to: string;
  interfaceName: string;
  comment: string;
} {
  const action = payload?.action;
  const direction = payload?.direction;
  const protocol = payload?.protocol;

  if (!ALLOWED_ACTIONS.has(action)) {
    throw new UfwValidationError('Ação UFW inválida (use allow, deny, reject ou limit).', 400);
  }
  if (!ALLOWED_DIRECTIONS.has(direction)) {
    throw new UfwValidationError('Direção UFW inválida (use in, out ou route).', 400);
  }
  if (!ALLOWED_PROTOCOLS.has(protocol)) {
    throw new UfwValidationError('Protocolo UFW inválido (use any, tcp ou udp).', 400);
  }

  const port = validatePort(payload?.port, protocol);
  const from = validateAddress(payload?.from, 'Endereço de origem');
  const to = validateAddress(payload?.to, 'Endereço de destino');
  const interfaceName = validateInterface(payload?.interfaceName);
  const comment = sanitizeComment(payload?.comment);

  if (!port && from === 'any' && to === 'any' && !interfaceName) {
    throw new UfwValidationError(
      'Informe ao menos uma porta, endereço de origem/destino ou interface para criar a regra UFW.',
      400
    );
  }

  return { action, direction, protocol, port, from, to, interfaceName, comment };
}

function buildUfwAddArgs(rule: {
  action: UfwAction;
  direction: UfwDirection;
  protocol: UfwProtocol;
  port: string;
  from: string;
  to: string;
  interfaceName: string;
  comment: string;
}): string[] {
  const args: string[] = [];

  if (rule.direction === 'route') {
    args.push('route', rule.action);
    if (rule.interfaceName) {
      args.push('in', 'on', rule.interfaceName);
    }
  } else {
    args.push(rule.action, rule.direction);
    if (rule.interfaceName) {
      args.push('on', rule.interfaceName);
    }
  }

  args.push('from', rule.from, 'to', rule.to);

  if (rule.port) {
    args.push('port', rule.port);
  }
  if (rule.protocol !== 'any') {
    args.push('proto', rule.protocol);
  }
  if (rule.comment) {
    args.push('comment', rule.comment);
  }

  return args;
}

async function execUfw(args: string[]): Promise<{ stdout: string; stderr: string }> {
  const bin = resolveUfwBin();
  return execFileAsync(bin, args, {
    timeout: 10000,
    env: getSystemExecEnv(),
  });
}

async function probeUfwBackend(): Promise<{
  installed: boolean;
  available: boolean;
  statusVerbose: string;
  error: string | null;
}> {
  try {
    const { stdout } = await execUfw(['status', 'verbose']);
    return {
      installed: true,
      available: true,
      statusVerbose: stdout,
      error: null,
    };
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { stderr?: string; stdout?: string };
    if (e.code === 'ENOENT') {
      return {
        installed: false,
        available: false,
        statusVerbose: '',
        error: null,
      };
    }
    const combined = `${e.stderr ?? ''} ${e.stdout ?? ''} ${e.message ?? ''}`.trim();
    const isPermissionOrContainer =
      /need to be root|must be root|permission denied|operation not permitted|iptables|nf_tables|modprobe|cannot initialize/i.test(
        combined
      );
    return {
      installed: true,
      available: false,
      statusVerbose: '',
      error: isPermissionOrContainer ? null : combined.slice(0, 300),
    };
  }
}

function mapDefaultPolicyToken(raw: string | undefined, fallback: UfwDefaultPolicy): UfwDefaultPolicy {
  const val = (raw ?? '').trim().toLowerCase().replace(/^["']|["']$/g, '');
  if (val === 'allow' || val === 'accept') return 'allow';
  if (val === 'reject') return 'reject';
  if (val === 'deny' || val === 'drop' || val === 'disabled') return 'deny';
  return fallback;
}

function readSystemUfwConfigFiles(): { defaults: UfwDefaults; logging: UfwLoggingLevel } {
  const defaults: UfwDefaults = {
    incoming: 'deny',
    outgoing: 'allow',
    routed: 'deny',
  };
  let logging: UfwLoggingLevel = 'low';

  try {
    if (fs.existsSync('/etc/default/ufw')) {
      const content = fs.readFileSync('/etc/default/ufw', 'utf-8');
      const inMatch = content.match(/^\s*DEFAULT_INPUT_POLICY\s*=\s*([^\s#]+)/m);
      const outMatch = content.match(/^\s*DEFAULT_OUTPUT_POLICY\s*=\s*([^\s#]+)/m);
      const fwdMatch = content.match(/^\s*DEFAULT_FORWARD_POLICY\s*=\s*([^\s#]+)/m);
      if (inMatch) defaults.incoming = mapDefaultPolicyToken(inMatch[1], 'deny');
      if (outMatch) defaults.outgoing = mapDefaultPolicyToken(outMatch[1], 'allow');
      if (fwdMatch) defaults.routed = mapDefaultPolicyToken(fwdMatch[1], 'deny');
    }
  } catch {
    // Fallback defaults
  }

  try {
    if (fs.existsSync('/etc/ufw/ufw.conf')) {
      const content = fs.readFileSync('/etc/ufw/ufw.conf', 'utf-8');
      const logMatch = content.match(/^\s*LOGLEVEL\s*=\s*([^\s#]+)/m);
      if (logMatch) {
        const lvl = logMatch[1].trim().toLowerCase() as UfwLoggingLevel;
        if (ALLOWED_LOGGING_LEVELS.has(lvl)) {
          logging = lvl;
        }
      }
    }
  } catch {
    // Fallback logging level
  }

  return { defaults, logging };
}

function parseVerboseHeader(statusVerbose: string): {
  active: boolean;
  logging: UfwLoggingLevel;
  defaults: UfwDefaults;
} {
  const fileFallback = readSystemUfwConfigFiles();
  const active = /^Status:\s*active/im.test(statusVerbose);

  let logging: UfwLoggingLevel = fileFallback.logging;
  const logMatch = statusVerbose.match(/^Logging:\s*(.+)$/im);
  if (logMatch) {
    const val = logMatch[1].trim().toLowerCase();
    if (val.startsWith('off')) {
      logging = 'off';
    } else {
      const paren = val.match(/\((low|medium|high|full)\)/);
      if (paren && ALLOWED_LOGGING_LEVELS.has(paren[1] as UfwLoggingLevel)) {
        logging = paren[1] as UfwLoggingLevel;
      }
    }
  }

  const defaults: UfwDefaults = { ...fileFallback.defaults };
  const defMatch = statusVerbose.match(/^Default:\s*(.+)$/im);
  if (defMatch) {
    const line = defMatch[1];
    const inM = line.match(/(allow|deny|reject|disabled)\s*\(incoming\)/i);
    const outM = line.match(/(allow|deny|reject|disabled)\s*\(outgoing\)/i);
    const routeM = line.match(/(allow|deny|reject|disabled)\s*\(routed\)/i);
    if (inM) defaults.incoming = mapDefaultPolicyToken(inM[1], defaults.incoming);
    if (outM) defaults.outgoing = mapDefaultPolicyToken(outM[1], defaults.outgoing);
    if (routeM) defaults.routed = mapDefaultPolicyToken(routeM[1], defaults.routed);
  }

  return { active, logging, defaults };
}

function extractPortAndProto(target: string): { port: string; protocol: UfwProtocol } {
  const cleaned = target
    .replace(/\(v6\)/gi, '')
    .replace(/\bon\s+\S+/gi, '')
    .trim();

  const slashMatch = cleaned.match(/(\d+(?::\d+)?(?:,\d+)*)\/(tcp|udp)/i);
  if (slashMatch) {
    return {
      port: slashMatch[1],
      protocol: slashMatch[2].toLowerCase() as UfwProtocol,
    };
  }
  const portOnly = cleaned.match(/^(\d+(?::\d+)?)$/);
  if (portOnly) {
    return { port: portOnly[1], protocol: 'any' };
  }
  const trailingPort = cleaned.match(/\s(\d+(?::\d+)?)(?:\/(tcp|udp))?$/i);
  if (trailingPort) {
    return {
      port: trailingPort[1],
      protocol: trailingPort[2] ? (trailingPort[2].toLowerCase() as UfwProtocol) : 'any',
    };
  }
  return { port: '', protocol: 'any' };
}

function parseNumberedRules(numberedOutput: string): UfwRule[] {
  const rules: UfwRule[] = [];
  const lines = numberedOutput.split(/\r?\n/);

  for (const rawLine of lines) {
    const numMatch = rawLine.match(/^\[\s*(\d+)\]\s+(.+)$/);
    if (!numMatch) continue;
    const number = Number(numMatch[1]);
    let rest = numMatch[2].trim();

    let comment = '';
    const commentIdx = rest.indexOf(' # ');
    if (commentIdx !== -1) {
      comment = rest.slice(commentIdx + 3).trim();
      rest = rest.slice(0, commentIdx).trim();
    }

    const actionMatch = rest.match(/\s+(ALLOW|DENY|REJECT|LIMIT)\s+(IN|OUT|FWD)\s+/i);
    if (!actionMatch || actionMatch.index === undefined) continue;

    const toPart = rest.slice(0, actionMatch.index).trim();
    const fromPart = rest.slice(actionMatch.index + actionMatch[0].length).trim();

    const action = actionMatch[1].toLowerCase() as UfwAction;
    const dirToken = actionMatch[2].toUpperCase();
    const direction: UfwDirection =
      dirToken === 'OUT' ? 'out' : dirToken === 'FWD' ? 'route' : 'in';

    const v6 = /\(v6\)/i.test(toPart) || /\(v6\)/i.test(fromPart);
    const toIfMatch = toPart.match(/\bon\s+([a-zA-Z0-9._-]+)/i);
    const fromIfMatch = fromPart.match(/\bon\s+([a-zA-Z0-9._-]+)/i);

    const interfaceIn =
      direction === 'in'
        ? (toIfMatch?.[1] ?? fromIfMatch?.[1] ?? '')
        : direction === 'route'
          ? (fromIfMatch?.[1] ?? '')
          : '';
    const interfaceOut =
      direction === 'out'
        ? (toIfMatch?.[1] ?? fromIfMatch?.[1] ?? '')
        : direction === 'route'
          ? (toIfMatch?.[1] ?? '')
          : '';

    const { port, protocol } = extractPortAndProto(toPart);
    const cleanTo = toPart.replace(/\(v6\)/gi, '').replace(/\bon\s+\S+/gi, '').trim() || 'Anywhere';
    const cleanFrom = fromPart.replace(/\(v6\)/gi, '').replace(/\bon\s+\S+/gi, '').trim() || 'Anywhere';

    rules.push({
      number,
      to: cleanTo,
      action,
      direction,
      from: cleanFrom,
      port,
      protocol,
      interfaceIn,
      interfaceOut,
      comment,
      v6,
      rawLine: rawLine.trim(),
      deleteSpec: [],
    });
  }

  return rules;
}

function tokenizeUfwAddedLine(line: string): string[] {
  const tokens: string[] = [];
  const regex = /'([^']*)'|"([^"]*)"|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(line)) !== null) {
    tokens.push(match[1] ?? match[2] ?? match[3]);
  }
  return tokens;
}

function parseAddedRules(addedOutput: string): UfwRule[] {
  const rules: UfwRule[] = [];
  const lines = addedOutput.split(/\r?\n/);
  let idx = 0;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith('ufw ')) continue;

    const tokens = tokenizeUfwAddedLine(trimmed).slice(1); // drop leading 'ufw'
    if (tokens.length === 0) continue;

    idx += 1;
    let cursor = 0;
    let direction: UfwDirection = 'in';
    let action: UfwAction = 'allow';

    if (tokens[cursor] === 'route') {
      direction = 'route';
      cursor += 1;
    }

    const maybeAction = tokens[cursor]?.toLowerCase() as UfwAction;
    if (ALLOWED_ACTIONS.has(maybeAction)) {
      action = maybeAction;
      cursor += 1;
    }

    let interfaceIn = '';
    let interfaceOut = '';
    let from = 'Anywhere';
    let to = 'Anywhere';
    let port = '';
    let protocol: UfwProtocol = 'any';
    let comment = '';

    const deleteSpec: string[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      if (tokens[i] === 'comment') {
        i += 1; // skip comment and its text when building delete spec
        continue;
      }
      deleteSpec.push(tokens[i]);
    }

    for (let i = cursor; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (tok === 'in' && tokens[i + 1] === 'on' && tokens[i + 2]) {
        if (direction !== 'route') direction = 'in';
        interfaceIn = tokens[i + 2];
        i += 2;
      } else if (tok === 'out' && tokens[i + 1] === 'on' && tokens[i + 2]) {
        if (direction !== 'route') direction = 'out';
        interfaceOut = tokens[i + 2];
        i += 2;
      } else if (tok === 'in' && direction !== 'route') {
        direction = 'in';
      } else if (tok === 'out' && direction !== 'route') {
        direction = 'out';
      } else if (tok === 'on' && tokens[i + 1]) {
        if (direction === 'out') interfaceOut = tokens[i + 1];
        else interfaceIn = tokens[i + 1];
        i += 1;
      } else if (tok === 'from' && tokens[i + 1]) {
        from = tokens[i + 1] === 'any' ? 'Anywhere' : tokens[i + 1];
        i += 1;
      } else if (tok === 'to' && tokens[i + 1]) {
        to = tokens[i + 1] === 'any' ? 'Anywhere' : tokens[i + 1];
        i += 1;
      } else if (tok === 'port' && tokens[i + 1]) {
        port = tokens[i + 1];
        i += 1;
      } else if (tok === 'proto' && tokens[i + 1]) {
        const p = tokens[i + 1].toLowerCase();
        if (p === 'tcp' || p === 'udp') protocol = p;
        i += 1;
      } else if (tok === 'comment' && tokens[i + 1] !== undefined) {
        comment = tokens[i + 1];
        i += 1;
      } else if (/^\d+(?::\d+)?(?:\/(?:tcp|udp))?$/i.test(tok)) {
        const extracted = extractPortAndProto(tok);
        if (extracted.port) port = extracted.port;
        if (extracted.protocol !== 'any') protocol = extracted.protocol;
      }
    }

    const displayTo = port
      ? protocol !== 'any'
        ? `${to === 'Anywhere' ? '' : `${to} `}${port}/${protocol}`
        : `${to === 'Anywhere' ? '' : `${to} `}${port}`
      : to;

    rules.push({
      number: idx,
      to: displayTo.trim() || 'Anywhere',
      action,
      direction,
      from,
      port,
      protocol,
      interfaceIn,
      interfaceOut,
      comment,
      v6: from.includes(':') || to.includes(':'),
      rawLine: trimmed,
      deleteSpec,
    });
  }

  return rules;
}

// --- Sandbox persistence (used only in preview environments without host root UFW) ---

function createDefaultSandboxStore(): SandboxUfwStore {
  const ports = getPanelPorts();
  return {
    schemaVersion: 1,
    active: false,
    logging: 'low',
    defaults: {
      incoming: 'deny',
      outgoing: 'allow',
      routed: 'allow',
    },
    rules: [
      {
        id: 'ufw_init_ssh',
        action: 'allow',
        direction: 'in',
        protocol: 'tcp',
        port: '22',
        from: 'any',
        to: 'any',
        interfaceName: '',
        comment: 'SSH',
      },
      {
        id: 'ufw_init_panel_http',
        action: 'allow',
        direction: 'in',
        protocol: 'tcp',
        port: String(ports.httpPort),
        from: 'any',
        to: 'any',
        interfaceName: '',
        comment: 'Painel Web HTTP (Servidor)',
      },
      {
        id: 'ufw_init_panel_https',
        action: 'allow',
        direction: 'in',
        protocol: 'tcp',
        port: String(ports.httpsPort),
        from: 'any',
        to: 'any',
        interfaceName: '',
        comment: 'Painel Web HTTPS (Servidor)',
      },
    ],
  };
}

function readSandboxStore(): SandboxUfwStore {
  const filePath = resolveSandboxFilePath();
  if (!fs.existsSync(filePath)) {
    const initial = createDefaultSandboxStore();
    writeSandboxStore(initial);
    return initial;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as Partial<SandboxUfwStore>;
    return {
      schemaVersion: 1,
      active: Boolean(parsed.active),
      logging:
        parsed.logging && ALLOWED_LOGGING_LEVELS.has(parsed.logging) ? parsed.logging : 'low',
      defaults: {
        incoming:
          parsed.defaults?.incoming && ALLOWED_DEFAULT_POLICIES.has(parsed.defaults.incoming)
            ? parsed.defaults.incoming
            : 'deny',
        outgoing:
          parsed.defaults?.outgoing && ALLOWED_DEFAULT_POLICIES.has(parsed.defaults.outgoing)
            ? parsed.defaults.outgoing
            : 'allow',
        routed:
          parsed.defaults?.routed && ALLOWED_DEFAULT_POLICIES.has(parsed.defaults.routed)
            ? parsed.defaults.routed
            : 'allow',
      },
      rules: Array.isArray(parsed.rules) ? parsed.rules : [],
    };
  } catch {
    return createDefaultSandboxStore();
  }
}

function writeSandboxStore(store: SandboxUfwStore): void {
  const filePath = resolveSandboxFilePath();
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(store, null, 2) + '\n', {
    encoding: 'utf-8',
    mode: 0o600,
  });
  fs.renameSync(tmpPath, filePath);
}

function formatSandboxStatus(store: SandboxUfwStore, installed: boolean, lastError: string | null): UfwStatusResponse {
  const rules: UfwRule[] = store.rules.map((r, index) => {
    const protoSuffix = r.protocol !== 'any' ? `/${r.protocol}` : '';
    const toBase = r.to === 'any' ? (r.port ? '' : 'Anywhere') : r.to;
    const toDisplay = r.port
      ? `${toBase ? `${toBase} ` : ''}${r.port}${protoSuffix}`
      : toBase || 'Anywhere';
    const fromDisplay = r.from === 'any' ? 'Anywhere' : r.from;
    const actionUpper = r.action.toUpperCase();
    const dirUpper = r.direction === 'route' ? 'FWD' : r.direction.toUpperCase();
    const ifacePart = r.interfaceName ? ` on ${r.interfaceName}` : '';
    const commentPart = r.comment ? ` # ${r.comment}` : '';

    return {
      number: index + 1,
      to: toDisplay,
      action: r.action,
      direction: r.direction,
      from: fromDisplay,
      port: r.port,
      protocol: r.protocol,
      interfaceIn: r.direction === 'in' || r.direction === 'route' ? r.interfaceName : '',
      interfaceOut: r.direction === 'out' ? r.interfaceName : '',
      comment: r.comment,
      v6: r.from.includes(':') || r.to.includes(':'),
      rawLine: `[${String(index + 1).padStart(2, ' ')}] ${toDisplay}${ifacePart} ${actionUpper} ${dirUpper} ${fromDisplay}${commentPart}`,
      deleteSpec: buildUfwAddArgs(r),
    };
  });

  const rawLines = [
    `Status: ${store.active ? 'active' : 'inactive'}`,
    `Logging: ${store.logging === 'off' ? 'off' : `on (${store.logging})`}`,
    `Default: ${store.defaults.incoming} (incoming), ${store.defaults.outgoing} (outgoing), ${store.defaults.routed} (routed)`,
    '',
    'To                         Action      From',
    '--                         ------      ----',
    ...rules.map((r) => r.rawLine),
  ];

  return {
    installed,
    available: false,
    sandboxMode: true,
    active: store.active,
    logging: store.logging,
    defaults: store.defaults,
    rules,
    rawStatus: rawLines.join('\n'),
    panelPorts: getPanelPorts(),
    lastError,
  };
}

function addSandboxRuleDedup(store: SandboxUfwStore, rule: Omit<SandboxUfwRule, 'id'>): void {
  const exists = store.rules.some(
    (r) =>
      r.action === rule.action &&
      r.direction === rule.direction &&
      r.protocol === rule.protocol &&
      r.port === rule.port &&
      r.from === rule.from &&
      r.to === rule.to &&
      r.interfaceName === rule.interfaceName
  );
  if (!exists) {
    store.rules.push({
      id: `ufw_${crypto.randomBytes(5).toString('hex')}`,
      ...rule,
    });
  }
}

function getPresetRules(preset: ApplyUfwPresetPayload['preset']): Array<Omit<SandboxUfwRule, 'id'>> {
  const ports = getPanelPorts();
  switch (preset) {
    case 'ssh':
      return [
        {
          action: 'allow',
          direction: 'in',
          protocol: 'tcp',
          port: '22',
          from: 'any',
          to: 'any',
          interfaceName: '',
          comment: 'SSH',
        },
      ];
    case 'ssh-limit':
      return [
        {
          action: 'limit',
          direction: 'in',
          protocol: 'tcp',
          port: '22',
          from: 'any',
          to: 'any',
          interfaceName: '',
          comment: 'SSH rate limit',
        },
      ];
    case 'panel-web': {
      const list: Array<Omit<SandboxUfwRule, 'id'>> = [
        {
          action: 'allow',
          direction: 'in',
          protocol: 'tcp',
          port: String(ports.httpPort),
          from: 'any',
          to: 'any',
          interfaceName: '',
          comment: 'Painel Web HTTP (Servidor)',
        },
        {
          action: 'allow',
          direction: 'in',
          protocol: 'tcp',
          port: String(ports.httpsPort),
          from: 'any',
          to: 'any',
          interfaceName: '',
          comment: 'Painel Web HTTPS (Servidor)',
        },
        {
          action: 'allow',
          direction: 'in',
          protocol: 'udp',
          port: '5353',
          from: 'any',
          to: 'any',
          interfaceName: '',
          comment: 'mDNS Avahi (gerenciador-lxc.local)',
        },
      ];
      return list;
    }
    case 'dns-mdns':
      return [
        {
          action: 'allow',
          direction: 'in',
          protocol: 'udp',
          port: '53',
          from: 'any',
          to: 'any',
          interfaceName: '',
          comment: 'DNS UDP',
        },
        {
          action: 'allow',
          direction: 'in',
          protocol: 'tcp',
          port: '53',
          from: 'any',
          to: 'any',
          interfaceName: '',
          comment: 'DNS TCP',
        },
        {
          action: 'allow',
          direction: 'in',
          protocol: 'udp',
          port: '5353',
          from: 'any',
          to: 'any',
          interfaceName: '',
          comment: 'mDNS Avahi',
        },
      ];
  }
}

export const ufwService = {
  async getStatus(): Promise<UfwStatusResponse> {
    const probe = await probeUfwBackend();
    if (!probe.available) {
      const store = readSandboxStore();
      return formatSandboxStatus(store, probe.installed, probe.error);
    }

    const header = parseVerboseHeader(probe.statusVerbose);
    let rules: UfwRule[] = [];
    let rawStatus = probe.statusVerbose.trim();

    if (header.active) {
      try {
        const { stdout: numberedOut } = await execUfw(['status', 'numbered']);
        rules = parseNumberedRules(numberedOut);
        rawStatus = `${probe.statusVerbose.trim()}\n\n--- Regras numeradas ---\n${numberedOut.trim()}`;
      } catch {
        rules = [];
      }
    } else {
      try {
        const { stdout: addedOut } = await execUfw(['show', 'added']);
        rules = parseAddedRules(addedOut);
        rawStatus = `${probe.statusVerbose.trim()}\n\n--- Regras configuradas (inativo) ---\n${addedOut.trim()}`;
      } catch {
        rules = [];
      }
    }

    return {
      installed: true,
      available: true,
      sandboxMode: false,
      active: header.active,
      logging: header.logging,
      defaults: header.defaults,
      rules,
      rawStatus,
      panelPorts: getPanelPorts(),
      lastError: null,
    };
  },

  async toggleEnabled(payload: ToggleUfwPayload): Promise<UfwStatusResponse> {
    if (typeof payload?.enabled !== 'boolean') {
      throw new UfwValidationError('Informe se deseja ativar ou desativar o UFW.', 400);
    }

    const probe = await probeUfwBackend();
    if (!probe.available) {
      const store = readSandboxStore();
      if (payload.enabled) {
        if (payload.ensurePanelAccess !== false) {
          for (const rule of getPresetRules('panel-web')) {
            addSandboxRuleDedup(store, rule);
          }
        }
        if (payload.ensureSsh !== false) {
          for (const rule of getPresetRules('ssh')) {
            addSandboxRuleDedup(store, rule);
          }
        }
        if (payload.ensureLxcForwarding !== false) {
          store.defaults.routed = 'allow';
        }
      }
      store.active = payload.enabled;
      writeSandboxStore(store);
      return formatSandboxStatus(store, probe.installed, probe.error);
    }

    try {
      if (payload.enabled) {
        if (payload.ensurePanelAccess !== false) {
          for (const rule of getPresetRules('panel-web')) {
            await execUfw(buildUfwAddArgs(rule));
          }
        }
        if (payload.ensureSsh !== false) {
          for (const rule of getPresetRules('ssh')) {
            await execUfw(buildUfwAddArgs(rule));
          }
        }
        if (payload.ensureLxcForwarding !== false) {
          await execUfw(['default', 'allow', 'routed']);
        }
        await execUfw(['--force', 'enable']);
      } else {
        await execUfw(['disable']);
      }
      void firewallService.syncAll();
      return this.getStatus();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Falha ao alternar o estado do UFW.';
      throw new UfwValidationError(`Erro ao alterar estado do UFW: ${msg}`, 500);
    }
  },

  async updateDefaults(payload: Partial<UfwDefaults>): Promise<UfwStatusResponse> {
    const incoming = payload?.incoming;
    const outgoing = payload?.outgoing;
    const routed = payload?.routed;

    if (incoming !== undefined && !ALLOWED_DEFAULT_POLICIES.has(incoming)) {
      throw new UfwValidationError('Política padrão de entrada inválida.', 400);
    }
    if (outgoing !== undefined && !ALLOWED_DEFAULT_POLICIES.has(outgoing)) {
      throw new UfwValidationError('Política padrão de saída inválida.', 400);
    }
    if (routed !== undefined && !ALLOWED_DEFAULT_POLICIES.has(routed)) {
      throw new UfwValidationError('Política padrão de encaminhamento inválida.', 400);
    }
    if (!incoming && !outgoing && !routed) {
      throw new UfwValidationError('Informe ao menos uma política padrão para atualizar.', 400);
    }

    const probe = await probeUfwBackend();
    if (!probe.available) {
      const store = readSandboxStore();
      if (incoming) store.defaults.incoming = incoming;
      if (outgoing) store.defaults.outgoing = outgoing;
      if (routed) store.defaults.routed = routed;
      writeSandboxStore(store);
      return formatSandboxStatus(store, probe.installed, probe.error);
    }

    try {
      if (incoming) await execUfw(['default', incoming, 'incoming']);
      if (outgoing) await execUfw(['default', outgoing, 'outgoing']);
      if (routed) await execUfw(['default', routed, 'routed']);
      return this.getStatus();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Falha ao atualizar políticas padrão do UFW.';
      throw new UfwValidationError(`Erro ao configurar políticas padrão do UFW: ${msg}`, 500);
    }
  },

  async setLogging(levelRaw: unknown): Promise<UfwStatusResponse> {
    const level = typeof levelRaw === 'string' ? (levelRaw.trim().toLowerCase() as UfwLoggingLevel) : null;
    if (!level || !ALLOWED_LOGGING_LEVELS.has(level)) {
      throw new UfwValidationError(
        'Nível de log UFW inválido (use off, low, medium, high ou full).',
        400
      );
    }

    const probe = await probeUfwBackend();
    if (!probe.available) {
      const store = readSandboxStore();
      store.logging = level;
      writeSandboxStore(store);
      return formatSandboxStatus(store, probe.installed, probe.error);
    }

    try {
      await execUfw(['logging', level]);
      return this.getStatus();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Falha ao configurar logs do UFW.';
      throw new UfwValidationError(`Erro ao configurar logs do UFW: ${msg}`, 500);
    }
  },

  async addRule(payload: CreateUfwRulePayload): Promise<UfwStatusResponse> {
    const validated = validateCreatePayload(payload);
    const probe = await probeUfwBackend();
    if (!probe.available) {
      const store = readSandboxStore();
      addSandboxRuleDedup(store, validated);
      writeSandboxStore(store);
      return formatSandboxStatus(store, probe.installed, probe.error);
    }

    try {
      await execUfw(buildUfwAddArgs(validated));
      return this.getStatus();
    } catch (err) {
      const e = err as { stderr?: string; stdout?: string; message?: string };
      const detail = (e.stderr || e.stdout || e.message || 'Falha ao adicionar regra UFW.').trim();
      throw new UfwValidationError(`Erro do UFW ao adicionar regra: ${detail}`, 400);
    }
  },

  async applyPreset(payload: ApplyUfwPresetPayload): Promise<UfwStatusResponse> {
    const preset = payload?.preset;
    if (!ALLOWED_PRESETS.has(preset)) {
      throw new UfwValidationError('Modelo rápido de regra UFW inválido.', 400);
    }
    const presetRules = getPresetRules(preset);
    const probe = await probeUfwBackend();
    if (!probe.available) {
      const store = readSandboxStore();
      for (const r of presetRules) {
        addSandboxRuleDedup(store, r);
      }
      writeSandboxStore(store);
      return formatSandboxStatus(store, probe.installed, probe.error);
    }

    try {
      for (const r of presetRules) {
        await execUfw(buildUfwAddArgs(r));
      }
      return this.getStatus();
    } catch (err) {
      const e = err as { stderr?: string; stdout?: string; message?: string };
      const detail = (e.stderr || e.stdout || e.message || 'Falha ao aplicar modelo UFW.').trim();
      throw new UfwValidationError(`Erro ao aplicar modelo UFW: ${detail}`, 500);
    }
  },

  async deleteRule(ruleNumberRaw: unknown): Promise<UfwStatusResponse> {
    const ruleNumber = Number(ruleNumberRaw);
    if (!Number.isInteger(ruleNumber) || ruleNumber < 1 || ruleNumber > 9999) {
      throw new UfwValidationError('Número de regra UFW inválido.', 400);
    }

    const probe = await probeUfwBackend();
    if (!probe.available) {
      const store = readSandboxStore();
      const idx = ruleNumber - 1;
      if (idx < 0 || idx >= store.rules.length) {
        throw new UfwValidationError('Regra UFW não encontrada.', 404);
      }
      store.rules.splice(idx, 1);
      writeSandboxStore(store);
      return formatSandboxStatus(store, probe.installed, probe.error);
    }

    const current = await this.getStatus();
    try {
      if (current.active) {
        await execUfw(['--force', 'delete', String(ruleNumber)]);
      } else {
        // When inactive, `ufw delete <num>` is not supported by ufw; delete using the server-parsed rule spec from `ufw show added`
        const matched = current.rules.find((r) => r.number === ruleNumber);
        const spec = (matched?.deleteSpec ?? []).filter(
          (t) => typeof t === 'string' && !t.startsWith('-') && SAFE_DELETE_TOKEN_REGEX.test(t)
        );

        if (spec.length === 0) {
          throw new UfwValidationError(
            'Não foi possível identificar a regra UFW para remoção enquanto inativo.',
            404
          );
        }
        await execUfw(['--force', 'delete', ...spec]);
      }
      return this.getStatus();
    } catch (err) {
      if (err instanceof UfwValidationError) throw err;
      const e = err as { stderr?: string; stdout?: string; message?: string };
      const detail = (e.stderr || e.stdout || e.message || 'Falha ao remover regra UFW.').trim();
      throw new UfwValidationError(`Erro ao remover regra UFW: ${detail}`, 500);
    }
  },

  async reload(): Promise<UfwStatusResponse> {
    const probe = await probeUfwBackend();
    if (!probe.available) {
      const store = readSandboxStore();
      return formatSandboxStatus(store, probe.installed, probe.error);
    }

    try {
      await execUfw(['reload']);
      void firewallService.syncAll();
      return this.getStatus();
    } catch (err) {
      const e = err as { stderr?: string; stdout?: string; message?: string };
      const detail = (e.stderr || e.stdout || e.message || 'Falha ao recarregar UFW.').trim();
      throw new UfwValidationError(`Erro ao recarregar UFW: ${detail}`, 500);
    }
  },

  async reset(): Promise<UfwStatusResponse> {
    const probe = await probeUfwBackend();
    if (!probe.available) {
      const fresh: SandboxUfwStore = {
        schemaVersion: 1,
        active: false,
        logging: 'low',
        defaults: {
          incoming: 'deny',
          outgoing: 'allow',
          routed: 'deny',
        },
        rules: [],
      };
      writeSandboxStore(fresh);
      return formatSandboxStatus(fresh, probe.installed, probe.error);
    }

    try {
      await execUfw(['--force', 'reset']);
      void firewallService.syncAll();
      return this.getStatus();
    } catch (err) {
      const e = err as { stderr?: string; stdout?: string; message?: string };
      const detail = (e.stderr || e.stdout || e.message || 'Falha ao resetar UFW.').trim();
      throw new UfwValidationError(`Erro ao resetar UFW: ${detail}`, 500);
    }
  },
};
