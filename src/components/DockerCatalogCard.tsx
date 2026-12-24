import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  Globe,
  Layers,
  Loader2,
  Plus,
  Search,
  ShieldCheck,
  Star,
  Tag,
  Terminal,
  X,
} from 'lucide-react';
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { lxcClient } from '../services/lxcClient.ts';
import type {
  DockerCatalogCategory,
  DockerCatalogItem,
  DockerCatalogTagInfo,
  DockerImageInfo,
  DockerImagePullJob,
} from '../types/lxc.ts';

interface DockerCatalogCardProps {
  localImages: DockerImageInfo[];
  canManage: boolean;
  onImagePulled: (image: DockerImageInfo) => void;
  onCreateWithImage?: (imageRef: string) => void;
  onError?: (message: string) => void;
}

const CATEGORY_TABS: Array<{ id: DockerCatalogCategory; label: string }> = [
  { id: 'all', label: 'Populares' },
  { id: 'media', label: 'Mídia' },
  { id: 'web', label: 'Web e Proxy' },
  { id: 'database', label: 'Bancos' },
  { id: 'automation', label: 'Automação' },
  { id: 'network', label: 'Rede e Infra' },
  { id: 'cloud', label: 'Nuvem' },
  { id: 'devtools', label: 'Dev e Monitor' },
];

function formatCompactNumber(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value) || value <= 0) return '0';
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(1)}B+`;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(0)}M+`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(value);
}

function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes <= 0) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val >= 100 || idx === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}

function formatShortDate(iso: string | null | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleDateString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    year: '2-digit',
  });
}

function formatElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  if (min > 0) return `${min}m ${String(sec).padStart(2, '0')}s`;
  return `${sec}s`;
}

function normalizeLocalRepo(repo: string): string {
  return repo
    .trim()
    .toLowerCase()
    .replace(/^(?:registry-1\.docker\.io|docker\.io)\//, '')
    .replace(/^library\//, '');
}

export function DockerCatalogCard({
  localImages,
  canManage,
  onImagePulled,
  onCreateWithImage,
  onError,
}: DockerCatalogCardProps) {
  const [searchInput, setSearchInput] = useState('');
  const [activeQuery, setActiveQuery] = useState('');
  const [selectedCategory, setSelectedCategory] = useState<DockerCatalogCategory>('all');

  const [items, setItems] = useState<DockerCatalogItem[]>([]);
  const [source, setSource] = useState<'docker-hub' | 'curated-fallback'>('curated-fallback');
  const [catalogNotice, setCatalogNotice] = useState<string | null>(null);
  const [isLoadingList, setIsLoadingList] = useState(true);

  // Expanded tag picker state
  const [expandedRepo, setExpandedRepo] = useState<string | null>(null);
  const [tagFilterInput, setTagFilterInput] = useState('');
  const [tagsList, setTagsList] = useState<DockerCatalogTagInfo[]>([]);
  const [tagsSource, setTagsSource] = useState<'docker-hub' | 'curated-fallback'>('docker-hub');
  const [tagsNotice, setTagsNotice] = useState<string | null>(null);
  const [isLoadingTags, setIsLoadingTags] = useState(false);
  const [selectedTag, setSelectedTag] = useState('latest');

  // Pulling state
  const [pullingRef, setPullingRef] = useState<string | null>(null);
  const [activePullJob, setActivePullJob] = useState<DockerImagePullJob | null>(null);
  const [isCancellingPull, setIsCancellingPull] = useState(false);
  const [justPulledRef, setJustPulledRef] = useState<string | null>(null);

  // Manual registry pull toggle (for private registries / ghcr.io / custom refs)
  const [isManualOpen, setIsManualOpen] = useState(false);
  const [manualImageInput, setManualImageInput] = useState('');

  const searchReqIdRef = useRef(0);
  const tagsReqIdRef = useRef(0);
  const onImagePulledRef = useRef(onImagePulled);
  const onErrorRef = useRef(onError);
  onImagePulledRef.current = onImagePulled;
  onErrorRef.current = onError;

  // Map of locally cached tags per normalized repository name
  const localTagsByRepo = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const img of localImages) {
      if (!img.repository || img.repository === '<none>') continue;
      const key = normalizeLocalRepo(img.repository);
      const list = map.get(key) ?? [];
      if (img.tag && img.tag !== '<none>' && !list.includes(img.tag)) {
        list.push(img.tag);
      }
      map.set(key, list);
    }
    return map;
  }, [localImages]);

  const loadFeatured = useCallback(async (category: DockerCatalogCategory) => {
    const reqId = ++searchReqIdRef.current;
    setIsLoadingList(true);
    setCatalogNotice(null);
    try {
      const data = await lxcClient.getDockerCatalogFeatured(category);
      if (reqId !== searchReqIdRef.current) return;
      setItems(data.items);
      setSource(data.source);
      setCatalogNotice(data.notice);
    } catch (err) {
      if (reqId !== searchReqIdRef.current) return;
      setCatalogNotice(
        err instanceof Error ? err.message : 'Não foi possível carregar o catálogo Docker.'
      );
    } finally {
      if (reqId === searchReqIdRef.current) {
        setIsLoadingList(false);
      }
    }
  }, []);

  const runSearch = useCallback(async (query: string) => {
    const cleaned = query.trim();
    const reqId = ++searchReqIdRef.current;
    setActiveQuery(cleaned);
    if (!cleaned) {
      await loadFeatured(selectedCategory);
      return;
    }
    setIsLoadingList(true);
    setCatalogNotice(null);
    try {
      const data = await lxcClient.searchDockerCatalog(cleaned);
      if (reqId !== searchReqIdRef.current) return;
      setItems(data.items);
      setSource(data.source);
      setCatalogNotice(data.notice);
    } catch (err) {
      if (reqId !== searchReqIdRef.current) return;
      setCatalogNotice(
        err instanceof Error ? err.message : 'Erro ao pesquisar imagens no Docker Hub.'
      );
    } finally {
      if (reqId === searchReqIdRef.current) {
        setIsLoadingList(false);
      }
    }
  }, [loadFeatured, selectedCategory]);

  // Initial load & category switch when not searching
  useEffect(() => {
    if (searchInput.trim()) return;
    setActiveQuery('');
    void loadFeatured(selectedCategory);
  }, [selectedCategory, searchInput, loadFeatured]);

  // Debounced live search when typing
  useEffect(() => {
    const trimmed = searchInput.trim();
    if (!trimmed) return;
    const timer = window.setTimeout(() => {
      void runSearch(trimmed);
    }, 350);
    return () => window.clearTimeout(timer);
  }, [searchInput, runSearch]);

  const loadTagsForRepo = useCallback(
    async (repo: string, filter: string, defaultTag?: string) => {
      const reqId = ++tagsReqIdRef.current;
      setIsLoadingTags(true);
      setTagsNotice(null);
      try {
        const data = await lxcClient.getDockerCatalogTags(repo, filter);
        if (reqId !== tagsReqIdRef.current) return;
        setTagsList(data.tags);
        setTagsSource(data.source);
        setTagsNotice(data.notice);
        if (data.tags.length > 0) {
          setSelectedTag((prev) => {
            if (filter.trim()) return data.tags[0].name;
            if (defaultTag && data.tags.some((t) => t.name === defaultTag)) return defaultTag;
            if (data.tags.some((t) => t.name === prev)) return prev;
            return data.tags[0].name;
          });
        }
      } catch (err) {
        if (reqId !== tagsReqIdRef.current) return;
        setTagsNotice(err instanceof Error ? err.message : 'Erro ao carregar tags da imagem.');
      } finally {
        if (reqId === tagsReqIdRef.current) {
          setIsLoadingTags(false);
        }
      }
    },
    []
  );

  // Debounced tag filtering when expanded
  useEffect(() => {
    if (!expandedRepo) return;
    const timer = window.setTimeout(() => {
      void loadTagsForRepo(expandedRepo, tagFilterInput);
    }, 280);
    return () => window.clearTimeout(timer);
  }, [expandedRepo, tagFilterInput, loadTagsForRepo]);

  const handleToggleExpand = (item: DockerCatalogItem) => {
    if (expandedRepo === item.repository) {
      setExpandedRepo(null);
      setTagFilterInput('');
      return;
    }
    setExpandedRepo(item.repository);
    setTagFilterInput('');
    setSelectedTag(item.recommendedTag || 'latest');
    setTagsList(
      item.suggestedTags.map((name) => ({
        name,
        sizeBytes: null,
        lastUpdated: null,
        architectures: [],
      }))
    );
    void loadTagsForRepo(item.repository, '', item.recommendedTag);
  };

  // Resume any in-progress Docker pull job on mount
  useEffect(() => {
    let cancelled = false;
    void lxcClient
      .listDockerPullJobs()
      .then((jobs) => {
        if (cancelled) return;
        const running = jobs.find((j) => j.status === 'running');
        if (running) {
          setActivePullJob(running);
          setPullingRef(running.imageRef);
        }
      })
      .catch(() => {
        // Ignore if user only has partial view
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Poll active background pull job until it finishes
  useEffect(() => {
    if (!activePullJob || activePullJob.status !== 'running') return;
    let stopped = false;
    const jobId = activePullJob.id;

    const poll = async () => {
      try {
        const latest = await lxcClient.getDockerPullJob(jobId);
        if (stopped) return;
        setActivePullJob(latest);

        if (latest.status === 'completed') {
          setPullingRef(null);
          setIsCancellingPull(false);
          if (latest.image) {
            const finalRef =
              latest.image.repository !== '<none>' && latest.image.tag !== '<none>'
                ? `${latest.image.repository}:${latest.image.tag}`
                : latest.imageRef;
            setJustPulledRef(finalRef);
            onImagePulledRef.current(latest.image);
          }
          setActivePullJob(null);
        } else if (latest.status === 'failed' || latest.status === 'cancelled') {
          setPullingRef(null);
          setIsCancellingPull(false);
          if (latest.error) {
            onErrorRef.current?.(latest.error);
          }
          setActivePullJob(null);
        }
      } catch {
        // Transient network hiccup — keep polling on next tick
      }
    };

    const timer = window.setInterval(() => {
      void poll();
    }, 1200);

    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [activePullJob?.id, activePullJob?.status]);

  const executePull = async (imageRef: string) => {
    const trimmed = imageRef.trim();
    if (!trimmed || !canManage || pullingRef) return;
    setPullingRef(trimmed);
    setJustPulledRef(null);
    setIsCancellingPull(false);
    try {
      const job = await lxcClient.startDockerPullJob(trimmed);
      if (job.status === 'completed') {
        setPullingRef(null);
        if (job.image) {
          const finalRef =
            job.image.repository !== '<none>' && job.image.tag !== '<none>'
              ? `${job.image.repository}:${job.image.tag}`
              : trimmed;
          setJustPulledRef(finalRef);
          onImagePulled(job.image);
        }
        return;
      }
      if (job.status === 'failed') {
        setPullingRef(null);
        onError?.(job.error || `Erro ao baixar imagem "${trimmed}".`);
        return;
      }
      setActivePullJob(job);
    } catch (err) {
      setPullingRef(null);
      onError?.(err instanceof Error ? err.message : `Erro ao baixar imagem "${trimmed}".`);
    }
  };

  const handleCancelActivePull = async () => {
    if (!activePullJob || activePullJob.status !== 'running' || isCancellingPull) return;
    setIsCancellingPull(true);
    try {
      await lxcClient.cancelDockerPullJob(activePullJob.id);
    } catch {
      // Polling will reconcile final state
    }
  };

  const handleSearchSubmit = (e: FormEvent) => {
    e.preventDefault();
    void runSearch(searchInput);
  };

  const handleManualSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!manualImageInput.trim()) return;
    void executePull(manualImageInput.trim());
  };

  return (
    <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 space-y-4">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-0.5 min-w-0">
          <div className="flex items-center gap-2">
            <Layers className="w-4 h-4 text-sky-600 dark:text-sky-400 shrink-0" />
            <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
              Catálogo Docker Hub
            </h2>
          </div>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Pesquise aplicativos pelo nome, escolha uma versão (tag) válida e baixe com 1 clique sem precisar adivinhar o repositório.
          </p>
        </div>

        <button
          type="button"
          onClick={() => setIsManualOpen((prev) => !prev)}
          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg transition-colors whitespace-nowrap shrink-0"
        >
          <Terminal className="w-3.5 h-3.5" />
          <span>{isManualOpen ? 'Ocultar endereço manual' : 'Endereço manual / outro registry'}</span>
        </button>
      </div>

      {/* Live Docker Hub Search Bar */}
      <form onSubmit={handleSearchSubmit} className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
        <div className="relative flex-1">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="search"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            placeholder="Buscar no Docker Hub (ex.: jellyfin, nginx, postgres, wordpress, home-assistant, minecraft)..."
            aria-label="Pesquisar imagens no Docker Hub"
            className="w-full pl-9 pr-8 py-2 text-sm bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
          />
          {searchInput && (
            <button
              type="button"
              onClick={() => {
                setSearchInput('');
                setActiveQuery('');
              }}
              aria-label="Limpar busca"
              className="p-1 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 absolute right-2 top-1/2 -translate-y-1/2"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
        <button
          type="submit"
          disabled={isLoadingList}
          className="inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-lg transition-colors disabled:opacity-50 whitespace-nowrap shrink-0"
        >
          {isLoadingList ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
          ) : (
            <Globe className="w-3.5 h-3.5" />
          )}
          <span>Buscar no Docker Hub</span>
        </button>
      </form>

      {/* Active Streaming Pull Progress Banner */}
      {activePullJob && activePullJob.status === 'running' && (
        <div className="p-3.5 bg-sky-50/80 dark:bg-sky-950/40 border border-sky-200 dark:border-sky-800/80 rounded-lg space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <Loader2 className="w-4 h-4 text-sky-600 dark:text-sky-400 animate-spin shrink-0" />
              <span className="text-xs font-semibold text-slate-900 dark:text-slate-100 truncate">
                Baixando <span className="font-mono">{activePullJob.imageRef}</span>
              </span>
              {activePullJob.progressPct !== null && (
                <span className="font-mono tabular-nums text-xs font-medium text-sky-700 dark:text-sky-300 shrink-0">
                  {activePullJob.progressPct}%
                </span>
              )}
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <span className="font-mono tabular-nums text-[11px] text-slate-500 dark:text-slate-400">
                {formatElapsed(activePullJob.elapsedMs)}
              </span>
              {canManage && (
                <button
                  type="button"
                  disabled={isCancellingPull}
                  onClick={() => void handleCancelActivePull()}
                  className="px-2 py-0.5 text-[11px] font-medium text-rose-700 dark:text-rose-300 bg-white dark:bg-slate-900 hover:bg-rose-50 dark:hover:bg-rose-950/60 border border-rose-200 dark:border-rose-800 rounded transition-colors disabled:opacity-50"
                >
                  {isCancellingPull ? 'Cancelando...' : 'Cancelar'}
                </button>
              )}
            </div>
          </div>

          <div className="h-1.5 w-full bg-sky-100 dark:bg-slate-800 rounded-full overflow-hidden">
            <div
              className="h-full bg-sky-600 dark:bg-sky-500 transition-all duration-300"
              style={{
                width: `${Math.max(4, activePullJob.progressPct ?? 12)}%`,
              }}
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-600 dark:text-slate-300">
            <span>{activePullJob.currentStage}</span>
            {activePullJob.lastLine && (
              <span className="font-mono text-slate-500 dark:text-slate-400 truncate max-w-full sm:max-w-[60%]">
                {activePullJob.lastLine}
              </span>
            )}
          </div>
        </div>
      )}

      {/* Optional Manual Pull Bar (for ghcr.io, lscr.io, private registries) */}
      {isManualOpen && canManage && (
        <form
          onSubmit={handleManualSubmit}
          className="p-3 bg-slate-50 dark:bg-slate-950/60 border border-slate-200 dark:border-slate-800 rounded-lg space-y-2"
        >
          <div className="text-xs font-medium text-slate-700 dark:text-slate-300">
            Baixar por endereço completo (Docker Hub, GitHub Container Registry ou registry privado)
          </div>
          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
            <input
              type="text"
              value={manualImageInput}
              onChange={(e) => setManualImageInput(e.target.value)}
              placeholder="autor/imagem:tag (ex.: jellyfin/jellyfin:latest ou ghcr.io/linuxserver/plex:latest)"
              aria-label="Endereço manual da imagem Docker"
              className="flex-1 px-3 py-1.5 text-xs font-mono bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
            />
            <button
              type="submit"
              disabled={Boolean(pullingRef) || !manualImageInput.trim()}
              className="inline-flex items-center justify-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-lg transition-colors disabled:opacity-50 whitespace-nowrap shrink-0"
            >
              <Download className="w-3.5 h-3.5" />
              <span>{pullingRef === manualImageInput.trim() ? 'Baixando...' : 'Baixar (Pull)'}</span>
            </button>
          </div>
          <p className="text-[11px] text-slate-500 dark:text-slate-400">
            Imagens da comunidade no Docker Hub precisam do prefixo do autor (ex.:{' '}
            <span className="font-mono">jellyfin/jellyfin:latest</span> em vez de apenas{' '}
            <span className="font-mono">jellyfin</span>).
          </p>
        </form>
      )}

      {/* Category Filter Bar (shown when browsing curated catalog) */}
      {!activeQuery ? (
        <div
          role="tablist"
          aria-label="Categorias do catálogo Docker Hub"
          className="flex items-center gap-1 overflow-x-auto pb-0.5"
        >
          {CATEGORY_TABS.map((cat) => {
            const active = selectedCategory === cat.id;
            return (
              <button
                key={cat.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => {
                  setSelectedCategory(cat.id);
                  setExpandedRepo(null);
                }}
                className={`px-3 py-1.5 text-xs font-medium rounded-lg transition-colors whitespace-nowrap shrink-0 ${
                  active
                    ? 'bg-slate-900 text-white dark:bg-sky-600 dark:text-white'
                    : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                }`}
              >
                {cat.label}
              </button>
            );
          })}
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400">
          <span>
            Resultados para <span className="font-mono font-medium text-slate-900 dark:text-slate-100">"{activeQuery}"</span>
            {' · '}
            {source === 'docker-hub' ? 'Docker Hub ao vivo' : 'Catálogo interno'}
            {' · '}
            <span className="tabular-nums">{items.length} encontrado(s)</span>
          </span>
          <button
            type="button"
            onClick={() => {
              setSearchInput('');
              setActiveQuery('');
            }}
            className="text-sky-700 dark:text-sky-400 hover:underline font-medium"
          >
            Voltar aos populares
          </button>
        </div>
      )}

      {/* Notices */}
      {catalogNotice && (
        <div className="px-3 py-2 text-xs text-amber-800 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900 rounded-lg">
          {catalogNotice}
        </div>
      )}

      {justPulledRef && (
        <div className="px-3 py-2 text-xs text-emerald-800 dark:text-emerald-200 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900 rounded-lg flex flex-wrap items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5">
            <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
            <span>
              Imagem <span className="font-mono font-semibold">{justPulledRef}</span> pronta no servidor.
            </span>
          </span>
          {onCreateWithImage && (
            <button
              type="button"
              onClick={() => onCreateWithImage(justPulledRef)}
              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-white bg-emerald-700 hover:bg-emerald-600 rounded-md transition-colors whitespace-nowrap"
            >
              <Plus className="w-3 h-3" />
              <span>Criar contêiner agora</span>
            </button>
          )}
        </div>
      )}

      {/* Catalog List */}
      <div className="border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
        {isLoadingList ? (
          <div className="divide-y divide-slate-100 dark:divide-slate-800/80">
            {[0, 1, 2, 3].map((idx) => (
              <div key={idx} className="px-4 py-3.5 animate-pulse flex items-center justify-between gap-4">
                <div className="space-y-1.5 flex-1">
                  <div className="h-3.5 w-48 bg-slate-200 dark:bg-slate-800 rounded" />
                  <div className="h-3 w-80 max-w-full bg-slate-100 dark:bg-slate-800/60 rounded" />
                </div>
                <div className="h-7 w-28 bg-slate-100 dark:bg-slate-800/60 rounded" />
              </div>
            ))}
          </div>
        ) : items.length === 0 ? (
          <div className="px-4 py-10 text-center space-y-2">
            <p className="text-sm font-medium text-slate-700 dark:text-slate-200">
              Nenhuma imagem encontrada para "{activeQuery}".
            </p>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Tente outro termo (ex.: <span className="font-mono">jellyfin</span>,{' '}
              <span className="font-mono">postgres</span>, <span className="font-mono">nginx</span>) ou use a opção de endereço manual para registries privados.
            </p>
          </div>
        ) : (
          <div className="max-h-[420px] overflow-y-auto divide-y divide-slate-200 dark:divide-slate-800">
            {items.map((item) => {
              const localTags = localTagsByRepo.get(item.repository.toLowerCase()) ?? [];
              const isExpanded = expandedRepo === item.repository;
              const quickRef = `${item.repository}:${item.recommendedTag || 'latest'}`;
              const isPullingThisQuick = pullingRef === quickRef;
              const isPullingThisRepo = Boolean(
                pullingRef && pullingRef.startsWith(`${item.repository}:`)
              );

              return (
                <div key={item.repository} className="bg-white dark:bg-slate-900">
                  <div className="px-4 py-3 flex flex-col md:flex-row md:items-center justify-between gap-3 hover:bg-slate-50/80 dark:hover:bg-slate-800/35 transition-colors">
                    {/* Left: Title, exact repository, unboxed metadata, description */}
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                        <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                          {item.title}
                        </span>
                        <span className="font-mono text-xs text-sky-700 dark:text-sky-400 truncate">
                          {item.repository}
                        </span>
                      </div>

                      <p className="text-xs text-slate-600 dark:text-slate-400 line-clamp-2">
                        {item.description}
                      </p>

                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                        {item.isOfficial ? (
                          <span className="inline-flex items-center gap-1 font-medium text-emerald-700 dark:text-emerald-400">
                            <ShieldCheck className="w-3 h-3 shrink-0" />
                            <span>Imagem oficial</span>
                          </span>
                        ) : item.isVerified ? (
                          <span className="inline-flex items-center gap-1 font-medium text-sky-700 dark:text-sky-400">
                            <ShieldCheck className="w-3 h-3 shrink-0" />
                            <span>Publicador verificado</span>
                          </span>
                        ) : (
                          <span>Comunidade</span>
                        )}

                        {item.starCount > 0 && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="inline-flex items-center gap-1 font-mono tabular-nums">
                              <Star className="w-3 h-3 shrink-0 text-amber-500" />
                              <span>{formatCompactNumber(item.starCount)}</span>
                            </span>
                          </>
                        )}

                        {item.pullCount !== null && item.pullCount > 0 && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="font-mono tabular-nums">
                              {formatCompactNumber(item.pullCount)} downloads
                            </span>
                          </>
                        )}

                        {localTags.length > 0 && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="inline-flex items-center gap-1 font-medium text-emerald-700 dark:text-emerald-400">
                              <CheckCircle2 className="w-3 h-3 shrink-0" />
                              <span>
                                Em cache ({localTags.slice(0, 2).map((t) => `:${t}`).join(', ')}
                                {localTags.length > 2 ? ` +${localTags.length - 2}` : ''})
                              </span>
                            </span>
                          </>
                        )}
                      </div>
                    </div>

                    {/* Right: Actions */}
                    <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                      {localTags.length > 0 && onCreateWithImage && (
                        <button
                          type="button"
                          onClick={() => onCreateWithImage(`${item.repository}:${localTags[0]}`)}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-emerald-700 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900 rounded-lg transition-colors whitespace-nowrap shrink-0"
                        >
                          <Plus className="w-3.5 h-3.5" />
                          <span>Criar</span>
                        </button>
                      )}

                      <button
                        type="button"
                        onClick={() => handleToggleExpand(item)}
                        className={`inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium border rounded-lg transition-colors whitespace-nowrap shrink-0 ${
                          isExpanded
                            ? 'text-sky-700 dark:text-sky-300 bg-sky-50 dark:bg-sky-950/50 border-sky-300 dark:border-sky-800'
                            : 'text-slate-700 dark:text-slate-300 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border-slate-200 dark:border-slate-700'
                        }`}
                      >
                        <Tag className="w-3 h-3" />
                        <span>Versões</span>
                        {isExpanded ? (
                          <ChevronUp className="w-3 h-3" />
                        ) : (
                          <ChevronDown className="w-3 h-3" />
                        )}
                      </button>

                      {canManage && (
                        <button
                          type="button"
                          disabled={Boolean(pullingRef)}
                          onClick={() => void executePull(quickRef)}
                          title={`Baixar ${quickRef}`}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-lg transition-colors disabled:opacity-50 whitespace-nowrap shrink-0"
                        >
                          {isPullingThisQuick ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <Download className="w-3.5 h-3.5" />
                          )}
                          <span>
                            {isPullingThisQuick
                              ? 'Baixando...'
                              : `Baixar :${item.recommendedTag || 'latest'}`}
                          </span>
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Inline Version / Tag Picker */}
                  {isExpanded && (
                    <div className="px-4 py-3 bg-slate-50/90 dark:bg-slate-950/60 border-t border-slate-200 dark:border-slate-800 space-y-3">
                      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                        <div className="relative flex-1 max-w-sm">
                          <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                          <input
                            type="search"
                            value={tagFilterInput}
                            onChange={(e) => setTagFilterInput(e.target.value)}
                            placeholder={`Filtrar tags de ${item.repository} (ex.: latest, alpine, 10.10)...`}
                            aria-label={`Filtrar versões de ${item.repository}`}
                            className="w-full pl-8 pr-3 py-1.5 text-xs font-mono bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                          />
                        </div>

                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-[11px] text-slate-500 dark:text-slate-400">
                            Selecionada:{' '}
                            <span className="font-mono font-semibold text-slate-900 dark:text-slate-100">
                              {item.repository}:{selectedTag}
                            </span>
                          </span>
                          {canManage && (
                            <button
                              type="button"
                              disabled={Boolean(pullingRef) || !selectedTag.trim()}
                              onClick={() => void executePull(`${item.repository}:${selectedTag}`)}
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-lg transition-colors disabled:opacity-50 whitespace-nowrap shrink-0"
                            >
                              {isPullingThisRepo ? (
                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              ) : (
                                <Download className="w-3.5 h-3.5" />
                              )}
                              <span>
                                {isPullingThisRepo
                                  ? 'Baixando...'
                                  : `Baixar :${selectedTag}`}
                              </span>
                            </button>
                          )}
                        </div>
                      </div>

                      {tagsNotice && (
                        <div className="text-[11px] text-amber-700 dark:text-amber-400">
                          {tagsNotice}
                        </div>
                      )}

                      {isLoadingTags ? (
                        <div className="flex items-center gap-2 py-2 text-xs text-slate-500 dark:text-slate-400">
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          <span>Consultando versões disponíveis no Docker Hub...</span>
                        </div>
                      ) : tagsList.length === 0 ? (
                        <div className="py-2 text-xs text-slate-500 dark:text-slate-400">
                          Nenhuma tag encontrada para o filtro "{tagFilterInput}".
                        </div>
                      ) : (
                        <div className="border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden bg-white dark:bg-slate-900">
                          <div className="max-h-48 overflow-y-auto">
                            <table className="w-full text-left border-collapse text-xs">
                              <thead className="sticky top-0 bg-slate-50 dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 text-[11px] font-medium text-slate-500 dark:text-slate-400">
                                <tr>
                                  <th scope="col" className="py-1.5 pl-3 pr-2">
                                    Versão (Tag)
                                  </th>
                                  <th scope="col" className="py-1.5 px-2">
                                    Arquiteturas
                                  </th>
                                  <th scope="col" className="py-1.5 px-2 text-right">
                                    Tamanho
                                  </th>
                                  <th scope="col" className="hidden sm:table-cell py-1.5 px-2 text-right">
                                    Atualizada
                                  </th>
                                  <th scope="col" className="py-1.5 pl-2 pr-3 text-right">
                                    Ação
                                  </th>
                                </tr>
                              </thead>
                              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
                                {tagsList.map((tagInfo) => {
                                  const isSelected = selectedTag === tagInfo.name;
                                  const isTagLocal = localTags.includes(tagInfo.name);
                                  const fullRef = `${item.repository}:${tagInfo.name}`;
                                  const isPullingRow = pullingRef === fullRef;

                                  return (
                                    <tr
                                      key={tagInfo.name}
                                      onClick={() => setSelectedTag(tagInfo.name)}
                                      className={`cursor-pointer transition-colors ${
                                        isSelected
                                          ? 'bg-sky-50/70 dark:bg-sky-950/35'
                                          : 'hover:bg-slate-50 dark:hover:bg-slate-800/40'
                                      }`}
                                    >
                                      <td className="py-1.5 pl-3 pr-2 font-mono font-medium text-slate-900 dark:text-slate-100 whitespace-nowrap">
                                        <span>{tagInfo.name}</span>
                                        {isTagLocal && (
                                          <span className="ml-2 font-sans text-[11px] font-normal text-emerald-700 dark:text-emerald-400">
                                            em cache
                                          </span>
                                        )}
                                      </td>
                                      <td className="py-1.5 px-2 font-mono text-[11px] text-slate-500 dark:text-slate-400 whitespace-nowrap">
                                        {tagInfo.architectures.length > 0
                                          ? tagInfo.architectures.join(', ')
                                          : 'multi-arch'}
                                      </td>
                                      <td className="py-1.5 px-2 font-mono tabular-nums text-right text-slate-600 dark:text-slate-300 whitespace-nowrap">
                                        {formatBytes(tagInfo.sizeBytes)}
                                      </td>
                                      <td className="hidden sm:table-cell py-1.5 px-2 font-mono tabular-nums text-right text-slate-400 dark:text-slate-500 whitespace-nowrap">
                                        {formatShortDate(tagInfo.lastUpdated)}
                                      </td>
                                      <td className="py-1.5 pl-2 pr-3 text-right whitespace-nowrap">
                                        {canManage && (
                                          <button
                                            type="button"
                                            disabled={Boolean(pullingRef)}
                                            onClick={(e) => {
                                              e.stopPropagation();
                                              setSelectedTag(tagInfo.name);
                                              void executePull(fullRef);
                                            }}
                                            className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded transition-colors disabled:opacity-45"
                                          >
                                            <Download className="w-3 h-3" />
                                            <span>{isPullingRow ? 'Baixando...' : 'Baixar'}</span>
                                          </button>
                                        )}
                                      </td>
                                    </tr>
                                  );
                                })}
                              </tbody>
                            </table>
                          </div>
                        </div>
                      )}

                      <div className="text-[11px] text-slate-400 dark:text-slate-500">
                        Fonte das versões:{' '}
                        {tagsSource === 'docker-hub' ? 'hub.docker.com (ao vivo)' : 'sugestões do catálogo'}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
