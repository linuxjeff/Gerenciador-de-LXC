import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Network,
  Pencil,
  Plus,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { lxcClient } from '../services/lxcClient.ts';
import type {
  IpPoolOverviewResponse,
  IpPoolRangeStatus,
  NetworkDefaultsResponse,
} from '../types/lxc.ts';

interface IpPoolsPanelProps {
  canManage: boolean;
  networkDefaults: NetworkDefaultsResponse;
  refreshToken?: number;
  onPoolsChanged?: (overview: IpPoolOverviewResponse) => void;
}

const IPV4_REGEX =
  /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

function ipv4ToInt(ip: string): number {
  const parts = ip.split('.').map(Number);
  return (((parts[0] << 24) >>> 0) + ((parts[1] << 16) >>> 0) + ((parts[2] << 8) >>> 0) + parts[3]) >>> 0;
}

export function IpPoolsPanel({
  canManage,
  networkDefaults,
  refreshToken = 0,
  onPoolsChanged,
}: IpPoolsPanelProps) {
  const [overview, setOverview] = useState<IpPoolOverviewResponse | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [busyPoolId, setBusyPoolId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [expandedPoolId, setExpandedPoolId] = useState<string | null>(null);
  const [showGlobalUsed, setShowGlobalUsed] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [feedbackMessage, setFeedbackMessage] = useState<string | null>(null);

  // Form state
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [bridge, setBridge] = useState(networkDefaults.bridge || 'br0');
  const [startIp, setStartIp] = useState('');
  const [endIp, setEndIp] = useState('');
  const [cidrPrefix, setCidrPrefix] = useState('24');
  const [gateway, setGateway] = useState(networkDefaults.gateway || '');
  const [dns, setDns] = useState(networkDefaults.dns || '');
  const [reservedIpsText, setReservedIpsText] = useState('');
  const [enabled, setEnabled] = useState(true);

  const onPoolsChangedRef = useRef(onPoolsChanged);
  onPoolsChangedRef.current = onPoolsChanged;
  const hasLoadedRef = useRef(false);

  const loadPools = useCallback(async (silent = false) => {
    if (!silent) setIsLoading(true);
    setErrorMessage(null);
    try {
      const data = await lxcClient.getIpPools();
      setOverview(data);
      hasLoadedRef.current = true;
      onPoolsChangedRef.current?.(data);
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : 'Não foi possível carregar as faixas de IP.'
      );
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadPools(hasLoadedRef.current && refreshToken > 0);
  }, [loadPools, refreshToken]);

  const fillFromHostNetwork = () => {
    const [suggestedIp, prefixRaw] = (networkDefaults.suggestedIpCidr || '192.168.1.100/24').split('/');
    const octets = suggestedIp.split('.');
    const basePrefix = octets.length === 4 ? `${octets[0]}.${octets[1]}.${octets[2]}` : '192.168.1';
    const detectedBridge = networkDefaults.bridge || overview?.detectedBridges[0] || 'br0';

    setEditingId(null);
    setName(`Rede Principal (${detectedBridge})`);
    setBridge(detectedBridge);
    setStartIp(`${basePrefix}.100`);
    setEndIp(`${basePrefix}.200`);
    setCidrPrefix(prefixRaw || '24');
    setGateway(networkDefaults.gateway || `${basePrefix}.1`);
    setDns(networkDefaults.dns || networkDefaults.gateway || `${basePrefix}.1`);
    setReservedIpsText('');
    setEnabled(true);
    setErrorMessage(null);
  };

  const resetForm = () => {
    setEditingId(null);
    setName('');
    setBridge(networkDefaults.bridge || 'br0');
    setStartIp('');
    setEndIp('');
    setCidrPrefix((networkDefaults.suggestedIpCidr.split('/')[1] || '24').trim());
    setGateway(networkDefaults.gateway || '');
    setDns(networkDefaults.dns || networkDefaults.gateway || '');
    setReservedIpsText('');
    setEnabled(true);
  };

  const startEditing = (pool: IpPoolRangeStatus) => {
    setEditingId(pool.id);
    setName(pool.name);
    setBridge(pool.bridge);
    setStartIp(pool.startIp);
    setEndIp(pool.endIp);
    setCidrPrefix(String(pool.cidrPrefix));
    setGateway(pool.gateway);
    setDns(pool.dns);
    setReservedIpsText(pool.reservedIps.join(', '));
    setEnabled(pool.enabled);
    setErrorMessage(null);
    setFeedbackMessage(null);
  };

  const rangePreview = useMemo(() => {
    const s = startIp.trim();
    const e = endIp.trim();
    if (!IPV4_REGEX.test(s) || !IPV4_REGEX.test(e)) return null;
    const sInt = ipv4ToInt(s);
    const eInt = ipv4ToInt(e);
    if (eInt < sInt) {
      return { valid: false, message: 'O IP final precisa ser maior ou igual ao IP inicial.' };
    }
    const count = eInt - sInt + 1;
    if (count > 4096) {
      return { valid: false, message: `Faixa muito grande (${count} IPs). Máximo permitido: 4096 IPs.` };
    }
    return { valid: true, message: `${count} endereços IPv4 na faixa (${s} até ${e}).` };
  }, [startIp, endIp]);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setIsSaving(true);
    setErrorMessage(null);
    setFeedbackMessage(null);
    try {
      const reservedIps = reservedIpsText
        .split(/[\s,;]+/)
        .map((item) => item.trim())
        .filter(Boolean);

      const payload = {
        name: name.trim(),
        bridge: bridge.trim(),
        startIp: startIp.trim(),
        endIp: endIp.trim(),
        cidrPrefix: Number(cidrPrefix),
        gateway: gateway.trim(),
        dns: dns.trim() || gateway.trim(),
        reservedIps,
        enabled,
      };

      const res = editingId
        ? await lxcClient.updateIpPool(editingId, payload)
        : await lxcClient.createIpPool(payload);

      setOverview(res.overview);
      onPoolsChangedRef.current?.(res.overview);
      setFeedbackMessage(
        editingId
          ? `Faixa "${res.pool.name}" atualizada com sucesso.`
          : `Faixa "${res.pool.name}" cadastrada com sucesso.`
      );
      resetForm();
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : 'Erro ao salvar faixa de IP.'
      );
    } finally {
      setIsSaving(false);
    }
  };

  const handleToggleEnabled = async (pool: IpPoolRangeStatus) => {
    setBusyPoolId(pool.id);
    setErrorMessage(null);
    setFeedbackMessage(null);
    try {
      const res = await lxcClient.updateIpPool(pool.id, {
        name: pool.name,
        bridge: pool.bridge,
        startIp: pool.startIp,
        endIp: pool.endIp,
        cidrPrefix: pool.cidrPrefix,
        gateway: pool.gateway,
        dns: pool.dns,
        reservedIps: pool.reservedIps,
        enabled: !pool.enabled,
      });
      setOverview(res.overview);
      onPoolsChangedRef.current?.(res.overview);
      setFeedbackMessage(
        `Faixa "${pool.name}" ${!pool.enabled ? 'ativada' : 'desativada'}.`
      );
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : 'Erro ao alterar estado da faixa.');
    } finally {
      setBusyPoolId(null);
    }
  };

  const handleDelete = async (pool: IpPoolRangeStatus) => {
    setBusyPoolId(pool.id);
    setErrorMessage(null);
    setFeedbackMessage(null);
    try {
      const res = await lxcClient.deleteIpPool(pool.id);
      setOverview(res.overview);
      onPoolsChangedRef.current?.(res.overview);
      setConfirmDeleteId(null);
      if (editingId === pool.id) resetForm();
      setFeedbackMessage(`Faixa "${pool.name}" removida.`);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : 'Erro ao remover faixa de IP.');
    } finally {
      setBusyPoolId(null);
    }
  };

  const pools = overview?.pools ?? [];
  const enabledCount = pools.filter((p) => p.enabled).length;

  return (
    <div className="space-y-5">
      {/* Compact stats strip */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl px-4 py-3">
          <div className="text-xs text-slate-500 dark:text-slate-400">Faixas cadastradas</div>
          <div className="mt-1 font-mono tabular-nums text-lg font-bold text-slate-900 dark:text-slate-100">
            {pools.length}{' '}
            <span className="text-xs font-normal text-emerald-700 dark:text-emerald-400">
              ({enabledCount} ativas)
            </span>
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl px-4 py-3">
          <div className="text-xs text-slate-500 dark:text-slate-400">IPs disponíveis</div>
          <div className="mt-1 font-mono tabular-nums text-lg font-bold text-emerald-700 dark:text-emerald-400">
            {overview?.totalAvailableIps ?? 0}
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl px-4 py-3">
          <div className="text-xs text-slate-500 dark:text-slate-400">IPs em uso nas faixas</div>
          <div className="mt-1 font-mono tabular-nums text-lg font-bold text-slate-900 dark:text-slate-100">
            {overview?.totalUsedIps ?? 0}
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl px-4 py-3">
          <div className="text-xs text-slate-500 dark:text-slate-400">Total utilizável</div>
          <div className="mt-1 font-mono tabular-nums text-lg font-bold text-slate-900 dark:text-slate-100">
            {overview?.totalConfiguredIps ?? 0}
          </div>
        </div>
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

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Form card */}
        <form
          onSubmit={(e) => void handleSubmit(e)}
          className="lg:col-span-5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4"
        >
          <div className="flex items-start justify-between gap-3">
            <div>
              <h2 className="font-display text-base font-semibold text-slate-900 dark:text-slate-100">
                {editingId ? 'Editar faixa de IP' : 'Cadastrar faixa de IP utilizável'}
              </h2>
              <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                Apenas endereços livres dentro das faixas ativas poderão ser escolhidos ao criar novos contêineres.
              </p>
            </div>
            {canManage && !editingId && (
              <button
                type="button"
                onClick={fillFromHostNetwork}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-sky-700 dark:text-sky-300 bg-sky-50 dark:bg-sky-950/60 hover:bg-sky-100 dark:hover:bg-sky-950 border border-sky-200 dark:border-sky-800 rounded-lg whitespace-nowrap shrink-0"
              >
                <Sparkles className="w-3.5 h-3.5" />
                <span>Usar rede do host</span>
              </button>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label
                htmlFor="ip-pool-name"
                className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1"
              >
                Nome da faixa
              </label>
              <input
                id="ip-pool-name"
                type="text"
                required
                disabled={!canManage}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Rede Principal (br0)"
                className="w-full px-3 py-2 text-sm bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600 disabled:opacity-60"
              />
            </div>

            <div>
              <label
                htmlFor="ip-pool-bridge"
                className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1"
              >
                Bridge associada
              </label>
              <input
                id="ip-pool-bridge"
                type="text"
                required
                disabled={!canManage}
                value={bridge}
                onChange={(e) => setBridge(e.target.value)}
                placeholder="br0"
                className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600 disabled:opacity-60"
              />
              {overview && overview.detectedBridges.length > 0 && (
                <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                  Detectadas: <span className="font-mono">{overview.detectedBridges.join(', ')}</span>
                </p>
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-12 gap-3">
            <div className="sm:col-span-5">
              <label
                htmlFor="ip-pool-start"
                className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1"
              >
                IP inicial
              </label>
              <input
                id="ip-pool-start"
                type="text"
                required
                disabled={!canManage}
                value={startIp}
                onChange={(e) => setStartIp(e.target.value)}
                placeholder="10.0.5.100"
                className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600 disabled:opacity-60"
              />
            </div>

            <div className="sm:col-span-5">
              <label
                htmlFor="ip-pool-end"
                className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1"
              >
                IP final
              </label>
              <input
                id="ip-pool-end"
                type="text"
                required
                disabled={!canManage}
                value={endIp}
                onChange={(e) => setEndIp(e.target.value)}
                placeholder="10.0.5.200"
                className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600 disabled:opacity-60"
              />
            </div>

            <div className="sm:col-span-2">
              <label
                htmlFor="ip-pool-cidr"
                className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1"
              >
                CIDR (/)
              </label>
              <input
                id="ip-pool-cidr"
                type="number"
                min={8}
                max={30}
                required
                disabled={!canManage}
                value={cidrPrefix}
                onChange={(e) => setCidrPrefix(e.target.value)}
                className="w-full px-2.5 py-2 text-sm font-mono tabular-nums bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600 disabled:opacity-60"
              />
            </div>
          </div>

          {rangePreview && (
            <p
              className={`text-xs ${
                rangePreview.valid
                  ? 'text-emerald-700 dark:text-emerald-400'
                  : 'text-rose-700 dark:text-rose-400'
              }`}
            >
              {rangePreview.message}
            </p>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label
                htmlFor="ip-pool-gw"
                className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1"
              >
                Gateway
              </label>
              <input
                id="ip-pool-gw"
                type="text"
                required
                disabled={!canManage}
                value={gateway}
                onChange={(e) => setGateway(e.target.value)}
                placeholder="10.0.0.1"
                className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600 disabled:opacity-60"
              />
            </div>

            <div>
              <label
                htmlFor="ip-pool-dns"
                className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1"
              >
                Servidor DNS
              </label>
              <input
                id="ip-pool-dns"
                type="text"
                disabled={!canManage}
                value={dns}
                onChange={(e) => setDns(e.target.value)}
                placeholder="10.0.0.1"
                className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600 disabled:opacity-60"
              />
            </div>
          </div>

          <div>
            <label
              htmlFor="ip-pool-reserved"
              className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1"
            >
              IPs reservados / excluídos (opcional)
            </label>
            <input
              id="ip-pool-reserved"
              type="text"
              disabled={!canManage}
              value={reservedIpsText}
              onChange={(e) => setReservedIpsText(e.target.value)}
              placeholder="10.0.5.105, 10.0.5.110"
              className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600 disabled:opacity-60"
            />
            <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
              Separe por vírgula IPs já ocupados na rede externa (ex.: impressoras, NAS, câmeras) que não devem ser oferecidos.
            </p>
          </div>

          <label className="inline-flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300 cursor-pointer select-none">
            <input
              type="checkbox"
              disabled={!canManage}
              checked={enabled}
              onChange={(e) => setEnabled(e.target.checked)}
              className="w-4 h-4 rounded border-slate-300 text-sky-600"
            />
            <span>Manter faixa ativa para criação de novos contêineres</span>
          </label>

          {canManage ? (
            <div className="pt-2 flex items-center justify-end gap-2">
              {editingId && (
                <button
                  type="button"
                  onClick={resetForm}
                  className="px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg"
                >
                  Cancelar edição
                </button>
              )}
              <button
                type="submit"
                disabled={isSaving || (rangePreview !== null && !rangePreview.valid)}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-lg disabled:opacity-50"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>
                  {isSaving
                    ? 'Salvando...'
                    : editingId
                      ? 'Salvar alterações'
                      : 'Cadastrar faixa de IP'}
                </span>
              </button>
            </div>
          ) : (
            <p className="text-xs text-amber-700 dark:text-amber-400">
              Sua conta possui permissão somente leitura para as faixas de IP do servidor.
            </p>
          )}
        </form>

        {/* Registered pools list */}
        <div className="lg:col-span-7 space-y-4">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <Network className="w-4 h-4 text-sky-600 dark:text-sky-400" />
                <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Faixas de IP cadastradas para este servidor
                </h3>
              </div>
              <button
                type="button"
                onClick={() => void loadPools(false)}
                disabled={isLoading}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-md"
              >
                <RefreshCw className={`w-3 h-3 ${isLoading ? 'animate-spin' : ''}`} />
                <span>Recarregar</span>
              </button>
            </div>

            {isLoading && !overview ? (
              <div className="p-6 text-xs text-slate-500 dark:text-slate-400">
                Consultando faixas de IP e endereços ocupados...
              </div>
            ) : pools.length === 0 ? (
              <div className="p-8 text-center space-y-2">
                <p className="text-sm font-medium text-slate-800 dark:text-slate-200">
                  Nenhuma faixa de IP cadastrada ainda
                </p>
                <p className="text-xs text-slate-500 dark:text-slate-400 max-w-md mx-auto">
                  Cadastre ao lado o intervalo de IPs utilizáveis (ex.: <span className="font-mono">10.0.5.100</span> até <span className="font-mono">10.0.5.200 /16</span>) para que o formulário de criação de contêineres ofereça apenas endereços livres.
                </p>
              </div>
            ) : (
              <div className="divide-y divide-slate-200 dark:divide-slate-800">
                {pools.map((pool) => {
                  const usedPct =
                    pool.totalIps > 0
                      ? Math.min(100, Math.round((pool.usedCount / pool.totalIps) * 100))
                      : 0;
                  const isExpanded = expandedPoolId === pool.id;
                  const isBusy = busyPoolId === pool.id;

                  return (
                    <div key={pool.id} className="p-4 space-y-3">
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="space-y-1 min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="font-medium text-sm text-slate-900 dark:text-slate-100">
                              {pool.name}
                            </span>
                            {pool.enabled ? (
                              <span className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
                                <CheckCircle2 className="w-3 h-3" />
                                <span>Ativa</span>
                              </span>
                            ) : (
                              <span className="text-[11px] font-medium text-slate-400">
                                Inativa
                              </span>
                            )}
                          </div>
                          <div className="text-xs font-mono tabular-nums text-slate-700 dark:text-slate-300">
                            {pool.startIp} — {pool.endIp}{' '}
                            <span className="text-slate-400">/{pool.cidrPrefix}</span>
                          </div>
                          <div className="text-[11px] font-mono text-slate-500 dark:text-slate-400">
                            Bridge {pool.bridge} · GW {pool.gateway} · DNS {pool.dns}
                          </div>
                        </div>

                        <div className="flex items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            onClick={() => setExpandedPoolId(isExpanded ? null : pool.id)}
                            className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-md"
                          >
                            {isExpanded ? (
                              <ChevronUp className="w-3.5 h-3.5" />
                            ) : (
                              <ChevronDown className="w-3.5 h-3.5" />
                            )}
                            <span>IPs</span>
                          </button>

                          {canManage && (
                            <>
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => void handleToggleEnabled(pool)}
                                className="px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-md disabled:opacity-40"
                              >
                                {pool.enabled ? 'Desativar' : 'Ativar'}
                              </button>
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => startEditing(pool)}
                                title="Editar faixa"
                                aria-label={`Editar faixa ${pool.name}`}
                                className="p-1.5 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-md disabled:opacity-40"
                              >
                                <Pencil className="w-3.5 h-3.5" />
                              </button>
                              {confirmDeleteId === pool.id ? (
                                <div className="inline-flex items-center gap-1">
                                  <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() => void handleDelete(pool)}
                                    className="px-2 py-1 text-xs font-medium text-white bg-rose-600 hover:bg-rose-500 rounded-md"
                                  >
                                    Confirmar
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setConfirmDeleteId(null)}
                                    className="px-2 py-1 text-xs text-slate-600 dark:text-slate-300 bg-slate-100 dark:bg-slate-800 rounded-md"
                                  >
                                    Cancelar
                                  </button>
                                </div>
                              ) : (
                                <button
                                  type="button"
                                  disabled={isBusy}
                                  onClick={() => setConfirmDeleteId(pool.id)}
                                  title="Remover faixa"
                                  aria-label={`Remover faixa ${pool.name}`}
                                  className="p-1.5 text-slate-500 dark:text-slate-400 hover:text-rose-700 dark:hover:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 border border-slate-200 dark:border-slate-700 rounded-md disabled:opacity-40"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              )}
                            </>
                          )}
                        </div>
                      </div>

                      {/* Capacity bar */}
                      <div className="space-y-1">
                        <div className="flex items-center justify-between text-xs font-mono tabular-nums">
                          <span className="text-emerald-700 dark:text-emerald-400 font-medium">
                            {pool.availableCount} livres
                          </span>
                          <span className="text-slate-500 dark:text-slate-400">
                            {pool.usedCount} ocupados · {pool.totalIps} total ({usedPct}%)
                          </span>
                        </div>
                        <div className="h-1.5 w-full bg-slate-100 dark:bg-slate-800 rounded-full overflow-hidden">
                          <div
                            className={`h-full rounded-full ${
                              usedPct >= 90
                                ? 'bg-rose-500'
                                : usedPct >= 70
                                  ? 'bg-amber-500'
                                  : 'bg-sky-500'
                            }`}
                            style={{ width: `${usedPct}%` }}
                          />
                        </div>
                      </div>

                      {isExpanded && (
                        <div className="pt-2 border-t border-slate-100 dark:border-slate-800 grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
                          <div>
                            <div className="font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                              IPs ocupados ou reservados ({pool.allocations.length})
                            </div>
                            {pool.allocations.length === 0 ? (
                              <p className="text-slate-400">Nenhum IP ocupado nesta faixa.</p>
                            ) : (
                              <div className="max-h-40 overflow-y-auto space-y-1 pr-1">
                                {pool.allocations.map((alloc) => (
                                  <div
                                    key={`${alloc.ip}-${alloc.source}`}
                                    className="flex items-center justify-between gap-2 px-2 py-1 rounded bg-slate-50 dark:bg-slate-950 border border-slate-200/70 dark:border-slate-800"
                                  >
                                    <span className="font-mono text-slate-900 dark:text-slate-100">
                                      {alloc.ip}
                                    </span>
                                    <span className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                                      {alloc.owner}
                                    </span>
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>

                          <div>
                            <div className="font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                              Próximos IPs livres ({pool.availableCount})
                            </div>
                            {pool.availableIps.length === 0 ? (
                              <p className="text-rose-600 dark:text-rose-400">
                                Sem IPs livres nesta faixa.
                              </p>
                            ) : (
                              <div className="flex flex-wrap gap-1.5">
                                {pool.availableIps.slice(0, 14).map((ip) => (
                                  <span
                                    key={ip}
                                    className="px-2 py-0.5 font-mono text-[11px] text-emerald-800 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-900 rounded"
                                  >
                                    {ip}/{pool.cidrPrefix}
                                  </span>
                                ))}
                                {pool.availableCount > 14 && (
                                  <span className="px-2 py-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                                    +{pool.availableCount - 14} livres
                                  </span>
                                )}
                              </div>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Global currently used IPs detected on server */}
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
            <button
              type="button"
              onClick={() => setShowGlobalUsed((prev) => !prev)}
              className="w-full px-5 py-3 flex items-center justify-between gap-3 text-left hover:bg-slate-50 dark:hover:bg-slate-800/40"
            >
              <div className="flex items-center gap-2">
                <ShieldAlert className="w-4 h-4 text-slate-500 dark:text-slate-400" />
                <span className="text-xs font-medium text-slate-800 dark:text-slate-200">
                  IPs já ocupados detectados no servidor e contêineres ({overview?.usedIps.length ?? 0})
                </span>
              </div>
              {showGlobalUsed ? (
                <ChevronUp className="w-4 h-4 text-slate-400" />
              ) : (
                <ChevronDown className="w-4 h-4 text-slate-400" />
              )}
            </button>

            {showGlobalUsed && (
              <div className="px-5 pb-4 pt-1 border-t border-slate-100 dark:border-slate-800">
                {!overview || overview.usedIps.length === 0 ? (
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Nenhum IP ocupado detectado.
                  </p>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 mt-2">
                    {overview.usedIps.map((item) => (
                      <div
                        key={`${item.ip}-${item.source}`}
                        className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-md bg-slate-50 dark:bg-slate-950 border border-slate-200/70 dark:border-slate-800 text-xs"
                      >
                        <span className="font-mono font-medium text-slate-900 dark:text-slate-100">
                          {item.ip}
                        </span>
                        <span className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                          {item.owner}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
