import {
  Box,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Download,
  RefreshCw,
  Search,
} from 'lucide-react';
import { type FormEvent, useCallback, useEffect, useMemo, useState } from 'react';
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
  onCatalogSynced?: () => void;
  onError?: (message: string) => void;
}

const AUTO_REFRESH_OPTIONS: Array<{ value: string; label: string; enabled: boolean; hours: number }> = [
  { value: '6', label: 'Auto: a cada 6h', enabled: true, hours: 6 },
  { value: '12', label: 'Auto: a cada 12h', enabled: true, hours: 12 },
  { value: '24', label: 'Auto: a cada 24h', enabled: true, hours: 24 },
  { value: '72', label: 'Auto: a cada 3 dias', enabled: true, hours: 72 },
  { value: '168', label: 'Auto: a cada 7 dias', enabled: true, hours: 168 },
  { value: 'off', label: 'Auto: desativado (manual)', enabled: false, hours: 24 },
];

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

function formatSourceLabel(source: LxcCatalogResponse['source']): string {
  switch (source) {
    case 'lxc-download-cli':
      return 'lxc-download --list';
    case 'linuxcontainers-https':
      return 'images.linuxcontainers.org';
    case 'builtin-fallback':
      return 'catálogo local padrão';
  }
}

export function LxcDownloadCatalogCard({
  cachedImages,
  fallbackDistros = [],
  canManage,
  onImagePulled,
  onCatalogSynced,
  onError,
}: LxcDownloadCatalogCardProps) {
  const [catalog, setCatalog] = useState<LxcCatalogResponse | null>(null);
  const [isLoadingCatalog, setIsLoadingCatalog] = useState(true);
  const [isRefreshingCatalog, setIsRefreshingCatalog] = useState(false);
  const [isSavingSettings, setIsSavingSettings] = useState(false);
  const [localNotice, setLocalNotice] = useState<string | null>(null);

  const [selectedArch, setSelectedArch] = useState('amd64');
  const [selectedDistro, setSelectedDistro] = useState('debian');
  const [selectedRelease, setSelectedRelease] = useState('trixie');
  const [selectedVariant, setSelectedVariant] = useState('default');
  const [customMode, setCustomMode] = useState(false);

  const [isPulling, setIsPulling] = useState(false);
  const [pullingEntryId, setPullingEntryId] = useState<string | null>(null);

  // Full catalog browser state
  const [isCatalogOpen, setIsCatalogOpen] = useState(false);
  const [catalogSearch, setCatalogSearch] = useState('');
  const [catalogDistroFilter, setCatalogDistroFilter] = useState('all');
  const [hideAlreadyCached, setHideAlreadyCached] = useState(false);

  const loadCatalog = useCallback(async () => {
    setIsLoadingCatalog(true);
    try {
      const data = await lxcClient.getLxcCatalog();
      setCatalog(data);
      setSelectedArch((prev) => (data.availableArches.includes(prev) ? prev : data.hostArch));
    } catch {
      // Fallback gracefully to props if catalog API fails
    } finally {
      setIsLoadingCatalog(false);
    }
  }, []);

  useEffect(() => {
    void loadCatalog();
  }, [loadCatalog]);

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

  const distrosForArch = useMemo(() => {
    const set = new Set<string>();
    for (const item of entriesForArch) set.add(item.distro);
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [entriesForArch]);

  const releasesForDistro = useMemo(() => {
    const set = new Set<string>();
    for (const item of entriesForArch) {
      if (item.distro === selectedDistro) set.add(item.release);
    }
    return Array.from(set).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  }, [entriesForArch, selectedDistro]);

  const variantsForRelease = useMemo(() => {
    const set = new Set<string>();
    for (const item of entriesForArch) {
      if (item.distro === selectedDistro && item.release === selectedRelease) {
        set.add(item.variant);
      }
    }
    const list = Array.from(set).sort((a, b) => {
      if (a === 'default') return -1;
      if (b === 'default') return 1;
      return a.localeCompare(b);
    });
    return list.length > 0 ? list : ['default'];
  }, [entriesForArch, selectedDistro, selectedRelease]);

  // Keep selected distro/release/variant valid when arch or catalog changes (outside custom mode)
  useEffect(() => {
    if (customMode || distrosForArch.length === 0) return;
    if (!distrosForArch.includes(selectedDistro)) {
      const nextDistro = distrosForArch.includes('debian') ? 'debian' : distrosForArch[0];
      setSelectedDistro(nextDistro);
    }
  }, [customMode, distrosForArch, selectedDistro]);

  useEffect(() => {
    if (customMode || releasesForDistro.length === 0) return;
    if (!releasesForDistro.includes(selectedRelease)) {
      const preferred =
        selectedDistro === 'debian' && releasesForDistro.includes('trixie')
          ? 'trixie'
          : selectedDistro === 'ubuntu' && releasesForDistro.includes('noble')
            ? 'noble'
            : releasesForDistro[0];
      setSelectedRelease(preferred);
    }
  }, [customMode, releasesForDistro, selectedDistro, selectedRelease]);

  useEffect(() => {
    if (customMode || variantsForRelease.length === 0) return;
    if (!variantsForRelease.includes(selectedVariant)) {
      setSelectedVariant(variantsForRelease[0]);
    }
  }, [customMode, variantsForRelease, selectedVariant]);

  const cachedIdSet = useMemo(() => {
    const set = new Set<string>();
    for (const img of cachedImages) {
      set.add(`${img.distro}/${img.release}/${img.arch}/${img.variant || 'default'}`.toLowerCase());
    }
    return set;
  }, [cachedImages]);

  const filteredCatalogEntries = useMemo(() => {
    const q = catalogSearch.trim().toLowerCase();
    return entriesForArch.filter((entry) => {
      if (catalogDistroFilter !== 'all' && entry.distro !== catalogDistroFilter) return false;
      if (hideAlreadyCached && cachedIdSet.has(entry.id.toLowerCase())) return false;
      if (!q) return true;
      return (
        entry.distro.toLowerCase().includes(q) ||
        entry.release.toLowerCase().includes(q) ||
        entry.variant.toLowerCase().includes(q) ||
        `${entry.distro}:${entry.release}`.toLowerCase().includes(q)
      );
    });
  }, [entriesForArch, catalogDistroFilter, hideAlreadyCached, cachedIdSet, catalogSearch]);

  const handleManualRefresh = async () => {
    if (!canManage || isRefreshingCatalog) return;
    setIsRefreshingCatalog(true);
    setLocalNotice(null);
    try {
      const refreshed = await lxcClient.refreshLxcCatalog();
      setCatalog(refreshed);
      setLocalNotice(
        `Catálogo atualizado com ${refreshed.totalCount} imagens (${formatSourceLabel(refreshed.source)}).`
      );
      onCatalogSynced?.();
    } catch (err) {
      onError?.(err instanceof Error ? err.message : 'Erro ao atualizar catálogo de imagens LXC.');
    } finally {
      setIsRefreshingCatalog(false);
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
      setCatalog(updated);
      setLocalNotice(
        option.enabled
          ? `Cache automático configurado para atualizar a cada ${option.hours}h.`
          : 'Atualização automática desativada — o catálogo será atualizado apenas manualmente.'
      );
    } catch (err) {
      onError?.(
        err instanceof Error ? err.message : 'Erro ao salvar configuração de cache automático.'
      );
    } finally {
      setIsSavingSettings(false);
    }
  };

  const pullSpecificImage = async (
    distro: string,
    release: string,
    arch: string,
    variant: string,
    entryId?: string
  ) => {
    const d = distro.trim().toLowerCase();
    const r = release.trim();
    const a = arch.trim().toLowerCase() || 'amd64';
    const v = variant.trim().toLowerCase() || 'default';
    if (!d || !r) return;

    setIsPulling(true);
    if (entryId) setPullingEntryId(entryId);
    setLocalNotice(null);
    try {
      const img = await lxcClient.pullLxcImage({
        distro: d,
        release: r,
        arch: a,
        variant: v,
      });
      onImagePulled(img);
    } catch (err) {
      onError?.(err instanceof Error ? err.message : 'Erro ao baixar template LXC.');
    } finally {
      setIsPulling(false);
      setPullingEntryId(null);
    }
  };

  const handleSubmitForm = async (e: FormEvent) => {
    e.preventDefault();
    await pullSpecificImage(selectedDistro, selectedRelease, selectedArch, selectedVariant);
  };

  const currentAutoValue = useMemo(() => {
    if (!catalog) return '24';
    if (!catalog.settings.autoRefreshEnabled) return 'off';
    const match = AUTO_REFRESH_OPTIONS.find(
      (opt) => opt.enabled && opt.hours === catalog.settings.autoRefreshIntervalHours
    );
    return match ? match.value : '24';
  }, [catalog]);

  const selectedEntryId = `${selectedDistro}/${selectedRelease}/${selectedArch}/${selectedVariant}`.toLowerCase();
  const isSelectedAlreadyCached = cachedIdSet.has(selectedEntryId);

  return (
    <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 space-y-3.5">
      {/* Header + cache refresh controls */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <Box className="w-4 h-4 text-sky-600 dark:text-sky-400 shrink-0" />
          <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
            Baixar template LXC para o cache local
          </h2>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {canManage && (
            <select
              value={currentAutoValue}
              onChange={(e) => void handleChangeAutoRefresh(e.target.value)}
              disabled={isSavingSettings || isLoadingCatalog}
              aria-label="Intervalo de atualização automática do catálogo LXC"
              title="Frequência de atualização automática do cache do catálogo"
              className="px-2.5 py-1.5 text-xs bg-slate-50 dark:bg-slate-950 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600 disabled:opacity-50"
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
              title="Consultar novamente a lista completa de templates disponíveis"
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isRefreshingCatalog ? 'animate-spin' : ''}`} />
              <span>{isRefreshingCatalog ? 'Sincronizando...' : 'Atualizar catálogo'}</span>
            </button>
          )}
        </div>
      </div>

      {/* Download selection form */}
      <form onSubmit={(e) => void handleSubmitForm(e)} className="space-y-3">
        <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5">
          {!customMode && distrosForArch.length > 0 ? (
            <>
              <div className="sm:col-span-4">
                <label className="sr-only" htmlFor="lxc-catalog-distro">
                  Distribuição LXC
                </label>
                <select
                  id="lxc-catalog-distro"
                  value={selectedDistro}
                  onChange={(e) => {
                    if (e.target.value === '__custom__') {
                      setCustomMode(true);
                      return;
                    }
                    setSelectedDistro(e.target.value);
                  }}
                  className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                >
                  {distrosForArch.map((distro) => (
                    <option key={distro} value={distro}>
                      {distro}
                    </option>
                  ))}
                  <option value="__custom__">Outra (digitar manualmente)...</option>
                </select>
              </div>

              <div className="sm:col-span-3">
                <label className="sr-only" htmlFor="lxc-catalog-release">
                  Versão da distribuição LXC
                </label>
                <select
                  id="lxc-catalog-release"
                  value={selectedRelease}
                  onChange={(e) => setSelectedRelease(e.target.value)}
                  className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                >
                  {releasesForDistro.map((rel) => (
                    <option key={rel} value={rel}>
                      {rel}
                    </option>
                  ))}
                </select>
              </div>

              <div className="sm:col-span-2">
                <label className="sr-only" htmlFor="lxc-catalog-variant">
                  Variante LXC
                </label>
                <select
                  id="lxc-catalog-variant"
                  value={selectedVariant}
                  onChange={(e) => setSelectedVariant(e.target.value)}
                  className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                >
                  {variantsForRelease.map((v) => (
                    <option key={v} value={v}>
                      {v}
                    </option>
                  ))}
                </select>
              </div>
            </>
          ) : (
            <>
              <input
                type="text"
                value={selectedDistro}
                onChange={(e) => setSelectedDistro(e.target.value)}
                placeholder="Distro (ex.: debian)"
                aria-label="Distribuição LXC"
                className="sm:col-span-4 px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
              />
              <input
                type="text"
                value={selectedRelease}
                onChange={(e) => setSelectedRelease(e.target.value)}
                placeholder="Versão (ex.: trixie)"
                aria-label="Versão da distribuição LXC"
                className="sm:col-span-3 px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
              />
              <input
                type="text"
                value={selectedVariant}
                onChange={(e) => setSelectedVariant(e.target.value)}
                placeholder="Variante (default)"
                aria-label="Variante LXC"
                className="sm:col-span-2 px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
              />
            </>
          )}

          <div className="sm:col-span-3">
            <label className="sr-only" htmlFor="lxc-catalog-arch">
              Arquitetura LXC
            </label>
            <select
              id="lxc-catalog-arch"
              value={selectedArch}
              onChange={(e) => setSelectedArch(e.target.value)}
              className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
            >
              {availableArches.map((arch) => (
                <option key={arch} value={arch}>
                  {arch}
                  {catalog && arch === catalog.hostArch ? ' (host)' : ''}
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* Action + catalog metadata strip */}
        <div className="flex flex-wrap items-center justify-between gap-2.5 pt-0.5">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-500 dark:text-slate-400">
            <button
              type="button"
              onClick={() => setIsCatalogOpen((prev) => !prev)}
              className="inline-flex items-center gap-1 font-medium text-sky-700 dark:text-sky-400 hover:underline whitespace-nowrap"
            >
              {isCatalogOpen ? (
                <ChevronUp className="w-3.5 h-3.5" />
              ) : (
                <ChevronDown className="w-3.5 h-3.5" />
              )}
              <span>
                {isCatalogOpen
                  ? 'Ocultar lista completa'
                  : `Ver todas as imagens disponíveis (${entriesForArch.length})`}
              </span>
            </button>

            {customMode && distrosForArch.length > 0 && (
              <button
                type="button"
                onClick={() => setCustomMode(false)}
                className="text-slate-600 dark:text-slate-300 hover:underline"
              >
                Voltar à lista do catálogo
              </button>
            )}

            <span className="inline-flex items-center gap-1 font-mono text-[11px] text-slate-400 dark:text-slate-500">
              <Clock className="w-3 h-3 shrink-0" />
              <span>
                Cache: {formatDateTime(catalog?.lastUpdatedAt)}
                {catalog ? ` · ${formatSourceLabel(catalog.source)}` : ''}
                {catalog?.settings.autoRefreshEnabled && catalog.nextAutoRefreshAt
                  ? ` · próx. auto ${formatDateTime(catalog.nextAutoRefreshAt)}`
                  : ''}
              </span>
            </span>
          </div>

          <div className="flex items-center gap-2">
            {isSelectedAlreadyCached && (
              <span className="inline-flex items-center gap-1 text-xs text-emerald-700 dark:text-emerald-400 whitespace-nowrap">
                <CheckCircle2 className="w-3.5 h-3.5" />
                <span>Já em cache</span>
              </span>
            )}

            {canManage && (
              <button
                type="submit"
                disabled={isPulling || !selectedDistro.trim() || !selectedRelease.trim()}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-lg transition-colors disabled:opacity-50 whitespace-nowrap shrink-0"
              >
                <Download className="w-3.5 h-3.5" />
                <span>
                  {isPulling && !pullingEntryId
                    ? 'Baixando LXC...'
                    : isSelectedAlreadyCached
                      ? 'Rebaixar LXC'
                      : 'Baixar LXC'}
                </span>
              </button>
            )}
          </div>
        </div>
      </form>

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

      {/* Expandable full downloadable catalog browser */}
      {isCatalogOpen && (
        <div className="pt-3 border-t border-slate-200 dark:border-slate-800 space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center gap-2.5">
            <div className="relative flex-1">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="search"
                value={catalogSearch}
                onChange={(e) => setCatalogSearch(e.target.value)}
                placeholder="Buscar distro, versão ou variante (ex.: debian, ubuntu, alpine, archlinux)..."
                aria-label="Buscar no catálogo completo de imagens LXC"
                className="w-full pl-8 pr-3 py-1.5 text-xs bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
              />
            </div>

            <select
              value={catalogDistroFilter}
              onChange={(e) => setCatalogDistroFilter(e.target.value)}
              aria-label="Filtrar catálogo por distribuição"
              className="sm:w-44 px-2.5 py-1.5 text-xs font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg"
            >
              <option value="all">Todas distros ({distrosForArch.length})</option>
              {distrosForArch.map((d) => (
                <option key={d} value={d}>
                  {d}
                </option>
              ))}
            </select>

            <label className="inline-flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-300 whitespace-nowrap select-none cursor-pointer">
              <input
                type="checkbox"
                checked={hideAlreadyCached}
                onChange={(e) => setHideAlreadyCached(e.target.checked)}
                className="rounded border-slate-300 dark:border-slate-700 text-sky-600 focus:ring-sky-600"
              />
              <span>Ocultar baixadas</span>
            </label>
          </div>

          <div className="border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
            <div className="max-h-80 overflow-y-auto">
              {filteredCatalogEntries.length === 0 ? (
                <div className="px-4 py-8 text-center text-xs text-slate-500 dark:text-slate-400">
                  Nenhuma imagem encontrada para os filtros aplicados em {selectedArch}.
                </div>
              ) : (
                <table className="w-full text-left border-collapse">
                  <thead className="sticky top-0 z-10 bg-slate-50 dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    <tr>
                      <th scope="col" className="py-2 pl-3 pr-2">
                        Distribuição : Versão
                      </th>
                      <th scope="col" className="py-2 px-2">
                        Variante · Arch
                      </th>
                      <th scope="col" className="hidden md:table-cell py-2 px-2">
                        Build
                      </th>
                      <th scope="col" className="py-2 px-2">
                        Status
                      </th>
                      <th scope="col" className="py-2 pl-2 pr-3 text-right">
                        Ação
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80 text-xs">
                    {filteredCatalogEntries.map((entry) => {
                      const alreadyCached = cachedIdSet.has(entry.id.toLowerCase());
                      const isRowPulling = pullingEntryId === entry.id;
                      return (
                        <tr
                          key={entry.id}
                          className="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors"
                        >
                          <td className="py-2 pl-3 pr-2 font-mono font-medium text-slate-900 dark:text-slate-100 whitespace-nowrap">
                            {entry.distro}:{entry.release}
                          </td>
                          <td className="py-2 px-2 font-mono text-slate-500 dark:text-slate-400 whitespace-nowrap">
                            {entry.variant} · {entry.arch}
                          </td>
                          <td className="hidden md:table-cell py-2 px-2 font-mono text-[11px] text-slate-400 dark:text-slate-500 whitespace-nowrap">
                            {entry.buildDate ?? '—'}
                          </td>
                          <td className="py-2 px-2 whitespace-nowrap">
                            {alreadyCached ? (
                              <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-400 font-medium">
                                <CheckCircle2 className="w-3 h-3" />
                                <span>Em cache</span>
                              </span>
                            ) : (
                              <span className="text-slate-400 dark:text-slate-500">Disponível</span>
                            )}
                          </td>
                          <td className="py-2 pl-2 pr-3 text-right whitespace-nowrap">
                            <div className="inline-flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => {
                                  setCustomMode(false);
                                  setSelectedDistro(entry.distro);
                                  setSelectedRelease(entry.release);
                                  setSelectedArch(entry.arch);
                                  setSelectedVariant(entry.variant);
                                }}
                                className="px-2 py-1 text-[11px] font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded transition-colors"
                              >
                                Selecionar
                              </button>
                              {canManage && (
                                <button
                                  type="button"
                                  disabled={isPulling}
                                  onClick={() =>
                                    void pullSpecificImage(
                                      entry.distro,
                                      entry.release,
                                      entry.arch,
                                      entry.variant,
                                      entry.id
                                    )
                                  }
                                  className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded transition-colors disabled:opacity-45"
                                >
                                  <Download className="w-3 h-3" />
                                  <span>{isRowPulling ? 'Baixando...' : 'Baixar'}</span>
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400 dark:text-slate-500">
            <span>
              Exibindo {filteredCatalogEntries.length} de {entriesForArch.length} templates em{' '}
              <span className="font-mono">{selectedArch}</span> ({catalog?.totalCount ?? effectiveEntries.length} no total em todas arquiteturas).
            </span>
            {catalog?.cacheFilePath && (
              <span className="font-mono truncate max-w-xs" title={catalog.cacheFilePath}>
                {catalog.cacheFilePath}
              </span>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
