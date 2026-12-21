import {
  Boxes,
  CheckCircle2,
  CloudUpload,
  Container,
  Copy,
  Download,
  Eye,
  EyeOff,
  HardDrive,
  Lock,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldAlert,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { type DragEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { lxcClient } from '../services/lxcClient.ts';
import type {
  BackupEncryptionMode,
  BackupRestoreUploadCompleteResponse,
  ContainerBackupItem,
  ContainerBackupKind,
  ContainerBackupOverviewResponse,
  ContainerSummaryForBackup,
} from '../types/lxc.ts';

interface ContainerBackupTabProps {
  initialTarget?: {
    kind: ContainerBackupKind;
    name: string;
    action?: 'clone' | 'backup';
  } | null;
  onConsumeInitialTarget?: () => void;
  onContainersChanged?: () => void;
}

const MAGIC_PREFIX = 'GLXCENC1';

function formatBytes(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let val = bytes / 1024;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val.toFixed(val >= 100 ? 0 : val >= 10 ? 1 : 2)} ${units[idx]}`;
}

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  return new Date(ts).toLocaleString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)} s`;
  return `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`;
}

async function detectEncryptedHeader(file: File): Promise<boolean> {
  try {
    const buf = await file.slice(0, 8).arrayBuffer();
    const bytes = new Uint8Array(buf);
    if (bytes.length < 8) return false;
    let text = '';
    for (let i = 0; i < 8; i += 1) text += String.fromCharCode(bytes[i]);
    return text === MAGIC_PREFIX;
  } catch {
    return file.name.toLowerCase().endsWith('.enc');
  }
}

export function ContainerBackupTab({
  initialTarget,
  onConsumeInitialTarget,
  onContainersChanged,
}: ContainerBackupTabProps) {
  const [overview, setOverview] = useState<ContainerBackupOverviewResponse | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [feedback, setFeedback] = useState<{ kind: 'success' | 'error'; text: string } | null>(
    null
  );

  // Filter & Search
  const [kindFilter, setKindFilter] = useState<'all' | ContainerBackupKind>('all');
  const [searchTerm, setSearchTerm] = useState('');

  // Inline Clone Panel
  const [cloneSource, setCloneSource] = useState<ContainerSummaryForBackup | null>(null);
  const [cloneTargetName, setCloneTargetName] = useState('');
  const [cloneNewIp, setCloneNewIp] = useState('');
  const [cloneCopyData, setCloneCopyData] = useState(true);
  const [cloneOmitPorts, setCloneOmitPorts] = useState(true);
  const [cloneStopTemp, setCloneStopTemp] = useState(true);
  const [cloneStartAfter, setCloneStartAfter] = useState(false);
  const [isCloning, setIsCloning] = useState(false);

  // Inline Backup Panel
  const [backupSource, setBackupSource] = useState<ContainerSummaryForBackup | null>(null);
  const [backupEncMode, setBackupEncMode] = useState<BackupEncryptionMode>('none');
  const [backupPassword, setBackupPassword] = useState('');
  const [backupPasswordConfirm, setBackupPasswordConfirm] = useState('');
  const [showBackupPwd, setShowBackupPwd] = useState(false);
  const [backupStopTemp, setBackupStopTemp] = useState(true);
  const [backupIncludeVolumes, setBackupIncludeVolumes] = useState(true);
  const [isCreatingBackup, setIsCreatingBackup] = useState(false);
  const [isStreamingLive, setIsStreamingLive] = useState(false);

  // Import / Upload Container Backup (16 MB chunked)
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const importPwdRef = useRef<HTMLInputElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [isUploading, setIsUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<{
    filename: string;
    uploadedBytes: number;
    totalBytes: number;
    chunkIndex: number;
    totalChunks: number;
    retryNote: string | null;
  } | null>(null);
  const [uploadedFile, setUploadedFile] = useState<BackupRestoreUploadCompleteResponse | null>(
    null
  );
  const [importTargetName, setImportTargetName] = useState('');
  const [importOverwrite, setImportOverwrite] = useState(false);
  const [importNewIp, setImportNewIp] = useState('');
  const [importOmitPorts, setImportOmitPorts] = useState(true);
  const [importRestoreVolumes, setImportRestoreVolumes] = useState(true);
  const [importStartAfter, setImportStartAfter] = useState(false);
  const [importPassword, setImportPassword] = useState('');
  const [importError, setImportError] = useState<string | null>(null);
  const [isRestoringImport, setIsRestoringImport] = useState(false);

  // Stored Backup Restore / Delete / Remote Upload
  const [storedRestoreTarget, setStoredRestoreTarget] = useState<ContainerBackupItem | null>(null);
  const [storedRestoreName, setStoredRestoreName] = useState('');
  const [storedRestoreOverwrite, setStoredRestoreOverwrite] = useState(false);
  const [storedRestoreIp, setStoredRestoreIp] = useState('');
  const [storedRestoreOmitPorts, setStoredRestoreOmitPorts] = useState(true);
  const [storedRestoreVolumes, setStoredRestoreVolumes] = useState(true);
  const [storedRestoreStart, setStoredRestoreStart] = useState(false);
  const [storedRestorePassword, setStoredRestorePassword] = useState('');
  const [storedRestoreError, setStoredRestoreError] = useState<string | null>(null);
  const [isRestoringStored, setIsRestoringStored] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [busyBackupId, setBusyBackupId] = useState<string | null>(null);

  const loadOverview = useCallback(async () => {
    setIsLoading(true);
    try {
      const data = await lxcClient.getContainerBackupOverview();
      setOverview(data);
    } catch (err) {
      setFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Erro ao carregar contêineres e backups.',
      });
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  const openClonePanel = useCallback((ct: ContainerSummaryForBackup) => {
    setBackupSource(null);
    setCloneSource(ct);
    setCloneTargetName(`${ct.name}-copia`);
    setCloneNewIp('');
    setCloneCopyData(true);
    setCloneOmitPorts(true);
    setCloneStopTemp(true);
    setCloneStartAfter(false);
    setFeedback(null);
  }, []);

  const openBackupPanel = useCallback((ct: ContainerSummaryForBackup) => {
    setCloneSource(null);
    setBackupSource(ct);
    setBackupEncMode('none');
    setBackupPassword('');
    setBackupPasswordConfirm('');
    setBackupStopTemp(true);
    setBackupIncludeVolumes(true);
    setFeedback(null);
  }, []);

  useEffect(() => {
    if (!initialTarget || !overview) return;
    const found = overview.containers.find(
      (c) => c.kind === initialTarget.kind && c.name === initialTarget.name
    );
    if (found) {
      if (initialTarget.action === 'clone') {
        openClonePanel(found);
      } else {
        openBackupPanel(found);
      }
    }
    onConsumeInitialTarget?.();
  }, [initialTarget, overview, openClonePanel, openBackupPanel, onConsumeInitialTarget]);

  const filteredContainers = useMemo(() => {
    const list = overview?.containers ?? [];
    const q = searchTerm.trim().toLowerCase();
    return list.filter((ct) => {
      if (kindFilter !== 'all' && ct.kind !== kindFilter) return false;
      if (q && !ct.name.toLowerCase().includes(q) && !ct.image.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [overview?.containers, kindFilter, searchTerm]);

  const triggerDownload = (ticket: string, filename: string) => {
    const url = lxcClient.buildContainerBackupDownloadUrl(ticket);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  const handleCloneSubmit = async () => {
    if (!cloneSource) return;
    setFeedback(null);
    const targetName = cloneTargetName.trim();
    if (!targetName) {
      setFeedback({ kind: 'error', text: 'Informe o nome da nova cópia do contêiner.' });
      return;
    }

    setIsCloning(true);
    try {
      const res = await lxcClient.cloneContainer({
        kind: cloneSource.kind,
        sourceName: cloneSource.name,
        targetName,
        newIpv4Cidr: cloneNewIp.trim() || undefined,
        copyData: cloneCopyData,
        omitHostPorts: cloneOmitPorts,
        stopTemporarily: cloneStopTemp,
        startAfterClone: cloneStartAfter,
      });
      setOverview(res.overview);
      setCloneSource(null);
      setFeedback({
        kind: 'success',
        text: `${res.result.message} (${formatDuration(res.result.durationMs)})`,
      });
      onContainersChanged?.();
    } catch (err) {
      setFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Erro ao clonar contêiner.',
      });
    } finally {
      setIsCloning(false);
    }
  };

  const validateBackupEncryption = (): string | null => {
    if (backupEncMode === 'password') {
      if (backupPassword.trim().length < 6) {
        return 'A senha de criptografia deve ter pelo menos 6 caracteres.';
      }
      if (backupPassword !== backupPasswordConfirm) {
        return 'A confirmação de senha não coincide.';
      }
    }
    if (backupEncMode === 'server-default' && !overview?.hasDefaultPassword) {
      return 'Nenhuma senha padrão está salva no servidor. Configure-a na aba "Programado e Cópias no Servidor".';
    }
    return null;
  };

  const handleCreateStoredBackup = async () => {
    if (!backupSource) return;
    setFeedback(null);
    const err = validateBackupEncryption();
    if (err) {
      setFeedback({ kind: 'error', text: err });
      return;
    }

    setIsCreatingBackup(true);
    try {
      const res = await lxcClient.createContainerBackup({
        kind: backupSource.kind,
        containerName: backupSource.name,
        encryptionMode: backupEncMode,
        password: backupEncMode === 'password' ? backupPassword.trim() : undefined,
        stopTemporarily: backupStopTemp,
        includeVolumes: backupIncludeVolumes,
      });
      setOverview(res.overview);
      setBackupSource(null);
      setFeedback({
        kind: 'success',
        text: `Backup salvo no servidor: ${res.backup.filename} (${formatBytes(res.backup.sizeBytes)}).`,
      });
    } catch (e) {
      setFeedback({
        kind: 'error',
        text: e instanceof Error ? e.message : 'Erro ao salvar backup do contêiner.',
      });
    } finally {
      setIsCreatingBackup(false);
    }
  };

  const handleLiveStreamDownload = async () => {
    if (!backupSource) return;
    setFeedback(null);
    const err = validateBackupEncryption();
    if (err) {
      setFeedback({ kind: 'error', text: err });
      return;
    }

    setIsStreamingLive(true);
    try {
      const issued = await lxcClient.issueContainerBackupDownloadTicket({
        mode: 'live',
        kind: backupSource.kind,
        containerName: backupSource.name,
        encryptionMode: backupEncMode,
        password: backupEncMode === 'password' ? backupPassword.trim() : undefined,
        stopTemporarily: backupStopTemp,
        includeVolumes: backupIncludeVolumes,
      });
      triggerDownload(issued.ticket, issued.filename);
      setFeedback({
        kind: 'success',
        text: `Download direto em streaming iniciado: ${issued.filename}.`,
      });
    } catch (e) {
      setFeedback({
        kind: 'error',
        text: e instanceof Error ? e.message : 'Erro ao iniciar download do contêiner.',
      });
    } finally {
      setIsStreamingLive(false);
    }
  };

  // --- Chunked Import Upload (16 MB blocks with automatic retry) ---
  const handleSelectImportFile = async (file: File) => {
    setFeedback(null);
    setImportError(null);
    setImportPassword('');
    if (uploadedFile?.uploadId) {
      void lxcClient.cancelBackupRestoreUpload(uploadedFile.uploadId).catch(() => {});
      setUploadedFile(null);
    }
    if (file.size <= 0) {
      setImportError('O arquivo selecionado está vazio.');
      return;
    }

    await detectEncryptedHeader(file);
    const controller = new AbortController();
    abortRef.current = controller;
    setIsUploading(true);
    let uploadId: string | null = null;

    try {
      const init = await lxcClient.initBackupRestoreUpload(file.name, file.size);
      uploadId = init.uploadId;
      const chunkSize = init.chunkSizeBytes || 16 * 1024 * 1024;
      const totalChunks = Math.max(1, Math.ceil(file.size / chunkSize));

      let offset = 0;
      let chunkIdx = 0;

      while (offset < file.size) {
        if (controller.signal.aborted) throw new Error('Envio cancelado.');
        const end = Math.min(file.size, offset + chunkSize);
        const slice = file.slice(offset, end);

        setUploadProgress({
          filename: file.name,
          uploadedBytes: offset,
          totalBytes: file.size,
          chunkIndex: chunkIdx + 1,
          totalChunks,
          retryNote: null,
        });

        let attempt = 0;
        let sent = false;
        while (!sent) {
          try {
            await lxcClient.uploadBackupRestoreChunk(uploadId, offset, slice, controller.signal);
            sent = true;
          } catch (chunkErr) {
            if (controller.signal.aborted) throw new Error('Envio cancelado.');
            const status = (chunkErr as { status?: number })?.status;
            if (status && status >= 400 && status < 500) throw chunkErr;
            attempt += 1;
            if (attempt > 4) throw new Error('Falha de rede após 4 tentativas de envio.');
            setUploadProgress({
              filename: file.name,
              uploadedBytes: offset,
              totalBytes: file.size,
              chunkIndex: chunkIdx + 1,
              totalChunks,
              retryNote: `Oscilação de rede — retomando bloco ${chunkIdx + 1}/${totalChunks} (${attempt}/4)...`,
            });
            await new Promise((r) => setTimeout(r, 1000 * Math.pow(2, attempt - 1)));
          }
        }
        offset = end;
        chunkIdx += 1;
        setUploadProgress({
          filename: file.name,
          uploadedBytes: offset,
          totalBytes: file.size,
          chunkIndex: chunkIdx,
          totalChunks,
          retryNote: null,
        });
      }

      const completed = await lxcClient.completeBackupRestoreUpload(uploadId);
      setUploadedFile(completed);
      setUploadProgress(null);
      if (completed.encrypted) {
        setTimeout(() => importPwdRef.current?.focus(), 60);
      }
    } catch (err) {
      if (uploadId) void lxcClient.cancelBackupRestoreUpload(uploadId).catch(() => {});
      setUploadProgress(null);
      setImportError(err instanceof Error ? err.message : 'Erro ao enviar arquivo de backup.');
    } finally {
      setIsUploading(false);
      abortRef.current = null;
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleRestoreImportedFile = async () => {
    if (!uploadedFile) return;
    setImportError(null);
    if (uploadedFile.encrypted && !importPassword) {
      setImportError('Informe a senha para descriptografar este backup de contêiner.');
      importPwdRef.current?.focus();
      return;
    }

    setIsRestoringImport(true);
    try {
      const res = await lxcClient.restoreContainerBackup({
        uploadId: uploadedFile.uploadId,
        targetName: importTargetName.trim() || undefined,
        overwriteExisting: importOverwrite,
        newIpv4Cidr: importNewIp.trim() || undefined,
        omitHostPorts: importOmitPorts,
        restoreVolumes: importRestoreVolumes,
        startAfterRestore: importStartAfter,
        password: uploadedFile.encrypted ? importPassword : undefined,
      });
      setOverview(res.overview);
      setUploadedFile(null);
      setImportPassword('');
      setImportTargetName('');
      setImportNewIp('');
      setFeedback({
        kind: 'success',
        text: `Contêiner ${res.result.kind.toUpperCase()} "${res.result.targetName}" restaurado com sucesso em ${formatDuration(res.result.durationMs)}.`,
      });
      onContainersChanged?.();
    } catch (err) {
      const code = (err as { code?: string })?.code;
      setImportError(err instanceof Error ? err.message : 'Erro ao restaurar backup.');
      if (code === 'WRONG_BACKUP_PASSWORD') {
        setTimeout(() => {
          importPwdRef.current?.focus();
          importPwdRef.current?.select();
        }, 50);
      }
    } finally {
      setIsRestoringImport(false);
    }
  };

  // --- Stored Backup Actions ---
  const handleDownloadStored = async (item: ContainerBackupItem) => {
    setBusyBackupId(item.id);
    setFeedback(null);
    try {
      const issued = await lxcClient.issueContainerBackupDownloadTicket({
        mode: 'stored',
        backupId: item.id,
      });
      triggerDownload(issued.ticket, issued.filename);
    } catch (err) {
      setFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Erro ao baixar backup.',
      });
    } finally {
      setBusyBackupId(null);
    }
  };

  const handleUploadStoredToRemote = async (item: ContainerBackupItem) => {
    setBusyBackupId(item.id);
    setFeedback(null);
    try {
      const res = await lxcClient.uploadContainerBackupToRemote(item.id);
      setOverview(res.overview);
      setFeedback({
        kind: 'success',
        text: `Backup "${res.upload.filename}" enviado para ${res.upload.destination} (${formatDuration(res.upload.durationMs)}).`,
      });
    } catch (err) {
      setFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Erro ao enviar backup para a nuvem.',
      });
    } finally {
      setBusyBackupId(null);
    }
  };

  const handleDeleteStored = async (id: string) => {
    setBusyBackupId(id);
    setFeedback(null);
    try {
      const res = await lxcClient.deleteContainerBackup(id);
      setOverview(res.overview);
      setConfirmDeleteId(null);
      if (storedRestoreTarget?.id === id) setStoredRestoreTarget(null);
      setFeedback({ kind: 'success', text: 'Backup de contêiner excluído do servidor.' });
    } catch (err) {
      setFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Erro ao excluir backup.',
      });
    } finally {
      setBusyBackupId(null);
    }
  };

  const handleRestoreStored = async () => {
    if (!storedRestoreTarget) return;
    setStoredRestoreError(null);
    if (storedRestoreTarget.encrypted && !storedRestorePassword) {
      setStoredRestoreError('Informe a senha para descriptografar este backup.');
      return;
    }

    setIsRestoringStored(true);
    try {
      const res = await lxcClient.restoreContainerBackup({
        backupId: storedRestoreTarget.id,
        targetName: storedRestoreName.trim() || undefined,
        overwriteExisting: storedRestoreOverwrite,
        newIpv4Cidr: storedRestoreIp.trim() || undefined,
        omitHostPorts: storedRestoreOmitPorts,
        restoreVolumes: storedRestoreVolumes,
        startAfterRestore: storedRestoreStart,
        password: storedRestoreTarget.encrypted ? storedRestorePassword : undefined,
      });
      setOverview(res.overview);
      setStoredRestoreTarget(null);
      setStoredRestorePassword('');
      setFeedback({
        kind: 'success',
        text: `Contêiner ${res.result.kind.toUpperCase()} "${res.result.targetName}" restaurado com sucesso em ${formatDuration(res.result.durationMs)}.`,
      });
      onContainersChanged?.();
    } catch (err) {
      setStoredRestoreError(err instanceof Error ? err.message : 'Erro ao restaurar contêiner.');
    } finally {
      setIsRestoringStored(false);
    }
  };

  const handleDropImport = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(false);
    if (isUploading || isRestoringImport) return;
    const f = e.dataTransfer.files?.[0];
    if (f) void handleSelectImportFile(f);
  };

  const uploadPct = uploadProgress
    ? Math.min(100, Math.round((uploadProgress.uploadedBytes / uploadProgress.totalBytes) * 100))
    : 0;

  return (
    <div className="space-y-6">
      {feedback && (
        <div
          role="status"
          className={`flex items-start justify-between gap-3 rounded-lg border px-4 py-3 text-sm ${
            feedback.kind === 'success'
              ? 'border-emerald-200 bg-emerald-50 text-emerald-900 dark:border-emerald-900/60 dark:bg-emerald-950/30 dark:text-emerald-200'
              : 'border-rose-200 bg-rose-50 text-rose-900 dark:border-rose-900/60 dark:bg-rose-950/30 dark:text-rose-200'
          }`}
        >
          <div className="flex items-start gap-2 min-w-0">
            {feedback.kind === 'success' ? (
              <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0" />
            ) : (
              <ShieldAlert className="w-4 h-4 mt-0.5 shrink-0" />
            )}
            <span className="break-words">{feedback.text}</span>
          </div>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            aria-label="Fechar aviso"
            className="p-1 opacity-70 hover:opacity-100 shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* ================================================================= */}
      {/* INLINE ACTION PANELS (CLONE OR BACKUP SELECTED CONTAINER)         */}
      {/* ================================================================= */}
      {cloneSource && (
        <section className="rounded-lg border border-sky-200 dark:border-sky-900/60 bg-sky-50/50 dark:bg-sky-950/20 p-5 space-y-4">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Clonar contêiner {cloneSource.kind.toUpperCase()}: {cloneSource.name}
              </h3>
              <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
                {cloneSource.kind === 'lxc'
                  ? 'Duplica o disco virtual (com cópia esparsa) e a configuração do contêiner, gerando novo endereço MAC automaticamente.'
                  : 'Salva o estado atual do sistema de arquivos do contêiner (docker commit), copia os dados e cria um novo contêiner pronto.'}
              </p>
            </div>
            <button
              type="button"
              onClick={() => setCloneSource(null)}
              className="p-1 text-slate-500 hover:text-slate-900 dark:hover:text-slate-100"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                Nome da nova cópia
              </label>
              <input
                type="text"
                value={cloneTargetName}
                onChange={(e) => setCloneTargetName(e.target.value)}
                placeholder={`${cloneSource.name}-copia`}
                className="w-full px-3 py-2 text-sm font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-sky-500"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                Novo IPv4 fixo (opcional — evita conflito de IP na rede)
              </label>
              <input
                type="text"
                value={cloneNewIp}
                onChange={(e) => setCloneNewIp(e.target.value)}
                placeholder={cloneSource.kind === 'lxc' ? 'Ex.: 192.168.1.150/24 (vazio = DHCP)' : 'Ex.: 192.168.1.150 (opcional)'}
                className="w-full px-3 py-2 text-sm font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-sky-500"
              />
            </div>
          </div>

          <div className="flex flex-wrap gap-x-6 gap-y-2 text-xs text-slate-700 dark:text-slate-300">
            {cloneSource.kind === 'lxc' ? (
              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={cloneStopTemp}
                  onChange={(e) => setCloneStopTemp(e.target.checked)}
                  className="accent-sky-600"
                />
                <span>Pausar contêiner de origem durante a cópia e religar ao terminar (recomendado)</span>
              </label>
            ) : (
              <>
                <label className="inline-flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={cloneCopyData}
                    onChange={(e) => setCloneCopyData(e.target.checked)}
                    className="accent-sky-600"
                  />
                  <span>Copiar pasta de dados/volumes para a cópia</span>
                </label>
                <label className="inline-flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={cloneOmitPorts}
                    onChange={(e) => setCloneOmitPorts(e.target.checked)}
                    className="accent-sky-600"
                  />
                  <span>Omitir portas do host na cópia (evita conflito de porta)</span>
                </label>
              </>
            )}
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={cloneStartAfter}
                onChange={(e) => setCloneStartAfter(e.target.checked)}
                className="accent-sky-600"
              />
              <span>Iniciar o contêiner clonado após concluir</span>
            </label>
          </div>

          <div className="flex items-center gap-2.5 pt-2">
            <button
              type="button"
              onClick={() => void handleCloneSubmit()}
              disabled={isCloning}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-sky-600 hover:bg-sky-700 disabled:opacity-50 rounded-lg"
            >
              <Copy className="w-3.5 h-3.5" />
              <span>{isCloning ? 'Clonando contêiner...' : 'Criar cópia agora'}</span>
            </button>
            <button
              type="button"
              onClick={() => setCloneSource(null)}
              disabled={isCloning}
              className="px-3.5 py-2 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-800 rounded-lg"
            >
              Cancelar
            </button>
          </div>
        </section>
      )}

      {backupSource && (
        <section className="rounded-lg border border-emerald-200 dark:border-emerald-900/60 bg-emerald-50/40 dark:bg-emerald-950/20 p-5 space-y-4">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Gerar backup do contêiner {backupSource.kind.toUpperCase()}: {backupSource.name}
              </h3>
              <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
                {backupSource.kind === 'lxc'
                  ? 'Compacta /var/lib/lxc/<nome> (config + disco rootfs/loop esparso) em streaming sem limite de tamanho.'
                  : 'Exporta imagem atual do contêiner (commit + save), configurações (inspect) e volumes de dados em um único arquivo portátil.'}
              </p>
            </div>
            <button
              type="button"
              onClick={() => setBackupSource(null)}
              className="p-1 text-slate-500 hover:text-slate-900 dark:hover:text-slate-100"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
            {(
              [
                { id: 'none', label: 'Sem senha (.tar.gz)', desc: 'Compactação rápida em streaming' },
                { id: 'password', label: 'Senha manual (.tar.gz.enc)', desc: 'Criptografia AES-256-GCM + scrypt' },
                {
                  id: 'server-default',
                  label: 'Senha padrão do servidor',
                  desc: overview?.hasDefaultPassword
                    ? 'Usa a senha salva no agendador'
                    : 'Configure na aba Programado',
                },
              ] as const
            ).map((opt) => {
              const disabled = opt.id === 'server-default' && !overview?.hasDefaultPassword;
              return (
                <label
                  key={opt.id}
                  className={`flex items-start gap-2.5 p-3 rounded-lg border text-xs ${
                    disabled
                      ? 'opacity-50 cursor-not-allowed border-slate-200 dark:border-slate-800'
                      : backupEncMode === opt.id
                        ? 'border-sky-500 bg-white dark:bg-slate-900 cursor-pointer'
                        : 'border-slate-200 dark:border-slate-800 bg-white/60 dark:bg-slate-900/60 cursor-pointer'
                  }`}
                >
                  <input
                    type="radio"
                    name="ctBackupEncMode"
                    disabled={disabled}
                    checked={backupEncMode === opt.id}
                    onChange={() => setBackupEncMode(opt.id)}
                    className="mt-0.5 accent-sky-600"
                  />
                  <div>
                    <div className="font-medium text-slate-900 dark:text-slate-100">{opt.label}</div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400">{opt.desc}</div>
                  </div>
                </label>
              );
            })}
          </div>

          {backupEncMode === 'password' && (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <div className="relative">
                <input
                  type={showBackupPwd ? 'text' : 'password'}
                  value={backupPassword}
                  onChange={(e) => setBackupPassword(e.target.value)}
                  placeholder="Senha de criptografia (mín. 6 caracteres)"
                  autoComplete="new-password"
                  className="w-full pr-9 px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100"
                />
                <button
                  type="button"
                  onClick={() => setShowBackupPwd((p) => !p)}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400"
                >
                  {showBackupPwd ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
              <input
                type={showBackupPwd ? 'text' : 'password'}
                value={backupPasswordConfirm}
                onChange={(e) => setBackupPasswordConfirm(e.target.value)}
                placeholder="Confirmar senha"
                autoComplete="new-password"
                className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100"
              />
            </div>
          )}

          <div className="flex flex-wrap gap-x-6 gap-y-2 text-xs text-slate-700 dark:text-slate-300">
            {backupSource.kind === 'lxc' ? (
              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={backupStopTemp}
                  onChange={(e) => setBackupStopTemp(e.target.checked)}
                  className="accent-sky-600"
                />
                <span>Pausar contêiner temporariamente para backup consistente e religar ao terminar</span>
              </label>
            ) : (
              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={backupIncludeVolumes}
                  onChange={(e) => setBackupIncludeVolumes(e.target.checked)}
                  className="accent-sky-600"
                />
                <span>Incluir pasta de dados/volumes gerenciados no backup</span>
              </label>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2.5 pt-2">
            <button
              type="button"
              onClick={() => void handleCreateStoredBackup()}
              disabled={isCreatingBackup || isStreamingLive}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-sky-600 hover:bg-sky-700 disabled:opacity-50 rounded-lg"
            >
              <HardDrive className="w-3.5 h-3.5" />
              <span>{isCreatingBackup ? 'Gerando backup...' : 'Salvar backup no servidor'}</span>
            </button>
            <button
              type="button"
              onClick={() => void handleLiveStreamDownload()}
              disabled={isStreamingLive || isCreatingBackup}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 border border-slate-300 dark:border-slate-700 disabled:opacity-50 rounded-lg"
            >
              <Download className="w-3.5 h-3.5" />
              <span>{isStreamingLive ? 'Preparando...' : 'Baixar direto em streaming'}</span>
            </button>
            <button
              type="button"
              onClick={() => setBackupSource(null)}
              disabled={isCreatingBackup || isStreamingLive}
              className="px-3.5 py-2 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-800 rounded-lg"
            >
              Cancelar
            </button>
          </div>
        </section>
      )}

      {/* ================================================================= */}
      {/* 1. LIST OF LXC & DOCKER CONTAINERS                                */}
      {/* ================================================================= */}
      <section className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Contêineres LXC e Docker ({filteredContainers.length})
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Crie cópias independentes no mesmo servidor ou gere backups portáteis completos.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex rounded-lg border border-slate-200 dark:border-slate-700 overflow-hidden text-xs">
              {(
                [
                  { id: 'all', label: 'Todos' },
                  { id: 'lxc', label: 'LXC' },
                  { id: 'docker', label: 'Docker' },
                ] as const
              ).map((f) => (
                <button
                  key={f.id}
                  type="button"
                  onClick={() => setKindFilter(f.id)}
                  className={`px-3 py-1.5 font-medium transition-colors ${
                    kindFilter === f.id
                      ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900'
                      : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800'
                  }`}
                >
                  {f.label}
                </button>
              ))}
            </div>

            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                placeholder="Buscar contêiner..."
                className="pl-8 pr-3 py-1.5 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 w-44 focus:outline-none focus:ring-2 focus:ring-sky-500"
              />
            </div>

            <button
              type="button"
              onClick={() => void loadOverview()}
              disabled={isLoading}
              aria-label="Atualizar lista de contêineres"
              className="p-1.5 text-slate-500 hover:text-slate-900 dark:hover:text-slate-100 border border-slate-200 dark:border-slate-700 rounded-lg"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>

        {filteredContainers.length === 0 ? (
          <div className="p-6 text-center text-sm text-slate-500 dark:text-slate-400">
            Nenhum contêiner encontrado com os filtros atuais.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 text-slate-500 dark:text-slate-400">
                  <th className="py-2.5 px-4 font-medium">Tipo</th>
                  <th className="py-2.5 px-3 font-medium">Contêiner</th>
                  <th className="py-2.5 px-3 font-medium">Estado</th>
                  <th className="py-2.5 px-3 font-medium">Imagem</th>
                  <th className="py-2.5 px-3 font-medium">IP / Armazenamento</th>
                  <th className="py-2.5 px-4 font-medium text-right">Ações</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                {filteredContainers.map((ct) => (
                  <tr
                    key={`${ct.kind}:${ct.name}`}
                    className="hover:bg-slate-50/60 dark:hover:bg-slate-800/30"
                  >
                    <td className="py-2.5 px-4 whitespace-nowrap">
                      <span className="inline-flex items-center gap-1.5 font-semibold text-slate-700 dark:text-slate-200">
                        {ct.kind === 'lxc' ? (
                          <Boxes className="w-3.5 h-3.5 text-sky-600 dark:text-sky-400" />
                        ) : (
                          <Container className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" />
                        )}
                        {ct.kind.toUpperCase()}
                      </span>
                    </td>
                    <td className="py-2.5 px-3 font-mono font-medium text-slate-900 dark:text-slate-100 whitespace-nowrap">
                      {ct.name}
                    </td>
                    <td className="py-2.5 px-3 whitespace-nowrap">
                      <span
                        className={`font-medium ${
                          ct.state === 'RUNNING'
                            ? 'text-emerald-700 dark:text-emerald-400'
                            : 'text-slate-500 dark:text-slate-400'
                        }`}
                      >
                        {ct.state === 'RUNNING' ? 'Em execução' : 'Parado'}
                      </span>
                    </td>
                    <td className="py-2.5 px-3 font-mono text-slate-600 dark:text-slate-300 truncate max-w-[200px]">
                      {ct.image}
                    </td>
                    <td className="py-2.5 px-3 text-slate-600 dark:text-slate-400 tabular-nums whitespace-nowrap">
                      {ct.ipv4 ? `${ct.ipv4} · ` : ''}
                      {ct.detail}
                    </td>
                    <td className="py-2.5 px-4 text-right whitespace-nowrap">
                      <span className="inline-flex items-center gap-3">
                        <button
                          type="button"
                          onClick={() => openClonePanel(ct)}
                          className="inline-flex items-center gap-1 font-medium text-sky-700 dark:text-sky-400 hover:underline"
                        >
                          <Copy className="w-3.5 h-3.5" />
                          <span>Clonar</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => openBackupPanel(ct)}
                          className="inline-flex items-center gap-1 font-medium text-emerald-700 dark:text-emerald-400 hover:underline"
                        >
                          <HardDrive className="w-3.5 h-3.5" />
                          <span>Backup</span>
                        </button>
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* ================================================================= */}
      {/* 2. STORED CONTAINER BACKUPS ON SERVER                             */}
      {/* ================================================================= */}
      <section className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Backups de contêineres salvos no servidor ({overview?.backups.length ?? 0})
            </h3>
            {overview?.backupDir && (
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 tabular-nums">
                Pasta: <span className="font-mono">{overview.backupDir}</span> · Total:{' '}
                {formatBytes(overview.totalBackupsSizeBytes)}
              </p>
            )}
          </div>
        </div>

        {/* Inline Restore Drawer for Selected Stored Backup */}
        {storedRestoreTarget && (
          <div className="px-5 py-4 bg-amber-50/70 dark:bg-amber-950/25 border-b border-amber-200 dark:border-amber-900/60 space-y-3">
            <div className="flex items-start justify-between gap-3">
              <div>
                <div className="text-sm font-semibold text-amber-950 dark:text-amber-100">
                  Restaurar contêiner {storedRestoreTarget.kind.toUpperCase()} de:{' '}
                  <span className="font-mono">{storedRestoreTarget.filename}</span>
                </div>
                <p className="text-xs text-amber-800 dark:text-amber-300 mt-0.5">
                  Restaure como um novo contêiner ou marque para substituir o contêiner existente.
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setStoredRestoreTarget(null);
                  setStoredRestoreError(null);
                }}
                className="p-1 text-amber-800 dark:text-amber-200"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <div>
                <label className="block text-xs font-medium text-amber-950 dark:text-amber-200 mb-1">
                  Nome do contêiner restaurado
                </label>
                <input
                  type="text"
                  value={storedRestoreName}
                  onChange={(e) => setStoredRestoreName(e.target.value)}
                  placeholder={storedRestoreTarget.containerName}
                  className="w-full px-3 py-2 text-sm font-mono rounded-lg border border-amber-300 dark:border-amber-800 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-amber-950 dark:text-amber-200 mb-1">
                  IPv4 opcional
                </label>
                <input
                  type="text"
                  value={storedRestoreIp}
                  onChange={(e) => setStoredRestoreIp(e.target.value)}
                  placeholder="Manter ou novo IP (opcional)"
                  className="w-full px-3 py-2 text-sm font-mono rounded-lg border border-amber-300 dark:border-amber-800 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100"
                />
              </div>
              {storedRestoreTarget.encrypted && (
                <div>
                  <label className="block text-xs font-medium text-amber-950 dark:text-amber-200 mb-1">
                    Senha de descriptografia
                  </label>
                  <input
                    type="password"
                    value={storedRestorePassword}
                    onChange={(e) => setStoredRestorePassword(e.target.value)}
                    placeholder="Senha do backup .enc"
                    autoComplete="off"
                    className="w-full px-3 py-2 text-sm rounded-lg border border-amber-300 dark:border-amber-800 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100"
                  />
                </div>
              )}
            </div>

            <div className="flex flex-wrap gap-x-5 gap-y-2 text-xs text-amber-950 dark:text-amber-200">
              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={storedRestoreOverwrite}
                  onChange={(e) => setStoredRestoreOverwrite(e.target.checked)}
                  className="accent-amber-600"
                />
                <span>Substituir contêiner existente se já houver um com o mesmo nome</span>
              </label>
              {storedRestoreTarget.kind === 'docker' && (
                <>
                  <label className="inline-flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={storedRestoreVolumes}
                      onChange={(e) => setStoredRestoreVolumes(e.target.checked)}
                      className="accent-amber-600"
                    />
                    <span>Restaurar volumes/dados</span>
                  </label>
                  <label className="inline-flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={storedRestoreOmitPorts}
                      onChange={(e) => setStoredRestoreOmitPorts(e.target.checked)}
                      className="accent-amber-600"
                    />
                    <span>Omitir portas do host ao restaurar com outro nome</span>
                  </label>
                </>
              )}
              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={storedRestoreStart}
                  onChange={(e) => setStoredRestoreStart(e.target.checked)}
                  className="accent-amber-600"
                />
                <span>Iniciar contêiner após restaurar</span>
              </label>
            </div>

            {storedRestoreError && (
              <div className="text-xs font-medium text-rose-700 dark:text-rose-300">
                {storedRestoreError}
              </div>
            )}

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void handleRestoreStored()}
                disabled={isRestoringStored}
                className="px-3.5 py-1.5 text-xs font-semibold text-white bg-amber-600 hover:bg-amber-700 disabled:opacity-50 rounded-md"
              >
                {isRestoringStored ? 'Restaurando contêiner...' : 'Confirmar restauração'}
              </button>
              <button
                type="button"
                onClick={() => {
                  setStoredRestoreTarget(null);
                  setStoredRestoreError(null);
                }}
                disabled={isRestoringStored}
                className="px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-800 rounded-md"
              >
                Cancelar
              </button>
            </div>
          </div>
        )}

        {!overview || overview.backups.length === 0 ? (
          <div className="p-6 text-center text-sm text-slate-500 dark:text-slate-400">
            Nenhum backup de contêiner salvo no servidor ainda. Clique em &ldquo;Backup&rdquo; em qualquer contêiner LXC ou Docker acima.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 text-slate-500 dark:text-slate-400">
                  <th className="py-2.5 px-4 font-medium">Tipo</th>
                  <th className="py-2.5 px-3 font-medium">Contêiner / Arquivo</th>
                  <th className="py-2.5 px-3 font-medium">Data / Hora</th>
                  <th className="py-2.5 px-3 font-medium text-right">Tamanho</th>
                  <th className="py-2.5 px-3 font-medium">Proteção</th>
                  <th className="py-2.5 px-4 font-medium text-right">Ações</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                {overview.backups.map((item) => (
                  <tr
                    key={item.id}
                    className="hover:bg-slate-50/60 dark:hover:bg-slate-800/30"
                  >
                    <td className="py-2.5 px-4 whitespace-nowrap font-semibold text-slate-700 dark:text-slate-200">
                      {item.kind.toUpperCase()}
                    </td>
                    <td className="py-2.5 px-3">
                      <div className="font-medium text-slate-900 dark:text-slate-100">
                        {item.containerName}
                      </div>
                      <div className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                        {item.filename}
                      </div>
                    </td>
                    <td className="py-2.5 px-3 text-slate-600 dark:text-slate-300 tabular-nums whitespace-nowrap">
                      {formatDateTime(item.createdAt)}
                    </td>
                    <td className="py-2.5 px-3 text-right text-slate-700 dark:text-slate-200 tabular-nums whitespace-nowrap">
                      {formatBytes(item.sizeBytes)}
                    </td>
                    <td className="py-2.5 px-3 whitespace-nowrap">
                      {item.encrypted ? (
                        <span className="inline-flex items-center gap-1 font-medium text-emerald-700 dark:text-emerald-400">
                          <Lock className="w-3.5 h-3.5" />
                          AES-256-GCM
                        </span>
                      ) : (
                        <span className="text-slate-500 dark:text-slate-400">tar.gz</span>
                      )}
                    </td>
                    <td className="py-2.5 px-4 text-right whitespace-nowrap">
                      {confirmDeleteId === item.id ? (
                        <span className="inline-flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => void handleDeleteStored(item.id)}
                            disabled={busyBackupId === item.id}
                            className="font-semibold text-rose-600 dark:text-rose-400 hover:underline"
                          >
                            Confirmar
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(null)}
                            className="text-slate-500 hover:underline"
                          >
                            Cancelar
                          </button>
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-3">
                          <button
                            type="button"
                            onClick={() => void handleDownloadStored(item)}
                            disabled={busyBackupId === item.id}
                            className="inline-flex items-center gap-1 font-medium text-sky-700 dark:text-sky-400 hover:underline"
                          >
                            <Download className="w-3.5 h-3.5" />
                            <span>Baixar</span>
                          </button>
                          {overview.hasRemoteDestination && (
                            <button
                              type="button"
                              onClick={() => void handleUploadStoredToRemote(item)}
                              disabled={busyBackupId === item.id}
                              className="inline-flex items-center gap-1 font-medium text-emerald-700 dark:text-emerald-400 hover:underline"
                            >
                              <CloudUpload className="w-3.5 h-3.5" />
                              <span>Nuvem</span>
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => {
                              setStoredRestoreTarget(item);
                              setStoredRestoreName(`${item.containerName}-restaurado`);
                              setStoredRestoreOverwrite(false);
                              setStoredRestoreIp('');
                              setStoredRestorePassword('');
                              setStoredRestoreError(null);
                            }}
                            className="inline-flex items-center gap-1 font-medium text-amber-700 dark:text-amber-400 hover:underline"
                          >
                            <RotateCcw className="w-3.5 h-3.5" />
                            <span>Restaurar</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(item.id)}
                            className="inline-flex items-center gap-1 font-medium text-rose-600 dark:text-rose-400 hover:underline"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                            <span>Excluir</span>
                          </button>
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* ================================================================= */}
      {/* 3. IMPORT / RESTORE CONTAINER BACKUP FROM COMPUTER                */}
      {/* ================================================================= */}
      <section className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-4">
        <div>
          <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
            Importar backup de contêiner do computador (.tar.gz ou .tar.gz.enc)
          </h3>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            Envie backups de contêineres LXC ou Docker em partes de 16 MB sem limite de tamanho para restaurar ou migrar de outro servidor.
          </p>
        </div>

        {!uploadedFile && !isUploading && (
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setIsDragging(true);
            }}
            onDragLeave={() => setIsDragging(false)}
            onDrop={handleDropImport}
            onClick={() => fileInputRef.current?.click()}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                fileInputRef.current?.click();
              }
            }}
            className={`rounded-lg border-2 border-dashed p-5 text-center cursor-pointer transition-colors ${
              isDragging
                ? 'border-sky-500 bg-sky-50/70 dark:bg-sky-950/30'
                : 'border-slate-300 dark:border-slate-700 hover:border-sky-400 bg-slate-50/60 dark:bg-slate-950/40'
            }`}
          >
            <input
              ref={fileInputRef}
              type="file"
              accept=".gz,.enc,.tgz,application/gzip,application/octet-stream"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void handleSelectImportFile(f);
              }}
              className="hidden"
            />
            <Upload className="w-6 h-6 mx-auto text-slate-400 mb-1.5" />
            <p className="text-sm font-medium text-slate-800 dark:text-slate-200">
              Clique para selecionar ou arraste o arquivo .tar.gz / .tar.gz.enc do contêiner
            </p>
          </div>
        )}

        {isUploading && uploadProgress && (
          <div className="rounded-lg border border-sky-200 dark:border-sky-900/60 bg-sky-50/50 dark:bg-sky-950/20 p-4 space-y-2.5">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="font-medium text-slate-900 dark:text-slate-100 truncate">
                Enviando {uploadProgress.filename} ({formatBytes(uploadProgress.uploadedBytes)} /{' '}
                {formatBytes(uploadProgress.totalBytes)})
              </span>
              <span className="flex items-center gap-2 shrink-0 tabular-nums">
                <span className="font-semibold text-sky-700 dark:text-sky-300">{uploadPct}%</span>
                <button
                  type="button"
                  onClick={() => abortRef.current?.abort()}
                  className="text-rose-600 dark:text-rose-400 hover:underline"
                >
                  Cancelar
                </button>
              </span>
            </div>
            <div className="h-2 rounded bg-slate-200 dark:bg-slate-800 overflow-hidden">
              <div className="h-full bg-sky-600 transition-all" style={{ width: `${uploadPct}%` }} />
            </div>
            {uploadProgress.retryNote && (
              <p className="text-xs text-amber-700 dark:text-amber-300">{uploadProgress.retryNote}</p>
            )}
          </div>
        )}

        {uploadedFile && (
          <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 p-4 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="text-xs">
                <span className="font-mono font-semibold text-slate-900 dark:text-slate-100">
                  {uploadedFile.filename}
                </span>
                <span className="text-slate-500 dark:text-slate-400 ml-2 tabular-nums">
                  ({formatBytes(uploadedFile.sizeBytes)} ·{' '}
                  {uploadedFile.encrypted ? 'Criptografado AES-256-GCM' : 'tar.gz sem senha'})
                </span>
              </div>
              <button
                type="button"
                onClick={() => {
                  void lxcClient.cancelBackupRestoreUpload(uploadedFile.uploadId).catch(() => {});
                  setUploadedFile(null);
                  setImportError(null);
                }}
                className="text-xs text-slate-500 hover:text-rose-600"
              >
                Trocar arquivo
              </button>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <input
                type="text"
                value={importTargetName}
                onChange={(e) => setImportTargetName(e.target.value)}
                placeholder="Nome de destino (vazio = nome original)"
                className="px-3 py-2 text-xs font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100"
              />
              <input
                type="text"
                value={importNewIp}
                onChange={(e) => setImportNewIp(e.target.value)}
                placeholder="Novo IPv4 (opcional)"
                className="px-3 py-2 text-xs font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100"
              />
              {uploadedFile.encrypted && (
                <input
                  ref={importPwdRef}
                  type="password"
                  value={importPassword}
                  onChange={(e) => setImportPassword(e.target.value)}
                  placeholder="Senha de descriptografia"
                  autoComplete="off"
                  className="px-3 py-2 text-xs rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100"
                />
              )}
            </div>

            <div className="flex flex-wrap gap-x-5 gap-y-2 text-xs text-slate-700 dark:text-slate-300">
              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={importOverwrite}
                  onChange={(e) => setImportOverwrite(e.target.checked)}
                  className="accent-sky-600"
                />
                <span>Substituir contêiner existente</span>
              </label>
              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={importRestoreVolumes}
                  onChange={(e) => setImportRestoreVolumes(e.target.checked)}
                  className="accent-sky-600"
                />
                <span>Restaurar volumes/dados</span>
              </label>
              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={importOmitPorts}
                  onChange={(e) => setImportOmitPorts(e.target.checked)}
                  className="accent-sky-600"
                />
                <span>Omitir portas do host (Docker) se renomeado</span>
              </label>
              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={importStartAfter}
                  onChange={(e) => setImportStartAfter(e.target.checked)}
                  className="accent-sky-600"
                />
                <span>Iniciar após restaurar</span>
              </label>
            </div>

            <button
              type="button"
              onClick={() => void handleRestoreImportedFile()}
              disabled={isRestoringImport}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-amber-600 hover:bg-amber-700 disabled:opacity-50 rounded-lg"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>{isRestoringImport ? 'Importando e restaurando...' : 'Restaurar contêiner'}</span>
            </button>
          </div>
        )}

        {importError && (
          <div className="rounded-lg border border-rose-200 dark:border-rose-900/60 bg-rose-50 dark:bg-rose-950/30 px-3.5 py-2.5 text-xs text-rose-800 dark:text-rose-200">
            {importError}
          </div>
        )}
      </section>
    </div>
  );
}
