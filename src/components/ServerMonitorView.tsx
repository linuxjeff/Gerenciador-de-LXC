import { FitAddon } from '@xterm/addon-fit';
import { Terminal as XTerm } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  Eraser,
  FolderUp,
  Globe,
  Maximize2,
  Minimize2,
  Radio,
  RotateCw,
  Stethoscope,
  Terminal as TerminalIcon,
  WifiOff,
  Wrench,
  XCircle,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { lxcClient } from '../services/lxcClient.ts';
import type { HostMdnsDiagnosticsResponse, HostMetricsResponse } from '../types/lxc.ts';
import { copyToClipboard } from '../utils/clipboard.ts';

interface ServerMonitorViewProps {
  metrics: HostMetricsResponse | null;
  isLoading: boolean;
  errorMessage: string | null;
  pollIntervalMs: number;
  canHostTerminal: boolean;
  canOpenFiles: boolean;
  canRepairMdns?: boolean;
  onChangePollInterval: (ms: number) => void;
  onRefresh: () => void;
  onOpenHostFiles: () => void;
}

interface TelemetryPoint {
  timeLabel: string;
  cpu: number;
  mem: number;
}

type HostTermStatus = 'connecting' | 'connected' | 'exited' | 'error';

interface ServerTerminalMessage {
  type?: string;
  data?: string;
  message?: string;
  ptyMode?: 'live-pty' | 'preview-shell';
}

function formatBytes(bytes: number): string {
  if (bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let idx = 0;
  let value = bytes;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  const decimals = idx >= 3 ? 1 : idx >= 1 ? 0 : 0;
  return `${value.toFixed(decimals)} ${units[idx]}`;
}

function formatRate(bytesPerSec: number): string {
  if (bytesPerSec <= 0) return '0 B/s';
  return `${formatBytes(bytesPerSec)}/s`;
}

function formatUptime(seconds: number): string {
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h ${mins}m`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

function usageBarColor(percent: number): string {
  if (percent >= 90) return 'bg-rose-600 dark:bg-rose-500';
  if (percent >= 70) return 'bg-amber-500 dark:bg-amber-400';
  return 'bg-emerald-600 dark:bg-emerald-500';
}

function SparklineCard({
  title,
  currentValue,
  subtitle,
  points,
  strokeClass,
  fillColor,
}: {
  title: string;
  currentValue: string;
  subtitle: string;
  points: number[];
  strokeClass: string;
  fillColor: string;
}) {
  const width = 480;
  const height = 112;
  const padX = 4;
  const padY = 8;

  const pathData = useMemo(() => {
    if (points.length === 0) return { line: '', area: '' };
    const safePoints = points.length === 1 ? [points[0], points[0]] : points;
    const stepX = (width - padX * 2) / Math.max(1, safePoints.length - 1);
    const coords = safePoints.map((val, idx) => {
      const clamped = Math.max(0, Math.min(100, val));
      const x = padX + idx * stepX;
      const y = padY + ((100 - clamped) / 100) * (height - padY * 2);
      return { x, y };
    });

    const line = coords
      .map((pt, idx) => `${idx === 0 ? 'M' : 'L'} ${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`)
      .join(' ');
    const last = coords[coords.length - 1];
    const first = coords[0];
    const area = `${line} L ${last.x.toFixed(1)} ${height - padY} L ${first.x.toFixed(1)} ${height - padY} Z`;
    return { line, area };
  }, [points]);

  return (
    <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5">
      <div className="flex items-baseline justify-between gap-4 mb-3">
        <div>
          <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
            {title}
          </h3>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">{subtitle}</p>
        </div>
        <span className="font-mono tabular-nums text-lg font-semibold text-slate-900 dark:text-slate-100">
          {currentValue}
        </span>
      </div>

      <div className="relative w-full h-28">
        <svg
          viewBox={`0 0 ${width} ${height}`}
          preserveAspectRatio="none"
          className="w-full h-full overflow-visible"
          role="img"
          aria-label={title}
        >
          <line
            x1={padX}
            y1={padY}
            x2={width - padX}
            y2={padY}
            className="stroke-slate-200 dark:stroke-slate-800"
            strokeDasharray="3 3"
            strokeWidth="1"
          />
          <line
            x1={padX}
            y1={height / 2}
            x2={width - padX}
            y2={height / 2}
            className="stroke-slate-200 dark:stroke-slate-800"
            strokeDasharray="3 3"
            strokeWidth="1"
          />
          <line
            x1={padX}
            y1={height - padY}
            x2={width - padX}
            y2={height - padY}
            className="stroke-slate-200 dark:stroke-slate-800"
            strokeWidth="1"
          />
          {pathData.area && <path d={pathData.area} fill={fillColor} />}
          {pathData.line && (
            <path
              d={pathData.line}
              fill="none"
              className={strokeClass}
              strokeWidth="2"
              strokeLinejoin="round"
              strokeLinecap="round"
            />
          )}
        </svg>
      </div>

      <div className="mt-1.5 flex items-center justify-between text-[11px] font-mono tabular-nums text-slate-400 dark:text-slate-500">
        <span>Últimas {points.length} amostras</span>
        <span>0% — 100%</span>
      </div>
    </div>
  );
}

export function ServerMonitorView({
  metrics,
  isLoading,
  errorMessage,
  pollIntervalMs,
  canHostTerminal,
  canOpenFiles,
  canRepairMdns = false,
  onChangePollInterval,
  onRefresh,
  onOpenHostFiles,
}: ServerMonitorViewProps) {
  const [history, setHistory] = useState<TelemetryPoint[]>([]);
  const [termStatus, setTermStatus] = useState<HostTermStatus>('connecting');
  const [termMode, setTermMode] = useState<'live-pty' | 'preview-shell' | null>(null);
  const [termError, setTermError] = useState<string | null>(null);
  const [sessionNonce, setSessionNonce] = useState(0);
  const [isExpandedTerm, setIsExpandedTerm] = useState(false);
  const [copiedSsh, setCopiedSsh] = useState(false);
  const [copiedMdns, setCopiedMdns] = useState(false);
  const [mdnsDiag, setMdnsDiag] = useState<HostMdnsDiagnosticsResponse | null>(null);
  const [mdnsDiagLoading, setMdnsDiagLoading] = useState(false);
  const [mdnsRepairLoading, setMdnsRepairLoading] = useState(false);
  const [mdnsDiagError, setMdnsDiagError] = useState<string | null>(null);
  const [copiedMdnsDiag, setCopiedMdnsDiag] = useState(false);

  const terminalContainerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<XTerm | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const wsRef = useRef<WebSocket | null>(null);

  useEffect(() => {
    if (!metrics) return;
    const label = new Date(metrics.collectedAt).toLocaleTimeString('pt-BR', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
    setHistory((prev) => {
      const next = [
        ...prev,
        {
          timeLabel: label,
          cpu: metrics.cpu.usagePercent,
          mem: metrics.memory.usedPercent,
        },
      ];
      return next.length > 30 ? next.slice(next.length - 30) : next;
    });
  }, [metrics]);

  useEffect(() => {
    if (!canHostTerminal) return;
    const hostEl = terminalContainerRef.current;
    if (!hostEl) return;

    setTermStatus('connecting');
    setTermMode(null);
    setTermError(null);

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
    term.open(hostEl);
    termRef.current = term;
    fitRef.current = fitAddon;

    requestAnimationFrame(() => {
      try {
        fitAddon.fit();
      } catch {
        // Ignore fit error before layout settles
      }
    });

    let disposed = false;
    let dataDisposable: { dispose: () => void } | null = null;
    let resizeObserver: ResizeObserver | null = null;

    const connectHostTerminal = async () => {
      let ticket = '';
      try {
        ticket = await lxcClient.getWsTicket();
      } catch (err) {
        if (!disposed) {
          setTermStatus('error');
          setTermError(
            err instanceof Error ? err.message : 'Sessão expirada ao autenticar terminal do host.'
          );
        }
        return;
      }
      if (disposed) return;

      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const cols = Math.max(20, term.cols || 80);
      const rows = Math.max(5, term.rows || 24);
      const wsUrl = `${protocol}//${window.location.host}/api/host/terminal?cols=${cols}&rows=${rows}&ticket=${encodeURIComponent(
        ticket
      )}`;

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
          // Ignore fit failure
        }
      };

      ws.onopen = () => {
        sendResize();
      };

      ws.onmessage = (event: MessageEvent<string>) => {
        try {
          const msg = JSON.parse(event.data) as ServerTerminalMessage;
          if (msg.type === 'ready') {
            setTermStatus('connected');
            setTermMode(msg.ptyMode ?? null);
            setTermError(null);
            sendResize();
          } else if (msg.type === 'output' && typeof msg.data === 'string') {
            term.write(msg.data);
          } else if (msg.type === 'exit') {
            setTermStatus('exited');
            term.writeln(`\r\n\x1b[33m[${msg.message ?? 'Sessão encerrada'}]\x1b[0m`);
          } else if (msg.type === 'error') {
            setTermStatus('error');
            setTermError(msg.message ?? 'Erro na conexão com o servidor.');
            term.writeln(`\r\n\x1b[31m[Erro: ${msg.message ?? 'falha'}]\x1b[0m`);
          }
        } catch {
          // Ignore malformed JSON
        }
      };

      ws.onerror = () => {
        setTermStatus('error');
        setTermError('Não foi possível abrir o WebSocket do servidor host.');
      };

      ws.onclose = () => {
        setTermStatus((prev) => (prev === 'error' ? prev : 'exited'));
      };

      dataDisposable = term.onData((data) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'input', data }));
        }
      });

      if (terminalContainerRef.current) {
        resizeObserver = new ResizeObserver(() => {
          sendResize();
        });
        resizeObserver.observe(terminalContainerRef.current);
      }
    };

    void connectHostTerminal();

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
  }, [sessionNonce, canHostTerminal]);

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
        // Ignore fit failure
      }
    }, 60);
    return () => clearTimeout(timer);
  }, [isExpandedTerm]);

  const sendCtrlC = useCallback(() => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'input', data: '\x03' }));
      termRef.current?.focus();
    }
  }, []);

  const sshCommand = `ssh root@${metrics?.primaryIp || '<ip-do-servidor>'}`;

  const handleCopySsh = async () => {
    const ok = await copyToClipboard(sshCommand);
    if (ok) {
      setCopiedSsh(true);
      setTimeout(() => setCopiedSsh(false), 1800);
    }
  };

  const mdnsUrl = metrics?.mdns?.url || 'http://gerenciador-lxc.local';

  const handleCopyMdns = async () => {
    const ok = await copyToClipboard(mdnsUrl);
    if (ok) {
      setCopiedMdns(true);
      setTimeout(() => setCopiedMdns(false), 1800);
    }
  };

  const handleDiagnoseMdns = async () => {
    setMdnsDiagLoading(true);
    setMdnsDiagError(null);
    try {
      const result = await lxcClient.diagnoseMdns();
      setMdnsDiag(result);
    } catch (err) {
      setMdnsDiagError(
        err instanceof Error ? err.message : 'Falha ao executar diagnóstico mDNS.'
      );
    } finally {
      setMdnsDiagLoading(false);
    }
  };

  const handleRepairMdns = async () => {
    setMdnsRepairLoading(true);
    setMdnsDiagError(null);
    try {
      const result = await lxcClient.repairMdns();
      setMdnsDiag(result);
      onRefresh();
    } catch (err) {
      setMdnsDiagError(
        err instanceof Error ? err.message : 'Falha ao reparar mDNS.'
      );
    } finally {
      setMdnsRepairLoading(false);
    }
  };

  const handleCopyMdnsDiag = async () => {
    if (!mdnsDiag) return;
    const lines = [
      `=== DIAGNÓSTICO mDNS (${mdnsDiag.checkedAt}) ===`,
      `URL: ${mdnsDiag.url} (protocolo=${mdnsDiag.protocol}, porta=${mdnsDiag.port})`,
      `Host/IP LAN: ${mdnsDiag.detectedIp ?? 'n/a'} (${mdnsDiag.detectedIface ?? 'n/a'})`,
      `Modo: ${mdnsDiag.mode} · ativo=${mdnsDiag.active} · confirmado=${mdnsDiag.established} · PID=${mdnsDiag.avahiPid ?? 'n/a'}`,
      `avahi-daemon: ${mdnsDiag.avahiDaemonStatus}`,
      `avahi-resolve: ${mdnsDiag.resolvedIp ?? 'falhou'} (${mdnsDiag.resolveOutput ?? '-'})`,
      `UFW: ativo=${mdnsDiag.ufwActive ?? 'n/a'} · 5353/UDP=${mdnsDiag.ufwAllowsMdns ?? 'n/a'}`,
      `TLS cobre mDNS: ${mdnsDiag.tlsCoversMdns ?? 'n/a'}`,
      `Resumo: ${mdnsDiag.summary}`,
      '',
      '--- Verificações ---',
      ...mdnsDiag.checks.map((c) => `[${c.status.toUpperCase()}] ${c.label}: ${c.detail}`),
      ...(mdnsDiag.udp5353Listeners.length > 0
        ? ['', '--- UDP 5353 ---', ...mdnsDiag.udp5353Listeners]
        : []),
      ...(mdnsDiag.avahiJournalTail.length > 0
        ? ['', '--- Logs avahi-daemon ---', ...mdnsDiag.avahiJournalTail]
        : []),
    ];
    const ok = await copyToClipboard(lines.join('\n'));
    if (ok) {
      setCopiedMdnsDiag(true);
      setTimeout(() => setCopiedMdnsDiag(false), 1800);
    }
  };

  const rootDisk = metrics?.disks[0] ?? null;

  return (
    <div className="space-y-6">
      <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-100">
            Servidor Host
          </h1>
          <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
            {metrics ? (
              <>
                <span className="font-mono text-slate-700 dark:text-slate-200">
                  {metrics.hostname}
                </span>
                <span aria-hidden="true"> · </span>
                <span>{metrics.osName}</span>
                <span aria-hidden="true"> · </span>
                <span className="font-mono">Kernel {metrics.kernel}</span>
                <span aria-hidden="true"> · </span>
                <span className="font-mono tabular-nums">
                  Uptime {formatUptime(metrics.uptimeSeconds)}
                </span>
              </>
            ) : (
              'Coletando informações do servidor...'
            )}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 self-start lg:self-auto">
          {canOpenFiles && (
            <button
              type="button"
              onClick={onOpenHostFiles}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg transition-colors whitespace-nowrap"
            >
              <FolderUp className="w-3.5 h-3.5" />
              <span>Enviar arquivos ao host</span>
            </button>
          )}

          <div
            role="group"
            aria-label="Intervalo de atualização"
            className="inline-flex items-center gap-1 p-1 bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg"
          >
            {[
              { ms: 0, label: 'Pausado' },
              { ms: 2000, label: '2s' },
              { ms: 5000, label: '5s' },
              { ms: 10000, label: '10s' },
            ].map((opt) => (
              <button
                key={opt.ms}
                type="button"
                onClick={() => onChangePollInterval(opt.ms)}
                className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                  pollIntervalMs === opt.ms
                    ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* mDNS Access Strip */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl px-4 py-3 space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start sm:items-center gap-3 min-w-0">
            <Globe className="w-4 h-4 text-slate-500 dark:text-slate-400 shrink-0 mt-0.5 sm:mt-0" />
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
                <span className="font-medium text-slate-700 dark:text-slate-200">
                  Endereço mDNS na rede local:
                </span>
                <a
                  href={mdnsUrl}
                  className="font-mono font-semibold text-sky-700 dark:text-sky-400 hover:underline"
                >
                  {mdnsUrl}
                </a>
                <span aria-hidden="true" className="text-slate-400">
                  ·
                </span>
                <span
                  className={
                    metrics?.mdns?.active
                      ? 'font-medium text-emerald-700 dark:text-emerald-400'
                      : 'text-slate-500 dark:text-slate-400'
                  }
                >
                  {metrics?.mdns?.active
                    ? metrics.mdns.mode === 'avahi'
                      ? 'Ativo via Avahi'
                      : 'Ativo via mDNS nativo'
                    : 'Em espera (ativo no Debian 13)'}
                </span>
              </div>
              {metrics?.mdns?.detail && (
                <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400 break-words">
                  {metrics.mdns.detail}
                  {mdnsUrl.startsWith('https://')
                    ? ' Com HTTPS ativo, acesse explicitamente com https:// (HTTP porta 80 desativado) e mantenha UDP 5353 liberado no UFW.'
                    : ''}
                </p>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 self-start sm:self-auto shrink-0">
            <button
              type="button"
              onClick={() => void handleDiagnoseMdns()}
              disabled={mdnsDiagLoading || mdnsRepairLoading}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-slate-50 dark:bg-slate-800/70 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg transition-colors whitespace-nowrap disabled:opacity-50"
            >
              <Stethoscope className="w-3.5 h-3.5" />
              <span>{mdnsDiagLoading ? 'Diagnosticando...' : 'Diagnosticar mDNS'}</span>
            </button>
            {canRepairMdns && (
              <button
                type="button"
                onClick={() => void handleRepairMdns()}
                disabled={mdnsDiagLoading || mdnsRepairLoading}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-sky-700 dark:text-sky-300 bg-sky-50 dark:bg-sky-950/50 hover:bg-sky-100 dark:hover:bg-sky-900/60 border border-sky-200 dark:border-sky-800 rounded-lg transition-colors whitespace-nowrap disabled:opacity-50"
              >
                <Wrench className="w-3.5 h-3.5" />
                <span>{mdnsRepairLoading ? 'Reparando...' : 'Reparar mDNS'}</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => void handleCopyMdns()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-slate-50 dark:bg-slate-800/70 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg transition-colors whitespace-nowrap"
            >
              {copiedMdns ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
              <span>{copiedMdns ? 'Endereço copiado' : 'Copiar endereço'}</span>
            </button>
          </div>
        </div>

        {mdnsDiagError && (
          <div className="px-3 py-2 text-xs text-rose-800 dark:text-rose-200 bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 rounded-lg">
            {mdnsDiagError}
          </div>
        )}

        {mdnsDiag && (
          <div className="pt-3 border-t border-slate-200 dark:border-slate-800 space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <p className="text-xs font-medium text-slate-800 dark:text-slate-200">
                {mdnsDiag.summary}
              </p>
              <button
                type="button"
                onClick={() => void handleCopyMdnsDiag()}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-medium text-slate-600 dark:text-slate-300 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 rounded-md self-start sm:self-auto whitespace-nowrap"
              >
                {copiedMdnsDiag ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                <span>{copiedMdnsDiag ? 'Diagnóstico copiado' : 'Copiar diagnóstico'}</span>
              </button>
            </div>

            {mdnsDiag.repairActions && mdnsDiag.repairActions.length > 0 && (
              <div className="px-3 py-2 rounded-lg bg-sky-50 dark:bg-sky-950/40 border border-sky-200 dark:border-sky-900 text-[11px] text-sky-900 dark:text-sky-200 space-y-0.5">
                {mdnsDiag.repairActions.map((act, idx) => (
                  <p key={idx}>• {act}</p>
                ))}
              </div>
            )}

            <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
              {mdnsDiag.checks.map((item) => (
                <div
                  key={item.id}
                  className="flex items-start gap-2 px-3 py-2 rounded-lg bg-slate-50 dark:bg-slate-950/50 border border-slate-200/80 dark:border-slate-800 text-xs"
                >
                  {item.status === 'ok' ? (
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
                  ) : item.status === 'warn' ? (
                    <AlertTriangle className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                  ) : (
                    <XCircle className="w-3.5 h-3.5 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
                  )}
                  <div className="min-w-0">
                    <div className="font-medium text-slate-800 dark:text-slate-200">
                      {item.label}
                    </div>
                    <p className="text-[11px] text-slate-600 dark:text-slate-400 break-words">
                      {item.detail}
                    </p>
                  </div>
                </div>
              ))}
            </div>

            {mdnsDiag.avahiJournalTail.length > 0 && (
              <details className="text-[11px] text-slate-600 dark:text-slate-400">
                <summary className="cursor-pointer font-medium text-slate-700 dark:text-slate-300 select-none">
                  Logs recentes do avahi-daemon ({mdnsDiag.avahiJournalTail.length} linhas)
                </summary>
                <pre className="mt-1.5 p-2.5 rounded-lg bg-slate-950 text-slate-200 font-mono text-[10px] overflow-x-auto whitespace-pre-wrap">
                  {mdnsDiag.avahiJournalTail.join('\n')}
                </pre>
              </details>
            )}
          </div>
        )}
      </div>

      {errorMessage && (
        <div className="flex items-center justify-between gap-4 px-4 py-3 text-sm text-rose-800 dark:text-rose-200 bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-900 rounded-lg">
          <span>{errorMessage}</span>
          <button
            type="button"
            onClick={onRefresh}
            className="text-xs font-semibold underline whitespace-nowrap"
          >
            Tentar novamente
          </button>
        </div>
      )}

      {/* KPI Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4">
          <div className="flex items-baseline justify-between gap-2">
            <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
              Processador (CPU)
            </span>
            <span className="font-mono tabular-nums text-lg font-bold text-slate-900 dark:text-slate-100">
              {metrics ? `${metrics.cpu.usagePercent.toFixed(1)}%` : '--'}
            </span>
          </div>
          <div className="mt-2.5 h-1.5 w-full rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
            <div
              className={`h-full transition-all duration-300 ${usageBarColor(
                metrics?.cpu.usagePercent ?? 0
              )}`}
              style={{ width: `${Math.min(100, metrics?.cpu.usagePercent ?? 0)}%` }}
            />
          </div>
          <p className="mt-2.5 text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums truncate">
            {metrics
              ? `${metrics.cpu.cores} núcleo(s) · Load ${metrics.cpu.load1m} / ${metrics.cpu.load5m} / ${metrics.cpu.load15m}`
              : 'Carregando...'}
          </p>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4">
          <div className="flex items-baseline justify-between gap-2">
            <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
              Memória RAM
            </span>
            <span className="font-mono tabular-nums text-lg font-bold text-slate-900 dark:text-slate-100">
              {metrics ? `${metrics.memory.usedPercent.toFixed(1)}%` : '--'}
            </span>
          </div>
          <div className="mt-2.5 h-1.5 w-full rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
            <div
              className={`h-full transition-all duration-300 ${usageBarColor(
                metrics?.memory.usedPercent ?? 0
              )}`}
              style={{ width: `${Math.min(100, metrics?.memory.usedPercent ?? 0)}%` }}
            />
          </div>
          <p className="mt-2.5 text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums truncate">
            {metrics
              ? `${formatBytes(metrics.memory.usedBytes)} / ${formatBytes(
                  metrics.memory.totalBytes
                )} · Cache ${formatBytes(metrics.memory.cachedBytes)}`
              : 'Carregando...'}
          </p>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4">
          <div className="flex items-baseline justify-between gap-2">
            <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
              Memória Swap
            </span>
            <span className="font-mono tabular-nums text-lg font-bold text-slate-900 dark:text-slate-100">
              {metrics
                ? metrics.swap.totalBytes > 0
                  ? `${metrics.swap.usedPercent.toFixed(1)}%`
                  : 'Inativa'
                : '--'}
            </span>
          </div>
          <div className="mt-2.5 h-1.5 w-full rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
            <div
              className={`h-full transition-all duration-300 ${usageBarColor(
                metrics?.swap.usedPercent ?? 0
              )}`}
              style={{ width: `${Math.min(100, metrics?.swap.usedPercent ?? 0)}%` }}
            />
          </div>
          <p className="mt-2.5 text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums truncate">
            {metrics
              ? metrics.swap.totalBytes > 0
                ? `${formatBytes(metrics.swap.usedBytes)} / ${formatBytes(metrics.swap.totalBytes)}`
                : 'Sem partição ou arquivo swap'
              : 'Carregando...'}
          </p>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4">
          <div className="flex items-baseline justify-between gap-2">
            <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
              Disco Principal ({rootDisk?.mountPoint ?? '/'})
            </span>
            <span className="font-mono tabular-nums text-lg font-bold text-slate-900 dark:text-slate-100">
              {rootDisk ? `${rootDisk.usedPercent.toFixed(1)}%` : '--'}
            </span>
          </div>
          <div className="mt-2.5 h-1.5 w-full rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
            <div
              className={`h-full transition-all duration-300 ${usageBarColor(
                rootDisk?.usedPercent ?? 0
              )}`}
              style={{ width: `${Math.min(100, rootDisk?.usedPercent ?? 0)}%` }}
            />
          </div>
          <p className="mt-2.5 text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums truncate">
            {rootDisk
              ? `${formatBytes(rootDisk.usedBytes)} / ${formatBytes(
                  rootDisk.totalBytes
                )} · Livre ${formatBytes(rootDisk.availableBytes)}`
              : isLoading
                ? 'Carregando...'
                : 'Sem leitura de disco'}
          </p>
        </div>
      </div>

      {/* Real-time Sparklines */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <SparklineCard
          title="Histórico de CPU"
          currentValue={metrics ? `${metrics.cpu.usagePercent.toFixed(1)}%` : '--'}
          subtitle={metrics?.cpu.model || 'Processador Linux'}
          points={history.map((p) => p.cpu)}
          strokeClass="stroke-sky-600 dark:stroke-sky-400"
          fillColor="rgba(2, 132, 199, 0.10)"
        />
        <SparklineCard
          title="Histórico de Memória RAM"
          currentValue={metrics ? `${metrics.memory.usedPercent.toFixed(1)}%` : '--'}
          subtitle={
            metrics
              ? `Disponível: ${formatBytes(metrics.memory.availableBytes)}`
              : 'Memória física'
          }
          points={history.map((p) => p.mem)}
          strokeClass="stroke-emerald-600 dark:stroke-emerald-400"
          fillColor="rgba(5, 150, 105, 0.10)"
        />
      </div>

      {/* Host Terminal Access */}
      {canHostTerminal && (
      <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <TerminalIcon className="w-4 h-4 text-slate-500 dark:text-slate-400 shrink-0" />
              <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                Terminal de Acesso ao Servidor Host
              </h2>
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500 dark:text-slate-400">
              {termStatus === 'connected' ? (
                <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-400 font-medium">
                  <Radio className="w-3.5 h-3.5 shrink-0" />
                  <span>
                    {termMode === 'live-pty'
                      ? 'Shell PTY conectado no host Debian'
                      : 'Terminal de inspeção conectado (preview)'}
                  </span>
                </span>
              ) : termStatus === 'connecting' ? (
                <span className="text-amber-700 dark:text-amber-400 font-medium">
                  Conectando ao terminal do host...
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 text-rose-700 dark:text-rose-400 font-medium">
                  <WifiOff className="w-3.5 h-3.5 shrink-0" />
                  <span>{termStatus === 'exited' ? 'Sessão encerrada' : 'Desconectado'}</span>
                </span>
              )}
              <span aria-hidden="true">·</span>
              <span className="font-mono">SSH: {sshCommand}</span>
              <button
                type="button"
                onClick={() => void handleCopySsh()}
                className="inline-flex items-center gap-1 text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white underline"
              >
                {copiedSsh ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                <span>{copiedSsh ? 'Copiado' : 'Copiar'}</span>
              </button>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              disabled={termStatus !== 'connected'}
              onClick={sendCtrlC}
              className="px-2.5 py-1.5 text-xs font-mono font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg transition-colors disabled:opacity-45 whitespace-nowrap"
            >
              Ctrl+C
            </button>
            <button
              type="button"
              onClick={() => termRef.current?.clear()}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg transition-colors whitespace-nowrap"
            >
              <Eraser className="w-3 h-3" />
              <span>Limpar</span>
            </button>
            <button
              type="button"
              onClick={() => setSessionNonce((n) => n + 1)}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg transition-colors whitespace-nowrap"
            >
              <RotateCw className="w-3 h-3" />
              <span>Reconectar</span>
            </button>
            <button
              type="button"
              onClick={() => setIsExpandedTerm((prev) => !prev)}
              aria-label={isExpandedTerm ? 'Reduzir altura do terminal' : 'Expandir altura do terminal'}
              className="p-1.5 text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg transition-colors"
            >
              {isExpandedTerm ? (
                <Minimize2 className="w-3.5 h-3.5" />
              ) : (
                <Maximize2 className="w-3.5 h-3.5" />
              )}
            </button>
          </div>
        </div>

        {termError && (
          <div className="px-5 py-2 text-xs text-rose-700 dark:text-rose-300 bg-rose-50 dark:bg-rose-950/60 border-b border-rose-200 dark:border-rose-900">
            {termError}
          </div>
        )}

        <div className="p-4 bg-slate-50 dark:bg-slate-950">
          <div
            onClick={() => termRef.current?.focus()}
            className={`w-full rounded-lg bg-slate-950 border border-slate-800 p-2.5 overflow-hidden transition-[height] duration-200 ${
              isExpandedTerm ? 'h-[460px]' : 'h-[300px]'
            }`}
          >
            <div ref={terminalContainerRef} className="h-full w-full" />
          </div>
        </div>
      </section>
      )}

      {/* Partitions + Network + Services */}
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
        {/* Disks */}
        <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
            <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
              Discos e Partições
            </h2>
            <span className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
              {metrics?.disks.length ?? 0} volumes
            </span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400">
                  <th className="py-2.5 px-4 font-medium">Montagem</th>
                  <th className="py-2.5 px-4 font-medium">Origem</th>
                  <th className="py-2.5 px-4 font-medium text-right">Usado / Total</th>
                  <th className="py-2.5 px-4 font-medium text-right">Uso</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
                {(metrics?.disks ?? []).map((disk) => (
                  <tr key={disk.mountPoint} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                    <td className="py-2.5 px-4 font-mono font-medium text-slate-900 dark:text-slate-100">
                      {disk.mountPoint}
                    </td>
                    <td className="py-2.5 px-4 font-mono text-slate-500 dark:text-slate-400 max-w-[160px] truncate">
                      {disk.filesystem}
                    </td>
                    <td className="py-2.5 px-4 font-mono tabular-nums text-right text-slate-700 dark:text-slate-300">
                      {formatBytes(disk.usedBytes)} / {formatBytes(disk.totalBytes)}
                    </td>
                    <td className="py-2.5 px-4 font-mono tabular-nums text-right font-semibold text-slate-900 dark:text-slate-100">
                      {disk.usedPercent.toFixed(1)}%
                    </td>
                  </tr>
                ))}
                {metrics && metrics.disks.length === 0 && (
                  <tr>
                    <td colSpan={4} className="py-6 px-4 text-center text-slate-500 dark:text-slate-400">
                      Nenhuma partição disponível.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </section>

        {/* Systemd Services */}
        <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
            <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
              Serviços do Servidor
            </h2>
            <span className="text-xs text-slate-500 dark:text-slate-400">
              {metrics?.driverLabel || 'Verificando'}
            </span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400">
                  <th className="py-2.5 px-4 font-medium">Unidade</th>
                  <th className="py-2.5 px-4 font-medium">Descrição</th>
                  <th className="py-2.5 px-4 font-medium text-right">Estado</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
                {(metrics?.services ?? []).map((svc) => (
                  <tr key={svc.name} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                    <td className="py-2.5 px-4 font-mono font-medium text-slate-900 dark:text-slate-100">
                      {svc.name}
                    </td>
                    <td className="py-2.5 px-4 text-slate-600 dark:text-slate-300">
                      {svc.description}
                    </td>
                    <td className="py-2.5 px-4 text-right font-medium">
                      {svc.status === 'active' ? (
                        <span className="text-emerald-700 dark:text-emerald-400">Ativo</span>
                      ) : svc.status === 'failed' ? (
                        <span className="text-rose-700 dark:text-rose-400">Falha</span>
                      ) : svc.status === 'inactive' ? (
                        <span className="text-amber-700 dark:text-amber-400">Inativo</span>
                      ) : (
                        <span className="text-slate-500 dark:text-slate-400">Sem systemd</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      </div>

      {/* Network Interfaces */}
      <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
          <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
            Interfaces de Rede
          </h2>
          <span className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
            {metrics?.network.length ?? 0} interfaces
          </span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400">
                <th className="py-2.5 px-4 font-medium">Interface</th>
                <th className="py-2.5 px-4 font-medium">Estado</th>
                <th className="py-2.5 px-4 font-medium">IPv4 / MAC</th>
                <th className="py-2.5 px-4 font-medium text-right">RX Atual / Total</th>
                <th className="py-2.5 px-4 font-medium text-right">TX Atual / Total</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
              {(metrics?.network ?? []).map((iface) => (
                <tr key={iface.name} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                  <td className="py-2.5 px-4 font-mono font-medium text-slate-900 dark:text-slate-100">
                    {iface.name}
                    {iface.isBridge && (
                      <span className="ml-2 text-[11px] font-sans font-normal text-slate-500 dark:text-slate-400">
                        · bridge
                      </span>
                    )}
                  </td>
                  <td className="py-2.5 px-4">
                    <span
                      className={
                        iface.isUp
                          ? 'font-medium text-emerald-700 dark:text-emerald-400'
                          : 'text-slate-500 dark:text-slate-400'
                      }
                    >
                      {iface.isUp ? 'UP' : 'DOWN'}
                    </span>
                  </td>
                  <td className="py-2.5 px-4 font-mono text-slate-600 dark:text-slate-300">
                    {iface.ipv4 ?? 'Sem IPv4'}
                    {iface.mac ? ` · ${iface.mac}` : ''}
                  </td>
                  <td className="py-2.5 px-4 font-mono tabular-nums text-right text-slate-700 dark:text-slate-300">
                    {formatRate(iface.rxBytesPerSec)} · {formatBytes(iface.rxBytes)}
                  </td>
                  <td className="py-2.5 px-4 font-mono tabular-nums text-right text-slate-700 dark:text-slate-300">
                    {formatRate(iface.txBytesPerSec)} · {formatBytes(iface.txBytes)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
