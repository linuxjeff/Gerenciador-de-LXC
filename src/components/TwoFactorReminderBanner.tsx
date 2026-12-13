import { Clock, ShieldAlert } from 'lucide-react';

interface TwoFactorReminderBannerProps {
  isSnoozing: boolean;
  onConfigureNow: () => void;
  onSnoozeThreeDays: () => void;
}

export function TwoFactorReminderBanner({
  isSnoozing,
  onConfigureNow,
  onSnoozeThreeDays,
}: TwoFactorReminderBannerProps) {
  return (
    <section
      aria-label="Recomendação de autenticação em dois fatores"
      className="mb-6 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 sm:px-5"
    >
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div className="flex items-start gap-3.5 min-w-0">
          <div className="w-10 h-10 rounded-lg bg-sky-50 dark:bg-sky-950/60 border border-sky-200 dark:border-sky-900 flex items-center justify-center text-sky-700 dark:text-sky-400 shrink-0 mt-0.5">
            <ShieldAlert className="w-5 h-5" />
          </div>
          <div className="min-w-0">
            <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
              Proteja sua conta com autenticação em dois fatores (2FA)
            </h2>
            <p className="mt-1 text-xs text-slate-600 dark:text-slate-400 leading-relaxed max-w-3xl">
              Além da senha, o 2FA exige um código temporário gerado no seu aplicativo autenticador
              (Google Authenticator, Authy, Bitwarden ou similar). Isso impede acessos indevidos ao
              servidor e aos seus contêineres mesmo que sua senha seja descoberta ou vazada.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap sm:flex-nowrap items-center gap-2 shrink-0 md:pl-2">
          <button
            type="button"
            disabled={isSnoozing}
            onClick={onSnoozeThreeDays}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-300 bg-slate-50 dark:bg-slate-800/80 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg transition-colors disabled:opacity-50 whitespace-nowrap"
          >
            <Clock className="w-3.5 h-3.5" />
            <span>{isSnoozing ? 'Salvando...' : 'Lembrar daqui 3 dias'}</span>
          </button>
          <button
            type="button"
            disabled={isSnoozing}
            onClick={onConfigureNow}
            className="inline-flex items-center justify-center px-3.5 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-lg transition-colors disabled:opacity-50 whitespace-nowrap"
          >
            Configurar 2FA agora
          </button>
        </div>
      </div>
    </section>
  );
}
