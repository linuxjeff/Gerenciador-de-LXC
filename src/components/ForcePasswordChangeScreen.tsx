import { Eye, EyeOff, KeyRound, LogOut, Moon, Sun } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { lxcClient } from '../services/lxcClient.ts';
import type { AuthSessionResponse, AuthUser } from '../types/lxc.ts';
import { evaluateStrongPassword } from '../utils/passwordPolicy.ts';
import { PasswordStrengthIndicator } from './PasswordStrengthIndicator.tsx';

interface ForcePasswordChangeScreenProps {
  user: AuthUser;
  isDark: boolean;
  onToggleTheme: () => void;
  onPasswordChanged: (session: AuthSessionResponse) => void;
  onLogout: () => void;
}

export function ForcePasswordChangeScreen({
  user,
  isDark,
  onToggleTheme,
  onPasswordChanged,
  onLogout,
}: ForcePasswordChangeScreenProps) {
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPasswords, setShowPasswords] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const isExpired = user.passwordChangeReason === 'expired';
  const strength = evaluateStrongPassword(newPassword);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setErrorMessage(null);

    if (!currentPassword) {
      setErrorMessage('Informe sua senha atual.');
      return;
    }
    if (!strength.valid) {
      setErrorMessage(strength.errorMessage ?? 'A nova senha não atende aos requisitos mínimos.');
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
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : 'Não foi possível atualizar a senha.'
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen flex flex-col justify-between bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 px-4 py-8">
      <div className="flex items-center justify-between max-w-5xl w-full mx-auto">
        <button
          type="button"
          onClick={onLogout}
          className="inline-flex items-center gap-2 px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-300 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800 rounded-lg transition-colors"
        >
          <LogOut className="w-3.5 h-3.5" />
          <span>Sair ({user.username})</span>
        </button>

        <button
          type="button"
          onClick={onToggleTheme}
          className="inline-flex items-center gap-2 px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-300 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800 rounded-lg transition-colors"
        >
          {isDark ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
          <span>{isDark ? 'Modo claro' : 'Modo escuro'}</span>
        </button>
      </div>

      <main className="w-full max-w-md mx-auto my-auto py-6">
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 sm:p-8 shadow-sm">
          <div className="flex items-center gap-3 mb-5">
            <div className="w-10 h-10 rounded-lg bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-900 flex items-center justify-center text-amber-700 dark:text-amber-400 shrink-0">
              <KeyRound className="w-4 h-4" />
            </div>
            <div>
              <h1 className="font-display text-lg font-bold tracking-tight text-slate-900 dark:text-slate-100">
                {isExpired ? 'Sua senha expirou' : 'Troca de senha obrigatória'}
              </h1>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Conta <span className="font-mono text-slate-700 dark:text-slate-200">{user.username}</span>
              </p>
            </div>
          </div>

          <div className="mb-5 px-3.5 py-2.5 text-xs text-slate-700 dark:text-slate-300 bg-slate-50 dark:bg-slate-950/60 border border-slate-200 dark:border-slate-800 rounded-lg leading-relaxed">
            {isExpired
              ? `O prazo de validade da sua senha (${user.passwordMaxAgeDays} dias) venceu. Defina uma nova senha forte para continuar usando o painel.`
              : 'Por política de segurança, você precisa criar uma nova senha forte no primeiro acesso antes de abrir o painel.'}
            {user.passwordMaxAgeDays > 0 && !isExpired && (
              <span className="block mt-1 text-slate-500 dark:text-slate-400">
                Validade desta conta: <span className="font-mono tabular-nums">{user.passwordMaxAgeDays}</span> dias.
              </span>
            )}
          </div>

          <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
            <div>
              <label
                htmlFor="force-cp-current"
                className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
              >
                Senha atual
              </label>
              <input
                id="force-cp-current"
                type={showPasswords ? 'text' : 'password'}
                autoComplete="current-password"
                autoFocus
                value={currentPassword}
                onChange={(e) => setCurrentPassword(e.target.value)}
                disabled={isSubmitting}
                className="w-full px-3 py-2 text-sm bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
              />
            </div>

            <div>
              <div className="flex items-center justify-between mb-1.5">
                <label
                  htmlFor="force-cp-new"
                  className="block text-xs font-medium text-slate-700 dark:text-slate-300"
                >
                  Nova senha forte
                </label>
                <button
                  type="button"
                  onClick={() => setShowPasswords((prev) => !prev)}
                  className="inline-flex items-center gap-1 text-[11px] text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200"
                >
                  {showPasswords ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                  <span>{showPasswords ? 'Ocultar' : 'Mostrar'}</span>
                </button>
              </div>
              <input
                id="force-cp-new"
                type={showPasswords ? 'text' : 'password'}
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
                htmlFor="force-cp-confirm"
                className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
              >
                Confirmar nova senha
              </label>
              <input
                id="force-cp-confirm"
                type={showPasswords ? 'text' : 'password'}
                autoComplete="new-password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                disabled={isSubmitting}
                className="w-full px-3 py-2 text-sm bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
              />
            </div>

            {errorMessage && (
              <div
                role="alert"
                className="px-3.5 py-2.5 text-xs text-rose-800 dark:text-rose-200 bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-900 rounded-lg"
              >
                {errorMessage}
              </div>
            )}

            <button
              type="submit"
              disabled={isSubmitting || !strength.valid}
              className="w-full py-2.5 px-4 text-sm font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-lg transition-colors disabled:opacity-50"
            >
              {isSubmitting ? 'Salvando nova senha...' : 'Definir nova senha e entrar'}
            </button>
          </form>
        </div>
      </main>

      <footer className="text-center text-xs text-slate-500 dark:text-slate-400">
        Gerenciador de LXC · Política de senha segura
      </footer>
    </div>
  );
}
