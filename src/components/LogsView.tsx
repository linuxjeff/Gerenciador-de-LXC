import {
  Activity,
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  FileSearch,
  RefreshCw,
  Search,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getAccessToken, lxcClient } from '../services/lxcClient.ts';
import type {
  SystemDiagnosticsReport,
  SystemLogCategory,
  SystemLogEntry,
  SystemLogLevel,
  UserPermissions,
} from '../types/lxc.ts';
import { copyToClipboard } from '../utils/clipboard.ts';

interface LogsViewProps {
  permissions: UserPermissions;
}

type LogsSubTab = 'events' | 'diagnostics';

const CATEGORY_OPTIONS: Array<{ id: 'all' | SystemLogCategory; label: string }> = [
  { id: 'all', label: 'Todas' },
  { id: 'lxc', label: 'LXC' },
  { id: 'docker', label: 'Docker' },
  { id: 'api', label: 'API' },
  { id: 'firewall', label: 'Firewall' },
  { id: 'files', label: 'Arquivos' },
  { id: 'auth', label: 'Auth' },
  { id: 'security', label: 'HTTPS / TLS' },
  { id: 'system', label: 'Sistema' },
];

const LEVEL_OPTIONS: Array<{ id: 'all' | SystemLogLevel; label: string }> = [
  { id: 'all', label: 'Todos níveis' },
  { id: 'error', label: 'Erros' },
  { id: 'warn', label: 'Avisos' },
  { id: 'info', label: 'Info' },
  { id: 'debug', label: 'Debug' },
];

const copyTextReliable = copyToClipboard;

function formatTimeMs(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad2 = (n: number) => String(n).padStart(2, '0');
  const pad3 = (n: number) => String(n).padStart(3, '0');
  return `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)} ${pad2(d.getHours())}:${pad2(
    d.getMinutes()
  )}:${pad2(d.getSeconds())}.${pad3(d.getMilliseconds())}`;
}

function formatSingleEntryText(entry: SystemLogEntry): string {
  const lines = [
    `[${entry.timestamp}] [${entry.level.toUpperCase()}] [${entry.category}] (${entry.source}) ${entry.message}`,
  ];
  if (entry.command) {
    lines.push(
      `CMD: ${entry.command} (exit=${entry.exitCode ?? 'n/a'}, ${entry.durationMs ?? 0}ms)`
    );
  }
  if (entry.stdout) lines.push(`STDOUT:\n${entry.stdout}`);
  if (entry.stderr) lines.push(`STDERR:\n${entry.stderr}`);
  if (entry.details) lines.push(`DETAILS:\n${JSON.stringify(entry.details, null, 2)}`);
  return lines.join('\n');
}

function levelColorClass(level: SystemLogLevel): string {
  switch (level) {
    case 'error':
      return 'text-rose-700 dark:text-rose-400 font-semibold';
    case 'warn':
      return 'text-amber-700 dark:text-amber-400 font-semibold';
    case 'info':
      return 'text-sky-700 dark:text-sky-400 font-medium';
    default:
      return 'text-slate-500 dark:text-slate-400';
  }
}

export function LogsView({ permissions }: LogsViewProps) {
  const [subTab, setSubTab] = useState<LogsSubTab>('events');
  const [entries, setEntries] = useState<SystemLogEntry[]>([]);
  const [totalBuffered, setTotalBuffered] = useState(0);
  const [logFilePath, setLogFilePath] = useState('');

  const [categoryFilter, setCategoryFilter] = useState<'all' | SystemLogCategory>('all');
  const [levelFilter, setLevelFilter] = useState<'all' | SystemLogLevel>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [liveEnabled, setLiveEnabled] = useState(true);

  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [isLoadingLogs, setIsLoadingLogs] = useState(true);
  const [isClearing, setIsClearing] = useState(false);

  // Diagnostics state
  const [diagReport, setDiagReport] = useState<SystemDiagnosticsReport | null>(null);
  const [diagText, setDiagText] = useState<string>('');
  const [isRunningDiag, setIsRunningDiag] = useState(false);

  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [feedbackMessage, setFeedbackMessage] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const sseAbortRef = useRef<AbortController | null>(null);

  const canClearLogs =
    permissions.usersManage || permissions.containersConfig || permissions.hostTerminal;

  const loadLogs = useCallback(async (silent = false) => {
    if (!silent) setIsLoadingLogs(true);
    setErrorMessage(null);
    try {
      const data = await lxcClient.getSystemLogs({ limit: 400 });
      setEntries(data.entries);
      setTotalBuffered(data.totalBuffered);
      setLogFilePath(data.logFilePath);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Erro ao carregar logs do sistema.');
    } finally {
      setIsLoadingLogs(false);
    }
  }, []);

  const runDiagnostics = useCallback(async (switchToTab = false) => {
    setIsRunningDiag(true);
    setErrorMessage(null);
    try {
      const data = await lxcClient.getSystemDiagnostics();
      setDiagReport(data.report);
      setDiagText(data.textReport);
      if (switchToTab) {
        setSubTab('diagnostics');
      }
      setFeedbackMessage('Diagnóstico completo LXC/Sistema coletado.');
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : 'Erro ao executar diagnóstico do sistema.'
      );
    } finally {
      setIsRunningDiag(false);
    }
  }, []);

  useEffect(() => {
    void loadLogs(false);
    void runDiagnostics(false);
  }, [loadLogs, runDiagnostics]);

  // Live SSE stream
  useEffect(() => {
    if (!liveEnabled) {
      sseAbortRef.current?.abort();
      sseAbortRef.current = null;
      return;
    }

    const controller = new AbortController();
    sseAbortRef.current = controller;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let reconnectDelay = 2000;

    const scheduleReconnect = () => {
      if (controller.signal.aborted) return;
      reconnectTimer = setTimeout(() => {
        reconnectDelay = Math.min(reconnectDelay * 2, 10_000);
        void connect();
      }, reconnectDelay);
    };

    const connect = async () => {
      if (controller.signal.aborted) return;
      try {
        const token = getAccessToken();
        const headers: Record<string, string> = {};
        if (token) headers.Authorization = `Bearer ${token}`;

        const res = await fetch('/api/system/logs/stream', {
          headers,
          signal: controller.signal,
        });
        if (!res.ok || !res.body) {
          if (res.status !== 401 && res.status !== 403) {
            scheduleReconnect();
          }
          return;
        }

        reconnectDelay = 2000;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (!controller.signal.aborted) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split('\n\n');
          buffer = frames.pop() ?? '';

          for (const frame of frames) {
            const dataLine = frame
              .split('\n')
              .find((line) => line.startsWith('data: '));
            if (!dataLine) continue;
            try {
              const entry = JSON.parse(dataLine.slice(6)) as SystemLogEntry;
              setEntries((prev) => {
                if (prev.some((item) => item.id === entry.id)) return prev;
                return [entry, ...prev].slice(0, 500);
              });
              setTotalBuffered((prev) => prev + 1);
            } catch {
              // ignore malformed SSE chunk
            }
          }
        }
        scheduleReconnect();
      } catch {
        scheduleReconnect();
      }
    };

    void connect();
    return () => {
      if (reconnectTimer) clearTimeout(reconnectTimer);
      controller.abort();
    };
  }, [liveEnabled]);

  const filteredEntries = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return entries.filter((entry) => {
      if (categoryFilter !== 'all' && entry.category !== categoryFilter) return false;
      if (levelFilter !== 'all' && entry.level !== levelFilter) return false;
      if (!q) return true;
      return (
        entry.source.toLowerCase().includes(q) ||
        entry.message.toLowerCase().includes(q) ||
        (entry.command ?? '').toLowerCase().includes(q) ||
        (entry.stdout ?? '').toLowerCase().includes(q) ||
        (entry.stderr ?? '').toLowerCase().includes(q) ||
        (entry.details ? JSON.stringify(entry.details).toLowerCase().includes(q) : false)
      );
    });
  }, [entries, categoryFilter, levelFilter, searchQuery]);

  const errorCount = useMemo(
    () => entries.filter((e) => e.level === 'error').length,
    [entries]
  );

  const warnCount = useMemo(
    () => entries.filter((e) => e.level === 'warn').length,
    [entries]
  );

  const buildCombinedExportText = useCallback(async (): Promise<string> => {
    if (diagText) return diagText;
    const fresh = await lxcClient.getSystemDiagnostics();
    setDiagReport(fresh.report);
    setDiagText(fresh.textReport);
    return fresh.textReport;
  }, [diagText]);

  const handleCopyFullReport = async () => {
    setErrorMessage(null);
    try {
      const fresh = await lxcClient.getSystemDiagnostics();
      setDiagReport(fresh.report);
      setDiagText(fresh.textReport);
      const ok = await copyTextReliable(fresh.textReport);
      if (ok) {
        setCopiedKey('full');
        setFeedbackMessage(
          'Relatório completo de diagnóstico e logs copiado para a área de transferência.'
        );
        setTimeout(() => setCopiedKey(null), 2500);
      } else {
        setSubTab('diagnostics');
        setFeedbackMessage(
          'Relatório atualizado na aba Diagnóstico abaixo — selecione o texto ou clique em Baixar .txt.'
        );
      }
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : 'Erro ao gerar relatório para cópia.'
      );
    }
  };

  const handleDownloadReport = async () => {
    setErrorMessage(null);
    try {
      const text = await buildCombinedExportText();
      const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const now = new Date();
      const pad = (n: number) => String(n).padStart(2, '0');
      const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(
        now.getHours()
      )}${pad(now.getMinutes())}`;
      const a = document.createElement('a');
      a.href = url;
      a.download = `diagnostico-gerenciador-lxc-${stamp}.txt`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setFeedbackMessage('Arquivo de diagnóstico baixado com sucesso.');
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Erro ao baixar relatório.');
    }
  };

  const handleClearLogs = async () => {
    setIsClearing(true);
    setErrorMessage(null);
    try {
      await lxcClient.clearSystemLogs();
      await loadLogs(true);
      setFeedbackMessage('Histórico de logs limpo.');
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Erro ao limpar logs.');
    } finally {
      setIsClearing(false);
    }
  };

  const toggleExpand = (id: string) => {
    setExpandedIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-100">
            Logs e Diagnóstico do Sistema
          </h1>
          <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
            Registro detalhado de comandos LXC/Docker, chamadas da API e diagnóstico completo do servidor para depuração e suporte.
          </p>
          {logFilePath && (
            <p className="mt-0.5 text-xs font-mono text-slate-400 dark:text-slate-500">
              Arquivo de log: {logFilePath}
            </p>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => void runDiagnostics(true)}
            disabled={isRunningDiag}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
          >
            <FileSearch className={`w-3.5 h-3.5 ${isRunningDiag ? 'animate-pulse' : ''}`} />
            <span>{isRunningDiag ? 'Coletando...' : 'Executar diagnóstico LXC'}</span>
          </button>

          <button
            type="button"
            onClick={() => void handleDownloadReport()}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg transition-colors whitespace-nowrap shrink-0"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Baixar .txt</span>
          </button>

          <button
            type="button"
            onClick={() => void handleCopyFullReport()}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-lg transition-colors whitespace-nowrap shrink-0"
          >
            {copiedKey === 'full' ? (
              <Check className="w-3.5 h-3.5" />
            ) : (
              <Copy className="w-3.5 h-3.5" />
            )}
            <span>
              {copiedKey === 'full' ? 'Relatório copiado!' : 'Copiar relatório completo'}
            </span>
          </button>
        </div>
      </div>

      {/* KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl px-4 py-3.5">
          <div className="text-xs text-slate-500 dark:text-slate-400">Eventos registrados</div>
          <div className="mt-1 flex items-baseline gap-2">
            <span className="font-mono text-xl font-bold tabular-nums text-slate-900 dark:text-slate-100">
              {totalBuffered}
            </span>
            <span className="text-xs text-slate-500 dark:text-slate-400">
              {liveEnabled ? 'ao vivo' : 'pausado'}
            </span>
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl px-4 py-3.5">
          <div className="text-xs text-slate-500 dark:text-slate-400">Erros / Avisos</div>
          <div className="mt-1 flex items-baseline gap-2 font-mono tabular-nums">
            <span
              className={`text-xl font-bold ${
                errorCount > 0
                  ? 'text-rose-600 dark:text-rose-400'
                  : 'text-slate-900 dark:text-slate-100'
              }`}
            >
              {errorCount}
            </span>
            <span className="text-xs text-amber-700 dark:text-amber-400">
              · {warnCount} aviso(s)
            </span>
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl px-4 py-3.5">
          <div className="text-xs text-slate-500 dark:text-slate-400">Driver LXC ativo</div>
          <div className="mt-1 font-mono text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
            {diagReport?.lxcDriver ?? 'Carregando...'}
          </div>
          {diagReport && (
            <div className="text-[11px] font-mono text-slate-500 dark:text-slate-400">
              uid={diagReport.uid ?? '?'} · {diagReport.isRoot ? 'root' : 'não-root'}
            </div>
          )}
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl px-4 py-3.5">
          <div className="text-xs text-slate-500 dark:text-slate-400">Diretório LXC (lxc.lxcpath)</div>
          <div className="mt-1 font-mono text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
            {diagReport?.lxcPath ?? '/var/lib/lxc'}
          </div>
          {diagReport && (
            <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
              {diagReport.lxcPathEntries.length} entrada(s) em disco
            </div>
          )}
        </div>
      </div>

      {/* Banners */}
      {errorMessage && (
        <div className="px-4 py-3 text-sm text-rose-800 dark:text-rose-200 bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-900 rounded-lg flex items-center justify-between gap-3">
          <span>{errorMessage}</span>
          <button
            type="button"
            onClick={() => setErrorMessage(null)}
            className="p-1 text-rose-700 dark:text-rose-300"
            aria-label="Fechar erro"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {feedbackMessage && (
        <div className="px-4 py-3 text-sm text-emerald-800 dark:text-emerald-200 bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-900 rounded-lg flex items-center justify-between gap-3">
          <span className="inline-flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            <span>{feedbackMessage}</span>
          </span>
          <button
            type="button"
            onClick={() => setFeedbackMessage(null)}
            className="p-1 text-emerald-700 dark:text-emerald-300"
            aria-label="Fechar aviso"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Subtabs */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="inline-flex items-center p-1 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg w-fit">
          <button
            type="button"
            onClick={() => setSubTab('events')}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
              subTab === 'events'
                ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900'
                : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
            }`}
          >
            <Activity className="w-3.5 h-3.5" />
            <span>Eventos e Comandos ({filteredEntries.length})</span>
          </button>
          <button
            type="button"
            onClick={() => setSubTab('diagnostics')}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
              subTab === 'diagnostics'
                ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900'
                : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
            }`}
          >
            <Terminal className="w-3.5 h-3.5" />
            <span>Diagnóstico LXC e Servidor</span>
          </button>
        </div>

        {subTab === 'events' && (
          <div className="flex flex-wrap items-center gap-2">
            <label className="inline-flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-300 cursor-pointer select-none px-2.5 py-1.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg">
              <input
                type="checkbox"
                checked={liveEnabled}
                onChange={(e) => setLiveEnabled(e.target.checked)}
                className="rounded border-slate-300 text-sky-600 focus:ring-sky-600"
              />
              <span>Ao vivo</span>
            </label>

            <button
              type="button"
              onClick={() => void loadLogs(false)}
              disabled={isLoadingLogs}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800 rounded-lg"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isLoadingLogs ? 'animate-spin' : ''}`} />
              <span>Atualizar</span>
            </button>

            {canClearLogs && (
              <button
                type="button"
                onClick={() => void handleClearLogs()}
                disabled={isClearing}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 hover:text-rose-700 dark:hover:text-rose-400 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg disabled:opacity-50"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>{isClearing ? 'Limpando...' : 'Limpar'}</span>
              </button>
            )}
          </div>
        )}
      </div>

      {/* TAB 1: DETAILED EVENTS & CLI COMMANDS */}
      {subTab === 'events' && (
        <div className="space-y-4">
          <div className="flex flex-col md:flex-row md:items-center gap-2.5">
            <div className="flex flex-wrap items-center gap-1.5">
              {CATEGORY_OPTIONS.map((cat) => (
                <button
                  key={cat.id}
                  type="button"
                  onClick={() => setCategoryFilter(cat.id)}
                  className={`px-2.5 py-1.5 text-xs font-medium rounded-lg border transition-colors ${
                    categoryFilter === cat.id
                      ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100'
                      : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-400 border-slate-200 dark:border-slate-800 hover:text-slate-900 dark:hover:text-slate-100'
                  }`}
                >
                  {cat.label}
                </button>
              ))}
            </div>

            <div className="flex items-center gap-2 md:ml-auto">
              <select
                value={levelFilter}
                onChange={(e) => setLevelFilter(e.target.value as 'all' | SystemLogLevel)}
                aria-label="Filtrar por nível"
                className="px-3 py-1.5 text-xs bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg"
              >
                {LEVEL_OPTIONS.map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {opt.label}
                  </option>
                ))}
              </select>

              <div className="relative flex-1 md:w-64">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="search"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Buscar comando, erro, contêiner..."
                  className="w-full pl-8 pr-3 py-1.5 text-xs bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                />
              </div>
            </div>
          </div>

          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
            {isLoadingLogs ? (
              <div className="px-6 py-12 text-center text-sm text-slate-500 dark:text-slate-400">
                Carregando eventos detalhados...
              </div>
            ) : filteredEntries.length === 0 ? (
              <div className="px-6 py-12 text-center text-sm text-slate-500 dark:text-slate-400">
                Nenhum evento encontrado com os filtros selecionados.
              </div>
            ) : (
              <div className="divide-y divide-slate-200 dark:divide-slate-800">
                {filteredEntries.map((entry) => {
                  const hasExtra = Boolean(
                    entry.command || entry.stdout || entry.stderr || entry.details
                  );
                  const isOpen = Boolean(expandedIds[entry.id]);

                  return (
                    <div
                      key={entry.id}
                      className="px-4 py-2.5 hover:bg-slate-50/70 dark:hover:bg-slate-800/30 transition-colors"
                    >
                      <div className="flex items-start gap-2.5">
                        <button
                          type="button"
                          disabled={!hasExtra}
                          onClick={() => toggleExpand(entry.id)}
                          aria-label={isOpen ? 'Recolher detalhes' : 'Expandir detalhes'}
                          className="mt-0.5 p-0.5 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 disabled:opacity-25 shrink-0"
                        >
                          {isOpen ? (
                            <ChevronDown className="w-3.5 h-3.5" />
                          ) : (
                            <ChevronRight className="w-3.5 h-3.5" />
                          )}
                        </button>

                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5 text-xs">
                            <span className="font-mono tabular-nums text-[11px] text-slate-400 dark:text-slate-500 shrink-0">
                              {formatTimeMs(entry.timestamp)}
                            </span>
                            <span
                              className={`font-mono text-[11px] uppercase shrink-0 ${levelColorClass(
                                entry.level
                              )}`}
                            >
                              {entry.level}
                            </span>
                            <span className="font-mono text-[11px] uppercase text-slate-500 dark:text-slate-400 shrink-0">
                              [{entry.category}]
                            </span>
                            <span className="font-mono text-[11px] text-slate-600 dark:text-slate-300 shrink-0">
                              {entry.source}
                            </span>
                            {typeof entry.durationMs === 'number' && (
                              <span className="font-mono tabular-nums text-[11px] text-slate-400 dark:text-slate-500 shrink-0">
                                {entry.durationMs}ms
                              </span>
                            )}
                            {entry.exitCode !== undefined && entry.exitCode !== null && (
                              <span
                                className={`font-mono text-[11px] shrink-0 ${
                                  entry.exitCode === 0
                                    ? 'text-emerald-700 dark:text-emerald-400'
                                    : 'text-rose-700 dark:text-rose-400'
                                }`}
                              >
                                exit={entry.exitCode}
                              </span>
                            )}
                          </div>

                          <div
                            onClick={() => hasExtra && toggleExpand(entry.id)}
                            className={`text-xs text-slate-800 dark:text-slate-200 break-words ${
                              hasExtra ? 'cursor-pointer' : ''
                            }`}
                          >
                            {entry.message}
                          </div>

                          {isOpen && hasExtra && (
                            <div className="mt-2 p-3 rounded-lg bg-slate-950 text-slate-100 border border-slate-800 font-mono text-[11px] space-y-2.5 overflow-x-auto">
                              <div className="flex items-center justify-between gap-2 pb-1.5 border-b border-slate-800">
                                <span className="text-slate-400">Detalhes técnicos</span>
                                <button
                                  type="button"
                                  onClick={async () => {
                                    const ok = await copyTextReliable(formatSingleEntryText(entry));
                                    if (ok) {
                                      setCopiedKey(entry.id);
                                      setTimeout(() => setCopiedKey(null), 1800);
                                    }
                                  }}
                                  className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] text-slate-200 hover:bg-slate-800 rounded"
                                >
                                  {copiedKey === entry.id ? (
                                    <Check className="w-3 h-3 text-emerald-400" />
                                  ) : (
                                    <Copy className="w-3 h-3" />
                                  )}
                                  <span>{copiedKey === entry.id ? 'Copiado' : 'Copiar'}</span>
                                </button>
                              </div>

                              {entry.command && (
                                <div>
                                  <div className="text-slate-400 mb-0.5">Comando executado:</div>
                                  <pre className="whitespace-pre-wrap break-all text-sky-300">
                                    $ {entry.command}
                                  </pre>
                                </div>
                              )}

                              {entry.stdout && (
                                <div>
                                  <div className="text-slate-400 mb-0.5">STDOUT:</div>
                                  <pre className="whitespace-pre-wrap break-words text-emerald-300 max-h-60 overflow-y-auto">
                                    {entry.stdout}
                                  </pre>
                                </div>
                              )}

                              {entry.stderr && (
                                <div>
                                  <div className="text-slate-400 mb-0.5">STDERR:</div>
                                  <pre className="whitespace-pre-wrap break-words text-rose-300 max-h-60 overflow-y-auto">
                                    {entry.stderr}
                                  </pre>
                                </div>
                              )}

                              {entry.details && (
                                <div>
                                  <div className="text-slate-400 mb-0.5">Metadados:</div>
                                  <pre className="whitespace-pre-wrap break-words text-slate-300">
                                    {JSON.stringify(entry.details, null, 2)}
                                  </pre>
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 2: FULL LXC & SERVER DIAGNOSTICS */}
      {subTab === 'diagnostics' && (
        <div className="space-y-4">
          {!diagReport ? (
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl px-6 py-12 text-center text-sm text-slate-500 dark:text-slate-400">
              {isRunningDiag
                ? 'Executando diagnóstico completo do LXC e servidor...'
                : 'Clique em "Executar diagnóstico LXC" para coletar o relatório.'}
            </div>
          ) : (
            <>
              {/* Host & LXC Paths Overview */}
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 space-y-3">
                  <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                    Ambiente e Diretórios LXC
                  </h2>
                  <dl className="grid grid-cols-2 gap-y-2 gap-x-3 text-xs">
                    <dt className="text-slate-500 dark:text-slate-400">Hostname</dt>
                    <dd className="font-mono text-slate-900 dark:text-slate-100">{diagReport.hostname}</dd>
                    <dt className="text-slate-500 dark:text-slate-400">Kernel / Arch</dt>
                    <dd className="font-mono text-slate-900 dark:text-slate-100">
                      {diagReport.platform} {diagReport.release} · {diagReport.arch}
                    </dd>
                    <dt className="text-slate-500 dark:text-slate-400">Execução (UID/GID)</dt>
                    <dd className="font-mono text-slate-900 dark:text-slate-100">
                      {diagReport.uid ?? 'n/a'}/{diagReport.gid ?? 'n/a'} (root={String(diagReport.isRoot)})
                    </dd>
                    <dt className="text-slate-500 dark:text-slate-400">Driver LXC</dt>
                    <dd className="font-mono text-slate-900 dark:text-slate-100">
                      {diagReport.lxcDriver} ({diagReport.lxcDriverLabel})
                    </dd>
                    <dt className="text-slate-500 dark:text-slate-400">lxc.lxcpath</dt>
                    <dd className="font-mono text-slate-900 dark:text-slate-100">{diagReport.lxcPath}</dd>
                  </dl>

                  <div className="pt-2 border-t border-slate-200 dark:border-slate-800">
                    <div className="text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                      Conteúdo em <span className="font-mono">{diagReport.lxcPath}</span>:
                    </div>
                    <ul className="text-xs font-mono text-slate-600 dark:text-slate-300 space-y-0.5 max-h-40 overflow-y-auto">
                      {diagReport.lxcPathEntries.map((item) => (
                        <li key={item}>• {item}</li>
                      ))}
                    </ul>
                  </div>
                </div>

                <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 space-y-3">
                  <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                    Configurações em <span className="font-mono">/etc/lxc/</span>
                  </h2>
                  <div>
                    <div className="text-[11px] font-mono text-slate-500 dark:text-slate-400 mb-1">
                      /etc/lxc/lxc.conf
                    </div>
                    <pre className="p-2.5 rounded-lg bg-slate-950 text-slate-200 font-mono text-[11px] overflow-x-auto max-h-28">
                      {diagReport.lxcConfContent ?? '(arquivo não encontrado)'}
                    </pre>
                  </div>
                  <div>
                    <div className="text-[11px] font-mono text-slate-500 dark:text-slate-400 mb-1">
                      /etc/lxc/default.conf
                    </div>
                    <pre className="p-2.5 rounded-lg bg-slate-950 text-slate-200 font-mono text-[11px] overflow-x-auto max-h-28">
                      {diagReport.lxcDefaultConfContent ?? '(arquivo não encontrado)'}
                    </pre>
                  </div>
                </div>
              </div>

              {/* Diagnostic Commands */}
              <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
                <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
                  <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                    Saída dos comandos de diagnóstico
                  </h2>
                  <span className="text-xs font-mono text-slate-400">
                    Coletado em {formatTimeMs(diagReport.generatedAt)}
                  </span>
                </div>

                <div className="divide-y divide-slate-200 dark:divide-slate-800">
                  {diagReport.commands.map((cmd) => (
                    <div key={cmd.command} className="p-4 space-y-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2 text-xs font-medium">
                          {cmd.ok ? (
                            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                          ) : (
                            <AlertTriangle className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
                          )}
                          <span className="text-slate-900 dark:text-slate-100">{cmd.label}</span>
                        </div>
                        <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                          $ {cmd.command} · exit={cmd.exitCode ?? 'n/a'} · {cmd.durationMs}ms
                        </span>
                      </div>

                      {(cmd.stdout || cmd.stderr) && (
                        <pre className="p-3 rounded-lg bg-slate-950 text-slate-100 font-mono text-[11px] overflow-x-auto max-h-56 whitespace-pre-wrap break-words">
                          {cmd.stdout ? cmd.stdout : ''}
                          {cmd.stdout && cmd.stderr ? '\n--- STDERR ---\n' : ''}
                          {cmd.stderr ? cmd.stderr : ''}
                        </pre>
                      )}
                    </div>
                  ))}
                </div>
              </div>

              {/* /var/log/lxc files if present */}
              {diagReport.lxcLogFiles.length > 0 && (
                <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
                  <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800">
                    <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                      Arquivos recentes em <span className="font-mono">/var/log/lxc</span>
                    </h2>
                  </div>
                  <div className="divide-y divide-slate-200 dark:divide-slate-800">
                    {diagReport.lxcLogFiles.map((file) => (
                      <div key={file.name} className="p-4 space-y-1.5">
                        <div className="flex items-center justify-between text-xs font-mono">
                          <span className="font-semibold text-slate-900 dark:text-slate-100">
                            /var/log/lxc/{file.name}
                          </span>
                          <span className="text-slate-400">
                            {file.sizeBytes} B · {formatTimeMs(file.mtime)}
                          </span>
                        </div>
                        <pre className="p-3 rounded-lg bg-slate-950 text-slate-200 font-mono text-[11px] overflow-x-auto max-h-48 whitespace-pre-wrap">
                          {file.tail || '(vazio)'}
                        </pre>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Plain-text copyable box */}
              <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                      Texto completo para envio (Diagnóstico + Últimos 80 eventos)
                    </h2>
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      Credenciais, senhas e tokens de sessão são removidos automaticamente deste relatório.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleCopyFullReport()}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-lg shrink-0"
                  >
                    <Copy className="w-3.5 h-3.5" />
                    <span>Copiar texto</span>
                  </button>
                </div>
                <textarea
                  readOnly
                  value={diagText}
                  rows={12}
                  aria-label="Relatório completo de diagnóstico em texto"
                  className="w-full p-3 rounded-lg bg-slate-950 text-slate-100 border border-slate-800 font-mono text-[11px] leading-relaxed focus:outline-none focus:ring-2 focus:ring-sky-600"
                />
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
