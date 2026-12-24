import { spawn, type ChildProcess } from 'node:child_process';
import type { WebSocket } from 'ws';
import type { DockerContainer, LxcContainer } from '../types/lxc.ts';
import { DockerValidationError, dockerService, validateDockerName } from './dockerService.ts';
import { hostService } from './hostService.ts';
import { logService } from './logService.ts';
import { LxcValidationError, lxcService, validateContainerName } from './lxcService.ts';

interface ClientTerminalMessage {
  type?: string;
  data?: unknown;
  cols?: unknown;
  rows?: unknown;
}

const PYTHON_PTY_BRIDGE = `
import errno, fcntl, json, os, pty, selectors, signal, struct, sys, termios

driver = sys.argv[1]
name = sys.argv[2]
init_cols = max(20, min(400, int(sys.argv[3])))
init_rows = max(5, min(200, int(sys.argv[4])))

def set_winsize(fd, rows, cols):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))

pid, master_fd = pty.fork()
if pid == 0:
    shell_cmd = "if command -v bash >/dev/null 2>&1; then exec bash -il; else exec sh -i; fi"
    if driver == "host":
        os.execvp("env", [
            "env", "TERM=xterm-256color", "LANG=C.UTF-8",
            "/bin/sh", "-c", shell_cmd
        ])
    elif driver == "lxc-legacy-cli":
        os.execvp("lxc-attach", [
            "lxc-attach", "-n", name, "--",
            "env", "TERM=xterm-256color", "LANG=C.UTF-8",
            "/bin/sh", "-c", shell_cmd
        ])
    elif driver == "docker-cli":
        os.execvp("docker", [
            "docker", "exec", "-it", name,
            "env", "TERM=xterm-256color", "LANG=C.UTF-8",
            "/bin/sh", "-c", shell_cmd
        ])
    else:
        os.execvp("lxc", [
            "lxc", "exec", name, "--",
            "env", "TERM=xterm-256color", "LANG=C.UTF-8",
            "/bin/sh", "-c", shell_cmd
        ])
    os._exit(127)

set_winsize(master_fd, init_rows, init_cols)
os.set_blocking(master_fd, False)

sel = selectors.DefaultSelector()
sel.register(master_fd, selectors.EVENT_READ, "pty")
stdin_fd = sys.stdin.fileno()
os.set_blocking(stdin_fd, False)
sel.register(stdin_fd, selectors.EVENT_READ, "stdin")

stdin_buf = b""
running = True
while running:
    events = sel.select(timeout=0.5)
    for key, _ in events:
        if key.data == "pty":
            try:
                chunk = os.read(master_fd, 4096)
            except OSError as exc:
                if exc.errno in (errno.EIO, errno.EBADF):
                    running = False
                    break
                raise
            if not chunk:
                running = False
                break
            sys.stdout.buffer.write(chunk)
            sys.stdout.buffer.flush()
        elif key.data == "stdin":
            try:
                data = os.read(stdin_fd, 4096)
            except BlockingIOError:
                continue
            if not data:
                running = False
                break
            stdin_buf += data
            while b"\\n" in stdin_buf:
                line, stdin_buf = stdin_buf.split(b"\\n", 1)
                if not line:
                    continue
                try:
                    msg = json.loads(line.decode("utf-8", errors="ignore"))
                except Exception:
                    continue
                t = msg.get("t")
                if t == "i":
                    payload = msg.get("d", "")
                    if isinstance(payload, str) and payload:
                        os.write(master_fd, payload.encode("utf-8", errors="ignore"))
                elif t == "r":
                    c = max(20, min(400, int(msg.get("c", 80))))
                    r = max(5, min(200, int(msg.get("r", 24))))
                    try:
                        set_winsize(master_fd, r, c)
                        os.kill(pid, signal.SIGWINCH)
                    except Exception:
                        pass

try:
    _, status = os.waitpid(pid, 0)
    code = os.waitstatus_to_exitcode(status)
except Exception:
    code = 0
sys.exit(code)
`;

function sendJson(ws: WebSocket, payload: Record<string, unknown>): void {
  if (ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function clampDim(value: unknown, min: number, max: number, fallback: number): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(num)));
}

function runPreviewCommand(container: LxcContainer, rawCmd: string): {
  output: string;
  clear?: boolean;
  exit?: boolean;
} {
  const cmd = rawCmd.trim();
  if (!cmd) return { output: '' };

  const [bin, ...args] = cmd.split(/\s+/);
  const argLine = args.join(' ');

  switch (bin) {
    case 'help':
      return {
        output: [
          'Comandos disponíveis no terminal de preview:',
          '  hostname, whoami, id, uname -a, cat /etc/os-release',
          '  ip addr, ip route, free -h, df -h, lscpu, ps aux, env, ls, clear, exit',
          '',
          'Em produção no Debian 13, este terminal abre uma sessão PTY real via lxc-attach.',
        ].join('\r\n'),
      };
    case 'clear':
      return { output: '', clear: true };
    case 'exit':
    case 'logout':
      return { output: 'logout', exit: true };
    case 'whoami':
      return { output: 'root' };
    case 'id':
      return { output: 'uid=0(root) gid=0(root) groups=0(root)' };
    case 'hostname':
      return { output: container.name };
    case 'uname':
      return {
        output:
          argLine === '-a'
            ? `Linux ${container.name} 6.12.0-amd64 #1 SMP PREEMPT_DYNAMIC Debian 13 x86_64 GNU/Linux`
            : 'Linux',
      };
    case 'pwd':
      return { output: '/root' };
    case 'ls':
      return { output: 'app  config  logs  scripts' };
    case 'ip': {
      if (args[0]?.startsWith('r')) {
        return {
          output: container.gateway
            ? `default via ${container.gateway} dev eth0\r\n${container.ipv4 ?? '192.168.1.0/24'} dev eth0 proto kernel scope link`
            : `default dev eth0 scope link`,
        };
      }
      return {
        output: [
          '1: lo: <LOOPBACK,UP,LOWER_UP> mtu 65536 state UNKNOWN',
          '    inet 127.0.0.1/8 scope host lo',
          `2: eth0@if12: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 state UP`,
          `    inet ${container.ipv4 ?? '10.0.3.10/24'} scope global eth0`,
        ].join('\r\n'),
      };
    }
    case 'free':
      return {
        output: [
          '               total        used        free      shared  buff/cache   available',
          `Mem:           ${container.memoryLimit.padEnd(12)} 92 MB       ${container.memoryLimit}`,
          `Swap:          ${container.swapLimit.padEnd(12)} 0 MB        ${container.swapLimit}`,
        ].join('\r\n'),
      };
    case 'df':
      return {
        output: [
          'Filesystem      Size  Used Avail Use% Mounted on',
          `/dev/loop0      ${container.diskQuota.padEnd(5)} 840M  ${container.diskQuota.padEnd(5)}  12% /   (${container.filesystem})`,
        ].join('\r\n'),
      };
    case 'lscpu':
      return {
        output: [
          `Architecture:        ${container.architecture}`,
          `CPU(s) limit:        ${container.cpuLimit}`,
          `Backing store:       ${container.backingStore} (${container.filesystem})`,
        ].join('\r\n'),
      };
    case 'ps':
      return {
        output: [
          '  PID TTY          TIME CMD',
          '    1 ?        00:00:01 systemd',
          '   94 ?        00:00:00 systemd-journald',
          `  218 pts/0    00:00:00 bash (${container.name})`,
        ].join('\r\n'),
      };
    case 'env':
      return {
        output: [
          `HOSTNAME=${container.name}`,
          'TERM=xterm-256color',
          'USER=root',
          'HOME=/root',
          `LXC_BRIDGE=${container.bridge}`,
          `LXC_IMAGE=${container.image}`,
        ].join('\r\n'),
      };
    case 'cat':
      if (argLine === '/etc/os-release') {
        return {
          output: [
            `PRETTY_NAME="LXC Guest (${container.image})"`,
            `ID=${container.image.split(':')[0] || 'debian'}`,
            `VERSION_CODENAME=${container.image.split(':')[1] || 'trixie'}`,
          ].join('\r\n'),
        };
      }
      if (argLine === '/etc/resolv.conf') {
        return { output: `nameserver ${container.dns ?? container.gateway ?? '192.168.1.1'}` };
      }
      return { output: `cat: ${argLine || '(vazio)'}: arquivo não encontrado no modo preview` };
    default:
      return {
        output: `sh: ${bin}: no modo preview estão disponíveis apenas comandos de inspeção (digite "help"). No Debian 13 real o shell completo é executado via lxc-attach.`,
      };
  }
}

export async function attachTerminalSession(
  ws: WebSocket,
  rawName: string,
  initialCols = 80,
  initialRows = 24
): Promise<void> {
  let name: string;
  try {
    name = validateContainerName(rawName);
  } catch (error) {
    sendJson(ws, {
      type: 'error',
      message: error instanceof Error ? error.message : 'Nome de contêiner inválido.',
    });
    ws.close(1008, 'Invalid container name');
    return;
  }

  let context: Awaited<ReturnType<typeof lxcService.getTerminalContext>>;
  try {
    context = await lxcService.getTerminalContext(name);
  } catch (error) {
    const message =
      error instanceof LxcValidationError
        ? error.message
        : 'Não foi possível localizar o contêiner.';
    sendJson(ws, { type: 'error', message });
    ws.close(1008, 'Container lookup failed');
    return;
  }

  const { driver, container } = context;

  if (container.state !== 'RUNNING') {
    sendJson(ws, {
      type: 'stopped',
      message: `O contêiner "${container.name}" está parado. Inicie o contêiner para abrir o terminal.`,
    });
    return;
  }

  const cols = clampDim(initialCols, 20, 400, 80);
  const rows = clampDim(initialRows, 5, 200, 24);

  if (driver === 'lxc-legacy-cli' || driver === 'incus-lxd-cli') {
    let child: ChildProcess | null = null;
    let forceKillTimer: NodeJS.Timeout | null = null;
    let closed = false;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (child && child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGTERM');
        } catch {
          // process already gone
        }
        forceKillTimer = setTimeout(() => {
          forceKillTimer = null;
          if (child && child.exitCode === null && child.signalCode === null) {
            try {
              child.kill('SIGKILL');
            } catch {
              // ignore
            }
          }
        }, 1200);
        forceKillTimer.unref();
      }
    };

    try {
      child = spawn(
        'python3',
        ['-u', '-c', PYTHON_PTY_BRIDGE, driver, container.name, String(cols), String(rows)],
        {
          shell: false,
          stdio: ['pipe', 'pipe', 'pipe'],
          env: {
            ...process.env,
            TERM: 'xterm-256color',
            LANG: 'C.UTF-8',
          },
        }
      );

      child.stdin?.on('error', () => {
        // Ignore EPIPE if child exits concurrently with client input
      });

      logService.recordLifecycleEvent(
        container.name,
        'system',
        `[terminal] Sessão interativa aberta (${driver}).`,
        'console'
      );

      sendJson(ws, {
        type: 'ready',
        driver,
        containerName: container.name,
        ptyMode: 'live-pty',
      });

      child.stdout?.on('data', (chunk: Buffer) => {
        sendJson(ws, { type: 'output', data: chunk.toString('utf-8') });
      });

      child.stderr?.on('data', (chunk: Buffer) => {
        sendJson(ws, { type: 'output', data: chunk.toString('utf-8') });
      });

      child.on('exit', (code) => {
        if (forceKillTimer) {
          clearTimeout(forceKillTimer);
          forceKillTimer = null;
        }
        if (!closed) {
          sendJson(ws, {
            type: 'exit',
            code,
            message: `Sessão do terminal encerrada (código ${code ?? 0}).`,
          });
        }
        cleanup();
      });

      child.on('error', (err) => {
        sendJson(ws, {
          type: 'error',
          message: `Falha ao abrir PTY do contêiner: ${err.message}`,
        });
        cleanup();
      });

      ws.on('message', (raw) => {
        if (closed || !child?.stdin?.writable) return;
        try {
          const parsed = JSON.parse(raw.toString('utf-8')) as ClientTerminalMessage;
          if (parsed.type === 'input' && typeof parsed.data === 'string') {
            child.stdin.write(JSON.stringify({ t: 'i', d: parsed.data.slice(0, 8192) }) + '\n');
          } else if (parsed.type === 'resize') {
            const c = clampDim(parsed.cols, 20, 400, 80);
            const r = clampDim(parsed.rows, 5, 200, 24);
            child.stdin.write(JSON.stringify({ t: 'r', c, r }) + '\n');
          }
        } catch {
          // Ignore malformed frame
        }
      });

      ws.on('close', cleanup);
      ws.on('error', cleanup);
      return;
    } catch (err) {
      cleanup();
      sendJson(ws, {
        type: 'error',
        message: err instanceof Error ? err.message : 'Erro ao iniciar PTY.',
      });
      return;
    }
  }

  // Sandbox preview interactive shell bound to container metadata
  let lineBuffer = '';
  const history: string[] = [];
  let historyIdx = -1;
  const prompt = `\r\n\x1b[1;32mroot@${container.name}\x1b[0m:\x1b[1;34m~\x1b[0m# `;

  sendJson(ws, {
    type: 'ready',
    driver,
    containerName: container.name,
    ptyMode: 'preview-shell',
  });

  sendJson(ws, {
    type: 'output',
    data: [
      `\x1b[36mConectado a ${container.name} (${container.image} · ${container.ipv4 ?? 'DHCP'} · ${container.bridge})\x1b[0m`,
      `\x1b[33mModo preview (sem daemon LXC no sandbox) — no Debian 13 real este terminal conecta diretamente via lxc-attach.\x1b[0m`,
      `Digite \x1b[1mhelp\x1b[0m para testar comandos de inspeção.`,
    ].join('\r\n') + prompt,
  });

  logService.recordLifecycleEvent(
    container.name,
    'system',
    `[terminal] Sessão interativa aberta (preview WebSocket).`,
    'console'
  );

  ws.on('message', (raw) => {
    try {
      const parsed = JSON.parse(raw.toString('utf-8')) as ClientTerminalMessage;
      if (parsed.type !== 'input' || typeof parsed.data !== 'string') return;
      const input = parsed.data.slice(0, 4096);

      // Handle Up / Down arrow escape sequences for command history
      if (input === '\x1b[A') {
        if (history.length === 0) return;
        historyIdx = historyIdx <= 0 ? history.length - 1 : historyIdx - 1;
        const prevCmd = history[historyIdx] ?? '';
        const clearLine = '\b \b'.repeat(lineBuffer.length);
        lineBuffer = prevCmd;
        sendJson(ws, { type: 'output', data: clearLine + prevCmd });
        return;
      }
      if (input === '\x1b[B') {
        if (history.length === 0) return;
        const clearLine = '\b \b'.repeat(lineBuffer.length);
        if (historyIdx >= history.length - 1 || historyIdx === -1) {
          historyIdx = -1;
          lineBuffer = '';
          sendJson(ws, { type: 'output', data: clearLine });
        } else {
          historyIdx += 1;
          const nextCmd = history[historyIdx] ?? '';
          lineBuffer = nextCmd;
          sendJson(ws, { type: 'output', data: clearLine + nextCmd });
        }
        return;
      }

      for (const ch of input) {
        if (ch === '\r' || ch === '\n') {
          const executed = lineBuffer;
          lineBuffer = '';
          historyIdx = -1;
          if (executed.trim()) {
            history.push(executed.trim());
            if (history.length > 50) history.shift();
          }
          const result = runPreviewCommand(container, executed);
          if (result.clear) {
            sendJson(ws, {
              type: 'output',
              data: '\x1b[2J\x1b[H' + prompt.replace(/^\r\n/, ''),
            });
            continue;
          }
          if (result.exit) {
            sendJson(ws, { type: 'output', data: '\r\nlogout\r\n' });
            sendJson(ws, {
              type: 'exit',
              code: 0,
              message: 'Sessão encerrada pelo usuário.',
            });
            return;
          }
          const body = result.output ? `\r\n${result.output}` : '';
          sendJson(ws, { type: 'output', data: `${body}${prompt}` });
        } else if (ch === '\x7f' || ch === '\b') {
          if (lineBuffer.length > 0) {
            lineBuffer = lineBuffer.slice(0, -1);
            sendJson(ws, { type: 'output', data: '\b \b' });
          }
        } else if (ch === '\x03') {
          lineBuffer = '';
          sendJson(ws, { type: 'output', data: `^C${prompt}` });
        } else if (ch === '\x0c') {
          sendJson(ws, {
            type: 'output',
            data: `\x1b[2J\x1b[H\x1b[1;32mroot@${container.name}\x1b[0m:\x1b[1;34m~\x1b[0m# ${lineBuffer}`,
          });
        } else if (ch >= ' ') {
          lineBuffer += ch;
          sendJson(ws, { type: 'output', data: ch });
        }
      }
    } catch {
      // Ignore malformed client message
    }
  });
}

function formatGiB(bytes: number): string {
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)}G`;
}

function formatMiB(bytes: number): string {
  return `${Math.round(bytes / (1024 * 1024))}M`;
}

async function runHostPreviewCommand(
  rawCmd: string,
  panelPort: number
): Promise<{
  output: string;
  clear?: boolean;
  exit?: boolean;
}> {
  const cmd = rawCmd.trim();
  if (!cmd) return { output: '' };

  const [bin, ...args] = cmd.split(/\s+/);
  const argLine = args.join(' ');

  if (bin === 'clear') return { output: '', clear: true };
  if (bin === 'exit' || bin === 'logout') return { output: 'logout', exit: true };
  if (bin === 'help') {
    return {
      output: [
        'Comandos de inspeção disponíveis no terminal do host (preview):',
        '  hostname, uname -a, uptime, whoami, id, lscpu',
        '  free -h, df -h, ip addr, lxc-ls -f, systemctl status, clear, exit',
        '',
        'Em produção no Debian 13, este terminal abre um shell PTY real (/bin/bash) no servidor host.',
      ].join('\r\n'),
    };
  }

  const metrics = await hostService.getHostMetrics(panelPort);

  switch (bin) {
    case 'whoami':
      return { output: 'root' };
    case 'id':
      return { output: 'uid=0(root) gid=0(root) groups=0(root)' };
    case 'hostname':
      return { output: metrics.hostname };
    case 'uname':
      return {
        output:
          argLine === '-a'
            ? `Linux ${metrics.hostname} ${metrics.kernel} ${metrics.arch} GNU/Linux (${metrics.osName})`
            : 'Linux',
      };
    case 'uptime': {
      const hours = Math.floor(metrics.uptimeSeconds / 3600);
      const mins = Math.floor((metrics.uptimeSeconds % 3600) / 60);
      return {
        output: `up ${hours}h ${mins}m,  load average: ${metrics.cpu.load1m}, ${metrics.cpu.load5m}, ${metrics.cpu.load15m}`,
      };
    }
    case 'lscpu':
      return {
        output: [
          `Architecture:        ${metrics.arch}`,
          `Model name:          ${metrics.cpu.model}`,
          `CPU(s):              ${metrics.cpu.cores}`,
          `Current usage:       ${metrics.cpu.usagePercent}%`,
        ].join('\r\n'),
      };
    case 'free':
      return {
        output: [
          '               total        used        free      cached   available',
          `Mem:      ${formatMiB(metrics.memory.totalBytes).padStart(9)}  ${formatMiB(metrics.memory.usedBytes).padStart(9)}  ${formatMiB(metrics.memory.availableBytes).padStart(9)}  ${formatMiB(metrics.memory.cachedBytes).padStart(9)}  ${formatMiB(metrics.memory.availableBytes).padStart(9)}`,
          `Swap:     ${formatMiB(metrics.swap.totalBytes).padStart(9)}  ${formatMiB(metrics.swap.usedBytes).padStart(9)}  ${formatMiB(metrics.swap.freeBytes).padStart(9)}`,
        ].join('\r\n'),
      };
    case 'df':
      return {
        output: [
          'Filesystem            Size    Used   Avail  Use% Mounted on',
          ...metrics.disks.map(
            (d) =>
              `${d.filesystem.slice(0, 20).padEnd(20)} ${formatGiB(d.totalBytes).padStart(6)}  ${formatGiB(d.usedBytes).padStart(6)}  ${formatGiB(d.availableBytes).padStart(6)}  ${String(d.usedPercent).padStart(4)}% ${d.mountPoint}`
          ),
        ].join('\r\n'),
      };
    case 'ip':
      return {
        output: metrics.network
          .map(
            (iface, idx) =>
              `${idx + 1}: ${iface.name}: <${iface.isUp ? 'UP' : 'DOWN'}>${iface.mac ? ` link/ether ${iface.mac}` : ''}\r\n    inet ${iface.ipv4 ?? 'sem IPv4'}`
          )
          .join('\r\n'),
      };
    case 'lxc-ls': {
      const list = await lxcService.listContainers();
      return {
        output: [
          'NAME                 STATE    IPV4             AUTOSTART',
          ...list.containers.map(
            (c) =>
              `${c.name.padEnd(20)} ${c.state.padEnd(8)} ${(c.ipv4 ?? '-').padEnd(16)} ${c.autostart ? '1' : '0'}`
          ),
        ].join('\r\n'),
      };
    }
    case 'systemctl':
      return {
        output: metrics.services
          .map((s) => `${s.name.padEnd(26)} ${s.status.padEnd(12)} ${s.description}`)
          .join('\r\n'),
      };
    default:
      return {
        output: `bash: ${bin}: no modo preview estão disponíveis comandos de inspeção do host (digite "help"). No servidor Debian 13 real o shell completo é aberto diretamente.`,
      };
  }
}

export async function attachHostTerminalSession(
  ws: WebSocket,
  initialCols = 80,
  initialRows = 24,
  panelPort = 3000
): Promise<void> {
  const cols = clampDim(initialCols, 20, 400, 80);
  const rows = clampDim(initialRows, 5, 200, 24);

  const info = await lxcService.listContainers();
  const driver = info.driver;

  if (driver === 'lxc-legacy-cli' || driver === 'incus-lxd-cli') {
    let child: ChildProcess | null = null;
    let forceKillTimer: NodeJS.Timeout | null = null;
    let closed = false;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (child && child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGTERM');
        } catch {
          // process already gone
        }
        forceKillTimer = setTimeout(() => {
          forceKillTimer = null;
          if (child && child.exitCode === null && child.signalCode === null) {
            try {
              child.kill('SIGKILL');
            } catch {
              // ignore
            }
          }
        }, 1200);
        forceKillTimer.unref();
      }
    };

    try {
      child = spawn(
        'python3',
        ['-u', '-c', PYTHON_PTY_BRIDGE, 'host', 'host', String(cols), String(rows)],
        {
          shell: false,
          stdio: ['pipe', 'pipe', 'pipe'],
          env: {
            ...process.env,
            TERM: 'xterm-256color',
            LANG: 'C.UTF-8',
          },
        }
      );

      child.stdin?.on('error', () => {
        // Ignore EPIPE if child exits concurrently with client input
      });

      sendJson(ws, {
        type: 'ready',
        driver,
        containerName: 'host',
        ptyMode: 'live-pty',
      });

      child.stdout?.on('data', (chunk: Buffer) => {
        sendJson(ws, { type: 'output', data: chunk.toString('utf-8') });
      });

      child.stderr?.on('data', (chunk: Buffer) => {
        sendJson(ws, { type: 'output', data: chunk.toString('utf-8') });
      });

      child.on('exit', (code) => {
        if (forceKillTimer) {
          clearTimeout(forceKillTimer);
          forceKillTimer = null;
        }
        if (!closed) {
          sendJson(ws, {
            type: 'exit',
            code,
            message: `Sessão no host encerrada (código ${code ?? 0}).`,
          });
        }
        cleanup();
      });

      child.on('error', (err) => {
        sendJson(ws, {
          type: 'error',
          message: `Falha ao abrir shell do servidor host: ${err.message}`,
        });
        cleanup();
      });

      ws.on('message', (raw) => {
        if (closed || !child?.stdin?.writable) return;
        try {
          const parsed = JSON.parse(raw.toString('utf-8')) as ClientTerminalMessage;
          if (parsed.type === 'input' && typeof parsed.data === 'string') {
            child.stdin.write(JSON.stringify({ t: 'i', d: parsed.data.slice(0, 8192) }) + '\n');
          } else if (parsed.type === 'resize') {
            const c = clampDim(parsed.cols, 20, 400, 80);
            const r = clampDim(parsed.rows, 5, 200, 24);
            child.stdin.write(JSON.stringify({ t: 'r', c, r }) + '\n');
          }
        } catch {
          // Ignore malformed frame
        }
      });

      ws.on('close', cleanup);
      ws.on('error', cleanup);
      return;
    } catch (err) {
      cleanup();
      sendJson(ws, {
        type: 'error',
        message: err instanceof Error ? err.message : 'Erro ao iniciar terminal do host.',
      });
      return;
    }
  }

  // Sandbox preview interactive host shell bound to live Linux host metrics
  const metrics = await hostService.getHostMetrics(panelPort);
  let lineBuffer = '';
  const history: string[] = [];
  let historyIdx = -1;
  const prompt = `\r\n\x1b[1;36mroot@${metrics.hostname}\x1b[0m:\x1b[1;34m~\x1b[0m# `;

  sendJson(ws, {
    type: 'ready',
    driver,
    containerName: 'host',
    ptyMode: 'preview-shell',
  });

  sendJson(ws, {
    type: 'output',
    data: [
      `\x1b[36mConectado ao servidor host ${metrics.hostname} (${metrics.osName} · ${metrics.arch})\x1b[0m`,
      `\x1b[33mModo preview — comandos consultam métricas reais deste ambiente; no Debian 13 real o shell PTY completo é aberto.\x1b[0m`,
      `Digite \x1b[1mhelp\x1b[0m para listar os comandos disponíveis.`,
    ].join('\r\n') + prompt,
  });

  ws.on('message', async (raw) => {
    try {
      const parsed = JSON.parse(raw.toString('utf-8')) as ClientTerminalMessage;
      if (parsed.type !== 'input' || typeof parsed.data !== 'string') return;
      const input = parsed.data.slice(0, 4096);

      if (input === '\x1b[A') {
        if (history.length === 0) return;
        historyIdx = historyIdx <= 0 ? history.length - 1 : historyIdx - 1;
        const prevCmd = history[historyIdx] ?? '';
        const clearLine = '\b \b'.repeat(lineBuffer.length);
        lineBuffer = prevCmd;
        sendJson(ws, { type: 'output', data: clearLine + prevCmd });
        return;
      }
      if (input === '\x1b[B') {
        if (history.length === 0) return;
        const clearLine = '\b \b'.repeat(lineBuffer.length);
        if (historyIdx >= history.length - 1 || historyIdx === -1) {
          historyIdx = -1;
          lineBuffer = '';
          sendJson(ws, { type: 'output', data: clearLine });
        } else {
          historyIdx += 1;
          const nextCmd = history[historyIdx] ?? '';
          lineBuffer = nextCmd;
          sendJson(ws, { type: 'output', data: clearLine + nextCmd });
        }
        return;
      }

      for (const ch of input) {
        if (ch === '\r' || ch === '\n') {
          const executed = lineBuffer;
          lineBuffer = '';
          historyIdx = -1;
          if (executed.trim()) {
            history.push(executed.trim());
            if (history.length > 50) history.shift();
          }
          const result = await runHostPreviewCommand(executed, panelPort);
          if (result.clear) {
            sendJson(ws, {
              type: 'output',
              data: '\x1b[2J\x1b[H' + prompt.replace(/^\r\n/, ''),
            });
            continue;
          }
          if (result.exit) {
            sendJson(ws, { type: 'output', data: '\r\nlogout\r\n' });
            sendJson(ws, {
              type: 'exit',
              code: 0,
              message: 'Sessão encerrada pelo usuário.',
            });
            return;
          }
          const body = result.output ? `\r\n${result.output}` : '';
          sendJson(ws, { type: 'output', data: `${body}${prompt}` });
        } else if (ch === '\x7f' || ch === '\b') {
          if (lineBuffer.length > 0) {
            lineBuffer = lineBuffer.slice(0, -1);
            sendJson(ws, { type: 'output', data: '\b \b' });
          }
        } else if (ch === '\x03') {
          lineBuffer = '';
          sendJson(ws, { type: 'output', data: `^C${prompt}` });
        } else if (ch === '\x0c') {
          sendJson(ws, {
            type: 'output',
            data: `\x1b[2J\x1b[H\x1b[1;36mroot@${metrics.hostname}\x1b[0m:\x1b[1;34m~\x1b[0m# ${lineBuffer}`,
          });
        } else if (ch >= ' ') {
          lineBuffer += ch;
          sendJson(ws, { type: 'output', data: ch });
        }
      }
    } catch {
      // Ignore malformed client message
    }
  });
}

function runDockerPreviewCommand(container: DockerContainer, rawCmd: string): {
  output: string;
  clear?: boolean;
  exit?: boolean;
} {
  const cmd = rawCmd.trim();
  if (!cmd) return { output: '' };
  const [bin, ...args] = cmd.split(/\s+/);
  const argLine = args.join(' ');

  switch (bin) {
    case 'help':
      return {
        output: [
          'Comandos disponíveis no terminal Docker (preview):',
          '  hostname, whoami, id, uname -a, pwd, ls, env, df -h, free -h, ps aux, clear, exit',
          '',
          'Em produção no Debian 13, este terminal abre uma sessão PTY real via "docker exec -it".',
        ].join('\r\n'),
      };
    case 'clear':
      return { output: '', clear: true };
    case 'exit':
    case 'logout':
      return { output: 'exit', exit: true };
    case 'whoami':
      return { output: 'root' };
    case 'id':
      return { output: 'uid=0(root) gid=0(root) groups=0(root)' };
    case 'hostname':
      return { output: container.name };
    case 'pwd':
      return { output: container.dataMountTarget || '/' };
    case 'ls':
      return { output: 'bin  data  etc  home  tmp  usr  var' };
    case 'uname':
      return {
        output:
          argLine === '-a'
            ? `Linux ${container.name} 6.12.0-amd64 #1 SMP Debian 13 x86_64 Linux`
            : 'Linux',
      };
    case 'df':
      return {
        output: [
          'Filesystem      Size  Used Avail Use% Mounted on',
          `overlay         ${container.diskQuota.padEnd(5)} ${formatMiB(container.usage.diskUsedBytes).padEnd(5)} ${container.diskQuota.padEnd(5)}  14% ${container.dataMountTarget}`,
        ].join('\r\n'),
      };
    case 'free':
      return {
        output: [
          '               total        used        free',
          `Mem:           ${container.memoryLimit.padEnd(12)} ${formatMiB(container.usage.memoryUsedBytes).padEnd(11)} ${container.memoryLimit}`,
          `Swap:          ${container.swapLimit.padEnd(12)} 0M          ${container.swapLimit}`,
        ].join('\r\n'),
      };
    case 'ps':
      return {
        output: [
          'PID   USER     TIME  COMMAND',
          `    1 root      0:01 ${container.command || container.image}`,
          '   24 root      0:00 /bin/sh',
        ].join('\r\n'),
      };
    case 'env':
      return {
        output: [
          `HOSTNAME=${container.name}`,
          'TERM=xterm-256color',
          `DOCKER_IMAGE=${container.image}`,
          `DATA_MOUNT=${container.dataMountTarget}`,
          ...container.environmentVars.map((e) => `${e.key}=${e.value}`),
        ].join('\r\n'),
      };
    default:
      return {
        output: `sh: ${bin}: no modo preview estão disponíveis comandos de inspeção (digite "help"). No Debian 13 real o shell completo é executado via docker exec -it.`,
      };
  }
}

export async function attachDockerTerminalSession(
  ws: WebSocket,
  rawName: string,
  initialCols = 80,
  initialRows = 24
): Promise<void> {
  let name: string;
  try {
    name = validateDockerName(rawName);
  } catch (error) {
    sendJson(ws, {
      type: 'error',
      message: error instanceof Error ? error.message : 'Nome de contêiner Docker inválido.',
    });
    ws.close(1008, 'Invalid container name');
    return;
  }

  let context: Awaited<ReturnType<typeof dockerService.getStreamContext>>;
  try {
    context = await dockerService.getStreamContext(name);
  } catch (error) {
    const message =
      error instanceof DockerValidationError
        ? error.message
        : 'Não foi possível localizar o contêiner Docker.';
    sendJson(ws, { type: 'error', message });
    ws.close(1008, 'Container lookup failed');
    return;
  }

  const { driver, container } = context;

  if (container.state !== 'RUNNING') {
    sendJson(ws, {
      type: 'stopped',
      message: `O contêiner Docker "${container.name}" está parado. Inicie-o para abrir o terminal.`,
    });
    return;
  }

  const cols = clampDim(initialCols, 20, 400, 80);
  const rows = clampDim(initialRows, 5, 200, 24);

  if (driver === 'docker-cli') {
    let child: ChildProcess | null = null;
    let forceKillTimer: NodeJS.Timeout | null = null;
    let closed = false;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (child && child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGTERM');
        } catch {
          // process already gone
        }
        forceKillTimer = setTimeout(() => {
          forceKillTimer = null;
          if (child && child.exitCode === null && child.signalCode === null) {
            try {
              child.kill('SIGKILL');
            } catch {
              // ignore
            }
          }
        }, 1200);
        forceKillTimer.unref();
      }
    };

    try {
      child = spawn(
        'python3',
        ['-u', '-c', PYTHON_PTY_BRIDGE, 'docker-cli', container.name, String(cols), String(rows)],
        {
          shell: false,
          stdio: ['pipe', 'pipe', 'pipe'],
          env: {
            ...process.env,
            TERM: 'xterm-256color',
            LANG: 'C.UTF-8',
          },
        }
      );

      child.stdin?.on('error', () => {
        // Ignore EPIPE if child exits concurrently with client input
      });

      logService.recordDockerLifecycleEvent(
        container.name,
        'system',
        `[terminal] Sessão interativa aberta (docker exec -it).`,
        'console'
      );

      sendJson(ws, {
        type: 'ready',
        driver,
        containerName: container.name,
        ptyMode: 'live-pty',
      });

      child.stdout?.on('data', (chunk: Buffer) => {
        sendJson(ws, { type: 'output', data: chunk.toString('utf-8') });
      });

      child.stderr?.on('data', (chunk: Buffer) => {
        sendJson(ws, { type: 'output', data: chunk.toString('utf-8') });
      });

      child.on('exit', (code) => {
        if (forceKillTimer) {
          clearTimeout(forceKillTimer);
          forceKillTimer = null;
        }
        if (!closed) {
          sendJson(ws, {
            type: 'exit',
            code,
            message: `Sessão docker exec encerrada (código ${code ?? 0}).`,
          });
        }
        cleanup();
      });

      child.on('error', (err) => {
        sendJson(ws, {
          type: 'error',
          message: `Falha ao abrir PTY do contêiner Docker: ${err.message}`,
        });
        cleanup();
      });

      ws.on('message', (raw) => {
        if (closed || !child?.stdin?.writable) return;
        try {
          const parsed = JSON.parse(raw.toString('utf-8')) as ClientTerminalMessage;
          if (parsed.type === 'input' && typeof parsed.data === 'string') {
            child.stdin.write(JSON.stringify({ t: 'i', d: parsed.data.slice(0, 8192) }) + '\n');
          } else if (parsed.type === 'resize') {
            const c = clampDim(parsed.cols, 20, 400, 80);
            const r = clampDim(parsed.rows, 5, 200, 24);
            child.stdin.write(JSON.stringify({ t: 'r', c, r }) + '\n');
          }
        } catch {
          // Ignore malformed frame
        }
      });

      ws.on('close', cleanup);
      ws.on('error', cleanup);
      return;
    } catch (err) {
      cleanup();
      sendJson(ws, {
        type: 'error',
        message: err instanceof Error ? err.message : 'Erro ao iniciar PTY Docker.',
      });
      return;
    }
  }

  // Sandbox preview interactive Docker shell
  let lineBuffer = '';
  const history: string[] = [];
  let historyIdx = -1;
  const prompt = `\r\n\x1b[1;36mroot@${container.name}\x1b[0m:\x1b[1;34m${container.dataMountTarget}\x1b[0m# `;

  sendJson(ws, {
    type: 'ready',
    driver,
    containerName: container.name,
    ptyMode: 'preview-shell',
  });

  sendJson(ws, {
    type: 'output',
    data: [
      `\x1b[36mConectado ao contêiner Docker ${container.name} (${container.image} · ${container.ipv4 ?? container.network})\x1b[0m`,
      `\x1b[33mModo preview — no Debian 13 real este terminal abre "docker exec -it ${container.name}".\x1b[0m`,
      `Digite \x1b[1mhelp\x1b[0m para testar comandos de inspeção.`,
    ].join('\r\n') + prompt,
  });

  ws.on('message', (raw) => {
    try {
      const parsed = JSON.parse(raw.toString('utf-8')) as ClientTerminalMessage;
      if (parsed.type !== 'input' || typeof parsed.data !== 'string') return;
      const input = parsed.data.slice(0, 4096);

      if (input === '\x1b[A') {
        if (history.length === 0) return;
        historyIdx = historyIdx <= 0 ? history.length - 1 : historyIdx - 1;
        const prevCmd = history[historyIdx] ?? '';
        const clearLine = '\b \b'.repeat(lineBuffer.length);
        lineBuffer = prevCmd;
        sendJson(ws, { type: 'output', data: clearLine + prevCmd });
        return;
      }

      for (const ch of input) {
        if (ch === '\r' || ch === '\n') {
          const executed = lineBuffer;
          lineBuffer = '';
          historyIdx = -1;
          if (executed.trim()) {
            history.push(executed.trim());
            if (history.length > 50) history.shift();
          }
          const result = runDockerPreviewCommand(container, executed);
          if (result.clear) {
            sendJson(ws, {
              type: 'output',
              data: '\x1b[2J\x1b[H' + prompt.replace(/^\r\n/, ''),
            });
            continue;
          }
          if (result.exit) {
            sendJson(ws, { type: 'output', data: '\r\nexit\r\n' });
            sendJson(ws, {
              type: 'exit',
              code: 0,
              message: 'Sessão encerrada pelo usuário.',
            });
            return;
          }
          const body = result.output ? `\r\n${result.output}` : '';
          sendJson(ws, { type: 'output', data: `${body}${prompt}` });
        } else if (ch === '\x7f' || ch === '\b') {
          if (lineBuffer.length > 0) {
            lineBuffer = lineBuffer.slice(0, -1);
            sendJson(ws, { type: 'output', data: '\b \b' });
          }
        } else if (ch === '\x03') {
          lineBuffer = '';
          sendJson(ws, { type: 'output', data: `^C${prompt}` });
        } else if (ch >= ' ') {
          lineBuffer += ch;
          sendJson(ws, { type: 'output', data: ch });
        }
      }
    } catch {
      // Ignore malformed frame
    }
  });
}

