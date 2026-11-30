use if_addrs::IfAddr;
use std::net::{IpAddr, Ipv4Addr};

#[derive(Debug, Clone)]
pub struct NetworkInfo {
    pub primary_ipv4: Option<Ipv4Addr>,
    pub all_ipv4s: Vec<Ipv4Addr>,
}

fn is_virtual_interface(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.starts_with("docker")
        || lower.starts_with("br-")
        || lower.starts_with("veth")
        || lower.starts_with("virbr")
        || lower.starts_with("vmnet")
        || lower.starts_with("vboxnet")
        || lower.starts_with("podman")
        || lower.starts_with("cni")
        || lower.starts_with("flannel")
        || lower.starts_with("zt")
}

fn lan_priority(iface_name: &str, ip: Ipv4Addr) -> u8 {
    if is_virtual_interface(iface_name) {
        return 10;
    }
    let octets = ip.octets();
    if octets[0] == 192 && octets[1] == 168 {
        return 100;
    }
    if octets[0] == 10 {
        return 90;
    }
    if octets[0] == 172 && (16..=31).contains(&octets[1]) {
        return 80;
    }
    if ip.is_link_local() {
        return 20;
    }
    50
}

pub fn discover_lan_ipv4s() -> NetworkInfo {
    let mut candidates: Vec<(u8, Ipv4Addr)> = Vec::new();
    let mut all = Vec::new();

    if let Ok(ifaces) = if_addrs::get_if_addrs() {
        for iface in ifaces {
            if iface.is_loopback() {
                continue;
            }
            if let IfAddr::V4(v4) = iface.addr {
                let ip = v4.ip;
                if ip.is_unspecified() || ip.is_loopback() {
                    continue;
                }
                if !all.contains(&ip) {
                    all.push(ip);
                }
                candidates.push((lan_priority(&iface.name, ip), ip));
            }
        }
    }

    candidates.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    let primary_ipv4 = candidates.first().map(|c| c.1);

    NetworkInfo {
        primary_ipv4,
        all_ipv4s: all,
    }
}

pub fn format_host_url(scheme: &str, ip: IpAddr, port: u16) -> String {
    match ip {
        IpAddr::V4(v4) => format!("{scheme}://{v4}:{port}"),
        IpAddr::V6(v6) => format!("{scheme}://[{v6}]:{port}"),
    }
}
