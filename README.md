maneetmehta.com

Personal website. Plain HTML, CSS, and a few lines of JavaScript, served by Caddy on Railway from the `main` branch. Analytics run on a self-hosted Umami service in the same Railway project.

`health/` is a private, single-user tracker: a page at `/health` and an MCP server at `/health/mcp`, running as its own service with its own Postgres. It needs `DATABASE_URL`, `SECRET` and `PASSWORD`, and a volume at `/backups`, which also holds the photos. `WIDGET_TOKEN` opens `/health/widget`, which `health/scriptable-widget.js` shows on an iPhone; `APPLE_HEALTH_TOKEN` lets an iPhone shortcut post Apple Health data to `/health/apple`. To replace a token, change its variable and redeploy. No personal data belongs in this repo. The 3D body (`health/body.glb`) is adapted from Z-Anatomy and licensed CC BY-SA 4.0; see `health/body.LICENSE.md`.

`texts/` is a private MCP server at `/texts/mcp` over the owner's text messages, running as its own service. A Mac extension pushes messages to `/texts/sync` with `SYNC_TOKEN`; Claude signs in with `PASSWORD` and can only read. It needs `SECRET`, `PASSWORD`, `SYNC_TOKEN` and a volume at `/data`, where everything is encrypted with a key derived from `SECRET`. It keeps no backups: delete the volume and the Mac fills it again.

To restore a nightly backup, open a shell in the health service (`railway ssh -s health`) and run:

```
ls /backups
psql "$DATABASE_URL" -c 'drop schema public cascade; create schema public'
pg_restore --no-owner -d "$DATABASE_URL" /backups/YYYY-MM-DD.dump
cp -n /backups/YYYY-MM-DD.photos/* /backups/photos/
```
