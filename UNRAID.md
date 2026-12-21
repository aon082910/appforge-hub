# AppForge Hub on Unraid

Self-hosted AI app builder: describe an app in chat, get a real running web
app with its own database and auth already wired up. AI is optional and
pluggable — a cloud API key or a local Ollama/llama.cpp instance.

## Setup

1. **Apps** tab → search "AppForge Hub" → Install (or add the template
   manually — see the parent repo's README).
2. Set the **Appdata** path (default `/mnt/user/appdata/appforge-hub`) — this
   holds the admin account, settings, and every generated app's files and
   database. Back this up like you would any other app's config.
3. Start the container and open **Docker > AppForgeHub > Logs**. Find the
   line `first login setup code XXXX-XXXX-XXXX-XXXX`. Open the WebUI from your
   local network (not through the Cloudflare tunnel) and enter the username
   (`aon0829`, the `AUTH_USERNAME` variable), the code and a new password of at
   least 12 characters. The code works once; there is no other signup.
4. (Optional) In **Settings**, choose an AI provider:
   - **Anthropic / OpenAI / OpenAI-compatible** — paste an API key. Use
     "OpenAI-compatible" to point at OpenRouter, Groq, or any other endpoint
     that speaks the OpenAI API shape.
   - **Ollama / llama.cpp** — point the base URL at an existing instance on
     your LAN (e.g. `http://192.168.1.50:11434`), or run one alongside this
     container (see below). Nothing leaves your network.

Until a provider is configured, the dashboard and project pages work, but
chat-based generation is disabled.

## Running a local model alongside it

Easiest path: install the **Ollama** template from Community Applications
separately, pull a model (`docker exec -it ollama ollama pull llama3.1`), then
in AppForge Hub's Settings set provider = Ollama and base URL to
`http://<unraid-ip>:11434`.

## Sign-in settings

| Variable | Default | What it's for |
|---|---|---|
| `AUTH_USERNAME` | `aon0829` | First account's username (only used on an empty database) |
| `TRUSTED_PROXIES` | empty | Reverse-proxy IPs/CIDRs whose forwarding headers are trusted. **Set it to the tunnel's address when the Cloudflare tunnel or a proxy is in front** (S-RATE-4: 50 failed sign-ins from one address block that address for every user; behind an unlisted proxy that is everyone). Tunnel traffic never counts as local either way |
| `CORS_ORIGINS` | empty | Extra origins allowed to write with the session cookie |
| `APPFORGE_KEY_FILE` | `/config/totp.key` | Key file for the authenticator secret (made at first start; back it up with `/config`) |
| `OIDC_ISSUER` | empty | Single sign-on provider address (for example `https://auth.example.com`). Empty: single sign-on is off |
| `OIDC_CLIENT_ID` | empty | The hub's client ID at the provider |
| `OIDC_CLIENT_SECRET` | empty | The hub's client secret at the provider (sent as `client_secret_post`) |
| `OIDC_REDIRECT_URL` | empty | Full callback address registered at the provider: `https://<hub address>/api/auth/oidc/callback` |
| `OIDC_PROVIDER_2FA` | off | `on` only when the provider asks for its own second factor for the hub (see below) |

The second step (authenticator app and backup codes) is turned on in the hub under **Settings > Second step**. Single sign-on stays off until the `OIDC_*` settings are filled in; then link it to the hub's account in the same place (password plus a current code). `reset-password` also removes both. See README for details.

Forgot the password: in the Unraid terminal run
`docker exec AppForgeHub /entrypoint.sh node dist/cli.js reset-password`
(`AppForgeHub` is the template's container name). The log shows a new setup code within a minute.

Upgrading from 0.1.x: copy `/mnt/user/appdata/appforge-hub` first. 0.2.0
re-hashes the password at the next sign-in, which 0.1.x cannot read. Sign in
once more after the update; projects, chats and AI keys are kept.
`APPFORGE_SECRET` is no longer used and can be removed.

## Notes

- Generated apps run as child Node processes **inside this container** on
  internal ports 4100–4999 and are reverse-proxied through the same WebUI
  port — nothing else needs to be exposed or port-forwarded. Their pages run in
  a browser sandbox, so an app's code cannot use the hub with your sign-in.
- Set `AI_PROVIDER` / `AI_API_KEY` / `AI_BASE_URL` / `AI_MODEL` as container
  variables to pre-configure a provider at first boot; the Settings page can
  still override them afterward (values saved there take precedence).
- Generated apps made with 0.2.0 or later have their own sign-in. Their first
  login setup code appears in this container's log as
  `app "<name>" (<id>) first login setup code ...`. Apps made before 0.2.0
  keep their old login unchanged.
- All generated-app data lives under `/config/projects/<id>/` inside the
  Appdata path, including each app's own `data.sqlite` — deleting an app from
  the UI deletes its folder.
