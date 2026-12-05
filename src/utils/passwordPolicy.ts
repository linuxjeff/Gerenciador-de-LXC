export interface PasswordCheckResult {
  valid: boolean;
  minLength: boolean;
  hasUpper: boolean;
  hasLower: boolean;
  hasDigit: boolean;
  hasSymbol: boolean;
  noEdgeWhitespace: boolean;
  score: number; // 0..5
  label: 'Fraca' | 'Média' | 'Forte';
  errorMessage: string | null;
}

export const MIN_STRONG_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_LENGTH = 128;
export const DEFAULT_PASSWORD_MAX_AGE_DAYS = 30;
export const MAX_PASSWORD_MAX_AGE_DAYS = 3650;

export function evaluateStrongPassword(password: string): PasswordCheckResult {
  const minLength =
    password.length >= MIN_STRONG_PASSWORD_LENGTH && password.length <= MAX_PASSWORD_LENGTH;
  const hasUpper = /[A-Z]/.test(password);
  const hasLower = /[a-z]/.test(password);
  const hasDigit = /[0-9]/.test(password);
  const hasSymbol = /[^A-Za-z0-9\s]/.test(password);
  const noEdgeWhitespace = password.length > 0 && password === password.trim() && !/[\r\n\0]/.test(password);

  const checks = [minLength, hasUpper, hasLower, hasDigit, hasSymbol];
  const score = checks.filter(Boolean).length;
  const valid = minLength && hasUpper && hasLower && hasDigit && hasSymbol && noEdgeWhitespace;

  let errorMessage: string | null = null;
  if (!valid) {
    const missing: string[] = [];
    if (!minLength) missing.push(`mínimo de ${MIN_STRONG_PASSWORD_LENGTH} caracteres`);
    if (!hasUpper) missing.push('1 letra maiúscula');
    if (!hasLower) missing.push('1 letra minúscula');
    if (!hasDigit) missing.push('1 número');
    if (!hasSymbol) missing.push('1 símbolo (ex: !@#$%)');
    if (!noEdgeWhitespace) missing.push('sem espaços nas extremidades');
    errorMessage = `A senha deve ser forte: ${missing.join(', ')}.`;
  }

  const label: 'Fraca' | 'Média' | 'Forte' =
    valid ? 'Forte' : score >= 3 ? 'Média' : 'Fraca';

  return {
    valid,
    minLength,
    hasUpper,
    hasLower,
    hasDigit,
    hasSymbol,
    noEdgeWhitespace,
    score,
    label,
    errorMessage,
  };
}

export function normalizePasswordMaxAgeDays(raw: unknown, fallback = DEFAULT_PASSWORD_MAX_AGE_DAYS): number {
  if (raw === null || raw === undefined || raw === '') return fallback;
  const num = Number(raw);
  if (!Number.isFinite(num) || !Number.isInteger(num)) return fallback;
  if (num < 0 || num > MAX_PASSWORD_MAX_AGE_DAYS) return fallback;
  return num;
}

export function computePasswordExpiry(
  passwordChangedAt: string,
  passwordMaxAgeDays: number,
  nowMs = Date.now()
): { expiresAt: string | null; expired: boolean; daysRemaining: number | null } {
  if (!passwordMaxAgeDays || passwordMaxAgeDays <= 0) {
    return { expiresAt: null, expired: false, daysRemaining: null };
  }
  const changedMs = Date.parse(passwordChangedAt);
  const baseMs = Number.isFinite(changedMs) ? changedMs : nowMs;
  const expiresMs = baseMs + passwordMaxAgeDays * 24 * 60 * 60 * 1000;
  const diffMs = expiresMs - nowMs;
  const expired = diffMs <= 0;
  const daysRemaining = expired ? 0 : Math.ceil(diffMs / (24 * 60 * 60 * 1000));
  return {
    expiresAt: new Date(expiresMs).toISOString(),
    expired,
    daysRemaining,
  };
}
