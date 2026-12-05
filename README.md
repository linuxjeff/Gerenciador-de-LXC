# Gerenciador de LXC

Painel web leve em **Express + React** para gerenciar contêineres LXC em servidores **Debian 13 (trixie)**, incluindo:

- Criação, inicialização, reinício, remoção, expansão de disco e edição completa de parâmetros LXC (`/var/lib/lxc/<nome>/config` e cgroups v2).
- Terminal interativo via WebSocket tanto para os contêineres (`lxc-attach`) quanto para o servidor host.
- Monitoramento de recursos do host (CPU, RAM, swap, discos, interfaces de rede e serviços systemd).
- Transferência de arquivos (upload por streaming com barra de progresso, download, criação de pastas e remoção) para o servidor host e para contêineres.
- Firewall por contêiner (`iptables` em chains dedicadas `LXC_PANEL_FWD` e `LXC_PANEL_NAT`) com políticas padrão Entrada/Saída e redirecionamento de portas (DNAT).
- Autenticação multiusuário com permissões customizáveis, contas restritas a 1 contêiner específico, senhas fortes (>= 8 caracteres), troca obrigatória no primeiro acesso e validade padrão de 30 dias ajustável por usuário.
- Manual do sistema integrado diretamente no painel.
- Anúncio mDNS na rede local como `http://gerenciado-lxc.local/`.

---

## Como gerar o pacote `.deb` pelo GitHub

O repositório já inclui o workflow `.github/workflows/build-deb.yml`.

### Opção 1 — Gerar manualmente (botão no GitHub)
1. Envie o código para o seu repositório no GitHub (branch `main` ou `master`).
2. Abra a aba **Actions** → selecione **Build pacote .deb** → clique em **Run workflow**.
3. Opcionalmente informe a versão desejada (padrão `1.2.0`).
4. Ao finalizar, baixe o arquivo `.deb` na seção **Artifacts** da execução.

> Também é gerado um novo artifact automaticamente a cada `push` nas branches `main` ou `master`.

### Opção 2 — Publicar uma Release com `.deb` pronto para download direto
Crie e envie uma tag no formato `vX.Y.Z`:

```bash
git tag v1.2.0
git push origin v1.2.0
```

O GitHub Actions compila o projeto, gera `gerenciador-lxc_1.2.0_all.deb` e `SHA256SUMS.txt` e publica automaticamente na aba **Releases** do repositório.

---

## Como instalar ou atualizar no servidor Debian 13

Baixe o `.deb` da aba **Releases** (ou **Artifacts**) no seu servidor e execute:

```bash
sudo apt update
sudo apt install ./gerenciador-lxc_1.2.0_all.deb
```

Para reinstalar por cima da **mesma versão** já instalada, adicione `--reinstall`:

```bash
sudo apt install --reinstall ./gerenciador-lxc_1.2.0_all.deb
```

### Compatibilidade ao atualizar por cima de versões anteriores
- **Contêineres LXC (`/var/lib/lxc`)**: intactos, nunca alterados pelo pacote.
- **Configurações (`/etc/default/gerenciador-lxc` e Avahi)**: declarados como `conffiles` e preservados pelo `dpkg`.
- **Usuários (`/etc/gerenciador-lxc/auth.json`)**: preservados e migrados automaticamente de `v1` (`1.0.0`) ou `v2` (`1.1.0`) para `v3` (`1.2.0`) mantendo os logins e senhas existentes (sem quebrar senhas antigas), adicionando validade padrão de 30 dias e permissões de firewall.
- **Firewall (`/etc/gerenciador-lxc/firewall.json`)**: preservado entre atualizações e reaplicado automaticamente no `iptables` ao iniciar o serviço.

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
PKG_VERSION=1.2.0 npm run build:deb
```

O pacote gerado fica em `release/gerenciador-lxc_1.2.0_all.deb`.
