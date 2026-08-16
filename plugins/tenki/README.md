# Tenki Cloud for BB

This optional official plugin provisions a Tenki Cloud microVM, installs BB's
existing host daemon inside it, and enrolls that daemon as an ordinary remote
BB machine. Codex and Claude Code keep using their existing BB adapters; Tenki
provides the isolated machine underneath them.

The plugin requires BB's builtin `connect` plugin to be paired because the
guest reaches BB over the account-gated outbound tunnel. It never enables
Tenki inbound networking.

```bash
bb plugin install tenki
bb plugin config tenki set apiKey "$TENKI_API_KEY"
bb plugin reload tenki

bb tenki create --name demo --json
bb tenki list
bb tenki pause <sandbox-id>
bb tenki resume <sandbox-id>
bb tenki terminate <sandbox-id> --yes
```

Created sessions have a two-hour hard lifetime cap by default. Configure
`maxDurationMinutes` (30–1440) and `pauseRetentionMinutes` (60–10080) before
creation when a different bound is needed. Termination also removes the
corresponding BB machine. The API key is stored in BB's server-side secret
settings file and is never sent to the BB frontend or Tenki guest. The API
destination is fixed to Tenki Cloud and cannot be redirected through plugin
settings. Each BB installation also stamps a stable controller ID on its
sandboxes so another BB using the same Tenki workspace cannot adopt them.

The returned machine works with ordinary BB commands. This provider-free smoke
test runs Node through BB's terminal API:

```bash
bb terminal create --machine <host-id> \
  --command 'sh -lc "node --version; sleep 5"' --json
bb terminal output <terminal-id>
```

Agent threads require the provider login on the Tenki machine, and private
repository clones require Git credentials there.

The short-lived BB join and machine codes necessarily cross the Tenki command
API because BB's installer accepts them as arguments. The plugin never writes
those codes to its lifecycle store or logs, and the installer redeems them
during enrollment.

BB and Tenki do not offer a shared transaction. A server process crash in the
small interval after BB creates a join code but before the plugin records its
host ID can leave an unenrolled BB host row that must be removed manually.
Ordinary command failures are cleaned up automatically on both services.
