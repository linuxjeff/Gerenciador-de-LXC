import type { PermissionKey, UserPermissions } from '../types/lxc.ts';

export const ALL_PERMISSION_KEYS: readonly PermissionKey[] = [
  'containersView',
  'containersCreate',
  'containersPower',
  'containersConfig',
  'containersDelete',
  'containersLogs',
  'containersTerminal',
  'dockerView',
  'dockerManage',
  'dockerTerminal',
  'dockerConfig',
  'firewallView',
  'firewallManage',
  'hostView',
  'hostTerminal',
  'filesRead',
  'filesWrite',
  'usersManage',
] as const;

export const FULL_ADMIN_PERMISSIONS: UserPermissions = {
  containersView: true,
  containersCreate: true,
  containersPower: true,
  containersConfig: true,
  containersDelete: true,
  containersLogs: true,
  containersTerminal: true,
  dockerView: true,
  dockerManage: true,
  dockerTerminal: true,
  dockerConfig: true,
  firewallView: true,
  firewallManage: true,
  hostView: true,
  hostTerminal: true,
  filesRead: true,
  filesWrite: true,
  usersManage: true,
};

export const SINGLE_CONTAINER_OWNER_PERMISSIONS: UserPermissions = {
  containersView: true,
  containersCreate: false,
  containersPower: true,
  containersConfig: true,
  containersDelete: false,
  containersLogs: true,
  containersTerminal: true,
  dockerView: false,
  dockerManage: false,
  dockerTerminal: false,
  dockerConfig: false,
  firewallView: true,
  firewallManage: true,
  hostView: false,
  hostTerminal: false,
  filesRead: true,
  filesWrite: true,
  usersManage: false,
};

export const EMPTY_PERMISSIONS: UserPermissions = {
  containersView: false,
  containersCreate: false,
  containersPower: false,
  containersConfig: false,
  containersDelete: false,
  containersLogs: false,
  containersTerminal: false,
  dockerView: false,
  dockerManage: false,
  dockerTerminal: false,
  dockerConfig: false,
  firewallView: false,
  firewallManage: false,
  hostView: false,
  hostTerminal: false,
  filesRead: false,
  filesWrite: false,
  usersManage: false,
};

export interface PermissionPreset {
  id: 'admin' | 'single-container' | 'operator' | 'support' | 'viewer';
  label: string;
  description: string;
  suggestsSingleContainer?: boolean;
  permissions: UserPermissions;
}

export const PERMISSION_PRESETS: readonly PermissionPreset[] = [
  {
    id: 'admin',
    label: 'Administrador total',
    description: 'Acesso completo a contêineres, firewall, host, arquivos e gestão de usuários.',
    permissions: { ...FULL_ADMIN_PERMISSIONS },
  },
  {
    id: 'single-container',
    label: 'Dono de 1 Contêiner',
    description:
      'Acesso total (power, config, terminal, logs, arquivos e firewall) restrito a um único contêiner.',
    suggestsSingleContainer: true,
    permissions: { ...SINGLE_CONTAINER_OWNER_PERMISSIONS },
  },
  {
    id: 'operator',
    label: 'Operador LXC & Docker',
    description: 'Cria, opera, edita contêineres LXC e Docker, configura firewall e transfere arquivos.',
    permissions: {
      containersView: true,
      containersCreate: true,
      containersPower: true,
      containersConfig: true,
      containersDelete: false,
      containersLogs: true,
      containersTerminal: true,
      dockerView: true,
      dockerManage: true,
      dockerTerminal: true,
      dockerConfig: false,
      firewallView: true,
      firewallManage: true,
      hostView: true,
      hostTerminal: false,
      filesRead: true,
      filesWrite: true,
      usersManage: false,
    },
  },
  {
    id: 'support',
    label: 'Suporte / Diagnóstico',
    description: 'Visualiza LXC, Docker, firewall, logs, terminal de contêineres e baixa arquivos.',
    permissions: {
      containersView: true,
      containersCreate: false,
      containersPower: false,
      containersConfig: false,
      containersDelete: false,
      containersLogs: true,
      containersTerminal: true,
      dockerView: true,
      dockerManage: false,
      dockerTerminal: true,
      dockerConfig: false,
      firewallView: true,
      firewallManage: false,
      hostView: true,
      hostTerminal: false,
      filesRead: true,
      filesWrite: false,
      usersManage: false,
    },
  },
  {
    id: 'viewer',
    label: 'Somente leitura',
    description: 'Consulta contêineres LXC e Docker, regras de firewall, métricas do servidor e arquivos.',
    permissions: {
      containersView: true,
      containersCreate: false,
      containersPower: false,
      containersConfig: false,
      containersDelete: false,
      containersLogs: true,
      containersTerminal: false,
      dockerView: true,
      dockerManage: false,
      dockerTerminal: false,
      dockerConfig: false,
      firewallView: true,
      firewallManage: false,
      hostView: true,
      hostTerminal: false,
      filesRead: true,
      filesWrite: false,
      usersManage: false,
    },
  },
];

export interface PermissionMeta {
  key: PermissionKey;
  label: string;
  description: string;
}

export interface PermissionGroupMeta {
  id: string;
  title: string;
  description: string;
  items: PermissionMeta[];
}

export const PERMISSION_GROUPS: readonly PermissionGroupMeta[] = [
  {
    id: 'containers',
    title: 'Contêineres LXC',
    description: 'Controle individual sobre visualização, ciclo de vida e acesso aos contêineres.',
    items: [
      {
        key: 'containersView',
        label: 'Visualizar contêineres',
        description: 'Listar contêineres, status, IPs, armazenamento e recursos.',
      },
      {
        key: 'containersCreate',
        label: 'Criar contêineres',
        description: 'Provisionar novos contêineres LXC a partir das distribuições disponíveis.',
      },
      {
        key: 'containersPower',
        label: 'Iniciar, parar e reiniciar',
        description: 'Controlar o estado de execução dos contêineres.',
      },
      {
        key: 'containersConfig',
        label: 'Editar parâmetros e disco',
        description: 'Alterar cgroups, rede, arquivo config e expandir disco virtual.',
      },
      {
        key: 'containersDelete',
        label: 'Remover contêineres',
        description: 'Excluir contêineres permanentemente do servidor.',
      },
      {
        key: 'containersLogs',
        label: 'Visualizar logs ao vivo',
        description: 'Acompanhar o stream de logs de console e journal do contêiner.',
      },
      {
        key: 'containersTerminal',
        label: 'Terminal de contêiner',
        description: 'Abrir sessão interativa via lxc-attach dentro dos contêineres.',
      },
    ],
  },
  {
    id: 'docker',
    title: 'Contêineres Docker',
    description: 'Gestão de contêineres, imagens, cotas de disco, recursos e configuração do daemon Docker.',
    items: [
      {
        key: 'dockerView',
        label: 'Visualizar contêineres e logs Docker',
        description: 'Consultar contêineres Docker, uso de CPU/RAM/disco, imagens e stream de logs.',
      },
      {
        key: 'dockerManage',
        label: 'Criar, editar, operar e remover Docker',
        description: 'Criar, iniciar, parar, editar recursos/disco, baixar imagens e remover contêineres Docker.',
      },
      {
        key: 'dockerTerminal',
        label: 'Terminal de contêiner Docker',
        description: 'Abrir sessão interativa (docker exec) dentro de contêineres Docker.',
      },
      {
        key: 'dockerConfig',
        label: 'Configurar daemon e local de dados Docker',
        description: 'Alterar data-root (/etc/docker/daemon.json), diretório padrão de volumes e storage driver.',
      },
    ],
  },
  {
    id: 'firewall',
    title: 'Firewall dos Contêineres',
    description: 'Visualização e gerenciamento de regras iptables e políticas de entrada/saída.',
    items: [
      {
        key: 'firewallView',
        label: 'Visualizar regras de firewall',
        description: 'Consultar políticas e regras de entrada, saída e redirecionamento.',
      },
      {
        key: 'firewallManage',
        label: 'Gerenciar regras de firewall',
        description: 'Criar, editar, ativar/desativar, remover regras e alterar políticas padrão.',
      },
    ],
  },
  {
    id: 'host',
    title: 'Servidor Host',
    description: 'Acesso às métricas de hardware e ao shell administrativo do Debian.',
    items: [
      {
        key: 'hostView',
        label: 'Monitorar recursos do servidor',
        description: 'Ver CPU, RAM, swap, discos, interfaces de rede, serviços systemd e mDNS.',
      },
      {
        key: 'hostTerminal',
        label: 'Terminal do servidor host',
        description: 'Abrir shell interativo direto no sistema operacional host (alto privilégio).',
      },
    ],
  },
  {
    id: 'files',
    title: 'Transferência de Arquivos',
    description: 'Permissões para navegação, download e modificação de arquivos no host e contêineres.',
    items: [
      {
        key: 'filesRead',
        label: 'Navegar e baixar arquivos',
        description: 'Listar diretórios e realizar download de arquivos.',
      },
      {
        key: 'filesWrite',
        label: 'Enviar, criar pastas e excluir',
        description: 'Fazer upload de arquivos, criar novos diretórios e remover itens.',
      },
    ],
  },
  {
    id: 'admin',
    title: 'Administração',
    description: 'Controle de contas e políticas de acesso ao painel.',
    items: [
      {
        key: 'usersManage',
        label: 'Gerenciar usuários e permissões',
        description: 'Criar contas, customizar permissões, definir vida útil da senha e remover usuários.',
      },
    ],
  },
];

export function normalizePermissions(
  input: Partial<UserPermissions> | Partial<Record<string, unknown>> | null | undefined,
  fallback: UserPermissions = EMPTY_PERMISSIONS
): UserPermissions {
  const result: UserPermissions = { ...fallback };
  if (!input || typeof input !== 'object') {
    return result;
  }
  const map = input as Partial<Record<PermissionKey, unknown>>;
  for (const key of ALL_PERMISSION_KEYS) {
    if (typeof map[key] === 'boolean') {
      result[key] = map[key] as boolean;
    }
  }
  if (
    result.containersCreate ||
    result.containersPower ||
    result.containersConfig ||
    result.containersDelete ||
    result.containersLogs ||
    result.containersTerminal
  ) {
    result.containersView = true;
  }
  if (result.dockerManage || result.dockerTerminal || result.dockerConfig) {
    result.dockerView = true;
  }
  if (result.firewallManage) {
    result.firewallView = true;
  }
  if (result.hostTerminal) {
    result.hostView = true;
  }
  if (result.filesWrite) {
    result.filesRead = true;
  }
  return result;
}

export function countEnabledPermissions(permissions: UserPermissions): number {
  let count = 0;
  for (const key of ALL_PERMISSION_KEYS) {
    if (permissions[key]) count += 1;
  }
  return count;
}

export function detectPermissionPresetLabel(
  permissions: UserPermissions,
  allowedContainers?: string[] | null
): string {
  if (allowedContainers && allowedContainers.length === 1) {
    const matchesOwner = ALL_PERMISSION_KEYS.every(
      (key) => permissions[key] === SINGLE_CONTAINER_OWNER_PERMISSIONS[key]
    );
    if (matchesOwner) {
      return `Dono de ${allowedContainers[0]}`;
    }
  }
  for (const preset of PERMISSION_PRESETS) {
    const matches = ALL_PERMISSION_KEYS.every((key) => permissions[key] === preset.permissions[key]);
    if (matches) {
      return preset.label;
    }
  }
  const enabled = countEnabledPermissions(permissions);
  return `Customizado (${enabled}/${ALL_PERMISSION_KEYS.length})`;
}
