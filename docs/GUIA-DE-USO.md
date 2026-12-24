# Guia de Uso e Operação — Gerenciador de LXC

Este guia prático cobre o uso diário do **Gerenciador de LXC** em produção no Debian 13, desde o primeiro acesso até firewall, backups criptografados e solução de problemas.

---

## 1. Primeiro Acesso e Gestão de Usuários

1. Após instalar o `.deb`, acesse `http://gerenciador-lxc.local/` ou `http://<IP-DO-SERVIDOR>/`.
2. Na tela inicial, crie a conta de administrador principal (usuário e senha forte com no mínimo 8 caracteres).
3. **Recomendado**: clique no seu perfil na barra lateral para ativar o **2FA (Autenticação em Dois Fatores)** com aplicativo autenticador e guarde os códigos de recuperação.
4. Na aba **Usuários**, você pode criar operadores com permissões granulares (LXC, Docker, Firewall, Arquivos, Monitoramento, Terminal do Host) e, se desejar, **restringir uma conta a contêineres LXC específicos**.

---

## 2. Gerenciamento de Contêineres LXC e Imagens

### Criar e configurar contêineres
1. Em **Contêineres**, clique em **Novo Contêiner**.
2. Escolha a distribuição/versão (baixada do catálogo LXC ou do cache local), limites de CPU/RAM, tamanho de disco (arquivo `loop` ext4/xfs/btrfs expansível) e configuração de rede:
   - **Bridge (`veth` → `br0`)**: recomendado na maioria dos cenários; permite firewall em dupla camada, comunicação direta com o host e descoberta na LAN.
   - **Macvlan**: entrega a interface diretamente na placa física; o firewall do painel ainda protege o contêiner via namespace interno (`NetNS`).
3. Use o botão de edição do contêiner para ajustar limites cgroups v2, autostart no boot, parâmetros de rede ou expandir o disco virtual sem perder dados.

### Pools de IP e Rede do Host
- Na aba **Servidor**, utilize o painel de **Configuração de Rede** para inspecionar placas físicas, criar/ajustar bridges (`br0`) e validar conectividade (com rollback automático em caso de falha).
- Cadastre **Pools de IP** para que o painel sugira e reserve endereços IPv4 livres automaticamente ao criar novos contêineres.

---

## 3. Docker e Catálogo Docker Hub

1. Se o Docker ainda não estiver instalado no Debian 13, a aba **Docker** exibe o comando pronto de instalação (`sudo apt install docker.io`).
2. Para baixar imagens sem erro de nome de repositório, abra a aba **Imagens** (ou o card **Catálogo Docker Hub** dentro de **Docker**):
   - Pesquise pelo nome do aplicativo (ex.: `jellyfin`, `postgres`, `nginx`, `portainer`).
   - Clique na imagem para expandir e escolher a versão (`tag`) desejada — ex.: `jellyfin/jellyfin:latest`.
   - Clique em **Baixar**. O download roda em segundo plano no servidor com barra de progresso por camadas em tempo real e botão **Cancelar**. Você pode navegar por outras abas ou atualizar a página sem interromper o download.
3. Ao criar um contêiner Docker, defina o diretório de dados persistentes, cota opcional de disco, portas publicadas, variáveis de ambiente, limites de recursos e rede (`bridge` ou `macvlan`).

---

## 4. Firewall (UFW do Servidor + Firewall de Contêineres)

A aba **Firewall** possui dois modos independentes:

### 4.1 Firewall do Servidor (UFW)
- Controla o tráfego destinado ao próprio servidor Debian 13.
- Ao clicar em **Ativar UFW**, o painel oferece proteção automática para manter **SSH (22)**, as **portas HTTP/HTTPS do painel** e o **encaminhamento de contêineres** liberados, evitando perda de acesso.

### 4.2 Firewall por Contêiner LXC (Dupla Camada)
1. Selecione o contêiner desejado na faixa superior.
2. Defina a **Política Padrão** de **Entrada** (`Permitir` ou `Bloquear`) e **Saída** (`Permitir` ou `Bloquear`).
   - Conexões já estabelecidas (`ESTABLISHED,RELATED`), loopback (`lo`), respostas DHCP e Neighbor Discovery IPv6 são sempre preservados automaticamente.
3. Cadastre regras explícitas de **Entrada (`IN`)**, **Saída (`OUT`)** ou **Redirecionamento de Porta (`FORWARD` / DNAT)**.
4. **Como confirmar que o bloqueio está funcionando de verdade**:
   - Na seção **Verificação real no kernel** (logo abaixo da tabela de regras), confira se o selo indica **Bloqueio ativo (Host + NetNS)**, se `br_netfilter` está ativo e acompanhe o contador real de **Pacotes bloqueados (`DROP`/`REJECT`)**.
   - Use o formulário **Testar porta agora**: escolha o protocolo (`TCP` ou `UDP`) e a porta (ex.: `UDP 5353`, `TCP 80`, `TCP 445`) e clique em **Testar porta agora**. O painel compara os contadores do kernel antes e depois do teste e informa se os pacotes foram efetivamente barrados ou permitidos.

> **Nota sobre mDNS (porta `UDP 5353`)**: com **Entrada = Bloquear** (sem liberar `UDP 5353`), consultas mDNS vindas da rede (IPv4 `224.0.0.251` e IPv6 `ff02::fb`) são descartadas. Porém, se **Saída = Permitir**, anúncios mDNS iniciados pelo próprio contêiner ainda podem sair; se quiser impedir também esses anúncios, clique no botão **+ Bloquear também anúncios mDNS de saída (OUT UDP 5353)** exibido no aviso do diagnóstico.

---

## 5. Backup e Restauração

A aba **Backup** reúne a proteção completa do painel e dos contêineres:

### 5.1 Backup Manual do Painel (Salvar e Restaurar)
- **Baixar Backup**: exporta configurações, usuários, regras de firewall, pools de IP, certificados TLS e estado do painel em fluxo contínuo (`.zip` ou criptografado `.zip.enc` com AES-256-GCM + scrypt).
  - Backups protegidos por senha preservam também as credenciais de destinos remotos.
  - Backups sem senha removem automaticamente chaves/senhas de nuvem do arquivo exportado.
- **Restaurar Backup**: envie arquivos de qualquer tamanho (envio automático em blocos de 16 MB com retomada). Se o arquivo for `.zip.enc`, o campo de senha aparece automaticamente — em caso de senha incorreta, você pode tentar novamente sem precisar reenviar o arquivo. Você também pode escolher manter ou substituir os usuários atuais (garantindo sempre pelo menos 1 administrador ativo).

### 5.2 Nuvem e Outro Servidor
Configure um destino persistido com **Testar conexão**, **Salvar destino**, **Enviar backup agora** e limpeza automática por retenção:
- **S3 Compatível** (AWS S3, Cloudflare R2, Backblaze B2, MinIO, Wasabi, GCS) com suporte a *Multipart Upload*.
- **WebDAV / NAS** (Nextcloud, OwnCloud, Synology, Storage Box).
- **Pasta de Rede / Disco Externo** (ex.: `/mnt/backups`) com gravação temporária e renomeação atômica.
- **Servidor HTTP/HTTPS** (`PUT`/`POST` com `Authorization: Bearer`).

### 5.3 Backup Programado e Cópias Locais
- Ative o agendador 24/7 no servidor com frequência **Diária**, **Semanal** ou **Por intervalo (horas)**.
- Defina uma **senha padrão de criptografia** para proteger todos os backups programados e envios para nuvem.
- Mantenha as últimas `N` cópias locais em `/var/backups/gerenciador-lxc` com ações de **Baixar**, **Restaurar em 1 clique**, **Excluir** e **Histórico de execuções**.

### 5.4 Backup e Clonagem de Contêineres (LXC e Docker)
- Crie backups completos de contêineres LXC ou Docker (incluindo imagem, configuração e volumes), acompanhe na lista dedicada, baixe o arquivo ou restaure com novo nome/sobrescrita.

---

## 6. HTTPS / TLS e mDNS

- Na aba **HTTPS / TLS**, você pode gerar um certificado autoassinado em 1 clique ou colar seu próprio certificado + chave privada (ex.: Let's Encrypt ou CA interna) e ativar o modo HTTPS na porta `443` (desativando HTTP comum automaticamente se desejar).
- O endereço mDNS padrão `gerenciador-lxc.local` é anunciado pelo `avahi-daemon`. Para alterar o nome, edite `LXC_MDNS_HOSTNAME` em `/etc/default/gerenciador-lxc` e atualize `/etc/avahi/services/gerenciador-lxc.service`.

---

## 7. Solução de Problemas (Troubleshooting)

### O serviço do painel não sobe após instalar ou atualizar
Verifique os logs detalhados do `systemd`:
```bash
sudo systemctl status gerenciador-lxc --no-pager
sudo journalctl -u gerenciador-lxc -n 80 --no-pager
```

### Confirmar regras de firewall diretamente no terminal do Debian 13
```bash
# Regras no host (IPv4) e contadores de pacotes bloqueados
sudo iptables -L FORWARD -n -v --line-numbers
sudo iptables -L LXC_PANEL_FWD -n -v -x
sudo iptables -L LXC_PANEL_OUT -n -v -x

# Status da filtragem em bridge
sysctl net.bridge.bridge-nf-call-iptables net.bridge.bridge-nf-call-ip6tables

# Regras dentro do namespace de um contêiner específico
PID=$(sudo lxc-info -n samba-server -pH)
sudo nsenter -t "$PID" -n -- iptables -L LXC_PANEL_IN -n -v -x
sudo nsenter -t "$PID" -n -- ip6tables -L LXC_PANEL_IN -n -v -x
```

### Falha ao baixar imagens grandes do Docker Hub
- Verifique espaço livre no diretório do Docker: `df -h /var/lib/docker`.
- Caso o Docker Hub retorne limite de requisições (`toomanyrequests`), autentique no servidor com `sudo docker login`.
- Como o Docker reutiliza camadas já baixadas em cache, basta clicar novamente em **Baixar** se houver queda de internet.

### Verificar resolução mDNS na rede local
```bash
sudo systemctl status avahi-daemon --no-pager
avahi-resolve -n gerenciador-lxc.local
```
