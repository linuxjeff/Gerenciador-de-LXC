import {
  AlertTriangle,
  Check,
  Copy,
  KeyRound,
  Mail,
  RefreshCw,
  ShieldCheck,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ManagedUser } from '../types/lxc.ts';
import { copyToClipboard } from '../utils/clipboard.ts';
import { buildWelcomeEmailContent } from '../utils/welcomeEmail.ts';

interface WelcomeEmailModalProps {
  user: ManagedUser;
  isSelf: boolean;
  temporaryPassword: string | null;
  activeMdnsUrl: string | null;
  twoFactorRequired?: boolean;
  isGeneratingPassword: boolean;
  generateError: string | null;
  onGenerateTemporaryPassword: () => Promise<void>;
  onClose: () => void;
}

type CopyTarget = 'subject' | 'body' | 'all';

const COPY_FEEDBACK_MS = 2400;

export function WelcomeEmailModal({
  user,
  isSelf,
  temporaryPassword,
  activeMdnsUrl,
  twoFactorRequired = false,
  isGeneratingPassword,
  generateError,
  onGenerateTemporaryPassword,
  onClose,
}: WelcomeEmailModalProps) {
  const [copiedTarget, setCopiedTarget] = useState<CopyTarget | null>(null);
  const [clipboardError, setClipboardError] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  const emailContent = useMemo(
    () =>
      buildWelcomeEmailContent({
        user,
        temporaryPassword,
        activeMdnsUrl,
        twoFactorRequired,
      }),
    [user, temporaryPassword, activeMdnsUrl, twoFactorRequired]
  );

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !isGeneratingPassword) {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isGeneratingPassword, onClose]);

  const handleCopy = async (target: CopyTarget, value: string) => {
    setClipboardError(null);
    const ok = await copyToClipboard(value);
    if (!ok) {
      setCopiedTarget(null);
      setClipboardError(
        'Não foi possível acessar a área de transferência automaticamente. Clique no campo desejado para selecionar todo o texto e pressione Ctrl+C (ou Cmd+C).'
      );
      return;
    }

    setCopiedTarget(target);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedTarget(null);
      copyTimerRef.current = null;
    }, COPY_FEEDBACK_MS);
  };

  const canGenerateTempPassword = !isSelf && !user.envManaged;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/50 backdrop-blur-[1px]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="welcome-email-modal-title"
    >
      <div className="w-full max-w-2xl max-h-[90vh] flex flex-col bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
        {/* Header */}
        <div className="px-6 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-4 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-9 h-9 rounded-lg bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 flex items-center justify-center text-slate-700 dark:text-slate-200 shrink-0">
              <Mail className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h2
                id="welcome-email-modal-title"
                className="font-display text-base font-bold text-slate-900 dark:text-slate-100 truncate"
              >
                E-mail de Acesso Pronto para Enviar
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400 truncate mt-0.5">
                {user.displayName || user.username}{' '}
                <span className="font-mono">(@{user.username})</span>
              </p>
            </div>
          </div>

          <button
            type="button"
            disabled={isGeneratingPassword}
            onClick={onClose}
            aria-label="Fechar janela"
            className="p-1.5 text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100 rounded-md disabled:opacity-45"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto px-6 py-5 space-y-5">
          {/* Contextual Password Security Notice */}
          {temporaryPassword ? (
            <div className="px-4 py-3 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900/80 flex items-start gap-3">
              <ShieldCheck className="w-4 h-4 text-emerald-700 dark:text-emerald-400 shrink-0 mt-0.5" />
              <div className="text-xs text-emerald-900 dark:text-emerald-200 leading-relaxed">
                <p className="font-semibold">Senha temporária incluída neste e-mail</p>
                <p className="mt-0.5 text-emerald-800 dark:text-emerald-300/90">
                  Por segurança, esta senha é mantida apenas na memória da sessão atual e desaparecerá
                  automaticamente se a página for recarregada.
                </p>
              </div>
            </div>
          ) : (
            <div className="px-4 py-3 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900/80 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="flex items-start gap-3 min-w-0">
                <AlertTriangle className="w-4 h-4 text-amber-700 dark:text-amber-400 shrink-0 mt-0.5" />
                <div className="text-xs text-amber-900 dark:text-amber-200 leading-relaxed">
                  <p className="font-semibold">Senha anterior indisponível para exibição</p>
                  <p className="mt-0.5 text-amber-800 dark:text-amber-300/90">
                    Por segurança, senhas antigas ficam salvas apenas como hash e não podem ser
                    exibidas novamente.
                    {isSelf
                      ? ' Para alterar sua própria senha, utilize a opção "Alterar senha" no menu do usuário.'
                      : user.envManaged
                        ? ' Esta conta é gerenciada em /etc/default/gerenciador-lxc e não permite redefinição pela interface.'
                        : ' Você pode gerar uma nova senha temporária abaixo com troca obrigatória no próximo login.'}
                  </p>
                </div>
              </div>

              {canGenerateTempPassword && (
                <button
                  type="button"
                  disabled={isGeneratingPassword}
                  onClick={() => void onGenerateTemporaryPassword()}
                  className="inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium text-amber-950 dark:text-amber-100 bg-amber-100 hover:bg-amber-200 dark:bg-amber-900/60 dark:hover:bg-amber-900 border border-amber-300 dark:border-amber-800 rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
                >
                  {isGeneratingPassword ? (
                    <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <KeyRound className="w-3.5 h-3.5" />
                  )}
                  <span>
                    {isGeneratingPassword ? 'Gerando...' : 'Gerar nova senha temporária'}
                  </span>
                </button>
              )}
            </div>
          )}

          {generateError && (
            <div className="px-3.5 py-2.5 text-xs text-rose-800 dark:text-rose-200 bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-900 rounded-lg">
              {generateError}
            </div>
          )}

          {clipboardError && (
            <div className="px-3.5 py-2.5 text-xs text-rose-800 dark:text-rose-200 bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-900 rounded-lg">
              {clipboardError}
            </div>
          )}

          {/* Subject */}
          <div className="space-y-1.5">
            <label
              htmlFor="welcome-email-subject"
              className="block text-xs font-semibold text-slate-700 dark:text-slate-200"
            >
              Assunto
            </label>
            <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
              <input
                id="welcome-email-subject"
                type="text"
                readOnly
                value={emailContent.subject}
                onFocus={(e) => e.currentTarget.select()}
                className="flex-1 min-w-0 px-3 py-2 text-xs sm:text-sm bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
              />
              <button
                type="button"
                onClick={() => void handleCopy('subject', emailContent.subject)}
                className="inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg transition-colors whitespace-nowrap shrink-0"
              >
                {copiedTarget === 'subject' ? (
                  <>
                    <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                    <span className="text-emerald-700 dark:text-emerald-400">Copiado!</span>
                  </>
                ) : (
                  <>
                    <Copy className="w-3.5 h-3.5" />
                    <span>Copiar assunto</span>
                  </>
                )}
              </button>
            </div>
          </div>

          {/* Body */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor="welcome-email-body"
                className="block text-xs font-semibold text-slate-700 dark:text-slate-200"
              >
                Corpo do e-mail
              </label>
              <span className="text-[11px] text-slate-500 dark:text-slate-400">
                Clique no campo para selecionar tudo
              </span>
            </div>
            <textarea
              id="welcome-email-body"
              readOnly
              rows={15}
              value={emailContent.body}
              onFocus={(e) => e.currentTarget.select()}
              className="w-full px-3.5 py-3 text-xs font-mono leading-relaxed bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600 resize-y"
            />
          </div>
        </div>

        {/* Footer */}
        <div className="px-6 py-4 border-t border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-end gap-2 shrink-0 bg-slate-50/60 dark:bg-slate-950/40">
          <button
            type="button"
            onClick={() =>
              void handleCopy('all', `Assunto: ${emailContent.subject}\n\n${emailContent.body}`)
            }
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg transition-colors whitespace-nowrap"
          >
            {copiedTarget === 'all' ? (
              <>
                <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                <span className="text-emerald-700 dark:text-emerald-400">Copiado!</span>
              </>
            ) : (
              <>
                <Copy className="w-3.5 h-3.5" />
                <span>Copiar assunto + texto</span>
              </>
            )}
          </button>

          <button
            type="button"
            onClick={() => void handleCopy('body', emailContent.body)}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-lg transition-colors whitespace-nowrap"
          >
            {copiedTarget === 'body' ? (
              <>
                <Check className="w-3.5 h-3.5" />
                <span>Copiado!</span>
              </>
            ) : (
              <>
                <Copy className="w-3.5 h-3.5" />
                <span>Copiar texto do e-mail</span>
              </>
            )}
          </button>

          <button
            type="button"
            disabled={isGeneratingPassword}
            onClick={onClose}
            className="px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg transition-colors disabled:opacity-45 whitespace-nowrap"
          >
            Fechar
          </button>
        </div>
      </div>
    </div>
  );
}
