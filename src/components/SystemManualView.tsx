import { BookOpen, Check, Copy, Search } from 'lucide-react';
import { useMemo, useState } from 'react';
import { copyToClipboard } from '../utils/clipboard.ts';
import { PERMISSION_GROUPS } from '../utils/permissions.ts';

interface ManualCommand {
  label: string;
  command: string;
}

interface ManualSection {
  id: string;
  index: string;
  title: string;
  summary: string;
  paragraphs: string[];
  bulletPoints?: Array<{ term: string; detail: string }>;
  commands?: ManualCommand[];
}

const MANUAL_SECTIONS: readonly ManualSection[] = [
  {
    id: 'visao-geral',
    index: '01.',
    title: 'Visão Geral e Arquitetura',
    summary:
      'Como o Gerenciador de LXC opera no servidor Debian 13 (trixie) com baixo consumo de memória e CPU.',
    paragraphs: [
      'O painel roda como serviço systemd nativo (gerenciador-lxc.service) em Node.js na porta 80, comunicando-se diretamente com os utilitários LXC do host sem banco de dados pesado ou agentes externos. Isso mantém o uso de memória na faixa de 60 a 120 MB — adequado para servidores compactos como AMD C-60 com 4 GB de RAM.',
      'Após instalado pelo pacote .deb, o painel fica acessível na rede local pelo endereço mDNS http://gerenciador-lxc.local/ ou diretamente pelo IP do servidor.',
    ],
    bulletPoints: [
      {
        term: 'Diretório da aplicação',
        detail: '/opt/gerenciador-lxc (substituído automaticamente nas atualizações).',
      },
      {
        term: 'Configuração de ambiente',
        detail: '/etc/default/gerenciador-lxc (preservado entre atualizações via conffiles).',
      },
      {
        term: 'Base de usuários e permissões',
        detail: '/etc/gerenciador-lxc/auth.json (permissão 0600, preservado e migrado automaticamente).',
      },
      {
        term: 'Regras de firewall',
        detail: '/etc/gerenciador-lxc/firewall.json (permissão 0600, reaplicado automaticamente no iptables ao iniciar o serviço).',
      },
      {
        term: 'Metadados e configuração Docker',
        detail: '/etc/gerenciador-lxc/docker.json (permissão 0600) e /etc/docker/daemon.json (preservado entre atualizações).',
      },
      {
        term: 'Contêineres LXC',
        detail: '/var/lib/lxc/<nome>/ (nunca modificados ou apagados pela reinstalação do painel).',
      },
      {
        term: 'Logs detalhados e diagnóstico (aba Logs)',
        detail:
          'Registra comandos LXC/Docker, stdout/stderr e eventos HTTP em /var/log/gerenciador-lxc/panel.jsonl (com limite rotativo) e permite copiar ou baixar um relatório completo de diagnóstico LXC em 1 clique.',
      },
    ],
  },
  {
    id: 'conteineres',
    index: '02.',
    title: 'Contêineres LXC',
    summary:
      'Criação, operação diária, edição completa de parâmetros, expansão de disco, logs ao vivo e terminal interativo.',
    paragraphs: [
      'Na aba Contêineres você acompanha o estado de todos os contêineres (Em execução, Parado ou Pausado), endereço IPv4 na bridge, sistema de arquivos e limites de CPU, RAM e swap.',
      'O editor de parâmetros lê e grava diretamente /var/lib/lxc/<nome>/config, incluindo limites cgroups v2, bridge/rede estática, montagens, variáveis de ambiente e diretivas lxc.* customizadas.',
    ],
    bulletPoints: [
      {
        term: 'Terminal interativo',
        detail:
          'Conecta uma sessão PTY via lxc-attach diretamente no navegador. Requer que o contêiner esteja em execução.',
      },
      {
        term: 'Logs ao vivo',
        detail:
          'Transmite logs de console e journal em tempo real (SSE) sem recarregar a página.',
      },
      {
        term: 'Expansão de disco',
        detail:
          'Disponível para discos baseados em imagem loop, LVM, Btrfs ou ZFS (contêineres em modo dir usam o espaço livre do disco raiz do host).',
      },
      {
        term: 'Cache e atualização de imagens (aba Imagens)',
        detail:
          'Permite baixar e atualizar antecipadamente templates LXC (/var/cache/lxc/download) e imagens Docker. Ao criar um contêiner com uma imagem já presente em cache, o download da internet é pulado automaticamente.',
      },
    ],
  },
  {
    id: 'conteineres-docker',
    index: '03.',
    title: 'Contêineres Docker (Opcional e Configurável)',
    summary:
      'Gestão completa de contêineres Docker, imagens, local de dados persistentes, cota/expansão de disco e limites de recursos.',
    paragraphs: [
      'A aba Docker integra o gerenciamento de contêineres Docker com o mesmo nível de controle dos contêineres LXC: limites de CPU (--cpus, --cpu-shares, --cpuset-cpus), RAM (--memory), Swap (--memory-swap), PIDs (--pids-limit), peso de I/O (--blkio-weight), portas, volumes, logs ao vivo (SSE) e terminal interativo (docker exec -it).',
      'O Docker é mantido como dependência opcional (Suggests) no pacote .deb para não sobrecarregar servidores leves caso você não utilize Docker. Se o daemon não estiver instalado, a aba exibe o comando de instalação sem gerar erros no sistema.',
    ],
    bulletPoints: [
      {
        term: 'Local de dados configurável (data-root e volumes)',
        detail:
          'Na sub-aba Armazenamento e Daemon você pode apontar o data-root global (/etc/docker/daemon.json) e a pasta base padrão (ex.: /srv/docker/containers ou um HD secundário em /mnt/dados) e ainda escolher uma pasta individual por contêiner.',
      },
      {
        term: 'Cota e expansão de disco por contêiner',
        detail:
          'Suporta cota real via Volume Loop ext4 (funciona em qualquer sistema de arquivos Debian e permite expandir o disco posteriormente sem perder dados) ou via --storage-opt size= quando o servidor usa XFS com pquota, Btrfs ou ZFS.',
      },
      {
        term: 'Monitoramento sob demanda (baixo consumo)',
        detail:
          'O painel consulta docker stats apenas quando a aba Docker está aberta ou atualizada, mantendo o consumo de CPU próximo de zero em segundo plano (ideal para AMD C-60).',
      },
    ],
    commands: [
      {
        label: 'Instalar Docker opcionalmente no Debian 13',
        command:
          'sudo apt update && sudo apt install -y docker.io docker-compose-v2 && sudo systemctl enable --now docker',
      },
    ],
  },
  {
    id: 'firewall-conteineres',
    index: '04.',
    title: 'Firewall de Contêineres (iptables)',
    summary:
      'Políticas padrão por contêiner, liberação/bloqueio de portas e redirecionamento DNAT do host sem interferir nas demais regras do Debian.',
    paragraphs: [
      'A aba Firewall permite definir políticas padrão de Entrada e Saída (Permitir ou Bloquear) para cada contêiner individualmente, além de regras específicas por porta, protocolo (TCP, UDP, ICMP ou Todos), origem/destino CIDR e redirecionamento de portas do servidor host para o IP do contêiner (DNAT).',
      'O painel gerencia exclusivamente duas chains próprias no iptables (LXC_PANEL_FWD na tabela filter e LXC_PANEL_NAT na tabela nat), mantendo sempre conntrack ESTABLISHED,RELATED no topo para não derrubar respostas de conexões ativas. As regras são salvas em /etc/gerenciador-lxc/firewall.json e reaplicadas automaticamente quando o serviço inicia.',
    ],
    bulletPoints: [
      {
        term: 'Política Padrão (Entrada / Saída)',
        detail:
          'Permite fechar todo o tráfego de entrada de um contêiner (DROP) e liberar apenas as portas necessárias (ex: 80, 443 ou 22).',
      },
      {
        term: 'Redirecionamento (DNAT)',
        detail:
          'Publica uma porta do servidor host diretamente em uma porta do contêiner (ex: Host :8080 -> Contêiner :80) já liberando o tráfego correspondente no FORWARD.',
      },
      {
        term: 'Regras sincronizadas no boot',
        detail:
          'Ao reiniciar o Debian ou atualizar o pacote .deb, o serviço recarrega /etc/gerenciador-lxc/firewall.json e aplica as chains automaticamente.',
      },
    ],
    commands: [
      {
        label: 'Inspecionar as chains gerenciadas pelo painel no servidor',
        command: 'sudo iptables -L LXC_PANEL_FWD -n -v && sudo iptables -t nat -L LXC_PANEL_NAT -n -v',
      },
    ],
  },
  {
    id: 'servidor-host',
    index: '05.',
    title: 'Servidor Host e Monitoramento',
    summary:
      'Acompanhamento de hardware em tempo real e acesso direto ao terminal do Debian.',
    paragraphs: [
      'A aba Servidor coleta métricas diretas do kernel Linux (/proc e /sys): uso percentual e histórico de CPU, memória RAM, swap, partições montadas, tráfego RX/TX das interfaces de rede e estado dos serviços systemd críticos (gerenciador-lxc, lxc, avahi-daemon e ssh).',
      'Você pode ajustar o intervalo de atualização (2s, 5s, 10s ou Pausado) para economizar ciclos de CPU em máquinas de baixo consumo.',
    ],
    bulletPoints: [
      {
        term: 'Terminal do Host',
        detail:
          'Abre um shell PTY direto no servidor Debian. Por envolver acesso privilegiado ao host, esta função possui permissão dedicada (Terminal do servidor host).',
      },
      {
        term: 'Acesso SSH tradicional',
        detail:
          'O comando ssh root@<IP> fica pronto para cópia no cabeçalho do terminal caso prefira usar um cliente externo.',
      },
    ],
  },
  {
    id: 'arquivos',
    index: '06.',
    title: 'Transferência de Arquivos',
    summary:
      'Envio e download de arquivos via streaming para o servidor host ou dentro de contêineres LXC.',
    paragraphs: [
      'A aba Arquivos grava os uploads diretamente em disco por streaming com controle de backpressure, evitando carregar arquivos grandes na memória RAM. O limite padrão é de 512 MB por arquivo.',
      'Para contêineres em execução, a escrita e leitura acontecem dentro do namespace do contêiner. Para contêineres parados com armazenamento em diretório (dir), o painel acessa diretamente o rootfs; em volumes loop/LVM parados, basta iniciar o contêiner com um clique.',
    ],
    bulletPoints: [
      {
        term: 'Envio múltiplo',
        detail: 'Arraste vários arquivos para a área de upload ou use o botão Enviar arquivos.',
      },
      {
        term: 'Separação Leitura vs Escrita e Escopo',
        detail:
          'Contas com apenas "Navegar e baixar arquivos" não podem enviar ou apagar itens. Usuários restritos a 1 contêiner acessam somente os arquivos daquele contêiner (acesso ao host fica bloqueado).',
      },
    ],
  },
  {
    id: 'usuarios-permissoes',
    index: '07.',
    title: 'Usuários, Escopo Único e Política de Senha',
    summary:
      'Controle granular de acesso por conta, usuários dedicados a 1 contêiner, senhas fortes obrigatórias e validade configurável.',
    paragraphs: [
      'Na aba Usuários, administradores podem criar contas individuais e escolher entre perfis rápidos (Administrador total, Dono de 1 Contêiner, Operador LXC & Docker, Suporte / Diagnóstico, Somente leitura) ou marcar livremente qualquer combinação das 18 permissões disponíveis.',
      'Também é possível vincular uma conta a um único contêiner específico: nesse modo, o usuário pode gerenciar totalmente aquele contêiner (iniciar/parar, editar parâmetros, logs, terminal, arquivos e firewall) sem enxergar ou interferir em outros contêineres nem no servidor host.',
    ],
    bulletPoints: [
      {
        term: 'Troca obrigatória no primeiro acesso',
        detail:
          'Por padrão, todo usuário criado (ou cuja senha é redefinida pelo admin) precisa definir uma nova senha pessoal no próximo login antes de liberar o painel.',
      },
      {
        term: 'Senha forte obrigatória (mín. 8 caracteres)',
        detail:
          'Todas as novas senhas exigem no mínimo 8 caracteres contendo letra maiúscula, letra minúscula, número e símbolo especial.',
      },
      {
        term: 'Validade da senha (30 dias por padrão)',
        detail:
          'Cada conta nasce com validade padrão de 30 dias, mas o administrador pode ajustar individualmente por usuário (ex: 15, 60, 90 dias ou 0 para nunca expirar).',
      },
      {
        term: 'Modo híbrido com variável de ambiente',
        detail:
          'Se LXC_ADMIN_PASSWORD estiver definido em /etc/default/gerenciador-lxc, essa conta atua como superadministrador fixo, mas você ainda pode criar e gerenciar usuários adicionais normalmente pelo painel.',
      },
    ],
  },
  {
    id: 'mdns-rede',
    index: '08.',
    title: 'Rede Local e mDNS (gerenciador-lxc.local)',
    summary:
      'Acesso simplificado pelo nome local sem precisar memorizar o endereço IP do servidor.',
    paragraphs: [
      'O pacote .deb instala e habilita avahi-daemon, avahi-utils e libnss-mdns, publicando o serviço HTTP em http://gerenciador-lxc.local/ automaticamente na mesma sub-rede local (UDP porta 5353).',
      'Windows 10/11, macOS, Linux (com avahi/nss-mdns), iOS e Android modernos resolvem nomes .local nativamente. Se quiser personalizar o hostname mDNS, edite /etc/default/gerenciador-lxc e /etc/avahi/services/gerenciador-lxc.service.',
    ],
    commands: [
      {
        label: 'Testar resolução mDNS na rede local',
        command: 'avahi-resolve -n gerenciador-lxc.local',
      },
      {
        label: 'Verificar se o serviço Avahi está ativo',
        command: 'sudo systemctl status avahi-daemon --no-pager',
      },
    ],
  },
  {
    id: 'atualizacao-reinstalacao',
    index: '09.',
    title: 'Atualização e Reinstalação do Pacote .deb',
    summary:
      'Impacto de instalar novas versões por cima de versões anteriores e como atualizar sem erros.',
    paragraphs: [
      'Reinstalar ou atualizar o pacote .deb por cima de uma instalação existente é seguro e não apaga seus contêineres LXC, contêineres Docker, contas ou regras de firewall. Durante o upgrade, o dpkg substitui apenas os arquivos da aplicação em /opt/gerenciador-lxc, preserva /etc/default/gerenciador-lxc e /etc/avahi/services/gerenciador-lxc.service (conffiles), mantém /etc/gerenciador-lxc/auth.json, firewall.json e docker.json intactos e reinicia o serviço automaticamente.',
      'Ao atualizar das versões 1.0.0, 1.1.0 ou 1.2.0 para a 1.3.0, o arquivo /etc/gerenciador-lxc/auth.json é migrado automaticamente para o esquema v4 mantendo todos os usuários, senhas existentes e permissões preservadas, liberando as permissões Docker automaticamente para administradores (e mantendo usuários comuns restritos até liberação manual). O Docker permanece opcional (Suggests), portanto servidores sem Docker instalado atualizam sem qualquer erro.',
    ],
    bulletPoints: [
      {
        term: 'Nova versão (ex: 1.0.0 / 1.1.0 / 1.2.0 -> 1.3.0)',
        detail:
          'Use sudo apt install ./gerenciador-lxc_1.3.0_all.deb. O apt reconhece o upgrade automaticamente.',
      },
      {
        term: 'Mesma versão (reinstalação forçada)',
        detail:
          'Se o número de versão for idêntico ao já instalado, o apt avisa que já está na versão mais recente. Nesse caso adicione --reinstall.',
      },
      {
        term: 'Sessões abertas no navegador',
        detail:
          'Ao reiniciar o serviço após a atualização, as abas abertas pedem login novamente (a menos que LXC_SESSION_SECRET esteja fixado em /etc/default/gerenciador-lxc).',
      },
      {
        term: 'Downgrade (voltar para versão anterior)',
        detail:
          'Faça backup de /etc/gerenciador-lxc antes de testar downgrades, pois versões antigas não reconhecem os novos campos do esquema v4 ou docker.json.',
      },
    ],
    commands: [
      {
        label: 'Backup rápido de configurações, usuários, firewall e Docker antes de atualizar',
        command:
          'sudo tar -czf ~/backup-gerenciador-lxc-$(date +%F).tar.gz /etc/gerenciador-lxc /etc/default/gerenciador-lxc',
      },
      {
        label: 'Atualizar para uma nova versão do .deb',
        command: 'sudo apt update && sudo apt install ./gerenciador-lxc_1.3.0_all.deb',
      },
      {
        label: 'Reinstalar por cima da mesma versão',
        command: 'sudo apt install --reinstall ./gerenciador-lxc_1.3.0_all.deb',
      },
    ],
  },
  {
    id: 'diagnostico',
    index: '10.',
    title: 'Diagnóstico e Recuperação de Acesso',
    summary:
      'Comandos essenciais para inspecionar logs do serviço e recuperar acesso caso esqueça a senha.',
    paragraphs: [
      'Caso precise verificar erros de inicialização, porta ocupada ou recuperação de acesso administrativo, todos os registros do painel ficam disponíveis no journald do sistema.',
      'Se esquecer a senha de administrador, você pode definir temporariamente LXC_ADMIN_USER e LXC_ADMIN_PASSWORD em /etc/default/gerenciador-lxc e reiniciar o serviço, ou remover /etc/gerenciador-lxc/auth.json para refazer o cadastro inicial.',
    ],
    commands: [
      {
        label: 'Ver estado e logs em tempo real do painel',
        command: 'sudo systemctl status gerenciador-lxc --no-pager && sudo journalctl -u gerenciador-lxc -n 50 --no-pager',
      },
      {
        label: 'Editar porta, mDNS ou credenciais de emergência',
        command: 'sudo nano /etc/default/gerenciador-lxc && sudo systemctl restart gerenciador-lxc',
      },
      {
        label: 'Listar contêineres diretamente via CLI do host',
        command: 'sudo lxc-ls -f',
      },
    ],
  },
];

function CopyCommandBlock({ label, command }: ManualCommand) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    const ok = await copyToClipboard(command);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    }
  };

  return (
    <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 overflow-hidden">
      <div className="px-3.5 py-2 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2 text-xs text-slate-600 dark:text-slate-400">
        <span>{label}</span>
        <button
          type="button"
          onClick={() => void handleCopy()}
          className="inline-flex items-center gap-1 text-slate-700 dark:text-slate-200 hover:text-sky-700 dark:hover:text-sky-400 font-medium whitespace-nowrap shrink-0"
        >
          {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
          <span>{copied ? 'Copiado' : 'Copiar'}</span>
        </button>
      </div>
      <pre className="px-3.5 py-2.5 text-xs font-mono text-slate-900 dark:text-slate-100 overflow-x-auto">
        <code>{command}</code>
      </pre>
    </div>
  );
}

export function SystemManualView() {
  const [searchQuery, setSearchQuery] = useState('');
  const [activeId, setActiveId] = useState<string>(MANUAL_SECTIONS[0].id);

  const filteredSections = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return MANUAL_SECTIONS;
    return MANUAL_SECTIONS.filter((section) => {
      const hay = [
        section.title,
        section.summary,
        ...section.paragraphs,
        ...(section.bulletPoints ?? []).flatMap((b) => [b.term, b.detail]),
        ...(section.commands ?? []).flatMap((c) => [c.label, c.command]),
      ]
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
  }, [searchQuery]);

  const scrollToSection = (id: string) => {
    setActiveId(id);
    const el = document.getElementById(`manual-${id}`);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-100">
            Manual do Sistema
          </h1>
          <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
            Guia operacional completo para administrar contêineres LXC, usuários, mDNS e atualizações no Debian 13.
          </p>
        </div>

        <div className="relative w-full sm:w-72 shrink-0">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Buscar no manual (ex: mDNS, .deb, auth)..."
            aria-label="Buscar no manual do sistema"
            className="w-full pl-9 pr-3 py-2 text-sm bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
          />
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Table of Contents */}
        <aside className="lg:col-span-3 lg:sticky lg:top-22 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4">
          <div className="flex items-center gap-2 pb-3 mb-2 border-b border-slate-200 dark:border-slate-800">
            <BookOpen className="w-4 h-4 text-slate-500 dark:text-slate-400 shrink-0" />
            <h2 className="font-display text-xs font-semibold text-slate-900 dark:text-slate-100">
              Índice do Manual
            </h2>
          </div>

          <nav aria-label="Tópicos do manual" className="space-y-1">
            {filteredSections.map((section) => {
              const isSelected = activeId === section.id;
              return (
                <button
                  key={section.id}
                  type="button"
                  onClick={() => scrollToSection(section.id)}
                  className={`w-full text-left px-2.5 py-2 rounded-lg text-xs transition-colors flex items-baseline gap-2 ${
                    isSelected
                      ? 'bg-slate-100 dark:bg-slate-800 text-slate-900 dark:text-slate-100 font-semibold'
                      : 'text-slate-600 dark:text-slate-400 hover:bg-slate-50 dark:hover:bg-slate-800/50 hover:text-slate-900 dark:hover:text-slate-100'
                  }`}
                >
                  <span className="font-mono tabular-nums text-[11px] text-slate-400 dark:text-slate-500 shrink-0">
                    {section.index}
                  </span>
                  <span className="truncate">{section.title}</span>
                </button>
              );
            })}
          </nav>
        </aside>

        {/* Manual Content */}
        <div className="lg:col-span-9 space-y-6">
          {filteredSections.length === 0 ? (
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl px-6 py-12 text-center">
              <h2 className="font-display text-base font-semibold text-slate-900 dark:text-slate-100">
                Nenhum tópico encontrado
              </h2>
              <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
                Tente buscar por termos como <span className="font-mono">LXC</span>,{' '}
                <span className="font-mono">permissões</span>,{' '}
                <span className="font-mono">.deb</span> ou <span className="font-mono">mDNS</span>.
              </p>
            </div>
          ) : (
            filteredSections.map((section) => (
              <section
                key={section.id}
                id={`manual-${section.id}`}
                className="scroll-mt-20 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 space-y-4"
              >
                <div className="border-b border-slate-200 dark:border-slate-800 pb-3">
                  <h2 className="font-display text-lg font-bold text-slate-900 dark:text-slate-100">
                    <span className="font-mono tabular-nums text-sm text-slate-400 dark:text-slate-500 mr-2">
                      {section.index}
                    </span>
                    {section.title}
                  </h2>
                  <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
                    {section.summary}
                  </p>
                </div>

                <div className="space-y-3 text-sm leading-relaxed text-slate-700 dark:text-slate-300 max-w-3xl">
                  {section.paragraphs.map((paragraph, idx) => (
                    <p key={idx}>{paragraph}</p>
                  ))}
                </div>

                {section.bulletPoints && section.bulletPoints.length > 0 && (
                  <dl className="divide-y divide-slate-100 dark:divide-slate-800/80 border-t border-b border-slate-100 dark:border-slate-800/80">
                    {section.bulletPoints.map((item) => (
                      <div
                        key={item.term}
                        className="py-2.5 grid grid-cols-1 sm:grid-cols-12 gap-1 sm:gap-4 text-xs"
                      >
                        <dt className="sm:col-span-4 font-semibold text-slate-900 dark:text-slate-100">
                          {item.term}
                        </dt>
                        <dd className="sm:col-span-8 text-slate-600 dark:text-slate-300 leading-relaxed">
                          {item.detail}
                        </dd>
                      </div>
                    ))}
                  </dl>
                )}

                {/* Reference table of all 12 customizable permissions inside section 05 */}
                {section.id === 'usuarios-permissoes' && (
                  <div className="pt-2">
                    <h3 className="text-xs font-semibold text-slate-900 dark:text-slate-100 mb-2">
                      Referência completa de permissões customizáveis
                    </h3>
                    <div className="overflow-x-auto border border-slate-200 dark:border-slate-800 rounded-lg">
                      <table className="w-full text-left border-collapse text-xs">
                        <thead>
                          <tr className="bg-slate-50 dark:bg-slate-950 border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400">
                            <th className="py-2 px-3 font-medium">Grupo</th>
                            <th className="py-2 px-3 font-medium">Permissão</th>
                            <th className="py-2 px-3 font-medium">O que libera</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
                          {PERMISSION_GROUPS.flatMap((group) =>
                            group.items.map((perm) => (
                              <tr key={perm.key}>
                                <td className="py-2 px-3 text-slate-500 dark:text-slate-400 whitespace-nowrap">
                                  {group.title}
                                </td>
                                <td className="py-2 px-3 font-medium text-slate-900 dark:text-slate-100 whitespace-nowrap">
                                  {perm.label}
                                </td>
                                <td className="py-2 px-3 text-slate-600 dark:text-slate-300">
                                  {perm.description}
                                </td>
                              </tr>
                            ))
                          )}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}

                {section.commands && section.commands.length > 0 && (
                  <div className="space-y-2.5 pt-1">
                    {section.commands.map((cmd) => (
                      <CopyCommandBlock key={cmd.label} label={cmd.label} command={cmd.command} />
                    ))}
                  </div>
                )}
              </section>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
