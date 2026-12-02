# Gerenciador de LXC

Painel web leve em **Express + React** para gerenciar contêineres LXC em servidores **Debian 13 (trixie)**, incluindo:

- Criação, inicialização, reinício, remoção, expansão de disco e edição completa de parâmetros LXC (`/var/lib/lxc/<nome>/config` e cgroups v2).
- Terminal interativo via WebSocket tanto para os contêineres (`lxc-attach`) quanto para o servidor host.
- Monitoramento de recursos do host (CPU, RAM, swap, discos, interfaces de rede e serviços systemd).
- Transferência de arquivos (upload por streaming com barra de progresso, download, criação de pastas e remoção) para o servidor host e para contêineres.
- Autenticação por usuário e senha com hash `scrypt`.
- Anúncio mDNS na rede local como `http://gerenciado-lxc.local/`.

---

## Como gerar o pacote `.deb` pelo GitHub

O repositório já inclui o workflow `.github/workflows/build-deb.yml`.

### Opção 1 — Gerar manualmente (botão no GitHub)
1. Envie o código para o seu repositório no GitHub (branch `main` ou `master`).
2. Abra a aba **Actions** → selecione **Build pacote .deb** → clique em **Run workflow**.
3. Opcionalmente informe a versão desejada (padrão `1.0.0`).
4. Ao finalizar, baixe o arquivo `.deb` na seção **Artifacts** da execução.

> Também é gerado um novo artifact automaticamente a cada `push` nas branches `main` ou `master`.

### Opção 2 — Publicar uma Release com `.deb` pronto para download direto
Crie e envie uma tag no formato `vX.Y.Z`:

```bash
git tag v1.0.0
git push origin v1.0.0
```

O GitHub Actions compila o projeto, gera `gerenciador-lxc_1.0.0_all.deb` e `SHA256SUMS.txt` e publica automaticamente na aba **Releases** do repositório.

---

## Como instalar no servidor Debian 13

Baixe o `.deb` da aba **Releases** (ou **Artifacts**) no seu servidor e execute:

```bash
sudo apt update
sudo apt install ./gerenciador-lxc_1.0.0_all.deb
```

O pacote instala todas as dependências (`nodejs`, `lxc`, `lxc-templates`, `bridge-utils`, `python3`, `avahi-daemon`, `avahi-utils`, `libnss-mdns`, etc.), configura o serviço `systemd` e inicia o painel na porta `80`:

- `http://gerenciado-lxc.local/` (mDNS na rede local)
- `http://<IP-DO-SERVIDOR>/`

No primeiro acesso pelo navegador, crie o usuário e a senha de administrador.

### Personalização no servidor

Edite `/etc/default/gerenciador-lxc` para alterar porta, hostname mDNS ou definir credenciais fixas por variável de ambiente, e reinicie o serviço:

```bash
sudo nano /etc/default/gerenciador-lxc
sudo systemctl restart gerenciador-lxc
```

---

## Build local do `.deb`

```bash
npm install --legacy-peer-deps
PKG_VERSION=1.0.0 npm run build:deb
```

O pacote gerado fica em `release/gerenciador-lxc_1.0.0_all.deb`.
