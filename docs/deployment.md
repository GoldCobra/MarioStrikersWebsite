# Deployment and rollback

Production runs Caddy for HTTPS, Nginx for the frontend and the Fastify API
using `docker-compose.prod.yml`. The API
also joins the external Docker network `mssql`, where the SQL Server container of
the same server answers as host `mssql`; that network must exist before `up`.
Database and Discord credentials, along with runtime cache volumes, remain on the
server.

**GoldCobra releases an explicitly selected commit.** Pull requests, CI and
merges never deploy automatically. Use the commands below on the production
server from the repository root; they require Python 3.12+, Git and Docker Compose v2.

## First-time adoption

After the collaboration setup is merged, update the existing server checkout on
`gc-updates` with `git pull --ff-only origin gc-updates`. The working tree must
be clean. Keep the existing `backend/.env`, Caddy configuration and Docker
volumes; do not copy secrets into Git. The server keeps its credentials at
`backend/.env` (ignored by Git) even though the API source lives in `apps/api/`.

Confirm the existing Compose project name using `docker compose ls`.
The script defaults to `mario-strikers-website`. If the existing project name
differs, use `--project EXISTING_PROJECT` before the subcommand on **every**
invocation. The script validates container project labels.

Record the currently running application images before the first release:

```sh
python3 scripts/deploy.py bootstrap
python3 scripts/deploy.py list
```

Bootstrap tags the running backend/frontend images and saves the current
repository's production Compose configuration without restarting containers. It records a
`bootstrap-YYYYMMDDTHHMMSSZ` release for rollback. It refuses to replace an
existing release record.

The ignored `.deploy/` directory stores release manifests, Compose snapshots
and the current-release pointer. Preserve it and the retained image tags.
Do not prune these images while they are needed for rollback.

## Release a reviewed commit

1. Review and squash merge the PR into `gc-updates`.
2. Wait for the **push CI run on the resulting commit** to pass. PR checks alone
   do not certify the final squash commit.
3. Copy its full 40-character SHA and run:

```sh
python3 scripts/deploy.py deploy FULL_40_CHARACTER_COMMIT_SHA
```

The script fetches `origin/gc-updates` and requires the requested SHA to be
that branch's current head. The local checkout must be clean, on `gc-updates`
and an ancestor of the requested commit. It builds from `git archive` of the
requested SHA, adding the date of each web source file's last commit for the
sitemap's `lastmod` (`apps/web/.release/lastmod.json`), verifies the source
again, then fast-forwards the clean checkout to that commit before activation.
The script itself therefore runs as the previous release left it: a change to
`scripts/deploy.py` takes effect from the next release.

CI verification uses GitHub's API and requires successful jobs named
`backend (ubuntu-latest)`, `backend (windows-latest)`, `frontend`,
`containers` and `deployment` in the latest matching push run of `ci.yml`.
An optional server environment `GITHUB_TOKEN` can avoid anonymous API limits;
the public repository does not otherwise require it for verification.

Application images are tagged by commit and carry the revision label. Activation
updates only backend and frontend with the saved image tags; it does not restart
Caddy, migrate the database or remove volumes.

Health checks cover Nginx configuration, internal application responses and
public `/` plus `/api/health`. The health response must confirm the live MSSQL
source. A failed activation attempts to restore the previous recorded release;
inspect the output and server logs if either activation or recovery fails.

### Fast route: live before the merge

GoldCobra's default for their own changes is to see them live right after the
local checks (`CONTRIBUTING.md`), and merge the PR afterwards:

```sh
python3 scripts/deploy.py deploy PR_HEAD_SHA --unmerged   # build, activate, health checks
python3 scripts/deploy.py sync                            # after the squash merge
```

`--unmerged` fast-forwards the clean checkout to `origin/gc-updates`, fetches the
pushed commit and requires it to be built on that head. It skips the CI check and
leaves the checkout on `gc-updates`; build, activation, health checks and the
automatic restore are as above, and the release is recorded under the PR head
SHA. The PR is merged once its CI passes (the quality rules have no bypass),
then `sync` fast-forwards the checkout. A red run leaves the change live but
unmerged until a fixed commit is released.

## Roll back

List retained releases, then select a recorded SHA or bootstrap release ID:

```sh
python3 scripts/deploy.py list
python3 scripts/deploy.py rollback RECORDED_RELEASE_ID
```

Rollback reuses recorded images and Compose configuration without rebuilding,
fetching Git or contacting GitHub. It reruns health checks. It restores the
application version only; database contents, credentials and sidecar
configuration are managed separately. The checkout stays at the latest source
commit; `.deploy/current` records the application release actually running.

The health-check origin defaults to `https://mariostrikers.gg`; override it with
`--public-url` only when intentionally testing a different deployment. Global options precede
the command, for example `python3 scripts/deploy.py --project EXISTING_PROJECT list`.

Changes to Caddy, credentials or database schema need a separate
owner-reviewed operations change.

A `Caddyfile` change reaches the server with the release (Caddy reads it from
the checkout) but becomes active only after a reload. Check it with the running
image first, then reload; if the container still shows the old file (a single
file mount can keep the replaced file), restart the container instead:

```sh
docker run --rm -v "$PWD/Caddyfile:/etc/caddy/Caddyfile:ro" caddy:2 caddy validate --config /etc/caddy/Caddyfile
docker exec msc-website-caddy caddy reload --config /etc/caddy/Caddyfile
```

The containers run unprivileged: the API as `node` (uid 1000), nginx as
`nginx`. The API writes only to its cache volume, which must belong to uid
1000. A new volume takes that over from the image; the existing production
volume was changed once (2026-09-28) after a backup:

```sh
docker run --rm -v mario-strikers-website_backend-cache:/data -v /root/backups:/backup alpine \
  tar czf /backup/backend-cache-before-chown.tgz -C /data .
docker run --rm -v mario-strikers-website_backend-cache:/data alpine chown -R 1000:1000 /data
```

Base images are pinned by digest (Dockerfiles, `docker-compose.prod.yml`);
Dependabot proposes updates. Caddy is pinned to the version that runs, so its next
restart does not upgrade it unnoticed.

The backend reaches the SQL Server container as `mssql` on port 1433 (the
`mssql` Docker network) over TLS 1.2 or newer, trusting the container's
self-signed certificate; these are the defaults of the `MSSQL_*` settings.
The backend reads `.env` when its container is created, so redeploy the
current release after a change. Keep this procedure,
the CI job names and
the [GitHub rulesets](github-maintenance.md) aligned.

## Downloads

Files too large for the repository, such as texture packs, lie on the server in
`/srv/downloads` and are public under `https://mariostrikers.gg/downloads/`. Caddy
sends them itself (`Caddyfile`), so a website release never cuts off a running
download. Downloads can be resumed, and there is no list of the files: a path without
a file gets the site's not-found page.

A texture pack is one ZIP, sorted by game: `texture-packs/<sms|msc|msbl>/<name>.zip`,
the name in small letters with hyphens. Its link never changes. An update replaces the
file, and a program that downloads it, such as Recharged, sees by the `ETag` that there
is a new version. Upload a file next to `/srv/downloads` first and move it into place
once it is complete: running downloads then keep the old file to their end.

## Admin page

The hidden admin page ([ADR 0011](adr/0011-hidden-admin-page.md)) ships with every
release but stays off until `backend/.env` switches it on (its audit table
`dbo.WebsiteAdminAudit` exists). Back up `backend/.env` and set `ADMIN_ENABLED=true`, `ADMIN_ROLE_IDS` (the
admin role ids of the server) and `ADMIN_PATH_TOKEN` (generated on the server,
never shown or committed:
`node -e "console.log(crypto.randomBytes(24).toString('base64url'))"`), and
recreate the backend like after any `.env` change. The API logs
`[admin] ADMIN_ENABLED is set, but the admin page stays off` with the settings
at fault when something is missing. Check from outside that `/_/<token>/` without a login answers
exactly like an unknown URL. Off again: `ADMIN_ENABLED=false` and recreate the
backend; a new path: a new `ADMIN_PATH_TOKEN`.
