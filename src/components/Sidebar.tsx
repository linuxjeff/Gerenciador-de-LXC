import {
  Archive,
  BookOpen,
  Boxes,
  Container,
  Download,
  FolderUp,
  HardDriveDownload,
  KeyRound,
  Lock,
  LogOut,
  Moon,
  ScrollText,
  Server,
  Shield,
  ShieldCheck,
  Sun,
  Users,
  X,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { lxcClient } from '../services/lxcClient.ts';
import type { UserPermissions } from '../types/lxc.ts';

export type NavSection =
  | 'containers'
  | 'docker'
  | 'images'
  | 'firewall'
  | 'server'
  | 'logs'
  | 'files'
  | 'users'
  | 'security'
  | 'backup'
  | 'manual';

interface DebStatus {
  available: boolean;
  filename: string;
  sizeBytes: number | null;
}

interface SidebarProps {
  activeSection: NavSection;
  onSelectSection: (section: NavSection) => void;
  username: string;
  permissions: UserPermissions;
  allowedContainers: string[] | null;
  twoFactorEnabled: boolean;
  onOpenTwoFactor: () => void;
  onOpenChangePassword: () => void;
  onLogout: () => void;
  isDark: boolean;
  onToggleTheme: () => void;
  mobileOpen: boolean;
  onCloseMobile: () => void;
}

export function Sidebar({
  activeSection,
  onSelectSection,
  username,
  permissions,
  allowedContainers,
  twoFactorEnabled,
  onOpenTwoFactor,
  onOpenChangePassword,
  onLogout,
  isDark,
  onToggleTheme,
  mobileOpen,
  onCloseMobile,
}: SidebarProps) {
  const [debStatus, setDebStatus] = useState<DebStatus | null>(null);
  const [isDownloadingDeb, setIsDownloadingDeb] = useState(false);

  const canDownloadDeb =
    allowedContainers === null && (permissions.hostView || permissions.usersManage);

  useEffect(() => {
    if (!canDownloadDeb) {
      setDebStatus(null);
      return;
    }
    lxcClient
      .getDebStatus()
      .then((data) => setDebStatus(data))
      .catch(() => setDebStatus(null));
  }, [canDownloadDeb]);

  const handleDownloadDeb = async () => {
    if (!debStatus?.available || isDownloadingDeb) return;
    setIsDownloadingDeb(true);
    try {
      const blob = await lxcClient.downloadDebBlob();
      const blobUrl = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = blobUrl;
      anchor.download = debStatus.filename;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(blobUrl);
    } finally {
      setIsDownloadingDeb(false);
    }
  };

  const sizeLabel =
    debStatus?.sizeBytes != null
      ? `${(debStatus.sizeBytes / (1024 * 1024)).toFixed(2)} MB`
      : null;

  const navItems: Array<{
    id: NavSection;
    label: string;
    icon: typeof Boxes;
    visible: boolean;
  }> = [
    { id: 'containers', label: 'Contêineres', icon: Boxes, visible: permissions.containersView },
    { id: 'docker', label: 'Docker', icon: Container, visible: permissions.dockerView },
    {
      id: 'images',
      label: 'Imagens',
      icon: HardDriveDownload,
      visible:
        allowedContainers === null && (permissions.containersView || permissions.dockerView),
    },
    { id: 'firewall', label: 'Firewall', icon: Shield, visible: permissions.firewallView },
    { id: 'server', label: 'Servidor', icon: Server, visible: permissions.hostView },
    {
      id: 'logs',
      label: 'Logs',
      icon: ScrollText,
      visible:
        allowedContainers === null && (permissions.hostView || permissions.containersLogs),
    },
    { id: 'files', label: 'Arquivos', icon: FolderUp, visible: permissions.filesRead },
    {
      id: 'users',
      label: 'Usuários',
      icon: Users,
      visible: permissions.usersManage && allowedContainers === null,
    },
    {
      id: 'security',
      label: 'HTTPS / TLS',
      icon: Lock,
      visible: permissions.usersManage && allowedContainers === null,
    },
    {
      id: 'backup',
      label: 'Backup',
      icon: Archive,
      visible: permissions.usersManage && allowedContainers === null,
    },
    { id: 'manual', label: 'Manual', icon: BookOpen, visible: true },
  ];

  const visibleNavItems = navItems.filter((item) => item.visible);

  const sidebarContent = (
    <div className="flex h-full flex-col justify-between bg-white dark:bg-slate-900 border-r border-slate-200 dark:border-slate-800">
      <div>
        <div className="flex items-center justify-between px-5 h-16 border-b border-slate-200 dark:border-slate-800">
          <span className="font-display text-base font-bold tracking-tight text-slate-900 dark:text-slate-100 whitespace-nowrap shrink-0">
            Gerenciador de LXC
          </span>
          <button
            type="button"
            onClick={onCloseMobile}
            aria-label="Fechar menu lateral"
            className="lg:hidden p-2 -mr-2 text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100 rounded-md"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <nav aria-label="Navegação principal" className="p-3 space-y-1">
          {visibleNavItems.map((item) => {
            const Icon = item.icon;
            const isActive = activeSection === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  onSelectSection(item.id);
                  onCloseMobile();
                }}
                aria-current={isActive ? 'page' : undefined}
                className={`w-full flex items-center gap-3 px-3 py-2.5 text-sm font-medium rounded-lg transition-colors duration-150 whitespace-nowrap focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-600 ${
                  isActive
                    ? 'bg-slate-100 text-slate-900 dark:bg-slate-800 dark:text-slate-100'
                    : 'text-slate-600 hover:text-slate-900 hover:bg-slate-50 dark:text-slate-400 dark:hover:text-slate-100 dark:hover:bg-slate-800/50'
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>
      </div>

      <div className="p-4 border-t border-slate-200 dark:border-slate-800 space-y-2.5">
        <div className="flex items-center justify-between gap-2 px-1">
          <span className="text-xs font-medium text-slate-600 dark:text-slate-300 truncate">
            Sessão: <span className="font-mono">{username}</span>
          </span>
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={onOpenTwoFactor}
              title={
                twoFactorEnabled
                  ? 'Autenticação em dois fatores (2FA ativa)'
                  : 'Configurar autenticação em dois fatores (2FA)'
              }
              aria-label="Autenticação em dois fatores"
              className={`p-1.5 rounded-md transition-colors hover:bg-slate-100 dark:hover:bg-slate-800 ${
                twoFactorEnabled
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : 'text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
              }`}
            >
              <ShieldCheck className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={onOpenChangePassword}
              title="Alterar senha"
              aria-label="Alterar senha"
              className="p-1.5 text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-md transition-colors"
            >
              <KeyRound className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={onLogout}
              title="Sair do painel"
              aria-label="Sair do painel"
              className="p-1.5 text-slate-500 hover:text-rose-600 dark:text-slate-400 dark:hover:text-rose-400 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-md transition-colors"
            >
              <LogOut className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {debStatus?.available && (
          <button
            type="button"
            onClick={() => void handleDownloadDeb()}
            disabled={isDownloadingDeb}
            title={`Baixar ${debStatus.filename}`}
            className="w-full flex items-center justify-between gap-2 px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-300 bg-slate-50 dark:bg-slate-800/70 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg transition-colors duration-150 disabled:opacity-50 whitespace-nowrap"
          >
            <span className="truncate">
              {isDownloadingDeb ? 'Baixando .deb...' : 'Instalador .deb'}
            </span>
            <span className="inline-flex items-center gap-1.5 font-mono text-[11px] text-slate-500 dark:text-slate-400 shrink-0">
              {sizeLabel && <span>{sizeLabel}</span>}
              <Download className="w-3.5 h-3.5" />
            </span>
          </button>
        )}

        <button
          type="button"
          onClick={onToggleTheme}
          className="w-full flex items-center justify-between px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-300 bg-slate-50 dark:bg-slate-800/70 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg transition-colors duration-150 whitespace-nowrap"
        >
          <span>{isDark ? 'Modo claro' : 'Modo escuro'}</span>
          {isDark ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
        </button>
      </div>
    </div>
  );

  return (
    <>
      <aside className="hidden lg:block w-56 xl:w-64 shrink-0 h-screen sticky top-0">
        {sidebarContent}
      </aside>

      {mobileOpen && (
        <div className="fixed inset-0 z-40 lg:hidden flex">
          <div
            className="fixed inset-0 bg-slate-950/40 backdrop-blur-[1px]"
            onClick={onCloseMobile}
            aria-hidden="true"
          />
          <aside className="relative z-50 w-64 max-w-[80vw] h-full">
            {sidebarContent}
          </aside>
        </div>
      )}
    </>
  );
}
