#!/usr/bin/env python3
"""
Gerenciador de LXC - Provisionamento e Validacao de Redes Bridge e Macvlan (Debian 13)

Cria, persiste e valida configuracoes de rede para conteineres LXC e Docker:
  - Driver Bridge Linux (veth -> br0 / lxcbr0) e rede Docker bridge
  - Driver Macvlan (LXC macvlan em modo bridge + shim opcional no host + rede Docker macvlan)

Modos de execucao:
  --mode validate : Somente leitura; inspeciona interfaces, modulos, rotas, LXC e Docker.
  --mode install  : Seguro para execucao automatica no postinst do pacote .deb.
                    Carrega modulos, persiste sysctl/modules-load, cria configuracao inicial,
                    valida conexoes e prepara macvlan/Docker sem derrubar o link fisico ativo.
  --mode apply    : Aplica a configuracao salva (bridge, shim macvlan, LXC default.conf,
                    redes Docker bridge/macvlan). Migracao de uplink fisico para br0 so ocorre
                    quando explicitamente habilitada (migrateUplink=true / --migrate-uplink)
                    e inclui rollback automatico caso o gateway fique inacessivel.
"""

from __future__ import annotations

import argparse
import datetime as dt
import ipaddress
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
from typing import Any, Dict, List, Optional, Tuple

IFACE_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,14}$")
DOCKER_NET_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$")
ALLOWED_MACVLAN_MODES = {"bridge", "vepa", "private", "passthru"}
ALLOWED_LXC_DRIVERS = {"bridge", "macvlan"}

DEFAULT_CONFIG_PATH = os.environ.get(
    "LXC_NETWORK_SETUP_FILE", "/etc/gerenciador-lxc/network-setup.json"
)
DEFAULT_REPORT_PATH = os.environ.get(
    "LXC_NETWORK_REPORT_FILE", "/etc/gerenciador-lxc/network-validation.json"
)

SBIN_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"


def safe_env() -> Dict[str, str]:
    env = dict(os.environ)
    existing = [p for p in env.get("PATH", "").split(":") if p]
    merged: List[str] = []
    for p in SBIN_PATH.split(":") + existing:
        if p not in merged:
            merged.append(p)
    env["PATH"] = ":".join(merged)
    env["LC_ALL"] = "C.UTF-8"
    return env


def run_cmd(args: List[str], timeout: int = 20) -> Tuple[int, str, str]:
    try:
        proc = subprocess.run(
            args,
            capture_output=True,
            text=True,
            timeout=timeout,
            env=safe_env(),
            shell=False,
        )
        return proc.returncode, proc.stdout.strip(), proc.stderr.strip()
    except FileNotFoundError:
        return 127, "", f"Comando nao encontrado: {args[0]}"
    except subprocess.TimeoutExpired:
        return 124, "", f"Tempo esgotado ({timeout}s): {' '.join(args)}"
    except Exception as exc:
        return 1, "", str(exc)


def utc_now() -> str:
    return dt.datetime.now(dt.timezone.utc).isoformat().replace("+00:00", "Z")


def is_root() -> bool:
    return hasattr(os, "geteuid") and os.geteuid() == 0


def validate_iface_name(value: str, fallback: str) -> str:
    v = (value or "").strip()
    if IFACE_RE.match(v) and ".." not in v:
        return v
    return fallback


def validate_docker_net_name(value: str, fallback: str) -> str:
    v = (value or "").strip()
    if DOCKER_NET_RE.match(v):
        return v
    return fallback


def validate_cidr(value: str) -> Optional[str]:
    v = (value or "").strip()
    if not v:
        return None
    try:
        net = ipaddress.IPv4Network(v, strict=False)
        return str(net)
    except ValueError:
        return None


def validate_ipv4_interface(value: str) -> Optional[str]:
    v = (value or "").strip()
    if not v:
        return None
    try:
        iface = ipaddress.IPv4Interface(v)
        return str(iface)
    except ValueError:
        return None


def validate_ipv4(value: str) -> Optional[str]:
    v = (value or "").strip()
    if not v:
        return None
    try:
        return str(ipaddress.IPv4Address(v))
    except ValueError:
        return None


def read_sysfs(path_str: str) -> str:
    try:
        return pathlib.Path(path_str).read_text(encoding="utf-8").strip()
    except OSError:
        return ""


def detect_default_route() -> Tuple[Optional[str], Optional[str]]:
    rc, out, _ = run_cmd(["ip", "-4", "route", "show", "default"])
    if rc != 0 or not out:
        return None, None
    first = out.splitlines()[0].strip()
    gw_match = re.search(r"\bvia\s+([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+)\b", first)
    dev_match = re.search(r"\bdev\s+([^\s]+)\b", first)
    return (
        dev_match.group(1) if dev_match else None,
        gw_match.group(1) if gw_match else None,
    )


def detect_interfaces() -> List[Dict[str, Any]]:
    interfaces: List[Dict[str, Any]] = []
    rc, out, _ = run_cmd(["ip", "-j", "addr", "show"])
    raw_items: List[Dict[str, Any]] = []
    if rc == 0 and out:
        try:
            raw_items = json.loads(out)
        except json.JSONDecodeError:
            raw_items = []

    default_dev, _ = detect_default_route()

    for item in raw_items:
        name = str(item.get("ifname") or "")
        if not name or name == "lo":
            continue
        operstate = str(item.get("operstate") or "UNKNOWN").upper()
        flags = item.get("flags") or []
        if operstate == "UNKNOWN" and "UP" in flags:
            operstate = "UP"
        mac = str(item.get("address") or "")
        link_info = item.get("linkinfo") or {}
        info_kind = str(link_info.get("info_kind") or "")
        master = str(item.get("master") or "") or None
        is_bridge = info_kind == "bridge" or pathlib.Path(f"/sys/class/net/{name}/bridge").is_dir()
        is_macvlan = info_kind == "macvlan"
        is_wireless = pathlib.Path(f"/sys/class/net/{name}/wireless").is_dir()
        is_virtual = (
            is_bridge
            or is_macvlan
            or name.startswith(("veth", "docker", "br-", "virbr", "lxcbr", "wg", "tun", "tap"))
        )

        ipv4_list: List[str] = []
        for addr in item.get("addr_info") or []:
            if addr.get("family") == "inet" and addr.get("local") and addr.get("prefixlen") is not None:
                ipv4_list.append(f"{addr['local']}/{addr['prefixlen']}")

        bridge_ports: List[str] = []
        if is_bridge:
            brif_dir = pathlib.Path(f"/sys/class/net/{name}/brif")
            if brif_dir.is_dir():
                bridge_ports = sorted(p.name for p in brif_dir.iterdir())

        kind = (
            "bridge"
            if is_bridge
            else "macvlan"
            if is_macvlan
            else "wireless"
            if is_wireless
            else "virtual"
            if is_virtual
            else "physical"
        )

        interfaces.append(
            {
                "name": name,
                "kind": kind,
                "state": operstate,
                "mac": mac,
                "ipv4": ipv4_list,
                "master": master,
                "bridgePorts": bridge_ports,
                "isDefaultRoute": name == default_dev,
            }
        )

    return interfaces


def pick_primary_uplink(interfaces: List[Dict[str, Any]]) -> Tuple[str, Optional[str], Optional[str]]:
    default_dev, default_gw = detect_default_route()
    by_name = {i["name"]: i for i in interfaces}

    if default_dev and default_dev in by_name:
        dev = by_name[default_dev]
        ip_cidr = dev["ipv4"][0] if dev["ipv4"] else None
        if dev["kind"] == "bridge" and dev["bridgePorts"]:
            return dev["bridgePorts"][0], ip_cidr, default_gw
        return dev["name"], ip_cidr, default_gw

    for iface in interfaces:
        if iface["kind"] == "physical" and iface["state"] == "UP" and iface["ipv4"]:
            return iface["name"], iface["ipv4"][0], default_gw

    for iface in interfaces:
        if iface["kind"] == "physical":
            return iface["name"], (iface["ipv4"][0] if iface["ipv4"] else None), default_gw

    return "eth0", None, default_gw


def detect_network_manager_backend() -> str:
    if shutil.which("nmcli"):
        rc, out, _ = run_cmd(["systemctl", "is-active", "NetworkManager"])
        if rc == 0 and out == "active":
            return "NetworkManager"
    rc, out, _ = run_cmd(["systemctl", "is-active", "systemd-networkd"])
    if rc == 0 and out == "active":
        return "systemd-networkd"
    if pathlib.Path("/etc/network/interfaces").exists():
        return "ifupdown"
    return "iproute2"


def build_default_config(interfaces: List[Dict[str, Any]]) -> Dict[str, Any]:
    uplink, host_cidr, gw = pick_primary_uplink(interfaces)
    subnet = "10.0.0.0/16"
    macvlan_ip_range = "10.0.5.192/26"
    host_shim_cidr = ""

    if host_cidr:
        try:
            iface = ipaddress.IPv4Interface(host_cidr)
            net = iface.network
            subnet = str(net)
            # Pick a conservative /28 or /27 block inside the detected subnet if possible
            if net.prefixlen <= 24:
                octets = str(iface.ip).split(".")
                cand = f"{octets[0]}.{octets[1]}.{octets[2]}.192/26"
                cand_net = ipaddress.IPv4Network(cand, strict=False)
                if cand_net.subnet_of(net):
                    macvlan_ip_range = str(cand_net)
                else:
                    macvlan_ip_range = subnet
            else:
                macvlan_ip_range = subnet
        except ValueError:
            pass

    if not gw:
        try:
            net = ipaddress.IPv4Network(subnet, strict=False)
            gw = str(next(net.hosts()))
        except Exception:
            gw = "10.0.0.1"

    return {
        "schemaVersion": 1,
        "defaultLxcDriver": "bridge",
        "bridge": {
            "enabled": True,
            "name": "br0",
            "uplinkInterface": uplink,
            "ipv4Cidr": host_cidr or "",
            "gateway": gw,
            "dns": gw,
            "stp": False,
            "forwardDelay": 0,
            "migrateUplink": False,
            "persistConfig": True,
            "dockerBridgeName": "lxc-bridge",
            "dockerBridgeSubnet": "172.26.0.0/24",
            "dockerBridgeGateway": "172.26.0.1",
        },
        "macvlan": {
            "enabled": True,
            "parentInterface": uplink,
            "mode": "bridge",
            "hostShimEnabled": False,
            "hostShimName": "macvlan-host",
            "hostShimIpCidr": host_shim_cidr,
            "dockerMacvlanEnabled": True,
            "dockerMacvlanName": "lxc-macvlan",
            "subnet": subnet,
            "gateway": gw,
            "ipRange": macvlan_ip_range,
            "auxHostIp": "",
        },
        "updateLxcDefaultConf": True,
        "updatedAt": utc_now(),
    }


def merge_and_validate_config(raw: Dict[str, Any], defaults: Dict[str, Any]) -> Dict[str, Any]:
    cfg = json.loads(json.dumps(defaults))

    default_driver = str(raw.get("defaultLxcDriver") or cfg["defaultLxcDriver"]).strip().lower()
    cfg["defaultLxcDriver"] = default_driver if default_driver in ALLOWED_LXC_DRIVERS else "bridge"
    cfg["updateLxcDefaultConf"] = bool(raw.get("updateLxcDefaultConf", cfg["updateLxcDefaultConf"]))

    raw_br = raw.get("bridge") if isinstance(raw.get("bridge"), dict) else {}
    br = cfg["bridge"]
    br["enabled"] = bool(raw_br.get("enabled", br["enabled"]))
    br["name"] = validate_iface_name(str(raw_br.get("name", br["name"])), "br0")
    br["uplinkInterface"] = validate_iface_name(
        str(raw_br.get("uplinkInterface", br["uplinkInterface"])), br["uplinkInterface"]
    )
    br["ipv4Cidr"] = validate_ipv4_interface(str(raw_br.get("ipv4Cidr", br["ipv4Cidr"]))) or ""
    br["gateway"] = validate_ipv4(str(raw_br.get("gateway", br["gateway"]))) or br["gateway"]
    br["dns"] = validate_ipv4(str(raw_br.get("dns", br["dns"]))) or br["gateway"]
    br["stp"] = bool(raw_br.get("stp", br["stp"]))
    try:
        br["forwardDelay"] = max(0, min(30, int(raw_br.get("forwardDelay", br["forwardDelay"]))))
    except (TypeError, ValueError):
        br["forwardDelay"] = 0
    br["migrateUplink"] = bool(raw_br.get("migrateUplink", br["migrateUplink"]))
    br["persistConfig"] = bool(raw_br.get("persistConfig", br["persistConfig"]))
    br["dockerBridgeName"] = validate_docker_net_name(
        str(raw_br.get("dockerBridgeName", br["dockerBridgeName"])), "lxc-bridge"
    )
    br["dockerBridgeSubnet"] = (
        validate_cidr(str(raw_br.get("dockerBridgeSubnet", br["dockerBridgeSubnet"])))
        or "172.26.0.0/24"
    )
    br["dockerBridgeGateway"] = (
        validate_ipv4(str(raw_br.get("dockerBridgeGateway", br["dockerBridgeGateway"])))
        or "172.26.0.1"
    )

    raw_mv = raw.get("macvlan") if isinstance(raw.get("macvlan"), dict) else {}
    mv = cfg["macvlan"]
    mv["enabled"] = bool(raw_mv.get("enabled", mv["enabled"]))
    mv["parentInterface"] = validate_iface_name(
        str(raw_mv.get("parentInterface", mv["parentInterface"])), mv["parentInterface"]
    )
    mode = str(raw_mv.get("mode", mv["mode"])).strip().lower()
    mv["mode"] = mode if mode in ALLOWED_MACVLAN_MODES else "bridge"
    mv["hostShimEnabled"] = bool(raw_mv.get("hostShimEnabled", mv["hostShimEnabled"]))
    mv["hostShimName"] = validate_iface_name(
        str(raw_mv.get("hostShimName", mv["hostShimName"])), "macvlan-host"
    )
    mv["hostShimIpCidr"] = (
        validate_ipv4_interface(str(raw_mv.get("hostShimIpCidr", mv["hostShimIpCidr"]))) or ""
    )
    mv["dockerMacvlanEnabled"] = bool(
        raw_mv.get("dockerMacvlanEnabled", mv["dockerMacvlanEnabled"])
    )
    mv["dockerMacvlanName"] = validate_docker_net_name(
        str(raw_mv.get("dockerMacvlanName", mv["dockerMacvlanName"])), "lxc-macvlan"
    )
    mv["subnet"] = validate_cidr(str(raw_mv.get("subnet", mv["subnet"]))) or mv["subnet"]
    mv["gateway"] = validate_ipv4(str(raw_mv.get("gateway", mv["gateway"]))) or mv["gateway"]
    mv["ipRange"] = validate_cidr(str(raw_mv.get("ipRange", mv["ipRange"]))) or ""
    mv["auxHostIp"] = validate_ipv4(str(raw_mv.get("auxHostIp", mv["auxHostIp"]))) or ""

    cfg["updatedAt"] = str(raw.get("updatedAt") or utc_now())
    return cfg


def atomic_write_json(target_path: str, data: Dict[str, Any], mode: int = 0o600) -> None:
    p = pathlib.Path(target_path)
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_suffix(p.suffix + f".tmp.{os.getpid()}")
    tmp.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    os.chmod(tmp, mode)
    os.replace(tmp, p)


def load_or_init_config(
    config_path: str, interfaces: List[Dict[str, Any]], create_if_missing: bool
) -> Dict[str, Any]:
    defaults = build_default_config(interfaces)
    p = pathlib.Path(config_path)
    if p.exists():
        try:
            raw = json.loads(p.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                return merge_and_validate_config(raw, defaults)
        except Exception:
            pass
    if create_if_missing and is_root():
        try:
            atomic_write_json(config_path, defaults, 0o600)
        except OSError:
            pass
    return defaults


def is_kernel_module_loaded(mod_name: str) -> bool:
    if pathlib.Path(f"/sys/module/{mod_name}").exists():
        return True
    try:
        content = pathlib.Path("/proc/modules").read_text(encoding="utf-8")
        for line in content.splitlines():
            if line.split(" ", 1)[0] == mod_name:
                return True
    except OSError:
        pass
    return False


def ensure_kernel_module(mod_name: str, actions: List[str]) -> bool:
    if is_kernel_module_loaded(mod_name):
        return True
    if not is_root():
        return False
    rc, _, err = run_cmd(["modprobe", mod_name], timeout=10)
    if rc == 0:
        actions.append(f"Modulo de kernel '{mod_name}' carregado com modprobe.")
        return True
    actions.append(f"Aviso ao carregar modulo '{mod_name}': {err or 'indisponivel'}")
    return is_kernel_module_loaded(mod_name)


def ensure_modules_and_sysctl(actions: List[str]) -> None:
    if not is_root():
        return
    for mod in ("bridge", "macvlan", "veth"):
        ensure_kernel_module(mod, actions)

    mod_dir = pathlib.Path("/etc/modules-load.d")
    if mod_dir.is_dir():
        mod_file = mod_dir / "gerenciador-lxc-network.conf"
        desired = "# Modulos de rede para Gerenciador de LXC (Bridge e Macvlan)\nbridge\nmacvlan\nveth\n"
        try:
            if not mod_file.exists() or mod_file.read_text(encoding="utf-8") != desired:
                mod_file.write_text(desired, encoding="utf-8")
                os.chmod(mod_file, 0o644)
                actions.append(f"Persistencia de modulos gravada em {mod_file}.")
        except OSError as exc:
            actions.append(f"Aviso ao gravar {mod_file}: {exc}")

    sysctl_dir = pathlib.Path("/etc/sysctl.d")
    if sysctl_dir.is_dir():
        sysctl_file = sysctl_dir / "99-gerenciador-lxc-network.conf"
        desired_sysctl = (
            "# Encaminhamento IPv4 para conteineres LXC e Docker\n"
            "net.ipv4.ip_forward = 1\n"
        )
        try:
            if not sysctl_file.exists() or sysctl_file.read_text(encoding="utf-8") != desired_sysctl:
                sysctl_file.write_text(desired_sysctl, encoding="utf-8")
                os.chmod(sysctl_file, 0o644)
                actions.append(f"Configuracao sysctl gravada em {sysctl_file}.")
            run_cmd(["sysctl", "-w", "net.ipv4.ip_forward=1"], timeout=10)
        except OSError as exc:
            actions.append(f"Aviso ao aplicar sysctl: {exc}")


def check_docker_available() -> bool:
    if not shutil.which("docker"):
        return False
    rc, _, _ = run_cmd(["docker", "info", "--format", "{{.ServerVersion}}"], timeout=6)
    return rc == 0


def inspect_docker_network(net_name: str) -> Optional[Dict[str, Any]]:
    rc, out, _ = run_cmd(["docker", "network", "inspect", net_name], timeout=8)
    if rc != 0 or not out:
        return None
    try:
        parsed = json.loads(out)
        if isinstance(parsed, list) and parsed:
            return parsed[0]
    except json.JSONDecodeError:
        pass
    return None


def ensure_docker_bridge_network(cfg: Dict[str, Any], actions: List[str]) -> None:
    if not check_docker_available():
        return
    br = cfg["bridge"]
    if not br["enabled"]:
        return
    net_name = br["dockerBridgeName"]
    existing = inspect_docker_network(net_name)
    if existing:
        actions.append(
            f"Rede Docker bridge '{net_name}' ja existe (driver={existing.get('Driver')})."
        )
        return

    cmd = [
        "docker",
        "network",
        "create",
        "--driver",
        "bridge",
        "--subnet",
        br["dockerBridgeSubnet"],
        "--gateway",
        br["dockerBridgeGateway"],
        "--opt",
        f"com.docker.network.bridge.name=dck-{net_name[:10]}",
        net_name,
    ]
    rc, _, err = run_cmd(cmd, timeout=15)
    if rc == 0:
        actions.append(
            f"Rede Docker bridge '{net_name}' criada ({br['dockerBridgeSubnet']})."
        )
    else:
        actions.append(f"Aviso ao criar rede Docker bridge '{net_name}': {err}")


def ensure_docker_macvlan_network(
    cfg: Dict[str, Any], interfaces: List[Dict[str, Any]], actions: List[str]
) -> None:
    if not check_docker_available():
        return
    mv = cfg["macvlan"]
    if not mv["enabled"] or not mv["dockerMacvlanEnabled"]:
        return

    by_name = {i["name"]: i for i in interfaces}
    parent = mv["parentInterface"]
    if parent not in by_name:
        actions.append(
            f"Aviso Docker macvlan: interface pai '{parent}' nao encontrada no host."
        )
        return

    net_name = mv["dockerMacvlanName"]
    existing = inspect_docker_network(net_name)
    if existing:
        actions.append(
            f"Rede Docker macvlan '{net_name}' ja existe (parent={existing.get('Options', {}).get('parent', '?')})."
        )
        return

    cmd = [
        "docker",
        "network",
        "create",
        "--driver",
        "macvlan",
        f"--subnet={mv['subnet']}",
        f"--gateway={mv['gateway']}",
        "-o",
        f"parent={parent}",
    ]
    if mv.get("ipRange"):
        cmd.append(f"--ip-range={mv['ipRange']}")
    if mv.get("auxHostIp"):
        cmd.append(f"--aux-address=host={mv['auxHostIp']}")
    cmd.append(net_name)

    rc, _, err = run_cmd(cmd, timeout=15)
    if rc == 0:
        actions.append(
            f"Rede Docker macvlan '{net_name}' criada sobre '{parent}' ({mv['subnet']})."
        )
    else:
        actions.append(f"Aviso ao criar rede Docker macvlan '{net_name}': {err}")


def ensure_macvlan_host_shim(
    cfg: Dict[str, Any], interfaces: List[Dict[str, Any]], actions: List[str]
) -> None:
    if not is_root():
        return
    mv = cfg["macvlan"]
    if not mv["enabled"] or not mv["hostShimEnabled"]:
        return

    by_name = {i["name"]: i for i in interfaces}
    parent = mv["parentInterface"]
    shim_name = mv["hostShimName"]
    if parent not in by_name:
        actions.append(
            f"Aviso shim macvlan: interface pai '{parent}' nao encontrada."
        )
        return

    if shim_name not in by_name:
        rc, _, err = run_cmd(
            ["ip", "link", "add", shim_name, "link", parent, "type", "macvlan", "mode", mv["mode"]],
            timeout=10,
        )
        if rc != 0:
            actions.append(f"Falha ao criar shim macvlan '{shim_name}': {err}")
            return
        actions.append(f"Interface shim macvlan '{shim_name}' criada sobre '{parent}' (modo {mv['mode']}).")

    if mv.get("hostShimIpCidr"):
        run_cmd(["ip", "addr", "replace", mv["hostShimIpCidr"], "dev", shim_name], timeout=10)
    run_cmd(["ip", "link", "set", shim_name, "up"], timeout=10)
    actions.append(f"Interface shim macvlan '{shim_name}' ativada (UP).")


def persist_bridge_config_files(cfg: Dict[str, Any], backend: str, actions: List[str]) -> None:
    if not is_root():
        return
    br = cfg["bridge"]
    if not br["enabled"] or not br["persistConfig"]:
        return

    bridge_name = br["name"]
    uplink = br["uplinkInterface"]
    ipv4_cidr = br["ipv4Cidr"]
    gateway = br["gateway"]
    dns = br["dns"]
    stp_val = "on" if br["stp"] else "off"

    if backend == "systemd-networkd":
        net_dir = pathlib.Path("/etc/systemd/network")
        net_dir.mkdir(parents=True, exist_ok=True)
        netdev_file = net_dir / f"10-gerenciador-lxc-{bridge_name}.netdev"
        netdev_file.write_text(
            f"[NetDev]\nName={bridge_name}\nKind=bridge\n\n[Bridge]\nSTP={'yes' if br['stp'] else 'no'}\nForwardDelaySec={br['forwardDelay']}\n",
            encoding="utf-8",
        )
        os.chmod(netdev_file, 0o644)

        if br["migrateUplink"] and uplink and uplink != bridge_name:
            port_file = net_dir / f"15-gerenciador-lxc-{uplink}.network"
            port_file.write_text(
                f"[Match]\nName={uplink}\n\n[Network]\nBridge={bridge_name}\n",
                encoding="utf-8",
            )
            os.chmod(port_file, 0o644)

            br_net_file = net_dir / f"20-gerenciador-lxc-{bridge_name}.network"
            lines = [f"[Match]\nName={bridge_name}\n\n[Network]"]
            if ipv4_cidr:
                lines.append(f"Address={ipv4_cidr}")
                if gateway:
                    lines.append(f"Gateway={gateway}")
                if dns:
                    lines.append(f"DNS={dns}")
            else:
                lines.append("DHCP=yes")
            br_net_file.write_text("\n".join(lines) + "\n", encoding="utf-8")
            os.chmod(br_net_file, 0o644)
        actions.append(f"Definicao persistente systemd-networkd gravada para '{bridge_name}'.")
    else:
        iface_d = pathlib.Path("/etc/network/interfaces.d")
        if iface_d.is_dir():
            cfg_file = iface_d / f"60-gerenciador-lxc-{bridge_name}.cfg"
            if br["migrateUplink"] and uplink and uplink != bridge_name:
                lines = [
                    "# Gerado pelo Gerenciador de LXC (Bridge Linux)",
                    f"auto {bridge_name}",
                ]
                if ipv4_cidr:
                    iface_obj = ipaddress.IPv4Interface(ipv4_cidr)
                    lines.extend(
                        [
                            f"iface {bridge_name} inet static",
                            f"    address {iface_obj.ip}/{iface_obj.network.prefixlen}",
                            f"    gateway {gateway}",
                            f"    dns-nameservers {dns}",
                        ]
                    )
                else:
                    lines.append(f"iface {bridge_name} inet dhcp")
                lines.extend(
                    [
                        f"    bridge_ports {uplink}",
                        f"    bridge_stp {stp_val}",
                        f"    bridge_fd {br['forwardDelay']}",
                    ]
                )
                cfg_file.write_text("\n".join(lines) + "\n", encoding="utf-8")
                os.chmod(cfg_file, 0o644)
                actions.append(f"Configuracao persistente ifupdown gravada em {cfg_file}.")


def ensure_linux_bridge(
    cfg: Dict[str, Any],
    interfaces: List[Dict[str, Any]],
    mode: str,
    allow_migrate_uplink: bool,
    actions: List[str],
) -> None:
    if not is_root():
        return
    br = cfg["bridge"]
    if not br["enabled"]:
        return

    by_name = {i["name"]: i for i in interfaces}
    bridge_name = br["name"]
    uplink = br["uplinkInterface"]

    # Always ensure lxcbr0 is UP if it exists on Debian 13 (e.g. lxc-net stopped)
    if "lxcbr0" in by_name and by_name["lxcbr0"]["state"] != "UP":
        rc, _, _ = run_cmd(["ip", "link", "set", "lxcbr0", "up"], timeout=8)
        if rc == 0:
            actions.append("Bridge padrao 'lxcbr0' ativada (UP).")

    if bridge_name in by_name:
        if by_name[bridge_name]["state"] != "UP":
            run_cmd(["ip", "link", "set", bridge_name, "up"], timeout=8)
            actions.append(f"Bridge '{bridge_name}' ativada (UP).")
        else:
            actions.append(f"Bridge '{bridge_name}' ja existente e ativa (UP).")
        return

    # During unattended install, create the bridge interface cleanly WITHOUT ripping the active IP
    # off the physical uplink (to guarantee zero SSH / network disconnect during apt install).
    rc, _, err = run_cmd(
        [
            "ip",
            "link",
            "add",
            "name",
            bridge_name,
            "type",
            "bridge",
            "stp_state",
            "1" if br["stp"] else "0",
            "forward_delay",
            str(br["forwardDelay"]),
        ],
        timeout=10,
    )
    if rc != 0:
        actions.append(f"Falha ao criar bridge '{bridge_name}': {err}")
        return

    run_cmd(["ip", "link", "set", bridge_name, "up"], timeout=8)
    actions.append(f"Bridge Linux '{bridge_name}' criada e colocada em UP.")

    if mode == "apply" and allow_migrate_uplink and uplink and uplink != bridge_name and uplink in by_name:
        uplink_info = by_name[uplink]
        if uplink_info["kind"] == "wireless":
            actions.append(
                f"Migracao ignorada: interface '{uplink}' e Wi-Fi e nao suporta bridge L2 tradicional. Use Macvlan ou bridge isolada."
            )
            return

        uplink_ipv4 = br["ipv4Cidr"] or (uplink_info["ipv4"][0] if uplink_info["ipv4"] else "")
        gw = br["gateway"]
        if not uplink_ipv4:
            actions.append(
                f"Migracao de '{uplink}' para '{bridge_name}' ignorada: nenhum IPv4/CIDR encontrado."
            )
            return

        # Atomic-style migration with gateway verification and automatic rollback
        run_cmd(["ip", "link", "set", uplink, "master", bridge_name], timeout=10)
        run_cmd(["ip", "addr", "replace", uplink_ipv4, "dev", bridge_name], timeout=10)
        run_cmd(["ip", "addr", "del", uplink_ipv4, "dev", uplink], timeout=10)
        if gw:
            run_cmd(["ip", "route", "replace", "default", "via", gw, "dev", bridge_name, "onlink"], timeout=10)

        # Verify connectivity to gateway; rollback immediately if unreachable
        reachable = True
        if gw:
            rc_ping, _, _ = run_cmd(["ping", "-c", "1", "-W", "2", gw], timeout=6)
            reachable = rc_ping == 0

        if reachable:
            actions.append(
                f"Uplink '{uplink}' anexado a '{bridge_name}' com IP {uplink_ipv4} e gateway {gw} validado."
            )
        else:
            # Rollback safely
            run_cmd(["ip", "link", "set", uplink, "nomaster"], timeout=10)
            run_cmd(["ip", "addr", "replace", uplink_ipv4, "dev", uplink], timeout=10)
            run_cmd(["ip", "addr", "del", uplink_ipv4, "dev", bridge_name], timeout=10)
            if gw:
                run_cmd(["ip", "route", "replace", "default", "via", gw, "dev", uplink, "onlink"], timeout=10)
            actions.append(
                f"Rollback automatico executado: gateway {gw} nao respondeu apos mover '{uplink}' para '{bridge_name}'. Conexao original restaurada em '{uplink}'."
            )
    elif mode == "install":
        actions.append(
            f"Bridge '{bridge_name}' criada sem alterar o IP ativo de '{uplink}' durante a instalacao (seguro para acesso remoto). Ative a migracao de uplink no painel ou use o driver Macvlan diretamente em '{uplink}'."
        )


def update_lxc_default_conf(cfg: Dict[str, Any], actions: List[str]) -> None:
    if not is_root() or not cfg.get("updateLxcDefaultConf", False):
        return
    conf_path = pathlib.Path("/etc/lxc/default.conf")
    if not conf_path.parent.is_dir():
        return

    existing_lines: List[str] = []
    if conf_path.exists():
        existing_lines = conf_path.read_text(encoding="utf-8").splitlines()

    filtered = [
        line
        for line in existing_lines
        if not line.strip().startswith("lxc.net.0.")
    ]

    driver = cfg["defaultLxcDriver"]
    if driver == "macvlan" and cfg["macvlan"]["enabled"]:
        net_block = [
            "lxc.net.0.type = macvlan",
            f"lxc.net.0.macvlan.mode = {cfg['macvlan']['mode']}",
            f"lxc.net.0.link = {cfg['macvlan']['parentInterface']}",
            "lxc.net.0.flags = up",
        ]
    else:
        net_block = [
            "lxc.net.0.type = veth",
            f"lxc.net.0.link = {cfg['bridge']['name']}",
            "lxc.net.0.flags = up",
        ]

    # Ensure AppArmor nesting defaults remain preserved
    has_apparmor = any(line.strip().startswith("lxc.apparmor.profile") for line in filtered)
    if not has_apparmor:
        filtered.extend(["", "lxc.apparmor.profile = generated", "lxc.apparmor.allow_nesting = 1"])

    content = "\n".join(net_block + [""] + [l for l in filtered if l is not None]).strip() + "\n"
    conf_path.write_text(content, encoding="utf-8")
    os.chmod(conf_path, 0o644)
    actions.append(
        f"/etc/lxc/default.conf atualizado para driver '{driver}' ({net_block[2]})."
    )


def run_validations(cfg: Dict[str, Any]) -> Dict[str, Any]:
    interfaces = detect_interfaces()
    by_name = {i["name"]: i for i in interfaces}
    default_dev, default_gw = detect_default_route()
    backend = detect_network_manager_backend()
    checks: List[Dict[str, Any]] = []

    # 1. Kernel module: bridge
    br_mod_ok = is_kernel_module_loaded("bridge") or pathlib.Path("/sys/class/net").exists()
    checks.append(
        {
            "id": "kernel-bridge",
            "category": "bridge",
            "label": "Modulo de kernel Linux Bridge",
            "status": "ok" if is_kernel_module_loaded("bridge") else "warn",
            "detail": (
                "Modulo 'bridge' carregado no kernel."
                if is_kernel_module_loaded("bridge")
                else "Modulo 'bridge' ainda nao esta listado em /proc/modules (sera carregado ao criar bridge)."
            ),
            "remediation": None if is_kernel_module_loaded("bridge") else "Execute: sudo modprobe bridge",
        }
    )

    # 2. Kernel module: macvlan
    mv_mod_loaded = is_kernel_module_loaded("macvlan")
    checks.append(
        {
            "id": "kernel-macvlan",
            "category": "macvlan",
            "label": "Modulo de kernel Macvlan",
            "status": "ok" if mv_mod_loaded else "warn",
            "detail": (
                "Modulo 'macvlan' carregado e pronto para LXC e Docker."
                if mv_mod_loaded
                else "Modulo 'macvlan' nao esta carregado no momento."
            ),
            "remediation": None if mv_mod_loaded else "Execute: sudo modprobe macvlan",
        }
    )

    # 3. IPv4 forwarding
    ip_fwd = read_sysfs("/proc/sys/net/ipv4/ip_forward")
    checks.append(
        {
            "id": "ipv4-forward",
            "category": "host",
            "label": "Encaminhamento IPv4 (ip_forward)",
            "status": "ok" if ip_fwd == "1" else "warn",
            "detail": (
                "net.ipv4.ip_forward = 1 (roteamento entre host e conteineres habilitado)."
                if ip_fwd == "1"
                else f"net.ipv4.ip_forward = {ip_fwd or '0'} (pode impedir acesso externo em bridges NAT)."
            ),
            "remediation": None if ip_fwd == "1" else "Execute: sudo sysctl -w net.ipv4.ip_forward=1",
        }
    )

    # 4. Primary Uplink & Gateway
    if default_dev and default_gw:
        rc_gw, _, _ = run_cmd(["ping", "-c", "1", "-W", "1", default_gw], timeout=4)
        checks.append(
            {
                "id": "host-uplink",
                "category": "host",
                "label": "Rota padrao e gateway do host",
                "status": "ok" if rc_gw == 0 else "warn",
                "detail": f"Interface padrao '{default_dev}' via gateway {default_gw} ({'acessivel' if rc_gw == 0 else 'sem resposta ICMP'}).",
                "remediation": None if rc_gw == 0 else "Verifique se o gateway bloqueia ICMP ou se o cabo de rede esta conectado.",
            }
        )
    else:
        checks.append(
            {
                "id": "host-uplink",
                "category": "host",
                "label": "Rota padrao e gateway do host",
                "status": "warn",
                "detail": "Nenhuma rota padrao IPv4 detectada no ambiente atual.",
                "remediation": "Verifique 'ip route show default' no servidor.",
            }
        )

    # 5. Linux Bridge status
    br_name = cfg["bridge"]["name"]
    if br_name in by_name and by_name[br_name]["kind"] == "bridge":
        br_info = by_name[br_name]
        ports = br_info["bridgePorts"]
        has_uplink_port = len(ports) > 0
        if br_info["state"] == "UP" and has_uplink_port:
            br_status = "ok"
            br_detail = f"Bridge '{br_name}' ativa (UP) com porta(s): {', '.join(ports)}."
            br_rem = None
        elif br_info["state"] == "UP":
            br_status = "warn"
            br_detail = f"Bridge '{br_name}' existe e esta UP, mas sem interface fisica anexada (sem uplink L2)."
            br_rem = f"Anexe '{cfg['bridge']['uplinkInterface']}' a '{br_name}' (migracao de uplink) ou utilize o driver Macvlan diretamente sobre '{cfg['macvlan']['parentInterface']}'."
        else:
            br_status = "warn"
            br_detail = f"Bridge '{br_name}' existe mas esta {br_info['state']}."
            br_rem = f"Execute: sudo ip link set {br_name} up"
        checks.append(
            {
                "id": "linux-bridge",
                "category": "bridge",
                "label": f"Bridge Linux ({br_name})",
                "status": br_status,
                "detail": br_detail,
                "remediation": br_rem,
            }
        )
    else:
        checks.append(
            {
                "id": "linux-bridge",
                "category": "bridge",
                "label": f"Bridge Linux ({br_name})",
                "status": "error" if cfg["bridge"]["enabled"] else "warn",
                "detail": f"Interface bridge '{br_name}' nao encontrada neste host.",
                "remediation": "Clique em 'Aplicar e validar' para criar a bridge ou execute o script setup-network.py como root.",
            }
        )

    # 6. Macvlan parent interface & shim
    mv_parent = cfg["macvlan"]["parentInterface"]
    if mv_parent in by_name:
        parent_info = by_name[mv_parent]
        is_up = parent_info["state"] == "UP"
        is_wifi = parent_info["kind"] == "wireless"
        shim_name = cfg["macvlan"]["hostShimName"]
        shim_exists = shim_name in by_name
        if is_wifi:
            mv_status = "warn"
            mv_detail = f"Interface pai '{mv_parent}' e Wi-Fi; Macvlan pode ser descartado pelo access point."
            mv_rem = "Prefira uma interface Ethernet cabeada (ex.: enp3s0f0)."
        elif is_up:
            mv_status = "ok"
            shim_note = (
                f" Shim '{shim_name}' ativo ({by_name[shim_name]['state']})."
                if shim_exists
                else " (Shim host opcional desativado.)"
            )
            mv_detail = f"Interface pai '{mv_parent}' ativa (UP) e pronta para Macvlan (modo {cfg['macvlan']['mode']}).{shim_note}"
            mv_rem = None
        else:
            mv_status = "warn"
            mv_detail = f"Interface pai '{mv_parent}' encontrada mas esta {parent_info['state']}."
            mv_rem = f"Ative a interface: sudo ip link set {mv_parent} up"
        checks.append(
            {
                "id": "macvlan-parent",
                "category": "macvlan",
                "label": f"Driver Macvlan ({mv_parent})",
                "status": mv_status,
                "detail": mv_detail,
                "remediation": mv_rem,
            }
        )
    else:
        checks.append(
            {
                "id": "macvlan-parent",
                "category": "macvlan",
                "label": f"Driver Macvlan ({mv_parent})",
                "status": "error" if cfg["macvlan"]["enabled"] else "warn",
                "detail": f"Interface pai '{mv_parent}' nao encontrada para Macvlan.",
                "remediation": "Selecione uma interface ativa do servidor na configuracao do Macvlan.",
            }
        )

    # 7. LXC default.conf alignment
    lxc_conf = pathlib.Path("/etc/lxc/default.conf")
    if lxc_conf.exists():
        text = lxc_conf.read_text(encoding="utf-8")
        type_match = re.search(r"^\s*lxc\.net\.0\.type\s*=\s*(\S+)", text, re.MULTILINE)
        link_match = re.search(r"^\s*lxc\.net\.0\.link\s*=\s*(\S+)", text, re.MULTILINE)
        lxc_type = type_match.group(1) if type_match else "indefinido"
        lxc_link = link_match.group(1) if link_match else "indefinido"
        link_exists = lxc_link in by_name
        checks.append(
            {
                "id": "lxc-default-conf",
                "category": "lxc",
                "label": "Configuracao padrao LXC (/etc/lxc/default.conf)",
                "status": "ok" if link_exists else "warn",
                "detail": f"lxc.net.0.type={lxc_type}, lxc.net.0.link={lxc_link} ({'interface presente' if link_exists else 'interface ausente no host'}).",
                "remediation": None if link_exists else "Aplique a configuracao para alinhar /etc/lxc/default.conf com uma interface ativa.",
            }
        )
    else:
        checks.append(
            {
                "id": "lxc-default-conf",
                "category": "lxc",
                "label": "Configuracao padrao LXC (/etc/lxc/default.conf)",
                "status": "warn",
                "detail": "/etc/lxc/default.conf nao encontrado (LXC pode nao estar instalado neste ambiente).",
                "remediation": None,
            }
        )

    # 8. Docker Bridge & Macvlan networks
    if check_docker_available():
        dck_br = inspect_docker_network(cfg["bridge"]["dockerBridgeName"])
        dck_mv = inspect_docker_network(cfg["macvlan"]["dockerMacvlanName"])
        ok_both = bool(dck_br and (dck_mv or not cfg["macvlan"]["dockerMacvlanEnabled"]))
        parts = [
            f"bridge '{cfg['bridge']['dockerBridgeName']}': {'OK' if dck_br else 'nao criada'}",
            f"macvlan '{cfg['macvlan']['dockerMacvlanName']}': {'OK' if dck_mv else 'nao criada'}",
        ]
        checks.append(
            {
                "id": "docker-networks",
                "category": "docker",
                "label": "Redes Docker (bridge e macvlan)",
                "status": "ok" if ok_both else "warn",
                "detail": " · ".join(parts),
                "remediation": None if ok_both else "Clique em 'Aplicar e validar' para provisionar as redes Docker automaticamente.",
            }
        )
    else:
        checks.append(
            {
                "id": "docker-networks",
                "category": "docker",
                "label": "Redes Docker (bridge e macvlan)",
                "status": "warn",
                "detail": "Docker daemon nao detectado em execucao (opcional; verificado automaticamente se instalado).",
                "remediation": None,
            }
        )

    overall = "ok"
    if any(c["status"] == "error" for c in checks):
        overall = "error"
    elif any(c["status"] == "warn" for c in checks):
        overall = "warn"

    return {
        "generatedAt": utc_now(),
        "hostname": os.uname().nodename if hasattr(os, "uname") else "host",
        "isRoot": is_root(),
        "networkBackend": backend,
        "defaultRouteInterface": default_dev,
        "defaultGateway": default_gw,
        "overallStatus": overall,
        "interfaces": interfaces,
        "checks": checks,
    }


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Provisionamento e validacao de redes Bridge e Macvlan para LXC e Docker."
    )
    parser.add_argument(
        "--mode",
        choices=["validate", "install", "apply"],
        default="validate",
        help="Modo de operacao (padrao: validate).",
    )
    parser.add_argument(
        "--config",
        default=DEFAULT_CONFIG_PATH,
        help="Caminho do arquivo JSON de configuracao de rede.",
    )
    parser.add_argument(
        "--report",
        default=DEFAULT_REPORT_PATH,
        help="Caminho onde salvar o relatorio de validacao JSON.",
    )
    parser.add_argument(
        "--migrate-uplink",
        action="store_true",
        help="Permite migrar o IP/uplink fisico para a bridge (apenas no modo apply).",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        help="Imprime o resultado estruturado em JSON no stdout.",
    )
    args = parser.parse_args()

    interfaces = detect_interfaces()
    cfg = load_or_init_config(
        args.config, interfaces, create_if_missing=(args.mode in ("install", "apply"))
    )
    actions: List[str] = []

    if args.mode in ("install", "apply"):
        ensure_modules_and_sysctl(actions)
        allow_migrate = args.mode == "apply" and (
            args.migrate_uplink or bool(cfg["bridge"].get("migrateUplink", False))
        )
        ensure_linux_bridge(cfg, interfaces, args.mode, allow_migrate, actions)
        # Re-detect after bridge creation so subsequent steps see updated state
        interfaces = detect_interfaces()
        ensure_macvlan_host_shim(cfg, interfaces, actions)
        interfaces = detect_interfaces()

        backend = detect_network_manager_backend()
        if args.mode == "apply":
            persist_bridge_config_files(cfg, backend, actions)
            update_lxc_default_conf(cfg, actions)
        ensure_docker_bridge_network(cfg, actions)
        ensure_docker_macvlan_network(cfg, interfaces, actions)

    report = run_validations(cfg)
    report["mode"] = args.mode
    report["actions"] = actions

    if is_root() and args.report:
        try:
            atomic_write_json(args.report, report, 0o600)
        except OSError:
            pass

    payload = {
        "config": cfg,
        "report": report,
    }

    if args.json:
        print(json.dumps(payload, ensure_ascii=False))
    else:
        print(f"=== Gerenciador de LXC · Rede Bridge & Macvlan ({args.mode}) ===")
        print(
            f"Host: {report['hostname']} | Backend: {report['networkBackend']} | Status: {report['overallStatus'].upper()}"
        )
        if actions:
            print("\nAcoes executadas:")
            for act in actions:
                print(f"  - {act}")
        print("\nValidacoes:")
        for chk in report["checks"]:
            tag = chk["status"].upper().ljust(5)
            print(f"  [{tag}] {chk['label']}: {chk['detail']}")
            if chk.get("remediation"):
                print(f"          -> {chk['remediation']}")

    # Never break apt/dpkg installation with non-zero exit when only warnings exist
    if args.mode == "install":
        return 0
    return 0


if __name__ == "__main__":
    sys.exit(main())
