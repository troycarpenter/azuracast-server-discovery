const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { isPublicIp, isPrivateIp, preferIpv4Addresses, isAudioStreamResponse, tlsServername, summarizeSseEvent, requestOnce, parseNowPlaying, parseSseNowPlaying, extractStationShortcodes, normalizeCatalog, extractReferences, candidateOrigins, candidateSkipReason, requestSseWithAddressFallback } = require('../server');


test('sets TLS SNI from the hostname but never from an IP address', () => {
  assert.equal(tlsServername('dash.cityfm.net'), 'dash.cityfm.net');
  assert.equal(tlsServername('2606:4700:3035::ac43:9e57'), undefined);
  assert.equal(tlsServername('[2606:4700:3035::ac43:9e57]'), undefined);
});

test('prefers IPv4 addresses while retaining IPv6 fallbacks', () => {
  const input = [
    { address: '2001:4860:4860::8888', family: 6 },
    { address: '1.1.1.1', family: 4 },
    { address: '2606:4700:4700::1111', family: 6 },
    { address: '8.8.8.8', family: 4 }
  ];
  assert.deepEqual(preferIpv4Addresses(input), [input[1], input[3], input[0], input[2]]);
  assert.deepEqual(preferIpv4Addresses([input[0], input[2]]), [input[0], input[2]]);
  assert.deepEqual(preferIpv4Addresses([input[1], input[3]]), [input[1], input[3]]);
  assert.deepEqual(input[0], { address: '2001:4860:4860::8888', family: 6 });
});

test('recognizes audio responses without mistaking HLS playlists for streams', () => {
  assert.equal(isAudioStreamResponse(new URL('https://stream.example.net/'), { 'content-type': 'audio/mpeg' }), true);
  assert.equal(isAudioStreamResponse(new URL('https://stream.example.net/live.mp3'), { 'content-type': 'application/octet-stream' }), true);
  assert.equal(isAudioStreamResponse(new URL('https://stream.example.net/live.m3u8'), { 'content-type': 'application/vnd.apple.mpegurl' }), false);
  assert.equal(isAudioStreamResponse(new URL('https://station.example.net/'), { 'content-type': 'text/html' }), false);
});

test('does not buffer an audio stream response body', async t => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'audio/mpeg' });
    res.write(Buffer.alloc(1024 * 1024));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const address = server.address();
  const response = await requestOnce(new URL(`http://127.0.0.1:${address.port}/`), [
    { address: '127.0.0.1', family: 4 }
  ]);
  assert.equal(response.isStream, true);
  assert.equal(response.body, '');
  assert.equal(response.contentType.toLowerCase().startsWith('audio/mpeg'), true);
});

test('summarizes SSE message shape without logging the full publication', () => {
  const summary = summarizeSseEvent(JSON.stringify({
    connect: {
      subs: {
        'station:cityfm': {
          publications: [{ data: { np: { station: { name: 'CityFM', shortcode: 'cityfm' }, now_playing: {} } } }]
        }
      }
    }
  }), 'cityfm');
  assert.deepEqual(summary.topics, ['station:cityfm']);
  assert.equal(summary.publicationCount, 1);
  assert.deepEqual(summary.publications[0].npKeys, ['station', 'now_playing']);
  assert.equal(summary.publications[0].shortcodeMatches, true);
});

test('normalizes catalog groups without deriving or probing station server URLs', () => {
  const sourceUrl = 'https://radio.example.net/public/main';
  const catalog = normalizeCatalog({
    lastUpdated: 'Feb 2025',
    featuredStations: {
      title: 'Featured Stations',
      description: 'Selected stations',
      lastUpdated: 'Feb 2025',
      stations: [{ friendlyName: 'Radio One', shortCode: 'one', publicPlayerUrl: sourceUrl, description: 'Test station' }]
    },
    discoveryStations: [{
      title: 'Ambient',
      description: 'Ambient music',
      stations: [{ friendlyName: 'Radio Two', shortCode: 'two', publicPlayerUrl: 'https://radio2.example.org/public/two' }]
    }]
  });

  assert.equal(catalog.featuredStations.stations[0].publicPlayerUrl, sourceUrl);
  assert.equal(Object.hasOwn(catalog.featuredStations.stations[0], 'serverUrl'), false);
  assert.equal(catalog.discoveryStations[0].stations[0].publicPlayerUrl, 'https://radio2.example.org/public/two');
});

test('filters catalog station entries with invalid or non-HTTP player URLs', () => {
  const catalog = normalizeCatalog({
    featuredStations: {
      title: 'Featured',
      stations: [
        { friendlyName: 'Valid', publicPlayerUrl: 'https://radio.example.net/public/main' },
        { friendlyName: 'Invalid scheme', publicPlayerUrl: 'javascript:alert(1)' },
        { friendlyName: 'Credentials', publicPlayerUrl: 'https://user:pass@radio.example.net/public/main' }
      ]
    },
    discoveryStations: []
  });
  assert.deepEqual(catalog.featuredStations.stations.map(station => station.friendlyName), ['Valid']);
});

test('rejects an unexpected station catalog structure', () => {
  assert.throws(() => normalizeCatalog({ discoveryStations: [] }), /unexpected format/);
});

test('rejects private and reserved IPv4 ranges', () => {
  for (const ip of ['10.0.0.1', '127.0.0.1', '169.254.1.2', '172.20.0.1', '192.168.1.1', '224.0.0.1']) {
    assert.equal(isPublicIp(ip), false, ip);
  }
  assert.equal(isPublicIp('8.8.8.8'), true);
});

test('identifies private LAN addresses separately from loopback and reserved addresses', () => {
  for (const ip of ['10.0.0.1', '172.16.0.1', '172.31.255.254', '192.168.1.1', 'fc00::1', 'fd12:3456::1']) {
    assert.equal(isPrivateIp(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '127.0.0.1', '169.254.1.1', '172.32.0.1', '192.0.2.1', 'fe80::1', '::1']) {
    assert.equal(isPrivateIp(ip), false, ip);
  }
});

test('rejects local IPv6 and accepts a public IPv6 address', () => {
  assert.equal(isPublicIp('::1'), false);
  assert.equal(isPublicIp('fc00::1'), false);
  assert.equal(isPublicIp('2001:4860:4860::8888'), true);
});

test('normalizes reachable AzuraCast stations regardless of directory visibility', () => {
  const stations = parseNowPlaying([
    { station: { name: 'Radio One', shortcode: 'one', is_public: true }, is_online: true },
    { station: { name: 'CityFM', shortcode: 'cityfm', is_public: false }, is_online: true }
  ]);
  assert.deepEqual(stations, [
    { name: 'Radio One', shortcode: 'one', isOnline: true },
    { name: 'CityFM', shortcode: 'cityfm', isOnline: true }
  ]);
});

test('recognizes player API URLs in markup and extracts their origin', () => {
  const refs = extractReferences(
    '<script src="https://radio.example.net/player.js"></script><iframe src="https://radio.example.net/public/main"></iframe>',
    new URL('https://station.example.org/')
  );
  const candidates = candidateOrigins(new URL('https://station.example.org/'), refs);
  assert.deepEqual(candidates.map(item => item.origin), [
    'https://station.example.org',
    'https://radio.example.net'
  ]);
});

test('skips only exact known non-instance hostnames', () => {
  for (const hostname of ['azuracast.com', 'www.azuracast.com', 'static.cloudflareinsights.com']) {
    assert.ok(candidateSkipReason({ origin: 'https://' + hostname }) !== null, hostname);
    assert.ok(candidateSkipReason({ origin: 'https://' + hostname + ':8443' }) !== null, hostname);
  }

  for (const hostname of [
    'demo.azuracast.com',
    'radio.azuracast.com',
    'notstatic.cloudflareinsights.com',
    'static.cloudflareinsights.com.example.net'
  ]) {
    assert.equal(candidateSkipReason({ origin: 'https://' + hostname }), null, hostname);
  }
});

test('does not treat arbitrary audio URLs as AzuraCast proof', () => {
  const refs = extractReferences('<audio src="https://cdn.example.net/audio/live.mp3"></audio>', new URL('https://site.example/'));
  assert.equal(refs.length, 0);
});

test('extracts API origins from minified template-literal player bundles', () => {
  const bundle = 'var Mr=`https://radio-api.example.net`,Nr=encodeURIComponent(JSON.stringify({subs:{"station:main":{recover:!0}}})),Pr=`${Mr}/api/nowplaying_static/main.json`,Fr=`${Mr}/api/live/nowplaying/sse`,Ir=`https://cdn.example.net/art.gif`;';
  const refs = extractReferences(bundle, new URL('https://station.example.org/'));
  const candidates = candidateOrigins(new URL('https://station.example.org/'), refs);
  assert.ok(candidates.some(item => item.origin === 'https://radio-api.example.net'));
});

test('does not treat an empty now-playing response as proof of an AzuraCast server', () => {
  assert.equal(parseNowPlaying([]), null);
});

test('extracts station shortcodes from public player paths and SSE subscription parameters', () => {
  const playerUrl = new URL('https://radio.example.net/public/multiverse');
  assert.deepEqual(extractStationShortcodes(playerUrl, []), ['multiverse']);

  const sseUrl = new URL('https://radio.example.net/api/live/nowplaying/sse');
  sseUrl.searchParams.set('cf_connect', JSON.stringify({
    subs: { 'station:ambient_1': { recover: true } }
  }));
  assert.deepEqual(extractStationShortcodes(sseUrl, []), ['ambient_1']);
});


test('retries SSE verification against subsequent validated addresses', async () => {
  const addresses = [
    { address: '129.146.24.47', family: 4 },
    { address: '129.213.28.98', family: 4 }
  ];
  const attempted = [];
  const result = await requestSseWithAddressFallback(
    new URL('https://radio.example.net/api/live/nowplaying/sse'),
    addresses,
    'multiverse',
    'test',
    async (_url, pinnedAddresses) => {
      const address = pinnedAddresses[0].address;
      attempted.push(address);
      if (address === '129.146.24.47') throw new Error('connection timed out');
      return {
        stations: [{ name: 'Multiverse Radio', shortcode: 'multiverse', isOnline: true }]
      };
    }
  );

  assert.deepEqual(attempted, ['129.146.24.47', '129.213.28.98']);
  assert.deepEqual(result.stations, [
    { name: 'Multiverse Radio', shortcode: 'multiverse', isOnline: true }
  ]);
});

test('parses subsequent Centrifugo channel publication events case-insensitively', () => {
  const payload = {
    channel: 'station:CityFM',
    pub: {
      data: {
        np: {
          station: { name: 'CityFM', shortcode: 'CityFM', is_public: true },
          is_online: true
        }
      }
    }
  };
  assert.deepEqual(parseSseNowPlaying(payload, 'cityfm'), [
    { name: 'CityFM', shortcode: 'CityFM', isOnline: true }
  ]);
});

test('retries ordinary pinned HTTPS requests after an unreachable address', async () => {
  const addresses = [
    { address: '2606:4700:3035::6815:528c', family: 6 },
    { address: '104.21.82.140', family: 4 }
  ];
  const attempted = [];
  const response = { status: 200, body: 'ok' };
  const result = await require('../server').requestWithAddressFallback(
    new URL('https://example.net/'),
    addresses,
    async (_url, pinned) => {
      attempted.push(pinned[0].address);
      if (pinned[0].family === 6) throw Object.assign(new Error('network unreachable'), { code: 'ENETUNREACH' });
      return response;
    }
  );
  assert.deepEqual(attempted, ['2606:4700:3035::6815:528c', '104.21.82.140']);
  assert.equal(result, response);
});

test('handles an unreachable IPv6 HTTPS route before opening a TLS socket', async () => {
  await assert.rejects(
    require('../server').requestWithAddressFallback(
      new URL('https://[2001:4860:4860::8888]:443/'),
      [{ address: '2001:4860:4860::8888', family: 6 }]
    ),
    error => ['ENETUNREACH', 'EHOSTUNREACH', 'ECONNREFUSED'].includes(error.code) ||
      /IPv6 connection probe timed out/.test(error.message)
  );
});

test('handles a refused IPv6 socket as a rejected request rather than an uncaught socket error', async () => {
  await assert.rejects(
    requestOnce(new URL('http://[::1]:1/'), [{ address: '::1', family: 6 }]),
    error => ['ECONNREFUSED', 'ENETUNREACH'].includes(error.code)
  );
});

test('parses a public AzuraCast SSE publication for the requested station', () => {
  const payload = {
    connect: {
      subs: {
        'station:multiverse': {
          publications: [{
            data: {
              np: {
                station: { name: 'Multiverse Radio', shortcode: 'multiverse', is_public: true },
                is_online: true
              }
            }
          }]
        }
      }
    }
  };
  assert.deepEqual(parseSseNowPlaying(payload, 'multiverse'), [
    { name: 'Multiverse Radio', shortcode: 'multiverse', isOnline: true }
  ]);
  assert.equal(parseSseNowPlaying(payload, 'another-station'), null);
});

test('accepts a publicly reachable SSE station hidden from the public directory', () => {
  const payload = {
    connect: {
      subs: {
        'station:private': {
          publications: [{
            data: {
              np: {
                station: { name: 'Private Radio', shortcode: 'private', is_public: false },
                is_online: true
              }
            }
          }]
        }
      }
    }
  };
  assert.deepEqual(parseSseNowPlaying(payload, 'private'), [
    { name: 'Private Radio', shortcode: 'private', isOnline: true }
  ]);
});

test('finds a separately configured API origin in a player bundle', () => {
  const bundle = "const API_ORIGIN = 'https://radio-api.example.net'; const NOWPLAYING = '/api/nowplaying_static/main.json';";
  const refs = extractReferences(bundle, new URL('https://station.example.org/player.js'));
  const candidates = candidateOrigins(new URL('https://station.example.org/'), refs);
  assert.ok(candidates.some(item => item.origin === 'https://radio-api.example.net'));
});
