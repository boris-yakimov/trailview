import { describe, expect, it } from "vitest";
import { parseCidr, parseIp, viewerRequestCode } from "../lib/ip-allowlist.js";

type Req = { uri: string };
type Handler = (e: { request: Req; viewer?: { ip?: string } }) => Req | { statusCode: number };

function compile(cidrs: string[], spaRewrite = true): Handler {
  return new Function(`${viewerRequestCode(cidrs, { spaRewrite })}; return handler;`)() as Handler;
}
const call = (h: Handler, ip: string | undefined, uri = "/users/x") => h({ request: { uri }, viewer: { ip } });

describe("parseIp", () => {
  it.each([
    ["84.238.141.124", [84, 238, 141, 124]],
    ["::1", [...Array(15).fill(0), 1]],
    ["2001:db8::1", [0x20, 0x01, 0x0d, 0xb8, ...Array(11).fill(0), 1]],
    ["::ffff:10.0.0.1", [...Array(10).fill(0), 0xff, 0xff, 10, 0, 0, 1]],
    ["2001:DB8:0:0:0:0:0:2", [0x20, 0x01, 0x0d, 0xb8, ...Array(11).fill(0), 2]],
  ])("%s", (ip, bytes) => expect(parseIp(ip)).toEqual(bytes));

  it.each(["256.1.1.1", "1.2.3", "01.2.3.4", "1.2.3.4.5", "1:::2", "1::2::3", "1:2:3:4:5:6:7:8:9", "12345::", "abc", ""])(
    "rejects %s",
    (ip) => expect(parseIp(ip)).toBeNull(),
  );
});

describe("parseCidr", () => {
  it("normalizes host bits and defaults to a single host", () => {
    expect(parseCidr("10.1.2.3/8")).toMatchObject({ bytes: [10, 0, 0, 0], prefix: 8 });
    expect(parseCidr("84.238.141.124")).toMatchObject({ prefix: 32 });
    expect(parseCidr("2001:db8::/32").prefix).toBe(32);
  });
  it.each(["10.0.0.0/33", "10.0.0.0/", "10.0.0.0/x", "0.0.0.0/0", "::/0", "1.2.3.4/8/1", "nope/24"])("rejects %s", (c) =>
    expect(() => parseCidr(c)).toThrow(),
  );
});

describe("viewer-request function", () => {
  const h = compile(["84.238.141.124/32", "10.20.0.0/16", "2001:db8:abcd::/48"]);

  it("allows listed IPv4 and IPv6 viewers and applies the SPA rewrite", () => {
    expect(call(h, "84.238.141.124")).toEqual({ uri: "/index.html" });
    expect(call(h, "10.20.255.1", "/assets/app.js")).toEqual({ uri: "/assets/app.js" });
    expect(call(h, "2001:db8:abcd:12::5")).toEqual({ uri: "/index.html" });
  });

  it.each(["84.238.141.125", "10.21.0.1", "2001:db8:abce::1", "::ffff:84.238.141.124", "garbage", undefined])(
    "blocks %s with 403",
    (ip) => expect(call(h, ip)).toMatchObject({ statusCode: 403 }),
  );

  it("API variant does not rewrite", () => {
    expect(call(compile(["10.0.0.0/8"], false), "10.1.1.1", "/api/users")).toEqual({ uri: "/api/users" });
  });

  it("empty list means no IP check", () => {
    expect(call(compile([]), "203.0.113.9")).toEqual({ uri: "/index.html" });
  });

  it("fits the CloudFront Functions 10 KB code limit with a long list", () => {
    const many = Array.from({ length: 100 }, (_, i) => `10.${i}.0.0/16`);
    expect(Buffer.byteLength(viewerRequestCode(many, { spaRewrite: true }))).toBeLessThan(10_240);
  });
});
