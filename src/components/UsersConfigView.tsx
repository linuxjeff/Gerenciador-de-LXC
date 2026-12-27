import {
  AlertTriangle,
  Box,
  CheckCircle2,
  Clock,
  KeyRound,
  Mail,
  PauseCircle,
  Plus,
  RotateCcw,
  Save,
  Search,
  ShieldCheck,
  ShieldOff,
  SlidersHorizontal,
  Timer,
  Trash2,
  UserCheck,
  UserX,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { lxcClient } from '../services/lxcClient.ts';
import type {
  AuthUser,
  GlobalSessionPolicy,
  LxcContainer,
  ManagedUser,
  PermissionKey,
  UserPermissions,
} from '../types/lxc.ts';
import {
  DEFAULT_PASSWORD_MAX_AGE_DAYS,
  evaluateStrongPassword,
} from '../utils/passwordPolicy.ts';
import {
  ALL_PERMISSION_KEYS,
  EMPTY_PERMISSIONS,
  PERMISSION_GROUPS,
  PERMISSION_PRESETS,
  SINGLE_CONTAINER_OWNER_PERMISSIONS,
  countEnabledPermissions,
  detectPermissionPresetLabel,
  normalizePermissions,
} from '../utils/permissions.ts';
import { generateTemporaryPassword } from '../utils/welcomeEmail.ts';
import { PasswordStrengthIndicator } from './PasswordStrengthIndicator.tsx';
import { WelcomeEmailModal } from './WelcomeEmailModal.tsx';

interface UsersConfigViewProps {
  currentUser: AuthUser;
  containers: LxcContainer[];
  activeMdnsUrl?: string | null;
  sessionTempPasswords: Record<string, string>;
  onStoreSessionPassword: (userId: string, tempPassword: string) => void;
  onClearSessionPassword: (userId: string) => void;
  onSelfUpdated: () => Promise<void>;
}

type StatusFilter = 'ALL' | 'ACTIVE' | 'DISABLED';

function formatDateTime(iso: string): string {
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

const SCOPED_BLOCKED_PERMISSIONS = new Set<PermissionKey>([
  'usersManage',
  'containersCreate',
  'hostTerminal',
  'dockerView',
  'dockerManage',
  'dockerTerminal',
  'dockerConfig',
]);

function formatShortDate(iso: string | null): string {
  if (!iso) return '--';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '--';
  return date.toLocaleDateString('pt-BR');
}

const IDLE_PRESETS = [
  { label: '15 min', value: 15 },
  { label: '30 min', value: 30 },
  { label: '60 min', value: 60 },
  { label: '120 min', value: 120 },
  { label: '240 min', value: 240 },
  { label: 'Desativado', value: 0 },
] as const;

const CONCURRENT_PRESETS = [
  { label: '1', value: 1 },
  { label: '2', value: 2 },
  { label: '3', value: 3 },
  { label: '5', value: 5 },
  { label: '10', value: 10 },
  { label: 'Ilimitado', value: 0 },
] as const;

function formatIdleSummary(minutes: number): string {
  return minutes === 0 ? 'Desativado' : `${minutes} min`;
}

function formatConcurrentSummary(max: number): string {
  return max === 0 ? 'Ilimitado' : `Máx. ${max}x`;
}

function parseIdleInput(raw: string): number | null {
  if (raw.trim() === '') return null;
  const num = Number(raw);
  if (!Number.isInteger(num)) return null;
  if (num === 0 || (num >= 5 && num <= 720)) return num;
  return null;
}

function parseConcurrentInput(raw: string): number | null {
  if (raw.trim() === '') return null;
  const num = Number(raw);
  if (!Number.isInteger(num)) return null;
  if (num === 0 || (num >= 1 && num <= 20)) return num;
  return null;
}

export function UsersConfigView({
  currentUser,
  containers,
  activeMdnsUrl = null,
  sessionTempPasswords,
  onStoreSessionPassword,
  onClearSessionPassword,
  onSelfUpdated,
}: UsersConfigViewProps) {
  const isGlobalAdmin = currentUser.permissions.usersManage && currentUser.allowedContainers === null;

  const [users, setUsers] = useState<ManagedUser[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [feedbackMessage, setFeedbackMessage] = useState<string | null>(null);

  // Global Session Policy state
  const [globalPolicy, setGlobalPolicy] = useState<GlobalSessionPolicy | null>(null);
  const [customOverridesCount, setCustomOverridesCount] = useState(0);
  const [globalIdleInput, setGlobalIdleInput] = useState('60');
  const [globalConcurrentInput, setGlobalConcurrentInput] = useState('3');
  const [isSavingGlobalPolicy, setIsSavingGlobalPolicy] = useState(false);
  const [globalPolicyError, setGlobalPolicyError] = useState<string | null>(null);

  // Individual User Session Policy Modal state
  const [sessionModalUser, setSessionModalUser] = useState<ManagedUser | null>(null);
  const [userIdleMode, setUserIdleMode] = useState<'global' | 'custom'>('global');
  const [userIdleInput, setUserIdleInput] = useState('60');
  const [userConcurrentMode, setUserConcurrentMode] = useState<'global' | 'custom'>('global');
  const [userConcurrentInput, setUserConcurrentInput] = useState('3');
  const [userSessionError, setUserSessionError] = useState<string | null>(null);
  const [isSavingUserSession, setIsSavingUserSession] = useState(false);
  const [confirmResetUserSession, setConfirmResetUserSession] = useState(false);

  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('ALL');

  // Create / Edit modal state
  const [editorMode, setEditorMode] = useState<'create' | 'edit' | null>(null);
  const [editingUser, setEditingUser] = useState<ManagedUser | null>(null);
  const [formUsername, setFormUsername] = useState('');
  const [formDisplayName, setFormDisplayName] = useState('');
  const [formPassword, setFormPassword] = useState('');
  const [formEnabled, setFormEnabled] = useState(true);
  const [formScopeMode, setFormScopeMode] = useState<'all' | 'single'>('all');
  const [formScopedContainer, setFormScopedContainer] = useState('');
  const [formMustChangePassword, setFormMustChangePassword] = useState(true);
  const [formPasswordMaxAgeDays, setFormPasswordMaxAgeDays] = useState(
    String(DEFAULT_PASSWORD_MAX_AGE_DAYS)
  );
  const [formPermissions, setFormPermissions] = useState<UserPermissions>({
    ...PERMISSION_PRESETS[1].permissions,
  });
  const [formError, setFormError] = useState<string | null>(null);
  const [isSavingUser, setIsSavingUser] = useState(false);

  // Reset password modal state
  const [resetTarget, setResetTarget] = useState<ManagedUser | null>(null);
  const [resetPassword, setResetPassword] = useState('');
  const [resetConfirm, setResetConfirm] = useState('');
  const [resetRequireChange, setResetRequireChange] = useState(true);
  const [resetError, setResetError] = useState<string | null>(null);
  const [isResettingPassword, setIsResettingPassword] = useState(false);

  // Inline delete / 2FA reset confirmation & busy state
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [confirmReset2faId, setConfirmReset2faId] = useState<string | null>(null);
  const [busyUserId, setBusyUserId] = useState<string | null>(null);

  // Welcome email modal state & active mDNS URL resolution
  const [welcomeEmailUserId, setWelcomeEmailUserId] = useState<string | null>(null);
  const [isGeneratingEmailPassword, setIsGeneratingEmailPassword] = useState(false);
  const [welcomeEmailGenerateError, setWelcomeEmailGenerateError] = useState<string | null>(null);
  const [discoveredMdnsUrl, setDiscoveredMdnsUrl] = useState<string | null>(activeMdnsUrl);

  useEffect(() => {
    if (activeMdnsUrl) {
      setDiscoveredMdnsUrl(activeMdnsUrl);
    }
  }, [activeMdnsUrl]);

  useEffect(() => {
    if (activeMdnsUrl || !currentUser.permissions.hostView) return;
    let cancelled = false;
    void lxcClient
      .getHostMetrics(true)
      .then((metrics) => {
        if (!cancelled && metrics.mdns?.active && metrics.mdns.url) {
          setDiscoveredMdnsUrl(metrics.mdns.url);
        }
      })
      .catch(() => {
        // Fallback to window.location.origin inside welcome email builder
      });
    return () => {
      cancelled = true;
    };
  }, [activeMdnsUrl, currentUser.permissions.hostView]);

  const loadUsers = useCallback(async () => {
    setIsLoading(true);
    setErrorMessage(null);
    try {
      const [list, policyOverview] = await Promise.all([
        lxcClient.listUsers(),
        lxcClient.getSessionPolicy(),
      ]);
      setUsers(list);
      setGlobalPolicy(policyOverview.globalPolicy);
      setCustomOverridesCount(policyOverview.customOverridesCount);
      setGlobalIdleInput(String(policyOverview.globalPolicy.sessionIdleTimeoutMinutes));
      setGlobalConcurrentInput(String(policyOverview.globalPolicy.maxConcurrentSessions));
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : 'Não foi possível carregar os usuários.'
      );
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadUsers();
  }, [loadUsers]);

  const handleSaveGlobalSessionPolicy = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!isGlobalAdmin) return;
    setGlobalPolicyError(null);
    setFeedbackMessage(null);

    const parsedIdle = parseIdleInput(globalIdleInput);
    if (parsedIdle === null) {
      setGlobalPolicyError(
        'O tempo de inatividade deve ser 0 (desativado) ou um inteiro entre 5 e 720 minutos.'
      );
      return;
    }

    const parsedConcurrent = parseConcurrentInput(globalConcurrentInput);
    if (parsedConcurrent === null) {
      setGlobalPolicyError(
        'O limite de sessões simultâneas deve ser 0 (ilimitado) ou um inteiro entre 1 e 20.'
      );
      return;
    }

    setIsSavingGlobalPolicy(true);
    try {
      const result = await lxcClient.updateGlobalSessionPolicy({
        sessionIdleTimeoutMinutes: parsedIdle,
        maxConcurrentSessions: parsedConcurrent,
      });
      setGlobalPolicy(result.globalPolicy);
      setCustomOverridesCount(result.customOverridesCount);
      setGlobalIdleInput(String(result.globalPolicy.sessionIdleTimeoutMinutes));
      setGlobalConcurrentInput(String(result.globalPolicy.maxConcurrentSessions));

      const refreshedUsers = await lxcClient.listUsers();
      setUsers(refreshedUsers);
      await onSelfUpdated();

      const terminatedNote =
        result.terminatedSessionsCount > 0
          ? ` ${result.terminatedSessionsCount} ${
              result.terminatedSessionsCount === 1
                ? 'sessão excedente/inativa foi encerrada'
                : 'sessões excedentes/inativas foram encerradas'
            } imediatamente.`
          : '';
      setFeedbackMessage(`Política global de sessão atualizada com sucesso.${terminatedNote}`);
    } catch (error) {
      setGlobalPolicyError(
        error instanceof Error ? error.message : 'Erro ao salvar política global de sessão.'
      );
    } finally {
      setIsSavingGlobalPolicy(false);
    }
  };

  const openSessionModal = (user: ManagedUser) => {
    if (!isGlobalAdmin || user.envManaged) return;
    const defaultIdle = globalPolicy?.sessionIdleTimeoutMinutes ?? 60;
    const defaultConcurrent = globalPolicy?.maxConcurrentSessions ?? 3;
    setSessionModalUser(user);
    setUserIdleMode(user.sessionIdleTimeoutMinutes !== null ? 'custom' : 'global');
    setUserIdleInput(
      String(user.sessionIdleTimeoutMinutes !== null ? user.sessionIdleTimeoutMinutes : defaultIdle)
    );
    setUserConcurrentMode(user.maxConcurrentSessions !== null ? 'custom' : 'global');
    setUserConcurrentInput(
      String(
        user.maxConcurrentSessions !== null ? user.maxConcurrentSessions : defaultConcurrent
      )
    );
    setUserSessionError(null);
    setConfirmResetUserSession(false);
  };

  const closeSessionModal = () => {
    if (isSavingUserSession) return;
    setSessionModalUser(null);
    setUserSessionError(null);
    setConfirmResetUserSession(false);
  };

  const persistUserSessionPolicy = async (
    target: ManagedUser,
    nextIdle: number | null,
    nextConcurrent: number | null
  ) => {
    setIsSavingUserSession(true);
    setUserSessionError(null);
    setFeedbackMessage(null);
    try {
      const result = await lxcClient.updateUserSessionPolicy(target.id, {
        sessionIdleTimeoutMinutes: nextIdle,
        maxConcurrentSessions: nextConcurrent,
      });
      setUsers((prev) => prev.map((u) => (u.id === result.user.id ? result.user : u)));
      setCustomOverridesCount(result.customOverridesCount);
      if (result.user.id === currentUser.id) {
        await onSelfUpdated();
      }
      const isBackToGlobal = nextIdle === null && nextConcurrent === null;
      const terminatedNote =
        result.terminatedSessionsCount > 0
          ? ` ${result.terminatedSessionsCount} ${
              result.terminatedSessionsCount === 1
                ? 'sessão antiga foi encerrada'
                : 'sessões antigas foram encerradas'
            }.`
          : '';
      setFeedbackMessage(
        isBackToGlobal
          ? `"${target.username}" voltou a seguir o padrão global de sessão.${terminatedNote}`
          : `Regra de sessão de "${target.username}" atualizada.${terminatedNote}`
      );
      setSessionModalUser(null);
      setConfirmResetUserSession(false);
    } catch (error) {
      setUserSessionError(
        error instanceof Error ? error.message : 'Erro ao atualizar regra individual de sessão.'
      );
    } finally {
      setIsSavingUserSession(false);
    }
  };

  const handleSaveUserSessionPolicy = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!sessionModalUser) return;
    setUserSessionError(null);

    let nextIdle: number | null = null;
    if (userIdleMode === 'custom') {
      const parsed = parseIdleInput(userIdleInput);
      if (parsed === null) {
        setUserSessionError(
          'O tempo de inatividade deve ser 0 (desativado) ou um inteiro entre 5 e 720 minutos.'
        );
        return;
      }
      nextIdle = parsed;
    }

    let nextConcurrent: number | null = null;
    if (userConcurrentMode === 'custom') {
      const parsed = parseConcurrentInput(userConcurrentInput);
      if (parsed === null) {
        setUserSessionError(
          'O limite de sessões simultâneas deve ser 0 (ilimitado) ou um inteiro entre 1 e 20.'
        );
        return;
      }
      nextConcurrent = parsed;
    }

    await persistUserSessionPolicy(sessionModalUser, nextIdle, nextConcurrent);
  };

  const sanitizeForScope = (perms: UserPermissions, scopeMode: 'all' | 'single'): UserPermissions => {
    if (scopeMode !== 'single') return perms;
    return {
      ...perms,
      usersManage: false,
      containersCreate: false,
      hostTerminal: false,
      dockerView: false,
      dockerManage: false,
      dockerTerminal: false,
      dockerConfig: false,
    };
  };

  const openCreateModal = () => {
    setEditorMode('create');
    setEditingUser(null);
    setFormUsername('');
    setFormDisplayName('');
    setFormPassword('');
    setFormEnabled(true);
    setFormScopeMode('all');
    setFormScopedContainer(containers[0]?.name ?? '');
    setFormMustChangePassword(true);
    setFormPasswordMaxAgeDays(String(DEFAULT_PASSWORD_MAX_AGE_DAYS));
    setFormPermissions({ ...PERMISSION_PRESETS[1].permissions });
    setFormError(null);
  };

  const openEditModal = (user: ManagedUser) => {
    const isScoped = Boolean(user.allowedContainers && user.allowedContainers.length > 0);
    setEditorMode('edit');
    setEditingUser(user);
    setFormUsername(user.username);
    setFormDisplayName(user.displayName);
    setFormPassword('');
    setFormEnabled(user.enabled);
    setFormScopeMode(isScoped ? 'single' : 'all');
    setFormScopedContainer(user.allowedContainers?.[0] ?? containers[0]?.name ?? '');
    setFormMustChangePassword(user.mustChangePassword);
    setFormPasswordMaxAgeDays(String(user.passwordMaxAgeDays));
    setFormPermissions({ ...user.permissions });
    setFormError(null);
  };

  const closeEditor = () => {
    if (isSavingUser) return;
    setEditorMode(null);
    setEditingUser(null);
    setFormError(null);
  };

  const handleScopeModeChange = (nextMode: 'all' | 'single') => {
    setFormScopeMode(nextMode);
    if (nextMode === 'single') {
      if (!formScopedContainer && containers[0]?.name) {
        setFormScopedContainer(containers[0].name);
      }
      setFormPermissions((prev) => sanitizeForScope(prev, 'single'));
    }
  };

  const togglePermission = (key: PermissionKey) => {
    if (formScopeMode === 'single' && SCOPED_BLOCKED_PERMISSIONS.has(key)) {
      return;
    }
    setFormPermissions((prev) => {
      const nextValue = !prev[key];
      const draft: UserPermissions = { ...prev, [key]: nextValue };

      // When unchecking a parent view permission, also clear dependent write/action flags
      if (!nextValue && key === 'containersView') {
        draft.containersCreate = false;
        draft.containersPower = false;
        draft.containersConfig = false;
        draft.containersDelete = false;
        draft.containersLogs = false;
        draft.containersTerminal = false;
      }
      if (!nextValue && key === 'hostView') {
        draft.hostTerminal = false;
      }
      if (!nextValue && key === 'filesRead') {
        draft.filesWrite = false;
      }
      if (!nextValue && key === 'firewallView') {
        draft.firewallManage = false;
      }
      if (!nextValue && key === 'dockerView') {
        draft.dockerManage = false;
        draft.dockerTerminal = false;
        draft.dockerConfig = false;
      }

      return sanitizeForScope(normalizePermissions(draft, EMPTY_PERMISSIONS), formScopeMode);
    });
  };

  const toggleGroupPermissions = (keys: PermissionKey[], enable: boolean) => {
    setFormPermissions((prev) => {
      const draft: UserPermissions = { ...prev };
      for (const key of keys) {
        if (formScopeMode === 'single' && SCOPED_BLOCKED_PERMISSIONS.has(key)) {
          draft[key] = false;
        } else {
          draft[key] = enable;
        }
      }
      return sanitizeForScope(normalizePermissions(draft, EMPTY_PERMISSIONS), formScopeMode);
    });
  };

  const handleSaveUser = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setFormError(null);
    setFeedbackMessage(null);

    const parsedMaxAge = Number(formPasswordMaxAgeDays);
    if (
      formPasswordMaxAgeDays.trim() === '' ||
      !Number.isInteger(parsedMaxAge) ||
      parsedMaxAge < 0 ||
      parsedMaxAge > 3650
    ) {
      setFormError('A validade da senha deve ser um número inteiro entre 0 (sem expiração) e 3650 dias.');
      return;
    }

    if (formScopeMode === 'single' && !formScopedContainer.trim()) {
      setFormError('Selecione o contêiner específico que este usuário poderá gerenciar.');
      return;
    }

    if (editorMode === 'create') {
      const check = evaluateStrongPassword(formPassword);
      if (!check.valid) {
        setFormError(check.errorMessage ?? 'A senha inicial deve ser forte (mínimo de 8 caracteres).');
        return;
      }
    }

    const allowedContainers =
      formScopeMode === 'single' ? [formScopedContainer.trim()] : null;
    const effectivePermissions = sanitizeForScope(formPermissions, formScopeMode);

    setIsSavingUser(true);
    try {
      if (editorMode === 'create') {
        const initialPassword = formPassword;
        const created = await lxcClient.createUser({
          username: formUsername.trim(),
          displayName: formDisplayName.trim() || formUsername.trim(),
          password: initialPassword,
          enabled: formEnabled,
          permissions: effectivePermissions,
          allowedContainers,
          mustChangePassword: formMustChangePassword,
          passwordMaxAgeDays: parsedMaxAge,
        });
        setUsers((prev) => [...prev, created]);
        onStoreSessionPassword(created.id, initialPassword);
        setFormPassword('');
        setFeedbackMessage(`Usuário "${created.username}" criado com sucesso.`);
        setWelcomeEmailGenerateError(null);
        setWelcomeEmailUserId(created.id);
      } else if (editorMode === 'edit' && editingUser) {
        const updated = await lxcClient.updateUser(editingUser.id, {
          displayName: formDisplayName.trim() || editingUser.username,
          enabled: formEnabled,
          permissions: effectivePermissions,
          allowedContainers,
          mustChangePassword: formMustChangePassword,
          passwordMaxAgeDays: parsedMaxAge,
        });
        setUsers((prev) => prev.map((u) => (u.id === updated.id ? updated : u)));
        if (updated.id === currentUser.id) {
          await onSelfUpdated();
        }
        setFeedbackMessage(`Configurações de "${updated.username}" atualizadas.`);
      }
      setEditorMode(null);
      setEditingUser(null);
    } catch (error) {
      setFormError(error instanceof Error ? error.message : 'Erro ao salvar usuário.');
    } finally {
      setIsSavingUser(false);
    }
  };

  const handleToggleEnabled = async (user: ManagedUser) => {
    setBusyUserId(user.id);
    setErrorMessage(null);
    setFeedbackMessage(null);
    try {
      const updated = await lxcClient.updateUser(user.id, { enabled: !user.enabled });
      setUsers((prev) => prev.map((u) => (u.id === updated.id ? updated : u)));
      setFeedbackMessage(
        updated.enabled
          ? `Conta "${updated.username}" reativada.`
          : `Conta "${updated.username}" desativada e sessões revogadas.`
      );
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : 'Erro ao alterar estado da conta.');
    } finally {
      setBusyUserId(null);
    }
  };

  const handleDeleteUser = async (user: ManagedUser) => {
    setBusyUserId(user.id);
    setErrorMessage(null);
    setFeedbackMessage(null);
    try {
      await lxcClient.deleteUser(user.id);
      setUsers((prev) => prev.filter((u) => u.id !== user.id));
      onClearSessionPassword(user.id);
      setWelcomeEmailUserId((prev) => (prev === user.id ? null : prev));
      setConfirmDeleteId(null);
      setFeedbackMessage(`Usuário "${user.username}" removido.`);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : 'Erro ao remover usuário.');
    } finally {
      setBusyUserId(null);
    }
  };

  const handleResetUserTwoFactor = async (user: ManagedUser) => {
    setBusyUserId(user.id);
    setErrorMessage(null);
    setFeedbackMessage(null);
    try {
      const updated = await lxcClient.resetUserTwoFactor(user.id);
      setUsers((prev) => prev.map((u) => (u.id === updated.id ? updated : u)));
      setConfirmReset2faId(null);
      if (updated.id === currentUser.id) {
        await onSelfUpdated();
      }
      setFeedbackMessage(
        `Autenticação em dois fatores (2FA) de "${updated.username}" foi desativada e as sessões anteriores foram invalidadas.`
      );
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : 'Erro ao resetar 2FA do usuário.');
    } finally {
      setBusyUserId(null);
    }
  };

  const handleResetPasswordSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!resetTarget) return;
    setResetError(null);

    const check = evaluateStrongPassword(resetPassword);
    if (!check.valid) {
      setResetError(check.errorMessage ?? 'A nova senha deve ser forte (mínimo de 8 caracteres).');
      return;
    }
    if (resetPassword !== resetConfirm) {
      setResetError('A confirmação da senha não coincide.');
      return;
    }

    setIsResettingPassword(true);
    try {
      const nextPassword = resetPassword;
      const updated = await lxcClient.resetUserPassword(
        resetTarget.id,
        nextPassword,
        resetRequireChange
      );
      setUsers((prev) => prev.map((u) => (u.id === updated.id ? updated : u)));
      onStoreSessionPassword(updated.id, nextPassword);
      setFeedbackMessage(
        `Senha de "${updated.username}" redefinida. Sessões anteriores foram invalidadas.`
      );
      setResetTarget(null);
      setResetPassword('');
      setResetConfirm('');
      setResetRequireChange(true);
      setWelcomeEmailGenerateError(null);
      setWelcomeEmailUserId(updated.id);
    } catch (error) {
      setResetError(error instanceof Error ? error.message : 'Erro ao redefinir senha.');
    } finally {
      setIsResettingPassword(false);
    }
  };

  const welcomeEmailUser = useMemo(
    () => (welcomeEmailUserId ? users.find((u) => u.id === welcomeEmailUserId) ?? null : null),
    [users, welcomeEmailUserId]
  );

  const openWelcomeEmailModal = (user: ManagedUser) => {
    setWelcomeEmailGenerateError(null);
    setWelcomeEmailUserId(user.id);
  };

  const handleGenerateTempPasswordInModal = async () => {
    if (!welcomeEmailUser || welcomeEmailUser.id === currentUser.id || welcomeEmailUser.envManaged) {
      return;
    }
    setIsGeneratingEmailPassword(true);
    setWelcomeEmailGenerateError(null);
    setFeedbackMessage(null);
    try {
      const generatedPassword = generateTemporaryPassword(14);
      const updated = await lxcClient.resetUserPassword(
        welcomeEmailUser.id,
        generatedPassword,
        true
      );
      setUsers((prev) => prev.map((u) => (u.id === updated.id ? updated : u)));
      onStoreSessionPassword(updated.id, generatedPassword);
      setFeedbackMessage(
        `Nova senha temporária gerada para "${updated.username}" com troca obrigatória no próximo login.`
      );
    } catch (error) {
      setWelcomeEmailGenerateError(
        error instanceof Error
          ? error.message
          : 'Não foi possível gerar uma nova senha temporária.'
      );
    } finally {
      setIsGeneratingEmailPassword(false);
    }
  };

  const filteredUsers = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return users.filter((u) => {
      if (statusFilter === 'ACTIVE' && !u.enabled) return false;
      if (statusFilter === 'DISABLED' && u.enabled) return false;
      if (!q) return true;
      return (
        u.username.toLowerCase().includes(q) ||
        u.displayName.toLowerCase().includes(q) ||
        detectPermissionPresetLabel(u.permissions, u.allowedContainers).toLowerCase().includes(q) ||
        (u.allowedContainers ?? []).some((c) => c.toLowerCase().includes(q))
      );
    });
  }, [users, searchQuery, statusFilter]);

  const stats = useMemo(() => {
    const total = users.length;
    const active = users.filter((u) => u.enabled).length;
    const admins = users.filter(
      (u) => u.enabled && u.permissions.usersManage && u.allowedContainers === null
    ).length;
    const withTwoFactor = users.filter((u) => u.twoFactorEnabled).length;
    return { total, active, admins, withTwoFactor };
  }, [users]);

  const containerSelectOptions = useMemo(() => {
    const names = new Set(containers.map((c) => c.name));
    if (formScopedContainer && !names.has(formScopedContainer)) {
      names.add(formScopedContainer);
    }
    return Array.from(names);
  }, [containers, formScopedContainer]);

  const activePermissionCount = countEnabledPermissions(formPermissions);

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-100">
            Usuários e Permissões
          </h1>
          <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
            Crie contas individuais e defina exatamente quais ações cada operador pode executar no painel.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-6">
          <div className="flex items-center gap-5 text-sm">
            <div>
              <span className="text-slate-500 dark:text-slate-400">Total </span>
              <span className="font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100">
                {stats.total}
              </span>
            </div>
            <div>
              <span className="text-slate-500 dark:text-slate-400">Ativos </span>
              <span className="font-mono tabular-nums font-semibold text-emerald-700 dark:text-emerald-400">
                {stats.active}
              </span>
            </div>
            <div>
              <span className="text-slate-500 dark:text-slate-400">Admins </span>
              <span className="font-mono tabular-nums font-semibold text-sky-700 dark:text-sky-400">
                {stats.admins}
              </span>
            </div>
            <div>
              <span className="text-slate-500 dark:text-slate-400">Com 2FA </span>
              <span className="font-mono tabular-nums font-semibold text-emerald-700 dark:text-emerald-400">
                {stats.withTwoFactor}
              </span>
            </div>
          </div>

          <button
            type="button"
            onClick={openCreateModal}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-lg transition-colors whitespace-nowrap shrink-0"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Novo Usuário</span>
          </button>
        </div>
      </div>

      {/* Global Session & Inactivity Policy Card */}
      <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5">
        <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3 pb-4 border-b border-slate-200 dark:border-slate-800">
          <div className="flex items-start gap-3">
            <div className="w-9 h-9 rounded-lg bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 flex items-center justify-center text-slate-700 dark:text-slate-200 shrink-0 mt-0.5">
              <Timer className="w-4 h-4" />
            </div>
            <div>
              <h2 className="font-display text-base font-bold text-slate-900 dark:text-slate-100">
                Controle de Sessão e Inatividade (Padrão Global)
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                Regras aplicadas automaticamente a todas as contas sem personalização individual.
              </p>
            </div>
          </div>

          <div className="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums whitespace-nowrap self-start sm:self-center">
            {customOverridesCount === 0
              ? 'Todos no padrão global'
              : customOverridesCount === 1
                ? '1 usuário com regra individual'
                : `${customOverridesCount} usuários com regra individual`}
          </div>
        </div>

        <form onSubmit={(e) => void handleSaveGlobalSessionPolicy(e)} className="pt-4 space-y-4">
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
            {/* Global Idle Timeout */}
            <div className="space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="global-idle-timeout"
                  className="text-xs font-semibold text-slate-700 dark:text-slate-200"
                >
                  Tempo de inatividade para encerrar sessão
                </label>
                <span className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                  {parseIdleInput(globalIdleInput) !== null
                    ? formatIdleSummary(parseIdleInput(globalIdleInput)!)
                    : 'Valor inválido'}
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {IDLE_PRESETS.map((preset) => {
                  const selected = Number(globalIdleInput) === preset.value && globalIdleInput.trim() !== '';
                  return (
                    <button
                      key={preset.value}
                      type="button"
                      disabled={!isGlobalAdmin || isSavingGlobalPolicy}
                      onClick={() => {
                        setGlobalIdleInput(String(preset.value));
                        setGlobalPolicyError(null);
                      }}
                      className={`px-2.5 py-1 text-xs font-medium rounded-md border transition-colors whitespace-nowrap disabled:opacity-50 ${
                        selected
                          ? 'bg-slate-900 text-white border-slate-900 dark:bg-sky-600 dark:border-sky-600'
                          : 'bg-white dark:bg-slate-950 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800'
                      }`}
                    >
                      {preset.label}
                    </button>
                  );
                })}
              </div>

              <div className="flex items-center gap-2.5">
                <input
                  id="global-idle-timeout"
                  type="number"
                  min={0}
                  max={720}
                  step={1}
                  disabled={!isGlobalAdmin || isSavingGlobalPolicy}
                  value={globalIdleInput}
                  onChange={(e) => {
                    setGlobalIdleInput(e.target.value);
                    setGlobalPolicyError(null);
                  }}
                  className="w-28 px-3 py-1.5 text-sm font-mono tabular-nums bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600 disabled:opacity-50"
                />
                <span className="text-xs text-slate-500 dark:text-slate-400">
                  0 = desativado (mantém validade máxima de 12h) · ou entre 5 e 720 min
                </span>
              </div>
            </div>

            {/* Global Concurrent Sessions */}
            <div className="space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="global-max-concurrent"
                  className="text-xs font-semibold text-slate-700 dark:text-slate-200"
                >
                  Máximo de sessões simultâneas por usuário
                </label>
                <span className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                  {parseConcurrentInput(globalConcurrentInput) !== null
                    ? formatConcurrentSummary(parseConcurrentInput(globalConcurrentInput)!)
                    : 'Valor inválido'}
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {CONCURRENT_PRESETS.map((preset) => {
                  const selected =
                    Number(globalConcurrentInput) === preset.value &&
                    globalConcurrentInput.trim() !== '';
                  return (
                    <button
                      key={preset.value}
                      type="button"
                      disabled={!isGlobalAdmin || isSavingGlobalPolicy}
                      onClick={() => {
                        setGlobalConcurrentInput(String(preset.value));
                        setGlobalPolicyError(null);
                      }}
                      className={`px-2.5 py-1 text-xs font-medium rounded-md border transition-colors whitespace-nowrap disabled:opacity-50 ${
                        selected
                          ? 'bg-slate-900 text-white border-slate-900 dark:bg-sky-600 dark:border-sky-600'
                          : 'bg-white dark:bg-slate-950 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800'
                      }`}
                    >
                      {preset.label}
                    </button>
                  );
                })}
              </div>

              <div className="flex items-center gap-2.5">
                <input
                  id="global-max-concurrent"
                  type="number"
                  min={0}
                  max={20}
                  step={1}
                  disabled={!isGlobalAdmin || isSavingGlobalPolicy}
                  value={globalConcurrentInput}
                  onChange={(e) => {
                    setGlobalConcurrentInput(e.target.value);
                    setGlobalPolicyError(null);
                  }}
                  className="w-28 px-3 py-1.5 text-sm font-mono tabular-nums bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600 disabled:opacity-50"
                />
                <span className="text-xs text-slate-500 dark:text-slate-400">
                  0 = ilimitado · ou entre 1 e 20 sessões simultâneas (encerra as mais antigas)
                </span>
              </div>
            </div>
          </div>

          {globalPolicyError && (
            <div className="px-3.5 py-2.5 text-xs text-rose-800 dark:text-rose-200 bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-900 rounded-lg">
              {globalPolicyError}
            </div>
          )}

          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-3 border-t border-slate-200 dark:border-slate-800">
            <p className="text-xs text-slate-500 dark:text-slate-400">
              {globalPolicy?.updatedBy
                ? `Última alteração por ${globalPolicy.updatedBy} em ${formatDateTime(globalPolicy.updatedAt)}.`
                : 'Alterações são aplicadas imediatamente em todas as sessões ativas.'}
            </p>
            {isGlobalAdmin && (
              <button
                type="submit"
                disabled={
                  isSavingGlobalPolicy ||
                  (globalPolicy !== null &&
                    String(globalPolicy.sessionIdleTimeoutMinutes) === globalIdleInput.trim() &&
                    String(globalPolicy.maxConcurrentSessions) === globalConcurrentInput.trim())
                }
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-lg transition-colors whitespace-nowrap disabled:opacity-50 self-start sm:self-auto"
              >
                <Save className="w-3.5 h-3.5" />
                <span>{isSavingGlobalPolicy ? 'Aplicando...' : 'Salvar padrão global'}</span>
              </button>
            )}
          </div>
        </form>
      </section>

      {/* Filter Toolbar */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="relative flex-1 max-w-sm">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Buscar por login, nome ou perfil..."
            aria-label="Buscar usuários"
            className="w-full pl-9 pr-3 py-2 text-sm bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
          />
        </div>

        <div
          role="group"
          aria-label="Filtrar usuários por estado"
          className="inline-flex items-center gap-1 p-1 bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg self-start"
        >
          {(
            [
              { id: 'ALL', label: 'Todos' },
              { id: 'ACTIVE', label: 'Ativos' },
              { id: 'DISABLED', label: 'Desativados' },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setStatusFilter(tab.id)}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                statusFilter === tab.id
                  ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {feedbackMessage && (
        <div className="flex items-center justify-between gap-4 px-4 py-3 text-sm text-emerald-800 dark:text-emerald-200 bg-emerald-50 dark:bg-emerald-950/60 border border-emerald-200 dark:border-emerald-900 rounded-lg">
          <span>{feedbackMessage}</span>
          <button
            type="button"
            onClick={() => setFeedbackMessage(null)}
            aria-label="Fechar aviso"
            className="text-emerald-700 dark:text-emerald-300 hover:opacity-75"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {errorMessage && (
        <div className="flex items-center justify-between gap-4 px-4 py-3 text-sm text-rose-800 dark:text-rose-200 bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-900 rounded-lg">
          <span>{errorMessage}</span>
          <button
            type="button"
            onClick={() => void loadUsers()}
            className="text-xs font-semibold underline whitespace-nowrap"
          >
            Recarregar
          </button>
        </div>
      )}

      {/* Users Table */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
        {isLoading ? (
          <div className="divide-y divide-slate-200 dark:divide-slate-800">
            {[0, 1, 2].map((row) => (
              <div key={row} className="px-4 h-14 flex items-center justify-between animate-pulse">
                <div className="flex items-center gap-6">
                  <div className="h-3.5 w-32 rounded bg-slate-200 dark:bg-slate-800" />
                  <div className="h-3.5 w-40 rounded bg-slate-100 dark:bg-slate-800/70" />
                </div>
                <div className="h-7 w-28 rounded bg-slate-100 dark:bg-slate-800/70" />
              </div>
            ))}
          </div>
        ) : filteredUsers.length === 0 ? (
          <div className="px-6 py-12 text-center">
            <h2 className="font-display text-base font-semibold text-slate-900 dark:text-slate-100">
              Nenhum usuário encontrado
            </h2>
            <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
              Ajuste o filtro ou cadastre uma nova conta com permissões sob medida.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-900/80 text-xs font-medium text-slate-500 dark:text-slate-400">
                  <th scope="col" className="py-3 pl-4 pr-3 whitespace-nowrap">
                    Usuário
                  </th>
                  <th scope="col" className="py-3 px-3 whitespace-nowrap">
                    Escopo e Permissões
                  </th>
                  <th scope="col" className="hidden md:table-cell py-3 px-3 whitespace-nowrap">
                    Política de Senha
                  </th>
                  <th scope="col" className="py-3 px-3 whitespace-nowrap">
                    Sessão
                  </th>
                  <th scope="col" className="py-3 px-3 whitespace-nowrap">
                    Estado
                  </th>
                  <th scope="col" className="py-3 pl-3 pr-4 text-right whitespace-nowrap">
                    Ações
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 dark:divide-slate-800 text-sm">
                {filteredUsers.map((user) => {
                  const isSelf = user.id === currentUser.id;
                  const isBusy = busyUserId === user.id;
                  const presetLabel = detectPermissionPresetLabel(
                    user.permissions,
                    user.allowedContainers
                  );
                  const permCount = countEnabledPermissions(user.permissions);
                  const isConfirmingDelete = confirmDeleteId === user.id;
                  const isConfirmingReset2fa = confirmReset2faId === user.id;
                  const isScoped = Boolean(user.allowedContainers && user.allowedContainers.length > 0);

                  return (
                    <tr
                      key={user.id}
                      className="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors"
                    >
                      <td className="py-3 pl-4 pr-3">
                        <div className="font-medium text-slate-900 dark:text-slate-100">
                          {user.displayName}
                        </div>
                        <div className="text-xs text-slate-500 dark:text-slate-400 font-mono">
                          {user.username}
                          {isSelf ? ' · sua sessão' : ''}
                          {user.envManaged ? ' · variável de ambiente' : ''}
                        </div>
                      </td>

                      <td className="py-3 px-3">
                        <div className="text-xs font-medium text-slate-800 dark:text-slate-200 flex items-center gap-1.5">
                          <span>{presetLabel}</span>
                          {isScoped && (
                            <span className="inline-flex items-center gap-1 font-mono text-[11px] text-sky-700 dark:text-sky-400">
                              <Box className="w-3 h-3 shrink-0" />
                              {user.allowedContainers!.join(', ')}
                            </span>
                          )}
                        </div>
                        <div className="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                          {permCount}/{ALL_PERMISSION_KEYS.length} permissões
                          {isScoped ? ' · Contêiner único' : ' · Global'}
                          {user.permissions.hostTerminal ? ' · Shell Host' : ''}
                          {user.permissions.usersManage ? ' · Admin' : ''}
                        </div>
                      </td>

                      <td className="hidden md:table-cell py-3 px-3 text-xs whitespace-nowrap">
                        {user.envManaged ? (
                          <span className="text-slate-500 dark:text-slate-400">
                            Gerenciado por env
                          </span>
                        ) : (
                          <div className="space-y-0.5">
                            <div className="font-mono tabular-nums text-slate-700 dark:text-slate-300 flex items-center gap-1.5">
                              <Clock className="w-3 h-3 text-slate-400 shrink-0" />
                              <span>
                                {user.passwordMaxAgeDays > 0
                                  ? `${user.passwordMaxAgeDays} dias`
                                  : 'Sem expiração'}
                              </span>
                            </div>
                            {user.mustChangePassword ? (
                              <div className="inline-flex items-center gap-1 text-[11px] font-medium text-amber-700 dark:text-amber-400">
                                <AlertTriangle className="w-3 h-3 shrink-0" />
                                <span>Troca no próximo acesso</span>
                              </div>
                            ) : user.passwordExpired ? (
                              <div className="inline-flex items-center gap-1 text-[11px] font-medium text-rose-700 dark:text-rose-400">
                                <AlertTriangle className="w-3 h-3 shrink-0" />
                                <span>Senha expirada</span>
                              </div>
                            ) : user.passwordExpiresAt ? (
                              <div className="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                                Vence em {formatShortDate(user.passwordExpiresAt)}
                              </div>
                            ) : (
                              <div className="text-[11px] text-slate-500 dark:text-slate-400">
                                Atualizado {formatDateTime(user.updatedAt)}
                              </div>
                            )}
                          </div>
                        )}
                      </td>

                      <td className="py-3 px-3 whitespace-nowrap">
                        {(() => {
                          const eff = user.effectiveSessionPolicy;
                          const isCustom = eff.idleTimeoutIsCustom || eff.maxConcurrentIsCustom;
                          const summaryText = `${formatIdleSummary(eff.sessionIdleTimeoutMinutes)} · ${formatConcurrentSummary(eff.maxConcurrentSessions)}`;
                          const sessionsText =
                            user.activeSessionsCount > 0
                              ? `${user.activeSessionsCount} ${user.activeSessionsCount === 1 ? 'ativa' : 'ativas'}`
                              : null;

                          if (!isGlobalAdmin || user.envManaged) {
                            return (
                              <div className="space-y-0.5 text-xs">
                                <div className="font-medium text-slate-700 dark:text-slate-300">
                                  Padrão global
                                </div>
                                <div className="font-mono tabular-nums text-[11px] text-slate-500 dark:text-slate-400">
                                  {summaryText}
                                  {sessionsText ? ` · ${sessionsText}` : ''}
                                </div>
                              </div>
                            );
                          }

                          return (
                            <button
                              type="button"
                              onClick={() => openSessionModal(user)}
                              title="Configurar regra individual de sessão e inatividade"
                              className="group text-left px-2 py-1 -mx-2 -my-1 rounded-md hover:bg-slate-100 dark:hover:bg-slate-800/80 transition-colors"
                            >
                              <div className="flex items-center gap-1.5 text-xs">
                                <span
                                  className={
                                    isCustom
                                      ? 'font-semibold text-sky-700 dark:text-sky-400'
                                      : 'font-medium text-slate-700 dark:text-slate-300'
                                  }
                                >
                                  {isCustom ? 'Personalizado' : 'Padrão global'}
                                </span>
                                <Timer className="w-3 h-3 text-slate-400 opacity-60 group-hover:opacity-100 group-hover:text-sky-600 dark:group-hover:text-sky-400 transition-opacity" />
                              </div>
                              <div className="font-mono tabular-nums text-[11px] text-slate-500 dark:text-slate-400">
                                {summaryText}
                                {sessionsText ? ` · ${sessionsText}` : ''}
                              </div>
                            </button>
                          );
                        })()}
                      </td>

                      <td className="py-3 px-3 whitespace-nowrap">
                        <div className="space-y-0.5">
                          {user.enabled ? (
                            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-700 dark:text-emerald-400">
                              <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                              <span>Ativo</span>
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-500 dark:text-slate-400">
                              <PauseCircle className="w-3.5 h-3.5 shrink-0" />
                              <span>Desativado</span>
                            </span>
                          )}
                          {!user.envManaged && (
                            <div
                              className={`flex items-center gap-1 text-[11px] ${
                                user.twoFactorEnabled
                                  ? 'font-medium text-emerald-700 dark:text-emerald-400'
                                  : 'text-slate-400 dark:text-slate-500'
                              }`}
                            >
                              <ShieldCheck className="w-3 h-3 shrink-0" />
                              <span>{user.twoFactorEnabled ? '2FA ativo' : 'Sem 2FA'}</span>
                            </div>
                          )}
                        </div>
                      </td>

                      <td className="py-3 pl-3 pr-4 text-right whitespace-nowrap">
                        {user.envManaged ? (
                          <div className="inline-flex items-center justify-end gap-2">
                            <span className="text-xs text-slate-400 dark:text-slate-500">
                              Editável em /etc/default/gerenciador-lxc
                            </span>
                            <button
                              type="button"
                              onClick={() => openWelcomeEmailModal(user)}
                              title="Abrir modelo de e-mail de acesso"
                              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-md transition-colors whitespace-nowrap"
                            >
                              <Mail className="w-3 h-3" />
                              <span>E-mail</span>
                            </button>
                          </div>
                        ) : isConfirmingDelete ? (
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => void handleDeleteUser(user)}
                              className="px-2.5 py-1.5 text-xs font-medium text-white bg-rose-600 hover:bg-rose-500 rounded-md disabled:opacity-50"
                            >
                              {isBusy ? 'Removendo...' : 'Confirmar exclusão'}
                            </button>
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => setConfirmDeleteId(null)}
                              className="px-2.5 py-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-md"
                            >
                              Cancelar
                            </button>
                          </div>
                        ) : isConfirmingReset2fa ? (
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => void handleResetUserTwoFactor(user)}
                              className="px-2.5 py-1.5 text-xs font-medium text-white bg-amber-600 hover:bg-amber-500 rounded-md disabled:opacity-50"
                            >
                              {isBusy ? 'Resetando...' : 'Confirmar reset 2FA'}
                            </button>
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => setConfirmReset2faId(null)}
                              className="px-2.5 py-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-md"
                            >
                              Cancelar
                            </button>
                          </div>
                        ) : (
                          <div className="inline-flex items-center justify-end gap-1.5">
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => openWelcomeEmailModal(user)}
                              title="Abrir e-mail de boas-vindas com credenciais de acesso"
                              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-md transition-colors whitespace-nowrap"
                            >
                              <Mail className="w-3 h-3" />
                              <span>E-mail</span>
                            </button>

                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => openEditModal(user)}
                              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-md transition-colors whitespace-nowrap"
                            >
                              <SlidersHorizontal className="w-3 h-3" />
                              <span>Permissões</span>
                            </button>

                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => {
                                setResetTarget(user);
                                setResetPassword('');
                                setResetConfirm('');
                                setResetRequireChange(true);
                                setResetError(null);
                              }}
                              title="Redefinir senha"
                              aria-label={`Redefinir senha de ${user.username}`}
                              className="p-1.5 text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-md transition-colors disabled:opacity-45"
                            >
                              <KeyRound className="w-3.5 h-3.5" />
                            </button>

                            {user.twoFactorEnabled && (
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => {
                                  setConfirmDeleteId(null);
                                  setConfirmReset2faId(user.id);
                                }}
                                title="Resetar autenticação em dois fatores (2FA)"
                                aria-label={`Resetar 2FA de ${user.username}`}
                                className="p-1.5 text-amber-700 dark:text-amber-400 hover:bg-amber-50 dark:hover:bg-amber-950/50 border border-amber-200 dark:border-amber-900 rounded-md transition-colors disabled:opacity-45"
                              >
                                <ShieldOff className="w-3.5 h-3.5" />
                              </button>
                            )}

                            <button
                              type="button"
                              disabled={isBusy || isSelf}
                              onClick={() => void handleToggleEnabled(user)}
                              title={user.enabled ? 'Desativar conta' : 'Reativar conta'}
                              aria-label={
                                user.enabled
                                  ? `Desativar ${user.username}`
                                  : `Reativar ${user.username}`
                              }
                              className="p-1.5 text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-md transition-colors disabled:opacity-35"
                            >
                              {user.enabled ? (
                                <UserX className="w-3.5 h-3.5" />
                              ) : (
                                <UserCheck className="w-3.5 h-3.5" />
                              )}
                            </button>

                            <button
                              type="button"
                              disabled={isBusy || isSelf}
                              onClick={() => setConfirmDeleteId(user.id)}
                              title="Remover usuário"
                              aria-label={`Remover ${user.username}`}
                              className="p-1.5 text-slate-500 dark:text-slate-400 hover:text-rose-700 dark:hover:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 border border-slate-200 dark:border-slate-700 rounded-md transition-colors disabled:opacity-35"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Persistence & Safety Note */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl px-5 py-4 flex items-start gap-3 text-xs text-slate-600 dark:text-slate-300">
        <ShieldCheck className="w-4 h-4 text-slate-500 dark:text-slate-400 shrink-0 mt-0.5" />
        <p className="leading-relaxed">
          As contas e permissões ficam salvas em{' '}
          <span className="font-mono text-slate-800 dark:text-slate-200">
            /etc/gerenciador-lxc/auth.json
          </span>{' '}
          com senhas protegidas por hash <span className="font-mono">scrypt</span> e permissão de
          leitura exclusiva para <span className="font-mono">root (0600)</span>. Ao reinstalar ou
          atualizar o pacote <span className="font-mono">.deb</span>, todos os usuários e permissões
          são preservados automaticamente.
        </p>
      </div>

      {/* Create / Edit User & Custom Permissions Modal */}
      {editorMode && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/50 backdrop-blur-[1px]"
          role="dialog"
          aria-modal="true"
          aria-labelledby="user-editor-title"
        >
          <div className="w-full max-w-3xl max-h-[90vh] flex flex-col bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
            <div className="px-6 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-4 shrink-0">
              <div>
                <h2
                  id="user-editor-title"
                  className="font-display text-base font-bold text-slate-900 dark:text-slate-100"
                >
                  {editorMode === 'create'
                    ? 'Criar Novo Usuário'
                    : `Editar Permissões — ${editingUser?.username}`}
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  Escolha um perfil base ou personalize cada permissão individualmente.
                </p>
              </div>
              <button
                type="button"
                onClick={closeEditor}
                aria-label="Fechar janela"
                className="p-1.5 text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100 rounded-md"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form
              onSubmit={(e) => void handleSaveUser(e)}
              className="flex-1 overflow-y-auto px-6 py-5 space-y-6"
            >
              {/* Identity Fields */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label
                    htmlFor="user-form-username"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                  >
                    Login de acesso
                  </label>
                  <input
                    id="user-form-username"
                    type="text"
                    required
                    disabled={editorMode === 'edit'}
                    value={formUsername}
                    onChange={(e) => setFormUsername(e.target.value)}
                    placeholder="ex: operador.rede"
                    autoComplete="off"
                    className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600 disabled:opacity-60"
                  />
                </div>

                <div>
                  <label
                    htmlFor="user-form-displayname"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                  >
                    Nome de exibição
                  </label>
                  <input
                    id="user-form-displayname"
                    type="text"
                    value={formDisplayName}
                    onChange={(e) => setFormDisplayName(e.target.value)}
                    placeholder="ex: Maria Silva (Suporte)"
                    className="w-full px-3 py-2 text-sm bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                  />
                </div>

                {editorMode === 'create' && (
                  <div className="sm:col-span-2">
                    <label
                      htmlFor="user-form-password"
                      className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                    >
                      Senha inicial forte (mín. 8 caracteres)
                    </label>
                    <input
                      id="user-form-password"
                      type="password"
                      required
                      minLength={8}
                      value={formPassword}
                      onChange={(e) => setFormPassword(e.target.value)}
                      placeholder="Letras maiúsculas, minúsculas, números e símbolo"
                      autoComplete="new-password"
                      className="w-full px-3 py-2 text-sm bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                    />
                    <PasswordStrengthIndicator password={formPassword} />
                  </div>
                )}

                <div className="sm:col-span-2 flex flex-wrap items-center gap-x-6 gap-y-2">
                  <label className="inline-flex items-center gap-2.5 cursor-pointer py-1 select-none">
                    <input
                      type="checkbox"
                      checked={formEnabled}
                      onChange={(e) => setFormEnabled(e.target.checked)}
                      className="w-4 h-4 rounded border-slate-300 dark:border-slate-700 text-sky-600 focus:ring-sky-600"
                    />
                    <span className="text-sm text-slate-700 dark:text-slate-200">
                      Conta ativa (pode fazer login)
                    </span>
                  </label>

                  <label className="inline-flex items-center gap-2.5 cursor-pointer py-1 select-none">
                    <input
                      type="checkbox"
                      checked={formMustChangePassword}
                      onChange={(e) => setFormMustChangePassword(e.target.checked)}
                      className="w-4 h-4 rounded border-slate-300 dark:border-slate-700 text-sky-600 focus:ring-sky-600"
                    />
                    <span className="text-sm text-slate-700 dark:text-slate-200">
                      Exigir troca de senha no próximo acesso
                    </span>
                  </label>
                </div>
              </div>

              {/* Password Lifetime & Container Scope */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-3 border-t border-slate-200 dark:border-slate-800">
                <div className="space-y-2">
                  <label
                    htmlFor="user-form-max-age"
                    className="block text-xs font-semibold text-slate-700 dark:text-slate-200"
                  >
                    Vida útil da senha (dias)
                  </label>
                  <div className="flex items-center gap-2">
                    <input
                      id="user-form-max-age"
                      type="number"
                      min={0}
                      max={3650}
                      value={formPasswordMaxAgeDays}
                      onChange={(e) => setFormPasswordMaxAgeDays(e.target.value)}
                      className="w-28 px-3 py-2 text-sm font-mono tabular-nums bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                    />
                    <span className="text-xs text-slate-500 dark:text-slate-400">
                      {Number(formPasswordMaxAgeDays) === 0
                        ? 'Sem expiração'
                        : 'dias até exigir troca'}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {[
                      { label: '15d', value: '15' },
                      { label: '30d (padrão)', value: '30' },
                      { label: '60d', value: '60' },
                      { label: '90d', value: '90' },
                      { label: 'Nunca expira', value: '0' },
                    ].map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() => setFormPasswordMaxAgeDays(opt.value)}
                        className={`px-2 py-1 text-[11px] font-medium rounded border transition-colors ${
                          formPasswordMaxAgeDays === opt.value
                            ? 'bg-sky-50 dark:bg-sky-950/50 border-sky-400 dark:border-sky-700 text-sky-800 dark:text-sky-300'
                            : 'bg-slate-50 dark:bg-slate-950 border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400 hover:border-slate-300'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="space-y-2">
                  <span className="block text-xs font-semibold text-slate-700 dark:text-slate-200">
                    Escopo de acesso aos contêineres
                  </span>
                  <div
                    role="group"
                    aria-label="Escopo de acesso aos contêineres"
                    className="inline-flex items-center gap-1 p-1 bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-lg"
                  >
                    <button
                      type="button"
                      onClick={() => handleScopeModeChange('all')}
                      className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors ${
                        formScopeMode === 'all'
                          ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                          : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                      }`}
                    >
                      Todos os contêineres
                    </button>
                    <button
                      type="button"
                      onClick={() => handleScopeModeChange('single')}
                      className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors ${
                        formScopeMode === 'single'
                          ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                          : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                      }`}
                    >
                      Apenas 1 contêiner
                    </button>
                  </div>

                  {formScopeMode === 'single' && (
                    <div className="space-y-1.5 pt-1">
                      <select
                        aria-label="Contêiner autorizado"
                        value={formScopedContainer}
                        onChange={(e) => setFormScopedContainer(e.target.value)}
                        className="w-full px-3 py-2 text-xs font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                      >
                        {containerSelectOptions.length === 0 ? (
                          <option value="">Nenhum contêiner disponível</option>
                        ) : (
                          containerSelectOptions.map((name) => (
                            <option key={name} value={name}>
                              {name}
                            </option>
                          ))
                        )}
                      </select>
                      <p className="text-[11px] text-slate-500 dark:text-slate-400">
                        Restringe listagem, ações, logs, terminal, arquivos e firewall somente a este contêiner.
                      </p>
                    </div>
                  )}
                </div>
              </div>

              {/* Presets */}
              <div className="space-y-2.5 pt-3 border-t border-slate-200 dark:border-slate-800">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                    Modelos rápidos de permissão
                  </span>
                  <span className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                    {activePermissionCount}/{ALL_PERMISSION_KEYS.length} ativas ·{' '}
                    {detectPermissionPresetLabel(
                      formPermissions,
                      formScopeMode === 'single' && formScopedContainer ? [formScopedContainer] : null
                    )}
                  </span>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                  {PERMISSION_PRESETS.map((preset) => {
                    const presetIsSingle = Boolean(preset.suggestsSingleContainer);
                    const isSelected =
                      (presetIsSingle ? formScopeMode === 'single' : formScopeMode === 'all') &&
                      ALL_PERMISSION_KEYS.every((k) => formPermissions[k] === preset.permissions[k]);
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        onClick={() => {
                          if (presetIsSingle) {
                            setFormScopeMode('single');
                            if (!formScopedContainer && containers[0]?.name) {
                              setFormScopedContainer(containers[0].name);
                            }
                            setFormPermissions({ ...SINGLE_CONTAINER_OWNER_PERMISSIONS });
                          } else {
                            setFormScopeMode('all');
                            setFormPermissions({ ...preset.permissions });
                          }
                        }}
                        className={`text-left px-3 py-2.5 rounded-lg border transition-colors ${
                          isSelected
                            ? 'bg-sky-50 dark:bg-sky-950/50 border-sky-400 dark:border-sky-700 text-slate-900 dark:text-slate-100'
                            : 'bg-slate-50/70 dark:bg-slate-950/60 border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 hover:border-slate-300 dark:hover:border-slate-700'
                        }`}
                      >
                        <div className="text-xs font-semibold">{preset.label}</div>
                        <div className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400 line-clamp-2">
                          {preset.description}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Granular Customizable Matrix */}
              <div className="space-y-4 pt-3 border-t border-slate-200 dark:border-slate-800">
                {PERMISSION_GROUPS.map((group) => {
                  const groupKeys = group.items.map((item) => item.key);
                  const selectableKeys =
                    formScopeMode === 'single'
                      ? groupKeys.filter((k) => !SCOPED_BLOCKED_PERMISSIONS.has(k))
                      : groupKeys;
                  const allChecked =
                    selectableKeys.length > 0 && selectableKeys.every((k) => formPermissions[k]);

                  return (
                    <fieldset key={group.id} className="space-y-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <div>
                          <legend className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                            {group.title}
                          </legend>
                          <p className="text-xs text-slate-500 dark:text-slate-400">
                            {group.description}
                          </p>
                        </div>
                        {selectableKeys.length > 0 && (
                          <button
                            type="button"
                            onClick={() => toggleGroupPermissions(selectableKeys, !allChecked)}
                            className="text-xs font-medium text-sky-700 dark:text-sky-400 hover:underline whitespace-nowrap shrink-0"
                          >
                            {allChecked ? 'Desmarcar grupo' : 'Marcar grupo'}
                          </button>
                        )}
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        {group.items.map((item) => {
                          const disabledByScope =
                            formScopeMode === 'single' && SCOPED_BLOCKED_PERMISSIONS.has(item.key);
                          const checked = !disabledByScope && formPermissions[item.key];
                          return (
                            <label
                              key={item.key}
                              className={`flex items-start gap-2.5 px-3 py-2.5 rounded-lg border transition-colors select-none ${
                                disabledByScope
                                  ? 'opacity-50 cursor-not-allowed bg-slate-50 dark:bg-slate-950/30 border-slate-200 dark:border-slate-800'
                                  : checked
                                    ? 'cursor-pointer bg-slate-50 dark:bg-slate-800/60 border-slate-300 dark:border-slate-700'
                                    : 'cursor-pointer bg-white dark:bg-slate-950/40 border-slate-200 dark:border-slate-800 hover:border-slate-300 dark:hover:border-slate-700'
                              }`}
                            >
                              <input
                                type="checkbox"
                                checked={checked}
                                disabled={disabledByScope}
                                onChange={() => togglePermission(item.key)}
                                className="mt-0.5 w-4 h-4 rounded border-slate-300 dark:border-slate-700 text-sky-600 focus:ring-sky-600 shrink-0 disabled:opacity-50"
                              />
                              <span className="min-w-0">
                                <span className="block text-xs font-medium text-slate-900 dark:text-slate-100">
                                  {item.label}
                                </span>
                                <span className="block text-[11px] text-slate-500 dark:text-slate-400 leading-snug mt-0.5">
                                  {disabledByScope
                                    ? 'Indisponível para contas restritas a 1 contêiner.'
                                    : item.description}
                                </span>
                              </span>
                            </label>
                          );
                        })}
                      </div>
                    </fieldset>
                  );
                })}
              </div>

              {formError && (
                <div className="px-3.5 py-2.5 text-xs text-rose-800 dark:text-rose-200 bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-900 rounded-lg">
                  {formError}
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-200 dark:border-slate-800">
                <button
                  type="button"
                  onClick={closeEditor}
                  disabled={isSavingUser}
                  className="px-4 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={isSavingUser}
                  className="px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-lg disabled:opacity-50"
                >
                  {isSavingUser
                    ? 'Salvando...'
                    : editorMode === 'create'
                      ? 'Criar usuário'
                      : 'Salvar alterações'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Reset Password Modal */}
      {resetTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/50 backdrop-blur-[1px]"
          role="dialog"
          aria-modal="true"
          aria-labelledby="reset-pwd-title"
        >
          <div className="w-full max-w-md bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
              <h2
                id="reset-pwd-title"
                className="font-display text-base font-bold text-slate-900 dark:text-slate-100"
              >
                Redefinir senha — <span className="font-mono">{resetTarget.username}</span>
              </h2>
              <button
                type="button"
                onClick={() => setResetTarget(null)}
                aria-label="Fechar"
                className="p-1 text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={(e) => void handleResetPasswordSubmit(e)} className="p-5 space-y-4">
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Ao redefinir a senha, qualquer sessão ativa deste usuário será encerrada imediatamente.
              </p>

              <div>
                <label
                  htmlFor="reset-new-password"
                  className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                >
                  Nova senha forte (mín. 8 caracteres)
                </label>
                <input
                  id="reset-new-password"
                  type="password"
                  required
                  minLength={8}
                  autoFocus
                  autoComplete="new-password"
                  value={resetPassword}
                  onChange={(e) => setResetPassword(e.target.value)}
                  className="w-full px-3 py-2 text-sm bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                />
                <PasswordStrengthIndicator password={resetPassword} />
              </div>

              <div>
                <label
                  htmlFor="reset-confirm-password"
                  className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                >
                  Confirmar nova senha
                </label>
                <input
                  id="reset-confirm-password"
                  type="password"
                  required
                  minLength={8}
                  autoComplete="new-password"
                  value={resetConfirm}
                  onChange={(e) => setResetConfirm(e.target.value)}
                  className="w-full px-3 py-2 text-sm bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                />
              </div>

              <label className="inline-flex items-center gap-2.5 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={resetRequireChange}
                  onChange={(e) => setResetRequireChange(e.target.checked)}
                  className="w-4 h-4 rounded border-slate-300 dark:border-slate-700 text-sky-600 focus:ring-sky-600"
                />
                <span className="text-xs text-slate-700 dark:text-slate-200">
                  Exigir troca de senha no próximo login
                </span>
              </label>

              {resetError && (
                <div className="px-3 py-2 text-xs text-rose-800 dark:text-rose-200 bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-900 rounded-lg">
                  {resetError}
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setResetTarget(null)}
                  disabled={isResettingPassword}
                  className="px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={isResettingPassword}
                  className="px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-lg disabled:opacity-50"
                >
                  {isResettingPassword ? 'Salvando...' : 'Redefinir senha'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Individual User Session & Inactivity Policy Modal */}
      {sessionModalUser && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/50 backdrop-blur-[1px]"
          role="dialog"
          aria-modal="true"
          aria-labelledby="user-session-policy-title"
        >
          <div className="w-full max-w-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
            <div className="px-6 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-4">
              <div>
                <h2
                  id="user-session-policy-title"
                  className="font-display text-base font-bold text-slate-900 dark:text-slate-100"
                >
                  Sessão e Inatividade — <span className="font-mono">{sessionModalUser.username}</span>
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 font-mono tabular-nums">
                  Padrão global atual:{' '}
                  {formatIdleSummary(globalPolicy?.sessionIdleTimeoutMinutes ?? 60)} ·{' '}
                  {formatConcurrentSummary(globalPolicy?.maxConcurrentSessions ?? 3)}
                </p>
              </div>
              <button
                type="button"
                onClick={closeSessionModal}
                aria-label="Fechar janela"
                className="p-1.5 text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100 rounded-md"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={(e) => void handleSaveUserSessionPolicy(e)} className="p-6 space-y-5">
              {/* Rule 1: Individual Idle Timeout */}
              <div className="space-y-3">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                    Tempo de inatividade
                  </span>
                  <div
                    role="group"
                    aria-label="Origem do tempo de inatividade"
                    className="inline-flex items-center gap-1 p-1 bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-lg self-start"
                  >
                    <button
                      type="button"
                      disabled={isSavingUserSession}
                      onClick={() => {
                        setUserIdleMode('global');
                        setUserSessionError(null);
                      }}
                      className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                        userIdleMode === 'global'
                          ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                          : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                      }`}
                    >
                      Padrão global ({formatIdleSummary(globalPolicy?.sessionIdleTimeoutMinutes ?? 60)})
                    </button>
                    <button
                      type="button"
                      disabled={isSavingUserSession}
                      onClick={() => {
                        setUserIdleMode('custom');
                        setUserSessionError(null);
                      }}
                      className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                        userIdleMode === 'custom'
                          ? 'bg-white dark:bg-slate-800 text-sky-700 dark:text-sky-400 shadow-xs'
                          : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                      }`}
                    >
                      Personalizar
                    </button>
                  </div>
                </div>

                {userIdleMode === 'custom' && (
                  <div className="p-3.5 bg-slate-50 dark:bg-slate-950/60 border border-slate-200 dark:border-slate-800 rounded-lg space-y-2.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {IDLE_PRESETS.map((preset) => {
                        const selected =
                          Number(userIdleInput) === preset.value && userIdleInput.trim() !== '';
                        return (
                          <button
                            key={preset.value}
                            type="button"
                            disabled={isSavingUserSession}
                            onClick={() => {
                              setUserIdleInput(String(preset.value));
                              setUserSessionError(null);
                            }}
                            className={`px-2.5 py-1 text-xs font-medium rounded-md border transition-colors whitespace-nowrap ${
                              selected
                                ? 'bg-slate-900 text-white border-slate-900 dark:bg-sky-600 dark:border-sky-600'
                                : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800'
                            }`}
                          >
                            {preset.label}
                          </button>
                        );
                      })}
                    </div>
                    <div className="flex items-center gap-2.5">
                      <input
                        type="number"
                        min={0}
                        max={720}
                        step={1}
                        disabled={isSavingUserSession}
                        value={userIdleInput}
                        onChange={(e) => {
                          setUserIdleInput(e.target.value);
                          setUserSessionError(null);
                        }}
                        aria-label="Tempo de inatividade personalizado em minutos"
                        className="w-28 px-3 py-1.5 text-sm font-mono tabular-nums bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                      />
                      <span className="text-xs text-slate-500 dark:text-slate-400">
                        0 = desativado apenas para esta conta · ou 5 a 720 min
                      </span>
                    </div>
                  </div>
                )}
              </div>

              {/* Rule 2: Individual Concurrent Sessions */}
              <div className="space-y-3 pt-4 border-t border-slate-200 dark:border-slate-800">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                    Sessões simultâneas
                  </span>
                  <div
                    role="group"
                    aria-label="Origem do limite de sessões simultâneas"
                    className="inline-flex items-center gap-1 p-1 bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-lg self-start"
                  >
                    <button
                      type="button"
                      disabled={isSavingUserSession}
                      onClick={() => {
                        setUserConcurrentMode('global');
                        setUserSessionError(null);
                      }}
                      className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                        userConcurrentMode === 'global'
                          ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                          : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                      }`}
                    >
                      Padrão global ({formatConcurrentSummary(globalPolicy?.maxConcurrentSessions ?? 3)})
                    </button>
                    <button
                      type="button"
                      disabled={isSavingUserSession}
                      onClick={() => {
                        setUserConcurrentMode('custom');
                        setUserSessionError(null);
                      }}
                      className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                        userConcurrentMode === 'custom'
                          ? 'bg-white dark:bg-slate-800 text-sky-700 dark:text-sky-400 shadow-xs'
                          : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                      }`}
                    >
                      Personalizar
                    </button>
                  </div>
                </div>

                {userConcurrentMode === 'custom' && (
                  <div className="p-3.5 bg-slate-50 dark:bg-slate-950/60 border border-slate-200 dark:border-slate-800 rounded-lg space-y-2.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {CONCURRENT_PRESETS.map((preset) => {
                        const selected =
                          Number(userConcurrentInput) === preset.value &&
                          userConcurrentInput.trim() !== '';
                        return (
                          <button
                            key={preset.value}
                            type="button"
                            disabled={isSavingUserSession}
                            onClick={() => {
                              setUserConcurrentInput(String(preset.value));
                              setUserSessionError(null);
                            }}
                            className={`px-2.5 py-1 text-xs font-medium rounded-md border transition-colors whitespace-nowrap ${
                              selected
                                ? 'bg-slate-900 text-white border-slate-900 dark:bg-sky-600 dark:border-sky-600'
                                : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800'
                            }`}
                          >
                            {preset.label}
                          </button>
                        );
                      })}
                    </div>
                    <div className="flex items-center gap-2.5">
                      <input
                        type="number"
                        min={0}
                        max={20}
                        step={1}
                        disabled={isSavingUserSession}
                        value={userConcurrentInput}
                        onChange={(e) => {
                          setUserConcurrentInput(e.target.value);
                          setUserSessionError(null);
                        }}
                        aria-label="Limite de sessões simultâneas personalizado"
                        className="w-28 px-3 py-1.5 text-sm font-mono tabular-nums bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                      />
                      <span className="text-xs text-slate-500 dark:text-slate-400">
                        0 = ilimitado apenas para esta conta · ou 1 a 20 sessões
                      </span>
                    </div>
                  </div>
                )}
              </div>

              {userSessionError && (
                <div className="px-3.5 py-2.5 text-xs text-rose-800 dark:text-rose-200 bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-900 rounded-lg">
                  {userSessionError}
                </div>
              )}

              <div className="flex flex-col-reverse sm:flex-row sm:items-center justify-between gap-3 pt-4 border-t border-slate-200 dark:border-slate-800">
                <div>
                  {(sessionModalUser.sessionIdleTimeoutMinutes !== null ||
                    sessionModalUser.maxConcurrentSessions !== null ||
                    userIdleMode === 'custom' ||
                    userConcurrentMode === 'custom') &&
                    (confirmResetUserSession ? (
                      <div className="inline-flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={isSavingUserSession}
                          onClick={() => void persistUserSessionPolicy(sessionModalUser, null, null)}
                          className="px-3 py-1.5 text-xs font-medium text-white bg-amber-600 hover:bg-amber-500 rounded-lg disabled:opacity-50"
                        >
                          {isSavingUserSession ? 'Aplicando...' : 'Confirmar padrão global'}
                        </button>
                        <button
                          type="button"
                          disabled={isSavingUserSession}
                          onClick={() => setConfirmResetUserSession(false)}
                          className="px-2.5 py-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-lg"
                        >
                          Cancelar
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        disabled={isSavingUserSession}
                        onClick={() => setConfirmResetUserSession(true)}
                        className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-lg transition-colors whitespace-nowrap"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                        <span>Voltar ao padrão global</span>
                      </button>
                    ))}
                </div>

                <div className="flex items-center justify-end gap-2">
                  <button
                    type="button"
                    onClick={closeSessionModal}
                    disabled={isSavingUserSession}
                    className="px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg"
                  >
                    Cancelar
                  </button>
                  <button
                    type="submit"
                    disabled={isSavingUserSession}
                    className="px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-lg disabled:opacity-50"
                  >
                    {isSavingUserSession ? 'Salvando...' : 'Salvar regras'}
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Welcome Email Modal */}
      {welcomeEmailUser && (
        <WelcomeEmailModal
          user={welcomeEmailUser}
          isSelf={welcomeEmailUser.id === currentUser.id}
          temporaryPassword={sessionTempPasswords[welcomeEmailUser.id] ?? null}
          activeMdnsUrl={discoveredMdnsUrl}
          isGeneratingPassword={isGeneratingEmailPassword}
          generateError={welcomeEmailGenerateError}
          onGenerateTemporaryPassword={handleGenerateTempPasswordInModal}
          onClose={() => {
            if (isGeneratingEmailPassword) return;
            setWelcomeEmailUserId(null);
            setWelcomeEmailGenerateError(null);
          }}
        />
      )}
    </div>
  );
}
