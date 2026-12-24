import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import dgram from 'node:dgram';
import fs from 'node:fs';
import os from 'node:os';
import type { HostMdnsStatus } from '../types/lxc.ts';
import { systemLogService } from './systemLogService.ts';

const MDNS_MULTICAST_ADDR = '224.0.0.251';
const MDNS_PORT = 5353;
const DEFAULT_MDNS_HOSTNAME = 'gerenciador-lxc.local';
const MDNS_LABEL_REGEX =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.local$/;

const VIRTUAL_IFACE_PATTERN =
  /^(?:lo|docker\d*|br-[0-9a-f]{6,}|lxcbr\d*|virbr\d*|veth.*|cni\d*|flannel.*|podman\d*|cali.*|tun\d*|tap\d*|wg\d*|tailscale\d*|zt.*|kube.*|dummy\d*)$/i;

const PHYSICAL_IFACE_PATTERN = /^(?:en[opsx]|eth|wl|bond|team)/i;

function normalizeMdnsHostname(raw?: string): string {
  const cleaned = (raw || DEFAULT_MDNS_HOSTNAME).trim().toLowerCase().replace(/\.$/, '');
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

class MdnsResponderService {
  private hostname = normalizeMdnsHostname(process.env.LXC_MDNS_HOSTNAME);
  private panelPort = 3000;
  private protocol: 'http' | 'https' = 'http';
  private mode: HostMdnsStatus['mode'] = 'standby';
  private active = false;
  private activeIp: string | null = null;
  private activeIface: string | null = null;
  private detail = 'Aguardando inicialização mDNS.';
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

      if (!this.active) {
        this.startPublisher();
        return;
      }

      // If we fell back to native UDP while Avahi was temporarily down, retry Avahi cleanly
      if (this.mode === 'native-mdns' && isAvahiSocketAvailable() && findAvahiPublishBinary()) {
        this.consecutiveAvahiFailures = 0;
        this.startPublisher();
      }
    }, 20000);
  }

  refresh(): void {
    if (this.stopped) return;
    this.consecutiveAvahiFailures = 0;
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

    if (!detected) {
      this.mode = 'standby';
      this.active = false;
      this.detail = 'Nenhum IPv4 de rede local detectado para anúncio mDNS.';
      return;
    }

    const avahiAvailable = isAvahiSocketAvailable();
    const systemLocalHost = getSystemLocalHostname();

    // If the host's own Linux hostname already matches the mDNS target, avahi-daemon
    // publishes the A record natively — spawning avahi-publish -a would cause Local name collision.
    if (avahiAvailable && systemLocalHost === this.hostname) {
      this.mode = 'avahi';
      this.active = true;
      this.consecutiveAvahiFailures = 0;
      this.detail = `Anunciado nativamente pelo avahi-daemon (${this.hostname} → ${detected.address} via ${detected.iface}).`;
      return;
    }

    const avahiBin = findAvahiPublishBinary();
    if (avahiBin && avahiAvailable) {
      this.launchAvahi(avahiBin, detected.address, detected.iface);
      return;
    }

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
      this.detail = `Anunciado via avahi-daemon (${this.hostname} → ${ip} via ${iface}).`;

      let lastStderr = '';
      const startedAt = Date.now();

      // Drain stdout/stderr so pipes never block and errors are captured for diagnostics
      proc.stdout?.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf-8').trim();
        if (text.includes('Established under name')) {
          this.consecutiveAvahiFailures = 0;
        }
      });

      proc.stderr?.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf-8').trim();
        if (text) {
          lastStderr = text.split('\n').pop()?.trim() || text;
        }
      });

      proc.on('exit', (code, signal) => {
        if (this.avahiProc !== proc) {
          return;
        }
        this.avahiProc = null;
        if (this.stopped) return;

        // If Avahi reports Local name collision because the host already publishes this exact name,
        // avoid tight crash loops and treat Avahi's native record as active when hostname matches.
        if (/local name collision/i.test(lastStderr) && getSystemLocalHostname() === this.hostname) {
          this.mode = 'avahi';
          this.active = true;
          this.consecutiveAvahiFailures = 0;
          this.detail = `Anunciado nativamente pelo avahi-daemon (${this.hostname} → ${ip} via ${iface}).`;
          return;
        }

        const ranForMs = Date.now() - startedAt;
        if (ranForMs > 15_000) {
          // Process ran healthy for a while (likely disconnected by avahi-daemon reload/restart)
          this.consecutiveAvahiFailures = 1;
        } else {
          this.consecutiveAvahiFailures += 1;
        }

        this.active = false;
        const reason = lastStderr || (signal ? `sinal ${signal}` : `código ${code ?? '?'}`);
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
        if (!this.stopped) {
          systemLogService.record({
            level: 'warn',
            category: 'system',
            source: 'mdnsService.avahi',
            message: `Falha ao iniciar avahi-publish (${err.message}); usando mDNS nativo UDP 5353.`,
          });
          this.launchNativeUdp(ip, iface);
        }
      });
    } catch {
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

          if (parsed.name === this.hostname && (qtype === 1 || qtype === 255)) {
            const latest = detectPrimaryLanInterface();
            const currentIp = latest?.address || this.activeIp;
            if (!currentIp) continue;
            this.activeIp = currentIp;
            if (latest?.iface) this.activeIface = latest.iface;
            const packet = buildMdnsAResponse(this.hostname, currentIp);
            if (!packet) continue;
            const wantsUnicast = (qclass & 0x8000) !== 0;
            const destAddr = wantsUnicast ? rinfo.address : MDNS_MULTICAST_ADDR;
            const destPort = wantsUnicast ? rinfo.port : MDNS_PORT;
            socket.send(packet, destPort, destAddr, () => {
              // Ignore transient send errors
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
            this.detail =
              'Multicast mDNS indisponível neste ambiente. No Debian 13 o avahi-daemon assume automaticamente.';
            return;
          }
        }

        try {
          socket.setMulticastTTL(255);
          socket.setMulticastLoopback(true);
          this.mode = 'native-mdns';
          this.active = true;
          this.detail = `Anunciado via mDNS nativo UDP 5353 (${this.hostname} → ${ip} via ${iface}).`;

          // Send unsolicited announcement packet
          const announce = buildMdnsAResponse(this.hostname, ip);
          if (announce) {
            socket.send(announce, MDNS_PORT, MDNS_MULTICAST_ADDR, () => {
              // Ignore
            });
          }
        } catch {
          this.mode = 'standby';
          this.active = false;
          this.detail =
            'Multicast mDNS indisponível neste ambiente. No Debian 13 o avahi-daemon assume automaticamente.';
        }
      });
    } catch {
      this.mode = 'standby';
      this.active = false;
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
  }

  setEndpoint(protocol: 'http' | 'https', panelPort: number): void {
    this.protocol = protocol;
    this.panelPort = panelPort;
    if (!this.stopped && !this.active) {
      this.refresh();
    }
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
}

export const mdnsService = new MdnsResponderService();
