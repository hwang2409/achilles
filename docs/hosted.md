# hosted operation

the hosted supervisor runs one Achilles and one private Zeta on loopback. the hosted identity gate admits only the configured login through the trusted local proxy. v0 trusts local processes that already run as the service user. this guide does not authorize installing a job, changing proxy configuration, or starting on real data.

use one foreground command with an absolute bun path and an absolute release path. a launchd job would put the `run` arguments below into `ProgramArguments` and use the same environment for `status` and `stop`. release preparation and launchagent installation are operator responsibilities; the supervisor neither builds nor installs anything.

before the first real start, get separate rollout approval. bootstrap only in the dedicated hosted data directory, never in your regular zeta home:

1. set the provider and model variables below. enroll the provider account using the hosted `ZETA_HOME` and `ZETA_ACCOUNT_HOME` shown below. do not copy your dev homes.
2. initialize the hosted pages directory as a zeta project. initialize the fixed session in that project, enroll relay, and durably join the relay from that session before handing it to the supervisor. shut down the bootstrap process before starting the supervisor.
3. start the supervisor and require an authenticated `GET /ready` to return 200. real readiness needs working provider enrollment and relay credentials. keep credentials out of browser traffic, status and logs; never use the browser to copy the bootstrap data.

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
| `ACHILLES_HOSTED_ORIGIN` | canonical HTTPS origin, without path or trailing slash | `https://hosted.example.test` |
| `ACHILLES_HOSTED_PROVIDER` | required zeta provider identifier | `codex` |
| `ACHILLES_HOSTED_MODEL` | required provider model identifier | `synthetic-model` |
| `ACHILLES_HOSTED_LOGIN` | exact proxy login to admit | `operator@example.test` |

under the data directory, `achilles`, `zeta`, and `accounts` are the separate `ACHILLES_HOME`, `ZETA_HOME`, and `ZETA_ACCOUNT_HOME`. `run/zeta-ws.json` is private discovery, passed as `ACHILLES_ZETA_DISCOVERY` only to achilles. both children get a private `HOME`, `XDG_DATA_HOME`, and `TMPDIR`, and a fixed search path including the bun binary directory. achilles also gets the origin and login references. no other parent environment is forwarded. keep this directory independent of dev homes, including any nested symlinks.

- `run` refuses occupied ports or an existing runtime directory; it never adopts a process. `status` reports `running` only after the authenticated startup handshake; use `/ready` for current service readiness. invalid process state is an error. the two pinned zeta listeners and achilles bind only to `127.0.0.1`.
- `stop` checks the stored identities and configuration, then asks that exact supervisor to stop via its per-run private socket. it returns once the request is accepted; wait for `status` to report `stopped`. launchd can also send `SIGTERM`. the supervisor verifies the two group leaders before sending `SIGTERM` to their groups, then waits up to 10 seconds for them to drain. a server exit shuts down both groups. this does not manage processes that create separate groups or sessions. when configuring launchd, allow longer than the shutdown timeout before forced termination.
- `last-event` is one overwritten lifecycle message. `run/state.json` is bounded process metadata, not discovery. raw child stdout/stderr and exceptions are discarded. do not add launchd output files that grow on every restart. investigate startup failures with a separate isolated reproduction.
- if shutdown cannot finish or a hard kill leaves stale state, the next start fails closed. disable automatic restart and verify both children are gone and the three ports are unused before moving the private `run` directory aside. treat discovery in the old directory as sensitive. never kill a process based on a stale pid or delete the persistent homes to recover. a clean stop is required before switching release or configuration.

## readiness and approvals

`/live` is a loopback liveness probe. authenticated `/ready` reports readiness only when the fixed session is attached, the shared interaction protocol is negotiated, and relay is live. page build recovery runs under the page store lock before admission. missing page dependencies are reported as degraded; a cleanup refusal stops startup. recovery covers exact owned page-build containers only. forced page-renderer cleanup is not shipped because replacement-browser screen size and WebGL behavior did not match.

hosted `run` validates and installs the checked-in `config/hosted-settings.toml` before starting listeners or children. do not hand-edit hosted `settings.toml`. the source lists the only automatic approvals and supported blocked command subjects. writes, execution, network fetches, and other mutations require interactive approval unless denied. hosted tool execution runs as the service user with no OS sandbox. the deny rules are command-prefix matches that reduce mistakes; aliases, wrappers, and other spellings can bypass them. review and approve each command yourself.

any enrolled relay sender can wake the fixed chat. Achilles does not add a sender allowlist or rate limit, and the chat shows the sender that woke the turn. ordinary chats and page chats have separate sessions.
