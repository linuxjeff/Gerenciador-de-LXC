import { AlertCircle, CheckCircle2, HardDriveDownload, Network, Sparkles, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type {
  BackingStoreType,
  ContainerFilesystem,
  CreateContainerPayload,
  IpPoolOverviewResponse,
  LxcCachedImage,
  LxcDistroOption,
  NetworkDefaultsResponse,
} from '../types/lxc.ts';

interface CreateContainerModalProps {
  isOpen: boolean;
  isSubmitting: boolean;
  errorMessage: string | null;
  distros: LxcDistroOption[];
  cachedImages?: LxcCachedImage[];
  initialImage?: string | null;
  networkDefaults: NetworkDefaultsResponse;
  ipPoolOverview?: IpPoolOverviewResponse | null;
  onManageImages?: () => void;
  onManageIpPools?: () => void;
  onManageNetworkDrivers?: () => void;
  onClose: () => void;
  onSubmit: (payload: CreateContainerPayload) => Promise<void>;
}

type ModalTab = 'system' | 'storage' | 'network';

const DISK_QUOTA_PRESETS = ['4 GB', '8 GB', '16 GB', '32 GB', '64 GB'];

const FILESYSTEM_OPTIONS: Array<{
  value: ContainerFilesystem;
  label: string;
}> = [
  { value: 'ext4', label: 'ext4 (Padrão Debian 13)' },
  { value: 'xfs', label: 'xfs (Alto desempenho)' },
  { value: 'btrfs', label: 'btrfs (Snapshots e compressão)' },
  { value: 'dir', label: 'dir (Diretório no rootfs)' },
];

const BACKING_STORE_OPTIONS: Array<{
  value: BackingStoreType;
  label: string;
}> = [
  { value: 'loop', label: 'loop (Arquivo rootdev com cota)' },
  { value: 'lvm', label: 'lvm (Volume lógico)' },
  { value: 'btrfs', label: 'btrfs (Subvolume)' },
  { value: 'zfs', label: 'zfs (Dataset ZFS)' },
  { value: 'dir', label: 'dir (Sem cota de bloco)' },
];

function buildTimestampName(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `ct-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(
    now.getHours()
  )}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

export function CreateContainerModal({
  isOpen,
  isSubmitting,
  errorMessage,
  distros,
  cachedImages = [],
  initialImage = null,
  networkDefaults,
  ipPoolOverview = null,
  onManageImages,
  onManageIpPools,
  onManageNetworkDrivers,
  onClose,
  onSubmit,
}: CreateContainerModalProps) {
  const [activeTab, setActiveTab] = useState<ModalTab>('system');
  const [name, setName] = useState('');
  const [selectedDistroId, setSelectedDistroId] = useState('debian|trixie|default');
  const [cpuLimit, setCpuLimit] = useState('1 vCPU');
  const [memoryLimit, setMemoryLimit] = useState('1024 MB');
  const [swapLimit, setSwapLimit] = useState('512 MB');
  const [quotaMode, setQuotaMode] = useState<string>('10 GB');
  const [customQuotaGb, setCustomQuotaGb] = useState('15');
  const [filesystem, setFilesystem] = useState<ContainerFilesystem>('ext4');
  const [backingStore, setBackingStore] = useState<BackingStoreType>('loop');

  const [useStaticIp, setUseStaticIp] = useState(true);
  const [netType, setNetType] = useState<'veth' | 'macvlan'>('veth');
  const [macvlanMode, setMacvlanMode] = useState<'bridge' | 'vepa' | 'private' | 'passthru'>('bridge');
  const [selectedPoolId, setSelectedPoolId] = useState('');
  const [ipSearch, setIpSearch] = useState('');
  const [bridge, setBridge] = useState(networkDefaults.bridge);
  const [ipv4Cidr, setIpv4Cidr] = useState(networkDefaults.suggestedIpCidr);
  const [gateway, setGateway] = useState(networkDefaults.gateway);
  const [dns, setDns] = useState(networkDefaults.dns);

  const [autostart, setAutostart] = useState(false);
  const [startAfterCreate, setStartAfterCreate] = useState(true);

  const enabledPools = useMemo(
    () => (ipPoolOverview?.pools ?? []).filter((pool) => pool.enabled),
    [ipPoolOverview]
  );
  const hasEnabledPools = enabledPools.length > 0;

  const selectedPool = useMemo(
    () => enabledPools.find((pool) => pool.id === selectedPoolId) ?? enabledPools[0] ?? null,
    [enabledPools, selectedPoolId]
  );

  const usedIpMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of ipPoolOverview?.usedIps ?? []) {
      map.set(item.ip, item.owner);
    }
    return map;
  }, [ipPoolOverview]);

  const filteredPoolIps = useMemo(() => {
    if (!selectedPool) return [];
    const q = ipSearch.trim().toLowerCase();
    if (!q) return selectedPool.availableIps;
    return selectedPool.availableIps.filter((ip) => ip.includes(q));
  }, [selectedPool, ipSearch]);

  const cachedOptionList = useMemo(() => {
    const seen = new Set<string>();
    const items: Array<{ id: string; label: string; sizeMb: number }> = [];
    for (const img of cachedImages) {
      const optionId = `${img.distro}|${img.release}|${img.variant || 'default'}`;
      if (seen.has(optionId)) continue;
      seen.add(optionId);
      items.push({
        id: optionId,
        label: `${img.distro}:${img.release} (${img.arch} · em cache local)`,
        sizeMb: Math.round((img.sizeBytes || 0) / (1024 * 1024)),
      });
    }
    return items;
  }, [cachedImages]);

  const cachedKeySet = useMemo(
    () => new Set(cachedOptionList.map((item) => item.id.toLowerCase())),
    [cachedOptionList]
  );

  const remoteDistros = useMemo(
    () => distros.filter((d) => !cachedKeySet.has(d.id.toLowerCase())),
    [distros, cachedKeySet]
  );

  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (!isOpen) {
      wasOpenRef.current = false;
      return;
    }

    const justOpened = !wasOpenRef.current;
    wasOpenRef.current = true;

    if (justOpened) {
      setActiveTab('system');
      setName(buildTimestampName());
      setIpSearch('');

      const defaultPool =
        enabledPools.find((p) => p.id === ipPoolOverview?.suggestedPoolId) ??
        enabledPools.find((p) => p.availableIps.length > 0) ??
        enabledPools[0] ??
        null;

      if (defaultPool) {
        setSelectedPoolId(defaultPool.id);
        setBridge(defaultPool.bridge);
        setGateway(defaultPool.gateway);
        setDns(defaultPool.dns);
        setIpv4Cidr(
          defaultPool.availableIps[0]
            ? `${defaultPool.availableIps[0]}/${defaultPool.cidrPrefix}`
            : ''
        );
      } else {
        setSelectedPoolId('');
        setBridge(networkDefaults.bridge);
        setIpv4Cidr(networkDefaults.suggestedIpCidr);
        setGateway(networkDefaults.gateway);
        setDns(networkDefaults.dns);
      }

      if (initialImage) {
        const normalized = initialImage.trim().toLowerCase();
        const colonMatch = normalized.match(/^([^:/|]+)[:/]([^:/|]+)(?:[:/]([^:/|]+))?$/);
        if (colonMatch) {
          setSelectedDistroId(`${colonMatch[1]}|${colonMatch[2]}|${colonMatch[3] || 'default'}`);
        } else {
          setSelectedDistroId(initialImage);
        }
      } else if (cachedOptionList.length > 0) {
        setSelectedDistroId(cachedOptionList[0].id);
      } else if (distros.length > 0) {
        setSelectedDistroId(distros[0].id);
      }
    } else if (!selectedPoolId && enabledPools.length > 0) {
      const defaultPool =
        enabledPools.find((p) => p.id === ipPoolOverview?.suggestedPoolId) ??
        enabledPools.find((p) => p.availableIps.length > 0) ??
        enabledPools[0];
      if (defaultPool) {
        setSelectedPoolId(defaultPool.id);
        setBridge(defaultPool.bridge);
        setGateway(defaultPool.gateway);
        setDns(defaultPool.dns);
        setIpv4Cidr(
          defaultPool.availableIps[0]
            ? `${defaultPool.availableIps[0]}/${defaultPool.cidrPrefix}`
            : ''
        );
      }
    }
  }, [isOpen, networkDefaults, initialImage, cachedOptionList, distros, enabledPools, ipPoolOverview?.suggestedPoolId, selectedPoolId]);

  if (!isOpen) return null;

  const isSelectedCached = cachedKeySet.has(selectedDistroId.toLowerCase());

  const handlePoolChange = (nextPoolId: string) => {
    setSelectedPoolId(nextPoolId);
    setIpSearch('');
    const pool = enabledPools.find((p) => p.id === nextPoolId);
    if (pool) {
      setBridge(pool.bridge);
      setGateway(pool.gateway);
      setDns(pool.dns);
      setIpv4Cidr(
        pool.availableIps[0] ? `${pool.availableIps[0]}/${pool.cidrPrefix}` : ''
      );
    }
  };

  const manualIpOnly = ipv4Cidr.trim().split('/')[0] ?? '';
  const manualIpCollisionOwner =
    useStaticIp && !hasEnabledPools && manualIpOnly ? usedIpMap.get(manualIpOnly) ?? null : null;
  const poolExhausted =
    useStaticIp && hasEnabledPools && (!selectedPool || selectedPool.availableIps.length === 0 || !ipv4Cidr);
  const ipSelectionBlocked = Boolean(manualIpCollisionOwner) || poolExhausted;

  const handleFilesystemChange = (nextFs: ContainerFilesystem) => {
    setFilesystem(nextFs);
    if (nextFs === 'dir') {
      setBackingStore('dir');
    } else if (nextFs === 'btrfs') {
      setBackingStore('btrfs');
    } else if (backingStore === 'dir' || backingStore === 'btrfs') {
      setBackingStore('loop');
    }
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const diskQuota =
      quotaMode === 'custom' ? `${customQuotaGb.trim() || '10'} GB` : quotaMode;

    await onSubmit({
      name,
      image: selectedDistroId,
      cpuLimit,
      memoryLimit,
      swapLimit,
      diskQuota,
      filesystem,
      backingStore,
      bridge,
      netType,
      macvlanMode: netType === 'macvlan' ? macvlanMode : undefined,
      ipv4Cidr: useStaticIp ? ipv4Cidr : undefined,
      gateway: useStaticIp ? gateway : undefined,
      dns: useStaticIp ? dns : undefined,
      autostart,
      startAfterCreate,
    });
  };

  const isDirBacking = backingStore === 'dir';

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/50 backdrop-blur-[1px]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="create-container-title"
    >
      <div className="w-full max-w-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-lg overflow-hidden">
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-200 dark:border-slate-800">
          <h2
            id="create-container-title"
            className="font-display text-base font-semibold text-slate-900 dark:text-slate-100"
          >
            Novo contêiner LXC (Debian 13)
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Fechar janela"
            className="p-1.5 text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100 rounded-md"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="px-5 pt-3 border-b border-slate-200 dark:border-slate-800 flex items-center gap-1">
          {(
            [
              { id: 'system', label: '1. Sistema' },
              { id: 'storage', label: '2. Hardware e Disco' },
              { id: 'network', label: '3. Rede Bridge' },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id)}
              className={`px-3 py-2 text-xs font-medium border-b-2 transition-colors whitespace-nowrap shrink-0 ${
                activeTab === tab.id
                  ? 'border-slate-900 text-slate-900 dark:border-sky-400 dark:text-sky-400'
                  : 'border-transparent text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <form onSubmit={handleSubmit} className="p-5 space-y-4">
          {errorMessage && (
            <div className="px-3.5 py-2.5 text-xs font-medium text-rose-800 dark:text-rose-200 bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-900 rounded-lg">
              {errorMessage}
            </div>
          )}

          {activeTab === 'system' && (
            <div className="space-y-4">
              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label
                    htmlFor="lxc-name"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300"
                  >
                    Nome do contêiner
                  </label>
                  <button
                    type="button"
                    onClick={() => setName(buildTimestampName())}
                    className="inline-flex items-center gap-1 text-xs text-sky-700 dark:text-sky-400 hover:underline"
                  >
                    <Sparkles className="w-3 h-3" />
                    <span>Gerar carimbo de tempo</span>
                  </button>
                </div>
                <input
                  id="lxc-name"
                  type="text"
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="ct-20261129-113000"
                  className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                />
              </div>

              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label
                    htmlFor="lxc-distro"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300"
                  >
                    Imagem / Distribuição LXC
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
                <select
                  id="lxc-distro"
                  value={selectedDistroId}
                  onChange={(e) => setSelectedDistroId(e.target.value)}
                  className="w-full px-3 py-2 text-sm bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                >
                  {cachedOptionList.length > 0 && (
                    <optgroup label="Em cache local (criação rápida — pula download)">
                      {cachedOptionList.map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.label}
                          {item.sizeMb > 0 ? ` · ${item.sizeMb} MB` : ''}
                        </option>
                      ))}
                    </optgroup>
                  )}
                  <optgroup label="Repositório remoto (baixa ao criar)">
                    {remoteDistros.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.label}
                      </option>
                    ))}
                  </optgroup>
                </select>
                <p
                  className={`mt-1.5 text-xs flex items-center gap-1.5 ${
                    isSelectedCached
                      ? 'text-emerald-700 dark:text-emerald-400'
                      : 'text-slate-500 dark:text-slate-400'
                  }`}
                >
                  {isSelectedCached ? (
                    <>
                      <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                      <span>
                        Imagem já disponível no cache local — o download será pulado na criação.
                      </span>
                    </>
                  ) : (
                    <span>
                      Será baixada da internet ao criar. Baixe antes na aba Imagens para criação instantânea.
                    </span>
                  )}
                </p>
              </div>

              <div className="space-y-2.5 pt-1">
                <label className="flex items-center gap-2.5 text-sm text-slate-700 dark:text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={autostart}
                    onChange={(e) => setAutostart(e.target.checked)}
                    className="w-4 h-4 rounded border-slate-300 dark:border-slate-700 text-sky-600 focus:ring-sky-600"
                  />
                  <span>Iniciar automaticamente junto com o host (lxc.start.auto)</span>
                </label>

                <label className="flex items-center gap-2.5 text-sm text-slate-700 dark:text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={startAfterCreate}
                    onChange={(e) => setStartAfterCreate(e.target.checked)}
                    className="w-4 h-4 rounded border-slate-300 dark:border-slate-700 text-sky-600 focus:ring-sky-600"
                  />
                  <span>Iniciar contêiner imediatamente após a criação</span>
                </label>
              </div>
            </div>
          )}

          {activeTab === 'storage' && (
            <div className="space-y-4">
              <div className="grid grid-cols-3 gap-3">
                <div>
                  <label
                    htmlFor="lxc-cpu"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                  >
                    vCPUs
                  </label>
                  <select
                    id="lxc-cpu"
                    value={cpuLimit}
                    onChange={(e) => setCpuLimit(e.target.value)}
                    className="w-full px-3 py-2 text-sm bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                  >
                    <option value="1 vCPU">1 vCPU</option>
                    <option value="2 vCPU">2 vCPU</option>
                    <option value="4 vCPU">4 vCPU</option>
                  </select>
                </div>

                <div>
                  <label
                    htmlFor="lxc-memory"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                  >
                    Memória RAM
                  </label>
                  <select
                    id="lxc-memory"
                    value={memoryLimit}
                    onChange={(e) => setMemoryLimit(e.target.value)}
                    className="w-full px-3 py-2 text-sm bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                  >
                    <option value="256 MB">256 MB</option>
                    <option value="512 MB">512 MB</option>
                    <option value="1024 MB">1024 MB</option>
                    <option value="2048 MB">2048 MB</option>
                  </select>
                </div>

                <div>
                  <label
                    htmlFor="lxc-swap"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                  >
                    SWAP (Cgroups v2)
                  </label>
                  <select
                    id="lxc-swap"
                    value={swapLimit}
                    onChange={(e) => setSwapLimit(e.target.value)}
                    className="w-full px-3 py-2 text-sm bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                  >
                    <option value="0 MB">0 MB</option>
                    <option value="256 MB">256 MB</option>
                    <option value="512 MB">512 MB</option>
                    <option value="1024 MB">1024 MB</option>
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label
                    htmlFor="lxc-filesystem"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                  >
                    Filesystem do contêiner
                  </label>
                  <select
                    id="lxc-filesystem"
                    value={filesystem}
                    onChange={(e) =>
                      handleFilesystemChange(e.target.value as ContainerFilesystem)
                    }
                    className="w-full px-3 py-2 text-sm bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                  >
                    {FILESYSTEM_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label
                    htmlFor="lxc-backing"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                  >
                    Backend (-B)
                  </label>
                  <select
                    id="lxc-backing"
                    value={backingStore}
                    onChange={(e) => setBackingStore(e.target.value as BackingStoreType)}
                    className="w-full px-3 py-2 text-sm bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                  >
                    {BACKING_STORE_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <label
                  htmlFor="lxc-disk-quota"
                  className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                >
                  Cota de disco virtual
                </label>
                <div className="flex items-center gap-2">
                  <select
                    id="lxc-disk-quota"
                    disabled={isDirBacking}
                    value={quotaMode}
                    onChange={(e) => setQuotaMode(e.target.value)}
                    className="flex-1 px-3 py-2 text-sm bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600 disabled:opacity-50"
                  >
                    <option value="10 GB">10 GB</option>
                    {DISK_QUOTA_PRESETS.map((preset) => (
                      <option key={preset} value={preset}>
                        {preset}
                      </option>
                    ))}
                    <option value="custom">Personalizado (GB)</option>
                  </select>

                  {quotaMode === 'custom' && !isDirBacking && (
                    <div className="flex items-center gap-1.5">
                      <input
                        type="number"
                        min={1}
                        max={500}
                        required
                        aria-label="Tamanho da cota em GB"
                        value={customQuotaGb}
                        onChange={(e) => setCustomQuotaGb(e.target.value)}
                        className="w-24 px-3 py-2 text-sm font-mono tabular-nums bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                      />
                      <span className="text-xs font-mono text-slate-500 dark:text-slate-400">
                        GB
                      </span>
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}

          {activeTab === 'network' && (
            <div className="space-y-4">
              <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                    Driver de rede do contêiner
                  </span>
                  {onManageNetworkDrivers && (
                    <button
                      type="button"
                      onClick={() => {
                        onClose();
                        onManageNetworkDrivers();
                      }}
                      className="text-xs font-medium text-sky-700 dark:text-sky-400 hover:underline"
                    >
                      Configurar Bridge & Macvlan
                    </button>
                  )}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => setNetType('veth')}
                    className={`px-3 py-2 text-left rounded-lg border text-xs transition-colors ${
                      netType === 'veth'
                        ? 'bg-white dark:bg-slate-900 border-sky-600 text-slate-900 dark:text-slate-100 ring-1 ring-sky-600'
                        : 'bg-white/50 dark:bg-slate-900/40 border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400'
                    }`}
                  >
                    <div className="font-semibold">Bridge (veth)</div>
                    <div className="text-[11px] opacity-80">
                      Conecta em uma bridge Linux (br0, lxcbr0)
                    </div>
                  </button>

                  <button
                    type="button"
                    onClick={() => setNetType('macvlan')}
                    className={`px-3 py-2 text-left rounded-lg border text-xs transition-colors ${
                      netType === 'macvlan'
                        ? 'bg-white dark:bg-slate-900 border-sky-600 text-slate-900 dark:text-slate-100 ring-1 ring-sky-600'
                        : 'bg-white/50 dark:bg-slate-900/40 border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400'
                    }`}
                  >
                    <div className="font-semibold">Macvlan (macvlan)</div>
                    <div className="text-[11px] opacity-80">
                      Liga direto na interface física (ex.: enp3s0f0)
                    </div>
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label
                    htmlFor="lxc-bridge"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                  >
                    {netType === 'macvlan'
                      ? 'Interface pai Macvlan (lxc.net.0.link)'
                      : 'Bridge do host (lxc.net.0.link)'}
                  </label>
                  <input
                    id="lxc-bridge"
                    type="text"
                    required
                    value={bridge}
                    onChange={(e) => setBridge(e.target.value)}
                    placeholder={netType === 'macvlan' ? 'enp3s0f0' : 'br0'}
                    className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                  />
                  {netType === 'veth' &&
                    ipPoolOverview &&
                    ipPoolOverview.detectedBridges.length > 0 &&
                    !ipPoolOverview.detectedBridges.includes(bridge.trim()) && (
                      <p className="mt-1 text-[11px] text-amber-700 dark:text-amber-400">
                        Bridges detectadas neste servidor:{' '}
                        <span className="font-mono">{ipPoolOverview.detectedBridges.join(', ')}</span>
                      </p>
                    )}
                </div>

                {netType === 'macvlan' ? (
                  <div>
                    <label
                      htmlFor="lxc-macvlan-mode"
                      className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                    >
                      Modo Macvlan
                    </label>
                    <select
                      id="lxc-macvlan-mode"
                      value={macvlanMode}
                      onChange={(e) =>
                        setMacvlanMode(e.target.value as 'bridge' | 'vepa' | 'private' | 'passthru')
                      }
                      className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                    >
                      <option value="bridge">bridge (padrão)</option>
                      <option value="vepa">vepa</option>
                      <option value="private">private</option>
                      <option value="passthru">passthru</option>
                    </select>
                  </div>
                ) : (
                  <div className="flex items-end pb-2">
                    <label className="flex items-center gap-2.5 text-sm text-slate-700 dark:text-slate-300 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={useStaticIp}
                        onChange={(e) => setUseStaticIp(e.target.checked)}
                        className="w-4 h-4 rounded border-slate-300 dark:border-slate-700 text-sky-600 focus:ring-sky-600"
                      />
                      <span>Injetar IP estático no rootdev</span>
                    </label>
                  </div>
                )}
              </div>

              {netType === 'macvlan' && (
                <div>
                  <label className="flex items-center gap-2.5 text-sm text-slate-700 dark:text-slate-300 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={useStaticIp}
                      onChange={(e) => setUseStaticIp(e.target.checked)}
                      className="w-4 h-4 rounded border-slate-300 dark:border-slate-700 text-sky-600 focus:ring-sky-600"
                    />
                    <span>Injetar IP estático no rootdev</span>
                  </label>
                </div>
              )}

              {useStaticIp && (
                <div className="space-y-3">
                  {hasEnabledPools && selectedPool ? (
                    <>
                      <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 space-y-2.5">
                        <div className="flex items-center justify-between gap-2">
                          <label
                            htmlFor="lxc-ip-pool"
                            className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-700 dark:text-slate-300"
                          >
                            <Network className="w-3.5 h-3.5 text-sky-600 dark:text-sky-400" />
                            <span>Faixa de IP do servidor</span>
                          </label>
                          {onManageIpPools && (
                            <button
                              type="button"
                              onClick={() => {
                                onClose();
                                onManageIpPools();
                              }}
                              className="text-xs font-medium text-sky-700 dark:text-sky-400 hover:underline"
                            >
                              Gerenciar faixas de IP
                            </button>
                          )}
                        </div>

                        <select
                          id="lxc-ip-pool"
                          value={selectedPool.id}
                          onChange={(e) => handlePoolChange(e.target.value)}
                          className="w-full px-3 py-2 text-xs font-mono bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                        >
                          {enabledPools.map((pool) => (
                            <option key={pool.id} value={pool.id}>
                              {pool.name} · {pool.startIp}–{pool.endIp}/{pool.cidrPrefix} ({pool.availableCount}{' '}
                              livres)
                            </option>
                          ))}
                        </select>

                        {selectedPool.availableIps.length === 0 ? (
                          <div className="flex items-start gap-2 text-xs text-rose-700 dark:text-rose-300 bg-rose-50 dark:bg-rose-950/50 border border-rose-200 dark:border-rose-900 rounded-md px-2.5 py-2">
                            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                            <span>
                              Todos os {selectedPool.totalIps} IPs desta faixa estão ocupados ou reservados. Amplie a faixa ou cadastre outra para continuar.
                            </span>
                          </div>
                        ) : (
                          <p className="text-[11px] text-emerald-700 dark:text-emerald-400">
                            Somente IPs ainda não utilizados são listados ({selectedPool.availableCount}{' '}
                            livres · {selectedPool.usedCount} ocupados nesta faixa).
                          </p>
                        )}
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                        <div>
                          <label
                            htmlFor="lxc-ipv4-select"
                            className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                          >
                            IPv4 / CIDR disponível
                          </label>
                          {selectedPool.availableIps.length > 15 && (
                            <input
                              type="text"
                              value={ipSearch}
                              onChange={(e) => setIpSearch(e.target.value)}
                              placeholder="Filtrar IP (ex.: .120)"
                              aria-label="Filtrar IPs disponíveis"
                              className="w-full mb-1.5 px-2.5 py-1 text-xs font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-700 rounded-md focus:outline-none focus:ring-1 focus:ring-sky-600"
                            />
                          )}
                          <select
                            id="lxc-ipv4-select"
                            required
                            disabled={selectedPool.availableIps.length === 0}
                            value={ipv4Cidr}
                            onChange={(e) => setIpv4Cidr(e.target.value)}
                            className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600 disabled:opacity-50"
                          >
                            {filteredPoolIps.length === 0 ? (
                              <option value="">Nenhum IP correspondente</option>
                            ) : (
                              filteredPoolIps.map((ip) => {
                                const full = `${ip}/${selectedPool.cidrPrefix}`;
                                return (
                                  <option key={full} value={full}>
                                    {full}
                                  </option>
                                );
                              })
                            )}
                          </select>
                        </div>

                        <div>
                          <label
                            htmlFor="lxc-gw"
                            className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                          >
                            Gateway
                          </label>
                          <input
                            id="lxc-gw"
                            type="text"
                            required
                            value={gateway}
                            onChange={(e) => setGateway(e.target.value)}
                            placeholder="10.0.0.1"
                            className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                          />
                        </div>

                        <div>
                          <label
                            htmlFor="lxc-dns"
                            className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                          >
                            Servidor DNS
                          </label>
                          <input
                            id="lxc-dns"
                            type="text"
                            required
                            value={dns}
                            onChange={(e) => setDns(e.target.value)}
                            placeholder="10.0.0.1"
                            className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                          />
                        </div>
                      </div>
                    </>
                  ) : (
                    <>
                      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 rounded-lg bg-sky-50/80 dark:bg-sky-950/40 border border-sky-200 dark:border-sky-900 text-xs text-sky-900 dark:text-sky-200">
                        <span>
                          Cadastre a faixa de IPs utilizáveis do servidor para listar automaticamente apenas endereços livres.
                        </span>
                        {onManageIpPools && (
                          <button
                            type="button"
                            onClick={() => {
                              onClose();
                              onManageIpPools();
                            }}
                            className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-sky-800 dark:text-sky-200 bg-white dark:bg-slate-900 hover:bg-sky-100 dark:hover:bg-slate-800 border border-sky-300 dark:border-sky-800 rounded-md whitespace-nowrap"
                          >
                            <Network className="w-3 h-3" />
                            <span>Cadastrar faixa de IP</span>
                          </button>
                        )}
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                        <div>
                          <label
                            htmlFor="lxc-ipv4"
                            className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                          >
                            IPv4 / CIDR
                          </label>
                          <input
                            id="lxc-ipv4"
                            type="text"
                            required
                            value={ipv4Cidr}
                            onChange={(e) => setIpv4Cidr(e.target.value)}
                            placeholder="10.0.5.100/16"
                            className={`w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border rounded-lg focus:outline-none focus:ring-2 ${
                              manualIpCollisionOwner
                                ? 'border-rose-400 focus:ring-rose-500'
                                : 'border-slate-300 dark:border-slate-700 focus:ring-sky-600'
                            }`}
                          />
                        </div>

                        <div>
                          <label
                            htmlFor="lxc-gw"
                            className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                          >
                            Gateway
                          </label>
                          <input
                            id="lxc-gw"
                            type="text"
                            required
                            value={gateway}
                            onChange={(e) => setGateway(e.target.value)}
                            placeholder="10.0.0.1"
                            className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                          />
                        </div>

                        <div>
                          <label
                            htmlFor="lxc-dns"
                            className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                          >
                            Servidor DNS
                          </label>
                          <input
                            id="lxc-dns"
                            type="text"
                            required
                            value={dns}
                            onChange={(e) => setDns(e.target.value)}
                            placeholder="10.0.0.1"
                            className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                          />
                        </div>
                      </div>

                      {manualIpCollisionOwner && (
                        <div className="flex items-start gap-2 text-xs text-rose-700 dark:text-rose-300 bg-rose-50 dark:bg-rose-950/50 border border-rose-200 dark:border-rose-900 rounded-lg px-3 py-2">
                          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                          <span>
                            O IP <span className="font-mono font-semibold">{manualIpOnly}</span> já está em uso por{' '}
                            <strong>{manualIpCollisionOwner}</strong>. Informe um IP ainda não utilizado.
                          </span>
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}

              <p className="text-xs text-slate-500 dark:text-slate-400">
                Configura <span className="font-mono">lxc.net.0</span> na bridge selecionada e grava a rede estática dentro do guest (<span className="font-mono">systemd-networkd</span>, <span className="font-mono">interfaces</span>, <span className="font-mono">NetworkManager</span> e <span className="font-mono">resolv.conf</span>).
              </p>
            </div>
          )}

          <div className="flex items-center justify-between gap-2.5 pt-3 border-t border-slate-200 dark:border-slate-800">
            <span className="text-xs text-slate-500 dark:text-slate-400 font-mono truncate">
              {filesystem} ({backingStore}) · {isDirBacking ? 'Compartilhada' : quotaMode === 'custom' ? `${customQuotaGb || 10} GB` : quotaMode} · {bridge}
            </span>

            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 text-sm font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg transition-colors whitespace-nowrap"
              >
                Cancelar
              </button>
              <button
                type="submit"
                disabled={isSubmitting || ipSelectionBlocked}
                className="px-4 py-2 text-sm font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-lg transition-colors disabled:opacity-50 whitespace-nowrap"
              >
                {isSubmitting ? 'Criando...' : 'Criar contêiner'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
