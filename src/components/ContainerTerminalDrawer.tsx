import { FitAddon } from '@xterm/addon-fit';
import { Terminal as XTerm } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import {
  Eraser,
  Maximize2,
  Minimize2,
  Play,
  Radio,
  RotateCw,
  WifiOff,
  X,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { lxcClient } from '../services/lxcClient.ts';

interface ContainerTerminalDrawerProps {
  container: { name: string; state: string; image: string; ipv4: string | null } | null;
  wsPathPrefix?: string;
  livePtyLabel?: string;
  onClose: () => void;
  onStartContainer: (name: string) => void;
}

type TerminalStatus =
  | 'connecting'
  | 'connected'
  | 'stopped'
  | 'exited'
  | 'error';

interface ServerTerminalMessage {
  type?: string;
  data?: string;
  message?: string;
  ptyMode?: 'live-pty' | 'preview-shell';
  driver?: string;
  code?: number | null;
}

export function ContainerTerminalDrawer({
  container,
  wsPathPrefix = '/api/containers',
  livePtyLabel = 'PTY conectado (lxc-attach)',
  onClose,
  onStartContainer,
}: ContainerTerminalDrawerProps) {
  const [status, setStatus] = useState<TerminalStatus>('connecting');
  const [ptyMode, setPtyMode] = useState<'live-pty' | 'preview-shell' | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [isWide, setIsWide] = useState(false);
  const [sessionNonce, setSessionNonce] = useState(0);

  const hostRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<XTerm | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const wsRef = useRef<WebSocket | null>(null);

  const containerName = container?.name ?? null;
  const containerState = container?.state ?? null;

  useEffect(() => {
    if (!containerName || !hostRef.current) return;

    if (containerState !== 'RUNNING') {
      setStatus('stopped');
      setPtyMode(null);
      setStatusMessage(
        `O contêiner "${containerName}" está parado. Inicie-o para abrir o acesso via terminal.`
      );
      return;
    }

    setStatus('connecting');
    setStatusMessage(null);
    setPtyMode(null);

    const term = new XTerm({
      cursorBlink: true,
      fontSize: 13,
      lineHeight: 1.35,
      fontFamily: '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace',
      theme: {
        background: '#020617',
        foreground: '#f1f5f9',
        cursor: '#38bdf8',
        selectionBackground: '#0369a1',
        black: '#0f172a',
        red: '#f87171',
        green: '#4ade80',
        yellow: '#facc15',
        blue: '#60a5fa',
        magenta: '#c084fc',
        cyan: '#22d3ee',
        white: '#f1f5f9',
        brightBlack: '#475569',
        brightRed: '#fca5a5',
        brightGreen: '#86efac',
        brightYellow: '#fde047',
        brightBlue: '#93c5fd',
        brightMagenta: '#d8b4fe',
        brightCyan: '#67e8f9',
        brightWhite: '#ffffff',
      },
      scrollback: 2000,
    });

    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(hostRef.current);

    termRef.current = term;
    fitRef.current = fitAddon;

    requestAnimationFrame(() => {
      try {
        fitAddon.fit();
      } catch {
        // Ignore initial fit timing error
      }
    });

    let disposed = false;
    let dataDisposable: { dispose: () => void } | null = null;
    let resizeObserver: ResizeObserver | null = null;

    const connectTerminal = async () => {
      let ticket = '';
      try {
        ticket = await lxcClient.getWsTicket();
      } catch (err) {
        if (!disposed) {
          setStatus('error');
          setStatusMessage(
            err instanceof Error ? err.message : 'Sessão expirada ao autenticar terminal.'
          );
        }
        return;
      }
      if (disposed) return;

      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const cols = Math.max(20, term.cols || 80);
      const rows = Math.max(5, term.rows || 24);
      const wsUrl = `${protocol}//${window.location.host}${wsPathPrefix}/${encodeURIComponent(
        containerName
      )}/terminal?cols=${cols}&rows=${rows}&ticket=${encodeURIComponent(ticket)}`;

      const ws = new WebSocket(wsUrl);
      wsRef.current = ws;

      const sendResize = () => {
        if (ws.readyState !== WebSocket.OPEN) return;
        try {
          fitAddon.fit();
          ws.send(
            JSON.stringify({
              type: 'resize',
              cols: term.cols,
              rows: term.rows,
            })
          );
        } catch {
          // Ignore fit failure while hidden
        }
      };

      ws.onopen = () => {
        sendResize();
        term.focus();
      };

      ws.onmessage = (event: MessageEvent<string>) => {
        try {
          const msg = JSON.parse(event.data) as ServerTerminalMessage;
          if (msg.type === 'ready') {
            setStatus('connected');
            setPtyMode(msg.ptyMode ?? null);
            setStatusMessage(null);
            sendResize();
            term.focus();
          } else if (msg.type === 'output' && typeof msg.data === 'string') {
            term.write(msg.data);
          } else if (msg.type === 'stopped') {
            setStatus('stopped');
            setStatusMessage(msg.message ?? 'Contêiner parado.');
          } else if (msg.type === 'exit') {
            setStatus('exited');
            setStatusMessage(msg.message ?? 'Sessão encerrada.');
            term.writeln(`\r\n\x1b[33m[${msg.message ?? 'Sessão encerrada'}]\x1b[0m`);
          } else if (msg.type === 'error') {
            setStatus('error');
            setStatusMessage(msg.message ?? 'Erro na conexão do terminal.');
            term.writeln(`\r\n\x1b[31m[Erro: ${msg.message ?? 'falha na sessão'}]\x1b[0m`);
          }
        } catch {
          // Ignore malformed frame
        }
      };

      ws.onerror = () => {
        setStatus('error');
        setStatusMessage('Não foi possível conectar ao WebSocket do terminal.');
      };

      ws.onclose = () => {
        setStatus((prev) => (prev === 'stopped' || prev === 'error' ? prev : 'exited'));
      };

      dataDisposable = term.onData((data) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'input', data }));
        }
      });

      if (hostRef.current) {
        resizeObserver = new ResizeObserver(() => {
          sendResize();
        });
        resizeObserver.observe(hostRef.current);
      }
    };

    void connectTerminal();

    return () => {
      disposed = true;
      resizeObserver?.disconnect();
      dataDisposable?.dispose();
      const ws = wsRef.current;
      if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
        ws.close();
      }
      wsRef.current = null;
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
  }, [containerName, containerState, sessionNonce, wsPathPrefix]);

  useEffect(() => {
    if (!fitRef.current) return;
    const timer = setTimeout(() => {
      try {
        fitRef.current?.fit();
        if (wsRef.current?.readyState === WebSocket.OPEN && termRef.current) {
          wsRef.current.send(
            JSON.stringify({
              type: 'resize',
              cols: termRef.current.cols,
              rows: termRef.current.rows,
            })
          );
        }
      } catch {
        // Ignore resize error
      }
    }, 60);
    return () => clearTimeout(timer);
  }, [isWide]);

  if (!container) return null;

  const sendCtrlC = () => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'input', data: '\x03' }));
      termRef.current?.focus();
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end"
      role="dialog"
      aria-modal="true"
      aria-labelledby="terminal-drawer-title"
    >
      <div
        className="fixed inset-0 bg-slate-950/45 backdrop-blur-[1px] transition-opacity duration-200"
        onClick={onClose}
        aria-hidden="true"
      />

      <section
        className={`relative z-10 flex flex-col w-full h-full bg-white dark:bg-slate-900 border-l border-slate-200 dark:border-slate-800 shadow-xl transition-[max-width] duration-200 ${
          isWide ? 'max-w-6xl' : 'max-w-3xl'
        }`}
      >
        <header className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-start justify-between gap-4">
          <div className="min-w-0">
            <h2
              id="terminal-drawer-title"
              className="font-display text-base font-semibold text-slate-900 dark:text-slate-100 truncate"
            >
              Terminal · {container.name}
            </h2>
            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500 dark:text-slate-400">
              <span>{container.image}</span>
              <span aria-hidden="true">·</span>
              <span className="font-mono tabular-nums">{container.ipv4 ?? 'DHCP'}</span>
              <span aria-hidden="true">·</span>
              {status === 'connected' ? (
                <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-400 font-medium">
                  <Radio className="w-3.5 h-3.5 shrink-0" />
                  <span>
                    {ptyMode === 'live-pty' ? livePtyLabel : 'Terminal conectado (preview)'}
                  </span>
                </span>
              ) : status === 'connecting' ? (
                <span className="text-amber-700 dark:text-amber-400 font-medium">
                  Conectando...
                </span>
              ) : status === 'stopped' ? (
                <span className="text-slate-600 dark:text-slate-300 font-medium">
                  Contêiner parado
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 text-rose-700 dark:text-rose-400 font-medium">
                  <WifiOff className="w-3.5 h-3.5 shrink-0" />
                  <span>{status === 'exited' ? 'Sessão encerrada' : 'Desconectado'}</span>
                </span>
              )}
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => setIsWide((prev) => !prev)}
              title={isWide ? 'Largura padrão' : 'Expandir largura'}
              aria-label={isWide ? 'Reduzir largura do terminal' : 'Expandir largura do terminal'}
              className="hidden sm:inline-flex p-2 text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg transition-colors"
            >
              {isWide ? <Minimize2 className="w-4 h-4" /> : <Maximize2 className="w-4 h-4" />}
            </button>

            <button
              type="button"
              onClick={onClose}
              aria-label="Fechar terminal"
              className="p-2 -mr-1.5 text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg transition-colors"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </header>

        <div className="px-5 py-2.5 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2 bg-slate-50/70 dark:bg-slate-950/40">
          <div className="text-xs text-slate-500 dark:text-slate-400 truncate">
            {statusMessage ?? 'Clique na área do terminal abaixo para digitar comandos.'}
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              disabled={status !== 'connected'}
              onClick={sendCtrlC}
              className="px-2.5 py-1.5 text-xs font-mono font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg transition-colors disabled:opacity-45 whitespace-nowrap"
            >
              Ctrl+C
            </button>

            <button
              type="button"
              disabled={container.state !== 'RUNNING'}
              onClick={() => termRef.current?.clear()}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg transition-colors disabled:opacity-45 whitespace-nowrap"
            >
              <Eraser className="w-3 h-3" />
              <span>Limpar</span>
            </button>

            <button
              type="button"
              disabled={container.state !== 'RUNNING'}
              onClick={() => setSessionNonce((n) => n + 1)}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg transition-colors disabled:opacity-45 whitespace-nowrap"
            >
              <RotateCw className="w-3 h-3" />
              <span>Reconectar</span>
            </button>
          </div>
        </div>

        <div className="relative flex-1 min-h-0 p-4 bg-slate-50 dark:bg-slate-950">
          {container.state !== 'RUNNING' ? (
            <div className="h-full flex flex-col items-center justify-center text-center rounded-lg bg-slate-950 text-slate-100 border border-slate-800 px-6 py-10">
              <p className="text-sm font-medium text-slate-200">
                Contêiner parado no momento
              </p>
              <p className="mt-1.5 text-xs text-slate-400 max-w-sm">
                O terminal interativo requer que o contêiner esteja em execução para anexar uma sessão de shell.
              </p>
              <button
                type="button"
                onClick={() => onStartContainer(container.name)}
                className="mt-4 inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-emerald-600 hover:bg-emerald-500 rounded-lg transition-colors"
              >
                <Play className="w-3.5 h-3.5" />
                <span>Iniciar e conectar</span>
              </button>
            </div>
          ) : (
            <div
              className="h-full w-full rounded-lg bg-slate-950 border border-slate-800 p-2.5 overflow-hidden"
              onClick={() => termRef.current?.focus()}
            >
              <div ref={hostRef} className="h-full w-full" />
            </div>
          )}
        </div>

        <footer className="px-5 py-2.5 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
          <span className="font-mono">TERM=xterm-256color</span>
          <span>Use exit ou o botão fechar para sair</span>
        </footer>
      </section>
    </div>
  );
}
