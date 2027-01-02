function isPrivateIpv4(a: number, b: number, c: number): boolean {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113)
  );
}

/** Code of the errors of `publicFetch`. A code, because each entry point has its own classes. */
export const PRIVATE_ADDRESS = "ERR_PRIVATE_ADDRESS";

/**
 * True for a host name or an IP address that is not reachable from the Internet:
 * loopback, private networks, cloud metadata, names such as `localhost`. It does not
 * resolve names: use it in `checkUrl` on the addresses that you resolved.
 */
export function isPrivateHost(host: string): boolean {
  let name: string;
  try {
    // Gives one form to each address, e.g. 127.0.0.1 for 0x7f.1.
    const { hostname } = new URL(`http://${/^[^[].*:/.test(host) ? `[${host}]` : host}`);
    name = hostname.replace(/\.$/, "");
  } catch {
    return true;
  }
  if (name.startsWith("[")) {
    const [left = "", right] = name.slice(1, -1).split("::");
    const groups = (part: string) => (part ? part.split(":").map((x) => parseInt(x, 16)) : []);
    const head = groups(left);
    const tail = groups(right ?? "");
    const all = [...head, ...Array<number>(8 - head.length - tail.length).fill(0), ...tail];
    const [first = 0, second = 0] = all;
    const v4 = (high: number, low: number) => isPrivateIpv4(high >> 8, high & 255, low >> 8);
    // Addresses that contain an IPv4 one: mapped, NAT64 and 6to4.
    if (all.slice(0, 5).every((x) => x === 0) && all[5] === 0xffff) return v4(all[6]!, all[7]!);
    if (first === 0x64 && second === 0xff9b) return v4(all[6]!, all[7]!);
    if (first === 0x2002) return v4(second, all[2]!);
    // Only 2000::/3 is public, without Teredo and the documentation range.
    return first >> 13 !== 1 || (first === 0x2001 && (second === 0 || second === 0xdb8));
  }
  if (/^\d+(\.\d+){3}$/.test(name)) {
    const [a = 0, b = 0, c = 0] = name.split(".").map(Number);
    return isPrivateIpv4(a, b, c);
  }
  // Names without a dot are local ones, e.g. Docker services.
  return !name.includes(".") || /\.(localhost|local|internal|lan|home|intranet)$/.test(name);
}
