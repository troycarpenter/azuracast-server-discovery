<img src="favicon.svg" alt="" width="100" height="100" />

# AzuraCast Server Discovery

A small web utility for people who run the [AzuraCast Dashboard](https://github.com/troycarpenter/azuracast-dashboard). It accepts a station website, listening page, embedded player URL, or direct stream URL and attempts to identify the AzuraCast server base URL to use in the Dashboard configuration file. It is a configuration helper, not a public radio directory. A separate Browse Stations tab displays listings from [OWCramer's AzuraCast Discovery API](https://github.com/OWCramer/AzuraCast-Discovery-API); those listings are suggestions, not verified installations.

## How discovery works

1. Fetches the supplied page.
2. Inspects immediately referenced player, iframe, and JavaScript resources.
3. Looks for AzuraCast-style API and player endpoints, including references on a different hostname from the website.
4. Checks candidate hosts using the public `/api/nowplaying` endpoint, then falls back to the public live Now Playing SSE interface when a station shortcode can be established from the supplied page or player references.
5. Returns the verified server origin and a concise list of stations exposed by either public interface.

A stream URL by itself is not considered proof of an AzuraCast installation. If a stream is found but the API cannot be verified, the result is reported as unconfirmed. Station enumeration is supplementary; private stations are not exposed or probed. Direct audio responses are detected from their response headers and are closed without buffering or downloading the audio stream.

## Community station catalog

The Browse Stations tab retrieves the upstream JSON catalog from the AzuraCast Discovery API and caches it in memory for 30 minutes. Catalog loading only retrieves and validates that one JSON document. It does not resolve, derive server origins from, or contact any station URLs in the catalog.

A station is analyzed only when the user selects **Verify station**. That action submits the catalog's original `publicPlayerUrl` to the same discovery workflow used by manually entered URLs, with the existing SSRF protections unchanged. There is no background or bulk station verification.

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

## Run with Docker Compose

The repository includes a reference [`compose.yaml.example`](compose.yaml.example) for running the utility in Docker. The Compose file is intentionally designed to live **one directory above the cloned repository**, because it bind-mounts the repository directory into the container at `/app`.

Arrange the deployment directory like this:

```text
azuracast-discover/
├── compose.yaml
└── azuracast-server-discovery/
    ├── server.js
    ├── package.json
    └── ...
```

Clone the repository into the expected subdirectory, then copy the Compose file from the repository to its parent directory:

```sh
mkdir -p azuracast-discover
cd azuracast-discover
git clone https://github.com/troycarpenter/azuracast-server-discovery.git
cp azuracast-server-discovery/compose.yaml.example ./compose.yaml
docker compose up -d
```

The service listens on container port `3000` and publishes it on host port `3010`. Open `http://localhost:3010` on the Docker host, or replace `localhost` with the host's name or address when accessing it from another machine.

Useful management commands, run from the directory containing the parent-level `compose.yaml`:

```sh
docker compose logs -f discovery
docker compose restart discovery
docker compose stop
docker compose up -d
```

The bind mount is read-only, and the container runs as the unprivileged `node` user with a read-only root filesystem, a temporary filesystem for `/tmp`, dropped Linux capabilities, and `no-new-privileges`. The Compose file is a starting point; adapt the published port and your reverse-proxy configuration to your environment. If you update the repository's `compose.yaml.example`, copy it to the parent deployment directory as `compose.yaml` before recreating or restarting the service.

## Safety limits

The server only accepts HTTP(S) targets, rejects credentials in URLs, validates resolved addresses against private/reserved ranges, revalidates every redirect, limits redirects and response size, and applies request timeouts. This is an initial SSRF mitigation layer, not a substitute for network-level egress restrictions when the utility is deployed publicly.

## Current limitations

- HTML and JavaScript inspection is static; it does not execute browser JavaScript or observe runtime network requests.
- Only a bounded set of immediately referenced player resources is inspected.
- SSE fallback requires a station shortcode that can be inferred from the supplied public-player/listen URL or an inspected player reference. Installations that expose neither a public Now Playing API nor a usable public SSE subscription may not be confirmed.
- It does not attempt to identify the physical origin behind a reverse proxy or CDN. The public server URL is the useful result for Dashboard configuration.

The project is a Dashboard configuration helper, not a general-purpose radio directory or stream player.
