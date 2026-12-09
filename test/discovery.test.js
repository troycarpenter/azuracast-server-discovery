const test = require('node:test');
const assert = require('node:assert/strict');
const { isPublicIp, parseNowPlaying, extractReferences, candidateOrigins } = require('../server');

test('rejects private and reserved IPv4 ranges', () => {
  for (const ip of ['10.0.0.1', '127.0.0.1', '169.254.1.2', '172.20.0.1', '192.168.1.1', '224.0.0.1']) {
    assert.equal(isPublicIp(ip), false, ip);
  }
  assert.equal(isPublicIp('8.8.8.8'), true);
});

test('rejects local IPv6 and accepts a public IPv6 address', () => {
  assert.equal(isPublicIp('::1'), false);
  assert.equal(isPublicIp('fc00::1'), false);
  assert.equal(isPublicIp('2001:4860:4860::8888'), true);
});

test('normalizes AzuraCast now-playing API results to public station summaries', () => {
  const stations = parseNowPlaying([
    { station: { name: 'Radio One', shortcode: 'one', is_public: true }, is_online: true },
    { station: { name: 'Private', shortcode: 'private', is_public: false }, is_online: true }
  ]);
  assert.deepEqual(stations, [{ name: 'Radio One', shortcode: 'one', isOnline: true }]);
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

test('does not treat arbitrary audio URLs as AzuraCast proof', () => {
  const refs = extractReferences('<audio src="https://cdn.example.net/audio/live.mp3"></audio>', new URL('https://site.example/'));
  assert.equal(refs.length, 0);
});

test('accepts a valid empty public now-playing response', () => {
  assert.deepEqual(parseNowPlaying([]), []);
});

test('finds a separately configured API origin in a player bundle', () => {
  const bundle = "const API_ORIGIN = 'https://radio-api.example.net'; const NOWPLAYING = '/api/nowplaying_static/main.json';";
  const refs = extractReferences(bundle, new URL('https://station.example.org/player.js'));
  const candidates = candidateOrigins(new URL('https://station.example.org/'), refs);
  assert.ok(candidates.some(item => item.origin === 'https://radio-api.example.net'));
});
