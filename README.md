# Gerenciador de LXC

Painel web completo em **Express + React + TypeScript** para administração de servidores **Debian 13 (trixie)** com contêineres **LXC** e **Docker**, firewall de dupla camada, backup criptografado em streaming, terminais web, transferência de arquivos, HTTPS/TLS e descoberta automática por mDNS.

---

## Principais Recursos

### Contêineres LXC e Imagens
- Criação, inicialização, parada, reinício, clonagem, remoção, expansão de disco virtual (`loop` ext4/xfs/btrfs) e edição completa de parâmetros (`/var/lib/lxc/<nome>/config` e cgroups v2).
- Catálogo integrado de distribuições/imagens LXC com cache local e agendamento de atualização.
- Gerenciamento de **Pools de IP** para alocação automática de IPv4 estático na rede local.

### Docker e Catálogo Docker Hub
- Gestão completa de contêineres Docker: diretório de dados configurável por contêiner e global (`/etc/docker/daemon.json`), cota/tamanho de disco (`loop-volume` ext4 expansível ou `--storage-opt size=`), limites de CPU, RAM, swap, PIDs e BlkIO, mapeamento de portas, mounts, variáveis de ambiente e redes LAN (`bridge` / `macvlan`).
- **Catálogo Docker Hub integrado**: busca ao vivo por nome, categorias populares, seleção visual de tags/versões e suporte a registries externos (`ghcr.io`, `lscr.io`, privados).
- **Download de imagens em streaming em segundo plano**: sem timeout curto para imagens grandes, com barra de progresso por camadas em tempo real, cancelamento e retomada da visualização ao recarregar a página.

### Firewall (Servidor UFW + Contêineres LXC)
- **Firewall do Servidor (UFW)**: ativação segura (com proteção para SSH, portas do painel e encaminhamento LXC), políticas padrão, regras numeradas, modelos rápidos e nível de logs.
- **Firewall por Contêiner em Dupla Camada (Host + NetNS)**:
  - **Camada Host**: chains dedicadas (`LXC_PANEL_FWD`, `LXC_PANEL_IN`, `LXC_PANEL_OUT`, `LXC_PANEL_NAT`) sempre mantidas na posição `#1`, com habilitação automática de `br_netfilter` (`bridge-nf-call-iptables` e `bridge-nf-call-ip6tables`) e filtragem por `physdev` (`veth`) — cobrindo tráfego unicast, broadcast (NetBIOS) e multicast (mDNS) em bridges L2 (`br0`).
  - **Camada Namespace do Contêiner (NetNS)**: aplicação automática via `nsenter` diretamente na pilha de rede do contêiner (IPv4 e IPv6), garantindo bloqueio real inclusive em interfaces `macvlan` e em tráfego host ↔ contêiner.
  - **Reconciliação automática**: reaplica regras ao iniciar/reiniciar contêineres, ao recarregar o UFW e periodicamente em segundo plano.
  - **Verificação real no kernel**: painel de diagnóstico com contadores ao vivo de pacotes bloqueados (`DROP`/`REJECT`) e ferramenta de **Teste de Porta (TCP/UDP)** que valida o bloqueio diretamente pelos contadores do kernel.

### Backup e Restauração Profissional
- **Backup do Painel em Streaming (ZIP / ZIP64)**: geração e download nativo via ticket temporário de uso único (60s) em blocos de 64 KB, sem limite de tamanho e com baixo uso de RAM.
- **Criptografia Autenticada em Streaming (`.zip.enc`)**: **AES-256-GCM** em blocos de 64 KB com derivação de chave **scrypt**, protegendo contra adulteração, truncamento e reordenação. Backups sem senha removem automaticamente credenciais salvas de nuvem.
- **Restauração sem limite de tamanho**: envio em *chunks* de 16 MB com progresso em tempo real, retomada automática, descompactação em *staging* isolado, validação de integridade (`manifest.json` + SHA-256 + assinatura de anexos) e troca atômica com reversão automática.
- **Destinos Remotos e Agendador 24/7**: suporte a **S3** (AWS S3, Cloudflare R2, Backblaze B2, MinIO, Wasabi, GCS com SigV4 e Multipart Upload), **WebDAV / NAS**, **Pasta de Rede / Disco Externo** e **HTTP/HTTPS (PUT/POST)**, com retenção automática, cópias locais no servidor, restauração em 1 clique e histórico de execuções.
- **Backup e Clonagem de Contêineres (LXC e Docker)**: exportação, listagem, download, exclusão e restauração completa de contêineres LXC e Docker (incluindo imagem, metadados e volumes).

### Rede, Monitoramento, Acesso e Segurança
- **Provisionamento de Rede do Host**: assistente para configurar placas físicas, bridges Linux (`br0`), `macvlan` (com shim opcional no host) e validação automatizada com rollback seguro (`gerenciador-lxc-network`).
- **Monitoramento e Logs**: uso em tempo real de CPU, RAM, swap, discos, interfaces de rede, serviços `systemd`, logs ao vivo de contêineres e auditoria do sistema (SSE com reconexão automática).
- **Terminal Web e Transferência de Arquivos**: terminais interativos via WebSocket (`xterm.js`) para LXC (`lxc-attach`), Docker (`docker exec`) e servidor host; gerenciador de arquivos com upload em streaming, download e proteção de diretórios sensíveis do sistema.
- **Autenticação, RBAC e 2FA**: múltiplas contas com permissões granulares, contas restritas a contêineres específicos, autenticação em dois fatores (**TOTP + códigos de recuperação**), políticas de expiração de senha e gestão de sessões ativas.
- **HTTPS / TLS e mDNS**: geração de certificado autoassinado ou importação de certificado próprio diretamente pela interface, além de anúncio mDNS na rede local (`gerenciador-lxc.local`).

---

## Documentação Completa

- **[Arquitetura e Referência Técnica](docs/ARQUITETURA.md)**: estrutura do código, serviços internos, arquivos persistidos no Debian 13, modelo de segurança e mapa completo das APIs REST/WebSocket.
- **[Guia de Uso e Operação](docs/GUIA-DE-USO.md)**: passo a passo de primeiro acesso, gerenciamento de contêineres LXC/Docker, firewall, backup/restauração, rede, HTTPS/TLS e solução de problemas (*troubleshooting*).

---

## Instalação e Atualização no Debian 13 (`.deb`)

### Requisitos do Servidor
- **Debian 13 (trixie)** (ou derivado compatível) com acesso `root`/`sudo`.
- **Node.js >= 20** (instalado automaticamente como dependência pelo `apt`).
- **Docker opcional**: sugerido via `Suggests` (`docker.io | docker-ce`), sem impedir a instalação em servidores apenas LXC.

### Instalar ou atualizar

Baixe o arquivo `.deb` na aba **Releases** (ou **Artifacts**) do repositório e execute:

```bash
sudo apt update
sudo apt install ./gerenciador-lxc_1.3.0_all.deb
```

Para reinstalar por cima da **mesma versão** já instalada:

```bash
sudo apt install --reinstall ./gerenciador-lxc_1.3.0_all.deb
```

Após a instalação, o serviço `gerenciador-lxc.service` inicia automaticamente na porta `80` (ou `443` se o HTTPS estiver ativado):

- `http://gerenciador-lxc.local/` (via mDNS na rede local)
- `http://<IP-DO-SERVIDOR>/`

### Preservação de Dados em Atualizações
Atualizar ou reinstalar o pacote por cima de uma versão anterior preserva integralmente:
- **Contêineres LXC (`/var/lib/lxc`)** e **Docker (`/var/lib/docker`)** — nunca modificados pelo pacote.
- **Configurações do serviço** (`/etc/default/gerenciador-lxc` e `/etc/avahi/services/gerenciador-lxc.service`) — declarados como `conffiles` do `dpkg`.
- **Estado do painel** (`/etc/gerenciador-lxc/*.json` e `/etc/gerenciador-lxc/tls/`) — usuários (com migração automática de esquema), sessões, regras de firewall, pools de IP, configurações de rede, Docker e backup, mantidos com permissão `600`/`700`.
- **Cópias de backup** (`/var/backups/gerenciador-lxc/`).

---

## Configuração do Servidor

Edite `/etc/default/gerenciador-lxc` para ajustar portas, hostname mDNS ou chaves de segurança e reinicie o serviço:

```bash
sudo nano /etc/default/gerenciador-lxc
sudo systemctl restart gerenciador-lxc
```

Principais variáveis suportadas:

| Variável | Padrão | Descrição |
| --- | --- | --- |
| `LXC_PANEL_PORT` | `80` | Porta HTTP do painel em produção. |
| `LXC_HTTPS_PORT` | `443` | Porta HTTPS quando TLS está habilitado. |
| `LXC_TLS_DIR` | `/etc/gerenciador-lxc/tls` | Diretório dos certificados e configuração TLS. |
| `LXC_MDNS_HOSTNAME` | `gerenciador-lxc.local` | Hostname anunciado via Avahi/mDNS na LAN. |
| `LXC_BACKUP_DIR` | `/var/backups/gerenciador-lxc` | Pasta padrão das cópias locais e backups de contêineres. |
| `LXC_BACKUP_KEY` | *(gerada automaticamente)* | Chave opcional (`>= 16` caracteres) para criptografar em repouso credenciais de nuvem e senha padrão de backup. |
| `LXC_SESSION_SECRET` | *(gerada automaticamente)* | Chave opcional (`>= 16` caracteres) para manter sessões web válidas após reinicializações. |
| `LXC_ADMIN_USER` / `LXC_ADMIN_PASSWORD` | *(configurado na 1ª tela)* | Credenciais opcionais fixas por variável de ambiente. |

---

## Desenvolvimento Local e Build do `.deb`

### Executar em modo desenvolvimento (preview/sandbox)

Em máquinas sem `lxc`/`iptables` (ou sem `root`), o painel opera automaticamente em modo sandbox seguro para desenvolvimento da interface:

```bash
npm install
npm run dev
```

O servidor inicia em `http://localhost:3000`.

### Verificar tipagem e build de produção

```bash
npm run lint
npm run build
```

### Gerar o pacote `.deb` localmente

```bash
npm install --legacy-peer-deps
PKG_VERSION=1.3.0 npm run build:deb
```

O script `packaging/deb/build-deb.mjs` compila o frontend (Vite), empacota o servidor Express em ESM (`server.mjs` via `esbuild`), copia apenas as dependências mínimas de produção, **executa um teste de inicialização isolada em `/tmp` validando `/api/health -> 200`** e gera `release/gerenciador-lxc_1.3.0_all.deb`.

---

## Geração Automática de Releases pelo GitHub Actions

O workflow `.github/workflows/build-deb.yml` (Node.js 24) compila, testa a instalação em containers Debian/Ubuntu e publica o `.deb` + `SHA256SUMS.txt`:

1. **Automático em `push` para `main` / `master`**: incrementa a versão com base na última tag `vX.Y.Z` (`fix:`/`chore:` → patch, `feat:` → minor, `feat!:`/`BREAKING CHANGE:` → major).
2. **Manual (`Run workflow`)**: em **Actions → Build pacote .deb**, escolha `auto`, `patch`, `minor`, `major` ou `custom`.
3. **Por tag Git**:
   ```bash
   git tag v1.4.0
   git push origin v1.4.0
   ```
