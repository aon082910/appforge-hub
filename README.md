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
| `TRUSTED_PROXIES` | empty | Comma list of reverse-proxy IPs or CIDRs whose forwarding headers are trusted. **Set it behind a Cloudflare tunnel or proxy** (see below) |
| `CORS_ORIGINS` | empty | Extra full origins allowed to call the API with the session cookie |
| `APPFORGE_KEY_FILE` | `/config/totp.key` | Key file for the authenticator secret (made at first start; back it up with `/config`) |
| `OIDC_ISSUER` | empty | Single sign-on provider address (for example `https://auth.example.com`). Empty: single sign-on is off |
| `OIDC_CLIENT_ID` | empty | The hub's client ID at the provider |
| `OIDC_CLIENT_SECRET` | empty | The hub's client secret at the provider (sent as `client_secret_post`) |
| `OIDC_REDIRECT_URL` | empty | Full callback address registered at the provider: `https://<hub address>/api/auth/oidc/callback` |
| `OIDC_PROVIDER_2FA` | off | `on` only when the provider asks for its own second factor for the hub (see below) |

`APPFORGE_SECRET` and the `session-secret` file in `/config` are no longer used (0.2.0 stores sessions in the database).

## First sign-in

1. Start the container and open the logs (`docker logs appforge-hub`, or on Unraid: Docker > AppForgeHub > Logs). Find the line `first login setup code XXXX-XXXX-XXXX-XXXX`.
2. Open the web UI **from your local network** (not through the Cloudflare tunnel). Enter the username (`aon0829` unless you set `AUTH_USERNAME`), the setup code and a new password of at least 12 characters, twice.
3. The code works once. A wrong code five times makes a new one (it shows in the log). Restarting the container also prints a new code while the account has no password.

Forgot the password: run `docker exec appforge-hub /entrypoint.sh node dist/cli.js reset-password` (add a username to reset another account). It clears the password, removes the second step and the single sign-on link, and signs out every session; the log shows a new setup code within a minute. Then repeat step 2.

**Second step.** In **Settings > Second step**, scan the QR code with an authenticator app (Aegis, 2FAS, Google Authenticator and others), enter its code, and save the 10 backup codes shown once. Signing in then asks for the password and a code from the app (or a backup code, each works once). Turning it off or making new backup codes asks for the password and a code. The secret is encrypted with the key in `/config/totp.key` (`APPFORGE_KEY_FILE`): back it up with `/config`. If it is lost, sign in with a backup code, or use `reset-password`.

**Single sign-on (OpenID Connect).** Off by default. It turns on when `OIDC_ISSUER`, `OIDC_CLIENT_ID` and `OIDC_REDIRECT_URL` are set (plus `OIDC_CLIENT_SECRET` for a confidential client); the sign-in page then shows **Sign in with single sign-on**. The hub never makes an account from single sign-on and never matches one by name: turn on the second step, then in **Settings > Second step** enter the password and a current code and choose **Link single sign-on to this account**. After that the hub's account may sign in either way. By default the hub still asks for its own code after single sign-on; set `OIDC_PROVIDER_2FA=on` only if the hub's client at the provider requires the provider's own second factor (Authelia: `authorization_policy: two_factor`). An Authelia client for the hub uses `redirect_uris: [https://<hub address>/api/auth/oidc/callback]`, `scopes: [openid, profile]` and `token_endpoint_auth_method: client_secret_post`; keep the provider reachable from the container and out of Cloudflare Access.

Behind a Cloudflare tunnel, the tunnel connects from `127.0.0.1` or the Docker bridge and adds forwarding headers, so those requests never count as local and cannot use the setup code. **Set `TRUSTED_PROXIES` to the proxy's own address when a Cloudflare tunnel or any reverse proxy is in front of the hub.** Since AoN Sign-In 2.1.0 (S-RATE-4), 50 failed sign-ins from one address in 15 minutes block that address for every username. Behind a proxy that is not listed, every visitor has the proxy's address, so 50 failures by anyone block sign-in for everyone, you included, for up to 15 minutes. To find the address, sign in once through the proxy and read `client=` on the `sign-in ok` line in the log. Leave it empty only when people reach the hub directly. Apps the hub generates and runs see every request from the hub itself: their sign-in limiter cannot tell remote visitors apart, so 50 failed sign-ins by anyone block that app's sign-in for 15 minutes.

Do not set an "HTTP Host Header" override on the tunnel route, or every sign-in gets 403. A reverse proxy that rewrites `Host` must be listed in `TRUSTED_PROXIES` and send `X-Forwarded-Host`.

### Upgrading from 0.1.x

Back up `/config` first (on Unraid: copy `/mnt/user/appdata/appforge-hub`). 0.2.0 keeps the existing account and its password, and re-hashes it with argon2id at the next sign-in; 0.1.x cannot read that hash, so going back needs the backup. Everyone signs in once after the upgrade (old login cookies end). Projects, chats, settings and AI keys are kept.

## Sign-in in generated apps

Apps made with 0.2.0 or later get the same sign-in: their first account is `AUTH_USERNAME`, claimed with a setup code that appears in **the hub's** log (`app "<name>" (<id>) first login setup code ...`), from the local network only. Each app has its own accounts and its own `/signin` page; an admin can add users, and self-registration stays off unless the admin turns it on. Passwords are hashed by the hub (argon2id), because generated apps run in a sandbox that blocks native modules.

An app's pages run in a browser sandbox, apart from the hub: code in an app cannot use the hub's API with your sign-in, and one app cannot reach another. This needs no extra port. In the sandbox `localStorage` and `sessionStorage` are emptied at every page load, and `document.cookie`, IndexedDB and service workers do not work, so an app must keep its data in its own database. After a restart of the hub you sign in to each app once more. Open an app in its own tab at `/preview/<id>/`; the address it changes to is private to your sign-in and stops working when you sign out.

Generated apps do not get the second step or single sign-on: those are for the hub's own account.

Apps made before 0.2.0 keep their old login code and keep working unchanged. They do not get the new sign-in by rebuilding the image: create a new project and ask for the app again (or copy its files over) to move it to the new sign-in.

Cloud models are noticeably more reliable. For local models, use a coder-tuned one (`qwen2.5-coder:7b` or bigger), since small general models often write broken code.

## Help

[Open an issue](https://github.com/aon082910/appforge-hub/issues). See `LICENSE` for the license.
