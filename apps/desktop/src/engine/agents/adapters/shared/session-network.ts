import os from "node:os";

const virtual = /^(?:docker|br-|br\d|bridge|virbr|veth|vnet|vmnet|vmenet|vboxnet|awdl|llw|podman|cni|flannel)/i;
const tunnel = /^(?:utun|tun|tap|wg|wireguard|tailscale|ppp|ipsec|vpn|proton|mullvad)/i;

// Node doesn't flag temporary IPv6 addresses. Compare the network half so
// rotating the host half on the same link won't restart a conversation.
function ipv6Network(address: string): string {
  const [head, tail] = address.split("::");
  const parts = head ? head.split(":") : [];
  if (tail !== undefined) {
    const end = tail ? tail.split(":") : [];
    while (parts.length + end.length < 8) parts.push("0");
    parts.push(...end);
  }
  return parts.slice(0, 4).join(":");
}

export type SessionNetwork = ReadonlySet<string>;

export function readSessionNetwork(): SessionNetwork | undefined {
  try {
    const network = new Set<string>();
    for (const [name, entries] of Object.entries(os.networkInterfaces())) {
      if (virtual.test(name)) continue;
      for (const { internal, address, family } of entries ?? []) {
        if (internal) continue;
        let key = address;
        if (family === "IPv6") {
          if (/^(?:fe[89ab]|::)/i.test(address)) continue;
          key = ipv6Network(address);
        } else if (/^(?:169\.254\.|127\.|0\.0\.0\.0$)/.test(address)) continue;
        network.add(tunnel.test(name) ? `vpn:${name}:${key}` : key);
      }
    }
    return network.size ? network : undefined;
  } catch {
    return undefined;
  }
}

export function networkChanged(previous?: SessionNetwork, current?: SessionNetwork): boolean {
  if (!previous || !current) return false;
  for (const key of previous) if (!current.has(key)) return true;
  for (const key of current) if (key.startsWith("vpn:") && !previous.has(key)) return true;
  return false;
}
