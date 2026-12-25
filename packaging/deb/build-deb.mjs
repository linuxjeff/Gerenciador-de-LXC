import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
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

function resolvePackageDir(pkgName, fromDir) {
  let cur = path.resolve(fromDir);
  while (true) {
    const candidate = path.join(cur, 'node_modules', pkgName);
    const pkgJson = path.join(candidate, 'package.json');
    if (fs.existsSync(pkgJson)) {
      return fs.realpathSync(candidate);
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function copyRuntimePackageTree(entryPackages, targetNodeModules) {
  const topLevelCopied = new Map(); // pkgName -> realSrcDir
  const visitedPairs = new Set(); // `${destRoot}::${pkgName}::${srcDir}`
  const queue = entryPackages.map((name) => ({
    name,
    fromDir: rootDir,
    destNodeModules: targetNodeModules,
    required: true,
  }));

  while (queue.length > 0) {
    const { name, fromDir, destNodeModules, required } = queue.shift();
    const srcDir = resolvePackageDir(name, fromDir);
    if (!srcDir) {
      if (required) {
        throw new Error(
          `Dependência obrigatória "${name}" não encontrada ao empacotar o .deb (a partir de ${fromDir}).`
        );
      }
      continue;
    }

    // Place at top-level node_modules when compatible, or nest under parent if another version already occupies top-level
    let effectiveDestModules = targetNodeModules;
    const existingTop = topLevelCopied.get(name);
    if (existingTop && existingTop !== srcDir) {
      effectiveDestModules = destNodeModules;
    } else if (!existingTop) {
      topLevelCopied.set(name, srcDir);
    }

    const visitKey = `${effectiveDestModules}::${name}::${srcDir}`;
    if (visitedPairs.has(visitKey)) continue;
    visitedPairs.add(visitKey);

    const destDir = path.join(effectiveDestModules, name);
    fs.mkdirSync(path.dirname(destDir), { recursive: true });
    fs.cpSync(srcDir, destDir, {
      recursive: true,
      dereference: true,
      filter: (src) => {
        // Avoid copying nested .bin symlinks that may break or point outside staging
        const base = path.basename(src);
        return base !== '.bin';
      },
    });

    const pkgJson = JSON.parse(fs.readFileSync(path.join(srcDir, 'package.json'), 'utf-8'));
    const optionalSet = new Set(Object.keys(pkgJson.optionalDependencies ?? {}));
    for (const depName of Object.keys(pkgJson.dependencies ?? {})) {
      queue.push({
        name: depName,
        fromDir: srcDir,
        destNodeModules: path.join(destDir, 'node_modules'),
        required: !optionalSet.has(depName),
      });
    }
  }

  return topLevelCopied.size;
}

async function verifyIsolatedBoot(stagedAppDir) {
  const isoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gerenciador-lxc-iso-'));
  const isoAppDir = path.join(isoRoot, 'opt-gerenciador-lxc');
  const testPort = 18147;

  try {
    fs.cpSync(stagedAppDir, isoAppDir, { recursive: true });
    const child = spawn(process.execPath, [path.join(isoAppDir, 'server.mjs')], {
      cwd: isoAppDir,
      env: {
        ...process.env,
        NODE_ENV: 'production',
        LXC_PANEL_PORT: String(testPort),
        LXC_HTTPS_PORT: '18547',
        LXC_TLS_DIR: path.join(isoRoot, 'tls'),
        LXC_AUTH_FILE: path.join(isoRoot, 'auth.json'),
        LXC_SESSIONS_FILE: path.join(isoRoot, 'sessions.json'),
        LXC_FIREWALL_FILE: path.join(isoRoot, 'firewall.json'),
        LXC_UFW_SANDBOX_FILE: path.join(isoRoot, 'ufw.json'),
        LXC_DOCKER_STATE_FILE: path.join(isoRoot, 'docker.json'),
        LXC_DAEMON_CONFIG_FILE: path.join(isoRoot, 'lxc-daemon.json'),
        LXC_CATALOG_CACHE_FILE: path.join(isoRoot, 'lxc-catalog.json'),
        LXC_IP_POOL_FILE: path.join(isoRoot, 'ip-pool.json'),
        LXC_NETWORK_SETUP_FILE: path.join(isoRoot, 'net-setup.json'),
        LXC_NETWORK_REPORT_FILE: path.join(isoRoot, 'net-report.json'),
        LXC_BACKUP_CONFIG_FILE: path.join(isoRoot, 'backup-config.json'),
        LXC_BACKUP_DIR: path.join(isoRoot, 'backups'),
        LXC_SYSTEM_LOG_FILE: path.join(isoRoot, 'panel.jsonl'),
        LXC_MDNS_ENABLED: 'false',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stderr = '';
    child.stderr.on('data', (d) => {
      stderr += d.toString('utf-8');
    });

    try {
      let healthy = false;
      for (let i = 0; i < 30; i++) {
        if (child.exitCode !== null) {
          throw new Error(
            `server.mjs encerrou prematuramente em ambiente isolado (exit=${child.exitCode}):\n${stderr}`
          );
        }
        const ok = await new Promise((resolve) => {
          const req = http.get(`http://127.0.0.1:${testPort}/api/health`, (res) => {
            res.resume();
            resolve(res.statusCode === 200);
          });
          req.on('error', () => resolve(false));
          req.setTimeout(500, () => {
            req.destroy();
            resolve(false);
          });
        });
        if (ok) {
          healthy = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 200));
      }

      if (!healthy) {
        throw new Error(`server.mjs não respondeu em /api/health no teste isolado:\n${stderr}`);
      }
    } finally {
      if (child.exitCode === null) {
        child.kill('SIGTERM');
        await new Promise((r) => setTimeout(r, 250));
        if (child.exitCode === null) child.kill('SIGKILL');
      }
    }
  } finally {
    fs.rmSync(isoRoot, { recursive: true, force: true });
  }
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

const targetNodeModules = path.join(appInstallDir, 'node_modules');
fs.mkdirSync(targetNodeModules, { recursive: true });
const copiedCount = copyRuntimePackageTree(
  ['express', 'dotenv', 'ws', 'archiver', 'yauzl'],
  targetNodeModules
);
console.log(`   Dependências de produção empacotadas: ${copiedCount} pacotes (incluindo archiver e yauzl).`);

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
LXC_MDNS_HOSTNAME=gerenciador-lxc.local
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
    <host-name>gerenciador-lxc.local</host-name>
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
 descoberta mDNS (gerenciador-lxc.local).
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
  if [ -f /etc/default/gerenciador-lxc ] && grep -q 'gerenciado-lxc\.local' /etc/default/gerenciador-lxc; then
    sed -i 's/gerenciado-lxc\.local/gerenciador-lxc.local/g' /etc/default/gerenciador-lxc || true
  fi
  if [ -d /etc/avahi ]; then
    chmod 755 /etc/avahi || true
  fi
  if [ -d /etc/avahi/services ]; then
    chmod 755 /etc/avahi/services || true
  fi
  if [ -f /etc/avahi/services/gerenciador-lxc.service ]; then
    sed -i 's/gerenciado-lxc\.local/gerenciador-lxc.local/g' /etc/avahi/services/gerenciador-lxc.service || true
    chmod 644 /etc/avahi/services/gerenciador-lxc.service || true
  fi
  if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -qi '^Status: active'; then
    if ! ufw status 2>/dev/null | grep -qE '(^|[[:space:]])5353/udp([[:space:]]|$)'; then
      ufw allow 5353/udp comment 'mDNS Avahi (gerenciador-lxc.local)' >/dev/null 2>&1 || true
    fi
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
  echo "  -> http://gerenciador-lxc.local/ (ou https://gerenciador-lxc.local/ se TLS estiver ativo)"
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

console.log('5/6 Validando inicialização isolada de server.mjs em /tmp (sem node_modules do repositório)...');
await verifyIsolatedBoot(appInstallDir);
console.log('   Inicialização isolada OK (/api/health -> 200).');

console.log(`6/6 Empacotando ${DEB_FILENAME} com dpkg-deb...`);
const outputDebPath = path.join(releaseDir, DEB_FILENAME);
execFileSync('dpkg-deb', ['-Zxz', '--build', '--root-owner-group', stagingDir, outputDebPath], {
  stdio: 'inherit',
});

const stat = fs.statSync(outputDebPath);
console.log(`Pacote gerado com sucesso: ${outputDebPath} (${(stat.size / 1024).toFixed(1)} KB)`);
