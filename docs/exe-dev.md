# Develop Chopin remotely on exe.dev

This guide shows contributors how to run the development server of Chopin on a remote [exe.dev](https://exe.dev) VM with `bun run dev:exe`. The server serves the web app, the API, GitHub callbacks, and WebSockets on one HTTPS URL. Vite live reload runs on a separate private port. Use this workflow only for remote development. For production deployments, see [Self-hosting](self-hosting.md).

## Before you begin

Make sure that you have these items:

- An exe.dev VM with SSH access.
- Bun `1.4.5` and PostgreSQL that run on the VM (see [Run locally](../README.md#run-locally)).
- A local development GitHub App that you can edit.

## Forward the proxy to port 8787

Point the exe.dev proxy of your VM at port `8787`:

```bash
ssh exe.dev share port VM_NAME 8787
```

Replace `VM_NAME` with the name of your exe.dev VM.

For work alone, keep the primary proxy private. GitHub sign-in redirects your browser, and uses no server-to-server webhooks. As a result, your browser completes the exe.dev authentication when it returns. If teammates without access to the VM must open your development server, make the proxy public separately.

## Add a remote GitHub App callback

GitHub Apps support more than one callback URL, so you can use your local development App again. Keep `http://127.0.0.1:8787/auth/github/callback`, and add one of these callback URLs:

- **Fixed VM (recommended, wildcard off):** `https://VM_NAME.exe.xyz/auth/github/callback`
- **VM names that change (wildcard on for this entry only):** `https://exe.xyz/auth/github/callback`. Use it only with a development App on test repositories, because wildcards accept any `*.exe.xyz` host.

GitHub Apps allow only one Setup URL without wildcards. As a result, do one of these things:

- Keep **Setup URL** blank, and open Chopin again manually after you install the App.
- Set **Setup URL** to `https://VM_NAME.exe.xyz/auth/github/setup`.

Keep **Request user authorization (OAuth) during installation** cleared. For the necessary App permissions, see [Authentication and authorization](authentication.md).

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

   Replace `APP_SLUG`, `CLIENT_ID`, and `CLIENT_SECRET` with the values of your development GitHub App.
2. Start the remote development supervisor:

   ```bash
   bun run dev:exe
   ```

   The supervisor does these things:
   - It reads the host name of the VM from the exe.dev metadata.
   - It replaces `APP_ORIGIN` in child processes.
   - It binds Bun to `0.0.0.0:8787`, and prints `https://VM_NAME.exe.xyz`.

   Vite live reload connects over `wss://VM_NAME.exe.xyz:5173`.
3. Open `https://VM_NAME.exe.xyz` in your browser, and sign in with GitHub. Make sure that Chopin loads.

**Caution:** Never run local mode and VM mode against the same database at the same time. Chopin allows one active writer for each database, and enforces one exact origin.

## Maintainer note

`CHOPIN_DEV_EXE_HOST` gives the exact host name of the VM to Vite (`apps/web/vite.config.ts`). Never make it wider, for example `.exe.xyz`, and never set `allowedHosts: true`. Both would let unrelated VMs get to Vite. Keep port `5173` private.
