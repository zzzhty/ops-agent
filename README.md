# Ops Agent

Ops Agent is a self-hosted tool for diagnosing and monitoring lightweight Linux
hosts. It collects structured observations, tracks incidents with explicit
rules, and can receive alerts and reports from other hosts. Diagnostics and
monitoring do not require an LLM. Optional Pi Durable investigations can
follow up on incidents, request fresh evidence, and resume after an interruption.

| Mode | What it does |
| --- | --- |
| On-demand diagnostics | Collects a JSON report from one host. A successful command means a report was produced, not that every check passed. |
| Continuous monitoring | Runs scheduled checks, persists incidents in SQLite, and can send webhook notifications. Missing evidence is not treated as recovery. |
| Multi-host monitoring | Receives authenticated signals and tracks host liveness separately from report freshness and service health. |
| Incident investigation | Optionally uses Pi Durable to investigate an event with bounded model calls, read-only tools, and operator follow-up. |

## Quick start

Clone the repository and use Node.js **22.19.0 or newer** (see
[`config/versions.json`](config/versions.json) for the configured Node and Pi
version ranges). Run the commands from the repository root.

```sh
git clone https://github.com/zzzhty/ops-agent.git
cd ops-agent
./run.sh
```

The default command prints a synthetic report. It works on Linux and macOS,
does not contact the network, and does not need the Pi SDK. To run the tests
and try a degraded report through the SDK with a mock model:

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm test
./run.sh pi-mock --config config/server.example.json --network --degraded
```

Installing dependencies requires registry access; the mock command itself
uses synthetic DNS and HTTPS results even with `--network`. To update project
version ranges, edit `config/versions.json` and run
`node versions.mjs --apply` to synchronize `package.json`. If the existing
lockfile no longer satisfies those ranges, run `npm install --ignore-scripts`.
Use `versions.local.json` for a machine-specific override.

## Collect a live report

Live diagnostics and monitoring require a **non-root Linux account**. The
sample configurations assume a Debian-style host; Docker is not required.

```sh
cp config/edge.example.json edge.local.json
# Review the copied configuration and replace sample targets before using it.
./run.sh collect --config edge.local.json
```

Choose the [edge](config/edge.example.json) or
[server](config/server.example.json) sample and set the service names and
other targets for your host. DNS and HTTPS probes are off unless you add
`--network`. HTTPS probes use unauthenticated `HEAD` requests without
redirects; configure the expected status codes for targets that support
`HEAD`.

Inspect the report's `observations` rather than relying on the exit code. For
example, reading an inactive or failed systemd unit is a successful
observation of an unhealthy service. An inaccessible user bus is missing
evidence. Route counts do not establish reachability or distinguish a direct
Tailscale connection from a relay.

## Run continuous checks

```sh
cp config/watch.example.json config/watch.local.json
# Set the host label, collector file, and rules for this host.
./run.sh watch --config config/watch.local.json
```

The sample starts with active network probes and outbound notifications
disabled. Paths for the collector and state directory are relative to the
watch configuration. Use a separate private state directory per profile and
run only one watcher against each directory.

From a second terminal, inspect the current state or queue a fresh scan:

```sh
./run.sh status --config config/watch.local.json
./run.sh check --config config/watch.local.json
```

`check` returns a queued `scan_id`; the running watcher performs the scan.
Use `status --scan ID` for its observations or `status --event ID` for the
event's evidence and delivery history. An event is resolved only after a
valid observation satisfies its recovery rule.

For background operation, adapt the [systemd user unit](systemd/ops-agent-watch.service)
with the actual checkout and configuration paths. Set its `PATH` so it can
find Node without shell startup files. Whether it starts at machine boot
depends on the account's systemd user-manager configuration.

### Webhook notifications

The default `notifications.mode` is `monitor` (local only). To send
notifications, set `mode` to `alert`, configure an HTTPS `url` (loopback HTTP
is also supported), and select events in `on`: `opened`, `escalated`,
`resolved`, or `reminder`. Set `reminder_seconds` if using reminders.
Treat a delivery without a definitive response as unknown. Set
`idempotent: true` only if the receiver deduplicates by the supplied
`Idempotency-Key`; this enables safe retries of ambiguous deliveries.

## Security and deployment boundaries

- Run as a regular user. Do not grant extra sudo permissions or Docker socket
  access. The launcher drops inherited credentials and proxy variables; it is
  not an OS sandbox.
- Treat configuration labels as public to report recipients. Keep real host
  details, tokens, and state out of Git. Collector output uses an allowlist
  rather than exporting raw logs or credentials.
- External signals, webhooks, and model investigations are opt-in. For remote
  signals, keep the receiver on loopback behind an HTTPS reverse proxy and use
  a separate source-scoped token. An enabled model investigation can send
  evidence, matching runbook content, and the operator's question to the
  configured provider.
- Monitoring does not repair services automatically. Optional repairs require
  a configured local action with fixed arguments and explicit operator
  approval; a fresh check verifies the outcome. Model tools do not accept
  arbitrary commands, URLs, or paths.

## Documentation and validation

- [Continuous operations guide (Chinese)](docs/continuous-ops.md): external
  signals, report freshness, investigation, and
  approved repairs.
- [Requirements and acceptance notes (Chinese)](docs/continuous-ops-requirements.md):
  test coverage and deployment acceptance criteria.

GitHub Actions runs synthetic diagnostics on Ubuntu and macOS. Non-root
Ubuntu jobs also cover live local collection and SQLite monitoring with
isolated fixtures. These checks do not validate a production deployment or a
live model provider; verify those separately on the intended host and account.
