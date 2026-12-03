import dns from 'node:dns';
import net from 'node:net';

// Ranges we must never connect to from the server: loopback, RFC1918, link-local
// (incl. the 169.254.169.254 cloud metadata address), CGNAT, multicast, etc.
const blockList = new net.BlockList();
[
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4],
].forEach(([a, p]) => blockList.addSubnet(a, p, 'ipv4'));
[
  ['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
].forEach(([a, p]) => blockList.addSubnet(a, p, 'ipv6'));
// Note: don't add ::ffff:0:0/96 here. BlockList compares IPv4 addresses as
// IPv4-mapped IPv6, so that rule ends up matching *every* IPv4 address.

export function isPrivateAddress(ip) {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) ip = mapped[1];
  const family = net.isIP(ip);
  if (!family) return true;
  return blockList.check(ip, family === 6 ? 'ipv6' : 'ipv4');
}

/**
 * A dns.lookup replacement for http.request({ lookup }).
 * Because the check happens inside the socket's own lookup, the IP we validate is
 * the IP we connect to - a DNS rebinding trick can't swap it in between.
 */
export function safeLookup(hostname, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err);
    const list = Array.isArray(addresses) ? addresses : [{ address: addresses, family: options.family || 4 }];
    const bad = list.find((a) => isPrivateAddress(a.address));
    if (bad || list.length === 0) {
      const e = new Error(`Blocked: ${hostname} resolves to a private/reserved address`);
      e.code = 'EBLOCKED';
      return callback(e);
    }
    if (options.all) return callback(null, list);
    return callback(null, list[0].address, list[0].family);
  });
}

/** Validate a user-supplied outbound URL (webhook destination). */
export function checkOutboundUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { return 'Not a valid URL'; }
  if (!['http:', 'https:'].includes(u.protocol)) return 'Only http(s) URLs are allowed';
  if (u.username || u.password) return 'Credentials in URLs are not allowed';
  if (net.isIP(u.hostname.replace(/^\[|\]$/g, ''))) return 'IP-address URLs are not allowed, use a hostname';
  if (/^(localhost|.*\.local|.*\.internal)$/i.test(u.hostname)) return 'Internal hostnames are not allowed';
  return null;
}
