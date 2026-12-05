import { Menu, Plus, RefreshCw, Search } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { AuthScreen } from './components/AuthScreen.tsx';
import { ChangePasswordModal } from './components/ChangePasswordModal.tsx';
import { ContainerLogsDrawer } from './components/ContainerLogsDrawer.tsx';
import { ContainerTable } from './components/ContainerTable.tsx';
import { ContainerTerminalDrawer } from './components/ContainerTerminalDrawer.tsx';
import { CreateContainerModal } from './components/CreateContainerModal.tsx';
import { EditContainerModal } from './components/EditContainerModal.tsx';
import { ExpandDiskModal } from './components/ExpandDiskModal.tsx';
import { FileTransferView } from './components/FileTransferView.tsx';
import { FirewallView } from './components/FirewallView.tsx';
import { ForcePasswordChangeScreen } from './components/ForcePasswordChangeScreen.tsx';
import { ServerMonitorView } from './components/ServerMonitorView.tsx';
import { Sidebar, type NavSection } from './components/Sidebar.tsx';
import { SystemManualView } from './components/SystemManualView.tsx';
import { UsersConfigView } from './components/UsersConfigView.tsx';
import {
  lxcClient,
  setAccessToken,
  setUnauthorizedHandler,
} from './services/lxcClient.ts';
import type {
  AuthSessionResponse,
  AuthUser,
  CreateContainerPayload,
  FileTargetKind,
  HostMetricsResponse,
  LxcContainer,
  LxcContainerConfig,
  LxcDistroOption,
  LxcDriverMode,
  NetworkDefaultsResponse,
  UpdateContainerConfigPayload,
} from './types/lxc.ts';

type StatusFilter = 'ALL' | 'RUNNING' | 'STOPPED';

const DEFAULT_NETWORK: NetworkDefaultsResponse = {
  bridge: 'br0',
  suggestedIpCidr: '192.168.1.100/24',
  gateway: '192.168.1.1',
  dns: '192.168.1.1',
};

const SECTION_LABELS: Record<NavSection, string> = {
  containers: 'Contêineres',
  firewall: 'Firewall',
  server: 'Servidor',
  files: 'Arquivos',
  users: 'Usuários',
  manual: 'Manual do Sistema',
};

function isSectionAllowed(section: NavSection, user: AuthUser): boolean {
  switch (section) {
    case 'containers':
      return user.permissions.containersView;
    case 'firewall':
      return user.permissions.firewallView;
    case 'server':
      return user.permissions.hostView;
    case 'files':
      return user.permissions.filesRead;
    case 'users':
      return user.permissions.usersManage;
    case 'manual':
      return true;
  }
}

function resolveFallbackSection(user: AuthUser): NavSection {
  if (user.permissions.containersView) return 'containers';
  if (user.permissions.firewallView) return 'firewall';
  if (user.permissions.hostView) return 'server';
  if (user.permissions.filesRead) return 'files';
  if (user.permissions.usersManage) return 'users';
  return 'manual';
}

export default function App() {
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [isDark, setIsDark] = useState(false);
  const [activeSection, setActiveSection] = useState<NavSection>('containers');

  const [authChecking, setAuthChecking] = useState(true);
  const [needsSetup, setNeedsSetup] = useState(false);
  const [envManaged, setEnvManaged] = useState(false);
  const [authUser, setAuthUser] = useState<AuthUser | null>(null);
  const [isChangePasswordOpen, setIsChangePasswordOpen] = useState(false);

  const [containers, setContainers] = useState<LxcContainer[]>([]);
  const [distros, setDistros] = useState<LxcDistroOption[]>([]);
  const [networkDefaults, setNetworkDefaults] =
    useState<NetworkDefaultsResponse>(DEFAULT_NETWORK);
  const [driverLabel, setDriverLabel] = useState<string>('');
  const [driverMode, setDriverMode] = useState<LxcDriverMode>('sandbox-store');
  const [isLoadingContainers, setIsLoadingContainers] = useState(true);
  const [containersError, setContainersError] = useState<string | null>(null);
  const [busyContainers, setBusyContainers] = useState<Record<string, string>>({});

  const [hostMetrics, setHostMetrics] = useState<HostMetricsResponse | null>(null);
  const [isLoadingHost, setIsLoadingHost] = useState(false);
  const [hostError, setHostError] = useState<string | null>(null);
  const [hostPollMs, setHostPollMs] = useState(5000);

  const [fileTarget, setFileTarget] = useState<FileTargetKind>('host');
  const [fileContainerName, setFileContainerName] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('ALL');

  const [isCreateModalOpen, setIsCreateModalOpen] = useState(false);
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

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setAuthUser(null);
      setLogsContainerName(null);
      setTerminalContainerName(null);
      setEditTargetName(null);
      setIsCreateModalOpen(false);
      setIsChangePasswordOpen(false);
      void checkAuthStatus();
    });
    return () => setUnauthorizedHandler(null);
  }, [checkAuthStatus]);

  const handleAuthenticated = (session: AuthSessionResponse) => {
    setAccessToken(session.token);
    setAuthUser(session.user);
    setEnvManaged(session.envManaged);
    setNeedsSetup(false);
  };

  const handleLogout = async () => {
    await lxcClient.logout();
    setAuthUser(null);
    setLogsContainerName(null);
    setTerminalContainerName(null);
    setHostMetrics(null);
    setContainers([]);
    await checkAuthStatus();
  };

  const loadContainers = useCallback(async () => {
    setIsLoadingContainers(true);
    setContainersError(null);
    try {
      const response = await lxcClient.listContainers();
      setContainers(response.containers);
      setDriverLabel(response.driverLabel);
      setDriverMode(response.driver);
    } catch (error) {
      setContainersError(
        error instanceof Error ? error.message : 'Não foi possível carregar os contêineres.'
      );
    } finally {
      setIsLoadingContainers(false);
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
  }, []);

  const loadHostMetrics = useCallback(async (silent = false) => {
    if (!silent) {
      setIsLoadingHost(true);
    }
    setHostError(null);
    try {
      const data = await lxcClient.getHostMetrics();
      setHostMetrics(data);
    } catch (error) {
      setHostError(
        error instanceof Error
          ? error.message
          : 'Não foi possível carregar as métricas do servidor.'
      );
    } finally {
      if (!silent) {
        setIsLoadingHost(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!authUser || authUser.passwordChangeRequired) return;
    if (!isSectionAllowed(activeSection, authUser)) {
      setActiveSection(resolveFallbackSection(authUser));
    }
  }, [authUser, activeSection]);

  useEffect(() => {
    if (!authUser || authUser.passwordChangeRequired) return;
    if (authUser.allowedContainers !== null) {
      setFileTarget('container');
      setFileContainerName((prev) => prev ?? authUser.allowedContainers?.[0] ?? null);
    }
    if (
      authUser.permissions.containersView ||
      authUser.permissions.filesRead ||
      authUser.permissions.firewallView ||
      authUser.permissions.usersManage
    ) {
      void loadContainers();
    } else {
      setContainers([]);
      setIsLoadingContainers(false);
    }
    if (authUser.permissions.containersView) {
      void loadEnvironmentOptions();
    }
  }, [authUser, loadContainers, loadEnvironmentOptions]);

  useEffect(() => {
    if (
      !authUser ||
      authUser.passwordChangeRequired ||
      activeSection !== 'server' ||
      !authUser.permissions.hostView
    ) {
      return;
    }
    void loadHostMetrics(Boolean(hostMetrics));
    if (hostPollMs <= 0) return;

    const timer = setInterval(() => {
      void loadHostMetrics(true);
    }, hostPollMs);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authUser, activeSection, hostPollMs, loadHostMetrics]);

  const runContainerAction = async (
    name: string,
    action: 'start' | 'stop' | 'restart' | 'delete'
  ) => {
    setBusyContainers((prev) => ({ ...prev, [name]: action }));
    setContainersError(null);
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
    } catch (error) {
      setContainersError(
        error instanceof Error ? error.message : `Falha ao executar ação em "${name}".`
      );
    } finally {
      setBusyContainers((prev) => {
        const next = { ...prev };
        delete next[name];
        return next;
      });
    }
  };

  const handleCreateContainer = async (payload: CreateContainerPayload) => {
    setIsCreating(true);
    setCreateError(null);
    try {
      const created = await lxcClient.createContainer(payload);
      setContainers((prev) => [created, ...prev]);
      setIsCreateModalOpen(false);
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
    } catch (error) {
      setEditConfigError(
        error instanceof Error ? error.message : 'Não foi possível salvar os parâmetros.'
      );
    } finally {
      setIsSavingEditConfig(false);
    }
  };

  const filteredContainers = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    return containers.filter((container) => {
      if (statusFilter !== 'ALL' && container.state !== statusFilter) {
        return false;
      }
      if (!query) return true;
      return (
        container.name.toLowerCase().includes(query) ||
        container.image.toLowerCase().includes(query) ||
        container.filesystem.toLowerCase().includes(query) ||
        container.bridge.toLowerCase().includes(query) ||
        (container.ipv4 ?? '').toLowerCase().includes(query)
      );
    });
  }, [containers, searchQuery, statusFilter]);

  const logsContainer = useMemo(
    () => containers.find((item) => item.name === logsContainerName) ?? null,
    [containers, logsContainerName]
  );

  const terminalContainer = useMemo(
    () => containers.find((item) => item.name === terminalContainerName) ?? null,
    [containers, terminalContainerName]
  );

  const stats = useMemo(() => {
    const total = containers.length;
    const running = containers.filter((c) => c.state === 'RUNNING').length;
    const stopped = containers.filter((c) => c.state === 'STOPPED').length;
    return { total, running, stopped };
  }, [containers]);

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
        onToggleTheme={() => setIsDark((prev) => !prev)}
        onAuthenticated={handleAuthenticated}
      />
    );
  }

  if (authUser.passwordChangeRequired) {
    return (
      <ForcePasswordChangeScreen
        user={authUser}
        isDark={isDark}
        onToggleTheme={() => setIsDark((prev) => !prev)}
        onPasswordChanged={(session) => {
          setAccessToken(session.token);
          setAuthUser(session.user);
        }}
        onLogout={() => void handleLogout()}
      />
    );
  }

  return (
    <div className="min-h-screen flex bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100">
      <Sidebar
        activeSection={activeSection}
        onSelectSection={setActiveSection}
        username={authUser.username}
        permissions={authUser.permissions}
        onOpenChangePassword={() => setIsChangePasswordOpen(true)}
        onLogout={() => void handleLogout()}
        isDark={isDark}
        onToggleTheme={() => setIsDark((prev) => !prev)}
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
            {(activeSection === 'containers' || activeSection === 'server') && (
              <button
                type="button"
                onClick={() => {
                  if (activeSection === 'server') {
                    void loadHostMetrics(false);
                  } else {
                    void loadContainers();
                  }
                }}
                disabled={activeSection === 'server' ? isLoadingHost : isLoadingContainers}
                className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg transition-colors duration-150 whitespace-nowrap shrink-0"
              >
                <RefreshCw
                  className={`w-3.5 h-3.5 ${
                    (activeSection === 'server' ? isLoadingHost : isLoadingContainers)
                      ? 'animate-spin'
                      : ''
                  }`}
                />
                <span className="hidden sm:inline">Atualizar</span>
              </button>
            )}

            {activeSection === 'containers' &&
              authUser.permissions.containersCreate &&
              authUser.allowedContainers === null && (
                <button
                  type="button"
                  onClick={() => {
                    setCreateError(null);
                    setIsCreateModalOpen(true);
                  }}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-lg transition-colors duration-150 whitespace-nowrap shrink-0"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Novo Contêiner</span>
                </button>
              )}
          </div>
        </header>

        <main className="flex-1 px-4 sm:px-6 py-6 max-w-7xl w-full mx-auto">
          {activeSection === 'manual' ? (
            <SystemManualView />
          ) : activeSection === 'firewall' && authUser.permissions.firewallView ? (
            <FirewallView
              containers={containers}
              canManage={authUser.permissions.firewallManage}
            />
          ) : activeSection === 'users' && authUser.permissions.usersManage ? (
            <UsersConfigView
              currentUser={authUser}
              containers={containers}
              onSelfUpdated={async () => {
                const status = await lxcClient.getAuthStatus();
                if (status.authenticated && status.user) {
                  setAuthUser(status.user);
                }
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
              onChangePollInterval={setHostPollMs}
              onRefresh={() => void loadHostMetrics(false)}
              onOpenHostFiles={() => {
                if (authUser.allowedContainers !== null) {
                  setFileTarget('container');
                  setFileContainerName(authUser.allowedContainers[0] ?? null);
                } else {
                  setFileTarget('host');
                  setFileContainerName(null);
                }
                setActiveSection('files');
              }}
            />
          ) : activeSection === 'files' && authUser.permissions.filesRead ? (
            <FileTransferView
              containers={containers}
              allowedContainers={authUser.allowedContainers}
              target={fileTarget}
              selectedContainer={fileContainerName}
              canWrite={authUser.permissions.filesWrite}
              canPowerContainers={authUser.permissions.containersPower}
              onChangeDestination={(nextTarget, nextContainer) => {
                setFileTarget(nextTarget);
                setFileContainerName(nextContainer);
              }}
              onStartContainer={(name) => void runContainerAction(name, 'start')}
            />
          ) : (
            <div className="space-y-6">
              <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
                <div>
                  <h1 className="font-display text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-100">
                    Contêineres LXC
                  </h1>
                  <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
                    Modo de execução: {driverLabel || 'Verificando ambiente'}
                    {driverMode === 'sandbox-store'
                      ? ' · Recursos do Shell Script (v1.0.0) integrados'
                      : ''}
                  </p>
                </div>

                <div className="flex items-center gap-6 text-sm border-t sm:border-t-0 pt-3 sm:pt-0 border-slate-200 dark:border-slate-800">
                  <div>
                    <span className="text-slate-500 dark:text-slate-400">Total </span>
                    <span className="font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100">
                      {stats.total}
                    </span>
                  </div>
                  <div>
                    <span className="text-slate-500 dark:text-slate-400">Em execução </span>
                    <span className="font-mono tabular-nums font-semibold text-emerald-700 dark:text-emerald-400">
                      {stats.running}
                    </span>
                  </div>
                  <div>
                    <span className="text-slate-500 dark:text-slate-400">Parados </span>
                    <span className="font-mono tabular-nums font-semibold text-slate-700 dark:text-slate-300">
                      {stats.stopped}
                    </span>
                  </div>
                </div>
              </div>

              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="relative flex-1 max-w-sm">
                  <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="search"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Buscar por nome, sistema, bridge ou IP..."
                    aria-label="Buscar contêineres"
                    className="w-full pl-9 pr-3 py-2 text-sm bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                  />
                </div>

                <div
                  role="group"
                  aria-label="Filtrar por estado"
                  className="inline-flex items-center gap-1 p-1 bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg self-start"
                >
                  {(
                    [
                      { id: 'ALL', label: 'Todos' },
                      { id: 'RUNNING', label: 'Em execução' },
                      { id: 'STOPPED', label: 'Parados' },
                    ] as const
                  ).map((tab) => (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => setStatusFilter(tab.id)}
                      className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors duration-150 whitespace-nowrap shrink-0 ${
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

              {containersError && (
                <div className="flex items-center justify-between gap-4 px-4 py-3 text-sm text-rose-800 dark:text-rose-200 bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-900 rounded-lg">
                  <span>{containersError}</span>
                  <button
                    type="button"
                    onClick={() => void loadContainers()}
                    className="text-xs font-semibold underline whitespace-nowrap"
                  >
                    Tentar novamente
                  </button>
                </div>
              )}

              <ContainerTable
                containers={filteredContainers}
                permissions={authUser.permissions}
                isLoading={isLoadingContainers}
                busyContainers={busyContainers}
                activeLogsName={logsContainerName}
                activeTerminalName={terminalContainerName}
                onStart={(name) => void runContainerAction(name, 'start')}
                onStop={(name) => void runContainerAction(name, 'stop')}
                onRestart={(name) => void runContainerAction(name, 'restart')}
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
                onDelete={(name) => void runContainerAction(name, 'delete')}
                onCreateFirst={() => {
                  setCreateError(null);
                  setIsCreateModalOpen(true);
                }}
              />
            </div>
          )}
        </main>
      </div>

      <CreateContainerModal
        isOpen={isCreateModalOpen}
        isSubmitting={isCreating}
        errorMessage={createError}
        distros={distros}
        networkDefaults={networkDefaults}
        onClose={() => setIsCreateModalOpen(false)}
        onSubmit={handleCreateContainer}
      />

      <ExpandDiskModal
        container={expandTarget}
        isSubmitting={isExpandingDisk}
        errorMessage={expandError}
        onClose={() => setExpandTarget(null)}
        onSubmit={handleExpandDisk}
      />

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

      <ContainerLogsDrawer
        container={logsContainer}
        onClose={() => setLogsContainerName(null)}
        onStartContainer={(name) => void runContainerAction(name, 'start')}
      />

      <ContainerTerminalDrawer
        container={terminalContainer}
        onClose={() => setTerminalContainerName(null)}
        onStartContainer={(name) => void runContainerAction(name, 'start')}
      />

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
    </div>
  );
}
