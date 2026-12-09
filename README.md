# AzuraCast Server Discovery

A small web utility for people who run the AzuraCast Dashboard. It accepts a station website, listening page, embedded player URL, or direct stream URL and attempts to identify the AzuraCast server base URL to use in the Dashboard configuration file. It is a configuration helper, not a public radio directory.

## First-pass behavior

1. Fetches the supplied page.
2. Inspects immediately referenced player, iframe, and JavaScript resources.
3. Looks for AzuraCast-style API and player endpoints, including references on a different hostname from the website.
4. Checks candidate hosts using the public `/api/nowplaying` endpoint.
5. Returns the verified server origin and a concise list of stations exposed by the API.

A stream URL by itself is not considered proof of an AzuraCast installation. If a stream is found but the API cannot be verified, the result is reported as unconfirmed. Station enumeration is supplementary; private stations are not exposed or probed.

## Requirements

- Node.js 20 or newer
- No third-party runtime dependencies

## Run locally

```sh
npm start
```

Open [http://localhost:3000](http://localhost:3000).

Run the unit tests:

```sh
npm test
```

Set `PORT` to change the listening port.

## Safety limits

The server only accepts HTTP(S) targets, rejects credentials in URLs, validates resolved addresses against private/reserved ranges, revalidates every redirect, limits redirects and response size, and applies request timeouts. This is an initial SSRF mitigation layer, not a substitute for network-level egress restrictions when the utility is deployed publicly.

## Current limitations

- HTML and JavaScript inspection is static; it does not execute browser JavaScript or observe runtime network requests.
- Only a bounded set of immediately referenced player resources is inspected.
- The initial verifier expects the public AzuraCast `/api/nowplaying` endpoint. Installations that intentionally disable that endpoint may not be confirmed.
- It does not attempt to identify the physical origin behind a reverse proxy or CDN. The public server URL is the useful result for Dashboard configuration.

See [Discovery Testing Notes](docs/TESTING.md) for manually tested stations, negative controls, and known edge cases.

The project is a Dashboard configuration helper, not a general-purpose radio directory or stream player.
