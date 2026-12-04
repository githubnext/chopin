# exe.dev remote development

Use `bun run dev:exe` to develop Chopin on a remote [exe.dev](https://exe.dev) VM instead of your laptop. It serves the web app, API, GitHub callbacks, and WebSockets on one HTTPS URL, while Vite live reload runs on a separate private port.

Use this only for remote development. For production deployments, see [Self-hosting](self-hosting.md).

## 1. Point the proxy at port 8787

```bash
ssh exe.dev share port <vm-name> 8787
```

Leave the primary proxy private for solo work: GitHub sign-in redirects your browser (no server-to-server webhooks), so your browser completes exe.dev auth on return. Make the proxy public separately if teammates without VM access need to open your dev server.

## 2. Add a remote GitHub App callback

GitHub Apps support multiple callback URLs, so you can reuse your local development App. Keep `http://127.0.0.1:8787/auth/github/callback` and add:

- **Fixed VM (recommended, wildcard off):** `https://<vm-name>.exe.xyz/auth/github/callback`
- **Changing VM names (wildcard on for this entry only):** `https://exe.xyz/auth/github/callback` (use only with a development App on test repositories, because wildcards accept other `*.exe.xyz` hosts)

GitHub Apps allow one Setup URL without wildcards, so leave it blank and reopen Chopin manually after installing the App, or set it to your main environment (`https://<vm-name>.exe.xyz/auth/github/setup`). Keep **Request user authorization (OAuth) during installation** unchecked. See [Authentication](authentication.md) for required permissions.

## 3. Start Chopin

Keep your local `.env` as usual:

```dotenv
APP_ORIGIN=http://127.0.0.1:8787
GITHUB_APP_SLUG=<app-slug>
GITHUB_APP_CLIENT_ID=<client-id>
GITHUB_APP_CLIENT_SECRET=<client-secret>
# Optional: restrict sign-in (needs Members: Read-only on the App)
GITHUB_ALLOWED_ORGANIZATIONS=githubnext
```

Run:

```bash
bun run dev:exe
```

The supervisor reads the VM hostname from exe.dev metadata, overrides `APP_ORIGIN` in child processes, binds Bun to `0.0.0.0:8787`, and prints `https://<vm-name>.exe.xyz`. Vite live reload connects over `wss://<vm-name>.exe.xyz:5173`.

Never run local mode and VM mode against the same database at once: Chopin allows one active writer per database and enforces one exact origin.

## Maintainer note

`CHOPIN_DEV_EXE_HOST` passes the exact VM hostname to Vite (`apps/web/vite.config.ts`). Never widen it to `.exe.xyz` or `allowedHosts: true`, which would expose Vite to unrelated VMs. Keep port `5173` private.
