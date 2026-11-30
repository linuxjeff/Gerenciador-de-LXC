import type {
  AuthSessionResponse,
  AuthStatusResponse,
  ContainersListResponse,
  CreateContainerPayload,
  HostMetricsResponse,
  LxcContainer,
  LxcContainerConfig,
  LxcDistroOption,
  NetworkDefaultsResponse,
  UpdateContainerConfigPayload,
} from '../types/lxc.ts';

let memoryAccessToken: string | null = null;
let unauthorizedHandler: (() => void) | null = null;

export function setAccessToken(token: string | null): void {
  memoryAccessToken = token;
}

export function getAccessToken(): string | null {
  return memoryAccessToken;
}

export function setUnauthorizedHandler(handler: (() => void) | null): void {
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
  skipUnauthorizedRedirect = false
): Promise<T> {
  const response = await fetch(url, {
    ...options,
    headers: buildAuthHeaders({
      'Content-Type': 'application/json',
      ...(options?.headers &&
      !Array.isArray(options.headers) &&
      !(options.headers instanceof Headers)
        ? options.headers
        : {}),
    }),
  });

  if (response.status === 401 && !skipUnauthorizedRedirect) {
    memoryAccessToken = null;
    unauthorizedHandler?.();
  }

  const data = (await response.json()) as T & { error?: string };
  if (!response.ok) {
    throw new Error(data.error ?? `Erro HTTP ${response.status}`);
  }
  return data;
}

export const lxcClient = {
  getAuthStatus(): Promise<AuthStatusResponse> {
    return requestJson<AuthStatusResponse>('/api/auth/status', undefined, true);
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

  login(username: string, password: string): Promise<AuthSessionResponse> {
    return requestJson<AuthSessionResponse>(
      '/api/auth/login',
      {
        method: 'POST',
        body: JSON.stringify({ username, password }),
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

  async getWsTicket(): Promise<string> {
    const data = await requestJson<{ ticket: string }>('/api/auth/ws-ticket', {
      method: 'POST',
    });
    return data.ticket;
  },

  getHostMetrics(): Promise<HostMetricsResponse> {
    return requestJson<HostMetricsResponse>('/api/host/metrics');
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
};
