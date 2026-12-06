import {
  CheckCircle2,
  Download,
  FileText,
  FolderOpen,
  FolderUp,
  HardDrive,
  Layers,
  PauseCircle,
  Play,
  Plus,
  RefreshCw,
  RotateCw,
  Search,
  Settings2,
  SlidersHorizontal,
  Square,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { lxcClient } from '../services/lxcClient.ts';
import type {
  BackingStoreType,
  ContainerFilesystem,
  LxcCachedImage,
  LxcContainer,
  LxcDistroOption,
  LxcLogLevel,
  LxcNetType,
  LxcOverviewResponse,
  UserPermissions,
} from '../types/lxc.ts';

interface LxcViewProps {
  permissions: UserPermissions;
  allowedContainers: string[] | null;
  distros: LxcDistroOption[];
  refreshToken: number;
  busyContainers: Record<string, string>;
  activeLogsName: string | null;
  activeTerminalName: string | null;
  onContainersSynced: (containers: LxcContainer[]) => void;
  onImagesSynced?: (images: LxcCachedImage[]) => void;
  onStart: (name: string) => Promise<void>;
  onStop: (name: string) => Promise<void>;
  onRestart: (name: string) => Promise<void>;
  onDelete: (name: string) => Promise<void>;
  onOpenTerminal: (container: LxcContainer) => void;
  onOpenLogs: (container: LxcContainer) => void;
  onOpenFiles: (container: LxcContainer) => void;
  onEditConfig: (container: LxcContainer) => void;
  onExpandDisk: (container: LxcContainer) => void;
  onOpenCreate: () => void;
  onOpenCreateWithImage?: (imageRef: string) => void;
}

type LxcSubTab = 'containers' | 'images' | 'daemon';
type LxcStatusFilter = 'ALL' | 'RUNNING' | 'STOPPED';

function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return '--';
  if (bytes === 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function LxcView({
  permissions,
  allowedContainers,
  distros,
  refreshToken,
  busyContainers,
  activeLogsName,
  activeTerminalName,
  onContainersSynced,
  onImagesSynced,
  onStart,
  onStop,
  onRestart,
  onDelete,
  onOpenTerminal,
  onOpenLogs,
  onOpenFiles,
  onEditConfig,
  onExpandDisk,
  onOpenCreate,
  onOpenCreateWithImage,
}: LxcViewProps) {
  const isGlobalAccess = allowedContainers === null;

  const [subTab, setSubTab] = useState<LxcSubTab>('containers');
  const [overview, setOverview] = useState<LxcOverviewResponse | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [feedbackMessage, setFeedbackMessage] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<LxcStatusFilter>('ALL');
  const [confirmDeleteName, setConfirmDeleteName] = useState<string | null>(null);

  // Pull LXC Image Form
  const [pullDistro, setPullDistro] = useState('debian');
  const [pullRelease, setPullRelease] = useState('trixie');
  const [pullArch, setPullArch] = useState('amd64');
  const [isPullingImage, setIsPullingImage] = useState(false);
  const [updatingImageId, setUpdatingImageId] = useState<string | null>(null);
  const [deletingImageId, setDeletingImageId] = useState<string | null>(null);

  // Daemon & Storage Config Form
  const [lxcPath, setLxcPath] = useState('/var/lib/lxc');
  const [defaultBridge, setDefaultBridge] = useState('br0');
  const [defaultNetType, setDefaultNetType] = useState<LxcNetType>('veth');
  const [defaultBackingStore, setDefaultBackingStore] = useState<BackingStoreType>('loop');
  const [defaultFilesystem, setDefaultFilesystem] = useState<ContainerFilesystem>('ext4');
  const [defaultDiskQuota, setDefaultDiskQuota] = useState('10 GB');
  const [defaultMemoryLimit, setDefaultMemoryLimit] = useState('512 MB');
  const [defaultCpuLimit, setDefaultCpuLimit] = useState('1 vCPU');
  const [defaultAutostart, setDefaultAutostart] = useState(false);
  const [apparmorProfile, setApparmorProfile] = useState('generated');
  const [logLevel, setLogLevel] = useState<LxcLogLevel>('WARN');
  const [isSavingDaemon, setIsSavingDaemon] = useState(false);

  const loadOverview = useCallback(
    async (silent = false) => {
      if (!silent) setIsLoading(true);
      setErrorMessage(null);
      try {
        const data = await lxcClient.getLxcOverview();
        setOverview(data);
        onContainersSynced(data.containers);
        onImagesSynced?.(data.images);
        setLxcPath(data.daemonConfig.lxcPath);
        setDefaultBridge(data.daemonConfig.defaultBridge);
        setDefaultNetType(data.daemonConfig.defaultNetType);
        setDefaultBackingStore(data.daemonConfig.defaultBackingStore);
        setDefaultFilesystem(data.daemonConfig.defaultFilesystem);
        setDefaultDiskQuota(data.daemonConfig.defaultDiskQuota);
        setDefaultMemoryLimit(data.daemonConfig.defaultMemoryLimit);
        setDefaultCpuLimit(data.daemonConfig.defaultCpuLimit);
        setDefaultAutostart(data.daemonConfig.defaultAutostart);
        setApparmorProfile(data.daemonConfig.apparmorProfile);
        setLogLevel(data.daemonConfig.logLevel);
      } catch (error) {
        setErrorMessage(
          error instanceof Error ? error.message : 'Não foi possível carregar os contêineres LXC.'
        );
      } finally {
        if (!silent) setIsLoading(false);
      }
    },
    [onContainersSynced, onImagesSynced]
  );

  useEffect(() => {
    void loadOverview(refreshToken > 0);
  }, [loadOverview, refreshToken]);

  useEffect(() => {
    if (!isGlobalAccess && subTab !== 'containers') {
      setSubTab('containers');
    }
  }, [isGlobalAccess, subTab]);

  const containers = overview?.containers ?? [];
  const images = overview?.images ?? [];
  const daemonConfig = overview?.daemonConfig ?? null;

  const filteredContainers = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return containers.filter((c) => {
      if (statusFilter === 'RUNNING' && c.state !== 'RUNNING') return false;
      if (statusFilter === 'STOPPED' && c.state === 'RUNNING') return false;
      if (!q) return true;
      return (
        c.name.toLowerCase().includes(q) ||
        c.image.toLowerCase().includes(q) ||
        c.bridge.toLowerCase().includes(q) ||
        c.filesystem.toLowerCase().includes(q) ||
        (c.dataPath ?? '').toLowerCase().includes(q) ||
        (c.ipv4 ?? '').toLowerCase().includes(q)
      );
    });
  }, [containers, searchQuery, statusFilter]);

  const summary = useMemo(() => {
    const total = containers.length;
    const running = containers.filter((c) => c.state === 'RUNNING').length;
    const stopped = total - running;
    const totalCpu = containers.reduce((acc, c) => acc + (c.usage?.cpuPercent ?? 0), 0);
    const totalRam = containers.reduce((acc, c) => acc + (c.usage?.memoryUsedBytes ?? 0), 0);
    const totalDisk = containers.reduce((acc, c) => acc + (c.usage?.diskUsedBytes ?? 0), 0);
    return {
      total,
      running,
      stopped,
      totalCpu: Math.round(totalCpu * 10) / 10,
      totalRam,
      totalDisk,
    };
  }, [containers]);

  const handleActionAndRefresh = async (fn: () => Promise<void>) => {
    setErrorMessage(null);
    setFeedbackMessage(null);
    try {
      await fn();
      await loadOverview(true);
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : 'Falha ao executar ação no contêiner LXC.'
      );
    }
  };

  const handleConfirmDelete = async (name: string) => {
    setErrorMessage(null);
    setFeedbackMessage(null);
    try {
      await onDelete(name);
      setConfirmDeleteName(null);
      setFeedbackMessage(`Contêiner LXC "${name}" removido com sucesso.`);
      await loadOverview(true);
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : `Erro ao remover contêiner LXC "${name}".`
      );
    }
  };

  const handlePullImage = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!pullDistro.trim() || !pullRelease.trim()) return;
    setIsPullingImage(true);
    setErrorMessage(null);
    setFeedbackMessage(null);
    try {
      const img = await lxcClient.pullLxcImage({
        distro: pullDistro.trim(),
        release: pullRelease.trim(),
        arch: pullArch.trim() || 'amd64',
        variant: 'default',
      });
      setFeedbackMessage(
        `Imagem LXC "${img.distro}:${img.release}" (${img.arch}) armazenada em cache local.`
      );
      await loadOverview(true);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : 'Erro ao baixar imagem LXC.');
    } finally {
      setIsPullingImage(false);
    }
  };

  const handleUpdateImage = async (id: string) => {
    setUpdatingImageId(id);
    setErrorMessage(null);
    setFeedbackMessage(null);
    try {
      const result = await lxcClient.updateLxcImage(id);
      setFeedbackMessage(result.message);
      await loadOverview(true);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : 'Erro ao atualizar imagem LXC.');
    } finally {
      setUpdatingImageId(null);
    }
  };

  const handleRemoveImage = async (id: string, label: string) => {
    setDeletingImageId(id);
    setErrorMessage(null);
    setFeedbackMessage(null);
    try {
      await lxcClient.removeLxcImage(id);
      setFeedbackMessage(`Imagem em cache "${label}" removida.`);
      await loadOverview(true);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : 'Erro ao remover imagem LXC.');
    } finally {
      setDeletingImageId(null);
    }
  };

  const handleSaveDaemonConfig = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setIsSavingDaemon(true);
    setErrorMessage(null);
    setFeedbackMessage(null);
    try {
      const result = await lxcClient.updateLxcDaemonConfig({
        lxcPath: lxcPath.trim(),
        defaultBridge: defaultBridge.trim(),
        defaultNetType,
        defaultBackingStore,
        defaultFilesystem,
        defaultDiskQuota: defaultDiskQuota.trim(),
        defaultMemoryLimit: defaultMemoryLimit.trim(),
        defaultCpuLimit: defaultCpuLimit.trim(),
        defaultAutostart,
        apparmorProfile: apparmorProfile.trim() || 'generated',
        logLevel,
      });
      setFeedbackMessage(
        result.warning
          ? `Configuração salva. Aviso: ${result.warning}`
          : 'Configuração global de armazenamento e daemon LXC salva com sucesso.'
      );
      await loadOverview(true);
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : 'Erro ao salvar configuração global do LXC.'
      );
    } finally {
      setIsSavingDaemon(false);
    }
  };

  const liveLxcConfPreview = useMemo(() => {
    return [
      `# ${daemonConfig?.lxcConfPath ?? '/etc/lxc/lxc.conf'}`,
      `lxc.lxcpath = ${lxcPath.trim() || '/var/lib/lxc'}`,
      '',
      `# ${daemonConfig?.defaultConfPath ?? '/etc/lxc/default.conf'}`,
      `lxc.net.0.type = ${defaultNetType}`,
      `lxc.net.0.link = ${defaultBridge.trim() || 'br0'}`,
      'lxc.net.0.flags = up',
      `lxc.apparmor.profile = ${apparmorProfile.trim() || 'generated'}`,
      '',
      '# Padrões do painel para novos contêineres',
      `backing_store = ${defaultBackingStore} (${defaultFilesystem})`,
      `disk_quota = ${defaultDiskQuota.trim() || '10 GB'}`,
      `resources = ${defaultCpuLimit.trim() || '1 vCPU'} / ${defaultMemoryLimit.trim() || '512 MB'}`,
      `autostart = ${defaultAutostart ? '1' : '0'} · log_level = ${logLevel}`,
    ].join('\n');
  }, [
    daemonConfig?.lxcConfPath,
    daemonConfig?.defaultConfPath,
    lxcPath,
    defaultNetType,
    defaultBridge,
    apparmorProfile,
    defaultBackingStore,
    defaultFilesystem,
    defaultDiskQuota,
    defaultCpuLimit,
    defaultMemoryLimit,
    defaultAutostart,
    logLevel,
  ]);

  const canManageDaemon = permissions.containersConfig && isGlobalAccess;

  return (
    <div className="space-y-6">
      {/* Header matching DockerView */}
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-100">
            Contêineres LXC
          </h1>
          <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
            {overview?.driverLabel ?? 'Consultando ambiente LXC...'}
            {daemonConfig ? ` · lxcpath: ${daemonConfig.lxcPath}` : ''}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          <button
            type="button"
            onClick={() => void loadOverview(false)}
            disabled={isLoading}
            className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg transition-colors whitespace-nowrap shrink-0"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
            <span>Atualizar</span>
          </button>

          {permissions.containersCreate && isGlobalAccess && (
            <button
              type="button"
              onClick={onOpenCreate}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Novo Contêiner LXC</span>
            </button>
          )}
        </div>
      </div>

      {/* 4-Card Compact Metric Strip */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl px-4 py-3">
          <div className="text-xs text-slate-500 dark:text-slate-400">Contêineres</div>
          <div className="mt-1 flex items-baseline gap-2 font-mono tabular-nums">
            <span className="text-lg font-bold text-slate-900 dark:text-slate-100">
              {summary.total}
            </span>
            <span className="text-xs text-emerald-700 dark:text-emerald-400">
              {summary.running} ativos
            </span>
            <span className="text-xs text-slate-400">· {summary.stopped} parados</span>
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl px-4 py-3">
          <div className="text-xs text-slate-500 dark:text-slate-400">Uso total de CPU</div>
          <div className="mt-1 font-mono tabular-nums text-lg font-bold text-slate-900 dark:text-slate-100">
            {summary.totalCpu.toFixed(1)}%
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl px-4 py-3">
          <div className="text-xs text-slate-500 dark:text-slate-400">RAM em uso (LXC)</div>
          <div className="mt-1 font-mono tabular-nums text-lg font-bold text-slate-900 dark:text-slate-100">
            {formatBytes(summary.totalRam)}
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl px-4 py-3">
          <div className="text-xs text-slate-500 dark:text-slate-400">Dados dos contêineres</div>
          <div className="mt-1 font-mono tabular-nums text-lg font-bold text-slate-900 dark:text-slate-100">
            {formatBytes(summary.totalDisk)}
          </div>
        </div>
      </div>

      {/* Sub-navigation tabs + search/filter */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 dark:border-slate-800 pb-3">
        <div
          role="tablist"
          aria-label="Seções do gerenciador LXC"
          className="inline-flex items-center gap-1 p-1 bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg"
        >
          {(
            [
              { id: 'containers', label: `Contêineres (${containers.length})`, icon: Layers, show: true },
              { id: 'images', label: `Imagens (${images.length})`, icon: Download, show: isGlobalAccess },
              { id: 'daemon', label: 'Armazenamento e Daemon', icon: Settings2, show: isGlobalAccess },
            ] as const
          )
            .filter((item) => item.show)
            .map((item) => {
              const Icon = item.icon;
              const active = subTab === item.id;
              return (
                <button
                  key={item.id}
                  role="tab"
                  aria-selected={active}
                  type="button"
                  onClick={() => setSubTab(item.id)}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                    active
                      ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" />
                  <span>{item.label}</span>
                </button>
              );
            })}
        </div>

        {subTab === 'containers' && (
          <div className="flex flex-wrap items-center gap-2.5 flex-1 justify-end min-w-[260px]">
            <div className="relative flex-1 max-w-xs">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Buscar nome, imagem ou pasta..."
                aria-label="Buscar contêineres LXC"
                className="w-full pl-8 pr-3 py-1.5 text-xs bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
              />
            </div>

            <div
              role="group"
              aria-label="Filtrar contêineres LXC por estado"
              className="inline-flex items-center gap-0.5 p-0.5 bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg"
            >
              {(
                [
                  { id: 'ALL', label: 'Todos' },
                  { id: 'RUNNING', label: 'Ativos' },
                  { id: 'STOPPED', label: 'Parados' },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setStatusFilter(tab.id)}
                  className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                    statusFilter === tab.id
                      ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      {feedbackMessage && (
        <div className="flex items-center justify-between gap-4 px-4 py-3 text-sm text-emerald-800 dark:text-emerald-200 bg-emerald-50 dark:bg-emerald-950/60 border border-emerald-200 dark:border-emerald-900 rounded-lg">
          <span>{feedbackMessage}</span>
          <button
            type="button"
            onClick={() => setFeedbackMessage(null)}
            aria-label="Fechar mensagem"
            className="text-emerald-700 dark:text-emerald-300 hover:opacity-75"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {errorMessage && (
        <div className="flex items-center justify-between gap-4 px-4 py-3 text-sm text-rose-800 dark:text-rose-200 bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-900 rounded-lg">
          <span>{errorMessage}</span>
          <button
            type="button"
            onClick={() => setErrorMessage(null)}
            aria-label="Fechar erro"
            className="text-rose-700 dark:text-rose-300 hover:opacity-75"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* SUBTAB 1: LXC CONTAINERS */}
      {subTab === 'containers' && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
          {isLoading ? (
            <div className="divide-y divide-slate-200 dark:divide-slate-800">
              {[0, 1, 2].map((idx) => (
                <div key={idx} className="px-4 h-16 flex items-center justify-between animate-pulse">
                  <div className="flex items-center gap-6">
                    <div className="h-3.5 w-36 rounded bg-slate-200 dark:bg-slate-800" />
                    <div className="h-3.5 w-44 rounded bg-slate-100 dark:bg-slate-800/70" />
                  </div>
                  <div className="h-7 w-32 rounded bg-slate-100 dark:bg-slate-800/70" />
                </div>
              ))}
            </div>
          ) : filteredContainers.length === 0 ? (
            <div className="px-6 py-12 text-center">
              <h2 className="font-display text-base font-semibold text-slate-900 dark:text-slate-100">
                Nenhum contêiner LXC encontrado
              </h2>
              <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
                Ajuste os filtros de busca ou crie um novo contêiner LXC com recursos e disco dedicados.
              </p>
              {permissions.containersCreate && isGlobalAccess && (
                <button
                  type="button"
                  onClick={onOpenCreate}
                  className="mt-4 inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-lg"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Criar primeiro contêiner LXC</span>
                </button>
              )}
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-900/80 text-xs font-medium text-slate-500 dark:text-slate-400">
                    <th scope="col" className="py-3 pl-4 pr-3 whitespace-nowrap">
                      Contêiner / Imagem
                    </th>
                    <th scope="col" className="py-3 px-3 whitespace-nowrap">
                      Estado
                    </th>
                    <th scope="col" className="py-3 px-3 whitespace-nowrap">
                      CPU & Memória (Uso / Limite)
                    </th>
                    <th scope="col" className="hidden lg:table-cell py-3 px-3 whitespace-nowrap">
                      Disco & Local de Dados
                    </th>
                    <th scope="col" className="hidden xl:table-cell py-3 px-3 whitespace-nowrap">
                      Rede Bridge
                    </th>
                    <th scope="col" className="py-3 pl-3 pr-4 text-right whitespace-nowrap">
                      Ações
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 dark:divide-slate-800 text-sm">
                  {filteredContainers.map((c) => {
                    const busy = busyContainers[c.name];
                    const isRunning = c.state === 'RUNNING';
                    const isFrozen = c.state === 'FROZEN';
                    const isConfirmDelete = confirmDeleteName === c.name;
                    const usage = c.usage;
                    const ramPct =
                      usage && usage.memoryPercent !== null
                        ? Math.min(100, Math.max(0, usage.memoryPercent))
                        : 0;
                    const diskPct =
                      usage && usage.diskQuotaBytes && usage.diskQuotaBytes > 0
                        ? Math.min(100, Math.round((usage.diskUsedBytes / usage.diskQuotaBytes) * 100))
                        : 0;
                    const canExpand = c.backingStore !== 'dir' && permissions.containersConfig;
                    const rootPath = c.dataPath ?? `${daemonConfig?.lxcPath ?? '/var/lib/lxc'}/${c.name}`;

                    return (
                      <tr
                        key={c.name}
                        className="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors"
                      >
                        <td className="py-3 pl-4 pr-3">
                          <div className="font-medium text-slate-900 dark:text-slate-100">
                            {c.name}
                          </div>
                          <div className="text-xs font-mono text-slate-500 dark:text-slate-400 truncate max-w-[220px]">
                            {c.image} · {c.architecture}
                          </div>
                        </td>

                        <td className="py-3 px-3 whitespace-nowrap">
                          {isRunning ? (
                            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-700 dark:text-emerald-400">
                              <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                              <span>Em execução</span>
                            </span>
                          ) : isFrozen ? (
                            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-amber-700 dark:text-amber-400">
                              <PauseCircle className="w-3.5 h-3.5 shrink-0" />
                              <span>Pausado</span>
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-500 dark:text-slate-400">
                              <Square className="w-3 h-3 shrink-0" />
                              <span>Parado</span>
                            </span>
                          )}
                          <div className="text-[11px] text-slate-400 dark:text-slate-500 font-mono">
                            {c.autostart ? 'autostart' : 'manual'}
                          </div>
                        </td>

                        <td className="py-3 px-3 whitespace-nowrap">
                          <div className="space-y-1.5 min-w-[175px]">
                            <div className="flex items-center justify-between gap-2 text-xs font-mono tabular-nums">
                              <span className="text-slate-600 dark:text-slate-300">
                                CPU {(usage?.cpuPercent ?? 0).toFixed(1)}%
                              </span>
                              <span className="text-slate-400">/ {c.cpuLimit}</span>
                            </div>
                            <div className="flex items-center justify-between gap-2 text-xs font-mono tabular-nums">
                              <span className="text-slate-600 dark:text-slate-300">
                                RAM {formatBytes(usage?.memoryUsedBytes ?? 0)}
                              </span>
                              <span className="text-slate-400">/ {c.memoryLimit}</span>
                            </div>
                            <div className="h-1.5 w-full bg-slate-100 dark:bg-slate-800 rounded-full overflow-hidden">
                              <div
                                className={`h-full rounded-full transition-all ${
                                  ramPct > 85
                                    ? 'bg-rose-500'
                                    : ramPct > 65
                                      ? 'bg-amber-500'
                                      : 'bg-sky-500'
                                }`}
                                style={{ width: `${ramPct}%` }}
                              />
                            </div>
                          </div>
                        </td>

                        <td className="hidden lg:table-cell py-3 px-3">
                          <div className="space-y-1 max-w-[260px]">
                            <div className="flex items-center justify-between gap-2 text-xs font-mono tabular-nums">
                              <span className="text-slate-700 dark:text-slate-200">
                                {formatBytes(usage?.diskUsedBytes ?? 0)} / {c.diskQuota}
                              </span>
                              <span className="text-[11px] text-slate-400">
                                {c.backingStore} {c.filesystem}
                              </span>
                            </div>
                            {usage?.diskQuotaBytes && (
                              <div className="h-1.5 w-full bg-slate-100 dark:bg-slate-800 rounded-full overflow-hidden">
                                <div
                                  className={`h-full rounded-full ${
                                    diskPct > 85 ? 'bg-rose-500' : 'bg-emerald-500'
                                  }`}
                                  style={{ width: `${diskPct}%` }}
                                />
                              </div>
                            )}
                            <div
                              title={rootPath}
                              className="flex items-center gap-1 text-[11px] font-mono text-slate-500 dark:text-slate-400 truncate"
                            >
                              <FolderOpen className="w-3 h-3 shrink-0" />
                              <span className="truncate">{rootPath}</span>
                            </div>
                          </div>
                        </td>

                        <td className="hidden xl:table-cell py-3 px-3 whitespace-nowrap">
                          <div className="text-xs font-mono tabular-nums text-slate-700 dark:text-slate-200">
                            {c.ipv4 ?? 'DHCP / Sem IP'}
                          </div>
                          <div className="text-[11px] font-mono text-slate-500 dark:text-slate-400 truncate max-w-[175px]">
                            {c.bridge}
                            {c.gateway ? ` · GW ${c.gateway}` : ''}
                          </div>
                        </td>

                        <td className="py-3 pl-3 pr-4 text-right whitespace-nowrap">
                          {isConfirmDelete ? (
                            <div className="inline-flex items-center gap-1.5">
                              <button
                                type="button"
                                disabled={Boolean(busy)}
                                onClick={() => void handleConfirmDelete(c.name)}
                                className="px-2.5 py-1 text-xs font-medium text-white bg-rose-600 hover:bg-rose-500 rounded-md disabled:opacity-50"
                              >
                                {busy === 'delete' ? 'Removendo...' : 'Confirmar'}
                              </button>
                              <button
                                type="button"
                                disabled={Boolean(busy)}
                                onClick={() => setConfirmDeleteName(null)}
                                className="px-2.5 py-1 text-xs font-medium text-slate-600 dark:text-slate-300 bg-slate-100 dark:bg-slate-800 rounded-md"
                              >
                                Cancelar
                              </button>
                            </div>
                          ) : (
                            <div className="inline-flex items-center justify-end gap-1">
                              {permissions.containersPower && (
                                <>
                                  {isRunning ? (
                                    <>
                                      <button
                                        type="button"
                                        disabled={Boolean(busy)}
                                        onClick={() => void handleActionAndRefresh(() => onStop(c.name))}
                                        title="Parar contêiner"
                                        aria-label={`Parar ${c.name}`}
                                        className="p-1.5 text-slate-600 dark:text-slate-300 hover:text-rose-700 dark:hover:text-rose-400 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-md transition-colors disabled:opacity-40"
                                      >
                                        <Square className="w-3.5 h-3.5" />
                                      </button>
                                      <button
                                        type="button"
                                        disabled={Boolean(busy)}
                                        onClick={() => void handleActionAndRefresh(() => onRestart(c.name))}
                                        title="Reiniciar contêiner"
                                        aria-label={`Reiniciar ${c.name}`}
                                        className="p-1.5 text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-md transition-colors disabled:opacity-40"
                                      >
                                        <RotateCw
                                          className={`w-3.5 h-3.5 ${busy === 'restart' ? 'animate-spin' : ''}`}
                                        />
                                      </button>
                                    </>
                                  ) : (
                                    <button
                                      type="button"
                                      disabled={Boolean(busy)}
                                      onClick={() => void handleActionAndRefresh(() => onStart(c.name))}
                                      title="Iniciar contêiner"
                                      aria-label={`Iniciar ${c.name}`}
                                      className="p-1.5 text-emerald-700 dark:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-950/40 border border-slate-200 dark:border-slate-700 rounded-md transition-colors disabled:opacity-40"
                                    >
                                      <Play className="w-3.5 h-3.5" />
                                    </button>
                                  )}
                                </>
                              )}

                              {permissions.containersTerminal && (
                                <button
                                  type="button"
                                  onClick={() => onOpenTerminal(c)}
                                  title="Terminal (lxc-attach)"
                                  aria-label={`Abrir terminal de ${c.name}`}
                                  className={`p-1.5 border rounded-md transition-colors ${
                                    activeTerminalName === c.name
                                      ? 'text-sky-700 dark:text-sky-300 bg-sky-50 dark:bg-sky-950/50 border-sky-300 dark:border-sky-800'
                                      : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 border-slate-200 dark:border-slate-700'
                                  }`}
                                >
                                  <Terminal className="w-3.5 h-3.5" />
                                </button>
                              )}

                              {permissions.containersLogs && (
                                <button
                                  type="button"
                                  onClick={() => onOpenLogs(c)}
                                  title="Logs ao vivo"
                                  aria-label={`Ver logs de ${c.name}`}
                                  className={`p-1.5 border rounded-md transition-colors ${
                                    activeLogsName === c.name
                                      ? 'text-sky-700 dark:text-sky-300 bg-sky-50 dark:bg-sky-950/50 border-sky-300 dark:border-sky-800'
                                      : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 border-slate-200 dark:border-slate-700'
                                  }`}
                                >
                                  <FileText className="w-3.5 h-3.5" />
                                </button>
                              )}

                              {permissions.filesRead && (
                                <button
                                  type="button"
                                  onClick={() => onOpenFiles(c)}
                                  title="Enviar ou gerenciar arquivos"
                                  aria-label={`Arquivos de ${c.name}`}
                                  className="p-1.5 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-md transition-colors"
                                >
                                  <FolderUp className="w-3.5 h-3.5" />
                                </button>
                              )}

                              {permissions.containersConfig && (
                                <button
                                  type="button"
                                  onClick={() => onEditConfig(c)}
                                  title="Configurar recursos, rede e parâmetros LXC"
                                  aria-label={`Editar ${c.name}`}
                                  className="p-1.5 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-md transition-colors"
                                >
                                  <SlidersHorizontal className="w-3.5 h-3.5" />
                                </button>
                              )}

                              {canExpand && (
                                <button
                                  type="button"
                                  onClick={() => onExpandDisk(c)}
                                  title="Expandir disco virtual"
                                  aria-label={`Expandir disco de ${c.name}`}
                                  className="p-1.5 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-md transition-colors"
                                >
                                  <HardDrive className="w-3.5 h-3.5" />
                                </button>
                              )}

                              {permissions.containersDelete && (
                                <button
                                  type="button"
                                  onClick={() => setConfirmDeleteName(c.name)}
                                  title="Remover contêiner"
                                  aria-label={`Remover ${c.name}`}
                                  className="p-1.5 text-slate-500 dark:text-slate-400 hover:text-rose-700 dark:hover:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 border border-slate-200 dark:border-slate-700 rounded-md transition-colors"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              )}
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* SUBTAB 2: LXC CACHED IMAGES / TEMPLATES */}
      {subTab === 'images' && isGlobalAccess && (
        <div className="space-y-4">
          {permissions.containersCreate && (
            <form
              onSubmit={(e) => void handlePullImage(e)}
              className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 space-y-3"
            >
              <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3">
                <input
                  type="text"
                  value={pullDistro}
                  onChange={(e) => setPullDistro(e.target.value)}
                  placeholder="Distro (ex.: debian, ubuntu, alpine)"
                  aria-label="Distribuição LXC"
                  className="flex-1 px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                />
                <input
                  type="text"
                  value={pullRelease}
                  onChange={(e) => setPullRelease(e.target.value)}
                  placeholder="Versão (ex.: trixie, bookworm, noble, 3.20)"
                  aria-label="Versão da distribuição LXC"
                  className="flex-1 px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                />
                <select
                  value={pullArch}
                  onChange={(e) => setPullArch(e.target.value)}
                  aria-label="Arquitetura"
                  className="sm:w-32 px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg"
                >
                  <option value="amd64">amd64</option>
                  <option value="arm64">arm64</option>
                  <option value="i386">i386</option>
                  <option value="armhf">armhf</option>
                </select>
                <button
                  type="submit"
                  disabled={isPullingImage || !pullDistro.trim() || !pullRelease.trim()}
                  className="inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-lg transition-colors disabled:opacity-50 whitespace-nowrap shrink-0"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>{isPullingImage ? 'Baixando template...' : 'Baixar imagem (Cache)'}</span>
                </button>
              </div>

              {distros.length > 0 && (
                <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
                  <span>Atalhos:</span>
                  {distros.slice(0, 5).map((d) => (
                    <button
                      key={d.id}
                      type="button"
                      onClick={() => {
                        setPullDistro(d.distro);
                        setPullRelease(d.release);
                        setPullArch(d.arch);
                      }}
                      className="px-2 py-1 font-mono text-[11px] bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 rounded transition-colors"
                    >
                      {d.distro}:{d.release}
                    </button>
                  ))}
                </div>
              )}
            </form>
          )}

          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
            {images.length === 0 ? (
              <div className="px-6 py-10 text-center text-sm text-slate-500 dark:text-slate-400">
                Nenhuma imagem LXC em cache local (/var/cache/lxc/download).
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-900/80 text-xs font-medium text-slate-500 dark:text-slate-400">
                      <th scope="col" className="py-3 pl-4 pr-3">
                        Distro : Versão
                      </th>
                      <th scope="col" className="py-3 px-3">
                        Arquitetura · Variante
                      </th>
                      <th scope="col" className="hidden md:table-cell py-3 px-3">
                        Caminho em cache
                      </th>
                      <th scope="col" className="py-3 px-3 text-right">
                        Tamanho
                      </th>
                      <th scope="col" className="py-3 px-3 text-right">
                        Contêineres
                      </th>
                      <th scope="col" className="py-3 pl-3 pr-4 text-right">
                        Ação
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200 dark:divide-slate-800 text-sm">
                    {images.map((img) => {
                      const label = `${img.distro}:${img.release}`;
                      return (
                        <tr
                          key={img.id}
                          className="hover:bg-slate-50 dark:hover:bg-slate-800/40"
                        >
                          <td className="py-3 pl-4 pr-3 font-mono text-xs font-medium text-slate-900 dark:text-slate-100">
                            {label}
                          </td>
                          <td className="py-3 px-3 font-mono text-xs text-slate-500 dark:text-slate-400">
                            {img.arch} · {img.variant}
                          </td>
                          <td className="hidden md:table-cell py-3 px-3 font-mono text-[11px] text-slate-500 dark:text-slate-400 truncate max-w-[260px]">
                            {img.cachePath}
                          </td>
                          <td className="py-3 px-3 font-mono tabular-nums text-xs text-right text-slate-700 dark:text-slate-300">
                            {formatBytes(img.sizeBytes)}
                          </td>
                          <td className="py-3 px-3 font-mono tabular-nums text-xs text-right text-slate-600 dark:text-slate-300">
                            {img.inUseCount}
                          </td>
                          <td className="py-3 pl-3 pr-4 text-right whitespace-nowrap">
                            {permissions.containersCreate && (
                              <div className="inline-flex items-center justify-end gap-1.5">
                                <button
                                  type="button"
                                  disabled={updatingImageId === img.id || deletingImageId === img.id}
                                  onClick={() => void handleUpdateImage(img.id)}
                                  title="Baixar a versão mais recente deste template LXC"
                                  className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-md disabled:opacity-35"
                                >
                                  <RefreshCw
                                    className={`w-3 h-3 ${updatingImageId === img.id ? 'animate-spin' : ''}`}
                                  />
                                  <span>{updatingImageId === img.id ? 'Atualizando...' : 'Atualizar'}</span>
                                </button>
                                {onOpenCreateWithImage && (
                                  <button
                                    type="button"
                                    onClick={() => onOpenCreateWithImage(label)}
                                    title="Criar contêiner LXC com esta imagem (sem download)"
                                    className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-sky-700 dark:text-sky-300 bg-sky-50 dark:bg-sky-950/50 hover:bg-sky-100 dark:hover:bg-sky-950 border border-sky-200 dark:border-sky-800 rounded-md"
                                  >
                                    <Plus className="w-3 h-3" />
                                    <span>Criar</span>
                                  </button>
                                )}
                                <button
                                  type="button"
                                  disabled={deletingImageId === img.id || img.inUseCount > 0}
                                  onClick={() => void handleRemoveImage(img.id, label)}
                                  title={
                                    img.inUseCount > 0
                                      ? 'Imagem usada por contêineres LXC existentes'
                                      : 'Remover imagem do cache local'
                                  }
                                  className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-600 dark:text-slate-300 hover:text-rose-700 dark:hover:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 border border-slate-200 dark:border-slate-700 rounded-md disabled:opacity-35"
                                >
                                  <Trash2 className="w-3 h-3" />
                                  <span>{deletingImageId === img.id ? 'Removendo...' : 'Remover'}</span>
                                </button>
                              </div>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* SUBTAB 3: LXC STORAGE & DAEMON CONFIG */}
      {subTab === 'daemon' && isGlobalAccess && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <form
            onSubmit={(e) => void handleSaveDaemonConfig(e)}
            className="lg:col-span-7 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-5"
          >
            <div>
              <h2 className="font-display text-base font-semibold text-slate-900 dark:text-slate-100">
                Armazenamento Global e Daemon LXC
              </h2>
              <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                Configure o diretório raiz dos contêineres (<span className="font-mono">lxc.lxcpath</span>), rede bridge padrão e os parâmetros base aplicados em <span className="font-mono">/etc/lxc/</span>.
              </p>
            </div>

            {daemonConfig && daemonConfig.lxcPathTotalBytes !== null && (
              <div className="grid grid-cols-3 gap-3 p-3.5 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs">
                <div>
                  <div className="text-slate-500 dark:text-slate-400">Volume total</div>
                  <div className="mt-0.5 font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100">
                    {formatBytes(daemonConfig.lxcPathTotalBytes)}
                  </div>
                </div>
                <div>
                  <div className="text-slate-500 dark:text-slate-400">Usado</div>
                  <div className="mt-0.5 font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100">
                    {formatBytes(daemonConfig.lxcPathUsedBytes)}
                  </div>
                </div>
                <div>
                  <div className="text-slate-500 dark:text-slate-400">Livre</div>
                  <div className="mt-0.5 font-mono tabular-nums font-semibold text-emerald-700 dark:text-emerald-400">
                    {formatBytes(daemonConfig.lxcPathFreeBytes)}
                  </div>
                </div>
              </div>
            )}

            <div className="space-y-4">
              <div>
                <label
                  htmlFor="lxc-daemon-path"
                  className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                >
                  Diretório raiz dos contêineres LXC (lxc.lxcpath)
                </label>
                <input
                  id="lxc-daemon-path"
                  type="text"
                  disabled={!canManageDaemon}
                  value={lxcPath}
                  onChange={(e) => setLxcPath(e.target.value)}
                  placeholder="/var/lib/lxc"
                  className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600 disabled:opacity-60"
                />
                <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                  Ideal para armazenar os discos e rootfs dos LXCs em um HD/SSD secundário (ex.: /mnt/dados/lxc).
                </p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label
                    htmlFor="lxc-backing-store"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                  >
                    Backing Store padrão
                  </label>
                  <select
                    id="lxc-backing-store"
                    disabled={!canManageDaemon}
                    value={defaultBackingStore}
                    onChange={(e) => setDefaultBackingStore(e.target.value as BackingStoreType)}
                    className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg disabled:opacity-60"
                  >
                    <option value="loop">loop (Disco com cota)</option>
                    <option value="dir">dir (Pasta compartilhada)</option>
                    <option value="btrfs">btrfs (Subvolume)</option>
                    <option value="zfs">zfs</option>
                    <option value="lvm">lvm</option>
                  </select>
                </div>

                <div>
                  <label
                    htmlFor="lxc-default-fs"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                  >
                    Sistema de arquivos
                  </label>
                  <select
                    id="lxc-default-fs"
                    disabled={!canManageDaemon}
                    value={defaultFilesystem}
                    onChange={(e) => setDefaultFilesystem(e.target.value as ContainerFilesystem)}
                    className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg disabled:opacity-60"
                  >
                    <option value="ext4">ext4 (Padrão)</option>
                    <option value="xfs">xfs</option>
                    <option value="btrfs">btrfs</option>
                    <option value="dir">dir</option>
                  </select>
                </div>

                <div>
                  <label
                    htmlFor="lxc-default-disk"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                  >
                    Cota de disco padrão
                  </label>
                  <input
                    id="lxc-default-disk"
                    type="text"
                    disabled={!canManageDaemon}
                    value={defaultDiskQuota}
                    onChange={(e) => setDefaultDiskQuota(e.target.value)}
                    placeholder="10 GB"
                    className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg disabled:opacity-60"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label
                    htmlFor="lxc-default-bridge"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                  >
                    Bridge padrão (lxc.net.0.link)
                  </label>
                  <input
                    id="lxc-default-bridge"
                    type="text"
                    disabled={!canManageDaemon}
                    value={defaultBridge}
                    onChange={(e) => setDefaultBridge(e.target.value)}
                    placeholder="br0"
                    className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg disabled:opacity-60"
                  />
                </div>

                <div>
                  <label
                    htmlFor="lxc-default-nettype"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                  >
                    Tipo de interface
                  </label>
                  <select
                    id="lxc-default-nettype"
                    disabled={!canManageDaemon}
                    value={defaultNetType}
                    onChange={(e) => setDefaultNetType(e.target.value as LxcNetType)}
                    className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg disabled:opacity-60"
                  >
                    <option value="veth">veth (Bridge)</option>
                    <option value="macvlan">macvlan</option>
                    <option value="phys">phys</option>
                    <option value="empty">empty</option>
                    <option value="none">none</option>
                  </select>
                </div>

                <div>
                  <label
                    htmlFor="lxc-log-level"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                  >
                    Nível de log LXC
                  </label>
                  <select
                    id="lxc-log-level"
                    disabled={!canManageDaemon}
                    value={logLevel}
                    onChange={(e) => setLogLevel(e.target.value as LxcLogLevel)}
                    className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg disabled:opacity-60"
                  >
                    <option value="ERROR">ERROR</option>
                    <option value="WARN">WARN</option>
                    <option value="INFO">INFO</option>
                    <option value="NOTICE">NOTICE</option>
                    <option value="DEBUG">DEBUG</option>
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label
                    htmlFor="lxc-default-cpu"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                  >
                    vCPUs padrão
                  </label>
                  <input
                    id="lxc-default-cpu"
                    type="text"
                    disabled={!canManageDaemon}
                    value={defaultCpuLimit}
                    onChange={(e) => setDefaultCpuLimit(e.target.value)}
                    placeholder="1 vCPU"
                    className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg disabled:opacity-60"
                  />
                </div>

                <div>
                  <label
                    htmlFor="lxc-default-ram"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                  >
                    RAM padrão
                  </label>
                  <input
                    id="lxc-default-ram"
                    type="text"
                    disabled={!canManageDaemon}
                    value={defaultMemoryLimit}
                    onChange={(e) => setDefaultMemoryLimit(e.target.value)}
                    placeholder="512 MB"
                    className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg disabled:opacity-60"
                  />
                </div>

                <div>
                  <label
                    htmlFor="lxc-apparmor"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                  >
                    Perfil AppArmor
                  </label>
                  <input
                    id="lxc-apparmor"
                    type="text"
                    disabled={!canManageDaemon}
                    value={apparmorProfile}
                    onChange={(e) => setApparmorProfile(e.target.value)}
                    placeholder="generated"
                    className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg disabled:opacity-60"
                  />
                </div>
              </div>

              <div className="pt-1">
                <label className="inline-flex items-center gap-2.5 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    disabled={!canManageDaemon}
                    checked={defaultAutostart}
                    onChange={(e) => setDefaultAutostart(e.target.checked)}
                    className="w-4 h-4 rounded border-slate-300 text-sky-600"
                  />
                  <span className="text-xs text-slate-700 dark:text-slate-200">
                    Ativar <span className="font-mono">lxc.start.auto</span> por padrão ao criar novos contêineres LXC
                  </span>
                </label>
              </div>
            </div>

            {canManageDaemon ? (
              <div className="pt-2 flex justify-end">
                <button
                  type="submit"
                  disabled={isSavingDaemon}
                  className="px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-lg transition-colors disabled:opacity-50"
                >
                  {isSavingDaemon ? 'Salvando...' : 'Salvar configuração do LXC'}
                </button>
              </div>
            ) : (
              <p className="text-xs text-amber-700 dark:text-amber-400">
                Sua conta possui acesso somente leitura para a configuração global do daemon LXC.
              </p>
            )}
          </form>

          <div className="lg:col-span-5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 flex flex-col gap-3">
            <div>
              <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                Prévia de <span className="font-mono">/etc/lxc/lxc.conf</span> e{' '}
                <span className="font-mono">default.conf</span>
              </h3>
              <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                Diretivas extras já presentes nos arquivos do servidor são preservadas ao salvar.
              </p>
            </div>
            <pre className="flex-1 p-3.5 rounded-lg bg-slate-950 text-slate-100 border border-slate-800 font-mono text-xs overflow-auto leading-relaxed">
              {liveLxcConfPreview}
            </pre>
            <div className="text-[11px] text-slate-500 dark:text-slate-400 space-y-1">
              <div>
                Metadados e padrões do painel:{' '}
                <span className="font-mono text-slate-700 dark:text-slate-300">
                  /etc/gerenciador-lxc/lxc-daemon.json
                </span>
              </div>
              <div>
                Versão LXC detectada:{' '}
                <span className="font-mono text-slate-700 dark:text-slate-300">
                  {daemonConfig?.lxcVersion ?? 'Verificando'}
                </span>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
