import type {
  AuthPingResponse,
  AuthSessionResponse,
  AuthStatusResponse,
  AuthUser,
  BackupDownloadTicketPayload,
  BackupDownloadTicketResponse,
  BackupEncryptionMode,
  BackupOverviewResponse,
  BackupRemoteConfigPublic,
  BackupRestoreExecutePayload,
  BackupRestoreResult,
  BackupRestoreUploadCompleteResponse,
  BackupRestoreUploadInitResponse,
  BackupScheduleConfigPublic,
  BatchImageUpdateResult,
  CloneContainerPayload,
  CloneContainerResult,
  ContainerBackupDownloadTicketPayload,
  ContainerBackupItem,
  ContainerBackupOverviewResponse,
  ContainerFirewallPolicy,
  ContainersListResponse,
  CreateContainerBackupPayload,
  CreateContainerPayload,
  LocalBackupCopy,
  RestoreContainerBackupPayload,
  RestoreContainerBackupResult,
  UpdateBackupRemoteConfigPayload,
  UpdateBackupSchedulePayload,
  CreateDockerContainerPayload,
  CreateDockerLanNetworkPayload,
  CreateFirewallRulePayload,
  CreateUserPayload,
  DockerCatalogCategory,
  DockerCatalogSearchResponse,
  DockerCatalogTagsResponse,
  DockerContainer,
  DockerDaemonConfig,
  DockerImageInfo,
  DockerImagePullJob,
  DockerImageUpdateResult,
  DockerNetworkInfo,
  DockerOverviewResponse,
  FileListResponse,
  FileTargetKind,
  FileUploadResult,
  FirewallDefaultPolicy,
  FirewallDiagnosticsResponse,
  FirewallProbePayload,
  FirewallProbeResult,
  FirewallRule,
  FirewallStateResponse,
  GenerateSelfSignedTlsPayload,
  HostMdnsDiagnosticsResponse,
  HostMetricsResponse,
  InstallCustomTlsPayload,
  IpPoolOverviewResponse,
  IpRangePool,
  LoginResponse,
  LxcCachedImage,
  LxcCatalogResponse,
  LxcContainer,
  LxcContainerConfig,
  LxcDaemonConfig,
  LxcDistroOption,
  LxcImageUpdateResult,
  LxcOverviewResponse,
  ManagedUser,
  NetworkDefaultsResponse,
  NetworkDriverSetupConfig,
  NetworkSetupOverviewResponse,
  PullLxcImagePayload,
  SessionPolicyOverviewResponse,
  SessionTerminationCode,
  SystemDiagnosticsResponse,
  SystemLogsResponse,
  TlsMutationResponse,
  TlsStatusResponse,
  TwoFactorBackupCodesResponse,
  TwoFactorSetupInitResponse,
  ApplyUfwPresetPayload,
  CreateUfwRulePayload,
  ToggleUfwPayload,
  UfwDefaults,
  UfwLoggingLevel,
  UfwStatusResponse,
  UpdateContainerConfigPayload,
  UpdateDockerContainerPayload,
  UpdateDockerDaemonConfigPayload,
  UpdateFirewallRulePayload,
  UpdateGlobalSessionPolicyPayload,
  UpdateLxcCatalogSettingsPayload,
  UpdateLxcDaemonConfigPayload,
  UpdateUserPayload,
  UpdateUserSessionPolicyPayload,
  UpsertIpRangePoolPayload,
} from '../types/lxc.ts';

export interface SessionTerminationNotice {
  code?: SessionTerminationCode;
  message: string;
}

let memoryAccessToken: string | null = null;
let unauthorizedHandler: ((notice?: SessionTerminationNotice) => void) | null = null;

export function setAccessToken(token: string | null): void {
  memoryAccessToken = token;
}

export function getAccessToken(): string | null {
  return memoryAccessToken;
}

export function setUnauthorizedHandler(
  handler: ((notice?: SessionTerminationNotice) => void) | null
): void {
  unauthorizedHandler = handler;
}

function buildAuthHeaders(extra?: HeadersInit): HeadersInit {
  const headers: Record<string, string> = {};
  if (extra && !Array.isArray(extra) && !(extra instanceof Headers)) {
    Object.assign(headers, extra);
  }
  if (memoryAccessToken) {
    headers.Authorization = `Bearer ${memoryAccessToken}`;
  }
  return headers;
}

async function requestJson<T>(
  url: string,
  options?: RequestInit,
  skipUnauthorizedRedirect = false,
  backgroundSync = false
): Promise<T> {
  const response = await fetch(url, {
    ...options,
    headers: buildAuthHeaders({
      'Content-Type': 'application/json',
      ...(backgroundSync ? { 'X-Background-Sync': '1' } : {}),
      ...(options?.headers &&
      !Array.isArray(options.headers) &&
      !(options.headers instanceof Headers)
        ? options.headers
        : {}),
    }),
  });

  const data = (await response.json().catch(() => ({}))) as T & {
    error?: string;
    code?: SessionTerminationCode;
  };

  if (response.status === 401 && !skipUnauthorizedRedirect) {
    memoryAccessToken = null;
    unauthorizedHandler?.({
      code: data.code,
      message: data.error ?? 'Sessão expirada ou não autenticada. Faça login novamente.',
    });
  }

  if (!response.ok) {
    const err = new Error(data.error ?? `Erro HTTP ${response.status}`) as Error & {
      code?: string;
      status?: number;
    };
    if (typeof (data as { code?: unknown }).code === 'string') {
      err.code = (data as { code?: string }).code;
    }
    err.status = response.status;
    throw err;
  }
  return data;
}

export const lxcClient = {
  getAuthStatus(backgroundSync = false): Promise<AuthStatusResponse> {
    return requestJson<AuthStatusResponse>(
      '/api/auth/status',
      undefined,
      true,
      backgroundSync
    );
  },

  pingSession(): Promise<AuthPingResponse> {
    return requestJson<AuthPingResponse>('/api/auth/ping', {
      method: 'POST',
    });
  },

  setupAdmin(username: string, password: string): Promise<AuthSessionResponse> {
    return requestJson<AuthSessionResponse>(
      '/api/auth/setup',
      {
        method: 'POST',
        body: JSON.stringify({ username, password }),
      },
      true
    );
  },

  login(username: string, password: string): Promise<LoginResponse> {
    return requestJson<LoginResponse>(
      '/api/auth/login',
      {
        method: 'POST',
        body: JSON.stringify({ username, password }),
      },
      true
    );
  },

  verifyTwoFactorLogin(challengeToken: string, code: string): Promise<AuthSessionResponse> {
    return requestJson<AuthSessionResponse>(
      '/api/auth/login/verify-2fa',
      {
        method: 'POST',
        body: JSON.stringify({ challengeToken, code }),
      },
      true
    );
  },

  async logout(): Promise<void> {
    try {
      await requestJson<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }, true);
    } finally {
      memoryAccessToken = null;
    }
  },

  changePassword(currentPassword: string, newPassword: string): Promise<AuthSessionResponse> {
    return requestJson<AuthSessionResponse>('/api/auth/change-password', {
      method: 'POST',
      body: JSON.stringify({ currentPassword, newPassword }),
    });
  },

  beginTwoFactorSetup(): Promise<TwoFactorSetupInitResponse> {
    return requestJson<TwoFactorSetupInitResponse>('/api/auth/2fa/setup', {
      method: 'POST',
    });
  },

  enableTwoFactor(code: string): Promise<TwoFactorBackupCodesResponse> {
    return requestJson<TwoFactorBackupCodesResponse>('/api/auth/2fa/enable', {
      method: 'POST',
      body: JSON.stringify({ code }),
    });
  },

  regenerateTwoFactorBackupCodes(
    currentPassword: string,
    code: string
  ): Promise<TwoFactorBackupCodesResponse> {
    return requestJson<TwoFactorBackupCodesResponse>('/api/auth/2fa/backup-codes', {
      method: 'POST',
      body: JSON.stringify({ currentPassword, code }),
    });
  },

  disableTwoFactor(currentPassword: string, code: string): Promise<AuthSessionResponse> {
    return requestJson<AuthSessionResponse>('/api/auth/2fa/disable', {
      method: 'POST',
      body: JSON.stringify({ currentPassword, code }),
    });
  },

  async snoozeTwoFactorReminder(days = 3): Promise<AuthUser> {
    const data = await requestJson<{ user: AuthUser }>('/api/auth/2fa/snooze', {
      method: 'POST',
      body: JSON.stringify({ days }),
    });
    return data.user;
  },

  async getWsTicket(backgroundSync = false): Promise<string> {
    const data = await requestJson<{ ticket: string }>(
      '/api/auth/ws-ticket',
      { method: 'POST' },
      false,
      backgroundSync
    );
    return data.ticket;
  },

  getSessionPolicy(): Promise<SessionPolicyOverviewResponse> {
    return requestJson<SessionPolicyOverviewResponse>('/api/users/session-policy');
  },

  updateGlobalSessionPolicy(
    payload: UpdateGlobalSessionPolicyPayload
  ): Promise<SessionPolicyOverviewResponse & { terminatedSessionsCount: number }> {
    return requestJson<SessionPolicyOverviewResponse & { terminatedSessionsCount: number }>(
      '/api/users/session-policy',
      {
        method: 'PUT',
        body: JSON.stringify(payload),
      }
    );
  },

  updateUserSessionPolicy(
    id: string,
    payload: UpdateUserSessionPolicyPayload
  ): Promise<{ user: ManagedUser; customOverridesCount: number; terminatedSessionsCount: number }> {
    return requestJson<{
      user: ManagedUser;
      customOverridesCount: number;
      terminatedSessionsCount: number;
    }>(`/api/users/${encodeURIComponent(id)}/session-policy`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  },

  async listUsers(): Promise<ManagedUser[]> {
    const data = await requestJson<{ users: ManagedUser[] }>('/api/users');
    return data.users;
  },

  async createUser(payload: CreateUserPayload): Promise<ManagedUser> {
    const data = await requestJson<{ user: ManagedUser }>('/api/users', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    return data.user;
  },

  async updateUser(id: string, payload: UpdateUserPayload): Promise<ManagedUser> {
    const data = await requestJson<{ user: ManagedUser }>(
      `/api/users/${encodeURIComponent(id)}`,
      {
        method: 'PUT',
        body: JSON.stringify(payload),
      }
    );
    return data.user;
  },

  async resetUserPassword(
    id: string,
    newPassword: string,
    requireChangeOnNextLogin = true
  ): Promise<ManagedUser> {
    const data = await requestJson<{ user: ManagedUser }>(
      `/api/users/${encodeURIComponent(id)}/reset-password`,
      {
        method: 'POST',
        body: JSON.stringify({ newPassword, requireChangeOnNextLogin }),
      }
    );
    return data.user;
  },

  async resetUserTwoFactor(id: string): Promise<ManagedUser> {
    const data = await requestJson<{ user: ManagedUser }>(
      `/api/users/${encodeURIComponent(id)}/reset-2fa`,
      {
        method: 'POST',
      }
    );
    return data.user;
  },

  async deleteUser(id: string): Promise<void> {
    await requestJson<{ deleted: boolean }>(`/api/users/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  getFirewallState(): Promise<FirewallStateResponse> {
    return requestJson<FirewallStateResponse>('/api/firewall');
  },

  async createFirewallRule(payload: CreateFirewallRulePayload): Promise<FirewallRule> {
    const data = await requestJson<{ rule: FirewallRule }>('/api/firewall/rules', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    return data.rule;
  },

  async updateFirewallRule(id: string, payload: UpdateFirewallRulePayload): Promise<FirewallRule> {
    const data = await requestJson<{ rule: FirewallRule }>(
      `/api/firewall/rules/${encodeURIComponent(id)}`,
      {
        method: 'PUT',
        body: JSON.stringify(payload),
      }
    );
    return data.rule;
  },

  async deleteFirewallRule(id: string): Promise<void> {
    await requestJson<{ deleted: boolean }>(`/api/firewall/rules/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  async setContainerFirewallPolicy(
    containerName: string,
    inboundPolicy: FirewallDefaultPolicy,
    outboundPolicy: FirewallDefaultPolicy
  ): Promise<ContainerFirewallPolicy> {
    const data = await requestJson<{ policy: ContainerFirewallPolicy }>(
      `/api/firewall/containers/${encodeURIComponent(containerName)}/policy`,
      {
        method: 'PUT',
        body: JSON.stringify({ inboundPolicy, outboundPolicy }),
      }
    );
    return data.policy;
  },

  syncFirewall(): Promise<{ applied: boolean; error: string | null }> {
    return requestJson<{ applied: boolean; error: string | null }>('/api/firewall/sync', {
      method: 'POST',
    });
  },

  getFirewallDiagnostics(): Promise<FirewallDiagnosticsResponse> {
    return requestJson<FirewallDiagnosticsResponse>('/api/firewall/diagnostics');
  },

  probeFirewallPort(payload: FirewallProbePayload): Promise<FirewallProbeResult> {
    return requestJson<FirewallProbeResult>('/api/firewall/probe', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  getUfwStatus(): Promise<UfwStatusResponse> {
    return requestJson<UfwStatusResponse>('/api/firewall/ufw');
  },

  toggleUfw(payload: ToggleUfwPayload): Promise<UfwStatusResponse> {
    return requestJson<UfwStatusResponse>('/api/firewall/ufw/toggle', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  updateUfwDefaults(payload: Partial<UfwDefaults>): Promise<UfwStatusResponse> {
    return requestJson<UfwStatusResponse>('/api/firewall/ufw/defaults', {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  },

  setUfwLogging(level: UfwLoggingLevel): Promise<UfwStatusResponse> {
    return requestJson<UfwStatusResponse>('/api/firewall/ufw/logging', {
      method: 'PUT',
      body: JSON.stringify({ level }),
    });
  },

  addUfwRule(payload: CreateUfwRulePayload): Promise<UfwStatusResponse> {
    return requestJson<UfwStatusResponse>('/api/firewall/ufw/rules', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  applyUfwPreset(payload: ApplyUfwPresetPayload): Promise<UfwStatusResponse> {
    return requestJson<UfwStatusResponse>('/api/firewall/ufw/presets', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  deleteUfwRule(ruleNumber: number): Promise<UfwStatusResponse> {
    return requestJson<UfwStatusResponse>(`/api/firewall/ufw/rules/${ruleNumber}`, {
      method: 'DELETE',
    });
  },

  reloadUfw(): Promise<UfwStatusResponse> {
    return requestJson<UfwStatusResponse>('/api/firewall/ufw/reload', {
      method: 'POST',
    });
  },

  resetUfw(): Promise<UfwStatusResponse> {
    return requestJson<UfwStatusResponse>('/api/firewall/ufw/reset', {
      method: 'POST',
    });
  },

  getHostMetrics(backgroundSync = false): Promise<HostMetricsResponse> {
    return requestJson<HostMetricsResponse>(
      '/api/host/metrics',
      undefined,
      false,
      backgroundSync
    );
  },

  diagnoseMdns(): Promise<HostMdnsDiagnosticsResponse> {
    return requestJson<HostMdnsDiagnosticsResponse>('/api/host/mdns/diagnose');
  },

  repairMdns(): Promise<HostMdnsDiagnosticsResponse> {
    return requestJson<HostMdnsDiagnosticsResponse>('/api/host/mdns/repair', {
      method: 'POST',
    });
  },

  getDebStatus(): Promise<{ available: boolean; filename: string; sizeBytes: number | null }> {
    return requestJson<{ available: boolean; filename: string; sizeBytes: number | null }>(
      '/api/package/deb/status'
    );
  },

  async downloadDebBlob(): Promise<Blob> {
    const response = await fetch('/api/package/deb', {
      headers: buildAuthHeaders(),
    });
    if (response.status === 401) {
      memoryAccessToken = null;
      unauthorizedHandler?.();
      throw new Error('Sessão expirada.');
    }
    if (!response.ok) {
      throw new Error(`Erro HTTP ${response.status}`);
    }
    return response.blob();
  },

  listContainers(): Promise<ContainersListResponse> {
    return requestJson<ContainersListResponse>('/api/containers');
  },

  getLxcOverview(): Promise<LxcOverviewResponse> {
    return requestJson<LxcOverviewResponse>('/api/lxc/overview');
  },

  async pullLxcImage(payload: PullLxcImagePayload): Promise<LxcCachedImage> {
    const data = await requestJson<{ image: LxcCachedImage }>('/api/lxc/images/pull', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    return data.image;
  },

  async removeLxcImage(id: string): Promise<void> {
    await requestJson<{ deleted: boolean }>(`/api/lxc/images/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  updateLxcDaemonConfig(
    payload: UpdateLxcDaemonConfigPayload
  ): Promise<{ daemonConfig: LxcDaemonConfig; warning: string | null }> {
    return requestJson<{ daemonConfig: LxcDaemonConfig; warning: string | null }>(
      '/api/lxc/daemon-config',
      {
        method: 'PUT',
        body: JSON.stringify(payload),
      }
    );
  },

  async listDistros(): Promise<LxcDistroOption[]> {
    const data = await requestJson<{ distros: LxcDistroOption[] }>('/api/distros');
    return data.distros;
  },

  getNetworkDefaults(): Promise<NetworkDefaultsResponse> {
    return requestJson<NetworkDefaultsResponse>('/api/network-defaults');
  },

  async startContainer(name: string): Promise<LxcContainer> {
    const data = await requestJson<{ container: LxcContainer }>(
      `/api/containers/${encodeURIComponent(name)}/start`,
      { method: 'POST' }
    );
    return data.container;
  },

  async stopContainer(name: string): Promise<LxcContainer> {
    const data = await requestJson<{ container: LxcContainer }>(
      `/api/containers/${encodeURIComponent(name)}/stop`,
      { method: 'POST' }
    );
    return data.container;
  },

  async restartContainer(name: string): Promise<LxcContainer> {
    const data = await requestJson<{ container: LxcContainer }>(
      `/api/containers/${encodeURIComponent(name)}/restart`,
      { method: 'POST' }
    );
    return data.container;
  },

  async createContainer(payload: CreateContainerPayload): Promise<LxcContainer> {
    const data = await requestJson<{ container: LxcContainer }>('/api/containers', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    return data.container;
  },

  async expandDisk(name: string, newSizeGb: number): Promise<LxcContainer> {
    const data = await requestJson<{ container: LxcContainer }>(
      `/api/containers/${encodeURIComponent(name)}/expand-disk`,
      {
        method: 'POST',
        body: JSON.stringify({ newSizeGb }),
      }
    );
    return data.container;
  },

  async getContainerConfig(name: string): Promise<LxcContainerConfig> {
    const data = await requestJson<{ config: LxcContainerConfig }>(
      `/api/containers/${encodeURIComponent(name)}/config`
    );
    return data.config;
  },

  async updateContainerConfig(
    name: string,
    payload: UpdateContainerConfigPayload
  ): Promise<{ container: LxcContainer; config: LxcContainerConfig }> {
    return requestJson<{ container: LxcContainer; config: LxcContainerConfig }>(
      `/api/containers/${encodeURIComponent(name)}/config`,
      {
        method: 'PUT',
        body: JSON.stringify(payload),
      }
    );
  },

  async deleteContainer(name: string): Promise<void> {
    await requestJson<{ deleted: boolean }>(
      `/api/containers/${encodeURIComponent(name)}`,
      { method: 'DELETE' }
    );
  },

  listFiles(
    target: FileTargetKind,
    containerName: string | null,
    dirPath: string
  ): Promise<FileListResponse> {
    const params = new URLSearchParams({
      target,
      path: dirPath,
    });
    if (target === 'container' && containerName) {
      params.set('container', containerName);
    }
    return requestJson<FileListResponse>(`/api/files/list?${params.toString()}`);
  },

  uploadFile(
    target: FileTargetKind,
    containerName: string | null,
    dirPath: string,
    file: File,
    onProgress?: (percent: number) => void
  ): Promise<FileUploadResult> {
    const params = new URLSearchParams({
      target,
      path: dirPath,
      filename: file.name,
    });
    if (target === 'container' && containerName) {
      params.set('container', containerName);
    }
    const url = `/api/files/upload?${params.toString()}`;

    return new Promise<FileUploadResult>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', url, true);
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      if (memoryAccessToken) {
        xhr.setRequestHeader('Authorization', `Bearer ${memoryAccessToken}`);
      }

      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable && event.total > 0) {
          onProgress?.(Math.min(100, Math.round((event.loaded / event.total) * 100)));
        }
      };

      xhr.onload = () => {
        if (xhr.status === 401) {
          memoryAccessToken = null;
          unauthorizedHandler?.();
          reject(new Error('Sessão expirada. Faça login novamente.'));
          return;
        }
        try {
          const parsed = JSON.parse(xhr.responseText) as FileUploadResult & { error?: string };
          if (xhr.status >= 200 && xhr.status < 300) {
            onProgress?.(100);
            resolve(parsed);
          } else {
            reject(new Error(parsed.error ?? `Erro HTTP ${xhr.status}`));
          }
        } catch {
          reject(new Error(`Erro HTTP ${xhr.status} ao enviar "${file.name}".`));
        }
      };

      xhr.onerror = () => {
        reject(new Error(`Falha de rede ao enviar "${file.name}".`));
      };

      xhr.send(file);
    });
  },

  createDirectory(
    target: FileTargetKind,
    containerName: string | null,
    parentPath: string,
    name: string
  ): Promise<{ path: string }> {
    return requestJson<{ path: string }>('/api/files/mkdir', {
      method: 'POST',
      body: JSON.stringify({
        target,
        container: target === 'container' ? containerName : null,
        path: parentPath,
        name,
      }),
    });
  },

  async downloadFileBlob(
    target: FileTargetKind,
    containerName: string | null,
    filePath: string
  ): Promise<Blob> {
    const params = new URLSearchParams({
      target,
      path: filePath,
    });
    if (target === 'container' && containerName) {
      params.set('container', containerName);
    }
    const response = await fetch(`/api/files/download?${params.toString()}`, {
      headers: buildAuthHeaders(),
    });
    if (response.status === 401) {
      memoryAccessToken = null;
      unauthorizedHandler?.();
      throw new Error('Sessão expirada.');
    }
    if (!response.ok) {
      const errData = (await response.json().catch(() => ({}))) as { error?: string };
      throw new Error(errData.error ?? `Erro HTTP ${response.status}`);
    }
    return response.blob();
  },

  async deleteFilePath(
    target: FileTargetKind,
    containerName: string | null,
    targetPath: string
  ): Promise<void> {
    const params = new URLSearchParams({
      target,
      path: targetPath,
    });
    if (target === 'container' && containerName) {
      params.set('container', containerName);
    }
    await requestJson<{ deleted: boolean }>(`/api/files?${params.toString()}`, {
      method: 'DELETE',
    });
  },

  // Docker API methods
  getDockerOverview(): Promise<DockerOverviewResponse> {
    return requestJson<DockerOverviewResponse>('/api/docker/overview');
  },

  async createDockerContainer(payload: CreateDockerContainerPayload): Promise<DockerContainer> {
    const data = await requestJson<{ container: DockerContainer }>('/api/docker/containers', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    return data.container;
  },

  async dockerPowerAction(
    name: string,
    action: 'start' | 'stop' | 'restart' | 'pause' | 'unpause'
  ): Promise<DockerContainer> {
    const data = await requestJson<{ container: DockerContainer }>(
      `/api/docker/containers/${encodeURIComponent(name)}/${action}`,
      { method: 'POST' }
    );
    return data.container;
  },

  async updateDockerContainer(
    name: string,
    payload: UpdateDockerContainerPayload
  ): Promise<DockerContainer> {
    const data = await requestJson<{ container: DockerContainer }>(
      `/api/docker/containers/${encodeURIComponent(name)}`,
      {
        method: 'PUT',
        body: JSON.stringify(payload),
      }
    );
    return data.container;
  },

  async expandDockerDisk(name: string, newSizeGb: number): Promise<DockerContainer> {
    const data = await requestJson<{ container: DockerContainer }>(
      `/api/docker/containers/${encodeURIComponent(name)}/expand-disk`,
      {
        method: 'POST',
        body: JSON.stringify({ newSizeGb }),
      }
    );
    return data.container;
  },

  async deleteDockerContainer(name: string, removeData = false): Promise<void> {
    const query = removeData ? '?removeData=true' : '';
    await requestJson<{ deleted: boolean }>(
      `/api/docker/containers/${encodeURIComponent(name)}${query}`,
      { method: 'DELETE' }
    );
  },

  getDockerCatalogFeatured(
    category: DockerCatalogCategory = 'all'
  ): Promise<DockerCatalogSearchResponse> {
    return requestJson<DockerCatalogSearchResponse>(
      `/api/docker/catalog/featured?category=${encodeURIComponent(category)}`
    );
  },

  searchDockerCatalog(query: string): Promise<DockerCatalogSearchResponse> {
    return requestJson<DockerCatalogSearchResponse>(
      `/api/docker/catalog/search?q=${encodeURIComponent(query)}`
    );
  },

  getDockerCatalogTags(repo: string, filter = ''): Promise<DockerCatalogTagsResponse> {
    const params = new URLSearchParams({ repo });
    if (filter.trim()) params.set('q', filter.trim());
    return requestJson<DockerCatalogTagsResponse>(`/api/docker/catalog/tags?${params.toString()}`);
  },

  async pullDockerImage(image: string): Promise<DockerImageInfo> {
    const data = await requestJson<{ image: DockerImageInfo }>('/api/docker/images/pull', {
      method: 'POST',
      body: JSON.stringify({ image }),
    });
    return data.image;
  },

  async startDockerPullJob(image: string): Promise<DockerImagePullJob> {
    const data = await requestJson<{ job: DockerImagePullJob }>('/api/docker/images/pull-jobs', {
      method: 'POST',
      body: JSON.stringify({ image }),
    });
    return data.job;
  },

  async listDockerPullJobs(): Promise<DockerImagePullJob[]> {
    const data = await requestJson<{ jobs: DockerImagePullJob[] }>('/api/docker/images/pull-jobs');
    return data.jobs;
  },

  async getDockerPullJob(id: string): Promise<DockerImagePullJob> {
    const data = await requestJson<{ job: DockerImagePullJob }>(
      `/api/docker/images/pull-jobs/${encodeURIComponent(id)}`,
      undefined,
      false,
      true
    );
    return data.job;
  },

  async cancelDockerPullJob(id: string): Promise<DockerImagePullJob> {
    const data = await requestJson<{ job: DockerImagePullJob }>(
      `/api/docker/images/pull-jobs/${encodeURIComponent(id)}`,
      { method: 'DELETE' }
    );
    return data.job;
  },

  async removeDockerImage(id: string): Promise<void> {
    await requestJson<{ deleted: boolean }>(
      `/api/docker/images/${encodeURIComponent(id)}`,
      { method: 'DELETE' }
    );
  },

  updateDockerDaemonConfig(
    payload: UpdateDockerDaemonConfigPayload
  ): Promise<{ daemonConfig: DockerDaemonConfig; restarted: boolean; warning: string | null }> {
    return requestJson<{
      daemonConfig: DockerDaemonConfig;
      restarted: boolean;
      warning: string | null;
    }>('/api/docker/daemon-config', {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  },

  async createDockerLanNetwork(
    payload: CreateDockerLanNetworkPayload
  ): Promise<DockerNetworkInfo> {
    const data = await requestJson<{ network: DockerNetworkInfo }>('/api/docker/networks/lan', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    return data.network;
  },

  async deleteDockerNetwork(name: string): Promise<void> {
    await requestJson<{ deleted: boolean }>(
      `/api/docker/networks/${encodeURIComponent(name)}`,
      { method: 'DELETE' }
    );
  },

  async repairDockerLanNetwork(name: string): Promise<DockerNetworkInfo> {
    const data = await requestJson<{ network: DockerNetworkInfo }>(
      `/api/docker/networks/${encodeURIComponent(name)}/repair`,
      { method: 'POST' }
    );
    return data.network;
  },

  updateLxcImage(id: string): Promise<LxcImageUpdateResult> {
    return requestJson<LxcImageUpdateResult>(
      `/api/lxc/images/${encodeURIComponent(id)}/update`,
      { method: 'POST' }
    );
  },

  updateAllLxcImages(): Promise<BatchImageUpdateResult> {
    return requestJson<BatchImageUpdateResult>('/api/lxc/images/update-all', {
      method: 'POST',
    });
  },

  updateDockerImage(image: string): Promise<DockerImageUpdateResult> {
    return requestJson<DockerImageUpdateResult>('/api/docker/images/update', {
      method: 'POST',
      body: JSON.stringify({ image }),
    });
  },

  updateAllDockerImages(): Promise<BatchImageUpdateResult> {
    return requestJson<BatchImageUpdateResult>('/api/docker/images/update-all', {
      method: 'POST',
    });
  },

  getSystemLogs(params?: {
    category?: string;
    level?: string;
    search?: string;
    limit?: number;
  }): Promise<SystemLogsResponse> {
    const query = new URLSearchParams();
    if (params?.category && params.category !== 'all') query.set('category', params.category);
    if (params?.level && params.level !== 'all') query.set('level', params.level);
    if (params?.search?.trim()) query.set('search', params.search.trim());
    if (params?.limit) query.set('limit', String(params.limit));
    const qs = query.toString();
    return requestJson<SystemLogsResponse>(`/api/system/logs${qs ? `?${qs}` : ''}`);
  },

  clearSystemLogs(): Promise<{ cleared: boolean }> {
    return requestJson<{ cleared: boolean }>('/api/system/logs', {
      method: 'DELETE',
    });
  },

  getSystemDiagnostics(): Promise<SystemDiagnosticsResponse> {
    return requestJson<SystemDiagnosticsResponse>('/api/system/diagnostics');
  },

  getLxcCatalog(): Promise<LxcCatalogResponse> {
    return requestJson<LxcCatalogResponse>('/api/lxc/catalog');
  },

  refreshLxcCatalog(): Promise<LxcCatalogResponse> {
    return requestJson<LxcCatalogResponse>('/api/lxc/catalog/refresh', {
      method: 'POST',
    });
  },

  updateLxcCatalogSettings(payload: UpdateLxcCatalogSettingsPayload): Promise<LxcCatalogResponse> {
    return requestJson<LxcCatalogResponse>('/api/lxc/catalog/settings', {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  },

  getIpPools(excludeContainer?: string): Promise<IpPoolOverviewResponse> {
    const qs = excludeContainer
      ? `?excludeContainer=${encodeURIComponent(excludeContainer)}`
      : '';
    return requestJson<IpPoolOverviewResponse>(`/api/lxc/ip-pools${qs}`);
  },

  createIpPool(
    payload: UpsertIpRangePoolPayload
  ): Promise<{ pool: IpRangePool; overview: IpPoolOverviewResponse }> {
    return requestJson<{ pool: IpRangePool; overview: IpPoolOverviewResponse }>(
      '/api/lxc/ip-pools',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    );
  },

  updateIpPool(
    id: string,
    payload: UpsertIpRangePoolPayload
  ): Promise<{ pool: IpRangePool; overview: IpPoolOverviewResponse }> {
    return requestJson<{ pool: IpRangePool; overview: IpPoolOverviewResponse }>(
      `/api/lxc/ip-pools/${encodeURIComponent(id)}`,
      {
        method: 'PUT',
        body: JSON.stringify(payload),
      }
    );
  },

  deleteIpPool(id: string): Promise<{ deleted: boolean; overview: IpPoolOverviewResponse }> {
    return requestJson<{ deleted: boolean; overview: IpPoolOverviewResponse }>(
      `/api/lxc/ip-pools/${encodeURIComponent(id)}`,
      {
        method: 'DELETE',
      }
    );
  },

  getNetworkSetup(): Promise<NetworkSetupOverviewResponse> {
    return requestJson<NetworkSetupOverviewResponse>('/api/network/setup');
  },

  saveNetworkSetupConfig(
    config: NetworkDriverSetupConfig
  ): Promise<NetworkSetupOverviewResponse> {
    return requestJson<NetworkSetupOverviewResponse>('/api/network/setup/config', {
      method: 'PUT',
      body: JSON.stringify(config),
    });
  },

  validateNetworkSetup(): Promise<NetworkSetupOverviewResponse> {
    return requestJson<NetworkSetupOverviewResponse>('/api/network/setup/validate', {
      method: 'POST',
    });
  },

  applyNetworkSetup(
    config?: NetworkDriverSetupConfig
  ): Promise<NetworkSetupOverviewResponse> {
    return requestJson<NetworkSetupOverviewResponse>('/api/network/setup/apply', {
      method: 'POST',
      body: JSON.stringify(config ?? {}),
    });
  },

  getTlsStatus(): Promise<TlsStatusResponse> {
    return requestJson<TlsStatusResponse>('/api/security/tls');
  },

  installCustomTls(payload: InstallCustomTlsPayload): Promise<TlsMutationResponse> {
    return requestJson<TlsMutationResponse>('/api/security/tls/custom', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  generateSelfSignedTls(payload: GenerateSelfSignedTlsPayload): Promise<TlsMutationResponse> {
    return requestJson<TlsMutationResponse>('/api/security/tls/self-signed', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  disableTls(): Promise<TlsMutationResponse> {
    return requestJson<TlsMutationResponse>('/api/security/tls', {
      method: 'DELETE',
    });
  },

  async downloadTlsCertificateBlob(): Promise<Blob> {
    const response = await fetch('/api/security/tls/certificate.crt', {
      headers: buildAuthHeaders(),
    });
    if (response.status === 401) {
      memoryAccessToken = null;
      unauthorizedHandler?.();
    }
    if (!response.ok) {
      const errData = (await response.json().catch(() => ({}))) as { error?: string };
      throw new Error(errData.error ?? `Erro HTTP ${response.status}`);
    }
    return response.blob();
  },

  // -------------------------------------------------------------------------
  // Backup & Restore (Streaming ZIP64, AES-256-GCM, Cloud & 24/7 Scheduler)
  // -------------------------------------------------------------------------

  getBackupOverview(): Promise<BackupOverviewResponse> {
    return requestJson<BackupOverviewResponse>('/api/backup/overview');
  },

  issueBackupDownloadTicket(
    payload: BackupDownloadTicketPayload
  ): Promise<BackupDownloadTicketResponse> {
    return requestJson<BackupDownloadTicketResponse>('/api/backup/download-ticket', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  buildBackupDownloadUrl(ticket: string): string {
    return `/api/backup/download/${encodeURIComponent(ticket)}`;
  },

  createLocalBackup(payload: {
    encryptionMode: BackupEncryptionMode;
    password?: string;
  }): Promise<{ copy: LocalBackupCopy; overview: BackupOverviewResponse }> {
    return requestJson<{ copy: LocalBackupCopy; overview: BackupOverviewResponse }>(
      '/api/backup/local',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    );
  },

  deleteLocalBackup(
    id: string
  ): Promise<{ deleted: boolean; overview: BackupOverviewResponse }> {
    return requestJson<{ deleted: boolean; overview: BackupOverviewResponse }>(
      `/api/backup/local/${encodeURIComponent(id)}`,
      {
        method: 'DELETE',
      }
    );
  },

  initBackupRestoreUpload(
    filename: string,
    totalBytes: number
  ): Promise<BackupRestoreUploadInitResponse> {
    return requestJson<BackupRestoreUploadInitResponse>('/api/backup/restore/init', {
      method: 'POST',
      body: JSON.stringify({ filename, totalBytes }),
    });
  },

  async uploadBackupRestoreChunk(
    uploadId: string,
    offset: number,
    chunk: Blob,
    signal?: AbortSignal
  ): Promise<{ uploadId: string; receivedBytes: number; chunkBytes: number }> {
    const response = await fetch(
      `/api/backup/restore/chunk/${encodeURIComponent(uploadId)}?offset=${encodeURIComponent(String(offset))}`,
      {
        method: 'PUT',
        headers: buildAuthHeaders({
          'Content-Type': 'application/octet-stream',
        }),
        body: chunk,
        signal,
      }
    );
    const data = (await response.json().catch(() => ({}))) as {
      uploadId?: string;
      receivedBytes?: number;
      chunkBytes?: number;
      error?: string;
      code?: SessionTerminationCode;
    };

    if (response.status === 401) {
      memoryAccessToken = null;
      unauthorizedHandler?.({
        code: data.code,
        message: data.error ?? 'Sessão expirada ou não autenticada. Faça login novamente.',
      });
    }

    if (!response.ok) {
      const err = new Error(data.error ?? `Erro HTTP ${response.status}`) as Error & {
        status?: number;
      };
      err.status = response.status;
      throw err;
    }

    return {
      uploadId: data.uploadId ?? uploadId,
      receivedBytes: data.receivedBytes ?? offset + chunk.size,
      chunkBytes: data.chunkBytes ?? chunk.size,
    };
  },

  completeBackupRestoreUpload(uploadId: string): Promise<BackupRestoreUploadCompleteResponse> {
    return requestJson<BackupRestoreUploadCompleteResponse>(
      `/api/backup/restore/complete/${encodeURIComponent(uploadId)}`,
      { method: 'POST' }
    );
  },

  cancelBackupRestoreUpload(uploadId: string): Promise<{ canceled: boolean }> {
    return requestJson<{ canceled: boolean }>(
      `/api/backup/restore/upload/${encodeURIComponent(uploadId)}`,
      { method: 'DELETE' }
    );
  },

  executeBackupRestore(
    payload: BackupRestoreExecutePayload
  ): Promise<{ result: BackupRestoreResult; overview: BackupOverviewResponse }> {
    return requestJson<{ result: BackupRestoreResult; overview: BackupOverviewResponse }>(
      '/api/backup/restore/execute',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    );
  },

  updateBackupRemoteConfig(
    payload: UpdateBackupRemoteConfigPayload
  ): Promise<{ remote: BackupRemoteConfigPublic; overview: BackupOverviewResponse }> {
    return requestJson<{ remote: BackupRemoteConfigPublic; overview: BackupOverviewResponse }>(
      '/api/backup/remote',
      {
        method: 'PUT',
        body: JSON.stringify(payload),
      }
    );
  },

  testBackupRemoteConfig(
    payload?: UpdateBackupRemoteConfigPayload
  ): Promise<{ ok: boolean; message: string; overview: BackupOverviewResponse }> {
    return requestJson<{ ok: boolean; message: string; overview: BackupOverviewResponse }>(
      '/api/backup/remote/test',
      {
        method: 'POST',
        body: JSON.stringify(payload ?? {}),
      }
    );
  },

  uploadBackupToRemoteNow(): Promise<{
    upload: {
      filename: string;
      sizeBytes: number;
      destination: string;
      encrypted: boolean;
      prunedCount: number;
      durationMs: number;
    };
    overview: BackupOverviewResponse;
  }> {
    return requestJson('/api/backup/remote/upload-now', {
      method: 'POST',
    });
  },

  updateBackupScheduleConfig(
    payload: UpdateBackupSchedulePayload
  ): Promise<{ schedule: BackupScheduleConfigPublic; overview: BackupOverviewResponse }> {
    return requestJson<{ schedule: BackupScheduleConfigPublic; overview: BackupOverviewResponse }>(
      '/api/backup/schedule',
      {
        method: 'PUT',
        body: JSON.stringify(payload),
      }
    );
  },

  runBackupScheduleNow(): Promise<{
    copy: LocalBackupCopy;
    remoteMessage: string | null;
    overview: BackupOverviewResponse;
  }> {
    return requestJson('/api/backup/schedule/run-now', {
      method: 'POST',
    });
  },

  clearBackupHistory(): Promise<{ cleared: boolean; overview: BackupOverviewResponse }> {
    return requestJson('/api/backup/history', {
      method: 'DELETE',
    });
  },

  // Container Backup & Cloning (LXC & Docker)
  getContainerBackupOverview(): Promise<ContainerBackupOverviewResponse> {
    return requestJson<ContainerBackupOverviewResponse>('/api/backup/containers/overview');
  },

  cloneContainer(
    payload: CloneContainerPayload
  ): Promise<{ result: CloneContainerResult; overview: ContainerBackupOverviewResponse }> {
    return requestJson('/api/backup/containers/clone', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  createContainerBackup(
    payload: CreateContainerBackupPayload
  ): Promise<{ backup: ContainerBackupItem; overview: ContainerBackupOverviewResponse }> {
    return requestJson('/api/backup/containers/backup', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  issueContainerBackupDownloadTicket(
    payload: ContainerBackupDownloadTicketPayload
  ): Promise<BackupDownloadTicketResponse> {
    return requestJson<BackupDownloadTicketResponse>('/api/backup/containers/download-ticket', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  buildContainerBackupDownloadUrl(ticket: string): string {
    return `/api/backup/containers/download/${encodeURIComponent(ticket)}`;
  },

  restoreContainerBackup(
    payload: RestoreContainerBackupPayload
  ): Promise<{ result: RestoreContainerBackupResult; overview: ContainerBackupOverviewResponse }> {
    return requestJson('/api/backup/containers/restore', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  uploadContainerBackupToRemote(id: string): Promise<{
    upload: {
      filename: string;
      destination: string;
      prunedCount: number;
      durationMs: number;
    };
    overview: ContainerBackupOverviewResponse;
  }> {
    return requestJson(`/api/backup/containers/${encodeURIComponent(id)}/upload-remote`, {
      method: 'POST',
    });
  },

  deleteContainerBackup(
    id: string
  ): Promise<{ deleted: boolean; overview: ContainerBackupOverviewResponse }> {
    return requestJson(`/api/backup/containers/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },
};


