# exe.dev remote development

Chopin includes a development mode (`bun run dev:exe`) for running on a remote [exe.dev](https://exe.dev) virtual machine instead of your laptop. It serves the web app, API, GitHub login callbacks, and real-time document sync over one public HTTPS address, while keeping Vite's live-reload connection on a separate private port.

Use this setup only for remote development. For production deployments with Docker, TLS, and database operations, see [Self-hosting](self-hosting.md).

## Proxy setup

Point the VM's primary proxy at Chopin's Bun server on port 8787:

```bash
ssh exe.dev share port <vm-name> 8787
```

You can leave the primary proxy private for solo development. GitHub sign-in redirects your browser (it does not send server-to-server webhooks), so your browser completes exe.dev authentication on the way back. If you want teammates without VM access to open your development server, make the primary proxy public separately.

## GitHub App

You can reuse the same development GitHub App for both local (`127.0.0.1`) and remote VM development, because GitHub Apps allow multiple authorization callback URLs.

Keep your local callback URL:

```text
http://127.0.0.1:8787/auth/github/callback
```

Then add a remote callback URL:

- **For a fixed VM (recommended):** add the exact URL with wildcard matching turned off:

  ```text
  https://<vm-name>.exe.xyz/auth/github/callback
  ```

- **For changing VM names:** add the shared domain and turn wildcard matching on for that entry only:

  ```text
  https://exe.xyz/auth/github/callback
  ```

  GitHub then accepts callbacks for `https://<vm-name>.exe.xyz`. Because this wildcard also trusts other `*.exe.xyz` hosts that you do not control, use it only with a development App installed on test repositories.

GitHub Apps allow only one Setup URL (without wildcards), so one App cannot redirect back automatically to both `127.0.0.1` and changing VMs after installation. Leave the Setup URL blank and reopen Chopin manually after installing the App or changing repository access, or set it to whichever environment you use most:

```text
http://127.0.0.1:8787/auth/github/setup
https://<vm-name>.exe.xyz/auth/github/setup
```

Leave **Request user authorization (OAuth) during installation** unchecked. For required permissions and other App settings, see [Authentication](authentication.md).

## Running Chopin

Keep your ordinary local origin in `.env` along with your GitHub App credentials:

```dotenv
APP_ORIGIN=http://127.0.0.1:8787
GITHUB_APP_SLUG=<app-slug>
GITHUB_APP_CLIENT_ID=<client-id>
GITHUB_APP_CLIENT_SECRET=<client-secret>
# Optional: limit sign-in to members of a GitHub organization
# (requires Members: Read-only on the App; see docs/authentication.md#organization-admission)
GITHUB_ALLOWED_ORGANIZATIONS=githubnext
```

Start the remote development supervisor:

```bash
bun run dev:exe
```

The supervisor asks exe.dev's metadata service for the VM's canonical hostname, overrides `APP_ORIGIN` inside its child processes, binds Bun to `0.0.0.0:8787`, and prints the URL to open:

```text
https://<vm-name>.exe.xyz
```

That primary URL handles the web app, API, GitHub login callbacks, and real-time sync. Vite live reload connects separately over the private alternate port:

```text
wss://<vm-name>.exe.xyz:5173
```

Run either local mode or VM mode against a given database, not both at once. Chopin allows only one active server process per database, and each process accepts requests only for its exact configured origin.

## Maintainer notes

`CHOPIN_DEV_EXE_HOST` passes the exact VM hostname from the supervisor to Vite. Do not change this to a domain suffix such as `.exe.xyz` or `allowedHosts: true`, because doing so would let unrelated VMs connect to the Vite dev server. Keep the live-reload port private and control access to the app through the primary proxy.
