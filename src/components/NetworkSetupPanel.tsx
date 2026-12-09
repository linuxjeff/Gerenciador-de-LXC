import {
  AlertTriangle,
  Cable,
  Check,
  CheckCircle2,
  Copy,
  FileCode2,
  Network,
  Play,
  Plus,
  RefreshCw,
  Save,
  Server,
  ShieldCheck,
  SlidersHorizontal,
  Terminal,
  Trash2,
  XCircle,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { lxcClient } from '../services/lxcClient.ts';
import type {
  BridgeAddressMode,
  DefaultLxcNetworkDriver,
  HostNetworkInterfaceInfo,
  HostNicConfig,
  HostNicMode,
  LinuxBridgeConfig,
  MacvlanMode,
  NetworkDriverSetupConfig,
  NetworkSetupOverviewResponse,
} from '../types/lxc.ts';

interface NetworkSetupPanelProps {
  canConfigure: boolean;
  onConfigApplied?: () => void;
}

type NetworkSectionTab = 'nics' | 'bridges' | 'macvlan' | 'preview';

const NIC_MODE_LABELS: Record<HostNicMode, string> = {
  'bridge-port': 'Porta de Bridge',
  static: 'IP Estático',
  dhcp: 'DHCP',
  manual: 'Manual (sem IP)',
  disabled: 'Desativada',
};

const BRIDGE_ADDR_LABELS: Record<BridgeAddressMode, string> = {
  static: 'IP Estático',
  dhcp: 'DHCP',
  manual: 'Somente L2 (manual)',
};

async function copyTextReliable(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // fallback below
    }
  }
  try {
    const el = document.createElement('textarea');
    el.value = text;
    el.setAttribute('readonly', '');
    el.style.position = 'fixed';
    el.style.opacity = '0';
    document.body.appendChild(el);
    el.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(el);
    return ok;
  } catch {
    return false;
  }
}

function formatLinkSpeed(iface: HostNetworkInterfaceInfo): string {
  if (!iface.speedMbps || iface.speedMbps <= 0) return '—';
  const speedStr =
    iface.speedMbps >= 1000
      ? `${(iface.speedMbps / 1000).toFixed(iface.speedMbps % 1000 === 0 ? 0 : 1)} Gbps`
      : `${iface.speedMbps} Mbps`;
  return iface.duplex ? `${speedStr} ${iface.duplex}` : speedStr;
}

function buildLocalInterfacesPreview(config: NetworkDriverSetupConfig): string {
  const bridges = (config.bridges ?? []).filter((b) => b.enabled);
  const nics = config.hostInterfaces ?? [];

  const portOrder: string[] = [];
  for (const br of bridges) {
    for (const p of br.ports) {
      if (p && !portOrder.includes(p)) portOrder.push(p);
    }
  }
  for (const nic of nics) {
    if (nic.mode === 'bridge-port' && nic.bridgeName && !portOrder.includes(nic.name)) {
      if (bridges.some((b) => b.name === nic.bridgeName)) {
        portOrder.push(nic.name);
      }
    }
  }

  const portSet = new Set(portOrder);
  const nicByName = new Map(nics.map((n) => [n.name, n]));
  const stanzas: string[] = [];

  if (portOrder.length > 0) {
    const lines: string[] = [];
    for (const port of portOrder) {
      lines.push(`iface ${port} inet manual`);
      const meta = nicByName.get(port);
      if (meta?.mtu) lines.push(`    mtu ${meta.mtu}`);
    }
    stanzas.push(lines.join('\n'));
  }

  for (const nic of nics) {
    if (portSet.has(nic.name)) continue;
    if (nic.mode === 'disabled') {
      stanzas.push(`# ${nic.name}: desativada pelo Gerenciador de LXC`);
      continue;
    }
    const lines: string[] = [];
    if (nic.autoStart) lines.push(`auto ${nic.name}`);
    if (nic.mode === 'static' && nic.ipv4Cidr.trim()) {
      lines.push(`iface ${nic.name} inet static`);
      lines.push(`    address ${nic.ipv4Cidr.trim()}`);
      if (nic.gateway.trim()) lines.push(`    gateway ${nic.gateway.trim()}`);
      if (nic.dns.trim()) lines.push(`    dns-nameservers ${nic.dns.trim()}`);
      if (nic.mtu) lines.push(`    mtu ${nic.mtu}`);
    } else if (nic.mode === 'dhcp') {
      lines.push(`iface ${nic.name} inet dhcp`);
      if (nic.mtu) lines.push(`    mtu ${nic.mtu}`);
    } else {
      lines.push(`iface ${nic.name} inet manual`);
      if (nic.mtu) lines.push(`    mtu ${nic.mtu}`);
      lines.push('    up ip link set $IFACE up');
    }
    stanzas.push(lines.join('\n'));
  }

  for (const br of bridges) {
    const lines: string[] = [];
    if (br.autoStart) lines.push(`auto ${br.name}`);
    if (br.addressMode === 'static' && br.ipv4Cidr.trim()) {
      lines.push(`iface ${br.name} inet static`);
      lines.push(`    address ${br.ipv4Cidr.trim()}`);
      if (br.gateway.trim()) lines.push(`    gateway ${br.gateway.trim()}`);
      if (br.dns.trim()) lines.push(`    dns-nameservers ${br.dns.trim()}`);
    } else if (br.addressMode === 'dhcp') {
      lines.push(`iface ${br.name} inet dhcp`);
    } else {
      lines.push(`iface ${br.name} inet manual`);
    }
    if (br.mtu) lines.push(`    mtu ${br.mtu}`);
    lines.push(`    bridge_ports ${br.ports.length > 0 ? br.ports.join(' ') : 'none'}`);
    lines.push(`    bridge_stp ${br.stp ? 'on' : 'off'}`);
    lines.push(`    bridge_fd ${br.forwardDelay}`);
    lines.push(`    bridge_maxwait ${br.maxwait}`);
    stanzas.push(lines.join('\n'));
  }

  return `# BEGIN gerenciador-lxc bridge\n${stanzas.join('\n\n')}\n# END gerenciador-lxc bridge`;
}

function getNextBridgeName(bridges: LinuxBridgeConfig[]): string {
  const used = new Set(bridges.map((b) => b.name));
  for (let i = 0; i < 64; i += 1) {
    const candidate = `br${i}`;
    if (!used.has(candidate)) return candidate;
  }
  return `br${bridges.length}`;
}

export function NetworkSetupPanel({
  canConfigure,
  onConfigApplied,
}: NetworkSetupPanelProps) {
  const [overview, setOverview] = useState<NetworkSetupOverviewResponse | null>(null);
  const [draft, setDraft] = useState<NetworkDriverSetupConfig | null>(null);
  const [activeTab, setActiveTab] = useState<NetworkSectionTab>('nics');
  const [selectedNicName, setSelectedNicName] = useState<string | null>(null);
  const [newNicName, setNewNicName] = useState('');
  const [confirmRiskyApply, setConfirmRiskyApply] = useState(false);
  const [isDirty, setIsDirty] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [isValidating, setIsValidating] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [isApplying, setIsApplying] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [feedbackMessage, setFeedbackMessage] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const hydrateDraft = useCallback((data: NetworkSetupOverviewResponse) => {
    const cfg = data.config;
    const bridges: LinuxBridgeConfig[] =
      cfg.bridges && cfg.bridges.length > 0
        ? cfg.bridges
        : [
            {
              name: cfg.bridge.name || 'br0',
              enabled: cfg.bridge.enabled,
              autoStart: true,
              ports: cfg.bridge.uplinkInterface ? [cfg.bridge.uplinkInterface] : [],
              addressMode: cfg.bridge.ipv4Cidr ? 'static' : 'dhcp',
              ipv4Cidr: cfg.bridge.ipv4Cidr,
              gateway: cfg.bridge.gateway,
              dns: cfg.bridge.dns,
              stp: cfg.bridge.stp,
              forwardDelay: cfg.bridge.forwardDelay,
              maxwait: 0,
              mtu: null,
              description: 'Ponte principal',
            },
          ];

    const detectedPhysical = data.report.interfaces.filter(
      (i) => i.kind === 'physical' || i.kind === 'wireless'
    );
    const existingNicMap = new Map((cfg.hostInterfaces ?? []).map((n) => [n.name, n]));
    const hostInterfaces: HostNicConfig[] = [];

    for (const nic of cfg.hostInterfaces ?? []) {
      hostInterfaces.push({ ...nic });
    }
    for (const live of detectedPhysical) {
      if (!existingNicMap.has(live.name)) {
        const ownerBridge =
          live.master && bridges.some((b) => b.name === live.master)
            ? live.master
            : bridges.find((b) => b.ports.includes(live.name))?.name ?? '';
        hostInterfaces.push({
          name: live.name,
          mode: ownerBridge
            ? 'bridge-port'
            : live.ipv4.length > 0
              ? 'static'
              : live.state === 'UP'
                ? 'manual'
                : 'disabled',
          autoStart: live.state === 'UP' || Boolean(ownerBridge),
          ipv4Cidr: !ownerBridge && live.ipv4.length > 0 ? live.ipv4[0] : '',
          gateway:
            !ownerBridge && live.isDefaultRoute && data.report.defaultGateway
              ? data.report.defaultGateway
              : '',
          dns: !ownerBridge && live.isDefaultRoute ? cfg.bridge.dns : '',
          mtu: live.mtu ?? null,
          bridgeName: ownerBridge,
          description: '',
        });
      }
    }

    setDraft({
      ...cfg,
      bridges,
      hostInterfaces,
    });
    setSelectedNicName((prev) => {
      if (prev && hostInterfaces.some((n) => n.name === prev)) return prev;
      return hostInterfaces[0]?.name ?? null;
    });
    setIsDirty(false);
    setConfirmRiskyApply(false);
  }, []);

  const loadSetup = useCallback(
    async (silent = false) => {
      if (!silent) setIsLoading(true);
      setErrorMessage(null);
      try {
        const data = await lxcClient.getNetworkSetup();
        setOverview(data);
        hydrateDraft(data);
      } catch (error) {
        setErrorMessage(
          error instanceof Error
            ? error.message
            : 'Não foi possível carregar a configuração de placas e redes.'
        );
      } finally {
        if (!silent) setIsLoading(false);
      }
    },
    [hydrateDraft]
  );

  useEffect(() => {
    void loadSetup(false);
  }, [loadSetup]);

  const mutateDraft = (updater: (prev: NetworkDriverSetupConfig) => NetworkDriverSetupConfig) => {
    setDraft((prev) => {
      if (!prev) return prev;
      const next = updater(prev);
      return next;
    });
    setIsDirty(true);
    setFeedbackMessage(null);
  };

  // Synchronize a physical NIC change with the bridges list
  const updateNic = (nicName: string, patch: Partial<HostNicConfig>) => {
    mutateDraft((prev) => {
      const nextNics = (prev.hostInterfaces ?? []).map((n) =>
        n.name === nicName ? { ...n, ...patch } : n
      );
      const updated = nextNics.find((n) => n.name === nicName);
      let nextBridges = (prev.bridges ?? []).map((b) => ({ ...b, ports: [...b.ports] }));

      if (updated) {
        if (updated.mode === 'bridge-port' && updated.bridgeName) {
          nextBridges = nextBridges.map((b) => {
            if (b.name === updated.bridgeName) {
              return {
                ...b,
                ports: b.ports.includes(nicName) ? b.ports : [...b.ports, nicName],
              };
            }
            return { ...b, ports: b.ports.filter((p) => p !== nicName) };
          });
        } else {
          nextBridges = nextBridges.map((b) => ({
            ...b,
            ports: b.ports.filter((p) => p !== nicName),
          }));
        }
      }

      return {
        ...prev,
        hostInterfaces: nextNics,
        bridges: nextBridges,
      };
    });
  };

  const addManualNic = () => {
    const clean = newNicName.trim();
    if (!clean || !draft) return;
    if ((draft.hostInterfaces ?? []).some((n) => n.name === clean)) {
      setSelectedNicName(clean);
      setNewNicName('');
      return;
    }
    const newEntry: HostNicConfig = {
      name: clean,
      mode: 'manual',
      autoStart: true,
      ipv4Cidr: '',
      gateway: '',
      dns: '',
      mtu: null,
      bridgeName: '',
      description: '',
    };
    mutateDraft((prev) => ({
      ...prev,
      hostInterfaces: [...(prev.hostInterfaces ?? []), newEntry],
    }));
    setSelectedNicName(clean);
    setNewNicName('');
  };

  const removeCustomNic = (nicName: string) => {
    mutateDraft((prev) => ({
      ...prev,
      hostInterfaces: (prev.hostInterfaces ?? []).filter((n) => n.name !== nicName),
      bridges: (prev.bridges ?? []).map((b) => ({
        ...b,
        ports: b.ports.filter((p) => p !== nicName),
      })),
    }));
    if (selectedNicName === nicName) {
      setSelectedNicName(null);
    }
  };

  const createBridgeForNic = (nicName?: string) => {
    if (!draft) return;
    const currentBridges = draft.bridges ?? [];
    const nextName = getNextBridgeName(currentBridges);
    const newBridge: LinuxBridgeConfig = {
      name: nextName,
      enabled: true,
      autoStart: true,
      ports: nicName ? [nicName] : [],
      addressMode: currentBridges.length === 0 ? 'static' : 'manual',
      ipv4Cidr: '',
      gateway: '',
      dns: '',
      stp: false,
      forwardDelay: 0,
      maxwait: 0,
      mtu: null,
      description: nicName ? `Ponte dedicada (${nicName})` : `Nova ponte ${nextName}`,
    };

    mutateDraft((prev) => {
      const cleanedBridges = (prev.bridges ?? []).map((b) =>
        nicName ? { ...b, ports: b.ports.filter((p) => p !== nicName) } : b
      );
      const nextNics = (prev.hostInterfaces ?? []).map((n) =>
        nicName && n.name === nicName
          ? {
              ...n,
              mode: 'bridge-port' as HostNicMode,
              bridgeName: nextName,
              autoStart: true,
              ipv4Cidr: '',
              gateway: '',
              dns: '',
            }
          : n
      );
      return {
        ...prev,
        bridges: [...cleanedBridges, newBridge],
        hostInterfaces: nextNics,
      };
    });
    setActiveTab('bridges');
  };

  const updateBridge = (index: number, patch: Partial<LinuxBridgeConfig>) => {
    mutateDraft((prev) => {
      const list = [...(prev.bridges ?? [])];
      const oldBridge = list[index];
      if (!oldBridge) return prev;
      const updatedBridge = { ...oldBridge, ...patch };
      list[index] = updatedBridge;

      let nextNics = [...(prev.hostInterfaces ?? [])];
      if (patch.name && patch.name !== oldBridge.name) {
        nextNics = nextNics.map((n) =>
          n.mode === 'bridge-port' && n.bridgeName === oldBridge.name
            ? { ...n, bridgeName: patch.name! }
            : n
        );
      }

      const primary = list.find((b) => b.enabled) ?? list[0];
      return {
        ...prev,
        bridges: list,
        hostInterfaces: nextNics,
        bridge: primary
          ? {
              ...prev.bridge,
              name: primary.name,
              uplinkInterface: primary.ports[0] || prev.bridge.uplinkInterface,
              ipv4Cidr: primary.addressMode === 'static' ? primary.ipv4Cidr : prev.bridge.ipv4Cidr,
              gateway: primary.gateway || prev.bridge.gateway,
              dns: primary.dns || prev.bridge.dns,
              stp: primary.stp,
              forwardDelay: primary.forwardDelay,
            }
          : prev.bridge,
      };
    });
  };

  const toggleBridgePort = (bridgeIndex: number, nicName: string) => {
    mutateDraft((prev) => {
      const bridges = (prev.bridges ?? []).map((b) => ({ ...b, ports: [...b.ports] }));
      const target = bridges[bridgeIndex];
      if (!target) return prev;
      const isAttached = target.ports.includes(nicName);

      if (isAttached) {
        target.ports = target.ports.filter((p) => p !== nicName);
      } else {
        for (const b of bridges) {
          b.ports = b.ports.filter((p) => p !== nicName);
        }
        target.ports.push(nicName);
      }

      const nextNics = (prev.hostInterfaces ?? []).map((n) => {
        if (n.name !== nicName) return n;
        if (isAttached) {
          return { ...n, mode: 'manual' as HostNicMode, bridgeName: '' };
        }
        return {
          ...n,
          mode: 'bridge-port' as HostNicMode,
          bridgeName: target.name,
          autoStart: true,
          ipv4Cidr: '',
          gateway: '',
          dns: '',
        };
      });

      return {
        ...prev,
        bridges,
        hostInterfaces: nextNics,
      };
    });
  };

  const removeBridge = (bridgeIndex: number) => {
    mutateDraft((prev) => {
      const bridges = [...(prev.bridges ?? [])];
      const removed = bridges[bridgeIndex];
      if (!removed) return prev;
      const remaining = bridges.filter((_, idx) => idx !== bridgeIndex);
      const nextNics = (prev.hostInterfaces ?? []).map((n) =>
        n.mode === 'bridge-port' && n.bridgeName === removed.name
          ? { ...n, mode: 'manual' as HostNicMode, bridgeName: '' }
          : n
      );
      return {
        ...prev,
        bridges: remaining,
        hostInterfaces: nextNics,
      };
    });
  };

  const handleValidate = async () => {
    setIsValidating(true);
    setErrorMessage(null);
    setFeedbackMessage(null);
    try {
      const data = await lxcClient.validateNetworkSetup();
      setOverview(data);
      if (!draft) hydrateDraft(data);
      const okCount = data.report.checks.filter((c) => c.status === 'ok').length;
      setFeedbackMessage(
        `Validação concluída: ${okCount} de ${data.report.checks.length} verificações OK.`
      );
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : 'Falha ao validar conexões de rede.'
      );
    } finally {
      setIsValidating(false);
    }
  };

  const handleSave = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!draft) return;
    setIsSaving(true);
    setErrorMessage(null);
    setFeedbackMessage(null);
    try {
      const data = await lxcClient.saveNetworkSetupConfig({
        ...draft,
        applyHostInterfaces: true,
      });
      setOverview(data);
      hydrateDraft(data);
      setFeedbackMessage(
        'Configuração de placas de rede e pontes salva com sucesso (ainda não aplicada ao vivo).'
      );
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : 'Erro ao salvar configuração de rede.'
      );
    } finally {
      setIsSaving(false);
    }
  };

  const handleApply = async () => {
    if (!draft) return;
    setIsApplying(true);
    setErrorMessage(null);
    setFeedbackMessage(null);
    try {
      const data = await lxcClient.applyNetworkSetup({
        ...draft,
        applyHostInterfaces: true,
      });
      setOverview(data);
      hydrateDraft(data);
      setFeedbackMessage(
        `Configuração aplicada no servidor e validada (${data.report.actions.length} ação(ões) executada(s)).`
      );
      onConfigApplied?.();
    } catch (error) {
      setErrorMessage(
        error instanceof Error
          ? error.message
          : 'Erro ao aplicar configuração de placas e pontes no servidor.'
      );
    } finally {
      setIsApplying(false);
    }
  };

  const handleCopy = async (id: string, text: string) => {
    const ok = await copyTextReliable(text);
    if (ok) {
      setCopiedId(id);
      setTimeout(() => {
        setCopiedId((curr) => (curr === id ? null : curr));
      }, 1800);
    }
  };

  const report = overview?.report;
  const interfaces = report?.interfaces ?? [];
  const liveByName = useMemo(
    () => new Map(interfaces.map((iface) => [iface.name, iface])),
    [interfaces]
  );
  const physicalLiveIfaces = useMemo(
    () => interfaces.filter((i) => i.kind === 'physical' || i.kind === 'wireless'),
    [interfaces]
  );

  // Compute safety warnings (multiple gateways or disabling the default-route interface)
  const safetyWarnings = useMemo(() => {
    if (!draft) return { multipleGateways: [] as string[], lockoutRisk: false };
    const gwOwners: string[] = [];
    for (const b of draft.bridges ?? []) {
      if (b.enabled && b.addressMode === 'static' && b.gateway.trim()) {
        gwOwners.push(b.name);
      }
    }
    for (const n of draft.hostInterfaces ?? []) {
      if (n.mode === 'static' && n.gateway.trim()) {
        gwOwners.push(n.name);
      }
    }

    let lockoutRisk = false;
    const defIface = report?.defaultRouteInterface;
    if (defIface) {
      const matchingNic = (draft.hostInterfaces ?? []).find((n) => n.name === defIface);
      if (matchingNic && (matchingNic.mode === 'disabled' || matchingNic.mode === 'manual')) {
        lockoutRisk = true;
      }
      const matchingBridge = (draft.bridges ?? []).find((b) => b.name === defIface);
      if (matchingBridge && (!matchingBridge.enabled || matchingBridge.addressMode === 'manual')) {
        lockoutRisk = true;
      }
    }
    return { multipleGateways: gwOwners, lockoutRisk };
  }, [draft, report?.defaultRouteInterface]);

  const livePreview = useMemo(() => {
    if (!draft) return report?.interfacesPreview ?? '';
    return buildLocalInterfacesPreview(draft);
  }, [draft, report?.interfacesPreview]);

  if (isLoading && !overview) {
    return (
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 text-sm text-slate-500 dark:text-slate-400">
        Inspecionando placas de rede, pontes Linux e drivers Macvlan do servidor...
      </div>
    );
  }

  const hostNics = draft?.hostInterfaces ?? [];
  const bridgesList = draft?.bridges ?? [];
  const selectedNic = hostNics.find((n) => n.name === selectedNicName) ?? null;
  const selectedNicLive = selectedNic ? liveByName.get(selectedNic.name) ?? null : null;
  const okChecks = report ? report.checks.filter((c) => c.status === 'ok').length : 0;
  const totalChecks = report?.checks.length ?? 0;

  const cliValidateCmd = 'sudo gerenciador-lxc-network --mode validate';
  const cliApplyCmd = 'sudo gerenciador-lxc-network --mode apply --apply-host-interfaces';

  return (
    <div className="space-y-5">
      {/* Top KPI Summary Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl px-4 py-3">
          <div className="text-xs text-slate-500 dark:text-slate-400">Status da rede</div>
          <div className="mt-1 flex items-center gap-2 text-sm font-semibold">
            {report?.overallStatus === 'ok' ? (
              <>
                <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                <span className="text-emerald-700 dark:text-emerald-400">Pronto</span>
              </>
            ) : report?.overallStatus === 'error' ? (
              <>
                <XCircle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0" />
                <span className="text-rose-700 dark:text-rose-400">Requer ajuste</span>
              </>
            ) : (
              <>
                <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
                <span className="text-amber-700 dark:text-amber-400">Atenção</span>
              </>
            )}
            <span className="text-xs font-mono tabular-nums font-normal text-slate-500 dark:text-slate-400">
              · {okChecks}/{totalChecks}
            </span>
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl px-4 py-3">
          <div className="text-xs text-slate-500 dark:text-slate-400">Placas & Pontes</div>
          <div className="mt-1 font-mono tabular-nums text-sm font-semibold text-slate-900 dark:text-slate-100">
            {hostNics.length} {hostNics.length === 1 ? 'placa' : 'placas'} · {bridgesList.filter((b) => b.enabled).length}{' '}
            {bridgesList.filter((b) => b.enabled).length === 1 ? 'ponte' : 'pontes'}
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl px-4 py-3">
          <div className="text-xs text-slate-500 dark:text-slate-400">Rota padrão ativa</div>
          <div className="mt-1 font-mono text-xs font-semibold text-slate-900 dark:text-slate-100 truncate">
            {report?.defaultRouteInterface
              ? `${report.defaultRouteInterface} → ${report.defaultGateway ?? '-'}`
              : 'Não detectada'}
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl px-4 py-3">
          <div className="text-xs text-slate-500 dark:text-slate-400">Gerenciador de rede</div>
          <div className="mt-1 font-mono text-xs font-semibold text-slate-900 dark:text-slate-100 truncate">
            {report?.networkBackend ?? '--'}
          </div>
        </div>
      </div>

      {/* Section Navigation + Primary Actions Bar */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 dark:bg-slate-950 rounded-lg">
          {(
            [
              { id: 'nics', label: `Placas de Rede (${hostNics.length})`, icon: Server },
              { id: 'bridges', label: `Pontes Linux (${bridgesList.length})`, icon: Network },
              { id: 'macvlan', label: 'Macvlan & Docker', icon: Cable },
              { id: 'preview', label: 'Arquivo & Validação', icon: FileCode2 },
            ] as const
          ).map((tab) => {
            const Icon = tab.icon;
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                  active
                    ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-sm'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                }`}
              >
                <Icon className="w-3.5 h-3.5 shrink-0" />
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {isDirty && (
            <span className="text-xs font-medium text-amber-700 dark:text-amber-400 mr-1">
              Alterações não aplicadas
            </span>
          )}
          <button
            type="button"
            onClick={() => void handleValidate()}
            disabled={isValidating || isApplying}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-950 hover:bg-slate-50 dark:hover:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg transition-colors disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isValidating ? 'animate-spin' : ''}`} />
            <span>{isValidating ? 'Validando...' : 'Atualizar'}</span>
          </button>

          {canConfigure && draft && (
            <>
              <button
                type="button"
                onClick={() => void handleSave()}
                disabled={isSaving || isApplying}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-950 hover:bg-slate-50 dark:hover:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg transition-colors disabled:opacity-50 whitespace-nowrap shrink-0"
              >
                <Save className="w-3.5 h-3.5" />
                <span>{isSaving ? 'Salvando...' : 'Salvar'}</span>
              </button>
              <button
                type="button"
                onClick={() => void handleApply()}
                disabled={isApplying || isSaving || (safetyWarnings.lockoutRisk && !confirmRiskyApply)}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-lg transition-colors disabled:opacity-50 whitespace-nowrap shrink-0"
              >
                <Play className="w-3.5 h-3.5" />
                <span>{isApplying ? 'Aplicando...' : 'Aplicar no servidor'}</span>
              </button>
            </>
          )}
        </div>
      </div>

      {/* Feedback / Error / Safety Warnings */}
      {feedbackMessage && (
        <div className="px-4 py-3 text-sm text-emerald-800 dark:text-emerald-200 bg-emerald-50 dark:bg-emerald-950/60 border border-emerald-200 dark:border-emerald-900 rounded-lg">
          {feedbackMessage}
        </div>
      )}

      {errorMessage && (
        <div className="px-4 py-3 text-sm text-rose-800 dark:text-rose-200 bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-900 rounded-lg">
          {errorMessage}
        </div>
      )}

      {safetyWarnings.multipleGateways.length > 1 && (
        <div className="px-4 py-3 text-xs text-amber-800 dark:text-amber-200 bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-900 rounded-lg flex items-start gap-2.5">
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
          <div>
            <span className="font-semibold">Múltiplos gateways padrão detectados:</span>{' '}
            <span className="font-mono">{safetyWarnings.multipleGateways.join(', ')}</span>. No Debian
            (<span className="font-mono">/etc/network/interfaces</span>), apenas a placa ou ponte de
            gerenciamento principal deve definir um gateway padrão para evitar conflito de rotas.
          </div>
        </div>
      )}

      {safetyWarnings.lockoutRisk && canConfigure && (
        <div className="px-4 py-3 text-xs text-rose-800 dark:text-rose-200 bg-rose-50 dark:bg-rose-950/50 border border-rose-200 dark:border-rose-900 rounded-lg space-y-2">
          <div className="flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-rose-600 dark:text-rose-400" />
            <div>
              <span className="font-semibold">Atenção — risco de perda de acesso remoto:</span> você
              desativou ou removeu o endereço IP da interface atualmente usada na rota padrão (
              <span className="font-mono">{report?.defaultRouteInterface}</span>). Se o gateway ficar
              inacessível após aplicar, o script executará rollback automático.
            </div>
          </div>
          <label className="inline-flex items-center gap-2 font-medium cursor-pointer">
            <input
              type="checkbox"
              checked={confirmRiskyApply}
              onChange={(e) => setConfirmRiskyApply(e.target.checked)}
              className="w-4 h-4 rounded border-rose-300 dark:border-rose-700 text-rose-600 focus:ring-rose-600"
            />
            <span>Confirmo que revisei a nova rota padrão e desejo habilitar o botão Aplicar</span>
          </label>
        </div>
      )}

      {/* TAB 1: PHYSICAL NICS MANAGER */}
      {activeTab === 'nics' && draft && (
        <div className="space-y-5">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Placas de rede do servidor ({hostNics.length})
                </h2>
                <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                  Configure cada placa física de forma independente: vincule a uma ponte Linux dedicada (ex.: br0, br1), atribua IP estático, DHCP, modo manual (Macvlan) ou desative.
                </p>
              </div>
              {canConfigure && (
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={newNicName}
                    onChange={(e) => setNewNicName(e.target.value)}
                    placeholder="Ex.: enp4s0f1"
                    className="w-36 px-2.5 py-1.5 text-xs font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                  />
                  <button
                    type="button"
                    onClick={addManualNic}
                    disabled={!newNicName.trim()}
                    className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-950 hover:bg-slate-50 dark:hover:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg disabled:opacity-50 whitespace-nowrap shrink-0"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>Adicionar placa</span>
                  </button>
                </div>
              )}
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-50 dark:bg-slate-950 text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800">
                  <tr>
                    <th className="px-4 py-2.5 font-medium">Placa / Hardware</th>
                    <th className="px-4 py-2.5 font-medium">Link & Velocidade</th>
                    <th className="px-4 py-2.5 font-medium">Estado Atual (Kernel)</th>
                    <th className="px-4 py-2.5 font-medium">Configuração Alvo</th>
                    <th className="px-4 py-2.5 font-medium text-right">Ações</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {hostNics.map((nic) => {
                    const live = liveByName.get(nic.name);
                    const isSelected = selectedNicName === nic.name;
                    const isWireless = live?.kind === 'wireless';
                    const liveSummary = live
                      ? live.master
                        ? `porta de ${live.master}`
                        : live.ipv4.length > 0
                          ? live.ipv4.join(', ')
                          : 'sem IPv4'
                      : 'não detectada no kernel';

                    const targetSummary =
                      nic.mode === 'bridge-port'
                        ? `Bridge → ${nic.bridgeName || 'selecionar'}`
                        : nic.mode === 'static'
                          ? `${nic.ipv4Cidr || 'definir IPv4'}${nic.gateway ? ` · gw ${nic.gateway}` : ''}`
                          : NIC_MODE_LABELS[nic.mode];

                    return (
                      <tr
                        key={nic.name}
                        onClick={() => setSelectedNicName(nic.name)}
                        className={`cursor-pointer transition-colors ${
                          isSelected
                            ? 'bg-sky-50/70 dark:bg-sky-950/30'
                            : 'hover:bg-slate-50 dark:hover:bg-slate-800/40'
                        }`}
                      >
                        <td className="px-4 py-3">
                          <div className="flex items-center gap-2 font-mono font-semibold text-slate-900 dark:text-slate-100">
                            <span>{nic.name}</span>
                            {live?.isDefaultRoute && (
                              <span className="font-sans text-[11px] font-medium text-sky-700 dark:text-sky-400">
                                · rota padrão
                              </span>
                            )}
                            {isWireless && (
                              <span className="font-sans text-[11px] font-normal text-amber-700 dark:text-amber-400">
                                · Wi-Fi
                              </span>
                            )}
                          </div>
                          <div className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400 font-mono">
                            {[
                              live?.mac || null,
                              live?.driver ? `driver ${live.driver}` : null,
                              nic.description || null,
                            ]
                              .filter(Boolean)
                              .join(' · ') || 'interface configurada'}
                          </div>
                        </td>

                        <td className="px-4 py-3 font-mono tabular-nums whitespace-nowrap">
                          {live ? (
                            <div>
                              <span
                                className={
                                  live.state === 'UP'
                                    ? 'text-emerald-700 dark:text-emerald-400 font-semibold'
                                    : 'text-slate-500 dark:text-slate-400'
                                }
                              >
                                {live.state}
                              </span>
                              <span className="text-slate-400 mx-1.5">·</span>
                              <span className="text-slate-600 dark:text-slate-300">
                                {live.carrier ? 'Cabo conectado' : 'Sem link'}
                              </span>
                              <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                                {formatLinkSpeed(live)}
                                {live.mtu ? ` · MTU ${live.mtu}` : ''}
                              </div>
                            </div>
                          ) : (
                            <span className="text-slate-400">Offline / manual</span>
                          )}
                        </td>

                        <td className="px-4 py-3 font-mono text-slate-600 dark:text-slate-300">
                          {liveSummary}
                        </td>

                        <td className="px-4 py-3">
                          <div className="font-medium text-slate-900 dark:text-slate-100">
                            {NIC_MODE_LABELS[nic.mode]}
                          </div>
                          <div className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                            {targetSummary}
                          </div>
                        </td>

                        <td
                          className="px-4 py-3 text-right whitespace-nowrap"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => setSelectedNicName(nic.name)}
                              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-950 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-md whitespace-nowrap"
                            >
                              <SlidersHorizontal className="w-3 h-3" />
                              <span>Configurar</span>
                            </button>
                            {canConfigure && !isWireless && nic.mode !== 'bridge-port' && (
                              <button
                                type="button"
                                onClick={() => createBridgeForNic(nic.name)}
                                className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-sky-700 dark:text-sky-300 hover:bg-sky-50 dark:hover:bg-sky-950/60 border border-sky-200 dark:border-sky-800 rounded-md whitespace-nowrap"
                              >
                                <Network className="w-3 h-3" />
                                <span>Criar ponte</span>
                              </button>
                            )}
                            {canConfigure && !live && (
                              <button
                                type="button"
                                onClick={() => removeCustomNic(nic.name)}
                                title="Remover placa adicionada manualmente"
                                className="p-1.5 text-slate-400 hover:text-rose-600 dark:hover:text-rose-400 rounded-md"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                  {hostNics.length === 0 && (
                    <tr>
                      <td colSpan={5} className="px-4 py-6 text-center text-slate-500 dark:text-slate-400">
                        Nenhuma placa física detectada automaticamente. Você pode adicionar uma interface acima pelo nome.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* Selected NIC Configuration Editor */}
          {selectedNic && (
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 dark:border-slate-800 pb-3">
                <div>
                  <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100 font-mono">
                    Configuração da placa {selectedNic.name}
                  </h3>
                  <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                    {selectedNicLive
                      ? [
                          selectedNicLive.driver ? `Driver ${selectedNicLive.driver}` : null,
                          selectedNicLive.pciSlot ? `PCI ${selectedNicLive.pciSlot}` : null,
                          selectedNicLive.mac ? `MAC ${selectedNicLive.mac}` : null,
                          selectedNicLive.manualInInterfaces
                            ? 'Atualmente definida manualmente em /etc/network/interfaces'
                            : null,
                        ]
                          .filter(Boolean)
                          .join(' · ')
                      : 'Interface adicionada manualmente na configuração'}
                  </p>
                </div>

                {selectedNic.mode !== 'disabled' && (
                  <label className="inline-flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
                    <input
                      type="checkbox"
                      disabled={!canConfigure || selectedNic.mode === 'bridge-port'}
                      checked={selectedNic.mode === 'bridge-port' ? false : selectedNic.autoStart}
                      onChange={(e) =>
                        updateNic(selectedNic.name, { autoStart: e.target.checked })
                      }
                      className="w-4 h-4 rounded border-slate-300 dark:border-slate-700 text-sky-600 focus:ring-sky-600"
                    />
                    <span>
                      {selectedNic.mode === 'bridge-port'
                        ? 'Ativada automaticamente pela ponte (sem auto)'
                        : 'Subir automaticamente no boot (auto)'}
                    </span>
                  </label>
                )}
              </div>

              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Função / Modo da placa
                  </label>
                  <select
                    disabled={!canConfigure}
                    value={selectedNic.mode}
                    onChange={(e) => {
                      const nextMode = e.target.value as HostNicMode;
                      const defaultBridge = bridgesList[0]?.name ?? 'br0';
                      updateNic(selectedNic.name, {
                        mode: nextMode,
                        bridgeName:
                          nextMode === 'bridge-port'
                            ? selectedNic.bridgeName || defaultBridge
                            : '',
                        autoStart: nextMode !== 'disabled',
                      });
                    }}
                    className="w-full px-3 py-2 text-xs bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600 disabled:opacity-60"
                  >
                    <option value="bridge-port" disabled={selectedNicLive?.kind === 'wireless'}>
                      Porta de Bridge Linux (LXC veth)
                    </option>
                    <option value="static">IPv4 Estático dedicado</option>
                    <option value="dhcp">DHCP automático</option>
                    <option value="manual">Manual (UP sem IP — ideal para Macvlan)</option>
                    <option value="disabled">Desativada (DOWN)</option>
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Rótulo / Descrição (opcional)
                  </label>
                  <input
                    type="text"
                    disabled={!canConfigure}
                    value={selectedNic.description}
                    onChange={(e) =>
                      updateNic(selectedNic.name, { description: e.target.value })
                    }
                    placeholder="Ex.: LAN Principal, DMZ, Storage 10G"
                    className="w-full px-3 py-2 text-xs bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600 disabled:opacity-60"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    MTU (opcional, 576–9000)
                  </label>
                  <input
                    type="number"
                    min={576}
                    max={9000}
                    disabled={!canConfigure || selectedNic.mode === 'disabled'}
                    value={selectedNic.mtu ?? ''}
                    onChange={(e) => {
                      const val = e.target.value.trim();
                      updateNic(selectedNic.name, {
                        mtu: val ? Number(val) : null,
                      });
                    }}
                    placeholder="1500 (padrão)"
                    className="w-full px-3 py-2 text-xs font-mono tabular-nums bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600 disabled:opacity-60"
                  />
                </div>
              </div>

              {selectedNic.mode === 'bridge-port' && (
                <div className="pt-2 border-t border-slate-100 dark:border-slate-800 flex flex-wrap items-end gap-3">
                  <div className="min-w-[220px] flex-1">
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                      Bridge Linux de destino
                    </label>
                    <select
                      disabled={!canConfigure}
                      value={selectedNic.bridgeName}
                      onChange={(e) =>
                        updateNic(selectedNic.name, { bridgeName: e.target.value })
                      }
                      className="w-full px-3 py-2 text-xs font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600 disabled:opacity-60"
                    >
                      {bridgesList.map((b) => (
                        <option key={b.name} value={b.name}>
                          {b.name} ({BRIDGE_ADDR_LABELS[b.addressMode]}
                          {b.ipv4Cidr ? ` · ${b.ipv4Cidr}` : ''})
                        </option>
                      ))}
                    </select>
                  </div>
                  {canConfigure && (
                    <button
                      type="button"
                      onClick={() => createBridgeForNic(selectedNic.name)}
                      className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-sky-700 dark:text-sky-300 bg-sky-50 dark:bg-sky-950/60 hover:bg-sky-100 dark:hover:bg-sky-900/50 border border-sky-200 dark:border-sky-800 rounded-lg whitespace-nowrap shrink-0"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      <span>Criar nova bridge para {selectedNic.name}</span>
                    </button>
                  )}
                </div>
              )}

              {selectedNic.mode === 'static' && (
                <div className="pt-2 border-t border-slate-100 dark:border-slate-800 grid grid-cols-1 md:grid-cols-3 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                      IPv4 / CIDR
                    </label>
                    <input
                      type="text"
                      disabled={!canConfigure}
                      value={selectedNic.ipv4Cidr}
                      onChange={(e) =>
                        updateNic(selectedNic.name, { ipv4Cidr: e.target.value })
                      }
                      placeholder="192.168.50.10/24"
                      className="w-full px-3 py-2 text-xs font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600 disabled:opacity-60"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                      Gateway padrão (opcional)
                    </label>
                    <input
                      type="text"
                      disabled={!canConfigure}
                      value={selectedNic.gateway}
                      onChange={(e) =>
                        updateNic(selectedNic.name, { gateway: e.target.value })
                      }
                      placeholder="Deixe vazio em placas secundárias"
                      className="w-full px-3 py-2 text-xs font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600 disabled:opacity-60"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                      Servidores DNS (opcional)
                    </label>
                    <input
                      type="text"
                      disabled={!canConfigure}
                      value={selectedNic.dns}
                      onChange={(e) =>
                        updateNic(selectedNic.name, { dns: e.target.value })
                      }
                      placeholder="1.1.1.1 8.8.8.8"
                      className="w-full px-3 py-2 text-xs font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600 disabled:opacity-60"
                    />
                  </div>
                </div>
              )}

              {selectedNic.mode === 'manual' && (
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  A placa será mantida em estado <span className="font-mono">UP</span> sem IPv4 no
                  host — ideal para atuar como interface pai do driver Macvlan ou trunk dedicado para contêineres.
                </p>
              )}
            </div>
          )}
        </div>
      )}

      {/* TAB 2: MULTI-BRIDGE MANAGER */}
      {activeTab === 'bridges' && draft && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Pontes Linux (Bridges) configuradas ({bridgesList.length})
              </h2>
              <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                Crie uma ponte por placa física (ex.: br0 para LAN principal, br1 para DMZ ou rede de contêineres) ou agrupe múltiplas placas na mesma ponte.
              </p>
            </div>
            {canConfigure && (
              <button
                type="button"
                onClick={() => createBridgeForNic()}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-lg transition-colors whitespace-nowrap shrink-0"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Nova ponte Linux</span>
              </button>
            )}
          </div>

          <div className="space-y-4">
            {bridgesList.map((br, idx) => {
              const liveBr = liveByName.get(br.name);
              const candidatePorts = hostNics.filter((n) => {
                const lv = liveByName.get(n.name);
                return lv?.kind !== 'wireless';
              });

              return (
                <div
                  key={`${br.name}-${idx}`}
                  className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4"
                >
                  <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 dark:border-slate-800 pb-3">
                    <div className="flex items-center gap-2.5">
                      <Network className="w-4 h-4 text-sky-600 dark:text-sky-400 shrink-0" />
                      <div>
                        <div className="flex items-center gap-2">
                          <span className="text-sm font-semibold font-mono text-slate-900 dark:text-slate-100">
                            {br.name}
                          </span>
                          <span className="text-xs text-slate-500 dark:text-slate-400">
                            {liveBr
                              ? `· ativa no kernel (${liveBr.state})`
                              : '· pendente de aplicação'}
                          </span>
                        </div>
                        {br.description && (
                          <div className="text-xs text-slate-500 dark:text-slate-400">
                            {br.description}
                          </div>
                        )}
                      </div>
                    </div>

                    <div className="flex items-center gap-3">
                      <label className="inline-flex items-center gap-1.5 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
                        <input
                          type="checkbox"
                          disabled={!canConfigure}
                          checked={br.enabled}
                          onChange={(e) => updateBridge(idx, { enabled: e.target.checked })}
                          className="w-4 h-4 rounded border-slate-300 dark:border-slate-700 text-sky-600 focus:ring-sky-600"
                        />
                        <span>Ativa</span>
                      </label>
                      {canConfigure && bridgesList.length > 1 && (
                        <button
                          type="button"
                          onClick={() => removeBridge(idx)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-rose-700 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/50 rounded-md whitespace-nowrap"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                          <span>Remover</span>
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                    <div>
                      <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                        Nome da Bridge
                      </label>
                      <input
                        type="text"
                        disabled={!canConfigure}
                        value={br.name}
                        onChange={(e) => updateBridge(idx, { name: e.target.value })}
                        placeholder="br0"
                        className="w-full px-3 py-1.5 text-xs font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600 disabled:opacity-60"
                      />
                    </div>

                    <div>
                      <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                        Endereçamento do Host
                      </label>
                      <select
                        disabled={!canConfigure}
                        value={br.addressMode}
                        onChange={(e) =>
                          updateBridge(idx, {
                            addressMode: e.target.value as BridgeAddressMode,
                          })
                        }
                        className="w-full px-3 py-1.5 text-xs bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600 disabled:opacity-60"
                      >
                        <option value="static">IP Estático</option>
                        <option value="dhcp">DHCP</option>
                        <option value="manual">Somente L2 / Manual (sem IP no host)</option>
                      </select>
                    </div>

                    <div>
                      <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                        Descrição (opcional)
                      </label>
                      <input
                        type="text"
                        disabled={!canConfigure}
                        value={br.description}
                        onChange={(e) => updateBridge(idx, { description: e.target.value })}
                        placeholder="Ex.: LAN Principal, DMZ"
                        className="w-full px-3 py-1.5 text-xs bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600 disabled:opacity-60"
                      />
                    </div>

                    <div>
                      <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                        MTU (opcional)
                      </label>
                      <input
                        type="number"
                        min={576}
                        max={9000}
                        disabled={!canConfigure}
                        value={br.mtu ?? ''}
                        onChange={(e) =>
                          updateBridge(idx, {
                            mtu: e.target.value.trim() ? Number(e.target.value) : null,
                          })
                        }
                        placeholder="1500"
                        className="w-full px-3 py-1.5 text-xs font-mono tabular-nums bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600 disabled:opacity-60"
                      />
                    </div>
                  </div>

                  {/* Port selector (multi-NIC checkboxes) */}
                  <div className="space-y-1.5">
                    <div className="text-xs font-medium text-slate-700 dark:text-slate-300">
                      Placas físicas vinculadas (<span className="font-mono">bridge_ports</span>)
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      {candidatePorts.map((nic) => {
                        const attached = br.ports.includes(nic.name);
                        const liveNic = liveByName.get(nic.name);
                        const attachedElsewhere =
                          !attached &&
                          bridgesList.some(
                            (other, otherIdx) =>
                              otherIdx !== idx && other.ports.includes(nic.name)
                          );
                        return (
                          <button
                            key={nic.name}
                            type="button"
                            disabled={!canConfigure}
                            onClick={() => toggleBridgePort(idx, nic.name)}
                            className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-mono rounded-lg border transition-colors whitespace-nowrap shrink-0 disabled:opacity-60 ${
                              attached
                                ? 'bg-slate-900 dark:bg-sky-600 text-white border-slate-900 dark:border-sky-600'
                                : 'bg-white dark:bg-slate-950 text-slate-700 dark:text-slate-300 border-slate-300 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800'
                            }`}
                          >
                            <span>{nic.name}</span>
                            {liveNic && (
                              <span
                                className={`text-[10px] ${
                                  attached
                                    ? 'text-slate-300 dark:text-sky-100'
                                    : 'text-slate-400'
                                }`}
                              >
                                ({liveNic.carrier ? 'link' : 'sem cabo'})
                              </span>
                            )}
                            {attachedElsewhere && (
                              <span className="text-[10px] text-amber-600 dark:text-amber-400">
                                · em outra ponte
                              </span>
                            )}
                          </button>
                        );
                      })}
                      {candidatePorts.length === 0 && (
                        <span className="text-xs text-slate-500 dark:text-slate-400">
                          Nenhuma placa Ethernet disponível (ponte isolada <span className="font-mono">bridge_ports none</span>).
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Static IPv4 settings for this bridge */}
                  {br.addressMode === 'static' && (
                    <div className="grid grid-cols-1 md:grid-cols-3 gap-3 pt-2 border-t border-slate-100 dark:border-slate-800">
                      <div>
                        <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                          IPv4 / CIDR da Bridge
                        </label>
                        <input
                          type="text"
                          disabled={!canConfigure}
                          value={br.ipv4Cidr}
                          onChange={(e) => updateBridge(idx, { ipv4Cidr: e.target.value })}
                          placeholder="10.0.5.0/16"
                          className="w-full px-3 py-1.5 text-xs font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600 disabled:opacity-60"
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                          Gateway padrão (opcional)
                        </label>
                        <input
                          type="text"
                          disabled={!canConfigure}
                          value={br.gateway}
                          onChange={(e) => updateBridge(idx, { gateway: e.target.value })}
                          placeholder={idx === 0 ? '10.0.0.1' : 'Vazio em pontes secundárias'}
                          className="w-full px-3 py-1.5 text-xs font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600 disabled:opacity-60"
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                          Servidores DNS (dns-nameservers)
                        </label>
                        <input
                          type="text"
                          disabled={!canConfigure}
                          value={br.dns}
                          onChange={(e) => updateBridge(idx, { dns: e.target.value })}
                          placeholder="1.1.1.1 8.8.8.8"
                          className="w-full px-3 py-1.5 text-xs font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600 disabled:opacity-60"
                        />
                      </div>
                    </div>
                  )}

                  {/* Bridge L2 STP / fd / maxwait options */}
                  <div className="pt-2 border-t border-slate-100 dark:border-slate-800 flex flex-wrap items-center gap-5 text-xs text-slate-700 dark:text-slate-300">
                    <label className="inline-flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        disabled={!canConfigure}
                        checked={br.autoStart}
                        onChange={(e) => updateBridge(idx, { autoStart: e.target.checked })}
                        className="w-4 h-4 rounded border-slate-300 dark:border-slate-700 text-sky-600 focus:ring-sky-600"
                      />
                      <span>Iniciar no boot (<span className="font-mono">auto {br.name}</span>)</span>
                    </label>

                    <label className="inline-flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        disabled={!canConfigure}
                        checked={br.stp}
                        onChange={(e) => updateBridge(idx, { stp: e.target.checked })}
                        className="w-4 h-4 rounded border-slate-300 dark:border-slate-700 text-sky-600 focus:ring-sky-600"
                      />
                      <span>STP (<span className="font-mono">bridge_stp {br.stp ? 'on' : 'off'}</span>)</span>
                    </label>

                    <div className="inline-flex items-center gap-1.5">
                      <span className="font-mono text-slate-500 dark:text-slate-400">bridge_fd</span>
                      <input
                        type="number"
                        min={0}
                        max={30}
                        disabled={!canConfigure}
                        value={br.forwardDelay}
                        onChange={(e) =>
                          updateBridge(idx, {
                            forwardDelay: Math.max(0, Math.min(30, Number(e.target.value) || 0)),
                          })
                        }
                        className="w-14 px-2 py-1 text-xs font-mono tabular-nums bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-md"
                      />
                    </div>

                    <div className="inline-flex items-center gap-1.5">
                      <span className="font-mono text-slate-500 dark:text-slate-400">
                        bridge_maxwait
                      </span>
                      <input
                        type="number"
                        min={0}
                        max={30}
                        disabled={!canConfigure}
                        value={br.maxwait}
                        onChange={(e) =>
                          updateBridge(idx, {
                            maxwait: Math.max(0, Math.min(30, Number(e.target.value) || 0)),
                          })
                        }
                        className="w-14 px-2 py-1 text-xs font-mono tabular-nums bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-md"
                      />
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Default LXC Driver & Persistence Footer */}
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
            <div className="space-y-2.5">
              <div className="flex flex-wrap items-center gap-3">
                <label className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                  Driver padrão para novos contêineres LXC:
                </label>
                <select
                  disabled={!canConfigure}
                  value={draft.defaultLxcDriver}
                  onChange={(e) =>
                    mutateDraft((prev) => ({
                      ...prev,
                      defaultLxcDriver: e.target.value as DefaultLxcNetworkDriver,
                    }))
                  }
                  className="px-3 py-1.5 text-xs font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg"
                >
                  <option value="bridge">
                    Bridge (veth → {bridgesList.find((b) => b.enabled)?.name ?? draft.bridge.name})
                  </option>
                  <option value="macvlan">
                    Macvlan (macvlan → {draft.macvlan.parentInterface})
                  </option>
                </select>
              </div>
              <div className="flex flex-wrap items-center gap-5">
                <label className="inline-flex items-center gap-2 text-xs text-slate-600 dark:text-slate-400 cursor-pointer">
                  <input
                    type="checkbox"
                    disabled={!canConfigure}
                    checked={draft.bridge.persistConfig}
                    onChange={(e) =>
                      mutateDraft((prev) => ({
                        ...prev,
                        bridge: { ...prev.bridge, persistConfig: e.target.checked },
                      }))
                    }
                    className="w-4 h-4 rounded border-slate-300 dark:border-slate-700 text-sky-600 focus:ring-sky-600"
                  />
                  <span>Persistir em /etc/network/interfaces entre reinicializações</span>
                </label>
                <label className="inline-flex items-center gap-2 text-xs text-slate-600 dark:text-slate-400 cursor-pointer">
                  <input
                    type="checkbox"
                    disabled={!canConfigure}
                    checked={draft.updateLxcDefaultConf}
                    onChange={(e) =>
                      mutateDraft((prev) => ({
                        ...prev,
                        updateLxcDefaultConf: e.target.checked,
                      }))
                    }
                    className="w-4 h-4 rounded border-slate-300 dark:border-slate-700 text-sky-600 focus:ring-sky-600"
                  />
                  <span>Atualizar /etc/lxc/default.conf ao aplicar</span>
                </label>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* TAB 3: MACVLAN & DOCKER NETWORKS */}
      {activeTab === 'macvlan' && draft && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
          {/* Macvlan Card */}
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4">
            <div className="flex items-center justify-between gap-3 border-b border-slate-100 dark:border-slate-800 pb-3">
              <div className="flex items-center gap-2">
                <Cable className="w-4 h-4 text-sky-600 dark:text-sky-400" />
                <div>
                  <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                    Macvlan Network Driver
                  </h3>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">
                    Dedique qualquer placa física como interface pai para LXC e Docker Macvlan
                  </p>
                </div>
              </div>
              <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  disabled={!canConfigure}
                  checked={draft.macvlan.enabled}
                  onChange={(e) =>
                    mutateDraft((prev) => ({
                      ...prev,
                      macvlan: { ...prev.macvlan, enabled: e.target.checked },
                    }))
                  }
                  className="w-4 h-4 rounded border-slate-300 dark:border-slate-700 text-sky-600 focus:ring-sky-600"
                />
                <span>Ativo</span>
              </label>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Interface Pai (parent)
                </label>
                <input
                  type="text"
                  list="host-ifaces-list"
                  disabled={!canConfigure}
                  value={draft.macvlan.parentInterface}
                  onChange={(e) =>
                    mutateDraft((prev) => ({
                      ...prev,
                      macvlan: { ...prev.macvlan, parentInterface: e.target.value },
                    }))
                  }
                  placeholder="enp3s0f1"
                  className="w-full px-3 py-1.5 text-xs font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600 disabled:opacity-60"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Modo Macvlan (LXC)
                </label>
                <select
                  disabled={!canConfigure}
                  value={draft.macvlan.mode}
                  onChange={(e) =>
                    mutateDraft((prev) => ({
                      ...prev,
                      macvlan: { ...prev.macvlan, mode: e.target.value as MacvlanMode },
                    }))
                  }
                  className="w-full px-3 py-1.5 text-xs font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg"
                >
                  <option value="bridge">bridge (recomendado)</option>
                  <option value="vepa">vepa</option>
                  <option value="private">private</option>
                  <option value="passthru">passthru</option>
                </select>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Sub-rede LAN (CIDR)
                </label>
                <input
                  type="text"
                  disabled={!canConfigure}
                  value={draft.macvlan.subnet}
                  onChange={(e) =>
                    mutateDraft((prev) => ({
                      ...prev,
                      macvlan: { ...prev.macvlan, subnet: e.target.value },
                    }))
                  }
                  placeholder="10.0.0.0/16"
                  className="w-full px-3 py-1.5 text-xs font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Gateway LAN
                </label>
                <input
                  type="text"
                  disabled={!canConfigure}
                  value={draft.macvlan.gateway}
                  onChange={(e) =>
                    mutateDraft((prev) => ({
                      ...prev,
                      macvlan: { ...prev.macvlan, gateway: e.target.value },
                    }))
                  }
                  placeholder="10.0.0.1"
                  className="w-full px-3 py-1.5 text-xs font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg"
                />
              </div>
            </div>

            <div className="pt-2 border-t border-slate-100 dark:border-slate-800 space-y-2.5">
              <label className="flex items-start gap-2 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  disabled={!canConfigure}
                  checked={draft.macvlan.hostShimEnabled}
                  onChange={(e) =>
                    mutateDraft((prev) => ({
                      ...prev,
                      macvlan: { ...prev.macvlan, hostShimEnabled: e.target.checked },
                    }))
                  }
                  className="mt-0.5 w-4 h-4 rounded border-slate-300 dark:border-slate-700 text-sky-600 focus:ring-sky-600"
                />
                <span>
                  Criar interface shim no host ({draft.macvlan.hostShimName}) para o servidor alcançar contêineres Macvlan
                </span>
              </label>

              {draft.macvlan.hostShimEnabled && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <div>
                    <label className="block text-[11px] text-slate-600 dark:text-slate-400 mb-1">
                      Nome da interface shim
                    </label>
                    <input
                      type="text"
                      disabled={!canConfigure}
                      value={draft.macvlan.hostShimName}
                      onChange={(e) =>
                        mutateDraft((prev) => ({
                          ...prev,
                          macvlan: { ...prev.macvlan, hostShimName: e.target.value },
                        }))
                      }
                      className="w-full px-2.5 py-1.5 text-xs font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-slate-600 dark:text-slate-400 mb-1">
                      IPv4/CIDR livre para o shim
                    </label>
                    <input
                      type="text"
                      disabled={!canConfigure}
                      value={draft.macvlan.hostShimIpCidr}
                      onChange={(e) =>
                        mutateDraft((prev) => ({
                          ...prev,
                          macvlan: { ...prev.macvlan, hostShimIpCidr: e.target.value },
                        }))
                      }
                      placeholder="10.0.5.250/32"
                      className="w-full px-2.5 py-1.5 text-xs font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg"
                    />
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Docker Networks Card */}
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4">
            <div className="border-b border-slate-100 dark:border-slate-800 pb-3">
              <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Redes Docker (Bridge & Macvlan)
              </h3>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                Provisionamento automático quando o Docker Engine estiver ativo no servidor
              </p>
            </div>

            <div className="space-y-2.5">
              <div className="text-xs font-medium text-slate-700 dark:text-slate-300">
                Rede Docker Bridge dedicada
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                <div>
                  <label className="block text-[11px] text-slate-600 dark:text-slate-400 mb-1">
                    Nome Docker
                  </label>
                  <input
                    type="text"
                    disabled={!canConfigure}
                    value={draft.bridge.dockerBridgeName}
                    onChange={(e) =>
                      mutateDraft((prev) => ({
                        ...prev,
                        bridge: { ...prev.bridge, dockerBridgeName: e.target.value },
                      }))
                    }
                    className="w-full px-2.5 py-1.5 text-xs font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block text-[11px] text-slate-600 dark:text-slate-400 mb-1">
                    Sub-rede
                  </label>
                  <input
                    type="text"
                    disabled={!canConfigure}
                    value={draft.bridge.dockerBridgeSubnet}
                    onChange={(e) =>
                      mutateDraft((prev) => ({
                        ...prev,
                        bridge: { ...prev.bridge, dockerBridgeSubnet: e.target.value },
                      }))
                    }
                    className="w-full px-2.5 py-1.5 text-xs font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block text-[11px] text-slate-600 dark:text-slate-400 mb-1">
                    Gateway
                  </label>
                  <input
                    type="text"
                    disabled={!canConfigure}
                    value={draft.bridge.dockerBridgeGateway}
                    onChange={(e) =>
                      mutateDraft((prev) => ({
                        ...prev,
                        bridge: { ...prev.bridge, dockerBridgeGateway: e.target.value },
                      }))
                    }
                    className="w-full px-2.5 py-1.5 text-xs font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg"
                  />
                </div>
              </div>
            </div>

            <div className="pt-3 border-t border-slate-100 dark:border-slate-800 space-y-2.5">
              <label className="flex items-center gap-2 text-xs font-medium text-slate-700 dark:text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  disabled={!canConfigure}
                  checked={draft.macvlan.dockerMacvlanEnabled}
                  onChange={(e) =>
                    mutateDraft((prev) => ({
                      ...prev,
                      macvlan: { ...prev.macvlan, dockerMacvlanEnabled: e.target.checked },
                    }))
                  }
                  className="w-4 h-4 rounded border-slate-300 dark:border-slate-700 text-sky-600 focus:ring-sky-600"
                />
                <span>Criar/validar rede Docker com driver macvlan</span>
              </label>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div>
                  <label className="block text-[11px] text-slate-600 dark:text-slate-400 mb-1">
                    Nome da rede Docker
                  </label>
                  <input
                    type="text"
                    disabled={!canConfigure || !draft.macvlan.dockerMacvlanEnabled}
                    value={draft.macvlan.dockerMacvlanName}
                    onChange={(e) =>
                      mutateDraft((prev) => ({
                        ...prev,
                        macvlan: { ...prev.macvlan, dockerMacvlanName: e.target.value },
                      }))
                    }
                    placeholder="lxc-macvlan"
                    className="w-full px-2.5 py-1.5 text-xs font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg disabled:opacity-50"
                  />
                </div>
                <div>
                  <label className="block text-[11px] text-slate-600 dark:text-slate-400 mb-1">
                    Faixa IP Docker (opcional)
                  </label>
                  <input
                    type="text"
                    disabled={!canConfigure || !draft.macvlan.dockerMacvlanEnabled}
                    value={draft.macvlan.ipRange}
                    onChange={(e) =>
                      mutateDraft((prev) => ({
                        ...prev,
                        macvlan: { ...prev.macvlan, ipRange: e.target.value },
                      }))
                    }
                    placeholder="10.0.5.192/26"
                    className="w-full px-2.5 py-1.5 text-xs font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg disabled:opacity-50"
                  />
                </div>
              </div>
            </div>
          </div>

          <datalist id="host-ifaces-list">
            {physicalLiveIfaces.map((i) => (
              <option key={i.name} value={i.name}>
                {i.name} ({i.kind} · {i.state})
              </option>
            ))}
          </datalist>
        </div>
      )}

      {/* TAB 4: /etc/network/interfaces PREVIEW & VALIDATION */}
      {activeTab === 'preview' && (
        <div className="space-y-5">
          {/* Live /etc/network/interfaces preview */}
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Prévia gerada para /etc/network/interfaces (Debian 13)
                </h3>
                <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                  Bloco gravado atomicamente ao aplicar (um backup automático é salvo em <span className="font-mono">/etc/network/interfaces.bak-gerenciador-lxc</span>).
                </p>
              </div>
              <button
                type="button"
                onClick={() => void handleCopy('preview', livePreview)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-950 hover:bg-slate-50 dark:hover:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg whitespace-nowrap shrink-0"
              >
                {copiedId === 'preview' ? (
                  <>
                    <Check className="w-3.5 h-3.5 text-emerald-600" />
                    <span>Copiado</span>
                  </>
                ) : (
                  <>
                    <Copy className="w-3.5 h-3.5" />
                    <span>Copiar bloco</span>
                  </>
                )}
              </button>
            </div>
            <pre className="p-4 text-xs font-mono text-slate-800 dark:text-slate-200 bg-slate-50 dark:bg-slate-950 overflow-x-auto leading-relaxed">
              {livePreview || '# Nenhuma interface configurada.'}
            </pre>
          </div>

          {/* Validation Checklist */}
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-2">
                  <ShieldCheck className="w-4 h-4 text-sky-600 dark:text-sky-400" />
                  <span>Validação das conexões e interfaces</span>
                </h3>
                <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                  Testes de módulos do kernel, conectividade das pontes, gateway e alinhamento com LXC e Docker.
                </p>
              </div>
            </div>

            <div className="divide-y divide-slate-100 dark:divide-slate-800">
              {(report?.checks ?? []).map((chk) => (
                <div key={chk.id} className="px-5 py-3 flex items-start gap-3">
                  <div className="mt-0.5 shrink-0">
                    {chk.status === 'ok' ? (
                      <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                    ) : chk.status === 'error' ? (
                      <XCircle className="w-4 h-4 text-rose-600 dark:text-rose-400" />
                    ) : (
                      <AlertTriangle className="w-4 h-4 text-amber-500 dark:text-amber-400" />
                    )}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                        {chk.label}
                      </span>
                      <span className="text-[11px] font-mono text-slate-500 dark:text-slate-400">
                        · {chk.category}
                      </span>
                    </div>
                    <p className="mt-0.5 text-xs text-slate-600 dark:text-slate-300">
                      {chk.detail}
                    </p>
                    {chk.remediation && (
                      <p className="mt-1 text-[11px] text-amber-700 dark:text-amber-300">
                        Sugestão: {chk.remediation}
                      </p>
                    )}
                  </div>
                </div>
              ))}
            </div>

            {report && report.actions.length > 0 && (
              <div className="px-5 py-3 bg-slate-50 dark:bg-slate-950 border-t border-slate-200 dark:border-slate-800">
                <div className="text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1.5">
                  Últimas ações executadas ({report.mode})
                </div>
                <ul className="space-y-1 text-xs font-mono text-slate-600 dark:text-slate-400">
                  {report.actions.map((act, idx) => (
                    <li key={idx}>• {act}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>

          {/* CLI Reference */}
          <div className="bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl p-4 space-y-2.5">
            <div className="flex items-center gap-2 text-xs font-semibold text-slate-800 dark:text-slate-200">
              <Terminal className="w-3.5 h-3.5 text-sky-600 dark:text-sky-400" />
              <span>Execução manual via terminal (CLI instalada com o pacote .deb)</span>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
              {[
                { id: 'validate', cmd: cliValidateCmd },
                { id: 'apply', cmd: cliApplyCmd },
              ].map((item) => (
                <div
                  key={item.id}
                  className="flex items-center justify-between gap-2 px-3 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg"
                >
                  <code className="text-[11px] font-mono text-slate-800 dark:text-slate-200 truncate">
                    {item.cmd}
                  </code>
                  <button
                    type="button"
                    onClick={() => void handleCopy(item.id, item.cmd)}
                    className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 rounded shrink-0 whitespace-nowrap"
                  >
                    {copiedId === item.id ? (
                      <>
                        <Check className="w-3 h-3 text-emerald-600" />
                        <span>Copiado</span>
                      </>
                    ) : (
                      <>
                        <Copy className="w-3 h-3" />
                        <span>Copiar</span>
                      </>
                    )}
                  </button>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
