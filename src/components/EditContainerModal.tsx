import {
  Check,
  Copy,
  Plus,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import type {
  LxcContainerConfig,
  LxcCustomParam,
  LxcEnvVar,
  LxcLogLevel,
  LxcMountEntry,
  LxcNetType,
  SystemLogEntry,
  UpdateContainerConfigPayload,
} from '../types/lxc.ts';
import { lxcClient } from '../services/lxcClient.ts';
import { copyToClipboard } from '../utils/clipboard.ts';

interface EditContainerModalProps {
  isOpen: boolean;
  containerName: string | null;
  initialConfig: LxcContainerConfig | null;
  allowRename?: boolean;
  isLoading: boolean;
  isSubmitting: boolean;
  errorMessage: string | null;
  onClose: () => void;
  onRetryLoad: () => void;
  onSubmit: (
    originalName: string,
    payload: UpdateContainerConfigPayload
  ) => Promise<void>;
}

type EditorTab =
  | 'system'
  | 'hardware'
  | 'storage'
  | 'network'
  | 'security'
  | 'advanced';

const TAB_ITEMS: Array<{ id: EditorTab; label: string }> = [
  { id: 'system', label: '1. Sistema e Boot' },
  { id: 'hardware', label: '2. Hardware' },
  { id: 'storage', label: '3. Disco e RootFS' },
  { id: 'network', label: '4. Rede' },
  { id: 'security', label: '5. Segurança e Montagens' },
  { id: 'advanced', label: '6. Avançado e Config' },
];

const LOG_LEVELS: LxcLogLevel[] = ['ERROR', 'WARN', 'INFO', 'NOTICE', 'DEBUG', 'TRACE'];
const NET_TYPES: Array<{ value: LxcNetType; label: string }> = [
  { value: 'veth', label: 'veth (Bridge virtual padrão)' },
  { value: 'macvlan', label: 'macvlan (Subinterface direta)' },
  { value: 'phys', label: 'phys (Interface física dedicada)' },
  { value: 'empty', label: 'empty (Apenas loopback)' },
  { value: 'none', label: 'none (Sem namespace de rede)' },
];

const ARCH_OPTIONS = ['amd64', 'arm64', 'i386', 'armhf'];
const ARCH_ALIASES: Record<string, string> = {
  amd64: 'amd64',
  x86_64: 'amd64',
  'x86-64': 'amd64',
  linux64: 'amd64',
  x64: 'amd64',
  i386: 'i386',
  i686: 'i386',
  x86: 'i386',
  ia32: 'i386',
  linux32: 'i386',
  arm64: 'arm64',
  aarch64: 'arm64',
  armv8: 'arm64',
  armhf: 'armhf',
  armv7l: 'armhf',
  arm: 'armhf',
};

function normalizeClientArch(raw: string | undefined | null): string {
  const withoutComment = (raw ?? '').split('#')[0] ?? '';
  const cleaned = withoutComment.trim().toLowerCase();
  if (!cleaned) return 'amd64';
  const mapped = ARCH_ALIASES[cleaned] ?? cleaned;
  return ARCH_OPTIONS.includes(mapped) ? mapped : 'amd64';
}

const APPARMOR_PRESETS = [
  'generated',
  'unconfined',
  'lxc-container-default-cgns',
  'lxc-container-default-with-nesting',
];

function extractDiskGb(diskQuota: string): number | null {
  const match = diskQuota.trim().toUpperCase().match(/^(\d{1,4})\s*(G|GB)$/);
  return match ? Number(match[1]) : null;
}

function generateClientMac(): string {
  const hex = () =>
    Math.floor(Math.random() * 256)
      .toString(16)
      .padStart(2, '0');
  return `00:16:3e:${hex()}:${hex()}:${hex()}`;
}

export function EditContainerModal({
  isOpen,
  containerName,
  initialConfig,
  allowRename = true,
  isLoading,
  isSubmitting,
  errorMessage,
  onClose,
  onRetryLoad,
  onSubmit,
}: EditContainerModalProps) {
  const [activeTab, setActiveTab] = useState<EditorTab>('system');
  const [copiedPreview, setCopiedPreview] = useState(false);

  // Form state
  const [name, setName] = useState('');
  const [hostname, setHostname] = useState('');
  const [image, setImage] = useState('debian:trixie');
  const [architecture, setArchitecture] = useState('amd64');

  const [autostart, setAutostart] = useState(false);
  const [startOrder, setStartOrder] = useState('0');
  const [startDelay, setStartDelay] = useState('0');
  const [startGroup, setStartGroup] = useState('');
  const [ttyMax, setTtyMax] = useState('4');
  const [ptyMax, setPtyMax] = useState('1024');
  const [logLevel, setLogLevel] = useState<LxcLogLevel>('WARN');
  const [consoleLogfile, setConsoleLogfile] = useState('');

  const [cpuLimit, setCpuLimit] = useState('1 vCPU');
  const [cpuWeight, setCpuWeight] = useState('100');
  const [cpusetCpus, setCpusetCpus] = useState('');
  const [memoryLimit, setMemoryLimit] = useState('512 MB');
  const [swapLimit, setSwapLimit] = useState('512 MB');
  const [ioWeight, setIoWeight] = useState('100');
  const [pidsMax, setPidsMax] = useState('max');

  const [rootfsOptions, setRootfsOptions] = useState('');
  const [expandDiskGb, setExpandDiskGb] = useState('');

  const [netType, setNetType] = useState<LxcNetType>('veth');
  const [bridge, setBridge] = useState('br0');
  const [netName, setNetName] = useState('eth0');
  const [netFlags, setNetFlags] = useState<'up' | 'down'>('up');
  const [hwaddr, setHwaddr] = useState('');
  const [mtu, setMtu] = useState('');
  const [useStaticIp, setUseStaticIp] = useState(true);
  const [ipv4Cidr, setIpv4Cidr] = useState('');
  const [gateway, setGateway] = useState('');
  const [dns, setDns] = useState('');
  const [applyGuestNetwork, setApplyGuestNetwork] = useState(true);

  const [apparmorProfile, setApparmorProfile] = useState('generated');
  const [allowNesting, setAllowNesting] = useState(false);
  const [mountAuto, setMountAuto] = useState('proc:mixed sys:ro cgroup:mixed');
  const [capDrop, setCapDrop] = useState('');
  const [mountEntries, setMountEntries] = useState<LxcMountEntry[]>([]);
  const [environmentVars, setEnvironmentVars] = useState<LxcEnvVar[]>([]);
  const [customParams, setCustomParams] = useState<LxcCustomParam[]>([]);
  const [restartIfRunning, setRestartIfRunning] = useState(false);
  const [showErrorLogs, setShowErrorLogs] = useState(false);
  const [errorLogs, setErrorLogs] = useState<SystemLogEntry[]>([]);
  const [isLoadingErrorLogs, setIsLoadingErrorLogs] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    setActiveTab('system');
    setCopiedPreview(false);
    setShowErrorLogs(false);
    setErrorLogs([]);
  }, [isOpen, containerName]);

  useEffect(() => {
    if (!isOpen || !errorMessage || !showErrorLogs || !containerName) return;
    let cancelled = false;
    setIsLoadingErrorLogs(true);
    lxcClient
      .getSystemLogs({ category: 'lxc', search: containerName, limit: 15 })
      .then((res) => {
        if (!cancelled) setErrorLogs(res.entries ?? []);
      })
      .catch(() => {
        if (!cancelled) setErrorLogs([]);
      })
      .finally(() => {
        if (!cancelled) setIsLoadingErrorLogs(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, errorMessage, showErrorLogs, containerName]);

  useEffect(() => {
    if (!initialConfig) return;
    setName(initialConfig.name);
    setHostname(initialConfig.hostname);
    setImage(initialConfig.image);
    setArchitecture(normalizeClientArch(initialConfig.architecture));
    setAutostart(initialConfig.autostart);
    setStartOrder(String(initialConfig.startOrder));
    setStartDelay(String(initialConfig.startDelay));
    setStartGroup(initialConfig.startGroup);
    setTtyMax(String(initialConfig.ttyMax));
    setPtyMax(String(initialConfig.ptyMax));
    setLogLevel(initialConfig.logLevel);
    setConsoleLogfile(initialConfig.consoleLogfile);
    setCpuLimit(initialConfig.cpuLimit);
    setCpuWeight(String(initialConfig.cpuWeight));
    setCpusetCpus(initialConfig.cpusetCpus);
    setMemoryLimit(initialConfig.memoryLimit);
    setSwapLimit(initialConfig.swapLimit);
    setIoWeight(String(initialConfig.ioWeight));
    setPidsMax(initialConfig.pidsMax);
    setRootfsOptions(initialConfig.rootfsOptions);
    setExpandDiskGb('');
    setNetType(initialConfig.netType);
    setBridge(initialConfig.bridge);
    setNetName(initialConfig.netName);
    setNetFlags(initialConfig.netFlags);
    setHwaddr(initialConfig.hwaddr);
    setMtu(initialConfig.mtu);
    setUseStaticIp(initialConfig.useStaticIp);
    setIpv4Cidr(initialConfig.ipv4Cidr);
    setGateway(initialConfig.gateway);
    setDns(initialConfig.dns);
    setApplyGuestNetwork(true);
    setApparmorProfile(initialConfig.apparmorProfile);
    setAllowNesting(initialConfig.allowNesting);
    setMountAuto(initialConfig.mountAuto);
    setCapDrop(initialConfig.capDrop);
    setMountEntries(initialConfig.mountEntries);
    setEnvironmentVars(initialConfig.environmentVars);
    setCustomParams(initialConfig.customParams);
    setRestartIfRunning(false);
  }, [initialConfig]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose]);

  const liveConfigPreview = useMemo(() => {
    if (!initialConfig) return '';
    const lines: string[] = [
      `# ${initialConfig.configFilePath}`,
      `lxc.uts.name = ${hostname || name}`,
      `lxc.arch = ${architecture}`,
    ];
    if (rootfsOptions.trim()) {
      lines.push(`lxc.rootfs.options = ${rootfsOptions.trim()}`);
    }
    lines.push(
      `lxc.start.auto = ${autostart ? '1' : '0'}`,
      `lxc.start.order = ${startOrder || '0'}`,
      `lxc.start.delay = ${startDelay || '0'}`
    );
    if (startGroup.trim()) lines.push(`lxc.group = ${startGroup.trim()}`);
    lines.push(
      `lxc.tty.max = ${ttyMax || '4'}`,
      `lxc.pty.max = ${ptyMax || '1024'}`,
      `lxc.log.level = ${logLevel}`
    );
    if (consoleLogfile.trim()) lines.push(`lxc.console.logfile = ${consoleLogfile.trim()}`);

    const cpuMatch = cpuLimit.trim().match(/^(\d{1,2})/);
    if (!/ilimitad/i.test(cpuLimit) && cpuMatch) {
      lines.push(`lxc.cgroup2.cpu.max = ${Number(cpuMatch[1]) * 100000} 100000`);
    }
    lines.push(`lxc.cgroup2.cpu.weight = ${cpuWeight || '100'}`);
    if (cpusetCpus.trim()) lines.push(`lxc.cgroup2.cpuset.cpus = ${cpusetCpus.trim()}`);
    lines.push(
      `lxc.cgroup2.memory.max = ${memoryLimit}`,
      `lxc.cgroup2.memory.swap.max = ${swapLimit}`,
      `lxc.cgroup2.io.weight = ${ioWeight || '100'}`,
      `lxc.cgroup2.pids.max = ${pidsMax || 'max'}`,
      `lxc.net.0.type = ${netType}`
    );

    if (netType !== 'none' && netType !== 'empty') {
      lines.push(
        `lxc.net.0.link = ${bridge}`,
        `lxc.net.0.name = ${netName || 'eth0'}`,
        `lxc.net.0.flags = ${netFlags}`
      );
      if (hwaddr.trim()) lines.push(`lxc.net.0.hwaddr = ${hwaddr.trim()}`);
      if (mtu.trim()) lines.push(`lxc.net.0.mtu = ${mtu.trim()}`);
      if (useStaticIp && ipv4Cidr.trim()) {
        lines.push(`lxc.net.0.ipv4.address = ${ipv4Cidr.trim()}`);
        if (gateway.trim()) lines.push(`lxc.net.0.ipv4.gateway = ${gateway.trim()}`);
      }
    }

    if (apparmorProfile.trim()) lines.push(`lxc.apparmor.profile = ${apparmorProfile.trim()}`);
    lines.push(`lxc.apparmor.allow_nesting = ${allowNesting ? '1' : '0'}`);
    if (mountAuto.trim()) lines.push(`lxc.mount.auto = ${mountAuto.trim()}`);
    if (capDrop.trim()) lines.push(`lxc.cap.drop = ${capDrop.trim()}`);

    for (const m of mountEntries) {
      if (m.source.trim() || m.target.trim()) {
        lines.push(
          `lxc.mount.entry = ${m.source.trim()} ${m.target.trim()} ${m.fstype.trim() || 'none'} ${m.options.trim() || 'bind,create=dir,rw'} 0 0`
        );
      }
    }
    for (const e of environmentVars) {
      if (e.key.trim()) {
        lines.push(`lxc.environment = ${e.key.trim()}=${e.value}`);
      }
    }
    for (const p of customParams) {
      if (p.key.trim()) {
        lines.push(`${p.key.trim()} = ${p.value}`);
      }
    }
    return lines.join('\n');
  }, [
    initialConfig,
    hostname,
    name,
    architecture,
    rootfsOptions,
    autostart,
    startOrder,
    startDelay,
    startGroup,
    ttyMax,
    ptyMax,
    logLevel,
    consoleLogfile,
    cpuLimit,
    cpuWeight,
    cpusetCpus,
    memoryLimit,
    swapLimit,
    ioWeight,
    pidsMax,
    netType,
    bridge,
    netName,
    netFlags,
    hwaddr,
    mtu,
    useStaticIp,
    ipv4Cidr,
    gateway,
    apparmorProfile,
    allowNesting,
    mountAuto,
    capDrop,
    mountEntries,
    environmentVars,
    customParams,
  ]);

  if (!isOpen || !containerName) return null;

  const currentDiskGb = initialConfig ? extractDiskGb(initialConfig.diskQuota) : null;
  const canExpandDisk = initialConfig ? initialConfig.backingStore !== 'dir' : false;
  const isNetworkDisabled = netType === 'none' || netType === 'empty';

  const handleCopyPreview = async () => {
    const ok = await copyToClipboard(liveConfigPreview);
    if (ok) {
      setCopiedPreview(true);
      setTimeout(() => setCopiedPreview(false), 1800);
    }
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!initialConfig) return;

    await onSubmit(containerName, {
      name,
      hostname,
      image,
      architecture: normalizeClientArch(architecture),
      autostart,
      startOrder: Number(startOrder) || 0,
      startDelay: Number(startDelay) || 0,
      startGroup,
      ttyMax: Number(ttyMax) || 4,
      ptyMax: Number(ptyMax) || 1024,
      logLevel,
      consoleLogfile,
      cpuLimit,
      cpuWeight: Number(cpuWeight) || 100,
      cpusetCpus,
      memoryLimit,
      swapLimit,
      ioWeight: Number(ioWeight) || 100,
      pidsMax: pidsMax.trim() || 'max',
      rootfsOptions,
      expandDiskGb: expandDiskGb.trim() ? Number(expandDiskGb) : undefined,
      netType,
      bridge,
      netName,
      netFlags,
      hwaddr,
      mtu,
      useStaticIp: !isNetworkDisabled && useStaticIp,
      ipv4Cidr,
      gateway,
      dns,
      applyGuestNetwork,
      apparmorProfile,
      allowNesting,
      mountAuto,
      capDrop,
      mountEntries,
      environmentVars,
      customParams,
      restartIfRunning,
    });
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-slate-950/55 backdrop-blur-[1px]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="edit-container-title"
    >
      <div className="w-full max-w-3xl max-h-[90vh] flex flex-col bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-xl overflow-hidden">
        <header className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-4 shrink-0">
          <div className="min-w-0">
            <h2
              id="edit-container-title"
              className="font-display text-base font-semibold text-slate-900 dark:text-slate-100 truncate"
            >
              Parâmetros do contêiner · {containerName}
            </h2>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400 font-mono truncate">
              {initialConfig
                ? `${initialConfig.configFilePath} · ${initialConfig.filesystem} (${initialConfig.backingStore})`
                : 'Carregando configuração completa...'}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Fechar editor de parâmetros"
            className="p-1.5 text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100 rounded-md shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </header>

        <div className="px-5 pt-2 border-b border-slate-200 dark:border-slate-800 flex items-center gap-1 overflow-x-auto shrink-0">
          {TAB_ITEMS.map((tab) => (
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

        <form onSubmit={handleSubmit} className="flex-1 min-h-0 flex flex-col">
          <div className="flex-1 overflow-y-auto p-5 space-y-4">
            {errorMessage && (
              <div className="px-3.5 py-2.5 text-xs font-medium text-rose-800 dark:text-rose-200 bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-900 rounded-lg space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span>{errorMessage}</span>
                  <div className="flex items-center gap-3">
                    <button
                      type="button"
                      onClick={() => setShowErrorLogs((prev) => !prev)}
                      className="underline font-semibold whitespace-nowrap"
                    >
                      {showErrorLogs ? 'Ocultar logs do sistema' : 'Ver logs detalhados do sistema'}
                    </button>
                    {!initialConfig && (
                      <button
                        type="button"
                        onClick={onRetryLoad}
                        className="underline font-semibold whitespace-nowrap"
                      >
                        Tentar novamente
                      </button>
                    )}
                  </div>
                </div>
                {showErrorLogs && (
                  <div className="pt-2 border-t border-rose-200/80 dark:border-rose-900/80">
                    {isLoadingErrorLogs ? (
                      <p className="text-[11px] font-mono text-rose-700 dark:text-rose-300">
                        Carregando eventos detalhados de {containerName}...
                      </p>
                    ) : errorLogs.length === 0 ? (
                      <p className="text-[11px] font-mono text-rose-700 dark:text-rose-300">
                        Nenhum evento detalhado encontrado nos logs do sistema para {containerName}.
                      </p>
                    ) : (
                      <pre className="p-2.5 rounded-md bg-slate-950 text-slate-100 border border-slate-800 font-mono text-[11px] leading-relaxed overflow-x-auto max-h-44 whitespace-pre-wrap break-all">
                        {errorLogs
                          .slice(0, 12)
                          .map((entry) => {
                            const detailsTxt = entry.details
                              ? `\n  DETAILS: ${JSON.stringify(entry.details)}`
                              : '';
                            return `[${entry.timestamp}] [${entry.level.toUpperCase()}] (${entry.source}) ${entry.message}${detailsTxt}`;
                          })
                          .join('\n')}
                      </pre>
                    )}
                  </div>
                )}
              </div>
            )}

            {isLoading && !initialConfig ? (
              <div className="space-y-4 animate-pulse py-4">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div className="h-10 rounded-lg bg-slate-200 dark:bg-slate-800" />
                  <div className="h-10 rounded-lg bg-slate-200 dark:bg-slate-800" />
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                  <div className="h-10 rounded-lg bg-slate-100 dark:bg-slate-800/70" />
                  <div className="h-10 rounded-lg bg-slate-100 dark:bg-slate-800/70" />
                  <div className="h-10 rounded-lg bg-slate-100 dark:bg-slate-800/70" />
                </div>
                <div className="h-24 rounded-lg bg-slate-100 dark:bg-slate-800/70" />
              </div>
            ) : initialConfig ? (
              <>
                {activeTab === 'system' && (
                  <div className="space-y-4">
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                      <div>
                        <label
                          htmlFor="edit-name"
                          className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                        >
                          Nome do contêiner (diretório LXC)
                        </label>
                        <input
                          id="edit-name"
                          type="text"
                          required
                          disabled={!allowRename}
                          value={name}
                          onChange={(e) => setName(e.target.value)}
                          className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600 disabled:opacity-60"
                        />
                        {!allowRename && (
                          <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                            Contas vinculadas a 1 contêiner não podem renomear o diretório LXC.
                          </p>
                        )}
                      </div>

                      <div>
                        <label
                          htmlFor="edit-hostname"
                          className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                        >
                          Hostname interno (lxc.uts.name)
                        </label>
                        <input
                          id="edit-hostname"
                          type="text"
                          required
                          value={hostname}
                          onChange={(e) => setHostname(e.target.value)}
                          className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                        />
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                      <div>
                        <label
                          htmlFor="edit-image"
                          className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                        >
                          Imagem / Distribuição de referência
                        </label>
                        <input
                          id="edit-image"
                          type="text"
                          value={image}
                          onChange={(e) => setImage(e.target.value)}
                          placeholder="debian:trixie"
                          className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                        />
                      </div>

                      <div>
                        <label
                          htmlFor="edit-arch"
                          className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                        >
                          Arquitetura (lxc.arch)
                        </label>
                        <select
                          id="edit-arch"
                          value={architecture}
                          onChange={(e) => setArchitecture(e.target.value)}
                          className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                        >
                          {ARCH_OPTIONS.map((arch) => (
                            <option key={arch} value={arch}>
                              {arch}
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>

                    <div className="pt-2 border-t border-slate-200 dark:border-slate-800 space-y-3">
                      <label className="flex items-center gap-2.5 text-sm text-slate-800 dark:text-slate-200 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={autostart}
                          onChange={(e) => setAutostart(e.target.checked)}
                          className="w-4 h-4 rounded border-slate-300 dark:border-slate-700 text-sky-600 focus:ring-sky-600"
                        />
                        <span>
                          Inicialização automática junto com o Debian 13 (lxc.start.auto)
                        </span>
                      </label>

                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3.5">
                        <div>
                          <label
                            htmlFor="edit-start-order"
                            className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                          >
                            Ordem de boot (lxc.start.order)
                          </label>
                          <input
                            id="edit-start-order"
                            type="number"
                            min={0}
                            max={10000}
                            value={startOrder}
                            onChange={(e) => setStartOrder(e.target.value)}
                            className="w-full px-3 py-2 text-sm font-mono tabular-nums bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                          />
                        </div>

                        <div>
                          <label
                            htmlFor="edit-start-delay"
                            className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                          >
                            Atraso após iniciar (s)
                          </label>
                          <input
                            id="edit-start-delay"
                            type="number"
                            min={0}
                            max={3600}
                            value={startDelay}
                            onChange={(e) => setStartDelay(e.target.value)}
                            className="w-full px-3 py-2 text-sm font-mono tabular-nums bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                          />
                        </div>

                        <div>
                          <label
                            htmlFor="edit-start-group"
                            className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                          >
                            Grupo (lxc.group)
                          </label>
                          <input
                            id="edit-start-group"
                            type="text"
                            value={startGroup}
                            onChange={(e) => setStartGroup(e.target.value)}
                            placeholder="ex.: onboot, web"
                            className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                          />
                        </div>
                      </div>
                    </div>

                    <div className="pt-2 border-t border-slate-200 dark:border-slate-800 grid grid-cols-1 sm:grid-cols-3 gap-3.5">
                      <div>
                        <label
                          htmlFor="edit-tty-max"
                          className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                        >
                          TTYs (lxc.tty.max)
                        </label>
                        <input
                          id="edit-tty-max"
                          type="number"
                          min={0}
                          max={16}
                          value={ttyMax}
                          onChange={(e) => setTtyMax(e.target.value)}
                          className="w-full px-3 py-2 text-sm font-mono tabular-nums bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                        />
                      </div>

                      <div>
                        <label
                          htmlFor="edit-pty-max"
                          className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                        >
                          PTYs (lxc.pty.max)
                        </label>
                        <input
                          id="edit-pty-max"
                          type="number"
                          min={1}
                          max={4096}
                          value={ptyMax}
                          onChange={(e) => setPtyMax(e.target.value)}
                          className="w-full px-3 py-2 text-sm font-mono tabular-nums bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                        />
                      </div>

                      <div>
                        <label
                          htmlFor="edit-log-level"
                          className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                        >
                          Nível de log (lxc.log.level)
                        </label>
                        <select
                          id="edit-log-level"
                          value={logLevel}
                          onChange={(e) => setLogLevel(e.target.value as LxcLogLevel)}
                          className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                        >
                          {LOG_LEVELS.map((lvl) => (
                            <option key={lvl} value={lvl}>
                              {lvl}
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>

                    <div>
                      <label
                        htmlFor="edit-console-log"
                        className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                      >
                        Arquivo de log do console (lxc.console.logfile)
                      </label>
                      <input
                        id="edit-console-log"
                        type="text"
                        value={consoleLogfile}
                        onChange={(e) => setConsoleLogfile(e.target.value)}
                        placeholder={`/var/log/lxc/${name || 'ct'}.log`}
                        className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                      />
                    </div>
                  </div>
                )}

                {activeTab === 'hardware' && (
                  <div className="space-y-4">
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-3.5">
                      <div>
                        <label
                          htmlFor="edit-cpu"
                          className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                        >
                          Cota de CPU (cpu.max)
                        </label>
                        <input
                          id="edit-cpu"
                          type="text"
                          list="cpu-presets"
                          value={cpuLimit}
                          onChange={(e) => setCpuLimit(e.target.value)}
                          placeholder="1 vCPU ou Ilimitado"
                          className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                        />
                        <datalist id="cpu-presets">
                          <option value="1 vCPU" />
                          <option value="2 vCPU" />
                          <option value="4 vCPU" />
                          <option value="8 vCPU" />
                          <option value="Ilimitado" />
                        </datalist>
                      </div>

                      <div>
                        <label
                          htmlFor="edit-cpu-weight"
                          className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                        >
                          Peso de CPU (1–10000)
                        </label>
                        <input
                          id="edit-cpu-weight"
                          type="number"
                          min={1}
                          max={10000}
                          value={cpuWeight}
                          onChange={(e) => setCpuWeight(e.target.value)}
                          className="w-full px-3 py-2 text-sm font-mono tabular-nums bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                        />
                      </div>

                      <div>
                        <label
                          htmlFor="edit-cpuset"
                          className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                        >
                          Afinidade (cpuset.cpus)
                        </label>
                        <input
                          id="edit-cpuset"
                          type="text"
                          value={cpusetCpus}
                          onChange={(e) => setCpusetCpus(e.target.value)}
                          placeholder="ex.: 0 ou 0-1 (vazio = todos)"
                          className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                        />
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                      <div>
                        <label
                          htmlFor="edit-ram"
                          className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                        >
                          Memória RAM (memory.max)
                        </label>
                        <input
                          id="edit-ram"
                          type="text"
                          list="ram-presets"
                          value={memoryLimit}
                          onChange={(e) => setMemoryLimit(e.target.value)}
                          placeholder="512 MB, 2048 MB ou Ilimitado"
                          className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                        />
                        <datalist id="ram-presets">
                          <option value="128 MB" />
                          <option value="256 MB" />
                          <option value="512 MB" />
                          <option value="1024 MB" />
                          <option value="2048 MB" />
                          <option value="4096 MB" />
                          <option value="Ilimitado" />
                        </datalist>
                      </div>

                      <div>
                        <label
                          htmlFor="edit-swap"
                          className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                        >
                          Memória SWAP (memory.swap.max)
                        </label>
                        <input
                          id="edit-swap"
                          type="text"
                          list="swap-presets"
                          value={swapLimit}
                          onChange={(e) => setSwapLimit(e.target.value)}
                          placeholder="0 MB, 512 MB ou Ilimitado"
                          className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                        />
                        <datalist id="swap-presets">
                          <option value="0 MB" />
                          <option value="256 MB" />
                          <option value="512 MB" />
                          <option value="1024 MB" />
                          <option value="2048 MB" />
                          <option value="Ilimitado" />
                        </datalist>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5 pt-2 border-t border-slate-200 dark:border-slate-800">
                      <div>
                        <label
                          htmlFor="edit-io-weight"
                          className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                        >
                          Peso de disco / I/O (cgroup2.io.weight)
                        </label>
                        <input
                          id="edit-io-weight"
                          type="number"
                          min={1}
                          max={10000}
                          value={ioWeight}
                          onChange={(e) => setIoWeight(e.target.value)}
                          className="w-full px-3 py-2 text-sm font-mono tabular-nums bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                        />
                      </div>

                      <div>
                        <label
                          htmlFor="edit-pids-max"
                          className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                        >
                          Limite de processos (cgroup2.pids.max)
                        </label>
                        <input
                          id="edit-pids-max"
                          type="text"
                          value={pidsMax}
                          onChange={(e) => setPidsMax(e.target.value)}
                          placeholder="max ou número (ex.: 512)"
                          className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                        />
                      </div>
                    </div>

                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      Em contêineres Debian 13 em execução, os limites de CPU, RAM e SWAP são aplicados ao vivo via <span className="font-mono">lxc-cgroup</span> além de serem gravados no arquivo de configuração.
                    </p>
                  </div>
                )}

                {activeTab === 'storage' && (
                  <div className="space-y-4">
                    <div className="grid grid-cols-3 gap-3 p-3.5 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-lg text-xs">
                      <div>
                        <span className="text-slate-500 dark:text-slate-400">Cota atual</span>
                        <div className="mt-0.5 font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100">
                          {initialConfig.diskQuota}
                        </div>
                      </div>
                      <div>
                        <span className="text-slate-500 dark:text-slate-400">Filesystem</span>
                        <div className="mt-0.5 font-mono font-semibold text-slate-900 dark:text-slate-100">
                          {initialConfig.filesystem}
                        </div>
                      </div>
                      <div>
                        <span className="text-slate-500 dark:text-slate-400">Backend (-B)</span>
                        <div className="mt-0.5 font-mono font-semibold text-slate-900 dark:text-slate-100">
                          {initialConfig.backingStore}
                        </div>
                      </div>
                    </div>

                    <div>
                      <label
                        htmlFor="edit-expand-disk"
                        className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                      >
                        Expandir disco virtual (opcional, em GB)
                      </label>
                      <div className="flex items-center gap-2">
                        <input
                          id="edit-expand-disk"
                          type="number"
                          disabled={!canExpandDisk}
                          min={currentDiskGb ? currentDiskGb + 1 : 2}
                          max={500}
                          value={expandDiskGb}
                          onChange={(e) => setExpandDiskGb(e.target.value)}
                          placeholder={
                            canExpandDisk
                              ? `Maior que ${currentDiskGb ?? 1} GB (vazio = manter atual)`
                              : 'Indisponível para backend dir'
                          }
                          className="flex-1 px-3 py-2 text-sm font-mono tabular-nums bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600 disabled:opacity-50"
                        />
                        <span className="text-xs font-mono text-slate-500 dark:text-slate-400">
                          GB
                        </span>
                      </div>
                    </div>

                    <div>
                      <label
                        htmlFor="edit-rootfs-options"
                        className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                      >
                        Opções de montagem do RootFS (lxc.rootfs.options)
                      </label>
                      <input
                        id="edit-rootfs-options"
                        type="text"
                        value={rootfsOptions}
                        onChange={(e) => setRootfsOptions(e.target.value)}
                        placeholder="ex.: noatime,discard"
                        className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                      />
                    </div>
                  </div>
                )}

                {activeTab === 'network' && (
                  <div className="space-y-4">
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-3.5">
                      <div>
                        <label
                          htmlFor="edit-net-type"
                          className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                        >
                          Tipo (lxc.net.0.type)
                        </label>
                        <select
                          id="edit-net-type"
                          value={netType}
                          onChange={(e) => setNetType(e.target.value as LxcNetType)}
                          className="w-full px-3 py-2 text-sm bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                        >
                          {NET_TYPES.map((item) => (
                            <option key={item.value} value={item.value}>
                              {item.label}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div>
                        <label
                          htmlFor="edit-bridge"
                          className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                        >
                          Bridge / Link (lxc.net.0.link)
                        </label>
                        <input
                          id="edit-bridge"
                          type="text"
                          disabled={isNetworkDisabled}
                          value={bridge}
                          onChange={(e) => setBridge(e.target.value)}
                          placeholder="br0"
                          className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600 disabled:opacity-50"
                        />
                      </div>

                      <div>
                        <label
                          htmlFor="edit-net-name"
                          className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                        >
                          Interface no guest (lxc.net.0.name)
                        </label>
                        <input
                          id="edit-net-name"
                          type="text"
                          disabled={isNetworkDisabled}
                          value={netName}
                          onChange={(e) => setNetName(e.target.value)}
                          placeholder="eth0"
                          className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600 disabled:opacity-50"
                        />
                      </div>
                    </div>

                    {!isNetworkDisabled && (
                      <>
                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3.5">
                          <div>
                            <div className="flex items-center justify-between mb-1.5">
                              <label
                                htmlFor="edit-hwaddr"
                                className="block text-xs font-medium text-slate-700 dark:text-slate-300"
                              >
                                Endereço MAC (hwaddr)
                              </label>
                              <button
                                type="button"
                                onClick={() => setHwaddr(generateClientMac())}
                                className="inline-flex items-center gap-1 text-[11px] text-sky-700 dark:text-sky-400 hover:underline"
                              >
                                <RefreshCw className="w-2.5 h-2.5" />
                                <span>Gerar</span>
                              </button>
                            </div>
                            <input
                              id="edit-hwaddr"
                              type="text"
                              value={hwaddr}
                              onChange={(e) => setHwaddr(e.target.value)}
                              placeholder="00:16:3e:xx:xx:xx"
                              className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                            />
                          </div>

                          <div>
                            <label
                              htmlFor="edit-mtu"
                              className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                            >
                              MTU (opcional)
                            </label>
                            <input
                              id="edit-mtu"
                              type="number"
                              min={576}
                              max={9000}
                              value={mtu}
                              onChange={(e) => setMtu(e.target.value)}
                              placeholder="1500"
                              className="w-full px-3 py-2 text-sm font-mono tabular-nums bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                            />
                          </div>

                          <div>
                            <label
                              htmlFor="edit-net-flags"
                              className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                            >
                              Estado inicial (flags)
                            </label>
                            <select
                              id="edit-net-flags"
                              value={netFlags}
                              onChange={(e) =>
                                setNetFlags(e.target.value === 'down' ? 'down' : 'up')
                              }
                              className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                            >
                              <option value="up">up</option>
                              <option value="down">down</option>
                            </select>
                          </div>
                        </div>

                        <div className="pt-2 border-t border-slate-200 dark:border-slate-800 space-y-3">
                          <label className="flex items-center gap-2.5 text-sm text-slate-800 dark:text-slate-200 cursor-pointer">
                            <input
                              type="checkbox"
                              checked={useStaticIp}
                              onChange={(e) => setUseStaticIp(e.target.checked)}
                              className="w-4 h-4 rounded border-slate-300 dark:border-slate-700 text-sky-600 focus:ring-sky-600"
                            />
                            <span>Usar IPv4 estático (desmarque para DHCP)</span>
                          </label>

                          {useStaticIp && (
                            <>
                              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3.5">
                                <div>
                                  <label
                                    htmlFor="edit-ipv4"
                                    className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                                  >
                                    IPv4 / CIDR
                                  </label>
                                  <input
                                    id="edit-ipv4"
                                    type="text"
                                    required
                                    value={ipv4Cidr}
                                    onChange={(e) => setIpv4Cidr(e.target.value)}
                                    placeholder="192.168.1.100/24"
                                    className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                                  />
                                </div>

                                <div>
                                  <label
                                    htmlFor="edit-gw"
                                    className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                                  >
                                    Gateway
                                  </label>
                                  <input
                                    id="edit-gw"
                                    type="text"
                                    required
                                    value={gateway}
                                    onChange={(e) => setGateway(e.target.value)}
                                    placeholder="192.168.1.1"
                                    className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                                  />
                                </div>

                                <div>
                                  <label
                                    htmlFor="edit-dns"
                                    className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                                  >
                                    Servidor DNS
                                  </label>
                                  <input
                                    id="edit-dns"
                                    type="text"
                                    required
                                    value={dns}
                                    onChange={(e) => setDns(e.target.value)}
                                    placeholder="192.168.1.1"
                                    className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                                  />
                                </div>
                              </div>

                              <label className="flex items-center gap-2.5 text-xs text-slate-600 dark:text-slate-400 cursor-pointer">
                                <input
                                  type="checkbox"
                                  checked={applyGuestNetwork}
                                  onChange={(e) => setApplyGuestNetwork(e.target.checked)}
                                  className="w-3.5 h-3.5 rounded border-slate-300 dark:border-slate-700 text-sky-600 focus:ring-sky-600"
                                />
                                <span>
                                  Atualizar também os arquivos de rede dentro do guest (systemd-networkd / interfaces / resolv.conf)
                                </span>
                              </label>
                            </>
                          )}
                        </div>
                      </>
                    )}
                  </div>
                )}

                {activeTab === 'security' && (
                  <div className="space-y-5">
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                      <div>
                        <label
                          htmlFor="edit-apparmor"
                          className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                        >
                          Perfil AppArmor (lxc.apparmor.profile)
                        </label>
                        <input
                          id="edit-apparmor"
                          type="text"
                          list="apparmor-presets"
                          value={apparmorProfile}
                          onChange={(e) => setApparmorProfile(e.target.value)}
                          className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                        />
                        <datalist id="apparmor-presets">
                          {APPARMOR_PRESETS.map((p) => (
                            <option key={p} value={p} />
                          ))}
                        </datalist>
                      </div>

                      <div>
                        <label
                          htmlFor="edit-mount-auto"
                          className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                        >
                          Montagem automática (lxc.mount.auto)
                        </label>
                        <input
                          id="edit-mount-auto"
                          type="text"
                          value={mountAuto}
                          onChange={(e) => setMountAuto(e.target.value)}
                          placeholder="proc:mixed sys:ro cgroup:mixed"
                          className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                        />
                      </div>
                    </div>

                    <div className="space-y-3">
                      <label className="flex items-center gap-2.5 text-sm text-slate-800 dark:text-slate-200 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={allowNesting}
                          onChange={(e) => setAllowNesting(e.target.checked)}
                          className="w-4 h-4 rounded border-slate-300 dark:border-slate-700 text-sky-600 focus:ring-sky-600"
                        />
                        <span>
                          Permitir aninhamento / Docker dentro do LXC (lxc.apparmor.allow_nesting)
                        </span>
                      </label>

                      <div>
                        <label
                          htmlFor="edit-cap-drop"
                          className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                        >
                          Capabilidades descartadas (lxc.cap.drop)
                        </label>
                        <input
                          id="edit-cap-drop"
                          type="text"
                          value={capDrop}
                          onChange={(e) => setCapDrop(e.target.value)}
                          placeholder="ex.: sys_module mac_admin mac_override sys_time"
                          className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                        />
                      </div>
                    </div>

                    <div className="pt-3 border-t border-slate-200 dark:border-slate-800 space-y-2.5">
                      <div className="flex items-center justify-between">
                        <div>
                          <h3 className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                            Pontos de montagem (lxc.mount.entry)
                          </h3>
                          <p className="text-[11px] text-slate-500 dark:text-slate-400">
                            O destino dentro do contêiner deve ser relativo (ex.: <span className="font-mono">mnt/dados</span>).
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={() =>
                            setMountEntries((prev) => [
                              ...prev,
                              {
                                id: crypto.randomUUID(),
                                source: '/srv/dados',
                                target: 'mnt/dados',
                                fstype: 'none',
                                options: 'bind,create=dir,rw',
                              },
                            ])
                          }
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-md whitespace-nowrap"
                        >
                          <Plus className="w-3.5 h-3.5" />
                          <span>Adicionar montagem</span>
                        </button>
                      </div>

                      {mountEntries.length === 0 ? (
                        <p className="text-xs text-slate-500 dark:text-slate-400 py-2">
                          Nenhuma montagem bind configurada.
                        </p>
                      ) : (
                        <div className="space-y-2">
                          {mountEntries.map((entry) => (
                            <div
                              key={entry.id}
                              className="grid grid-cols-12 gap-2 items-center"
                            >
                              <input
                                type="text"
                                aria-label="Origem no host"
                                placeholder="/srv/origem"
                                value={entry.source}
                                onChange={(e) =>
                                  setMountEntries((prev) =>
                                    prev.map((m) =>
                                      m.id === entry.id
                                        ? { ...m, source: e.target.value }
                                        : m
                                    )
                                  )
                                }
                                className="col-span-4 px-2.5 py-1.5 text-xs font-mono bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-md"
                              />
                              <input
                                type="text"
                                aria-label="Destino no contêiner"
                                placeholder="mnt/destino"
                                value={entry.target}
                                onChange={(e) =>
                                  setMountEntries((prev) =>
                                    prev.map((m) =>
                                      m.id === entry.id
                                        ? { ...m, target: e.target.value }
                                        : m
                                    )
                                  )
                                }
                                className="col-span-3 px-2.5 py-1.5 text-xs font-mono bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-md"
                              />
                              <input
                                type="text"
                                aria-label="Tipo"
                                placeholder="none"
                                value={entry.fstype}
                                onChange={(e) =>
                                  setMountEntries((prev) =>
                                    prev.map((m) =>
                                      m.id === entry.id
                                        ? { ...m, fstype: e.target.value }
                                        : m
                                    )
                                  )
                                }
                                className="col-span-1 px-2 py-1.5 text-xs font-mono bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-md"
                              />
                              <input
                                type="text"
                                aria-label="Opções de montagem"
                                placeholder="bind,create=dir,rw"
                                value={entry.options}
                                onChange={(e) =>
                                  setMountEntries((prev) =>
                                    prev.map((m) =>
                                      m.id === entry.id
                                        ? { ...m, options: e.target.value }
                                        : m
                                    )
                                  )
                                }
                                className="col-span-3 px-2.5 py-1.5 text-xs font-mono bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-md"
                              />
                              <button
                                type="button"
                                aria-label="Remover montagem"
                                onClick={() =>
                                  setMountEntries((prev) =>
                                    prev.filter((m) => m.id !== entry.id)
                                  )
                                }
                                className="col-span-1 p-1.5 text-slate-500 hover:text-rose-600 dark:hover:text-rose-400 justify-self-end"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>

                    <div className="pt-3 border-t border-slate-200 dark:border-slate-800 space-y-2.5">
                      <div className="flex items-center justify-between">
                        <h3 className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                          Variáveis de ambiente (lxc.environment)
                        </h3>
                        <button
                          type="button"
                          onClick={() =>
                            setEnvironmentVars((prev) => [
                              ...prev,
                              { id: crypto.randomUUID(), key: 'TZ', value: 'America/Sao_Paulo' },
                            ])
                          }
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-md whitespace-nowrap"
                        >
                          <Plus className="w-3.5 h-3.5" />
                          <span>Adicionar variável</span>
                        </button>
                      </div>

                      {environmentVars.length === 0 ? (
                        <p className="text-xs text-slate-500 dark:text-slate-400 py-1">
                          Nenhuma variável adicional configurada.
                        </p>
                      ) : (
                        <div className="space-y-2">
                          {environmentVars.map((env) => (
                            <div
                              key={env.id}
                              className="grid grid-cols-12 gap-2 items-center"
                            >
                              <input
                                type="text"
                                aria-label="Nome da variável"
                                placeholder="TZ"
                                value={env.key}
                                onChange={(e) =>
                                  setEnvironmentVars((prev) =>
                                    prev.map((item) =>
                                      item.id === env.id
                                        ? { ...item, key: e.target.value }
                                        : item
                                    )
                                  )
                                }
                                className="col-span-5 px-2.5 py-1.5 text-xs font-mono bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-md"
                              />
                              <input
                                type="text"
                                aria-label="Valor da variável"
                                placeholder="America/Sao_Paulo"
                                value={env.value}
                                onChange={(e) =>
                                  setEnvironmentVars((prev) =>
                                    prev.map((item) =>
                                      item.id === env.id
                                        ? { ...item, value: e.target.value }
                                        : item
                                    )
                                  )
                                }
                                className="col-span-6 px-2.5 py-1.5 text-xs font-mono bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-md"
                              />
                              <button
                                type="button"
                                aria-label="Remover variável"
                                onClick={() =>
                                  setEnvironmentVars((prev) =>
                                    prev.filter((item) => item.id !== env.id)
                                  )
                                }
                                className="col-span-1 p-1.5 text-slate-500 hover:text-rose-600 dark:hover:text-rose-400 justify-self-end"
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

                {activeTab === 'advanced' && (
                  <div className="space-y-4">
                    <div className="space-y-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <div>
                          <h3 className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                            Parâmetros extras do arquivo config (qualquer chave lxc.*)
                          </h3>
                          <p className="text-[11px] text-slate-500 dark:text-slate-400">
                            Ex.: <span className="font-mono">lxc.sysctl.net.ipv4.ip_forward</span>,{' '}
                            <span className="font-mono">lxc.prlimit.nofile</span>,{' '}
                            <span className="font-mono">lxc.init.cmd</span> ou{' '}
                            <span className="font-mono">lxc.signal.halt</span>.
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={() =>
                            setCustomParams((prev) => [
                              ...prev,
                              { id: crypto.randomUUID(), key: 'lxc.prlimit.nofile', value: '65536' },
                            ])
                          }
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-md whitespace-nowrap shrink-0"
                        >
                          <Plus className="w-3.5 h-3.5" />
                          <span>Adicionar chave</span>
                        </button>
                      </div>

                      {customParams.length === 0 ? (
                        <p className="text-xs text-slate-500 dark:text-slate-400 py-1">
                          Nenhum parâmetro adicional configurado.
                        </p>
                      ) : (
                        <div className="space-y-2">
                          {customParams.map((param) => (
                            <div
                              key={param.id}
                              className="grid grid-cols-12 gap-2 items-center"
                            >
                              <input
                                type="text"
                                aria-label="Chave LXC"
                                placeholder="lxc.sysctl.net.ipv4.ip_forward"
                                value={param.key}
                                onChange={(e) =>
                                  setCustomParams((prev) =>
                                    prev.map((item) =>
                                      item.id === param.id
                                        ? { ...item, key: e.target.value }
                                        : item
                                    )
                                  )
                                }
                                className="col-span-6 px-2.5 py-1.5 text-xs font-mono bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-md"
                              />
                              <input
                                type="text"
                                aria-label="Valor LXC"
                                placeholder="1"
                                value={param.value}
                                onChange={(e) =>
                                  setCustomParams((prev) =>
                                    prev.map((item) =>
                                      item.id === param.id
                                        ? { ...item, value: e.target.value }
                                        : item
                                    )
                                  )
                                }
                                className="col-span-5 px-2.5 py-1.5 text-xs font-mono bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-md"
                              />
                              <button
                                type="button"
                                aria-label="Remover parâmetro"
                                onClick={() =>
                                  setCustomParams((prev) =>
                                    prev.filter((item) => item.id !== param.id)
                                  )
                                }
                                className="col-span-1 p-1.5 text-slate-500 hover:text-rose-600 dark:hover:text-rose-400 justify-self-end"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>

                    <div className="pt-3 border-t border-slate-200 dark:border-slate-800 space-y-2">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                          Pré-visualização do arquivo config resultante
                        </span>
                        <button
                          type="button"
                          onClick={() => void handleCopyPreview()}
                          className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-md"
                        >
                          {copiedPreview ? (
                            <>
                              <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                              <span>Copiado</span>
                            </>
                          ) : (
                            <>
                              <Copy className="w-3.5 h-3.5" />
                              <span>Copiar</span>
                            </>
                          )}
                        </button>
                      </div>
                      <pre className="p-3 rounded-lg bg-slate-950 text-slate-100 border border-slate-800 font-mono text-[11px] leading-relaxed overflow-x-auto max-h-56">
                        {liveConfigPreview}
                      </pre>
                    </div>
                  </div>
                )}
              </>
            ) : null}
          </div>

          <footer className="px-5 py-3.5 border-t border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/50 flex flex-wrap items-center justify-between gap-3 shrink-0">
            <div className="min-w-0">
              {initialConfig?.state === 'RUNNING' ? (
                <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={restartIfRunning}
                    onChange={(e) => setRestartIfRunning(e.target.checked)}
                    className="w-3.5 h-3.5 rounded border-slate-300 dark:border-slate-700 text-sky-600 focus:ring-sky-600"
                  />
                  <span>Reiniciar após salvar para aplicar alterações de rede/boot</span>
                </label>
              ) : (
                <span className="text-xs text-slate-500 dark:text-slate-400 font-mono">
                  {cpuLimit} / {memoryLimit} · {netType === 'none' ? 'sem rede' : bridge}
                </span>
              )}
            </div>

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
                disabled={isSubmitting || isLoading || !initialConfig}
                className="px-4 py-2 text-sm font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-lg transition-colors disabled:opacity-50 whitespace-nowrap"
              >
                {isSubmitting ? 'Salvando...' : 'Salvar parâmetros'}
              </button>
            </div>
          </footer>
        </form>
      </div>
    </div>
  );
}
