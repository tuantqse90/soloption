# Hosting the app

How the hosted instance runs: the operator service in a container, the built
frontend as static files, and one reverse proxy in front of both so the app and
its API share an origin.

```
 browser ── HTTPS ──▶ Caddy ──┬─ /v1/*  ─▶ 127.0.0.1:7710  operator service (container)
                              └─ the rest ─▶ /opt/soloption/web  (frontend/dist)
```

Nothing here is needed to run the project locally: `just frontend` does that.

## Files

| File | What it is |
|------|------------|
| `Dockerfile` | The operator service. Build context: the repository root. |
| `compose.yml` | Runs it, bound to `127.0.0.1:7710`, with its trade history in `deploy/state/`. |
| `Caddyfile` | The site block: static files, and `/v1/*` proxied to the service (server-sent events unbuffered). |
| `service.env` | Not in the repository. The service's secrets, with the keys of [`off-chain/.env.example`](../off-chain/.env.example). |

## Steps

On a machine with Docker and Caddy, from the repository root:

```bash
just build-frontend                          # writes frontend/dist
cp off-chain/.env.example deploy/service.env # fill in COINGECKO_API_KEY, OPERATOR_KEY, ORACLE_KEY
chmod 600 deploy/service.env
docker compose -f deploy/compose.yml up -d --build
cp -r frontend/dist /opt/soloption/web
# add deploy/Caddyfile to the server's Caddyfile (with your host name), then restart Caddy
```

`ORACLE_KEY` has to be the one the market was created with: every trade is
co-signed by that key, and the program accepts no other. `OPERATOR_KEY` can be
any funded key (it pays the fees), but only the market's admin can pause it or
change its parameters. Set `SOLANA_RPC_URL` to an RPC endpoint of your own: the
public ones ration requests.

## What a public service changes

- **Rationing.** The operator pays for the faucet and for the fee of every
  transaction. On a public cluster the service limits faucet grants per caller
  and per hour, transactions per owner, and keeps a reserve of SOL for
  settlements and refunds ([`off-chain/src/service/limits.ts`](../off-chain/src/service/limits.ts)).
- **`TRUST_PROXY=1`** (set in `compose.yml`): behind the proxy every request
  comes from the proxy, so the caller is the address the proxy reports.
- **The CoinGecko key's credits.** One service uses about 270 000 credits a
  month on an Analyst key (coins every 10 s, tokens every 30 s, the stream).
  Two services on one key use twice that.
