# Arquitetura e Referência Técnica — Gerenciador de LXC

Este documento descreve a organização técnica do **Gerenciador de LXC**, seus módulos internos, armazenamento em disco, camadas de segurança e contrato de APIs.

---

## 1. Visão Geral da Stack

| Camada | Tecnologia | Papel |
| --- | --- | --- |
| **Frontend** | React 19, TypeScript, Vite 8, Tailwind CSS v4, Lucide Icons, `@xterm/xterm` | SPA responsiva com modo claro/escuro, terminais interativos e streaming SSE/WebSocket. |
| **Backend** | Node.js (>= 20), Express 4, `ws`, `archiver`, `yauzl`, `qrcode` | API REST, proxy WebSocket de terminais, agendadores em segundo plano e integração nativa com o Linux. |
| **Sistema Operacional** | Debian 13 (trixie), `systemd`, `lxc`, `iptables`/`ip6tables`, `ufw`, `nsenter`, `avahi-daemon`, `python3`, `docker` *(opcional)* | Execução real dos contêineres, firewall, rede e descoberta mDNS. |
| **Empacotamento** | `esbuild` + `dpkg-deb` (`packaging/deb/build-deb.mjs`) | Gera pacote `.deb` autossuficiente com validação de boot isolado em `/tmp`. |

Em desenvolvimento (`npm run dev`), o `server.ts` monta o middleware do Vite na porta `3000`. Em produção (`.deb`), o `esbuild` empacota o backend em `/opt/gerenciador-lxc/server.mjs` servindo os arquivos estáticos de `/opt/gerenciador-lxc/dist`.

---

## 2. Estrutura de Diretórios e Módulos

```text
.
├── server.ts                         # Entrada principal Express, HTTP/HTTPS, WebSockets e middlewares de segurança
├── packaging/deb/
│   ├── build-deb.mjs                 # Gerador do pacote .deb + teste de boot isolado em /tmp
│   └── scripts/setup-network.py      # Provisionamento e validação de placas, bridges e macvlan
├── docs/
│   ├── ARQUITETURA.md                # Este documento
│   └── GUIA-DE-USO.md                # Manual completo de operação e troubleshooting
└── src/
    ├── types/lxc.ts                  # Contratos TypeScript compartilhados (API, UI e serviços)
    ├── services/lxcClient.ts         # Cliente HTTP autenticado com gestão de sessão e upload chunked
    ├── utils/                        # Permissões RBAC, formatação e utilitários
    ├── components/                   # Views e modais React
    └── server/                       # Serviços de backend
```

### Serviços de Backend (`src/server/`)

| Arquivo | Responsabilidade |
| --- | --- |
| `authService.ts` | Contas multiusuário, hash `scrypt` resistente a timing side-channel, cache validado por `stat`, políticas de expiração de senha e RBAC. |
| `sessionStore.ts` | Persistência de sessões web, expiração, renovação e revogação imediata (com notificação para WebSockets). |
| `totp.ts` | Geração e validação RFC 6238 (TOTP 2FA) e códigos de recuperação com uso único. |
| `lxcService.ts` | Operações LXC (`lxc-ls`, `lxc-create`, `lxc-start`, `lxc-stop`, `lxc-destroy`, `lxc-info`), cgroups v2, expansão de discos `loop` e sanitização de `config`. |
| `lxcCatalogService.ts` | Catálogo de imagens/templates LXC com cache local e agendamento automático. |
| `lxcSystemService.ts` | Configuração global do daemon LXC e listagem/download/remoção de imagens LXC em cache. |
| `dockerService.ts` | Gestão de contêineres, redes, cotas de disco (`loop-volume`/`--storage-opt`), daemon config e **pull streaming em segundo plano** (`spawn`) com parser de camadas e watchdog de inatividade. |
| `dockerCatalogService.ts` | Busca ao vivo na API do Docker Hub, seleção de tags e catálogo curado de fallback. |
| `firewallService.ts` | Firewall por contêiner em dupla camada: host (`br_netfilter`, `LXC_PANEL_FWD`/`IN`/`OUT`/`NAT` em IPv4/IPv6 + `physdev`) e namespace interno (`nsenter` IPv4/IPv6), reconciliador automático, diagnóstico de contadores e teste ativo de porta. |
| `ufwService.ts` | Controle completo do firewall UFW do host com re-sincronização automática das chains de contêineres após alterações. |
| `backupService.ts` | Backup completo do painel em streaming ZIP64, download por ticket temporário (60s), restauração em chunks de 16 MB com staging e rollback atômico, cópias locais, agendador 24/7 e histórico. |
| `backupCrypto.ts` | Envelope binário autenticado em streaming (`.zip.enc`): **AES-256-GCM** em blocos de 64 KB + **scrypt** com AAD por cabeçalho e índice de bloco. |
| `backupRemote.ts` | Envio remoto em streaming e retenção automática para **S3** (AWS SigV4 + Multipart Upload), **WebDAV/NAS**, **Pasta de Rede/Local** e **HTTP/HTTPS**. |
| `containerBackupService.ts` | Backup, exportação, restauração e clonagem de contêineres **LXC** e **Docker** com validação estrita de nomes e proteção contra path traversal/symlinks. |
| `networkSetupService.ts` | Interface Node.js para o script `setup-network.py` (validação e aplicação de NICs, bridges Linux e macvlan). |
| `ipPoolService.ts` | Cadastro de faixas IPv4 e alocação automática de IPs livres para novos contêineres. |
| `fileService.ts` | Navegação, upload em streaming, download, criação e remoção de arquivos no host e em contêineres, com proteção contra leitura/escrita em arquivos sensíveis. |
| `terminalService.ts` | Sessões PTY/interativas via WebSocket para LXC, Docker e host com validação de token e escopo de permissão. |
| `hostService.ts` | Métricas do host (CPU, RAM, swap, partições, NICs, serviços systemd) com cache TTL curto e coalescência de requisições concorrentes. |
| `logService.ts` / `systemLogService.ts` | Streams SSE de logs de contêineres e auditoria de eventos do servidor. |
| `tlsService.ts` | Geração de certificados autoassinados (`openssl`), instalação de certificados customizados e troca HTTP/HTTPS em runtime. |
| `mdnsService.ts` | Publicação e status do serviço Avahi/mDNS (`gerenciador-lxc.local`). |

---

## 3. Layout de Arquivos no Debian 13

| Caminho | Permissão | Conteúdo |
| --- | --- | --- |
| `/opt/gerenciador-lxc/server.mjs` | `755` | Bundle ESM do servidor Express. |
| `/opt/gerenciador-lxc/dist/` | `755` | Frontend React compilado. |
| `/opt/gerenciador-lxc/scripts/setup-network.py` | `755` | Script de provisionamento de rede (também acessível via `/usr/sbin/gerenciador-lxc-network`). |
| `/etc/default/gerenciador-lxc` | `644` | Variáveis de ambiente do serviço `systemd` (`conffile`). |
| `/etc/gerenciador-lxc/auth.json` | `600` | Usuários, hashes `scrypt`, permissões RBAC e segredos TOTP. |
| `/etc/gerenciador-lxc/sessions.json` | `600` | Sessões autenticadas persistidas. |
| `/etc/gerenciador-lxc/firewall.json` | `600` | Políticas padrão e regras por contêiner LXC. |
| `/etc/gerenciador-lxc/docker.json` | `600` | Metadados gerenciados de contêineres Docker (cotas, diretórios de dados). |
| `/etc/gerenciador-lxc/backup-config.json` | `600` | Configuração de agendador, retenção e destinos remotos (credenciais criptografadas em repouso). |
| `/etc/gerenciador-lxc/ip-pool.json` | `600` | Pools de IPv4 configurados. |
| `/etc/gerenciador-lxc/network-setup.json` | `600` | Configuração salva de interfaces, bridges e macvlan. |
| `/etc/gerenciador-lxc/tls/` | `700` | Certificado (`server.crt`), chave privada (`server.key`, `600`) e `tls-config.json`. |
| `/var/backups/gerenciador-lxc/` | `700` | Cópias locais do painel e pasta `containers/` (backups de contêineres LXC/Docker). |
| `/etc/modules-load.d/gerenciador-lxc-firewall.conf` | `644` | Persistência do módulo `br_netfilter` quando há regras ativas em bridge. |
| `/etc/sysctl.d/99-gerenciador-lxc-firewall.conf` | `644` | Persistência de `bridge-nf-call-iptables=1` e `bridge-nf-call-ip6tables=1`. |
| `/usr/lib/systemd/system/gerenciador-lxc.service` | `644` | Unidade `systemd` principal do painel. |
| `/usr/lib/systemd/system/lxc.service.d/10-gerenciador-lxc-loop.conf` | `644` | Drop-in garantindo módulos `loop`/`ext4`/`xfs`/`btrfs` antes do `lxc-autostart`. |

---

## 4. Modelo de Segurança

### Autenticação, RBAC e Sessões
- **Senhas**: derivação `scrypt` com salt aleatório por usuário e comparação em tempo constante (executada mesmo quando o usuário não existe ou está desativado, mitigando enumeração e canais laterais de tempo).
- **2FA (TOTP)**: suporte opcional ou exigido por usuário, com códigos de backup de uso único armazenados em hash.
- **Escopo por Contêiner (`allowedContainers`)**: contas restritas só visualizam e operam nos contêineres autorizados; operações globais (UFW, host files, backup do painel, usuários, HTTPS/TLS, pull global de imagens Docker) exigem acesso global.
- **Proteção contra escalação de privilégio**:
  - Arquivos do host (`target === 'host'`) exigem acesso global com permissão `hostTerminal` ou `usersManage`, e caminhos sensíveis (`/etc/gerenciador-lxc`, `/opt/gerenciador-lxc`, `/var/backups/gerenciador-lxc`, `/etc/shadow`, `/etc/sudoers`, etc.) são bloqueados com resolução de links simbólicos (`realpath`).
  - Edição de diretivas críticas do LXC (`lxc.hook.*`, `lxc.cgroup*.devices.*`, `lxc.namespace.share.*`, `apparmor`, `nesting`, `mountEntries`, `customParams`) e bind mounts sensíveis no Docker são restritas/bloqueadas.

### Backup e Criptografia em Streaming
- **Formato `.zip.enc`**: cabeçalho autenticado + blocos independentes de 64 KB cifrados com **AES-256-GCM**, salt aleatório, chave derivada via `scrypt`, nonce derivado por bloco e AAD contendo cabeçalho + índice do bloco + flag de bloco final (impedindo adulteração, reordenação e truncamento).
- **Downloads via Ticket Temporário**: `POST` autenticado emite um ticket aleatório de uso único (validade 60s) para download nativo via `GET`, evitando tokens de sessão na URL.
- **Proteção na Restauração**: limite de sessões simultâneas, validação de offset/tamanho de *chunks*, limite anti-ZIP-bomb (2 GiB de extração em streaming), verificação de `manifest.json` + SHA-256 e bloqueio de links simbólicos na restauração de contêineres.
- **Proteção de Segredos e SSRF**: backups sem senha removem credenciais remotas antes da exportação; destinos HTTP/S3/WebDAV validam protocolo e bloqueiam endereços locais/metadados contra SSRF.

### Firewall em Dupla Camada
- No **host**, o painel cria e mantém na posição `#1` as chains `LXC_PANEL_FWD` (`FORWARD`), `LXC_PANEL_IN` (`INPUT`), `LXC_PANEL_OUT` (`OUTPUT`) e `LXC_PANEL_NAT` (`nat/PREROUTING`), além de `LXC_PANEL_FWD` em `ip6tables`.
- Ao habilitar `br_netfilter` para bridges L2 (`br0`), o painel adiciona ao final de `LXC_PANEL_FWD` uma regra de escape segura (`-i <br> -o <br> -m physdev --physdev-is-bridged -j ACCEPT`) para que contêineres com política `Permitir` nunca percam conectividade caso Docker ou UFW definam `FORWARD` como `DROP`.
- No **namespace do contêiner (`nsenter -t <pid> -n`)**, o painel aplica `LXC_PANEL_IN` (`INPUT`) e `LXC_PANEL_OUT` (`OUTPUT`) em IPv4 e IPv6, sempre preservando `lo`, `ESTABLISHED,RELATED`, respostas DHCP e ICMPv6 Neighbor Discovery.

---

## 5. Resumo das Rotas da API

Todas as rotas sob `/api/*` (exceto `/api/health` e login/setup inicial) exigem autenticação via `Authorization: Bearer <token>` e validação de permissão. Caminhos inexistentes sob `/api/*` retornam HTTP `404` em JSON.

| Grupo | Endpoints Principais |
| --- | --- |
| **Saúde & Auth** | `GET /api/health`, `GET /api/auth/status`, `POST /api/auth/setup`, `POST /api/auth/login`, `POST /api/auth/logout`, `POST /api/auth/change-password`, `POST /api/auth/2fa/*` |
| **Usuários & Sessões** | `GET/POST/PUT/DELETE /api/users`, `GET /api/sessions`, `DELETE /api/sessions/:id`, `PUT /api/sessions/policy` |
| **Contêineres LXC** | `GET/POST /api/containers`, `POST /api/containers/:name/(start\|stop\|restart\|expand-disk\|clone)`, `GET/PUT /api/containers/:name/config`, `DELETE /api/containers/:name`, `GET /api/lxc/overview`, `POST /api/lxc/images/pull` |
| **Docker & Catálogo** | `GET /api/docker/overview`, `POST/DELETE /api/docker/containers`, `POST /api/docker/containers/:name/(start\|stop\|restart)`, `GET /api/docker/catalog/(featured\|search\|tags)`, `GET/POST /api/docker/images/pull-jobs`, `GET/DELETE /api/docker/images/pull-jobs/:id`, `POST /api/docker/images/(pull\|update\|update-all)` |
| **Firewall** | `GET /api/firewall`, `POST/PUT/DELETE /api/firewall/rules`, `PUT /api/firewall/containers/:name/policy`, `POST /api/firewall/sync`, `GET /api/firewall/diagnostics`, `POST /api/firewall/probe`, `GET/POST/PUT/DELETE /api/firewall/ufw/*` |
| **Backup & Restauração** | `GET /api/backup/overview`, `POST /api/backup/download-ticket`, `GET /api/backup/download/:ticket`, `POST /api/backup/restore/upload/*`, `POST /api/backup/restore/execute`, `PUT/POST /api/backup/remote/*`, `PUT/POST /api/backup/schedule/*`, `GET/POST/DELETE /api/backup/containers/*` |
| **Rede & IP Pools** | `GET/PUT/POST /api/network/setup/*`, `GET/POST/PUT/DELETE /api/ip-pools` |
| **Host, Logs & Arquivos** | `GET /api/host/metrics`, `GET /api/logs/stream` (SSE), `GET /api/containers/:name/logs/stream` (SSE), `GET/POST/DELETE /api/files/*`, `GET/POST /api/tls/*` |
| **WebSockets** | `WS /ws/terminal` (terminais interativos LXC, Docker e Host) |
