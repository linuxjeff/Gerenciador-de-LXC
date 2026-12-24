import {
  ArrowUp,
  Box,
  CheckCircle2,
  ChevronRight,
  Download,
  File as FileIcon,
  Folder,
  FolderPlus,
  Play,
  Server,
  Trash2,
  Upload,
  XCircle,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type FormEvent } from 'react';
import { lxcClient } from '../services/lxcClient.ts';
import type {
  FileEntry,
  FileTargetKind,
  LxcContainer,
  LxcDriverMode,
} from '../types/lxc.ts';

interface FileTransferViewProps {
  containers: LxcContainer[];
  allowedContainers: string[] | null;
  target: FileTargetKind;
  selectedContainer: string | null;
  canAccessHost: boolean;
  canWrite: boolean;
  canPowerContainers: boolean;
  onChangeDestination: (target: FileTargetKind, containerName: string | null) => void;
  onStartContainer: (name: string) => void;
}

interface UploadItemState {
  id: string;
  filename: string;
  sizeBytes: number;
  progress: number;
  status: 'uploading' | 'done' | 'error';
  error?: string;
}

function formatBytes(bytes: number): string {
  if (bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let idx = 0;
  let value = bytes;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  const decimals = idx >= 2 ? 1 : 0;
  return `${value.toFixed(decimals)} ${units[idx]}`;
}

function formatDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '--';
  return date.toLocaleString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function getParentPath(current: string): string {
  if (current === '/' || !current) return '/';
  const parts = current.split('/').filter(Boolean);
  parts.pop();
  return parts.length === 0 ? '/' : `/${parts.join('/')}`;
}

export function FileTransferView({
  containers,
  allowedContainers,
  target,
  selectedContainer,
  canAccessHost,
  canWrite,
  canPowerContainers,
  onChangeDestination,
  onStartContainer,
}: FileTransferViewProps) {
  const isContainerScoped = allowedContainers !== null;
  const hostAllowed = !isContainerScoped && canAccessHost;
  const [currentPath, setCurrentPath] = useState('/root');
  const [pathInput, setPathInput] = useState('/root');
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [driver, setDriver] = useState<LxcDriverMode>('sandbox-store');
  const [maxUploadBytes, setMaxUploadBytes] = useState(512 * 1024 * 1024);
  const [isLoading, setIsLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const [isDragging, setIsDragging] = useState(false);
  const [uploads, setUploads] = useState<UploadItemState[]>([]);
  const [isCreatingFolder, setIsCreatingFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [busyItemPath, setBusyItemPath] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (hostAllowed) return;
    const allowedName = allowedContainers?.[0] ?? selectedContainer ?? containers[0]?.name ?? null;
    if (target !== 'container' || (isContainerScoped && allowedName && selectedContainer !== allowedName)) {
      onChangeDestination('container', allowedName);
    }
  }, [hostAllowed, isContainerScoped, allowedContainers, containers, target, selectedContainer, onChangeDestination]);

  const activeContainer = useMemo(
    () =>
      target === 'container'
        ? containers.find((c) => c.name === selectedContainer) ?? null
        : null,
    [containers, target, selectedContainer]
  );

  const loadDirectory = useCallback(
    async (pathToLoad: string) => {
      if (target === 'container' && !selectedContainer) {
        setEntries([]);
        return;
      }
      setIsLoading(true);
      setErrorMessage(null);
      try {
        const res = await lxcClient.listFiles(target, selectedContainer, pathToLoad);
        setEntries(res.entries);
        setCurrentPath(res.currentPath);
        setPathInput(res.currentPath);
        setDriver(res.driver);
        setMaxUploadBytes(res.maxUploadBytes);
      } catch (error) {
        setEntries([]);
        setErrorMessage(
          error instanceof Error ? error.message : 'Não foi possível listar este diretório.'
        );
      } finally {
        setIsLoading(false);
      }
    },
    [target, selectedContainer]
  );

  useEffect(() => {
    setCurrentPath('/root');
    setPathInput('/root');
    void loadDirectory('/root');
  }, [target, selectedContainer, activeContainer?.state, loadDirectory]);

  const handleUploadFiles = async (fileList: FileList | File[]) => {
    const files = Array.from(fileList);
    if (files.length === 0) return;

    const batch: UploadItemState[] = files.map((file, idx) => ({
      id: `${Date.now()}-${idx}-${file.name}`,
      filename: file.name,
      sizeBytes: file.size,
      progress: 0,
      status: 'uploading',
    }));

    setUploads((prev) => [...batch, ...prev].slice(0, 12));
    setErrorMessage(null);

    let anySucceeded = false;
    for (let i = 0; i < files.length; i += 1) {
      const file = files[i];
      const itemId = batch[i].id;
      try {
        await lxcClient.uploadFile(target, selectedContainer, currentPath, file, (pct) => {
          setUploads((prev) =>
            prev.map((u) => (u.id === itemId ? { ...u, progress: pct } : u))
          );
        });
        anySucceeded = true;
        setUploads((prev) =>
          prev.map((u) => (u.id === itemId ? { ...u, progress: 100, status: 'done' } : u))
        );
      } catch (error) {
        const msg = error instanceof Error ? error.message : 'Falha no envio.';
        setUploads((prev) =>
          prev.map((u) => (u.id === itemId ? { ...u, status: 'error', error: msg } : u))
        );
      }
    }

    if (anySucceeded) {
      await loadDirectory(currentPath);
    }
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setIsDragging(false);
    if (event.dataTransfer.files && event.dataTransfer.files.length > 0) {
      void handleUploadFiles(event.dataTransfer.files);
    }
  };

  const handleNavigateSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void loadDirectory(pathInput.trim() || '/root');
  };

  const handleCreateFolder = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = newFolderName.trim();
    if (!trimmed) return;
    setErrorMessage(null);
    try {
      await lxcClient.createDirectory(target, selectedContainer, currentPath, trimmed);
      setNewFolderName('');
      setIsCreatingFolder(false);
      await loadDirectory(currentPath);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : 'Erro ao criar pasta.');
    }
  };

  const handleDownload = async (entry: FileEntry) => {
    setBusyItemPath(entry.path);
    setErrorMessage(null);
    try {
      const blob = await lxcClient.downloadFileBlob(target, selectedContainer, entry.path);
      const blobUrl = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = blobUrl;
      anchor.download = entry.name;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(blobUrl);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : 'Erro ao baixar arquivo.');
    } finally {
      setBusyItemPath(null);
    }
  };

  const handleDelete = async (entry: FileEntry) => {
    setBusyItemPath(entry.path);
    setErrorMessage(null);
    try {
      await lxcClient.deleteFilePath(target, selectedContainer, entry.path);
      await loadDirectory(currentPath);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : 'Erro ao remover item.');
    } finally {
      setBusyItemPath(null);
    }
  };

  const breadcrumbs = useMemo(() => {
    const parts = currentPath.split('/').filter(Boolean);
    const items: Array<{ label: string; path: string }> = [{ label: '/', path: '/' }];
    let acc = '';
    for (const part of parts) {
      acc += `/${part}`;
      items.push({ label: part, path: acc });
    }
    return items;
  }, [currentPath]);

  const quickShortcuts =
    target === 'host'
      ? ['/root', '/tmp', '/opt', '/var/lib/lxc']
      : ['/root', '/tmp', '/opt', '/etc'];

  const isContainerStoppedError =
    target === 'container' && activeContainer && activeContainer.state !== 'RUNNING' && Boolean(errorMessage);

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-100">
            Transferência de Arquivos
          </h1>
          <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
            Envie, baixe e organize arquivos diretamente no servidor host ou dentro de qualquer contêiner LXC
            {driver === 'sandbox-store' ? ' · Armazenamento isolado no preview' : ''}.
          </p>
        </div>

        {canWrite && (
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setIsCreatingFolder((prev) => !prev)}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg transition-colors whitespace-nowrap"
            >
              <FolderPlus className="w-3.5 h-3.5" />
              <span>Nova pasta</span>
            </button>

            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-lg transition-colors whitespace-nowrap"
            >
              <Upload className="w-3.5 h-3.5" />
              <span>Enviar arquivos</span>
            </button>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              className="hidden"
              onChange={(e) => {
                if (e.target.files) {
                  void handleUploadFiles(e.target.files);
                  e.target.value = '';
                }
              }}
            />
          </div>
        )}
      </div>

      {/* Destination Selector Bar */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 space-y-4">
        <div className="flex flex-col md:flex-row md:items-center gap-3">
          <div
            role="group"
            aria-label="Tipo de destino"
            className="inline-flex items-center gap-1 p-1 bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-lg self-start shrink-0"
          >
            {hostAllowed && (
              <button
                type="button"
                onClick={() => onChangeDestination('host', null)}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                  target === 'host'
                    ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                }`}
              >
                <Server className="w-3.5 h-3.5" />
                <span>Servidor Host</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => {
                const fallbackName = selectedContainer ?? containers[0]?.name ?? null;
                onChangeDestination('container', fallbackName);
              }}
              disabled={containers.length === 0}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap disabled:opacity-45 ${
                target === 'container'
                  ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
              }`}
            >
              <Box className="w-3.5 h-3.5" />
              <span>Contêiner LXC</span>
            </button>
          </div>

          {target === 'container' && (
            <div className="flex-1 max-w-xs">
              <label htmlFor="file-target-container" className="sr-only">
                Selecionar contêiner
              </label>
              <select
                id="file-target-container"
                value={selectedContainer ?? ''}
                onChange={(e) => onChangeDestination('container', e.target.value || null)}
                className="w-full px-3 py-2 text-xs font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
              >
                {containers.map((c) => (
                  <option key={c.name} value={c.name}>
                    {c.name} ({c.state === 'RUNNING' ? 'em execução' : 'parado'})
                  </option>
                ))}
              </select>
            </div>
          )}

          <form onSubmit={handleNavigateSubmit} className="flex-1 flex items-center gap-2">
            <label htmlFor="file-path-input" className="sr-only">
              Caminho do diretório
            </label>
            <input
              id="file-path-input"
              type="text"
              value={pathInput}
              onChange={(e) => setPathInput(e.target.value)}
              placeholder="/root"
              className="flex-1 min-w-0 px-3 py-2 text-xs font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
            />
            <button
              type="submit"
              className="px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              Ir
            </button>
          </form>
        </div>

        {/* Shortcuts & Breadcrumb */}
        <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-slate-100 dark:border-slate-800/80 text-xs">
          <div className="flex flex-wrap items-center gap-1 min-w-0">
            <button
              type="button"
              onClick={() => void loadDirectory(getParentPath(currentPath))}
              disabled={currentPath === '/'}
              title="Subir um nível"
              aria-label="Voltar ao diretório pai"
              className="p-1 mr-1 text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 rounded disabled:opacity-40"
            >
              <ArrowUp className="w-3.5 h-3.5" />
            </button>

            {breadcrumbs.map((crumb, idx) => (
              <span key={crumb.path} className="inline-flex items-center gap-1">
                {idx > 0 && <ChevronRight className="w-3 h-3 text-slate-400" />}
                <button
                  type="button"
                  onClick={() => void loadDirectory(crumb.path)}
                  className={`px-1.5 py-0.5 rounded font-mono hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors ${
                    idx === breadcrumbs.length - 1
                      ? 'font-semibold text-slate-900 dark:text-slate-100'
                      : 'text-slate-500 dark:text-slate-400'
                  }`}
                >
                  {crumb.label}
                </button>
              </span>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2 text-slate-500 dark:text-slate-400">
            <span>Atalhos:</span>
            {quickShortcuts.map((dir) => (
              <button
                key={dir}
                type="button"
                onClick={() => void loadDirectory(dir)}
                className="font-mono hover:text-slate-900 dark:hover:text-slate-100 underline decoration-slate-300 dark:decoration-slate-700 underline-offset-2"
              >
                {dir}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Inline Create Folder Bar */}
      {canWrite && isCreatingFolder && (
        <form
          onSubmit={(e) => void handleCreateFolder(e)}
          className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4"
        >
          <input
            type="text"
            value={newFolderName}
            onChange={(e) => setNewFolderName(e.target.value)}
            placeholder={`Nome da nova pasta em ${currentPath}`}
            autoFocus
            className="flex-1 px-3 py-2 text-sm bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
          />
          <div className="flex items-center gap-2">
            <button
              type="submit"
              className="px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-sky-600 dark:hover:bg-sky-500 rounded-lg"
            >
              Criar pasta
            </button>
            <button
              type="button"
              onClick={() => {
                setIsCreatingFolder(false);
                setNewFolderName('');
              }}
              className="px-3 py-2 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg"
            >
              Cancelar
            </button>
          </div>
        </form>
      )}

      {/* Drag-and-Drop Upload Zone */}
      {canWrite && (
        <div
          onDragOver={(e) => {
            e.preventDefault();
            setIsDragging(true);
          }}
          onDragLeave={() => setIsDragging(false)}
          onDrop={handleDrop}
          onClick={() => fileInputRef.current?.click()}
          role="button"
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              fileInputRef.current?.click();
            }
          }}
          className={`cursor-pointer rounded-xl border border-dashed px-6 py-7 text-center transition-colors ${
            isDragging
              ? 'border-sky-500 bg-sky-50/70 dark:bg-sky-950/30'
              : 'border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 hover:border-slate-400 dark:hover:border-slate-600'
          }`}
        >
          <Upload className="w-5 h-5 mx-auto text-slate-500 dark:text-slate-400" />
          <p className="mt-2 text-sm font-medium text-slate-900 dark:text-slate-100">
            Arraste arquivos aqui ou clique para selecionar
          </p>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            Destino atual:{' '}
            <span className="font-mono text-slate-700 dark:text-slate-200">
              {target === 'host' ? 'Servidor Host' : `Contêiner ${selectedContainer ?? '-'}`}:
              {currentPath}
            </span>
            <span aria-hidden="true"> · </span>
            <span>Limite de {formatBytes(maxUploadBytes)} por arquivo</span>
          </p>
        </div>
      )}

      {/* Upload Queue / Progress */}
      {uploads.length > 0 && (
        <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
          <div className="px-4 py-2.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
            <h2 className="text-xs font-semibold text-slate-700 dark:text-slate-200">
              Transferências recentes
            </h2>
            <button
              type="button"
              onClick={() => setUploads([])}
              className="text-xs text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100"
            >
              Limpar lista
            </button>
          </div>
          <div className="divide-y divide-slate-100 dark:divide-slate-800/70">
            {uploads.map((item) => (
              <div key={item.id} className="px-4 py-2.5 flex items-center justify-between gap-4 text-xs">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono font-medium text-slate-900 dark:text-slate-100 truncate">
                      {item.filename}
                    </span>
                    <span className="font-mono tabular-nums text-slate-500 dark:text-slate-400 shrink-0">
                      {formatBytes(item.sizeBytes)}
                    </span>
                  </div>
                  {item.status === 'uploading' && (
                    <div className="mt-1.5 h-1.5 w-full rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
                      <div
                        className="h-full bg-sky-600 dark:bg-sky-400 transition-all duration-150"
                        style={{ width: `${item.progress}%` }}
                      />
                    </div>
                  )}
                  {item.error && (
                    <p className="mt-1 text-rose-700 dark:text-rose-400">{item.error}</p>
                  )}
                </div>
                <div className="shrink-0 font-mono tabular-nums">
                  {item.status === 'done' ? (
                    <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-400 font-medium">
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      <span>Enviado</span>
                    </span>
                  ) : item.status === 'error' ? (
                    <span className="inline-flex items-center gap-1 text-rose-700 dark:text-rose-400 font-medium">
                      <XCircle className="w-3.5 h-3.5" />
                      <span>Erro</span>
                    </span>
                  ) : (
                    <span className="text-sky-700 dark:text-sky-400 font-medium">
                      {item.progress}%
                    </span>
                  )}
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {errorMessage && (
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-sm text-rose-800 dark:text-rose-200 bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-900 rounded-lg">
          <span>{errorMessage}</span>
          <div className="flex items-center gap-2">
            {isContainerStoppedError && activeContainer && canPowerContainers && (
              <button
                type="button"
                onClick={() => onStartContainer(activeContainer.name)}
                className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-white bg-emerald-600 hover:bg-emerald-500 rounded-md whitespace-nowrap"
              >
                <Play className="w-3 h-3" />
                <span>Iniciar contêiner</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => void loadDirectory(currentPath)}
              className="text-xs font-semibold underline whitespace-nowrap"
            >
              Tentar novamente
            </button>
          </div>
        </div>
      )}

      {/* Directory Listing Table */}
      <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
          <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
            Conteúdo de <span className="font-mono">{currentPath}</span>
          </h2>
          <span className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
            {entries.length} {entries.length === 1 ? 'item' : 'itens'}
          </span>
        </div>

        {isLoading ? (
          <div className="divide-y divide-slate-100 dark:divide-slate-800">
            {[0, 1, 2, 3].map((row) => (
              <div key={row} className="px-4 h-11 flex items-center justify-between animate-pulse">
                <div className="h-3.5 w-48 rounded bg-slate-200 dark:bg-slate-800" />
                <div className="h-3.5 w-24 rounded bg-slate-100 dark:bg-slate-800/70" />
              </div>
            ))}
          </div>
        ) : entries.length === 0 ? (
          <div className="px-6 py-12 text-center text-sm text-slate-500 dark:text-slate-400">
            Este diretório está vazio. Arraste arquivos acima ou clique em{' '}
            <span className="font-medium text-slate-700 dark:text-slate-200">Enviar arquivos</span>.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/70 text-slate-500 dark:text-slate-400">
                  <th className="py-2.5 px-4 font-medium">Nome</th>
                  <th className="py-2.5 px-3 font-medium hidden sm:table-cell">Permissões</th>
                  <th className="py-2.5 px-3 font-medium text-right">Tamanho</th>
                  <th className="py-2.5 px-3 font-medium text-right hidden md:table-cell">Modificado</th>
                  <th className="py-2.5 px-4 font-medium text-right">Ações</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
                {entries.map((entry) => {
                  const isBusy = busyItemPath === entry.path;
                  return (
                    <tr
                      key={entry.path}
                      className="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors"
                    >
                      <td className="py-2.5 px-4 max-w-[280px]">
                        {entry.type === 'directory' ? (
                          <button
                            type="button"
                            onClick={() => void loadDirectory(entry.path)}
                            className="inline-flex items-center gap-2 font-mono font-medium text-slate-900 dark:text-slate-100 hover:text-sky-600 dark:hover:text-sky-400 truncate max-w-full"
                          >
                            <Folder className="w-4 h-4 text-sky-600 dark:text-sky-400 shrink-0" />
                            <span className="truncate">{entry.name}/</span>
                          </button>
                        ) : (
                          <span className="inline-flex items-center gap-2 font-mono text-slate-800 dark:text-slate-200 truncate max-w-full">
                            <FileIcon className="w-4 h-4 text-slate-400 shrink-0" />
                            <span className="truncate">{entry.name}</span>
                          </span>
                        )}
                      </td>
                      <td className="py-2.5 px-3 font-mono text-slate-500 dark:text-slate-400 hidden sm:table-cell">
                        {entry.permissions}
                      </td>
                      <td className="py-2.5 px-3 font-mono tabular-nums text-right text-slate-700 dark:text-slate-300">
                        {entry.type === 'directory' ? '—' : formatBytes(entry.sizeBytes)}
                      </td>
                      <td className="py-2.5 px-3 font-mono tabular-nums text-right text-slate-500 dark:text-slate-400 hidden md:table-cell">
                        {formatDate(entry.modifiedAt)}
                      </td>
                      <td className="py-2.5 px-4 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1.5">
                          {entry.type === 'file' && (
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => void handleDownload(entry)}
                              title={`Baixar ${entry.name}`}
                              aria-label={`Baixar ${entry.name}`}
                              className="p-1.5 text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-md disabled:opacity-45"
                            >
                              <Download className="w-3.5 h-3.5" />
                            </button>
                          )}
                          {canWrite && (
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => void handleDelete(entry)}
                              title={`Remover ${entry.name}`}
                              aria-label={`Remover ${entry.name}`}
                              className="p-1.5 text-slate-500 dark:text-slate-400 hover:text-rose-700 dark:hover:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 border border-slate-200 dark:border-slate-700 rounded-md disabled:opacity-45"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
