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
import socket
import subprocess
import sys
import time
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


def _has_active_ifupdown_config(interfaces_path: pathlib.Path = pathlib.Path("/etc/network/interfaces")) -> bool:
    if not interfaces_path.exists():
        return False
    try:
        text = interfaces_path.read_text(encoding="utf-8", errors="ignore")
    except OSError:
        return False
    for match in re.finditer(r"^\s*iface\s+([^\s]+)\s+inet", text, re.MULTILINE):
        if match.group(1) != "lo":
            return True
    return False


def detect_network_manager_backend() -> str:
    if shutil.which("nmcli"):
        rc, out, _ = run_cmd(["systemctl", "is-active", "NetworkManager"])
        if rc == 0 and out == "active":
            return "NetworkManager"
    # No Debian 13, /etc/network/interfaces (ifupdown) tem prioridade quando possui interfaces reais configuradas
    if _has_active_ifupdown_config():
        return "ifupdown"
    rc, out, _ = run_cmd(["systemctl", "is-active", "systemd-networkd"])
    if rc == 0 and out == "active":
        return "systemd-networkd"
    if pathlib.Path("/etc/network/interfaces").exists():
        return "ifupdown"
    return "iproute2"


DOCKER_AUTO_BRIDGE_RE = re.compile(r"^(?:docker\d+|br-[0-9a-f]{12})$")
SYSTEM_NAT_BRIDGES = {"lxcbr0", "virbr0"}
MANAGED_BEGIN_MARKER = "# BEGIN gerenciador-lxc bridge"
MANAGED_END_MARKER = "# END gerenciador-lxc bridge"


def verify_bridge_exists(bridge_name: str) -> Dict[str, Any]:
    """Verificacao robusta e em tempo real da existencia da bridge via 'ip link show' e sysfs."""
    safe_name = validate_iface_name(bridge_name, "")
    if not safe_name:
        return {"exists": False, "isBridge": False, "state": "MISSING", "adminUp": False, "source": "invalid"}

    # 1. Consulta direta ao kernel via 'ip -j -d link show dev <bridge>'
    rc, out, _ = run_cmd(["ip", "-j", "-d", "link", "show", "dev", safe_name], timeout=6)
    if rc == 0 and out:
        try:
            items = json.loads(out)
            if isinstance(items, list) and items:
                item = items[0]
                flags = item.get("flags") or []
                operstate = str(item.get("operstate") or "UNKNOWN").upper()
                link_info = item.get("linkinfo") or {}
                info_kind = str(link_info.get("info_kind") or "")
                is_bridge = info_kind == "bridge" or pathlib.Path(f"/sys/class/net/{safe_name}/bridge").is_dir()
                admin_up = "UP" in flags or operstate == "UP"
                return {
                    "exists": True,
                    "isBridge": is_bridge,
                    "state": operstate,
                    "adminUp": admin_up,
                    "source": "ip-link-json",
                }
        except json.JSONDecodeError:
            pass

    # 2. Fallback textual caso 'ip -j' nao esteja disponivel na versao do iproute2
    rc_txt, out_txt, _ = run_cmd(["ip", "-d", "link", "show", "dev", safe_name], timeout=6)
    if rc_txt == 0 and out_txt:
        is_bridge = bool(re.search(r"\bbridge\b", out_txt)) or pathlib.Path(
            f"/sys/class/net/{safe_name}/bridge"
        ).is_dir()
        state_match = re.search(r"\bstate\s+([A-Z]+)\b", out_txt)
        operstate = state_match.group(1) if state_match else "UNKNOWN"
        flags_match = re.search(r"<([^>]+)>", out_txt)
        flag_list = flags_match.group(1).split(",") if flags_match else []
        admin_up = "UP" in flag_list or operstate == "UP"
        return {
            "exists": True,
            "isBridge": is_bridge,
            "state": operstate,
            "adminUp": admin_up,
            "source": "ip-link-text",
        }

    # 3. Verificacao final no sysfs
    sys_dir = pathlib.Path(f"/sys/class/net/{safe_name}")
    if sys_dir.exists():
        is_bridge = (sys_dir / "bridge").is_dir()
        operstate = read_sysfs(str(sys_dir / "operstate")).upper() or "UNKNOWN"
        admin_up = _is_bridge_admin_up(safe_name, operstate)
        return {
            "exists": True,
            "isBridge": is_bridge,
            "state": operstate,
            "adminUp": admin_up,
            "source": "sysfs",
        }

    return {"exists": False, "isBridge": False, "state": "MISSING", "adminUp": False, "source": "ip-link"}


def list_live_host_bridges() -> List[Dict[str, Any]]:
    """Lista todas as bridges Linux ativas no kernel via 'ip link show type bridge' (ignorando bridges Docker)."""
    found: Dict[str, Dict[str, Any]] = {}
    rc, out, _ = run_cmd(["ip", "-j", "-d", "link", "show", "type", "bridge"], timeout=6)
    if rc == 0 and out:
        try:
            items = json.loads(out)
            if isinstance(items, list):
                for item in items:
                    name = str(item.get("ifname") or "")
                    if not name or DOCKER_AUTO_BRIDGE_RE.match(name):
                        continue
                    flags = item.get("flags") or []
                    operstate = str(item.get("operstate") or "UNKNOWN").upper()
                    found[name] = {
                        "name": name,
                        "kind": "bridge",
                        "state": operstate,
                        "adminUp": "UP" in flags or operstate == "UP",
                        "bridgePorts": sorted(
                            p.name for p in pathlib.Path(f"/sys/class/net/{name}/brif").iterdir()
                        )
                        if pathlib.Path(f"/sys/class/net/{name}/brif").is_dir()
                        else [],
                    }
        except json.JSONDecodeError:
            pass

    if not found:
        rc_txt, out_txt, _ = run_cmd(["ip", "-o", "link", "show", "type", "bridge"], timeout=6)
        if rc_txt == 0 and out_txt:
            for line in out_txt.splitlines():
                m = re.match(r"^\d+:\s+([^:@]+)[@:]", line.strip())
                if not m:
                    continue
                name = m.group(1).strip()
                if not name or DOCKER_AUTO_BRIDGE_RE.match(name):
                    continue
                state_match = re.search(r"\bstate\s+([A-Z]+)\b", line)
                flags_match = re.search(r"<([^>]+)>", line)
                flag_list = flags_match.group(1).split(",") if flags_match else []
                operstate = state_match.group(1) if state_match else "UNKNOWN"
                found[name] = {
                    "name": name,
                    "kind": "bridge",
                    "state": operstate,
                    "adminUp": "UP" in flag_list or operstate == "UP",
                    "bridgePorts": sorted(
                        p.name for p in pathlib.Path(f"/sys/class/net/{name}/brif").iterdir()
                    )
                    if pathlib.Path(f"/sys/class/net/{name}/brif").is_dir()
                    else [],
                }

    return list(found.values())


def _strip_managed_block(text: str) -> str:
    pattern = re.compile(
        rf"\n?{re.escape(MANAGED_BEGIN_MARKER)}.*?{re.escape(MANAGED_END_MARKER)}\n?",
        re.DOTALL,
    )
    return pattern.sub("\n", text)


def _find_ifupdown_bridges_in_text(text: str) -> List[str]:
    """Encontra nomes de bridges definidos em stanzas ifupdown (com diretiva bridge_ports)."""
    bridges: List[str] = []
    current_iface: Optional[str] = None
    for raw_line in text.splitlines():
        stripped = raw_line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        m_iface = re.match(r"^iface\s+([^\s]+)\s+", stripped)
        if m_iface:
            current_iface = m_iface.group(1)
            continue
        if re.match(r"^(?:auto|allow-hotplug|mapping|source|source-directory)\b", stripped):
            current_iface = None
            continue
        if current_iface and re.match(r"^bridge_ports\b", stripped):
            if current_iface not in bridges:
                bridges.append(current_iface)
    return bridges


def detect_configured_ifupdown_bridges(
    interfaces_path: pathlib.Path = pathlib.Path("/etc/network/interfaces"),
    interfaces_d_dir: pathlib.Path = pathlib.Path("/etc/network/interfaces.d"),
    exclude_managed: bool = False,
) -> List[Tuple[str, str]]:
    """Retorna lista de (bridge_name, file_path) ja declaradas em /etc/network/interfaces*."""
    found: List[Tuple[str, str]] = []
    files: List[pathlib.Path] = []
    if interfaces_path.exists():
        files.append(interfaces_path)
    if interfaces_d_dir.is_dir():
        files.extend(p for p in sorted(interfaces_d_dir.iterdir()) if p.is_file())
    for fp in files:
        try:
            text = fp.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue
        if exclude_managed:
            text = _strip_managed_block(text)
        for br_name in _find_ifupdown_bridges_in_text(text):
            found.append((br_name, str(fp)))
    return found


def detect_existing_host_bridges(
    interfaces: List[Dict[str, Any]],
    include_system_nat: bool = False,
) -> List[Dict[str, Any]]:
    """Retorna bridges Linux reais do host (ignora bridges Docker e, por padrao, NAT internos como lxcbr0 sem configuracao manual), ordenadas por prioridade."""
    configured_ifupdown = {name for name, _ in detect_configured_ifupdown_bridges()}

    by_name = {
        i["name"]: i
        for i in interfaces
        if i["kind"] == "bridge" and not DOCKER_AUTO_BRIDGE_RE.match(i["name"])
    }
    # Garante visibilidade mesmo se uma bridge nao tiver IPv4 no snapshot 'ip addr show'
    for live_br in list_live_host_bridges():
        if live_br["name"] not in by_name:
            by_name[live_br["name"]] = {
                "name": live_br["name"],
                "kind": "bridge",
                "state": live_br["state"],
                "mac": "",
                "ipv4": [],
                "master": None,
                "bridgePorts": live_br["bridgePorts"],
                "isDefaultRoute": False,
            }

    candidates: List[Dict[str, Any]] = []
    for item in by_name.values():
        name = item["name"]
        if not include_system_nat and name in SYSTEM_NAT_BRIDGES:
            # So considera lxcbr0/virbr0 como bridge principal do host se foi configurada manualmente ou tem porta fisica
            if name not in configured_ifupdown and not item.get("bridgePorts"):
                continue
        candidates.append(item)

    def sort_key(item: Dict[str, Any]) -> Tuple[int, int, int, int, str]:
        is_default = 0 if item.get("isDefaultRoute") else 1
        has_ports = 0 if item.get("bridgePorts") else 1
        not_lxcbr = 0 if item["name"] not in SYSTEM_NAT_BRIDGES else 1
        is_up = 0 if item.get("state") == "UP" else 1
        return (is_default, has_ports, not_lxcbr, is_up, item["name"])

    candidates.sort(key=sort_key)
    return candidates


def existing_bridge_config_detected(
    bridge_name: str,
    exclude_managed: bool = False,
    interfaces_path: pathlib.Path = pathlib.Path("/etc/network/interfaces"),
    interfaces_d_dir: pathlib.Path = pathlib.Path("/etc/network/interfaces.d"),
) -> Optional[str]:
    """Verifica se ja existe configuracao persistente para a bridge (ou outra bridge manual) no sistema para nao sobrescrever."""
    if interfaces_path.exists():
        try:
            text = interfaces_path.read_text(encoding="utf-8", errors="ignore")
            scan_text = _strip_managed_block(text) if exclude_managed else text
            if re.search(rf"^\s*iface\s+{re.escape(bridge_name)}\b", scan_text, re.MULTILINE):
                return str(interfaces_path)
            manual_bridges = _find_ifupdown_bridges_in_text(scan_text)
            if manual_bridges:
                return f"{interfaces_path} (bridge '{manual_bridges[0]}')"
        except OSError:
            pass

    if interfaces_d_dir.is_dir():
        for entry in sorted(interfaces_d_dir.iterdir()):
            if not entry.is_file():
                continue
            try:
                text = entry.read_text(encoding="utf-8", errors="ignore")
                scan_text = _strip_managed_block(text) if exclude_managed else text
                if re.search(rf"^\s*iface\s+{re.escape(bridge_name)}\b", scan_text, re.MULTILINE):
                    return str(entry)
                manual_bridges = _find_ifupdown_bridges_in_text(scan_text)
                if manual_bridges:
                    return f"{entry} (bridge '{manual_bridges[0]}')"
            except OSError:
                continue

    netd_dir = pathlib.Path("/etc/systemd/network")
    if netd_dir.is_dir():
        for entry in sorted(netd_dir.iterdir()):
            if not entry.is_file():
                continue
            if exclude_managed and entry.name.startswith("10-gerenciador-lxc-"):
                continue
            try:
                text = entry.read_text(encoding="utf-8", errors="ignore")
                if re.search(rf"^\s*Name\s*=\s*{re.escape(bridge_name)}\s*$", text, re.MULTILINE):
                    return str(entry)
            except OSError:
                continue

    if shutil.which("nmcli"):
        rc, out, _ = run_cmd(["nmcli", "-t", "-f", "DEVICE,TYPE", "con", "show"], timeout=6)
        if rc == 0 and out:
            for line in out.splitlines():
                parts = line.split(":")
                if len(parts) >= 2 and parts[0].strip() == bridge_name and "bridge" in parts[1].lower():
                    return f"NetworkManager ({bridge_name})"

    return None


def build_default_config(interfaces: List[Dict[str, Any]]) -> Dict[str, Any]:
    uplink, host_cidr, gw = pick_primary_uplink(interfaces)
    existing_bridges = detect_existing_host_bridges(interfaces)
    detected_bridge_name = existing_bridges[0]["name"] if existing_bridges else "br0"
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
            "name": detected_bridge_name,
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


def _comment_out_uplink_stanza(text: str, uplink: str) -> str:
    """Comenta de forma segura a stanza anterior da interface fisica ao migra-la para a bridge em /etc/network/interfaces."""
    out_lines: List[str] = []
    in_uplink_stanza = False
    for line in text.splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            in_uplink_stanza = False
            out_lines.append(line)
            continue
        if re.match(rf"^(?:auto|allow-hotplug)\s+{re.escape(uplink)}\b", stripped):
            out_lines.append(f"# [gerenciador-lxc] {line}")
            continue
        if re.match(rf"^iface\s+{re.escape(uplink)}\b", stripped):
            in_uplink_stanza = True
            out_lines.append(f"# [gerenciador-lxc] {line}")
            continue
        if in_uplink_stanza:
            if line[:1].isspace():
                out_lines.append(f"# [gerenciador-lxc] {line}")
                continue
            in_uplink_stanza = False
        out_lines.append(line)
    return "\n".join(out_lines)


def persist_bridge_config_files(
    cfg: Dict[str, Any],
    backend: str,
    actions: List[str],
    mode: str = "apply",
    interfaces_path: pathlib.Path = pathlib.Path("/etc/network/interfaces"),
    interfaces_d_dir: pathlib.Path = pathlib.Path("/etc/network/interfaces.d"),
) -> None:
    if not is_root():
        return
    br = cfg["bridge"]
    if not br["enabled"] or not br["persistConfig"]:
        return

    bridge_name = br["name"]
    if bridge_name in SYSTEM_NAT_BRIDGES:
        actions.append(
            f"Bridge NAT do sistema '{bridge_name}' e gerenciada pelo servico lxc-net/libvirt — nao gravada em {interfaces_path}."
        )
        return
    # Nunca sobrescreve bridges configuradas manualmente pelo administrador (fora do bloco gerenciado)
    existing_manual = existing_bridge_config_detected(
        bridge_name,
        exclude_managed=True,
        interfaces_path=interfaces_path,
        interfaces_d_dir=interfaces_d_dir,
    )
    if existing_manual:
        actions.append(
            f"Configuracao persistente de bridge ja existe em {existing_manual} — preservada sem sobrescrever."
        )
        return

    # Durante --mode install, se nosso proprio bloco gerenciado ja existe, tambem preserva sem sobrescrever
    if mode == "install":
        existing_any = existing_bridge_config_detected(
            bridge_name,
            exclude_managed=False,
            interfaces_path=interfaces_path,
            interfaces_d_dir=interfaces_d_dir,
        )
        if existing_any:
            actions.append(
                f"Configuracao persistente da bridge '{bridge_name}' ja presente em {existing_any} — preservada na reinstalacao."
            )
            return

    uplink = br["uplinkInterface"]
    ipv4_cidr = br["ipv4Cidr"]
    gateway = br["gateway"]
    dns = br["dns"]
    stp_val = "on" if br["stp"] else "off"
    do_migrate = mode == "apply" and bool(br.get("migrateUplink", False)) and bool(uplink) and uplink != bridge_name

    if backend == "systemd-networkd":
        net_dir = pathlib.Path("/etc/systemd/network")
        net_dir.mkdir(parents=True, exist_ok=True)
        netdev_file = net_dir / f"10-gerenciador-lxc-{bridge_name}.netdev"
        netdev_file.write_text(
            f"[NetDev]\nName={bridge_name}\nKind=bridge\n\n[Bridge]\nSTP={'yes' if br['stp'] else 'no'}\nForwardDelaySec={br['forwardDelay']}\n",
            encoding="utf-8",
        )
        os.chmod(netdev_file, 0o644)

        if do_migrate:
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
        return

    # Debian 13 ifupdown (/etc/network/interfaces)
    if not interfaces_path.exists():
        # Cria apenas se /etc/network existir no sistema
        if not interfaces_path.parent.is_dir():
            return
        interfaces_path.write_text(
            "source /etc/network/interfaces.d/*\n\nauto lo\niface lo inet loopback\n",
            encoding="utf-8",
        )
        os.chmod(interfaces_path, 0o644)

    original_text = interfaces_path.read_text(encoding="utf-8", errors="ignore")
    backup_path = interfaces_path.with_name(f"{interfaces_path.name}.bak-gerenciador-lxc")
    if not backup_path.exists():
        try:
            backup_path.write_text(original_text, encoding="utf-8")
            os.chmod(backup_path, 0o644)
        except OSError:
            pass

    base_text = _strip_managed_block(original_text).rstrip()
    block_lines: List[str] = [MANAGED_BEGIN_MARKER]

    if do_migrate:
        base_text = _comment_out_uplink_stanza(base_text, uplink)
        block_lines.extend(
            [
                f"# Bridge Linux '{bridge_name}' com uplink fisico '{uplink}' (Debian 13 ifupdown)",
                f"auto {uplink}",
                f"iface {uplink} inet manual",
                "",
                f"auto {bridge_name}",
            ]
        )
        if ipv4_cidr:
            iface_obj = ipaddress.IPv4Interface(ipv4_cidr)
            block_lines.extend(
                [
                    f"iface {bridge_name} inet static",
                    f"    address {iface_obj.ip}/{iface_obj.network.prefixlen}",
                ]
            )
            if gateway:
                block_lines.append(f"    gateway {gateway}")
            if dns:
                block_lines.append(f"    dns-nameservers {dns}")
        else:
            block_lines.append(f"iface {bridge_name} inet dhcp")
        block_lines.extend(
            [
                f"    bridge_ports {uplink}",
                f"    bridge_stp {stp_val}",
                f"    bridge_fd {br['forwardDelay']}",
            ]
        )
    else:
        block_lines.extend(
            [
                f"# Bridge Linux '{bridge_name}' criada em modo seguro sem alterar o uplink ativo ({uplink})",
                f"auto {bridge_name}",
                f"iface {bridge_name} inet manual",
                "    bridge_ports none",
                f"    bridge_stp {stp_val}",
                f"    bridge_fd {br['forwardDelay']}",
                "    up ip link set $IFACE up",
            ]
        )

    block_lines.append(MANAGED_END_MARKER)
    new_content = f"{base_text}\n\n" + "\n".join(block_lines) + "\n"
    tmp_file = interfaces_path.with_name(f".{interfaces_path.name}.tmp")
    tmp_file.write_text(new_content, encoding="utf-8")
    os.chmod(tmp_file, 0o644)
    os.replace(tmp_file, interfaces_path)
    actions.append(
        f"Bridge '{bridge_name}' persistida em {interfaces_path} (Debian 13 ifupdown"
        + (f" com bridge_ports {uplink}" if do_migrate else " em modo seguro bridge_ports none, sem derrubar o uplink ativo")
        + ")."
    )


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

    # Se um install anterior adotou automaticamente lxcbr0/virbr0 (sem configuracao manual em /etc/network/interfaces),
    # usa 'br0' para criar a ponte real do host sem conflitar com o lxc-net.
    if mode == "install" and bridge_name in SYSTEM_NAT_BRIDGES:
        configured_ifupdown = {name for name, _ in detect_configured_ifupdown_bridges()}
        if bridge_name not in configured_ifupdown:
            bridge_name = "br0"
            br["name"] = "br0"

    # 1. Verificacao direta em tempo real via 'ip link show dev <bridge_name>' antes de qualquer criacao
    live_target = verify_bridge_exists(bridge_name)
    if live_target["exists"]:
        if not live_target["isBridge"]:
            actions.append(
                f"Interface '{bridge_name}' ja existe no host e nao e uma bridge (verificado via ip link show) — criacao abortada para evitar sobrescrita."
            )
            return

        if not live_target["adminUp"]:
            rc, _, _ = run_cmd(["ip", "link", "set", bridge_name, "up"], timeout=8)
            if rc == 0:
                actions.append(
                    f"Bridge existente '{bridge_name}' confirmada via ip link show, preservada sem sobrescrever e colocada em UP."
                )
            else:
                actions.append(
                    f"Bridge existente '{bridge_name}' confirmada via ip link show e preservada (estado: {live_target['state']})."
                )
        else:
            actions.append(
                f"Bridge existente '{bridge_name}' confirmada via ip link show e preservada sem sobrescrever (ativa/UP)."
            )
        _run_post_bridge_connectivity_action(bridge_name, cfg, actions)
        return

    # 2. Verificacao global via 'ip link show type bridge' + snapshot: se qualquer outra bridge real do host existir, reutiliza em vez de criar uma ponte duplicada
    existing_bridges = detect_existing_host_bridges(interfaces)
    if existing_bridges:
        reused = existing_bridges[0]
        reused_name = reused["name"]
        br["name"] = reused_name
        live_reused = verify_bridge_exists(reused_name)
        if not live_reused["adminUp"]:
            rc, _, _ = run_cmd(["ip", "link", "set", reused_name, "up"], timeout=8)
            if rc == 0:
                actions.append(
                    f"Bridge existente '{reused_name}' detectada via ip link show e colocada em UP — nenhuma outra ponte foi criada."
                )
            else:
                actions.append(
                    f"Bridge existente '{reused_name}' reutilizada sem criar outra ponte (estado: {live_reused['state']})."
                )
        else:
            actions.append(
                f"Bridge existente '{reused_name}' ja ativa no servidor (ip link show) — reutilizada sem criar outra ponte nem sobrescrever configuracoes."
            )
        _run_post_bridge_connectivity_action(reused_name, cfg, actions)
        return

    # 3. Somente cria uma nova bridge quando 'ip link show' confirmar ausencia total de pontes de host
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
    actions.append(
        f"Bridge Linux '{bridge_name}' criada (verificado via ip link show que nenhuma ponte previa existia) e colocada em UP."
    )

    if mode == "apply" and allow_migrate_uplink and uplink and uplink != bridge_name and uplink in by_name:
        uplink_info = by_name[uplink]
        if uplink_info["kind"] == "wireless":
            actions.append(
                f"Migracao ignorada: interface '{uplink}' e Wi-Fi e nao suporta bridge L2 tradicional. Use Macvlan ou bridge isolada."
            )
            _run_post_bridge_connectivity_action(bridge_name, cfg, actions)
            return

        uplink_ipv4 = br["ipv4Cidr"] or (uplink_info["ipv4"][0] if uplink_info["ipv4"] else "")
        gw = br["gateway"]
        if not uplink_ipv4:
            actions.append(
                f"Migracao de '{uplink}' para '{bridge_name}' ignorada: nenhum IPv4/CIDR encontrado."
            )
            _run_post_bridge_connectivity_action(bridge_name, cfg, actions)
            return

        # Atomic-style migration with gateway verification and automatic rollback
        run_cmd(["ip", "link", "set", uplink, "master", bridge_name], timeout=10)
        run_cmd(["ip", "addr", "replace", uplink_ipv4, "dev", bridge_name], timeout=10)
        run_cmd(["ip", "addr", "del", uplink_ipv4, "dev", uplink], timeout=10)
        if gw:
            run_cmd(["ip", "route", "replace", "default", "via", gw, "dev", bridge_name, "onlink"], timeout=10)

        # Verify connectivity to gateway (ICMP ping + TCP socket fallback); rollback immediately if unreachable
        reachable = True
        if gw:
            rc_ping, _, _ = run_cmd(["ping", "-I", bridge_name, "-c", "1", "-W", "2", gw], timeout=6)
            if rc_ping == 0:
                reachable = True
            else:
                sock_ok, _, _ = _tcp_socket_probe(gw, 53, bind_iface=bridge_name, timeout=2.0)
                if not sock_ok:
                    sock_ok, _, _ = _tcp_socket_probe("1.1.1.1", 443, bind_iface=bridge_name, timeout=2.0)
                reachable = sock_ok

        if reachable:
            actions.append(
                f"Uplink '{uplink}' anexado a '{bridge_name}' com IP {uplink_ipv4} e conectividade via gateway {gw} validada."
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

    _run_post_bridge_connectivity_action(bridge_name, cfg, actions)


def _run_post_bridge_connectivity_action(
    bridge_name: str,
    cfg: Dict[str, Any],
    actions: List[str],
) -> None:
    """Executa teste imediato de conectividade logo apos verificar/provisionar a bridge."""
    refreshed = detect_interfaces()
    by_name = {i["name"]: i for i in refreshed}
    br_info = by_name.get(bridge_name)
    if not br_info:
        live = verify_bridge_exists(bridge_name)
        br_info = {
            "name": bridge_name,
            "kind": "bridge" if live["isBridge"] else "unknown",
            "state": live["state"],
            "ipv4": [],
            "bridgePorts": [],
        }
    _, default_gw = detect_default_route()
    result = test_bridge_connectivity(bridge_name, br_info, cfg, default_gw)
    actions.append(
        f"Teste de conectividade da bridge '{bridge_name}' [{result['status'].upper()}]: {result['detail']}"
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


def _parse_ping_metrics(output: str) -> Tuple[Optional[str], Optional[str]]:
    """Extrai latencia media (ms) e percentual de perda de pacotes da saida do ping."""
    loss_match = re.search(r"(\d+(?:\.\d+)?)%\s+packet loss", output)
    loss_str = f"{loss_match.group(1)}%" if loss_match else None

    rtt_match = re.search(
        r"(?:rtt|round-trip)\s+min/avg/max(?:/\w+)?\s*=\s*[\d.]+/([\d.]+)/",
        output,
    )
    if rtt_match:
        return f"{rtt_match.group(1)} ms", loss_str

    time_match = re.search(r"time[=<]\s*([\d.]+)\s*ms", output)
    if time_match:
        return f"{time_match.group(1)} ms", loss_str

    return None, loss_str


def _is_bridge_admin_up(br_name: str, oper_state: str) -> bool:
    flags_raw = read_sysfs(f"/sys/class/net/{br_name}/flags")
    if flags_raw:
        try:
            return bool(int(flags_raw, 16) & 0x1)
        except ValueError:
            pass
    return oper_state == "UP"


def _read_bridge_port_states(ports: List[str]) -> Dict[str, str]:
    state_map = {
        "0": "DISABLED",
        "1": "LISTENING",
        "2": "LEARNING",
        "3": "FORWARDING",
        "4": "BLOCKING",
    }
    result: Dict[str, str] = {}
    for port in ports:
        raw = read_sysfs(f"/sys/class/net/{port}/brport/state")
        result[port] = state_map.get(raw, "UNKNOWN") if raw else "UNKNOWN"
    return result


def _tcp_socket_probe(
    host: str,
    port: int,
    bind_iface: Optional[str] = None,
    timeout: float = 2.0,
) -> Tuple[bool, Optional[str], Optional[str]]:
    """Testa conectividade TCP via socket (com SO_BINDTODEVICE opcional quando root)."""
    sock: Optional[socket.socket] = None
    try:
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        sock.settimeout(timeout)
        if bind_iface and hasattr(socket, "SO_BINDTODEVICE") and is_root():
            try:
                sock.setsockopt(
                    socket.SOL_SOCKET,
                    socket.SO_BINDTODEVICE,
                    (bind_iface + "\0").encode("utf-8"),
                )
            except OSError:
                pass
        t0 = time.monotonic()
        sock.connect((host, port))
        elapsed_ms = (time.monotonic() - t0) * 1000.0
        return True, f"{elapsed_ms:.1f} ms", None
    except OSError as exc:
        return False, None, str(exc)
    finally:
        if sock is not None:
            try:
                sock.close()
            except OSError:
                pass


def _local_ip_socket_bind_check(ip_addr: str) -> bool:
    """Valida se o IP local da bridge aceita bind de socket no stack IPv4 do host."""
    sock: Optional[socket.socket] = None
    try:
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        sock.bind((ip_addr, 0))
        return True
    except OSError:
        return False
    finally:
        if sock is not None:
            try:
                sock.close()
            except OSError:
                pass


def test_bridge_connectivity(
    br_name: str,
    br_info: Dict[str, Any],
    cfg: Dict[str, Any],
    default_gw: Optional[str],
) -> Dict[str, Any]:
    """Executa teste ativo de conectividade da bridge (carrier, STP, ping ICMP + socket TCP/bind)."""
    oper_state = br_info.get("state", "UNKNOWN")
    admin_up = _is_bridge_admin_up(br_name, oper_state)
    carrier = read_sysfs(f"/sys/class/net/{br_name}/carrier")
    has_carrier = carrier == "1" or oper_state == "UP"
    ports = br_info.get("bridgePorts", []) or []
    port_states = _read_bridge_port_states(ports)
    ipv4_list = br_info.get("ipv4", []) or []

    port_summary = ""
    if ports:
        port_parts = [f"{p}({port_states.get(p, '?')})" for p in ports]
        port_summary = f" Portas: {', '.join(port_parts)}."

    if not admin_up:
        return {
            "id": "bridge-connectivity",
            "category": "bridge",
            "label": f"Teste de conexao da bridge ({br_name})",
            "status": "warn",
            "detail": f"Bridge '{br_name}' esta administrativamente DOWN (carrier={carrier or '0'}).{port_summary}",
            "remediation": f"Ative a bridge com: sudo ip link set {br_name} up",
        }

    target_gw = validate_ipv4(cfg.get("bridge", {}).get("gateway", "")) or default_gw
    target_dns = validate_ipv4(cfg.get("bridge", {}).get("dns", ""))

    # Identifica se a bridge possui IPv4 na mesma sub-rede do gateway (ponte LAN/roteada)
    routed_gw_match = False
    bridge_primary_ip: Optional[str] = None
    for cidr in ipv4_list:
        try:
            iface_obj = ipaddress.IPv4Interface(cidr)
            if bridge_primary_ip is None:
                bridge_primary_ip = str(iface_obj.ip)
            if target_gw and ipaddress.IPv4Address(target_gw) in iface_obj.network:
                routed_gw_match = True
        except ValueError:
            continue

    # Caso 1: Bridge roteada na LAN (mesma sub-rede do gateway)
    if routed_gw_match and target_gw:
        rc_gw, out_gw, err_gw = run_cmd(
            ["ping", "-I", br_name, "-c", "2", "-W", "2", target_gw],
            timeout=6,
        )
        rtt_gw, loss_gw = _parse_ping_metrics(out_gw)
        if rc_gw == 0:
            rc_wan, out_wan, _ = run_cmd(
                ["ping", "-I", br_name, "-c", "1", "-W", "2", "1.1.1.1"],
                timeout=4,
            )
            rtt_wan, _ = _parse_ping_metrics(out_wan)
            if rc_wan == 0:
                wan_note = f" Saida externa ICMP (1.1.1.1): OK ({rtt_wan or 'acessivel'})."
            else:
                sock_ext_ok, sock_ext_ms, _ = _tcp_socket_probe("1.1.1.1", 443, bind_iface=br_name, timeout=2.0)
                wan_note = (
                    f" Saida externa TCP (1.1.1.1:443): OK ({sock_ext_ms})."
                    if sock_ext_ok
                    else " Saida externa (1.1.1.1): sem resposta (rede interna/isolada ou firewall)."
                )
            metrics = ", ".join(p for p in [f"latencia {rtt_gw}" if rtt_gw else None, f"perda {loss_gw}" if loss_gw else None] if p)
            metrics_txt = f" ({metrics})" if metrics else ""
            return {
                "id": "bridge-connectivity",
                "category": "bridge",
                "label": f"Teste de conexao da bridge ({br_name})",
                "status": "ok",
                "detail": f"Gateway {target_gw} acessivel via '{br_name}'{metrics_txt}.{port_summary}{wan_note}",
                "remediation": None,
            }

        # Fallback TCP socket check caso o gateway bloqueie ICMP
        probe_targets: List[Tuple[str, int]] = []
        if target_dns:
            probe_targets.append((target_dns, 53))
        probe_targets.append((target_gw, 53))
        probe_targets.append(("1.1.1.1", 443))
        for host, port in probe_targets:
            sock_ok, sock_ms, _ = _tcp_socket_probe(host, port, bind_iface=br_name, timeout=2.0)
            if sock_ok:
                return {
                    "id": "bridge-connectivity",
                    "category": "bridge",
                    "label": f"Teste de conexao da bridge ({br_name})",
                    "status": "ok",
                    "detail": (
                        f"Ping ICMP ao gateway {target_gw} sem resposta, mas socket TCP via '{br_name}' "
                        f"conectou em {host}:{port} ({sock_ms}).{port_summary}"
                    ),
                    "remediation": None,
                }

        return {
            "id": "bridge-connectivity",
            "category": "bridge",
            "label": f"Teste de conexao da bridge ({br_name})",
            "status": "error",
            "detail": (
                f"Gateway {target_gw} nao respondeu ao ping nem a testes de socket TCP via bridge '{br_name}' "
                f"(carrier={'1' if has_carrier else '0'}, perda={loss_gw or '100%'}).{port_summary}"
                + (f" Detalhe: {err_gw}" if err_gw else "")
            ),
            "remediation": f"Verifique cabo/uplink anexado em '{br_name}', estado STP das portas e rotas IPv4 ('ip route show').",
        }

    # Caso 2: Bridge local/NAT (ex.: lxcbr0 com 10.0.3.1/24)
    if bridge_primary_ip:
        rc_self, out_self, _ = run_cmd(
            ["ping", "-c", "1", "-W", "1", bridge_primary_ip],
            timeout=4,
        )
        rtt_self, _ = _parse_ping_metrics(out_self)
        local_ok = rc_self == 0
        local_method = f"ping ({rtt_self or 'OK'})"
        if not local_ok and _local_ip_socket_bind_check(bridge_primary_ip):
            local_ok = True
            local_method = "socket bind IPv4 OK"

        ip_fwd = read_sysfs("/proc/sys/net/ipv4/ip_forward")
        uplink_ok = True
        uplink_note = ""
        if default_gw:
            rc_up, out_up, _ = run_cmd(["ping", "-c", "1", "-W", "2", default_gw], timeout=4)
            if rc_up == 0:
                rtt_up, _ = _parse_ping_metrics(out_up)
                uplink_ok = True
                uplink_note = f" Gateway do host ({default_gw}): OK ({rtt_up or 'acessivel'})."
            else:
                sock_up_ok, sock_up_ms, _ = _tcp_socket_probe("1.1.1.1", 443, timeout=2.0)
                uplink_ok = sock_up_ok
                uplink_note = (
                    f" Saida TCP do host (1.1.1.1:443): OK ({sock_up_ms})."
                    if sock_up_ok
                    else f" Gateway do host ({default_gw}): sem resposta ICMP/TCP."
                )

        if local_ok:
            port_hint = (
                port_summary
                if ports
                else " Sem conteineres/portas ativos anexados no momento (pronta para uso)."
            )
            fwd_note = " ip_forward=1." if ip_fwd == "1" else " ip_forward=0 (NAT/saida de conteineres pode falhar)."
            status = "ok" if (ip_fwd == "1" and uplink_ok) else "warn"
            return {
                "id": "bridge-connectivity",
                "category": "bridge",
                "label": f"Teste de conexao da bridge ({br_name})",
                "status": status,
                "detail": f"IP local da bridge ({bridge_primary_ip}) operacional via {local_method}.{port_hint}{fwd_note}{uplink_note}",
                "remediation": (
                    None
                    if status == "ok"
                    else "Habilite 'net.ipv4.ip_forward=1' e verifique o gateway padrao do servidor para trafego externo."
                ),
            }
        return {
            "id": "bridge-connectivity",
            "category": "bridge",
            "label": f"Teste de conexao da bridge ({br_name})",
            "status": "error",
            "detail": f"IP local {bridge_primary_ip} da bridge '{br_name}' nao respondeu ao ping nem ao teste de socket.{port_summary}",
            "remediation": f"Verifique 'ip addr show dev {br_name}' e regras de firewall locais.",
        }

    # Caso 3: Bridge somente L2 (sem IPv4 configurado no host)
    forwarding_ports = [p for p, st in port_states.items() if st == "FORWARDING"]
    if has_carrier and forwarding_ports:
        return {
            "id": "bridge-connectivity",
            "category": "bridge",
            "label": f"Teste de conexao da bridge ({br_name})",
            "status": "ok",
            "detail": f"Bridge L2 '{br_name}' ativa com carrier=1 e porta(s) em FORWARDING: {', '.join(forwarding_ports)}.",
            "remediation": None,
        }

    return {
        "id": "bridge-connectivity",
        "category": "bridge",
        "label": f"Teste de conexao da bridge ({br_name})",
        "status": "warn",
        "detail": (
            f"Bridge '{br_name}' esta UP sem IPv4 configurado"
            + (f" e sem portas em FORWARDING.{port_summary}" if ports else " e sem portas anexadas.")
        ),
        "remediation": f"Anexe uma interface de rede a '{br_name}' ou atribua uma faixa IPv4 local/NAT para trafego de conteineres.",
    }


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

    # 5. Linux Bridge status & active connectivity test
    br_name = cfg["bridge"]["name"]
    existing_bridges = detect_existing_host_bridges(interfaces)
    active_br_info = (
        by_name[br_name]
        if (br_name in by_name and by_name[br_name]["kind"] == "bridge")
        else (existing_bridges[0] if existing_bridges else None)
    )
    if active_br_info:
        real_br_name = active_br_info["name"]
        ports = active_br_info["bridgePorts"]
        has_uplink_port = len(ports) > 0
        if active_br_info["state"] == "UP" and has_uplink_port:
            br_status = "ok"
            br_detail = f"Bridge '{real_br_name}' ativa (UP) com porta(s): {', '.join(ports)}."
            br_rem = None
        elif active_br_info["state"] == "UP":
            br_status = "warn"
            br_detail = f"Bridge '{real_br_name}' existe e esta UP, mas sem interface fisica anexada (ponte local/NAT)."
            br_rem = f"Para expor conteineres na LAN pela ponte, anexe '{cfg['bridge']['uplinkInterface']}' a '{real_br_name}' ou use o driver Macvlan em '{cfg['macvlan']['parentInterface']}'."
        else:
            br_status = "warn"
            br_detail = f"Bridge '{real_br_name}' existe mas esta {active_br_info['state']}."
            br_rem = f"Execute: sudo ip link set {real_br_name} up"
        checks.append(
            {
                "id": "linux-bridge",
                "category": "bridge",
                "label": f"Bridge Linux ({real_br_name})",
                "status": br_status,
                "detail": br_detail,
                "remediation": br_rem,
            }
        )

        # 5b. Active Bridge Connectivity Test (carrier, STP port state, gateway ping over bridge, DNS/WAN reachability)
        checks.append(
            test_bridge_connectivity(real_br_name, active_br_info, cfg, default_gw)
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
        checks.append(
            {
                "id": "bridge-connectivity",
                "category": "bridge",
                "label": f"Teste de conexao da bridge ({br_name})",
                "status": "error" if cfg["bridge"]["enabled"] else "warn",
                "detail": f"Teste nao executado porque a bridge '{br_name}' nao existe neste servidor.",
                "remediation": "Crie ou selecione uma bridge existente antes de testar a conectividade.",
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
        prev_bridge_name = cfg["bridge"]["name"]
        ensure_modules_and_sysctl(actions)
        allow_migrate = args.mode == "apply" and (
            args.migrate_uplink or bool(cfg["bridge"].get("migrateUplink", False))
        )
        ensure_linux_bridge(cfg, interfaces, args.mode, allow_migrate, actions)
        # Se uma bridge existente foi reutilizada automaticamente, sincroniza o nome no arquivo salvo
        if cfg["bridge"]["name"] != prev_bridge_name and is_root() and args.config:
            try:
                atomic_write_json(args.config, cfg, 0o600)
            except OSError:
                pass
        # Re-detect after bridge creation so subsequent steps see updated state
        interfaces = detect_interfaces()
        ensure_macvlan_host_shim(cfg, interfaces, actions)
        interfaces = detect_interfaces()

        backend = detect_network_manager_backend()
        persist_bridge_config_files(cfg, backend, actions, mode=args.mode)
        if args.mode == "apply":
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
