# multi-ur-network-proxy

Admin panel that turns N [URnetwork](https://ur.io) accounts into N SOCKS5
proxies on one host. Each account is pinned to a country (or best-available)
and exposed on its own port, with live data-usage stats from the URnetwork API.

Built on [devrandom0/urnetwork-client](https://github.com/devrandom0/urnetwork-client)
(TUN-bound SOCKS5, fail-closed — traffic never leaks outside the tunnel).
Images are published multi-arch (`linux/amd64` + `linux/arm64`) to GHCR on
every push to `main`:

- Dashboard: `ghcr.io/foxy1402/multi-ur-network-proxy:latest`
- Client: `ghcr.io/foxy1402/multi-ur-network-proxy-client:latest`

## Features

- Password-only dashboard login (server-side cookie session, login throttling)
- Auth accounts with ur.io auth codes (ur.io → Copy Auth Code, valid ~1 min)
- Per account: country pin (115 countries with live provider counts from the
  official `provider-locations` endpoint), SOCKS5 port + alphanumeric
  credentials, start/stop/delete, exit-IP test
- Live stats: plan (Free/Pro), email/network, data used / total / left,
  reserved hold shown separately, period reset time (free tier: 30 GiB/period)
- Watchdog: dead exits are detected and the account container is restarted
- Each account runs as its own hardened container, spawned via docker.sock

## Deploy — Portainer stack (one-shot copy-paste)

Portainer → Stacks → Add stack → Web editor, paste this, change the password,
deploy:

```yaml
services:
  multi-ur-network-proxy:
    image: ghcr.io/foxy1402/multi-ur-network-proxy:latest
    container_name: multi-ur-network-proxy
    restart: unless-stopped
    ports:
      - "24629:24629"
    environment:
      PORT: "24629"
      DASHBOARD_PASSWORD: "CHANGE_ME_AT_LEAST_12_CHARS"
      DATA_DIR: /data
      HOST_DATA_DIR: /opt/multi-ur-network-proxy/data
      URNET_IMAGE: ghcr.io/foxy1402/multi-ur-network-proxy-client:latest
    volumes:
      - /opt/multi-ur-network-proxy/data:/data
      - /var/run/docker.sock:/var/run/docker.sock
    extra_hosts:
      - "host.docker.internal:host-gateway"
    mem_limit: 256m
    logging: {options: {max-size: "10m", max-file: "3"}}
    healthcheck:
      test: ["CMD", "wget", "-qO-", "http://127.0.0.1:24629/health"]
      interval: 30s
      timeout: 5s
      retries: 3
```

Notes:

- **Account ports need no stack entries.** Account containers bind host ports
  directly, so pick a range (e.g. `25248-25257` for 10 accounts), assign one
  port per account in the panel, and open that range in your cloud
  firewall (e.g. Oracle VCN security-list ingress, one range rule).
  No Linux iptables needed: Docker-published ports bypass the host INPUT
  firewall, for the dashboard and account containers alike.
  Do *not* publish the range in the stack — that would occupy the ports and
  conflict with the account containers.
- `HOST_DATA_DIR` must exactly match the left side of the `/data` volume; it is
  where account JWTs/state live on the host.
- The dashboard refuses to start with an empty, short (<12), or `CHANGE_ME*`
  password.
- First account start pulls the client image; give it a minute.

Then open `http://<host>:24629`, sign in, add accounts (name + port + country),
paste each account's auth code in its row, done. The SOCKS5 endpoint shown in
the panel is ready to copy: `socks5h://foxy:<password>@<host>:<port>`.

## Deploy — docker compose

Same file ships as `docker-compose.yml` in this repo: edit the password and
`docker compose up -d`.

## How it works

- The dashboard (Node, zero dependencies) stores state in
  `$HOST_DATA_DIR/state.json` (atomic writes + `.bak`) and one JWT per account
  in `$HOST_DATA_DIR/accounts/<id>/jwt` (0600, dir 0700).
- Starting an account spawns `urnet-<id>` from the client image:
  `vpn --tun urnet0 --socks=0.0.0.0:1080 --dns=1.1.1.1
  --location_query=country:<Country>`, published on the account's host port.
  The standalone `socks` subcommand of the client dials direct — never use it.
- Country pin is best-effort: the client uses provider-location fallback
  specs, so an exit can occasionally land in a neighbouring country when the
  pinned pool is dead. Use Test IP to see the real exit.
- Usage: URnetwork pre-reserves ~1 GiB (`open_transfer_byte_count`) per open
  session. The panel shows real used bytes excluding that hold, with the
  reserved amount labelled separately.
- Watchdog probes each running account's exit every 2 minutes and restarts
  the container after 3 consecutive failures (3-minute grace after start).

## Security

- Dashboard access = docker.sock = host-root equivalent. Use a strong
  password, firewall the dashboard port to your IPs, or put it behind a TLS
  reverse proxy. The panel itself is plain HTTP.
- SOCKS5 ports are authenticated per account (alphanumeric passwords);
  firewall the account port range to your IPs if possible.
- Never commit the data directory — it contains account JWTs. `.gitignore`
  covers `data/`, `state.json*`, `accounts/`, `*.png`, `.env`.
- Account containers run cap-dropped (NET_ADMIN + DAC_OVERRIDE only),
  no-new-privileges, with memory/CPU/pids limits and log rotation.

## Build from source

```sh
docker build -t multi-ur-network-proxy .
git clone --depth 1 https://github.com/devrandom0/urnetwork-client client-src
docker build -f client/Dockerfile -t multi-ur-network-proxy-client client-src
```

`client/Dockerfile` carries the current upstream fixes (`go mod tidy -e` and
a `quic-go` replace to a real pseudo-version). CI
(`.github/workflows/docker.yml`) builds and pushes both images to GHCR for
`linux/amd64,linux/arm64` on every push to `main`.
