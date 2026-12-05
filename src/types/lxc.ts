export type ContainerState = 'RUNNING' | 'STOPPED' | 'FROZEN';

export type LxcDriverMode = 'incus-lxd-cli' | 'lxc-legacy-cli' | 'sandbox-store';

export type ContainerFilesystem = 'ext4' | 'xfs' | 'btrfs' | 'dir';

export type BackingStoreType = 'loop' | 'lvm' | 'dir' | 'btrfs' | 'zfs';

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
}

export interface AuthSessionResponse {
  token: string;
  user: AuthUser;
  envManaged: boolean;
  expiresAt: string;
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


