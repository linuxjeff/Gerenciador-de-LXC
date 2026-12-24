import {
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  Copy,
  Download,
  FileKey2,
  Info,
  Lock,
  LockOpen,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload,
} from 'lucide-react';
import { useCallback, useEffect, useState, type ChangeEvent, type FormEvent } from 'react';
import { lxcClient } from '../services/lxcClient.ts';
import type { TlsKeyAlgorithm, TlsStatusResponse } from '../types/lxc.ts';
import { copyToClipboard } from '../utils/clipboard.ts';

type SetupTab = 'custom' | 'self-signed';

function formatDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString('pt-BR', {
    dateStyle: 'short',
    timeStyle: 'short',
  });
}

function readFileAsText(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.onerror = () => reject(new Error('Não foi possível ler o arquivo selecionado.'));
    reader.readAsText(file);
  });
}

export function HttpsSecurityView() {
  const [status, setStatus] = useState<TlsStatusResponse | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [activeTab, setActiveTab] = useState<SetupTab>('custom');

  // Custom PEM form state
  const [certPem, setCertPem] = useState('');
  const [keyPem, setKeyPem] = useState('');
  const [caPem, setCaPem] = useState('');
  const [customHttpsPort, setCustomHttpsPort] = useState('443');

  // Self-signed form state
  const [commonName, setCommonName] = useState('gerenciador-lxc.local');
  const [organization, setOrganization] = useState('Gerenciador de LXC');
  const [validityDays, setValidityDays] = useState('825');
  const [keyAlgorithm, setKeyAlgorithm] = useState<TlsKeyAlgorithm>('ecdsa-p256');
  const [sansText, setSansText] = useState('gerenciador-lxc.local\nlocalhost\n127.0.0.1');
  const [selfSignedHttpsPort, setSelfSignedHttpsPort] = useState('443');

  // Action states
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isDownloadingCert, setIsDownloadingCert] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [copiedFingerprint, setCopiedFingerprint] = useState(false);

  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [redirectUrl, setRedirectUrl] = useState<string | null>(null);

  const syncFormDefaultsFromStatus = useCallback((next: TlsStatusResponse) => {
    setCustomHttpsPort(String(next.httpsPort));
    setSelfSignedHttpsPort(String(next.httpsPort));
    setCommonName((prev) => (prev === 'gerenciador-lxc.local' ? next.suggestedCommonName : prev));
    setSansText((prev) => {
      if (prev === 'gerenciador-lxc.local\nlocalhost\n127.0.0.1' && next.suggestedSans.length > 0) {
        return next.suggestedSans.join('\n');
      }
      return prev;
    });
  }, []);

  const loadStatus = useCallback(async () => {
    setIsLoading(true);
    setErrorMessage(null);
    try {
      const data = await lxcClient.getTlsStatus();
      setStatus(data);
      syncFormDefaultsFromStatus(data);
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : 'Não foi possível carregar o status HTTPS/TLS.'
      );
    } finally {
      setIsLoading(false);
    }
  }, [syncFormDefaultsFromStatus]);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  const handleFileUpload =
    (setter: (content: string) => void) => async (event: ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0];
      event.target.value = '';
      if (!file) return;
      if (file.size > 128 * 1024) {
        setErrorMessage('O arquivo selecionado excede o limite de 128 KB.');
        return;
      }
      try {
        const text = await readFileAsText(file);
        setter(text.trim());
        setErrorMessage(null);
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : 'Erro ao ler o arquivo.');
      }
    };

  const handleInstallCustom = async (event: FormEvent) => {
    event.preventDefault();
    setErrorMessage(null);
    setSuccessMessage(null);
    setRedirectUrl(null);
    setIsSubmitting(true);
    try {
      const result = await lxcClient.installCustomTls({
        certPem,
        keyPem,
        caPem: caPem.trim() || undefined,
        httpsPort: Number(customHttpsPort) || undefined,
      });
      setStatus(result.status);
      setSuccessMessage(result.message);
      setRedirectUrl(result.redirectUrl);
      // Clear private key from browser memory immediately after successful installation
      setKeyPem('');
      setCertPem('');
      setCaPem('');
      setConfirmRemove(false);
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : 'Falha ao instalar o certificado personalizado.'
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleGenerateSelfSigned = async (event: FormEvent) => {
    event.preventDefault();
    setErrorMessage(null);
    setSuccessMessage(null);
    setRedirectUrl(null);
    setIsSubmitting(true);
    try {
      const sans = sansText
        .split(/[\n,;]+/)
        .map((item) => item.trim())
        .filter(Boolean);
      const result = await lxcClient.generateSelfSignedTls({
        commonName: commonName.trim(),
        organization: organization.trim(),
        validityDays: Number(validityDays) || 825,
        keyAlgorithm,
        sans,
        httpsPort: Number(selfSignedHttpsPort) || undefined,
      });
      setStatus(result.status);
      setSuccessMessage(result.message);
      setRedirectUrl(result.redirectUrl);
      setConfirmRemove(false);
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : 'Falha ao gerar o certificado autoassinado.'
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleDisableTls = async () => {
    setErrorMessage(null);
    setSuccessMessage(null);
    setRedirectUrl(null);
    setIsSubmitting(true);
    try {
      const result = await lxcClient.disableTls();
      setStatus(result.status);
      setSuccessMessage(result.message);
      setRedirectUrl(result.redirectUrl);
      setConfirmRemove(false);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Falha ao remover o certificado.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleDownloadCert = async () => {
    if (isDownloadingCert) return;
    setIsDownloadingCert(true);
    setErrorMessage(null);
    try {
      const blob = await lxcClient.downloadTlsCertificateBlob();
      const blobUrl = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = blobUrl;
      anchor.download = 'gerenciador-lxc-tls.crt';
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(blobUrl);
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : 'Não foi possível baixar o certificado público.'
      );
    } finally {
      setIsDownloadingCert(false);
    }
  };

  const handleCopyFingerprint = async (fp: string) => {
    const ok = await copyToClipboard(fp);
    if (ok) {
      setCopiedFingerprint(true);
      setTimeout(() => setCopiedFingerprint(false), 2000);
    }
  };

  const cert = status?.certificate ?? null;

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h1 className="font-display text-xl font-bold tracking-tight text-slate-900 dark:text-slate-100">
            Segurança HTTPS / TLS
          </h1>
          <p className="text-sm text-slate-500 dark:text-slate-400 mt-0.5">
            Instale seu certificado PEM ou gere um certificado autoassinado. Ao ativar um
            certificado, o acesso HTTP comum é desativado automaticamente.
          </p>
        </div>

        <button
          type="button"
          onClick={() => void loadStatus()}
          disabled={isLoading || isSubmitting}
          className="inline-flex items-center gap-2 self-start sm:self-auto px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg transition-colors disabled:opacity-50 whitespace-nowrap"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
          <span>Atualizar status</span>
        </button>
      </div>

      {errorMessage && (
        <div
          role="alert"
          className="flex items-start gap-3 p-4 rounded-xl border border-rose-200 dark:border-rose-900/70 bg-rose-50 dark:bg-rose-950/30 text-sm text-rose-800 dark:text-rose-200"
        >
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-rose-600 dark:text-rose-400" />
          <span>{errorMessage}</span>
        </div>
      )}

      {successMessage && (
        <div
          role="status"
          className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 p-4 rounded-xl border border-emerald-200 dark:border-emerald-900/70 bg-emerald-50 dark:bg-emerald-950/30 text-sm text-emerald-900 dark:text-emerald-200"
        >
          <div className="flex items-start gap-3">
            <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5 text-emerald-600 dark:text-emerald-400" />
            <span>{successMessage}</span>
          </div>
          {redirectUrl && (
            <a
              href={redirectUrl}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-700 rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              <span>Abrir {redirectUrl}</span>
              <ArrowRight className="w-3.5 h-3.5" />
            </a>
          )}
        </div>
      )}

      {status?.previewNotice && (
        <div className="flex items-start gap-3 p-4 rounded-xl border border-sky-200 dark:border-sky-900/70 bg-sky-50 dark:bg-sky-950/30 text-sm text-sky-900 dark:text-sky-200">
          <Info className="w-4 h-4 shrink-0 mt-0.5 text-sky-600 dark:text-sky-400" />
          <span>{status.previewNotice}</span>
        </div>
      )}

      {/* Status Overview */}
      <section className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div className="p-4 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Protocolo do Painel
            </span>
            {status?.httpsEnabled ? (
              <Lock className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
            ) : (
              <LockOpen className="w-4 h-4 text-amber-600 dark:text-amber-400" />
            )}
          </div>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="text-lg font-semibold text-slate-900 dark:text-slate-100">
              {status?.httpsEnabled ? 'Somente HTTPS' : 'HTTP Comum'}
            </span>
          </div>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            {status?.httpsEnabled
              ? 'Tráfego criptografado via TLS 1.2+.'
              : 'Nenhum certificado ativo no momento.'}
          </p>
        </div>

        <div className="p-4 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
          <span className="text-xs font-medium uppercase tracking-wider text-slate-500 dark:text-slate-400">
            HTTP Comum (Porta {status?.httpPort ?? 80})
          </span>
          <div className="mt-2">
            <span
              className={`text-lg font-semibold ${
                status?.httpDisabled
                  ? 'text-emerald-700 dark:text-emerald-400'
                  : 'text-amber-700 dark:text-amber-400'
              }`}
            >
              {status?.httpDisabled ? 'Desativado' : 'Ativo'}
            </span>
          </div>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            {status?.httpDisabled
              ? 'Porta HTTP encerrada enquanto houver certificado ativo.'
              : 'Será desativado assim que um certificado for instalado.'}
          </p>
        </div>

        <div className="p-4 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
          <span className="text-xs font-medium uppercase tracking-wider text-slate-500 dark:text-slate-400">
            Porta HTTPS & Armazenamento
          </span>
          <div className="mt-2 font-mono text-lg font-semibold text-slate-900 dark:text-slate-100">
            :{status?.httpsPort ?? 443}
          </div>
          <p
            className="mt-1 text-xs font-mono text-slate-500 dark:text-slate-400 truncate"
            title={status?.tlsDir}
          >
            {status?.tlsDir ?? '/etc/gerenciador-lxc/tls'}
          </p>
        </div>
      </section>

      {/* Active Certificate Summary */}
      {cert && (
        <section className="rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <ShieldCheck className="w-5 h-5 text-emerald-600 dark:text-emerald-400 shrink-0" />
              <div>
                <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Certificado Ativo · {cert.commonName}
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Origem: {cert.source === 'self-signed' ? 'Autoassinado pelo sistema' : 'Certificado personalizado (PEM)'} · Instalado por{' '}
                  <span className="font-mono">{cert.installedBy}</span> em{' '}
                  {formatDateTime(cert.installedAt)}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void handleDownloadCert()}
                disabled={isDownloadingCert}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 rounded-lg transition-colors whitespace-nowrap"
              >
                <Download className="w-3.5 h-3.5" />
                <span>{isDownloadingCert ? 'Baixando...' : 'Baixar .crt'}</span>
              </button>

              {!confirmRemove ? (
                <button
                  type="button"
                  onClick={() => setConfirmRemove(true)}
                  disabled={isSubmitting}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-rose-700 dark:text-rose-300 bg-rose-50 dark:bg-rose-950/40 hover:bg-rose-100 dark:hover:bg-rose-900/50 border border-rose-200 dark:border-rose-800 rounded-lg transition-colors whitespace-nowrap"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>Remover e reativar HTTP</span>
                </button>
              ) : (
                <div className="inline-flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => void handleDisableTls()}
                    disabled={isSubmitting}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-rose-600 hover:bg-rose-700 rounded-lg transition-colors whitespace-nowrap disabled:opacity-50"
                  >
                    Confirmar remoção
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmRemove(false)}
                    disabled={isSubmitting}
                    className="px-2.5 py-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg transition-colors"
                  >
                    Cancelar
                  </button>
                </div>
              )}
            </div>
          </div>

          <div className="p-5 grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4 text-xs">
            <div>
              <span className="text-slate-500 dark:text-slate-400 block">Emissor (Issuer)</span>
              <span className="font-mono text-slate-900 dark:text-slate-100 break-all mt-0.5 block">
                {cert.issuer}
              </span>
            </div>

            <div>
              <span className="text-slate-500 dark:text-slate-400 block">Validade</span>
              <span className="text-slate-900 dark:text-slate-100 mt-0.5 block">
                {formatDateTime(cert.validFrom)} até {formatDateTime(cert.validTo)}
              </span>
              <span
                className={`mt-0.5 inline-block font-medium ${
                  cert.isExpired || cert.daysRemaining < 15
                    ? 'text-rose-600 dark:text-rose-400'
                    : cert.daysRemaining < 45
                      ? 'text-amber-600 dark:text-amber-400'
                      : 'text-emerald-600 dark:text-emerald-400'
                }`}
              >
                {cert.isExpired
                  ? 'Expirado'
                  : `${cert.daysRemaining} dias restantes`}
              </span>
            </div>

            <div>
              <span className="text-slate-500 dark:text-slate-400 block">Chave & Cadeia</span>
              <span className="font-mono text-slate-900 dark:text-slate-100 mt-0.5 block">
                {cert.keyType} · {cert.hasCaChain ? 'Com cadeia CA' : 'Certificado folha'}
              </span>
              <span className="text-slate-500 dark:text-slate-400 mt-0.5 block">
                Chave privada protegida em disco (permissão 0600, nunca exposta na interface)
              </span>
            </div>

            <div className="md:col-span-2 lg:col-span-3">
              <span className="text-slate-500 dark:text-slate-400 block">
                Nomes Alternativos (SAN)
              </span>
              <div className="mt-1 flex flex-wrap gap-1.5">
                {cert.sans.length > 0 ? (
                  cert.sans.map((san) => (
                    <span
                      key={san}
                      className="px-2 py-0.5 font-mono text-[11px] bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 rounded border border-slate-200 dark:border-slate-700"
                    >
                      {san}
                    </span>
                  ))
                ) : (
                  <span className="text-slate-500 dark:text-slate-400">
                    Apenas CN ({cert.commonName})
                  </span>
                )}
              </div>
              {status?.suggestedCommonName &&
                cert.commonName.toLowerCase() !== status.suggestedCommonName.toLowerCase() &&
                !cert.sans.some(
                  (san) => san.toLowerCase() === status.suggestedCommonName.toLowerCase()
                ) && (
                  <p className="mt-2 flex items-start gap-1.5 text-[11px] text-amber-700 dark:text-amber-300">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                    <span>
                      O endereço mDNS <code className="font-mono">{status.suggestedCommonName}</code> não consta nos SANs deste certificado. Regenere ou inclua-o para evitar erro de nome ao acessar via <code className="font-mono">https://{status.suggestedCommonName}</code>.
                    </span>
                  </p>
                )}
            </div>

            <div className="md:col-span-2 lg:col-span-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-slate-500 dark:text-slate-400">
                  Impressão Digital (SHA-256)
                </span>
                <button
                  type="button"
                  onClick={() => void handleCopyFingerprint(cert.fingerprint256)}
                  className="inline-flex items-center gap-1 text-[11px] font-medium text-sky-600 dark:text-sky-400 hover:underline"
                >
                  {copiedFingerprint ? (
                    <>
                      <Check className="w-3 h-3" />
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
              <code className="mt-1 block font-mono text-[11px] text-slate-700 dark:text-slate-300 bg-slate-50 dark:bg-slate-950/60 border border-slate-200 dark:border-slate-800 rounded-lg px-3 py-2 break-all">
                {cert.fingerprint256}
              </code>
            </div>
          </div>
        </section>
      )}

      {/* Install / Generate Certificate Forms */}
      <section className="rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 overflow-hidden">
        <div className="flex border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/50">
          <button
            type="button"
            onClick={() => {
              setActiveTab('custom');
              setErrorMessage(null);
            }}
            className={`flex-1 sm:flex-none inline-flex items-center justify-center gap-2 px-5 py-3.5 text-sm font-medium border-b-2 transition-colors whitespace-nowrap ${
              activeTab === 'custom'
                ? 'border-sky-600 text-sky-700 dark:text-sky-400 bg-white dark:bg-slate-900'
                : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
            }`}
          >
            <FileKey2 className="w-4 h-4" />
            <span>Importar Certificado (PEM)</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setActiveTab('self-signed');
              setErrorMessage(null);
            }}
            className={`flex-1 sm:flex-none inline-flex items-center justify-center gap-2 px-5 py-3.5 text-sm font-medium border-b-2 transition-colors whitespace-nowrap ${
              activeTab === 'self-signed'
                ? 'border-sky-600 text-sky-700 dark:text-sky-400 bg-white dark:bg-slate-900'
                : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
            }`}
          >
            <Sparkles className="w-4 h-4" />
            <span>Gerar Autoassinado</span>
          </button>
        </div>

        {activeTab === 'custom' ? (
          <form onSubmit={(e) => void handleInstallCustom(e)} className="p-5 space-y-5">
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <label
                    htmlFor="tls-cert-pem"
                    className="text-xs font-semibold text-slate-700 dark:text-slate-200"
                  >
                    Certificado (PEM / fullchain.pem) *
                  </label>
                  <label className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-md cursor-pointer transition-colors">
                    <Upload className="w-3.5 h-3.5" />
                    <span>Carregar arquivo</span>
                    <input
                      type="file"
                      accept=".crt,.pem,.cer,.txt"
                      onChange={(e) => void handleFileUpload(setCertPem)(e)}
                      className="hidden"
                    />
                  </label>
                </div>
                <textarea
                  id="tls-cert-pem"
                  rows={7}
                  required
                  value={certPem}
                  onChange={(e) => setCertPem(e.target.value)}
                  placeholder={'-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----'}
                  className="w-full font-mono text-xs p-3 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-sky-500"
                />
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <label
                    htmlFor="tls-key-pem"
                    className="text-xs font-semibold text-slate-700 dark:text-slate-200"
                  >
                    Chave Privada (PEM sem senha / privkey.pem) *
                  </label>
                  <label className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-md cursor-pointer transition-colors">
                    <Upload className="w-3.5 h-3.5" />
                    <span>Carregar arquivo</span>
                    <input
                      type="file"
                      accept=".key,.pem,.txt"
                      onChange={(e) => void handleFileUpload(setKeyPem)(e)}
                      className="hidden"
                    />
                  </label>
                </div>
                <textarea
                  id="tls-key-pem"
                  rows={7}
                  required
                  value={keyPem}
                  onChange={(e) => setKeyPem(e.target.value)}
                  placeholder={'-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----'}
                  className="w-full font-mono text-xs p-3 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-sky-500"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
              <div className="lg:col-span-2 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <label
                    htmlFor="tls-ca-pem"
                    className="text-xs font-semibold text-slate-700 dark:text-slate-200"
                  >
                    Cadeia Intermediária / CA (opcional)
                  </label>
                  <label className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-md cursor-pointer transition-colors">
                    <Upload className="w-3.5 h-3.5" />
                    <span>Carregar arquivo</span>
                    <input
                      type="file"
                      accept=".crt,.pem,.cer,.txt"
                      onChange={(e) => void handleFileUpload(setCaPem)(e)}
                      className="hidden"
                    />
                  </label>
                </div>
                <textarea
                  id="tls-ca-pem"
                  rows={3}
                  value={caPem}
                  onChange={(e) => setCaPem(e.target.value)}
                  placeholder="Opcional: cole certificados intermediários se não estiverem incluídos no fullchain acima."
                  className="w-full font-mono text-xs p-3 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-sky-500"
                />
              </div>

              <div className="space-y-2">
                <label
                  htmlFor="tls-custom-port"
                  className="text-xs font-semibold text-slate-700 dark:text-slate-200 block"
                >
                  Porta HTTPS
                </label>
                <input
                  id="tls-custom-port"
                  type="number"
                  min={1}
                  max={65535}
                  required
                  value={customHttpsPort}
                  onChange={(e) => setCustomHttpsPort(e.target.value)}
                  className="w-full px-3 py-2 text-sm font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-sky-500"
                />
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  Padrão recomendado em produção: <span className="font-mono">443</span>.
                </p>
              </div>
            </div>

            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 pt-2 border-t border-slate-200 dark:border-slate-800">
              <p className="text-xs text-slate-500 dark:text-slate-400">
                O sistema valida a correspondência matemática entre certificado e chave privada
                antes de desativar o HTTP comum.
              </p>
              <button
                type="submit"
                disabled={isSubmitting}
                className="inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-medium text-white bg-sky-600 hover:bg-sky-700 rounded-lg transition-colors disabled:opacity-50 whitespace-nowrap"
              >
                <Lock className="w-4 h-4" />
                <span>
                  {isSubmitting ? 'Validando e ativando...' : 'Instalar Certificado e Ativar HTTPS'}
                </span>
              </button>
            </div>
          </form>
        ) : (
          <form onSubmit={(e) => void handleGenerateSelfSigned(e)} className="p-5 space-y-5">
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
              <div className="space-y-1.5">
                <label
                  htmlFor="tls-ss-cn"
                  className="text-xs font-semibold text-slate-700 dark:text-slate-200 block"
                >
                  Nome Comum (CN) *
                </label>
                <input
                  id="tls-ss-cn"
                  type="text"
                  required
                  value={commonName}
                  onChange={(e) => setCommonName(e.target.value)}
                  placeholder="gerenciador-lxc.local"
                  className="w-full px-3 py-2 text-sm font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-sky-500"
                />
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="tls-ss-org"
                  className="text-xs font-semibold text-slate-700 dark:text-slate-200 block"
                >
                  Organização (O)
                </label>
                <input
                  id="tls-ss-org"
                  type="text"
                  maxLength={64}
                  value={organization}
                  onChange={(e) => setOrganization(e.target.value)}
                  placeholder="Gerenciador de LXC"
                  className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-sky-500"
                />
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="tls-ss-port"
                  className="text-xs font-semibold text-slate-700 dark:text-slate-200 block"
                >
                  Porta HTTPS *
                </label>
                <input
                  id="tls-ss-port"
                  type="number"
                  min={1}
                  max={65535}
                  required
                  value={selfSignedHttpsPort}
                  onChange={(e) => setSelfSignedHttpsPort(e.target.value)}
                  className="w-full px-3 py-2 text-sm font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-sky-500"
                />
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="tls-ss-algo"
                  className="text-xs font-semibold text-slate-700 dark:text-slate-200 block"
                >
                  Algoritmo da Chave
                </label>
                <select
                  id="tls-ss-algo"
                  value={keyAlgorithm}
                  onChange={(e) => setKeyAlgorithm(e.target.value as TlsKeyAlgorithm)}
                  className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-sky-500"
                >
                  <option value="ecdsa-p256">ECDSA P-256 (Recomendado)</option>
                  <option value="rsa-2048">RSA 2048 bits</option>
                  <option value="rsa-4096">RSA 4096 bits</option>
                </select>
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="tls-ss-days"
                  className="text-xs font-semibold text-slate-700 dark:text-slate-200 block"
                >
                  Validade (dias)
                </label>
                <input
                  id="tls-ss-days"
                  type="number"
                  min={30}
                  max={3650}
                  required
                  value={validityDays}
                  onChange={(e) => setValidityDays(e.target.value)}
                  className="w-full px-3 py-2 text-sm font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-sky-500"
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="tls-ss-sans"
                className="text-xs font-semibold text-slate-700 dark:text-slate-200 block"
              >
                Domínios e IPs Alternativos (SAN — um por linha)
              </label>
              <textarea
                id="tls-ss-sans"
                rows={4}
                value={sansText}
                onChange={(e) => setSansText(e.target.value)}
                placeholder={'gerenciador-lxc.local\n192.168.1.10\nlocalhost'}
                className="w-full font-mono text-xs p-3 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-sky-500"
              />
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                Inclua todos os endereços IP e nomes DNS usados para acessar este servidor na rede
                local. Após gerar, você pode baixar o arquivo <span className="font-mono">.crt</span>{' '}
                para importar como confiável no seu navegador ou sistema.
              </p>
            </div>

            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 pt-2 border-t border-slate-200 dark:border-slate-800">
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Ao gerar e ativar o certificado autoassinado, o servidor desativa o HTTP comum e
                passa a aceitar somente conexões HTTPS.
              </p>
              <button
                type="submit"
                disabled={isSubmitting}
                className="inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-medium text-white bg-sky-600 hover:bg-sky-700 rounded-lg transition-colors disabled:opacity-50 whitespace-nowrap"
              >
                <Sparkles className="w-4 h-4" />
                <span>
                  {isSubmitting
                    ? 'Gerando certificado...'
                    : 'Gerar Autoassinado e Ativar HTTPS'}
                </span>
              </button>
            </div>
          </form>
        )}
      </section>
    </div>
  );
}
