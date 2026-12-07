import {
  AlertTriangle,
  Cable,
  Check,
  CheckCircle2,
  Copy,
  Network,
  Play,
  RefreshCw,
  Save,
  ShieldCheck,
  Terminal,
  XCircle,
} from 'lucide-react';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { lxcClient } from '../services/lxcClient.ts';
import type {
  DefaultLxcNetworkDriver,
  MacvlanMode,
  NetworkDriverSetupConfig,
  NetworkSetupOverviewResponse,
} from '../types/lxc.ts';

interface NetworkSetupPanelProps {
  canConfigure: boolean;
  onConfigApplied?: () => void;
}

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

export function NetworkSetupPanel({
  canConfigure,
  onConfigApplied,
}: NetworkSetupPanelProps) {
  const [overview, setOverview] = useState<NetworkSetupOverviewResponse | null>(null);
  const [draft, setDraft] = useState<NetworkDriverSetupConfig | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isValidating, setIsValidating] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [isApplying, setIsApplying] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [feedbackMessage, setFeedbackMessage] = useState<string | null>(null);
  const [copiedCmd, setCopiedCmd] = useState<string | null>(null);

  const loadSetup = useCallback(async (silent = false) => {
    if (!silent) setIsLoading(true);
    setErrorMessage(null);
    try {
      const data = await lxcClient.getNetworkSetup();
      setOverview(data);
      setDraft(data.config);
    } catch (error) {
      setErrorMessage(
        error instanceof Error
          ? error.message
          : 'Não foi possível carregar a configuração de Bridge e Macvlan.'
      );
    } finally {
      if (!silent) setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadSetup(false);
  }, [loadSetup]);

  const handleValidate = async () => {
    setIsValidating(true);
    setErrorMessage(null);
    setFeedbackMessage(null);
    try {
      const data = await lxcClient.validateNetworkSetup();
      setOverview(data);
      if (!draft) setDraft(data.config);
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
      const data = await lxcClient.saveNetworkSetupConfig(draft);
      setOverview(data);
      setDraft(data.config);
      setFeedbackMessage('Configuração de Bridge e Macvlan salva com sucesso.');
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
      const data = await lxcClient.applyNetworkSetup(draft);
      setOverview(data);
      setDraft(data.config);
      setFeedbackMessage(
        `Script aplicado e validado (${data.report.actions.length} ação(ões) executada(s)).`
      );
      onConfigApplied?.();
    } catch (error) {
      setErrorMessage(
        error instanceof Error
          ? error.message
          : 'Erro ao aplicar configuração de Bridge e Macvlan no servidor.'
      );
    } finally {
      setIsApplying(false);
    }
  };

  const handleCopy = async (id: string, text: string) => {
    const ok = await copyTextReliable(text);
    if (ok) {
      setCopiedCmd(id);
      setTimeout(() => {
        setCopiedCmd((curr) => (curr === id ? null : curr));
      }, 1800);
    }
  };

  if (isLoading && !overview) {
    return (
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 text-sm text-slate-500 dark:text-slate-400">
        Inspecionando interfaces, drivers Bridge e Macvlan do servidor...
      </div>
    );
  }

  const report = overview?.report;
  const interfaces = report?.interfaces ?? [];
  const physicalAndBridgeIfaces = interfaces.filter(
    (i) => i.kind === 'physical' || i.kind === 'bridge' || i.kind === 'wireless'
  );
  const okChecks = report ? report.checks.filter((c) => c.status === 'ok').length : 0;
  const totalChecks = report?.checks.length ?? 0;

  const cliValidateCmd = 'sudo gerenciador-lxc-network --mode validate';
  const cliApplyCmd = 'sudo gerenciador-lxc-network --mode apply';

  return (
    <div className="space-y-6">
      {/* Status Summary Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl px-4 py-3">
          <div className="text-xs text-slate-500 dark:text-slate-400">Status da rede</div>
          <div className="mt-1 flex items-center gap-2 text-sm font-semibold">
            {report?.overallStatus === 'ok' ? (
              <>
                <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                <span className="text-emerald-700 dark:text-emerald-400">Pronto</span>
              </>
            ) : report?.overallStatus === 'error' ? (
              <>
                <XCircle className="w-4 h-4 text-rose-600 dark:text-rose-400" />
                <span className="text-rose-700 dark:text-rose-400">Requer ajuste</span>
              </>
            ) : (
              <>
                <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400" />
                <span className="text-amber-700 dark:text-amber-400">Atenção</span>
              </>
            )}
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl px-4 py-3">
          <div className="text-xs text-slate-500 dark:text-slate-400">Validações</div>
          <div className="mt-1 font-mono tabular-nums text-base font-bold text-slate-900 dark:text-slate-100">
            {okChecks} / {totalChecks} OK
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl px-4 py-3">
          <div className="text-xs text-slate-500 dark:text-slate-400">Rota padrão do host</div>
          <div className="mt-1 font-mono text-xs font-semibold text-slate-900 dark:text-slate-100 truncate">
            {report?.defaultRouteInterface
              ? `${report.defaultRouteInterface} → ${report.defaultGateway ?? '-'}`
              : 'Não detectada'}
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl px-4 py-3">
          <div className="text-xs text-slate-500 dark:text-slate-400">Gerenciador de rede</div>
          <div className="mt-1 font-mono text-xs font-semibold text-slate-900 dark:text-slate-100">
            {report?.networkBackend ?? '--'}
          </div>
        </div>
      </div>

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

      {/* Validation Checklist Card */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-2">
              <ShieldCheck className="w-4 h-4 text-sky-600 dark:text-sky-400" />
              <span>Validação das conexões Bridge e Macvlan</span>
            </h2>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              Executado automaticamente na instalação do pacote .deb e disponível sob demanda abaixo.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void handleValidate()}
              disabled={isValidating || isApplying}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-950 hover:bg-slate-50 dark:hover:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg transition-colors disabled:opacity-50 whitespace-nowrap"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isValidating ? 'animate-spin' : ''}`} />
              <span>{isValidating ? 'Validando...' : 'Validar agora'}</span>
            </button>

            {canConfigure && draft && (
              <button
                type="button"
                onClick={() => void handleApply()}
                disabled={isApplying || isSaving}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-lg transition-colors disabled:opacity-50 whitespace-nowrap"
              >
                <Play className="w-3.5 h-3.5" />
                <span>{isApplying ? 'Aplicando...' : 'Aplicar e validar'}</span>
              </button>
            )}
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
                  <span className="text-[10px] font-mono uppercase tracking-wider text-slate-500 dark:text-slate-400">
                    {chk.category}
                  </span>
                </div>
                <p className="mt-0.5 text-xs text-slate-600 dark:text-slate-300">{chk.detail}</p>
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
            <div className="text-[11px] font-semibold text-slate-700 dark:text-slate-300 mb-1.5">
              Últimas ações executadas pelo script ({report.mode})
            </div>
            <ul className="space-y-1 text-xs font-mono text-slate-600 dark:text-slate-400">
              {report.actions.map((act, idx) => (
                <li key={idx}>• {act}</li>
              ))}
            </ul>
          </div>
        )}
      </div>

      {/* Detected Host Interfaces Table */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-600 dark:text-slate-300">
            Interfaces detectadas no servidor ({interfaces.length})
          </h3>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-50 dark:bg-slate-950 text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800">
              <tr>
                <th className="px-4 py-2.5 font-medium">Interface</th>
                <th className="px-4 py-2.5 font-medium">Tipo</th>
                <th className="px-4 py-2.5 font-medium">Estado</th>
                <th className="px-4 py-2.5 font-medium">IPv4</th>
                <th className="px-4 py-2.5 font-medium">Portas / Vínculo</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {interfaces.map((iface) => (
                <tr key={iface.name} className="text-slate-700 dark:text-slate-200">
                  <td className="px-4 py-2.5 font-mono font-semibold">
                    {iface.name}
                    {iface.isDefaultRoute && (
                      <span className="ml-2 text-[10px] font-sans font-medium text-sky-700 dark:text-sky-400">
                        (rota padrão)
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-2.5 font-mono text-slate-500 dark:text-slate-400">
                    {iface.kind}
                  </td>
                  <td className="px-4 py-2.5 font-mono">
                    <span
                      className={
                        iface.state === 'UP'
                          ? 'text-emerald-700 dark:text-emerald-400 font-semibold'
                          : 'text-slate-500 dark:text-slate-400'
                      }
                    >
                      {iface.state}
                    </span>
                  </td>
                  <td className="px-4 py-2.5 font-mono">
                    {iface.ipv4.length > 0 ? iface.ipv4.join(', ') : '—'}
                  </td>
                  <td className="px-4 py-2.5 font-mono text-slate-500 dark:text-slate-400">
                    {iface.bridgePorts.length > 0
                      ? `portas: ${iface.bridgePorts.join(', ')}`
                      : iface.master
                        ? `master: ${iface.master}`
                        : iface.mac || '—'}
                  </td>
                </tr>
              ))}
              {interfaces.length === 0 && (
                <tr>
                  <td colSpan={5} className="px-4 py-4 text-center text-slate-500 dark:text-slate-400">
                    Nenhuma interface detectada.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Bridge & Macvlan Driver Configuration Form */}
      {draft && (
        <form onSubmit={(e) => void handleSave(e)} className="space-y-5">
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
            {/* Bridge Driver Card */}
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4">
              <div className="flex items-center justify-between gap-3 border-b border-slate-100 dark:border-slate-800 pb-3">
                <div className="flex items-center gap-2">
                  <Network className="w-4 h-4 text-sky-600 dark:text-sky-400" />
                  <div>
                    <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                      Bridge Network Driver
                    </h3>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400">
                      Linux Bridge (LXC veth) + rede Docker bridge
                    </p>
                  </div>
                </div>
                <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    disabled={!canConfigure}
                    checked={draft.bridge.enabled}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        bridge: { ...draft.bridge, enabled: e.target.checked },
                      })
                    }
                    className="w-4 h-4 rounded border-slate-300 dark:border-slate-700 text-sky-600 focus:ring-sky-600"
                  />
                  <span>Ativo</span>
                </label>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Nome da Bridge Linux
                  </label>
                  <input
                    type="text"
                    disabled={!canConfigure}
                    value={draft.bridge.name}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        bridge: { ...draft.bridge, name: e.target.value },
                      })
                    }
                    placeholder="br0"
                    className="w-full px-3 py-1.5 text-xs font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600 disabled:opacity-60"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Interface Uplink (porta)
                  </label>
                  <input
                    type="text"
                    list="host-ifaces-list"
                    disabled={!canConfigure}
                    value={draft.bridge.uplinkInterface}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        bridge: { ...draft.bridge, uplinkInterface: e.target.value },
                      })
                    }
                    placeholder="enp3s0f0"
                    className="w-full px-3 py-1.5 text-xs font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600 disabled:opacity-60"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    IPv4 / CIDR da Bridge (host)
                  </label>
                  <input
                    type="text"
                    disabled={!canConfigure}
                    value={draft.bridge.ipv4Cidr}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        bridge: { ...draft.bridge, ipv4Cidr: e.target.value },
                      })
                    }
                    placeholder="10.0.5.0/16"
                    className="w-full px-3 py-1.5 text-xs font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600 disabled:opacity-60"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Gateway padrão
                  </label>
                  <input
                    type="text"
                    disabled={!canConfigure}
                    value={draft.bridge.gateway}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        bridge: { ...draft.bridge, gateway: e.target.value },
                      })
                    }
                    placeholder="10.0.0.1"
                    className="w-full px-3 py-1.5 text-xs font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600 disabled:opacity-60"
                  />
                </div>
              </div>

              <div className="pt-2 border-t border-slate-100 dark:border-slate-800 space-y-2.5">
                <div className="text-[11px] font-semibold text-slate-600 dark:text-slate-400">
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
                        setDraft({
                          ...draft,
                          bridge: { ...draft.bridge, dockerBridgeName: e.target.value },
                        })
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
                        setDraft({
                          ...draft,
                          bridge: { ...draft.bridge, dockerBridgeSubnet: e.target.value },
                        })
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
                        setDraft({
                          ...draft,
                          bridge: { ...draft.bridge, dockerBridgeGateway: e.target.value },
                        })
                      }
                      className="w-full px-2.5 py-1.5 text-xs font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg"
                    />
                  </div>
                </div>
              </div>

              <div className="space-y-2 pt-1">
                <label className="flex items-start gap-2 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    disabled={!canConfigure}
                    checked={draft.bridge.persistConfig}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        bridge: { ...draft.bridge, persistConfig: e.target.checked },
                      })
                    }
                    className="mt-0.5 w-4 h-4 rounded border-slate-300 dark:border-slate-700 text-sky-600 focus:ring-sky-600"
                  />
                  <span>Persistir configuração da bridge entre reinicializações</span>
                </label>

                <label className="flex items-start gap-2 text-xs text-amber-800 dark:text-amber-300 cursor-pointer">
                  <input
                    type="checkbox"
                    disabled={!canConfigure}
                    checked={draft.bridge.migrateUplink}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        bridge: { ...draft.bridge, migrateUplink: e.target.checked },
                      })
                    }
                    className="mt-0.5 w-4 h-4 rounded border-slate-300 dark:border-slate-700 text-sky-600 focus:ring-sky-600"
                  />
                  <span>
                    Migrar IP do uplink físico ({draft.bridge.uplinkInterface}) para {draft.bridge.name} ao aplicar (com rollback automático se o gateway não responder)
                  </span>
                </label>
              </div>
            </div>

            {/* Macvlan Driver Card */}
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4">
              <div className="flex items-center justify-between gap-3 border-b border-slate-100 dark:border-slate-800 pb-3">
                <div className="flex items-center gap-2">
                  <Cable className="w-4 h-4 text-sky-600 dark:text-sky-400" />
                  <div>
                    <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                      Macvlan Network Driver
                    </h3>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400">
                      LXC macvlan + Docker driver macvlan (sem alterar o uplink)
                    </p>
                  </div>
                </div>
                <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    disabled={!canConfigure}
                    checked={draft.macvlan.enabled}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        macvlan: { ...draft.macvlan, enabled: e.target.checked },
                      })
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
                      setDraft({
                        ...draft,
                        macvlan: { ...draft.macvlan, parentInterface: e.target.value },
                      })
                    }
                    placeholder="enp3s0f0"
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
                      setDraft({
                        ...draft,
                        macvlan: {
                          ...draft.macvlan,
                          mode: e.target.value as MacvlanMode,
                        },
                      })
                    }
                    className="w-full px-3 py-1.5 text-xs font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600 disabled:opacity-60"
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
                      setDraft({
                        ...draft,
                        macvlan: { ...draft.macvlan, subnet: e.target.value },
                      })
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
                      setDraft({
                        ...draft,
                        macvlan: { ...draft.macvlan, gateway: e.target.value },
                      })
                    }
                    placeholder="10.0.0.1"
                    className="w-full px-3 py-1.5 text-xs font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg"
                  />
                </div>
              </div>

              <div className="pt-2 border-t border-slate-100 dark:border-slate-800 space-y-2.5">
                <label className="flex items-center gap-2 text-xs font-medium text-slate-700 dark:text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    disabled={!canConfigure}
                    checked={draft.macvlan.dockerMacvlanEnabled}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        macvlan: { ...draft.macvlan, dockerMacvlanEnabled: e.target.checked },
                      })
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
                        setDraft({
                          ...draft,
                          macvlan: { ...draft.macvlan, dockerMacvlanName: e.target.value },
                        })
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
                        setDraft({
                          ...draft,
                          macvlan: { ...draft.macvlan, ipRange: e.target.value },
                        })
                      }
                      placeholder="10.0.5.192/26"
                      className="w-full px-2.5 py-1.5 text-xs font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg disabled:opacity-50"
                    />
                  </div>
                </div>
              </div>

              <div className="pt-2 border-t border-slate-100 dark:border-slate-800 space-y-2.5">
                <label className="flex items-start gap-2 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    disabled={!canConfigure}
                    checked={draft.macvlan.hostShimEnabled}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        macvlan: { ...draft.macvlan, hostShimEnabled: e.target.checked },
                      })
                    }
                    className="mt-0.5 w-4 h-4 rounded border-slate-300 dark:border-slate-700 text-sky-600 focus:ring-sky-600"
                  />
                  <span>
                    Criar interface shim no host ({draft.macvlan.hostShimName}) para o servidor alcançar contêineres Macvlan diretamente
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
                          setDraft({
                            ...draft,
                            macvlan: { ...draft.macvlan, hostShimName: e.target.value },
                          })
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
                          setDraft({
                            ...draft,
                            macvlan: { ...draft.macvlan, hostShimIpCidr: e.target.value },
                          })
                        }
                        placeholder="10.0.5.250/32"
                        className="w-full px-2.5 py-1.5 text-xs font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg"
                      />
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>

          <datalist id="host-ifaces-list">
            {physicalAndBridgeIfaces.map((i) => (
              <option key={i.name} value={i.name}>
                {i.name} ({i.kind} · {i.state})
              </option>
            ))}
          </datalist>

          {/* Default LXC Driver + Installer CLI Card */}
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
            <div className="space-y-2">
              <div className="flex flex-wrap items-center gap-3">
                <label className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                  Driver padrão LXC:
                </label>
                <select
                  disabled={!canConfigure}
                  value={draft.defaultLxcDriver}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      defaultLxcDriver: e.target.value as DefaultLxcNetworkDriver,
                    })
                  }
                  className="px-3 py-1.5 text-xs font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg"
                >
                  <option value="bridge">Bridge (veth → {draft.bridge.name})</option>
                  <option value="macvlan">Macvlan (macvlan → {draft.macvlan.parentInterface})</option>
                </select>
              </div>
              <label className="flex items-center gap-2 text-xs text-slate-600 dark:text-slate-400 cursor-pointer">
                <input
                  type="checkbox"
                  disabled={!canConfigure}
                  checked={draft.updateLxcDefaultConf}
                  onChange={(e) =>
                    setDraft({ ...draft, updateLxcDefaultConf: e.target.checked })
                  }
                  className="w-4 h-4 rounded border-slate-300 dark:border-slate-700 text-sky-600 focus:ring-sky-600"
                />
                <span>Atualizar /etc/lxc/default.conf ao aplicar</span>
              </label>
            </div>

            {canConfigure && (
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <button
                  type="submit"
                  disabled={isSaving || isApplying}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-950 hover:bg-slate-50 dark:hover:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg transition-colors disabled:opacity-50"
                >
                  <Save className="w-3.5 h-3.5" />
                  <span>{isSaving ? 'Salvando...' : 'Salvar configuração'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleApply()}
                  disabled={isApplying || isSaving}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-lg transition-colors disabled:opacity-50"
                >
                  <Play className="w-3.5 h-3.5" />
                  <span>{isApplying ? 'Aplicando...' : 'Aplicar e validar agora'}</span>
                </button>
              </div>
            )}
          </div>
        </form>
      )}

      {/* Script CLI Reference */}
      <div className="bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl p-4 space-y-2.5">
        <div className="flex items-center gap-2 text-xs font-semibold text-slate-800 dark:text-slate-200">
          <Terminal className="w-3.5 h-3.5 text-sky-600 dark:text-sky-400" />
          <span>Script Python instalado com o pacote .deb (executado no postinst)</span>
        </div>
        <p className="text-xs text-slate-600 dark:text-slate-400">
          O script roda automaticamente durante a instalação do pacote para carregar módulos, validar as interfaces e preparar Bridge/Macvlan sem derrubar o acesso remoto. Você também pode executá-lo manualmente no terminal:
        </p>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
          {[
            { id: 'validate', label: 'Validar conexões', cmd: cliValidateCmd },
            { id: 'apply', label: 'Aplicar configuração', cmd: cliApplyCmd },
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
                className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 rounded shrink-0"
              >
                {copiedCmd === item.id ? (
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
  );
}
