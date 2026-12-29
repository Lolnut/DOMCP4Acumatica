# MCP4Acumatica -- Deployment Guide

How to run the server on a DigitalOcean Droplet (or any Linux machine with Docker).

```
Claude ──HTTPS──▶ Caddy container (TLS) ──▶ app container ──▶ Acumatica
                                              │
                                              └─ ./data: app.db (SQLite), logs/, index/, backups/
```

**Run only one app container per data folder.** Token-refresh locks and concurrency limits live in that process's memory. A second copy would use the same one-time refresh tokens and log users out.

## Before you start

- A Droplet with Docker Engine and the Compose plugin. 2 GB of RAM is a reasonable start; building the image needs more memory than running it.
- A domain name whose DNS A record points at the Droplet. Don't add an AAAA (IPv6) record: Docker can hide IPv6 callers behind one address, and they would then share one set of login limits.
- The [Acumatica-side configuration](https://github.com/Lolnut/DOMCP4Acumatica#acumatica-side-configuration): a Connected Application with the redirect URI `https://<your domain>/callback`, and the `MCPAccess` inquiry.
- Network access from the Droplet to Acumatica. If Acumatica restricts IP addresses, allow the Droplet's address.

Allow inbound TCP 80 and 443 and UDP 443 in a DigitalOcean Cloud Firewall, plus SSH from your own addresses only. Use the Cloud Firewall and not only `ufw`: ports published by Docker bypass `ufw` rules.

## Install

```bash
git clone https://github.com/Lolnut/DOMCP4Acumatica.git
cd DOMCP4Acumatica

# The app runs as uid 1000 and must own its data folder.
mkdir -p data/index
sudo chown -R 1000:1000 data
sudo chmod 700 data

cp .env.example .env
chmod 600 .env
```

Edit `.env`. Generate the two secrets with:

```bash
openssl rand -hex 32      # COOKIE_ENCRYPTION_KEY
openssl rand -base64 24   # ADMIN_SECRET
```

Then start it:

```bash
docker compose up -d --build
docker compose ps          # app should become "healthy"
docker compose logs app
```

Open `https://<your domain>/docs/admin/preflight`, sign in with `ADMIN_SECRET`, and run the checks. Then [connect Claude](https://github.com/Lolnut/DOMCP4Acumatica#connecting-claude) to `https://<your domain>/mcp`.

## Settings

`.env` holds the settings and secrets; [`.env.example`](https://github.com/Lolnut/DOMCP4Acumatica/blob/main/.env.example) describes each one. After changing it, run `docker compose up -d` (`restart` does not reload it). The server checks its settings at startup and prints every problem it finds.

Keep values in single quotes, so that a `$` is not expanded. Inside them, write `'` as `\'`, and don't end a value with a backslash. That escape works with Docker Compose only; `npm run dev` silently cuts such a value short.

`ALLOWED_REDIRECT_HOSTS` lists the hosts that may receive a login. The example file allows Claude only. Add a host before connecting another web client, such as `chatgpt.com` or `teams.microsoft.com`. Hosts are allowed over HTTPS only. For a desktop app that uses its own link type, add the scheme, such as `cursor://`.

Redaction patterns, record and rate limits, and the write switch can also be changed at `/docs/admin/settings`. Those values override `.env` and apply to the next request.

## Schema and documentation indexes (optional)

The [schema tools](schema-discovery) and [documentation tools](documentation-tools) need index files built on your own machine. Copy the section text before the catalog that refers to it, then restart:

```bash
rsync -r .index/docs-chunks root@<droplet>:/path/to/DOMCP4Acumatica/data/index/
rsync .index/*.json root@<droplet>:/path/to/DOMCP4Acumatica/data/index/
ssh root@<droplet> 'cd /path/to/DOMCP4Acumatica && chown -R 1000:1000 data/index && docker compose restart app'
```

## Backups

```bash
docker compose exec -T app node backup.mjs
```

This saves a consistent copy of the database to `data/backups/` while the server runs, and keeps the newest 14. To run it nightly, add this to root's crontab:

```
15 3 * * * cd /path/to/DOMCP4Acumatica && docker compose exec -T app node backup.mjs
```

Copy `data/backups/` and `data/logs/` off the Droplet as well. **Treat backups as secrets:** they contain Acumatica access tokens that are valid for up to an hour, and audit logs that name users and records. Keep a copy of `COOKIE_ENCRYPTION_KEY` elsewhere; without it, the refresh tokens in a backup can't be read.

To restore:

```bash
docker compose stop app
sudo rm -f data/app.db-wal data/app.db-shm
sudo cp data/backups/app-<time>.db data/app.db
sudo chown 1000:1000 data/app.db
docker compose start app
```

Users whose Acumatica token was refreshed after the backup must sign in again. If you lose the database completely, everyone signs in again and the admin settings return to the `.env` values.

## Updating

```bash
docker compose exec -T app node backup.mjs
git pull
docker compose up -d --build
```

Expect a few seconds of downtime. Logins survive the restart.

## Logs

- **Audit log:** `data/logs/YYYY-MM-DD.ndjson` (UTC dates), searchable at `/docs/admin/logs`. It is kept forever unless you set `AUDIT_LOG_RETENTION_DAYS`. If it can't be written, for example because the disk is full, `/health` returns 503 until writing works again. Point an uptime monitor at `https://<your domain>/health`.
- **Server output:** `docker compose logs -f app`. Docker keeps the last 50 MB.

## Running a second instance

To serve another Acumatica instance, such as a sandbox, use a separate Droplet with its own `.env`, data folder and `COOKIE_ENCRYPTION_KEY`. If the sandbox is a copy of your live site, turn on the [host/tenant guard](https://github.com/Lolnut/DOMCP4Acumatica#hosttenant-guard-for-sandbox-copies-optional) on both.

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| `app` restarts and logs `Invalid configuration` | Fix the settings it lists in `.env`, then `docker compose up -d` |
| `EACCES` or `unable to open database file` | The data folder isn't owned by uid 1000: `sudo chown -R 1000:1000 data` |
| Certificate errors | DNS doesn't point at the Droplet yet, or port 80 or 443 is blocked. See `docker compose logs proxy` |
| `Unknown host` (421) | The browser used a name other than `PUBLIC_HOST` |
| "does not allow sign-ins that return to" (403) | Add that host to `ALLOWED_REDIRECT_HOSTS`, then `docker compose up -d` |
| "Too many requests" (429) while logging in | More than 300 login requests in a minute came from one address |
| Acumatica reports an invalid redirect URI | The Connected Application needs exactly `https://<PUBLIC_HOST>/callback` |
| Schema or documentation tools missing | Index files are missing or unreadable in `data/index`. Restart the app, then reconnect the client |

## Local development

Needs Node.js 24.

```bash
npm ci
cp .env.example .env     # fill in, and set PUBLIC_URL='http://localhost:8080'
npm run dev
```

Add `http://localhost:8080/callback` to a Connected Application in a sandbox tenant.

```bash
npm run typecheck
npm test                 # unit tests
npm run test:e2e         # builds the server and runs it against a fake Acumatica
```
