# Operating an Iroh relay

Video needs a relay with enough bandwidth for the publishers and every viewer.
The public defaults are useful for connectivity checks but reported explicit
`RateLimited` status during this project's video smoke test. Use a dedicated
relay for sustained video; a relay does not replace the Live Rooms broadcaster.

The following setup uses the official `iroh-relay` 1.5.0 executable on a host
you operate, behind an existing HTTPS reverse proxy. Obtain the binary from
[the official release](https://github.com/n0-computer/iroh/releases/tag/v1.5.0)
and verify its published digest. No relay software belongs inside LNbits.

Create `relay.toml`:

```toml
enable_relay = true
http_bind_addr = "127.0.0.1:3340"
enable_metrics = false
```

Run `iroh-relay --config-path relay.toml` under a process supervisor. Configure
your public HTTPS origin to proxy to `127.0.0.1:3340`, including WebSocket
upgrades at `/relay`. For an existing Caddy installation, a site definition is:

```caddyfile
relay.example.com {
    reverse_proxy 127.0.0.1:3340
}
```

Use a domain you control with a valid public certificate. Do not expose the
LNbits API through this relay proxy. Size and protect the relay according to
your infrastructure policy; the example permits public Iroh endpoint access.
Iroh supports endpoint allowlists and external authentication, documented in
[its relay configuration](https://github.com/n0-computer/iroh/blob/v1.5.0/iroh-relay/src/main.rs).
Browser endpoint IDs are ephemeral, so a static allowlist needs provisioning
for each browser connection. Room admission is always enforced separately by
the broadcaster.

Add `https://relay.example.com` and `wss://relay.example.com` to the extension
manifest's corresponding browser network policies. Then approve them in
LNbits' administrator extension permission settings. The core API for this is
`PUT /api/v1/extension/liverooms/permissions` with the complete approved
`permissions` array, authenticated as an administrator. Preserve the other
required permissions. Core will not approve an origin absent from the manifest.
Restart LNbits after changing the manifest so its browser-policy route loads
the new declarations, then reload the extension pages and approve browser access.

Start the broadcaster with:

```sh
LIVEROOMS_RELAYS='["https://relay.example.com/"]' \
LIVEROOMS_LNBITS_URL=https://your-lnbits.example \
node broadcaster/main.mjs
```

Create a room using its printed endpoint ID and relay. Guests and hosts approve
this exact network destination in LNbits' trusted browser dialog. Measure the
deployment with the intended media and viewer count before increasing its
audience limit. `LIVEROOMS_DEBUG=1` reports traffic and relay-rate-limit counters
without logging media, application credentials or wallet keys.
