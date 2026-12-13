import {
  AlertTriangle,
  ArrowDownLeft,
  ArrowLeftRight,
  ArrowUpRight,
  Box,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Gauge,
  Plus,
  Power,
  RefreshCw,
  RotateCcw,
  Search,
  Server,
  ShieldAlert,
  ShieldCheck,
  ShieldOff,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { lxcClient } from '../services/lxcClient.ts';
import { copyToClipboard } from '../utils/clipboard.ts';
import type {
  ApplyUfwPresetPayload,
  LxcContainer,
  UfwAction,
  UfwDefaultPolicy,
  UfwDirection,
  UfwLoggingLevel,
  UfwProtocol,
  UfwRule,
  UfwStatusResponse,
} from '../types/lxc.ts';

interface UfwPanelProps {
  canManage: boolean;
  containers: LxcContainer[];
  onOpenContainersTab?: () => void;
}

type RuleTargetScope = 'host' | 'container';

interface ClassifiedUfwRule {
  rule: UfwRule;
  scope: RuleTargetScope;
  matchedContainerName: string | null;
  scopeDetail: string;
}

const ACTION_LABELS: Record<UfwAction, string> = {
  allow: 'Permitir',
  deny: 'Bloquear',
  reject: 'Rejeitar',
  limit: 'Limitar',
};

const DIRECTION_LABELS: Record<UfwDirection, string> = {
  in: 'Entrada',
  out: 'Saída',
  route: 'Rota (FWD)',
};

const POLICY_LABELS: Record<UfwDefaultPolicy, string> = {
  allow: 'Permitir',
  deny: 'Bloquear',
  reject: 'Rejeitar',
};

const LOGGING_OPTIONS: Array<{ value: UfwLoggingLevel; label: string }> = [
  { value: 'off', label: 'Desligado (off)' },
  { value: 'low', label: 'Baixo (low)' },
  { value: 'medium', label: 'Médio (medium)' },
  { value: 'high', label: 'Alto (high)' },
  { value: 'full', label: 'Completo (full)' },
];

const CONTAINER_BRIDGE_IFACE_REGEX = /^(br\d+|lxcbr\d+|docker\d+|veth|virbr\d+|incusbr\d+)/i;

function stripCidr(ipv4: string | null): string | null {
  if (!ipv4) return null;
  const ip = ipv4.split('/')[0]?.trim() || '';
  return ip || null;
}

function classifyUfwRule(
  rule: UfwRule,
  containerByIp: Map<string, string>
): ClassifiedUfwRule {
  // 1. Check if rule targets or originates from a known LXC container IPv4
  for (const [ip, name] of containerByIp.entries()) {
    const escaped = ip.replace(/\./g, '\\.');
    const ipWordRegex = new RegExp(`(^|\\s)${escaped}(\\/\\d+)?(\\s|$)`);
    if (ipWordRegex.test(rule.to) || ipWordRegex.test(rule.from)) {
      return {
        rule,
        scope: 'container',
        matchedContainerName: name,
        scopeDetail: `Contêiner ${name} (${ip})`,
      };
    }
  }

  // 2. Routed / forwarded rules (UFW route / FWD) apply to bridged/routed container traffic
  if (rule.direction === 'route') {
    const iface = rule.interfaceIn || rule.interfaceOut;
    return {
      rule,
      scope: 'container',
      matchedContainerName: null,
      scopeDetail: iface ? `Encaminhamento via ${iface}` : 'Tráfego roteado (FWD)',
    };
  }

  // 3. Rules explicitly bound to a container bridge interface (br0, lxcbr0, docker0, veth...)
  const bridgeIface = [rule.interfaceIn, rule.interfaceOut].find(
    (iface) => iface && CONTAINER_BRIDGE_IFACE_REGEX.test(iface)
  );
  if (bridgeIface) {
    return {
      rule,
      scope: 'container',
      matchedContainerName: null,
      scopeDetail: `Ponte ${bridgeIface}`,
    };
  }

  // 4. Everything else is a direct Host / Server rule
  return {
    rule,
    scope: 'host',
    matchedContainerName: null,
    scopeDetail: 'Servidor Host',
  };
}

export function UfwPanel({ canManage, containers, onOpenContainersTab }: UfwPanelProps) {
  const [ufwStatus, setUfwStatus] = useState<UfwStatusResponse | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isMutating, setIsMutating] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [feedbackMessage, setFeedbackMessage] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState('');
  const [actionFilter, setActionFilter] = useState<'all' | UfwAction>('all');
  const [showRawOutput, setShowRawOutput] = useState(false);
  const [copiedRaw, setCopiedRaw] = useState(false);

  // Safe enable modal
  const [isEnableModalOpen, setIsEnableModalOpen] = useState(false);
  const [ensurePanelAccess, setEnsurePanelAccess] = useState(true);
  const [ensureSsh, setEnsureSsh] = useState(true);
  const [ensureLxcForwarding, setEnsureLxcForwarding] = useState(true);

  // Create rule modal
  const [isCreateModalOpen, setIsCreateModalOpen] = useState(false);
  const [formScope, setFormScope] = useState<RuleTargetScope>('host');
  const [formContainerName, setFormContainerName] = useState('');
  const [formAction, setFormAction] = useState<UfwAction>('allow');
  const [formDirection, setFormDirection] = useState<UfwDirection>('in');
  const [formProtocol, setFormProtocol] = useState<UfwProtocol>('tcp');
  const [formPort, setFormPort] = useState('');
  const [formFrom, setFormFrom] = useState('any');
  const [formTo, setFormTo] = useState('any');
  const [formInterface, setFormInterface] = useState('');
  const [formComment, setFormComment] = useState('');
  const [formError, setFormError] = useState<string | null>(null);

  const [confirmDeleteNumber, setConfirmDeleteNumber] = useState<number | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);

  const reqIdRef = useRef(0);

  const loadUfwStatus = useCallback(async () => {
    const reqId = ++reqIdRef.current;
    setIsLoading(true);
    setErrorMessage(null);
    try {
      const data = await lxcClient.getUfwStatus();
      if (reqId !== reqIdRef.current) return;
      setUfwStatus(data);
    } catch (error) {
      if (reqId !== reqIdRef.current) return;
      setErrorMessage(
        error instanceof Error ? error.message : 'Não foi possível consultar o status do UFW.'
      );
    } finally {
      if (reqId === reqIdRef.current) {
        setIsLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadUfwStatus();
  }, [loadUfwStatus]);

  const containerByIp = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of containers) {
      const ip = stripCidr(c.ipv4);
      if (ip) map.set(ip, c.name);
    }
    return map;
  }, [containers]);

  const classifiedRules = useMemo(() => {
    const rules = ufwStatus?.rules ?? [];
    return rules.map((rule) => classifyUfwRule(rule, containerByIp));
  }, [ufwStatus, containerByIp]);

  const matchesFilters = useCallback(
    (item: ClassifiedUfwRule) => {
      const { rule, matchedContainerName, scopeDetail } = item;
      if (actionFilter !== 'all' && rule.action !== actionFilter) return false;
      const q = searchQuery.trim().toLowerCase();
      if (!q) return true;
      return (
        String(rule.number).includes(q) ||
        rule.to.toLowerCase().includes(q) ||
        rule.from.toLowerCase().includes(q) ||
        rule.port.toLowerCase().includes(q) ||
        rule.comment.toLowerCase().includes(q) ||
        rule.interfaceIn.toLowerCase().includes(q) ||
        rule.interfaceOut.toLowerCase().includes(q) ||
        (matchedContainerName ?? '').toLowerCase().includes(q) ||
        scopeDetail.toLowerCase().includes(q) ||
        rule.rawLine.toLowerCase().includes(q)
      );
    },
    [actionFilter, searchQuery]
  );

  const allHostRules = useMemo(
    () => classifiedRules.filter((item) => item.scope === 'host'),
    [classifiedRules]
  );
  const allContainerRules = useMemo(
    () => classifiedRules.filter((item) => item.scope === 'container'),
    [classifiedRules]
  );

  const filteredHostRules = useMemo(
    () => allHostRules.filter(matchesFilters),
    [allHostRules, matchesFilters]
  );
  const filteredContainerRules = useMemo(
    () => allContainerRules.filter(matchesFilters),
    [allContainerRules, matchesFilters]
  );

  const commandPreview = useMemo(() => {
    const parts: string[] = ['ufw'];
    if (formDirection === 'route') {
      parts.push('route', formAction);
      if (formInterface.trim()) parts.push('in', 'on', formInterface.trim());
    } else {
      parts.push(formAction, formDirection);
      if (formInterface.trim()) parts.push('on', formInterface.trim());
    }
    const fromVal = formFrom.trim() || 'any';
    const toVal = formTo.trim() || 'any';
    parts.push('from', fromVal, 'to', toVal);
    if (formPort.trim()) parts.push('port', formPort.trim());
    if (formProtocol !== 'any') parts.push('proto', formProtocol);
    if (formComment.trim()) parts.push('comment', `'${formComment.trim()}'`);
    return parts.join(' ');
  }, [formAction, formDirection, formProtocol, formPort, formFrom, formTo, formInterface, formComment]);

  const openCreateModal = (scope: RuleTargetScope = 'host') => {
    setFormScope(scope);
    setFormAction('allow');
    setFormProtocol('tcp');
    setFormPort('');
    setFormFrom('any');
    setFormInterface('');
    setFormError(null);

    if (scope === 'container') {
      setFormDirection('route');
      const firstWithIp = containers.find((c) => Boolean(stripCidr(c.ipv4))) ?? containers[0];
      if (firstWithIp) {
        const ip = stripCidr(firstWithIp.ipv4);
        setFormContainerName(firstWithIp.name);
        setFormTo(ip ?? 'any');
        setFormComment(`Conteiner ${firstWithIp.name}`);
      } else {
        setFormContainerName('');
        setFormTo('any');
        setFormComment('');
      }
    } else {
      setFormDirection('in');
      setFormContainerName('');
      setFormTo('any');
      setFormComment('');
    }
    setIsCreateModalOpen(true);
  };

  const handleScopeSwitchInModal = (nextScope: RuleTargetScope) => {
    setFormScope(nextScope);
    if (nextScope === 'container') {
      setFormDirection('route');
      const target =
        containers.find((c) => c.name === formContainerName) ??
        containers.find((c) => Boolean(stripCidr(c.ipv4))) ??
        containers[0];
      if (target) {
        setFormContainerName(target.name);
        setFormTo(stripCidr(target.ipv4) ?? 'any');
        if (!formComment.trim()) {
          setFormComment(`Conteiner ${target.name}`);
        }
      }
    } else {
      if (formDirection === 'route') setFormDirection('in');
      setFormContainerName('');
      setFormTo('any');
    }
  };

  const handleSelectContainerInModal = (name: string) => {
    setFormContainerName(name);
    if (!name) {
      setFormTo('any');
      return;
    }
    const found = containers.find((c) => c.name === name);
    const ip = found ? stripCidr(found.ipv4) : null;
    setFormTo(ip ?? 'any');
    setFormComment(`Conteiner ${name}`);
  };

  const handleToggleButtonClick = () => {
    if (!ufwStatus || !canManage) return;
    if (ufwStatus.active) {
      void handleConfirmToggle(false);
    } else {
      setEnsurePanelAccess(true);
      setEnsureSsh(true);
      setEnsureLxcForwarding(true);
      setIsEnableModalOpen(true);
    }
  };

  const handleConfirmToggle = async (enabled: boolean) => {
    setIsMutating(true);
    setErrorMessage(null);
    setFeedbackMessage(null);
    try {
      const updated = await lxcClient.toggleUfw({
        enabled,
        ensurePanelAccess: enabled ? ensurePanelAccess : false,
        ensureSsh: enabled ? ensureSsh : false,
        ensureLxcForwarding: enabled ? ensureLxcForwarding : false,
      });
      setUfwStatus(updated);
      setIsEnableModalOpen(false);
      setFeedbackMessage(
        enabled
          ? 'Firewall UFW ativado com as regras de proteção aplicadas.'
          : 'Firewall UFW desativado.'
      );
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : 'Erro ao alterar o estado do UFW.'
      );
    } finally {
      setIsMutating(false);
    }
  };

  const handleUpdateDefaultPolicy = async (
    key: 'incoming' | 'outgoing' | 'routed',
    value: UfwDefaultPolicy
  ) => {
    if (!canManage) return;
    setIsMutating(true);
    setErrorMessage(null);
    setFeedbackMessage(null);
    try {
      const updated = await lxcClient.updateUfwDefaults({ [key]: value });
      setUfwStatus(updated);
      const label =
        key === 'incoming'
          ? 'Entrada do Servidor'
          : key === 'outgoing'
            ? 'Saída do Servidor'
            : 'Encaminhamento dos Contêineres';
      setFeedbackMessage(`Política padrão de ${label} alterada para ${POLICY_LABELS[value]}.`);
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : 'Erro ao atualizar política padrão do UFW.'
      );
    } finally {
      setIsMutating(false);
    }
  };

  const handleChangeLogging = async (level: UfwLoggingLevel) => {
    if (!canManage) return;
    setIsMutating(true);
    setErrorMessage(null);
    setFeedbackMessage(null);
    try {
      const updated = await lxcClient.setUfwLogging(level);
      setUfwStatus(updated);
      setFeedbackMessage(`Nível de registro do UFW atualizado para "${level}".`);
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : 'Erro ao configurar nível de log do UFW.'
      );
    } finally {
      setIsMutating(false);
    }
  };

  const handleCreateRule = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setFormError(null);
    setErrorMessage(null);
    setFeedbackMessage(null);
    setIsMutating(true);

    try {
      const updated = await lxcClient.addUfwRule({
        action: formAction,
        direction: formDirection,
        protocol: formProtocol,
        port: formPort.trim(),
        from: formFrom.trim() || 'any',
        to: formTo.trim() || 'any',
        interfaceName: formInterface.trim(),
        comment: formComment.trim(),
      });
      setUfwStatus(updated);
      setIsCreateModalOpen(false);
      setFeedbackMessage(
        formScope === 'container'
          ? 'Regra UFW para contêiner/ponte adicionada.'
          : 'Regra UFW do servidor adicionada.'
      );
    } catch (error) {
      setFormError(error instanceof Error ? error.message : 'Erro ao adicionar regra UFW.');
    } finally {
      setIsMutating(false);
    }
  };

  const handleApplyPreset = async (preset: ApplyUfwPresetPayload['preset'], label: string) => {
    if (!canManage) return;
    setIsMutating(true);
    setErrorMessage(null);
    setFeedbackMessage(null);
    try {
      const updated = await lxcClient.applyUfwPreset({ preset });
      setUfwStatus(updated);
      setFeedbackMessage(`Modelo "${label}" aplicado ao UFW do servidor.`);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : 'Erro ao aplicar modelo UFW.');
    } finally {
      setIsMutating(false);
    }
  };

  const handleDeleteRule = async (rule: UfwRule) => {
    if (!canManage) return;
    setIsMutating(true);
    setErrorMessage(null);
    setFeedbackMessage(null);
    try {
      const updated = await lxcClient.deleteUfwRule(rule.number);
      setUfwStatus(updated);
      setConfirmDeleteNumber(null);
      setFeedbackMessage(`Regra #${rule.number} removida do UFW.`);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : 'Erro ao remover regra UFW.');
    } finally {
      setIsMutating(false);
    }
  };

  const handleReloadUfw = async () => {
    if (!canManage) return;
    setIsMutating(true);
    setErrorMessage(null);
    setFeedbackMessage(null);
    try {
      const updated = await lxcClient.reloadUfw();
      setUfwStatus(updated);
      setFeedbackMessage('Regras do UFW recarregadas.');
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : 'Erro ao recarregar UFW.');
    } finally {
      setIsMutating(false);
    }
  };

  const handleResetUfw = async () => {
    if (!canManage) return;
    setIsMutating(true);
    setErrorMessage(null);
    setFeedbackMessage(null);
    try {
      const updated = await lxcClient.resetUfw();
      setUfwStatus(updated);
      setConfirmReset(false);
      setFeedbackMessage('UFW resetado para a configuração padrão (desativado e sem regras).');
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : 'Erro ao resetar UFW.');
    } finally {
      setIsMutating(false);
    }
  };

  const handleCopyRaw = async () => {
    if (!ufwStatus?.rawStatus) return;
    const ok = await copyToClipboard(ufwStatus.rawStatus);
    if (ok) {
      setCopiedRaw(true);
      setTimeout(() => setCopiedRaw(false), 1800);
    }
  };

  const defaults = ufwStatus?.defaults ?? { incoming: 'deny', outgoing: 'allow', routed: 'deny' };
  const panelPorts = ufwStatus?.panelPorts ?? { httpPort: 80, httpsPort: 443, httpsEnabled: false };

  const renderRulesTable = (
    items: ClassifiedUfwRule[],
    scope: RuleTargetScope
  ) => (
    <div className="overflow-x-auto">
      <table className="w-full text-left border-collapse text-xs">
        <thead>
          <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-900/80 text-slate-500 dark:text-slate-400">
            <th className="py-2.5 pl-5 pr-2 font-medium whitespace-nowrap">#</th>
            <th className="py-2.5 px-3 font-medium whitespace-nowrap">Ação</th>
            <th className="py-2.5 px-3 font-medium whitespace-nowrap">Direção</th>
            {scope === 'container' && (
              <th className="py-2.5 px-3 font-medium whitespace-nowrap">Alvo LXC / Ponte</th>
            )}
            <th className="py-2.5 px-3 font-medium whitespace-nowrap">Destino / Porta</th>
            <th className="py-2.5 px-3 font-medium whitespace-nowrap">Origem</th>
            <th className="py-2.5 px-3 font-medium whitespace-nowrap">Interface</th>
            <th className="py-2.5 px-3 font-medium">Comentário</th>
            {canManage && (
              <th className="py-2.5 pl-3 pr-5 font-medium text-right whitespace-nowrap">
                Remover
              </th>
            )}
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
          {items.map(({ rule, matchedContainerName, scopeDetail }) => {
            const isConfirming = confirmDeleteNumber === rule.number;
            const ifaceLabel =
              rule.interfaceIn && rule.interfaceOut
                ? `${rule.interfaceIn} -> ${rule.interfaceOut}`
                : rule.interfaceIn || rule.interfaceOut || 'Qualquer';

            return (
              <tr
                key={`${rule.number}-${rule.rawLine}`}
                className="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors"
              >
                <td className="py-3 pl-5 pr-2 font-mono tabular-nums text-slate-500 dark:text-slate-400 whitespace-nowrap">
                  {rule.number}
                </td>

                <td className="py-3 px-3 whitespace-nowrap font-medium">
                  {rule.action === 'allow' ? (
                    <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-400">
                      <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
                      <span>Permitir</span>
                    </span>
                  ) : rule.action === 'limit' ? (
                    <span className="inline-flex items-center gap-1 text-amber-700 dark:text-amber-400">
                      <Gauge className="w-3.5 h-3.5 shrink-0" />
                      <span>Limitar</span>
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 text-rose-700 dark:text-rose-400">
                      <ShieldAlert className="w-3.5 h-3.5 shrink-0" />
                      <span>{ACTION_LABELS[rule.action]}</span>
                    </span>
                  )}
                </td>

                <td className="py-3 px-3 whitespace-nowrap text-slate-700 dark:text-slate-200">
                  <span className="inline-flex items-center gap-1.5">
                    {rule.direction === 'in' ? (
                      <ArrowDownLeft className="w-3.5 h-3.5 text-sky-600 dark:text-sky-400" />
                    ) : rule.direction === 'out' ? (
                      <ArrowUpRight className="w-3.5 h-3.5 text-slate-500 dark:text-slate-400" />
                    ) : (
                      <ArrowLeftRight className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
                    )}
                    <span>{DIRECTION_LABELS[rule.direction]}</span>
                  </span>
                </td>

                {scope === 'container' && (
                  <td className="py-3 px-3 font-mono text-slate-800 dark:text-slate-200 whitespace-nowrap">
                    {matchedContainerName ?? scopeDetail}
                  </td>
                )}

                <td className="py-3 px-3 font-mono tabular-nums text-slate-900 dark:text-slate-100 whitespace-nowrap">
                  {rule.to}
                  {rule.v6 ? ' (IPv6)' : ''}
                </td>

                <td className="py-3 px-3 font-mono tabular-nums text-slate-600 dark:text-slate-300 whitespace-nowrap">
                  {rule.from}
                </td>

                <td className="py-3 px-3 font-mono text-slate-600 dark:text-slate-300 whitespace-nowrap">
                  {ifaceLabel}
                </td>

                <td className="py-3 px-3 text-slate-600 dark:text-slate-300 max-w-[200px] truncate">
                  {rule.comment || '—'}
                </td>

                {canManage && (
                  <td className="py-3 pl-3 pr-5 text-right whitespace-nowrap">
                    {isConfirming ? (
                      <div className="inline-flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={isMutating}
                          onClick={() => void handleDeleteRule(rule)}
                          className="px-2.5 py-1 text-xs font-medium text-white bg-rose-600 hover:bg-rose-500 rounded-md disabled:opacity-50"
                        >
                          Excluir
                        </button>
                        <button
                          type="button"
                          disabled={isMutating}
                          onClick={() => setConfirmDeleteNumber(null)}
                          className="px-2 py-1 text-xs font-medium text-slate-600 dark:text-slate-300 bg-slate-100 dark:bg-slate-800 rounded-md"
                        >
                          Cancelar
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        disabled={isMutating}
                        onClick={() => setConfirmDeleteNumber(rule.number)}
                        title="Remover regra UFW"
                        aria-label={`Remover regra UFW ${rule.number}`}
                        className="p-1.5 text-slate-500 dark:text-slate-400 hover:text-rose-700 dark:hover:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 border border-slate-200 dark:border-slate-700 rounded-md disabled:opacity-50"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </td>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );

  return (
    <div className="space-y-6">
      {/* Top Action Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="text-xs text-slate-500 dark:text-slate-400">
          <span>Firewall Linux via </span>
          <span className="font-mono text-slate-700 dark:text-slate-200">UFW</span>
          {ufwStatus && (
            <>
              <span aria-hidden="true"> · </span>
              <span>
                {ufwStatus.sandboxMode
                  ? 'Modo simulação local (no Debian 13 atua diretamente no ufw do sistema)'
                  : 'Conectado diretamente ao ufw do Debian 13'}
              </span>
            </>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => void loadUfwStatus()}
            disabled={isLoading || isMutating}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg transition-colors whitespace-nowrap disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
            <span>Atualizar</span>
          </button>

          {canManage && ufwStatus && (
            <>
              <button
                type="button"
                onClick={() => void handleReloadUfw()}
                disabled={isMutating || !ufwStatus.active}
                title="Recarrega as regras do UFW sem desconectar"
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg transition-colors whitespace-nowrap disabled:opacity-50"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>Recarregar</span>
              </button>

              <button
                type="button"
                onClick={handleToggleButtonClick}
                disabled={isMutating}
                className={`inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg transition-colors whitespace-nowrap disabled:opacity-50 ${
                  ufwStatus.active
                    ? 'text-amber-800 dark:text-amber-200 bg-amber-50 dark:bg-amber-950/60 hover:bg-amber-100 dark:hover:bg-amber-950 border border-amber-300 dark:border-amber-800'
                    : 'text-white bg-emerald-600 hover:bg-emerald-500'
                }`}
              >
                <Power className="w-3.5 h-3.5" />
                <span>{ufwStatus.active ? 'Desativar UFW' : 'Ativar UFW'}</span>
              </button>
            </>
          )}
        </div>
      </div>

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

      {(errorMessage || ufwStatus?.lastError) && (
        <div className="flex items-center justify-between gap-4 px-4 py-3 text-sm text-rose-800 dark:text-rose-200 bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-900 rounded-lg">
          <span>{errorMessage ?? ufwStatus?.lastError}</span>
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

      {ufwStatus && ufwStatus.active && defaults.routed !== 'allow' && (
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-4 py-3 text-xs text-amber-900 dark:text-amber-200 bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-900 rounded-lg">
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
            <span>
              A política de <strong>Encaminhamento dos Contêineres (routed)</strong> está definida como{' '}
              <span className="font-mono">{defaults.routed}</span>. Isso pode bloquear a rede dos contêineres LXC/Docker na ponte (<span className="font-mono">br0</span>).
            </span>
          </div>
          {canManage && (
            <button
              type="button"
              disabled={isMutating}
              onClick={() => void handleUpdateDefaultPolicy('routed', 'allow')}
              className="px-3 py-1.5 text-xs font-medium text-amber-950 dark:text-amber-100 bg-amber-200/70 dark:bg-amber-900/70 hover:bg-amber-200 dark:hover:bg-amber-900 rounded-md whitespace-nowrap shrink-0"
            >
              Permitir encaminhamento
            </button>
          )}
        </div>
      )}

      {/* 4-Column Summary Strip separating Host vs Containers */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl px-4 py-3.5">
          <div className="text-xs text-slate-500 dark:text-slate-400">Status do UFW</div>
          <div className="mt-1.5 flex items-center gap-2">
            {ufwStatus?.active ? (
              <>
                <ShieldCheck className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                <span className="font-display text-base font-bold text-emerald-700 dark:text-emerald-400">
                  Ativo
                </span>
              </>
            ) : (
              <>
                <ShieldOff className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
                <span className="font-display text-base font-bold text-amber-700 dark:text-amber-400">
                  Inativo
                </span>
              </>
            )}
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl px-4 py-3.5">
          <div className="text-xs text-slate-500 dark:text-slate-400">Regras do Servidor</div>
          <div className="mt-1.5 font-mono tabular-nums text-base font-bold text-slate-900 dark:text-slate-100">
            {allHostRules.length}
            <span className="ml-2 text-xs font-normal text-slate-500 dark:text-slate-400">
              IN: {defaults.incoming} · OUT: {defaults.outgoing}
            </span>
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl px-4 py-3.5">
          <div className="text-xs text-slate-500 dark:text-slate-400">Regras de Contêineres</div>
          <div className="mt-1.5 font-mono tabular-nums text-base font-bold text-slate-900 dark:text-slate-100">
            {allContainerRules.length}
            <span className="ml-2 text-xs font-normal text-slate-500 dark:text-slate-400">
              Rota: {defaults.routed}
            </span>
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl px-4 py-3.5">
          <div className="text-xs text-slate-500 dark:text-slate-400">Registro de Logs</div>
          <div className="mt-1.5 font-mono text-base font-bold text-slate-900 dark:text-slate-100">
            {ufwStatus?.logging ?? 'low'}
          </div>
        </div>
      </div>

      {/* Default Policies clearly split between Server (Host) and Containers (Routed) */}
      <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-5">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div>
            <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
              Políticas Padrão do UFW
            </h2>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              Entrada e saída protegem o servidor host; encaminhamento controla o tráfego que atravessa as pontes dos contêineres.
            </p>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <label
              htmlFor="ufw-logging-select"
              className="text-xs font-medium text-slate-600 dark:text-slate-300 whitespace-nowrap"
            >
              Nível de log:
            </label>
            <select
              id="ufw-logging-select"
              value={ufwStatus?.logging ?? 'low'}
              disabled={!canManage || isMutating}
              onChange={(e) => void handleChangeLogging(e.target.value as UfwLoggingLevel)}
              className="px-2.5 py-1.5 text-xs bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600 disabled:opacity-50"
            >
              {LOGGING_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          {(
            [
              {
                key: 'incoming',
                groupLabel: 'Servidor (Host)',
                title: 'Entrada no servidor (incoming)',
                hint: 'Recomendado: Bloquear (deny) e liberar apenas portas do servidor.',
              },
              {
                key: 'outgoing',
                groupLabel: 'Servidor (Host)',
                title: 'Saída do servidor (outgoing)',
                hint: 'Recomendado: Permitir (allow) para atualizações e DNS.',
              },
              {
                key: 'routed',
                groupLabel: 'Contêineres (Pontes LXC)',
                title: 'Encaminhamento (routed)',
                hint: 'Recomendado: Permitir (allow) para tráfego das pontes LXC/Docker.',
              },
            ] as const
          ).map((item) => {
            const currentVal = defaults[item.key];
            return (
              <div
                key={item.key}
                className="pt-3 border-t border-slate-100 dark:border-slate-800/80 space-y-2"
              >
                <div className="text-[11px] font-medium text-sky-700 dark:text-sky-400">
                  {item.groupLabel}
                </div>
                <div className="text-xs font-medium text-slate-800 dark:text-slate-200">
                  {item.title}
                </div>
                <div className="inline-flex items-center gap-1 p-0.5 bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-lg">
                  {(['allow', 'deny', 'reject'] as const).map((pol) => (
                    <button
                      key={pol}
                      type="button"
                      disabled={!canManage || isMutating}
                      onClick={() => void handleUpdateDefaultPolicy(item.key, pol)}
                      className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap disabled:opacity-50 ${
                        currentVal === pol
                          ? pol === 'allow'
                            ? 'bg-white dark:bg-slate-800 text-emerald-700 dark:text-emerald-400 shadow-xs'
                            : 'bg-amber-600 text-white'
                          : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                      }`}
                    >
                      {POLICY_LABELS[pol]}
                    </button>
                  ))}
                </div>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
                  {item.hint}
                </p>
              </div>
            );
          })}
        </div>

        {canManage && (
          <div className="pt-3 border-t border-slate-100 dark:border-slate-800/80 flex flex-wrap items-center gap-2 text-xs">
            <span className="text-slate-500 dark:text-slate-400">Modelos rápidos para o servidor:</span>
            <button
              type="button"
              disabled={isMutating}
              onClick={() => void handleApplyPreset('panel-web', 'Painel Web HTTP/HTTPS')}
              className="px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 bg-slate-50 dark:bg-slate-950 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800 rounded-md transition-colors whitespace-nowrap disabled:opacity-50"
            >
              + Painel Web ({panelPorts.httpPort}, {panelPorts.httpsPort})
            </button>
            <button
              type="button"
              disabled={isMutating}
              onClick={() => void handleApplyPreset('ssh', 'SSH (22/tcp)')}
              className="px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 bg-slate-50 dark:bg-slate-950 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800 rounded-md transition-colors whitespace-nowrap disabled:opacity-50"
            >
              + Liberar SSH (22/tcp)
            </button>
            <button
              type="button"
              disabled={isMutating}
              onClick={() => void handleApplyPreset('ssh-limit', 'Limitar SSH (22/tcp)')}
              className="px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 bg-slate-50 dark:bg-slate-950 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800 rounded-md transition-colors whitespace-nowrap disabled:opacity-50"
            >
              + Limitar SSH (anti força bruta)
            </button>
            <button
              type="button"
              disabled={isMutating}
              onClick={() => void handleApplyPreset('dns-mdns', 'DNS & mDNS (53, 5353)')}
              className="px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 bg-slate-50 dark:bg-slate-950 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800 rounded-md transition-colors whitespace-nowrap disabled:opacity-50"
            >
              + DNS & mDNS (53, 5353)
            </button>
          </div>
        )}
      </section>

      {/* Shared Search & Action Filter Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="relative flex-1 min-w-[220px] max-w-sm">
          <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Filtrar por porta, IP, contêiner ou comentário..."
            aria-label="Filtrar regras UFW"
            className="w-full pl-8 pr-3 py-1.5 text-xs bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
          />
        </div>

        <div className="inline-flex items-center gap-0.5 p-0.5 bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg">
          {(
            [
              { id: 'all', label: 'Todas' },
              { id: 'allow', label: 'Permitir' },
              { id: 'deny', label: 'Bloquear' },
              { id: 'limit', label: 'Limitar' },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActionFilter(tab.id)}
              className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                actionFilter === tab.id
                  ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {/* SECTION 1: SERVER (HOST) UFW RULES */}
      <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start gap-2.5">
            <Server className="w-4 h-4 text-sky-600 dark:text-sky-400 shrink-0 mt-0.5" />
            <div>
              <div className="flex items-center gap-2">
                <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Regras do Servidor (Host)
                </h2>
                <span className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                  · {filteredHostRules.length}{' '}
                  {filteredHostRules.length === 1 ? 'regra' : 'regras'}
                </span>
              </div>
              <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                Portas e acessos diretos ao sistema operacional Debian (SSH, Painel Web HTTP/HTTPS e serviços locais do servidor).
              </p>
            </div>
          </div>

          {canManage && (
            <button
              type="button"
              onClick={() => openCreateModal('host')}
              disabled={isMutating}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Nova Regra do Servidor</span>
            </button>
          )}
        </div>

        {isLoading && !ufwStatus ? (
          <div className="divide-y divide-slate-200 dark:divide-slate-800">
            {[0, 1, 2].map((row) => (
              <div key={row} className="px-5 h-12 flex items-center justify-between animate-pulse">
                <div className="h-3.5 w-52 rounded bg-slate-200 dark:bg-slate-800" />
                <div className="h-3.5 w-28 rounded bg-slate-100 dark:bg-slate-800/70" />
              </div>
            ))}
          </div>
        ) : filteredHostRules.length === 0 ? (
          <div className="px-6 py-10 text-center">
            <p className="text-sm font-medium text-slate-900 dark:text-slate-100">
              Nenhuma regra UFW do servidor encontrada
            </p>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              Adicione portas de acesso ao host (como SSH 22 ou Painel Web 80/443) ou ajuste os filtros.
            </p>
          </div>
        ) : (
          renderRulesTable(filteredHostRules, 'host')
        )}
      </section>

      {/* SECTION 2: CONTAINERS & BRIDGES UFW RULES */}
      <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start gap-2.5">
            <Box className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
            <div>
              <div className="flex items-center gap-2">
                <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Regras dos Contêineres e Pontes (UFW Route / Bridge)
                </h2>
                <span className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                  · {filteredContainerRules.length}{' '}
                  {filteredContainerRules.length === 1 ? 'regra' : 'regras'}
                </span>
              </div>
              <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                Regras UFW que filtram tráfego encaminhado (FWD), interfaces de ponte (<span className="font-mono">br0</span>) ou IPs de contêineres LXC.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {onOpenContainersTab && (
              <button
                type="button"
                onClick={onOpenContainersTab}
                className="px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg transition-colors whitespace-nowrap"
              >
                Regras por Contêiner (iptables)
              </button>
            )}
            {canManage && (
              <button
                type="button"
                onClick={() => openCreateModal('container')}
                disabled={isMutating}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-lg transition-colors whitespace-nowrap disabled:opacity-50"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Nova Regra de Contêiner</span>
              </button>
            )}
          </div>
        </div>

        {isLoading && !ufwStatus ? (
          <div className="divide-y divide-slate-200 dark:divide-slate-800">
            {[0, 1].map((row) => (
              <div key={row} className="px-5 h-12 flex items-center justify-between animate-pulse">
                <div className="h-3.5 w-52 rounded bg-slate-200 dark:bg-slate-800" />
                <div className="h-3.5 w-28 rounded bg-slate-100 dark:bg-slate-800/70" />
              </div>
            ))}
          </div>
        ) : filteredContainerRules.length === 0 ? (
          <div className="px-6 py-10 text-center">
            <p className="text-sm font-medium text-slate-900 dark:text-slate-100">
              Nenhuma regra UFW específica para contêineres ou pontes
            </p>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400 max-w-xl mx-auto">
              O tráfego dos contêineres atualmente segue a política padrão de encaminhamento (<span className="font-mono">{defaults.routed}</span>). Crie uma regra UFW de rota para um contêiner específico ou use a aba <strong>Contêineres LXC (iptables)</strong> para controle detalhado e redirecionamento DNAT.
            </p>
          </div>
        ) : (
          renderRulesTable(filteredContainerRules, 'container')
        )}
      </section>

      {/* Collapsible Raw Output & Reset */}
      <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
        <div className="px-5 py-3.5 flex flex-wrap items-center justify-between gap-3">
          <button
            type="button"
            onClick={() => setShowRawOutput((prev) => !prev)}
            className="flex items-center gap-2.5 text-left hover:opacity-80 transition-opacity"
          >
            <Terminal className="w-4 h-4 text-slate-500 dark:text-slate-400 shrink-0" />
            <div>
              <span className="font-display text-xs font-semibold text-slate-900 dark:text-slate-100 block">
                Saída completa do UFW (ufw status verbose)
              </span>
              <span className="text-[11px] text-slate-500 dark:text-slate-400">
                Visualizar estado bruto e comandos ativos do firewall do servidor
              </span>
            </div>
            {showRawOutput ? (
              <ChevronUp className="w-4 h-4 text-slate-400 shrink-0" />
            ) : (
              <ChevronDown className="w-4 h-4 text-slate-400 shrink-0" />
            )}
          </button>

          {canManage && (
            <div className="flex items-center gap-2">
              {confirmReset ? (
                <>
                  <span className="text-xs text-rose-700 dark:text-rose-300">
                    Remover todas as regras e desativar?
                  </span>
                  <button
                    type="button"
                    disabled={isMutating}
                    onClick={() => void handleResetUfw()}
                    className="px-2.5 py-1 text-xs font-medium text-white bg-rose-600 hover:bg-rose-500 rounded-md disabled:opacity-50"
                  >
                    Confirmar Reset
                  </button>
                  <button
                    type="button"
                    disabled={isMutating}
                    onClick={() => setConfirmReset(false)}
                    className="px-2.5 py-1 text-xs font-medium text-slate-600 dark:text-slate-300 bg-slate-100 dark:bg-slate-800 rounded-md"
                  >
                    Cancelar
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  disabled={isMutating}
                  onClick={() => setConfirmReset(true)}
                  className="px-2.5 py-1.5 text-xs font-medium text-rose-700 dark:text-rose-300 hover:bg-rose-50 dark:hover:bg-rose-950/40 border border-rose-200 dark:border-rose-900/70 rounded-md transition-colors whitespace-nowrap"
                >
                  Resetar UFW
                </button>
              )}
            </div>
          )}
        </div>

        {showRawOutput && ufwStatus && (
          <div className="border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 p-4 space-y-2.5">
            <div className="flex items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400">
              <span>Saída oficial do comando UFW</span>
              <button
                type="button"
                onClick={() => void handleCopyRaw()}
                className="inline-flex items-center gap-1 text-slate-700 dark:text-slate-200 hover:text-sky-700 dark:hover:text-sky-400 font-medium"
              >
                {copiedRaw ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                <span>{copiedRaw ? 'Copiado' : 'Copiar saída'}</span>
              </button>
            </div>
            <pre className="text-xs font-mono text-slate-800 dark:text-slate-200 overflow-x-auto leading-relaxed whitespace-pre-wrap">
              <code>{ufwStatus.rawStatus || 'Sem saída disponível.'}</code>
            </pre>
          </div>
        )}
      </section>

      {/* Safe Enable Modal */}
      {isEnableModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/50 backdrop-blur-[1px]"
          role="dialog"
          aria-modal="true"
          aria-labelledby="ufw-enable-title"
        >
          <div className="w-full max-w-md bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
              <h2
                id="ufw-enable-title"
                className="font-display text-base font-bold text-slate-900 dark:text-slate-100"
              >
                Ativar Firewall UFW com Segurança
              </h2>
              <button
                type="button"
                onClick={() => !isMutating && setIsEnableModalOpen(false)}
                aria-label="Fechar"
                className="p-1 text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-4">
              <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                Antes de ativar o UFW, selecione as proteções automáticas para evitar perda de acesso ao servidor ou interrupção da rede dos contêineres LXC:
              </p>

              <div className="space-y-3 text-xs text-slate-700 dark:text-slate-200">
                <label className="flex items-start gap-2.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={ensurePanelAccess}
                    onChange={(e) => setEnsurePanelAccess(e.target.checked)}
                    className="mt-0.5 rounded border-slate-300 text-sky-600 focus:ring-sky-600"
                  />
                  <span>
                    <strong>Servidor:</strong> liberar acesso ao Painel Web (portas{' '}
                    <span className="font-mono">{panelPorts.httpPort}/tcp</span> e{' '}
                    <span className="font-mono">{panelPorts.httpsPort}/tcp</span>)
                  </span>
                </label>

                <label className="flex items-start gap-2.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={ensureSsh}
                    onChange={(e) => setEnsureSsh(e.target.checked)}
                    className="mt-0.5 rounded border-slate-300 text-sky-600 focus:ring-sky-600"
                  />
                  <span>
                    <strong>Servidor:</strong> liberar acesso remoto SSH (porta{' '}
                    <span className="font-mono">22/tcp</span>)
                  </span>
                </label>

                <label className="flex items-start gap-2.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={ensureLxcForwarding}
                    onChange={(e) => setEnsureLxcForwarding(e.target.checked)}
                    className="mt-0.5 rounded border-slate-300 text-sky-600 focus:ring-sky-600"
                  />
                  <span>
                    <strong>Contêineres:</strong> permitir encaminhamento de pacotes (<span className="font-mono">default allow routed</span>) para manter a rede dos contêineres LXC funcionando
                  </span>
                </label>
              </div>

              <div className="pt-2 flex items-center justify-end gap-2">
                <button
                  type="button"
                  disabled={isMutating}
                  onClick={() => setIsEnableModalOpen(false)}
                  className="px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg"
                >
                  Cancelar
                </button>
                <button
                  type="button"
                  disabled={isMutating}
                  onClick={() => void handleConfirmToggle(true)}
                  className="px-4 py-2 text-xs font-medium text-white bg-emerald-600 hover:bg-emerald-500 rounded-lg disabled:opacity-50"
                >
                  {isMutating ? 'Ativando...' : 'Ativar UFW agora'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Create UFW Rule Modal */}
      {isCreateModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/50 backdrop-blur-[1px]"
          role="dialog"
          aria-modal="true"
          aria-labelledby="ufw-rule-modal-title"
        >
          <div className="w-full max-w-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
              <h2
                id="ufw-rule-modal-title"
                className="font-display text-base font-bold text-slate-900 dark:text-slate-100"
              >
                {formScope === 'container'
                  ? 'Nova Regra UFW — Contêiner / Ponte'
                  : 'Nova Regra UFW — Servidor (Host)'}
              </h2>
              <button
                type="button"
                onClick={() => !isMutating && setIsCreateModalOpen(false)}
                aria-label="Fechar"
                className="p-1 text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={(e) => void handleCreateRule(e)} className="p-5 space-y-4">
              {/* Target Scope Selector */}
              <div className="space-y-1.5">
                <span className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Destino da regra
                </span>
                <div className="grid grid-cols-2 gap-1 p-1 bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-lg">
                  <button
                    type="button"
                    onClick={() => handleScopeSwitchInModal('host')}
                    className={`inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md transition-colors ${
                      formScope === 'host'
                        ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                        : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                    }`}
                  >
                    <Server className="w-3.5 h-3.5" />
                    <span>Servidor (Host)</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleScopeSwitchInModal('container')}
                    className={`inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md transition-colors ${
                      formScope === 'container'
                        ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                        : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                    }`}
                  >
                    <Box className="w-3.5 h-3.5" />
                    <span>Contêiner / Ponte</span>
                  </button>
                </div>
              </div>

              {formScope === 'container' && containers.length > 0 && (
                <div>
                  <label
                    htmlFor="ufw-container-select"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                  >
                    Contêiner LXC (preenche o IP automaticamente)
                  </label>
                  <select
                    id="ufw-container-select"
                    value={formContainerName}
                    onChange={(e) => handleSelectContainerInModal(e.target.value)}
                    className="w-full px-3 py-2 text-xs font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                  >
                    <option value="">Personalizado / toda a ponte</option>
                    {containers.map((c) => (
                      <option key={c.name} value={c.name}>
                        {c.name} ({stripCidr(c.ipv4) ?? 'sem IPv4'})
                      </option>
                    ))}
                  </select>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label
                    htmlFor="ufw-action"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                  >
                    Ação
                  </label>
                  <select
                    id="ufw-action"
                    value={formAction}
                    onChange={(e) => setFormAction(e.target.value as UfwAction)}
                    className="w-full px-3 py-2 text-xs bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                  >
                    <option value="allow">Permitir (allow)</option>
                    <option value="deny">Bloquear (deny)</option>
                    <option value="reject">Rejeitar (reject)</option>
                    <option value="limit">Limitar taxa (limit)</option>
                  </select>
                </div>

                <div>
                  <label
                    htmlFor="ufw-direction"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                  >
                    Direção
                  </label>
                  <select
                    id="ufw-direction"
                    value={formDirection}
                    onChange={(e) => setFormDirection(e.target.value as UfwDirection)}
                    className="w-full px-3 py-2 text-xs bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                  >
                    {formScope === 'host' ? (
                      <>
                        <option value="in">Entrada (in)</option>
                        <option value="out">Saída (out)</option>
                      </>
                    ) : (
                      <>
                        <option value="route">Rota / Bridge (route)</option>
                        <option value="in">Entrada na ponte (in)</option>
                        <option value="out">Saída da ponte (out)</option>
                      </>
                    )}
                  </select>
                </div>

                <div>
                  <label
                    htmlFor="ufw-protocol"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                  >
                    Protocolo
                  </label>
                  <select
                    id="ufw-protocol"
                    value={formProtocol}
                    onChange={(e) => setFormProtocol(e.target.value as UfwProtocol)}
                    className="w-full px-3 py-2 text-xs font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                  >
                    <option value="tcp">TCP</option>
                    <option value="udp">UDP</option>
                    <option value="any">Qualquer (TCP/UDP)</option>
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                <div>
                  <label
                    htmlFor="ufw-port"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                  >
                    Porta ou intervalo
                  </label>
                  <input
                    id="ufw-port"
                    type="text"
                    value={formPort}
                    onChange={(e) => setFormPort(e.target.value)}
                    placeholder="ex: 22, 443 ou 8000:8080"
                    className="w-full px-3 py-2 text-sm font-mono tabular-nums bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                  />
                </div>

                <div>
                  <label
                    htmlFor="ufw-interface"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                  >
                    Interface de rede (opcional)
                  </label>
                  <input
                    id="ufw-interface"
                    type="text"
                    value={formInterface}
                    onChange={(e) => setFormInterface(e.target.value)}
                    placeholder={formScope === 'container' ? 'ex: br0' : 'ex: eth0 ou ens18'}
                    className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                <div>
                  <label
                    htmlFor="ufw-from"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                  >
                    Origem (IP / CIDR ou any)
                  </label>
                  <input
                    id="ufw-from"
                    type="text"
                    value={formFrom}
                    onChange={(e) => setFormFrom(e.target.value)}
                    placeholder="any ou 192.168.1.0/24"
                    className="w-full px-3 py-2 text-sm font-mono tabular-nums bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                  />
                </div>

                <div>
                  <label
                    htmlFor="ufw-to"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                  >
                    Destino (IP / CIDR ou any)
                  </label>
                  <input
                    id="ufw-to"
                    type="text"
                    value={formTo}
                    onChange={(e) => setFormTo(e.target.value)}
                    placeholder={formScope === 'container' ? 'ex: 192.168.1.100' : 'any ou IP do host'}
                    className="w-full px-3 py-2 text-sm font-mono tabular-nums bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                  />
                </div>
              </div>

              <div>
                <label
                  htmlFor="ufw-comment"
                  className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                >
                  Comentário (opcional)
                </label>
                <input
                  id="ufw-comment"
                  type="text"
                  maxLength={64}
                  value={formComment}
                  onChange={(e) => setFormComment(e.target.value)}
                  placeholder={
                    formScope === 'container'
                      ? 'ex: Conteiner web-prod HTTP'
                      : 'ex: Acesso SSH administrativo'
                  }
                  className="w-full px-3 py-2 text-sm bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                />
              </div>

              <div className="px-3 py-2.5 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-lg">
                <div className="text-[11px] text-slate-500 dark:text-slate-400 mb-1">
                  Prévia do comando UFW
                </div>
                <code className="text-xs font-mono text-slate-800 dark:text-slate-200 break-all">
                  {commandPreview}
                </code>
              </div>

              {formError && (
                <div className="px-3 py-2 text-xs text-rose-800 dark:text-rose-200 bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-900 rounded-lg">
                  {formError}
                </div>
              )}

              <div className="pt-2 flex items-center justify-end gap-2">
                <button
                  type="button"
                  disabled={isMutating}
                  onClick={() => setIsCreateModalOpen(false)}
                  className="px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={isMutating}
                  className="px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-lg disabled:opacity-50"
                >
                  {isMutating ? 'Aplicando...' : 'Adicionar Regra'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
