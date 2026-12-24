import {
  Activity,
  AlertTriangle,
  ArrowDownLeft,
  ArrowLeftRight,
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Edit3,
  Play,
  Plus,
  RefreshCw,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { lxcClient } from '../services/lxcClient.ts';
import { copyToClipboard } from '../utils/clipboard.ts';
import { UfwPanel } from './UfwPanel.tsx';
import type {
  ContainerFirewallPolicy,
  FirewallAction,
  FirewallDefaultPolicy,
  FirewallDiagnosticsResponse,
  FirewallDirection,
  FirewallProbeResult,
  FirewallProtocol,
  FirewallRule,
  FirewallStateResponse,
  LxcContainer,
} from '../types/lxc.ts';

interface FirewallViewProps {
  containers: LxcContainer[];
  canManage: boolean;
  isGlobalAccess: boolean;
}

type FirewallSubTab = 'ufw' | 'containers';

const DIRECTION_LABELS: Record<FirewallDirection, string> = {
  IN: 'Entrada',
  OUT: 'Saída',
  FORWARD: 'Redirecionar (DNAT)',
};

const ACTION_LABELS: Record<FirewallAction, string> = {
  ACCEPT: 'Permitir',
  DROP: 'Bloquear (DROP)',
  REJECT: 'Rejeitar (REJECT)',
};

function stripCidr(ipv4: string | null): string {
  if (!ipv4) return 'Sem IPv4';
  return ipv4.split('/')[0] || ipv4;
}

export function FirewallView({ containers, canManage, isGlobalAccess }: FirewallViewProps) {
  const [activeTab, setActiveTab] = useState<FirewallSubTab>(
    isGlobalAccess ? 'ufw' : 'containers'
  );
  const [fwState, setFwState] = useState<FirewallStateResponse | null>(null);
  const [diagnostics, setDiagnostics] = useState<FirewallDiagnosticsResponse | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isSyncing, setIsSyncing] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [feedbackMessage, setFeedbackMessage] = useState<string | null>(null);

  const [selectedContainer, setSelectedContainer] = useState<string>('');
  const [showPreview, setShowPreview] = useState(false);
  const [copiedPreview, setCopiedPreview] = useState(false);

  // Active port probe state
  const [probeProtocol, setProbeProtocol] = useState<'tcp' | 'udp'>('udp');
  const [probePort, setProbePort] = useState('5353');
  const [isProbing, setIsProbing] = useState(false);
  const [probeResult, setProbeResult] = useState<FirewallProbeResult | null>(null);
  const [probeError, setProbeError] = useState<string | null>(null);

  // Rule modal state
  const [modalMode, setModalMode] = useState<'create' | 'edit' | null>(null);
  const [editingRule, setEditingRule] = useState<FirewallRule | null>(null);
  const [formContainer, setFormContainer] = useState('');
  const [formDirection, setFormDirection] = useState<FirewallDirection>('IN');
  const [formProtocol, setFormProtocol] = useState<FirewallProtocol>('tcp');
  const [formAction, setFormAction] = useState<FirewallAction>('ACCEPT');
  const [formPort, setFormPort] = useState('');
  const [formHostPort, setFormHostPort] = useState('');
  const [formRemoteCidr, setFormRemoteCidr] = useState('0.0.0.0/0');
  const [formComment, setFormComment] = useState('');
  const [formEnabled, setFormEnabled] = useState(true);
  const [formError, setFormError] = useState<string | null>(null);
  const [isSavingRule, setIsSavingRule] = useState(false);

  // Policy & row busy states
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [busyRuleId, setBusyRuleId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const loadFirewall = useCallback(async () => {
    setIsLoading(true);
    setErrorMessage(null);
    try {
      const [data, diag] = await Promise.all([
        lxcClient.getFirewallState(),
        lxcClient.getFirewallDiagnostics().catch(() => null),
      ]);
      setFwState(data);
      if (diag) {
        setDiagnostics(diag);
      }
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : 'Não foi possível carregar o firewall.'
      );
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!isGlobalAccess && activeTab === 'ufw') {
      setActiveTab('containers');
    }
  }, [isGlobalAccess, activeTab]);

  useEffect(() => {
    void loadFirewall();
  }, [loadFirewall]);

  useEffect(() => {
    if (containers.length === 0) {
      setSelectedContainer('');
      return;
    }
    if (!selectedContainer || !containers.some((c) => c.name === selectedContainer)) {
      setSelectedContainer(containers[0].name);
    }
  }, [containers, selectedContainer]);

  const policyMap = useMemo(() => {
    const map = new Map<string, ContainerFirewallPolicy>();
    for (const p of fwState?.policies ?? []) {
      map.set(p.containerName, p);
    }
    return map;
  }, [fwState]);

  const ruleCountByContainer = useMemo(() => {
    const counts = new Map<string, number>();
    for (const r of fwState?.rules ?? []) {
      counts.set(r.containerName, (counts.get(r.containerName) ?? 0) + 1);
    }
    return counts;
  }, [fwState]);

  const activeContainerObj = useMemo(
    () => containers.find((c) => c.name === selectedContainer) ?? null,
    [containers, selectedContainer]
  );

  const activePolicy: { inboundPolicy: FirewallDefaultPolicy; outboundPolicy: FirewallDefaultPolicy } =
    useMemo(() => {
      const found = selectedContainer ? policyMap.get(selectedContainer) : undefined;
      return {
        inboundPolicy: found?.inboundPolicy ?? 'ACCEPT',
        outboundPolicy: found?.outboundPolicy ?? 'ACCEPT',
      };
    }, [policyMap, selectedContainer]);

  const containerRules = useMemo(() => {
    const allRules = fwState?.rules ?? [];
    if (!selectedContainer) return allRules;
    return allRules.filter((r) => r.containerName === selectedContainer);
  }, [fwState, selectedContainer]);

  const activeContainerDiag = useMemo(
    () => diagnostics?.containers.find((d) => d.containerName === selectedContainer) ?? null,
    [diagnostics, selectedContainer]
  );

  useEffect(() => {
    setProbeResult(null);
    setProbeError(null);
  }, [selectedContainer]);

  const openCreateModal = (preset?: {
    direction?: FirewallDirection;
    protocol?: FirewallProtocol;
    action?: FirewallAction;
    port?: string;
    hostPort?: string;
    comment?: string;
  }) => {
    setModalMode('create');
    setEditingRule(null);
    setFormContainer(selectedContainer || containers[0]?.name || '');
    setFormDirection(preset?.direction ?? 'IN');
    setFormProtocol(preset?.protocol ?? 'tcp');
    setFormAction(preset?.action ?? 'ACCEPT');
    setFormPort(preset?.port ?? '');
    setFormHostPort(preset?.hostPort ?? '');
    setFormRemoteCidr('0.0.0.0/0');
    setFormComment(preset?.comment ?? '');
    setFormEnabled(true);
    setFormError(null);
  };

  const openEditModal = (rule: FirewallRule) => {
    setModalMode('edit');
    setEditingRule(rule);
    setFormContainer(rule.containerName);
    setFormDirection(rule.direction);
    setFormProtocol(rule.protocol);
    setFormAction(rule.action);
    setFormPort(rule.port);
    setFormHostPort(rule.hostPort);
    setFormRemoteCidr(rule.remoteCidr);
    setFormComment(rule.comment);
    setFormEnabled(rule.enabled);
    setFormError(null);
  };

  const handleDirectionChange = (nextDir: FirewallDirection) => {
    setFormDirection(nextDir);
    if (nextDir === 'FORWARD') {
      if (formProtocol !== 'tcp' && formProtocol !== 'udp') {
        setFormProtocol('tcp');
      }
      setFormAction('ACCEPT');
    }
  };

  const handleSaveRule = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setFormError(null);
    setFeedbackMessage(null);
    setIsSavingRule(true);

    try {
      if (modalMode === 'create') {
        await lxcClient.createFirewallRule({
          containerName: formContainer,
          direction: formDirection,
          protocol: formProtocol,
          action: formDirection === 'FORWARD' ? 'ACCEPT' : formAction,
          port: formProtocol === 'tcp' || formProtocol === 'udp' ? formPort.trim() : '',
          hostPort: formDirection === 'FORWARD' ? formHostPort.trim() : '',
          remoteCidr: formRemoteCidr.trim() || '0.0.0.0/0',
          comment: formComment.trim(),
          enabled: formEnabled,
        });
        setFeedbackMessage(`Regra de firewall adicionada para "${formContainer}".`);
      } else if (modalMode === 'edit' && editingRule) {
        await lxcClient.updateFirewallRule(editingRule.id, {
          direction: formDirection,
          protocol: formProtocol,
          action: formDirection === 'FORWARD' ? 'ACCEPT' : formAction,
          port: formProtocol === 'tcp' || formProtocol === 'udp' ? formPort.trim() : '',
          hostPort: formDirection === 'FORWARD' ? formHostPort.trim() : '',
          remoteCidr: formRemoteCidr.trim() || '0.0.0.0/0',
          comment: formComment.trim(),
          enabled: formEnabled,
        });
        setFeedbackMessage('Regra de firewall atualizada.');
      }
      setModalMode(null);
      setEditingRule(null);
      await loadFirewall();
    } catch (error) {
      setFormError(error instanceof Error ? error.message : 'Erro ao salvar regra.');
    } finally {
      setIsSavingRule(false);
    }
  };

  const handleToggleRule = async (rule: FirewallRule) => {
    setBusyRuleId(rule.id);
    setErrorMessage(null);
    try {
      await lxcClient.updateFirewallRule(rule.id, { enabled: !rule.enabled });
      await loadFirewall();
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : 'Erro ao alternar regra.');
    } finally {
      setBusyRuleId(null);
    }
  };

  const handleDeleteRule = async (rule: FirewallRule) => {
    setBusyRuleId(rule.id);
    setErrorMessage(null);
    setFeedbackMessage(null);
    try {
      await lxcClient.deleteFirewallRule(rule.id);
      setConfirmDeleteId(null);
      setFeedbackMessage('Regra de firewall removida.');
      await loadFirewall();
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : 'Erro ao remover regra.');
    } finally {
      setBusyRuleId(null);
    }
  };

  const handleUpdatePolicy = async (
    nextInbound: FirewallDefaultPolicy,
    nextOutbound: FirewallDefaultPolicy
  ) => {
    if (!selectedContainer) return;
    setSavingPolicy(true);
    setErrorMessage(null);
    setFeedbackMessage(null);
    try {
      await lxcClient.setContainerFirewallPolicy(selectedContainer, nextInbound, nextOutbound);
      setFeedbackMessage(`Política padrão de "${selectedContainer}" atualizada.`);
      await loadFirewall();
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : 'Erro ao salvar política padrão.');
    } finally {
      setSavingPolicy(false);
    }
  };

  const handleSyncIptables = async () => {
    setIsSyncing(true);
    setErrorMessage(null);
    setFeedbackMessage(null);
    try {
      const res = await lxcClient.syncFirewall();
      if (res.error) {
        setErrorMessage(res.error);
      } else {
        setFeedbackMessage(
          res.applied
            ? 'Regras sincronizadas diretamente no iptables do servidor.'
            : 'Regras salvas e validadas (modo preview sem kernel iptables).'
        );
      }
      await loadFirewall();
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : 'Falha ao sincronizar iptables.');
    } finally {
      setIsSyncing(false);
    }
  };

  const handleApplyQuickWebRules = async () => {
    if (!selectedContainer || !canManage) return;
    setErrorMessage(null);
    setFeedbackMessage(null);
    try {
      await lxcClient.createFirewallRule({
        containerName: selectedContainer,
        direction: 'IN',
        protocol: 'tcp',
        action: 'ACCEPT',
        port: '80',
        remoteCidr: '0.0.0.0/0',
        comment: 'HTTP',
        enabled: true,
      });
      await lxcClient.createFirewallRule({
        containerName: selectedContainer,
        direction: 'IN',
        protocol: 'tcp',
        action: 'ACCEPT',
        port: '443',
        remoteCidr: '0.0.0.0/0',
        comment: 'HTTPS',
        enabled: true,
      });
      setFeedbackMessage(`Portas HTTP (80) e HTTPS (443) liberadas em "${selectedContainer}".`);
      await loadFirewall();
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : 'Erro ao criar regras rápidas.');
    }
  };

  const handleCopyPreview = async () => {
    if (!fwState) return;
    const ok = await copyToClipboard(fwState.iptablesPreview.join('\n'));
    if (ok) {
      setCopiedPreview(true);
      setTimeout(() => setCopiedPreview(false), 1800);
    }
  };

  const handleRunPortProbe = async (event?: FormEvent<HTMLFormElement>) => {
    event?.preventDefault();
    if (!selectedContainer) return;
    const parsedPort = Number(probePort.trim());
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      setProbeError('Informe uma porta válida entre 1 e 65535.');
      return;
    }

    setIsProbing(true);
    setProbeError(null);
    setProbeResult(null);
    try {
      const result = await lxcClient.probeFirewallPort({
        containerName: selectedContainer,
        protocol: probeProtocol,
        port: parsedPort,
      });
      setProbeResult(result);
      const diag = await lxcClient.getFirewallDiagnostics().catch(() => null);
      if (diag) setDiagnostics(diag);
    } catch (error) {
      setProbeError(
        error instanceof Error ? error.message : 'Falha ao testar a porta do contêiner.'
      );
    } finally {
      setIsProbing(false);
    }
  };

  const handleBlockOutboundMdns = async () => {
    if (!selectedContainer || !canManage) return;
    setErrorMessage(null);
    setFeedbackMessage(null);
    try {
      await lxcClient.createFirewallRule({
        containerName: selectedContainer,
        direction: 'OUT',
        protocol: 'udp',
        action: 'DROP',
        port: '5353',
        remoteCidr: '0.0.0.0/0',
        comment: 'Bloquear anúncios mDNS (UDP 5353)',
        enabled: true,
      });
      setFeedbackMessage(
        `Saída UDP 5353 (mDNS) bloqueada em "${selectedContainer}". Anúncios e consultas mDNS estão barrados em IPv4 e IPv6.`
      );
      await loadFirewall();
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : 'Erro ao criar regra de bloqueio de saída mDNS.'
      );
    }
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-100">
            Firewall
          </h1>
          <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
            {activeTab === 'ufw'
              ? 'Gerencie o firewall UFW do servidor Debian 13 (status, políticas padrão, portas, IPs e logs).'
              : (
                <>
                  Controle tráfego de entrada, saída e redirecionamento de portas (DNAT) via chains isoladas{' '}
                  <span className="font-mono text-xs">LXC_PANEL_FWD</span> e{' '}
                  <span className="font-mono text-xs">LXC_PANEL_NAT</span>.
                </>
              )}
          </p>
        </div>

        {activeTab === 'containers' && (
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => void loadFirewall()}
              disabled={isLoading}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg transition-colors whitespace-nowrap"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
              <span>Atualizar</span>
            </button>

            {canManage && (
              <>
                <button
                  type="button"
                  onClick={() => void handleSyncIptables()}
                  disabled={isSyncing}
                  className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg transition-colors whitespace-nowrap disabled:opacity-50"
                >
                  <Shield className="w-3.5 h-3.5" />
                  <span>{isSyncing ? 'Sincronizando...' : 'Sincronizar iptables'}</span>
                </button>

                <button
                  type="button"
                  onClick={() => openCreateModal()}
                  disabled={containers.length === 0}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-lg transition-colors whitespace-nowrap disabled:opacity-50"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Nova Regra</span>
                </button>
              </>
            )}
          </div>
        )}
      </div>

      {/* Sub-tab Switcher */}
      {isGlobalAccess && (
        <div
          role="tablist"
          aria-label="Modos de firewall"
          className="inline-flex items-center gap-1 p-1 bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'ufw'}
            onClick={() => setActiveTab('ufw')}
            className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
              activeTab === 'ufw'
                ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
            }`}
          >
            Firewall do Servidor (UFW)
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'containers'}
            onClick={() => setActiveTab('containers')}
            className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
              activeTab === 'containers'
                ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
            }`}
          >
            Contêineres LXC (iptables)
          </button>
        </div>
      )}

      {activeTab === 'ufw' && isGlobalAccess ? (
        <UfwPanel
          canManage={canManage}
          containers={containers}
          onOpenContainersTab={() => setActiveTab('containers')}
        />
      ) : (
        <>

      {feedbackMessage && (
        <div className="flex items-center justify-between gap-4 px-4 py-3 text-sm text-emerald-800 dark:text-emerald-200 bg-emerald-50 dark:bg-emerald-950/60 border border-emerald-200 dark:border-emerald-900 rounded-lg">
          <span>{feedbackMessage}</span>
          <button
            type="button"
            onClick={() => setFeedbackMessage(null)}
            aria-label="Fechar aviso"
            className="text-emerald-700 dark:text-emerald-300 hover:opacity-75"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {(errorMessage || fwState?.lastSyncError) && (
        <div className="flex items-center justify-between gap-4 px-4 py-3 text-sm text-rose-800 dark:text-rose-200 bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-900 rounded-lg">
          <span>{errorMessage ?? fwState?.lastSyncError}</span>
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

      {containers.length === 0 ? (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl px-6 py-12 text-center">
          <h2 className="font-display text-base font-semibold text-slate-900 dark:text-slate-100">
            Nenhum contêiner disponível
          </h2>
          <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
            Crie ou autorize um contêiner LXC para configurar regras de firewall.
          </p>
        </div>
      ) : (
        <>
          {/* Container Selector Strip */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            {containers.map((container) => {
              const isSelected = container.name === selectedContainer;
              const pol = policyMap.get(container.name);
              const inPol = pol?.inboundPolicy ?? 'ACCEPT';
              const outPol = pol?.outboundPolicy ?? 'ACCEPT';
              const count = ruleCountByContainer.get(container.name) ?? 0;

              return (
                <button
                  key={container.name}
                  type="button"
                  onClick={() => setSelectedContainer(container.name)}
                  className={`text-left p-3.5 rounded-xl border transition-colors ${
                    isSelected
                      ? 'bg-sky-50/70 dark:bg-sky-950/40 border-sky-400 dark:border-sky-700'
                      : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 hover:border-slate-300 dark:hover:border-slate-700'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-xs font-semibold text-slate-900 dark:text-slate-100 truncate">
                      {container.name}
                    </span>
                    <span className="font-mono tabular-nums text-[11px] text-slate-500 dark:text-slate-400 shrink-0">
                      {count} {count === 1 ? 'regra' : 'regras'}
                    </span>
                  </div>
                  <div className="mt-1 font-mono text-[11px] text-slate-500 dark:text-slate-400 truncate">
                    {stripCidr(container.ipv4)}
                  </div>
                  <div className="mt-2 flex items-center gap-3 text-[11px] font-mono">
                    <span
                      className={
                        inPol === 'DROP'
                          ? 'text-amber-700 dark:text-amber-400 font-medium'
                          : 'text-emerald-700 dark:text-emerald-400'
                      }
                    >
                      IN: {inPol}
                    </span>
                    <span
                      className={
                        outPol === 'DROP'
                          ? 'text-amber-700 dark:text-amber-400 font-medium'
                          : 'text-emerald-700 dark:text-emerald-400'
                      }
                    >
                      OUT: {outPol}
                    </span>
                  </div>
                </button>
              );
            })}
          </div>

          {/* Default Policy Bar for Selected Container */}
          {activeContainerObj && (
            <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4">
              <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
                <div>
                  <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                    Política Padrão — <span className="font-mono">{activeContainerObj.name}</span>
                  </h2>
                  <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                    IPv4 alvo: <span className="font-mono">{stripCidr(activeContainerObj.ipv4)}</span> ·
                    Conexões já estabelecidas (<span className="font-mono">ESTABLISHED,RELATED</span>) são
                    sempre mantidas automaticamente.
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-4">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-medium text-slate-600 dark:text-slate-300">
                      Entrada:
                    </span>
                    <div className="inline-flex items-center gap-1 p-0.5 bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-lg">
                      {(['ACCEPT', 'DROP'] as const).map((pol) => (
                        <button
                          key={pol}
                          type="button"
                          disabled={!canManage || savingPolicy}
                          onClick={() => void handleUpdatePolicy(pol, activePolicy.outboundPolicy)}
                          className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors disabled:opacity-50 ${
                            activePolicy.inboundPolicy === pol
                              ? pol === 'DROP'
                                ? 'bg-amber-600 text-white'
                                : 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                              : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                          }`}
                        >
                          {pol === 'ACCEPT' ? 'Permitir' : 'Bloquear'}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="flex items-center gap-2">
                    <span className="text-xs font-medium text-slate-600 dark:text-slate-300">
                      Saída:
                    </span>
                    <div className="inline-flex items-center gap-1 p-0.5 bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-lg">
                      {(['ACCEPT', 'DROP'] as const).map((pol) => (
                        <button
                          key={pol}
                          type="button"
                          disabled={!canManage || savingPolicy}
                          onClick={() => void handleUpdatePolicy(activePolicy.inboundPolicy, pol)}
                          className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors disabled:opacity-50 ${
                            activePolicy.outboundPolicy === pol
                              ? pol === 'DROP'
                                ? 'bg-amber-600 text-white'
                                : 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                              : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                          }`}
                        >
                          {pol === 'ACCEPT' ? 'Permitir' : 'Bloquear'}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              </div>

              {canManage && (
                <div className="pt-3 border-t border-slate-100 dark:border-slate-800/80 flex flex-wrap items-center gap-2 text-xs">
                  <span className="text-slate-500 dark:text-slate-400">Modelos rápidos:</span>
                  <button
                    type="button"
                    onClick={() => void handleApplyQuickWebRules()}
                    className="px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 bg-slate-50 dark:bg-slate-950 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800 rounded-md transition-colors"
                  >
                    + Liberar HTTP/HTTPS (80, 443)
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      openCreateModal({
                        direction: 'IN',
                        protocol: 'tcp',
                        action: 'ACCEPT',
                        port: '22',
                        comment: 'SSH',
                      })
                    }
                    className="px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 bg-slate-50 dark:bg-slate-950 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800 rounded-md transition-colors"
                  >
                    + Liberar SSH (22)
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      openCreateModal({
                        direction: 'FORWARD',
                        protocol: 'tcp',
                        action: 'ACCEPT',
                        hostPort: '8080',
                        port: '80',
                        comment: 'Publicar porta web',
                      })
                    }
                    className="px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 bg-slate-50 dark:bg-slate-950 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800 rounded-md transition-colors"
                  >
                    + Redirecionar porta do Host
                  </button>
                </div>
              )}
            </section>
          )}

          {/* Rules Table */}
          <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
              <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                Regras configuradas — <span className="font-mono">{selectedContainer}</span>
              </h2>
              <span className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                {containerRules.length} {containerRules.length === 1 ? 'regra' : 'regras'}
              </span>
            </div>

            {isLoading && !fwState ? (
              <div className="divide-y divide-slate-200 dark:divide-slate-800">
                {[0, 1, 2].map((row) => (
                  <div key={row} className="px-5 h-12 flex items-center justify-between animate-pulse">
                    <div className="h-3.5 w-48 rounded bg-slate-200 dark:bg-slate-800" />
                    <div className="h-3.5 w-28 rounded bg-slate-100 dark:bg-slate-800/70" />
                  </div>
                ))}
              </div>
            ) : containerRules.length === 0 ? (
              <div className="px-6 py-12 text-center">
                <p className="text-sm font-medium text-slate-900 dark:text-slate-100">
                  Nenhuma regra personalizada para {selectedContainer}
                </p>
                <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                  Atualmente este contêiner segue apenas sua política padrão (Entrada:{' '}
                  <span className="font-mono">{activePolicy.inboundPolicy}</span> · Saída:{' '}
                  <span className="font-mono">{activePolicy.outboundPolicy}</span>).
                </p>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-900/80 text-slate-500 dark:text-slate-400">
                      <th className="py-2.5 pl-5 pr-3 font-medium whitespace-nowrap">Direção</th>
                      <th className="py-2.5 px-3 font-medium whitespace-nowrap">Protocolo / Porta</th>
                      <th className="py-2.5 px-3 font-medium whitespace-nowrap">Origem / Destino</th>
                      <th className="py-2.5 px-3 font-medium whitespace-nowrap">Ação</th>
                      <th className="py-2.5 px-3 font-medium">Descrição</th>
                      <th className="py-2.5 px-3 font-medium whitespace-nowrap">Estado</th>
                      {canManage && (
                        <th className="py-2.5 pl-3 pr-5 font-medium text-right whitespace-nowrap">
                          Gerenciar
                        </th>
                      )}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                    {containerRules.map((rule) => {
                      const isBusy = busyRuleId === rule.id;
                      const isConfirming = confirmDeleteId === rule.id;

                      return (
                        <tr
                          key={rule.id}
                          className={`hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors ${
                            rule.enabled ? '' : 'opacity-60'
                          }`}
                        >
                          <td className="py-3 pl-5 pr-3 whitespace-nowrap font-medium text-slate-900 dark:text-slate-100">
                            <span className="inline-flex items-center gap-1.5">
                              {rule.direction === 'IN' ? (
                                <ArrowDownLeft className="w-3.5 h-3.5 text-sky-600 dark:text-sky-400" />
                              ) : rule.direction === 'OUT' ? (
                                <ArrowUpRight className="w-3.5 h-3.5 text-slate-500 dark:text-slate-400" />
                              ) : (
                                <ArrowLeftRight className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
                              )}
                              <span>{DIRECTION_LABELS[rule.direction]}</span>
                            </span>
                          </td>

                          <td className="py-3 px-3 font-mono tabular-nums text-slate-800 dark:text-slate-200 whitespace-nowrap">
                            {rule.direction === 'FORWARD'
                              ? `${rule.protocol.toUpperCase()} Host :${rule.hostPort} -> CT :${rule.port}`
                              : `${rule.protocol.toUpperCase()}${rule.port ? ` :${rule.port}` : ' (todas)'}`}
                          </td>

                          <td className="py-3 px-3 font-mono tabular-nums text-slate-600 dark:text-slate-300 whitespace-nowrap">
                            {rule.remoteCidr === '0.0.0.0/0' ? 'Qualquer (0.0.0.0/0)' : rule.remoteCidr}
                          </td>

                          <td className="py-3 px-3 whitespace-nowrap font-medium">
                            {rule.action === 'ACCEPT' ? (
                              <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-400">
                                <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
                                <span>Permitir</span>
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 text-rose-700 dark:text-rose-400">
                                <ShieldAlert className="w-3.5 h-3.5 shrink-0" />
                                <span>{ACTION_LABELS[rule.action]}</span>
                              </span>
                            )}
                          </td>

                          <td className="py-3 px-3 text-slate-600 dark:text-slate-300 max-w-[220px] truncate">
                            {rule.comment || '—'}
                          </td>

                          <td className="py-3 px-3 whitespace-nowrap">
                            {canManage ? (
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => void handleToggleRule(rule)}
                                className={`text-xs font-medium underline underline-offset-2 disabled:opacity-50 ${
                                  rule.enabled
                                    ? 'text-emerald-700 dark:text-emerald-400'
                                    : 'text-slate-500 dark:text-slate-400'
                                }`}
                              >
                                {rule.enabled ? 'Ativa' : 'Pausada'}
                              </button>
                            ) : (
                              <span className="text-slate-600 dark:text-slate-300">
                                {rule.enabled ? 'Ativa' : 'Pausada'}
                              </span>
                            )}
                          </td>

                          {canManage && (
                            <td className="py-3 pl-3 pr-5 text-right whitespace-nowrap">
                              {isConfirming ? (
                                <div className="inline-flex items-center gap-1.5">
                                  <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() => void handleDeleteRule(rule)}
                                    className="px-2.5 py-1 text-xs font-medium text-white bg-rose-600 hover:bg-rose-500 rounded-md disabled:opacity-50"
                                  >
                                    Excluir
                                  </button>
                                  <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() => setConfirmDeleteId(null)}
                                    className="px-2 py-1 text-xs font-medium text-slate-600 dark:text-slate-300 bg-slate-100 dark:bg-slate-800 rounded-md"
                                  >
                                    Cancelar
                                  </button>
                                </div>
                              ) : (
                                <div className="inline-flex items-center gap-1.5">
                                  <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() => openEditModal(rule)}
                                    title="Editar regra"
                                    aria-label="Editar regra"
                                    className="p-1.5 text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-md"
                                  >
                                    <Edit3 className="w-3.5 h-3.5" />
                                  </button>
                                  <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() => setConfirmDeleteId(rule.id)}
                                    title="Remover regra"
                                    aria-label="Remover regra"
                                    className="p-1.5 text-slate-500 dark:text-slate-400 hover:text-rose-700 dark:hover:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 border border-slate-200 dark:border-slate-700 rounded-md"
                                  >
                                    <Trash2 className="w-3.5 h-3.5" />
                                  </button>
                                </div>
                              )}
                            </td>
                          )}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {/* Kernel Verification & Live Port Block Test */}
          {activeContainerObj && (
            <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="flex items-start gap-2.5">
                  <Activity className="w-4 h-4 mt-0.5 text-sky-600 dark:text-sky-400 shrink-0" />
                  <div>
                    <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                      Verificação real no kernel —{' '}
                      <span className="font-mono">{activeContainerObj.name}</span>
                    </h2>
                    <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                      Confere em tempo real o bloqueio na bridge (br_netfilter), no host e no namespace
                      interno do contêiner (IPv4 + IPv6, inclusive multicast/mDNS).
                    </p>
                  </div>
                </div>

                {activeContainerDiag && (
                  <span
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded-md border shrink-0 ${
                      activeContainerDiag.effectiveStatus === 'enforced'
                        ? 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800'
                        : activeContainerDiag.effectiveStatus === 'partial'
                          ? 'bg-amber-50 dark:bg-amber-950/50 text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-800'
                          : 'bg-slate-100 dark:bg-slate-800/70 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700'
                    }`}
                  >
                    {activeContainerDiag.effectiveStatus === 'enforced'
                      ? 'Bloqueio ativo (Host + NetNS)'
                      : activeContainerDiag.effectiveStatus === 'partial'
                        ? 'Aplicação parcial (sincronize)'
                        : activeContainerDiag.effectiveStatus === 'stopped'
                          ? 'Contêiner parado'
                          : activeContainerDiag.effectiveStatus === 'sandbox'
                            ? 'Modo preview (sandbox)'
                            : 'Sem restrições ativas'}
                  </span>
                )}
              </div>

              {diagnostics && activeContainerDiag && (
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
                  <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200/80 dark:border-slate-800">
                    <div className="text-[11px] text-slate-500 dark:text-slate-400">
                      Bridge (br_netfilter)
                    </div>
                    <div className="mt-1 font-mono font-medium text-slate-900 dark:text-slate-100">
                      {diagnostics.bridgeNfCallIptables ? 'Ativo (IPv4' : 'Inativo'}
                      {diagnostics.bridgeNfCallIptables
                        ? diagnostics.bridgeNfCallIp6tables
                          ? ' + IPv6)'
                          : ')'
                        : ''}
                    </div>
                    <div className="mt-0.5 font-mono text-[11px] text-slate-500 dark:text-slate-400 truncate">
                      {activeContainerDiag.netType}
                      {activeContainerDiag.bridge ? ` · ${activeContainerDiag.bridge}` : ''}
                      {activeContainerDiag.vethInterface
                        ? ` (${activeContainerDiag.vethInterface})`
                        : ''}
                    </div>
                  </div>

                  <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200/80 dark:border-slate-800">
                    <div className="text-[11px] text-slate-500 dark:text-slate-400">
                      Host (FORWARD / IN / OUT)
                    </div>
                    <div className="mt-1 font-mono font-medium text-slate-900 dark:text-slate-100">
                      {diagnostics.hostForwardChainAtTop
                        ? 'Posição #1 na FORWARD'
                        : diagnostics.iptablesAvailable
                          ? 'Fora do topo (sincronize)'
                          : 'Indisponível'}
                    </div>
                    <div className="mt-0.5 font-mono text-[11px] text-slate-500 dark:text-slate-400">
                      Host IN/OUT:{' '}
                      {diagnostics.hostInputChainHooked && diagnostics.hostOutputChainHooked
                        ? 'ativos'
                        : 'inativos'}
                    </div>
                  </div>

                  <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200/80 dark:border-slate-800">
                    <div className="text-[11px] text-slate-500 dark:text-slate-400">
                      Namespace interno (NetNS)
                    </div>
                    <div className="mt-1 font-mono font-medium text-slate-900 dark:text-slate-100">
                      {activeContainerDiag.netnsIpv4Active
                        ? activeContainerDiag.netnsIpv6Active
                          ? 'Ativo (IPv4 + IPv6)'
                          : 'Ativo (IPv4)'
                        : 'Inativo'}
                    </div>
                    <div className="mt-0.5 font-mono text-[11px] text-slate-500 dark:text-slate-400">
                      PID: {activeContainerDiag.pid ?? '—'}
                    </div>
                  </div>

                  <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200/80 dark:border-slate-800">
                    <div className="text-[11px] text-slate-500 dark:text-slate-400">
                      Pacotes bloqueados (DROP/REJECT)
                    </div>
                    <div className="mt-1 font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100">
                      {activeContainerDiag.totalBlockedPackets.toLocaleString('pt-BR')} pkts
                    </div>
                    <div className="mt-0.5 font-mono tabular-nums text-[11px] text-slate-500 dark:text-slate-400">
                      Host: {activeContainerDiag.hostBlockedPackets} · NetNS:{' '}
                      {activeContainerDiag.netnsBlockedPackets}
                    </div>
                  </div>
                </div>
              )}

              {activeContainerDiag && activeContainerDiag.warnings.length > 0 && (
                <div className="p-3 rounded-lg bg-amber-50/70 dark:bg-amber-950/30 border border-amber-200/80 dark:border-amber-900/70 space-y-2">
                  {activeContainerDiag.warnings.map((warn, idx) => (
                    <div
                      key={idx}
                      className="flex items-start gap-2 text-xs text-amber-800 dark:text-amber-200"
                    >
                      <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                      <span>{warn}</span>
                    </div>
                  ))}
                  {canManage &&
                    activePolicy.inboundPolicy === 'DROP' &&
                    activePolicy.outboundPolicy === 'ACCEPT' &&
                    !containerRules.some(
                      (r) =>
                        r.enabled &&
                        r.direction === 'OUT' &&
                        r.protocol === 'udp' &&
                        r.port === '5353' &&
                        r.action !== 'ACCEPT'
                    ) && (
                      <div className="pt-1">
                        <button
                          type="button"
                          onClick={() => void handleBlockOutboundMdns()}
                          className="px-2.5 py-1 text-xs font-medium text-amber-900 dark:text-amber-100 bg-amber-100 dark:bg-amber-900/60 hover:bg-amber-200 dark:hover:bg-amber-900 border border-amber-300 dark:border-amber-700 rounded-md transition-colors"
                        >
                          + Bloquear também anúncios mDNS de saída (OUT UDP 5353)
                        </button>
                      </div>
                    )}
                </div>
              )}

              {/* Active Port Probe Form */}
              <form
                onSubmit={(e) => void handleRunPortProbe(e)}
                className="pt-3 border-t border-slate-100 dark:border-slate-800/80 space-y-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                    Testar bloqueio real de uma porta em{' '}
                    <span className="font-mono">{activeContainerObj.name}</span>:
                  </span>
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                    <button
                      type="button"
                      onClick={() => {
                        setProbeProtocol('udp');
                        setProbePort('5353');
                      }}
                      className="px-2 py-0.5 font-mono text-slate-600 dark:text-slate-300 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded"
                    >
                      UDP 5353 (mDNS)
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setProbeProtocol('tcp');
                        setProbePort('80');
                      }}
                      className="px-2 py-0.5 font-mono text-slate-600 dark:text-slate-300 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded"
                    >
                      TCP 80
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setProbeProtocol('tcp');
                        setProbePort('445');
                      }}
                      className="px-2 py-0.5 font-mono text-slate-600 dark:text-slate-300 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded"
                    >
                      TCP 445
                    </button>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <select
                    aria-label="Protocolo do teste"
                    value={probeProtocol}
                    onChange={(e) => setProbeProtocol(e.target.value as 'tcp' | 'udp')}
                    className="px-2.5 py-1.5 text-xs font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-700 rounded-lg"
                  >
                    <option value="udp">UDP</option>
                    <option value="tcp">TCP</option>
                  </select>

                  <input
                    type="text"
                    inputMode="numeric"
                    aria-label="Porta do teste"
                    value={probePort}
                    onChange={(e) => setProbePort(e.target.value)}
                    placeholder="Porta (ex: 5353)"
                    className="w-32 px-2.5 py-1.5 text-xs font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-700 rounded-lg"
                  />

                  <button
                    type="submit"
                    disabled={isProbing || activeContainerObj.state !== 'RUNNING'}
                    className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-lg transition-colors disabled:opacity-50"
                  >
                    <Play className="w-3.5 h-3.5" />
                    <span>{isProbing ? 'Testando no kernel...' : 'Testar porta agora'}</span>
                  </button>
                </div>

                {probeError && (
                  <div className="px-3 py-2 text-xs text-rose-800 dark:text-rose-200 bg-rose-50 dark:bg-rose-950/50 border border-rose-200 dark:border-rose-900 rounded-lg">
                    {probeError}
                  </div>
                )}

                {probeResult && (
                  <div
                    className={`p-3 rounded-lg border text-xs space-y-1 ${
                      probeResult.verdict === 'blocked'
                        ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800 text-emerald-900 dark:text-emerald-100'
                        : probeResult.verdict === 'allowed'
                          ? 'bg-sky-50 dark:bg-sky-950/40 border-sky-200 dark:border-sky-800 text-sky-900 dark:text-sky-100'
                          : probeResult.verdict === 'closed_not_blocked'
                            ? 'bg-amber-50 dark:bg-amber-950/40 border-amber-200 dark:border-amber-800 text-amber-900 dark:text-amber-100'
                            : 'bg-slate-50 dark:bg-slate-950 border-slate-200 dark:border-slate-800 text-slate-800 dark:text-slate-200'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 font-semibold">
                      <span>{probeResult.summary}</span>
                      <span className="font-mono text-[11px] opacity-80">
                        {probeResult.durationMs} ms
                      </span>
                    </div>
                    <p className="opacity-90 leading-relaxed">{probeResult.detail}</p>
                  </div>
                )}
              </form>
            </section>
          )}

          {/* Collapsible iptables Preview */}
          <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
            <button
              type="button"
              onClick={() => setShowPreview((prev) => !prev)}
              className="w-full px-5 py-3.5 flex items-center justify-between gap-4 text-left hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors"
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <Terminal className="w-4 h-4 text-slate-500 dark:text-slate-400 shrink-0" />
                <div className="min-w-0">
                  <span className="font-display text-xs font-semibold text-slate-900 dark:text-slate-100 block">
                    Prévia das regras iptables geradas (Debian 13)
                  </span>
                  <span className="text-[11px] text-slate-500 dark:text-slate-400">
                    {fwState?.appliedToKernel
                      ? 'Sincronizado no kernel Linux · salvo em /etc/gerenciador-lxc/firewall.json'
                      : 'Regras salvas em disco e aplicadas automaticamente no servidor Debian 13 com iptables'}
                  </span>
                </div>
              </div>
              {showPreview ? (
                <ChevronUp className="w-4 h-4 text-slate-400 shrink-0" />
              ) : (
                <ChevronDown className="w-4 h-4 text-slate-400 shrink-0" />
              )}
            </button>

            {showPreview && fwState && (
              <div className="border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 p-4 space-y-2.5">
                <div className="flex items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400">
                  <span>
                    {fwState.iptablesPreview.length}{' '}
                    {fwState.iptablesPreview.length === 1 ? 'comando' : 'comandos'} na fila ativa
                  </span>
                  <button
                    type="button"
                    onClick={() => void handleCopyPreview()}
                    className="inline-flex items-center gap-1 text-slate-700 dark:text-slate-200 hover:text-sky-700 dark:hover:text-sky-400 font-medium"
                  >
                    {copiedPreview ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                    <span>{copiedPreview ? 'Copiado' : 'Copiar comandos'}</span>
                  </button>
                </div>
                <pre className="text-xs font-mono text-slate-800 dark:text-slate-200 overflow-x-auto leading-relaxed">
                  <code>{fwState.iptablesPreview.join('\n')}</code>
                </pre>
              </div>
            )}
          </section>
        </>
      )}
        </>
      )}

      {/* Create / Edit Rule Modal */}
      {modalMode && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/50 backdrop-blur-[1px]"
          role="dialog"
          aria-modal="true"
          aria-labelledby="fw-rule-modal-title"
        >
          <div className="w-full max-w-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
              <h2
                id="fw-rule-modal-title"
                className="font-display text-base font-bold text-slate-900 dark:text-slate-100"
              >
                {modalMode === 'create' ? 'Nova Regra de Firewall' : 'Editar Regra de Firewall'}
              </h2>
              <button
                type="button"
                onClick={() => !isSavingRule && setModalMode(null)}
                aria-label="Fechar"
                className="p-1 text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={(e) => void handleSaveRule(e)} className="p-5 space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                <div>
                  <label
                    htmlFor="fw-container"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                  >
                    Contêiner
                  </label>
                  <select
                    id="fw-container"
                    value={formContainer}
                    disabled={modalMode === 'edit'}
                    onChange={(e) => setFormContainer(e.target.value)}
                    className="w-full px-3 py-2 text-xs font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600 disabled:opacity-60"
                  >
                    {containers.map((c) => (
                      <option key={c.name} value={c.name}>
                        {c.name} ({stripCidr(c.ipv4)})
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label
                    htmlFor="fw-direction"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                  >
                    Tipo / Direção
                  </label>
                  <select
                    id="fw-direction"
                    value={formDirection}
                    onChange={(e) => handleDirectionChange(e.target.value as FirewallDirection)}
                    className="w-full px-3 py-2 text-xs bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                  >
                    <option value="IN">Entrada no contêiner (IN)</option>
                    <option value="OUT">Saída do contêiner (OUT)</option>
                    <option value="FORWARD">Redirecionar porta do Host (DNAT)</option>
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                <div>
                  <label
                    htmlFor="fw-protocol"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                  >
                    Protocolo
                  </label>
                  <select
                    id="fw-protocol"
                    value={formProtocol}
                    onChange={(e) => setFormProtocol(e.target.value as FirewallProtocol)}
                    className="w-full px-3 py-2 text-xs font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                  >
                    <option value="tcp">TCP</option>
                    <option value="udp">UDP</option>
                    {formDirection !== 'FORWARD' && <option value="icmp">ICMP (ping)</option>}
                    {formDirection !== 'FORWARD' && <option value="all">Todos os protocolos</option>}
                  </select>
                </div>

                <div>
                  <label
                    htmlFor="fw-action"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                  >
                    Ação
                  </label>
                  <select
                    id="fw-action"
                    value={formDirection === 'FORWARD' ? 'ACCEPT' : formAction}
                    disabled={formDirection === 'FORWARD'}
                    onChange={(e) => setFormAction(e.target.value as FirewallAction)}
                    className="w-full px-3 py-2 text-xs bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600 disabled:opacity-60"
                  >
                    <option value="ACCEPT">Permitir (ACCEPT)</option>
                    <option value="DROP">Bloquear silenciosamente (DROP)</option>
                    <option value="REJECT">Rejeitar conexão (REJECT)</option>
                  </select>
                </div>
              </div>

              {(formProtocol === 'tcp' || formProtocol === 'udp') && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                  {formDirection === 'FORWARD' && (
                    <div>
                      <label
                        htmlFor="fw-host-port"
                        className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                      >
                        Porta no servidor Host
                      </label>
                      <input
                        id="fw-host-port"
                        type="text"
                        required
                        value={formHostPort}
                        onChange={(e) => setFormHostPort(e.target.value)}
                        placeholder="ex: 8080"
                        className="w-full px-3 py-2 text-sm font-mono tabular-nums bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                      />
                    </div>
                  )}

                  <div className={formDirection === 'FORWARD' ? '' : 'sm:col-span-2'}>
                    <label
                      htmlFor="fw-port"
                      className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                    >
                      {formDirection === 'FORWARD'
                        ? 'Porta de destino no contêiner'
                        : 'Porta ou intervalo (opcional, ex: 443 ou 8000:8080)'}
                    </label>
                    <input
                      id="fw-port"
                      type="text"
                      required={formDirection === 'FORWARD'}
                      value={formPort}
                      onChange={(e) => setFormPort(e.target.value)}
                      placeholder={formDirection === 'FORWARD' ? 'ex: 80' : 'Vazio = todas as portas'}
                      className="w-full px-3 py-2 text-sm font-mono tabular-nums bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                    />
                  </div>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                <div>
                  <label
                    htmlFor="fw-cidr"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                  >
                    {formDirection === 'OUT' ? 'IP/Rede de destino (CIDR)' : 'IP/Rede de origem (CIDR)'}
                  </label>
                  <input
                    id="fw-cidr"
                    type="text"
                    value={formRemoteCidr}
                    onChange={(e) => setFormRemoteCidr(e.target.value)}
                    placeholder="0.0.0.0/0 ou 192.168.1.0/24"
                    className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                  />
                </div>

                <div>
                  <label
                    htmlFor="fw-comment"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                  >
                    Descrição (opcional)
                  </label>
                  <input
                    id="fw-comment"
                    type="text"
                    maxLength={80}
                    value={formComment}
                    onChange={(e) => setFormComment(e.target.value)}
                    placeholder="ex: Acesso API interna"
                    className="w-full px-3 py-2 text-sm bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                  />
                </div>
              </div>

              <label className="inline-flex items-center gap-2.5 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={formEnabled}
                  onChange={(e) => setFormEnabled(e.target.checked)}
                  className="w-4 h-4 rounded border-slate-300 dark:border-slate-700 text-sky-600 focus:ring-sky-600"
                />
                <span className="text-xs text-slate-700 dark:text-slate-200">
                  Regra ativa imediatamente ao salvar
                </span>
              </label>

              {formError && (
                <div className="px-3 py-2 text-xs text-rose-800 dark:text-rose-200 bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-900 rounded-lg">
                  {formError}
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-200 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => setModalMode(null)}
                  disabled={isSavingRule}
                  className="px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={isSavingRule}
                  className="px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-lg disabled:opacity-50"
                >
                  {isSavingRule
                    ? 'Salvando...'
                    : modalMode === 'create'
                      ? 'Adicionar regra'
                      : 'Salvar regra'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
