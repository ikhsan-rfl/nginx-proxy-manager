# Publish a Proxy Host through Cloudflare

Choose how to publish an existing Proxy Host:

- [Quick Tunnel](#quick-tunnels): a temporary `trycloudflare.com` link, without a Cloudflare account.
- [Managed named tunnel](#managed-named-tunnels): a stable hostname, with NPM creating the tunnel and running the connector.
- [Externally managed named tunnel](#externally-managed-named-tunnels): an advanced setup where you create the tunnel
  and run the connector yourself.

Only NPM administrators can configure accounts, publish, or stop tunnels. Publishing uses the existing Proxy Host's
destination without creating a redirect or changing its normal Nginx listener. [Cloudflare Tunnel](https://developers.cloudflare.com/tunnel/)
connects outbound; you do not need to open a public inbound port for the service you publish.

All three setups use a dedicated **loopback-only** Nginx listener at `127.0.0.1:9180`. Do not publish this port or use it
for the NPM admin UI or streams. An unknown selector gets a 404, not the default site. Public HTTPS terminates at
Cloudflare; the connector's local hop is HTTP on loopback. Treat a published URL as public unless you separately protect
it, for example with Cloudflare Access for a named tunnel or authentication in the destination application.

## Quick Tunnels

From the repository root, start the standalone Quick Tunnel stack:

```sh
docker compose up -d --build
```

NPM builds the UI from the checkout and checks for the latest stable Linux AMD64 or ARM64 `cloudflared` release on each container start. It verifies the SHA-256 digest published in the official GitHub release metadata before replacing its copy in the `/data` volume. If GitHub is unavailable or verification fails, NPM starts without changing the last verified copy; on a first start without a verified download, Quick Tunnels stay unavailable. Updates do not interrupt a running tunnel. No separate binary download, Cloudflare account, or inbound public port is needed.

Open [the local admin UI](http://127.0.0.1:81), then choose **Temporary link** from a Proxy Host's **Cloudflare Tunnel**
menu. Use a destination reachable from the NPM container; for a service on the same Docker network, use its service name
rather than `127.0.0.1`.

The root Compose file maps ports `80` and `443` for proxy traffic and `81` for administration. Keep port `81` private.
For local-only administration, change its mapping to `127.0.0.1:81:81`. Cloudflare Tunnels do not require opening
any of these ports to the internet.

To opt out of update checks, set `CLOUDFLARED_AUTO_UPDATE` to `"false"`; the saved binary remains usable. Other installations can opt in with `CLOUDFLARED_AUTO_UPDATE=true` and `CLOUDFLARED_PATH=/data/cloudflared/cloudflared`, or mount an official [cloudflared binary](https://developers.cloudflare.com/tunnel/downloads/) read-only and set `CLOUDFLARED_PATH` to that absolute path.

Choose a duration and start sharing. The link expires when stopped or after the chosen duration, and is not restarted after an NPM restart. Cloudflare [limits Quick Tunnels](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/) to development and testing.

## Managed named tunnels

Opt in on a build of NPM that includes managed tunnels. Bind the NPM admin port to loopback or a private management
interface on the host, and restrict access to administrators. Do not expose the admin UI publicly.

Set `CLOUDFLARE_NAMED_TUNNELS=true` in the NPM runtime. Set `CLOUDFLARED_PATH` to the absolute path of a verified,
executable `cloudflared` binary inside the NPM container. Use the existing updater described under
[Quick Tunnels](#quick-tunnels), which saves its verified copy to `/data/cloudflared/cloudflared`, or supply a verified
binary for your architecture. Use a current `cloudflared` release. The managed connector uses
[`--token-file`](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/run-parameters/#token-file),
which requires **2025.4.0 or later**. No separate connector service, Docker socket, or webhook is needed.

### Connect with an API token

1. [Find your Cloudflare Account ID](https://developers.cloudflare.com/fundamentals/account/find-account-and-zone-ids/#copy-your-account-id)
   and [create one scoped API token](https://developers.cloudflare.com/fundamentals/api/get-started/create-token/)
   per account. Grant **Account → Cloudflare Tunnel → Edit** for that account and **Zone → Zone → Read** plus
   **Zone → DNS → Edit** for only the zones you intend to publish from.
2. Open NPM over HTTPS (or directly on localhost). In **Settings → Cloudflare → Manual connection**, enter an
   **Account name** (a local label), your **Cloudflare account ID**, and the **Cloudflare API token**. NPM stores the
   token encrypted and does not show it again. No token environment variable, tunnel ID, or zone ID is required.

NPM checks the token can access the account and discovers its active DNS zones. If a domain is missing, check that its
zone is active and included in the token's scope, then refresh the domains in NPM. A listed zone does not prove the
token can write DNS or manage the tunnel.

To rotate a token, select **Replace API token** on the manual connection. NPM checks the new token before saving it
and keeps the existing tunnel and publications. Grant the new token access to any zones you already publish from so
NPM can still manage their DNS records. If you no longer need the old token, revoke it in Cloudflare after verifying the
replacement.

Existing connections that use `CLOUDFLARE_API_TOKEN_<UPPERCASE_ACCOUNT_ID>` (including a `__FILE` secret) keep working.
Use **Replace API token** to move one of these connections to a saved token. A saved token takes precedence over the
server environment variable.

### Connect with OAuth (optional)

1. In Cloudflare, [register an OAuth client](https://developers.cloudflare.com/fundamentals/oauth/create-an-oauth-client/)
   for Authorization Code with PKCE (S256). Choose token authentication `none` for a public client (no secret), or
   `client_secret_basic` for a confidential client. This choice is separate from Cloudflare's client visibility setting.
   Allow **DNS → Read and Edit**, **Zone → Read**, and **Cloudflare One Connectors → Read and Edit**. NPM requests
   `dns.read dns.write zone.read teams-connectors.write teams-connectors.read` by default.
2. Register the **exact callback URI** on your private NPM admin origin, with the path
   `/api/cloudflare/oauth/callback`. Use HTTPS by default, for example
   `https://npm-admin.example.com/api/cloudflare/oauth/callback`. The administrator's browser must be able to reach this
   origin, for example on a private network or over a VPN.
   Do not make the admin UI public for OAuth. If you use a reverse proxy in front of the admin UI, do not log callback
   query strings; they can contain a temporary authorization code.
3. Set these variables in the NPM runtime to enable the OAuth button:

   | Variable | Value |
   | --- | --- |
   | `CLOUDFLARE_OAUTH_CLIENT_ID` | The registered client ID. |
   | `CLOUDFLARE_OAUTH_REDIRECT_URI` | The exact callback URI registered in Cloudflare. HTTPS is required by default. |
   | `CLOUDFLARE_OAUTH_ALLOW_HTTP` | Optional. Set to `true` to allow an HTTP callback over a trusted connection. |
   | `CLOUDFLARE_OAUTH_SCOPES` | Optional space-separated override. Leave unset to use the default scopes above. |
   | `CLOUDFLARE_OAUTH_CLIENT_SECRET` | Set only for a registered `client_secret_basic` client. Keep it server-side. |

4. After applying the settings, sign in to NPM using the **same origin** (scheme, hostname, and port) as the callback.
   In **Settings → Cloudflare**, choose **Connect to Cloudflare**, authorize the client, and select the account to
   connect. This does not publish a hostname.

**HTTP is for local or otherwise protected admin connections only**, such as over a VPN or SSH port forwarding.
If Cloudflare accepts the HTTP URI for your client, register that exact URI and enable the flag above. For example,
with the admin UI on `http://127.0.0.1:81`, use `http://127.0.0.1:81/api/cloudflare/oauth/callback`. HTTP does not
protect your admin session or callback traffic on an untrusted network, even with PKCE. Do not use it for a
publicly reachable admin UI.

See [Cloudflare's OAuth integration documentation](https://developers.cloudflare.com/fundamentals/oauth/integrate-with-cloudflare/)
and use the [scopes Cloudflare offers for your client](https://developers.cloudflare.com/fundamentals/oauth/create-an-oauth-client/#select-scopes)
for zone discovery, tunnel management, and DNS writes. Third-party scope availability and the ability of a registered
client to perform all production tunnel and DNS
operations have not been verified against a live Cloudflare account. If the necessary access is unavailable, use the
API token setup. NPM can refresh access if Cloudflare returns a refresh token, which requires the registered
`refresh_token` grant and `offline_access` scope. If refresh is unavailable, reconnect when access expires.

### Publish and stop a managed hostname

Open **Proxy Hosts → ⋮ → Cloudflare Tunnel → Custom domain** on an existing Proxy Host. Select the managed connection
and an exact hostname already configured on that host. Confirm the public exposure and click **Publish**. NPM creates
one dedicated `npm-…` tunnel per Cloudflare account on this NPM installation, on the first **Publish**, not when you
add the connection. NPM reuses the tunnel for that account's other publications and waits for its connector to connect
before writing DNS. It adds the tunnel route and a proxied CNAME without overwriting existing DNS records. A configured
publication and connected connector do not verify DNS propagation or end-to-end traffic.

Leave the tunnel's ingress to NPM. Do not edit it in Cloudflare or let Terraform or another NPM instance manage it;
Cloudflare updates ingress as a whole. NPM removes only the routes and DNS records it owns. Connect only Cloudflare
accounts you trust: Cloudflare-side tunnel administrators can change the connector's remote configuration, including
which services on NPM's network it can reach.

**Unpublish** closes the local route first, even if remote cleanup requires fresh credentials. Replace the API token
or reconnect with OAuth if needed, then use **Retry cleanup**. Stopping the last publication stops the managed
connector. Once all publications have been cleaned up, disconnecting the account removes the empty, NPM-owned tunnel.

NPM restores connectors for active managed publications on restart. An existing connector uses a separate tunnel
credential and can keep serving even if OAuth needs reauthorization for management operations.

### Back up the managed credentials

Back up `/data` and the NPM database together. If you back up only selected files from `/data`, include
`/data/cloudflare/credential.key`. When restoring, keep the key file at `0600` and its parent directory at `0700`, both
owned by the NPM runtime user. If you supply `CLOUDFLARE_CREDENTIAL_KEY` instead, keep the same value available when
restoring: it must be exactly 32 bytes encoded as standard padded Base64, with no whitespace. The database alone cannot
restore saved API tokens, OAuth authorizations, or connector credentials without the original key. Protect the key and
database backups with restricted access and encryption: together they can reveal credentials. Restore any tokens that
still use environment variables, and any OAuth client secret, from your secret store. Do not share secrets in
screenshots, logs, or support messages.

## Externally managed named tunnels

Use this advanced setup if you want to create a dedicated tunnel and run its connector yourself. Existing external
profiles do not need to be converted to managed connections.

1. Deploy a build that includes this feature and set `CLOUDFLARE_NAMED_TUNNELS=true` on NPM. Keep admin access private.
2. Create a **dedicated remotely managed tunnel** in Cloudflare and start `cloudflared` using the
   [Cloudflare setup instructions](https://developers.cloudflare.com/tunnel/get-started/#create-a-tunnel). Leave its
   routes unconfigured, or use only a final `http_status:404` rule. The connector must share NPM's network namespace
   so it can reach NPM's loopback listener. For a Compose service named `app`, set `network_mode: "service:app"` on the
   connector. Run a connector for each dedicated tunnel. Do not give it a Docker socket.
3. Create a scoped API token with **Account → Cloudflare Tunnel → Edit** for the account and **Zone → Zone → Read** and
   **Zone → DNS → Edit** for the intended zones. Set it in the NPM runtime as, for example,
   `CLOUDFLARE_API_TOKEN_PERSONAL`, or use the `__FILE` variant with a mounted secret. Use the variable **name** in NPM,
   not the token value. Keep the separate tunnel token with your external `cloudflared` connector.
4. In **Settings → Cloudflare → External profiles**, add a profile with your Cloudflare Account ID, Tunnel ID, token
   variable name, and the domain names and [Zone IDs](https://developers.cloudflare.com/fundamentals/account/find-account-and-zone-ids/#copy-your-zone-id)
   you want to use. Add separate profiles for other accounts or dedicated tunnels.
5. Open **Proxy Hosts → ⋮ → Cloudflare Tunnel → Custom domain**. Select the external profile, choose an exact hostname
   already on that Proxy Host, confirm its exposure, and click **Publish**. NPM creates a tunnel route and a proxied
   CNAME. It refuses to overwrite any existing DNS record at that hostname.

Leave ingress management to NPM; do not edit the routes in Cloudflare or write to the tunnel from Terraform or another
NPM instance. NPM removes only its own routes and DNS records. The local route closes before remote cleanup. If needed,
restore access and use **Retry cleanup** before changing or deleting the profile or Proxy Host. You remain responsible
for the external connector and tunnel lifecycle.

## Limits

- One named publication and one Quick Tunnel per Proxy Host, up to four simultaneous Quick Tunnels in one NPM instance. Create other Proxy Hosts to publish additional hostnames.
- Only enabled, plain HTTP(S) Proxy Hosts. To avoid weakening an existing policy, NPM refuses Proxy Hosts with NPM access lists, asset caching, custom locations, or advanced Nginx config. Global custom Nginx overrides and direct local targets on reserved management ports are also unsupported. Visitor IP forwarding is not supported on this listener.
- Unpublish first to edit, disable, or delete a published Proxy Host. Stopping prevents new visits; an already-established upstream connection may take time to drain.
- Use a single NPM backend with its corresponding Nginx instance. Dedicated ingress and connector lifecycles are not shared across replicas.
