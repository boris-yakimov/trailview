/**
 * IP allow list enforced by a CloudFront Function (viewer request).
 *
 * CIDRs are parsed and validated at synth time and embedded as byte arrays, so the function
 * only parses the viewer IP (IPv4 or IPv6) and compares prefixes. Requests from other IPs get 403.
 */

export interface ParsedCidr {
  cidr: string;
  bytes: number[];
  prefix: number;
}

// Shared by synth-time validation and the generated function (kept ES5-compatible).
const PARSERS = `
function parseV4(s) {
  var p = s.split(".");
  if (p.length !== 4) return null;
  var out = [];
  for (var i = 0; i < 4; i++) {
    if (!/^\\d{1,3}$/.test(p[i])) return null;
    var n = parseInt(p[i], 10);
    if (n > 255 || String(n) !== p[i]) return null;
    out.push(n);
  }
  return out;
}
function parseV6(s) {
  if (s.indexOf(":") === -1) return null;
  var tail = [];
  var last = s.lastIndexOf(":");
  if (s.indexOf(".", last) !== -1) {
    tail = parseV4(s.slice(last + 1));
    if (!tail) return null;
    s = s.slice(0, last + 1) + "0:0";
  }
  var halves = s.split("::");
  if (halves.length > 2) return null;
  var head = halves[0] ? halves[0].split(":") : [];
  var rest = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  var missing = 8 - head.length - rest.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  var fill = [];
  if (halves.length === 2) { for (var k = 0; k < missing; k++) fill.push("0"); }
  var groups = head.concat(fill, rest);
  var out = [];
  for (var i = 0; i < 8; i++) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(groups[i])) return null;
    var v = parseInt(groups[i], 16);
    out.push(v >> 8, v & 255);
  }
  if (tail.length) { out.splice(12, 4, tail[0], tail[1], tail[2], tail[3]); }
  return out;
}
function parseIp(s) { return parseV4(s) || parseV6(s); }
`;

const parsers = new Function(`${PARSERS}; return { parseIp: parseIp };`)() as {
  parseIp: (s: string) => number[] | null;
};

export function parseIp(ip: string): number[] | null {
  return parsers.parseIp(ip);
}

export function parseCidr(cidr: string): ParsedCidr {
  const [addr, len, ...extra] = cidr.trim().split("/");
  const bytes = extra.length ? null : parseIp(addr);
  if (!bytes) throw new Error(`invalid IP/CIDR: ${cidr}`);
  const max = bytes.length * 8;
  const prefix = len === undefined ? max : /^\d{1,3}$/.test(len) ? Number(len) : NaN;
  if (!(prefix >= 0 && prefix <= max)) throw new Error(`invalid prefix length: ${cidr}`);
  if (prefix === 0) throw new Error(`refusing to allow everything: ${cidr}`);
  // Zero host bits so the network matches what users expect.
  const net = bytes.map((b, i) => {
    const bits = Math.max(0, Math.min(8, prefix - i * 8));
    return b & ((0xff << (8 - bits)) & 0xff);
  });
  return { cidr: cidr.trim(), bytes: net, prefix };
}

/** Source of the viewer-request function: IP allow list, plus the SPA rewrite for the web behavior. */
export function viewerRequestCode(cidrs: string[], opts: { spaRewrite: boolean }): string {
  const nets = cidrs.map(parseCidr).map((c) => [c.bytes, c.prefix]);
  const rewrite = opts.spaRewrite ? `if (r.uri.indexOf(".") === -1) { r.uri = "/index.html"; }` : "";
  const check = nets.length
    ? `if (!allowed(event.viewer && event.viewer.ip)) {
    return { statusCode: 403, statusDescription: "Forbidden", headers: { "content-type": { value: "text/plain" }, "cache-control": { value: "no-store" } }, body: "Forbidden" };
  }`
    : "";
  return `${nets.length ? PARSERS : ""}
var NETS = ${JSON.stringify(nets)};
function allowed(ip) {
  var b = ip ? parseIp(ip) : null;
  if (!b) return false;
  for (var i = 0; i < NETS.length; i++) {
    var net = NETS[i][0], prefix = NETS[i][1];
    if (net.length !== b.length) continue;
    var ok = true;
    for (var j = 0; j < net.length && j * 8 < prefix; j++) {
      var bits = Math.min(8, prefix - j * 8);
      var mask = (0xff << (8 - bits)) & 0xff;
      if ((b[j] & mask) !== net[j]) { ok = false; break; }
    }
    if (ok) return true;
  }
  return false;
}
function handler(event) {
  var r = event.request;
  ${check}
  ${rewrite}
  return r;
}
`;
}
