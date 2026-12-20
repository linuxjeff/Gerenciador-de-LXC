import {
  CheckCircle2,
  Cpu,
  HardDrive,
  HardDriveDownload,
  Layers,
  Network,
  Plus,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import type {
  CreateDockerContainerPayload,
  CreateDockerLanNetworkPayload,
  DockerContainer,
  DockerDiskQuotaMode,
  DockerEnvVar,
  DockerImageInfo,
  DockerLanNetworkSuggestion,
  DockerMountMapping,
  DockerNetworkInfo,
  DockerPortMapping,
  DockerRestartPolicy,
  UpdateDockerContainerPayload,
} from '../types/lxc.ts';

interface DockerContainerModalProps {
  isOpen: boolean;
  editingContainer: DockerContainer | null;
  defaultDataBaseDir: string;
  pquotaSupported: boolean;
  networks: string[];
  networkDetails?: DockerNetworkInfo[];
  lanSuggestion?: DockerLanNetworkSuggestion | null;
  localImages?: DockerImageInfo[];
  initialImage?: string | null;
  isSubmitting: boolean;
  errorMessage: string | null;
  onManageImages?: () => void;
  onCreateLanNetwork?: (payload: CreateDockerLanNetworkPayload) => Promise<DockerNetworkInfo>;
  onRepairLanNetwork?: (name: string) => Promise<DockerNetworkInfo>;
  onClose: () => void;
  onCreate: (payload: CreateDockerContainerPayload) => Promise<void>;
  onUpdate: (name: string, payload: UpdateDockerContainerPayload) => Promise<void>;
}

type ModalTab = 'general' | 'resources' | 'storage' | 'network' | 'env';

const IMAGE_PRESETS = [
  { image: 'nginx:alpine', dataTarget: '/usr/share/nginx/html', port: 80 },
  { image: 'postgres:16-alpine', dataTarget: '/var/lib/postgresql/data', port: 5432 },
  { image: 'redis:7-alpine', dataTarget: '/data', port: 6379 },
  { image: 'mariadb:11', dataTarget: '/var/lib/mysql', port: 3306 },
  { image: 'debian:13-slim', dataTarget: '/data', port: 0 },
  { image: 'alpine:3.20', dataTarget: '/data', port: 0 },
] as const;

const CPU_PRESETS = ['0.5 vCPU', '1 vCPU', '1.5 vCPUs', '2 vCPUs', '4 vCPUs', 'Ilimitado'];
const RAM_PRESETS = ['128 MB', '256 MB', '512 MB', '1 GB', '2 GB', 'Ilimitado'];
const SWAP_PRESETS = ['0 MB', '128 MB', '256 MB', '512 MB', '1 GB', 'Ilimitado'];
const DISK_PRESETS = ['2G', '5G', '10G', '20G', '50G', 'Ilimitado'];

function randomId(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2, 9)}`;
}

function isLikelyShellOnlyImage(image: string): boolean {
  const normalized = image.trim().toLowerCase().split('@')[0];
  const withoutTag = normalized.split(':')[0];
  const baseName = withoutTag.split('/').pop() ?? '';
  return [
    'debian',
    'ubuntu',
    'alpine',
    'busybox',
    'archlinux',
    'fedora',
    'centos',
    'rockylinux',
    'almalinux',
    'opensuse',
    'kali',
    'kali-rolling',
  ].includes(baseName);
}

export function DockerContainerModal({
  isOpen,
  editingContainer,
  defaultDataBaseDir,
  pquotaSupported,
  networks,
  networkDetails = [],
  lanSuggestion = null,
  localImages = [],
  initialImage = null,
  isSubmitting,
  errorMessage,
  onManageImages,
  onCreateLanNetwork,
  onRepairLanNetwork,
  onClose,
  onCreate,
  onUpdate,
}: DockerContainerModalProps) {
  const isEdit = Boolean(editingContainer);
  const [activeTab, setActiveTab] = useState<ModalTab>('general');

  // General
  const [name, setName] = useState('');
  const [image, setImage] = useState('nginx:alpine');
  const [restartPolicy, setRestartPolicy] = useState<DockerRestartPolicy>('unless-stopped');
  const [command, setCommand] = useState('');
  const [keepInteractiveTty, setKeepInteractiveTty] = useState(false);
  const [ttyManuallyToggled, setTtyManuallyToggled] = useState(false);
  const [startAfterCreate, setStartAfterCreate] = useState(true);

  // Resources
  const [cpuLimit, setCpuLimit] = useState('1 vCPU');
  const [cpuWeight, setCpuWeight] = useState('1024');
  const [cpusetCpus, setCpusetCpus] = useState('');
  const [memoryLimit, setMemoryLimit] = useState('512 MB');
  const [swapLimit, setSwapLimit] = useState('256 MB');
  const [pidsLimit, setPidsLimit] = useState('256');
  const [ioWeight, setIoWeight] = useState('500');

  // Storage & Disk Quota
  const [dataPath, setDataPath] = useState('');
  const [dataPathManuallyEdited, setDataPathManuallyEdited] = useState(false);
  const [dataMountTarget, setDataMountTarget] = useState('/data');
  const [diskQuota, setDiskQuota] = useState('10G');
  const [diskQuotaMode, setDiskQuotaMode] = useState<DockerDiskQuotaMode>('loop-volume');
  const [mounts, setMounts] = useState<DockerMountMapping[]>([]);

  // Network & Ports
  const [network, setNetwork] = useState('bridge');
  const [staticIpv4, setStaticIpv4] = useState('');
  const [ports, setPorts] = useState<DockerPortMapping[]>([]);
  const [isCreatingLanNet, setIsCreatingLanNet] = useState(false);

  // Env vars
  const [envVars, setEnvVars] = useState<DockerEnvVar[]>([]);

  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setActiveTab('general');
    setLocalError(null);
    setIsCreatingLanNet(false);

    if (editingContainer) {
      setName(editingContainer.name);
      setImage(editingContainer.image);
      setRestartPolicy(editingContainer.restartPolicy);
      setCommand(editingContainer.command);
      setKeepInteractiveTty(Boolean(editingContainer.keepInteractiveTty));
      setTtyManuallyToggled(true);
      setStartAfterCreate(true);

      setCpuLimit(editingContainer.cpuLimit);
      setCpuWeight(String(editingContainer.cpuWeight));
      setCpusetCpus(editingContainer.cpusetCpus);
      setMemoryLimit(editingContainer.memoryLimit);
      setSwapLimit(editingContainer.swapLimit);
      setPidsLimit(editingContainer.pidsLimit);
      setIoWeight(String(editingContainer.ioWeight));

      setDataPath(editingContainer.dataPath);
      setDataPathManuallyEdited(true);
      setDataMountTarget(editingContainer.dataMountTarget);
      setDiskQuota(editingContainer.diskQuota);
      setDiskQuotaMode(editingContainer.diskQuotaMode);
      setMounts(editingContainer.mounts.map((m) => ({ ...m })));

      setNetwork(editingContainer.network || 'bridge');
      setStaticIpv4(editingContainer.staticIpv4 ?? '');
      setPorts(editingContainer.ports.map((p) => ({ ...p })));
      setEnvVars(editingContainer.environmentVars.map((e) => ({ ...e })));
    } else {
      const cleanBase = defaultDataBaseDir.replace(/\/+$/, '') || '/srv/docker/containers';
      const firstLocalRef = localImages.find(
        (img) => img.repository !== '<none>' && img.tag !== '<none>'
      );
      const preferredImage =
        initialImage?.trim() ||
        (firstLocalRef ? `${firstLocalRef.repository}:${firstLocalRef.tag}` : 'nginx:alpine');
      const matchedPreset = IMAGE_PRESETS.find((p) => p.image === preferredImage);

      setName('');
      setImage(preferredImage);
      setRestartPolicy('unless-stopped');
      setCommand('');
      setKeepInteractiveTty(isLikelyShellOnlyImage(preferredImage));
      setTtyManuallyToggled(false);
      setStartAfterCreate(true);

      setCpuLimit('1 vCPU');
      setCpuWeight('1024');
      setCpusetCpus('');
      setMemoryLimit('512 MB');
      setSwapLimit('256 MB');
      setPidsLimit('256');
      setIoWeight('500');

      setDataPath(`${cleanBase}/meu-container`);
      setDataPathManuallyEdited(false);
      setDataMountTarget(matchedPreset?.dataTarget ?? '/data');
      setDiskQuota('10G');
      setDiskQuotaMode('loop-volume');
      setMounts([]);

      setNetwork('bridge');
      setStaticIpv4('');
      setPorts(
        matchedPreset && matchedPreset.port > 0
          ? [
              {
                id: randomId('prt'),
                hostPort: matchedPreset.port === 80 ? 8081 : matchedPreset.port,
                containerPort: matchedPreset.port,
                protocol: 'tcp',
              },
            ]
          : []
      );
      setEnvVars([{ id: randomId('env'), key: 'TZ', value: 'America/Sao_Paulo' }]);
    }
  }, [isOpen, editingContainer, defaultDataBaseDir, initialImage]);

  if (!isOpen) return null;

  const selectedNetworkInfo = networkDetails.find((n) => n.name === network) ?? null;
  const healthyLanNetworks = networkDetails.filter((n) => n.isLan && !n.parentMasterBridge);
  const brokenLanNetwork =
    networkDetails.find(
      (n) => n.isLan && Boolean(n.parentMasterBridge) && n.name === network
    ) ??
    networkDetails.find(
      (n) =>
        n.isLan &&
        Boolean(n.parentMasterBridge) &&
        n.name === lanSuggestion?.brokenLanNetworkName
    ) ??
    networkDetails.find((n) => n.isLan && Boolean(n.parentMasterBridge)) ??
    null;
  const primaryLanNetwork =
    healthyLanNetworks.find((n) => n.name === lanSuggestion?.existingLanNetworkName) ??
    healthyLanNetworks[0] ??
    null;
  const isLanNetworkSelected = Boolean(selectedNetworkInfo?.isLan);
  const staticIpDisabled =
    network === 'bridge' ||
    network === 'host' ||
    network === 'none' ||
    (selectedNetworkInfo ? !selectedNetworkInfo.supportsStaticIp : false);

  const handleNameChange = (val: string) => {
    setName(val);
    if (!isEdit && !dataPathManuallyEdited) {
      const cleanBase = defaultDataBaseDir.replace(/\/+$/, '') || '/srv/docker/containers';
      const slug = val.trim() || 'meu-container';
      setDataPath(`${cleanBase}/${slug}`);
    }
  };

  const handleImageInputChange = (nextImage: string) => {
    setImage(nextImage);
    if (!isEdit && !ttyManuallyToggled) {
      setKeepInteractiveTty(isLikelyShellOnlyImage(nextImage));
    }
  };

  const applyImagePreset = (preset: (typeof IMAGE_PRESETS)[number]) => {
    setImage(preset.image);
    if (!isEdit) {
      setDataMountTarget(preset.dataTarget);
      if (!ttyManuallyToggled) {
        setKeepInteractiveTty(isLikelyShellOnlyImage(preset.image));
      }
      if (preset.port > 0 && !isLanNetworkSelected) {
        setPorts([
          {
            id: randomId('prt'),
            hostPort: preset.port === 80 ? 8081 : preset.port,
            containerPort: preset.port,
            protocol: 'tcp',
          },
        ]);
      } else {
        setPorts([]);
      }
    }
  };

  const handleUseOrCreateLanNetwork = async () => {
    setLocalError(null);
    if (primaryLanNetwork) {
      setNetwork(primaryLanNetwork.name);
      if (!staticIpv4.trim() && lanSuggestion?.suggestedContainerIp) {
        setStaticIpv4(lanSuggestion.suggestedContainerIp);
      }
      return;
    }
    if (brokenLanNetwork && onRepairLanNetwork) {
      setIsCreatingLanNet(true);
      try {
        const repaired = await onRepairLanNetwork(brokenLanNetwork.name);
        setNetwork(repaired.name);
        if (!staticIpv4.trim() && lanSuggestion?.suggestedContainerIp) {
          setStaticIpv4(lanSuggestion.suggestedContainerIp);
        }
      } catch (error) {
        setLocalError(
          error instanceof Error
            ? error.message
            : 'Não foi possível corrigir a rede LAN do servidor.'
        );
      } finally {
        setIsCreatingLanNet(false);
      }
      return;
    }
    if (!lanSuggestion || !onCreateLanNetwork) return;

    setIsCreatingLanNet(true);
    try {
      const created = await onCreateLanNetwork({
        name: lanSuggestion.suggestedNetworkName,
        driver: 'macvlan',
        parentInterface: lanSuggestion.parentInterface,
        subnet: lanSuggestion.subnet,
        gateway: lanSuggestion.gateway,
        auxHostIp: lanSuggestion.hostIp,
      });
      setNetwork(created.name);
      if (!staticIpv4.trim() && lanSuggestion.suggestedContainerIp) {
        setStaticIpv4(lanSuggestion.suggestedContainerIp);
      }
    } catch (error) {
      setLocalError(
        error instanceof Error
          ? error.message
          : 'Não foi possível criar a rede LAN no servidor.'
      );
    } finally {
      setIsCreatingLanNet(false);
    }
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setLocalError(null);

    if (!name.trim()) {
      setActiveTab('general');
      setLocalError('Informe um nome para o contêiner Docker.');
      return;
    }
    if (!image.trim()) {
      setActiveTab('general');
      setLocalError('Informe a imagem Docker (ex.: nginx:alpine).');
      return;
    }
    if (!dataPath.trim().startsWith('/')) {
      setActiveTab('storage');
      setLocalError('O local de dados persistentes deve ser um caminho absoluto no servidor.');
      return;
    }

    const cleanedMounts = mounts.filter((m) => m.source.trim() && m.target.trim());
    const cleanedEnv = envVars.filter((e) => e.key.trim());
    const effectiveQuotaMode: DockerDiskQuotaMode =
      diskQuota.trim().toLowerCase() === 'ilimitado' ? 'none' : diskQuotaMode;

    const effectiveStaticIp = staticIpDisabled ? undefined : staticIpv4.trim() || undefined;
    const effectivePorts =
      network === 'host' || network === 'none' || isLanNetworkSelected ? [] : ports;

    if (isEdit && editingContainer) {
      const payload: UpdateDockerContainerPayload = {
        image: image.trim(),
        restartPolicy,
        command: command.trim(),
        keepInteractiveTty,
        cpuLimit: cpuLimit.trim(),
        cpuWeight: Number(cpuWeight) || 1024,
        cpusetCpus: cpusetCpus.trim(),
        memoryLimit: memoryLimit.trim(),
        swapLimit: swapLimit.trim(),
        pidsLimit: pidsLimit.trim() || 'Ilimitado',
        ioWeight: Number(ioWeight) || 500,
        dataPath: dataPath.trim(),
        dataMountTarget: dataMountTarget.trim() || '/data',
        diskQuota: diskQuota.trim() || 'Ilimitado',
        diskQuotaMode: effectiveQuotaMode,
        mounts: cleanedMounts,
        network: network.trim() || 'bridge',
        staticIpv4: effectiveStaticIp,
        ports: effectivePorts,
        environmentVars: cleanedEnv,
        recreateIfNeeded: true,
      };
      await onUpdate(editingContainer.name, payload);
    } else {
      const payload: CreateDockerContainerPayload = {
        name: name.trim(),
        image: image.trim(),
        restartPolicy,
        command: command.trim(),
        keepInteractiveTty,
        cpuLimit: cpuLimit.trim(),
        cpuWeight: Number(cpuWeight) || 1024,
        cpusetCpus: cpusetCpus.trim(),
        memoryLimit: memoryLimit.trim(),
        swapLimit: swapLimit.trim(),
        pidsLimit: pidsLimit.trim() || 'Ilimitado',
        ioWeight: Number(ioWeight) || 500,
        dataPath: dataPath.trim(),
        dataMountTarget: dataMountTarget.trim() || '/data',
        diskQuota: diskQuota.trim() || 'Ilimitado',
        diskQuotaMode: effectiveQuotaMode,
        mounts: cleanedMounts,
        network: network.trim() || 'bridge',
        staticIpv4: effectiveStaticIp,
        ports: effectivePorts,
        environmentVars: cleanedEnv,
        startAfterCreate,
      };
      await onCreate(payload);
    }
  };

  const tabs: Array<{ id: ModalTab; label: string; icon: typeof Layers }> = [
    { id: 'general', label: 'Geral e Imagem', icon: Layers },
    { id: 'resources', label: 'Recursos', icon: Cpu },
    { id: 'storage', label: 'Disco e Dados', icon: HardDrive },
    { id: 'network', label: 'Rede e Portas', icon: Network },
    { id: 'env', label: 'Variáveis', icon: Terminal },
  ];

  const effectiveError = localError || errorMessage;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/55 backdrop-blur-[1px]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="docker-modal-title"
    >
      <div className="w-full max-w-3xl max-h-[90vh] flex flex-col bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
        <header className="px-6 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-4 shrink-0">
          <div>
            <h2
              id="docker-modal-title"
              className="font-display text-base font-bold text-slate-900 dark:text-slate-100"
            >
              {isEdit ? `Configurar Contêiner Docker · ${editingContainer?.name}` : 'Novo Contêiner Docker'}
            </h2>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              {isEdit
                ? 'Alterações de CPU/RAM/reinício são aplicadas ao vivo; mudanças estruturais recriam preservando a pasta de dados.'
                : 'Defina imagem, limites de CPU/RAM/Swap/I/O, pasta de dados persistentes, cota de disco e portas.'}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isSubmitting}
            aria-label="Fechar modal"
            className="p-1.5 text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100 rounded-md"
          >
            <X className="w-4 h-4" />
          </button>
        </header>

        {/* Tabs */}
        <div className="px-6 pt-3 border-b border-slate-200 dark:border-slate-800 flex items-center gap-1 overflow-x-auto shrink-0 bg-slate-50/70 dark:bg-slate-950/40">
          {tabs.map((tab) => {
            const Icon = tab.icon;
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                className={`inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium border-b-2 transition-colors whitespace-nowrap shrink-0 -mb-px ${
                  active
                    ? 'border-sky-600 text-sky-700 dark:text-sky-400'
                    : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="flex-1 flex flex-col min-h-0">
          <div className="flex-1 overflow-y-auto px-6 py-5 space-y-5">
            {effectiveError && (
              <div className="px-4 py-3 text-xs text-rose-800 dark:text-rose-200 bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-900 rounded-lg">
                {effectiveError}
              </div>
            )}

            {/* TAB 1: GENERAL */}
            {activeTab === 'general' && (
              <div className="space-y-4">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label
                      htmlFor="docker-name"
                      className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                    >
                      Nome do contêiner
                    </label>
                    <input
                      id="docker-name"
                      type="text"
                      required
                      disabled={isEdit}
                      value={name}
                      onChange={(e) => handleNameChange(e.target.value)}
                      placeholder="ex: nginx-site"
                      className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600 disabled:opacity-60"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="docker-restart"
                      className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                    >
                      Política de reinício
                    </label>
                    <select
                      id="docker-restart"
                      value={restartPolicy}
                      onChange={(e) => setRestartPolicy(e.target.value as DockerRestartPolicy)}
                      className="w-full px-3 py-2 text-sm bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                    >
                      <option value="unless-stopped">unless-stopped (Recomendado)</option>
                      <option value="always">always (Sempre reiniciar)</option>
                      <option value="on-failure">on-failure (Somente em erro)</option>
                      <option value="no">no (Manual)</option>
                    </select>
                  </div>
                </div>

                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <label
                      htmlFor="docker-image"
                      className="block text-xs font-medium text-slate-700 dark:text-slate-300"
                    >
                      Imagem Docker (repositório:tag)
                    </label>
                    {onManageImages && (
                      <button
                        type="button"
                        onClick={() => {
                          onClose();
                          onManageImages();
                        }}
                        className="inline-flex items-center gap-1 text-xs text-sky-700 dark:text-sky-400 hover:underline"
                      >
                        <HardDriveDownload className="w-3 h-3" />
                        <span>Gerenciar imagens</span>
                      </button>
                    )}
                  </div>
                  <input
                    id="docker-image"
                    type="text"
                    required
                    value={image}
                    onChange={(e) => handleImageInputChange(e.target.value)}
                    placeholder="ex: nginx:alpine, postgres:16-alpine, ghcr.io/org/app:latest"
                    className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                  />

                  {(() => {
                    const taggedLocalImages = localImages.filter(
                      (img) => img.repository !== '<none>' && img.tag !== '<none>'
                    );
                    const normalizedInput = image.trim().includes(':')
                      ? image.trim().toLowerCase()
                      : `${image.trim().toLowerCase()}:latest`;
                    const isLocalHit = taggedLocalImages.some(
                      (img) => `${img.repository}:${img.tag}`.toLowerCase() === normalizedInput
                    );

                    return (
                      <div className="mt-2 space-y-2.5">
                        <p
                          className={`text-xs flex items-center gap-1.5 ${
                            isLocalHit
                              ? 'text-emerald-700 dark:text-emerald-400'
                              : 'text-slate-500 dark:text-slate-400'
                          }`}
                        >
                          {isLocalHit ? (
                            <>
                              <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                              <span>
                                Imagem já baixada localmente — o download será pulado na criação.
                              </span>
                            </>
                          ) : (
                            <span>
                              Imagem não está no cache local — será baixada do registry ao criar.
                            </span>
                          )}
                        </p>

                        {taggedLocalImages.length > 0 && (
                          <div>
                            <div className="text-[11px] font-medium text-emerald-700 dark:text-emerald-400 mb-1">
                              Já baixadas localmente (sem download):
                            </div>
                            <div className="flex flex-wrap items-center gap-1.5">
                              {taggedLocalImages.map((img) => {
                                const ref = `${img.repository}:${img.tag}`;
                                const selected = image.trim().toLowerCase() === ref.toLowerCase();
                                return (
                                  <button
                                    key={`${img.id}-${ref}`}
                                    type="button"
                                    onClick={() => {
                                      const preset = IMAGE_PRESETS.find((p) => p.image === ref);
                                      if (preset) {
                                        applyImagePreset(preset);
                                      } else {
                                        handleImageInputChange(ref);
                                      }
                                    }}
                                    className={`px-2.5 py-1 text-[11px] font-mono rounded border transition-colors ${
                                      selected
                                        ? 'bg-emerald-50 dark:bg-emerald-950/50 border-emerald-400 dark:border-emerald-700 text-emerald-800 dark:text-emerald-300'
                                        : 'bg-white dark:bg-slate-950 border-emerald-200 dark:border-emerald-900/70 text-slate-700 dark:text-slate-300 hover:border-emerald-400'
                                    }`}
                                  >
                                    {ref}
                                  </button>
                                );
                              })}
                            </div>
                          </div>
                        )}

                        <div>
                          <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1">
                            Sugestões rápidas:
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5">
                            {IMAGE_PRESETS.map((preset) => (
                              <button
                                key={preset.image}
                                type="button"
                                onClick={() => applyImagePreset(preset)}
                                className={`px-2.5 py-1 text-[11px] font-mono rounded border transition-colors ${
                                  image === preset.image
                                    ? 'bg-sky-50 dark:bg-sky-950/50 border-sky-400 dark:border-sky-700 text-sky-800 dark:text-sky-300'
                                    : 'bg-slate-50 dark:bg-slate-950 border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400 hover:border-slate-300'
                                }`}
                              >
                                {preset.image}
                              </button>
                            ))}
                          </div>
                        </div>
                      </div>
                    );
                  })()}
                </div>

                <div>
                  <label
                    htmlFor="docker-command"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                  >
                    Comando customizado (opcional)
                  </label>
                  <input
                    id="docker-command"
                    type="text"
                    value={command}
                    onChange={(e) => setCommand(e.target.value)}
                    placeholder="Deixe vazio para usar o CMD padrão da imagem"
                    className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                  />
                </div>

                <div className="space-y-2.5 pt-1">
                  <label className="flex items-start gap-2.5 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={keepInteractiveTty}
                      onChange={(e) => {
                        setKeepInteractiveTty(e.target.checked);
                        setTtyManuallyToggled(true);
                      }}
                      className="mt-0.5 w-4 h-4 rounded border-slate-300 dark:border-slate-700 text-sky-600 focus:ring-sky-600"
                    />
                    <span>
                      <span className="block text-sm text-slate-700 dark:text-slate-200">
                        Manter terminal interativo aberto (<span className="font-mono text-xs">-it</span>)
                      </span>
                      <span className="block text-[11px] text-slate-500 dark:text-slate-400">
                        Necessário para imagens base de sistema (Debian, Ubuntu, Alpine) permanecerem em execução em segundo plano.
                      </span>
                    </span>
                  </label>

                  {!isEdit && (
                    <label className="inline-flex items-center gap-2.5 cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={startAfterCreate}
                        onChange={(e) => setStartAfterCreate(e.target.checked)}
                        className="w-4 h-4 rounded border-slate-300 dark:border-slate-700 text-sky-600 focus:ring-sky-600"
                      />
                      <span className="text-sm text-slate-700 dark:text-slate-200">
                        Iniciar contêiner automaticamente após criar
                      </span>
                    </label>
                  )}
                </div>
              </div>
            )}

            {/* TAB 2: RESOURCES */}
            {activeTab === 'resources' && (
              <div className="space-y-5">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label
                      htmlFor="docker-cpu"
                      className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                    >
                      Limite de CPU (--cpus)
                    </label>
                    <input
                      id="docker-cpu"
                      type="text"
                      value={cpuLimit}
                      onChange={(e) => setCpuLimit(e.target.value)}
                      placeholder="1 vCPU ou Ilimitado"
                      className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                    />
                    <div className="mt-1.5 flex flex-wrap gap-1">
                      {CPU_PRESETS.map((val) => (
                        <button
                          key={val}
                          type="button"
                          onClick={() => setCpuLimit(val)}
                          className={`px-2 py-0.5 text-[11px] font-mono rounded border transition-colors ${
                            cpuLimit === val
                              ? 'bg-sky-50 dark:bg-sky-950/50 border-sky-400 text-sky-800 dark:text-sky-300'
                              : 'bg-slate-50 dark:bg-slate-950 border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400'
                          }`}
                        >
                          {val}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div>
                    <label
                      htmlFor="docker-ram"
                      className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                    >
                      Limite de Memória RAM (--memory)
                    </label>
                    <input
                      id="docker-ram"
                      type="text"
                      value={memoryLimit}
                      onChange={(e) => setMemoryLimit(e.target.value)}
                      placeholder="512 MB ou 1 GB"
                      className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                    />
                    <div className="mt-1.5 flex flex-wrap gap-1">
                      {RAM_PRESETS.map((val) => (
                        <button
                          key={val}
                          type="button"
                          onClick={() => setMemoryLimit(val)}
                          className={`px-2 py-0.5 text-[11px] font-mono rounded border transition-colors ${
                            memoryLimit === val
                              ? 'bg-sky-50 dark:bg-sky-950/50 border-sky-400 text-sky-800 dark:text-sky-300'
                              : 'bg-slate-50 dark:bg-slate-950 border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400'
                          }`}
                        >
                          {val}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div>
                    <label
                      htmlFor="docker-swap"
                      className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                    >
                      Swap adicional (--memory-swap)
                    </label>
                    <input
                      id="docker-swap"
                      type="text"
                      value={swapLimit}
                      onChange={(e) => setSwapLimit(e.target.value)}
                      placeholder="256 MB, 0 MB ou Ilimitado"
                      className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                    />
                    <div className="mt-1.5 flex flex-wrap gap-1">
                      {SWAP_PRESETS.map((val) => (
                        <button
                          key={val}
                          type="button"
                          onClick={() => setSwapLimit(val)}
                          className={`px-2 py-0.5 text-[11px] font-mono rounded border transition-colors ${
                            swapLimit === val
                              ? 'bg-sky-50 dark:bg-sky-950/50 border-sky-400 text-sky-800 dark:text-sky-300'
                              : 'bg-slate-50 dark:bg-slate-950 border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400'
                          }`}
                        >
                          {val}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div>
                    <label
                      htmlFor="docker-pids"
                      className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                    >
                      Limite de processos (--pids-limit)
                    </label>
                    <input
                      id="docker-pids"
                      type="text"
                      value={pidsLimit}
                      onChange={(e) => setPidsLimit(e.target.value)}
                      placeholder="256 ou Ilimitado"
                      className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                    />
                    <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                      Protege o servidor contra fork bombs (recomendado: 128 a 512).
                    </p>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 pt-4 border-t border-slate-200 dark:border-slate-800">
                  <div>
                    <label
                      htmlFor="docker-cpu-weight"
                      className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                    >
                      Peso de CPU (--cpu-shares)
                    </label>
                    <input
                      id="docker-cpu-weight"
                      type="number"
                      min={2}
                      max={10000}
                      value={cpuWeight}
                      onChange={(e) => setCpuWeight(e.target.value)}
                      className="w-full px-3 py-2 text-sm font-mono tabular-nums bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="docker-cpuset"
                      className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                    >
                      Núcleos fixos (--cpuset-cpus)
                    </label>
                    <input
                      id="docker-cpuset"
                      type="text"
                      value={cpusetCpus}
                      onChange={(e) => setCpusetCpus(e.target.value)}
                      placeholder="ex: 0 ou 0-1 (vazio = todos)"
                      className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="docker-io-weight"
                      className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                    >
                      Peso de I/O (--blkio-weight)
                    </label>
                    <input
                      id="docker-io-weight"
                      type="number"
                      min={10}
                      max={1000}
                      value={ioWeight}
                      onChange={(e) => setIoWeight(e.target.value)}
                      className="w-full px-3 py-2 text-sm font-mono tabular-nums bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                    />
                  </div>
                </div>
              </div>
            )}

            {/* TAB 3: STORAGE & DISK QUOTA */}
            {activeTab === 'storage' && (
              <div className="space-y-5">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label
                      htmlFor="docker-datapath"
                      className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                    >
                      Local de dados no servidor (Host)
                    </label>
                    <input
                      id="docker-datapath"
                      type="text"
                      required
                      value={dataPath}
                      onChange={(e) => {
                        setDataPath(e.target.value);
                        setDataPathManuallyEdited(true);
                      }}
                      placeholder="/srv/docker/containers/meu-app"
                      className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                    />
                    <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                      Pode apontar para qualquer pasta ou HD secundário (ex.: /mnt/dados/...).
                    </p>
                  </div>

                  <div>
                    <label
                      htmlFor="docker-datatarget"
                      className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                    >
                      Ponto de montagem no contêiner
                    </label>
                    <input
                      id="docker-datatarget"
                      type="text"
                      required
                      value={dataMountTarget}
                      onChange={(e) => setDataMountTarget(e.target.value)}
                      placeholder="/data"
                      className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                    />
                    <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                      Diretório interno onde os arquivos persistentes serão gravados.
                    </p>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-4 border-t border-slate-200 dark:border-slate-800">
                  <div>
                    <label
                      htmlFor="docker-disk-quota"
                      className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                    >
                      Tamanho / Cota de Disco
                    </label>
                    <input
                      id="docker-disk-quota"
                      type="text"
                      value={diskQuota}
                      onChange={(e) => setDiskQuota(e.target.value)}
                      placeholder="10G ou Ilimitado"
                      className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                    />
                    <div className="mt-1.5 flex flex-wrap gap-1">
                      {DISK_PRESETS.map((val) => (
                        <button
                          key={val}
                          type="button"
                          onClick={() => setDiskQuota(val)}
                          className={`px-2 py-0.5 text-[11px] font-mono rounded border transition-colors ${
                            diskQuota === val
                              ? 'bg-sky-50 dark:bg-sky-950/50 border-sky-400 text-sky-800 dark:text-sky-300'
                              : 'bg-slate-50 dark:bg-slate-950 border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400'
                          }`}
                        >
                          {val}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div>
                    <label
                      htmlFor="docker-quota-mode"
                      className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                    >
                      Mecanismo de limite de disco
                    </label>
                    <select
                      id="docker-quota-mode"
                      disabled={diskQuota.trim().toLowerCase() === 'ilimitado'}
                      value={diskQuotaMode}
                      onChange={(e) => setDiskQuotaMode(e.target.value as DockerDiskQuotaMode)}
                      className="w-full px-3 py-2 text-sm bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600 disabled:opacity-50"
                    >
                      <option value="loop-volume">
                        Volume Loop ext4 dedicado (Funciona em qualquer FS + Expansível)
                      </option>
                      <option value="storage-opt" disabled={!pquotaSupported}>
                        Docker --storage-opt size= {pquotaSupported ? '(Suportado)' : '(Requer XFS pquota/btrfs)'}
                      </option>
                    </select>
                    <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                      O volume loop cria um disco virtual ext4 montado na pasta de dados e permite expandir o tamanho depois, igual aos contêineres LXC.
                    </p>
                  </div>
                </div>

                {/* Additional Mounts */}
                <div className="pt-4 border-t border-slate-200 dark:border-slate-800 space-y-2.5">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                      Volumes / Bind Mounts adicionais
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        setMounts((prev) => [
                          ...prev,
                          { id: randomId('mnt'), source: '', target: '', readOnly: false },
                        ])
                      }
                      className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-md"
                    >
                      <Plus className="w-3 h-3" />
                      <span>Adicionar mount</span>
                    </button>
                  </div>

                  {mounts.length === 0 ? (
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      Nenhum volume extra configurado além do local de dados principal.
                    </p>
                  ) : (
                    <div className="space-y-2">
                      {mounts.map((m, idx) => (
                        <div key={m.id} className="grid grid-cols-12 gap-2 items-center">
                          <input
                            type="text"
                            value={m.source}
                            onChange={(e) =>
                              setMounts((prev) =>
                                prev.map((item, i) =>
                                  i === idx ? { ...item, source: e.target.value } : item
                                )
                              )
                            }
                            placeholder="/caminho/host ou volume"
                            className="col-span-5 px-2.5 py-1.5 text-xs font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-md"
                          />
                          <input
                            type="text"
                            value={m.target}
                            onChange={(e) =>
                              setMounts((prev) =>
                                prev.map((item, i) =>
                                  i === idx ? { ...item, target: e.target.value } : item
                                )
                              )
                            }
                            placeholder="/caminho/container"
                            className="col-span-4 px-2.5 py-1.5 text-xs font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-md"
                          />
                          <label className="col-span-2 inline-flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-300 cursor-pointer">
                            <input
                              type="checkbox"
                              checked={m.readOnly}
                              onChange={(e) =>
                                setMounts((prev) =>
                                  prev.map((item, i) =>
                                    i === idx ? { ...item, readOnly: e.target.checked } : item
                                  )
                                )
                              }
                              className="rounded border-slate-300 text-sky-600"
                            />
                            <span>RO</span>
                          </label>
                          <button
                            type="button"
                            onClick={() => setMounts((prev) => prev.filter((_, i) => i !== idx))}
                            aria-label="Remover volume"
                            className="col-span-1 p-1.5 text-slate-400 hover:text-rose-600 justify-self-end"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* TAB 4: NETWORK & PORTS */}
            {activeTab === 'network' && (
              <div className="space-y-5">
                {lanSuggestion && (
                  <div
                    className={`p-3.5 rounded-lg border flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
                      brokenLanNetwork && !primaryLanNetwork
                        ? 'bg-amber-50 dark:bg-amber-950/40 border-amber-200 dark:border-amber-900'
                        : 'bg-slate-50 dark:bg-slate-950 border-slate-200 dark:border-slate-800'
                    }`}
                  >
                    <div className="space-y-0.5 min-w-0">
                      <div className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                        IP na rede do servidor ({lanSuggestion.parentInterface} ·{' '}
                        <span className="font-mono">{lanSuggestion.subnet}</span>)
                      </div>
                      <p className="text-[11px] text-slate-600 dark:text-slate-300">
                        {brokenLanNetwork && !primaryLanNetwork
                          ? `A rede "${brokenLanNetwork.name}" aponta para "${brokenLanNetwork.parentInterface}", que é porta da bridge "${brokenLanNetwork.parentMasterBridge}" (causa erro "device or resource busy" no kernel). Corrija para apontar para "${brokenLanNetwork.parentMasterBridge}".`
                          : primaryLanNetwork
                            ? `Use a rede LAN "${primaryLanNetwork.name}" (${primaryLanNetwork.driver} em ${primaryLanNetwork.parentInterface ?? lanSuggestion.parentInterface}) para dar um IP próprio da rede local a este contêiner.`
                            : `A rede "bridge" padrão do Docker não aceita IP da sua LAN. Crie a rede "${lanSuggestion.suggestedNetworkName}" (macvlan em ${lanSuggestion.parentInterface}) para atribuir IPs da faixa ${lanSuggestion.subnet}.`}
                      </p>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      {(brokenLanNetwork && !primaryLanNetwork && onRepairLanNetwork) ||
                      (!isLanNetworkSelected && (primaryLanNetwork || onCreateLanNetwork)) ? (
                        <button
                          type="button"
                          disabled={isCreatingLanNet || isSubmitting}
                          onClick={() => void handleUseOrCreateLanNetwork()}
                          className="px-3 py-1.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-md transition-colors whitespace-nowrap disabled:opacity-50"
                        >
                          {isCreatingLanNet
                            ? brokenLanNetwork && !primaryLanNetwork
                              ? 'Corrigindo rede LAN...'
                              : 'Criando rede LAN...'
                            : brokenLanNetwork && !primaryLanNetwork
                              ? `Corrigir ${brokenLanNetwork.name} → ${brokenLanNetwork.parentMasterBridge}`
                              : primaryLanNetwork
                                ? `Usar ${primaryLanNetwork.name}`
                                : `Criar ${lanSuggestion.suggestedNetworkName} e usar`}
                        </button>
                      ) : null}
                      {isLanNetworkSelected &&
                        !selectedNetworkInfo?.parentMasterBridge &&
                        lanSuggestion.suggestedContainerIp &&
                        staticIpv4.trim() !== lanSuggestion.suggestedContainerIp && (
                          <button
                            type="button"
                            onClick={() => setStaticIpv4(lanSuggestion.suggestedContainerIp ?? '')}
                            className="px-3 py-1.5 text-xs font-medium text-sky-700 dark:text-sky-300 bg-sky-50 dark:bg-sky-950/60 hover:bg-sky-100 dark:hover:bg-sky-950 border border-sky-200 dark:border-sky-800 rounded-md whitespace-nowrap"
                          >
                            Sugerir {lanSuggestion.suggestedContainerIp}
                          </button>
                        )}
                    </div>
                  </div>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label
                      htmlFor="docker-network"
                      className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                    >
                      Rede Docker (--network)
                    </label>
                    <select
                      id="docker-network"
                      value={network}
                      onChange={(e) => {
                        const nextNet = e.target.value;
                        setNetwork(nextNet);
                        const info = networkDetails.find((n) => n.name === nextNet);
                        if (
                          nextNet === 'bridge' ||
                          nextNet === 'host' ||
                          nextNet === 'none' ||
                          (info && !info.supportsStaticIp)
                        ) {
                          setStaticIpv4('');
                        }
                      }}
                      className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                    >
                      {Array.from(
                        new Set([
                          ...networkDetails.map((n) => n.name),
                          ...networks,
                          network,
                        ])
                      ).map((net) => {
                        const info = networkDetails.find((n) => n.name === net);
                        let label = net;
                        if (info?.isLan) {
                          label = info.parentMasterBridge
                            ? `${net} — LAN ${info.driver} (conflito em ${info.parentInterface} → corrigir para ${info.parentMasterBridge})`
                            : `${net} — LAN ${info.driver}${info.subnet ? ` (${info.subnet})` : ''}`;
                        } else if (net === 'bridge') {
                          label = 'bridge — NAT interno Docker';
                        } else if (net === 'host') {
                          label = 'host — Mesma rede do servidor';
                        } else if (net === 'none') {
                          label = 'none — Sem acesso de rede';
                        } else if (info?.subnet) {
                          label = `${net} — ${info.driver} (${info.subnet})`;
                        }
                        return (
                          <option key={net} value={net}>
                            {label}
                          </option>
                        );
                      })}
                    </select>
                  </div>

                  <div>
                    <label
                      htmlFor="docker-static-ip"
                      className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                    >
                      IPv4 estático {isLanNetworkSelected ? '(rede do servidor)' : '(redes customizadas)'}
                    </label>
                    <input
                      id="docker-static-ip"
                      type="text"
                      disabled={staticIpDisabled}
                      value={staticIpDisabled ? '' : staticIpv4}
                      onChange={(e) => setStaticIpv4(e.target.value)}
                      placeholder={
                        staticIpDisabled
                          ? `Indisponível na rede "${network}"`
                          : lanSuggestion?.suggestedContainerIp && isLanNetworkSelected
                            ? `Ex.: ${lanSuggestion.suggestedContainerIp}`
                            : 'Automático'
                      }
                      className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600 disabled:opacity-50"
                    />
                    <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                      {staticIpDisabled
                        ? 'A rede bridge padrão não aceita IP fixo. Use a rede LAN do servidor acima para atribuir um IP da sua rede.'
                        : selectedNetworkInfo?.subnet
                          ? `Sub-rede: ${selectedNetworkInfo.subnet}${selectedNetworkInfo.gateway ? ` · Gateway: ${selectedNetworkInfo.gateway}` : ''}`
                          : 'Informe um IPv4 livre dentro da sub-rede escolhida ou deixe vazio para automático.'}
                    </p>
                  </div>
                </div>

                <div className="pt-4 border-t border-slate-200 dark:border-slate-800 space-y-2.5">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                      Mapeamento de Portas (-p host:container)
                    </span>
                    <button
                      type="button"
                      disabled={network === 'host' || network === 'none' || isLanNetworkSelected}
                      onClick={() =>
                        setPorts((prev) => [
                          ...prev,
                          {
                            id: randomId('prt'),
                            hostPort: 8080,
                            containerPort: 80,
                            protocol: 'tcp',
                          },
                        ])
                      }
                      className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-md disabled:opacity-45"
                    >
                      <Plus className="w-3 h-3" />
                      <span>Adicionar porta</span>
                    </button>
                  </div>

                  {isLanNetworkSelected ? (
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      Na rede LAN direta ({selectedNetworkInfo?.driver}), o contêiner recebe um IP próprio na rede do servidor e todas as portas dele já ficam acessíveis diretamente nesse IP (não é necessário mapear portas no host).
                    </p>
                  ) : ports.length === 0 ? (
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      Nenhuma porta publicada no host.
                    </p>
                  ) : (
                    <div className="space-y-2">
                      {ports.map((p, idx) => (
                        <div key={p.id} className="grid grid-cols-12 gap-2 items-center">
                          <input
                            type="text"
                            value={p.hostIp ?? ''}
                            onChange={(e) =>
                              setPorts((prev) =>
                                prev.map((item, i) =>
                                  i === idx ? { ...item, hostIp: e.target.value || undefined } : item
                                )
                              )
                            }
                            placeholder="IP (0.0.0.0)"
                            className="col-span-3 px-2.5 py-1.5 text-xs font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-md"
                          />
                          <input
                            type="number"
                            min={1}
                            max={65535}
                            value={p.hostPort}
                            onChange={(e) =>
                              setPorts((prev) =>
                                prev.map((item, i) =>
                                  i === idx ? { ...item, hostPort: Number(e.target.value) } : item
                                )
                              )
                            }
                            placeholder="Porta host"
                            className="col-span-3 px-2.5 py-1.5 text-xs font-mono tabular-nums bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-md"
                          />
                          <input
                            type="number"
                            min={1}
                            max={65535}
                            value={p.containerPort}
                            onChange={(e) =>
                              setPorts((prev) =>
                                prev.map((item, i) =>
                                  i === idx
                                    ? { ...item, containerPort: Number(e.target.value) }
                                    : item
                                )
                              )
                            }
                            placeholder="Porta contêiner"
                            className="col-span-3 px-2.5 py-1.5 text-xs font-mono tabular-nums bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-md"
                          />
                          <select
                            value={p.protocol}
                            onChange={(e) =>
                              setPorts((prev) =>
                                prev.map((item, i) =>
                                  i === idx
                                    ? { ...item, protocol: e.target.value === 'udp' ? 'udp' : 'tcp' }
                                    : item
                                )
                              )
                            }
                            className="col-span-2 px-2 py-1.5 text-xs font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-md"
                          >
                            <option value="tcp">TCP</option>
                            <option value="udp">UDP</option>
                          </select>
                          <button
                            type="button"
                            onClick={() => setPorts((prev) => prev.filter((_, i) => i !== idx))}
                            aria-label="Remover porta"
                            className="col-span-1 p-1.5 text-slate-400 hover:text-rose-600 justify-self-end"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* TAB 5: ENV VARS */}
            {activeTab === 'env' && (
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                    Variáveis de Ambiente (-e CHAVE=VALOR)
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      setEnvVars((prev) => [...prev, { id: randomId('env'), key: '', value: '' }])
                    }
                    className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-md"
                  >
                    <Plus className="w-3 h-3" />
                    <span>Adicionar variável</span>
                  </button>
                </div>

                {envVars.length === 0 ? (
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Nenhuma variável de ambiente configurada.
                  </p>
                ) : (
                  <div className="space-y-2">
                    {envVars.map((env, idx) => (
                      <div key={env.id} className="grid grid-cols-12 gap-2 items-center">
                        <input
                          type="text"
                          value={env.key}
                          onChange={(e) =>
                            setEnvVars((prev) =>
                              prev.map((item, i) =>
                                i === idx ? { ...item, key: e.target.value } : item
                              )
                            )
                          }
                          placeholder="CHAVE"
                          className="col-span-5 px-2.5 py-1.5 text-xs font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-md"
                        />
                        <input
                          type="text"
                          value={env.value}
                          onChange={(e) =>
                            setEnvVars((prev) =>
                              prev.map((item, i) =>
                                i === idx ? { ...item, value: e.target.value } : item
                              )
                            )
                          }
                          placeholder="valor"
                          className="col-span-6 px-2.5 py-1.5 text-xs font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-md"
                        />
                        <button
                          type="button"
                          onClick={() => setEnvVars((prev) => prev.filter((_, i) => i !== idx))}
                          aria-label="Remover variável"
                          className="col-span-1 p-1.5 text-slate-400 hover:text-rose-600 justify-self-end"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          <footer className="px-6 py-4 border-t border-slate-200 dark:border-slate-800 flex items-center justify-end gap-2.5 shrink-0 bg-slate-50/70 dark:bg-slate-950/40">
            <button
              type="button"
              disabled={isSubmitting}
              onClick={onClose}
              className="px-4 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg transition-colors"
            >
              Cancelar
            </button>
            <button
              type="submit"
              disabled={isSubmitting}
              className="px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-lg transition-colors disabled:opacity-50"
            >
              {isSubmitting
                ? isEdit
                  ? 'Salvando...'
                  : 'Criando contêiner...'
                : isEdit
                  ? 'Salvar alterações'
                  : 'Criar Contêiner'}
            </button>
          </footer>
        </form>
      </div>
    </div>
  );
}
