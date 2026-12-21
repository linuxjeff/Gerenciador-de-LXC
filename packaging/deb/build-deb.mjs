import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const PKG_NAME = 'gerenciador-lxc';
const rawVersion = (process.env.PKG_VERSION || '1.3.0').trim().replace(/^v/i, '');
const PKG_VERSION = /^[0-9][0-9A-Za-z.+~-]*$/.test(rawVersion) ? rawVersion : '1.3.0';
const PKG_ARCH = 'all';
const DEB_FILENAME = `${PKG_NAME}_${PKG_VERSION}_${PKG_ARCH}.deb`;

const rootDir = process.cwd();
const stagingDir = path.resolve(rootDir, 'build', 'deb-staging');
const releaseDir = path.resolve(rootDir, 'release');
const appInstallDir = path.join(stagingDir, 'opt', 'gerenciador-lxc');
const debianDir = path.join(stagingDir, 'DEBIAN');
const systemdDir = path.join(stagingDir, 'lib', 'systemd', 'system');
const lxcServiceDropinDir = path.join(systemdDir, 'lxc.service.d');
const defaultsDir = path.join(stagingDir, 'etc', 'default');
const avahiServicesDir = path.join(stagingDir, 'etc', 'avahi', 'services');
const scriptsInstallDir = path.join(appInstallDir, 'scripts');
const sbinDir = path.join(stagingDir, 'usr', 'sbin');

function runLocalBin(binName, args) {
  const binPath = path.resolve(rootDir, 'node_modules', '.bin', binName);
  execFileSync(binPath, args, { cwd: rootDir, stdio: 'inherit' });
}

function collectRuntimePackages(entryPackages) {
  const require = createRequire(path.join(rootDir, 'package.json'));
  const resolvedDirs = new Map();
  const queue = entryPackages.map((name) => ({
    name,
    fromDir: rootDir,
  }));

  while (queue.length > 0) {
    const { name, fromDir } = queue.shift();
    let pkgJsonPath;
    try {
      const localRequire = createRequire(path.join(fromDir, 'package.json'));
      pkgJsonPath = localRequire.resolve(`${name}/package.json`);
    } catch {
      try {
        pkgJsonPath = require.resolve(`${name}/package.json`);
      } catch {
        continue;
      }
    }

    const pkgDir = path.dirname(pkgJsonPath);
    if (resolvedDirs.has(name)) continue;
    resolvedDirs.set(name, pkgDir);

    const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf-8'));
    for (const depName of Object.keys(pkgJson.dependencies ?? {})) {
      queue.push({ name: depName, fromDir: pkgDir });
    }
  }

  return resolvedDirs;
}

console.log('1/5 Gerando build de produção do frontend (Vite)...');
runLocalBin('vite', ['build']);

console.log('2/5 Preparando diretório de empacotamento Debian...');
fs.rmSync(stagingDir, { recursive: true, force: true });
fs.mkdirSync(appInstallDir, { recursive: true });
fs.mkdirSync(debianDir, { recursive: true });
fs.mkdirSync(systemdDir, { recursive: true });
fs.mkdirSync(lxcServiceDropinDir, { recursive: true });
fs.mkdirSync(defaultsDir, { recursive: true });
fs.mkdirSync(avahiServicesDir, { recursive: true });
fs.mkdirSync(scriptsInstallDir, { recursive: true });
fs.mkdirSync(sbinDir, { recursive: true });
fs.mkdirSync(releaseDir, { recursive: true });

console.log('3/5 Compilando servidor Express para ESM Node.js (esbuild)...');
runLocalBin('esbuild', [
  'server.ts',
  '--bundle',
  '--platform=node',
  '--format=esm',
  `--outfile=${path.join(appInstallDir, 'server.mjs')}`,
  '--packages=external',
]);

console.log('4/5 Copiando frontend dist/ e dependências mínimas de produção...');
fs.cpSync(path.resolve(rootDir, 'dist'), path.join(appInstallDir, 'dist'), {
  recursive: true,
});
fs.rmSync(path.join(appInstallDir, 'dist', 'assets', 'aistudio'), {
  recursive: true,
  force: true,
});

fs.writeFileSync(
  path.join(appInstallDir, 'package.json'),
  JSON.stringify(
    {
      name: PKG_NAME,
      version: PKG_VERSION,
      private: true,
      type: 'module',
    },
    null,
    2
  ) + '\n',
  'utf-8'
);

const runtimeDeps = collectRuntimePackages(['express', 'dotenv', 'ws', 'archiver', 'yauzl']);
const targetNodeModules = path.join(appInstallDir, 'node_modules');
fs.mkdirSync(targetNodeModules, { recursive: true });
for (const [depName, depDir] of runtimeDeps.entries()) {
  const destDir = path.join(targetNodeModules, depName);
  fs.mkdirSync(path.dirname(destDir), { recursive: true });
  fs.cpSync(depDir, destDir, { recursive: true, dereference: true });
}

const networkScriptSrc = path.resolve(rootDir, 'packaging', 'deb', 'scripts', 'setup-network.py');
const networkScriptDest = path.join(scriptsInstallDir, 'setup-network.py');
fs.copyFileSync(networkScriptSrc, networkScriptDest);
fs.chmodSync(networkScriptDest, 0o755);

fs.writeFileSync(
  path.join(sbinDir, 'gerenciador-lxc-network'),
  `#!/bin/sh
exec /usr/bin/python3 /opt/gerenciador-lxc/scripts/setup-network.py "$@"
`,
  { encoding: 'utf-8', mode: 0o755 }
);

fs.writeFileSync(
  path.join(defaultsDir, 'gerenciador-lxc'),
  `# Configuração do Gerenciador de LXC
NODE_ENV=production
LXC_PANEL_PORT=80
LXC_HTTPS_PORT=443
LXC_TLS_DIR=/etc/gerenciador-lxc/tls
LXC_MDNS_HOSTNAME=gerenciado-lxc.local
LXC_AUTH_FILE=/etc/gerenciador-lxc/auth.json
LXC_SESSIONS_FILE=/etc/gerenciador-lxc/sessions.json
LXC_FIREWALL_FILE=/etc/gerenciador-lxc/firewall.json
LXC_DOCKER_STATE_FILE=/etc/gerenciador-lxc/docker.json
LXC_DAEMON_CONFIG_FILE=/etc/gerenciador-lxc/lxc-daemon.json
LXC_CATALOG_CACHE_FILE=/etc/gerenciador-lxc/lxc-catalog-cache.json
LXC_IP_POOL_FILE=/etc/gerenciador-lxc/ip-pool.json
LXC_NETWORK_SETUP_FILE=/etc/gerenciador-lxc/network-setup.json
LXC_NETWORK_REPORT_FILE=/etc/gerenciador-lxc/network-validation.json
LXC_BACKUP_CONFIG_FILE=/etc/gerenciador-lxc/backup-config.json
LXC_BACKUP_DIR=/var/backups/gerenciador-lxc
# Opcional: defina uma chave fixa (>= 16 caracteres) para criptografar em repouso credenciais remotas e senha padrão de backup
# LXC_BACKUP_KEY=
# Opcional: defina uma chave fixa (>= 16 caracteres) para manter sessões web ativas após reiniciar ou atualizar o pacote
# LXC_SESSION_SECRET=
# Opcional: defina usuário e senha fixos por variável de ambiente (além das contas cadastradas em /etc/gerenciador-lxc/auth.json)
# LXC_ADMIN_USER=admin
# LXC_ADMIN_PASSWORD=
`,
  'utf-8'
);

fs.writeFileSync(
  path.join(avahiServicesDir, 'gerenciador-lxc.service'),
  `<?xml version="1.0" standalone='no'?><!--*-nxml-*-->
<!DOCTYPE service-group SYSTEM "avahi-service.dtd">
<service-group>
  <name replace-wildcards="yes">Gerenciador de LXC</name>
  <service>
    <type>_http._tcp</type>
    <host-name>gerenciado-lxc.local</host-name>
    <port>80</port>
    <txt-record>path=/</txt-record>
  </service>
</service-group>
`,
  'utf-8'
);

fs.writeFileSync(
  path.join(systemdDir, 'gerenciador-lxc.service'),
  `[Unit]
Description=Gerenciador de LXC (Painel Web)
After=network-online.target avahi-daemon.service lxc.service
Wants=network-online.target avahi-daemon.service

[Service]
Type=simple
WorkingDirectory=/opt/gerenciador-lxc
Environment=PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
EnvironmentFile=-/etc/default/gerenciador-lxc
ExecStart=/usr/bin/node /opt/gerenciador-lxc/server.mjs
Restart=on-failure
RestartSec=3

[Install]
WantedBy=multi-user.target
`,
  'utf-8'
);

fs.writeFileSync(
  path.join(lxcServiceDropinDir, '10-gerenciador-lxc-loop.conf'),
  `[Service]
# Garante modulos loop e sistemas de arquivos em /proc/filesystems antes do lxc-autostart no Debian 13
ExecStartPre=-/usr/sbin/modprobe -q loop
ExecStartPre=-/usr/sbin/modprobe -q ext4
ExecStartPre=-/usr/sbin/modprobe -q xfs
ExecStartPre=-/usr/sbin/modprobe -q btrfs
ExecStartPre=-/usr/sbin/losetup -f
`,
  'utf-8'
);

const controlContent = `Package: ${PKG_NAME}
Version: ${PKG_VERSION}
Section: admin
Priority: optional
Architecture: ${PKG_ARCH}
Maintainer: Equipe LXC <dev@gerenciador-lxc.local>
Depends: nodejs (>= 20.0.0), lxc, lxc-templates, iproute2, bridge-utils, uidmap, dnsmasq-base, iptables, ufw, openssl, xfsprogs, btrfs-progs, e2fsprogs, git, util-linux, python3, avahi-daemon, avahi-utils, libnss-mdns
Suggests: docker.io | docker-ce, docker-compose-v2
Description: Gerenciador Web de Conteineres LXC e Docker para Debian 13
 Painel web leve em Express + React para listar, criar, configurar,
 transferir arquivos, gerenciar firewall (UFW e iptables), acessar via
 terminal interativo, monitorar recursos do host, logs em tempo real e
 expandir discos virtuais de conteineres LXC e Docker no Debian 13 com
 descoberta mDNS (gerenciado-lxc.local).
`;
fs.writeFileSync(path.join(debianDir, 'control'), controlContent, 'utf-8');

fs.writeFileSync(
  path.join(debianDir, 'conffiles'),
  '/etc/default/gerenciador-lxc\n/etc/avahi/services/gerenciador-lxc.service\n',
  'utf-8'
);

const postinstContent = `#!/bin/sh
set -e

if [ "$1" = "configure" ]; then
  mkdir -p /etc/gerenciador-lxc
  chmod 700 /etc/gerenciador-lxc
  mkdir -p /etc/gerenciador-lxc/tls
  chmod 700 /etc/gerenciador-lxc/tls
  mkdir -p /var/backups/gerenciador-lxc
  chmod 700 /var/backups/gerenciador-lxc
  mkdir -p /var/backups/gerenciador-lxc/containers
  chmod 700 /var/backups/gerenciador-lxc/containers
  mkdir -p /var/log/lxc
  chmod 755 /var/log/lxc
  if [ -f /etc/gerenciador-lxc/tls/server.key ]; then
    chmod 600 /etc/gerenciador-lxc/tls/server.key || true
  fi
  if [ -f /etc/gerenciador-lxc/tls/tls-config.json ]; then
    chmod 600 /etc/gerenciador-lxc/tls/tls-config.json || true
  fi
  if [ -f /etc/gerenciador-lxc/auth.json ]; then
    chmod 600 /etc/gerenciador-lxc/auth.json || true
  fi
  if [ -f /etc/gerenciador-lxc/sessions.json ]; then
    chmod 600 /etc/gerenciador-lxc/sessions.json || true
  fi
  if [ -f /etc/gerenciador-lxc/firewall.json ]; then
    chmod 600 /etc/gerenciador-lxc/firewall.json || true
  fi
  if [ -f /etc/gerenciador-lxc/docker.json ]; then
    chmod 600 /etc/gerenciador-lxc/docker.json || true
  fi
  if [ -f /etc/gerenciador-lxc/lxc-daemon.json ]; then
    chmod 600 /etc/gerenciador-lxc/lxc-daemon.json || true
  fi
  if [ -f /etc/gerenciador-lxc/lxc-catalog-cache.json ]; then
    chmod 600 /etc/gerenciador-lxc/lxc-catalog-cache.json || true
  fi
  if [ -f /etc/gerenciador-lxc/ip-pool.json ]; then
    chmod 600 /etc/gerenciador-lxc/ip-pool.json || true
  fi
  if [ -f /etc/gerenciador-lxc/network-setup.json ]; then
    chmod 600 /etc/gerenciador-lxc/network-setup.json || true
  fi
  if [ -f /etc/gerenciador-lxc/network-validation.json ]; then
    chmod 600 /etc/gerenciador-lxc/network-validation.json || true
  fi
  if [ -f /etc/gerenciador-lxc/backup-config.json ]; then
    chmod 600 /etc/gerenciador-lxc/backup-config.json || true
  fi
  if [ -f /etc/gerenciador-lxc/.backup-master.key ]; then
    chmod 600 /etc/gerenciador-lxc/.backup-master.key || true
  fi
  if [ -d /etc/modules-load.d ] && command -v modprobe >/dev/null 2>&1; then
    MOD_CONF=/etc/modules-load.d/gerenciador-lxc-storage.conf
    printf '# Modulos de disco virtual (loop) e sistemas de arquivos para conteineres LXC\n' > "$MOD_CONF"
    for mod in loop ext4 xfs btrfs; do
      if modprobe -q "$mod" >/dev/null 2>&1; then
        printf '%s\n' "$mod" >> "$MOD_CONF"
      fi
    done
    chmod 644 "$MOD_CONF" || true
    losetup -f >/dev/null 2>&1 || true
  fi
  if command -v python3 >/dev/null 2>&1 && [ -x /opt/gerenciador-lxc/scripts/setup-network.py ]; then
    echo "Configurando e validando drivers de rede Bridge e Macvlan..."
    python3 /opt/gerenciador-lxc/scripts/setup-network.py --mode install --config /etc/gerenciador-lxc/network-setup.json --report /etc/gerenciador-lxc/network-validation.json || true
  fi
  if command -v systemctl >/dev/null 2>&1; then
    systemctl daemon-reload || true
    systemctl enable avahi-daemon.service >/dev/null 2>&1 || true
    systemctl reload-or-restart avahi-daemon.service >/dev/null 2>&1 || systemctl start avahi-daemon.service >/dev/null 2>&1 || true
    systemctl enable lxc.service >/dev/null 2>&1 || true
    systemctl enable gerenciador-lxc.service >/dev/null 2>&1 || true
    systemctl restart gerenciador-lxc.service >/dev/null 2>&1 || systemctl start gerenciador-lxc.service >/dev/null 2>&1 || true
  fi
  echo ""
  echo "Gerenciador de LXC v${PKG_VERSION} instalado e em execucao:"
  echo "  -> http://gerenciado-lxc.local/ (ou https://gerenciado-lxc.local/ se TLS estiver ativo)"
  echo "  -> http://<IP-DO-HOST>/ (ou https://<IP-DO-HOST>/ se TLS estiver ativo)"
  echo "Contas, certificados TLS, firewall e configuracoes preservados em /etc/gerenciador-lxc/."
  echo "Para alterar porta, mDNS ou credenciais fixas, edite /etc/default/gerenciador-lxc e reinicie o servico."
fi

exit 0
`;
fs.writeFileSync(path.join(debianDir, 'postinst'), postinstContent, {
  encoding: 'utf-8',
  mode: 0o755,
});

const prermContent = `#!/bin/sh
set -e

if [ "$1" = "remove" ] || [ "$1" = "purge" ]; then
  if command -v systemctl >/dev/null 2>&1; then
    systemctl stop gerenciador-lxc.service >/dev/null 2>&1 || true
    systemctl disable gerenciador-lxc.service >/dev/null 2>&1 || true
  fi
fi

exit 0
`;
fs.writeFileSync(path.join(debianDir, 'prerm'), prermContent, {
  encoding: 'utf-8',
  mode: 0o755,
});

const postrmContent = `#!/bin/sh
set -e

if command -v systemctl >/dev/null 2>&1; then
  systemctl daemon-reload || true
fi

exit 0
`;
fs.writeFileSync(path.join(debianDir, 'postrm'), postrmContent, {
  encoding: 'utf-8',
  mode: 0o755,
});

console.log(`5/5 Empacotando ${DEB_FILENAME} com dpkg-deb...`);
const outputDebPath = path.join(releaseDir, DEB_FILENAME);
execFileSync('dpkg-deb', ['-Zxz', '--build', '--root-owner-group', stagingDir, outputDebPath], {
  stdio: 'inherit',
});

const stat = fs.statSync(outputDebPath);
console.log(`Pacote gerado com sucesso: ${outputDebPath} (${(stat.size / 1024).toFixed(1)} KB)`);
