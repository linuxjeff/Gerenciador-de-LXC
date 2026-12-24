import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import dgram from 'node:dgram';
import fs from 'node:fs';
import os from 'node:os';
import type { HostMdnsStatus } from '../types/lxc.ts';

const MDNS_MULTICAST_ADDR = '224.0.0.251';
const MDNS_PORT = 5353;
const DEFAULT_MDNS_HOSTNAME = 'gerenciado-lxc.local';
const MDNS_LABEL_REGEX = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.local$/;

function normalizeMdnsHostname(raw?: string): string {
  const cleaned = (raw || DEFAULT_MDNS_HOSTNAME).trim().toLowerCase().replace(/\.$/, '');
  const withSuffix = cleaned.endsWith('.local') ? cleaned : `${cleaned}.local`;
  if (MDNS_LABEL_REGEX.test(withSuffix)) {
    return withSuffix;
  }
  return DEFAULT_MDNS_HOSTNAME;
}

function detectPrimaryLanIpv4(): string | null {
  const ifaces = os.networkInterfaces();
  const candidates: Array<{ name: string; address: string; isBridge: boolean }> = [];

  for (const [name, entries] of Object.entries(ifaces)) {
    if (!entries || name === 'lo') continue;
    for (const entry of entries) {
      if (entry.family !== 'IPv4' || entry.internal) continue;
      if (entry.address.startsWith('169.254.')) continue;
      const isBridge =
        fs.existsSync(`/sys/class/net/${name}/bridge`) || /^(br|lxcbr|virbr)\d*/.test(name);
      candidates.push({ name, address: entry.address, isBridge });
    }
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => {
    if (a.name === 'br0' && b.name !== 'br0') return -1;
    if (b.name === 'br0' && a.name !== 'br0') return 1;
    if (a.isBridge !== b.isBridge) return a.isBridge ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return candidates[0].address;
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
  private detail = 'Aguardando inicialização mDNS.';
  private avahiProc: ChildProcess | null = null;
  private udpSocket: dgram.Socket | null = null;
  private monitorTimer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;

  start(panelPort: number, protocol: 'http' | 'https' = 'http'): void {
    this.stopped = false;
    this.panelPort = panelPort;
    this.protocol = protocol;
    this.hostname = normalizeMdnsHostname(process.env.LXC_MDNS_HOSTNAME);
    this.startPublisher();

    if (this.monitorTimer) clearInterval(this.monitorTimer);
    this.monitorTimer = setInterval(() => {
      if (this.stopped) return;
      const latestIp = detectPrimaryLanIpv4();
      if (this.mode === 'avahi' && latestIp && latestIp !== this.activeIp) {
        this.restartAvahi(latestIp);
      } else if (!this.active && latestIp && isAvahiSocketAvailable() && findAvahiPublishBinary()) {
        this.startPublisher();
      }
    }, 30000);
  }

  private startPublisher(): void {
    this.stopProcessesOnly();
    const ip = detectPrimaryLanIpv4();
    this.activeIp = ip;

    if (!ip) {
      this.mode = 'standby';
      this.active = false;
      this.detail = 'Nenhum IPv4 de rede local detectado para anúncio mDNS.';
      return;
    }

    const avahiBin = findAvahiPublishBinary();
    if (avahiBin && isAvahiSocketAvailable()) {
      this.launchAvahi(avahiBin, ip);
      return;
    }

    this.launchNativeUdp(ip);
  }

  private restartAvahi(newIp: string): void {
    const avahiBin = findAvahiPublishBinary();
    if (!avahiBin || !isAvahiSocketAvailable()) {
      this.startPublisher();
      return;
    }
    this.stopProcessesOnly();
    this.activeIp = newIp;
    this.launchAvahi(avahiBin, newIp);
  }

  private launchAvahi(avahiBin: string, ip: string): void {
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
      this.detail = `Anunciado via avahi-daemon (${this.hostname} → ${ip}).`;

      proc.on('exit', () => {
        if (this.avahiProc === proc) {
          this.avahiProc = null;
        }
        if (!this.stopped && this.mode === 'avahi') {
          this.active = false;
          this.detail = 'avahi-publish encerrado; aguardando reconexão.';
        }
      });

      proc.on('error', () => {
        if (this.avahiProc === proc) {
          this.avahiProc = null;
        }
        if (!this.stopped) {
          this.launchNativeUdp(ip);
        }
      });
    } catch {
      this.launchNativeUdp(ip);
    }
  }

  private launchNativeUdp(ip: string): void {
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
            const currentIp = detectPrimaryLanIpv4() || this.activeIp;
            if (!currentIp) continue;
            this.activeIp = currentIp;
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
          socket.addMembership(MDNS_MULTICAST_ADDR);
          socket.setMulticastTTL(255);
          socket.setMulticastLoopback(true);
          this.mode = 'native-mdns';
          this.active = true;
          this.detail = `Anunciado via mDNS nativo UDP 5353 (${this.hostname} → ${ip}).`;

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
    if (this.avahiProc && !this.avahiProc.killed) {
      this.avahiProc.kill('SIGTERM');
    }
    this.avahiProc = null;

    if (this.udpSocket) {
      try {
        this.udpSocket.close();
      } catch {
        // Ignore
      }
      this.udpSocket = null;
    }
  }

  stop(): void {
    this.stopped = true;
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
