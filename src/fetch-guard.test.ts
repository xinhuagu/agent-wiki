import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  blockedAddressReason,
  checkFetchTarget,
  DEFAULT_FETCH_POLICY,
  embeddedIPv4,
  FetchBlockedError,
  guardedFetch,
  hostResolver,
  MAX_REDIRECTS,
  writeBodyCapped,
  type FetchPolicy,
} from "./fetch-guard.js";
import { Wiki } from "./wiki.js";

const policy = (over: Partial<FetchPolicy> = {}): FetchPolicy => ({ ...DEFAULT_FETCH_POLICY, ...over });
const PUBLIC = "93.184.215.14";

beforeEach(() => {
  // No test reaches the network: names resolve to what each test says, and no proxy is set.
  vi.spyOn(hostResolver, "lookup").mockResolvedValue([PUBLIC]);
  for (const k of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"]) vi.stubEnv(k, "");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("blockedAddressReason", () => {
  it.each([
    ["8.8.8.8", null],
    ["172.32.0.1", null],
    ["2001:4860:4860::8888", null],
    ["127.0.0.1", "private"],
    ["10.1.2.3", "private"],
    ["172.16.0.1", "private"],
    ["192.168.1.1", "private"],
    ["100.64.0.1", "private"],
    ["::1", "private"],
    ["fd00::1", "private"],
    ["169.254.169.254", "never"],
    ["0.0.0.0", "never"],
    ["224.0.0.1", "never"],
    ["255.255.255.255", "never"],
    ["::", "never"],
    ["fe80::1", "never"],
    ["fe80::1%eth0", "never"],
    ["ff02::1", "never"],
    // IPv6 forms that carry an IPv4 address are judged by that address.
    ["::ffff:127.0.0.1", "private"],
    ["::ffff:7f00:1", "private"],
    ["::ffff:169.254.169.254", "never"],
    ["::127.0.0.1", "private"],
    ["64:ff9b::a9fe:a9fe", "never"],
    ["2002:a9fe:a9fe::", "never"],
    ["::ffff:8.8.8.8", null],
  ])("%s → %s", (ip, expected) => {
    expect(blockedAddressReason(ip, false)).toBe(expected);
  });

  it("allows private addresses when asked, but never link-local", () => {
    expect(blockedAddressReason("127.0.0.1", true)).toBeNull();
    expect(blockedAddressReason("192.168.1.1", true)).toBeNull();
    expect(blockedAddressReason("::1", true)).toBeNull();
    expect(blockedAddressReason("169.254.169.254", true)).toBe("never");
    expect(blockedAddressReason("fe80::1", true)).toBe("never");
  });

  it("reads the IPv4 address inside IPv6 forms", () => {
    expect(embeddedIPv4("::ffff:7f00:1")).toBe("127.0.0.1");
    expect(embeddedIPv4("2002:c0a8:0101::1")).toBe("192.168.1.1");
    expect(embeddedIPv4("2001:db8::1")).toBeNull();
    expect(embeddedIPv4("::1")).toBeNull();
  });
});

describe("checkFetchTarget", () => {
  const check = (url: string, over: Partial<FetchPolicy> = {}) => checkFetchTarget(new URL(url), policy(over));

  it("accepts a public host", async () => {
    await expect(check("https://example.com/paper.pdf")).resolves.toBeUndefined();
  });

  it.each([
    "file:///etc/passwd",
    "ftp://example.com/x",
    "data:text/plain,hello",
  ])("refuses %s: only http and https", async (url) => {
    await expect(check(url)).rejects.toThrow(/only fetches http and https/);
  });

  it.each([
    "http://localhost:8080/admin",
    "http://api.localhost/",
    "http://127.0.0.1/",
    "http://2130706433/", // 127.0.0.1 written as one number
    "http://0x7f.1/",
    "http://[::1]/",
    "http://[::ffff:127.0.0.1]/",
    "http://192.168.0.10/",
  ])("refuses %s: this machine or a private network", async (url) => {
    await expect(check(url)).rejects.toThrow(/private network.*fetch\.allow_private_networks: true/);
  });

  it("refuses the cloud metadata address even with private networks allowed", async () => {
    await expect(check("http://169.254.169.254/latest/meta-data/", { allowPrivateNetworks: true }))
      .rejects.toThrow(/link-local.*never fetched/);
  });

  it("refuses a name that resolves to a private address, naming both", async () => {
    vi.mocked(hostResolver.lookup).mockResolvedValue(["10.0.0.5"]);
    await expect(check("https://intranet.example/doc")).rejects.toThrow("intranet.example (10.0.0.5)");
  });

  it("refuses a name when any of its addresses is private", async () => {
    vi.mocked(hostResolver.lookup).mockResolvedValue([PUBLIC, "127.0.0.1"]);
    await expect(check("https://mixed.example/")).rejects.toBeInstanceOf(FetchBlockedError);
  });

  it("allows localhost and private names when asked", async () => {
    vi.mocked(hostResolver.lookup).mockResolvedValue(["10.0.0.5"]);
    await expect(check("http://localhost:8080/", { allowPrivateNetworks: true })).resolves.toBeUndefined();
    await expect(check("https://intranet.example/", { allowPrivateNetworks: true })).resolves.toBeUndefined();
  });

  it("reports a name that does not resolve, unless a proxy does the resolving", async () => {
    vi.mocked(hostResolver.lookup).mockRejectedValue(Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" }));
    await expect(check("https://nowhere.example/")).rejects.toThrow(/cannot resolve nowhere\.example/);
    vi.stubEnv("HTTPS_PROXY", "http://proxy.internal:3128");
    await expect(check("https://nowhere.example/")).resolves.toBeUndefined();
    // A literal address is checked whatever the proxy.
    await expect(check("https://127.0.0.1/")).rejects.toBeInstanceOf(FetchBlockedError);
  });
});

describe("guardedFetch", () => {
  const redirect = (location: string, status = 302) => new Response(null, { status, headers: { location } });

  it("checks every redirect target", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(redirect("http://169.254.169.254/latest/meta-data/"));
    await expect(guardedFetch("https://example.com/paper", policy())).rejects.toThrow(/link-local/);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("follows a relative redirect to a public host and returns the final response", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(redirect("/v2/paper.pdf", 301))
      .mockResolvedValueOnce(new Response("pdf", { status: 200 }));
    const { response, url } = await guardedFetch("https://example.com/paper", policy());
    expect(await response.text()).toBe("pdf");
    expect(url.href).toBe("https://example.com/v2/paper.pdf");
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(fetchSpy.mock.calls[0]![1]).toMatchObject({ redirect: "manual" });
  });

  it(`stops after ${MAX_REDIRECTS} redirects`, async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => redirect("https://example.com/again"));
    await expect(guardedFetch("https://example.com/loop", policy())).rejects.toThrow(`stopped after ${MAX_REDIRECTS} redirects`);
  });

  it("gives up after fetch.timeout_ms", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation((_url, init) => new Promise((_resolve, reject) => {
      init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason));
    }));
    await expect(guardedFetch("https://example.com/slow", policy({ timeoutMs: 30 }))).rejects.toThrow(/gave up .* after 30 ms/);
  });

  it("counts a slow DNS lookup in fetch.timeout_ms, on every hop", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => redirect("https://slow-dns.example/next"));
    vi.mocked(hostResolver.lookup).mockImplementation(async (host) => {
      if (host === "slow-dns.example") await new Promise((resolve) => setTimeout(resolve, 1000));
      return [PUBLIC];
    });
    for (const url of ["https://slow-dns.example/file", "https://example.com/moved"]) {
      const started = Date.now();
      await expect(guardedFetch(url, policy({ timeoutMs: 30 }))).rejects.toThrow(/gave up .* after 30 ms/);
      expect(Date.now() - started, url).toBeLessThan(500);
    }
    // The first URL never reached fetch; the second did once, and its redirect target did not.
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

describe("writeBodyCapped", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "fetch-guard-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("writes a body within the limit", async () => {
    const path = join(dir, "ok.bin");
    const n = await writeBodyCapped(new Response(streamOf(40, 60)), path, policy({ maxBytes: 100 }), "u");
    expect(n).toBe(100);
    expect(readFileSync(path).length).toBe(100);
  });

  it("refuses a declared Content-Length over the limit before reading", async () => {
    const res = new Response(streamOf(10), { headers: { "content-length": "5000" } });
    await expect(writeBodyCapped(res, join(dir, "big.bin"), policy({ maxBytes: 100 }), "u")).rejects.toThrow(/larger than 100 bytes/);
  });

  it("stops a body that grows past the limit", async () => {
    await expect(writeBodyCapped(new Response(streamOf(60, 60)), join(dir, "grows.bin"), policy({ maxBytes: 100 }), "u"))
      .rejects.toThrow(/fetch\.max_bytes/);
  });
});

describe("Wiki.rawFetch with the guard", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "fetch-guard-wiki-"));
    Wiki.init(root);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("refuses a private URL and writes nothing", async () => {
    const wiki = new Wiki(root);
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    await expect(wiki.rawFetch("http://127.0.0.1:9000/secrets.txt")).rejects.toBeInstanceOf(FetchBlockedError);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(existsSync(join(wiki.config.rawDir, "secrets.txt"))).toBe(false);
  });

  it("leaves no partial file when a download is too large", async () => {
    const wiki = new Wiki(root);
    wiki.config.fetch.maxBytes = 100;
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(streamOf(80, 80), { headers: { "content-type": "text/plain" } }));
    await expect(wiki.rawFetch("https://example.com/big.txt")).rejects.toThrow(/larger than 100 bytes/);
    expect(existsSync(join(wiki.config.rawDir, "big.txt"))).toBe(false);
    expect(existsSync(join(wiki.config.rawDir, "big.txt.meta.yaml"))).toBe(false);
  });

  it("reads the limits from .agent-wiki.yaml and the environment", () => {
    const wiki = new Wiki(root);
    expect(wiki.config.fetch).toEqual(DEFAULT_FETCH_POLICY);
    const configured = join(root, "configured");
    Wiki.init(configured);
    const cfg = join(configured, ".agent-wiki.yaml");
    const text = readFileSync(cfg, "utf-8");
    writeFileSync(cfg, `${text}\nfetch:\n  allow_private_networks: true\n  max_bytes: 2048\n  timeout_ms: 5000\n`);
    expect(new Wiki(configured).config.fetch).toEqual({ allowPrivateNetworks: true, maxBytes: 2048, timeoutMs: 5000 });
    vi.stubEnv("AGENT_WIKI_FETCH_ALLOW_PRIVATE_NETWORKS", "false");
    expect(new Wiki(configured).config.fetch.allowPrivateNetworks).toBe(false);
  });
});

/** A body of zero bytes, delivered in chunks of the given sizes. */
function streamOf(...chunks: number[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(c) {
      for (const n of chunks) c.enqueue(new Uint8Array(n));
      c.close();
    },
  });
}
