import {
  Box,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Download,
  Globe,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  Tag,
  Terminal,
  X,
} from 'lucide-react';
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { lxcClient } from '../services/lxcClient.ts';
import type {
  LxcCachedImage,
  LxcCatalogEntry,
  LxcCatalogResponse,
  LxcDistroOption,
} from '../types/lxc.ts';

interface LxcDownloadCatalogCardProps {
  cachedImages: LxcCachedImage[];
  fallbackDistros?: LxcDistroOption[];
  canManage: boolean;
  onImagePulled: (image: LxcCachedImage) => void;
  onCreateWithImage?: (imageRef: string) => void;
  onCatalogSynced?: () => void;
  onError?: (message: string) => void;
}

type LxcCatalogCategory = 'popular' | 'server' | 'lightweight' | 'desktop' | 'all';

interface DistroMetadata {
  title: string;
  description: string;
  category: Exclude<LxcCatalogCategory, 'popular' | 'all'>;
  popularityRank: number;
  recommendedReleases: string[];
  releaseAliases?: Record<string, string>;
}

interface GroupedDistroItem {
  distro: string;
  title: string;
  description: string;
  category: Exclude<LxcCatalogCategory, 'popular' | 'all'>;
  popularityRank: number;
  entries: LxcCatalogEntry[];
  matchedEntries: LxcCatalogEntry[];
  quickEntry: LxcCatalogEntry;
  uniqueReleaseCount: number;
}

const CATEGORY_TABS: Array<{ id: LxcCatalogCategory; label: string }> = [
  { id: 'popular', label: 'Populares' },
  { id: 'server', label: 'Servidores e LTS' },
  { id: 'lightweight', label: 'Leves e Minimal' },
  { id: 'desktop', label: 'Ferramentas' },
  { id: 'all', label: 'Todas' },
];

const AUTO_REFRESH_OPTIONS: Array<{ value: string; label: string; enabled: boolean; hours: number }> = [
  { value: '6', label: 'Auto: 6h', enabled: true, hours: 6 },
  { value: '12', label: 'Auto: 12h', enabled: true, hours: 12 },
  { value: '24', label: 'Auto: 24h', enabled: true, hours: 24 },
  { value: '72', label: 'Auto: 3d', enabled: true, hours: 72 },
  { value: '168', label: 'Auto: 7d', enabled: true, hours: 168 },
  { value: 'off', label: 'Auto: manual', enabled: false, hours: 24 },
];

const DISTRO_META: Record<string, DistroMetadata> = {
  debian: {
    title: 'Debian',
    description:
      'Sistema operacional estável e versátil, referência para servidores Linux e ambientes de produção.',
    category: 'server',
    popularityRank: 1,
    recommendedReleases: ['trixie', 'bookworm', 'bullseye'],
    releaseAliases: {
      forky: 'Debian 14 (Forky)',
      trixie: 'Debian 13 (Trixie)',
      bookworm: 'Debian 12 (Bookworm)',
      bullseye: 'Debian 11 (Bullseye)',
      buster: 'Debian 10 (Buster)',
      sid: 'Debian Sid (Unstable)',
    },
  },
  ubuntu: {
    title: 'Ubuntu',
    description:
      'Distribuição LTS popular com amplo suporte a pacotes, cloud-init e serviços modernos.',
    category: 'server',
    popularityRank: 2,
    recommendedReleases: ['noble', 'jammy', 'plucky', 'oracular', 'focal'],
    releaseAliases: {
      plucky: 'Ubuntu 25.04 (Plucky)',
      oracular: 'Ubuntu 24.10 (Oracular)',
      noble: 'Ubuntu 24.04 LTS (Noble)',
      jammy: 'Ubuntu 22.04 LTS (Jammy)',
      focal: 'Ubuntu 20.04 LTS (Focal)',
      bionic: 'Ubuntu 18.04 LTS (Bionic)',
    },
  },
  alpine: {
    title: 'Alpine Linux',
    description:
      'Distribuição ultraleve baseada em musl e BusyBox, ideal para microserviços e contêineres enxutos.',
    category: 'lightweight',
    popularityRank: 3,
    recommendedReleases: ['3.21', '3.20', '3.19', 'edge'],
  },
  rockylinux: {
    title: 'Rocky Linux',
    description:
      'Sistema corporativo compatível com RHEL, projetado para estabilidade de longo prazo em servidores.',
    category: 'server',
    popularityRank: 4,
    recommendedReleases: ['9', '10', '8'],
  },
  almalinux: {
    title: 'AlmaLinux',
    description:
      'Alternativa corporativa open-source compatível com RHEL mantida pela comunidade.',
    category: 'server',
    popularityRank: 5,
    recommendedReleases: ['9', '10', '8'],
  },
  fedora: {
    title: 'Fedora',
    description:
      'Distribuição moderna com pacotes recentes e recursos atualizados do ecossistema Linux.',
    category: 'desktop',
    popularityRank: 6,
    recommendedReleases: ['42', '41', '40'],
  },
  archlinux: {
    title: 'Arch Linux',
    description:
      'Distribuição rolling-release minimalista e personalizável com gerenciador de pacotes pacman.',
    category: 'lightweight',
    popularityRank: 7,
    recommendedReleases: ['current'],
  },
  centos: {
    title: 'CentOS Stream',
    description:
      'Plataforma de entrega contínua alinhada ao desenvolvimento do Red Hat Enterprise Linux.',
    category: 'server',
    popularityRank: 8,
    recommendedReleases: ['9-Stream', '10-Stream'],
  },
  opensuse: {
    title: 'openSUSE',
    description:
      'Distribuição sólida com zypper, disponível nas edições estáveis Leap e rolling Tumbleweed.',
    category: 'server',
    popularityRank: 9,
    recommendedReleases: ['15.6', 'tumbleweed'],
  },
  kali: {
    title: 'Kali Linux',
    description:
      'Ambiente especializado para auditoria de segurança, testes de intrusão e diagnóstico de rede.',
    category: 'desktop',
    popularityRank: 10,
    recommendedReleases: ['current'],
  },
  oracle: {
    title: 'Oracle Linux',
    description:
      'Sistema corporativo compatível com RHEL otimizado para servidores e cargas de banco de dados.',
    category: 'server',
    popularityRank: 11,
    recommendedReleases: ['9', '8'],
  },
  devuan: {
    title: 'Devuan',
    description:
      'Derivado do Debian focado em liberdade de sistema de init (SysVinit/OpenRC) sem systemd.',
    category: 'server',
    popularityRank: 12,
    recommendedReleases: ['daedalus', 'excalibur', 'chimaera'],
    releaseAliases: {
      excalibur: 'Devuan 6 (Excalibur)',
      daedalus: 'Devuan 5 (Daedalus)',
      chimaera: 'Devuan 4 (Chimaera)',
    },
  },
  amazonlinux: {
    title: 'Amazon Linux',
    description:
      'Ambiente Linux leve otimizado para servidores e serviços em nuvem.',
    category: 'server',
    popularityRank: 13,
    recommendedReleases: ['2023', '2'],
  },
  voidlinux: {
    title: 'Void Linux',
    description:
      'Distribuição independente, rápida e enxuta baseada no gerenciador XBPS e init runit.',
    category: 'lightweight',
    popularityRank: 14,
    recommendedReleases: ['current'],
  },
  gentoo: {
    title: 'Gentoo Linux',
    description:
      'Distribuição avançada altamente configurável com suporte a OpenRC e systemd.',
    category: 'lightweight',
    popularityRank: 15,
    recommendedReleases: ['current'],
  },
  nixos: {
    title: 'NixOS',
    description:
      'Sistema declarativo e reproduzível baseado no gerenciador funcional Nix.',
    category: 'lightweight',
    popularityRank: 16,
    recommendedReleases: ['unstable'],
  },
  mint: {
    title: 'Linux Mint',
    description:
      'Distribuição prática baseada em Ubuntu/Debian voltada para uso geral e ferramentas.',
    category: 'desktop',
    popularityRank: 17,
    recommendedReleases: ['wilma', 'xia'],
  },
};

function formatDistroTitle(slug: string): string {
  const meta = DISTRO_META[slug.toLowerCase()];
  if (meta) return meta.title;
  return slug
    .split(/[-_]/g)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function getReleaseAlias(distro: string, release: string): string | null {
  const meta = DISTRO_META[distro.toLowerCase()];
  return meta?.releaseAliases?.[release.toLowerCase()] ?? null;
}

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return 'nunca';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  if (min > 0) return `${min}m ${String(sec).padStart(2, '0')}s`;
  return `${sec}s`;
}

function formatSourceLabel(source: LxcCatalogResponse['source']): string {
  switch (source) {
    case 'lxc-download-cli':
      return 'lxc-download --list';
    case 'linuxcontainers-https':
      return 'images.linuxcontainers.org';
    case 'builtin-fallback':
      return 'catálogo interno';
  }
}

function sortEntriesForDistro(distro: string, entries: LxcCatalogEntry[]): LxcCatalogEntry[] {
  const meta = DISTRO_META[distro.toLowerCase()];
  const preferred = meta?.recommendedReleases ?? [];

  return [...entries].sort((a, b) => {
    const aIdx = preferred.indexOf(a.release);
    const bIdx = preferred.indexOf(b.release);
    if (aIdx !== -1 || bIdx !== -1) {
      if (aIdx === -1) return 1;
      if (bIdx === -1) return -1;
      if (aIdx !== bIdx) return aIdx - bIdx;
    }

    const relCmp = b.release.localeCompare(a.release, undefined, { numeric: true });
    if (relCmp !== 0) return relCmp;

    if (a.variant === 'default' && b.variant !== 'default') return -1;
    if (b.variant === 'default' && a.variant !== 'default') return 1;
    return a.variant.localeCompare(b.variant);
  });
}

function buildEntrySearchHaystack(entry: LxcCatalogEntry, meta: DistroMetadata | undefined): string {
  const alias = getReleaseAlias(entry.distro, entry.release) ?? '';
  return [
    entry.distro,
    meta?.title ?? '',
    meta?.description ?? '',
    entry.release,
    `${entry.distro}:${entry.release}`,
    `${entry.distro} ${entry.release}`,
    alias,
    entry.variant,
    entry.arch,
  ]
    .join(' ')
    .toLowerCase();
}

export function LxcDownloadCatalogCard({
  cachedImages,
  fallbackDistros = [],
  canManage,
  onImagePulled,
  onCreateWithImage,
  onCatalogSynced,
  onError,
}: LxcDownloadCatalogCardProps) {
  const [catalog, setCatalog] = useState<LxcCatalogResponse | null>(null);
  const [isLoadingCatalog, setIsLoadingCatalog] = useState(true);
  const [isRefreshingCatalog, setIsRefreshingCatalog] = useState(false);
  const [isSavingSettings, setIsSavingSettings] = useState(false);
  const [localNotice, setLocalNotice] = useState<string | null>(null);

  // Search & category filter (mirrors DockerCatalogCard)
  const [searchInput, setSearchInput] = useState('');
  const [activeQuery, setActiveQuery] = useState('');
  const [selectedCategory, setSelectedCategory] = useState<LxcCatalogCategory>('popular');
  const [selectedArch, setSelectedArch] = useState('amd64');

  // Expanded versions drawer per distro
  const [expandedDistro, setExpandedDistro] = useState<string | null>(null);
  const [versionFilterInput, setVersionFilterInput] = useState('');
  const [selectedEntryId, setSelectedEntryId] = useState<string | null>(null);

  // Pulling state
  const [pullingEntryId, setPullingEntryId] = useState<string | null>(null);
  const [pullingLabel, setPullingLabel] = useState<string | null>(null);
  const [pullStartedAt, setPullStartedAt] = useState<number | null>(null);
  const [pullElapsedMs, setPullElapsedMs] = useState(0);
  const [justPulledRef, setJustPulledRef] = useState<string | null>(null);

  // Optional manual template download bar (mirrors Docker's manual registry bar)
  const [isManualOpen, setIsManualOpen] = useState(false);
  const [manualDistro, setManualDistro] = useState('debian');
  const [manualRelease, setManualRelease] = useState('trixie');
  const [manualVariant, setManualVariant] = useState('default');
  const [manualArch, setManualArch] = useState('amd64');

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadCatalog = useCallback(async () => {
    setIsLoadingCatalog(true);
    try {
      const data = await lxcClient.getLxcCatalog();
      if (!mountedRef.current) return;
      setCatalog(data);
      setSelectedArch((prev) => (data.availableArches.includes(prev) ? prev : data.hostArch));
      setManualArch(data.hostArch);
    } catch {
      // Fallback gracefully to props if catalog API fails
    } finally {
      if (mountedRef.current) {
        setIsLoadingCatalog(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadCatalog();
  }, [loadCatalog]);

  // Live debounce search (mirrors DockerCatalogCard)
  useEffect(() => {
    const trimmed = searchInput.trim();
    if (!trimmed) {
      setActiveQuery('');
      return;
    }
    const timer = window.setTimeout(() => {
      setActiveQuery(trimmed);
    }, 180);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  // Elapsed timer during active download
  useEffect(() => {
    if (!pullStartedAt) {
      setPullElapsedMs(0);
      return;
    }
    const timer = window.setInterval(() => {
      setPullElapsedMs(Date.now() - pullStartedAt);
    }, 500);
    return () => window.clearInterval(timer);
  }, [pullStartedAt]);

  const effectiveEntries = useMemo<LxcCatalogEntry[]>(() => {
    if (catalog && catalog.entries.length > 0) {
      return catalog.entries;
    }
    return fallbackDistros.map((d) => ({
      id: `${d.distro}/${d.release}/${d.arch}/${d.variant || 'default'}`,
      distro: d.distro,
      release: d.release,
      arch: d.arch,
      variant: d.variant || 'default',
      buildDate: null,
      label: d.label,
    }));
  }, [catalog, fallbackDistros]);

  const availableArches = useMemo(() => {
    if (catalog && catalog.availableArches.length > 0) return catalog.availableArches;
    return ['amd64', 'arm64', 'i386', 'armhf'];
  }, [catalog]);

  const entriesForArch = useMemo(
    () => effectiveEntries.filter((e) => e.arch === selectedArch),
    [effectiveEntries, selectedArch]
  );

  // Cached lookup maps
  const cachedIdSet = useMemo(() => {
    const set = new Set<string>();
    for (const img of cachedImages) {
      set.add(`${img.distro}/${img.release}/${img.arch}/${img.variant || 'default'}`.toLowerCase());
    }
    return set;
  }, [cachedImages]);

  const cachedReleasesByDistro = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const img of cachedImages) {
      if (img.arch !== selectedArch) continue;
      const key = img.distro.toLowerCase();
      const list = map.get(key) ?? [];
      if (!list.includes(img.release)) {
        list.push(img.release);
      }
      map.set(key, list);
    }
    return map;
  }, [cachedImages, selectedArch]);

  // Group entries by distro, applying smart search and category filtering
  const groupedItems = useMemo<GroupedDistroItem[]>(() => {
    const byDistro = new Map<string, LxcCatalogEntry[]>();
    for (const entry of entriesForArch) {
      const key = entry.distro.toLowerCase();
      const list = byDistro.get(key) ?? [];
      list.push(entry);
      byDistro.set(key, list);
    }

    const tokens = activeQuery
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);

    const groups: GroupedDistroItem[] = [];

    for (const [distro, rawEntries] of byDistro.entries()) {
      const sortedEntries = sortEntriesForDistro(distro, rawEntries);
      const meta = DISTRO_META[distro];
      const category = meta?.category ?? 'server';
      const popularityRank = meta?.popularityRank ?? 999;

      let matchedEntries = sortedEntries;
      if (tokens.length > 0) {
        const directMatches = sortedEntries.filter((entry) => {
          const haystack = buildEntrySearchHaystack(entry, meta);
          return tokens.every((tok) => haystack.includes(tok));
        });
        if (directMatches.length === 0) continue;
        matchedEntries = directMatches;
      } else {
        if (selectedCategory === 'popular' && popularityRank > 18) continue;
        if (
          selectedCategory !== 'popular' &&
          selectedCategory !== 'all' &&
          category !== selectedCategory
        ) {
          continue;
        }
      }

      const uniqueReleases = new Set(sortedEntries.map((e) => e.release));
      const quickEntry =
        matchedEntries.find((e) => e.variant === 'default') ?? matchedEntries[0] ?? sortedEntries[0];

      groups.push({
        distro,
        title: formatDistroTitle(distro),
        description:
          meta?.description ??
          'Template oficial de distribuição Linux do repositório Linux Containers.',
        category,
        popularityRank,
        entries: sortedEntries,
        matchedEntries,
        quickEntry,
        uniqueReleaseCount: uniqueReleases.size,
      });
    }

    groups.sort((a, b) => {
      if (selectedCategory === 'all' && tokens.length === 0) {
        return a.title.localeCompare(b.title);
      }
      if (a.popularityRank !== b.popularityRank) {
        return a.popularityRank - b.popularityRank;
      }
      return a.title.localeCompare(b.title);
    });

    return groups;
  }, [entriesForArch, activeQuery, selectedCategory]);

  const handleManualRefresh = async () => {
    if (!canManage || isRefreshingCatalog) return;
    setIsRefreshingCatalog(true);
    setLocalNotice(null);
    try {
      const refreshed = await lxcClient.refreshLxcCatalog();
      if (!mountedRef.current) return;
      setCatalog(refreshed);
      setLocalNotice(
        `Catálogo LXC sincronizado com ${refreshed.totalCount} templates (${formatSourceLabel(refreshed.source)}).`
      );
      onCatalogSynced?.();
    } catch (err) {
      onError?.(err instanceof Error ? err.message : 'Erro ao atualizar catálogo de imagens LXC.');
    } finally {
      if (mountedRef.current) {
        setIsRefreshingCatalog(false);
      }
    }
  };

  const handleChangeAutoRefresh = async (value: string) => {
    if (!canManage || isSavingSettings) return;
    const option = AUTO_REFRESH_OPTIONS.find((item) => item.value === value);
    if (!option) return;
    setIsSavingSettings(true);
    setLocalNotice(null);
    try {
      const updated = await lxcClient.updateLxcCatalogSettings({
        autoRefreshEnabled: option.enabled,
        autoRefreshIntervalHours: option.hours,
      });
      if (!mountedRef.current) return;
      setCatalog(updated);
      setLocalNotice(
        option.enabled
          ? `Sincronização automática do catálogo LXC configurada para cada ${option.hours}h.`
          : 'Sincronização automática desativada — o catálogo será atualizado apenas manualmente.'
      );
    } catch (err) {
      onError?.(
        err instanceof Error ? err.message : 'Erro ao salvar configuração de atualização automática.'
      );
    } finally {
      if (mountedRef.current) {
        setIsSavingSettings(false);
      }
    }
  };

  const executePull = async (
    distro: string,
    release: string,
    arch: string,
    variant: string,
    entryId?: string
  ) => {
    const d = distro.trim().toLowerCase();
    const r = release.trim();
    const a = arch.trim().toLowerCase() || selectedArch || 'amd64';
    const v = variant.trim().toLowerCase() || 'default';
    if (!d || !r || !canManage || pullingEntryId) return;

    const targetId = entryId ?? `${d}/${r}/${a}/${v}`;
    setPullingEntryId(targetId);
    setPullingLabel(`${d}:${r} (${a} · ${v})`);
    setPullStartedAt(Date.now());
    setJustPulledRef(null);
    setLocalNotice(null);

    try {
      const img = await lxcClient.pullLxcImage({
        distro: d,
        release: r,
        arch: a,
        variant: v,
      });
      if (!mountedRef.current) return;
      setJustPulledRef(`${img.distro}:${img.release}`);
      onImagePulled(img);
    } catch (err) {
      onError?.(err instanceof Error ? err.message : `Erro ao baixar template "${d}:${r}".`);
    } finally {
      if (mountedRef.current) {
        setPullingEntryId(null);
        setPullingLabel(null);
        setPullStartedAt(null);
      }
    }
  };

  const handleToggleExpand = (item: GroupedDistroItem) => {
    if (expandedDistro === item.distro) {
      setExpandedDistro(null);
      setVersionFilterInput('');
      setSelectedEntryId(null);
      return;
    }
    setExpandedDistro(item.distro);
    setVersionFilterInput('');
    setSelectedEntryId(item.quickEntry.id);
  };

  const handleSearchSubmit = (e: FormEvent) => {
    e.preventDefault();
    setActiveQuery(searchInput.trim());
  };

  const handleManualSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!manualDistro.trim() || !manualRelease.trim()) return;
    void executePull(manualDistro, manualRelease, manualArch, manualVariant);
  };

  const currentAutoValue = useMemo(() => {
    if (!catalog) return '24';
    if (!catalog.settings.autoRefreshEnabled) return 'off';
    const match = AUTO_REFRESH_OPTIONS.find(
      (opt) => opt.enabled && opt.hours === catalog.settings.autoRefreshIntervalHours
    );
    return match ? match.value : '24';
  }, [catalog]);

  return (
    <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 space-y-4">
      {/* Header (mirrors DockerCatalogCard) */}
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-0.5 min-w-0">
          <div className="flex items-center gap-2">
            <Box className="w-4 h-4 text-sky-600 dark:text-sky-400 shrink-0" />
            <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
              Catálogo Linux Containers (LXC)
            </h2>
          </div>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Pesquise distribuições Linux pelo nome ou versão, escolha o release válido e baixe com 1 clique para o cache local.
          </p>
        </div>

        <button
          type="button"
          onClick={() => setIsManualOpen((prev) => !prev)}
          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg transition-colors whitespace-nowrap shrink-0"
        >
          <Terminal className="w-3.5 h-3.5" />
          <span>{isManualOpen ? 'Ocultar template manual' : 'Template manual / outra distro'}</span>
        </button>
      </div>

      {/* Search Bar (mirrors DockerCatalogCard) */}
      <form
        onSubmit={handleSearchSubmit}
        className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2"
      >
        <div className="relative flex-1">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="search"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            placeholder="Buscar no catálogo LXC (ex.: debian 13, trixie, ubuntu 24.04, alpine, rocky, archlinux)..."
            aria-label="Pesquisar templates no catálogo LXC"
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
          disabled={isLoadingCatalog}
          className="inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-lg transition-colors disabled:opacity-50 whitespace-nowrap shrink-0"
        >
          {isLoadingCatalog ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
          ) : (
            <Globe className="w-3.5 h-3.5" />
          )}
          <span>Buscar no LXC</span>
        </button>
      </form>

      {/* Active Download Progress Banner (mirrors DockerCatalogCard) */}
      {pullingEntryId && pullingLabel && (
        <div className="p-3.5 bg-sky-50/80 dark:bg-sky-950/40 border border-sky-200 dark:border-sky-800/80 rounded-lg space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <Loader2 className="w-4 h-4 text-sky-600 dark:text-sky-400 animate-spin shrink-0" />
              <span className="text-xs font-semibold text-slate-900 dark:text-slate-100 truncate">
                Baixando <span className="font-mono">{pullingLabel}</span>
              </span>
            </div>
            <span className="font-mono tabular-nums text-[11px] text-slate-500 dark:text-slate-400 shrink-0">
              {formatElapsed(pullElapsedMs)}
            </span>
          </div>

          <div className="h-1.5 w-full bg-sky-100 dark:bg-slate-800 rounded-full overflow-hidden">
            <div className="h-full w-2/3 bg-sky-600 dark:bg-sky-500 animate-pulse rounded-full" />
          </div>

          <div className="text-[11px] text-slate-600 dark:text-slate-300">
            Baixando template oficial e validando assinatura para o cache local do servidor...
          </div>
        </div>
      )}

      {/* Optional Manual Template Pull Bar (mirrors Docker's Manual Registry Bar) */}
      {isManualOpen && canManage && (
        <form
          onSubmit={handleManualSubmit}
          className="p-3 bg-slate-50 dark:bg-slate-950/60 border border-slate-200 dark:border-slate-800 rounded-lg space-y-2"
        >
          <div className="text-xs font-medium text-slate-700 dark:text-slate-300">
            Baixar template LXC informando parâmetros manualmente
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-12 gap-2">
            <input
              type="text"
              value={manualDistro}
              onChange={(e) => setManualDistro(e.target.value)}
              placeholder="Distro (ex.: debian)"
              aria-label="Distribuição LXC manual"
              className="sm:col-span-3 px-3 py-1.5 text-xs font-mono bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
            />
            <input
              type="text"
              value={manualRelease}
              onChange={(e) => setManualRelease(e.target.value)}
              placeholder="Release (ex.: trixie)"
              aria-label="Release LXC manual"
              className="sm:col-span-3 px-3 py-1.5 text-xs font-mono bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
            />
            <input
              type="text"
              value={manualVariant}
              onChange={(e) => setManualVariant(e.target.value)}
              placeholder="Variante (default)"
              aria-label="Variante LXC manual"
              className="sm:col-span-2 px-3 py-1.5 text-xs font-mono bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
            />
            <select
              value={manualArch}
              onChange={(e) => setManualArch(e.target.value)}
              aria-label="Arquitetura LXC manual"
              className="sm:col-span-2 px-2.5 py-1.5 text-xs font-mono bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
            >
              {availableArches.map((arch) => (
                <option key={arch} value={arch}>
                  {arch}
                </option>
              ))}
            </select>
            <button
              type="submit"
              disabled={Boolean(pullingEntryId) || !manualDistro.trim() || !manualRelease.trim()}
              className="sm:col-span-2 inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-lg transition-colors disabled:opacity-50 whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5" />
              <span>{pullingEntryId ? 'Baixando...' : 'Baixar'}</span>
            </button>
          </div>
          <p className="text-[11px] text-slate-500 dark:text-slate-400">
            Use nomes oficiais do servidor Linux Containers (ex.:{' '}
            <span className="font-mono">debian</span> / <span className="font-mono">trixie</span> /{' '}
            <span className="font-mono">default</span>).
          </p>
        </form>
      )}

      {/* Category Filter Bar OR Search Results Summary + Compact Arch & Sync Controls */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        {!activeQuery ? (
          <div
            role="tablist"
            aria-label="Categorias do catálogo LXC"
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
                    setExpandedDistro(null);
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
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500 dark:text-slate-400">
            <span>
              Resultados para{' '}
              <span className="font-mono font-medium text-slate-900 dark:text-slate-100">
                "{activeQuery}"
              </span>
              {' · '}
              {catalog ? formatSourceLabel(catalog.source) : 'catálogo LXC'}
              {' · '}
              <span className="tabular-nums">{groupedItems.length} encontrada(s)</span>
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

        {/* Compact Arch & Catalog Sync controls */}
        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
          <select
            value={selectedArch}
            onChange={(e) => {
              setSelectedArch(e.target.value);
              setExpandedDistro(null);
            }}
            aria-label="Arquitetura dos templates LXC"
            title="Filtrar catálogo por arquitetura"
            className="px-2 py-1 text-xs font-mono bg-slate-50 dark:bg-slate-950 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
          >
            {availableArches.map((arch) => (
              <option key={arch} value={arch}>
                {arch}
                {catalog && arch === catalog.hostArch ? ' (host)' : ''}
              </option>
            ))}
          </select>

          {canManage && (
            <select
              value={currentAutoValue}
              onChange={(e) => void handleChangeAutoRefresh(e.target.value)}
              disabled={isSavingSettings || isLoadingCatalog}
              aria-label="Frequência de atualização automática do catálogo LXC"
              title="Frequência de sincronização automática do catálogo LXC"
              className="px-2 py-1 text-xs bg-slate-50 dark:bg-slate-950 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600 disabled:opacity-50"
            >
              {AUTO_REFRESH_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          )}

          {canManage && (
            <button
              type="button"
              onClick={() => void handleManualRefresh()}
              disabled={isRefreshingCatalog || isLoadingCatalog}
              title="Sincronizar novamente a lista oficial de templates LXC"
              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg transition-colors whitespace-nowrap disabled:opacity-50"
            >
              <RefreshCw className={`w-3 h-3 ${isRefreshingCatalog ? 'animate-spin' : ''}`} />
              <span>{isRefreshingCatalog ? 'Sincronizando...' : 'Sincronizar'}</span>
            </button>
          )}
        </div>
      </div>

      {/* Notices & Just-Pulled CTA Banner (exact mirror of DockerCatalogCard) */}
      {localNotice && (
        <div className="px-3 py-2 text-xs text-emerald-800 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900 rounded-lg">
          {localNotice}
        </div>
      )}

      {catalog?.lastError && (
        <div className="px-3 py-2 text-xs text-amber-800 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900 rounded-lg">
          Última sincronização automática encontrou aviso: {catalog.lastError} (exibindo cache salvo).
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

      {/* Catalog List (exact same layout, row density & inline version drawer as DockerCatalogCard) */}
      <div className="border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
        {isLoadingCatalog ? (
          <div className="divide-y divide-slate-100 dark:divide-slate-800/80">
            {[0, 1, 2, 3].map((idx) => (
              <div
                key={idx}
                className="px-4 py-3.5 animate-pulse flex items-center justify-between gap-4"
              >
                <div className="space-y-1.5 flex-1">
                  <div className="h-3.5 w-48 bg-slate-200 dark:bg-slate-800 rounded" />
                  <div className="h-3 w-80 max-w-full bg-slate-100 dark:bg-slate-800/60 rounded" />
                </div>
                <div className="h-7 w-28 bg-slate-100 dark:bg-slate-800/60 rounded" />
              </div>
            ))}
          </div>
        ) : groupedItems.length === 0 ? (
          <div className="px-4 py-10 text-center space-y-2">
            <p className="text-sm font-medium text-slate-700 dark:text-slate-200">
              {activeQuery
                ? `Nenhuma distribuição LXC encontrada para "${activeQuery}" em ${selectedArch}.`
                : `Nenhum template LXC disponível nesta categoria para ${selectedArch}.`}
            </p>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Tente outro termo (ex.: <span className="font-mono">debian 13</span>,{' '}
              <span className="font-mono">ubuntu</span>, <span className="font-mono">alpine</span>)
              ou use <span className="font-medium">Template manual</span> para baixar um release específico.
            </p>
          </div>
        ) : (
          <div className="max-h-[420px] overflow-y-auto divide-y divide-slate-200 dark:divide-slate-800">
            {groupedItems.map((item) => {
              const localReleases = cachedReleasesByDistro.get(item.distro) ?? [];
              const isExpanded = expandedDistro === item.distro;
              const quickEntry = item.quickEntry;
              const isPullingQuick = pullingEntryId === quickEntry.id;
              const isPullingThisDistro = Boolean(
                pullingEntryId && pullingEntryId.startsWith(`${item.distro}/`)
              );

              const versionFilterLower = versionFilterInput.trim().toLowerCase();
              const visibleVersions = isExpanded
                ? item.entries.filter((entry) => {
                    if (!versionFilterLower) return true;
                    const alias = (getReleaseAlias(entry.distro, entry.release) ?? '').toLowerCase();
                    return (
                      entry.release.toLowerCase().includes(versionFilterLower) ||
                      entry.variant.toLowerCase().includes(versionFilterLower) ||
                      alias.includes(versionFilterLower) ||
                      (entry.buildDate ?? '').toLowerCase().includes(versionFilterLower)
                    );
                  })
                : [];

              const activeSelectedEntry =
                (isExpanded && item.entries.find((e) => e.id === selectedEntryId)) || quickEntry;
              const quickAlias = getReleaseAlias(quickEntry.distro, quickEntry.release);

              return (
                <div key={item.distro} className="bg-white dark:bg-slate-900">
                  <div className="px-4 py-3 flex flex-col md:flex-row md:items-center justify-between gap-3 hover:bg-slate-50/80 dark:hover:bg-slate-800/35 transition-colors">
                    {/* Left: Title, slug/release, description, unboxed metadata */}
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                        <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                          {item.title}
                        </span>
                        <span className="font-mono text-xs text-sky-700 dark:text-sky-400 truncate">
                          {activeQuery
                            ? `${item.distro}:${quickEntry.release}`
                            : item.distro}
                        </span>
                        {quickAlias && (
                          <span className="text-[11px] text-slate-400 dark:text-slate-500">
                            {quickAlias}
                          </span>
                        )}
                      </div>

                      <p className="text-xs text-slate-600 dark:text-slate-400 line-clamp-2">
                        {item.description}
                      </p>

                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                        <span className="inline-flex items-center gap-1 font-medium text-emerald-700 dark:text-emerald-400">
                          <ShieldCheck className="w-3 h-3 shrink-0" />
                          <span>Template oficial</span>
                        </span>

                        <span aria-hidden="true">·</span>
                        <span className="font-mono tabular-nums">
                          {item.uniqueReleaseCount}{' '}
                          {item.uniqueReleaseCount === 1 ? 'versão' : 'versões'}
                        </span>

                        <span aria-hidden="true">·</span>
                        <span className="font-mono">{selectedArch}</span>

                        {localReleases.length > 0 && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="inline-flex items-center gap-1 font-medium text-emerald-700 dark:text-emerald-400">
                              <CheckCircle2 className="w-3 h-3 shrink-0" />
                              <span>
                                Em cache ({localReleases.slice(0, 2).map((r) => `:${r}`).join(', ')}
                                {localReleases.length > 2 ? ` +${localReleases.length - 2}` : ''})
                              </span>
                            </span>
                          </>
                        )}
                      </div>
                    </div>

                    {/* Right: Actions (exact mirror of DockerCatalogCard) */}
                    <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                      {localReleases.length > 0 && onCreateWithImage && (
                        <button
                          type="button"
                          onClick={() => onCreateWithImage(`${item.distro}:${localReleases[0]}`)}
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
                          disabled={Boolean(pullingEntryId)}
                          onClick={() =>
                            void executePull(
                              quickEntry.distro,
                              quickEntry.release,
                              quickEntry.arch,
                              quickEntry.variant,
                              quickEntry.id
                            )
                          }
                          title={`Baixar ${quickEntry.distro}:${quickEntry.release} (${quickEntry.arch} / ${quickEntry.variant})`}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-lg transition-colors disabled:opacity-50 whitespace-nowrap shrink-0"
                        >
                          {isPullingQuick ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <Download className="w-3.5 h-3.5" />
                          )}
                          <span>
                            {isPullingQuick ? 'Baixando...' : `Baixar :${quickEntry.release}`}
                          </span>
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Inline Version / Release Picker (exact mirror of DockerCatalogCard) */}
                  {isExpanded && (
                    <div className="px-4 py-3 bg-slate-50/90 dark:bg-slate-950/60 border-t border-slate-200 dark:border-slate-800 space-y-3">
                      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                        <div className="relative flex-1 max-w-sm">
                          <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                          <input
                            type="search"
                            value={versionFilterInput}
                            onChange={(e) => setVersionFilterInput(e.target.value)}
                            placeholder={`Filtrar versões de ${item.distro} (ex.: ${quickEntry.release}, default, cloud)...`}
                            aria-label={`Filtrar versões de ${item.distro}`}
                            className="w-full pl-8 pr-3 py-1.5 text-xs font-mono bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                          />
                        </div>

                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-[11px] text-slate-500 dark:text-slate-400">
                            Selecionada:{' '}
                            <span className="font-mono font-semibold text-slate-900 dark:text-slate-100">
                              {activeSelectedEntry.distro}:{activeSelectedEntry.release}
                            </span>{' '}
                            <span className="font-mono text-slate-400 dark:text-slate-500">
                              ({activeSelectedEntry.variant})
                            </span>
                          </span>

                          {canManage && (
                            <button
                              type="button"
                              disabled={Boolean(pullingEntryId)}
                              onClick={() =>
                                void executePull(
                                  activeSelectedEntry.distro,
                                  activeSelectedEntry.release,
                                  activeSelectedEntry.arch,
                                  activeSelectedEntry.variant,
                                  activeSelectedEntry.id
                                )
                              }
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-lg transition-colors disabled:opacity-50 whitespace-nowrap shrink-0"
                            >
                              {isPullingThisDistro ? (
                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              ) : (
                                <Download className="w-3.5 h-3.5" />
                              )}
                              <span>
                                {isPullingThisDistro
                                  ? 'Baixando...'
                                  : `Baixar :${activeSelectedEntry.release}`}
                              </span>
                            </button>
                          )}
                        </div>
                      </div>

                      {visibleVersions.length === 0 ? (
                        <div className="py-2 text-xs text-slate-500 dark:text-slate-400">
                          Nenhuma versão encontrada para o filtro "{versionFilterInput}".
                        </div>
                      ) : (
                        <div className="border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden bg-white dark:bg-slate-900">
                          <div className="max-h-48 overflow-y-auto">
                            <table className="w-full text-left border-collapse text-xs">
                              <thead className="sticky top-0 bg-slate-50 dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 text-[11px] font-medium text-slate-500 dark:text-slate-400">
                                <tr>
                                  <th scope="col" className="py-1.5 pl-3 pr-2">
                                    Versão (Release)
                                  </th>
                                  <th scope="col" className="py-1.5 px-2">
                                    Variante
                                  </th>
                                  <th scope="col" className="py-1.5 px-2">
                                    Arquitetura
                                  </th>
                                  <th
                                    scope="col"
                                    className="hidden sm:table-cell py-1.5 px-2 text-right"
                                  >
                                    Build
                                  </th>
                                  <th scope="col" className="py-1.5 pl-2 pr-3 text-right">
                                    Ação
                                  </th>
                                </tr>
                              </thead>
                              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
                                {visibleVersions.map((entry) => {
                                  const isSelected = activeSelectedEntry.id === entry.id;
                                  const isEntryCached = cachedIdSet.has(entry.id.toLowerCase());
                                  const isPullingRow = pullingEntryId === entry.id;
                                  const alias = getReleaseAlias(entry.distro, entry.release);

                                  return (
                                    <tr
                                      key={entry.id}
                                      onClick={() => setSelectedEntryId(entry.id)}
                                      className={`cursor-pointer transition-colors ${
                                        isSelected
                                          ? 'bg-sky-50/70 dark:bg-sky-950/35'
                                          : 'hover:bg-slate-50 dark:hover:bg-slate-800/40'
                                      }`}
                                    >
                                      <td className="py-1.5 pl-3 pr-2 font-mono font-medium text-slate-900 dark:text-slate-100 whitespace-nowrap">
                                        <span>{entry.release}</span>
                                        {alias && (
                                          <span className="ml-2 font-sans text-[11px] font-normal text-slate-400 dark:text-slate-500">
                                            {alias}
                                          </span>
                                        )}
                                        {isEntryCached && (
                                          <span className="ml-2 font-sans text-[11px] font-normal text-emerald-700 dark:text-emerald-400">
                                            em cache
                                          </span>
                                        )}
                                      </td>
                                      <td className="py-1.5 px-2 font-mono text-[11px] text-slate-500 dark:text-slate-400 whitespace-nowrap">
                                        {entry.variant}
                                      </td>
                                      <td className="py-1.5 px-2 font-mono text-[11px] text-slate-500 dark:text-slate-400 whitespace-nowrap">
                                        {entry.arch}
                                      </td>
                                      <td className="hidden sm:table-cell py-1.5 px-2 font-mono tabular-nums text-right text-slate-400 dark:text-slate-500 whitespace-nowrap">
                                        {entry.buildDate ?? '—'}
                                      </td>
                                      <td className="py-1.5 pl-2 pr-3 text-right whitespace-nowrap">
                                        {canManage && (
                                          <button
                                            type="button"
                                            disabled={Boolean(pullingEntryId)}
                                            onClick={(e) => {
                                              e.stopPropagation();
                                              setSelectedEntryId(entry.id);
                                              void executePull(
                                                entry.distro,
                                                entry.release,
                                                entry.arch,
                                                entry.variant,
                                                entry.id
                                              );
                                            }}
                                            className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded transition-colors disabled:opacity-45"
                                          >
                                            <Download className="w-3 h-3" />
                                            <span>
                                              {isPullingRow
                                                ? 'Baixando...'
                                                : isEntryCached
                                                  ? 'Atualizar'
                                                  : 'Baixar'}
                                            </span>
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

                      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400 dark:text-slate-500">
                        <span>
                          Fonte das versões:{' '}
                          {catalog ? formatSourceLabel(catalog.source) : 'catálogo local'}
                        </span>
                        <span className="inline-flex items-center gap-1 font-mono">
                          <Clock className="w-3 h-3 shrink-0" />
                          <span>Atualizado: {formatDateTime(catalog?.lastUpdatedAt)}</span>
                        </span>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Subtle Catalog Metadata Footer */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400 dark:text-slate-500">
        <span className="inline-flex items-center gap-1 font-mono">
          <Clock className="w-3 h-3 shrink-0" />
          <span>
            Cache: {formatDateTime(catalog?.lastUpdatedAt)}
            {catalog ? ` · ${formatSourceLabel(catalog.source)}` : ''}
            {catalog?.settings.autoRefreshEnabled && catalog.nextAutoRefreshAt
              ? ` · próx. auto ${formatDateTime(catalog.nextAutoRefreshAt)}`
              : ''}
          </span>
        </span>
        <span className="font-mono tabular-nums">
          {entriesForArch.length} template(s) em {selectedArch}
        </span>
      </div>
    </div>
  );
}
