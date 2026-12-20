# AppForge Hub

A self-hosted AI app builder. Describe an app in chat and AppForge Hub builds a real, running web app (Express server, SQLite database and login already wired up), with a live preview and an editable file tree. No cloud account or billing. Sign-in follows the AoN Sign-In Spec: one admin account, claimed with a one-time setup code from the server log.

What's nice about it:

- **Build by chatting.** Ask for changes in plain words ("add a delete button") and iterate.
- **It fixes its own crashes.** If a generated app won't start, the error goes back to the AI for a couple of repair attempts.
- **Use any AI.** Claude, OpenAI, any OpenAI-compatible endpoint, or a local model through Ollama.

Image: [allornothing/appforge-hub](https://hub.docker.com/r/allornothing/appforge-hub) · Source: [aon082910/appforge-hub](https://github.com/aon082910/appforge-hub)

## Install

**Docker Compose:** run `docker compose up -d`, then sign in for the first time (below). For a bundled local Ollama, use `docker compose --profile local-ai up -d` and pull a model.

**Unraid:** install the `AppForge Hub` template from [AoN-Unraid-Apps](https://github.com/aon082910/AoN-Unraid-Apps). See `UNRAID.md` for details.

| Setting | Default | What it's for |
|---|---|---|
| Port | `8000` | Web UI |
| `/config` | `/mnt/user/appdata/appforge-hub` | Database and generated apps |
| `AI_PROVIDER` | `none` | Also settable in Settings. Add `AI_API_KEY`, `AI_BASE_URL`, `AI_MODEL` as needed |
| `AUTH_USERNAME` | `aon0829` | Username of the first account. Used only when the database has no account yet |
| `TRUSTED_PROXIES` | empty | Comma list of reverse-proxy IPs or CIDRs whose forwarding headers are trusted. Leave empty for a Cloudflare tunnel (see below) |
| `CORS_ORIGINS` | empty | Extra full origins allowed to call the API with the session cookie (old name `APPFORGE_CORS_ORIGIN` still works) |

`APPFORGE_SECRET` and the `session-secret` file in `/config` are no longer used (0.2.0 stores sessions in the database).

## First sign-in

1. Start the container and open the logs (`docker logs appforge-hub`, or on Unraid: Docker > AppForgeHub > Logs). Find the line `first login setup code XXXX-XXXX-XXXX-XXXX`.
2. Open the web UI **from your local network** (not through the Cloudflare tunnel). Enter the username (`aon0829` unless you set `AUTH_USERNAME`), the setup code and a new password of at least 12 characters, twice.
3. The code works once. A wrong code five times makes a new one (it shows in the log). Restarting the container also prints a new code while the account has no password.

Forgot the password: run `docker exec appforge-hub /entrypoint.sh node dist/cli.js reset-password` (add a username to reset another account). It clears the password and signs out every session; the log shows a new setup code within a minute. Then repeat step 2.

Behind a Cloudflare tunnel, the tunnel connects from `127.0.0.1` or the Docker bridge and adds forwarding headers, so those requests never count as local and cannot use the setup code. Do not set an "HTTP Host Header" override on the tunnel route, or every sign-in gets 403. A reverse proxy that rewrites `Host` must be listed in `TRUSTED_PROXIES` and send `X-Forwarded-Host`.

### Upgrading from 0.1.x

Back up `/config` first (on Unraid: copy `/mnt/user/appdata/appforge-hub`). 0.2.0 keeps the existing account and its password, and re-hashes it with argon2id at the next sign-in; 0.1.x cannot read that hash, so going back needs the backup. Everyone signs in once after the upgrade (old login cookies end). Projects, chats, settings and AI keys are kept.

## Sign-in in generated apps

Apps made with 0.2.0 or later get the same sign-in: their first account is `AUTH_USERNAME`, claimed with a setup code that appears in **the hub's** log (`app "<name>" (<id>) first login setup code ...`), from the local network only. Each app has its own accounts and its own `/signin` page; an admin can add users, and self-registration stays off unless the admin turns it on. Passwords are hashed by the hub (argon2id), because generated apps run in a sandbox that blocks native modules.

Apps made before 0.2.0 keep their old login code and keep working unchanged. They do not get the new sign-in by rebuilding the image: create a new project and ask for the app again (or copy its files over) to move it to the new sign-in.

Cloud models are noticeably more reliable. For local models, use a coder-tuned one (`qwen2.5-coder:7b` or bigger), since small general models often write broken code.

## Help

[Open an issue](https://github.com/aon082910/appforge-hub/issues). See `LICENSE` for the license.
