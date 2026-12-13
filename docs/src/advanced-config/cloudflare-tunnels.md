# Publish a Proxy Host through Cloudflare

Nginx Proxy Manager supports a stable hostname on a **named tunnel** or a short-lived `trycloudflare.com` URL on a **Quick Tunnel**. Only NPM administrators can configure accounts, publish, or stop either mode. The existing Proxy Host supplies the destination; publishing does not create a redirect or change the host's normal Nginx listener.

Both modes use a dedicated **loopback-only** Nginx listener at `127.0.0.1:9180`. Do not publish this port or use it for the NPM admin UI or streams. An unknown selector gets a 404, not the default site. Public HTTPS terminates at Cloudflare; the connector's local hop is HTTP on loopback. Treat a published URL as public unless you separately protect it, for example with Cloudflare Access for a named tunnel or authentication in the destination application.

## Named tunnels, accounts, and domains

1. Deploy a build of NPM that includes the Cloudflare feature. Set `CLOUDFLARE_NAMED_TUNNELS=true` on the NPM container.
2. In Cloudflare, create a **dedicated remotely managed tunnel**. Start its `cloudflared` connector using the [Cloudflare setup instructions](https://developers.cloudflare.com/tunnel/get-started/). The connector must share NPM's network namespace so its `127.0.0.1` reaches NPM. For a Docker Compose service whose NPM service is named `app`, set `network_mode: "service:app"` on the connector. Do not give the connector a Docker socket. Run a connector for each dedicated tunnel you use.
3. Create a scoped Cloudflare API token with account **Cloudflare Tunnel Edit** and zone **Zone Read** and **DNS Edit** for the intended domains. Store this token as a server environment variable such as `CLOUDFLARE_API_TOKEN_PERSONAL`, or use its `__FILE` variant with a mounted secret. The token name, not its value, goes in NPM. The connector's separate tunnel token stays with `cloudflared`.
4. Open **Settings → Cloudflare**. Add an account profile with your Cloudflare Account ID, Tunnel ID, token variable name, and one or more domain names and Zone IDs. Add separate profiles for other accounts or dedicated tunnels.
5. Open **Proxy Hosts → ⋮ → Cloudflare Tunnel → Custom domain**. Choose a profile and an exact hostname already configured on that Proxy Host, then publish. NPM creates a tunnel route and proxied CNAME; it refuses to overwrite any existing DNS record at that hostname. If an operation partially succeeds, use **Retry cleanup** to remove the remaining Cloudflare configuration. The account and host cannot be changed or deleted until their publications have been cleaned up.

Leave the tunnel's published routes to NPM. A fresh configuration or a final `http_status:404` rule is supported. Cloudflare updates ingress as a whole, so do not let the Cloudflare dashboard, Terraform, or another NPM instance write to the same tunnel concurrently. Unpublishing removes only the route selector and DNS ownership marker created by NPM. "Published" means configuration was applied, not that a global DNS lookup or end-to-end request succeeded.

## Quick Tunnels

From the repository root, start the standalone Quick Tunnel stack:

```sh
docker compose -f compose.quick.yml up -d --build
```

NPM builds the UI from the checkout and checks for the latest stable Linux AMD64 or ARM64 `cloudflared` release on each container start. It verifies the SHA-256 digest published in the official GitHub release metadata before replacing its copy in the `/data` volume. If GitHub is unavailable or verification fails, NPM starts without changing the last verified copy; on a first start without a verified download, Quick Tunnels stay unavailable. Updates do not interrupt a running tunnel. No separate binary download, Cloudflare account, or inbound public port is needed.

Open [the local admin UI](http://127.0.0.1:3081), then choose **Temporary link** from a Proxy Host's **Cloudflare Tunnel** menu. Use a destination reachable from the NPM container; for a service on the same Docker network, use its service name rather than `127.0.0.1`.

To opt out of update checks, set `CLOUDFLARED_AUTO_UPDATE` to `"false"`; the saved binary remains usable. Other installations can opt in with `CLOUDFLARED_AUTO_UPDATE=true` and `CLOUDFLARED_PATH=/data/cloudflared/cloudflared`, or mount an official [cloudflared binary](https://developers.cloudflare.com/tunnel/downloads/) read-only and set `CLOUDFLARED_PATH` to that absolute path.

Choose a duration and start sharing. The link expires when stopped or after the chosen duration, and is not restarted after an NPM restart. Cloudflare [limits Quick Tunnels](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/) to development and testing.

## First-version limits

- One named publication and one Quick Tunnel per Proxy Host, up to four simultaneous Quick Tunnels in one NPM instance. Create other Proxy Hosts to publish additional hostnames.
- Only enabled, plain HTTP(S) Proxy Hosts. To avoid weakening an existing policy, NPM refuses Proxy Hosts with NPM access lists, asset caching, custom locations, or advanced Nginx config. Global custom Nginx overrides and direct local targets on reserved management ports are also unsupported. Visitor IP forwarding is not supported on this listener.
- Unpublish first to edit, disable, or delete a published Proxy Host. Stopping prevents new visits; an already-established upstream connection may take time to drain.
- Use a single NPM backend with its corresponding Nginx instance. Dedicated ingress and connector lifecycles are not shared across replicas.
