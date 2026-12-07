# Gerenciador de LXC

Painel web leve em **Express + React** para gerenciar contêineres **LXC** e **Docker** em servidores **Debian 13 (trixie)**, incluindo:

- Criação, inicialização, reinício, remoção, expansão de disco e edição completa de parâmetros LXC (`/var/lib/lxc/<nome>/config` e cgroups v2).
- Gestão completa de contêineres Docker: local de dados configurável por contêiner e global (`/etc/docker/daemon.json`), cota/tamanho de disco (volume `loop-volume` ext4 expansível ou `--storage-opt size=`), limites de CPU/RAM/swap/PIDs/BlkIO, portas, mounts, variáveis de ambiente, imagens, logs ao vivo e terminal interativo (`docker exec`).
- Terminal interativo via WebSocket para contêineres LXC (`lxc-attach`), Docker (`docker exec`) e servidor host.
- Monitoramento de recursos do host (CPU, RAM, swap, discos, interfaces de rede e serviços systemd).
- Transferência de arquivos (upload por streaming com barra de progresso, download, criação de pastas e remoção) para o servidor host e para contêineres.
- Firewall por contêiner (`iptables` em chains dedicadas `LXC_PANEL_FWD` e `LXC_PANEL_NAT`) com políticas padrão Entrada/Saída e redirecionamento de portas (DNAT).
- Autenticação multiusuário com permissões customizáveis (LXC, Docker, Firewall, Arquivos, Host e Usuários), contas restritas a 1 contêiner LXC específico, senhas fortes (>= 8 caracteres), troca obrigatória no primeiro acesso e validade padrão de 30 dias ajustável por usuário.
- Manual do sistema integrado diretamente no painel.
- Anúncio mDNS na rede local como `http://gerenciado-lxc.local/`.

---

## Como gerar o pacote `.deb` pelo GitHub (com versionamento automático)

O repositório já inclui o workflow `.github/workflows/build-deb.yml` (usando actions atualizadas para Node.js 24).

### Opção 1 — Automático a cada `push` em `main` / `master`
Basta enviar o commit para `main` ou `master`. O workflow analisa a última tag `vX.Y.Z` (iniciando de `1.3.0` se ainda não houver tags) e incrementa a versão automaticamente conforme o padrão da mensagem de commit:
- **Patch (`1.3.1`, `1.3.2`...)** — padrão para qualquer commit (`fix:`, `chore:`, etc.).
- **Minor (`1.4.0`)** — quando houver commit começando com `feat:`.
- **Major (`2.0.0`)** — quando houver `BREAKING CHANGE:` ou `feat!:`.

Ao finalizar, o pacote `.deb` e o `SHA256SUMS.txt` são anexados nos **Artifacts** e publicados automaticamente como uma nova **Release** (com a tag `vX.Y.Z` criada automaticamente).

### Opção 2 — Gerar manualmente (botão no GitHub)
1. Abra a aba **Actions** → selecione **Build pacote .deb** → clique em **Run workflow**.
2. Escolha o modo de versionamento (`auto`, `patch`, `minor`, `major` ou `custom` informando a versão manualmente) e se deseja publicar a Release.
3. Baixe o `.deb` na aba **Releases** ou em **Artifacts**.

### Opção 3 — Tag manual (`vX.Y.Z`)
Se preferir fixar uma versão específica via git:

```bash
git tag v1.4.0
git push origin v1.4.0
```

O GitHub Actions usa exatamente a versão da tag e publica `gerenciador-lxc_1.4.0_all.deb` e `SHA256SUMS.txt` na aba **Releases**.

---

## Como instalar ou atualizar no servidor Debian 13

Baixe o `.deb` da aba **Releases** (ou **Artifacts**) no seu servidor e execute:

```bash
sudo apt update
sudo apt install ./gerenciador-lxc_1.3.0_all.deb
```

Para reinstalar por cima da **mesma versão** já instalada, adicione `--reinstall`:

```bash
sudo apt install --reinstall ./gerenciador-lxc_1.3.0_all.deb
```

### Compatibilidade ao atualizar por cima de versões anteriores
- **Contêineres LXC (`/var/lib/lxc`)**: intactos, nunca alterados pelo pacote.
- **Docker opcional (`Suggests`)**: o pacote sugere `docker.io | docker-ce` sem exigir como dependência obrigatória — servidores sem Docker atualizam sem nenhum erro, e a aba Docker exibe o comando pronto caso queira instalar depois.
- **Configurações (`/etc/default/gerenciador-lxc` e Avahi)**: declarados como `conffiles` e preservados pelo `dpkg`.
- **Usuários (`/etc/gerenciador-lxc/auth.json`)**: preservados e migrados automaticamente de `v1` (`1.0.0`), `v2` (`1.1.0`) ou `v3` (`1.2.0`) para `v4` (`1.3.0`) mantendo os logins e senhas existentes (sem quebrar senhas antigas), concedendo permissões Docker automaticamente apenas para administradores.
- **Firewall (`/etc/gerenciador-lxc/firewall.json`) e Docker (`/etc/gerenciador-lxc/docker.json`)**: preservados entre atualizações com permissão `600`.

Após instalar, o painel inicia automaticamente na porta `80`:

- `http://gerenciado-lxc.local/` (mDNS na rede local)
- `http://<IP-DO-SERVIDOR>/`

### Personalização no servidor

Edite `/etc/default/gerenciador-lxc` para alterar porta, hostname mDNS, `LXC_SESSION_SECRET` ou definir credenciais fixas por variável de ambiente, e reinicie o serviço:

```bash
sudo nano /etc/default/gerenciador-lxc
sudo systemctl restart gerenciador-lxc
```

---

## Build local do `.deb`

```bash
npm install --legacy-peer-deps
PKG_VERSION=1.3.0 npm run build:deb
```

O pacote gerado fica em `release/gerenciador-lxc_1.3.0_all.deb`.
