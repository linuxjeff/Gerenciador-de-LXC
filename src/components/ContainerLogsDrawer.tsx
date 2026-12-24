import {
  ArrowDown,
  Pause,
  Play,
  Radio,
  Search,
  Trash2,
  WifiOff,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { getAccessToken } from '../services/lxcClient.ts';
import type { ContainerLogEntry, LogStreamChannel } from '../types/lxc.ts';

interface ContainerLogsDrawerProps {
  container: { name: string; state: string } | null;
  streamPathPrefix?: string;
  sourceSubtitle?: string;
  onClose: () => void;
  onStartContainer: (name: string) => void;
}

type StreamFilter = 'ALL' | 'stdout' | 'stderr';
type ConnectionState = 'connecting' | 'connected' | 'reconnecting' | 'error';

const MAX_CLIENT_BUFFER = 500;

function formatLogTime(isoString: string): string {
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return '--:--:--';
  return date.toLocaleTimeString('pt-BR', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

function StreamChannelTag({ stream }: { stream: LogStreamChannel }) {
  if (stream === 'stderr') {
    return (
      <span className="shrink-0 w-14 text-right font-mono text-[11px] font-semibold text-rose-400">
        stderr
      </span>
    );
  }
  if (stream === 'system') {
    return (
      <span className="shrink-0 w-14 text-right font-mono text-[11px] font-medium text-sky-400">
        system
      </span>
    );
  }
  return (
    <span className="shrink-0 w-14 text-right font-mono text-[11px] text-emerald-400">
      stdout
    </span>
  );
}

export function ContainerLogsDrawer({
  container,
  streamPathPrefix = '/api/containers',
  sourceSubtitle = 'Console LXC e sistema',
  onClose,
  onStartContainer,
}: ContainerLogsDrawerProps) {
  const [entries, setEntries] = useState<ContainerLogEntry[]>([]);
  const [channelFilter, setChannelFilter] = useState<StreamFilter>('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [autoScroll, setAutoScroll] = useState(true);
  const [hasUnseenBelow, setHasUnseenBelow] = useState(false);
  const [connectionState, setConnectionState] = useState<ConnectionState>('connecting');

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const autoScrollRef = useRef(autoScroll);
  autoScrollRef.current = autoScroll;

  const containerName = container?.name ?? null;

  useEffect(() => {
    if (!containerName) return;

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [containerName, onClose]);

  useEffect(() => {
    if (!containerName) {
      setEntries([]);
      return;
    }

    setEntries([]);
    setHasUnseenBelow(false);
    setAutoScroll(true);
    setConnectionState('connecting');

    const seenIds = new Set<string>();
    const url = `${streamPathPrefix}/${encodeURIComponent(containerName)}/logs/stream`;
    const controller = new AbortController();
    let cancelled = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const pushLogData = (rawJson: string) => {
      try {
        const parsed = JSON.parse(rawJson) as ContainerLogEntry;
        if (seenIds.has(parsed.id)) return;
        seenIds.add(parsed.id);
        if (seenIds.size > MAX_CLIENT_BUFFER * 2) {
          const oldestId = seenIds.values().next().value;
          if (oldestId !== undefined) seenIds.delete(oldestId);
        }

        setConnectionState('connected');
        setEntries((prev) => {
          const next = [...prev, parsed];
          if (next.length > MAX_CLIENT_BUFFER) {
            return next.slice(next.length - MAX_CLIENT_BUFFER);
          }
          return next;
        });

        if (!autoScrollRef.current) {
          setHasUnseenBelow(true);
        }
      } catch {
        // Ignore malformed SSE payload
      }
    };

    const connectStream = async () => {
      try {
        const token = getAccessToken();
        const response = await fetch(url, {
          signal: controller.signal,
          headers: token ? { Authorization: `Bearer ${token}` } : undefined,
        });

        if (!response.ok || !response.body) {
          if (!cancelled) {
            setConnectionState('error');
          }
          return;
        }

        setConnectionState('connected');
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (!cancelled) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          let boundaryIdx = buffer.indexOf('\n\n');
          while (boundaryIdx !== -1) {
            const rawEvent = buffer.slice(0, boundaryIdx);
            buffer = buffer.slice(boundaryIdx + 2);
            const lines = rawEvent.split('\n');
            let eventType = 'message';
            const dataLines: string[] = [];

            for (const line of lines) {
              if (line.startsWith('event:')) {
                eventType = line.slice(6).trim();
              } else if (line.startsWith('data:')) {
                dataLines.push(line.slice(5).trim());
              }
            }

            if (eventType === 'log' && dataLines.length > 0) {
              pushLogData(dataLines.join('\n'));
            }
            boundaryIdx = buffer.indexOf('\n\n');
          }
        }

        if (!cancelled) {
          setConnectionState('reconnecting');
          reconnectTimer = setTimeout(() => void connectStream(), 2000);
        }
      } catch {
        if (!cancelled && !controller.signal.aborted) {
          setConnectionState('reconnecting');
          reconnectTimer = setTimeout(() => void connectStream(), 2500);
        }
      }
    };

    void connectStream();

    return () => {
      cancelled = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      controller.abort();
    };
  }, [containerName, streamPathPrefix]);

  const filteredEntries = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    return entries.filter((entry) => {
      if (channelFilter !== 'ALL' && entry.stream !== channelFilter) {
        return false;
      }
      if (!query) return true;
      return (
        entry.message.toLowerCase().includes(query) ||
        entry.source.toLowerCase().includes(query)
      );
    });
  }, [entries, channelFilter, searchQuery]);

  useEffect(() => {
    if (!autoScroll || !viewportRef.current) return;
    viewportRef.current.scrollTop = viewportRef.current.scrollHeight;
    setHasUnseenBelow(false);
  }, [filteredEntries, autoScroll]);

  const handleViewportScroll = () => {
    const el = viewportRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (distanceFromBottom > 36 && autoScroll) {
      setAutoScroll(false);
    } else if (distanceFromBottom <= 16 && !autoScroll) {
      setAutoScroll(true);
      setHasUnseenBelow(false);
    }
  };

  const jumpToBottom = () => {
    setAutoScroll(true);
    setHasUnseenBelow(false);
    if (viewportRef.current) {
      viewportRef.current.scrollTop = viewportRef.current.scrollHeight;
    }
  };

  if (!container) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end"
      role="dialog"
      aria-modal="true"
      aria-labelledby="logs-drawer-title"
    >
      <div
        className="fixed inset-0 bg-slate-950/45 backdrop-blur-[1px] transition-opacity duration-200"
        onClick={onClose}
        aria-hidden="true"
      />

      <section className="relative z-10 flex flex-col w-full max-w-2xl h-full bg-white dark:bg-slate-900 border-l border-slate-200 dark:border-slate-800 shadow-xl">
        <header className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-start justify-between gap-4">
          <div className="min-w-0">
            <h2
              id="logs-drawer-title"
              className="font-display text-base font-semibold text-slate-900 dark:text-slate-100 truncate"
            >
              Logs ao vivo · {container.name}
            </h2>
            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500 dark:text-slate-400">
              <span>{container.state === 'RUNNING' ? 'Em execução' : 'Parado'}</span>
              <span aria-hidden="true">·</span>
              <span>{sourceSubtitle}</span>
              <span aria-hidden="true">·</span>
              {connectionState === 'connected' ? (
                <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-400 font-medium">
                  <Radio className="w-3.5 h-3.5 shrink-0" />
                  <span>Conectado ao stream SSE</span>
                </span>
              ) : connectionState === 'error' ? (
                <span className="inline-flex items-center gap-1 text-rose-700 dark:text-rose-400 font-medium">
                  <WifiOff className="w-3.5 h-3.5 shrink-0" />
                  <span>Stream desconectado</span>
                </span>
              ) : (
                <span className="text-amber-700 dark:text-amber-400 font-medium">
                  {connectionState === 'reconnecting' ? 'Reconectando...' : 'Conectando...'}
                </span>
              )}
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Fechar painel de logs"
            className="p-2 -mr-1.5 text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </header>

        <div className="px-5 py-3 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2.5 bg-slate-50/70 dark:bg-slate-950/40">
          <div className="flex flex-wrap items-center gap-2 flex-1 min-w-[200px]">
            <div
              role="group"
              aria-label="Filtrar canal de saída"
              className="inline-flex items-center gap-0.5 p-0.5 bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg"
            >
              {(
                [
                  { id: 'ALL', label: 'Todos' },
                  { id: 'stdout', label: 'stdout' },
                  { id: 'stderr', label: 'stderr' },
                ] as const
              ).map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setChannelFilter(item.id)}
                  className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                    channelFilter === item.id
                      ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                  }`}
                >
                  {item.label}
                </button>
              ))}
            </div>

            <div className="relative flex-1 min-w-[150px]">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Filtrar linhas..."
                aria-label="Filtrar saída de logs"
                className="w-full pl-8 pr-2.5 py-1.5 text-xs bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
              />
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => setAutoScroll((prev) => !prev)}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium border rounded-lg transition-colors whitespace-nowrap ${
                autoScroll
                  ? 'text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800'
                  : 'text-amber-800 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/50 border-amber-200 dark:border-amber-900'
              }`}
            >
              {autoScroll ? <Pause className="w-3 h-3" /> : <Play className="w-3 h-3" />}
              <span>{autoScroll ? 'Pausar rolagem' : 'Retomar rolagem'}</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setEntries([]);
                setHasUnseenBelow(false);
              }}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-300 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg transition-colors whitespace-nowrap"
            >
              <Trash2 className="w-3 h-3" />
              <span>Limpar</span>
            </button>
          </div>
        </div>

        <div className="relative flex-1 min-h-0 p-4 bg-slate-50 dark:bg-slate-950">
          <div
            ref={viewportRef}
            onScroll={handleViewportScroll}
            className="h-full overflow-y-auto rounded-lg bg-slate-950 text-slate-100 border border-slate-800 p-3.5 font-mono text-xs leading-relaxed"
          >
            {filteredEntries.length === 0 ? (
              <div className="h-full flex flex-col items-center justify-center text-center px-6 py-10">
                <p className="text-sm font-medium text-slate-200">
                  Nenhuma linha de log para exibir
                </p>
                <p className="mt-1.5 text-xs text-slate-400 max-w-sm">
                  {searchQuery || channelFilter !== 'ALL'
                    ? 'Limpe os filtros ativos para visualizar todo o histórico recebido.'
                    : container.state === 'STOPPED'
                      ? 'Este contêiner está parado no momento. Inicie-o para acompanhar novas saídas de boot e serviços.'
                      : 'Aguardando novas linhas do console LXC e do journal do sistema.'}
                </p>
                <div className="mt-4 flex items-center gap-2">
                  {(searchQuery || channelFilter !== 'ALL') && (
                    <button
                      type="button"
                      onClick={() => {
                        setSearchQuery('');
                        setChannelFilter('ALL');
                      }}
                      className="px-3 py-1.5 text-xs font-medium text-slate-200 bg-slate-800 hover:bg-slate-700 rounded-md transition-colors"
                    >
                      Limpar filtros
                    </button>
                  )}
                  {container.state === 'STOPPED' && (
                    <button
                      type="button"
                      onClick={() => onStartContainer(container.name)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-emerald-600 hover:bg-emerald-500 rounded-md transition-colors"
                    >
                      <Play className="w-3 h-3" />
                      <span>Iniciar contêiner</span>
                    </button>
                  )}
                </div>
              </div>
            ) : (
              <div className="space-y-1">
                {filteredEntries.map((entry) => (
                  <div
                    key={entry.id}
                    className="flex items-start gap-2.5 py-0.5 hover:bg-slate-900/80 rounded px-1.5 -mx-1.5"
                  >
                    <span className="shrink-0 tabular-nums text-[11px] text-slate-500 select-none">
                      {formatLogTime(entry.timestamp)}
                    </span>
                    <StreamChannelTag stream={entry.stream} />
                    <span
                      className={`min-w-0 break-words whitespace-pre-wrap ${
                        entry.stream === 'stderr'
                          ? 'text-rose-300'
                          : entry.stream === 'system'
                            ? 'text-sky-200'
                            : 'text-slate-100'
                      }`}
                    >
                      {entry.message}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>

          {hasUnseenBelow && (
            <button
              type="button"
              onClick={jumpToBottom}
              className="absolute bottom-7 right-7 inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-sky-600 hover:bg-sky-500 rounded-lg shadow-md transition-colors"
            >
              <ArrowDown className="w-3.5 h-3.5" />
              <span>Novas linhas abaixo</span>
            </button>
          )}
        </div>

        <footer className="px-5 py-2.5 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
          <span className="font-mono tabular-nums">
            {filteredEntries.length} / {entries.length} linhas (buffer máx. {MAX_CLIENT_BUFFER})
          </span>
          <span className="font-mono">Esc para fechar</span>
        </footer>
      </section>
    </div>
  );
}
