# hosted lifecycle (a1)

this is a loopback-only lifecycle contract, not a deployment recipe. do not expose it through a proxy yet: the hosted browser transport and identity gate are not part of a1. `status` reports process ownership, not service readiness.

use one foreground command with an absolute bun path and an absolute release path. a launchd job would put the `run` arguments below into `ProgramArguments` and use the same environment for `status` and `stop`. release preparation and launchagent installation are operator responsibilities; the supervisor neither builds nor installs anything.

before `run`, configure a valid provider and model in `settings.toml` in the isolated, persistent zeta home (`$ACHILLES_HOSTED_DATA/zeta`). this configuration is required for zeta to start and does not enroll an account. enroll accounts separately in `$ACHILLES_HOSTED_DATA/accounts` as needed to use the configured provider.

```sh
"$bun" --no-env-file "$release/scripts/hosted.ts" run
"$bun" --no-env-file "$release/scripts/hosted.ts" status
"$bun" --no-env-file "$release/scripts/hosted.ts" stop
```

prepare the release with built web assets, achilles installed in `.venv`, and the pinned zeta installed in `.cache/zeta/.venv`. the supervisor launches each venv's `bin/python` with its installed `bin/achilles` or `bin/zeta` console script, without an `uv run` wrapper.

set these values outside the repository. example values are synthetic; choose unoccupied ports before use.

| variable | contract | example |
| --- | --- | --- |
| `ACHILLES_HOSTED_DATA` | existing dedicated absolute directory, owned by the service user and mode `0700`; outside the release and dev data. use a short path (the control socket path must fit in 103 bytes). | `/tmp/ach-hosted-example` |
| `ACHILLES_HOSTED_APP_PORT` | fixed achilles loopback port | `46100` |
| `ACHILLES_HOSTED_ZETA_PORT` | fixed zeta control loopback port | `46101` |
| `ACHILLES_HOSTED_ZETA_WS_PORT` | fixed zeta websocket loopback port | `46102` |
| `ACHILLES_HOSTED_ORIGIN` | canonical HTTPS origin, without path or trailing slash; reference only in a1 | `https://hosted.example.test` |
| `ACHILLES_HOSTED_LOGIN` | exact login reference; not an access check in a1 | `operator@example.test` |

under the data directory, `achilles`, `zeta`, and `accounts` are the separate `ACHILLES_HOME`, `ZETA_HOME`, and `ZETA_ACCOUNT_HOME`. `run/zeta-ws.json` is private discovery, passed as `ACHILLES_ZETA_DISCOVERY` only to achilles. both children get a private `HOME`, `XDG_DATA_HOME`, and `TMPDIR`, and a fixed search path including the bun binary directory. achilles also gets the origin and login references. no other parent environment is forwarded. keep this directory independent of dev homes, including any nested symlinks.

- `run` refuses occupied ports or an existing runtime directory; it never adopts a process. `status` reports `stopped` or `running (processes only)`, or exits nonzero for invalid state. the two pinned zeta listeners and achilles bind only to `127.0.0.1`.
- `stop` checks the stored identities and configuration, then asks that exact supervisor to stop via its per-run private socket. it returns once the request is accepted; wait for `status` to report `stopped`. launchd can also send `SIGTERM`. the supervisor verifies the two group leaders before sending `SIGTERM` to their groups, then waits up to 10 seconds for them to drain. a server exit shuts down both groups. this does not manage processes that create separate groups or sessions. when configuring launchd, allow longer than the shutdown timeout before forced termination.
- `last-event` is one overwritten lifecycle message. `run/state.json` is bounded process metadata, not discovery. raw child stdout/stderr and exceptions are discarded. do not add launchd output files that grow on every restart. investigate startup failures with a separate isolated reproduction.
- if shutdown cannot finish or a hard kill leaves stale state, the next start fails closed. disable automatic restart and verify both children are gone and the three ports are unused before moving the private `run` directory aside. treat discovery in the old directory as sensitive. never kill a process based on a stale pid or delete the persistent homes to recover. a clean stop is required before switching release or configuration.
