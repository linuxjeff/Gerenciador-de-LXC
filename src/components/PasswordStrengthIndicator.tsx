import { Check, Circle } from 'lucide-react';
import { evaluateStrongPassword } from '../utils/passwordPolicy.ts';

interface PasswordStrengthIndicatorProps {
  password: string;
}

export function PasswordStrengthIndicator({ password }: PasswordStrengthIndicatorProps) {
  const result = evaluateStrongPassword(password);

  const barActiveColor =
    result.label === 'Forte'
      ? 'bg-emerald-600 dark:bg-emerald-500'
      : result.label === 'Média'
        ? 'bg-amber-500 dark:bg-amber-400'
        : 'bg-rose-500 dark:bg-rose-400';

  const labelColor =
    !password
      ? 'text-slate-400 dark:text-slate-500'
      : result.label === 'Forte'
        ? 'text-emerald-700 dark:text-emerald-400'
        : result.label === 'Média'
          ? 'text-amber-700 dark:text-amber-400'
          : 'text-rose-700 dark:text-rose-400';

  const requirements = [
    { ok: result.minLength, label: 'Mín. 8 caracteres' },
    { ok: result.hasUpper, label: 'Maiúscula (A–Z)' },
    { ok: result.hasLower, label: 'Minúscula (a–z)' },
    { ok: result.hasDigit, label: 'Número (0–9)' },
    { ok: result.hasSymbol, label: 'Símbolo (!@#$%)' },
  ];

  return (
    <div className="mt-2 space-y-2">
      <div className="flex items-center justify-between gap-2 text-[11px]">
        <span className="text-slate-500 dark:text-slate-400">Força da senha</span>
        <span className={`font-medium ${labelColor}`}>
          {password ? result.label : 'Aguardando'}
        </span>
      </div>

      <div className="grid grid-cols-5 gap-1" aria-hidden="true">
        {[1, 2, 3, 4, 5].map((segment) => (
          <div
            key={segment}
            className={`h-1 rounded-full transition-colors ${
              password && result.score >= segment
                ? barActiveColor
                : 'bg-slate-200 dark:bg-slate-800'
            }`}
          />
        ))}
      </div>

      <ul className="grid grid-cols-2 gap-x-3 gap-y-1 text-[11px]">
        {requirements.map((req) => (
          <li
            key={req.label}
            className={`flex items-center gap-1.5 ${
              req.ok
                ? 'text-emerald-700 dark:text-emerald-400'
                : 'text-slate-500 dark:text-slate-400'
            }`}
          >
            {req.ok ? (
              <Check className="w-3 h-3 shrink-0" />
            ) : (
              <Circle className="w-2.5 h-2.5 shrink-0 opacity-60" />
            )}
            <span>{req.label}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
