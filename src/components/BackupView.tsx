import {
  Archive,
  Boxes,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Cloud,
  CloudUpload,
  Download,
  Eye,
  EyeOff,
  FolderSync,
  HardDrive,
  History,
  KeyRound,
  Lock,
  LockOpen,
  Play,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  Upload,
  Wifi,
  X,
} from 'lucide-react';
import { type DragEvent, useCallback, useEffect, useRef, useState } from 'react';
import { lxcClient } from '../services/lxcClient.ts';
import type {
  BackupEncryptionMode,
  BackupHistoryEntry,
  BackupOverviewResponse,
  BackupRemoteType,
  BackupRestoreResult,
  BackupRestoreUploadCompleteResponse,
  BackupScheduleFrequency,
  ContainerBackupKind,
  LocalBackupCopy,
  UpdateBackupRemoteConfigPayload,
  UpdateBackupSchedulePayload,
} from '../types/lxc.ts';
import { ContainerBackupTab } from './ContainerBackupTab.tsx';

export type BackupTab = 'containers' | 'manual' | 'remote' | 'schedule';

export interface BackupContainerShortcut {
  kind: ContainerBackupKind;
  name: string;
  action?: 'clone' | 'backup';
}

interface BackupViewProps {
  initialTab?: BackupTab | null;
  initialContainerTarget?: BackupContainerShortcut | null;
  onConsumeInitialTarget?: () => void;
  onRestored?: () => void;
}

const WEEKDAY_LABELS: Array<{ day: number; short: string }> = [
  { day: 0, short: 'Dom' },
  { day: 1, short: 'Seg' },
  { day: 2, short: 'Ter' },
  { day: 3, short: 'Qua' },
  { day: 4, short: 'Qui' },
  { day: 5, short: 'Sex' },
  { day: 6, short: 'Sáb' },
];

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
    second: '2-digit',
  });
}

function formatDuration(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)} s`;
  const min = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${min}m ${rem}s`;
}

function triggerLabel(trigger: BackupHistoryEntry['trigger']): string {
  switch (trigger) {
    case 'manual':
      return 'Manual';
    case 'local-manual':
      return 'Local manual';
    case 'cloud-manual':
      return 'Nuvem manual';
    case 'scheduled':
      return 'Agendado 24/7';
  }
}

function actionLabel(action: BackupHistoryEntry['action']): string {
  switch (action) {
    case 'backup':
      return 'Backup';
    case 'restore':
      return 'Restauração';
    case 'cloud-upload':
      return 'Envio remoto';
    case 'test':
      return 'Teste conexão';
  }
}

async function detectFileEncryptedHeader(file: File): Promise<boolean> {
  try {
    const headerBuf = await file.slice(0, 8).arrayBuffer();
    const bytes = new Uint8Array(headerBuf);
    if (bytes.length < 8) return false;
    let text = '';
    for (let i = 0; i < 8; i += 1) {
      text += String.fromCharCode(bytes[i]);
    }
    return text === MAGIC_PREFIX;
  } catch {
    return file.name.toLowerCase().endsWith('.enc');
  }
}

export function BackupView({
  initialTab,
  initialContainerTarget,
  onConsumeInitialTarget,
  onRestored,
}: BackupViewProps) {
  const [activeTab, setActiveTab] = useState<BackupTab>(
    initialContainerTarget ? 'containers' : initialTab || 'containers'
  );

  useEffect(() => {
    if (initialContainerTarget) {
      setActiveTab('containers');
    } else if (initialTab) {
      setActiveTab(initialTab);
    }
  }, [initialTab, initialContainerTarget]);
  const [overview, setOverview] = useState<BackupOverviewResponse | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [showCategories, setShowCategories] = useState(false);

  // Global feedback banner
  const [feedback, setFeedback] = useState<{
    kind: 'success' | 'error' | 'info';
    text: string;
  } | null>(null);

  // --- Tab 1: Manual Backup ---
  const [encryptionMode, setEncryptionMode] = useState<BackupEncryptionMode>('none');
  const [manualPassword, setManualPassword] = useState('');
  const [manualPasswordConfirm, setManualPasswordConfirm] = useState('');
  const [showManualPassword, setShowManualPassword] = useState(false);
  const [isDownloadingBackup, setIsDownloadingBackup] = useState(false);
  const [isSavingLocalCopy, setIsSavingLocalCopy] = useState(false);

  // --- Tab 1: Manual Restore (chunked upload + wrong password retry) ---
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const restorePwdInputRef = useRef<HTMLInputElement | null>(null);
  const uploadAbortRef = useRef<AbortController | null>(null);
  const [isDraggingFile, setIsDraggingFile] = useState(false);
  const [isUploadingRestore, setIsUploadingRestore] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<{
    filename: string;
    uploadedBytes: number;
    totalBytes: number;
    chunkIndex: number;
    totalChunks: number;
    retryNote: string | null;
    detectedEncrypted: boolean;
  } | null>(null);
  const [uploadedRestore, setUploadedRestore] =
    useState<BackupRestoreUploadCompleteResponse | null>(null);
  const [restorePassword, setRestorePassword] = useState('');
  const [showRestorePassword, setShowRestorePassword] = useState(false);
  const [restoreUsers, setRestoreUsers] = useState(false);
  const [confirmUploadRestore, setConfirmUploadRestore] = useState(false);
  const [isExecutingRestore, setIsExecutingRestore] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [restoreResult, setRestoreResult] = useState<BackupRestoreResult | null>(null);

  // --- Tab 2: Remote / Cloud ---
  const [remoteType, setRemoteType] = useState<BackupRemoteType>('none');
  const [remoteRetention, setRemoteRetention] = useState(10);
  // S3
  const [s3Endpoint, setS3Endpoint] = useState('');
  const [s3Region, setS3Region] = useState('us-east-1');
  const [s3Bucket, setS3Bucket] = useState('');
  const [s3Prefix, setS3Prefix] = useState('gerenciador-lxc/');
  const [s3AccessKeyId, setS3AccessKeyId] = useState('');
  const [s3SecretAccessKey, setS3SecretAccessKey] = useState('');
  const [s3ClearSecret, setS3ClearSecret] = useState(false);
  const [s3ForcePathStyle, setS3ForcePathStyle] = useState(true);
  // WebDAV
  const [webdavUrl, setWebdavUrl] = useState('');
  const [webdavUsername, setWebdavUsername] = useState('');
  const [webdavPassword, setWebdavPassword] = useState('');
  const [webdavClearPassword, setWebdavClearPassword] = useState(false);
  // Folder
  const [folderPath, setFolderPath] = useState('');
  // HTTP
  const [httpUrl, setHttpUrl] = useState('');
  const [httpMethod, setHttpMethod] = useState<'PUT' | 'POST'>('PUT');
  const [httpBearerToken, setHttpBearerToken] = useState('');
  const [httpClearToken, setHttpClearToken] = useState(false);

  const [isTestingRemote, setIsTestingRemote] = useState(false);
  const [isSavingRemote, setIsSavingRemote] = useState(false);
  const [isUploadingRemoteNow, setIsUploadingRemoteNow] = useState(false);

  // --- Tab 3: Schedule & Local Copies ---
  const [schedEnabled, setSchedEnabled] = useState(false);
  const [schedFrequency, setSchedFrequency] = useState<BackupScheduleFrequency>('daily');
  const [schedTimeOfDay, setSchedTimeOfDay] = useState('03:00');
  const [schedWeekdays, setSchedWeekdays] = useState<number[]>([0]);
  const [schedIntervalHours, setSchedIntervalHours] = useState(24);
  const [schedKeepLocalCount, setSchedKeepLocalCount] = useState(7);
  const [schedEncryptByDefault, setSchedEncryptByDefault] = useState(false);
  const [schedDefaultPassword, setSchedDefaultPassword] = useState('');
  const [schedClearDefaultPassword, setSchedClearDefaultPassword] = useState(false);
  const [showSchedPassword, setShowSchedPassword] = useState(false);
  const [schedUploadToRemote, setSchedUploadToRemote] = useState(false);
  const [isSavingSchedule, setIsSavingSchedule] = useState(false);
  const [isRunningScheduleNow, setIsRunningScheduleNow] = useState(false);

  // Inline local copy restore / delete
  const [localRestoreTarget, setLocalRestoreTarget] = useState<LocalBackupCopy | null>(null);
  const [localRestorePassword, setLocalRestorePassword] = useState('');
  const [localRestoreUsers, setLocalRestoreUsers] = useState(false);
  const [localRestoreError, setLocalRestoreError] = useState<string | null>(null);
  const [isRestoringLocal, setIsRestoringLocal] = useState(false);
  const [downloadingLocalId, setDownloadingLocalId] = useState<string | null>(null);
  const [confirmDeleteLocalId, setConfirmDeleteLocalId] = useState<string | null>(null);
  const [deletingLocalId, setDeletingLocalId] = useState<string | null>(null);
  const [confirmClearHistory, setConfirmClearHistory] = useState(false);
  const [isClearingHistory, setIsClearingHistory] = useState(false);

  const syncFormStatesFromOverview = useCallback((data: BackupOverviewResponse) => {
    setRemoteType(data.remote.type);
    setRemoteRetention(data.remote.retentionCount);
    setS3Endpoint(data.remote.s3.endpoint);
    setS3Region(data.remote.s3.region || 'us-east-1');
    setS3Bucket(data.remote.s3.bucket);
    setS3Prefix(data.remote.s3.prefix);
    setS3AccessKeyId(data.remote.s3.accessKeyId);
    setS3SecretAccessKey('');
    setS3ClearSecret(false);
    setS3ForcePathStyle(data.remote.s3.forcePathStyle);

    setWebdavUrl(data.remote.webdav.url);
    setWebdavUsername(data.remote.webdav.username);
    setWebdavPassword('');
    setWebdavClearPassword(false);

    setFolderPath(data.remote.folder.path);

    setHttpUrl(data.remote.http.url);
    setHttpMethod(data.remote.http.method);
    setHttpBearerToken('');
    setHttpClearToken(false);

    setSchedEnabled(data.schedule.enabled);
    setSchedFrequency(data.schedule.frequency);
    setSchedTimeOfDay(data.schedule.timeOfDay);
    setSchedWeekdays(data.schedule.weekdays);
    setSchedIntervalHours(data.schedule.intervalHours);
    setSchedKeepLocalCount(data.schedule.keepLocalCount);
    setSchedEncryptByDefault(data.schedule.encryptByDefault);
    setSchedDefaultPassword('');
    setSchedClearDefaultPassword(false);
    setSchedUploadToRemote(data.schedule.uploadToRemote);
  }, []);

  const loadOverview = useCallback(
    async (syncForms = false) => {
      setIsLoading(true);
      setLoadError(null);
      try {
        const data = await lxcClient.getBackupOverview();
        setOverview(data);
        if (syncForms) {
          syncFormStatesFromOverview(data);
        }
      } catch (err) {
        setLoadError(
          err instanceof Error ? err.message : 'Não foi possível carregar os dados de backup.'
        );
      } finally {
        setIsLoading(false);
      }
    },
    [syncFormStatesFromOverview]
  );

  useEffect(() => {
    void loadOverview(true);
  }, [loadOverview]);

  const validateManualEncryption = (): { ok: true } | { ok: false; error: string } => {
    if (encryptionMode === 'password') {
      if (manualPassword.trim().length < 6) {
        return { ok: false, error: 'A senha do backup deve ter pelo menos 6 caracteres.' };
      }
      if (manualPassword !== manualPasswordConfirm) {
        return { ok: false, error: 'A confirmação da senha não coincide.' };
      }
    }
    if (encryptionMode === 'server-default' && !overview?.schedule.hasDefaultPassword) {
      return {
        ok: false,
        error:
          'Nenhuma senha padrão está salva no servidor. Configure-a na aba "Programado e Cópias no Servidor".',
      };
    }
    return { ok: true };
  };

  const triggerNativeDownload = (ticket: string, filename: string) => {
    const url = lxcClient.buildBackupDownloadUrl(ticket);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    anchor.rel = 'noopener';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  };

  const handleDownloadBackupNow = async () => {
    setFeedback(null);
    const check = validateManualEncryption();
    if (!check.ok) {
      setFeedback({ kind: 'error', text: check.error });
      return;
    }

    setIsDownloadingBackup(true);
    try {
      const issued = await lxcClient.issueBackupDownloadTicket({
        mode: 'live',
        encryptionMode,
        password: encryptionMode === 'password' ? manualPassword.trim() : undefined,
      });
      triggerNativeDownload(issued.ticket, issued.filename);
      setFeedback({
        kind: 'success',
        text: `Download em streaming iniciado (${issued.filename}). O arquivo é transmitido diretamente sem sobrecarregar a memória.`,
      });
      setTimeout(() => {
        void loadOverview(false);
      }, 1500);
    } catch (err) {
      setFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Erro ao iniciar download do backup.',
      });
    } finally {
      setIsDownloadingBackup(false);
    }
  };

  const handleCreateLocalCopy = async () => {
    setFeedback(null);
    const check = validateManualEncryption();
    if (!check.ok) {
      setFeedback({ kind: 'error', text: check.error });
      return;
    }

    setIsSavingLocalCopy(true);
    try {
      const res = await lxcClient.createLocalBackup({
        encryptionMode,
        password: encryptionMode === 'password' ? manualPassword.trim() : undefined,
      });
      setOverview(res.overview);
      setFeedback({
        kind: 'success',
        text: `Cópia local salva no servidor: ${res.copy.filename} (${formatBytes(res.copy.sizeBytes)}).`,
      });
    } catch (err) {
      setFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Erro ao salvar cópia local no servidor.',
      });
    } finally {
      setIsSavingLocalCopy(false);
    }
  };

  // --- Chunked Restore Upload with Automatic Retry/Resume ---
  const handleSelectRestoreFile = async (file: File) => {
    setFeedback(null);
    setRestoreError(null);
    setRestoreResult(null);
    setConfirmUploadRestore(false);
    setRestorePassword('');

    if (uploadedRestore?.uploadId) {
      void lxcClient.cancelBackupRestoreUpload(uploadedRestore.uploadId).catch(() => {});
      setUploadedRestore(null);
    }

    if (file.size <= 0) {
      setRestoreError('O arquivo selecionado está vazio.');
      return;
    }

    const detectedEncrypted = await detectFileEncryptedHeader(file);
    const abortController = new AbortController();
    uploadAbortRef.current = abortController;
    setIsUploadingRestore(true);

    let uploadId: string | null = null;

    try {
      const init = await lxcClient.initBackupRestoreUpload(file.name, file.size);
      uploadId = init.uploadId;
      const chunkSize = init.chunkSizeBytes || 16 * 1024 * 1024;
      const totalChunks = Math.max(1, Math.ceil(file.size / chunkSize));

      let offset = 0;
      let chunkIndex = 0;

      while (offset < file.size) {
        if (abortController.signal.aborted) {
          throw new Error('Envio cancelado pelo usuário.');
        }

        const end = Math.min(file.size, offset + chunkSize);
        const slice = file.slice(offset, end);

        setUploadProgress({
          filename: file.name,
          uploadedBytes: offset,
          totalBytes: file.size,
          chunkIndex: chunkIndex + 1,
          totalChunks,
          retryNote: null,
          detectedEncrypted,
        });

        const MAX_RETRIES = 4;
        let attempt = 0;
        let chunkSent = false;

        while (!chunkSent) {
          try {
            await lxcClient.uploadBackupRestoreChunk(
              uploadId,
              offset,
              slice,
              abortController.signal
            );
            chunkSent = true;
          } catch (chunkErr) {
            if (abortController.signal.aborted) {
              throw new Error('Envio cancelado pelo usuário.');
            }
            const status = (chunkErr as { status?: number })?.status;
            // Do not retry 4xx auth/validation errors
            if (status && status >= 400 && status < 500) {
              throw chunkErr;
            }
            attempt += 1;
            if (attempt > MAX_RETRIES) {
              throw new Error(
                `Falha de rede ao enviar a parte ${chunkIndex + 1}/${totalChunks} após ${MAX_RETRIES} tentativas.`
              );
            }
            const waitMs = 1000 * Math.pow(2, attempt - 1);
            setUploadProgress({
              filename: file.name,
              uploadedBytes: offset,
              totalBytes: file.size,
              chunkIndex: chunkIndex + 1,
              totalChunks,
              retryNote: `Oscilação de rede — retomando bloco ${chunkIndex + 1}/${totalChunks} (tentativa ${attempt}/${MAX_RETRIES})...`,
              detectedEncrypted,
            });
            await new Promise((resolve) => setTimeout(resolve, waitMs));
          }
        }

        offset = end;
        chunkIndex += 1;
        setUploadProgress({
          filename: file.name,
          uploadedBytes: offset,
          totalBytes: file.size,
          chunkIndex,
          totalChunks,
          retryNote: null,
          detectedEncrypted,
        });
      }

      const completed = await lxcClient.completeBackupRestoreUpload(uploadId);
      setUploadedRestore(completed);
      setUploadProgress(null);
      if (completed.encrypted) {
        setTimeout(() => restorePwdInputRef.current?.focus(), 60);
      }
    } catch (err) {
      if (uploadId) {
        void lxcClient.cancelBackupRestoreUpload(uploadId).catch(() => {});
      }
      setUploadProgress(null);
      setRestoreError(
        err instanceof Error ? err.message : 'Erro durante o envio do arquivo de backup.'
      );
    } finally {
      setIsUploadingRestore(false);
      uploadAbortRef.current = null;
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
    }
  };

  const handleCancelActiveUpload = () => {
    uploadAbortRef.current?.abort();
  };

  const handleDiscardUploadedRestore = () => {
    if (uploadedRestore?.uploadId) {
      void lxcClient.cancelBackupRestoreUpload(uploadedRestore.uploadId).catch(() => {});
    }
    setUploadedRestore(null);
    setRestorePassword('');
    setRestoreError(null);
    setConfirmUploadRestore(false);
  };

  const handleExecuteUploadedRestore = async () => {
    if (!uploadedRestore) return;
    setRestoreError(null);
    setRestoreResult(null);

    if (uploadedRestore.encrypted && !restorePassword) {
      setRestoreError('Informe a senha para descriptografar este backup.');
      restorePwdInputRef.current?.focus();
      return;
    }

    setIsExecutingRestore(true);
    try {
      const res = await lxcClient.executeBackupRestore({
        uploadId: uploadedRestore.uploadId,
        password: uploadedRestore.encrypted ? restorePassword : undefined,
        restoreUsers,
      });
      setOverview(res.overview);
      setRestoreResult(res.result);
      setUploadedRestore(null);
      setRestorePassword('');
      setConfirmUploadRestore(false);
      setFeedback({
        kind: 'success',
        text: `Restauração concluída com sucesso (${res.result.restoredFiles} arquivos, ${res.result.restoredRecords} registros). Sua sessão de administrador foi mantida ativa.`,
      });
      onRestored?.();
    } catch (err) {
      const code = (err as { code?: string })?.code;
      const message = err instanceof Error ? err.message : 'Falha ao restaurar o backup.';
      setRestoreError(message);
      if (code === 'WRONG_BACKUP_PASSWORD') {
        // Keep uploadedRestore intact so admin can retry password immediately without re-uploading!
        setConfirmUploadRestore(false);
        setTimeout(() => {
          restorePwdInputRef.current?.focus();
          restorePwdInputRef.current?.select();
        }, 50);
      }
    } finally {
      setIsExecutingRestore(false);
    }
  };

  const handleDropFile = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setIsDraggingFile(false);
    if (isUploadingRestore || isExecutingRestore) return;
    const dropped = event.dataTransfer.files?.[0];
    if (dropped) {
      void handleSelectRestoreFile(dropped);
    }
  };

  // --- Tab 2: Remote Destination Actions ---
  const buildRemotePayload = (): UpdateBackupRemoteConfigPayload => ({
    type: remoteType,
    retentionCount: Math.max(0, Math.min(365, Math.round(Number(remoteRetention) || 0))),
    s3: {
      endpoint: s3Endpoint.trim(),
      region: s3Region.trim() || 'us-east-1',
      bucket: s3Bucket.trim(),
      prefix: s3Prefix.trim(),
      accessKeyId: s3AccessKeyId.trim(),
      secretAccessKey: s3SecretAccessKey.trim() || undefined,
      clearSecretAccessKey: s3ClearSecret,
      forcePathStyle: s3ForcePathStyle,
    },
    webdav: {
      url: webdavUrl.trim(),
      username: webdavUsername.trim(),
      password: webdavPassword.trim() || undefined,
      clearPassword: webdavClearPassword,
    },
    folder: {
      path: folderPath.trim(),
    },
    http: {
      url: httpUrl.trim(),
      method: httpMethod,
      bearerToken: httpBearerToken.trim() || undefined,
      clearBearerToken: httpClearToken,
    },
  });

  const handleSaveRemote = async () => {
    setFeedback(null);
    setIsSavingRemote(true);
    try {
      const res = await lxcClient.updateBackupRemoteConfig(buildRemotePayload());
      setOverview(res.overview);
      syncFormStatesFromOverview(res.overview);
      setFeedback({
        kind: 'success',
        text: 'Destino remoto de backup salvo com segurança (credenciais criptografadas no servidor).',
      });
    } catch (err) {
      setFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Erro ao salvar destino remoto.',
      });
    } finally {
      setIsSavingRemote(false);
    }
  };

  const handleTestRemote = async () => {
    setFeedback(null);
    setIsTestingRemote(true);
    try {
      const res = await lxcClient.testBackupRemoteConfig(buildRemotePayload());
      setOverview(res.overview);
      setFeedback({ kind: 'success', text: res.message });
    } catch (err) {
      setFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Falha no teste de conexão remota.',
      });
    } finally {
      setIsTestingRemote(false);
    }
  };

  const handleUploadRemoteNow = async () => {
    setFeedback(null);
    setIsUploadingRemoteNow(true);
    try {
      const res = await lxcClient.uploadBackupToRemoteNow();
      setOverview(res.overview);
      setFeedback({
        kind: 'success',
        text: `Backup ${res.upload.filename} (${formatBytes(res.upload.sizeBytes)}) enviado para ${res.upload.destination} em ${formatDuration(res.upload.durationMs)}${res.upload.prunedCount > 0 ? ` · ${res.upload.prunedCount} cópia(s) antiga(s) removida(s)` : ''}.`,
      });
    } catch (err) {
      setFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Erro ao enviar backup para o destino remoto.',
      });
    } finally {
      setIsUploadingRemoteNow(false);
    }
  };

  // --- Tab 3: Schedule & Local Copies Actions ---
  const toggleWeekday = (day: number) => {
    setSchedWeekdays((prev) => {
      if (prev.includes(day)) {
        const next = prev.filter((d) => d !== day);
        return next.length > 0 ? next : prev;
      }
      return [...prev, day].sort((a, b) => a - b);
    });
  };

  const handleSaveSchedule = async () => {
    setFeedback(null);
    if (
      schedEncryptByDefault &&
      !overview?.schedule.hasDefaultPassword &&
      !schedDefaultPassword.trim()
    ) {
      setFeedback({
        kind: 'error',
        text: 'Para criptografar os backups automáticos, informe uma senha padrão de pelo menos 6 caracteres.',
      });
      return;
    }

    setIsSavingSchedule(true);
    try {
      const payload: UpdateBackupSchedulePayload = {
        enabled: schedEnabled,
        frequency: schedFrequency,
        timeOfDay: schedTimeOfDay,
        weekdays: schedWeekdays,
        intervalHours: schedIntervalHours,
        keepLocalCount: schedKeepLocalCount,
        encryptByDefault: schedEncryptByDefault,
        defaultPassword: schedDefaultPassword.trim() || undefined,
        clearDefaultPassword: schedClearDefaultPassword,
        uploadToRemote: schedUploadToRemote,
      };
      const res = await lxcClient.updateBackupScheduleConfig(payload);
      setOverview(res.overview);
      syncFormStatesFromOverview(res.overview);
      setFeedback({
        kind: 'success',
        text: res.schedule.enabled
          ? `Agendamento automático salvo. Próxima execução prevista: ${formatDateTime(res.schedule.nextRunAt)}.`
          : 'Configurações de agendamento salvas (execução automática desativada).',
      });
    } catch (err) {
      setFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Erro ao salvar agendamento.',
      });
    } finally {
      setIsSavingSchedule(false);
    }
  };

  const handleRunScheduleNow = async () => {
    setFeedback(null);
    setIsRunningScheduleNow(true);
    try {
      const res = await lxcClient.runBackupScheduleNow();
      setOverview(res.overview);
      setFeedback({
        kind: 'success',
        text: `Cópia local gerada: ${res.copy.filename} (${formatBytes(res.copy.sizeBytes)})${res.remoteMessage ? ` · ${res.remoteMessage}` : ''}.`,
      });
    } catch (err) {
      setFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Erro ao executar backup agora.',
      });
    } finally {
      setIsRunningScheduleNow(false);
    }
  };

  const handleDownloadLocalCopy = async (copy: LocalBackupCopy) => {
    setFeedback(null);
    setDownloadingLocalId(copy.id);
    try {
      const issued = await lxcClient.issueBackupDownloadTicket({
        mode: 'local',
        localBackupId: copy.id,
      });
      triggerNativeDownload(issued.ticket, issued.filename);
    } catch (err) {
      setFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Erro ao baixar cópia local.',
      });
    } finally {
      setDownloadingLocalId(null);
    }
  };

  const handleExecuteLocalRestore = async () => {
    if (!localRestoreTarget) return;
    setLocalRestoreError(null);
    if (localRestoreTarget.encrypted && !localRestorePassword) {
      setLocalRestoreError('Informe a senha para descriptografar esta cópia.');
      return;
    }

    setIsRestoringLocal(true);
    try {
      const res = await lxcClient.executeBackupRestore({
        localBackupId: localRestoreTarget.id,
        password: localRestoreTarget.encrypted ? localRestorePassword : undefined,
        restoreUsers: localRestoreUsers,
      });
      setOverview(res.overview);
      setLocalRestoreTarget(null);
      setLocalRestorePassword('');
      setFeedback({
        kind: 'success',
        text: `Cópia "${localRestoreTarget.filename}" restaurada (${res.result.restoredFiles} arquivos, ${res.result.restoredRecords} registros). Sua sessão permaneceu ativa.`,
      });
      onRestored?.();
    } catch (err) {
      setLocalRestoreError(
        err instanceof Error ? err.message : 'Erro ao restaurar cópia local.'
      );
    } finally {
      setIsRestoringLocal(false);
    }
  };

  const handleDeleteLocalCopy = async (id: string) => {
    setFeedback(null);
    setDeletingLocalId(id);
    try {
      const res = await lxcClient.deleteLocalBackup(id);
      setOverview(res.overview);
      setConfirmDeleteLocalId(null);
      if (localRestoreTarget?.id === id) {
        setLocalRestoreTarget(null);
      }
      setFeedback({ kind: 'success', text: 'Cópia local removida do servidor.' });
    } catch (err) {
      setFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Erro ao excluir cópia local.',
      });
    } finally {
      setDeletingLocalId(null);
    }
  };

  const handleClearHistory = async () => {
    setIsClearingHistory(true);
    try {
      const res = await lxcClient.clearBackupHistory();
      setOverview(res.overview);
      setConfirmClearHistory(false);
      setFeedback({ kind: 'success', text: 'Histórico de execuções limpo.' });
    } catch (err) {
      setFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Erro ao limpar histórico.',
      });
    } finally {
      setIsClearingHistory(false);
    }
  };

  if (isLoading && !overview) {
    return (
      <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-8 text-center text-sm text-slate-500 dark:text-slate-400">
        Carregando módulo de backup e restauração...
      </div>
    );
  }

  if (loadError && !overview) {
    return (
      <div className="rounded-lg border border-rose-200 dark:border-rose-900/60 bg-rose-50 dark:bg-rose-950/30 p-6 flex items-center justify-between gap-4">
        <p className="text-sm text-rose-800 dark:text-rose-200">{loadError}</p>
        <button
          type="button"
          onClick={() => void loadOverview(true)}
          className="px-3.5 py-2 text-xs font-medium rounded-lg bg-white dark:bg-slate-900 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-200 hover:bg-rose-50"
        >
          Tentar novamente
        </button>
      </div>
    );
  }

  const inventory = overview?.inventory;
  const uploadPct = uploadProgress
    ? Math.min(100, Math.round((uploadProgress.uploadedBytes / uploadProgress.totalBytes) * 100))
    : 0;

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="font-display text-xl font-bold tracking-tight text-slate-900 dark:text-slate-100">
            Backup e Restauração
          </h1>
          <p className="text-sm text-slate-500 dark:text-slate-400 mt-0.5">
            Streaming ZIP64 sem limite de tamanho, criptografia AES-256-GCM, envio remoto e agendamento 24/7.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void loadOverview(false)}
          disabled={isLoading}
          className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg transition-colors self-start sm:self-auto"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
          <span>Atualizar inventário</span>
        </button>
      </div>

      {/* Feedback Banner */}
      {feedback && (
        <div
          role="status"
          className={`flex items-start justify-between gap-3 rounded-lg border px-4 py-3 text-sm ${
            feedback.kind === 'success'
              ? 'border-emerald-200 bg-emerald-50 text-emerald-900 dark:border-emerald-900/60 dark:bg-emerald-950/30 dark:text-emerald-200'
              : feedback.kind === 'error'
                ? 'border-rose-200 bg-rose-50 text-rose-900 dark:border-rose-900/60 dark:bg-rose-950/30 dark:text-rose-200'
                : 'border-sky-200 bg-sky-50 text-sky-900 dark:border-sky-900/60 dark:bg-sky-950/30 dark:text-sky-200'
          }`}
        >
          <div className="flex items-start gap-2.5 min-w-0">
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

      {/* Inventory Summary Strip */}
      {inventory && (
        <section className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
          <div className="grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 divide-x divide-slate-200 dark:divide-slate-800">
            <div className="p-4">
              <div className="text-xs font-medium text-slate-500 dark:text-slate-400">
                Arquivos no inventário
              </div>
              <div className="mt-1 text-2xl font-bold tracking-tight tabular-nums text-slate-900 dark:text-slate-100">
                {inventory.filesCount}
              </div>
              <div className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                Configurações, TLS e anexos
              </div>
            </div>
            <div className="p-4">
              <div className="text-xs font-medium text-slate-500 dark:text-slate-400">
                Registros protegidos
              </div>
              <div className="mt-1 text-2xl font-bold tracking-tight tabular-nums text-slate-900 dark:text-slate-100">
                {inventory.recordsCount}
              </div>
              <div className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                Usuários, regras, pools e estado
              </div>
            </div>
            <div className="p-4">
              <div className="text-xs font-medium text-slate-500 dark:text-slate-400">
                Tamanho total dos dados
              </div>
              <div className="mt-1 text-2xl font-bold tracking-tight tabular-nums text-slate-900 dark:text-slate-100">
                {formatBytes(inventory.totalSizeBytes)}
              </div>
              <div className="mt-0.5 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                Banco: {formatBytes(inventory.databaseSizeBytes)} · Anexos:{' '}
                {formatBytes(inventory.attachmentsSizeBytes)}
              </div>
            </div>
            <div className="p-4">
              <div className="text-xs font-medium text-slate-500 dark:text-slate-400">
                Cópias salvas no servidor
              </div>
              <div className="mt-1 text-2xl font-bold tracking-tight tabular-nums text-slate-900 dark:text-slate-100">
                {inventory.localBackupsCount}
              </div>
              <div className="mt-0.5 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                Ocupando {formatBytes(inventory.localBackupsSizeBytes)}
              </div>
            </div>
          </div>

          {inventory.categories.length > 0 && (
            <div className="border-t border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 px-4 py-2.5">
              <button
                type="button"
                onClick={() => setShowCategories((prev) => !prev)}
                className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-slate-100"
              >
                {showCategories ? (
                  <ChevronUp className="w-3.5 h-3.5" />
                ) : (
                  <ChevronDown className="w-3.5 h-3.5" />
                )}
                <span>
                  {showCategories
                    ? 'Ocultar detalhamento por categoria'
                    : `Ver detalhamento das ${inventory.categories.length} categorias incluídas no backup`}
                </span>
              </button>

              {showCategories && (
                <div className="mt-3 overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead>
                      <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400">
                        <th className="py-1.5 pr-4 font-medium">Categoria</th>
                        <th className="py-1.5 px-3 font-medium text-right">Arquivos</th>
                        <th className="py-1.5 px-3 font-medium text-right">Registros</th>
                        <th className="py-1.5 pl-3 font-medium text-right">Tamanho</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200/70 dark:divide-slate-800/70">
                      {inventory.categories.map((cat) => (
                        <tr key={cat.id} className="text-slate-700 dark:text-slate-300">
                          <td className="py-1.5 pr-4 font-medium">{cat.label}</td>
                          <td className="py-1.5 px-3 text-right tabular-nums">{cat.filesCount}</td>
                          <td className="py-1.5 px-3 text-right tabular-nums">{cat.recordsCount}</td>
                          <td className="py-1.5 pl-3 text-right tabular-nums">
                            {formatBytes(cat.sizeBytes)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </section>
      )}

      {/* 4 Primary Tabs */}
      <div
        role="tablist"
        aria-label="Seções de backup e restauração"
        className="flex flex-wrap gap-1 border-b border-slate-200 dark:border-slate-800"
      >
        {(
          [
            { id: 'containers', label: 'Contêineres (LXC e Docker)', icon: Boxes },
            { id: 'manual', label: 'Painel (Salvar e Restaurar)', icon: Archive },
            { id: 'remote', label: 'Nuvem e Outro Servidor', icon: Cloud },
            { id: 'schedule', label: 'Programado e Cópias no Servidor', icon: Clock },
          ] as const
        ).map((tab) => {
          const Icon = tab.icon;
          const isActive = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              role="tab"
              type="button"
              aria-selected={isActive}
              onClick={() => setActiveTab(tab.id)}
              className={`inline-flex items-center gap-2 px-4 py-2.5 text-sm font-medium border-b-2 -mb-px transition-colors whitespace-nowrap ${
                isActive
                  ? 'border-sky-600 text-sky-700 dark:border-sky-400 dark:text-sky-300'
                  : 'border-transparent text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200'
              }`}
            >
              <Icon className="w-4 h-4 shrink-0" />
              <span>{tab.label}</span>
            </button>
          );
        })}
      </div>

      {/* ================================================================= */}
      {/* TAB 0: CONTÊINERES (LXC E DOCKER)                                 */}
      {/* ================================================================= */}
      {activeTab === 'containers' && (
        <ContainerBackupTab
          initialTarget={initialContainerTarget}
          onConsumeInitialTarget={onConsumeInitialTarget}
          onContainersChanged={() => {
            void loadOverview(false);
            onRestored?.();
          }}
        />
      )}

      {/* ================================================================= */}
      {/* TAB 1: MANUAL (SALVAR E RESTAURAR)                                */}
      {/* ================================================================= */}
      {activeTab === 'manual' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          {/* Card: Gerar Backup */}
          <section className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-5">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                  Gerar backup em streaming
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                  Cria um instantâneo consistente e transmite em blocos de 64 KB via ticket temporário de uso único (60s).
                </p>
              </div>
              <Download className="w-5 h-5 text-slate-400 shrink-0" />
            </div>

            <div className="space-y-2.5">
              <div className="text-xs font-medium text-slate-700 dark:text-slate-300">
                Proteção e criptografia do arquivo
              </div>

              <label
                className={`flex items-start gap-3 p-3 rounded-lg border cursor-pointer transition-colors ${
                  encryptionMode === 'none'
                    ? 'border-sky-500 bg-sky-50/60 dark:border-sky-500/70 dark:bg-sky-950/20'
                    : 'border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800/40'
                }`}
              >
                <input
                  type="radio"
                  name="backupEncryptionMode"
                  checked={encryptionMode === 'none'}
                  onChange={() => setEncryptionMode('none')}
                  className="mt-0.5 accent-sky-600"
                />
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 text-sm font-medium text-slate-900 dark:text-slate-100">
                    <LockOpen className="w-3.5 h-3.5 text-slate-500" />
                    <span>Sem senha (.zip — ZIP64)</span>
                  </div>
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                    Por segurança, credenciais da nuvem, senha padrão de backup e chaves privadas TLS são removidas automaticamente.
                  </p>
                </div>
              </label>

              <label
                className={`flex items-start gap-3 p-3 rounded-lg border cursor-pointer transition-colors ${
                  encryptionMode === 'password'
                    ? 'border-sky-500 bg-sky-50/60 dark:border-sky-500/70 dark:bg-sky-950/20'
                    : 'border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800/40'
                }`}
              >
                <input
                  type="radio"
                  name="backupEncryptionMode"
                  checked={encryptionMode === 'password'}
                  onChange={() => setEncryptionMode('password')}
                  className="mt-0.5 accent-sky-600"
                />
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 text-sm font-medium text-slate-900 dark:text-slate-100">
                    <Lock className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                    <span>Criptografar com senha manual (.zip.enc — AES-256-GCM + scrypt)</span>
                  </div>
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                    Criptografia autenticada em streaming com proteção contra adulteração, truncamento e reordenação. Inclui todas as configurações.
                  </p>
                </div>
              </label>

              <label
                className={`flex items-start gap-3 p-3 rounded-lg border transition-colors ${
                  !overview?.schedule.hasDefaultPassword
                    ? 'opacity-60 cursor-not-allowed border-slate-200 dark:border-slate-800'
                    : encryptionMode === 'server-default'
                      ? 'border-sky-500 bg-sky-50/60 dark:border-sky-500/70 dark:bg-sky-950/20 cursor-pointer'
                      : 'border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800/40 cursor-pointer'
                }`}
              >
                <input
                  type="radio"
                  name="backupEncryptionMode"
                  disabled={!overview?.schedule.hasDefaultPassword}
                  checked={encryptionMode === 'server-default'}
                  onChange={() => setEncryptionMode('server-default')}
                  className="mt-0.5 accent-sky-600"
                />
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 text-sm font-medium text-slate-900 dark:text-slate-100">
                    <KeyRound className="w-3.5 h-3.5 text-sky-600 dark:text-sky-400" />
                    <span>Usar senha padrão salva no servidor (.zip.enc)</span>
                  </div>
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                    {overview?.schedule.hasDefaultPassword
                      ? 'Usa a senha padrão criptografada armazenada nas configurações do agendador.'
                      : 'Nenhuma senha padrão configurada ainda. Defina uma na aba "Programado e Cópias no Servidor".'}
                  </p>
                </div>
              </label>
            </div>

            {encryptionMode === 'password' && (
              <div className="space-y-3 pt-1">
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Senha de criptografia (mínimo 6 caracteres)
                  </label>
                  <div className="relative">
                    <input
                      type={showManualPassword ? 'text' : 'password'}
                      value={manualPassword}
                      onChange={(e) => setManualPassword(e.target.value)}
                      placeholder="Digite uma senha forte"
                      autoComplete="new-password"
                      className="w-full pr-10 px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-sky-500"
                    />
                    <button
                      type="button"
                      onClick={() => setShowManualPassword((prev) => !prev)}
                      aria-label={showManualPassword ? 'Ocultar senha' : 'Mostrar senha'}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
                    >
                      {showManualPassword ? (
                        <EyeOff className="w-4 h-4" />
                      ) : (
                        <Eye className="w-4 h-4" />
                      )}
                    </button>
                  </div>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Confirmar senha
                  </label>
                  <input
                    type={showManualPassword ? 'text' : 'password'}
                    value={manualPasswordConfirm}
                    onChange={(e) => setManualPasswordConfirm(e.target.value)}
                    placeholder="Repita a senha digitada"
                    autoComplete="new-password"
                    className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-sky-500"
                  />
                </div>
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2.5 pt-2 border-t border-slate-200 dark:border-slate-800">
              <button
                type="button"
                onClick={() => void handleDownloadBackupNow()}
                disabled={isDownloadingBackup || isSavingLocalCopy}
                className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-sky-600 hover:bg-sky-700 disabled:opacity-50 rounded-lg transition-colors"
              >
                <Download className="w-4 h-4" />
                <span>
                  {isDownloadingBackup ? 'Preparando download...' : 'Baixar backup agora'}
                </span>
              </button>

              <button
                type="button"
                onClick={() => void handleCreateLocalCopy()}
                disabled={isSavingLocalCopy || isDownloadingBackup}
                className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-800 hover:bg-slate-50 dark:hover:bg-slate-700 border border-slate-300 dark:border-slate-700 disabled:opacity-50 rounded-lg transition-colors"
              >
                <HardDrive className="w-4 h-4" />
                <span>
                  {isSavingLocalCopy ? 'Salvando cópia...' : 'Salvar cópia no servidor'}
                </span>
              </button>
            </div>
          </section>

          {/* Card: Restaurar Backup */}
          <section className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-5">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                  Restaurar backup (.zip ou .zip.enc)
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                  Envio em partes de 16 MB com retomada automática, validação SHA-256 em pasta isolada e troca atômica com reversão em caso de erro.
                </p>
              </div>
              <RotateCcw className="w-5 h-5 text-slate-400 shrink-0" />
            </div>

            {/* File Dropzone */}
            {!uploadedRestore && !isUploadingRestore && (
              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  setIsDraggingFile(true);
                }}
                onDragLeave={() => setIsDraggingFile(false)}
                onDrop={handleDropFile}
                onClick={() => fileInputRef.current?.click()}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    fileInputRef.current?.click();
                  }
                }}
                className={`rounded-lg border-2 border-dashed p-6 text-center cursor-pointer transition-colors ${
                  isDraggingFile
                    ? 'border-sky-500 bg-sky-50/70 dark:bg-sky-950/30'
                    : 'border-slate-300 dark:border-slate-700 hover:border-sky-400 dark:hover:border-sky-600 bg-slate-50/60 dark:bg-slate-950/40'
                }`}
              >
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".zip,.enc,application/zip,application/octet-stream"
                  onChange={(e) => {
                    const selected = e.target.files?.[0];
                    if (selected) void handleSelectRestoreFile(selected);
                  }}
                  className="hidden"
                />
                <Upload className="w-7 h-7 mx-auto text-slate-400 mb-2" />
                <p className="text-sm font-medium text-slate-800 dark:text-slate-200">
                  Clique para selecionar ou arraste o arquivo de backup
                </p>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                  Compatível com backups novos (.zip, .zip.enc) e arquivos .zip antigos — sem limite de tamanho
                </p>
              </div>
            )}

            {/* Active Chunked Upload Progress */}
            {isUploadingRestore && uploadProgress && (
              <div className="rounded-lg border border-sky-200 dark:border-sky-900/60 bg-sky-50/50 dark:bg-sky-950/20 p-4 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-sm font-medium text-slate-900 dark:text-slate-100 truncate">
                      Enviando {uploadProgress.filename}
                    </div>
                    <div className="text-xs text-slate-500 dark:text-slate-400 tabular-nums mt-0.5">
                      {formatBytes(uploadProgress.uploadedBytes)} de{' '}
                      {formatBytes(uploadProgress.totalBytes)} · Bloco {uploadProgress.chunkIndex}/
                      {uploadProgress.totalChunks}
                      {uploadProgress.detectedEncrypted ? ' · Criptografia detectada' : ''}
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <span className="text-sm font-semibold tabular-nums text-sky-700 dark:text-sky-300">
                      {uploadPct}%
                    </span>
                    <button
                      type="button"
                      onClick={handleCancelActiveUpload}
                      className="text-xs font-medium text-rose-600 dark:text-rose-400 hover:underline"
                    >
                      Cancelar
                    </button>
                  </div>
                </div>
                <div className="h-2 w-full rounded bg-slate-200 dark:bg-slate-800 overflow-hidden">
                  <div
                    className="h-full bg-sky-600 dark:bg-sky-500 transition-all duration-150"
                    style={{ width: `${uploadPct}%` }}
                  />
                </div>
                {uploadProgress.retryNote && (
                  <p className="text-xs text-amber-700 dark:text-amber-300">
                    {uploadProgress.retryNote}
                  </p>
                )}
              </div>
            )}

            {/* Uploaded & Ready to Restore */}
            {uploadedRestore && (
              <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 p-4 space-y-4">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
                      {uploadedRestore.filename}
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                      <span>Tamanho: {formatBytes(uploadedRestore.sizeBytes)}</span>
                      <span
                        className={
                          uploadedRestore.encrypted
                            ? 'text-emerald-700 dark:text-emerald-400 font-medium'
                            : 'text-slate-600 dark:text-slate-300'
                        }
                      >
                        {uploadedRestore.encrypted
                          ? 'Arquivo criptografado (AES-256-GCM)'
                          : 'Arquivo ZIP sem criptografia'}
                      </span>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={handleDiscardUploadedRestore}
                    disabled={isExecutingRestore}
                    className="text-xs text-slate-500 hover:text-rose-600 dark:hover:text-rose-400 shrink-0"
                  >
                    Trocar arquivo
                  </button>
                </div>

                {uploadedRestore.encrypted && (
                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                      Senha de descriptografia do backup
                    </label>
                    <div className="relative">
                      <input
                        ref={restorePwdInputRef}
                        type={showRestorePassword ? 'text' : 'password'}
                        value={restorePassword}
                        onChange={(e) => setRestorePassword(e.target.value)}
                        placeholder="Digite a senha usada ao gerar este backup"
                        autoComplete="off"
                        className="w-full pr-10 px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-sky-500"
                      />
                      <button
                        type="button"
                        onClick={() => setShowRestorePassword((prev) => !prev)}
                        aria-label={showRestorePassword ? 'Ocultar senha' : 'Mostrar senha'}
                        className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
                      >
                        {showRestorePassword ? (
                          <EyeOff className="w-4 h-4" />
                        ) : (
                          <Eye className="w-4 h-4" />
                        )}
                      </button>
                    </div>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
                      Se a senha estiver incorreta, o arquivo permanece carregado no servidor para você tentar novamente sem reenviar.
                    </p>
                  </div>
                )}

                <label className="flex items-start gap-2.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={restoreUsers}
                    onChange={(e) => setRestoreUsers(e.target.checked)}
                    className="mt-0.5 accent-sky-600"
                  />
                  <span className="text-xs text-slate-700 dark:text-slate-300">
                    <span className="font-medium">Restaurar também usuários e permissões</span>
                    <span className="block text-slate-500 dark:text-slate-400">
                      Desmarcado: mantém as contas atuais do painel. Marcado: restaura os usuários preservando pelo menos um administrador ativo e sua sessão atual.
                    </span>
                  </span>
                </label>

                {!confirmUploadRestore ? (
                  <button
                    type="button"
                    onClick={() => {
                      setRestoreError(null);
                      if (uploadedRestore.encrypted && !restorePassword) {
                        setRestoreError('Informe a senha de descriptografia antes de continuar.');
                        restorePwdInputRef.current?.focus();
                        return;
                      }
                      setConfirmUploadRestore(true);
                    }}
                    disabled={isExecutingRestore}
                    className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-amber-600 hover:bg-amber-700 disabled:opacity-50 rounded-lg transition-colors"
                  >
                    <RotateCcw className="w-4 h-4" />
                    <span>Restaurar este backup</span>
                  </button>
                ) : (
                  <div className="rounded-lg border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30 p-3 space-y-2.5">
                    <p className="text-xs text-amber-900 dark:text-amber-200">
                      Os dados atuais do painel serão substituídos de forma atômica após validação de integridade. Em caso de falha, o estado anterior é revertido automaticamente. Deseja prosseguir?
                    </p>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => void handleExecuteUploadedRestore()}
                        disabled={isExecutingRestore}
                        className="px-3.5 py-1.5 text-xs font-semibold text-white bg-amber-600 hover:bg-amber-700 disabled:opacity-50 rounded-md"
                      >
                        {isExecutingRestore ? 'Validando e restaurando...' : 'Confirmar restauração'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmUploadRestore(false)}
                        disabled={isExecutingRestore}
                        className="px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-800 rounded-md"
                      >
                        Cancelar
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Restore Error */}
            {restoreError && (
              <div className="rounded-lg border border-rose-200 dark:border-rose-900/60 bg-rose-50 dark:bg-rose-950/30 px-3.5 py-2.5 text-xs text-rose-800 dark:text-rose-200">
                {restoreError}
              </div>
            )}

            {/* Restore Success Summary */}
            {restoreResult && (
              <div className="rounded-lg border border-emerald-200 dark:border-emerald-900/60 bg-emerald-50 dark:bg-emerald-950/30 p-3.5 space-y-1.5 text-xs text-emerald-900 dark:text-emerald-200">
                <div className="font-semibold flex items-center gap-1.5">
                  <ShieldCheck className="w-4 h-4" />
                  <span>Restauração aplicada com sucesso ({formatDuration(restoreResult.durationMs)})</span>
                </div>
                <div className="tabular-nums">
                  Arquivos restaurados: {restoreResult.restoredFiles} · Registros:{' '}
                  {restoreResult.restoredRecords} · Formato: {restoreResult.manifestVersion} ·
                  Usuários: {restoreResult.usersRestored ? 'restaurados' : 'atuais mantidos'}
                </div>
                {restoreResult.warnings.map((warn, idx) => (
                  <p key={idx} className="text-amber-800 dark:text-amber-300">
                    {warn}
                  </p>
                ))}
              </div>
            )}
          </section>
        </div>
      )}

      {/* ================================================================= */}
      {/* TAB 2: NUVEM E OUTRO SERVIDOR                                     */}
      {/* ================================================================= */}
      {activeTab === 'remote' && (
        <section className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-6">
          <div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              Destino remoto de backup
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
              Envie backups em streaming para nuvem S3, WebDAV/NAS, pasta montada em rede/disco externo ou servidor HTTP/HTTPS com proteção SSRF e limpeza automática por retenção.
            </p>
          </div>

          {/* Destination Type Selector */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2.5">
            {(
              [
                { id: 'none', label: 'Desativado', desc: 'Somente servidor local' },
                { id: 's3', label: 'S3 Compatível', desc: 'AWS, Cloudflare R2, MinIO, B2' },
                { id: 'webdav', label: 'WebDAV / NAS', desc: 'Nextcloud, Synology, TrueNAS' },
                { id: 'folder', label: 'Pasta / Disco', desc: '/mnt/backups ou SMB/NFS' },
                { id: 'http', label: 'HTTP / HTTPS', desc: 'Endpoint PUT/POST + Bearer' },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setRemoteType(opt.id)}
                className={`text-left p-3 rounded-lg border transition-colors ${
                  remoteType === opt.id
                    ? 'border-sky-500 bg-sky-50/70 dark:border-sky-500/70 dark:bg-sky-950/25'
                    : 'border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800/50'
                }`}
              >
                <div className="text-sm font-medium text-slate-900 dark:text-slate-100">
                  {opt.label}
                </div>
                <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                  {opt.desc}
                </div>
              </button>
            ))}
          </div>

          {/* S3 Form */}
          {remoteType === 's3' && (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-2 border-t border-slate-200 dark:border-slate-800">
              <div className="md:col-span-2">
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Endpoint S3 (HTTPS)
                </label>
                <input
                  type="url"
                  value={s3Endpoint}
                  onChange={(e) => setS3Endpoint(e.target.value)}
                  placeholder="https://s3.us-east-1.amazonaws.com ou https://<conta>.r2.cloudflarestorage.com"
                  className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-sky-500"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Bucket
                </label>
                <input
                  type="text"
                  value={s3Bucket}
                  onChange={(e) => setS3Bucket(e.target.value)}
                  placeholder="meus-backups-lxc"
                  className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-sky-500"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Região
                </label>
                <input
                  type="text"
                  value={s3Region}
                  onChange={(e) => setS3Region(e.target.value)}
                  placeholder="us-east-1 ou auto"
                  className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-sky-500"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Prefixo / Pasta no bucket
                </label>
                <input
                  type="text"
                  value={s3Prefix}
                  onChange={(e) => setS3Prefix(e.target.value)}
                  placeholder="gerenciador-lxc/"
                  className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-sky-500"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Access Key ID
                </label>
                <input
                  type="text"
                  value={s3AccessKeyId}
                  onChange={(e) => setS3AccessKeyId(e.target.value)}
                  placeholder="AKIA..."
                  className="w-full px-3 py-2 text-sm font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-sky-500"
                />
              </div>
              <div className="md:col-span-2">
                <div className="flex items-center justify-between mb-1">
                  <label className="text-xs font-medium text-slate-700 dark:text-slate-300">
                    Secret Access Key
                  </label>
                  {overview?.remote.s3.hasSecretAccessKey && (
                    <span className="text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
                      Salva no servidor — deixe em branco para manter
                    </span>
                  )}
                </div>
                <input
                  type="password"
                  value={s3SecretAccessKey}
                  onChange={(e) => {
                    setS3SecretAccessKey(e.target.value);
                    if (e.target.value) setS3ClearSecret(false);
                  }}
                  placeholder={
                    overview?.remote.s3.hasSecretAccessKey
                      ? '•••••••••••• (preencha apenas para substituir)'
                      : 'Cole a Secret Access Key'
                  }
                  autoComplete="new-password"
                  className="w-full px-3 py-2 text-sm font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-sky-500"
                />
                {overview?.remote.s3.hasSecretAccessKey && (
                  <label className="inline-flex items-center gap-2 mt-1.5 text-xs text-slate-500 dark:text-slate-400 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={s3ClearSecret}
                      onChange={(e) => setS3ClearSecret(e.target.checked)}
                      className="accent-rose-600"
                    />
                    <span>Remover chave secreta salva</span>
                  </label>
                )}
              </div>
              <div className="md:col-span-2">
                <label className="inline-flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={s3ForcePathStyle}
                    onChange={(e) => setS3ForcePathStyle(e.target.checked)}
                    className="accent-sky-600"
                  />
                  <span>
                    Usar estilo de caminho (Path-Style — recomendado para MinIO, Cloudflare R2 e Backblaze B2)
                  </span>
                </label>
              </div>
            </div>
          )}

          {/* WebDAV Form */}
          {remoteType === 'webdav' && (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-2 border-t border-slate-200 dark:border-slate-800">
              <div className="md:col-span-2">
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  URL WebDAV / NAS
                </label>
                <input
                  type="url"
                  value={webdavUrl}
                  onChange={(e) => setWebdavUrl(e.target.value)}
                  placeholder="https://nas.exemplo.com/remote.php/dav/files/admin/Backups"
                  className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-sky-500"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Usuário
                </label>
                <input
                  type="text"
                  value={webdavUsername}
                  onChange={(e) => setWebdavUsername(e.target.value)}
                  placeholder="usuario-backup"
                  className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-sky-500"
                />
              </div>
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-xs font-medium text-slate-700 dark:text-slate-300">
                    Senha ou App Password
                  </label>
                  {overview?.remote.webdav.hasPassword && (
                    <span className="text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
                      Salva no servidor
                    </span>
                  )}
                </div>
                <input
                  type="password"
                  value={webdavPassword}
                  onChange={(e) => {
                    setWebdavPassword(e.target.value);
                    if (e.target.value) setWebdavClearPassword(false);
                  }}
                  placeholder={
                    overview?.remote.webdav.hasPassword
                      ? '•••••••••••• (em branco mantém atual)'
                      : 'Senha WebDAV'
                  }
                  autoComplete="new-password"
                  className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-sky-500"
                />
                {overview?.remote.webdav.hasPassword && (
                  <label className="inline-flex items-center gap-2 mt-1.5 text-xs text-slate-500 dark:text-slate-400 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={webdavClearPassword}
                      onChange={(e) => setWebdavClearPassword(e.target.checked)}
                      className="accent-rose-600"
                    />
                    <span>Remover senha salva</span>
                  </label>
                )}
              </div>
            </div>
          )}

          {/* Network / External Folder Form */}
          {remoteType === 'folder' && (
            <div className="pt-2 border-t border-slate-200 dark:border-slate-800 space-y-2">
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                Caminho absoluto da pasta montada ou disco externo
              </label>
              <input
                type="text"
                value={folderPath}
                onChange={(e) => setFolderPath(e.target.value)}
                placeholder="/mnt/backups ou \\SERVIDOR\Backups"
                className="w-full px-3 py-2 text-sm font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-sky-500"
              />
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Os arquivos são gravados em streaming em arquivo temporário e renomeados atomicamente no destino para evitar cópias incompletas.
              </p>
            </div>
          )}

          {/* HTTP / HTTPS Form */}
          {remoteType === 'http' && (
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4 pt-2 border-t border-slate-200 dark:border-slate-800">
              <div className="md:col-span-2">
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  URL de destino (HTTP/HTTPS)
                </label>
                <input
                  type="url"
                  value={httpUrl}
                  onChange={(e) => setHttpUrl(e.target.value)}
                  placeholder="https://backup.seudominio.com/upload"
                  className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-sky-500"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Método HTTP
                </label>
                <select
                  value={httpMethod}
                  onChange={(e) => setHttpMethod(e.target.value === 'POST' ? 'POST' : 'PUT')}
                  className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-sky-500"
                >
                  <option value="PUT">PUT (anexa nome do arquivo)</option>
                  <option value="POST">POST (envio direto)</option>
                </select>
              </div>
              <div className="md:col-span-3">
                <div className="flex items-center justify-between mb-1">
                  <label className="text-xs font-medium text-slate-700 dark:text-slate-300">
                    Token de autenticação (Authorization: Bearer) — opcional
                  </label>
                  {overview?.remote.http.hasBearerToken && (
                    <span className="text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
                      Token salvo no servidor
                    </span>
                  )}
                </div>
                <input
                  type="password"
                  value={httpBearerToken}
                  onChange={(e) => {
                    setHttpBearerToken(e.target.value);
                    if (e.target.value) setHttpClearToken(false);
                  }}
                  placeholder={
                    overview?.remote.http.hasBearerToken
                      ? '•••••••••••• (em branco mantém atual)'
                      : 'Token Bearer opcional'
                  }
                  autoComplete="new-password"
                  className="w-full px-3 py-2 text-sm font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-sky-500"
                />
                {overview?.remote.http.hasBearerToken && (
                  <label className="inline-flex items-center gap-2 mt-1.5 text-xs text-slate-500 dark:text-slate-400 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={httpClearToken}
                      onChange={(e) => setHttpClearToken(e.target.checked)}
                      className="accent-rose-600"
                    />
                    <span>Remover token salvo</span>
                  </label>
                )}
              </div>
            </div>
          )}

          {/* Remote Retention */}
          {remoteType !== 'none' && (
            <div className="max-w-xs pt-2 border-t border-slate-200 dark:border-slate-800">
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                Retenção no destino (manter últimas N cópias; 0 = ilimitado)
              </label>
              <input
                type="number"
                min={0}
                max={365}
                value={remoteRetention}
                onChange={(e) => setRemoteRetention(Number(e.target.value))}
                className="w-full px-3 py-2 text-sm tabular-nums rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-sky-500"
              />
            </div>
          )}

          {/* Action Buttons */}
          <div className="flex flex-wrap items-center gap-2.5 pt-3 border-t border-slate-200 dark:border-slate-800">
            <button
              type="button"
              onClick={() => void handleSaveRemote()}
              disabled={isSavingRemote || isTestingRemote || isUploadingRemoteNow}
              className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-sky-600 hover:bg-sky-700 disabled:opacity-50 rounded-lg transition-colors"
            >
              <Save className="w-4 h-4" />
              <span>{isSavingRemote ? 'Salvando...' : 'Salvar destino'}</span>
            </button>

            {remoteType !== 'none' && (
              <>
                <button
                  type="button"
                  onClick={() => void handleTestRemote()}
                  disabled={isTestingRemote || isSavingRemote || isUploadingRemoteNow}
                  className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-800 hover:bg-slate-50 dark:hover:bg-slate-700 border border-slate-300 dark:border-slate-700 disabled:opacity-50 rounded-lg transition-colors"
                >
                  <Wifi className="w-4 h-4" />
                  <span>{isTestingRemote ? 'Testando...' : 'Testar conexão'}</span>
                </button>

                <button
                  type="button"
                  onClick={() => void handleUploadRemoteNow()}
                  disabled={
                    isUploadingRemoteNow ||
                    isSavingRemote ||
                    isTestingRemote ||
                    overview?.remote.type === 'none'
                  }
                  title={
                    overview?.remote.type === 'none'
                      ? 'Salve o destino remoto antes de enviar'
                      : 'Gera um backup agora e envia para o destino salvo'
                  }
                  className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/40 hover:bg-emerald-100 dark:hover:bg-emerald-950/70 border border-emerald-200 dark:border-emerald-800 disabled:opacity-50 rounded-lg transition-colors"
                >
                  <CloudUpload className="w-4 h-4" />
                  <span>{isUploadingRemoteNow ? 'Enviando...' : 'Enviar backup agora'}</span>
                </button>
              </>
            )}
          </div>
        </section>
      )}

      {/* ================================================================= */}
      {/* TAB 3: PROGRAMADO E CÓPIAS NO SERVIDOR                            */}
      {/* ================================================================= */}
      {activeTab === 'schedule' && (
        <div className="space-y-6">
          {/* Scheduler Configuration */}
          <section className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-5">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
              <div>
                <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                  Agendamento automático (24/7 no servidor)
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  Executa em segundo plano mesmo sem ninguém conectado ao painel, mantendo as últimas N cópias locais.
                </p>
              </div>
              <label className="inline-flex items-center gap-2.5 cursor-pointer self-start sm:self-auto">
                <input
                  type="checkbox"
                  checked={schedEnabled}
                  onChange={(e) => setSchedEnabled(e.target.checked)}
                  className="w-4 h-4 accent-sky-600"
                />
                <span className="text-sm font-medium text-slate-800 dark:text-slate-200">
                  {schedEnabled ? 'Agendamento ativo' : 'Agendamento desativado'}
                </span>
              </label>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-4 pt-2 border-t border-slate-200 dark:border-slate-800">
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Frequência
                </label>
                <select
                  value={schedFrequency}
                  onChange={(e) => setSchedFrequency(e.target.value as BackupScheduleFrequency)}
                  className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-sky-500"
                >
                  <option value="daily">Diário</option>
                  <option value="weekly">Semanal</option>
                  <option value="interval">A cada X horas</option>
                </select>
              </div>

              {schedFrequency === 'interval' ? (
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Intervalo em horas (1 a 168)
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={168}
                    value={schedIntervalHours}
                    onChange={(e) => setSchedIntervalHours(Number(e.target.value))}
                    className="w-full px-3 py-2 text-sm tabular-nums rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-sky-500"
                  />
                </div>
              ) : (
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Horário de execução
                  </label>
                  <input
                    type="time"
                    value={schedTimeOfDay}
                    onChange={(e) => setSchedTimeOfDay(e.target.value)}
                    className="w-full px-3 py-2 text-sm tabular-nums rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-sky-500"
                  />
                </div>
              )}

              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Manter últimas N cópias locais (1 a 100)
                </label>
                <input
                  type="number"
                  min={1}
                  max={100}
                  value={schedKeepLocalCount}
                  onChange={(e) => setSchedKeepLocalCount(Number(e.target.value))}
                  className="w-full px-3 py-2 text-sm tabular-nums rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-sky-500"
                />
              </div>
            </div>

            {schedFrequency === 'weekly' && (
              <div>
                <div className="text-xs font-medium text-slate-700 dark:text-slate-300 mb-2">
                  Dias da semana
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {WEEKDAY_LABELS.map((item) => {
                    const active = schedWeekdays.includes(item.day);
                    return (
                      <button
                        key={item.day}
                        type="button"
                        onClick={() => toggleWeekday(item.day)}
                        className={`px-3 py-1.5 text-xs font-medium rounded-md border transition-colors ${
                          active
                            ? 'border-sky-600 bg-sky-600 text-white'
                            : 'border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800'
                        }`}
                      >
                        {item.short}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Default Encryption Password & Remote Mirror */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-3 border-t border-slate-200 dark:border-slate-800">
              <div className="space-y-2.5">
                <label className="flex items-start gap-2.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={schedEncryptByDefault}
                    onChange={(e) => setSchedEncryptByDefault(e.target.checked)}
                    className="mt-0.5 accent-sky-600"
                  />
                  <span className="text-xs text-slate-700 dark:text-slate-300">
                    <span className="font-medium">Criptografar backups automáticos (.zip.enc)</span>
                    <span className="block text-slate-500 dark:text-slate-400">
                      Usa AES-256-GCM + scrypt com a senha padrão salva no servidor.
                    </span>
                  </span>
                </label>

                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="text-xs font-medium text-slate-700 dark:text-slate-300">
                      Senha padrão de criptografia no servidor
                    </label>
                    {overview?.schedule.hasDefaultPassword && (
                      <span className="text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
                        Salva no servidor
                      </span>
                    )}
                  </div>
                  <div className="relative">
                    <input
                      type={showSchedPassword ? 'text' : 'password'}
                      value={schedDefaultPassword}
                      onChange={(e) => {
                        setSchedDefaultPassword(e.target.value);
                        if (e.target.value) setSchedClearDefaultPassword(false);
                      }}
                      placeholder={
                        overview?.schedule.hasDefaultPassword
                          ? '•••••••••••• (em branco mantém atual)'
                          : 'Defina uma senha padrão (mín. 6 caracteres)'
                      }
                      autoComplete="new-password"
                      className="w-full pr-10 px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-sky-500"
                    />
                    <button
                      type="button"
                      onClick={() => setShowSchedPassword((prev) => !prev)}
                      aria-label={showSchedPassword ? 'Ocultar senha' : 'Mostrar senha'}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
                    >
                      {showSchedPassword ? (
                        <EyeOff className="w-4 h-4" />
                      ) : (
                        <Eye className="w-4 h-4" />
                      )}
                    </button>
                  </div>
                  {overview?.schedule.hasDefaultPassword && (
                    <label className="inline-flex items-center gap-2 mt-1.5 text-xs text-slate-500 dark:text-slate-400 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={schedClearDefaultPassword}
                        onChange={(e) => setSchedClearDefaultPassword(e.target.checked)}
                        className="accent-rose-600"
                      />
                      <span>Remover senha padrão salva</span>
                    </label>
                  )}
                </div>
              </div>

              <div className="space-y-3">
                <label className="flex items-start gap-2.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={schedUploadToRemote}
                    onChange={(e) => setSchedUploadToRemote(e.target.checked)}
                    className="mt-0.5 accent-sky-600"
                  />
                  <span className="text-xs text-slate-700 dark:text-slate-300">
                    <span className="font-medium">
                      Enviar cópia automaticamente para o destino remoto
                    </span>
                    <span className="block text-slate-500 dark:text-slate-400">
                      {overview?.remote.type && overview.remote.type !== 'none'
                        ? `Destino atual configurado: ${overview.remote.type.toUpperCase()}.`
                        : 'Nenhum destino remoto configurado ainda na aba "Nuvem e Outro Servidor".'}
                    </span>
                  </span>
                </label>

                <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 p-3 text-xs space-y-1 tabular-nums">
                  <div className="flex justify-between gap-2">
                    <span className="text-slate-500 dark:text-slate-400">Próxima execução:</span>
                    <span className="font-medium text-slate-800 dark:text-slate-200">
                      {overview?.schedule.enabled
                        ? formatDateTime(overview.schedule.nextRunAt)
                        : 'Desativado'}
                    </span>
                  </div>
                  <div className="flex justify-between gap-2">
                    <span className="text-slate-500 dark:text-slate-400">Última execução:</span>
                    <span className="font-medium text-slate-800 dark:text-slate-200">
                      {formatDateTime(overview?.schedule.lastRunAt)}
                    </span>
                  </div>
                  {overview?.schedule.localBackupDir && (
                    <div className="flex justify-between gap-2 pt-1 border-t border-slate-200/70 dark:border-slate-800/70">
                      <span className="text-slate-500 dark:text-slate-400">Pasta local:</span>
                      <span className="font-mono text-[11px] text-slate-700 dark:text-slate-300 truncate max-w-[240px]" title={overview.schedule.localBackupDir}>
                        {overview.schedule.localBackupDir}
                      </span>
                    </div>
                  )}
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2.5 pt-2 border-t border-slate-200 dark:border-slate-800">
              <button
                type="button"
                onClick={() => void handleSaveSchedule()}
                disabled={isSavingSchedule || isRunningScheduleNow}
                className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-sky-600 hover:bg-sky-700 disabled:opacity-50 rounded-lg transition-colors"
              >
                <Save className="w-4 h-4" />
                <span>{isSavingSchedule ? 'Salvando...' : 'Salvar agendamento'}</span>
              </button>
              <button
                type="button"
                onClick={() => void handleRunScheduleNow()}
                disabled={isRunningScheduleNow || isSavingSchedule}
                className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-800 hover:bg-slate-50 dark:hover:bg-slate-700 border border-slate-300 dark:border-slate-700 disabled:opacity-50 rounded-lg transition-colors"
              >
                <Play className="w-4 h-4" />
                <span>{isRunningScheduleNow ? 'Executando...' : 'Executar backup agora'}</span>
              </button>
            </div>
          </section>

          {/* Local Backup Copies Table */}
          <section className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <FolderSync className="w-4 h-4 text-slate-500" />
                <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Cópias salvas no servidor ({overview?.localCopies.length ?? 0})
                </h3>
              </div>
            </div>

            {localRestoreTarget && (
              <div className="px-5 py-4 bg-amber-50/80 dark:bg-amber-950/25 border-b border-amber-200 dark:border-amber-900/60 space-y-3">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <div className="text-sm font-semibold text-amber-950 dark:text-amber-100">
                      Restaurar cópia local: {localRestoreTarget.filename}
                    </div>
                    <p className="text-xs text-amber-800 dark:text-amber-300 mt-0.5">
                      Os arquivos serão validados em pasta isolada e aplicados atomicamente com reversão automática em caso de falha.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setLocalRestoreTarget(null);
                      setLocalRestoreError(null);
                    }}
                    className="p-1 text-amber-800 dark:text-amber-200"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>

                {localRestoreTarget.encrypted && (
                  <div className="max-w-md">
                    <label className="block text-xs font-medium text-amber-950 dark:text-amber-200 mb-1">
                      Senha de descriptografia
                    </label>
                    <input
                      type="password"
                      value={localRestorePassword}
                      onChange={(e) => setLocalRestorePassword(e.target.value)}
                      placeholder="Digite a senha desta cópia criptografada"
                      autoComplete="off"
                      className="w-full px-3 py-2 text-sm rounded-lg border border-amber-300 dark:border-amber-800 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-amber-500"
                    />
                  </div>
                )}

                <label className="inline-flex items-center gap-2 text-xs text-amber-950 dark:text-amber-200 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={localRestoreUsers}
                    onChange={(e) => setLocalRestoreUsers(e.target.checked)}
                    className="accent-amber-600"
                  />
                  <span>Restaurar usuários e permissões (mantendo sua sessão de administrador ativa)</span>
                </label>

                {localRestoreError && (
                  <div className="text-xs font-medium text-rose-700 dark:text-rose-300">
                    {localRestoreError}
                  </div>
                )}

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void handleExecuteLocalRestore()}
                    disabled={isRestoringLocal}
                    className="px-3.5 py-1.5 text-xs font-semibold text-white bg-amber-600 hover:bg-amber-700 disabled:opacity-50 rounded-md"
                  >
                    {isRestoringLocal ? 'Restaurando...' : 'Confirmar restauração em 1 clique'}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setLocalRestoreTarget(null);
                      setLocalRestoreError(null);
                    }}
                    disabled={isRestoringLocal}
                    className="px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-200/60 dark:hover:bg-slate-800 rounded-md"
                  >
                    Cancelar
                  </button>
                </div>
              </div>
            )}

            {!overview || overview.localCopies.length === 0 ? (
              <div className="p-6 text-center text-sm text-slate-500 dark:text-slate-400">
                Nenhuma cópia local salva no servidor ainda. Use &ldquo;Salvar cópia no servidor&rdquo; ou clique em &ldquo;Executar backup agora&rdquo;.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 text-slate-500 dark:text-slate-400">
                      <th className="py-2.5 px-4 font-medium">Arquivo</th>
                      <th className="py-2.5 px-3 font-medium">Data / Hora</th>
                      <th className="py-2.5 px-3 font-medium text-right">Tamanho</th>
                      <th className="py-2.5 px-3 font-medium">Proteção</th>
                      <th className="py-2.5 px-3 font-medium">Origem</th>
                      <th className="py-2.5 px-4 font-medium text-right">Ações</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                    {overview.localCopies.map((copy) => (
                      <tr
                        key={copy.id}
                        className="hover:bg-slate-50/60 dark:hover:bg-slate-800/30"
                      >
                        <td className="py-2.5 px-4 font-mono text-slate-900 dark:text-slate-100 whitespace-nowrap">
                          {copy.filename}
                        </td>
                        <td className="py-2.5 px-3 text-slate-600 dark:text-slate-300 tabular-nums whitespace-nowrap">
                          {formatDateTime(copy.createdAt)}
                        </td>
                        <td className="py-2.5 px-3 text-right text-slate-700 dark:text-slate-200 tabular-nums whitespace-nowrap">
                          {formatBytes(copy.sizeBytes)}
                        </td>
                        <td className="py-2.5 px-3 whitespace-nowrap">
                          {copy.encrypted ? (
                            <span className="inline-flex items-center gap-1 font-medium text-emerald-700 dark:text-emerald-400">
                              <Lock className="w-3.5 h-3.5" />
                              AES-256-GCM
                            </span>
                          ) : (
                            <span className="text-slate-500 dark:text-slate-400">ZIP64 sem senha</span>
                          )}
                        </td>
                        <td className="py-2.5 px-3 text-slate-600 dark:text-slate-400 whitespace-nowrap">
                          {triggerLabel(copy.trigger)}
                        </td>
                        <td className="py-2.5 px-4 text-right whitespace-nowrap">
                          {confirmDeleteLocalId === copy.id ? (
                            <span className="inline-flex items-center gap-2">
                              <button
                                type="button"
                                onClick={() => void handleDeleteLocalCopy(copy.id)}
                                disabled={deletingLocalId === copy.id}
                                className="font-semibold text-rose-600 dark:text-rose-400 hover:underline"
                              >
                                {deletingLocalId === copy.id ? 'Excluindo...' : 'Confirmar'}
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteLocalId(null)}
                                className="text-slate-500 hover:underline"
                              >
                                Cancelar
                              </button>
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-3">
                              <button
                                type="button"
                                onClick={() => void handleDownloadLocalCopy(copy)}
                                disabled={downloadingLocalId === copy.id}
                                className="inline-flex items-center gap-1 font-medium text-sky-700 dark:text-sky-400 hover:underline"
                              >
                                <Download className="w-3.5 h-3.5" />
                                <span>Baixar</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  setLocalRestoreTarget(copy);
                                  setLocalRestorePassword('');
                                  setLocalRestoreUsers(false);
                                  setLocalRestoreError(null);
                                }}
                                className="inline-flex items-center gap-1 font-medium text-amber-700 dark:text-amber-400 hover:underline"
                              >
                                <RotateCcw className="w-3.5 h-3.5" />
                                <span>Restaurar</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteLocalId(copy.id)}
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

          {/* Execution History Table */}
          <section className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <History className="w-4 h-4 text-slate-500" />
                <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Histórico de execuções ({overview?.history.length ?? 0})
                </h3>
              </div>

              {overview && overview.history.length > 0 && (
                <div>
                  {confirmClearHistory ? (
                    <span className="inline-flex items-center gap-2 text-xs">
                      <button
                        type="button"
                        onClick={() => void handleClearHistory()}
                        disabled={isClearingHistory}
                        className="font-semibold text-rose-600 dark:text-rose-400 hover:underline"
                      >
                        {isClearingHistory ? 'Limpando...' : 'Confirmar limpeza'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmClearHistory(false)}
                        className="text-slate-500 hover:underline"
                      >
                        Cancelar
                      </button>
                    </span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmClearHistory(true)}
                      className="text-xs font-medium text-slate-500 hover:text-rose-600 dark:hover:text-rose-400"
                    >
                      Limpar histórico
                    </button>
                  )}
                </div>
              )}
            </div>

            {!overview || overview.history.length === 0 ? (
              <div className="p-6 text-center text-sm text-slate-500 dark:text-slate-400">
                Nenhuma execução registrada até o momento.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 text-slate-500 dark:text-slate-400">
                      <th className="py-2.5 px-4 font-medium">Data / Hora</th>
                      <th className="py-2.5 px-3 font-medium">Operação</th>
                      <th className="py-2.5 px-3 font-medium">Destino</th>
                      <th className="py-2.5 px-3 font-medium text-right">Tamanho</th>
                      <th className="py-2.5 px-3 font-medium text-right">Duração</th>
                      <th className="py-2.5 px-4 font-medium">Resultado</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                    {overview.history.map((item) => (
                      <tr
                        key={item.id}
                        className="hover:bg-slate-50/60 dark:hover:bg-slate-800/30 align-top"
                      >
                        <td className="py-2.5 px-4 text-slate-600 dark:text-slate-300 tabular-nums whitespace-nowrap">
                          {formatDateTime(item.timestamp)}
                        </td>
                        <td className="py-2.5 px-3 whitespace-nowrap">
                          <div className="font-medium text-slate-900 dark:text-slate-100">
                            {actionLabel(item.action)}
                          </div>
                          <div className="text-[11px] text-slate-500 dark:text-slate-400">
                            {triggerLabel(item.trigger)}
                          </div>
                        </td>
                        <td className="py-2.5 px-3 text-slate-600 dark:text-slate-300">
                          <div className="truncate max-w-[220px]" title={item.destination}>
                            {item.destination}
                          </div>
                          {item.filename && (
                            <div className="font-mono text-[11px] text-slate-500 dark:text-slate-400 truncate max-w-[220px]">
                              {item.filename}
                            </div>
                          )}
                        </td>
                        <td className="py-2.5 px-3 text-right text-slate-700 dark:text-slate-200 tabular-nums whitespace-nowrap">
                          {formatBytes(item.sizeBytes)}
                        </td>
                        <td className="py-2.5 px-3 text-right text-slate-600 dark:text-slate-400 tabular-nums whitespace-nowrap">
                          {formatDuration(item.durationMs)}
                        </td>
                        <td className="py-2.5 px-4">
                          <div
                            className={`font-medium ${
                              item.status === 'success'
                                ? 'text-emerald-700 dark:text-emerald-400'
                                : 'text-rose-600 dark:text-rose-400'
                            }`}
                          >
                            {item.status === 'success' ? 'Concluído' : 'Falha'}
                          </div>
                          <div className="text-[11px] text-slate-600 dark:text-slate-400 mt-0.5 max-w-md break-words">
                            {item.message}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
