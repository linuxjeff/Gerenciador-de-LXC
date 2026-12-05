import { KeyRound, X } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { lxcClient } from '../services/lxcClient.ts';
import type { AuthSessionResponse } from '../types/lxc.ts';
import { evaluateStrongPassword } from '../utils/passwordPolicy.ts';
import { PasswordStrengthIndicator } from './PasswordStrengthIndicator.tsx';

interface ChangePasswordModalProps {
  isOpen: boolean;
  username: string;
  envManaged: boolean;
  passwordMaxAgeDays?: number;
  passwordExpiresAt?: string | null;
  onClose: () => void;
  onPasswordChanged: (session: AuthSessionResponse) => void;
}

export function ChangePasswordModal({
  isOpen,
  username,
  envManaged,
  passwordMaxAgeDays,
  passwordExpiresAt,
  onClose,
  onPasswordChanged,
}: ChangePasswordModalProps) {
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);

  if (!isOpen) return null;

  const resetAndClose = () => {
    setCurrentPassword('');
    setNewPassword('');
    setConfirmPassword('');
    setErrorMessage(null);
    setSuccessMessage(null);
    onClose();
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setErrorMessage(null);
    setSuccessMessage(null);

    const check = evaluateStrongPassword(newPassword);
    if (!check.valid) {
      setErrorMessage(check.errorMessage ?? 'A nova senha deve ser forte (mínimo de 8 caracteres).');
      return;
    }
    if (newPassword === currentPassword) {
      setErrorMessage('A nova senha deve ser diferente da senha atual.');
      return;
    }
    if (newPassword !== confirmPassword) {
      setErrorMessage('A confirmação da nova senha não coincide.');
      return;
    }

    setIsSubmitting(true);
    try {
      const session = await lxcClient.changePassword(currentPassword, newPassword);
      onPasswordChanged(session);
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setSuccessMessage('Senha atualizada com sucesso.');
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : 'Não foi possível alterar a senha.'
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="change-password-title"
    >
      <div
        className="fixed inset-0 bg-slate-950/50 backdrop-blur-[1px]"
        onClick={resetAndClose}
        aria-hidden="true"
      />

      <div className="relative z-10 w-full max-w-md bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-xl overflow-hidden">
        <header className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <KeyRound className="w-4 h-4 text-slate-500 dark:text-slate-400" />
            <h2
              id="change-password-title"
              className="font-display text-base font-semibold text-slate-900 dark:text-slate-100"
            >
              Alterar senha · {username}
            </h2>
          </div>
          <button
            type="button"
            onClick={resetAndClose}
            aria-label="Fechar modal"
            className="p-1.5 text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100 rounded-lg"
          >
            <X className="w-4 h-4" />
          </button>
        </header>

        <div className="p-5">
          {envManaged ? (
            <div className="space-y-4">
              <p className="text-sm text-slate-600 dark:text-slate-300">
                As credenciais de administrador estão definidas pela variável{' '}
                <code className="font-mono text-xs px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800">
                  LXC_ADMIN_PASSWORD
                </code>{' '}
                no ambiente do servidor.
              </p>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                No Debian 13, edite{' '}
                <code className="font-mono">/etc/default/gerenciador-lxc</code> e reinicie o serviço{' '}
                <code className="font-mono">gerenciador-lxc</code> para aplicar uma nova senha.
              </p>
              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={resetAndClose}
                  className="px-4 py-2 text-xs font-medium text-white bg-slate-900 dark:bg-sky-600 rounded-lg"
                >
                  Entendi
                </button>
              </div>
            </div>
          ) : (
            <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
              {typeof passwordMaxAgeDays === 'number' && (
                <div className="px-3 py-2 text-xs text-slate-600 dark:text-slate-300 bg-slate-50 dark:bg-slate-950/60 border border-slate-200 dark:border-slate-800 rounded-lg">
                  {passwordMaxAgeDays > 0 ? (
                    <span>
                      Validade configurada: <strong className="font-mono tabular-nums">{passwordMaxAgeDays} dias</strong>
                      {passwordExpiresAt && (
                        <>
                          {' · expira em '}
                          <span className="font-mono tabular-nums">
                            {new Date(passwordExpiresAt).toLocaleDateString('pt-BR')}
                          </span>
                        </>
                      )}
                    </span>
                  ) : (
                    <span>Esta conta está configurada sem expiração automática de senha.</span>
                  )}
                </div>
              )}

              <div>
                <label
                  htmlFor="cp-current"
                  className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                >
                  Senha atual
                </label>
                <input
                  id="cp-current"
                  type="password"
                  autoComplete="current-password"
                  value={currentPassword}
                  onChange={(e) => setCurrentPassword(e.target.value)}
                  disabled={isSubmitting}
                  className="w-full px-3 py-2 text-sm bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                />
              </div>

              <div>
                <label
                  htmlFor="cp-new"
                  className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                >
                  Nova senha forte
                </label>
                <input
                  id="cp-new"
                  type="password"
                  autoComplete="new-password"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  placeholder="Mínimo 8 caracteres (A-z, 0-9 e símbolo)"
                  disabled={isSubmitting}
                  className="w-full px-3 py-2 text-sm bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                />
                <PasswordStrengthIndicator password={newPassword} />
              </div>

              <div>
                <label
                  htmlFor="cp-confirm"
                  className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                >
                  Confirmar nova senha
                </label>
                <input
                  id="cp-confirm"
                  type="password"
                  autoComplete="new-password"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  disabled={isSubmitting}
                  className="w-full px-3 py-2 text-sm bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                />
              </div>

              {errorMessage && (
                <div className="px-3 py-2 text-xs text-rose-800 dark:text-rose-200 bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-900 rounded-lg">
                  {errorMessage}
                </div>
              )}

              {successMessage && (
                <div className="px-3 py-2 text-xs text-emerald-800 dark:text-emerald-200 bg-emerald-50 dark:bg-emerald-950/60 border border-emerald-200 dark:border-emerald-900 rounded-lg">
                  {successMessage}
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={resetAndClose}
                  className="px-4 py-2 text-xs font-medium text-slate-700 dark:text-slate-300 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg"
                >
                  Fechar
                </button>
                <button
                  type="submit"
                  disabled={isSubmitting}
                  className="px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-lg disabled:opacity-50"
                >
                  {isSubmitting ? 'Salvando...' : 'Atualizar senha'}
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
