const http = require('node:http');
const https = require('node:https');
const dns = require('node:dns').promises;
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');

const PORT = Number(process.env.PORT || 3000);
const MAX_BODY = 2 * 1024 * 1024;
const AUDIO_PATH_RE = /\.(?:mp3|aac|m4a|ogg|opus|flac|wav|aiff?)(?:$|[?#])/i;
const REQUEST_TIMEOUT_MS = 9000;
const MAX_REDIRECTS = 4;
const PUBLIC_DIR = path.join(__dirname, 'public');
const CATALOG_URL = 'https://raw.githubusercontent.com/OWCramer/AzuraCast-Discovery-API/refs/heads/main/azuracastDiscovery.json';
const CATALOG_CACHE_TTL_MS = 30 * 60 * 1000;
const SKIPPED_CANDIDATE_HOSTS = new Map([
  ['azuracast.com', 'Official AzuraCast project website, not an installation.'],
  ['www.azuracast.com', 'Official AzuraCast project website, not an installation.'],
  ['static.cloudflareinsights.com', 'Cloudflare analytics infrastructure, not an AzuraCast installation.']
]);
let catalogCache = null;

function trace(requestId, message, details = {}) {
  console.log(`[discovery:${requestId}] ${message}`, Object.keys(details).length ? JSON.stringify(details) : '');
}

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

function preferIpv4Addresses(addresses) {
  // Prefer IPv4 where available because some hosts (including containers) have
  // no usable IPv6 route. Keep IPv6 entries as fallbacks, preserving order
  // within each address family.
  return [...addresses].sort((a, b) => a.family - b.family);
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
  return preferIpv4Addresses(addresses);
}

function isAudioStreamResponse(url, headers = {}) {
  const contentType = String(headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase();
  return contentType.startsWith('audio/') || contentType === 'application/ogg' ||
    contentType === 'application/x-ogg' ||
    (AUDIO_PATH_RE.test(url.pathname) && contentType === 'application/octet-stream');
}

function tlsServername(hostname) {
  const normalized = String(hostname || '').replace(/^\[|\]$/g, '');
  return net.isIP(normalized) ? undefined : normalized;
}

function requestOnce(url, addresses) {
  return new Promise((resolve, reject) => {
    const transport = url.protocol === 'https:' ? https : http;
    let settled = false;
    const fail = error => { if (!settled) { settled = true; reject(error); } };
    const options = {
      protocol: url.protocol,
      hostname: url.hostname,
      ...(url.protocol === 'https:' && tlsServername(url.hostname) ? { servername: tlsServername(url.hostname) } : {}),
      port: url.port || undefined,
      path: url.pathname + url.search,
      method: 'GET',
      agent: false,
      // Each request is pinned to one validated DNS result; do not race addresses.
      autoSelectFamily: false,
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
      response.on('error', fail);
      if (isAudioStreamResponse(url, response.headers)) {
        const result = { status: response.statusCode || 0, headers: response.headers, body: '', isStream: true,
          contentType: String(response.headers['content-type'] || '') };
        settled = true;
        response.destroy();
        resolve(result);
        return;
      }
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
      response.on('end', () => {
        if (settled) return;
        settled = true;
        resolve({ status: response.statusCode || 0, headers: response.headers,
          body: Buffer.concat(chunks).toString('utf8'), isStream: false });
      });
    });
    // Listen on the assigned socket as well as ClientRequest. TLS connection
    // failures can be emitted by the TLSSocket before ClientRequest forwards them.
    req.on('socket', socket => socket.on('error', fail));
    req.on('timeout', () => req.destroy(new Error('The remote server took too long to respond.')));
    req.on('error', fail);
    req.end();
  });
}

function probeIpv6Route(address, port) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: address.address, port, family: 6 });
    let settled = false;
    const finish = error => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (error) reject(error);
      else resolve();
    };
    socket.once('connect', () => finish());
    socket.once('error', finish);
    socket.setTimeout(2000, () => finish(new Error('IPv6 connection probe timed out.')));
  });
}

async function requestWithAddressFallback(url, addresses, requestFn = requestOnce) {
  let lastError = null;
  for (const address of addresses) {
    try {
      // Probe IPv6 with a plain TCP socket first. On hosts without an IPv6 route,
      // Node's HTTPS/TLS socket can emit ENETUNREACH outside ClientRequest's error
      // path. A raw net.Socket has a normal, catchable error lifecycle.
      if (requestFn === requestOnce && address.family === 6) {
        await probeIpv6Route(address, Number(url.port || (url.protocol === 'https:' ? 443 : 80)));
      }
      return await requestFn(url, [address]);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error('No validated address could be reached.');
}

async function safeGet(input, redirects = 0, allowPrivateNetwork = false) {
  const url = input instanceof URL ? input : new URL(input);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Only HTTP and HTTPS URLs can be inspected.');
  if (url.username || url.password) throw new Error('URLs containing credentials are not allowed.');
  if (redirects > MAX_REDIRECTS) throw new Error('Too many redirects.');
  const addresses = await resolvePublicAddresses(url.hostname, allowPrivateNetwork);
  const response = await requestWithAddressFallback(url, addresses);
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

  const absolute = /https?:\\?\/\\?\/[^\s"'<>\\\x60]+/gi;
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
  if (data.length === 0) return null;
  const stations = data.map(item => {
    const station = item && (item.station || item);
    const stationName = station?.name || station?.shortcode;
    const shortcode = String(station?.shortcode || '').trim();
    if (!station || typeof station !== 'object' || !stationName || !shortcode) return null;
    return {
      name: String(stationName).slice(0, 120),
      shortcode: shortcode.slice(0, 80),
      isOnline: Boolean(item.is_online ?? station.is_online)
    };
  }).filter(Boolean);
  return stations.length ? stations : null;
}


function extractStationShortcodes(inputUrl, references) {
  const shortcodes = new Set();
  const add = value => {
    const shortcode = String(value || '').trim().toLowerCase();
    if (/^[a-z0-9_-]{1,80}$/.test(shortcode)) shortcodes.add(shortcode);
  };
  const inspectUrl = url => {
    for (const pattern of [
      /\/(?:public|listen)\/([^/]+)/i,
      /\/api\/station\/([^/]+)(?:\/|$)/i
    ]) {
      const match = url.pathname.match(pattern);
      if (match) {
        try { add(decodeURIComponent(match[1])); } catch { /* Ignore malformed path encoding. */ }
      }
    }
    const connect = url.searchParams.get('cf_connect');
    if (connect) {
      try {
        const payload = JSON.parse(connect);
        for (const topic of Object.keys(payload?.subs || {})) {
          const match = topic.match(/^station:([a-z0-9_-]{1,80})$/i);
          if (match) add(match[1]);
        }
      } catch { /* Ignore unrelated or malformed connection parameters. */ }
    }
    for (const match of url.href.matchAll(/station:([a-z0-9_-]{1,80})/gi)) add(match[1]);
  };
  inspectUrl(inputUrl);
  for (const ref of references) inspectUrl(ref.url);
  return [...shortcodes];
}

function summarizeSseEvent(payload, shortcode) {
  let data;
  try { data = JSON.parse(payload); } catch {
    return { json: false, prefix: String(payload).slice(0, 160).replace(/[\r\n\t]+/g, ' ') };
  }
  const subs = data?.connect?.subs || data?.subs || {};
  const topics = Object.keys(subs);
  const publications = topics.flatMap(topic => Array.isArray(subs[topic]?.publications)
    ? subs[topic].publications.map(publication => ({ topic, publication })) : []);
  return { json: true, topLevelKeys: Object.keys(data), connectKeys: Object.keys(data?.connect || {}), topics,
    publicationCount: publications.length,
    publications: publications.slice(0, 3).map(({ topic, publication }) => ({ topic,
      publicationKeys: Object.keys(publication || {}), dataKeys: Object.keys(publication?.data || {}),
      npKeys: Object.keys(publication?.data?.np || {}), stationKeys: Object.keys(publication?.data?.np?.station || {}),
      stationName: publication?.data?.np?.station?.name || null,
      stationShortcode: publication?.data?.np?.station?.shortcode || null,
      stationIsPublic: publication?.data?.np?.station?.is_public ?? null,
      isOnline: publication?.data?.np?.is_online ?? publication?.data?.np?.station?.is_online ?? null,
      shortcodeMatches: String(publication?.data?.np?.station?.shortcode || '').trim().toLowerCase() === String(shortcode).trim().toLowerCase() })) };
}

function parseSseNowPlaying(payload, shortcode) {
  let data = payload;
  if (typeof data === 'string') {
    try { data = JSON.parse(data); } catch { return null; }
  }
  const wanted = String(shortcode || '').trim().toLowerCase();
  if (!wanted || !data || typeof data !== 'object') return null;

  // AzuraCast may include the current publication in the initial connect response,
  // then deliver updates as ordinary Centrifugo { channel, pub } messages.
  const publications = [];
  const subs = data?.connect?.subs || data?.subs || {};
  for (const [topic, subscription] of Object.entries(subs)) {
    if (topic.toLowerCase() !== 'station:' + wanted) continue;
    if (Array.isArray(subscription?.publications)) publications.push(...subscription.publications);
  }
  if (typeof data.channel === 'string' &&
      data.channel.toLowerCase() === 'station:' + wanted && data.pub) {
    publications.push(data.pub);
  }
  // Some proxies/wrappers expose the publication directly rather than in a
  // connect.subs or channel envelope.
  if (data.data?.np) publications.push(data);

  for (const publication of publications) {
    const nowPlaying = publication?.data?.np;
    const station = nowPlaying?.station;
    const actual = String(station?.shortcode || '').trim().toLowerCase();
    if (!station || actual !== wanted) continue;
    const stations = parseNowPlaying([nowPlaying]);
    if (stations?.length) return stations;
  }
  return null;
}

function requestSseOnce(url, addresses, shortcode, requestId = 'unknown') {
  return new Promise((resolve, reject) => {
    const transport = url.protocol === 'https:' ? https : http;
    let settled = false;
    let overallTimeout;
    let totalBytes = 0;
    let eventCount = 0;
    let lineBuffer = '';
    let eventData = [];
    let eventType = '';
    const finish = value => {
      if (settled) return;
      settled = true;
      if (overallTimeout) clearTimeout(overallTimeout);
      resolve(value);
    };
    const inspectEvent = () => {
      if (!eventData.length) return null;
      eventCount += 1;
      const payload = eventData.join('\n');
      trace(requestId, 'SSE event inspected', { shortcode, eventCount, eventType: eventType || 'message',
        summary: summarizeSseEvent(payload, shortcode) });
      eventData = [];
      eventType = '';
      return parseSseNowPlaying(payload, shortcode);
    };
    const consumeLine = line => {
      if (line === '') return inspectEvent();
      if (line.startsWith(':')) return null;
      if (line.startsWith('event:')) { eventType = line.slice(6).trim(); return null; }
      if (line.startsWith('data:')) {
        eventData.push(line.slice(5).replace(/^ /, ''));
        // AzuraCast/Centrifugo sends each JSON publication on one data line.
        // Parse immediately instead of waiting for the optional event separator.
        const stations = parseSseNowPlaying(eventData.join('\n'), shortcode);
        if (stations?.length) return stations;
      }
      return null;
    };
    const options = {
      protocol: url.protocol,
      hostname: url.hostname,
      ...(url.protocol === 'https:' && tlsServername(url.hostname) ? { servername: tlsServername(url.hostname) } : {}),
      port: url.port || undefined,
      path: url.pathname + url.search,
      method: 'GET',
      agent: false,
      // Each request is pinned to one validated DNS result; do not race addresses.
      autoSelectFamily: false,
      headers: {
        'user-agent': 'AzuraCast-Server-Discovery/0.1 (+public endpoint inspection)',
        accept: 'text/event-stream',
        'accept-encoding': 'identity',
        'cache-control': 'no-cache'
      },
      timeout: REQUEST_TIMEOUT_MS,
      lookup: (_hostname, opts, callback) => {
        if (opts && opts.all) callback(null, addresses);
        else callback(null, addresses[0].address, addresses[0].family);
      }
    };
    const req = transport.request(options, response => {
      const status = response.statusCode || 0;
      const contentType = String(response.headers['content-type'] || '').toLowerCase();
      trace(requestId, 'SSE verification response received', {
        shortcode, status, contentType,
        location: response.headers.location || null
      });
      const resultBase = { status, headers: response.headers };
      if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
        response.resume();
        finish({ ...resultBase, location: response.headers.location });
        return;
      }
      if (status < 200 || status >= 300 || !contentType.startsWith('text/event-stream')) {
        response.resume();
        finish({ ...resultBase, failure: 'unexpected-status-or-content-type' });
        return;
      }
      response.on('data', chunk => {
        if (settled) return;
        totalBytes += chunk.length;
        if (totalBytes > 256 * 1024) {
          trace(requestId, 'SSE verification response exceeded size limit', { shortcode, totalBytes });
          req.destroy();
          finish({ ...resultBase, failure: 'response-too-large' });
          return;
        }
        lineBuffer += chunk.toString('utf8');
        let newline;
        while ((newline = lineBuffer.indexOf('\n')) !== -1) {
          const line = lineBuffer.slice(0, newline).replace(/\r$/, '');
          lineBuffer = lineBuffer.slice(newline + 1);
          const stations = consumeLine(line);
          if (stations?.length) {
            trace(requestId, 'SSE station publication parsed', {
              shortcode, stationCount: stations.length, bytesReceived: totalBytes, eventCount
            });
            finish({ ...resultBase, stations });
            req.destroy();
            return;
          }
        }
      });
      response.on('end', () => {
        if (lineBuffer) {
          const stations = consumeLine(lineBuffer.replace(/\r$/, ''));
          if (stations?.length) {
            finish({ ...resultBase, stations });
            return;
          }
        }
        const stations = inspectEvent();
        finish(stations?.length
          ? { ...resultBase, stations }
          : { ...resultBase, failure: 'stream-ended-without-matching-publication', bytesReceived: totalBytes, eventCount });
      });
      response.on('error', error => {
        if (!settled) {
          settled = true;
          if (overallTimeout) clearTimeout(overallTimeout);
          reject(error);
        }
      });
    });
    overallTimeout = setTimeout(() => {
      trace(requestId, 'SSE verification timed out', { shortcode, bytesReceived: totalBytes, eventCount });
      req.destroy();
      finish({ failure: 'timeout', bytesReceived: totalBytes, eventCount });
    }, REQUEST_TIMEOUT_MS);
    req.on('socket', socket => socket.on('error', error => {
      if (settled) return;
      settled = true;
      if (overallTimeout) clearTimeout(overallTimeout);
      trace(requestId, 'SSE verification socket failed', { shortcode, code: error.code || null, error: error.message });
      reject(error);
    }));
    req.on('error', error => {
      if (settled) return;
      settled = true;
      if (overallTimeout) clearTimeout(overallTimeout);
      trace(requestId, 'SSE verification request failed', { shortcode, code: error.code || null, error: error.message });
      reject(error);
    });
    req.on('timeout', () => {
      trace(requestId, 'SSE verification socket timed out', { shortcode, bytesReceived: totalBytes, eventCount });
      req.destroy();
      finish({ failure: 'timeout', bytesReceived: totalBytes, eventCount });
    });
    req.end();
  });
}


async function requestSseWithAddressFallback(url, addresses, shortcode, requestId = 'unknown', requestFn = requestSseOnce) {
  let lastResponse = null;
  for (const address of addresses) {
    trace(requestId, 'Trying SSE verification address', {
      shortcode, address: address.address, family: address.family
    });
    try {
      if (requestFn === requestSseOnce && address.family === 6) {
        await probeIpv6Route(address, Number(url.port || (url.protocol === 'https:' ? 443 : 80)));
      }
      const response = await requestFn(url, [address], shortcode, requestId);
      if (response?.stations?.length || response?.location) return response;
      lastResponse = response || lastResponse;
      trace(requestId, 'SSE address did not verify station', {
        shortcode, address: address.address,
        failure: response?.failure || 'no-matching-publication',
        status: response?.status || null,
        bytesReceived: response?.bytesReceived || 0,
        eventCount: response?.eventCount || 0
      });
    } catch (error) {
      trace(requestId, 'SSE address request failed; trying next address', {
        shortcode, address: address.address, error: error.message
      });
      lastResponse = { failure: 'request-error', error: error.message };
    }
  }
  return lastResponse || { failure: 'no-address-succeeded' };
}

async function safeGetSse(input, shortcode, redirects = 0, allowPrivateNetwork = false, requestId = 'unknown') {
  const url = input instanceof URL ? input : new URL(input);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Only HTTP and HTTPS URLs can be inspected.');
  if (url.username || url.password) throw new Error('URLs containing credentials are not allowed.');
  if (redirects > MAX_REDIRECTS) throw new Error('Too many redirects.');
  const addresses = await resolvePublicAddresses(url.hostname, allowPrivateNetwork);
  const response = await requestSseWithAddressFallback(url, addresses, shortcode, requestId);
  if (response?.location) {
    const next = new URL(response.location, url);
    trace(requestId, 'SSE verification following redirect', {
      shortcode, from: url.origin + url.pathname, to: next.origin + next.pathname
    });
    return safeGetSse(next, shortcode, redirects + 1, allowPrivateNetwork, requestId);
  }
  return response?.stations?.length ? response : response || null;
}

function candidateOrigins(inputUrl, references) {
  const candidates = new Map();
  const add = (url, evidence) => {
    const origin = url.origin;
    if (!candidates.has(origin)) candidates.set(origin, { origin, evidence: new Set(), shortcodes: new Set() });
    const candidate = candidates.get(origin);
    candidate.evidence.add(evidence);
    for (const shortcode of extractStationShortcodes(url, [])) candidate.shortcodes.add(shortcode);
  };
  add(inputUrl, 'Input URL host');
  for (const ref of references) {
    if (ref.useful) add(ref.url, 'Player or page references an AzuraCast-style endpoint');
  }
  return [...candidates.values()].map(item => ({
    origin: item.origin,
    evidence: [...item.evidence],
    shortcodes: [...item.shortcodes]
  }));
}

function candidateSkipReason(candidate) {
  let hostname;
  try {
    hostname = new URL(candidate.origin).hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return null;
  }
  return SKIPPED_CANDIDATE_HOSTS.get(hostname) || null;
}

async function verifyCandidate(candidate, allowPrivateNetwork = false, requestId = 'unknown') {
  const paths = ['/api/nowplaying'];
  for (const shortcode of (candidate.shortcodes || []).slice(0, 8)) {
    const encoded = encodeURIComponent(shortcode);
    paths.push('/api/nowplaying/' + encoded);
    paths.push('/api/nowplaying_static/' + encoded + '.json');
  }

  for (const pathname of paths) {
    const endpoint = new URL(pathname, candidate.origin);
    try {
      const response = await safeGet(endpoint, 0, allowPrivateNetwork);
      trace(requestId, 'AzuraCast Now Playing endpoint response received', {
        origin: candidate.origin, path: pathname, status: response.status,
        contentType: response.headers?.['content-type'] || null,
        bytes: Buffer.byteLength(response.body || '')
      });
      if (response.status < 200 || response.status >= 300 || response.isStream) continue;
      let payload;
      try { payload = JSON.parse(response.body); } catch { continue; }
      const stations = parseNowPlaying(payload);
      if (stations?.length) {
        return { serverUrl: candidate.origin, stations, evidence: candidate.evidence.concat(
          'Verified public AzuraCast Now Playing data at ' + pathname + '.'
        ) };
      }
    } catch (error) {
      trace(requestId, 'AzuraCast Now Playing endpoint request failed', {
        origin: candidate.origin, path: pathname, error: error.message
      });
    }
  }
  return null;
}
async function verifyCandidateSse(candidate, allowPrivateNetwork = false, requestId = 'unknown') {
  for (const shortcode of (candidate.shortcodes || []).slice(0, 8)) {
    const endpoint = new URL('/api/live/nowplaying/sse', candidate.origin);
    endpoint.searchParams.set('cf_connect', JSON.stringify({
      subs: { ['station:' + shortcode]: { recover: true } }
    }));
    trace(requestId, 'Attempting public AzuraCast SSE verification', {
      origin: candidate.origin, shortcode, path: endpoint.pathname
    });
    try {
      const response = await safeGetSse(endpoint, shortcode, 0, allowPrivateNetwork, requestId);
      if (response?.stations?.length) {
        return {
          serverUrl: candidate.origin,
          stations: response.stations,
          evidence: candidate.evidence.concat(
            'Verified public AzuraCast live Now Playing SSE data for station ' + shortcode + '.'
          )
        };
      }
      trace(requestId, 'SSE verification did not produce a matching station publication', {
        origin: candidate.origin, shortcode,
        failure: response?.failure || 'no-response',
        status: response?.status || null,
        bytesReceived: response?.bytesReceived || 0,
        eventCount: response?.eventCount || 0
      });
    } catch (error) {
      trace(requestId, 'SSE verification failed', {
        origin: candidate.origin, shortcode, error: error.message
      });
    }
  }
  return null;
}

async function discover(input, options = {}, requestId = 'unknown') {
  const log = (message, details = {}) => trace(requestId, message, details);
  const startedAt = Date.now();
  log('Discovery started', { input, allowPrivateNetwork: options.allowPrivateNetwork === true });
  const allowPrivateNetwork = options.allowPrivateNetwork === true;
  let inputUrl;
  try { inputUrl = new URL(input); } catch { throw new Error('Enter a complete URL, including https:// or http://.'); }
  if (!['http:', 'https:'].includes(inputUrl.protocol)) throw new Error('Only HTTP and HTTPS URLs are supported.');
  if (inputUrl.username || inputUrl.password) throw new Error('URLs containing credentials are not allowed.');

  const findings = [];
  if (allowPrivateNetwork) findings.push('Private LAN address access was enabled for this lookup (testing only).');
  let pageHtml = '';
  let pageIsStream = false;
  let pageUrl = inputUrl;
  try {
    log('Fetching submitted page', { url: inputUrl.origin + inputUrl.pathname });
    const page = await safeGet(inputUrl, 0, allowPrivateNetwork);
    log('Submitted page response received', { status: page.status, finalUrl: page.finalUrl,
      bytes: Buffer.byteLength(page.body), isStream: page.isStream === true,
      contentType: page.contentType || page.headers?.['content-type'] || null });
    if (page.isStream) {
      pageIsStream = true;
      pageUrl = new URL(page.finalUrl);
      findings.push('The supplied URL responds with an audio stream; stream content was not downloaded.');
    } else if (page.status >= 200 && page.status < 400) {
      pageHtml = page.body;
      pageUrl = new URL(page.finalUrl);
      findings.push('Inspected the supplied page.');
    } else {
      findings.push('The supplied URL did not return a successful page response; checking its host and URL for a public API.');
    }
  } catch (error) {
    log('Submitted page fetch failed', { error: error.message });
    findings.push('Could not read the supplied page: ' + error.message);
  }

  let references = extractReferences(pageHtml, pageUrl);
  log('Page reference extraction complete', { references: references.length, playerResources: references.filter(ref => ref.resource).length });
  const resourceRefs = references.filter(ref => ref.resource).slice(0, 8);
  for (const ref of resourceRefs) {
    try {
      log('Fetching referenced resource', { url: ref.url.origin + ref.url.pathname });
      const response = await safeGet(ref.url, 0, allowPrivateNetwork);
      log('Referenced resource response received', { status: response.status, bytes: Buffer.byteLength(response.body) });
      if (response.status >= 200 && response.status < 400) {
        references = references.concat(extractReferences(response.body, ref.url));
        findings.push('Inspected a referenced player or JavaScript resource.');
      }
    } catch (error) {
      log('Referenced resource fetch failed', { error: error.message });
      /* A single inaccessible asset should not stop discovery. */
    }
  }

  const candidates = candidateOrigins(pageUrl, references);
  log('Candidate server origins identified', { count: candidates.length, candidates: candidates.map(candidate => candidate.origin) });
  const eligibleCandidates = [];
  for (const candidate of candidates) {
    const skipReason = candidateSkipReason(candidate);
    if (skipReason) {
      log('Skipping known non-AzuraCast candidate host', {
        origin: candidate.origin,
        hostname: new URL(candidate.origin).hostname,
        reason: skipReason
      });
    } else {
      eligibleCandidates.push(candidate);
    }
  }
  const verified = [];
  for (const candidate of eligibleCandidates.slice(0, 12)) {
    log('Verifying candidate AzuraCast API', { origin: candidate.origin });
    const result = await verifyCandidate(candidate, allowPrivateNetwork, requestId) ||
      await verifyCandidateSse(candidate, allowPrivateNetwork, requestId);
    log('Candidate verification finished', {
      origin: candidate.origin,
      verified: Boolean(result),
      stationCount: result?.stations.length || 0,
      stationShortcodesChecked: candidate.shortcodes
    });
    if (result) verified.push(result);
  }
  log('Discovery checks complete', { verifiedCandidates: verified.length, elapsedMs: Date.now() - startedAt });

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

  const streamFound = pageIsStream || /\/listen\//i.test(inputUrl.pathname) ||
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


function normalizeCatalog(payload) {
  if (!payload || typeof payload !== 'object' ||
      !payload.featuredStations || !Array.isArray(payload.featuredStations.stations) ||
      !Array.isArray(payload.discoveryStations)) {
    throw new Error('The station catalog has an unexpected format.');
  }

  const normalizeGroup = group => {
    if (!group || typeof group.title !== 'string' || !Array.isArray(group.stations)) return null;
    const stations = group.stations.map(station => {
      if (!station || typeof station !== 'object' ||
          typeof station.friendlyName !== 'string' ||
          typeof station.publicPlayerUrl !== 'string') return null;

      // Validate the submitted player URL's syntax only. Do not resolve its host,
      // derive an origin, or make any request to a station while loading the catalog.
      let playerUrl;
      try { playerUrl = new URL(station.publicPlayerUrl); } catch { return null; }
      if (!['http:', 'https:'].includes(playerUrl.protocol) ||
          playerUrl.username || playerUrl.password) return null;

      return {
        friendlyName: station.friendlyName.slice(0, 160),
        shortCode: typeof station.shortCode === 'string' ? station.shortCode.slice(0, 100) : '',
        description: typeof station.description === 'string' ? station.description.slice(0, 1000) : '',
        publicPlayerUrl: station.publicPlayerUrl
      };
    }).filter(Boolean);

    return {
      title: group.title.slice(0, 120),
      description: typeof group.description === 'string' ? group.description.slice(0, 500) : '',
      lastUpdated: typeof group.lastUpdated === 'string' ? group.lastUpdated.slice(0, 80) : '',
      stations
    };
  };

  const featuredStations = normalizeGroup(payload.featuredStations);
  if (!featuredStations) throw new Error('The featured station catalog is invalid.');

  return {
    lastUpdated: typeof payload.lastUpdated === 'string' ? payload.lastUpdated.slice(0, 80) : '',
    featuredStations,
    discoveryStations: payload.discoveryStations.map(normalizeGroup).filter(Boolean)
  };
}

async function getStationCatalog() {
  if (catalogCache && Date.now() < catalogCache.expiresAt) {
    return { ...catalogCache.data, fetchedAt: catalogCache.fetchedAt, stale: false };
  }

  try {
    // This is the only outbound request made by catalog loading: the fixed JSON source.
    const response = await safeGet(new URL(CATALOG_URL));
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`The catalog source returned HTTP ${response.status}.`);
    }

    let payload;
    try { payload = JSON.parse(response.body); } catch {
      throw new Error('The catalog source did not return valid JSON.');
    }
    const data = normalizeCatalog(payload);
    const fetchedAt = new Date().toISOString();
    catalogCache = {
      data,
      fetchedAt,
      expiresAt: Date.now() + CATALOG_CACHE_TTL_MS
    };
    return { ...data, fetchedAt, stale: false };
  } catch (error) {
    if (catalogCache) {
      return { ...catalogCache.data, fetchedAt: catalogCache.fetchedAt, stale: true };
    }
    throw error;
  }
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
    '/favicon.svg': ['../favicon.svg', 'image/svg+xml'],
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

let requestSequence = 0;

const server = http.createServer(async (req, res) => {
  const requestId = `${Date.now().toString(36)}-${++requestSequence}`;
  const requestStartedAt = Date.now();
  trace(requestId, 'HTTP request received', { method: req.method, url: req.url });
  res.on('finish', () => trace(requestId, 'HTTP response sent', { status: res.statusCode, elapsedMs: Date.now() - requestStartedAt }));

  if (req.method === 'POST' && req.url === '/api/discover') {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 4096) req.destroy();
    });
    req.on('end', async () => {
      trace(requestId, 'Discovery POST body received', { bytes: Buffer.byteLength(body) });
      try {
        const input = JSON.parse(body);
        if (!input || typeof input.url !== 'string' || input.url.length > 2048) {
          return sendJson(res, 400, { error: 'Provide a URL no longer than 2,048 characters.' });
        }
        trace(requestId, 'Discovery input accepted', { url: input.url, allowPrivateNetwork: input.allowPrivateNetwork === true });
        const result = await discover(input.url, { allowPrivateNetwork: input.allowPrivateNetwork === true }, requestId);
        trace(requestId, 'Returning discovery result', { status: result.status, stationCount: result.stationCount });
        sendJson(res, 200, result);
      } catch (error) {
        trace(requestId, 'Request failed', { error: error.stack || error.message });
        if (!res.headersSent) sendJson(res, 400, { error: error.message || 'Unable to process that URL.' });
      }
    });
    return;
  }
  if (req.method === 'GET' && req.url === '/api/catalog') {
    try {
      const catalog = await getStationCatalog();
      sendJson(res, 200, catalog);
    } catch (error) {
      trace(requestId, 'Station catalog request failed', { error: error.message });
      sendJson(res, 502, { error: error.message || 'The station catalog is temporarily unavailable.' });
    }
    return;
  }
  if (req.method === 'GET' && serveStatic(req, res)) {
    trace(requestId, 'Static asset request handled');
    return;
  }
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
  preferIpv4Addresses,
  isAudioStreamResponse,
  tlsServername,
  summarizeSseEvent,
  requestOnce,
  requestWithAddressFallback,
  parseNowPlaying,
  parseSseNowPlaying,
  requestSseWithAddressFallback,
  extractStationShortcodes,
  normalizeCatalog,
  extractReferences,
  candidateOrigins,
  candidateSkipReason,
  discover,
  server
};
