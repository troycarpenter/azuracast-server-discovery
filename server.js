const http = require('node:http');
const https = require('node:https');
const dns = require('node:dns').promises;
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');

const PORT = Number(process.env.PORT || 3000);
const MAX_BODY = 2 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 9000;
const MAX_REDIRECTS = 4;
const PUBLIC_DIR = path.join(__dirname, 'public');

function isPrivateIp(address) {
  const version = net.isIP(address);
  if (version === 4) {
    const [a, b] = address.split('.').map(Number);
    return a === 10 || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168);
  }
  if (version === 6) {
    const normalized = address.toLowerCase().split('%')[0];
    const mapped = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateIp(mapped[1]);
    return normalized.startsWith('fc') || normalized.startsWith('fd');
  }
  return false;
}

function isPublicIp(address) {
  const version = net.isIP(address);
  if (version === 4) {
    const p = address.split('.').map(Number);
    const [a, b] = p;
    return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19 || b === 51)) ||
      (a === 203 && b === 0));
  }
  if (version === 6) {
    const normalized = address.toLowerCase().split('%')[0];
    if (normalized === '::' || normalized === '::1' || normalized.startsWith('fe8') ||
        normalized.startsWith('fe9') || normalized.startsWith('fea') ||
        normalized.startsWith('feb') || normalized.startsWith('fc') ||
        normalized.startsWith('fd') || normalized.startsWith('ff')) return false;
    const mapped = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    return mapped ? isPublicIp(mapped[1]) : true;
  }
  return false;
}

async function resolvePublicAddresses(hostname, allowPrivateNetwork = false) {
  if (net.isIP(hostname)) {
    if (!isPublicIp(hostname) && !(allowPrivateNetwork && isPrivateIp(hostname))) throw new Error('Private or reserved network addresses are not allowed.');
    return [{ address: hostname, family: net.isIP(hostname) }];
  }
  const addresses = await dns.lookup(hostname, { all: true, verbatim: true });
  if (!addresses.length || addresses.some(item => !isPublicIp(item.address) && !(allowPrivateNetwork && isPrivateIp(item.address)))) {
    throw new Error('The hostname resolves to a private or reserved network address.');
  }
  return addresses;
}

function requestOnce(url, addresses) {
  return new Promise((resolve, reject) => {
    const transport = url.protocol === 'https:' ? https : http;
    const options = {
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port || undefined,
      path: url.pathname + url.search,
      method: 'GET',
      headers: {
        'user-agent': 'AzuraCast-Server-Discovery/0.1 (+public endpoint inspection)',
        accept: 'text/html,application/json,application/javascript,text/plain;q=0.9,*/*;q=0.5',
        'accept-encoding': 'identity'
      },
      timeout: REQUEST_TIMEOUT_MS,
      lookup: (_hostname, opts, callback) => {
        if (opts && opts.all) callback(null, addresses);
        else callback(null, addresses[0].address, addresses[0].family);
      }
    };
    const req = transport.request(options, response => {
      const chunks = [];
      let size = 0;
      response.on('data', chunk => {
        size += chunk.length;
        if (size > MAX_BODY) {
          req.destroy(new Error('Response exceeded the 2 MB inspection limit.'));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => resolve({
        status: response.statusCode || 0,
        headers: response.headers,
        body: Buffer.concat(chunks).toString('utf8')
      }));
    });
    req.on('timeout', () => req.destroy(new Error('The remote server took too long to respond.')));
    req.on('error', reject);
    req.end();
  });
}

async function safeGet(input, redirects = 0, allowPrivateNetwork = false) {
  const url = input instanceof URL ? input : new URL(input);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Only HTTP and HTTPS URLs can be inspected.');
  if (url.username || url.password) throw new Error('URLs containing credentials are not allowed.');
  if (redirects > MAX_REDIRECTS) throw new Error('Too many redirects.');
  const addresses = await resolvePublicAddresses(url.hostname, allowPrivateNetwork);
  const response = await requestOnce(url, addresses);
  if ([301, 302, 303, 307, 308].includes(response.status) && response.headers.location) {
    const next = new URL(response.headers.location, url);
    return safeGet(next, redirects + 1, allowPrivateNetwork);
  }
  return { ...response, finalUrl: url.href };
}

function decodeEntities(value) {
  return value.replace(/&amp;/gi, '&').replace(/&#x2f;/gi, '/').replace(/&#47;/g, '/');
}

function extractReferences(html, pageUrl) {
  const refs = new Map();
  const add = raw => {
    if (!raw || /^(data:|javascript:|mailto:|blob:|#)/i.test(raw)) return;
    try {
      const url = new URL(decodeEntities(raw.trim()), pageUrl);
      if (!['http:', 'https:'].includes(url.protocol)) return;
      const pathText = url.pathname.toLowerCase();
      const useful = /api\/nowplaying|api\/live|\/listen\/|\/public\/|\.m3u8?(?:$|\?)|\.pls(?:$|\?)/i.test(url.href);
      const resource = /\/(?:embed|player|widget|public)(?:\/|\?|$)/i.test(pathText) ||
        /\.(?:js)(?:$|\?)/i.test(pathText);
      if (useful || resource) refs.set(url.href, { url, useful, resource });
    } catch { /* Ignore malformed references. */ }
  };

  const attr = /(?:src|href|data-src|data-url|data-stream|data-config)\s*=\s*["']([^"']+)["']/gi;
  let match;
  while ((match = attr.exec(html))) add(match[1]);

  const absolute = /https?:\\?\/\\?\/[^\s"'<>\\]+/gi;
  const absoluteUrls = [];
  while ((match = absolute.exec(html))) {
    const raw = match[0].replace(/\\\//g, '/').replace(/[),;]+$/, '');
    absoluteUrls.push(raw);
    add(raw);
  }

  // Player bundles may define API_ORIGIN separately from the API route.
  if (/api\/nowplaying|api\/live|nowplaying_static/i.test(html)) {
    for (const raw of absoluteUrls) {
      try {
        const url = new URL(raw);
        if (!refs.has(url.href)) refs.set(url.href, { url, useful: true, resource: false });
        else refs.get(url.href).useful = true;
      } catch { /* Ignore malformed URLs. */ }
    }
  }

  const endpoint = /["']([^"']*(?:api\/nowplaying|api\/live|\/listen\/|\/public\/)[^"']*)["']/gi;
  while ((match = endpoint.exec(html))) add(match[1]);

  return [...refs.values()];
}

function parseNowPlaying(payload) {
  let data = payload;
  if (typeof data === 'string') {
    try { data = JSON.parse(data); } catch { return null; }
  }
  if (data && !Array.isArray(data) && Array.isArray(data.stations)) data = data.stations;
  if (!Array.isArray(data)) data = [data];
  if (data.length === 0) return [];
  const stations = data.map(item => {
    const station = item && (item.station || item);
    if (!station || typeof station !== 'object' || !station.name || !station.shortcode) return null;
    if (station.is_public === false) return null;
    return {
      name: String(station.name).slice(0, 120),
      shortcode: String(station.shortcode).slice(0, 80),
      isOnline: Boolean(item.is_online ?? station.is_online)
    };
  }).filter(Boolean);
  return stations.length ? stations : null;
}

function candidateOrigins(inputUrl, references) {
  const candidates = new Map();
  const add = (url, evidence) => {
    const origin = url.origin;
    if (!candidates.has(origin)) candidates.set(origin, { origin, evidence: new Set() });
    candidates.get(origin).evidence.add(evidence);
  };
  add(inputUrl, 'Input URL host');
  for (const ref of references) {
    if (ref.useful) add(ref.url, 'Player or page references an AzuraCast-style endpoint');
  }
  return [...candidates.values()].map(item => ({ ...item, evidence: [...item.evidence] }));
}

async function verifyCandidate(candidate, allowPrivateNetwork = false) {
  const endpoint = new URL('/api/nowplaying', candidate.origin);
  try {
    const response = await safeGet(endpoint, 0, allowPrivateNetwork);
    if (response.status < 200 || response.status >= 300) return null;
    let payload;
    try { payload = JSON.parse(response.body); } catch { return null; }
    const stations = parseNowPlaying(payload);
    if (!stations) return null;
    return { serverUrl: candidate.origin, stations, evidence: candidate.evidence };
  } catch {
    return null;
  }
}

async function discover(input, options = {}) {
  const allowPrivateNetwork = options.allowPrivateNetwork === true;
  let inputUrl;
  try { inputUrl = new URL(input); } catch { throw new Error('Enter a complete URL, including https:// or http://.'); }
  if (!['http:', 'https:'].includes(inputUrl.protocol)) throw new Error('Only HTTP and HTTPS URLs are supported.');
  if (inputUrl.username || inputUrl.password) throw new Error('URLs containing credentials are not allowed.');

  const findings = [];
  if (allowPrivateNetwork) findings.push('Private LAN address access was enabled for this lookup (testing only).');
  let pageHtml = '';
  let pageUrl = inputUrl;
  try {
    const page = await safeGet(inputUrl, 0, allowPrivateNetwork);
    if (page.status >= 200 && page.status < 400) {
      pageHtml = page.body;
      pageUrl = new URL(page.finalUrl);
      findings.push('Inspected the supplied page.');
    } else {
      findings.push('The supplied URL did not return a successful page response; checking its host and URL for a public API.');
    }
  } catch (error) {
    findings.push('Could not read the supplied page: ' + error.message);
  }

  let references = extractReferences(pageHtml, pageUrl);
  const resourceRefs = references.filter(ref => ref.resource).slice(0, 8);
  for (const ref of resourceRefs) {
    try {
      const response = await safeGet(ref.url, 0, allowPrivateNetwork);
      if (response.status >= 200 && response.status < 400) {
        references = references.concat(extractReferences(response.body, ref.url));
        findings.push('Inspected a referenced player or JavaScript resource.');
      }
    } catch { /* A single inaccessible asset should not stop discovery. */ }
  }

  const candidates = candidateOrigins(pageUrl, references);
  const verified = [];
  for (const candidate of candidates.slice(0, 12)) {
    const result = await verifyCandidate(candidate, allowPrivateNetwork);
    if (result) verified.push(result);
  }

  if (verified.length) {
    verified.sort((a, b) => b.stations.length - a.stations.length);
    const best = verified[0];
    return {
      status: 'confirmed',
      serverUrl: best.serverUrl,
      stationCount: best.stations.length,
      stations: best.stations,
      confidence: 'confirmed',
      summary: 'A public AzuraCast now-playing API responded with station data.',
      evidence: [...new Set([...best.evidence, ...findings])]
    };
  }

  const streamFound = /\/listen\//i.test(inputUrl.pathname) ||
    /\.(?:m3u8?|pls)$/i.test(inputUrl.pathname) ||
    references.some(ref => /\/listen\//i.test(ref.url.pathname) ||
      /\.(?:m3u8?|pls)$/i.test(ref.url.pathname));
  return {
    status: streamFound ? 'stream-found' : 'not-found',
    serverUrl: null,
    stationCount: 0,
    stations: [],
    confidence: streamFound ? 'unconfirmed' : 'none',
    summary: streamFound
      ? 'A likely stream URL was found, but no public AzuraCast API could be verified.'
      : 'No public AzuraCast API could be verified from the supplied URL.',
    evidence: [...new Set(findings)]
  };
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff'
  });
  res.end(body);
}

function serveStatic(req, res) {
  const pathname = new URL(req.url, 'http://localhost').pathname;
  const routes = {
    '/': ['index.html', 'text/html; charset=utf-8'],
    '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
    '/styles.css': ['styles.css', 'text/css; charset=utf-8']
  };
  const route = routes[pathname];
  if (!route) return false;
  const file = path.join(PUBLIC_DIR, route[0]);
  fs.readFile(file, (error, data) => {
    if (error) {
      res.writeHead(500);
      res.end('Unable to load application files.');
      return;
    }
    res.writeHead(200, {
      'content-type': route[1],
      'content-length': data.length,
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:"
    });
    res.end(data);
  });
  return true;
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'POST' && req.url === '/api/discover') {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 4096) req.destroy();
    });
    req.on('end', async () => {
      try {
        const input = JSON.parse(body);
        if (!input || typeof input.url !== 'string' || input.url.length > 2048) {
          return sendJson(res, 400, { error: 'Provide a URL no longer than 2,048 characters.' });
        }
        const result = await discover(input.url, { allowPrivateNetwork: input.allowPrivateNetwork === true });
        sendJson(res, 200, result);
      } catch (error) {
        sendJson(res, 400, { error: error.message || 'Unable to process that URL.' });
      }
    });
    return;
  }
  if (req.method === 'GET' && serveStatic(req, res)) return;
  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('Not found');
});

if (require.main === module) {
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`AzuraCast Server Discovery listening on http://localhost:${PORT}`);
  });
}

module.exports = {
  isPublicIp,
  isPrivateIp,
  parseNowPlaying,
  extractReferences,
  candidateOrigins,
  discover,
  server
};
