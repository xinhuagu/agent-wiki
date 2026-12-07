/**
 * Limits on raw_fetch: where a URL may lead, how much it may send, how long it may take.
 *
 * raw_fetch downloads whatever URL the agent passes, and the agent may have read that URL in
 * a document. Without limits, a link could point the server at services on this machine or
 * its network (a local admin page, a cloud metadata endpoint at 169.254.169.254) and store
 * the answer in raw/, where the agent then reads it. So:
 *
 * - only http and https;
 * - every address a host resolves to is checked, and so is every redirect target;
 * - link-local, multicast and reserved addresses are never fetched;
 * - loopback and private addresses only with `fetch.allow_private_networks: true`;
 * - the body is cut off at `fetch.max_bytes`, and the whole download, DNS checks of every hop
 *   included, at `fetch.timeout_ms`.
 *
 * A name is resolved here and again by fetch itself, so a DNS server that answers
 * differently the second time is not stopped. That needs control of the host's DNS.
 */

import { promises as dns } from "node:dns";
import { BlockList, isIP } from "node:net";
import { createWriteStream } from "node:fs";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

export interface FetchPolicy {
  /** Allow loopback and private addresses (localhost, 10/8, 192.168/16, fc00::/7, ...). */
  allowPrivateNetworks: boolean;
  /** Largest body accepted, in bytes. */
  maxBytes: number;
  /** Time for the whole download, redirects and body included, in milliseconds. */
  timeoutMs: number;
}

export const DEFAULT_FETCH_POLICY: FetchPolicy = {
  allowPrivateNetworks: false,
  maxBytes: 100 * 1024 * 1024,
  timeoutMs: 120_000,
};

export const MAX_REDIRECTS = 5;

/** Looks up the addresses of a host name. Tests replace `lookup`: they must not reach the network. */
export const hostResolver = {
  lookup: async (host: string): Promise<string[]> =>
    (await dns.lookup(host, { all: true, verbatim: true })).map((a) => a.address),
};

/** A URL that raw_fetch will not fetch, with the reason in plain words. */
export class FetchBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FetchBlockedError";
  }
}

// Never fetched: link-local (where cloud metadata services listen), unspecified, multicast,
// reserved and broadcast.
const NEVER = new BlockList();
NEVER.addSubnet("0.0.0.0", 8, "ipv4");
NEVER.addSubnet("169.254.0.0", 16, "ipv4");
NEVER.addSubnet("224.0.0.0", 4, "ipv4");
NEVER.addSubnet("240.0.0.0", 4, "ipv4");
NEVER.addAddress("::", "ipv6");
NEVER.addSubnet("fe80::", 10, "ipv6");
NEVER.addSubnet("ff00::", 8, "ipv6");

// Fetched only when private networks are allowed: this machine and the networks around it.
const PRIVATE = new BlockList();
PRIVATE.addSubnet("10.0.0.0", 8, "ipv4");
PRIVATE.addSubnet("100.64.0.0", 10, "ipv4");
PRIVATE.addSubnet("127.0.0.0", 8, "ipv4");
PRIVATE.addSubnet("172.16.0.0", 12, "ipv4");
PRIVATE.addSubnet("192.0.0.0", 24, "ipv4");
PRIVATE.addSubnet("192.168.0.0", 16, "ipv4");
PRIVATE.addSubnet("198.18.0.0", 15, "ipv4");
PRIVATE.addAddress("::1", "ipv6");
PRIVATE.addSubnet("fc00::", 7, "ipv6");

/** The eight 16-bit groups of an IPv6 address, or null when it is not one. */
function ipv6Groups(ip: string): number[] | null {
  let text = ip;
  const tail: number[] = [];
  const dotted = text.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    const octets = dotted[2]!.split(".").map(Number);
    if (octets.some((o) => o > 255)) return null;
    tail.push((octets[0]! << 8) | octets[1]!, (octets[2]! << 8) | octets[3]!);
    text = dotted[1]!.endsWith("::") ? dotted[1]! : dotted[1]!.slice(0, -1);
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const parse = (s: string) => (s === "" ? [] : s.split(":").map((g) => parseInt(g, 16)));
  const head = parse(halves[0]!);
  const rest = halves.length === 2 ? parse(halves[1]!) : [];
  const missing = 8 - head.length - rest.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 0) return null;
  const groups = [...head, ...new Array(halves.length === 2 ? missing : 0).fill(0), ...rest, ...tail];
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : null;
}

/** The IPv4 address that an IPv6 address routes to, for the forms that carry one:
 *  ::ffff:a.b.c.d (mapped), ::a.b.c.d (compatible), 64:ff9b::/96 (NAT64), 2002::/16 (6to4). */
export function embeddedIPv4(ip: string): string | null {
  const g = ipv6Groups(ip);
  if (!g) return null;
  const v4 = (hi: number, lo: number) => `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
  const zeros = (from: number, to: number) => g.slice(from, to).every((x) => x === 0);
  if (zeros(0, 5) && g[5] === 0xffff) return v4(g[6]!, g[7]!);
  if (zeros(0, 6) && (g[6] !== 0 || g[7]! > 1)) return v4(g[6]!, g[7]!);
  if (g[0] === 0x64 && g[1] === 0xff9b && zeros(2, 6)) return v4(g[6]!, g[7]!);
  if (g[0] === 0x2002) return v4(g[1]!, g[2]!);
  return null;
}

/** Why `ip` may not be fetched from, or null when it may. */
export function blockedAddressReason(ip: string, allowPrivateNetworks: boolean): "never" | "private" | null {
  const bare = ip.split("%")[0]!; // drop an IPv6 zone: fe80::1%eth0
  const family = isIP(bare);
  if (family === 0) return "never";
  if (family === 6) {
    const v4 = embeddedIPv4(bare);
    if (v4) return blockedAddressReason(v4, allowPrivateNetworks);
  }
  const type = family === 4 ? "ipv4" : "ipv6";
  if (NEVER.check(bare, type)) return "never";
  if (!allowPrivateNetworks && PRIVATE.check(bare, type)) return "private";
  return null;
}

function proxyConfigured(url: URL): boolean {
  const env = process.env;
  return url.protocol === "https:"
    ? Boolean(env.HTTPS_PROXY || env.https_proxy)
    : Boolean(env.HTTP_PROXY || env.http_proxy);
}

function blocked(url: URL, address: string, reason: "never" | "private"): FetchBlockedError {
  const where = address === url.hostname ? address : `${url.hostname} (${address})`;
  return reason === "never"
    ? new FetchBlockedError(
      `raw_fetch will not fetch ${url.href}: ${where} is a link-local, multicast or reserved address. ` +
      `These are never fetched; cloud metadata services listen on them.`)
    : new FetchBlockedError(
      `raw_fetch will not fetch ${url.href}: ${where} is on this machine or a private network. ` +
      `That is off by default, so that a link in a document cannot reach local services. ` +
      `If you mean it, set fetch.allow_private_networks: true in .agent-wiki.yaml.`);
}

/** Throw FetchBlockedError unless `url` may be fetched under `policy`. */
export async function checkFetchTarget(url: URL, policy: FetchPolicy): Promise<void> {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new FetchBlockedError(`raw_fetch only fetches http and https URLs, not ${url.protocol} (${url.href}).`);
  }
  const host = url.hostname.replace(/^\[(.*)\]$/, "$1");
  const name = host.toLowerCase().replace(/\.$/, "");
  if (name === "localhost" || name.endsWith(".localhost")) {
    if (!policy.allowPrivateNetworks) throw blocked(url, host, "private");
    return;
  }
  let addresses: string[];
  if (isIP(host)) {
    addresses = [host];
  } else {
    try {
      addresses = await hostResolver.lookup(host);
    } catch (err) {
      // Behind a proxy the name may resolve only there, and the proxy is where outbound
      // access is controlled. Without one, fetch would fail on the same name anyway.
      if (proxyConfigured(url)) return;
      throw new Error(`raw_fetch cannot resolve ${host}: ${(err as Error).message}`);
    }
  }
  for (const address of addresses) {
    const reason = blockedAddressReason(address, policy.allowPrivateNetworks);
    if (reason) throw blocked(url, address, reason);
  }
}

/**
 * fetch() with every hop checked: the URL, then each redirect target, up to MAX_REDIRECTS.
 * The returned response's body is still subject to the policy's timeout.
 */
export async function guardedFetch(
  input: string,
  policy: FetchPolicy,
  headers: Record<string, string> = {},
): Promise<{ response: Response; url: URL }> {
  const signal = AbortSignal.timeout(policy.timeoutMs);
  let url = new URL(input);
  try {
    for (let hop = 0; ; hop++) {
      // The deadline covers the check too: its DNS lookup can stall as long as a download.
      await beforeAbort(checkFetchTarget(url, policy), signal);
      const response = await fetch(url, { headers, redirect: "manual", signal });
      const location = response.headers.get("location");
      if (response.status >= 300 && response.status < 400 && location) {
        await response.body?.cancel();
        if (hop >= MAX_REDIRECTS) throw new Error(`raw_fetch stopped after ${MAX_REDIRECTS} redirects (${input}).`);
        url = new URL(location, url);
        continue;
      }
      return { response, url };
    }
  } catch (err) {
    throw timeoutAware(err, policy, input);
  }
}

/** `work`, or the signal's reason as soon as it aborts. The work goes on (a DNS lookup cannot
 *  be cancelled), but nothing waits for it. */
function beforeAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  let onAbort = (): void => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return Promise.race([work, aborted]).finally(() => signal.removeEventListener("abort", onAbort));
}

/**
 * Write a response body to `path`, refusing more than `maxBytes`: up front when the server
 * declares a larger Content-Length, and while reading when it sends more than it declared.
 * Returns the number of bytes written. On failure the caller removes the partial file.
 */
export async function writeBodyCapped(response: Response, path: string, policy: FetchPolicy, url: string): Promise<number> {
  const tooBig = () => new FetchBlockedError(
    `raw_fetch stopped ${url}: it is larger than ${policy.maxBytes} bytes (fetch.max_bytes in .agent-wiki.yaml).`);
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > policy.maxBytes) {
    await response.body?.cancel();
    throw tooBig();
  }
  if (!response.body) throw new Error(`${url} sent no content. Try again later, or download the file yourself and add it with raw_ingest mode add.`);
  let written = 0;
  const counter = new Transform({
    transform(chunk: Buffer, _enc, done) {
      written += chunk.length;
      done(written > policy.maxBytes ? tooBig() : null, chunk);
    },
  });
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await pipeline(Readable.fromWeb(response.body as any), counter, createWriteStream(path));
  } catch (err) {
    throw timeoutAware(err, policy, url);
  }
  return written;
}

function timeoutAware(err: unknown, policy: FetchPolicy, url: string): unknown {
  const name = (err as { name?: string } | null)?.name;
  if (name === "TimeoutError" || (name === "AbortError" && /timeout/i.test(String((err as Error).message)))) {
    return new Error(`raw_fetch gave up on ${url} after ${policy.timeoutMs} ms (fetch.timeout_ms in .agent-wiki.yaml).`);
  }
  return err;
}
