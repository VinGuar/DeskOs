import { BlockList, isIP } from "node:net";

/** Addresses of this machine and of private networks. */
const LOCAL_V4 = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const;

const refused = new BlockList();
const publicV6 = new BlockList();
publicV6.addSubnet("2000::", 3, "ipv6");
// IPv4 as seen from a network that only has IPv6 (NAT64).
publicV6.addSubnet("64:ff9b::", 96, "ipv6");
for (const [address, bits] of LOCAL_V4) {
  refused.addSubnet(address, bits, "ipv4");
  refused.addSubnet(`64:ff9b::${address}`, 96 + bits, "ipv6");
}
// Tunnels, which carry an IPv4 address of their own.
refused.addSubnet("2002::", 16, "ipv6");
refused.addSubnet("2001::", 32, "ipv6");

/** Whether an IP address is one on the internet. False for anything that is no address. */
export function isPublicAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) return !refused.check(address, "ipv4");
  return version === 6 && publicV6.check(address, "ipv6") && !refused.check(address, "ipv6");
}
