import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  Download,
  FileText,
  FolderOpen,
  HardDrive,
  Layers,
  Pause,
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
  CreateDockerContainerPayload,
  DockerContainer,
  DockerOverviewResponse,
  UpdateDockerContainerPayload,
  UserPermissions,
} from '../types/lxc.ts';
import { copyToClipboard } from '../utils/clipboard.ts';
import { ContainerLogsDrawer } from './ContainerLogsDrawer.tsx';
import { ContainerTerminalDrawer } from './ContainerTerminalDrawer.tsx';
import { DockerContainerModal } from './DockerContainerModal.tsx';

interface DockerViewProps {
  permissions: UserPermissions;
  initialCreateImage?: string | null;
  onConsumeInitialCreateImage?: () => void;
  onOpenImagesTab?: () => void;
}

type DockerSubTab = 'containers' | 'images' | 'daemon';
type DockerStatusFilter = 'ALL' | 'RUNNING' | 'STOPPED';

function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return '--';
  if (bytes === 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function parseCurrentQuotaGb(quota: string): number {
  const match = quota.match(/^([0-9]+)\s*g/i);
  return match ? Number(match[1]) : 10;
}

export function DockerView({
  permissions,
  initialCreateImage = null,
  onConsumeInitialCreateImage,
  onOpenImagesTab,
}: DockerViewProps) {
  const [subTab, setSubTab] = useState<DockerSubTab>('containers');
  const [overview, setOverview] = useState<DockerOverviewResponse | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [feedbackMessage, setFeedbackMessage] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<DockerStatusFilter>('ALL');
  const [busyMap, setBusyMap] = useState<Record<string, string>>({});

  // Create/Edit Modal
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editingContainer, setEditingContainer] = useState<DockerContainer | null>(null);
  const [preselectedImage, setPreselectedImage] = useState<string | null>(null);
  const [isSubmittingModal, setIsSubmittingModal] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);

  // Expand Disk Modal
  const [expandTarget, setExpandTarget] = useState<DockerContainer | null>(null);
  const [expandGb, setExpandGb] = useState('20');
  const [isExpanding, setIsExpanding] = useState(false);
  const [expandError, setExpandError] = useState<string | null>(null);

  // Inline Delete Confirmation
  const [confirmDeleteName, setConfirmDeleteName] = useState<string | null>(null);
  const [removeDataOnDelete, setRemoveDataOnDelete] = useState(false);

  // Drawers
  const [logsName, setLogsName] = useState<string | null>(null);
  const [terminalName, setTerminalName] = useState<string | null>(null);

  // Image Pull & Update
  const [pullImageInput, setPullImageInput] = useState('');
  const [isPullingImage, setIsPullingImage] = useState(false);
  const [updatingImageRef, setUpdatingImageRef] = useState<string | null>(null);
  const [deletingImageId, setDeletingImageId] = useState<string | null>(null);

  // Daemon Config Form
  const [daemonDataRoot, setDaemonDataRoot] = useState('/var/lib/docker');
  const [daemonDefaultBaseDir, setDaemonDefaultBaseDir] = useState('/srv/docker/containers');
  const [daemonStorageDriver, setDaemonStorageDriver] = useState('overlay2');
  const [daemonLogMaxSize, setDaemonLogMaxSize] = useState('10m');
  const [daemonLogMaxFile, setDaemonLogMaxFile] = useState('3');
  const [daemonLiveRestore, setDaemonLiveRestore] = useState(true);
  const [daemonRestartOnSave, setDaemonRestartOnSave] = useState(false);
  const [isSavingDaemon, setIsSavingDaemon] = useState(false);

  const [copiedCmd, setCopiedCmd] = useState(false);

  const loadOverview = useCallback(async (silent = false) => {
    if (!silent) setIsLoading(true);
    setErrorMessage(null);
    try {
      const data = await lxcClient.getDockerOverview();
      setOverview(data);
      setDaemonDataRoot(data.daemonConfig.dataRoot);
      setDaemonDefaultBaseDir(data.daemonConfig.defaultDataBaseDir);
      setDaemonStorageDriver(data.daemonConfig.storageDriver);
      setDaemonLogMaxSize(data.daemonConfig.logMaxSize);
      setDaemonLogMaxFile(data.daemonConfig.logMaxFile);
      setDaemonLiveRestore(data.daemonConfig.liveRestore);
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : 'Erro ao consultar o ambiente Docker.'
      );
    } finally {
      if (!silent) setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadOverview(false);
  }, [loadOverview]);

  useEffect(() => {
    if (!initialCreateImage || !permissions.dockerManage) return;
    setSubTab('containers');
    setEditingContainer(null);
    setPreselectedImage(initialCreateImage);
    setModalError(null);
    setIsModalOpen(true);
    onConsumeInitialCreateImage?.();
  }, [initialCreateImage, permissions.dockerManage, onConsumeInitialCreateImage]);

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
        c.dataPath.toLowerCase().includes(q) ||
        (c.ipv4 ?? '').toLowerCase().includes(q)
      );
    });
  }, [containers, searchQuery, statusFilter]);

  const summary = useMemo(() => {
    const total = containers.length;
    const running = containers.filter((c) => c.state === 'RUNNING').length;
    const stopped = total - running;
    const totalCpu = containers.reduce((acc, c) => acc + (c.usage.cpuPercent || 0), 0);
    const totalRam = containers.reduce((acc, c) => acc + (c.usage.memoryUsedBytes || 0), 0);
    const totalDisk = containers.reduce((acc, c) => acc + (c.usage.diskUsedBytes || 0), 0);
    return {
      total,
      running,
      stopped,
      totalCpu: Math.round(totalCpu * 10) / 10,
      totalRam,
      totalDisk,
    };
  }, [containers]);

  const runPower = async (
    name: string,
    action: 'start' | 'stop' | 'restart' | 'pause' | 'unpause'
  ) => {
    setBusyMap((prev) => ({ ...prev, [name]: action }));
    setErrorMessage(null);
    setFeedbackMessage(null);
    try {
      await lxcClient.dockerPowerAction(name, action);
      await loadOverview(true);
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : `Falha ao executar "${action}" em "${name}".`
      );
    } finally {
      setBusyMap((prev) => {
        const next = { ...prev };
        delete next[name];
        return next;
      });
    }
  };

  const handleDelete = async (name: string) => {
    setBusyMap((prev) => ({ ...prev, [name]: 'delete' }));
    setErrorMessage(null);
    setFeedbackMessage(null);
    try {
      await lxcClient.deleteDockerContainer(name, removeDataOnDelete);
      if (logsName === name) setLogsName(null);
      if (terminalName === name) setTerminalName(null);
      setConfirmDeleteName(null);
      setRemoveDataOnDelete(false);
      setFeedbackMessage(
        `Contêiner "${name}" removido${removeDataOnDelete ? ' junto com a pasta de dados' : ' (pasta de dados preservada)'}.`
      );
      await loadOverview(true);
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : `Erro ao remover contêiner "${name}".`
      );
    } finally {
      setBusyMap((prev) => {
        const next = { ...prev };
        delete next[name];
        return next;
      });
    }
  };

  const handleCreateSubmit = async (payload: CreateDockerContainerPayload) => {
    setIsSubmittingModal(true);
    setModalError(null);
    try {
      const created = await lxcClient.createDockerContainer(payload);
      setIsModalOpen(false);
      setEditingContainer(null);
      setFeedbackMessage(
        `Contêiner Docker "${created.name}" criado (dados em ${created.dataPath} · cota ${created.diskQuota}).`
      );
      await loadOverview(true);
    } catch (error) {
      setModalError(error instanceof Error ? error.message : 'Erro ao criar contêiner Docker.');
    } finally {
      setIsSubmittingModal(false);
    }
  };

  const handleUpdateSubmit = async (name: string, payload: UpdateDockerContainerPayload) => {
    setIsSubmittingModal(true);
    setModalError(null);
    try {
      const updated = await lxcClient.updateDockerContainer(name, payload);
      setIsModalOpen(false);
      setEditingContainer(null);
      setFeedbackMessage(`Configurações de "${updated.name}" atualizadas com sucesso.`);
      await loadOverview(true);
    } catch (error) {
      setModalError(
        error instanceof Error ? error.message : 'Erro ao atualizar contêiner Docker.'
      );
    } finally {
      setIsSubmittingModal(false);
    }
  };

  const handleExpandDiskSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!expandTarget) return;
    setIsExpanding(true);
    setExpandError(null);
    try {
      const sizeNum = Number(expandGb);
      const updated = await lxcClient.expandDockerDisk(expandTarget.name, sizeNum);
      setExpandTarget(null);
      setFeedbackMessage(
        `Cota de disco de "${updated.name}" expandida para ${updated.diskQuota}.`
      );
      await loadOverview(true);
    } catch (error) {
      setExpandError(error instanceof Error ? error.message : 'Erro ao expandir disco.');
    } finally {
      setIsExpanding(false);
    }
  };

  const handlePullImage = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!pullImageInput.trim()) return;
    setIsPullingImage(true);
    setErrorMessage(null);
    setFeedbackMessage(null);
    try {
      const pulled = await lxcClient.pullDockerImage(pullImageInput.trim());
      setPullImageInput('');
      setFeedbackMessage(`Imagem "${pulled.repository}:${pulled.tag}" disponível localmente.`);
      await loadOverview(true);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : 'Erro ao baixar imagem.');
    } finally {
      setIsPullingImage(false);
    }
  };

  const handleUpdateImage = async (ref: string) => {
    setUpdatingImageRef(ref);
    setErrorMessage(null);
    setFeedbackMessage(null);
    try {
      const result = await lxcClient.updateDockerImage(ref);
      setFeedbackMessage(result.message);
      await loadOverview(true);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : 'Erro ao atualizar imagem.');
    } finally {
      setUpdatingImageRef(null);
    }
  };

  const handleRemoveImage = async (id: string, label: string) => {
    setDeletingImageId(id);
    setErrorMessage(null);
    setFeedbackMessage(null);
    try {
      await lxcClient.removeDockerImage(id);
      setFeedbackMessage(`Imagem "${label}" removida.`);
      await loadOverview(true);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : 'Erro ao remover imagem.');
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
      const result = await lxcClient.updateDockerDaemonConfig({
        dataRoot: daemonDataRoot.trim(),
        defaultDataBaseDir: daemonDefaultBaseDir.trim(),
        storageDriver: daemonStorageDriver,
        logMaxSize: daemonLogMaxSize.trim(),
        logMaxFile: daemonLogMaxFile.trim(),
        liveRestore: daemonLiveRestore,
        restartDaemon: daemonRestartOnSave,
      });
      setFeedbackMessage(
        result.warning
          ? `Configuração salva. Aviso: ${result.warning}`
          : result.restarted
            ? 'Configuração do daemon Docker salva e serviço reiniciado.'
            : 'Configuração de armazenamento e daemon Docker salva com sucesso.'
      );
      await loadOverview(true);
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : 'Erro ao salvar configuração do daemon Docker.'
      );
    } finally {
      setIsSavingDaemon(false);
    }
  };

  const logsContainer = useMemo(
    () => containers.find((c) => c.name === logsName) ?? null,
    [containers, logsName]
  );

  const terminalContainer = useMemo(
    () => containers.find((c) => c.name === terminalName) ?? null,
    [containers, terminalName]
  );

  const liveDaemonJsonPreview = useMemo(() => {
    return JSON.stringify(
      {
        'data-root': daemonDataRoot.trim() || '/var/lib/docker',
        'storage-driver': daemonStorageDriver,
        'live-restore': daemonLiveRestore,
        'log-driver': 'json-file',
        'log-opts': {
          'max-size': daemonLogMaxSize.trim() || '10m',
          'max-file': daemonLogMaxFile.trim() || '3',
        },
      },
      null,
      2
    );
  }, [
    daemonDataRoot,
    daemonStorageDriver,
    daemonLiveRestore,
    daemonLogMaxSize,
    daemonLogMaxFile,
  ]);

  const installCommand =
    'sudo apt update && sudo apt install -y docker.io docker-compose-v2 && sudo systemctl enable --now docker';

  const copyInstallCommand = async () => {
    const ok = await copyToClipboard(installCommand);
    if (ok) {
      setCopiedCmd(true);
      setTimeout(() => setCopiedCmd(false), 2000);
    }
  };

  return (
    <div className="space-y-6">
      {/* Header & Summary */}
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-100">
            Contêineres Docker
          </h1>
          <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
            {overview?.driverLabel ?? 'Consultando Docker Engine...'}
            {daemonConfig ? ` · data-root: ${daemonConfig.dataRoot}` : ''}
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

          {permissions.dockerManage && overview?.daemonRunning && (
            <button
              type="button"
              onClick={() => {
                setEditingContainer(null);
                setModalError(null);
                setIsModalOpen(true);
              }}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Novo Contêiner Docker</span>
            </button>
          )}
        </div>
      </div>

      {/* Docker Unavailable Banner (Debian server without docker.io installed yet) */}
      {overview && !overview.daemonRunning && (
        <div className="bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900 rounded-xl p-5 space-y-3">
          <div className="flex items-start gap-3">
            <AlertTriangle className="w-5 h-5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
            <div className="min-w-0 flex-1">
              <h2 className="text-sm font-semibold text-amber-950 dark:text-amber-100">
                Docker Engine não está ativo neste servidor
              </h2>
              <p className="mt-1 text-xs text-amber-900/90 dark:text-amber-200/90 leading-relaxed">
                {overview.daemonMessage ||
                  'O pacote .deb mantém o Docker opcional para preservar servidores leves. Instale ou ative o serviço para começar a gerenciar contêineres Docker.'}
              </p>
            </div>
          </div>
          <div className="flex items-center justify-between gap-3 bg-slate-950 text-slate-100 rounded-lg px-3.5 py-2.5 font-mono text-xs overflow-x-auto">
            <code className="whitespace-nowrap">{installCommand}</code>
            <button
              type="button"
              onClick={copyInstallCommand}
              className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-sans font-medium text-slate-200 bg-slate-800 hover:bg-slate-700 rounded shrink-0"
            >
              {copiedCmd ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
              <span>{copiedCmd ? 'Copiado' : 'Copiar'}</span>
            </button>
          </div>
        </div>
      )}

      {/* Compact Metric Strip */}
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
          <div className="text-xs text-slate-500 dark:text-slate-400">RAM em uso (Docker)</div>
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

      {/* Sub-navigation tabs */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 dark:border-slate-800 pb-3">
        <div
          role="tablist"
          aria-label="Seções do gerenciador Docker"
          className="inline-flex items-center gap-1 p-1 bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg"
        >
          {(
            [
              { id: 'containers', label: `Contêineres (${containers.length})`, icon: Layers },
              { id: 'images', label: `Imagens (${images.length})`, icon: Download },
              { id: 'daemon', label: 'Armazenamento e Daemon', icon: Settings2 },
            ] as const
          ).map((item) => {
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
                aria-label="Buscar contêineres Docker"
                className="w-full pl-8 pr-3 py-1.5 text-xs bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
              />
            </div>

            <div
              role="group"
              aria-label="Filtrar contêineres Docker por estado"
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

      {/* SUBTAB 1: CONTAINERS TABLE */}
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
                Nenhum contêiner Docker encontrado
              </h2>
              <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
                Crie seu primeiro contêiner Docker configurando local de dados, cota de disco e limites de recursos.
              </p>
              {permissions.dockerManage && overview?.daemonRunning && (
                <button
                  type="button"
                  onClick={() => {
                    setEditingContainer(null);
                    setModalError(null);
                    setIsModalOpen(true);
                  }}
                  className="mt-4 inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-lg"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Criar primeiro contêiner Docker</span>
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
                      Rede & Portas
                    </th>
                    <th scope="col" className="py-3 pl-3 pr-4 text-right whitespace-nowrap">
                      Ações
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 dark:divide-slate-800 text-sm">
                  {filteredContainers.map((c) => {
                    const busy = busyMap[c.name];
                    const isRunning = c.state === 'RUNNING';
                    const isPaused = c.state === 'PAUSED';
                    const isConfirmDelete = confirmDeleteName === c.name;
                    const ramPct =
                      c.usage.memoryPercent !== null
                        ? Math.min(100, Math.max(0, c.usage.memoryPercent))
                        : 0;
                    const diskPct =
                      c.usage.diskQuotaBytes && c.usage.diskQuotaBytes > 0
                        ? Math.min(100, Math.round((c.usage.diskUsedBytes / c.usage.diskQuotaBytes) * 100))
                        : 0;

                    return (
                      <tr
                        key={c.id}
                        className="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors"
                      >
                        <td className="py-3 pl-4 pr-3">
                          <div className="font-medium text-slate-900 dark:text-slate-100">
                            {c.name}
                          </div>
                          <div className="text-xs font-mono text-slate-500 dark:text-slate-400 truncate max-w-[220px]">
                            {c.image}
                          </div>
                        </td>

                        <td className="py-3 px-3 whitespace-nowrap">
                          {isRunning ? (
                            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-700 dark:text-emerald-400">
                              <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                              <span>Em execução</span>
                            </span>
                          ) : isPaused ? (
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
                            {c.restartPolicy}
                          </div>
                        </td>

                        <td className="py-3 px-3 whitespace-nowrap">
                          <div className="space-y-1.5 min-w-[175px]">
                            <div className="flex items-center justify-between gap-2 text-xs font-mono tabular-nums">
                              <span className="text-slate-600 dark:text-slate-300">
                                CPU {c.usage.cpuPercent.toFixed(1)}%
                              </span>
                              <span className="text-slate-400">/ {c.cpuLimit}</span>
                            </div>
                            <div className="flex items-center justify-between gap-2 text-xs font-mono tabular-nums">
                              <span className="text-slate-600 dark:text-slate-300">
                                RAM {formatBytes(c.usage.memoryUsedBytes)}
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
                                {formatBytes(c.usage.diskUsedBytes)} / {c.diskQuota}
                              </span>
                              <span className="text-[11px] text-slate-400">
                                {c.diskQuotaMode === 'loop-volume'
                                  ? 'loop ext4'
                                  : c.diskQuotaMode === 'storage-opt'
                                    ? 'storage-opt'
                                    : 'sem cota'}
                              </span>
                            </div>
                            {c.usage.diskQuotaBytes && (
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
                              title={`${c.dataPath} → ${c.dataMountTarget}`}
                              className="flex items-center gap-1 text-[11px] font-mono text-slate-500 dark:text-slate-400 truncate"
                            >
                              <FolderOpen className="w-3 h-3 shrink-0" />
                              <span className="truncate">{c.dataPath}</span>
                            </div>
                          </div>
                        </td>

                        <td className="hidden xl:table-cell py-3 px-3 whitespace-nowrap">
                          <div className="text-xs font-mono text-slate-700 dark:text-slate-200">
                            {c.ipv4 ?? '—'} <span className="text-slate-400">({c.network})</span>
                          </div>
                          <div className="text-[11px] font-mono text-slate-500 dark:text-slate-400 truncate max-w-[170px]">
                            {c.ports.length > 0
                              ? c.ports
                                  .map((p) => `${p.hostPort}:${p.containerPort}/${p.protocol}`)
                                  .join(', ')
                              : 'Sem portas expostas'}
                          </div>
                        </td>

                        <td className="py-3 pl-3 pr-4 text-right whitespace-nowrap">
                          {isConfirmDelete ? (
                            <div className="inline-flex flex-col items-end gap-1.5">
                              <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-600 dark:text-slate-300 cursor-pointer">
                                <input
                                  type="checkbox"
                                  checked={removeDataOnDelete}
                                  onChange={(e) => setRemoveDataOnDelete(e.target.checked)}
                                  className="rounded border-slate-300 text-rose-600"
                                />
                                <span>Apagar pasta de dados ({c.dataPath.split('/').pop()})</span>
                              </label>
                              <div className="inline-flex items-center gap-1.5">
                                <button
                                  type="button"
                                  disabled={Boolean(busy)}
                                  onClick={() => void handleDelete(c.name)}
                                  className="px-2.5 py-1 text-xs font-medium text-white bg-rose-600 hover:bg-rose-500 rounded-md disabled:opacity-50"
                                >
                                  {busy === 'delete' ? 'Removendo...' : 'Confirmar'}
                                </button>
                                <button
                                  type="button"
                                  disabled={Boolean(busy)}
                                  onClick={() => {
                                    setConfirmDeleteName(null);
                                    setRemoveDataOnDelete(false);
                                  }}
                                  className="px-2.5 py-1 text-xs font-medium text-slate-600 dark:text-slate-300 bg-slate-100 dark:bg-slate-800 rounded-md"
                                >
                                  Cancelar
                                </button>
                              </div>
                            </div>
                          ) : (
                            <div className="inline-flex items-center justify-end gap-1">
                              {permissions.dockerManage && (
                                <>
                                  {isRunning ? (
                                    <>
                                      <button
                                        type="button"
                                        disabled={Boolean(busy)}
                                        onClick={() => void runPower(c.name, 'stop')}
                                        title="Parar contêiner"
                                        aria-label={`Parar ${c.name}`}
                                        className="p-1.5 text-slate-600 dark:text-slate-300 hover:text-rose-700 dark:hover:text-rose-400 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-md transition-colors disabled:opacity-40"
                                      >
                                        <Square className="w-3.5 h-3.5" />
                                      </button>
                                      <button
                                        type="button"
                                        disabled={Boolean(busy)}
                                        onClick={() => void runPower(c.name, 'restart')}
                                        title="Reiniciar contêiner"
                                        aria-label={`Reiniciar ${c.name}`}
                                        className="p-1.5 text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-md transition-colors disabled:opacity-40"
                                      >
                                        <RotateCw className="w-3.5 h-3.5" />
                                      </button>
                                      <button
                                        type="button"
                                        disabled={Boolean(busy)}
                                        onClick={() => void runPower(c.name, 'pause')}
                                        title="Pausar contêiner"
                                        aria-label={`Pausar ${c.name}`}
                                        className="p-1.5 text-slate-600 dark:text-slate-300 hover:text-amber-700 dark:hover:text-amber-400 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-md transition-colors disabled:opacity-40"
                                      >
                                        <Pause className="w-3.5 h-3.5" />
                                      </button>
                                    </>
                                  ) : (
                                    <button
                                      type="button"
                                      disabled={Boolean(busy)}
                                      onClick={() =>
                                        void runPower(c.name, isPaused ? 'unpause' : 'start')
                                      }
                                      title={isPaused ? 'Retomar contêiner' : 'Iniciar contêiner'}
                                      aria-label={`Iniciar ${c.name}`}
                                      className="p-1.5 text-emerald-700 dark:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-950/40 border border-slate-200 dark:border-slate-700 rounded-md transition-colors disabled:opacity-40"
                                    >
                                      <Play className="w-3.5 h-3.5" />
                                    </button>
                                  )}
                                </>
                              )}

                              {permissions.dockerTerminal && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setLogsName(null);
                                    setTerminalName(c.name);
                                  }}
                                  title="Terminal (docker exec)"
                                  aria-label={`Abrir terminal de ${c.name}`}
                                  className={`p-1.5 border rounded-md transition-colors ${
                                    terminalName === c.name
                                      ? 'text-sky-700 dark:text-sky-300 bg-sky-50 dark:bg-sky-950/50 border-sky-300 dark:border-sky-800'
                                      : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 border-slate-200 dark:border-slate-700'
                                  }`}
                                >
                                  <Terminal className="w-3.5 h-3.5" />
                                </button>
                              )}

                              <button
                                type="button"
                                onClick={() => {
                                  setTerminalName(null);
                                  setLogsName(c.name);
                                }}
                                title="Logs ao vivo"
                                aria-label={`Ver logs de ${c.name}`}
                                className={`p-1.5 border rounded-md transition-colors ${
                                  logsName === c.name
                                    ? 'text-sky-700 dark:text-sky-300 bg-sky-50 dark:bg-sky-950/50 border-sky-300 dark:border-sky-800'
                                    : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 border-slate-200 dark:border-slate-700'
                                }`}
                              >
                                <FileText className="w-3.5 h-3.5" />
                              </button>

                              {permissions.dockerManage && (
                                <>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setEditingContainer(c);
                                      setModalError(null);
                                      setIsModalOpen(true);
                                    }}
                                    title="Configurar recursos, dados e portas"
                                    aria-label={`Editar ${c.name}`}
                                    className="p-1.5 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-md transition-colors"
                                  >
                                    <SlidersHorizontal className="w-3.5 h-3.5" />
                                  </button>

                                  <button
                                    type="button"
                                    onClick={() => {
                                      setExpandTarget(c);
                                      setExpandGb(String(parseCurrentQuotaGb(c.diskQuota) + 5));
                                      setExpandError(null);
                                    }}
                                    title="Expandir cota de disco"
                                    aria-label={`Expandir disco de ${c.name}`}
                                    className="p-1.5 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-md transition-colors"
                                  >
                                    <HardDrive className="w-3.5 h-3.5" />
                                  </button>

                                  <button
                                    type="button"
                                    onClick={() => {
                                      setConfirmDeleteName(c.name);
                                      setRemoveDataOnDelete(false);
                                    }}
                                    title="Remover contêiner"
                                    aria-label={`Remover ${c.name}`}
                                    className="p-1.5 text-slate-500 dark:text-slate-400 hover:text-rose-700 dark:hover:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 border border-slate-200 dark:border-slate-700 rounded-md transition-colors"
                                  >
                                    <Trash2 className="w-3.5 h-3.5" />
                                  </button>
                                </>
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

      {/* SUBTAB 2: IMAGES */}
      {subTab === 'images' && (
        <div className="space-y-4">
          {permissions.dockerManage && overview?.daemonRunning && (
            <form
              onSubmit={(e) => void handlePullImage(e)}
              className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 flex flex-col sm:flex-row items-stretch sm:items-center gap-3"
            >
              <input
                type="text"
                value={pullImageInput}
                onChange={(e) => setPullImageInput(e.target.value)}
                placeholder="Baixar imagem do Docker Hub ou registry (ex.: nginx:alpine, postgres:16-alpine)"
                className="flex-1 px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
              />
              <button
                type="submit"
                disabled={isPullingImage || !pullImageInput.trim()}
                className="inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-lg transition-colors disabled:opacity-50 whitespace-nowrap shrink-0"
              >
                <Download className="w-3.5 h-3.5" />
                <span>{isPullingImage ? 'Baixando imagem...' : 'Baixar imagem (Pull)'}</span>
              </button>
            </form>
          )}

          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
            {images.length === 0 ? (
              <div className="px-6 py-10 text-center text-sm text-slate-500 dark:text-slate-400">
                Nenhuma imagem Docker local encontrada.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-900/80 text-xs font-medium text-slate-500 dark:text-slate-400">
                      <th scope="col" className="py-3 pl-4 pr-3">
                        Repositório : Tag
                      </th>
                      <th scope="col" className="py-3 px-3">
                        ID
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
                      const label = `${img.repository}:${img.tag}`;
                      return (
                        <tr
                          key={`${img.id}-${label}`}
                          className="hover:bg-slate-50 dark:hover:bg-slate-800/40"
                        >
                          <td className="py-3 pl-4 pr-3 font-mono text-xs font-medium text-slate-900 dark:text-slate-100">
                            {label}
                          </td>
                          <td className="py-3 px-3 font-mono text-xs text-slate-500 dark:text-slate-400">
                            {img.id}
                          </td>
                          <td className="py-3 px-3 font-mono tabular-nums text-xs text-right text-slate-700 dark:text-slate-300">
                            {formatBytes(img.sizeBytes)}
                          </td>
                          <td className="py-3 px-3 font-mono tabular-nums text-xs text-right text-slate-600 dark:text-slate-300">
                            {img.inUseCount}
                          </td>
                          <td className="py-3 pl-3 pr-4 text-right whitespace-nowrap">
                            {permissions.dockerManage && (
                              <div className="inline-flex items-center justify-end gap-1.5">
                                {img.repository !== '<none>' && img.tag !== '<none>' && (
                                  <>
                                    <button
                                      type="button"
                                      disabled={
                                        updatingImageRef === label || deletingImageId === img.id
                                      }
                                      onClick={() => void handleUpdateImage(label)}
                                      title="Baixar a versão mais recente desta imagem Docker"
                                      className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-md disabled:opacity-35"
                                    >
                                      <RefreshCw
                                        className={`w-3 h-3 ${updatingImageRef === label ? 'animate-spin' : ''}`}
                                      />
                                      <span>
                                        {updatingImageRef === label ? 'Atualizando...' : 'Atualizar'}
                                      </span>
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setEditingContainer(null);
                                        setPreselectedImage(label);
                                        setModalError(null);
                                        setIsModalOpen(true);
                                      }}
                                      title="Criar contêiner Docker usando esta imagem local (sem download)"
                                      className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-sky-700 dark:text-sky-300 bg-sky-50 dark:bg-sky-950/50 hover:bg-sky-100 dark:hover:bg-sky-950 border border-sky-200 dark:border-sky-800 rounded-md"
                                    >
                                      <Plus className="w-3 h-3" />
                                      <span>Criar</span>
                                    </button>
                                  </>
                                )}
                                <button
                                  type="button"
                                  disabled={deletingImageId === img.id || img.inUseCount > 0}
                                  onClick={() => void handleRemoveImage(img.id, label)}
                                  title={
                                    img.inUseCount > 0
                                      ? 'Imagem em uso por contêineres ativos'
                                      : 'Remover imagem local'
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

      {/* SUBTAB 3: STORAGE & DAEMON CONFIG */}
      {subTab === 'daemon' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <form
            onSubmit={(e) => void handleSaveDaemonConfig(e)}
            className="lg:col-span-7 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-5"
          >
            <div>
              <h2 className="font-display text-base font-semibold text-slate-900 dark:text-slate-100">
                Armazenamento Global e Daemon Docker
              </h2>
              <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                Configure onde o Docker salva imagens, camadas (<span className="font-mono">data-root</span>) e a pasta base padrão dos volumes de dados dos contêineres.
              </p>
            </div>

            {daemonConfig && daemonConfig.dataRootTotalBytes !== null && (
              <div className="grid grid-cols-3 gap-3 p-3.5 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs">
                <div>
                  <div className="text-slate-500 dark:text-slate-400">Volume total</div>
                  <div className="mt-0.5 font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100">
                    {formatBytes(daemonConfig.dataRootTotalBytes)}
                  </div>
                </div>
                <div>
                  <div className="text-slate-500 dark:text-slate-400">Usado</div>
                  <div className="mt-0.5 font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100">
                    {formatBytes(daemonConfig.dataRootUsedBytes)}
                  </div>
                </div>
                <div>
                  <div className="text-slate-500 dark:text-slate-400">Livre</div>
                  <div className="mt-0.5 font-mono tabular-nums font-semibold text-emerald-700 dark:text-emerald-400">
                    {formatBytes(daemonConfig.dataRootFreeBytes)}
                  </div>
                </div>
              </div>
            )}

            <div className="space-y-4">
              <div>
                <label
                  htmlFor="daemon-data-root"
                  className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                >
                  Diretório global de imagens e camadas (data-root)
                </label>
                <input
                  id="daemon-data-root"
                  type="text"
                  disabled={!permissions.dockerConfig}
                  value={daemonDataRoot}
                  onChange={(e) => setDaemonDataRoot(e.target.value)}
                  placeholder="/var/lib/docker"
                  className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600 disabled:opacity-60"
                />
                <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                  Ideal para mover o Docker para um HD/SSD dedicado (ex.: /mnt/hd-dados/docker) e poupar o disco principal do sistema.
                </p>
              </div>

              <div>
                <label
                  htmlFor="daemon-default-base"
                  className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                >
                  Pasta base padrão dos dados dos contêineres
                </label>
                <input
                  id="daemon-default-base"
                  type="text"
                  disabled={!permissions.dockerConfig}
                  value={daemonDefaultBaseDir}
                  onChange={(e) => setDaemonDefaultBaseDir(e.target.value)}
                  placeholder="/srv/docker/containers"
                  className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600 disabled:opacity-60"
                />
                <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                  Novos contêineres sugerem automaticamente <span className="font-mono">{daemonDefaultBaseDir}/&lt;nome&gt;</span> como destino de dados e discos loop.
                </p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label
                    htmlFor="daemon-driver"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                  >
                    Storage Driver
                  </label>
                  <select
                    id="daemon-driver"
                    disabled={!permissions.dockerConfig}
                    value={daemonStorageDriver}
                    onChange={(e) => setDaemonStorageDriver(e.target.value)}
                    className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg disabled:opacity-60"
                  >
                    <option value="overlay2">overlay2 (Padrão)</option>
                    <option value="btrfs">btrfs</option>
                    <option value="zfs">zfs</option>
                    <option value="fuse-overlayfs">fuse-overlayfs</option>
                    <option value="vfs">vfs</option>
                  </select>
                </div>

                <div>
                  <label
                    htmlFor="daemon-log-size"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                  >
                    Log max-size
                  </label>
                  <input
                    id="daemon-log-size"
                    type="text"
                    disabled={!permissions.dockerConfig}
                    value={daemonLogMaxSize}
                    onChange={(e) => setDaemonLogMaxSize(e.target.value)}
                    placeholder="10m"
                    className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg disabled:opacity-60"
                  />
                </div>

                <div>
                  <label
                    htmlFor="daemon-log-file"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                  >
                    Log max-file
                  </label>
                  <input
                    id="daemon-log-file"
                    type="text"
                    disabled={!permissions.dockerConfig}
                    value={daemonLogMaxFile}
                    onChange={(e) => setDaemonLogMaxFile(e.target.value)}
                    placeholder="3"
                    className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg disabled:opacity-60"
                  />
                </div>
              </div>

              <div className="space-y-2 pt-2">
                <label className="inline-flex items-center gap-2.5 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    disabled={!permissions.dockerConfig}
                    checked={daemonLiveRestore}
                    onChange={(e) => setDaemonLiveRestore(e.target.checked)}
                    className="w-4 h-4 rounded border-slate-300 text-sky-600"
                  />
                  <span className="text-xs text-slate-700 dark:text-slate-200">
                    Ativar <span className="font-mono">live-restore</span> (mantém contêineres rodando se o daemon reiniciar)
                  </span>
                </label>

                {permissions.dockerConfig && (
                  <label className="flex items-center gap-2.5 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={daemonRestartOnSave}
                      onChange={(e) => setDaemonRestartOnSave(e.target.checked)}
                      className="w-4 h-4 rounded border-slate-300 text-sky-600"
                    />
                    <span className="text-xs text-slate-700 dark:text-slate-200">
                      Reiniciar <span className="font-mono">docker.service</span> imediatamente ao salvar
                    </span>
                  </label>
                )}
              </div>
            </div>

            {permissions.dockerConfig ? (
              <div className="pt-2 flex justify-end">
                <button
                  type="submit"
                  disabled={isSavingDaemon}
                  className="px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-lg transition-colors disabled:opacity-50"
                >
                  {isSavingDaemon ? 'Salvando...' : 'Salvar configuração do daemon'}
                </button>
              </div>
            ) : (
              <p className="text-xs text-amber-700 dark:text-amber-400">
                Sua conta possui acesso somente leitura para a configuração global do daemon Docker.
              </p>
            )}
          </form>

          <div className="lg:col-span-5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 flex flex-col gap-3">
            <div>
              <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                Prévia de <span className="font-mono">/etc/docker/daemon.json</span>
              </h3>
              <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                Chaves extras já existentes no arquivo do servidor são preservadas automaticamente ao salvar.
              </p>
            </div>
            <pre className="flex-1 p-3.5 rounded-lg bg-slate-950 text-slate-100 border border-slate-800 font-mono text-xs overflow-auto leading-relaxed">
              {liveDaemonJsonPreview}
            </pre>
            <div className="text-[11px] text-slate-500 dark:text-slate-400 space-y-1">
              <div>
                Metadados de cota e caminhos do painel:{' '}
                <span className="font-mono text-slate-700 dark:text-slate-300">
                  /etc/gerenciador-lxc/docker.json
                </span>
              </div>
              <div>
                Suporte a <span className="font-mono">--storage-opt size=</span>:{' '}
                <span className="font-mono text-slate-700 dark:text-slate-300">
                  {daemonConfig?.pquotaSupported ? 'Ativo (XFS pquota / btrfs / zfs)' : 'Usar Volume Loop ext4'}
                </span>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Create / Edit Docker Container Modal */}
      <DockerContainerModal
        isOpen={isModalOpen}
        editingContainer={editingContainer}
        defaultDataBaseDir={daemonConfig?.defaultDataBaseDir ?? '/srv/docker/containers'}
        pquotaSupported={Boolean(daemonConfig?.pquotaSupported)}
        networks={overview?.networks ?? ['bridge', 'host', 'none']}
        localImages={images}
        initialImage={preselectedImage}
        isSubmitting={isSubmittingModal}
        errorMessage={modalError}
        onManageImages={onOpenImagesTab}
        onClose={() => {
          if (!isSubmittingModal) {
            setIsModalOpen(false);
            setEditingContainer(null);
            setPreselectedImage(null);
          }
        }}
        onCreate={handleCreateSubmit}
        onUpdate={handleUpdateSubmit}
      />

      {/* Expand Disk Modal */}
      {expandTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/55 backdrop-blur-[1px]"
          role="dialog"
          aria-modal="true"
          aria-labelledby="docker-expand-title"
        >
          <form
            onSubmit={(e) => void handleExpandDiskSubmit(e)}
            className="w-full max-w-md bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden"
          >
            <header className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
              <h2
                id="docker-expand-title"
                className="font-display text-base font-semibold text-slate-900 dark:text-slate-100"
              >
                Expandir Disco · {expandTarget.name}
              </h2>
              <button
                type="button"
                onClick={() => setExpandTarget(null)}
                className="p-1 text-slate-500 hover:text-slate-900 dark:hover:text-slate-100"
              >
                <X className="w-4 h-4" />
              </button>
            </header>

            <div className="p-5 space-y-4">
              {expandError && (
                <div className="px-3 py-2 text-xs text-rose-800 dark:text-rose-200 bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-900 rounded-lg">
                  {expandError}
                </div>
              )}

              <div className="text-xs text-slate-600 dark:text-slate-300 space-y-1">
                <div>
                  Cota atual:{' '}
                  <span className="font-mono font-semibold text-slate-900 dark:text-slate-100">
                    {expandTarget.diskQuota}
                  </span>
                </div>
                <div>
                  Pasta de dados:{' '}
                  <span className="font-mono text-slate-800 dark:text-slate-200">
                    {expandTarget.dataPath}
                  </span>
                </div>
              </div>

              <div>
                <label
                  htmlFor="docker-expand-gb"
                  className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                >
                  Novo tamanho total (GB)
                </label>
                <input
                  id="docker-expand-gb"
                  type="number"
                  min={1}
                  max={4096}
                  required
                  value={expandGb}
                  onChange={(e) => setExpandGb(e.target.value)}
                  className="w-full px-3 py-2 text-sm font-mono tabular-nums bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                />
              </div>
            </div>

            <footer className="px-5 py-3.5 border-t border-slate-200 dark:border-slate-800 flex items-center justify-end gap-2 bg-slate-50/70 dark:bg-slate-950/40">
              <button
                type="button"
                disabled={isExpanding}
                onClick={() => setExpandTarget(null)}
                className="px-3.5 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg"
              >
                Cancelar
              </button>
              <button
                type="submit"
                disabled={isExpanding}
                className="px-3.5 py-1.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-lg disabled:opacity-50"
              >
                {isExpanding ? 'Expandindo...' : 'Expandir disco'}
              </button>
            </footer>
          </form>
        </div>
      )}

      {/* Logs & Terminal Drawers (Reused cleanly with Docker endpoints) */}
      <ContainerLogsDrawer
        container={logsContainer}
        streamPathPrefix="/api/docker/containers"
        sourceSubtitle="Logs Docker (stdout / stderr)"
        onClose={() => setLogsName(null)}
        onStartContainer={(name) => void runPower(name, 'start')}
      />

      <ContainerTerminalDrawer
        container={terminalContainer}
        wsPathPrefix="/api/docker/containers"
        livePtyLabel="PTY conectado (docker exec)"
        onClose={() => setTerminalName(null)}
        onStartContainer={(name) => void runPower(name, 'start')}
      />
    </div>
  );
}
