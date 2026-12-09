# Discovery Testing Notes

This document records exploratory manual tests of AzuraCast Server Discovery. Results marked **user-tested** were run by the project owner against the live service; they are not automated integration tests and may change as stations or hosting configurations change.

## Positive discoveries

| Station / service | Submitted URL | Result |
|---|---|---|
| freeCodeCamp Code Radio | `https://coderadio.freecodecamp.org/` | **User-tested:** server identified as `https://coderadio-admin-v2.freecodecamp.org`; station `freeCodeCamp.org Code Radio` (`coderadio`) discovered. The server's `/api/nowplaying` endpoint returned valid JSON. |
| Radio Earth | `https://radio-earth.live/public/earth_radio` | **User-tested:** successful discovery from a standard AzuraCast public station page. |
| LapFox Radio | `https://lapfoxradio.com/` | **User-tested:** successful discovery. |
| Infinity Radio | `https://azura.maraki-infinity.com/public/infinity_radio` | **User-tested:** five stations discovered; all five were offline. |
| SpriteLayer Video Game Radio | `https://www.spritelayerradio.com/public/spritelayer_video_game_radio` | **User-tested:** four stations discovered from a public station URL. |
| TCGF Stream | `http://141.148.134.145/public/tcgf_stream` | **User-tested:** two stations discovered, one online and one offline. This is a successful HTTP (not HTTPS) test using a direct IP address. |
| 91.3 AYCLT FM | `https://www.913aycltfm.com/` | **User-tested:** five stations discovered. |

The project owner reports that the sites tested from the United States section of the [Powered by AzuraCast directory](https://zcraber.github.io/powered-by-azuracast/) have successfully worked whenever the website was online. The table above lists the individual results explicitly recorded during this testing.

### Behaviors exercised

The positive cases above cover:

- Discovery from standard AzuraCast public station pages and from a station's main website.
- Enumerating multiple public stations from one server, rather than returning only the station represented by the submitted page.
- Discovering stations when all are offline, and when online/offline statuses are mixed.
- Both HTTPS and HTTP.
- A server addressed by hostname and one addressed directly by IPv4 address.

## Negative controls

| Service | Submitted URL / test | Observed result |
|---|---|---|
| SomaFM | `https://somafm.com/` | **User-tested:** stream found, but no AzuraCast server found. This is the expected distinction for a non-AzuraCast radio service. |
| Radio Paradise | `https://radioparadise.com/home`, `https://radioparadise.com/`, and `http://stream.radioparadise.com` | **User-tested:** no AzuraCast server found. The direct stream URL is not a useful HTML discovery target and exceeded the current 2 MB inspection limit during one attempt. |

A playable stream is not proof of an AzuraCast installation. These controls help ensure the tool reports a stream separately from a verified AzuraCast server.

## Unresolved custom integrations

### CityFM

- Website: `https://www.cityfm.net/`
- Stream URL observed on the site: `https://dash.cityfm.net/listen/cityfm/radio.mp3`
- The homepage plays audio and displays now-playing information and song history.
- `https://dash.cityfm.net/api/nowplaying` responds with HTTP 200 and the JSON body `[]`.
- `https://dash.cityfm.net/public/cityfm` returned HTTP 404 during discovery.

The discovery run identified `https://dash.cityfm.net` and reported a confirmed server with zero stations. The empty-array response exposed a parser edge case: an empty array is truthy in JavaScript, so the current verifier can accept it as a successful parse even though it contains no station records.

The homepage's metadata mechanism has not yet been identified. Plausible explanations include a private station, a station-specific or custom metadata endpoint, or server-side/cached metadata. Authentication has not been established. The next useful investigation is to inspect the homepage's JavaScript and identify the actual metadata requests.

**Follow-up:** represent an AzuraCast-compatible response with no discoverable public stations distinctly from a server with one or more discovered stations. Do not treat an empty station array as proof that a public station was discovered.

### Radiocast — Tri-County

- Station page: `https://radiocast.net/stations/tri-county`
- **User-tested:** the discovery tool found the stream but did not identify an AzuraCast server.
- Radiocast's own documentation states that its panel runs on AzuraCast and identifies a separate panel API at `https://panel.radiocast.net/api`.
- Radiocast presents station pages through its own custom website and application.

This is evidence that the provider uses AzuraCast for its panel, but the specific Tri-County station-to-panel relationship and the actual player/metadata request paths have not been independently established. The custom website may obtain audio and metadata through application services that do not expose the AzuraCast panel hostname to static page inspection.

Radiocast's published API policy restricts unauthorized probing and access-control circumvention. Any further investigation should stay within publicly accessible resources and respect that policy.

## Current interpretation

The exploratory results indicate that the first-pass discovery approach works consistently for the standard public AzuraCast deployments tested so far. The main known coverage gap is custom station websites or provider platforms that separate their public player/application from the AzuraCast management panel.

The tool intentionally performs bounded static inspection; it does not execute browser JavaScript or observe runtime network requests. It should continue to distinguish:

1. A stream was found.
2. An AzuraCast-compatible server API was verified.
3. One or more public stations were discovered.

These are separate findings and should not be conflated.

## Automated tests

The project also has a Node.js built-in test suite, run with:

```sh
npm test
```

The last reported run during this exploratory testing passed all 9 tests. Live station results above remain manual observations, not automated tests.
