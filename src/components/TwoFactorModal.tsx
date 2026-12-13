import {
  Check,
  CheckCircle2,
  Copy,
  Download,
  KeyRound,
  RefreshCw,
  ShieldCheck,
  ShieldOff,
  X,
} from 'lucide-react';
import QRCode from 'qrcode';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { lxcClient } from '../services/lxcClient.ts';
import type {
  AuthSessionResponse,
  AuthUser,
  TwoFactorSetupInitResponse,
} from '../types/lxc.ts';

interface TwoFactorModalProps {
  isOpen: boolean;
  user: AuthUser;
  onClose: () => void;
  onUserUpdated: (user: AuthUser) => void;
  onSessionUpdated: (session: AuthSessionResponse) => void;
}

type ActiveManageAction = 'none' | 'regenerate' | 'disable';

function formatDateTime(iso: string | null): string {
  if (!iso) return '--';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '--';
  return date.toLocaleString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

export function TwoFactorModal({
  isOpen,
  user,
  onClose,
  onUserUpdated,
  onSessionUpdated,
}: TwoFactorModalProps) {
  const [setupData, setSetupData] = useState<TwoFactorSetupInitResponse | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [isLoadingSetup, setIsLoadingSetup] = useState(false);

  const [verifyCode, setVerifyCode] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [feedbackMessage, setFeedbackMessage] = useState<string | null>(null);

  const [revealedBackupCodes, setRevealedBackupCodes] = useState<string[] | null>(null);
  const [copiedSecret, setCopiedSecret] = useState(false);
  const [copiedCodes, setCopiedCodes] = useState(false);

  const [manageAction, setManageAction] = useState<ActiveManageAction>('none');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [confirmCode, setConfirmCode] = useState('');

  const startSetup = useCallback(async () => {
    setIsLoadingSetup(true);
    setErrorMessage(null);
    try {
      const init = await lxcClient.beginTwoFactorSetup();
      setSetupData(init);
      const dataUrl = await QRCode.toDataURL(init.otpAuthUri, {
        width: 200,
        margin: 2,
        errorCorrectionLevel: 'M',
        color: {
          dark: '#0f172a',
          light: '#ffffff',
        },
      });
      setQrDataUrl(dataUrl);
    } catch (error) {
      setErrorMessage(
        error instanceof Error
          ? error.message
          : 'Não foi possível iniciar a configuração do 2FA.'
      );
    } finally {
      setIsLoadingSetup(false);
    }
  }, []);

  useEffect(() => {
    if (!isOpen) {
      setSetupData(null);
      setQrDataUrl(null);
      setVerifyCode('');
      setErrorMessage(null);
      setFeedbackMessage(null);
      setRevealedBackupCodes(null);
      setCopiedSecret(false);
      setCopiedCodes(false);
      setManageAction('none');
      setConfirmPassword('');
      setConfirmCode('');
      return;
    }

    if (!user.envManaged && !user.twoFactorEnabled) {
      void startSetup();
    }
  }, [isOpen, user.envManaged, user.twoFactorEnabled, startSetup]);

  if (!isOpen) return null;

  const handleCopySecret = async () => {
    if (!setupData) return;
    try {
      await navigator.clipboard.writeText(setupData.secret);
      setCopiedSecret(true);
      window.setTimeout(() => setCopiedSecret(false), 2000);
    } catch {
      // Clipboard API unavailable on non-secure origins; user can select text directly
    }
  };

  const handleCopyBackupCodes = async () => {
    if (!revealedBackupCodes) return;
    const text = revealedBackupCodes.join('\n');
    try {
      await navigator.clipboard.writeText(text);
      setCopiedCodes(true);
      window.setTimeout(() => setCopiedCodes(false), 2000);
    } catch {
      // Fallback ignored
    }
  };

  const handleDownloadBackupCodes = () => {
    if (!revealedBackupCodes) return;
    const content = [
      'Gerenciador de LXC - Códigos de Recuperação 2FA',
      `Usuário: ${user.username}`,
      `Gerado em: ${new Date().toLocaleString('pt-BR')}`,
      '',
      'Guarde estes códigos em local seguro. Cada código pode ser usado apenas uma vez.',
      '',
      ...revealedBackupCodes,
      '',
    ].join('\n');
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `gerenciador-lxc-2fa-${user.username}.txt`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
  };

  const handleConfirmEnable = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setErrorMessage(null);
    const cleaned = verifyCode.replace(/[\s-]/g, '');
    if (!/^\d{6}$/.test(cleaned)) {
      setErrorMessage('Digite o código numérico de 6 dígitos exibido no seu aplicativo.');
      return;
    }

    setIsSubmitting(true);
    try {
      const result = await lxcClient.enableTwoFactor(cleaned);
      onUserUpdated(result.user);
      setRevealedBackupCodes(result.backupCodes);
      setSetupData(null);
      setQrDataUrl(null);
      setVerifyCode('');
      setFeedbackMessage('Autenticação em dois fatores ativada com sucesso.');
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : 'Não foi possível validar o código informado.'
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleRegenerateCodes = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setErrorMessage(null);
    if (!confirmPassword || !confirmCode.trim()) {
      setErrorMessage('Informe sua senha atual e o código de 6 dígitos do aplicativo autenticador.');
      return;
    }

    setIsSubmitting(true);
    try {
      const result = await lxcClient.regenerateTwoFactorBackupCodes(
        confirmPassword,
        confirmCode.trim()
      );
      onUserUpdated(result.user);
      setRevealedBackupCodes(result.backupCodes);
      setManageAction('none');
      setConfirmPassword('');
      setConfirmCode('');
      setFeedbackMessage('Novos códigos de recuperação gerados. Os anteriores foram invalidados.');
    } catch (error) {
      setErrorMessage(
        error instanceof Error
          ? error.message
          : 'Não foi possível gerar novos códigos de recuperação.'
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleDisableTwoFactor = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setErrorMessage(null);
    if (!confirmPassword || !confirmCode.trim()) {
      setErrorMessage(
        'Informe sua senha atual e um código do aplicativo autenticador (ou código de recuperação).'
      );
      return;
    }

    setIsSubmitting(true);
    try {
      const session = await lxcClient.disableTwoFactor(confirmPassword, confirmCode.trim());
      onSessionUpdated(session);
      setManageAction('none');
      setConfirmPassword('');
      setConfirmCode('');
      setFeedbackMessage('Autenticação em dois fatores desativada nesta conta.');
    } catch (error) {
      setErrorMessage(
        error instanceof Error
          ? error.message
          : 'Não foi possível desativar a autenticação em dois fatores.'
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="two-factor-modal-title"
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/50 backdrop-blur-[1px]"
    >
      <div className="w-full max-w-lg max-h-[90vh] overflow-y-auto bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-xl">
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-200 dark:border-slate-800">
          <div className="flex items-center gap-2.5 min-w-0">
            <ShieldCheck className="w-5 h-5 text-sky-600 dark:text-sky-400 shrink-0" />
            <div className="min-w-0">
              <h2
                id="two-factor-modal-title"
                className="font-display text-base font-semibold text-slate-900 dark:text-slate-100 truncate"
              >
                Autenticação em Dois Fatores (2FA)
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400 font-mono truncate">
                {user.username}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Fechar"
            className="p-1.5 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 rounded-md"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-4">
          {feedbackMessage && (
            <div className="flex items-center gap-2 px-3.5 py-2.5 text-xs text-emerald-800 dark:text-emerald-200 bg-emerald-50 dark:bg-emerald-950/60 border border-emerald-200 dark:border-emerald-900 rounded-lg">
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              <span>{feedbackMessage}</span>
            </div>
          )}

          {errorMessage && (
            <div
              role="alert"
              className="px-3.5 py-2.5 text-xs text-rose-800 dark:text-rose-200 bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-900 rounded-lg"
            >
              {errorMessage}
            </div>
          )}

          {user.envManaged ? (
            <div className="space-y-3">
              <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
                Esta conta de administrador é gerenciada via variáveis de ambiente do servidor (
                <span className="font-mono">LXC_ADMIN_PASSWORD</span>). Para utilizar autenticação
                em dois fatores (2FA), crie um usuário administrador na aba Usuários e acesse com
                essa conta.
              </p>
              <div className="flex justify-end pt-2">
                <button
                  type="button"
                  onClick={onClose}
                  className="px-4 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-lg"
                >
                  Fechar
                </button>
              </div>
            </div>
          ) : revealedBackupCodes ? (
            <div className="space-y-4">
              <div className="px-3.5 py-3 text-xs text-amber-900 dark:text-amber-200 bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-900 rounded-lg leading-relaxed">
                <strong>Salve seus códigos de recuperação agora.</strong> Eles são exibidos apenas
                esta vez e permitem acessar sua conta caso você perca o celular ou o aplicativo
                autenticador. Cada código funciona uma única vez.
              </div>

              <div className="grid grid-cols-2 gap-2 p-3.5 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-lg">
                {revealedBackupCodes.map((code) => (
                  <div
                    key={code}
                    className="px-2.5 py-1.5 text-center font-mono text-xs font-semibold tracking-wider text-slate-900 dark:text-slate-100 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-md select-all"
                  >
                    {code}
                  </div>
                ))}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void handleCopyBackupCodes()}
                    className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg transition-colors"
                  >
                    {copiedCodes ? (
                      <>
                        <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                        <span>Copiado</span>
                      </>
                    ) : (
                      <>
                        <Copy className="w-3.5 h-3.5" />
                        <span>Copiar todos</span>
                      </>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={handleDownloadBackupCodes}
                    className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg transition-colors"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>Baixar .txt</span>
                  </button>
                </div>

                <button
                  type="button"
                  onClick={() => {
                    setRevealedBackupCodes(null);
                    onClose();
                  }}
                  className="px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-lg transition-colors"
                >
                  Já salvei os códigos
                </button>
              </div>
            </div>
          ) : user.twoFactorEnabled ? (
            <div className="space-y-4">
              <div className="p-4 bg-slate-50 dark:bg-slate-950/60 border border-slate-200 dark:border-slate-800 rounded-lg space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
                    Estado da proteção
                  </span>
                  <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-emerald-700 dark:text-emerald-400">
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    <span>2FA Ativo</span>
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="text-slate-500 dark:text-slate-400">Ativado em</span>
                  <span className="font-mono tabular-nums text-slate-800 dark:text-slate-200">
                    {formatDateTime(user.twoFactorEnabledAt)}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="text-slate-500 dark:text-slate-400">
                    Códigos de recuperação restantes
                  </span>
                  <span className="font-mono tabular-nums font-medium text-slate-900 dark:text-slate-100">
                    {user.twoFactorBackupCodesRemaining} de 8
                  </span>
                </div>
              </div>

              {manageAction === 'none' ? (
                <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => {
                      setManageAction('regenerate');
                      setConfirmPassword('');
                      setConfirmCode('');
                      setErrorMessage(null);
                      setFeedbackMessage(null);
                    }}
                    className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg transition-colors"
                  >
                    <KeyRound className="w-3.5 h-3.5" />
                    <span>Gerar novos códigos de recuperação</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setManageAction('disable');
                      setConfirmPassword('');
                      setConfirmCode('');
                      setErrorMessage(null);
                      setFeedbackMessage(null);
                    }}
                    className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 text-xs font-medium text-rose-700 dark:text-rose-400 bg-rose-50 dark:bg-rose-950/40 hover:bg-rose-100 dark:hover:bg-rose-950/70 border border-rose-200 dark:border-rose-900 rounded-lg transition-colors"
                  >
                    <ShieldOff className="w-3.5 h-3.5" />
                    <span>Desativar 2FA</span>
                  </button>
                </div>
              ) : (
                <form
                  onSubmit={(e) =>
                    void (manageAction === 'regenerate'
                      ? handleRegenerateCodes(e)
                      : handleDisableTwoFactor(e))
                  }
                  className="space-y-3.5 pt-2 border-t border-slate-200 dark:border-slate-800"
                >
                  <div>
                    <h3 className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                      {manageAction === 'regenerate'
                        ? 'Gerar novos códigos de recuperação'
                        : 'Confirmar desativação do 2FA'}
                    </h3>
                    <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                      {manageAction === 'regenerate'
                        ? 'Os códigos anteriores serão invalidados imediatamente.'
                        : 'Sua conta voltará a exigir apenas usuário e senha no login.'}
                    </p>
                  </div>

                  <div>
                    <label
                      htmlFor="tfa-confirm-password"
                      className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1"
                    >
                      Senha atual
                    </label>
                    <input
                      id="tfa-confirm-password"
                      type="password"
                      autoComplete="current-password"
                      value={confirmPassword}
                      onChange={(e) => setConfirmPassword(e.target.value)}
                      disabled={isSubmitting}
                      placeholder="Digite sua senha atual"
                      className="w-full px-3 py-2 text-sm bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="tfa-confirm-code"
                      className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1"
                    >
                      {manageAction === 'regenerate'
                        ? 'Código de 6 dígitos do autenticador'
                        : 'Código de 6 dígitos ou código de recuperação'}
                    </label>
                    <input
                      id="tfa-confirm-code"
                      type="text"
                      autoComplete="one-time-code"
                      inputMode={manageAction === 'regenerate' ? 'numeric' : 'text'}
                      value={confirmCode}
                      onChange={(e) => setConfirmCode(e.target.value.toUpperCase())}
                      disabled={isSubmitting}
                      placeholder={manageAction === 'regenerate' ? '000000' : '000000 ou XXXX-XXXX'}
                      className="w-full px-3 py-2 font-mono text-sm tracking-widest bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                    />
                  </div>

                  <div className="flex items-center justify-end gap-2 pt-1">
                    <button
                      type="button"
                      disabled={isSubmitting}
                      onClick={() => {
                        setManageAction('none');
                        setErrorMessage(null);
                      }}
                      className="px-3.5 py-2 text-xs font-medium text-slate-600 dark:text-slate-300 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-lg"
                    >
                      Cancelar
                    </button>
                    <button
                      type="submit"
                      disabled={isSubmitting}
                      className={`px-4 py-2 text-xs font-medium text-white rounded-lg transition-colors disabled:opacity-50 ${
                        manageAction === 'disable'
                          ? 'bg-rose-600 hover:bg-rose-500'
                          : 'bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500'
                      }`}
                    >
                      {isSubmitting
                        ? 'Processando...'
                        : manageAction === 'disable'
                          ? 'Desativar 2FA'
                          : 'Gerar códigos'}
                    </button>
                  </div>
                </form>
              )}
            </div>
          ) : (
            <div className="space-y-4">
              <ol className="text-xs text-slate-600 dark:text-slate-400 space-y-1.5 list-decimal list-inside leading-relaxed">
                <li>
                  Abra seu aplicativo autenticador (Google Authenticator, Authy, Bitwarden ou
                  Microsoft Authenticator).
                </li>
                <li>Escaneie o QR Code abaixo ou insira a chave manual.</li>
                <li>Digite o código de 6 dígitos gerado pelo aplicativo para confirmar.</li>
              </ol>

              {isLoadingSetup ? (
                <div className="h-52 flex items-center justify-center bg-slate-50 dark:bg-slate-950/60 border border-slate-200 dark:border-slate-800 rounded-lg text-xs text-slate-500 dark:text-slate-400">
                  Gerando chave secreta e QR Code...
                </div>
              ) : setupData && qrDataUrl ? (
                <div className="flex flex-col sm:flex-row items-center gap-4 p-4 bg-slate-50 dark:bg-slate-950/60 border border-slate-200 dark:border-slate-800 rounded-lg">
                  <div className="bg-white p-2 rounded-lg border border-slate-200 shrink-0">
                    <img
                      src={qrDataUrl}
                      alt="QR Code para configurar autenticação em dois fatores"
                      width={168}
                      height={168}
                      className="block w-[168px] h-[168px]"
                    />
                  </div>
                  <div className="min-w-0 flex-1 space-y-2.5 w-full">
                    <div>
                      <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                        Chave manual (Base32)
                      </div>
                      <div className="mt-1 px-2.5 py-2 font-mono text-xs text-slate-900 dark:text-slate-100 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-md break-all select-all">
                        {setupData.formattedSecret}
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => void handleCopySecret()}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-md transition-colors"
                      >
                        {copiedSecret ? (
                          <>
                            <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                            <span>Chave copiada</span>
                          </>
                        ) : (
                          <>
                            <Copy className="w-3.5 h-3.5" />
                            <span>Copiar chave</span>
                          </>
                        )}
                      </button>
                      <button
                        type="button"
                        onClick={() => void startSetup()}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100"
                      >
                        <RefreshCw className="w-3 h-3" />
                        <span>Gerar outra chave</span>
                      </button>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="flex justify-center py-4">
                  <button
                    type="button"
                    onClick={() => void startSetup()}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-lg"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    <span>Tentar gerar QR Code novamente</span>
                  </button>
                </div>
              )}

              <form onSubmit={(e) => void handleConfirmEnable(e)} className="space-y-3 pt-1">
                <div>
                  <label
                    htmlFor="tfa-setup-code"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                  >
                    Código de verificação (6 dígitos)
                  </label>
                  <input
                    id="tfa-setup-code"
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={8}
                    value={verifyCode}
                    onChange={(e) => setVerifyCode(e.target.value.replace(/[^\d\s-]/g, ''))}
                    placeholder="000000"
                    disabled={isSubmitting || isLoadingSetup || !setupData}
                    className="w-full px-3.5 py-2.5 text-center font-mono text-base tracking-[0.25em] tabular-nums bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                  />
                </div>

                <div className="flex items-center justify-end gap-2 pt-1">
                  <button
                    type="button"
                    disabled={isSubmitting}
                    onClick={onClose}
                    className="px-3.5 py-2 text-xs font-medium text-slate-600 dark:text-slate-300 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-lg"
                  >
                    Cancelar
                  </button>
                  <button
                    type="submit"
                    disabled={isSubmitting || isLoadingSetup || !setupData}
                    className="px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-lg transition-colors disabled:opacity-50"
                  >
                    {isSubmitting ? 'Ativando...' : 'Ativar 2FA'}
                  </button>
                </div>
              </form>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
