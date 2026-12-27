import { Menu, RefreshCw } from 'lucide-react';
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AuthScreen } from './components/AuthScreen.tsx';
import type { BackupContainerShortcut } from './components/BackupView.tsx';
import { ForcePasswordChangeScreen } from './components/ForcePasswordChangeScreen.tsx';
import type { LxcSubTab } from './components/LxcView.tsx';
import { Sidebar, type NavSection } from './components/Sidebar.tsx';
import { TwoFactorReminderBanner } from './components/TwoFactorReminderBanner.tsx';

const BackupView = lazy(() =>
  import('./components/BackupView.tsx').then((m) => ({ default: m.BackupView }))
);
const ChangePasswordModal = lazy(() =>
  import('./components/ChangePasswordModal.tsx').then((m) => ({ default: m.ChangePasswordModal }))
);
const ContainerLogsDrawer = lazy(() =>
  import('./components/ContainerLogsDrawer.tsx').then((m) => ({ default: m.ContainerLogsDrawer }))
);
const ContainerTerminalDrawer = lazy(() =>
  import('./components/ContainerTerminalDrawer.tsx').then((m) => ({
    default: m.ContainerTerminalDrawer,
  }))
);
const CreateContainerModal = lazy(() =>
  import('./components/CreateContainerModal.tsx').then((m) => ({
    default: m.CreateContainerModal,
  }))
);
const DockerView = lazy(() =>
  import('./components/DockerView.tsx').then((m) => ({ default: m.DockerView }))
);
const EditContainerModal = lazy(() =>
  import('./components/EditContainerModal.tsx').then((m) => ({ default: m.EditContainerModal }))
);
const ExpandDiskModal = lazy(() =>
  import('./components/ExpandDiskModal.tsx').then((m) => ({ default: m.ExpandDiskModal }))
);
const FileTransferView = lazy(() =>
  import('./components/FileTransferView.tsx').then((m) => ({ default: m.FileTransferView }))
);
const FirewallView = lazy(() =>
  import('./components/FirewallView.tsx').then((m) => ({ default: m.FirewallView }))
);
const HttpsSecurityView = lazy(() =>
  import('./components/HttpsSecurityView.tsx').then((m) => ({ default: m.HttpsSecurityView }))
);
const ImagesView = lazy(() =>
  import('./components/ImagesView.tsx').then((m) => ({ default: m.ImagesView }))
);
const LogsView = lazy(() =>
  import('./components/LogsView.tsx').then((m) => ({ default: m.LogsView }))
);
const LxcView = lazy(() =>
  import('./components/LxcView.tsx').then((m) => ({ default: m.LxcView }))
);
const ServerMonitorView = lazy(() =>
  import('./components/ServerMonitorView.tsx').then((m) => ({ default: m.ServerMonitorView }))
);
const SystemManualView = lazy(() =>
  import('./components/SystemManualView.tsx').then((m) => ({ default: m.SystemManualView }))
);
const TwoFactorModal = lazy(() =>
  import('./components/TwoFactorModal.tsx').then((m) => ({ default: m.TwoFactorModal }))
);
const UsersConfigView = lazy(() =>
  import('./components/UsersConfigView.tsx').then((m) => ({ default: m.UsersConfigView }))
);
import {
  lxcClient,
  setAccessToken,
  setUnauthorizedHandler,
  type SessionTerminationNotice,
} from './services/lxcClient.ts';
import type {
  AuthSessionResponse,
  AuthUser,
  CreateContainerPayload,
  FileTargetKind,
  HostMetricsResponse,
  IpPoolOverviewResponse,
  LxcCachedImage,
  LxcContainer,
  LxcContainerConfig,
  LxcDistroOption,
  NetworkDefaultsResponse,
  UpdateContainerConfigPayload,
} from './types/lxc.ts';

const DEFAULT_NETWORK: NetworkDefaultsResponse = {
  bridge: 'br0',
  suggestedIpCidr: '192.168.1.100/24',
  gateway: '192.168.1.1',
  dns: '192.168.1.1',
};

const SECTION_LABELS: Record<NavSection, string> = {
  containers: 'Contêineres',
  docker: 'Docker',
  images: 'Imagens',
  firewall: 'Firewall',
  server: 'Servidor',
  logs: 'Logs e Diagnóstico',
  files: 'Arquivos',
  users: 'Usuários',
  security: 'HTTPS / TLS',
  backup: 'Backup e Restauração',
  manual: 'Manual do Sistema',
};

function isSectionAllowed(section: NavSection, user: AuthUser): boolean {
  switch (section) {
    case 'containers':
      return user.permissions.containersView;
    case 'docker':
      return user.permissions.dockerView;
    case 'images':
      return (
        user.allowedContainers === null &&
        (user.permissions.containersView || user.permissions.dockerView)
      );
    case 'firewall':
      return user.permissions.firewallView;
    case 'server':
      return user.permissions.hostView;
    case 'logs':
      return (
        user.allowedContainers === null &&
        (user.permissions.hostView || user.permissions.containersLogs)
      );
    case 'files':
      return user.permissions.filesRead;
    case 'users':
      return user.permissions.usersManage && user.allowedContainers === null;
    case 'security':
      return user.permissions.usersManage && user.allowedContainers === null;
    case 'backup':
      return user.permissions.usersManage && user.allowedContainers === null;
    case 'manual':
      return true;
  }
}

function resolveFallbackSection(user: AuthUser): NavSection {
  if (user.permissions.containersView) return 'containers';
  if (user.permissions.dockerView) return 'docker';
  if (user.permissions.firewallView) return 'firewall';
  if (user.permissions.hostView) return 'server';
  if (user.permissions.filesRead) return 'files';
  if (user.permissions.usersManage && user.allowedContainers === null) return 'users';
  return 'manual';
}

const THEME_STORAGE_KEY = 'lxc_panel_theme';

function getInitialIsDark(): boolean {
  try {
    const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === 'dark') return true;
    if (saved === 'light') return false;
  } catch {
    // Ignore storage restrictions
  }
  return Boolean(window.matchMedia?.('(prefers-color-scheme: dark)').matches);
}

export default function App() {
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [isDark, setIsDark] = useState<boolean>(getInitialIsDark);
  const [activeSection, setActiveSection] = useState<NavSection>('containers');

  const [authChecking, setAuthChecking] = useState(true);
  const [needsSetup, setNeedsSetup] = useState(false);
  const [envManaged, setEnvManaged] = useState(false);
  const [authUser, setAuthUser] = useState<AuthUser | null>(null);
  const [sessionNotice, setSessionNotice] = useState<SessionTerminationNotice | null>(null);
  const [isChangePasswordOpen, setIsChangePasswordOpen] = useState(false);
  const [isTwoFactorOpen, setIsTwoFactorOpen] = useState(false);
  const [isSnoozingTwoFactor, setIsSnoozingTwoFactor] = useState(false);
  const [globalActionError, setGlobalActionError] = useState<string | null>(null);

  const lastInteractionAtRef = useRef<number>(Date.now());
  const lastPingAtRef = useRef<number>(Date.now());
  const effectiveIdleMinutesRef = useRef<number>(0);

  const [containers, setContainers] = useState<LxcContainer[]>([]);
  const [distros, setDistros] = useState<LxcDistroOption[]>([]);
  const [lxcCachedImages, setLxcCachedImages] = useState<LxcCachedImage[]>([]);
  const [networkDefaults, setNetworkDefaults] =
    useState<NetworkDefaultsResponse>(DEFAULT_NETWORK);
  const [ipPoolOverview, setIpPoolOverview] = useState<IpPoolOverviewResponse | null>(null);
  const [requestedLxcSubTab, setRequestedLxcSubTab] = useState<LxcSubTab | null>(null);
  const [lxcRefreshToken, setLxcRefreshToken] = useState(0);
  const [busyContainers, setBusyContainers] = useState<Record<string, string>>({});

  const [hostMetrics, setHostMetrics] = useState<HostMetricsResponse | null>(null);
  const [sessionTempPasswords, setSessionTempPasswords] = useState<Record<string, string>>({});
  const [isLoadingHost, setIsLoadingHost] = useState(false);
  const [hostError, setHostError] = useState<string | null>(null);
  const [hostPollMs, setHostPollMs] = useState(5000);

  const [fileTarget, setFileTarget] = useState<FileTargetKind>('host');
  const [fileContainerName, setFileContainerName] = useState<string | null>(null);

  const [isCreateModalOpen, setIsCreateModalOpen] = useState(false);
  const [preselectedLxcImage, setPreselectedLxcImage] = useState<string | null>(null);
  const [pendingDockerCreateImage, setPendingDockerCreateImage] = useState<string | null>(null);
  const [pendingBackupContainerTarget, setPendingBackupContainerTarget] =
    useState<BackupContainerShortcut | null>(null);
  const [isCreating, setIsCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  const [expandTarget, setExpandTarget] = useState<LxcContainer | null>(null);
  const [isExpandingDisk, setIsExpandingDisk] = useState(false);
  const [expandError, setExpandError] = useState<string | null>(null);

  const [editTargetName, setEditTargetName] = useState<string | null>(null);
  const [editConfig, setEditConfig] = useState<LxcContainerConfig | null>(null);
  const [isLoadingEditConfig, setIsLoadingEditConfig] = useState(false);
  const [isSavingEditConfig, setIsSavingEditConfig] = useState(false);
  const [editConfigError, setEditConfigError] = useState<string | null>(null);

  const [logsContainerName, setLogsContainerName] = useState<string | null>(null);
  const [terminalContainerName, setTerminalContainerName] = useState<string | null>(null);

  useEffect(() => {
    const root = document.documentElement;
    if (isDark) {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
  }, [isDark]);

  useEffect(() => {
    const media = window.matchMedia?.('(prefers-color-scheme: dark)');
    if (!media) return;
    const handleChange = (event: MediaQueryListEvent) => {
      try {
        if (window.localStorage.getItem(THEME_STORAGE_KEY)) return;
      } catch {
        // Ignore storage restrictions
      }
      setIsDark(event.matches);
    };
    media.addEventListener('change', handleChange);
    return () => media.removeEventListener('change', handleChange);
  }, []);

  const handleToggleTheme = useCallback(() => {
    setIsDark((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(THEME_STORAGE_KEY, next ? 'dark' : 'light');
      } catch {
        // Ignore storage restrictions
      }
      return next;
    });
  }, []);

  const checkAuthStatus = useCallback(async () => {
    setAuthChecking(true);
    try {
      const status = await lxcClient.getAuthStatus();
      setNeedsSetup(status.needsSetup);
      setEnvManaged(status.envManaged);
      setAuthUser(status.authenticated ? status.user : null);
    } catch {
      setAuthUser(null);
    } finally {
      setAuthChecking(false);
    }
  }, []);

  useEffect(() => {
    void checkAuthStatus();
  }, [checkAuthStatus]);

  const clearClientSession = useCallback((notice?: SessionTerminationNotice | null) => {
    setAccessToken(null);
    setAuthUser(null);
    setLogsContainerName(null);
    setTerminalContainerName(null);
    setEditTargetName(null);
    setIsCreateModalOpen(false);
    setIsChangePasswordOpen(false);
    setIsTwoFactorOpen(false);
    setHostMetrics(null);
    setSessionTempPasswords({});
    setContainers([]);
    setLxcRefreshToken(0);
    setGlobalActionError(null);
    if (notice) {
      setSessionNotice(notice);
    }
  }, []);

  useEffect(() => {
    effectiveIdleMinutesRef.current =
      authUser?.effectiveSessionPolicy?.sessionIdleTimeoutMinutes ?? 0;
  }, [authUser?.effectiveSessionPolicy?.sessionIdleTimeoutMinutes]);

  useEffect(() => {
    setUnauthorizedHandler((notice) => {
      clearClientSession(notice ?? null);
      void checkAuthStatus();
    });
    return () => setUnauthorizedHandler(null);
  }, [checkAuthStatus, clearClientSession]);

  const handleAuthenticated = (session: AuthSessionResponse) => {
    const now = Date.now();
    lastInteractionAtRef.current = now;
    lastPingAtRef.current = now;
    setSessionNotice(null);
    setAccessToken(session.token);
    setAuthUser(session.user);
    setEnvManaged(session.envManaged);
    setNeedsSetup(false);
  };

  // Client-side inactivity monitor + periodic /api/auth/ping (only on recent local interaction)
  useEffect(() => {
    if (!authUser) return;

    let lastMouseMoveAt = 0;
    const markInteraction = () => {
      lastInteractionAtRef.current = Date.now();
    };
    const handleMouseMove = () => {
      const now = Date.now();
      if (now - lastMouseMoveAt >= 1000) {
        lastMouseMoveAt = now;
        lastInteractionAtRef.current = now;
      }
    };

    const directEvents: Array<keyof WindowEventMap> = [
      'keydown',
      'mousedown',
      'pointerdown',
      'touchstart',
      'wheel',
    ];
    for (const evt of directEvents) {
      window.addEventListener(evt, markInteraction, { passive: true });
    }
    window.addEventListener('scroll', markInteraction, { passive: true, capture: true });
    window.addEventListener('mousemove', handleMouseMove, { passive: true });

    let pingInFlight = false;
    const pingTimer = window.setInterval(() => {
      const now = Date.now();
      const idleMinutes = effectiveIdleMinutesRef.current;
      if (idleMinutes > 0 && now - lastInteractionAtRef.current >= idleMinutes * 60_000) {
        return;
      }
      if (pingInFlight) return;
      if (lastInteractionAtRef.current <= lastPingAtRef.current) {
        return;
      }
      pingInFlight = true;
      void lxcClient
        .pingSession()
        .then((res) => {
          lastPingAtRef.current = Date.now();
          if (res.user) {
            setAuthUser((prev) => {
              if (!prev) return res.user;
              const prevPolicy = prev.effectiveSessionPolicy;
              const nextPolicy = res.user.effectiveSessionPolicy;
              if (
                prev.id === res.user.id &&
                prev.passwordChangeRequired === res.user.passwordChangeRequired &&
                prev.twoFactorEnabled === res.user.twoFactorEnabled &&
                prev.twoFactorRemindAfter === res.user.twoFactorRemindAfter &&
                prev.activeSessionsCount === res.user.activeSessionsCount &&
                prevPolicy.sessionIdleTimeoutMinutes === nextPolicy.sessionIdleTimeoutMinutes &&
                prevPolicy.maxConcurrentSessions === nextPolicy.maxConcurrentSessions &&
                prevPolicy.idleTimeoutIsCustom === nextPolicy.idleTimeoutIsCustom &&
                prevPolicy.maxConcurrentIsCustom === nextPolicy.maxConcurrentIsCustom
              ) {
                return prev;
              }
              return res.user;
            });
          }
        })
        .catch(() => {
          // 401 is handled globally by unauthorizedHandler
        })
        .finally(() => {
          pingInFlight = false;
        });
    }, 60_000);

    const idleCheckTimer = window.setInterval(() => {
      const idleMinutes = effectiveIdleMinutesRef.current;
      if (idleMinutes <= 0) return;
      if (Date.now() - lastInteractionAtRef.current >= idleMinutes * 60_000) {
        const message = `Sua sessão foi encerrada automaticamente após ${idleMinutes} min de inatividade.`;
        void lxcClient.logout().catch(() => {});
        clearClientSession({ code: 'SESSION_IDLE_EXPIRED', message });
      }
    }, 5_000);

    return () => {
      for (const evt of directEvents) {
        window.removeEventListener(evt, markInteraction);
      }
      window.removeEventListener('scroll', markInteraction, true);
      window.removeEventListener('mousemove', handleMouseMove);
      window.clearInterval(pingTimer);
      window.clearInterval(idleCheckTimer);
    };
  }, [authUser?.id, clearClientSession]);

  // Real-time session WebSocket + 30s background sync (never resets idle clock or server lastActivityAt)
  useEffect(() => {
    if (!authUser || authUser.passwordChangeRequired) return;

    let disposed = false;
    let activeSocket: WebSocket | null = null;
    let heartbeatTimer: number | null = null;
    let reconnectTimer: number | null = null;
    let reconnectDelay = 3000;

    const cleanupSocket = () => {
      if (heartbeatTimer !== null) {
        window.clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      if (activeSocket) {
        try {
          activeSocket.onclose = null;
          activeSocket.onmessage = null;
          activeSocket.close();
        } catch {
          // ignore
        }
        activeSocket = null;
      }
    };

    const connectSessionWs = async () => {
      if (disposed) return;
      try {
        const ticket = await lxcClient.getWsTicket(true);
        if (disposed) return;
        const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const ws = new WebSocket(
          `${proto}//${window.location.host}/api/auth/session-ws?ticket=${encodeURIComponent(ticket)}`
        );
        activeSocket = ws;

        ws.onopen = () => {
          reconnectDelay = 3000;
          heartbeatTimer = window.setInterval(() => {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: 'PING' }));
            }
          }, 25_000);
        };

        ws.onmessage = (event) => {
          try {
            const payload = JSON.parse(String(event.data)) as {
              type?: string;
              code?: SessionTerminationNotice['code'];
              reason?: string;
              user?: AuthUser;
            };
            if (payload.type === 'SESSION_TERMINATED') {
              disposed = true;
              cleanupSocket();
              clearClientSession({
                code: payload.code,
                message:
                  payload.reason ||
                  'Sua sessão foi encerrada pelo servidor. Faça login novamente.',
              });
            } else if (payload.type === 'POLICY_UPDATED' && payload.user) {
              // Update effective policy in-place WITHOUT touching lastInteractionAtRef
              setAuthUser(payload.user);
            }
          } catch {
            // ignore non-JSON frames
          }
        };

        ws.onclose = (event) => {
          if (heartbeatTimer !== null) {
            window.clearInterval(heartbeatTimer);
            heartbeatTimer = null;
          }
          if (disposed) return;
          if (event.code === 4401 || event.code === 4402 || event.code === 4400) {
            return;
          }
          reconnectTimer = window.setTimeout(() => {
            reconnectDelay = Math.min(reconnectDelay * 2, 15_000);
            void connectSessionWs();
          }, reconnectDelay);
        };
      } catch {
        if (!disposed) {
          reconnectTimer = window.setTimeout(() => {
            reconnectDelay = Math.min(reconnectDelay * 2, 15_000);
            void connectSessionWs();
          }, reconnectDelay);
        }
      }
    };

    void connectSessionWs();

    const bgSyncTimer = window.setInterval(() => {
      void lxcClient
        .getAuthStatus(true)
        .then((status) => {
          if (disposed) return;
          if (!status.authenticated || !status.user) {
            clearClientSession({
              code: status.terminationCode,
              message:
                status.terminationReason ||
                'Sua sessão foi encerrada. Faça login novamente.',
            });
            return;
          }
          // Sync updated effective policy without touching lastInteractionAtRef
          setAuthUser((prev) => {
            if (!prev) return status.user;
            const prevPolicy = prev.effectiveSessionPolicy;
            const nextPolicy = status.user!.effectiveSessionPolicy;
            if (
              prevPolicy.sessionIdleTimeoutMinutes === nextPolicy.sessionIdleTimeoutMinutes &&
              prevPolicy.maxConcurrentSessions === nextPolicy.maxConcurrentSessions &&
              prevPolicy.idleTimeoutIsCustom === nextPolicy.idleTimeoutIsCustom &&
              prevPolicy.maxConcurrentIsCustom === nextPolicy.maxConcurrentIsCustom &&
              prev.activeSessionsCount === status.user!.activeSessionsCount
            ) {
              return prev;
            }
            return status.user;
          });
        })
        .catch(() => {
          // ignore transient network errors during background sync
        });
    }, 30_000);

    return () => {
      disposed = true;
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
      }
      window.clearInterval(bgSyncTimer);
      cleanupSocket();
    };
  }, [authUser?.id, authUser?.passwordChangeRequired, clearClientSession]);

  const handleSnoozeTwoFactor = async () => {
    setIsSnoozingTwoFactor(true);
    try {
      const updatedUser = await lxcClient.snoozeTwoFactorReminder(3);
      setAuthUser(updatedUser);
    } catch {
      // Keep banner visible if server failed to persist snooze
    } finally {
      setIsSnoozingTwoFactor(false);
    }
  };

  const handleLogout = async () => {
    await lxcClient.logout();
    setSessionNotice(null);
    clearClientSession(null);
    await checkAuthStatus();
  };

  const loadContainers = useCallback(async () => {
    try {
      const response = await lxcClient.listContainers();
      setContainers(response.containers);
    } catch {
      // LxcView surfaces errors directly when on the containers section
    }
  }, []);

  const loadEnvironmentOptions = useCallback(async () => {
    try {
      const [distroList, netDefaults] = await Promise.all([
        lxcClient.listDistros(),
        lxcClient.getNetworkDefaults(),
      ]);
      setDistros(distroList);
      setNetworkDefaults(netDefaults);
    } catch {
      // Keep default options when offline/unavailable
    }
    try {
      const overview = await lxcClient.getLxcOverview();
      setLxcCachedImages(overview.images);
    } catch {
      // Ignore if overview unavailable
    }
    try {
      const pools = await lxcClient.getIpPools();
      setIpPoolOverview(pools);
    } catch {
      // Scoped users or offline fallback
    }
  }, []);

  const openCreateContainerModal = useCallback(
    (imageRef: string | null = null) => {
      setPreselectedLxcImage(imageRef);
      setCreateError(null);
      setIsCreateModalOpen(true);
      void Promise.all([
        lxcClient.getNetworkDefaults().then(setNetworkDefaults).catch(() => {}),
        lxcClient.getIpPools().then(setIpPoolOverview).catch(() => {}),
      ]);
    },
    []
  );

  const loadHostMetrics = useCallback(async (silent = false) => {
    if (!silent) {
      setIsLoadingHost(true);
    }
    setHostError(null);
    try {
      const data = await lxcClient.getHostMetrics(silent);
      setHostMetrics(data);
    } catch (error) {
      setHostError(
        error instanceof Error
          ? error.message
          : 'Não foi possível carregar as métricas do servidor.'
      );
    } finally {
      setIsLoadingHost(false);
    }
  }, []);

  const handleConsumeRequestedLxcSubTab = useCallback(() => {
    setRequestedLxcSubTab(null);
  }, []);

  const handleIpPoolsChanged = useCallback((poolsOverview: IpPoolOverviewResponse) => {
    setIpPoolOverview(poolsOverview);
    void lxcClient.getNetworkDefaults().then(setNetworkDefaults).catch(() => {});
  }, []);

  useEffect(() => {
    if (!authUser || authUser.passwordChangeRequired) return;
    if (!isSectionAllowed(activeSection, authUser)) {
      setActiveSection(resolveFallbackSection(authUser));
    }
  }, [authUser, activeSection]);

  const authUserId = authUser?.id ?? null;
  const authPasswordChangeRequired = Boolean(authUser?.passwordChangeRequired);
  const authFirstAllowedContainer = authUser?.allowedContainers?.[0] ?? null;
  const authIsScoped = authUser ? authUser.allowedContainers !== null : false;
  const canLoadContainersList = Boolean(
    authUser &&
      (authUser.permissions.containersView ||
        authUser.permissions.filesRead ||
        authUser.permissions.firewallView ||
        authUser.permissions.usersManage)
  );
  const canLoadEnvOptions = Boolean(authUser?.permissions.containersView);
  const canViewHostMetrics = Boolean(authUser?.permissions.hostView);

  useEffect(() => {
    if (!authUserId || authPasswordChangeRequired) return;
    if (authIsScoped) {
      setFileTarget('container');
      setFileContainerName((prev) => prev ?? authFirstAllowedContainer);
    }
    if (canLoadContainersList) {
      void loadContainers();
    } else {
      setContainers([]);
    }
    if (canLoadEnvOptions) {
      void loadEnvironmentOptions();
    }
  }, [
    authUserId,
    authPasswordChangeRequired,
    authIsScoped,
    authFirstAllowedContainer,
    canLoadContainersList,
    canLoadEnvOptions,
    loadContainers,
    loadEnvironmentOptions,
  ]);

  useEffect(() => {
    if (!authUserId || authPasswordChangeRequired || activeSection !== 'server' || !canViewHostMetrics) {
      return;
    }
    void loadHostMetrics(Boolean(hostMetrics));
    if (hostPollMs <= 0) return;

    const timer = setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      void loadHostMetrics(true);
    }, hostPollMs);

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        void loadHostMetrics(true);
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authUserId, authPasswordChangeRequired, activeSection, canViewHostMetrics, hostPollMs, loadHostMetrics]);

  const runContainerAction = async (
    name: string,
    action: 'start' | 'stop' | 'restart' | 'delete'
  ) => {
    setBusyContainers((prev) => ({ ...prev, [name]: action }));
    try {
      if (action === 'delete') {
        await lxcClient.deleteContainer(name);
        setContainers((prev) => prev.filter((item) => item.name !== name));
        if (logsContainerName === name) {
          setLogsContainerName(null);
        }
        if (terminalContainerName === name) {
          setTerminalContainerName(null);
        }
      } else {
        const updated =
          action === 'start'
            ? await lxcClient.startContainer(name)
            : action === 'stop'
              ? await lxcClient.stopContainer(name)
              : await lxcClient.restartContainer(name);

        setContainers((prev) =>
          prev.map((item) => (item.name === name ? updated : item))
        );
      }
      setLxcRefreshToken((prev) => prev + 1);
      if (action === 'delete') {
        void lxcClient.getIpPools().then(setIpPoolOverview).catch(() => {});
      }
    } finally {
      setBusyContainers((prev) => {
        const next = { ...prev };
        delete next[name];
        return next;
      });
    }
  };

  const handleSafeStartContainer = (name: string) => {
    setGlobalActionError(null);
    void runContainerAction(name, 'start').catch((error) => {
      setGlobalActionError(
        error instanceof Error ? error.message : `Não foi possível iniciar o contêiner "${name}".`
      );
    });
  };

  const handleCreateContainer = async (payload: CreateContainerPayload) => {
    setIsCreating(true);
    setCreateError(null);
    try {
      const created = await lxcClient.createContainer(payload);
      setContainers((prev) => [created, ...prev]);
      setIsCreateModalOpen(false);
      setLxcRefreshToken((prev) => prev + 1);
      void Promise.all([
        lxcClient.getNetworkDefaults().then(setNetworkDefaults).catch(() => {}),
        lxcClient.getIpPools().then(setIpPoolOverview).catch(() => {}),
      ]);
    } catch (error) {
      setCreateError(
        error instanceof Error ? error.message : 'Não foi possível criar o contêiner.'
      );
    } finally {
      setIsCreating(false);
    }
  };

  const handleExpandDisk = async (name: string, newSizeGb: number) => {
    setIsExpandingDisk(true);
    setExpandError(null);
    try {
      const updated = await lxcClient.expandDisk(name, newSizeGb);
      setContainers((prev) =>
        prev.map((item) => (item.name === name ? updated : item))
      );
      setExpandTarget(null);
      setLxcRefreshToken((prev) => prev + 1);
    } catch (error) {
      setExpandError(
        error instanceof Error ? error.message : 'Não foi possível expandir o disco.'
      );
    } finally {
      setIsExpandingDisk(false);
    }
  };

  const openEditConfig = useCallback(async (name: string) => {
    setEditTargetName(name);
    setEditConfig(null);
    setEditConfigError(null);
    setIsLoadingEditConfig(true);
    try {
      const cfg = await lxcClient.getContainerConfig(name);
      setEditConfig(cfg);
    } catch (error) {
      setEditConfigError(
        error instanceof Error ? error.message : 'Não foi possível carregar os parâmetros.'
      );
    } finally {
      setIsLoadingEditConfig(false);
    }
  }, []);

  const handleSaveContainerConfig = async (
    originalName: string,
    payload: UpdateContainerConfigPayload
  ) => {
    setIsSavingEditConfig(true);
    setEditConfigError(null);
    try {
      const result = await lxcClient.updateContainerConfig(originalName, payload);
      setContainers((prev) =>
        prev.map((item) => (item.name === originalName ? result.container : item))
      );
      if (logsContainerName === originalName && result.container.name !== originalName) {
        setLogsContainerName(result.container.name);
      }
      if (terminalContainerName === originalName && result.container.name !== originalName) {
        setTerminalContainerName(result.container.name);
      }
      setEditTargetName(null);
      setEditConfig(null);
      setLxcRefreshToken((prev) => prev + 1);
      void Promise.all([
        lxcClient.getNetworkDefaults().then(setNetworkDefaults).catch(() => {}),
        lxcClient.getIpPools().then(setIpPoolOverview).catch(() => {}),
      ]);
    } catch (error) {
      setEditConfigError(
        error instanceof Error ? error.message : 'Não foi possível salvar os parâmetros.'
      );
    } finally {
      setIsSavingEditConfig(false);
    }
  };

  const logsContainer = useMemo(
    () => containers.find((item) => item.name === logsContainerName) ?? null,
    [containers, logsContainerName]
  );

  const terminalContainer = useMemo(
    () => containers.find((item) => item.name === terminalContainerName) ?? null,
    [containers, terminalContainerName]
  );

  if (authChecking) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50 dark:bg-slate-950 text-slate-500 dark:text-slate-400 text-sm">
        Verificando sessão...
      </div>
    );
  }

  if (!authUser) {
    return (
      <AuthScreen
        needsSetup={needsSetup}
        envManaged={envManaged}
        isDark={isDark}
        sessionNotice={sessionNotice}
        onDismissSessionNotice={() => setSessionNotice(null)}
        onToggleTheme={handleToggleTheme}
        onAuthenticated={handleAuthenticated}
      />
    );
  }

  if (authUser.passwordChangeRequired) {
    return (
      <ForcePasswordChangeScreen
        user={authUser}
        isDark={isDark}
        onToggleTheme={handleToggleTheme}
        onPasswordChanged={(session) => {
          setAccessToken(session.token);
          setAuthUser(session.user);
        }}
        onLogout={() => void handleLogout()}
      />
    );
  }

  const shouldShowTwoFactorBanner = Boolean(
    !authUser.envManaged &&
      !authUser.twoFactorEnabled &&
      (!authUser.twoFactorRemindAfter ||
        Number.isNaN(Date.parse(authUser.twoFactorRemindAfter)) ||
        Date.now() >= Date.parse(authUser.twoFactorRemindAfter))
  );

  return (
    <div className="min-h-screen flex bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100">
      <Sidebar
        activeSection={activeSection}
        onSelectSection={setActiveSection}
        username={authUser.username}
        permissions={authUser.permissions}
        allowedContainers={authUser.allowedContainers}
        twoFactorEnabled={authUser.twoFactorEnabled}
        onOpenTwoFactor={() => setIsTwoFactorOpen(true)}
        onOpenChangePassword={() => setIsChangePasswordOpen(true)}
        onLogout={() => void handleLogout()}
        isDark={isDark}
        onToggleTheme={handleToggleTheme}
        mobileOpen={mobileMenuOpen}
        onCloseMobile={() => setMobileMenuOpen(false)}
      />

      <div className="flex-1 min-w-0 flex flex-col">
        <header className="sticky top-0 z-20 h-16 px-4 sm:px-6 flex items-center justify-between gap-4 bg-white/95 dark:bg-slate-900/95 backdrop-blur-sm border-b border-slate-200 dark:border-slate-800">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="Abrir menu lateral"
              className="lg:hidden p-2 -ml-2 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-md"
            >
              <Menu className="w-5 h-5" />
            </button>
            <nav
              aria-label="Localização"
              className="flex items-center gap-2 text-sm text-slate-500 dark:text-slate-400 truncate"
            >
              <span className="hidden sm:inline">Gerenciador de LXC</span>
              <span className="hidden sm:inline" aria-hidden="true">
                /
              </span>
              <span className="font-display font-semibold text-slate-900 dark:text-slate-100 truncate">
                {SECTION_LABELS[activeSection]}
              </span>
            </nav>
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            {activeSection === 'server' && (
              <button
                type="button"
                onClick={() => void loadHostMetrics(false)}
                disabled={isLoadingHost}
                className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg transition-colors duration-150 whitespace-nowrap shrink-0"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isLoadingHost ? 'animate-spin' : ''}`} />
                <span className="hidden sm:inline">Atualizar</span>
              </button>
            )}
          </div>
        </header>

        <main className="flex-1 px-4 sm:px-6 py-6 max-w-7xl w-full mx-auto">
          {globalActionError && (
            <div className="mb-4 flex items-center justify-between gap-3 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-200">
              <span>{globalActionError}</span>
              <button
                type="button"
                onClick={() => setGlobalActionError(null)}
                className="text-xs font-medium underline hover:no-underline shrink-0"
              >
                Fechar
              </button>
            </div>
          )}
          {shouldShowTwoFactorBanner && (
            <TwoFactorReminderBanner
              isSnoozing={isSnoozingTwoFactor}
              onConfigureNow={() => setIsTwoFactorOpen(true)}
              onSnoozeThreeDays={() => void handleSnoozeTwoFactor()}
            />
          )}
          <Suspense
            fallback={
              <div className="flex min-h-[260px] items-center justify-center rounded-xl border border-slate-200 bg-white p-8 text-sm text-slate-500 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-400">
                <RefreshCw className="mr-2.5 h-4 w-4 animate-spin text-blue-600 dark:text-blue-400" />
                Carregando módulo...
              </div>
            }
          >
            {activeSection === 'manual' ? (
              <SystemManualView />
            ) : activeSection === 'images' &&
              authUser.allowedContainers === null &&
              (authUser.permissions.containersView || authUser.permissions.dockerView) ? (
              <ImagesView
                permissions={authUser.permissions}
                distros={distros}
                onCreateLxcWithImage={(imageRef) => {
                  openCreateContainerModal(imageRef);
                }}
                onCreateDockerWithImage={(imageRef) => {
                  setPendingDockerCreateImage(imageRef);
                  setActiveSection('docker');
                }}
                onImagesChanged={() => {
                  void loadEnvironmentOptions();
                  setLxcRefreshToken((prev) => prev + 1);
                }}
              />
            ) : activeSection === 'docker' && authUser.permissions.dockerView ? (
              <DockerView
                permissions={authUser.permissions}
                initialCreateImage={pendingDockerCreateImage}
                onConsumeInitialCreateImage={() => setPendingDockerCreateImage(null)}
                onOpenImagesTab={
                  authUser.allowedContainers === null ? () => setActiveSection('images') : undefined
                }
                onOpenContainerBackup={
                  authUser.permissions.usersManage && authUser.allowedContainers === null
                    ? (containerName, action) => {
                        setPendingBackupContainerTarget({
                          kind: 'docker',
                          name: containerName,
                          action,
                        });
                        setActiveSection('backup');
                      }
                    : undefined
                }
              />
            ) : activeSection === 'firewall' && authUser.permissions.firewallView ? (
              <FirewallView
                containers={containers}
                canManage={authUser.permissions.firewallManage}
                isGlobalAccess={authUser.allowedContainers === null}
              />
            ) : activeSection === 'users' &&
              authUser.permissions.usersManage &&
              authUser.allowedContainers === null ? (
              <UsersConfigView
                currentUser={authUser}
                containers={containers}
                activeMdnsUrl={hostMetrics?.mdns?.active ? hostMetrics.mdns.url : null}
                sessionTempPasswords={sessionTempPasswords}
                onStoreSessionPassword={(userId, tempPassword) => {
                  setSessionTempPasswords((prev) => ({ ...prev, [userId]: tempPassword }));
                }}
                onClearSessionPassword={(userId) => {
                  setSessionTempPasswords((prev) => {
                    if (!(userId in prev)) return prev;
                    const next = { ...prev };
                    delete next[userId];
                    return next;
                  });
                }}
                onSelfUpdated={async () => {
                  const status = await lxcClient.getAuthStatus();
                  if (status.authenticated && status.user) {
                    setAuthUser(status.user);
                  }
                }}
              />
            ) : activeSection === 'security' &&
              authUser.permissions.usersManage &&
              authUser.allowedContainers === null ? (
              <HttpsSecurityView />
            ) : activeSection === 'backup' &&
              authUser.permissions.usersManage &&
              authUser.allowedContainers === null ? (
              <BackupView
                initialContainerTarget={pendingBackupContainerTarget}
                onConsumeInitialTarget={() => setPendingBackupContainerTarget(null)}
                onRestored={() => {
                  setLxcRefreshToken((prev) => prev + 1);
                  void lxcClient
                    .getAuthStatus()
                    .then((status) => {
                      if (status.authenticated && status.user) {
                        setAuthUser(status.user);
                      }
                    })
                    .catch(() => {});
                }}
              />
            ) : activeSection === 'server' && authUser.permissions.hostView ? (
              <ServerMonitorView
                metrics={hostMetrics}
                isLoading={isLoadingHost}
                errorMessage={hostError}
                pollIntervalMs={hostPollMs}
                canHostTerminal={authUser.permissions.hostTerminal}
                canOpenFiles={authUser.permissions.filesRead}
                canRepairMdns={
                  authUser.permissions.usersManage && authUser.allowedContainers === null
                }
                onChangePollInterval={setHostPollMs}
                onRefresh={() => void loadHostMetrics(false)}
                onOpenHostFiles={() => {
                  if (authUser.allowedContainers !== null) {
                    setFileTarget('container');
                    setFileContainerName(authUser.allowedContainers[0] ?? null);
                  } else if (authUser.permissions.hostTerminal || authUser.permissions.usersManage) {
                    setFileTarget('host');
                    setFileContainerName(null);
                  } else {
                    setFileTarget('container');
                    setFileContainerName(containers[0]?.name ?? null);
                  }
                  setActiveSection('files');
                }}
              />
            ) : activeSection === 'logs' &&
              authUser.allowedContainers === null &&
              (authUser.permissions.hostView || authUser.permissions.containersLogs) ? (
              <LogsView permissions={authUser.permissions} />
            ) : activeSection === 'files' && authUser.permissions.filesRead ? (
              <FileTransferView
                containers={containers}
                allowedContainers={authUser.allowedContainers}
                target={fileTarget}
                selectedContainer={fileContainerName}
                canAccessHost={Boolean(
                  authUser.allowedContainers === null &&
                    (authUser.permissions.hostTerminal || authUser.permissions.usersManage)
                )}
                canWrite={authUser.permissions.filesWrite}
                canPowerContainers={authUser.permissions.containersPower}
                onChangeDestination={(nextTarget, nextContainer) => {
                  setFileTarget(nextTarget);
                  setFileContainerName(nextContainer);
                }}
                onStartContainer={handleSafeStartContainer}
              />
            ) : (
              <LxcView
                permissions={authUser.permissions}
                allowedContainers={authUser.allowedContainers}
                distros={distros}
                networkDefaults={networkDefaults}
                requestedSubTab={requestedLxcSubTab}
                onConsumeRequestedSubTab={handleConsumeRequestedLxcSubTab}
                onIpPoolsChanged={handleIpPoolsChanged}
                refreshToken={lxcRefreshToken}
                busyContainers={busyContainers}
                activeLogsName={logsContainerName}
                activeTerminalName={terminalContainerName}
                onContainersSynced={setContainers}
                onImagesSynced={setLxcCachedImages}
                onStart={(name) => runContainerAction(name, 'start')}
                onStop={(name) => runContainerAction(name, 'stop')}
                onRestart={(name) => runContainerAction(name, 'restart')}
                onDelete={(name) => runContainerAction(name, 'delete')}
                onOpenTerminal={(container) => {
                  setLogsContainerName(null);
                  setTerminalContainerName(container.name);
                }}
                onOpenLogs={(container) => {
                  setTerminalContainerName(null);
                  setLogsContainerName(container.name);
                }}
                onOpenFiles={(container) => {
                  setFileTarget('container');
                  setFileContainerName(container.name);
                  setActiveSection('files');
                }}
                onEditConfig={(container) => void openEditConfig(container.name)}
                onExpandDisk={(container) => {
                  setExpandError(null);
                  setExpandTarget(container);
                }}
                onOpenCreate={() => openCreateContainerModal(null)}
                onOpenCreateWithImage={(imageRef) => openCreateContainerModal(imageRef)}
                onOpenContainerBackup={
                  authUser.permissions.usersManage && authUser.allowedContainers === null
                    ? (containerName, action) => {
                        setPendingBackupContainerTarget({
                          kind: 'lxc',
                          name: containerName,
                          action,
                        });
                        setActiveSection('backup');
                      }
                    : undefined
                }
              />
            )}
          </Suspense>
        </main>
      </div>

      <Suspense fallback={null}>
        {isCreateModalOpen && (
          <CreateContainerModal
            isOpen={isCreateModalOpen}
            isSubmitting={isCreating}
            errorMessage={createError}
            distros={distros}
            cachedImages={lxcCachedImages}
            initialImage={preselectedLxcImage}
            networkDefaults={networkDefaults}
            ipPoolOverview={ipPoolOverview}
            onManageImages={
              authUser.allowedContainers === null ? () => setActiveSection('images') : undefined
            }
            onManageIpPools={
              authUser.allowedContainers === null
                ? () => {
                    setActiveSection('containers');
                    setRequestedLxcSubTab('ip-pools');
                  }
                : undefined
            }
            onManageNetworkDrivers={
              authUser.allowedContainers === null
                ? () => {
                    setActiveSection('containers');
                    setRequestedLxcSubTab('network-drivers');
                  }
                : undefined
            }
            onClose={() => {
              setIsCreateModalOpen(false);
              setPreselectedLxcImage(null);
            }}
            onSubmit={handleCreateContainer}
          />
        )}

        {expandTarget && (
          <ExpandDiskModal
            container={expandTarget}
            isSubmitting={isExpandingDisk}
            errorMessage={expandError}
            onClose={() => setExpandTarget(null)}
            onSubmit={handleExpandDisk}
          />
        )}

        {editTargetName && (
          <EditContainerModal
            isOpen={Boolean(editTargetName)}
            containerName={editTargetName}
            initialConfig={editConfig}
            allowRename={authUser.allowedContainers === null}
            isLoading={isLoadingEditConfig}
            isSubmitting={isSavingEditConfig}
            errorMessage={editConfigError}
            onClose={() => {
              setEditTargetName(null);
              setEditConfig(null);
              setEditConfigError(null);
            }}
            onRetryLoad={() => {
              if (editTargetName) void openEditConfig(editTargetName);
            }}
            onSubmit={handleSaveContainerConfig}
          />
        )}

        {logsContainer && (
          <ContainerLogsDrawer
            container={logsContainer}
            onClose={() => setLogsContainerName(null)}
            onStartContainer={handleSafeStartContainer}
          />
        )}

        {terminalContainer && (
          <ContainerTerminalDrawer
            container={terminalContainer}
            onClose={() => setTerminalContainerName(null)}
            onStartContainer={handleSafeStartContainer}
          />
        )}

        {isChangePasswordOpen && (
          <ChangePasswordModal
            isOpen={isChangePasswordOpen}
            username={authUser.username}
            envManaged={authUser.envManaged}
            passwordMaxAgeDays={authUser.passwordMaxAgeDays}
            passwordExpiresAt={authUser.passwordExpiresAt}
            onClose={() => setIsChangePasswordOpen(false)}
            onPasswordChanged={(session) => {
              setAccessToken(session.token);
              setAuthUser(session.user);
            }}
          />
        )}

        {isTwoFactorOpen && (
          <TwoFactorModal
            isOpen={isTwoFactorOpen}
            user={authUser}
            onClose={() => setIsTwoFactorOpen(false)}
            onUserUpdated={(updatedUser) => setAuthUser(updatedUser)}
            onSessionUpdated={(session) => {
              setAccessToken(session.token);
              setAuthUser(session.user);
            }}
          />
        )}
      </Suspense>
    </div>
  );
}
