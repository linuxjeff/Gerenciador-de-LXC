import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import dgram from 'node:dgram';
import fs from 'node:fs';
import os from 'node:os';
import { promisify } from 'node:util';
import type {
  HostMdnsCheckItem,
  HostMdnsDiagnosticsResponse,
  HostMdnsStatus,
} from '../types/lxc.ts';
import { systemLogService } from './systemLogService.ts';

const execFileAsync = promisify(execFile);

const MDNS_MULTICAST_ADDR = '224.0.0.251';
const MDNS_PORT = 5353;
const DEFAULT_MDNS_HOSTNAME = 'gerenciador-lxc.local';
const MDNS_LABEL_REGEX =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.local$/;

const VIRTUAL_IFACE_PATTERN =
  /^(?:lo|docker\d*|br-[0-9a-f]{6,}|lxcbr\d*|virbr\d*|veth.*|cni\d*|flannel.*|podman\d*|cali.*|tun\d*|tap\d*|wg\d*|tailscale\d*|zt.*|kube.*|dummy\d*)$/i;

const PHYSICAL_IFACE_PATTERN = /^(?:en[opsx]|eth|wl|bond|team)/i;

const AVAHI_RETRY_COOLDOWN_MS = 5 * 60 * 1000;

export interface MdnsDiagnosticContext {
  httpsEnabled: boolean;
  tlsCertCommonName: string | null;
  tlsCertSans: string[];
  ufwActive: boolean | null;
  ufwAllowsMdns: boolean | null;
  ufwAllowsActivePort: boolean | null;
}

export interface MdnsRepairContext extends MdnsDiagnosticContext {
  syncAvahiXml: (httpsEnabled: boolean, activePort: number, forceReload?: boolean) => void;
  allowUfwMdns?: () => Promise<boolean>;
  refreshContext: () => Promise<MdnsDiagnosticContext>;
}

function normalizeMdnsHostname(raw?: string): string {
  const cleaned = (raw || DEFAULT_MDNS_HOSTNAME)
    .trim()
    .replace(/^["']|["']$/g, '')
    .toLowerCase()
    .replace(/\.$/, '');
  const withSuffix = cleaned.endsWith('.local') ? cleaned : `${cleaned}.local`;
  if (MDNS_LABEL_REGEX.test(withSuffix)) {
    return withSuffix;
  }
  return DEFAULT_MDNS_HOSTNAME;
}

function getSystemLocalHostname(): string {
  const base = os.hostname().trim().toLowerCase().replace(/\.$/, '');
  if (!base) return '';
  return base.endsWith('.local') ? base : `${base}.local`;
}

function isRunningAsRoot(): boolean {
  return typeof process.getuid === 'function' && process.getuid() === 0;
}

function detectDefaultRouteInterface(): string | null {
  try {
    if (!fs.existsSync('/proc/net/route')) return null;
    const content = fs.readFileSync('/proc/net/route', 'utf-8');
    const lines = content.split('\n').slice(1);
    const defaultRoutes: Array<{ iface: string; metric: number }> = [];

    for (const line of lines) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 8) continue;
      const iface = cols[0];
      const destination = cols[1];
      const flags = Number.parseInt(cols[3], 16);
      const metric = Number.parseInt(cols[6], 10);

      // Destination 00000000 = default route; flag 0x1 = RTF_UP
      if (destination === '00000000' && Number.isFinite(flags) && (flags & 0x1) !== 0) {
        defaultRoutes.push({
          iface,
          metric: Number.isFinite(metric) ? metric : 1000,
        });
      }
    }

    if (defaultRoutes.length === 0) return null;
    defaultRoutes.sort((a, b) => a.metric - b.metric);
    return defaultRoutes[0].iface;
  } catch {
    return null;
  }
}

function isPrivateLanIpv4(ip: string): boolean {
  if (ip.startsWith('192.168.') || ip.startsWith('10.')) return true;
  if (ip.startsWith('172.')) {
    const second = Number(ip.split('.')[1]);
    return Number.isInteger(second) && second >= 16 && second <= 31;
  }
  return false;
}

export function detectPrimaryLanInterface(): { address: string; iface: string } | null {
  const ifaces = os.networkInterfaces();

  const pickIpv4ForIface = (ifaceName: string): string | null => {
    const entries = ifaces[ifaceName];
    if (!entries) return null;
    for (const entry of entries) {
      if (entry.family === 'IPv4' && !entry.internal && !entry.address.startsWith('169.254.')) {
        return entry.address;
      }
    }
    return null;
  };

  // 1. Authoritative Linux default-route interface (matches the exact LAN IP clients use,
  //    whether it is eth0, enp2s0, ens18, wlan0, or a host LAN bridge br0).
  const defaultIface = detectDefaultRouteInterface();
  if (defaultIface && !VIRTUAL_IFACE_PATTERN.test(defaultIface)) {
    const defaultIp = pickIpv4ForIface(defaultIface);
    if (defaultIp) {
      return { address: defaultIp, iface: defaultIface };
    }
  }

  // 2. Fallback ranking when no default route is present (isolated LAN / container sandbox)
  const candidates: Array<{
    name: string;
    address: string;
    rank: number;
  }> = [];

  for (const [name, entries] of Object.entries(ifaces)) {
    if (!entries || name === 'lo') continue;
    for (const entry of entries) {
      if (entry.family !== 'IPv4' || entry.internal) continue;
      if (entry.address.startsWith('169.254.')) continue;

      const isVirtual = VIRTUAL_IFACE_PATTERN.test(name);
      const isPhysical = PHYSICAL_IFACE_PATTERN.test(name);
      const isHostBridge = name === 'br0';
      const isPrivate = isPrivateLanIpv4(entry.address);

      let rank = 50;
      if (defaultIface && name === defaultIface) {
        rank = 5;
      } else if (isHostBridge) {
        rank = 10;
      } else if (isPhysical && !isVirtual) {
        rank = isPrivate ? 15 : 20;
      } else if (!isVirtual) {
        rank = isPrivate ? 30 : 35;
      } else {
        rank = 90;
      }

      candidates.push({ name, address: entry.address, rank });
    }
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    return a.name.localeCompare(b.name);
  });
  return { address: candidates[0].address, iface: candidates[0].name };
}

export function detectPrimaryLanIpv4(): string | null {
  return detectPrimaryLanInterface()?.address ?? null;
}

let cachedAvahiBinary: string | null | undefined;

function findAvahiPublishBinary(): string | null {
  if (cachedAvahiBinary !== undefined) {
    return cachedAvahiBinary;
  }
  for (const candidate of ['/usr/bin/avahi-publish', '/usr/bin/avahi-publish-address']) {
    if (fs.existsSync(candidate)) {
      cachedAvahiBinary = candidate;
      return candidate;
    }
  }
  try {
    const out = execFileSync('which', ['avahi-publish'], {
      encoding: 'utf-8',
      timeout: 1500,
    }).trim();
    cachedAvahiBinary = out || null;
    return cachedAvahiBinary;
  } catch {
    cachedAvahiBinary = null;
    return null;
  }
}

function isAvahiSocketAvailable(): boolean {
  return (
    fs.existsSync('/run/avahi-daemon/socket') ||
    fs.existsSync('/var/run/avahi-daemon/socket')
  );
}

function isDbusSocketAvailable(): boolean {
  return (
    fs.existsSync('/run/dbus/system_bus_socket') ||
    fs.existsSync('/var/run/dbus/system_bus_socket')
  );
}

function encodeDnsName(hostname: string): Buffer {
  const labels = hostname.replace(/\.$/, '').split('.');
  const parts: Buffer[] = [];
  for (const label of labels) {
    const buf = Buffer.from(label, 'utf-8');
    parts.push(Buffer.from([buf.length]), buf);
  }
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts);
}

function parseQuestionName(msg: Buffer, offset: number): { name: string; nextOffset: number } | null {
  const labels: string[] = [];
  let pos = offset;
  let jumped = false;
  let returnOffset = offset;
  let hops = 0;

  while (pos < msg.length && hops < 64) {
    hops += 1;
    const len = msg[pos];
    if (len === 0) {
      if (!jumped) returnOffset = pos + 1;
      return { name: labels.join('.').toLowerCase(), nextOffset: returnOffset };
    }
    if ((len & 0xc0) === 0xc0) {
      if (pos + 1 >= msg.length) return null;
      const pointer = ((len & 0x3f) << 8) | msg[pos + 1];
      if (!jumped) {
        returnOffset = pos + 2;
        jumped = true;
      }
      pos = pointer;
      continue;
    }
    if (pos + 1 + len > msg.length) return null;
    labels.push(msg.subarray(pos + 1, pos + 1 + len).toString('utf-8'));
    pos += 1 + len;
  }
  return null;
}

function buildMdnsAResponse(hostname: string, ipv4: string): Buffer | null {
  const octets = ipv4.split('.').map((part) => Number(part));
  if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }

  const header = Buffer.alloc(12);
  header.writeUInt16BE(0, 0); // Transaction ID = 0 for mDNS
  header.writeUInt16BE(0x8400, 2); // QR=1 (response), AA=1 (authoritative)
  header.writeUInt16BE(0, 4); // QDCOUNT
  header.writeUInt16BE(1, 6); // ANCOUNT
  header.writeUInt16BE(0, 8); // NSCOUNT
  header.writeUInt16BE(0, 10); // ARCOUNT

  const nameBuf = encodeDnsName(hostname);
  const rrMeta = Buffer.alloc(10);
  rrMeta.writeUInt16BE(1, 0); // TYPE = A
  rrMeta.writeUInt16BE(0x8001, 2); // CLASS = IN + Cache Flush bit
  rrMeta.writeUInt32BE(120, 4); // TTL = 120s
  rrMeta.writeUInt16BE(4, 8); // RDLENGTH = 4

  const rdata = Buffer.from(octets);
  return Buffer.concat([header, nameBuf, rrMeta, rdata]);
}

function buildMdnsNoDataResponse(): Buffer {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(0, 0);
  header.writeUInt16BE(0x8400, 2); // QR=1, AA=1, RCODE=0 (NOERROR, 0 answers)
  header.writeUInt16BE(0, 4);
  header.writeUInt16BE(0, 6);
  header.writeUInt16BE(0, 8);
  header.writeUInt16BE(0, 10);
  return header;
}

function readModeOctal(filePath: string): string | null {
  try {
    const stat = fs.statSync(filePath);
    return `0${(stat.mode & 0o777).toString(8)}`;
  } catch {
    return null;
  }
}

async function execQuiet(
  cmd: string,
  args: string[],
  timeout = 3500
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, { timeout });
    return { ok: true, stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      stdout: typeof e.stdout === 'string' ? e.stdout.trim() : '',
      stderr: typeof e.stderr === 'string' ? e.stderr.trim() : e.message || String(err),
    };
  }
}

class MdnsResponderService {
  private hostname = normalizeMdnsHostname(process.env.LXC_MDNS_HOSTNAME);
  private panelPort = 3000;
  private protocol: 'http' | 'https' = 'http';
  private mode: HostMdnsStatus['mode'] = 'standby';
  private active = false;
  private established = false;
  private activeIp: string | null = null;
  private activeIface: string | null = null;
  private detail = 'Aguardando inicialização mDNS.';
  private lastAvahiOutput: string | null = null;
  private lastAvahiError: string | null = null;
  private lastAvahiFallbackAt = 0;
  private avahiProc: ChildProcess | null = null;
  private udpSocket: dgram.Socket | null = null;
  private monitorTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private consecutiveAvahiFailures = 0;
  private stopped = false;

  start(panelPort: number, protocol: 'http' | 'https' = 'http'): void {
    this.stopped = false;
    this.panelPort = panelPort;
    this.protocol = protocol;
    this.hostname = normalizeMdnsHostname(process.env.LXC_MDNS_HOSTNAME);
    this.consecutiveAvahiFailures = 0;
    this.lastAvahiFallbackAt = 0;
    this.startPublisher();

    if (this.monitorTimer) clearInterval(this.monitorTimer);
    this.monitorTimer = setInterval(() => {
      if (this.stopped) return;
      const latest = detectPrimaryLanInterface();
      if (!latest) return;

      if (latest.address !== this.activeIp || latest.iface !== this.activeIface) {
        this.consecutiveAvahiFailures = 0;
        this.startPublisher();
        return;
      }

      if (!this.active && !this.reconnectTimer) {
        this.startPublisher();
        return;
      }

      // Only retry Avahi after cooldown so we never flap a working native UDP responder
      if (
        this.mode === 'native-mdns' &&
        Date.now() - this.lastAvahiFallbackAt >= AVAHI_RETRY_COOLDOWN_MS &&
        isAvahiSocketAvailable() &&
        isDbusSocketAvailable() &&
        findAvahiPublishBinary()
      ) {
        this.consecutiveAvahiFailures = 0;
        this.startPublisher();
      }
    }, 25000);
  }

  refresh(nextHostname?: string): void {
    if (this.stopped) return;
    if (nextHostname) {
      this.hostname = normalizeMdnsHostname(nextHostname);
    } else if (process.env.LXC_MDNS_HOSTNAME) {
      this.hostname = normalizeMdnsHostname(process.env.LXC_MDNS_HOSTNAME);
    }
    this.consecutiveAvahiFailures = 0;
    this.lastAvahiFallbackAt = 0;
    this.startPublisher();
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private scheduleFastReconnect(reason?: string): void {
    if (this.stopped) return;
    this.clearReconnectTimer();

    if (this.consecutiveAvahiFailures >= 3) {
      const target = detectPrimaryLanInterface();
      if (target) {
        this.activeIp = target.address;
        this.activeIface = target.iface;
        this.lastAvahiFallbackAt = Date.now();
        systemLogService.record({
          level: 'warn',
          category: 'system',
          source: 'mdnsService',
          message: `avahi-publish falhou repetidamente (${reason || 'erro desconhecido'}); ativando mDNS nativo UDP 5353 para ${this.hostname} → ${target.address}.`,
        });
        this.launchNativeUdp(target.address, target.iface);
        return;
      }
    }

    const delayMs = Math.min(15000, 2000 * Math.max(1, this.consecutiveAvahiFailures));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.stopped) return;
      this.startPublisher();
    }, delayMs);
  }

  private startPublisher(): void {
    this.clearReconnectTimer();
    this.stopProcessesOnly();
    const detected = detectPrimaryLanInterface();
    this.activeIp = detected?.address ?? null;
    this.activeIface = detected?.iface ?? null;
    this.established = false;

    if (!detected) {
      this.mode = 'standby';
      this.active = false;
      this.detail = 'Nenhum IPv4 de rede local detectado para anúncio mDNS.';
      return;
    }

    const avahiAvailable = isAvahiSocketAvailable();
    const dbusAvailable = isDbusSocketAvailable();
    const systemLocalHost = getSystemLocalHostname();

    // If the host's own Linux hostname already matches the mDNS target, avahi-daemon
    // publishes the A record natively — spawning avahi-publish -a would cause Local name collision.
    if (avahiAvailable && systemLocalHost === this.hostname) {
      this.mode = 'avahi';
      this.active = true;
      this.established = true;
      this.consecutiveAvahiFailures = 0;
      this.lastAvahiError = null;
      this.detail = `Anunciado nativamente pelo avahi-daemon (${this.hostname} → ${detected.address} via ${detected.iface}).`;
      return;
    }

    const avahiBin = findAvahiPublishBinary();
    if (avahiBin && avahiAvailable && dbusAvailable) {
      this.launchAvahi(avahiBin, detected.address, detected.iface);
      return;
    }

    if (avahiAvailable && !dbusAvailable) {
      this.lastAvahiError = 'Socket D-Bus (/run/dbus/system_bus_socket) indisponível para avahi-publish.';
    }
    this.lastAvahiFallbackAt = Date.now();
    this.launchNativeUdp(detected.address, detected.iface);
  }

  private launchAvahi(avahiBin: string, ip: string, iface: string): void {
    try {
      const args = avahiBin.endsWith('avahi-publish-address')
        ? ['-R', this.hostname, ip]
        : ['-a', '-R', this.hostname, ip];

      const proc = spawn(avahiBin, args, {
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      this.avahiProc = proc;
      this.mode = 'avahi';
      this.active = true;
      this.established = false;
      this.detail = `Anunciado via avahi-daemon (${this.hostname} → ${ip} via ${iface}).`;

      let lastErrorLine = '';
      const startedAt = Date.now();

      const handleOutputChunk = (chunk: Buffer, isStderr: boolean) => {
        const text = chunk.toString('utf-8').trim();
        if (!text) return;
        const lines = text
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean);
        for (const line of lines) {
          this.lastAvahiOutput = line;
          if (/established under name/i.test(line)) {
            this.established = true;
            this.consecutiveAvahiFailures = 0;
            this.lastAvahiError = null;
            this.detail = `Anunciado via avahi-daemon (${this.hostname} → ${ip} via ${iface}).`;
          } else if (isStderr) {
            lastErrorLine = line;
            this.lastAvahiError = line;
          }
        }
      };

      // Note: avahi-publish writes "Established under name '...'" to stderr on Linux!
      proc.stdout?.on('data', (chunk: Buffer) => handleOutputChunk(chunk, false));
      proc.stderr?.on('data', (chunk: Buffer) => handleOutputChunk(chunk, true));

      proc.on('exit', (code, signal) => {
        if (this.avahiProc !== proc) {
          return;
        }
        this.avahiProc = null;
        this.established = false;
        if (this.stopped) return;

        if (/local name collision/i.test(lastErrorLine) && getSystemLocalHostname() === this.hostname) {
          this.mode = 'avahi';
          this.active = true;
          this.established = true;
          this.consecutiveAvahiFailures = 0;
          this.lastAvahiError = null;
          this.detail = `Anunciado nativamente pelo avahi-daemon (${this.hostname} → ${ip} via ${iface}).`;
          return;
        }

        const ranForMs = Date.now() - startedAt;
        if (ranForMs > 15_000) {
          this.consecutiveAvahiFailures = 1;
        } else {
          this.consecutiveAvahiFailures += 1;
        }

        this.active = false;
        const reason = lastErrorLine || (signal ? `sinal ${signal}` : `código ${code ?? '?'}`);
        this.lastAvahiError = reason;
        this.detail = `avahi-publish encerrado (${reason}); reconectando automaticamente.`;
        systemLogService.record({
          level: 'warn',
          category: 'system',
          source: 'mdnsService.avahi',
          message: `avahi-publish encerrado para ${this.hostname} (${ip}): ${reason}. Tentando reconectar.`,
        });
        this.scheduleFastReconnect(reason);
      });

      proc.on('error', (err) => {
        if (this.avahiProc === proc) {
          this.avahiProc = null;
        }
        this.established = false;
        this.lastAvahiError = err.message;
        if (!this.stopped) {
          this.lastAvahiFallbackAt = Date.now();
          systemLogService.record({
            level: 'warn',
            category: 'system',
            source: 'mdnsService.avahi',
            message: `Falha ao iniciar avahi-publish (${err.message}); usando mDNS nativo UDP 5353.`,
          });
          this.launchNativeUdp(ip, iface);
        }
      });
    } catch (err) {
      this.lastAvahiError = err instanceof Error ? err.message : String(err);
      this.lastAvahiFallbackAt = Date.now();
      this.launchNativeUdp(ip, iface);
    }
  }

  private launchNativeUdp(ip: string, iface: string): void {
    try {
      const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      this.udpSocket = socket;

      socket.on('error', () => {
        try {
          socket.close();
        } catch {
          // Ignore
        }
        if (this.udpSocket === socket) {
          this.udpSocket = null;
        }
        this.mode = 'standby';
        this.active = false;
        this.established = false;
        this.detail =
          'Modo preview/sandbox (UDP 5353 indisponível). No Debian 13, o pacote .deb configura avahi-daemon automaticamente.';
      });

      socket.on('message', (msg, rinfo) => {
        if (msg.length < 12) return;
        const flags = msg.readUInt16BE(2);
        if ((flags & 0x8000) !== 0) return; // Ignore responses

        const qdCount = msg.readUInt16BE(4);
        let offset = 12;
        for (let i = 0; i < qdCount && offset < msg.length; i += 1) {
          const parsed = parseQuestionName(msg, offset);
          if (!parsed || parsed.nextOffset + 4 > msg.length) break;
          const qtype = msg.readUInt16BE(parsed.nextOffset);
          const qclass = msg.readUInt16BE(parsed.nextOffset + 2);
          offset = parsed.nextOffset + 4;

          if (parsed.name !== this.hostname) continue;

          const wantsUnicast = (qclass & 0x8000) !== 0;
          const destAddr = wantsUnicast ? rinfo.address : MDNS_MULTICAST_ADDR;
          const destPort = wantsUnicast ? rinfo.port : MDNS_PORT;

          if (qtype === 1 || qtype === 255) {
            const latest = detectPrimaryLanInterface();
            const currentIp = latest?.address || this.activeIp;
            if (!currentIp) continue;
            this.activeIp = currentIp;
            if (latest?.iface) this.activeIface = latest.iface;
            const packet = buildMdnsAResponse(this.hostname, currentIp);
            if (!packet) continue;
            socket.send(packet, destPort, destAddr, () => {
              // Ignore transient send errors
            });
          } else if (qtype === 28 && wantsUnicast) {
            // Fast negative AAAA reply for unicast dual-stack queries so clients immediately use A (IPv4)
            socket.send(buildMdnsNoDataResponse(), destPort, destAddr, () => {
              // Ignore
            });
          }
        }
      });

      socket.bind(MDNS_PORT, () => {
        try {
          socket.addMembership(MDNS_MULTICAST_ADDR, ip);
        } catch {
          try {
            socket.addMembership(MDNS_MULTICAST_ADDR);
          } catch {
            this.mode = 'standby';
            this.active = false;
            this.established = false;
            this.detail =
              'Multicast mDNS indisponível neste ambiente. No Debian 13 o avahi-daemon assume automaticamente.';
            return;
          }
        }

        try {
          try {
            socket.setMulticastInterface(ip);
          } catch {
            // Best-effort on sandboxes
          }
          socket.setMulticastTTL(255);
          socket.setMulticastLoopback(true);
          this.mode = 'native-mdns';
          this.active = true;
          this.established = true;
          this.detail = `Anunciado via mDNS nativo UDP 5353 (${this.hostname} → ${ip} via ${iface}).`;

          const sendAnnouncement = () => {
            if (this.udpSocket !== socket) return;
            const announce = buildMdnsAResponse(this.hostname, ip);
            if (announce) {
              socket.send(announce, MDNS_PORT, MDNS_MULTICAST_ADDR, () => {
                // Ignore
              });
            }
          };
          sendAnnouncement();
          setTimeout(sendAnnouncement, 1200);
        } catch {
          this.mode = 'standby';
          this.active = false;
          this.established = false;
          this.detail =
            'Multicast mDNS indisponível neste ambiente. No Debian 13 o avahi-daemon assume automaticamente.';
        }
      });
    } catch {
      this.mode = 'standby';
      this.active = false;
      this.established = false;
      this.detail =
        'mDNS em espera neste ambiente. No Debian 13 o pacote .deb ativa avahi-daemon automaticamente.';
    }
  }

  private stopProcessesOnly(): void {
    const proc = this.avahiProc;
    this.avahiProc = null;
    if (proc && !proc.killed) {
      proc.kill('SIGTERM');
    }

    const sock = this.udpSocket;
    this.udpSocket = null;
    if (sock) {
      try {
        sock.close();
      } catch {
        // Ignore
      }
    }
  }

  stop(): void {
    this.stopped = true;
    this.clearReconnectTimer();
    if (this.monitorTimer) {
      clearInterval(this.monitorTimer);
      this.monitorTimer = null;
    }
    this.stopProcessesOnly();
    this.active = false;
    this.established = false;
  }

  setEndpoint(protocol: 'http' | 'https', panelPort: number): void {
    this.protocol = protocol;
    this.panelPort = panelPort;
    if (!this.stopped && !this.active) {
      this.refresh();
    }
  }

  getHostname(): string {
    return this.hostname;
  }

  getStatus(): HostMdnsStatus {
    const isDefaultPort =
      (this.protocol === 'http' && this.panelPort === 80) ||
      (this.protocol === 'https' && this.panelPort === 443);
    const portSuffix = isDefaultPort ? '' : `:${this.panelPort}`;
    return {
      hostname: this.hostname,
      url: `${this.protocol}://${this.hostname}${portSuffix}`,
      ip: this.activeIp || detectPrimaryLanIpv4(),
      mode: this.mode,
      active: this.active,
      detail: this.detail,
    };
  }

  async diagnose(
    ctx: MdnsDiagnosticContext,
    repairActions?: string[]
  ): Promise<HostMdnsDiagnosticsResponse> {
    const status = this.getStatus();
    const detected = detectPrimaryLanInterface();
    const checks: HostMdnsCheckItem[] = [];
    const hasSystemd = fs.existsSync('/run/systemd/system');

    const [avahiStatusRes, resolveRes, ssRes, journalRes] = await Promise.all([
      hasSystemd
        ? execQuiet('systemctl', ['is-active', 'avahi-daemon.service'], 2500)
        : Promise.resolve({ ok: false, stdout: 'not-systemd', stderr: '' }),
      execQuiet('avahi-resolve', ['-4', '-n', this.hostname], 3500),
      execQuiet('ss', ['-ulnp'], 2500),
      hasSystemd
        ? execQuiet('journalctl', ['-u', 'avahi-daemon.service', '-n', '12', '--no-pager'], 3000)
        : Promise.resolve({ ok: false, stdout: '', stderr: '' }),
    ]);

    const avahiDaemonStatus = avahiStatusRes.stdout || (avahiStatusRes.ok ? 'active' : 'inactive');

    // 1. Detected LAN IP & Interface
    if (detected) {
      checks.push({
        id: 'lan-ip',
        label: 'Interface e IP da LAN',
        status: 'ok',
        detail: `IPv4 detectado: ${detected.address} na interface ${detected.iface}.`,
      });
    } else {
      checks.push({
        id: 'lan-ip',
        label: 'Interface e IP da LAN',
        status: 'error',
        detail: 'Nenhum endereço IPv4 de rede local foi detectado.',
      });
    }

    // 2. avahi-daemon status
    if (!hasSystemd) {
      checks.push({
        id: 'avahi-daemon',
        label: 'Serviço avahi-daemon',
        status: 'warn',
        detail: 'Ambiente sem systemd (preview/container). No Debian 13, o avahi-daemon gerencia o mDNS.',
      });
    } else if (avahiDaemonStatus === 'active') {
      checks.push({
        id: 'avahi-daemon',
        label: 'Serviço avahi-daemon',
        status: 'ok',
        detail: `Ativo (socket Avahi: ${isAvahiSocketAvailable() ? 'OK' : 'ausente'} · D-Bus: ${isDbusSocketAvailable() ? 'OK' : 'ausente'}).`,
      });
    } else {
      checks.push({
        id: 'avahi-daemon',
        label: 'Serviço avahi-daemon',
        status: 'error',
        detail: `Serviço não está ativo (estado atual: ${avahiDaemonStatus}). Clique em "Reparar mDNS" ou execute: sudo systemctl restart avahi-daemon`,
      });
    }

    // 3. Publisher status (avahi-publish or native UDP)
    if (this.active) {
      checks.push({
        id: 'publisher',
        label: 'Publicador mDNS do Painel',
        status: this.mode === 'avahi' && !this.established && this.avahiProc ? 'warn' : 'ok',
        detail:
          this.mode === 'avahi'
            ? `Modo Avahi (${this.established ? 'confirmado' : 'conectando'}${this.avahiProc?.pid ? ` · PID ${this.avahiProc.pid}` : ''})${this.lastAvahiOutput ? ` · ${this.lastAvahiOutput}` : ''}`
            : `Modo mDNS nativo UDP 5353 ativo${this.lastAvahiError ? ` (fallback após: ${this.lastAvahiError})` : ''}.`,
      });
    } else {
      checks.push({
        id: 'publisher',
        label: 'Publicador mDNS do Painel',
        status: 'error',
        detail: this.lastAvahiError
          ? `Inativo: ${this.lastAvahiError}`
          : this.detail,
      });
    }

    // 4. Live self-resolution via avahi-resolve
    let resolvedIp: string | null = null;
    const resolveOutput = resolveRes.stdout || resolveRes.stderr || null;
    if (resolveRes.ok && resolveRes.stdout) {
      const match = resolveRes.stdout.match(/(\d{1,3}(?:\.\d{1,3}){3})/);
      resolvedIp = match?.[1] ?? null;
    }

    if (resolvedIp) {
      const matchesLan = !detected || resolvedIp === detected.address;
      checks.push({
        id: 'avahi-resolve',
        label: `Resolução local (${this.hostname})`,
        status: matchesLan ? 'ok' : 'warn',
        detail: matchesLan
          ? `avahi-resolve retornou ${resolvedIp} corretamente.`
          : `avahi-resolve retornou ${resolvedIp}, mas o IP principal da LAN é ${detected?.address}.`,
      });
    } else if (hasSystemd) {
      checks.push({
        id: 'avahi-resolve',
        label: `Resolução local (${this.hostname})`,
        status: 'error',
        detail: `avahi-resolve falhou: ${resolveOutput || 'tempo esgotado / nome não encontrado'}.`,
      });
    }

    // 5. /etc/avahi/services permissions and XML file
    const avahiServicesPath = '/etc/avahi/services';
    const avahiFilePath = `${avahiServicesPath}/gerenciador-lxc.service`;
    let avahiServiceFile: string | null = null;
    if (fs.existsSync(avahiServicesPath)) {
      const dirMode = readModeOctal(avahiServicesPath);
      const fileMode = readModeOctal(avahiFilePath);
      try {
        avahiServiceFile = fs.existsSync(avahiFilePath)
          ? fs.readFileSync(avahiFilePath, 'utf-8').trim()
          : null;
      } catch {
        avahiServiceFile = null;
      }

      const dirReadable = dirMode === '0755' || dirMode === '0775' || dirMode === '0751';
      const expectedType = this.protocol === 'https' ? '_https._tcp' : '_http._tcp';
      const xmlMatchesHost = Boolean(avahiServiceFile?.includes(`<host-name>${this.hostname}</host-name>`));
      const xmlMatchesProto = Boolean(avahiServiceFile?.includes(`<type>${expectedType}</type>`));
      const xmlMatchesPort = Boolean(avahiServiceFile?.includes(`<port>${this.panelPort}</port>`));

      if (!dirReadable) {
        checks.push({
          id: 'avahi-files',
          label: 'Permissões e XML do Avahi',
          status: 'error',
          detail: `/etc/avahi/services está com permissão ${dirMode ?? '?'} (esperado 0755). O usuário avahi não consegue ler o arquivo.`,
        });
      } else if (!avahiServiceFile || !xmlMatchesHost || !xmlMatchesProto || !xmlMatchesPort) {
        checks.push({
          id: 'avahi-files',
          label: 'Permissões e XML do Avahi',
          status: 'warn',
          detail: `Arquivo ${avahiFilePath} (modo ${fileMode ?? 'ausente'}) está desatualizado para ${expectedType} porta ${this.panelPort} (${this.hostname}). Clique em "Reparar mDNS".`,
        });
      } else {
        checks.push({
          id: 'avahi-files',
          label: 'Permissões e XML do Avahi',
          status: 'ok',
          detail: `${avahiServicesPath} (${dirMode}) e ${avahiFilePath} (${fileMode}) alinhados com ${expectedType}:${this.panelPort}.`,
        });
      }
    }

    // 6. UDP 5353 listeners (detect systemd-resolved conflict or missing listener)
    const udp5353Listeners = ssRes.stdout
      ? ssRes.stdout
          .split('\n')
          .filter((line) => /:5353\b/.test(line))
          .map((line) => line.trim())
      : [];
    if (hasSystemd) {
      const hasAvahiListener = udp5353Listeners.some((line) => /avahi-daemon/i.test(line));
      const hasResolvedListener = udp5353Listeners.some((line) => /systemd-resolve/i.test(line));
      if (hasAvahiListener && !hasResolvedListener) {
        checks.push({
          id: 'udp-5353',
          label: 'Escuta na porta UDP 5353',
          status: 'ok',
          detail: `avahi-daemon escutando na porta 5353/UDP (${udp5353Listeners.length} socket(s)).`,
        });
      } else if (hasResolvedListener) {
        checks.push({
          id: 'udp-5353',
          label: 'Escuta na porta UDP 5353',
          status: 'warn',
          detail:
            'systemd-resolved também está usando UDP 5353, o que pode conflitar com o avahi-daemon. Verifique MulticastDNS=no em /etc/systemd/resolved.conf.',
        });
      } else if (udp5353Listeners.length > 0) {
        checks.push({
          id: 'udp-5353',
          label: 'Escuta na porta UDP 5353',
          status: 'ok',
          detail: `Processo escutando em UDP 5353: ${udp5353Listeners[0]}.`,
        });
      } else {
        checks.push({
          id: 'udp-5353',
          label: 'Escuta na porta UDP 5353',
          status: 'error',
          detail: 'Nenhum processo encontrado escutando na porta UDP 5353.',
        });
      }
    }

    // 7. UFW Firewall check
    if (ctx.ufwActive !== null) {
      if (!ctx.ufwActive) {
        checks.push({
          id: 'ufw-mdns',
          label: 'Firewall do Host (UFW)',
          status: 'ok',
          detail: 'UFW desativado (não bloqueia consultas mDNS 5353/UDP).',
        });
      } else if (ctx.ufwAllowsMdns && ctx.ufwAllowsActivePort !== false) {
        checks.push({
          id: 'ufw-mdns',
          label: 'Firewall do Host (UFW)',
          status: 'ok',
          detail: `UFW ativo com 5353/UDP e porta ${this.panelPort}/TCP liberadas.`,
        });
      } else {
        const missing: string[] = [];
        if (!ctx.ufwAllowsMdns) missing.push('5353/UDP (mDNS)');
        if (ctx.ufwAllowsActivePort === false) missing.push(`${this.panelPort}/TCP (${this.protocol.toUpperCase()})`);
        checks.push({
          id: 'ufw-mdns',
          label: 'Firewall do Host (UFW)',
          status: 'error',
          detail: `UFW está ativo sem regra explícita para ${missing.join(' e ')}. Clique em "Reparar mDNS" ou libere na aba Firewall.`,
        });
      }
    }

    // 8. TLS certificate SAN check when HTTPS is active
    let tlsCoversMdns: boolean | null = null;
    if (ctx.httpsEnabled) {
      const targetLower = this.hostname.toLowerCase();
      const cnMatches = (ctx.tlsCertCommonName || '').toLowerCase() === targetLower;
      const sanMatches = ctx.tlsCertSans.some((san) => san.toLowerCase() === targetLower);
      tlsCoversMdns = cnMatches || sanMatches;

      checks.push({
        id: 'tls-san',
        label: 'Certificado HTTPS (SAN mDNS)',
        status: tlsCoversMdns ? 'ok' : 'warn',
        detail: tlsCoversMdns
          ? `Certificado ativo cobre ${this.hostname}. Lembre-se de acessar explicitamente via ${status.url} (porta HTTP 80 fica fechada com HTTPS).`
          : `O certificado ativo (CN: ${ctx.tlsCertCommonName ?? '?'}) NÃO inclui ${this.hostname} nos SANs. Gere um novo certificado em Segurança → HTTPS / TLS para incluir ${this.hostname}.`,
      });
    }

    // 9. /etc/nsswitch.conf check
    try {
      if (fs.existsSync('/etc/nsswitch.conf')) {
        const nss = fs.readFileSync('/etc/nsswitch.conf', 'utf-8');
        const hostsLine = nss.match(/^\s*hosts:\s*(.+)$/m)?.[1]?.trim() || '';
        const hasMdns = /mdns/i.test(hostsLine);
        if (!hasMdns && hasSystemd) {
          checks.push({
            id: 'nsswitch',
            label: 'Resolução NSS (.local no host)',
            status: 'warn',
            detail: `A linha hosts de /etc/nsswitch.conf não inclui mdns4_minimal (${hostsLine || 'vazia'}).`,
          });
        }
      }
    } catch {
      // ignore
    }

    const avahiJournalTail = journalRes.stdout
      ? journalRes.stdout
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean)
          .slice(-12)
      : [];

    const errorCount = checks.filter((c) => c.status === 'error').length;
    const warnCount = checks.filter((c) => c.status === 'warn').length;
    const summary =
      errorCount > 0
        ? `${errorCount} problema(s) encontrado(s) na configuração mDNS do servidor.`
        : warnCount > 0
          ? `mDNS operacional no servidor com ${warnCount} aviso(s) de atenção (verifique certificado SAN / acesso via https://).`
          : `mDNS saudável no servidor (${this.hostname} → ${resolvedIp || detected?.address || '?'}). Se falhar apenas no navegador, verifique https:// explícito, firewall/VPN do cliente ou DNS-over-HTTPS.`;

    return {
      checkedAt: new Date().toISOString(),
      hostname: this.hostname,
      url: status.url,
      protocol: this.protocol,
      port: this.panelPort,
      detectedIp: detected?.address ?? null,
      detectedIface: detected?.iface ?? null,
      mode: this.mode,
      active: this.active,
      established: this.established,
      avahiPid: this.avahiProc?.pid ?? null,
      lastAvahiOutput: this.lastAvahiOutput,
      lastAvahiError: this.lastAvahiError,
      avahiDaemonStatus,
      resolvedIp,
      resolveOutput,
      udp5353Listeners,
      ufwActive: ctx.ufwActive,
      ufwAllowsMdns: ctx.ufwAllowsMdns,
      tlsCoversMdns,
      avahiServiceFile,
      avahiJournalTail,
      checks,
      summary,
      ...(repairActions ? { repairActions } : {}),
    };
  }

  async repair(ctx: MdnsRepairContext): Promise<HostMdnsDiagnosticsResponse> {
    const actions: string[] = [];

    // 1. Migrate legacy hostname in /etc/default/gerenciador-lxc if present
    const defaultEnvPath = '/etc/default/gerenciador-lxc';
    if (isRunningAsRoot() && fs.existsSync(defaultEnvPath)) {
      try {
        const content = fs.readFileSync(defaultEnvPath, 'utf-8');
        if (content.includes('gerenciado-lxc.local')) {
          const updated = content.replace(/gerenciado-lxc\.local/g, DEFAULT_MDNS_HOSTNAME);
          fs.writeFileSync(defaultEnvPath, updated, { encoding: 'utf-8', mode: 0o644 });
          process.env.LXC_MDNS_HOSTNAME = DEFAULT_MDNS_HOSTNAME;
          this.hostname = DEFAULT_MDNS_HOSTNAME;
          actions.push('Migrado /etc/default/gerenciador-lxc para gerenciador-lxc.local.');
        } else {
          const envMatch = content.match(/^\s*LXC_MDNS_HOSTNAME\s*=\s*(.+)$/m);
          if (envMatch?.[1]) {
            const parsed = normalizeMdnsHostname(envMatch[1]);
            process.env.LXC_MDNS_HOSTNAME = parsed;
            this.hostname = parsed;
          }
        }
      } catch {
        // ignore
      }
    }

    // 2. Repair /etc/avahi/services permissions & rewrite XML
    ctx.syncAvahiXml(this.protocol === 'https', this.panelPort, false);
    actions.push('Permissões de /etc/avahi/services (0755) e XML do serviço verificados/atualizados.');

    // 3. Open UDP 5353 in UFW if UFW is active and missing the rule
    if (ctx.ufwActive && !ctx.ufwAllowsMdns && ctx.allowUfwMdns) {
      try {
        const opened = await ctx.allowUfwMdns();
        if (opened) {
          actions.push('Regra 5353/UDP (mDNS Avahi) liberada no UFW.');
        }
      } catch {
        actions.push('Não foi possível adicionar 5353/UDP automaticamente no UFW.');
      }
    }

    // 4. Restart avahi-daemon and wait for socket readiness
    if (isRunningAsRoot() && fs.existsSync('/run/systemd/system')) {
      const restartRes = await execQuiet('systemctl', ['restart', 'avahi-daemon.service'], 8000);
      if (restartRes.ok) {
        actions.push('Serviço avahi-daemon reiniciado.');
      } else {
        actions.push(`Falha ao reiniciar avahi-daemon: ${restartRes.stderr || 'erro desconhecido'}.`);
      }

      const waitUntil = Date.now() + 2500;
      while (Date.now() < waitUntil && !isAvahiSocketAvailable()) {
        await new Promise((r) => setTimeout(r, 200));
      }
    }

    // 5. Refresh publisher and wait briefly for avahi-publish to establish
    this.refresh(this.hostname);
    actions.push(`Publicador mDNS reiniciado para ${this.hostname}.`);
    await new Promise((r) => setTimeout(r, 1500));

    const refreshedCtx = await ctx.refreshContext();
    systemLogService.record({
      level: 'info',
      category: 'system',
      source: 'mdnsService.repair',
      message: `Reparo mDNS executado para ${this.hostname}: ${actions.join(' ')}`,
    });
    return this.diagnose(refreshedCtx, actions);
  }
}

export const mdnsService = new MdnsResponderService();
