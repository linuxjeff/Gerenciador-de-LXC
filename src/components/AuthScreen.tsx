import { Eye, EyeOff, Lock, Moon, Sun } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { lxcClient } from '../services/lxcClient.ts';
import type { AuthSessionResponse } from '../types/lxc.ts';
import { evaluateStrongPassword } from '../utils/passwordPolicy.ts';
import { PasswordStrengthIndicator } from './PasswordStrengthIndicator.tsx';

interface AuthScreenProps {
  needsSetup: boolean;
  envManaged: boolean;
  isDark: boolean;
  onToggleTheme: () => void;
  onAuthenticated: (session: AuthSessionResponse) => void;
}

export function AuthScreen({
  needsSetup,
  envManaged,
  isDark,
  onToggleTheme,
  onAuthenticated,
}: AuthScreenProps) {
  const [username, setUsername] = useState('admin');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setErrorMessage(null);

    const trimmedUser = username.trim();
    if (!trimmedUser) {
      setErrorMessage('Informe o nome de usuário.');
      return;
    }

    if (needsSetup) {
      const check = evaluateStrongPassword(password);
      if (!check.valid) {
        setErrorMessage(check.errorMessage ?? 'A senha deve ser forte (mínimo de 8 caracteres).');
        return;
      }
      if (password !== confirmPassword) {
        setErrorMessage('As senhas digitadas não coincidem.');
        return;
      }
    } else if (!password) {
      setErrorMessage('Informe a senha de acesso.');
      return;
    }

    setIsSubmitting(true);
    try {
      const session = needsSetup
        ? await lxcClient.setupAdmin(trimmedUser, password)
        : await lxcClient.login(trimmedUser, password);
      onAuthenticated(session);
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : 'Não foi possível concluir a autenticação.'
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen flex flex-col justify-between bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 px-4 py-8">
      <div className="flex justify-end max-w-5xl w-full mx-auto">
        <button
          type="button"
          onClick={onToggleTheme}
          className="inline-flex items-center gap-2 px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-300 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800 rounded-lg transition-colors"
        >
          {isDark ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
          <span>{isDark ? 'Modo claro' : 'Modo escuro'}</span>
        </button>
      </div>

      <main className="w-full max-w-md mx-auto my-auto">
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 sm:p-8 shadow-sm">
          <div className="flex items-center gap-3 mb-6">
            <div className="w-10 h-10 rounded-lg bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 flex items-center justify-center text-slate-700 dark:text-slate-200 shrink-0">
              <Lock className="w-4 h-4" />
            </div>
            <div>
              <h1 className="font-display text-lg font-bold tracking-tight text-slate-900 dark:text-slate-100">
                {needsSetup ? 'Configurar Acesso Inicial' : 'Gerenciador de LXC'}
              </h1>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                {needsSetup
                  ? 'Crie o usuário e a senha de administrador deste servidor.'
                  : 'Autentique-se para gerenciar contêineres e recursos do host.'}
              </p>
            </div>
          </div>

          {needsSetup && (
            <div className="mb-5 px-3.5 py-2.5 text-xs text-slate-700 dark:text-slate-300 bg-slate-50 dark:bg-slate-950/60 border border-slate-200 dark:border-slate-800 rounded-lg">
              Este cadastro aparece apenas no primeiro acesso e fica salvo com criptografia scrypt no servidor.
            </div>
          )}

          {!needsSetup && envManaged && (
            <div className="mb-5 px-3.5 py-2.5 text-xs text-slate-600 dark:text-slate-400 bg-slate-50 dark:bg-slate-950/60 border border-slate-200 dark:border-slate-800 rounded-lg">
              Credenciais gerenciadas pelas variáveis de ambiente do servidor.
            </div>
          )}

          <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
            <div>
              <label
                htmlFor="auth-username"
                className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
              >
                Usuário
              </label>
              <input
                id="auth-username"
                type="text"
                autoComplete="username"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="admin"
                disabled={isSubmitting}
                className="w-full px-3 py-2 text-sm bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
              />
            </div>

            <div>
              <label
                htmlFor="auth-password"
                className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
              >
                {needsSetup ? 'Nova senha' : 'Senha'}
              </label>
              <div className="relative">
                <input
                  id="auth-password"
                  type={showPassword ? 'text' : 'password'}
                  autoComplete={needsSetup ? 'new-password' : 'current-password'}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder={
                    needsSetup ? 'Mínimo 8 caracteres (A-z, 0-9 e símbolo)' : 'Digite sua senha'
                  }
                  disabled={isSubmitting}
                  className="w-full pl-3 pr-10 py-2 text-sm bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((prev) => !prev)}
                  aria-label={showPassword ? 'Ocultar senha' : 'Mostrar senha'}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
                >
                  {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
              {needsSetup && <PasswordStrengthIndicator password={password} />}
            </div>

            {needsSetup && (
              <div>
                <label
                  htmlFor="auth-confirm-password"
                  className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                >
                  Confirmar senha
                </label>
                <input
                  id="auth-confirm-password"
                  type={showPassword ? 'text' : 'password'}
                  autoComplete="new-password"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  placeholder="Repita a senha"
                  disabled={isSubmitting}
                  className="w-full px-3 py-2 text-sm bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                />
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

            <button
              type="submit"
              disabled={isSubmitting}
              className="w-full py-2.5 px-4 text-sm font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-lg transition-colors disabled:opacity-50"
            >
              {isSubmitting
                ? 'Validando...'
                : needsSetup
                  ? 'Salvar administrador e entrar'
                  : 'Entrar no painel'}
            </button>
          </form>
        </div>
      </main>

      <footer className="text-center text-xs text-slate-500 dark:text-slate-400">
        Gerenciador de LXC · Acesso autenticado
      </footer>
    </div>
  );
}
