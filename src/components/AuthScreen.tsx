import {
  AlertTriangle,
  ArrowLeft,
  Clock,
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  Moon,
  ShieldCheck,
  Sun,
  X,
} from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { lxcClient, type SessionTerminationNotice } from '../services/lxcClient.ts';
import type { AuthSessionResponse, TwoFactorChallengeResponse } from '../types/lxc.ts';
import { evaluateStrongPassword } from '../utils/passwordPolicy.ts';
import { PasswordStrengthIndicator } from './PasswordStrengthIndicator.tsx';

interface AuthScreenProps {
  needsSetup: boolean;
  envManaged: boolean;
  isDark: boolean;
  sessionNotice?: SessionTerminationNotice | null;
  onDismissSessionNotice?: () => void;
  onToggleTheme: () => void;
  onAuthenticated: (session: AuthSessionResponse) => void;
}

export function AuthScreen({
  needsSetup,
  envManaged,
  isDark,
  sessionNotice,
  onDismissSessionNotice,
  onToggleTheme,
  onAuthenticated,
}: AuthScreenProps) {
  const [username, setUsername] = useState('admin');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const [twoFactorChallenge, setTwoFactorChallenge] =
    useState<TwoFactorChallengeResponse | null>(null);
  const [twoFactorCode, setTwoFactorCode] = useState('');
  const [useBackupCode, setUseBackupCode] = useState(false);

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
      if (needsSetup) {
        const session = await lxcClient.setupAdmin(trimmedUser, password);
        onAuthenticated(session);
        return;
      }

      const result = await lxcClient.login(trimmedUser, password);
      if ('requiresTwoFactor' in result) {
        setTwoFactorChallenge(result);
        setTwoFactorCode('');
        setUseBackupCode(false);
        setPassword('');
        return;
      }
      onAuthenticated(result);
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : 'Não foi possível concluir a autenticação.'
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleVerifyTwoFactor = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!twoFactorChallenge) return;
    setErrorMessage(null);

    const trimmedCode = twoFactorCode.trim();
    if (!trimmedCode) {
      setErrorMessage(
        useBackupCode
          ? 'Informe um dos seus códigos de recuperação (ex.: ABCD-EFGH).'
          : 'Digite o código de 6 dígitos exibido no seu aplicativo autenticador.'
      );
      return;
    }

    setIsSubmitting(true);
    try {
      const session = await lxcClient.verifyTwoFactorLogin(
        twoFactorChallenge.challengeToken,
        trimmedCode
      );
      onAuthenticated(session);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Não foi possível validar o código 2FA.';
      setErrorMessage(message);
      if (message.toLowerCase().includes('faça login novamente')) {
        setTwoFactorChallenge(null);
        setTwoFactorCode('');
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleCancelTwoFactor = () => {
    setTwoFactorChallenge(null);
    setTwoFactorCode('');
    setUseBackupCode(false);
    setErrorMessage(null);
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
          {twoFactorChallenge ? (
            <>
              <div className="flex items-center gap-3 mb-6">
                <div className="w-10 h-10 rounded-lg bg-sky-50 dark:bg-sky-950/60 border border-sky-200 dark:border-sky-900 flex items-center justify-center text-sky-700 dark:text-sky-400 shrink-0">
                  <ShieldCheck className="w-5 h-5" />
                </div>
                <div className="min-w-0">
                  <h1 className="font-display text-lg font-bold tracking-tight text-slate-900 dark:text-slate-100">
                    Verificação em dois fatores
                  </h1>
                  <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                    Conta: <span className="font-mono text-slate-700 dark:text-slate-300">{twoFactorChallenge.username}</span>
                  </p>
                </div>
              </div>

              <p className="text-xs text-slate-600 dark:text-slate-400 mb-5 leading-relaxed">
                {useBackupCode
                  ? 'Digite um dos códigos de recuperação de uso único gerados ao ativar a proteção 2FA.'
                  : 'Abra seu aplicativo autenticador (Google Authenticator, Authy, Bitwarden ou similar) e informe o código de 6 dígitos.'}
              </p>

              <form onSubmit={(e) => void handleVerifyTwoFactor(e)} className="space-y-4">
                <div>
                  <label
                    htmlFor="auth-2fa-code"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                  >
                    {useBackupCode ? 'Código de recuperação' : 'Código de 6 dígitos'}
                  </label>
                  <input
                    id="auth-2fa-code"
                    type="text"
                    autoFocus
                    autoComplete="one-time-code"
                    inputMode={useBackupCode ? 'text' : 'numeric'}
                    maxLength={useBackupCode ? 12 : 8}
                    value={twoFactorCode}
                    onChange={(e) =>
                      setTwoFactorCode(
                        useBackupCode
                          ? e.target.value.toUpperCase()
                          : e.target.value.replace(/[^\d\s-]/g, '')
                      )
                    }
                    placeholder={useBackupCode ? 'XXXX-XXXX' : '000000'}
                    disabled={isSubmitting}
                    className="w-full px-3.5 py-2.5 text-center font-mono text-lg tracking-[0.25em] tabular-nums bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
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
                  disabled={isSubmitting}
                  className="w-full py-2.5 px-4 text-sm font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-lg transition-colors disabled:opacity-50"
                >
                  {isSubmitting ? 'Verificando código...' : 'Confirmar e entrar'}
                </button>

                <div className="pt-2 flex items-center justify-between gap-2 text-xs">
                  <button
                    type="button"
                    disabled={isSubmitting}
                    onClick={handleCancelTwoFactor}
                    className="inline-flex items-center gap-1.5 text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 transition-colors"
                  >
                    <ArrowLeft className="w-3.5 h-3.5" />
                    <span>Voltar ao login</span>
                  </button>

                  <button
                    type="button"
                    disabled={isSubmitting}
                    onClick={() => {
                      setUseBackupCode((prev) => !prev);
                      setTwoFactorCode('');
                      setErrorMessage(null);
                    }}
                    className="inline-flex items-center gap-1.5 font-medium text-sky-700 dark:text-sky-400 hover:underline"
                  >
                    <KeyRound className="w-3.5 h-3.5" />
                    <span>{useBackupCode ? 'Usar código de 6 dígitos' : 'Usar código de recuperação'}</span>
                  </button>
                </div>
              </form>
            </>
          ) : (
            <>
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

              {sessionNotice && !needsSetup && (
                <div
                  role="status"
                  className="mb-5 px-3.5 py-3 text-xs text-amber-900 dark:text-amber-200 bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-900/80 rounded-lg flex items-start gap-2.5"
                >
                  {sessionNotice.code === 'SESSION_IDLE_EXPIRED' ? (
                    <Clock className="w-4 h-4 text-amber-700 dark:text-amber-400 shrink-0 mt-0.5" />
                  ) : (
                    <AlertTriangle className="w-4 h-4 text-amber-700 dark:text-amber-400 shrink-0 mt-0.5" />
                  )}
                  <div className="flex-1 min-w-0">
                    <p className="font-semibold text-amber-950 dark:text-amber-100">
                      {sessionNotice.code === 'SESSION_IDLE_EXPIRED'
                        ? 'Sessão encerrada por inatividade'
                        : sessionNotice.code === 'SESSION_CONCURRENT_LIMIT'
                          ? 'Limite de sessões simultâneas atingido'
                          : 'Sessão encerrada'}
                    </p>
                    <p className="mt-0.5 leading-relaxed text-amber-900/90 dark:text-amber-200/90">
                      {sessionNotice.message}
                    </p>
                  </div>
                  {onDismissSessionNotice && (
                    <button
                      type="button"
                      onClick={onDismissSessionNotice}
                      aria-label="Dispensar aviso"
                      className="p-0.5 text-amber-700 dark:text-amber-400 hover:text-amber-950 dark:hover:text-amber-100 rounded transition-colors shrink-0"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              )}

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
            </>
          )}
        </div>
      </main>

      <footer className="text-center text-xs text-slate-500 dark:text-slate-400">
        Gerenciador de LXC · Acesso autenticado
      </footer>
    </div>
  );
}

