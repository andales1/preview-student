const dns = require("node:dns");
const http = require("node:http");
const https = require("node:https");
const net = require("node:net");
const ipaddr = require("ipaddr.js");

const MAX_REDIRECTS = 4;
const MAX_BODY_BYTES = 512 * 1024;
const FETCH_TIMEOUT_MS = 8000;
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const TEXT_TYPES = new Set(["text/html", "application/xhtml+xml", "text/plain"]);

// Only ordinary global unicast IPv6 space is eligible. Exclude special-use allocations
// even when their individual addresses are not recognized by the address parser.
const GLOBAL_IPV6 = ipaddr.parseCIDR("2000::/3");
const SPECIAL_IPV6 = ["2001::/23", "2002::/16", "3fff::/20"].map((range) => ipaddr.parseCIDR(range));

class PreviewError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

function parseTarget(value, previous) {
  let target;
  try {
    target = new URL(value, previous);
  } catch {
    throw new PreviewError("Enter a valid public HTTP or HTTPS URL.");
  }

  // The URL parser removes explicit default ports. Alternate ports are outside the preview service.
  if (!["http:", "https:"].includes(target.protocol) || !target.hostname ||
      target.username || target.password || target.port) {
    throw new PreviewError("Use a public HTTP or HTTPS URL without credentials or an alternate port.");
  }
  return target;
}

function isPublicAddress(address) {
  const parsed = ipaddr.parse(address);
  if (parsed.range() !== "unicast") return false;
  if (parsed.kind() === "ipv4") return true;
  return parsed.match(GLOBAL_IPV6) && !SPECIAL_IPV6.some((range) => parsed.match(range));
}

function resolveHostname(hostname, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    dns.lookup(hostname, { all: true }, (error, addresses) => {
      signal.removeEventListener("abort", abort);
      if (error) reject(error);
      else resolve(addresses);
    });
  });
}

async function publicAddresses(target, signal) {
  const hostname = target.hostname.replace(/^\[|\]$/g, "");
  const family = net.isIP(hostname);
  if (!family && !hostname.replace(/\.$/, "").includes(".")) {
    throw new PreviewError("Enter a URL on a public host.");
  }

  const addresses = family
    ? [{ address: hostname, family }]
    : await resolveHostname(hostname, signal);
  if (!addresses.length || addresses.some(({ address }) => !isPublicAddress(address))) {
    throw new PreviewError("Enter a URL on a public host.");
  }
  return addresses;
}

function requestPage(target, addresses, signal) {
  const transport = target.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const req = transport.get(target, {
      agent: false,
      signal,
      headers: {
        "Accept": "text/html, application/xhtml+xml, text/plain",
        "Accept-Encoding": "identity",
        "User-Agent": "Preview/1.0",
      },
      // The socket uses this vetted address list without a second DNS lookup.
      // Keep the original hostname for HTTP Host and HTTPS certificate verification.
      lookup(_hostname, options, callback) {
        if (options.all) callback(null, addresses);
        else callback(null, addresses[0].address, addresses[0].family);
      },
    }, resolve);
    req.once("error", reject);
  });
}

async function readText(response) {
  const type = String(response.headers["content-type"] || "")
    .split(";", 1)[0].trim().toLowerCase();
  const encoding = String(response.headers["content-encoding"] || "identity").toLowerCase();
  if (!TEXT_TYPES.has(type) || encoding !== "identity") {
    response.destroy();
    throw new PreviewError("That URL did not return a supported text page.", 422);
  }

  let total = 0;
  const chunks = [];
  for await (const chunk of response) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      throw new PreviewError("That page is too large to preview.", 422);
    }
    chunks.push(chunk);
  }
  return { body: Buffer.concat(chunks, total).toString("utf8"), type };
}

async function fetchPublicPage(value) {
  const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  let target = parseTarget(value);
  let redirects = 0;

  try {
    while (true) {
      const addresses = await publicAddresses(target, signal);
      const response = await requestPage(target, addresses, signal);
      if (REDIRECT_STATUS.has(response.statusCode) && response.headers.location) {
        response.destroy();
        if (redirects >= MAX_REDIRECTS) {
          throw new PreviewError("That page redirected too many times.", 502);
        }
        target = parseTarget(response.headers.location, target);
        redirects += 1;
        continue;
      }

      return { ...await readText(response), status: response.statusCode };
    }
  } catch (error) {
    if (error instanceof PreviewError) throw error;
    if (signal.aborted) {
      throw new PreviewError("That page took too long to return.", 504);
    }
    throw new PreviewError("Could not fetch that URL.", 502);
  }
}

module.exports = { fetchPublicPage, PreviewError };
