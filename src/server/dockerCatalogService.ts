import type {
  DockerCatalogCategory,
  DockerCatalogItem,
  DockerCatalogSearchResponse,
  DockerCatalogTagInfo,
  DockerCatalogTagsResponse,
} from '../types/lxc.ts';

// ---------------------------------------------------------------------------
// Curated Docker Hub Catalog (Verified, exact pullable repository names)
// ---------------------------------------------------------------------------

export const CURATED_DOCKER_CATALOG: DockerCatalogItem[] = [
  // Media & Streaming
  {
    repository: 'jellyfin/jellyfin',
    title: 'Jellyfin',
    description: 'Servidor de mídia livre e gratuito para filmes, séries, músicas e TV ao vivo.',
    category: 'media',
    isOfficial: false,
    isVerified: true,
    starCount: 3800,
    pullCount: 500_000_000,
    recommendedTag: 'latest',
    suggestedTags: ['latest', '10.10.7', '10.10', '10.9'],
  },
  {
    repository: 'plexinc/pms-docker',
    title: 'Plex Media Server',
    description: 'Organize e transmita sua biblioteca pessoal de vídeos, músicas e fotos.',
    category: 'media',
    isOfficial: false,
    isVerified: true,
    starCount: 3100,
    pullCount: 500_000_000,
    recommendedTag: 'latest',
    suggestedTags: ['latest', 'public', 'plexpass'],
  },
  {
    repository: 'emby/embyserver',
    title: 'Emby Server',
    description: 'Servidor multimídia pessoal com transcodificação e aplicativos para TV e celular.',
    category: 'media',
    isOfficial: false,
    isVerified: true,
    starCount: 1600,
    pullCount: 100_000_000,
    recommendedTag: 'latest',
    suggestedTags: ['latest', 'beta'],
  },
  {
    repository: 'deluan/navidrome',
    title: 'Navidrome',
    description: 'Servidor moderno de streaming de música compatível com Subsonic e clientes móveis.',
    category: 'media',
    isOfficial: false,
    isVerified: false,
    starCount: 950,
    pullCount: 50_000_000,
    recommendedTag: 'latest',
    suggestedTags: ['latest'],
  },
  {
    repository: 'linuxserver/qbittorrent',
    title: 'qBittorrent (LinuxServer)',
    description: 'Cliente BitTorrent com interface web leve, mantido pela equipe LinuxServer.io.',
    category: 'media',
    isOfficial: false,
    isVerified: true,
    starCount: 1900,
    pullCount: 500_000_000,
    recommendedTag: 'latest',
    suggestedTags: ['latest', 'libtorrentv1'],
  },

  // Web & Reverse Proxy
  {
    repository: 'nginx',
    title: 'Nginx',
    description: 'Servidor web e proxy reverso de alto desempenho (imagem oficial Docker).',
    category: 'web',
    isOfficial: true,
    isVerified: true,
    starCount: 20500,
    pullCount: 1_000_000_000,
    recommendedTag: 'alpine',
    suggestedTags: ['alpine', 'latest', 'stable-alpine', 'stable'],
  },
  {
    repository: 'jc21/nginx-proxy-manager',
    title: 'Nginx Proxy Manager',
    description: 'Gerencie proxies reversos e certificados HTTPS Let’s Encrypt por interface web.',
    category: 'web',
    isOfficial: false,
    isVerified: false,
    starCount: 3900,
    pullCount: 500_000_000,
    recommendedTag: 'latest',
    suggestedTags: ['latest', '2'],
  },
  {
    repository: 'caddy',
    title: 'Caddy',
    description: 'Servidor web moderno com HTTPS automático nativo e configuração simples.',
    category: 'web',
    isOfficial: true,
    isVerified: true,
    starCount: 2400,
    pullCount: 500_000_000,
    recommendedTag: '2-alpine',
    suggestedTags: ['2-alpine', 'latest', 'alpine'],
  },
  {
    repository: 'traefik',
    title: 'Traefik Proxy',
    description: 'Proxy reverso nativo para contêineres com descoberta automática de serviços e TLS.',
    category: 'web',
    isOfficial: true,
    isVerified: true,
    starCount: 5400,
    pullCount: 1_000_000_000,
    recommendedTag: 'v3.2',
    suggestedTags: ['v3.2', 'v3.1', 'latest', 'v2.11'],
  },
  {
    repository: 'wordpress',
    title: 'WordPress',
    description: 'CMS completo para criação de sites e blogs (imagem oficial Docker).',
    category: 'web',
    isOfficial: true,
    isVerified: true,
    starCount: 5600,
    pullCount: 1_000_000_000,
    recommendedTag: 'latest',
    suggestedTags: ['latest', 'php8.3-apache', 'fpm-alpine'],
  },

  // Databases
  {
    repository: 'postgres',
    title: 'PostgreSQL',
    description: 'Banco de dados relacional open-source robusto e avançado (imagem oficial).',
    category: 'database',
    isOfficial: true,
    isVerified: true,
    starCount: 13600,
    pullCount: 1_000_000_000,
    recommendedTag: '16-alpine',
    suggestedTags: ['16-alpine', '17-alpine', '16', '17', 'latest'],
  },
  {
    repository: 'mariadb',
    title: 'MariaDB',
    description: 'Banco relacional compatível com MySQL, rápido e mantido pela comunidade.',
    category: 'database',
    isOfficial: true,
    isVerified: true,
    starCount: 6000,
    pullCount: 1_000_000_000,
    recommendedTag: '11',
    suggestedTags: ['11', '11.4', 'lts', 'latest'],
  },
  {
    repository: 'mysql',
    title: 'MySQL',
    description: 'Servidor de banco de dados relacional MySQL oficial.',
    category: 'database',
    isOfficial: true,
    isVerified: true,
    starCount: 15400,
    pullCount: 1_000_000_000,
    recommendedTag: '8.4',
    suggestedTags: ['8.4', '8.0', 'lts', 'latest'],
  },
  {
    repository: 'redis',
    title: 'Redis',
    description: 'Armazenamento em memória de alta velocidade para cache, filas e sessões.',
    category: 'database',
    isOfficial: true,
    isVerified: true,
    starCount: 13200,
    pullCount: 1_000_000_000,
    recommendedTag: '7-alpine',
    suggestedTags: ['7-alpine', 'alpine', 'latest'],
  },
  {
    repository: 'mongo',
    title: 'MongoDB',
    description: 'Banco de dados NoSQL orientado a documentos JSON (imagem oficial).',
    category: 'database',
    isOfficial: true,
    isVerified: true,
    starCount: 10800,
    pullCount: 1_000_000_000,
    recommendedTag: '7',
    suggestedTags: ['7', '8', 'latest'],
  },
  {
    repository: 'adminer',
    title: 'Adminer',
    description: 'Interface web leve para administrar PostgreSQL, MySQL, MariaDB e SQLite.',
    category: 'database',
    isOfficial: true,
    isVerified: true,
    starCount: 1900,
    pullCount: 500_000_000,
    recommendedTag: 'latest',
    suggestedTags: ['latest', 'standalone'],
  },

  // Automation & Smart Home
  {
    repository: 'homeassistant/home-assistant',
    title: 'Home Assistant',
    description: 'Plataforma completa de automação residencial local com suporte a milhares de dispositivos.',
    category: 'automation',
    isOfficial: false,
    isVerified: true,
    starCount: 4400,
    pullCount: 500_000_000,
    recommendedTag: 'stable',
    suggestedTags: ['stable', 'latest', 'beta'],
  },
  {
    repository: 'n8nio/n8n',
    title: 'n8n',
    description: 'Automação visual de fluxos de trabalho e integração entre APIs e serviços.',
    category: 'automation',
    isOfficial: false,
    isVerified: true,
    starCount: 2300,
    pullCount: 100_000_000,
    recommendedTag: 'latest',
    suggestedTags: ['latest', 'next'],
  },
  {
    repository: 'eclipse-mosquitto',
    title: 'Eclipse Mosquitto (MQTT)',
    description: 'Broker MQTT leve para sensores IoT, Home Assistant e telemetria local.',
    category: 'automation',
    isOfficial: true,
    isVerified: true,
    starCount: 2500,
    pullCount: 1_000_000_000,
    recommendedTag: '2',
    suggestedTags: ['2', 'latest', '2-openssl'],
  },
  {
    repository: 'nodered/node-red',
    title: 'Node-RED',
    description: 'Editor visual baseado em fluxos para conectar dispositivos IoT, APIs e serviços.',
    category: 'automation',
    isOfficial: false,
    isVerified: true,
    starCount: 2400,
    pullCount: 500_000_000,
    recommendedTag: 'latest',
    suggestedTags: ['latest', 'latest-minimal'],
  },

  // Infrastructure & Network
  {
    repository: 'adguard/adguardhome',
    title: 'AdGuard Home',
    description: 'Servidor DNS local com bloqueio de anúncios, rastreadores e controle parental.',
    category: 'network',
    isOfficial: false,
    isVerified: true,
    starCount: 2300,
    pullCount: 500_000_000,
    recommendedTag: 'latest',
    suggestedTags: ['latest', 'beta'],
  },
  {
    repository: 'pihole/pihole',
    title: 'Pi-hole',
    description: 'Bloqueador de anúncios e servidor DNS/DHCP em nível de rede para toda a LAN.',
    category: 'network',
    isOfficial: false,
    isVerified: true,
    starCount: 4100,
    pullCount: 500_000_000,
    recommendedTag: 'latest',
    suggestedTags: ['latest'],
  },
  {
    repository: 'louislam/uptime-kuma',
    title: 'Uptime Kuma',
    description: 'Monitoramento elegante de disponibilidade (HTTP, TCP, Ping, DNS) com alertas.',
    category: 'network',
    isOfficial: false,
    isVerified: false,
    starCount: 2600,
    pullCount: 100_000_000,
    recommendedTag: '1',
    suggestedTags: ['1', 'latest', '1-alpine'],
  },
  {
    repository: 'portainer/portainer-ce',
    title: 'Portainer CE',
    description: 'Interface adicional para inspecionar stacks, volumes e ambientes Docker.',
    category: 'network',
    isOfficial: false,
    isVerified: true,
    starCount: 4200,
    pullCount: 1_000_000_000,
    recommendedTag: 'latest',
    suggestedTags: ['latest', 'lts', 'alpine'],
  },

  // Cloud, Files & Security
  {
    repository: 'nextcloud',
    title: 'Nextcloud',
    description: 'Nuvem privada auto-hospedada para arquivos, fotos, agenda e colaboração.',
    category: 'cloud',
    isOfficial: true,
    isVerified: true,
    starCount: 5300,
    pullCount: 500_000_000,
    recommendedTag: 'stable',
    suggestedTags: ['stable', 'latest', 'fpm-alpine'],
  },
  {
    repository: 'vaultwarden/server',
    title: 'Vaultwarden',
    description: 'Servidor leve de cofre de senhas compatível com os aplicativos oficiais Bitwarden.',
    category: 'cloud',
    isOfficial: false,
    isVerified: false,
    starCount: 2500,
    pullCount: 100_000_000,
    recommendedTag: 'latest',
    suggestedTags: ['latest', 'alpine'],
  },
  {
    repository: 'filebrowser/filebrowser',
    title: 'File Browser',
    description: 'Gerenciador web de arquivos e pastas com compartilhamento por link e contas.',
    category: 'cloud',
    isOfficial: false,
    isVerified: false,
    starCount: 1500,
    pullCount: 100_000_000,
    recommendedTag: 'latest',
    suggestedTags: ['latest', 's6'],
  },
  {
    repository: 'syncthing/syncthing',
    title: 'Syncthing',
    description: 'Sincronização contínua e criptografada de pastas entre servidores e dispositivos.',
    category: 'cloud',
    isOfficial: false,
    isVerified: true,
    starCount: 1300,
    pullCount: 100_000_000,
    recommendedTag: 'latest',
    suggestedTags: ['latest'],
  },

  // Monitoring & DevTools
  {
    repository: 'grafana/grafana',
    title: 'Grafana',
    description: 'Painéis de observabilidade, métricas e alertas conectados a Prometheus e bancos SQL.',
    category: 'devtools',
    isOfficial: false,
    isVerified: true,
    starCount: 4800,
    pullCount: 1_000_000_000,
    recommendedTag: 'latest',
    suggestedTags: ['latest', 'main', 'oss'],
  },
  {
    repository: 'prom/prometheus',
    title: 'Prometheus',
    description: 'Sistema de coleta de métricas em séries temporais e alertas para infraestrutura.',
    category: 'devtools',
    isOfficial: false,
    isVerified: true,
    starCount: 3900,
    pullCount: 1_000_000_000,
    recommendedTag: 'latest',
    suggestedTags: ['latest'],
  },
  {
    repository: 'gitea/gitea',
    title: 'Gitea',
    description: 'Servidor Git leve e rápido auto-hospedado com issues, pull requests e CI/CD.',
    category: 'devtools',
    isOfficial: false,
    isVerified: true,
    starCount: 2200,
    pullCount: 500_000_000,
    recommendedTag: 'latest',
    suggestedTags: ['latest', 'rootless'],
  },
  {
    repository: 'node',
    title: 'Node.js',
    description: 'Runtime JavaScript/TypeScript oficial para aplicações backend e ferramentas.',
    category: 'devtools',
    isOfficial: true,
    isVerified: true,
    starCount: 14100,
    pullCount: 1_000_000_000,
    recommendedTag: '22-alpine',
    suggestedTags: ['22-alpine', '20-alpine', 'lts-alpine', '22'],
  },
  {
    repository: 'python',
    title: 'Python',
    description: 'Interpretador Python oficial para scripts, APIs, automações e ciência de dados.',
    category: 'devtools',
    isOfficial: true,
    isVerified: true,
    starCount: 9900,
    pullCount: 1_000_000_000,
    recommendedTag: '3.12-slim',
    suggestedTags: ['3.12-slim', '3.13-slim', '3.12-alpine', 'latest'],
  },
];

// ---------------------------------------------------------------------------
// Validation & Safe Docker Hub HTTP Proxy Helpers (Fixed Hostname — No SSRF)
// ---------------------------------------------------------------------------

const DOCKER_HUB_ORIGIN = 'https://hub.docker.com';
const REPO_VALIDATION_REGEX = /^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)?$/;
const FETCH_TIMEOUT_MS = 8_000;
const MAX_JSON_BYTES = 1024 * 1024; // 1 MiB ceiling
const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const MAX_CACHE_ENTRIES = 120;

interface CacheEntry<T> {
  expiresAt: number;
  value: T;
}

const searchCache = new Map<string, CacheEntry<DockerCatalogSearchResponse>>();
const tagsCache = new Map<string, CacheEntry<DockerCatalogTagsResponse>>();

function setBoundedCache<T>(map: Map<string, CacheEntry<T>>, key: string, value: T): void {
  if (map.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) map.delete(oldestKey);
  }
  map.set(key, { expiresAt: Date.now() + CACHE_TTL_MS, value });
}

function getBoundedCache<T>(map: Map<string, CacheEntry<T>>, key: string): T | null {
  const entry = map.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    map.delete(key);
    return null;
  }
  return entry.value;
}

async function fetchDockerHubJson(relativePath: string): Promise<unknown> {
  // Always anchor strictly to DOCKER_HUB_ORIGIN so no user input can redirect host/scheme
  const url = new URL(relativePath, DOCKER_HUB_ORIGIN);
  if (url.origin !== DOCKER_HUB_ORIGIN) {
    throw new Error('URL de catálogo inválida.');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url.toString(), {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'User-Agent': 'Gerenciador-LXC/1.3 (DockerHubCatalog)',
      },
      redirect: 'error',
      signal: controller.signal,
    });

    if (!res.ok) {
      throw new Error(`Docker Hub respondeu HTTP ${res.status}`);
    }

    const contentLength = Number(res.headers.get('content-length') || 0);
    if (Number.isFinite(contentLength) && contentLength > MAX_JSON_BYTES) {
      throw new Error('Resposta do Docker Hub excedeu o limite seguro.');
    }

    const text = await res.text();
    if (text.length > MAX_JSON_BYTES) {
      throw new Error('Resposta do Docker Hub excedeu o limite seguro.');
    }

    return JSON.parse(text) as unknown;
  } finally {
    clearTimeout(timer);
  }
}

export function normalizeDockerHubRepo(rawRepo: unknown): string {
  if (typeof rawRepo !== 'string') {
    throw new Error('Informe o nome do repositório Docker.');
  }
  let cleaned = rawRepo.trim().toLowerCase();
  if (!cleaned || cleaned.includes('://') || cleaned.includes('..') || /\s/.test(cleaned)) {
    throw new Error(
      'Nome de repositório Docker Hub inválido. Use o formato "imagem" ou "autor/imagem" (ex.: "jellyfin/jellyfin" ou "nginx").'
    );
  }
  // Strip optional docker.io/ or library/ prefixes
  cleaned = cleaned.replace(/^(?:registry-1\.docker\.io|docker\.io)\//, '');
  if (cleaned.startsWith('library/')) {
    cleaned = cleaned.slice('library/'.length);
  }
  // Strip optional :tag suffix only after the last slash
  const lastSlash = cleaned.lastIndexOf('/');
  const lastColon = cleaned.lastIndexOf(':');
  if (lastColon > lastSlash) {
    cleaned = cleaned.slice(0, lastColon);
  }
  if (!cleaned || cleaned.length > 128 || !REPO_VALIDATION_REGEX.test(cleaned)) {
    throw new Error(
      'Nome de repositório Docker Hub inválido. Use o formato "imagem" ou "autor/imagem" (ex.: "jellyfin/jellyfin" ou "nginx").'
    );
  }
  return cleaned;
}

function toFriendlyTitle(repoName: string): string {
  const short = repoName.includes('/') ? repoName.split('/')[1] : repoName;
  return short
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function filterCuratedByQuery(query: string, category?: DockerCatalogCategory): DockerCatalogItem[] {
  const q = query.trim().toLowerCase();
  return CURATED_DOCKER_CATALOG.filter((item) => {
    if (category && category !== 'all' && item.category !== category) return false;
    if (!q) return true;
    return (
      item.repository.toLowerCase().includes(q) ||
      item.title.toLowerCase().includes(q) ||
      item.description.toLowerCase().includes(q) ||
      item.category.toLowerCase().includes(q)
    );
  });
}

function isNoisyArtifactTag(tagName: string): boolean {
  return (
    tagName.endsWith('.sig') ||
    tagName.endsWith('.att') ||
    tagName.endsWith('.sbom') ||
    tagName.startsWith('sha256-')
  );
}

// ---------------------------------------------------------------------------
// Helpful Suggestion Lookup for Failed `docker pull`
// ---------------------------------------------------------------------------

export function suggestCuratedRepositoriesForMissing(rawRepoName: string): string[] {
  const needle = rawRepoName.trim().toLowerCase().replace(/^library\//, '');
  if (!needle) return [];

  const exactLeafMatches: string[] = [];
  const partialMatches: string[] = [];

  for (const item of CURATED_DOCKER_CATALOG) {
    const repoLower = item.repository.toLowerCase();
    const leaf = repoLower.includes('/') ? repoLower.split('/')[1] : repoLower;
    if (leaf === needle || repoLower === `${needle}/${needle}`) {
      exactLeafMatches.push(`${item.repository}:${item.recommendedTag}`);
    } else if (
      repoLower.includes(needle) ||
      item.title.toLowerCase().includes(needle)
    ) {
      partialMatches.push(`${item.repository}:${item.recommendedTag}`);
    }
  }

  return [...exactLeafMatches, ...partialMatches].slice(0, 3);
}

// ---------------------------------------------------------------------------
// Public Service API
// ---------------------------------------------------------------------------

export const dockerCatalogService = {
  getFeatured(category?: DockerCatalogCategory): DockerCatalogSearchResponse {
    return {
      query: '',
      source: 'curated-fallback',
      items: filterCuratedByQuery('', category),
      notice: null,
    };
  },

  async searchRepositories(rawQuery: unknown): Promise<DockerCatalogSearchResponse> {
    const query = typeof rawQuery === 'string' ? rawQuery.trim().slice(0, 80) : '';
    if (!query) {
      return this.getFeatured('all');
    }

    const cacheKey = query.toLowerCase();
    const cached = getBoundedCache(searchCache, cacheKey);
    if (cached) return cached;

    const curatedMatches = filterCuratedByQuery(query);
    const curatedByRepo = new Map<string, DockerCatalogItem>();
    for (const item of CURATED_DOCKER_CATALOG) {
      curatedByRepo.set(item.repository.toLowerCase(), item);
    }

    try {
      const apiPath = `/v2/search/repositories/?query=${encodeURIComponent(query)}&page_size=24`;
      const payload = (await fetchDockerHubJson(apiPath)) as {
        results?: Array<{
          repo_name?: string;
          short_description?: string;
          star_count?: number;
          pull_count?: number;
          is_official?: boolean;
          is_automated?: boolean;
        }>;
      };

      const hubResults = Array.isArray(payload?.results) ? payload.results : [];
      const merged: DockerCatalogItem[] = [];
      const seen = new Set<string>();

      // Put strong curated matches first (exact title or repository match)
      const qLower = query.toLowerCase();
      for (const cur of curatedMatches) {
        const repoLower = cur.repository.toLowerCase();
        const leaf = repoLower.includes('/') ? repoLower.split('/')[1] : repoLower;
        if (leaf === qLower || cur.title.toLowerCase() === qLower || repoLower === qLower) {
          merged.push(cur);
          seen.add(repoLower);
        }
      }

      for (const entry of hubResults) {
        const rawName = typeof entry.repo_name === 'string' ? entry.repo_name.trim() : '';
        if (!rawName) continue;
        let normalized: string;
        try {
          normalized = normalizeDockerHubRepo(rawName);
        } catch {
          continue;
        }
        if (seen.has(normalized)) continue;
        seen.add(normalized);

        const curated = curatedByRepo.get(normalized);
        if (curated) {
          merged.push({
            ...curated,
            starCount:
              typeof entry.star_count === 'number' && entry.star_count > 0
                ? entry.star_count
                : curated.starCount,
            pullCount:
              typeof entry.pull_count === 'number' && entry.pull_count > 0
                ? entry.pull_count
                : curated.pullCount,
          });
        } else {
          const isOfficial = Boolean(entry.is_official) || !normalized.includes('/');
          merged.push({
            repository: normalized,
            title: toFriendlyTitle(normalized),
            description:
              typeof entry.short_description === 'string' && entry.short_description.trim()
                ? entry.short_description.trim()
                : isOfficial
                  ? 'Imagem oficial do Docker Hub.'
                  : 'Repositório da comunidade no Docker Hub.',
            category: 'community',
            isOfficial,
            isVerified: isOfficial,
            starCount: typeof entry.star_count === 'number' ? entry.star_count : 0,
            pullCount: typeof entry.pull_count === 'number' ? entry.pull_count : null,
            recommendedTag: 'latest',
            suggestedTags: ['latest'],
          });
        }
      }

      // Append any remaining curated matches that Docker Hub search didn't include
      for (const cur of curatedMatches) {
        const repoLower = cur.repository.toLowerCase();
        if (!seen.has(repoLower)) {
          seen.add(repoLower);
          merged.push(cur);
        }
      }

      const response: DockerCatalogSearchResponse = {
        query,
        source: 'docker-hub',
        items: merged,
        notice: null,
      };
      setBoundedCache(searchCache, cacheKey, response);
      return response;
    } catch {
      return {
        query,
        source: 'curated-fallback',
        items: curatedMatches,
        notice:
          'Não foi possível consultar a busca online do Docker Hub agora. Exibindo sugestões do catálogo interno.',
      };
    }
  },

  async listRepositoryTags(
    rawRepo: unknown,
    rawFilter?: unknown
  ): Promise<DockerCatalogTagsResponse> {
    const repository = normalizeDockerHubRepo(rawRepo);
    const filter = typeof rawFilter === 'string' ? rawFilter.trim().slice(0, 48) : '';
    const cacheKey = `${repository}::${filter.toLowerCase()}`;
    const cached = getBoundedCache(tagsCache, cacheKey);
    if (cached) return cached;

    const [namespace, name] = repository.includes('/')
      ? repository.split('/', 2)
      : ['library', repository];

    const curated = CURATED_DOCKER_CATALOG.find(
      (item) => item.repository.toLowerCase() === repository
    );

    try {
      const filterParam = filter ? `&name=${encodeURIComponent(filter)}` : '';
      const apiPath = `/v2/namespaces/${encodeURIComponent(namespace)}/repositories/${encodeURIComponent(name)}/tags?page_size=40&ordering=last_updated${filterParam}`;
      const payload = (await fetchDockerHubJson(apiPath)) as {
        results?: Array<{
          name?: string;
          full_size?: number;
          last_updated?: string;
          images?: Array<{
            architecture?: string;
            os?: string;
            size?: number;
          }>;
        }>;
      };

      const rawResults = Array.isArray(payload?.results) ? payload.results : [];
      const tags: DockerCatalogTagInfo[] = [];
      const seen = new Set<string>();

      for (const item of rawResults) {
        const tagName = typeof item.name === 'string' ? item.name.trim() : '';
        if (!tagName || isNoisyArtifactTag(tagName) || seen.has(tagName)) continue;
        seen.add(tagName);

        const archSet = new Set<string>();
        let amd64Size: number | null = null;
        if (Array.isArray(item.images)) {
          for (const img of item.images) {
            if (img.architecture && img.architecture !== 'unknown') {
              archSet.add(img.architecture);
              if (img.architecture === 'amd64' && typeof img.size === 'number' && img.size > 0) {
                amd64Size = img.size;
              }
            }
          }
        }

        const sizeBytes =
          amd64Size ??
          (typeof item.full_size === 'number' && item.full_size > 0 ? item.full_size : null);

        tags.push({
          name: tagName,
          sizeBytes,
          lastUpdated: typeof item.last_updated === 'string' ? item.last_updated : null,
          architectures: Array.from(archSet).slice(0, 6),
        });
      }

      // Pin "latest" and recommended tag to the top when not filtering
      if (!filter && tags.length > 0) {
        const preferredOrder = [curated?.recommendedTag, 'latest', 'stable', 'alpine'].filter(
          (v): v is string => Boolean(v)
        );
        tags.sort((a, b) => {
          const idxA = preferredOrder.indexOf(a.name);
          const idxB = preferredOrder.indexOf(b.name);
          if (idxA !== -1 && idxB !== -1) return idxA - idxB;
          if (idxA !== -1) return -1;
          if (idxB !== -1) return 1;
          return 0;
        });
      }

      // If filter was empty and Docker Hub returned no "latest" in top 40 (rare), keep curated suggestions available
      if (tags.length === 0 && !filter) {
        const fallbackNames = curated?.suggestedTags ?? ['latest'];
        for (const t of fallbackNames) {
          tags.push({ name: t, sizeBytes: null, lastUpdated: null, architectures: [] });
        }
      }

      const response: DockerCatalogTagsResponse = {
        repository,
        source: 'docker-hub',
        tags,
        notice: null,
      };
      setBoundedCache(tagsCache, cacheKey, response);
      return response;
    } catch {
      const fallbackNames = (curated?.suggestedTags ?? ['latest']).filter(
        (t) => !filter || t.toLowerCase().includes(filter.toLowerCase())
      );
      return {
        repository,
        source: 'curated-fallback',
        tags: (fallbackNames.length > 0 ? fallbackNames : ['latest']).map((t) => ({
          name: t,
          sizeBytes: null,
          lastUpdated: null,
          architectures: [],
        })),
        notice:
          'Não foi possível carregar as tags online do Docker Hub. Exibindo tags recomendadas.',
      };
    }
  },
};
