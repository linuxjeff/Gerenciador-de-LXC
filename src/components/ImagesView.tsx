import {
  AlertTriangle,
  Box,
  CheckCircle2,
  Download,
  HardDriveDownload,
  Layers,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { type FormEvent, useCallback, useEffect, useMemo, useState } from 'react';
import { lxcClient } from '../services/lxcClient.ts';
import type {
  BatchImageUpdateItem,
  DockerImageInfo,
  LxcCachedImage,
  LxcDistroOption,
  UserPermissions,
} from '../types/lxc.ts';

interface ImagesViewProps {
  permissions: UserPermissions;
  distros: LxcDistroOption[];
  onCreateLxcWithImage: (imageRef: string) => void;
  onCreateDockerWithImage: (imageRef: string) => void;
  onImagesChanged?: () => void;
}

type EngineFilter = 'all' | 'lxc' | 'docker';

interface UnifiedImageRow {
  key: string;
  engine: 'lxc' | 'docker';
  id: string;
  name: string;
  secondaryMeta: string;
  detailPathOrId: string;
  sizeBytes: number;
  inUseCount: number;
  updatedAt: string;
  createRef: string;
  canUpdate: boolean;
}

const DOCKER_QUICK_PRESETS = [
  'nginx:alpine',
  'postgres:16-alpine',
  'redis:7-alpine',
  'mariadb:11',
  'caddy:2-alpine',
  'node:22-alpine',
];

function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return '—';
  if (bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val >= 100 || idx === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}

function formatDateTime(iso: string): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    year: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function ImagesView({
  permissions,
  distros,
  onCreateLxcWithImage,
  onCreateDockerWithImage,
  onImagesChanged,
}: ImagesViewProps) {
  const canViewLxc = permissions.containersView;
  const canViewDocker = permissions.dockerView;
  const canManageLxc = permissions.containersCreate;
  const canManageDocker = permissions.dockerManage;

  const [lxcImages, setLxcImages] = useState<LxcCachedImage[]>([]);
  const [dockerImages, setDockerImages] = useState<DockerImageInfo[]>([]);
  const [lxcDriverLabel, setLxcDriverLabel] = useState<string | null>(null);
  const [dockerDriverLabel, setDockerDriverLabel] = useState<string | null>(null);
  const [dockerDaemonRunning, setDockerDaemonRunning] = useState<boolean>(true);
  const [dockerDaemonMessage, setDockerDaemonMessage] = useState<string | null>(null);

  const [isLoading, setIsLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [batchResults, setBatchResults] = useState<BatchImageUpdateItem[] | null>(null);

  const [engineFilter, setEngineFilter] = useState<EngineFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');

  // LXC pull form
  const [lxcDistro, setLxcDistro] = useState('debian');
  const [lxcRelease, setLxcRelease] = useState('trixie');
  const [lxcArch, setLxcArch] = useState('amd64');
  const [isPullingLxc, setIsPullingLxc] = useState(false);

  // Docker pull form
  const [dockerPullInput, setDockerPullInput] = useState('');
  const [isPullingDocker, setIsPullingDocker] = useState(false);

  // Per-row & batch busy states
  const [updatingKey, setUpdatingKey] = useState<string | null>(null);
  const [deletingKey, setDeletingKey] = useState<string | null>(null);
  const [isUpdatingAll, setIsUpdatingAll] = useState(false);

  const loadAllImages = useCallback(
    async (silent = false) => {
      if (!silent) setIsLoading(true);
      setErrorMessage(null);
      const errors: string[] = [];

      const tasks: Promise<void>[] = [];

      if (canViewLxc) {
        tasks.push(
          lxcClient
            .getLxcOverview()
            .then((ov) => {
              setLxcImages(ov.images);
              setLxcDriverLabel(ov.driverLabel);
            })
            .catch((err) => {
              errors.push(
                err instanceof Error ? `LXC: ${err.message}` : 'Não foi possível carregar imagens LXC.'
              );
            })
        );
      }

      if (canViewDocker) {
        tasks.push(
          lxcClient
            .getDockerOverview()
            .then((ov) => {
              setDockerImages(ov.images);
              setDockerDriverLabel(ov.driverLabel);
              setDockerDaemonRunning(ov.daemonRunning);
              setDockerDaemonMessage(ov.daemonMessage);
            })
            .catch((err) => {
              errors.push(
                err instanceof Error
                  ? `Docker: ${err.message}`
                  : 'Não foi possível carregar imagens Docker.'
              );
            })
        );
      }

      await Promise.all(tasks);
      if (errors.length > 0) {
        setErrorMessage(errors.join(' · '));
      }
      if (!silent) setIsLoading(false);
    },
    [canViewLxc, canViewDocker]
  );

  useEffect(() => {
    void loadAllImages(false);
  }, [loadAllImages]);

  const unifiedRows = useMemo<UnifiedImageRow[]>(() => {
    const rows: UnifiedImageRow[] = [];

    for (const img of lxcImages) {
      const label = `${img.distro}:${img.release}`;
      rows.push({
        key: `lxc:${img.id}`,
        engine: 'lxc',
        id: img.id,
        name: label,
        secondaryMeta: `${img.arch} · ${img.variant}`,
        detailPathOrId: img.cachePath,
        sizeBytes: img.sizeBytes,
        inUseCount: img.inUseCount,
        updatedAt: img.cachedAt,
        createRef: label,
        canUpdate: true,
      });
    }

    for (const img of dockerImages) {
      const hasTag = img.repository !== '<none>' && img.tag !== '<none>';
      const label = hasTag ? `${img.repository}:${img.tag}` : img.id;
      rows.push({
        key: `docker:${img.id}:${label}`,
        engine: 'docker',
        id: img.id,
        name: label,
        secondaryMeta: hasTag ? `tag ${img.tag}` : 'sem tag',
        detailPathOrId: img.id,
        sizeBytes: img.sizeBytes,
        inUseCount: img.inUseCount,
        updatedAt: img.createdAt,
        createRef: label,
        canUpdate: hasTag,
      });
    }

    return rows;
  }, [lxcImages, dockerImages]);

  const filteredRows = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return unifiedRows.filter((row) => {
      if (engineFilter !== 'all' && row.engine !== engineFilter) return false;
      if (!q) return true;
      return (
        row.name.toLowerCase().includes(q) ||
        row.secondaryMeta.toLowerCase().includes(q) ||
        row.detailPathOrId.toLowerCase().includes(q) ||
        row.engine.includes(q)
      );
    });
  }, [unifiedRows, engineFilter, searchQuery]);

  const stats = useMemo(() => {
    const lxcBytes = lxcImages.reduce((acc, item) => acc + (item.sizeBytes || 0), 0);
    const dockerBytes = dockerImages.reduce((acc, item) => acc + (item.sizeBytes || 0), 0);
    return {
      totalCount: lxcImages.length + dockerImages.length,
      lxcCount: lxcImages.length,
      dockerCount: dockerImages.length,
      totalBytes: lxcBytes + dockerBytes,
      lxcBytes,
      dockerBytes,
    };
  }, [lxcImages, dockerImages]);

  const handlePullLxc = async (e: FormEvent) => {
    e.preventDefault();
    const d = lxcDistro.trim().toLowerCase();
    const r = lxcRelease.trim().toLowerCase();
    if (!d || !r) return;
    setIsPullingLxc(true);
    setErrorMessage(null);
    setFeedback(null);
    setBatchResults(null);
    try {
      const img = await lxcClient.pullLxcImage({
        distro: d,
        release: r,
        arch: lxcArch,
        variant: 'default',
      });
      setFeedback(
        `Template LXC "${img.distro}:${img.release}" (${img.arch}) salvo no cache local. Novos contêineres usarão esta cópia sem baixar novamente.`
      );
      await loadAllImages(true);
      onImagesChanged?.();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Erro ao baixar template LXC.');
    } finally {
      setIsPullingLxc(false);
    }
  };

  const handlePullDocker = async (e: FormEvent) => {
    e.preventDefault();
    const ref = dockerPullInput.trim();
    if (!ref) return;
    setIsPullingDocker(true);
    setErrorMessage(null);
    setFeedback(null);
    setBatchResults(null);
    try {
      const img = await lxcClient.pullDockerImage(ref);
      setDockerPullInput('');
      setFeedback(
        `Imagem Docker "${img.repository}:${img.tag}" baixada localmente. Ao criar contêineres com esta imagem o download será pulado.`
      );
      await loadAllImages(true);
      onImagesChanged?.();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Erro ao baixar imagem Docker.');
    } finally {
      setIsPullingDocker(false);
    }
  };

  const handleUpdateSingle = async (row: UnifiedImageRow) => {
    setUpdatingKey(row.key);
    setErrorMessage(null);
    setFeedback(null);
    setBatchResults(null);
    try {
      if (row.engine === 'lxc') {
        const res = await lxcClient.updateLxcImage(row.id);
        setFeedback(res.message);
      } else {
        const res = await lxcClient.updateDockerImage(row.name);
        setFeedback(res.message);
      }
      await loadAllImages(true);
      onImagesChanged?.();
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : `Erro ao atualizar imagem ${row.name}.`
      );
    } finally {
      setUpdatingKey(null);
    }
  };

  const handleUpdateAll = async () => {
    setIsUpdatingAll(true);
    setErrorMessage(null);
    setFeedback(null);
    setBatchResults(null);

    const runLxc =
      canManageLxc && lxcImages.length > 0 && (engineFilter === 'all' || engineFilter === 'lxc');
    const runDocker =
      canManageDocker &&
      dockerDaemonRunning &&
      dockerImages.length > 0 &&
      (engineFilter === 'all' || engineFilter === 'docker');

    const combinedResults: BatchImageUpdateItem[] = [];
    let updatedTotal = 0;
    let upToDateTotal = 0;
    let failedTotal = 0;
    const errors: string[] = [];

    try {
      if (runLxc) {
        try {
          const res = await lxcClient.updateAllLxcImages();
          updatedTotal += res.updatedCount;
          upToDateTotal += res.upToDateCount;
          failedTotal += res.failedCount;
          combinedResults.push(...res.results);
        } catch (err) {
          errors.push(
            err instanceof Error ? `LXC: ${err.message}` : 'Erro ao atualizar imagens LXC.'
          );
        }
      }

      if (runDocker) {
        try {
          const res = await lxcClient.updateAllDockerImages();
          updatedTotal += res.updatedCount;
          upToDateTotal += res.upToDateCount;
          failedTotal += res.failedCount;
          combinedResults.push(...res.results);
        } catch (err) {
          errors.push(
            err instanceof Error ? `Docker: ${err.message}` : 'Erro ao atualizar imagens Docker.'
          );
        }
      }

      if (errors.length > 0) {
        setErrorMessage(errors.join(' · '));
      }

      if (combinedResults.length > 0) {
        setBatchResults(combinedResults);
        setFeedback(
          `Atualização concluída: ${updatedTotal} atualizada(s), ${upToDateTotal} já atualizada(s)${
            failedTotal > 0 ? `, ${failedTotal} com falha` : ''
          }.`
        );
      } else if (errors.length === 0) {
        setFeedback('Nenhuma imagem elegível encontrada para atualizar.');
      }

      await loadAllImages(true);
      onImagesChanged?.();
    } finally {
      setIsUpdatingAll(false);
    }
  };

  const handleRemoveSingle = async (row: UnifiedImageRow) => {
    setDeletingKey(row.key);
    setErrorMessage(null);
    setFeedback(null);
    try {
      if (row.engine === 'lxc') {
        await lxcClient.removeLxcImage(row.id);
      } else {
        await lxcClient.removeDockerImage(row.id);
      }
      setFeedback(`Imagem "${row.name}" removida do armazenamento local.`);
      await loadAllImages(true);
      onImagesChanged?.();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Erro ao remover imagem.');
    } finally {
      setDeletingKey(null);
    }
  };

  const canRunUpdateAll =
    (canManageLxc && lxcImages.length > 0 && (engineFilter === 'all' || engineFilter === 'lxc')) ||
    (canManageDocker &&
      dockerDaemonRunning &&
      dockerImages.length > 0 &&
      (engineFilter === 'all' || engineFilter === 'docker'));

  const subtitleParts: string[] = [];
  if (canViewLxc && lxcDriverLabel) subtitleParts.push(`LXC: ${lxcDriverLabel}`);
  if (canViewDocker && dockerDriverLabel) subtitleParts.push(`Docker: ${dockerDriverLabel}`);

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-100">
            Imagens de Contêineres
          </h1>
          <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
            Baixe e atualize templates LXC e imagens Docker antecipadamente para pular o download na criação de contêineres.
          </p>
          {subtitleParts.length > 0 && (
            <p className="mt-0.5 text-xs font-mono text-slate-400 dark:text-slate-500">
              {subtitleParts.join(' · ')}
            </p>
          )}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => void loadAllImages(false)}
            disabled={isLoading || isUpdatingAll}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
            <span>Recarregar</span>
          </button>

          {(canManageLxc || canManageDocker) && (
            <button
              type="button"
              onClick={() => void handleUpdateAll()}
              disabled={!canRunUpdateAll || isUpdatingAll}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isUpdatingAll ? 'animate-spin' : ''}`} />
              <span>
                {isUpdatingAll
                  ? 'Atualizando imagens...'
                  : engineFilter === 'lxc'
                    ? 'Atualizar todas (LXC)'
                    : engineFilter === 'docker'
                      ? 'Atualizar todas (Docker)'
                      : 'Atualizar todas'}
              </span>
            </button>
          )}
        </div>
      </div>

      {/* Summary KPI strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl px-4 py-3.5">
          <div className="text-xs text-slate-500 dark:text-slate-400">Imagens prontas em cache</div>
          <div className="mt-1 flex items-baseline gap-2">
            <span className="font-mono text-xl font-bold tabular-nums text-slate-900 dark:text-slate-100">
              {stats.totalCount}
            </span>
            <span className="text-xs text-emerald-700 dark:text-emerald-400">criação rápida</span>
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl px-4 py-3.5">
          <div className="text-xs text-slate-500 dark:text-slate-400">Templates LXC</div>
          <div className="mt-1 flex items-baseline gap-2">
            <span className="font-mono text-xl font-bold tabular-nums text-slate-900 dark:text-slate-100">
              {stats.lxcCount}
            </span>
            <span className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
              {formatBytes(stats.lxcBytes)}
            </span>
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl px-4 py-3.5">
          <div className="text-xs text-slate-500 dark:text-slate-400">Imagens Docker</div>
          <div className="mt-1 flex items-baseline gap-2">
            <span className="font-mono text-xl font-bold tabular-nums text-slate-900 dark:text-slate-100">
              {stats.dockerCount}
            </span>
            <span className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
              {formatBytes(stats.dockerBytes)}
            </span>
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl px-4 py-3.5">
          <div className="text-xs text-slate-500 dark:text-slate-400">Espaço total em cache</div>
          <div className="mt-1 font-mono text-xl font-bold tabular-nums text-slate-900 dark:text-slate-100">
            {formatBytes(stats.totalBytes)}
          </div>
        </div>
      </div>

      {/* Docker daemon notice if unavailable */}
      {canViewDocker && !dockerDaemonRunning && (
        <div className="bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900 rounded-xl px-4 py-3 flex items-start gap-2.5 text-xs text-amber-800 dark:text-amber-300">
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
          <span>
            Docker indisponível neste servidor: {dockerDaemonMessage ?? 'serviço docker parado.'} As imagens LXC continuam disponíveis normalmente.
          </span>
        </div>
      )}

      {/* Feedback & Error banners */}
      {errorMessage && (
        <div className="px-4 py-3 text-sm text-rose-800 dark:text-rose-200 bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-900 rounded-lg flex items-center justify-between gap-3">
          <span>{errorMessage}</span>
          <button
            type="button"
            onClick={() => setErrorMessage(null)}
            className="p-1 text-rose-700 dark:text-rose-300"
            aria-label="Fechar aviso"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {feedback && (
        <div className="px-4 py-3 text-sm text-emerald-800 dark:text-emerald-200 bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-900 rounded-lg space-y-2">
          <div className="flex items-center justify-between gap-3">
            <span className="inline-flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              <span>{feedback}</span>
            </span>
            <button
              type="button"
              onClick={() => {
                setFeedback(null);
                setBatchResults(null);
              }}
              className="p-1 text-emerald-700 dark:text-emerald-300"
              aria-label="Fechar mensagem"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
          {batchResults && batchResults.length > 0 && (
            <ul className="pt-1 border-t border-emerald-200/70 dark:border-emerald-900/70 space-y-1 text-xs font-mono">
              {batchResults.map((item) => (
                <li
                  key={`${item.engine}-${item.id}-${item.label}`}
                  className={
                    item.ok
                      ? 'text-emerald-800 dark:text-emerald-300'
                      : 'text-rose-700 dark:text-rose-300'
                  }
                >
                  [{item.engine.toUpperCase()}] {item.label}: {item.message}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* Dual Download Forms (LXC & Docker) */}
      {(canManageLxc || (canManageDocker && dockerDaemonRunning)) && (
        <div
          className={`grid grid-cols-1 ${
            canManageLxc && canManageDocker && dockerDaemonRunning ? 'xl:grid-cols-2' : ''
          } gap-4`}
        >
          {canManageLxc && (
            <form
              onSubmit={(e) => void handlePullLxc(e)}
              className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 space-y-3"
            >
              <div className="flex items-center gap-2">
                <Box className="w-4 h-4 text-sky-600 dark:text-sky-400 shrink-0" />
                <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Baixar template LXC para o cache local
                </h2>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5">
                <input
                  type="text"
                  value={lxcDistro}
                  onChange={(e) => setLxcDistro(e.target.value)}
                  placeholder="Distro (ex.: debian)"
                  aria-label="Distribuição LXC"
                  className="sm:col-span-4 px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                />
                <input
                  type="text"
                  value={lxcRelease}
                  onChange={(e) => setLxcRelease(e.target.value)}
                  placeholder="Versão (ex.: trixie)"
                  aria-label="Versão da distribuição LXC"
                  className="sm:col-span-4 px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                />
                <select
                  value={lxcArch}
                  onChange={(e) => setLxcArch(e.target.value)}
                  aria-label="Arquitetura LXC"
                  className="sm:col-span-4 px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg"
                >
                  <option value="amd64">amd64</option>
                  <option value="arm64">arm64</option>
                  <option value="i386">i386</option>
                  <option value="armhf">armhf</option>
                </select>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  {(distros.length > 0
                    ? distros.slice(0, 4)
                    : [
                        { id: 'debian:trixie', distro: 'debian', release: 'trixie', arch: 'amd64' },
                        { id: 'debian:bookworm', distro: 'debian', release: 'bookworm', arch: 'amd64' },
                        { id: 'ubuntu:noble', distro: 'ubuntu', release: 'noble', arch: 'amd64' },
                        { id: 'alpine:3.20', distro: 'alpine', release: '3.20', arch: 'amd64' },
                      ]
                  ).map((d) => (
                    <button
                      key={d.id}
                      type="button"
                      onClick={() => {
                        setLxcDistro(d.distro);
                        setLxcRelease(d.release);
                        setLxcArch(d.arch);
                      }}
                      className="px-2 py-1 font-mono text-[11px] bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 rounded transition-colors"
                    >
                      {d.distro}:{d.release}
                    </button>
                  ))}
                </div>

                <button
                  type="submit"
                  disabled={isPullingLxc || !lxcDistro.trim() || !lxcRelease.trim()}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-lg transition-colors disabled:opacity-50 whitespace-nowrap shrink-0"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>{isPullingLxc ? 'Baixando LXC...' : 'Baixar LXC'}</span>
                </button>
              </div>
            </form>
          )}

          {canManageDocker && dockerDaemonRunning && (
            <form
              onSubmit={(e) => void handlePullDocker(e)}
              className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 space-y-3"
            >
              <div className="flex items-center gap-2">
                <Layers className="w-4 h-4 text-indigo-600 dark:text-indigo-400 shrink-0" />
                <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Baixar imagem Docker (Pull)
                </h2>
              </div>

              <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5">
                <input
                  type="text"
                  value={dockerPullInput}
                  onChange={(e) => setDockerPullInput(e.target.value)}
                  placeholder="repositório:tag (ex.: nginx:alpine, postgres:16-alpine)"
                  aria-label="Imagem Docker para baixar"
                  className="flex-1 px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                />
                <button
                  type="submit"
                  disabled={isPullingDocker || !dockerPullInput.trim()}
                  className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-lg transition-colors disabled:opacity-50 whitespace-nowrap shrink-0"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>{isPullingDocker ? 'Baixando Docker...' : 'Baixar Docker'}</span>
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {DOCKER_QUICK_PRESETS.map((ref) => (
                  <button
                    key={ref}
                    type="button"
                    onClick={() => setDockerPullInput(ref)}
                    className="px-2 py-1 font-mono text-[11px] bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 rounded transition-colors"
                  >
                    {ref}
                  </button>
                ))}
              </div>
            </form>
          )}
        </div>
      )}

      {/* Filter bar */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="inline-flex items-center p-1 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg w-fit">
          {(
            [
              { id: 'all', label: `Todas (${stats.totalCount})`, show: true },
              { id: 'lxc', label: `LXC (${stats.lxcCount})`, show: canViewLxc },
              { id: 'docker', label: `Docker (${stats.dockerCount})`, show: canViewDocker },
            ] as const
          )
            .filter((item) => item.show)
            .map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setEngineFilter(tab.id)}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                  engineFilter === tab.id
                    ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                }`}
              >
                {tab.label}
              </button>
            ))}
        </div>

        <div className="relative flex-1 sm:max-w-xs">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Filtrar imagem, distro ou tag..."
            className="w-full pl-9 pr-3 py-1.5 text-sm bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
          />
        </div>
      </div>

      {/* Unified Images Table */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
        {isLoading ? (
          <div className="px-6 py-12 text-center text-sm text-slate-500 dark:text-slate-400">
            Carregando imagens locais LXC e Docker...
          </div>
        ) : filteredRows.length === 0 ? (
          <div className="px-6 py-12 text-center">
            <HardDriveDownload className="w-8 h-8 text-slate-300 dark:text-slate-700 mx-auto" />
            <p className="mt-3 text-sm font-medium text-slate-700 dark:text-slate-200">
              Nenhuma imagem local encontrada
            </p>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              Use os formulários acima para baixar templates LXC ou imagens Docker antes de criar novos contêineres.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-900/80 text-xs font-medium text-slate-500 dark:text-slate-400">
                  <th scope="col" className="py-3 pl-4 pr-3 whitespace-nowrap">
                    Motor
                  </th>
                  <th scope="col" className="py-3 px-3 whitespace-nowrap">
                    Imagem / Template
                  </th>
                  <th scope="col" className="hidden md:table-cell py-3 px-3 whitespace-nowrap">
                    Detalhes
                  </th>
                  <th scope="col" className="py-3 px-3 text-right whitespace-nowrap">
                    Tamanho
                  </th>
                  <th scope="col" className="py-3 px-3 text-right whitespace-nowrap">
                    Em uso
                  </th>
                  <th scope="col" className="hidden lg:table-cell py-3 px-3 whitespace-nowrap">
                    Última atualização
                  </th>
                  <th scope="col" className="py-3 pl-3 pr-4 text-right whitespace-nowrap">
                    Ações
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 dark:divide-slate-800 text-sm">
                {filteredRows.map((row) => {
                  const isLxc = row.engine === 'lxc';
                  const canMutate = isLxc
                    ? canManageLxc
                    : canManageDocker && dockerDaemonRunning;
                  const isUpdating = updatingKey === row.key;
                  const isDeleting = deletingKey === row.key;

                  return (
                    <tr
                      key={row.key}
                      className="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors"
                    >
                      <td className="py-3 pl-4 pr-3 whitespace-nowrap">
                        <span
                          className={`inline-flex items-center gap-1.5 text-xs font-semibold ${
                            isLxc
                              ? 'text-sky-700 dark:text-sky-400'
                              : 'text-indigo-700 dark:text-indigo-400'
                          }`}
                        >
                          {isLxc ? (
                            <Box className="w-3.5 h-3.5 shrink-0" />
                          ) : (
                            <Layers className="w-3.5 h-3.5 shrink-0" />
                          )}
                          <span>{isLxc ? 'LXC' : 'Docker'}</span>
                        </span>
                      </td>

                      <td className="py-3 px-3">
                        <div className="font-mono text-xs font-medium text-slate-900 dark:text-slate-100">
                          {row.name}
                        </div>
                        <div
                          title={row.detailPathOrId}
                          className="text-[11px] font-mono text-slate-400 dark:text-slate-500 truncate max-w-[240px]"
                        >
                          {row.detailPathOrId}
                        </div>
                      </td>

                      <td className="hidden md:table-cell py-3 px-3 font-mono text-xs text-slate-500 dark:text-slate-400 whitespace-nowrap">
                        {row.secondaryMeta}
                      </td>

                      <td className="py-3 px-3 font-mono tabular-nums text-xs text-right text-slate-700 dark:text-slate-300 whitespace-nowrap">
                        {formatBytes(row.sizeBytes)}
                      </td>

                      <td className="py-3 px-3 font-mono tabular-nums text-xs text-right text-slate-600 dark:text-slate-300 whitespace-nowrap">
                        {row.inUseCount}
                      </td>

                      <td className="hidden lg:table-cell py-3 px-3 font-mono tabular-nums text-xs text-slate-500 dark:text-slate-400 whitespace-nowrap">
                        {formatDateTime(row.updatedAt)}
                      </td>

                      <td className="py-3 pl-3 pr-4 text-right whitespace-nowrap">
                        <div className="inline-flex items-center justify-end gap-1.5">
                          {canMutate && row.canUpdate && (
                            <button
                              type="button"
                              disabled={isUpdating || isDeleting || isUpdatingAll}
                              onClick={() => void handleUpdateSingle(row)}
                              title="Baixar a versão mais recente desta imagem"
                              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-md transition-colors disabled:opacity-40"
                            >
                              <RefreshCw
                                className={`w-3 h-3 ${isUpdating ? 'animate-spin' : ''}`}
                              />
                              <span>{isUpdating ? 'Atualizando...' : 'Atualizar'}</span>
                            </button>
                          )}

                          {canMutate && row.canUpdate && (
                            <button
                              type="button"
                              disabled={isUpdating || isDeleting || isUpdatingAll}
                              onClick={() =>
                                isLxc
                                  ? onCreateLxcWithImage(row.createRef)
                                  : onCreateDockerWithImage(row.createRef)
                              }
                              title="Criar novo contêiner usando esta imagem já baixada (pula download)"
                              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-sky-700 dark:text-sky-300 bg-sky-50 dark:bg-sky-950/50 hover:bg-sky-100 dark:hover:bg-sky-950 border border-sky-200 dark:border-sky-800 rounded-md transition-colors disabled:opacity-40"
                            >
                              <Plus className="w-3 h-3" />
                              <span className="hidden sm:inline">Criar contêiner</span>
                            </button>
                          )}

                          {canMutate && (
                            <button
                              type="button"
                              disabled={isDeleting || isUpdating || isUpdatingAll || row.inUseCount > 0}
                              onClick={() => void handleRemoveSingle(row)}
                              title={
                                row.inUseCount > 0
                                  ? 'Imagem referenciada por contêineres existentes'
                                  : 'Remover imagem do armazenamento local'
                              }
                              className="p-1.5 text-slate-500 dark:text-slate-400 hover:text-rose-700 dark:hover:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 border border-slate-200 dark:border-slate-700 rounded-md transition-colors disabled:opacity-35"
                              aria-label={`Remover ${row.name}`}
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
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
  );
}
