export type ContainerState = 'RUNNING' | 'STOPPED' | 'FROZEN';

export type LxcDriverMode = 'incus-lxd-cli' | 'lxc-legacy-cli' | 'sandbox-store';

export type ContainerFilesystem = 'ext4' | 'xfs' | 'btrfs' | 'dir';

export type BackingStoreType = 'loop' | 'lvm' | 'dir' | 'btrfs' | 'zfs';

export interface LxcResourceUsage {
  cpuPercent: number;
  memoryUsedBytes: number;
  memoryLimitBytes: number | null;
  memoryPercent: number | null;
  diskUsedBytes: number;
  diskQuotaBytes: number | null;
}

export interface LxcContainer {
  name: string;
  state: ContainerState;
  image: string;
  ipv4: string | null;
  bridge: string;
  gateway: string | null;
  dns: string | null;
  architecture: string;
  cpuLimit: string;
  memoryLimit: string;
  swapLimit: string;
  diskQuota: string;
  filesystem: ContainerFilesystem;
  backingStore: BackingStoreType;
  autostart: boolean;
  dataPath?: string;
  usage?: LxcResourceUsage;
  createdAt: string;
  lastActionAt: string;
}

export interface CreateContainerPayload {
  name: string;
  image: string;
  cpuLimit?: string;
  memoryLimit?: string;
  swapLimit?: string;
  diskQuota?: string;
  filesystem?: ContainerFilesystem;
  backingStore?: BackingStoreType;
  bridge?: string;
  netType?: 'veth' | 'macvlan';
  macvlanMode?: 'bridge' | 'vepa' | 'private' | 'passthru';
  ipv4Cidr?: string;
  gateway?: string;
  dns?: string;
  autostart?: boolean;
  startAfterCreate?: boolean;
}

export interface ExpandDiskPayload {
  newSizeGb: number;
}

export interface LxcDistroOption {
  id: string;
  distro: string;
  release: string;
  arch: string;
  variant: string;
  label: string;
}

export interface NetworkDefaultsResponse {
  bridge: string;
  suggestedIpCidr: string;
  gateway: string;
  dns: string;
}

export interface ContainersListResponse {
  driver: LxcDriverMode;
  driverLabel: string;
  containers: LxcContainer[];
}

export interface LxcCachedImage {
  id: string;
  distro: string;
  release: string;
  arch: string;
  variant: string;
  sizeBytes: number;
  cachePath: string;
  cachedAt: string;
  inUseCount: number;
}

export interface LxcDaemonConfig {
  lxcPath: string;
  defaultBridge: string;
  defaultNetType: LxcNetType;
  defaultBackingStore: BackingStoreType;
  defaultFilesystem: ContainerFilesystem;
  defaultDiskQuota: string;
  defaultMemoryLimit: string;
  defaultCpuLimit: string;
  defaultAutostart: boolean;
  apparmorProfile: string;
  logLevel: LxcLogLevel;
  lxcConfPath: string;
  defaultConfPath: string;
  lxcInstalled: boolean;
  lxcVersion: string | null;
  lxcPathTotalBytes: number | null;
  lxcPathUsedBytes: number | null;
  lxcPathFreeBytes: number | null;
}

export interface LxcOverviewResponse {
  driver: LxcDriverMode;
  driverLabel: string;
  daemonConfig: LxcDaemonConfig;
  containers: LxcContainer[];
  images: LxcCachedImage[];
}

export interface PullLxcImagePayload {
  distro: string;
  release: string;
  arch?: string;
  variant?: string;
}

export interface UpdateLxcDaemonConfigPayload {
  lxcPath: string;
  defaultBridge: string;
  defaultNetType: LxcNetType;
  defaultBackingStore: BackingStoreType;
  defaultFilesystem: ContainerFilesystem;
  defaultDiskQuota: string;
  defaultMemoryLimit: string;
  defaultCpuLimit: string;
  defaultAutostart: boolean;
  apparmorProfile: string;
  logLevel: LxcLogLevel;
}

export type LogStreamChannel = 'stdout' | 'stderr' | 'system';

export type LogSourceType = 'console' | 'journal' | 'lifecycle';

export interface ContainerLogEntry {
  id: string;
  containerName: string;
  timestamp: string;
  stream: LogStreamChannel;
  source: LogSourceType;
  message: string;
}

export type LxcLogLevel = 'ERROR' | 'WARN' | 'INFO' | 'NOTICE' | 'DEBUG' | 'TRACE';

export type LxcNetType = 'veth' | 'phys' | 'macvlan' | 'empty' | 'none';

export interface LxcMountEntry {
  id: string;
  source: string;
  target: string;
  fstype: string;
  options: string;
}

export interface LxcEnvVar {
  id: string;
  key: string;
  value: string;
}

export interface LxcCustomParam {
  id: string;
  key: string;
  value: string;
}

export interface LxcContainerConfig {
  name: string;
  hostname: string;
  image: string;
  architecture: string;
  state: ContainerState;
  driver: LxcDriverMode;
  configFilePath: string;

  // Boot & Console
  autostart: boolean;
  startOrder: number;
  startDelay: number;
  startGroup: string;
  ttyMax: number;
  ptyMax: number;
  logLevel: LxcLogLevel;
  consoleLogfile: string;

  // Hardware & Cgroups v2
  cpuLimit: string;
  cpuWeight: number;
  cpusetCpus: string;
  memoryLimit: string;
  swapLimit: string;
  ioWeight: number;
  pidsMax: string;

  // Storage & RootFS
  diskQuota: string;
  filesystem: ContainerFilesystem;
  backingStore: BackingStoreType;
  rootfsOptions: string;

  // Network (lxc.net.0)
  netType: LxcNetType;
  bridge: string;
  netName: string;
  netFlags: 'up' | 'down';
  hwaddr: string;
  mtu: string;
  useStaticIp: boolean;
  ipv4Cidr: string;
  gateway: string;
  dns: string;

  // Security & Mounts
  apparmorProfile: string;
  allowNesting: boolean;
  mountAuto: string;
  capDrop: string;
  mountEntries: LxcMountEntry[];
  environmentVars: LxcEnvVar[];

  // Arbitrary lxc.* parameters & generated preview
  customParams: LxcCustomParam[];
  rawPreview: string;
}

export interface UpdateContainerConfigPayload {
  name: string;
  hostname: string;
  image: string;
  architecture: string;

  autostart: boolean;
  startOrder: number;
  startDelay: number;
  startGroup: string;
  ttyMax: number;
  ptyMax: number;
  logLevel: LxcLogLevel;
  consoleLogfile: string;

  cpuLimit: string;
  cpuWeight: number;
  cpusetCpus: string;
  memoryLimit: string;
  swapLimit: string;
  ioWeight: number;
  pidsMax: string;

  rootfsOptions: string;
  expandDiskGb?: number;

  netType: LxcNetType;
  bridge: string;
  netName: string;
  netFlags: 'up' | 'down';
  hwaddr: string;
  mtu: string;
  useStaticIp: boolean;
  ipv4Cidr: string;
  gateway: string;
  dns: string;
  applyGuestNetwork?: boolean;

  apparmorProfile: string;
  allowNesting: boolean;
  mountAuto: string;
  capDrop: string;
  mountEntries: LxcMountEntry[];
  environmentVars: LxcEnvVar[];
  customParams: LxcCustomParam[];

  restartIfRunning?: boolean;
}

export interface UserPermissions {
  containersView: boolean;
  containersCreate: boolean;
  containersPower: boolean;
  containersConfig: boolean;
  containersDelete: boolean;
  containersLogs: boolean;
  containersTerminal: boolean;
  dockerView: boolean;
  dockerManage: boolean;
  dockerTerminal: boolean;
  dockerConfig: boolean;
  firewallView: boolean;
  firewallManage: boolean;
  hostView: boolean;
  hostTerminal: boolean;
  filesRead: boolean;
  filesWrite: boolean;
  usersManage: boolean;
}

export type PermissionKey = keyof UserPermissions;

export type PasswordChangeReason = 'first-login' | 'expired' | null;

export type SessionTerminationCode =
  | 'SESSION_IDLE_EXPIRED'
  | 'SESSION_CONCURRENT_LIMIT'
  | 'SESSION_EXPIRED'
  | 'SESSION_REVOKED';

export interface GlobalSessionPolicy {
  sessionIdleTimeoutMinutes: number;
  maxConcurrentSessions: number;
  updatedAt: string;
  updatedBy: string | null;
}

export interface EffectiveSessionPolicy {
  sessionIdleTimeoutMinutes: number;
  maxConcurrentSessions: number;
  idleTimeoutIsCustom: boolean;
  maxConcurrentIsCustom: boolean;
}

export interface SessionPolicyOverviewResponse {
  globalPolicy: GlobalSessionPolicy;
  customOverridesCount: number;
}

export interface UpdateGlobalSessionPolicyPayload {
  sessionIdleTimeoutMinutes: number;
  maxConcurrentSessions: number;
}

export interface UpdateUserSessionPolicyPayload {
  sessionIdleTimeoutMinutes: number | null;
  maxConcurrentSessions: number | null;
}

export interface AuthUser {
  id: string;
  username: string;
  displayName: string;
  isPrimaryAdmin: boolean;
  envManaged: boolean;
  allowedContainers: string[] | null;
  mustChangePassword: boolean;
  passwordMaxAgeDays: number;
  passwordChangedAt: string;
  passwordExpiresAt: string | null;
  passwordExpired: boolean;
  passwordChangeRequired: boolean;
  passwordChangeReason: PasswordChangeReason;
  twoFactorEnabled: boolean;
  twoFactorEnabledAt: string | null;
  twoFactorBackupCodesRemaining: number;
  twoFactorRemindAfter: string | null;
  sessionIdleTimeoutMinutes: number | null;
  maxConcurrentSessions: number | null;
  effectiveSessionPolicy: EffectiveSessionPolicy;
  activeSessionsCount: number;
  permissions: UserPermissions;
}

export interface ManagedUser {
  id: string;
  username: string;
  displayName: string;
  isPrimaryAdmin: boolean;
  envManaged: boolean;
  enabled: boolean;
  allowedContainers: string[] | null;
  mustChangePassword: boolean;
  passwordMaxAgeDays: number;
  passwordChangedAt: string;
  passwordExpiresAt: string | null;
  passwordExpired: boolean;
  twoFactorEnabled: boolean;
  twoFactorEnabledAt: string | null;
  sessionIdleTimeoutMinutes: number | null;
  maxConcurrentSessions: number | null;
  effectiveSessionPolicy: EffectiveSessionPolicy;
  activeSessionsCount: number;
  permissions: UserPermissions;
  createdAt: string;
  updatedAt: string;
}

export interface CreateUserPayload {
  username: string;
  displayName?: string;
  password: string;
  enabled?: boolean;
  allowedContainers?: string[] | null;
  mustChangePassword?: boolean;
  passwordMaxAgeDays?: number;
  permissions: Partial<UserPermissions>;
}

export interface UpdateUserPayload {
  displayName?: string;
  enabled?: boolean;
  allowedContainers?: string[] | null;
  mustChangePassword?: boolean;
  passwordMaxAgeDays?: number;
  permissions?: Partial<UserPermissions>;
}

export interface AuthStatusResponse {
  authenticated: boolean;
  needsSetup: boolean;
  envManaged: boolean;
  user: AuthUser | null;
  terminationCode?: SessionTerminationCode;
  terminationReason?: string;
}

export interface AuthSessionResponse {
  token: string;
  user: AuthUser;
  envManaged: boolean;
  expiresAt: string;
}

export interface AuthPingResponse {
  ok: boolean;
  lastActivityAt: string;
  user: AuthUser;
  globalSessionPolicy: GlobalSessionPolicy;
}

export interface TwoFactorChallengeResponse {
  requiresTwoFactor: true;
  challengeToken: string;
  username: string;
  displayName: string;
  expiresAt: string;
}

export type LoginResponse = AuthSessionResponse | TwoFactorChallengeResponse;

export interface TwoFactorSetupInitResponse {
  secret: string;
  formattedSecret: string;
  otpAuthUri: string;
  issuer: string;
  accountName: string;
  expiresAt: string;
}

export interface TwoFactorBackupCodesResponse {
  user: AuthUser;
  backupCodes: string[];
}

export type FirewallDirection = 'IN' | 'OUT' | 'FORWARD';
export type FirewallProtocol = 'tcp' | 'udp' | 'icmp' | 'all';
export type FirewallAction = 'ACCEPT' | 'DROP' | 'REJECT';
export type FirewallDefaultPolicy = 'ACCEPT' | 'DROP';

export interface FirewallRule {
  id: string;
  containerName: string;
  direction: FirewallDirection;
  action: FirewallAction;
  protocol: FirewallProtocol;
  port: string;
  hostPort: string;
  remoteCidr: string;
  comment: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ContainerFirewallPolicy {
  containerName: string;
  inboundPolicy: FirewallDefaultPolicy;
  outboundPolicy: FirewallDefaultPolicy;
  updatedAt: string;
}

export interface FirewallStateResponse {
  driver: LxcDriverMode;
  iptablesAvailable: boolean;
  appliedToKernel: boolean;
  lastSyncAt: string | null;
  lastSyncError: string | null;
  policies: ContainerFirewallPolicy[];
  rules: FirewallRule[];
  iptablesPreview: string[];
}

export interface CreateFirewallRulePayload {
  containerName: string;
  direction: FirewallDirection;
  action: FirewallAction;
  protocol: FirewallProtocol;
  port?: string;
  hostPort?: string;
  remoteCidr?: string;
  comment?: string;
  enabled?: boolean;
}

export interface UpdateFirewallRulePayload {
  direction?: FirewallDirection;
  action?: FirewallAction;
  protocol?: FirewallProtocol;
  port?: string;
  hostPort?: string;
  remoteCidr?: string;
  comment?: string;
  enabled?: boolean;
}

export type FirewallEffectiveStatus =
  | 'enforced'
  | 'partial'
  | 'inactive'
  | 'stopped'
  | 'sandbox';

export interface FirewallContainerDiagnostic {
  containerName: string;
  state: string;
  ipv4: string | null;
  pid: number | null;
  netType: string;
  bridge: string | null;
  vethInterface: string | null;
  inboundPolicy: FirewallDefaultPolicy;
  outboundPolicy: FirewallDefaultPolicy;
  activeRulesCount: number;
  hostFilterActive: boolean;
  hostBlockedPackets: number;
  hostBlockedBytes: number;
  netnsIpv4Active: boolean;
  netnsIpv6Active: boolean;
  netnsBlockedPackets: number;
  netnsBlockedBytes: number;
  totalBlockedPackets: number;
  effectiveStatus: FirewallEffectiveStatus;
  warnings: string[];
}

export interface FirewallDiagnosticsResponse {
  driver: LxcDriverMode;
  iptablesAvailable: boolean;
  ip6tablesAvailable: boolean;
  nsenterAvailable: boolean;
  brNetfilterLoaded: boolean;
  bridgeNfCallIptables: boolean;
  bridgeNfCallIp6tables: boolean;
  ipForwardEnabled: boolean;
  hostForwardChainAtTop: boolean;
  hostInputChainHooked: boolean;
  hostOutputChainHooked: boolean;
  lastSyncAt: string | null;
  lastSyncError: string | null;
  containers: FirewallContainerDiagnostic[];
}

export interface FirewallProbePayload {
  containerName: string;
  protocol: 'tcp' | 'udp';
  port: number;
}

export type FirewallProbeVerdict =
  | 'blocked'
  | 'allowed'
  | 'closed_not_blocked'
  | 'unreachable'
  | 'sandbox';

export interface FirewallProbeResult {
  containerName: string;
  targetIp: string | null;
  protocol: 'tcp' | 'udp';
  port: number;
  verdict: FirewallProbeVerdict;
  blockedPacketsDelta: number;
  hostBlockedDelta: number;
  netnsBlockedDelta: number;
  durationMs: number;
  summary: string;
  detail: string;
}

export type UfwAction = 'allow' | 'deny' | 'reject' | 'limit';
export type UfwDirection = 'in' | 'out' | 'route';
export type UfwProtocol = 'any' | 'tcp' | 'udp';
export type UfwDefaultPolicy = 'allow' | 'deny' | 'reject';
export type UfwLoggingLevel = 'off' | 'low' | 'medium' | 'high' | 'full';

export interface UfwRule {
  number: number;
  to: string;
  action: UfwAction;
  direction: UfwDirection;
  from: string;
  port: string;
  protocol: UfwProtocol;
  interfaceIn: string;
  interfaceOut: string;
  comment: string;
  v6: boolean;
  rawLine: string;
  deleteSpec: string[];
}

export interface UfwDefaults {
  incoming: UfwDefaultPolicy;
  outgoing: UfwDefaultPolicy;
  routed: UfwDefaultPolicy;
}

export interface UfwStatusResponse {
  installed: boolean;
  available: boolean;
  sandboxMode: boolean;
  active: boolean;
  logging: UfwLoggingLevel;
  defaults: UfwDefaults;
  rules: UfwRule[];
  rawStatus: string;
  panelPorts: {
    httpPort: number;
    httpsPort: number;
    httpsEnabled: boolean;
  };
  lastError: string | null;
}

export interface CreateUfwRulePayload {
  action: UfwAction;
  direction: UfwDirection;
  protocol: UfwProtocol;
  port?: string;
  from?: string;
  to?: string;
  interfaceName?: string;
  comment?: string;
}

export interface ToggleUfwPayload {
  enabled: boolean;
  ensurePanelAccess?: boolean;
  ensureSsh?: boolean;
  ensureLxcForwarding?: boolean;
}

export interface ApplyUfwPresetPayload {
  preset: 'ssh' | 'ssh-limit' | 'panel-web' | 'dns-mdns';
}

export interface HostDiskInfo {
  filesystem: string;
  mountPoint: string;
  totalBytes: number;
  usedBytes: number;
  availableBytes: number;
  usedPercent: number;
}

export interface HostNetworkInterface {
  name: string;
  ipv4: string | null;
  mac: string | null;
  isBridge: boolean;
  isUp: boolean;
  rxBytes: number;
  txBytes: number;
  rxBytesPerSec: number;
  txBytesPerSec: number;
}

export interface HostServiceStatus {
  name: string;
  description: string;
  status: 'active' | 'inactive' | 'failed' | 'not-systemd';
}

export interface HostMdnsStatus {
  hostname: string;
  url: string;
  ip: string | null;
  mode: 'avahi' | 'native-mdns' | 'standby';
  active: boolean;
  detail: string;
}

export interface HostMdnsCheckItem {
  id: string;
  label: string;
  status: 'ok' | 'warn' | 'error';
  detail: string;
}

export interface HostMdnsDiagnosticsResponse {
  checkedAt: string;
  hostname: string;
  url: string;
  protocol: 'http' | 'https';
  port: number;
  detectedIp: string | null;
  detectedIface: string | null;
  mode: HostMdnsStatus['mode'];
  active: boolean;
  established: boolean;
  avahiPid: number | null;
  lastAvahiOutput: string | null;
  lastAvahiError: string | null;
  avahiDaemonStatus: string;
  resolvedIp: string | null;
  resolveOutput: string | null;
  udp5353Listeners: string[];
  ufwActive: boolean | null;
  ufwAllowsMdns: boolean | null;
  tlsCoversMdns: boolean | null;
  avahiServiceFile: string | null;
  avahiJournalTail: string[];
  checks: HostMdnsCheckItem[];
  summary: string;
  repairActions?: string[];
}

export interface HostMetricsResponse {
  collectedAt: string;
  hostname: string;
  osName: string;
  kernel: string;
  arch: string;
  uptimeSeconds: number;
  primaryIp: string | null;
  panelPort: number;
  driver: LxcDriverMode;
  driverLabel: string;
  mdns: HostMdnsStatus;
  cpu: {
    model: string;
    cores: number;
    usagePercent: number;
    load1m: number;
    load5m: number;
    load15m: number;
  };
  memory: {
    totalBytes: number;
    usedBytes: number;
    availableBytes: number;
    cachedBytes: number;
    usedPercent: number;
  };
  swap: {
    totalBytes: number;
    usedBytes: number;
    freeBytes: number;
    usedPercent: number;
  };
  disks: HostDiskInfo[];
  network: HostNetworkInterface[];
  services: HostServiceStatus[];
}

export type FileTargetKind = 'host' | 'container';

export interface FileEntry {
  name: string;
  path: string;
  type: 'file' | 'directory' | 'symlink' | 'other';
  sizeBytes: number;
  modifiedAt: string;
  permissions: string;
}

export interface FileListResponse {
  target: FileTargetKind;
  containerName: string | null;
  currentPath: string;
  driver: LxcDriverMode;
  maxUploadBytes: number;
  entries: FileEntry[];
}

export interface FileUploadResult {
  uploaded: boolean;
  target: FileTargetKind;
  containerName: string | null;
  path: string;
  filename: string;
  sizeBytes: number;
}

export type DockerDriverMode = 'docker-cli' | 'docker-unavailable' | 'sandbox-store';

export type DockerContainerState = 'RUNNING' | 'STOPPED' | 'PAUSED' | 'RESTARTING';

export type DockerRestartPolicy = 'no' | 'always' | 'unless-stopped' | 'on-failure';

export type DockerDiskQuotaMode = 'none' | 'loop-volume' | 'storage-opt';

export interface DockerPortMapping {
  id: string;
  hostIp?: string;
  hostPort: number;
  containerPort: number;
  protocol: 'tcp' | 'udp';
}

export interface DockerMountMapping {
  id: string;
  source: string;
  target: string;
  readOnly: boolean;
}

export interface DockerEnvVar {
  id: string;
  key: string;
  value: string;
}

export interface DockerResourceUsage {
  cpuPercent: number;
  memoryUsedBytes: number;
  memoryLimitBytes: number | null;
  memoryPercent: number | null;
  diskUsedBytes: number;
  diskQuotaBytes: number | null;
  netRxBytes: number;
  netTxBytes: number;
  pidsCurrent: number;
}

export type DockerLanDriver = 'macvlan' | 'ipvlan';

export interface DockerNetworkInfo {
  id: string;
  name: string;
  driver: string;
  scope: string;
  subnet: string | null;
  gateway: string | null;
  ipRange: string | null;
  parentInterface: string | null;
  parentMasterBridge?: string | null;
  isBuiltin: boolean;
  isLan: boolean;
  supportsStaticIp: boolean;
  containersCount: number;
}

export interface DockerHostInterfaceOption {
  name: string;
  ipv4Cidr: string | null;
  isBridge: boolean;
  isDefaultRoute: boolean;
  isUp: boolean;
  masterBridge?: string | null;
}

export interface DockerLanNetworkSuggestion {
  parentInterface: string;
  hostIp: string;
  subnet: string;
  prefixLength: number;
  gateway: string;
  suggestedNetworkName: string;
  existingLanNetworkName: string | null;
  brokenLanNetworkName?: string | null;
  brokenLanParentInterface?: string | null;
  suggestedContainerIp: string | null;
  availableInterfaces: DockerHostInterfaceOption[];
}

export interface CreateDockerLanNetworkPayload {
  name?: string;
  driver?: DockerLanDriver;
  parentInterface: string;
  subnet: string;
  gateway: string;
  ipRange?: string;
  auxHostIp?: string;
}

export interface DockerContainer {
  id: string;
  name: string;
  image: string;
  state: DockerContainerState;
  statusText: string;
  ipv4: string | null;
  staticIpv4?: string | null;
  network: string;
  restartPolicy: DockerRestartPolicy;
  command: string;
  keepInteractiveTty?: boolean;
  exitCode?: number | null;
  stateError?: string | null;
  oomKilled?: boolean;

  // Configurable resource limits (matching LXC)
  cpuLimit: string;
  cpuWeight: number;
  cpusetCpus: string;
  memoryLimit: string;
  swapLimit: string;
  pidsLimit: string;
  ioWeight: number;

  // Configurable storage & disk quota
  dataPath: string;
  dataMountTarget: string;
  diskQuota: string;
  diskQuotaMode: DockerDiskQuotaMode;
  mounts: DockerMountMapping[];

  // Ports & environment
  ports: DockerPortMapping[];
  environmentVars: DockerEnvVar[];

  // Live resource usage
  usage: DockerResourceUsage;

  createdAt: string;
  lastActionAt: string;
}

export interface DockerImageInfo {
  id: string;
  repository: string;
  tag: string;
  sizeBytes: number;
  createdAt: string;
  inUseCount: number;
}

export type DockerPullJobStatus = 'running' | 'completed' | 'failed' | 'cancelled';

export interface DockerImagePullJob {
  id: string;
  imageRef: string;
  status: DockerPullJobStatus;
  progressPct: number | null;
  layersTotal: number;
  layersDone: number;
  currentStage: string;
  lastLine: string;
  startedAt: string;
  updatedAt: string;
  finishedAt: string | null;
  elapsedMs: number;
  image: DockerImageInfo | null;
  error: string | null;
}

export type DockerCatalogCategory =
  | 'all'
  | 'media'
  | 'web'
  | 'database'
  | 'automation'
  | 'network'
  | 'cloud'
  | 'devtools';

export interface DockerCatalogItem {
  repository: string;
  title: string;
  description: string;
  category: Exclude<DockerCatalogCategory, 'all'> | 'community';
  isOfficial: boolean;
  isVerified: boolean;
  starCount: number;
  pullCount: number | null;
  recommendedTag: string;
  suggestedTags: string[];
}

export interface DockerCatalogSearchResponse {
  query: string;
  source: 'docker-hub' | 'curated-fallback';
  items: DockerCatalogItem[];
  notice: string | null;
}

export interface DockerCatalogTagInfo {
  name: string;
  sizeBytes: number | null;
  lastUpdated: string | null;
  architectures: string[];
}

export interface DockerCatalogTagsResponse {
  repository: string;
  source: 'docker-hub' | 'curated-fallback';
  tags: DockerCatalogTagInfo[];
  notice: string | null;
}

export interface DockerDaemonConfig {
  dataRoot: string;
  defaultDataBaseDir: string;
  storageDriver: string;
  storageDriverActive: string;
  logMaxSize: string;
  logMaxFile: string;
  liveRestore: boolean;
  daemonJsonPath: string;
  dockerInstalled: boolean;
  dockerVersion: string | null;
  pquotaSupported: boolean;
  dataRootTotalBytes: number | null;
  dataRootUsedBytes: number | null;
  dataRootFreeBytes: number | null;
  daemonJsonPreview: string;
}

export interface DockerOverviewResponse {
  driver: DockerDriverMode;
  driverLabel: string;
  daemonRunning: boolean;
  daemonMessage: string | null;
  daemonConfig: DockerDaemonConfig;
  networks: string[];
  networkDetails: DockerNetworkInfo[];
  lanSuggestion: DockerLanNetworkSuggestion | null;
  containers: DockerContainer[];
  images: DockerImageInfo[];
}

export interface CreateDockerContainerPayload {
  name: string;
  image: string;
  restartPolicy?: DockerRestartPolicy;
  command?: string;
  keepInteractiveTty?: boolean;

  cpuLimit?: string;
  cpuWeight?: number;
  cpusetCpus?: string;
  memoryLimit?: string;
  swapLimit?: string;
  pidsLimit?: string;
  ioWeight?: number;

  dataPath?: string;
  dataMountTarget?: string;
  diskQuota?: string;
  diskQuotaMode?: DockerDiskQuotaMode;
  mounts?: DockerMountMapping[];

  network?: string;
  staticIpv4?: string;
  ports?: DockerPortMapping[];
  environmentVars?: DockerEnvVar[];
  startAfterCreate?: boolean;
}

export interface UpdateDockerContainerPayload {
  image?: string;
  restartPolicy?: DockerRestartPolicy;
  command?: string;
  keepInteractiveTty?: boolean;

  cpuLimit?: string;
  cpuWeight?: number;
  cpusetCpus?: string;
  memoryLimit?: string;
  swapLimit?: string;
  pidsLimit?: string;
  ioWeight?: number;

  dataPath?: string;
  dataMountTarget?: string;
  diskQuota?: string;
  diskQuotaMode?: DockerDiskQuotaMode;
  mounts?: DockerMountMapping[];

  network?: string;
  staticIpv4?: string;
  ports?: DockerPortMapping[];
  environmentVars?: DockerEnvVar[];
  recreateIfNeeded?: boolean;
}

export interface UpdateDockerDaemonConfigPayload {
  dataRoot: string;
  defaultDataBaseDir: string;
  storageDriver: string;
  logMaxSize: string;
  logMaxFile: string;
  liveRestore: boolean;
  restartDaemon?: boolean;
}

export interface LxcImageUpdateResult {
  image: LxcCachedImage;
  updated: boolean;
  message: string;
}

export interface DockerImageUpdateResult {
  image: DockerImageInfo;
  updated: boolean;
  message: string;
}

export interface BatchImageUpdateItem {
  id: string;
  label: string;
  engine: 'lxc' | 'docker';
  updated: boolean;
  ok: boolean;
  message: string;
}

export interface BatchImageUpdateResult {
  engine: 'lxc' | 'docker';
  total: number;
  updatedCount: number;
  upToDateCount: number;
  failedCount: number;
  results: BatchImageUpdateItem[];
}

export type SystemLogLevel = 'debug' | 'info' | 'warn' | 'error';

export type SystemLogCategory =
  | 'lxc'
  | 'docker'
  | 'api'
  | 'firewall'
  | 'files'
  | 'auth'
  | 'security'
  | 'system';

export interface SystemLogEntry {
  id: string;
  timestamp: string;
  level: SystemLogLevel;
  category: SystemLogCategory;
  source: string;
  message: string;
  command?: string;
  exitCode?: number | null;
  durationMs?: number;
  stdout?: string;
  stderr?: string;
  details?: Record<string, unknown>;
}

export interface SystemLogsResponse {
  entries: SystemLogEntry[];
  totalBuffered: number;
  logFilePath: string;
}

export interface LxcDiagnosticCommandOutput {
  label: string;
  command: string;
  ok: boolean;
  exitCode: number | null;
  durationMs: number;
  stdout: string;
  stderr: string;
}

export interface SystemDiagnosticsReport {
  generatedAt: string;
  hostname: string;
  platform: string;
  release: string;
  arch: string;
  nodeVersion: string;
  uid: number | null;
  gid: number | null;
  isRoot: boolean;
  cwd: string;
  lxcDriver: string;
  lxcDriverLabel: string;
  lxcPath: string;
  lxcConfContent: string | null;
  lxcDefaultConfContent: string | null;
  lxcPathEntries: string[];
  varLibLxcEntries: string[];
  lxcLogFiles: Array<{ name: string; sizeBytes: number; mtime: string; tail: string }>;
  commands: LxcDiagnosticCommandOutput[];
  recentLogsCount: number;
}

export interface SystemDiagnosticsResponse {
  report: SystemDiagnosticsReport;
  textReport: string;
}

export type LxcCatalogSource =
  | 'lxc-download-cli'
  | 'linuxcontainers-https'
  | 'builtin-fallback';

export interface LxcCatalogEntry {
  id: string;
  distro: string;
  release: string;
  arch: string;
  variant: string;
  buildDate: string | null;
  label: string;
}

export interface LxcCatalogSettings {
  autoRefreshEnabled: boolean;
  autoRefreshIntervalHours: number;
}

export interface UpdateLxcCatalogSettingsPayload {
  autoRefreshEnabled?: boolean;
  autoRefreshIntervalHours?: number;
}

export interface LxcCatalogResponse {
  entries: LxcCatalogEntry[];
  totalCount: number;
  hostArch: string;
  availableArches: string[];
  availableDistros: string[];
  lastUpdatedAt: string | null;
  nextAutoRefreshAt: string | null;
  source: LxcCatalogSource;
  fromCache: boolean;
  refreshing: boolean;
  lastError: string | null;
  cacheFilePath: string;
  settings: LxcCatalogSettings;
}

export interface IpRangePool {
  id: string;
  name: string;
  bridge: string;
  startIp: string;
  endIp: string;
  cidrPrefix: number;
  gateway: string;
  dns: string;
  reservedIps: string[];
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface UpsertIpRangePoolPayload {
  name: string;
  bridge: string;
  startIp: string;
  endIp: string;
  cidrPrefix: number;
  gateway: string;
  dns?: string;
  reservedIps?: string[];
  enabled?: boolean;
}

export type IpAllocationSource = 'lxc' | 'host' | 'gateway' | 'reserved';

export interface IpAllocationEntry {
  ip: string;
  source: IpAllocationSource;
  owner: string;
  bridge?: string | null;
}

export interface IpPoolRangeStatus extends IpRangePool {
  totalIps: number;
  usedCount: number;
  availableCount: number;
  availableIps: string[];
  availableTruncated: boolean;
  allocations: IpAllocationEntry[];
}

export interface IpPoolOverviewResponse {
  pools: IpPoolRangeStatus[];
  usedIps: IpAllocationEntry[];
  totalConfiguredIps: number;
  totalUsedIps: number;
  totalAvailableIps: number;
  hasEnabledPools: boolean;
  suggestedPoolId: string | null;
  suggestedIpCidr: string | null;
  detectedBridges: string[];
  configFilePath: string;
}

export type MacvlanMode = 'bridge' | 'vepa' | 'private' | 'passthru';
export type DefaultLxcNetworkDriver = 'bridge' | 'macvlan';
export type HostNicMode = 'static' | 'dhcp' | 'manual' | 'bridge-port' | 'disabled';
export type BridgeAddressMode = 'static' | 'dhcp' | 'manual';

export interface HostNetworkInterfaceInfo {
  name: string;
  kind: 'physical' | 'bridge' | 'macvlan' | 'wireless' | 'virtual';
  state: string;
  mac: string;
  ipv4: string[];
  master: string | null;
  bridgePorts: string[];
  isDefaultRoute: boolean;
  carrier?: boolean;
  mtu?: number | null;
  speedMbps?: number | null;
  duplex?: string | null;
  driver?: string | null;
  pciSlot?: string | null;
  managedInInterfaces?: boolean;
  manualInInterfaces?: boolean;
}

export interface HostNicConfig {
  name: string;
  mode: HostNicMode;
  autoStart: boolean;
  ipv4Cidr: string;
  gateway: string;
  dns: string;
  mtu: number | null;
  bridgeName: string;
  description: string;
}

export interface LinuxBridgeConfig {
  name: string;
  enabled: boolean;
  autoStart: boolean;
  ports: string[];
  addressMode: BridgeAddressMode;
  ipv4Cidr: string;
  gateway: string;
  dns: string;
  stp: boolean;
  forwardDelay: number;
  maxwait: number;
  mtu: number | null;
  description: string;
}

export interface BridgeDriverConfig {
  enabled: boolean;
  name: string;
  uplinkInterface: string;
  ipv4Cidr: string;
  gateway: string;
  dns: string;
  stp: boolean;
  forwardDelay: number;
  migrateUplink: boolean;
  persistConfig: boolean;
  dockerBridgeName: string;
  dockerBridgeSubnet: string;
  dockerBridgeGateway: string;
}

export interface MacvlanDriverConfig {
  enabled: boolean;
  parentInterface: string;
  mode: MacvlanMode;
  hostShimEnabled: boolean;
  hostShimName: string;
  hostShimIpCidr: string;
  dockerMacvlanEnabled: boolean;
  dockerMacvlanName: string;
  subnet: string;
  gateway: string;
  ipRange: string;
  auxHostIp: string;
}

export interface NetworkDriverSetupConfig {
  schemaVersion: 1;
  defaultLxcDriver: DefaultLxcNetworkDriver;
  bridge: BridgeDriverConfig;
  macvlan: MacvlanDriverConfig;
  hostInterfaces?: HostNicConfig[];
  bridges?: LinuxBridgeConfig[];
  applyHostInterfaces?: boolean;
  updateLxcDefaultConf: boolean;
  updatedAt: string;
}

export type NetworkCheckStatus = 'ok' | 'warn' | 'error';

export interface NetworkValidationCheck {
  id: string;
  category: 'bridge' | 'macvlan' | 'host' | 'lxc' | 'docker';
  label: string;
  status: NetworkCheckStatus;
  detail: string;
  remediation: string | null;
}

export interface NetworkValidationReport {
  generatedAt: string;
  hostname: string;
  isRoot: boolean;
  networkBackend: string;
  defaultRouteInterface: string | null;
  defaultGateway: string | null;
  overallStatus: NetworkCheckStatus;
  mode: 'validate' | 'install' | 'apply';
  actions: string[];
  interfaces: HostNetworkInterfaceInfo[];
  checks: NetworkValidationCheck[];
  interfacesPreview?: string;
}

export interface NetworkSetupOverviewResponse {
  config: NetworkDriverSetupConfig;
  report: NetworkValidationReport;
  scriptPath: string;
  configFilePath: string;
}

export type TlsCertificateSource = 'custom' | 'self-signed';

export type TlsKeyAlgorithm = 'ecdsa-p256' | 'rsa-2048' | 'rsa-4096';

export interface TlsCertificateInfo {
  source: TlsCertificateSource;
  commonName: string;
  subject: string;
  issuer: string;
  serialNumber: string;
  validFrom: string;
  validTo: string;
  daysRemaining: number;
  isExpired: boolean;
  isSelfSigned: boolean;
  fingerprint256: string;
  sans: string[];
  keyType: string;
  hasCaChain: boolean;
  installedAt: string;
  installedBy: string;
}

export interface TlsStatusResponse {
  httpsEnabled: boolean;
  httpDisabled: boolean;
  liveProtocol: 'http' | 'https';
  httpsPort: number;
  httpPort: number;
  liveSwitchSupported: boolean;
  previewNotice: string | null;
  tlsDir: string;
  suggestedCommonName: string;
  suggestedSans: string[];
  certificate: TlsCertificateInfo | null;
  updatedAt: string | null;
}

export interface InstallCustomTlsPayload {
  certPem: string;
  keyPem: string;
  caPem?: string;
  httpsPort?: number;
}

export interface GenerateSelfSignedTlsPayload {
  commonName: string;
  organization?: string;
  validityDays?: number;
  keyAlgorithm?: TlsKeyAlgorithm;
  sans?: string[];
  httpsPort?: number;
}

export interface TlsMutationResponse {
  status: TlsStatusResponse;
  message: string;
  liveSwitched: boolean;
  redirectUrl: string | null;
}

export type BackupEncryptionMode = 'none' | 'password' | 'server-default';

export type BackupRemoteType =
  | 'none'
  | 'gdrive'
  | 'onedrive'
  | 'dropbox'
  | 'mega'
  | 's3'
  | 'webdav'
  | 'folder'
  | 'http';

export type GoogleDriveAuthMode = 'oauth' | 'service-account';
export type MegaRemoteMode = 's4' | 'webdav';

export type BackupScheduleFrequency = 'daily' | 'weekly' | 'interval';

export type BackupHistoryAction = 'backup' | 'restore' | 'cloud-upload' | 'test';

export type BackupTriggerSource = 'manual' | 'scheduled' | 'cloud-manual' | 'local-manual';

export interface BackupInventoryCategory {
  id: string;
  label: string;
  filesCount: number;
  recordsCount: number;
  sizeBytes: number;
}

export interface BackupInventory {
  filesCount: number;
  recordsCount: number;
  databaseSizeBytes: number;
  attachmentsSizeBytes: number;
  totalSizeBytes: number;
  localBackupsCount: number;
  localBackupsSizeBytes: number;
  categories: BackupInventoryCategory[];
}

export interface BackupRemoteGoogleDrivePublic {
  authMode: GoogleDriveAuthMode;
  clientId: string;
  hasClientSecret: boolean;
  hasRefreshToken: boolean;
  hasServiceAccountJson: boolean;
  serviceAccountEmail: string;
  folderId: string;
  sharedDriveId: string;
}

export interface BackupRemoteOneDrivePublic {
  tenantId: string;
  clientId: string;
  hasClientSecret: boolean;
  hasRefreshToken: boolean;
  folderPath: string;
  driveId: string;
}

export interface BackupRemoteDropboxPublic {
  appKey: string;
  hasAppSecret: boolean;
  hasRefreshToken: boolean;
  hasAccessToken: boolean;
  folderPath: string;
}

export interface BackupRemoteMegaPublic {
  mode: MegaRemoteMode;
  s4Region: string;
  s4Endpoint: string;
  s4Bucket: string;
  s4Prefix: string;
  s4AccessKeyId: string;
  hasS4SecretAccessKey: boolean;
  webdavUrl: string;
  webdavUsername: string;
  hasWebdavPassword: boolean;
}

export interface BackupRemoteS3Public {
  endpoint: string;
  region: string;
  bucket: string;
  prefix: string;
  accessKeyId: string;
  hasSecretAccessKey: boolean;
  forcePathStyle: boolean;
}

export interface BackupRemoteWebDavPublic {
  url: string;
  username: string;
  hasPassword: boolean;
}

export interface BackupRemoteFolderPublic {
  path: string;
}

export interface BackupRemoteHttpPublic {
  url: string;
  method: 'PUT' | 'POST';
  hasBearerToken: boolean;
}

export interface BackupRemoteConfigPublic {
  type: BackupRemoteType;
  retentionCount: number;
  gdrive: BackupRemoteGoogleDrivePublic;
  onedrive: BackupRemoteOneDrivePublic;
  dropbox: BackupRemoteDropboxPublic;
  mega: BackupRemoteMegaPublic;
  s3: BackupRemoteS3Public;
  webdav: BackupRemoteWebDavPublic;
  folder: BackupRemoteFolderPublic;
  http: BackupRemoteHttpPublic;
  updatedAt: string | null;
}

export interface UpdateBackupRemoteConfigPayload {
  type: BackupRemoteType;
  retentionCount?: number;
  gdrive?: {
    authMode?: GoogleDriveAuthMode;
    clientId?: string;
    clientSecret?: string;
    clearClientSecret?: boolean;
    refreshToken?: string;
    clearRefreshToken?: boolean;
    serviceAccountJson?: string;
    clearServiceAccountJson?: boolean;
    folderId?: string;
    sharedDriveId?: string;
  };
  onedrive?: {
    tenantId?: string;
    clientId?: string;
    clientSecret?: string;
    clearClientSecret?: boolean;
    refreshToken?: string;
    clearRefreshToken?: boolean;
    folderPath?: string;
    driveId?: string;
  };
  dropbox?: {
    appKey?: string;
    appSecret?: string;
    clearAppSecret?: boolean;
    refreshToken?: string;
    clearRefreshToken?: boolean;
    accessToken?: string;
    clearAccessToken?: boolean;
    folderPath?: string;
  };
  mega?: {
    mode?: MegaRemoteMode;
    s4Region?: string;
    s4Endpoint?: string;
    s4Bucket?: string;
    s4Prefix?: string;
    s4AccessKeyId?: string;
    s4SecretAccessKey?: string;
    clearS4SecretAccessKey?: boolean;
    webdavUrl?: string;
    webdavUsername?: string;
    webdavPassword?: string;
    clearWebdavPassword?: boolean;
  };
  s3?: {
    endpoint?: string;
    region?: string;
    bucket?: string;
    prefix?: string;
    accessKeyId?: string;
    secretAccessKey?: string;
    clearSecretAccessKey?: boolean;
    forcePathStyle?: boolean;
  };
  webdav?: {
    url?: string;
    username?: string;
    password?: string;
    clearPassword?: boolean;
  };
  folder?: {
    path?: string;
  };
  http?: {
    url?: string;
    method?: 'PUT' | 'POST';
    bearerToken?: string;
    clearBearerToken?: boolean;
  };
}

export interface BackupScheduleConfigPublic {
  enabled: boolean;
  frequency: BackupScheduleFrequency;
  timeOfDay: string;
  weekdays: number[];
  intervalHours: number;
  keepLocalCount: number;
  encryptByDefault: boolean;
  hasDefaultPassword: boolean;
  uploadToRemote: boolean;
  localBackupDir: string;
  lastRunAt: string | null;
  nextRunAt: string | null;
  updatedAt: string | null;
}

export interface UpdateBackupSchedulePayload {
  enabled?: boolean;
  frequency?: BackupScheduleFrequency;
  timeOfDay?: string;
  weekdays?: number[];
  intervalHours?: number;
  keepLocalCount?: number;
  encryptByDefault?: boolean;
  defaultPassword?: string;
  clearDefaultPassword?: boolean;
  uploadToRemote?: boolean;
}

export interface LocalBackupCopy {
  id: string;
  filename: string;
  sizeBytes: number;
  encrypted: boolean;
  createdAt: string;
  trigger: BackupTriggerSource;
  sha256: string | null;
}

export interface BackupHistoryEntry {
  id: string;
  timestamp: string;
  trigger: BackupTriggerSource;
  action: BackupHistoryAction;
  filename: string | null;
  sizeBytes: number | null;
  durationMs: number;
  destination: string;
  encrypted: boolean;
  status: 'success' | 'error';
  message: string;
}

export interface BackupOverviewResponse {
  inventory: BackupInventory;
  remote: BackupRemoteConfigPublic;
  schedule: BackupScheduleConfigPublic;
  localCopies: LocalBackupCopy[];
  history: BackupHistoryEntry[];
  chunkSizeBytes: number;
}

export interface BackupDownloadTicketPayload {
  mode: 'live' | 'local';
  localBackupId?: string;
  encryptionMode?: BackupEncryptionMode;
  password?: string;
}

export interface BackupDownloadTicketResponse {
  ticket: string;
  filename: string;
  expiresInSeconds: number;
  encrypted: boolean;
}

export interface BackupRestoreUploadInitResponse {
  uploadId: string;
  chunkSizeBytes: number;
}

export interface BackupRestoreUploadCompleteResponse {
  uploadId: string;
  filename: string;
  sizeBytes: number;
  encrypted: boolean;
  ready: boolean;
}

export interface BackupRestoreExecutePayload {
  uploadId?: string;
  localBackupId?: string;
  password?: string;
  restoreUsers: boolean;
}

export interface BackupRestoreResult {
  restoredFiles: number;
  restoredRecords: number;
  usersRestored: boolean;
  preservedCurrentAdmin: boolean;
  manifestVersion: string;
  warnings: string[];
  durationMs: number;
}

export type ContainerBackupKind = 'lxc' | 'docker';

export interface ContainerSummaryForBackup {
  kind: ContainerBackupKind;
  name: string;
  state: string;
  image: string;
  ipv4: string | null;
  detail: string;
}

export interface ContainerBackupItem {
  id: string;
  kind: ContainerBackupKind;
  containerName: string;
  filename: string;
  sizeBytes: number;
  encrypted: boolean;
  createdAt: string;
  sha256: string | null;
  image: string | null;
  includesVolumes: boolean;
  backingStore: string | null;
  driverMode: string;
}

export interface ContainerBackupOverviewResponse {
  containers: ContainerSummaryForBackup[];
  backups: ContainerBackupItem[];
  backupDir: string;
  totalBackupsSizeBytes: number;
  hasRemoteDestination: boolean;
  remoteType: BackupRemoteType;
  hasDefaultPassword: boolean;
  chunkSizeBytes: number;
}

export interface CloneContainerPayload {
  kind: ContainerBackupKind;
  sourceName: string;
  targetName: string;
  newIpv4Cidr?: string;
  copyData?: boolean;
  omitHostPorts?: boolean;
  stopTemporarily?: boolean;
  startAfterClone?: boolean;
}

export interface CloneContainerResult {
  kind: ContainerBackupKind;
  sourceName: string;
  targetName: string;
  started: boolean;
  durationMs: number;
  message: string;
}

export interface CreateContainerBackupPayload {
  kind: ContainerBackupKind;
  containerName: string;
  encryptionMode: BackupEncryptionMode;
  password?: string;
  stopTemporarily?: boolean;
  includeVolumes?: boolean;
}

export interface ContainerBackupDownloadTicketPayload {
  mode: 'stored' | 'live';
  backupId?: string;
  kind?: ContainerBackupKind;
  containerName?: string;
  encryptionMode?: BackupEncryptionMode;
  password?: string;
  stopTemporarily?: boolean;
  includeVolumes?: boolean;
}

export interface RestoreContainerBackupPayload {
  backupId?: string;
  uploadId?: string;
  targetName?: string;
  overwriteExisting?: boolean;
  newIpv4Cidr?: string;
  omitHostPorts?: boolean;
  restoreVolumes?: boolean;
  startAfterRestore?: boolean;
  password?: string;
}

export interface RestoreContainerBackupResult {
  kind: ContainerBackupKind;
  sourceName: string;
  targetName: string;
  overwritten: boolean;
  started: boolean;
  volumesRestored: boolean;
  durationMs: number;
  warnings: string[];
}



