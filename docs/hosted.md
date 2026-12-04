# hosted operation

hosted Achilles runs one app and one private, pinned Zeta on loopback. use the browser at the configured HTTPS origin through the trusted local Tailscale Serve proxy, on the tailnet only. the app checks the exact Tailscale login and enforces origin checks for HTTP and WebSocket traffic. the browser uses server-owned Zeta connections, not direct Zeta credentials. one pinned chat stays attached even without a browser tab. browser tabs can create and use ordinary chats and page chats in their own sessions.

hosted mode trusts local processes already running as the service user; there is no additional local proxy secret. **rollout requires separate approval after a6 validation.** this guide does not authorize installing a LaunchAgent, changing Tailscale Serve, or starting against real accounts, relay, or data. nothing here deploys the service.

## prepare the release and data

use a release with built web assets, Achilles installed in `.venv`, and the Zeta revision from `zeta.rev` installed in `.cache/zeta/.venv`. the supervisor calls each venv's Python and installed console script directly; it neither builds nor installs the release.

set these required variables outside the repository. all examples are synthetic.

| variable | contract | example |
| --- | --- | --- |
| `ACHILLES_HOSTED_DATA` | existing absolute directory with mode `0700`, owned by the service user and separate from the release and dev homes; keep it short enough for the 103-byte control socket path limit | `/tmp/ach-hosted-example` |
| `ACHILLES_HOSTED_APP_PORT` | unused Achilles loopback port | `46100` |
| `ACHILLES_HOSTED_ZETA_PORT` | unused Zeta control loopback port | `46101` |
| `ACHILLES_HOSTED_ZETA_WS_PORT` | unused Zeta WebSocket loopback port | `46102` |
| `ACHILLES_HOSTED_ORIGIN` | canonical HTTPS origin, without a path or trailing slash | `https://hosted.example.test` |
| `ACHILLES_HOSTED_LOGIN` | exact Tailscale login the identity gate admits | `operator@example.test` |
| `ACHILLES_HOSTED_PROVIDER` | provider identifier passed to Zeta as `--provider` | `codex` |
| `ACHILLES_HOSTED_MODEL` | model identifier supported by that provider, passed to Zeta as `--model` | `example-model` |

below the data root, `achilles`, `zeta`, and `accounts` are `ACHILLES_HOME`, `ZETA_HOME`, and `ZETA_ACCOUNT_HOME`. the children also get private `HOME` (`home`), `XDG_DATA_HOME` (`xdg`), and `TMPDIR` (`tmp`), and a fixed search path. they do not inherit the caller's environment. keep these directories separate from dev data, with no symlinks into dev homes.

`run` validates the release's [`config/hosted-settings.toml`](../config/hosted-settings.toml) and installs its exact bytes as private `ZETA_HOME/settings.toml` before opening listeners or starting children. it also installs private `ZETA_HOME/mcp.json` with only the trusted `achilles` server, using streamable HTTP at `ACHILLES_HOSTED_ORIGIN` plus `/mcp/`. ordinary and page chats bind their own page bearer at runtime. Zeta must be able to reach that HTTPS origin through Tailscale Serve as the configured login: Serve supplies the identity header, the outer identity gate still requires it, and the page bearer is checked separately. neither the login nor a bearer is written to `mcp.json`.

The supervisor installs and verifies both private files. Do not create or edit them by hand. For `settings.toml` it accepts the exact checked-in bytes, with only the top-level `yolo` boolean permitted to differ. Use Settings → Model → Default tool access to change the Zeta home preference. New hosted chats start in Yolo on a fresh installation. A saved Ask first preference survives restart and changes only new chats; ordinary and page chats can switch their own mode. The pinned hosted chat keeps its existing mode. The supervisor rejects any other file difference or unsafe file without replacing it. Configure provider and model with the required environment variables, not with settings overrides.

## bootstrap before the first start

an empty hosted home cannot become ready. after rollout approval, bootstrap with the pinned Zeta as the service user. create the dedicated directories with mode `0700` and set the home variables above explicitly for bootstrap.

1. enroll the hosted provider account in `ZETA_ACCOUNT_HOME`, for example with `zeta login codex`. select a usable account and model for the configured provider. the provider and model variables do not enroll an account, and the supervisor does not import dev credentials.
2. enroll the hosted machine with `zeta relay enroll` in `ZETA_HOME`. give it the relay origin and a dedicated machine slug; enter the enrollment secret at its hidden prompt, not on the command line. enrollment alone does not join a session.
3. initialize `ACHILLES_HOME/pages` with `zeta project init` as a directory-scoped project. start a private loopback bootstrap Zeta with `--no-yolo` and the same provider and model in that project. create a top-level project session, approve a one-shot `relay` tool call with `action: join` and a dedicated name, and verify that `relay(status)` reports `live`. this records the durable join that Zeta restores on resume. record the session ID privately and shut down the bootstrap process without leaving relay.
4. point Achilles at that exact session before `run`: create `ACHILLES_HOME/hosted` with mode `0700` and `fixed-session.json` inside it with mode `0600`, both owned by the service user. the file contains `{"version":1,"session_id":"<bootstrapped-session-id>"}`; replace the placeholder with the actual top-level session ID. keep the persistent homes and pointer across restarts. do not share bootstrap or discovery data with the browser.

if page builds are expected, configure the Docker client in the hosted child's private `HOME` before startup. select an explicit context pointing to the intended daemon endpoint in `$ACHILLES_HOSTED_DATA/home/.docker`. verify that this client configuration reaches the intended daemon as the service user. do not reuse the operator's Docker configuration or expect parent `DOCKER_HOST`, `DOCKER_CONTEXT`, or `DOCKER_CONFIG` to reach the child.

## run, check, and stop

use absolute paths for `bun` and `release`, and the same release and hosted environment for all three commands:

```sh
"$bun" --no-env-file "$release/scripts/hosted.ts" run
"$bun" --no-env-file "$release/scripts/hosted.ts" status
"$bun" --no-env-file "$release/scripts/hosted.ts" stop
```

- `run` stays in the foreground. it refuses occupied ports or an existing runtime directory and never adopts a process. it publishes `running` only after authenticated `GET /ready` returns `200`: hosted identity is configured, pinned Zeta is connected, the fixed chat is attached, `shared_session_interaction` is negotiated, and relay is live. failing the startup readiness check stops both children.
- `status` reports `stopped` when there is no runtime state, `running` for the verified supervisor and children after startup readiness, and a nonzero error for incomplete, stale, or mismatched state. it does not recheck readiness. use authenticated `/ready` for current health (`200` ready, `503` not ready). `/live` is only an empty `204` liveness check for the trusted loopback peer.
- under the exclusive store lock, Achilles recovers only its exact owned Docker build containers before readiness. missing or unreachable Docker reports `page_build_cleanup: degraded` and does not block chat readiness. if Docker is reachable but ownership validation or cleanup fails, startup fails closed. forced page-renderer cleanup did not ship: the replacement browser did not match page-visible screen size and WebGL behavior. a hard kill may leave renderer processes behind; Docker recovery does not remove them.
- `stop` verifies process identities and configuration, then asks that exact supervisor to stop over its private socket. `stopping` means the request was accepted; wait for `stopped`. the supervisor also accepts `SIGTERM`. a child exit shuts down both owned groups; the supervisor verifies the group leaders before signaling them and allows up to 10 seconds to drain. it does not manage processes that start separate groups or sessions.
- `last-event` is an overwritten lifecycle message, and `run/state.json` contains bounded process metadata. raw child output is discarded; the discovery file is private and sensitive. if a hard kill or incomplete shutdown leaves stale state, disable automatic restart and verify that the supervisor and children are gone and all three ports are unused before moving the private `run` directory aside. do not kill by a stale PID or delete the persistent homes to recover. stop cleanly before switching releases or settings supplied via the environment.

## approvals and relay trust

Zeta tools run as the service user with **no OS sandbox**. In Yolo mode, tools run without approval prompts except when an explicit deny blocks them. The hosted deny rules cover the listed operational command prefixes for both `bash` and `run_background`; aliases, wrappers, and alternate spellings are outside those matches. These rules reduce mistakes, not host access. Hosted browser clients cannot grant persistent approvals.

Any enrolled relay sender can start a turn in the opted-in fixed chat. If that chat uses Yolo, a relay-started turn can run tools without a prompt. If it uses Ask first, the wake does not approve tool actions or authorize a relay reply. Achilles has no sender allowlist or wake-rate limit.
