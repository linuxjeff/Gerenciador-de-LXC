import type { ManagedUser } from '../types/lxc.ts';
import { detectPermissionPresetLabel } from './permissions.ts';

export const DEFAULT_SYSTEM_NAME = 'Gerenciador de LXC';
export const MISSING_PASSWORD_PLACEHOLDER =
  '[informe a senha definida ou gere uma nova senha temporária]';

// Ambiguous characters excluded: I, l, 1, O, 0 (and lowercase o to prevent visual confusion with 0/O)
const UPPERCASE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const LOWERCASE_CHARS = 'abcdefghijkmnpqrstuvwxyz';
const DIGIT_CHARS = '23456789';
const SYMBOL_CHARS = '!@#$%&*-+=?';
const ALL_PASSWORD_CHARS = `${UPPERCASE_CHARS}${LOWERCASE_CHARS}${DIGIT_CHARS}${SYMBOL_CHARS}`;

export type TwoFactorEmailState = 'enabled' | 'required' | 'recommended';

export interface WelcomeEmailContent {
  subject: string;
  body: string;
  accessUrl: string;
  twoFactorState: TwoFactorEmailState;
}

function secureRandomInt(maxExclusive: number): number {
  if (maxExclusive <= 1) return 0;
  const cryptoApi = globalThis.crypto;
  if (!cryptoApi || typeof cryptoApi.getRandomValues !== 'function') {
    throw new Error(
      'Gerador criptográfico seguro (crypto.getRandomValues) indisponível neste navegador.'
    );
  }
  const maxUint32 = 0x100000000;
  const unbiasedLimit = Math.floor(maxUint32 / maxExclusive) * maxExclusive;
  const buffer = new Uint32Array(1);
  let candidate = 0;
  do {
    cryptoApi.getRandomValues(buffer);
    candidate = buffer[0];
  } while (candidate >= unbiasedLimit);
  return candidate % maxExclusive;
}

function pickRandomChar(charset: string): string {
  return charset.charAt(secureRandomInt(charset.length));
}

/**
 * Generates a cryptographically secure temporary password using crypto.getRandomValues.
 * - Minimum 12 characters (default 14)
 * - Excludes ambiguous characters (I, l, 1, O, 0, o)
 * - Guarantees uppercase, lowercase, digits and symbols
 * - Shuffled with unbiased Fisher-Yates using crypto.getRandomValues
 */
export function generateTemporaryPassword(length = 14): string {
  const targetLength = Math.max(12, Math.floor(length));
  const chars: string[] = [
    pickRandomChar(UPPERCASE_CHARS),
    pickRandomChar(UPPERCASE_CHARS),
    pickRandomChar(LOWERCASE_CHARS),
    pickRandomChar(LOWERCASE_CHARS),
    pickRandomChar(DIGIT_CHARS),
    pickRandomChar(DIGIT_CHARS),
    pickRandomChar(SYMBOL_CHARS),
    pickRandomChar(SYMBOL_CHARS),
  ];

  while (chars.length < targetLength) {
    chars.push(pickRandomChar(ALL_PASSWORD_CHARS));
  }

  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = secureRandomInt(i + 1);
    const temp = chars[i];
    chars[i] = chars[j];
    chars[j] = temp;
  }

  return chars.join('');
}

export function resolveSystemAccessUrl(activeMdnsUrl?: string | null): string {
  const trimmed = activeMdnsUrl?.trim();
  if (trimmed) {
    return trimmed.replace(/\/+$/, '');
  }
  if (typeof window !== 'undefined' && window.location?.origin) {
    return window.location.origin.replace(/\/+$/, '');
  }
  return 'https://gerenciador-lxc.local';
}

export function resolveTwoFactorEmailState(
  user: Pick<ManagedUser, 'twoFactorEnabled'>,
  twoFactorRequired = false
): TwoFactorEmailState {
  if (user.twoFactorEnabled) return 'enabled';
  if (twoFactorRequired) return 'required';
  return 'recommended';
}

export function buildWelcomeEmailContent(params: {
  user: ManagedUser;
  temporaryPassword?: string | null;
  activeMdnsUrl?: string | null;
  systemName?: string;
  twoFactorRequired?: boolean;
}): WelcomeEmailContent {
  const {
    user,
    temporaryPassword = null,
    activeMdnsUrl = null,
    systemName = DEFAULT_SYSTEM_NAME,
    twoFactorRequired = false,
  } = params;

  const accessUrl = resolveSystemAccessUrl(activeMdnsUrl);
  const greetingName = user.displayName.trim() || user.username;
  const presetLabel = detectPermissionPresetLabel(user.permissions, user.allowedContainers);
  const scopeSuffix =
    user.allowedContainers && user.allowedContainers.length > 0
      ? ` — restrito ao contêiner ${user.allowedContainers.join(', ')}`
      : '';
  const profileDescription = `${presetLabel}${scopeSuffix}`;

  const subject = `Acesso ao Sistema ${systemName} (@${user.username})`;
  const passwordLine = temporaryPassword || MISSING_PASSWORD_PLACEHOLDER;

  const requiresPasswordChange = Boolean(temporaryPassword) || user.mustChangePassword;
  const passwordStep = requiresPasswordChange
    ? 'Acesse o link acima com seu usuário e a senha temporária. No primeiro acesso, o sistema solicitará automaticamente que você defina uma nova senha pessoal forte (mínimo de 8 caracteres, com letras maiúsculas, minúsculas, números e símbolo).'
    : 'Acesse o link acima com seu usuário e senha. Sempre que desejar alterar sua senha, utilize a opção "Alterar senha" (ícone de chave) no menu do usuário na barra lateral.';

  const twoFactorState = resolveTwoFactorEmailState(user, twoFactorRequired);
  let twoFactorStep: string;
  if (twoFactorState === 'enabled') {
    twoFactorStep =
      'Autenticação em dois fatores (2FA): já está ativa para a sua conta. Tenha o aplicativo autenticador em mãos para informar o código de verificação ao fazer login.';
  } else if (twoFactorState === 'required') {
    twoFactorStep =
      'Autenticação em dois fatores (2FA): será obrigatória no seu primeiro acesso. Escaneie o QR Code exibido usando um aplicativo autenticador (Google Authenticator, Authy, Bitwarden ou similar) e guarde os códigos de recuperação em um local seguro.';
  } else {
    twoFactorStep =
      'Autenticação em dois fatores (2FA): recomendamos ativá-la após o primeiro login pelo lembrete do painel ou pelo ícone de escudo no menu do usuário na barra lateral, escaneando o QR Code no seu aplicativo autenticador e salvando os códigos de recuperação em local seguro.';
  }

  const body = [
    `Olá, ${greetingName}!`,
    '',
    `Seu acesso ao sistema ${systemName} está pronto com o perfil "${profileDescription}".`,
    '',
    'DADOS DE ACESSO',
    `- Link do sistema: ${accessUrl}`,
    `- Usuário: ${user.username}`,
    `- Senha temporária: ${passwordLine}`,
    '',
    'PRIMEIROS PASSOS',
    `1. ${passwordStep}`,
    `2. ${twoFactorStep}`,
    '',
    'DICA DE SEGURANÇA',
    'Não compartilhe sua senha com terceiros e apague esta mensagem após concluir o seu primeiro acesso.',
  ].join('\n');

  return {
    subject,
    body,
    accessUrl,
    twoFactorState,
  };
}
