maneetmehta.com

Personal website. Plain HTML, CSS, and a few lines of JavaScript, served by Caddy on Railway from the `main` branch. Analytics run on a self-hosted Umami service in the same Railway project.

`health/` is a private, single-user tracker: a page at `/health` and an MCP server at `/health/mcp`, running as its own service with its own Postgres. It needs `DATABASE_URL` and a volume at `/backups`, which also holds the photos and the sign-in records. `WIDGET_TOKEN` opens `/health/widget`, which `health/scriptable-widget.js` shows on an iPhone; `APPLE_HEALTH_TOKEN` lets an iPhone shortcut post Apple Health data to `/health/apple`. To replace a token, change its variable and redeploy. No personal data belongs in this repo. The 3D body (`health/body.glb`) is adapted from Z-Anatomy and licensed CC BY-SA 4.0; see `health/body.LICENSE.md`.

`texts/` is a private MCP server at `/texts/mcp` over the owner's text messages, running as its own service. It needs a volume at `/data` and no secrets. A Mac extension locks each piece with a public key before uploading it. The private key is stored only locked by the owner's passkey and by the tokens of approved agents, so the volume can't be read without one of them. The server opens the messages in memory when an agent asks, and forgets them after ten quiet minutes. It keeps no backups: delete the volume and the Mac fills it again. `texts/core.py` is also `server/main.py` in the Mac extension; keep the two identical.

Both private services share one sign-in module, `auth.js`; keep the two copies identical. There is no password. A new service prints a one-time link in its deploy logs for adding the owner's passkey. After that, `/health/agents` and `/texts/agents` list what is connected, remove it and show recent activity. If the passkey is ever lost, delete `auth.json` (in `/backups/auth` or `/data`) and restart the service for a new link. Texts stored before that stay locked for good, and the Mac uploads them again once it has the new sync key.

To restore a nightly backup, open a shell in the health service (`railway ssh -s health`) and run:

```
ls /backups
psql "$DATABASE_URL" -c 'drop schema public cascade; create schema public'
pg_restore --no-owner -d "$DATABASE_URL" /backups/YYYY-MM-DD.dump
cp -n /backups/YYYY-MM-DD.photos/* /backups/photos/
```
