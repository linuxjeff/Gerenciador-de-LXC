import {
  CheckCircle2,
  FolderUp,
  HardDrive,
  PauseCircle,
  Play,
  RotateCw,
  ScrollText,
  SlidersHorizontal,
  Square,
  Terminal,
  Trash2,
} from 'lucide-react';
import type { LxcContainer, UserPermissions } from '../types/lxc.ts';

interface ContainerTableProps {
  containers: LxcContainer[];
  permissions: UserPermissions;
  isLoading: boolean;
  busyContainers: Record<string, string>;
  activeLogsName: string | null;
  activeTerminalName: string | null;
  onStart: (name: string) => void;
  onStop: (name: string) => void;
  onRestart: (name: string) => void;
  onOpenTerminal: (container: LxcContainer) => void;
  onOpenLogs: (container: LxcContainer) => void;
  onOpenFiles: (container: LxcContainer) => void;
  onEditConfig: (container: LxcContainer) => void;
  onExpandDisk: (container: LxcContainer) => void;
  onDelete: (name: string) => void;
  onCreateFirst: () => void;
}

function StateCell({ state }: { state: LxcContainer['state'] }) {
  if (state === 'RUNNING') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-700 dark:text-emerald-400 whitespace-nowrap">
        <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
        <span>Em execução</span>
      </span>
    );
  }

  if (state === 'FROZEN') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-amber-700 dark:text-amber-400 whitespace-nowrap">
        <PauseCircle className="w-3.5 h-3.5 shrink-0" />
        <span>Pausado</span>
      </span>
    );
  }

  return (
    <span className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-500 dark:text-slate-400 whitespace-nowrap">
      <Square className="w-3.5 h-3.5 shrink-0" />
      <span>Parado</span>
    </span>
  );
}

function ActionButtons({
  container,
  permissions,
  activeAction,
  isLogsOpen,
  isTerminalOpen,
  onStart,
  onStop,
  onRestart,
  onOpenTerminal,
  onOpenLogs,
  onOpenFiles,
  onEditConfig,
  onExpandDisk,
  onDelete,
}: {
  container: LxcContainer;
  permissions: UserPermissions;
  activeAction?: string;
  isLogsOpen: boolean;
  isTerminalOpen: boolean;
  onStart: (name: string) => void;
  onStop: (name: string) => void;
  onRestart: (name: string) => void;
  onOpenTerminal: (container: LxcContainer) => void;
  onOpenLogs: (container: LxcContainer) => void;
  onOpenFiles: (container: LxcContainer) => void;
  onEditConfig: (container: LxcContainer) => void;
  onExpandDisk: (container: LxcContainer) => void;
  onDelete: (name: string) => void;
}) {
  const isBusy = Boolean(activeAction);
  const isRunning = container.state === 'RUNNING';
  const canExpand = container.backingStore !== 'dir' && permissions.containersConfig;
  const hasAnyAction =
    permissions.containersPower ||
    permissions.containersTerminal ||
    permissions.containersLogs ||
    permissions.filesRead ||
    permissions.containersConfig ||
    permissions.containersDelete;

  if (!hasAnyAction) {
    return (
      <span className="text-xs text-slate-400 dark:text-slate-500 whitespace-nowrap">
        Somente leitura
      </span>
    );
  }

  return (
    <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
      {permissions.containersPower &&
        (isRunning ? (
          <button
            type="button"
            disabled={isBusy}
            onClick={() => onStop(container.name)}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-rose-700 dark:text-rose-300 bg-rose-50 dark:bg-rose-950/50 hover:bg-rose-100 dark:hover:bg-rose-900/60 border border-rose-200 dark:border-rose-900 rounded-md transition-colors duration-150 disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            <Square className="w-3 h-3" />
            <span>{activeAction === 'stop' ? 'Parando...' : 'Parar'}</span>
          </button>
        ) : (
          <button
            type="button"
            disabled={isBusy}
            onClick={() => onStart(container.name)}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/50 hover:bg-emerald-100 dark:hover:bg-emerald-900/60 border border-emerald-200 dark:border-emerald-900 rounded-md transition-colors duration-150 disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            <Play className="w-3 h-3" />
            <span>{activeAction === 'start' ? 'Iniciando...' : 'Iniciar'}</span>
          </button>
        ))}

      {permissions.containersTerminal && (
        <button
          type="button"
          onClick={() => onOpenTerminal(container)}
          title="Acessar terminal interativo"
          aria-label={`Abrir terminal de ${container.name}`}
          className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium border rounded-md transition-colors duration-150 whitespace-nowrap shrink-0 ${
            isTerminalOpen
              ? 'text-sky-700 dark:text-sky-300 bg-sky-50 dark:bg-sky-950/60 border-sky-300 dark:border-sky-800'
              : 'text-slate-700 dark:text-slate-300 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border-slate-200 dark:border-slate-700'
          }`}
        >
          <Terminal className="w-3 h-3" />
          <span>Terminal</span>
        </button>
      )}

      {permissions.containersLogs && (
        <button
          type="button"
          onClick={() => onOpenLogs(container)}
          title="Abrir logs ao vivo"
          aria-label={`Ver logs de ${container.name}`}
          className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium border rounded-md transition-colors duration-150 whitespace-nowrap shrink-0 ${
            isLogsOpen
              ? 'text-sky-700 dark:text-sky-300 bg-sky-50 dark:bg-sky-950/60 border-sky-300 dark:border-sky-800'
              : 'text-slate-700 dark:text-slate-300 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border-slate-200 dark:border-slate-700'
          }`}
        >
          <ScrollText className="w-3 h-3" />
          <span>Logs</span>
        </button>
      )}

      {permissions.filesRead && (
        <button
          type="button"
          disabled={isBusy}
          onClick={() => onOpenFiles(container)}
          title="Enviar ou gerenciar arquivos"
          aria-label={`Enviar arquivos para ${container.name}`}
          className="p-1.5 text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-md transition-colors duration-150 disabled:opacity-50"
        >
          <FolderUp className="w-3.5 h-3.5" />
        </button>
      )}

      {permissions.containersConfig && (
        <button
          type="button"
          disabled={isBusy}
          onClick={() => onEditConfig(container)}
          title="Editar todos os parâmetros"
          aria-label={`Editar parâmetros de ${container.name}`}
          className="p-1.5 text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-md transition-colors duration-150 disabled:opacity-50"
        >
          <SlidersHorizontal className="w-3.5 h-3.5" />
        </button>
      )}

      {permissions.containersPower && (
        <button
          type="button"
          disabled={isBusy}
          onClick={() => onRestart(container.name)}
          title="Reiniciar contêiner"
          aria-label={`Reiniciar ${container.name}`}
          className="p-1.5 text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-md transition-colors duration-150 disabled:opacity-50"
        >
          <RotateCw
            className={`w-3.5 h-3.5 ${activeAction === 'restart' ? 'animate-spin' : ''}`}
          />
        </button>
      )}

      {canExpand && (
        <button
          type="button"
          disabled={isBusy}
          onClick={() => onExpandDisk(container)}
          title="Expandir disco virtual"
          aria-label={`Expandir disco de ${container.name}`}
          className="p-1.5 text-slate-600 dark:text-slate-300 hover:text-sky-700 dark:hover:text-sky-400 hover:bg-sky-50 dark:hover:bg-sky-950/40 border border-slate-200 dark:border-slate-700 rounded-md transition-colors duration-150 disabled:opacity-50"
        >
          <HardDrive className="w-3.5 h-3.5" />
        </button>
      )}

      {permissions.containersDelete && (
        <button
          type="button"
          disabled={isBusy}
          onClick={() => onDelete(container.name)}
          title="Remover contêiner"
          aria-label={`Remover ${container.name}`}
          className="p-1.5 text-slate-500 dark:text-slate-400 hover:text-rose-700 dark:hover:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 border border-slate-200 dark:border-slate-700 rounded-md transition-colors duration-150 disabled:opacity-50"
        >
          <Trash2 className="w-3.5 h-3.5" />
        </button>
      )}
    </div>
  );
}

export function ContainerTable({
  containers,
  permissions,
  isLoading,
  busyContainers,
  activeLogsName,
  activeTerminalName,
  onStart,
  onStop,
  onRestart,
  onOpenTerminal,
  onOpenLogs,
  onOpenFiles,
  onEditConfig,
  onExpandDisk,
  onDelete,
  onCreateFirst,
}: ContainerTableProps) {
  if (isLoading) {
    return (
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
        <div className="divide-y divide-slate-200 dark:divide-slate-800">
          {[0, 1, 2, 3].map((row) => (
            <div
              key={row}
              className="flex items-center justify-between px-4 h-12 animate-pulse"
            >
              <div className="flex items-center gap-6">
                <div className="h-3.5 w-36 rounded bg-slate-200 dark:bg-slate-800" />
                <div className="h-3.5 w-24 rounded bg-slate-100 dark:bg-slate-800/70" />
                <div className="hidden md:block h-3.5 w-28 rounded bg-slate-100 dark:bg-slate-800/70" />
              </div>
              <div className="h-7 w-28 rounded bg-slate-100 dark:bg-slate-800/70" />
            </div>
          ))}
        </div>
      </div>
    );
  }

  if (containers.length === 0) {
    return (
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg px-6 py-14 text-center">
        <h3 className="font-display text-base font-semibold text-slate-900 dark:text-slate-100">
          Nenhum contêiner encontrado
        </h3>
        <p className="mt-1.5 text-sm text-slate-500 dark:text-slate-400 max-w-md mx-auto">
          Ajuste os filtros de busca ou crie um novo contêiner LXC para começar a operar o ambiente.
        </p>
        {permissions.containersCreate && (
          <div className="mt-5">
            <button
              type="button"
              onClick={onCreateFirst}
              className="inline-flex items-center px-4 py-2 text-sm font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-lg transition-colors duration-150 whitespace-nowrap"
            >
              Criar primeiro contêiner
            </button>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
      {/* Compact responsive cards on screens narrower than lg (< 1024px) */}
      <div className="lg:hidden divide-y divide-slate-200 dark:divide-slate-800">
        {containers.map((container) => {
          const activeAction = busyContainers[container.name];
          const isLogsOpen = activeLogsName === container.name;
          const isTerminalOpen = activeTerminalName === container.name;

          return (
            <div key={container.name} className="p-4 space-y-3">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="font-medium text-sm text-slate-900 dark:text-slate-100 truncate">
                    {container.name}
                  </div>
                  <div className="text-xs text-slate-500 dark:text-slate-400 font-mono truncate">
                    {container.image} · {container.architecture}
                    {container.autostart ? ' · Autostart' : ''}
                  </div>
                </div>
                <StateCell state={container.state} />
              </div>

              <div className="grid grid-cols-2 gap-x-4 gap-y-2 text-xs">
                <div>
                  <div className="text-slate-500 dark:text-slate-400">Rede Bridge</div>
                  <div className="font-mono tabular-nums text-slate-800 dark:text-slate-200 truncate">
                    {container.ipv4 ?? 'DHCP / Sem IP'}
                  </div>
                  <div className="font-mono text-[11px] text-slate-500 dark:text-slate-400 truncate">
                    {container.bridge}
                    {container.gateway ? ` · GW ${container.gateway}` : ''}
                  </div>
                </div>

                <div>
                  <div className="text-slate-500 dark:text-slate-400">Armazenamento</div>
                  <div className="font-mono tabular-nums text-slate-800 dark:text-slate-200 truncate">
                    {container.diskQuota} · {container.filesystem} ({container.backingStore})
                  </div>
                  <div className="font-mono tabular-nums text-[11px] text-slate-500 dark:text-slate-400 truncate">
                    {container.cpuLimit} / {container.memoryLimit} / {container.swapLimit}
                  </div>
                </div>
              </div>

              <div className="flex justify-start pt-1">
                <ActionButtons
                  container={container}
                  permissions={permissions}
                  activeAction={activeAction}
                  isLogsOpen={isLogsOpen}
                  isTerminalOpen={isTerminalOpen}
                  onStart={onStart}
                  onStop={onStop}
                  onRestart={onRestart}
                  onOpenTerminal={onOpenTerminal}
                  onOpenLogs={onOpenLogs}
                  onOpenFiles={onOpenFiles}
                  onEditConfig={onEditConfig}
                  onExpandDisk={onExpandDisk}
                  onDelete={onDelete}
                />
              </div>
            </div>
          );
        })}
      </div>

      {/* Fluid zero-scroll desktop table (lg and up) */}
      <div className="hidden lg:block">
        <table className="w-full text-left border-collapse table-auto">
          <thead>
            <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-900/80 text-xs font-medium text-slate-500 dark:text-slate-400">
              <th scope="col" className="py-2.5 pl-4 pr-3 whitespace-nowrap">
                Contêiner
              </th>
              <th scope="col" className="py-2.5 px-3 whitespace-nowrap">
                Estado
              </th>
              <th scope="col" className="hidden xl:table-cell py-2.5 px-3 whitespace-nowrap">
                Rede Bridge
              </th>
              <th scope="col" className="py-2.5 px-3 whitespace-nowrap">
                Armazenamento e Recursos
              </th>
              <th scope="col" className="py-2.5 pl-3 pr-4 whitespace-nowrap text-right">
                Ações
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-200 dark:divide-slate-800 text-sm">
            {containers.map((container) => {
              const activeAction = busyContainers[container.name];
              const isLogsOpen = activeLogsName === container.name;
              const isTerminalOpen = activeTerminalName === container.name;

              return (
                <tr
                  key={container.name}
                  className="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors duration-150"
                >
                  <td className="py-2.5 pl-4 pr-3 max-w-[215px]">
                    <div className="font-medium text-slate-900 dark:text-slate-100 truncate">
                      {container.name}
                    </div>
                    <div className="text-xs text-slate-500 dark:text-slate-400 font-mono truncate">
                      {container.image} · {container.architecture}
                      {container.autostart ? ' · Autostart' : ''}
                    </div>
                    <div className="xl:hidden text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums truncate">
                      {container.ipv4 ?? 'DHCP'} · {container.bridge}
                    </div>
                  </td>

                  <td className="py-2.5 px-3 whitespace-nowrap">
                    <StateCell state={container.state} />
                  </td>

                  <td className="hidden xl:table-cell py-2.5 px-3 font-mono tabular-nums text-xs text-slate-700 dark:text-slate-300">
                    <div className="truncate">{container.ipv4 ?? 'DHCP / Sem IP'}</div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                      {container.bridge}
                      {container.gateway ? ` · GW ${container.gateway}` : ''}
                    </div>
                  </td>

                  <td className="py-2.5 px-3 font-mono tabular-nums text-xs text-slate-700 dark:text-slate-300">
                    <div className="truncate">
                      {container.diskQuota} · {container.filesystem} ({container.backingStore})
                    </div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                      {container.cpuLimit} / {container.memoryLimit} / SWAP {container.swapLimit}
                    </div>
                  </td>

                  <td className="py-2.5 pl-3 pr-4 whitespace-nowrap text-right">
                    <ActionButtons
                      container={container}
                      permissions={permissions}
                      activeAction={activeAction}
                      isLogsOpen={isLogsOpen}
                      isTerminalOpen={isTerminalOpen}
                      onStart={onStart}
                      onStop={onStop}
                      onRestart={onRestart}
                      onOpenTerminal={onOpenTerminal}
                      onOpenLogs={onOpenLogs}
                      onOpenFiles={onOpenFiles}
                      onEditConfig={onEditConfig}
                      onExpandDisk={onExpandDisk}
                      onDelete={onDelete}
                    />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
