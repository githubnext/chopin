# Develop Chopin remotely on exe.dev

This guide shows contributors how to run Chopin's development server on a remote [exe.dev](https://exe.dev) VM using `bun run dev:exe`. It serves the web app, API, GitHub callbacks, and WebSockets on one HTTPS URL while Vite live reload runs on a separate private port. Use this workflow only for remote development; for production deployments, see [Self-hosting](self-hosting.md).

## Before you begin

You need the following:

- An exe.dev VM with SSH access.
- Bun `1.4.5` and PostgreSQL running on the VM (see [Run locally](../README.md#run-locally)).
- A local development GitHub App you can edit.

## Forward the proxy to port 8787

Point your VM's exe.dev proxy at port `8787`:

```bash
ssh exe.dev share port VM_NAME 8787
```

Replace `VM_NAME` with your exe.dev VM name.

Leave the primary proxy private for solo work: GitHub sign-in redirects your browser without server-to-server webhooks, so your browser completes exe.dev authentication on return. Make the proxy public separately if teammates without VM access need to open your development server.

## Add a remote GitHub App callback

GitHub Apps support multiple callback URLs, so you can reuse your local development App. Keep `http://127.0.0.1:8787/auth/github/callback` and add one of these callback URLs:

- **Fixed VM (recommended, wildcard off):** `https://VM_NAME.exe.xyz/auth/github/callback`
- **Changing VM names (wildcard on for this entry only):** `https://exe.xyz/auth/github/callback` (use only with a development App on test repositories, because wildcards accept any `*.exe.xyz` host)

Because GitHub Apps allow only one Setup URL without wildcards, leave **Setup URL** blank and reopen Chopin manually after installing the App, or set it to `https://VM_NAME.exe.xyz/auth/github/setup`. Keep **Request user authorization (OAuth) during installation** cleared. For required App permissions, see [Authentication and authorization](authentication.md).

## Start Chopin

1. Keep your `.env` file configured as for local development:

   ```dotenv
   APP_ORIGIN=http://127.0.0.1:8787
   GITHUB_APP_SLUG=APP_SLUG
   GITHUB_APP_CLIENT_ID=CLIENT_ID
   GITHUB_APP_CLIENT_SECRET=CLIENT_SECRET
   # Optional: restrict sign-in (needs Members: Read-only on the App)
   GITHUB_ALLOWED_ORGANIZATIONS=githubnext
   ```

   Replace `APP_SLUG`, `CLIENT_ID`, and `CLIENT_SECRET` with your development GitHub App values.
2. Start the remote development supervisor:

   ```bash
   bun run dev:exe
   ```

   The supervisor reads the VM hostname from exe.dev metadata, overrides `APP_ORIGIN` in child processes, binds Bun to `0.0.0.0:8787`, and prints `https://VM_NAME.exe.xyz`. Vite live reload connects over `wss://VM_NAME.exe.xyz:5173`.
3. Confirm that Chopin loads by opening `https://VM_NAME.exe.xyz` in your browser and signing in with GitHub.

**Caution:** Never run local mode and VM mode against the same database at the same time. Chopin allows one active writer per database and enforces one exact origin.

## Maintainer note

`CHOPIN_DEV_EXE_HOST` passes the exact VM hostname to Vite (`apps/web/vite.config.ts`). Never widen it to `.exe.xyz` or set `allowedHosts: true`, which exposes Vite to unrelated VMs. Keep port `5173` private.
