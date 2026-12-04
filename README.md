# achilles

achilles is a local web app for one zeta serve. it keeps durable zeta chats, and it builds pages: small agent-written apps, each with its own chat.

## setup

```sh
git clone https://github.com/hwang2409/achilles
cd achilles
make dev
```

prerequisites: `make`, `uv`, `bun` 1.3.13 (the version CI pins; other versions can pack fulcrum archives whose hashes differ from `apps/web/bun.lock`), `git`, docker (page builds), and playwright chromium (`render_page`; install with `cd apps/web && bun node_modules/playwright/cli.js install chromium`), plus a provider and model in the zeta home. `make dev` prepares its pinned zeta checkout; set `ACHILLES_USE_PATH_ZETA=1` only when you want to use `zeta` on `PATH`. providers that use an account must be logged in; local ollama does not need credentials.

`make dev` installs dependencies, prepares pinned zeta in `.cache/zeta` with its own virtual environment, builds pinned fulcrum packages and the web app when needed, configures achilles in `$ZETA_HOME/mcp.json`, starts or reuses its own zeta serve under the achilles data directory, uses zeta's approval default, and opens the app. to use zeta from `PATH` instead, set `ACHILLES_USE_PATH_ZETA=1`; an older path zeta is rejected without changing it.

without `make dev`: check out fulcrum at `fulcrum.rev` into `.cache/fulcrum`, run `FULCRUM_DIR=$PWD/.cache/fulcrum bun scripts/fulcrum.ts`, build the web app with `(cd apps/web && bun run build)`, then run `uv run achilles serve --host 127.0.0.1 --port 5190`. achilles serves the last build in `apps/web/dist`: after a pull, build the web app again. then, in a second terminal, register achilles with zeta and start a zeta serve that allows the app's origin (`.cache/zeta/.venv/bin/zeta` or `zeta` on `PATH`):

```sh
pages=~/.local/share/achilles/pages  # $ACHILLES_HOME/pages when ACHILLES_HOME is set
zeta mcp add --scope user --url http://127.0.0.1:5190/mcp/ achilles
zeta project init "$pages" --name "achilles pages" --scope directory
zeta serve --ws 0 --ws-origin http://127.0.0.1:5190 --cwd "$pages"
```

open `http://127.0.0.1:5190`; the origin must match `--ws-origin` exactly. while zeta is not running, the app shows the serve command for its own address.

to explicitly start zeta with **Ask first** as the new-chat default, follow the manual setup above and use this serve command:

```sh
zeta --no-yolo serve --ws 0 --ws-origin http://127.0.0.1:5190 --cwd "$pages"
```

if zeta already enforces approvals, use the original command without `--no-yolo`; zeta already uses ask mode and rejects approval-mode flags in that configuration. explicit zeta approval rules still apply.

## using the app

the window has one sidebar, a row of tabs, and a status bar.

- the sidebar lists chats and pages in two groups. a chat from another zeta project shows greyed out; open it in zeta.
- each chat or page you open gets a tab. at most eight tabs stay open; the oldest closes first.
- the status bar shows the zeta connection and create mode.
- addresses: `/chats/<session>`, `/chats/new`, `/pages/<id>`, `/pages/new`, `/pages/archived`, and `/settings`. an address from the old app (`?chat=<session>`, a page route, `/pages/health/<id>`, `/create`, `/accounts`) opens the same chat or page.

### chats

- start a chat with **New chat**. the message box sends text and images, completes slash commands and file paths, and queues messages while a turn runs. **Stop** ends the turn.
- the composer shows the active chat's tool access. choose **Ask first** for that chat when the selector is available. this does not change the server or new-chat default. zeta owns that default, and Settings shows it read-only.
- a tool call that needs approval shows **Allow once**, **Allow for this chat**, and **Deny** in the transcript. the home tab lists the chats that wait on you.
- zeta accepts a limited number of controlling tabs and apps. when it is full, the tab goes read-only and the status bar offers **Take control**; close another zeta tab first.
- when the provider account fails, the chat offers sign-in and account switch; the draft and the unsent messages stay.

### pages

- **New page** opens a draft. describe the page and send: the build record shows the steps, then the page opens.
- create mode lets ordinary chats create pages and tools. turn it on or off in the status bar or with Ctrl/Cmd+. ; it stays on until you turn it off.
- a page opens next to its chat. on a narrow screen the chat shows first, and a switch shows the page.
- the page menu (**More page actions**) has history, instructions, health, rename, and archive. restoring an older version appends a new revision. archived pages are at `/pages/archived`.
- page health shows failures first, then recent jobs and events, with retry. it also shows schedules, webhooks, and secrets when the page declares them (see below).

### settings

settings has the theme (dark is the default; light and system), transcript text size, send with Enter, vim keys in the message box, and notifications. it shows the zeta defaults for new chats and the server approval mode (read-only), and it signs in to and switches provider accounts.

### keyboard

- Ctrl/Cmd+K opens the palette: chats, pages, and commands.
- Ctrl/Cmd+. turns create mode on or off.
- with vim keys on, Escape goes to normal mode in the message box, and Escape again leaves the box.

### security model

- achilles listens on loopback. the app gets a shell token from the served page and sends it only to the same origin.
- pages run in sandboxed frames with no credential. a page's bearer goes only in the `Authorization` header and is never echoed.
- page-bound MCP tools belong only to the page's top-level zeta session; child sessions never receive them.

a page's own chat can edit that page without create mode; create mode is needed only to create pages and tools. create-mode pages can use `inspect_page` for themselves and pages they created with `create_page`; older pages can inspect only themselves.

## pages

pages are React/TypeScript packages compiled by achilles. `create_page` accepts source and npm dependencies, or creates a minimal React shell when the package is omitted. `write_page` appends a compiled revision, and `restore_version` restores code or a data tool by appending another revision so history is never rewritten.

`write_page({files, expected_revision?})` accepts a path-to-text map. include `package.json` with a `dependencies` object, the listed source files, and `page.json`. for example:

```json
{
  "format_version": 1,
  "client": "src/Page.tsx",
  "server": "server/handlers.ts",
  "routes": [{"name": "total", "method": "GET", "path": "/total", "export": "total"}],
  "capabilities": ["sql"],
  "migrations": ["migrations/0001_init.sql"]
}
```

server handlers receive `(request, ctx)` and return `{status, headers, body}` with a JSON body. the client calls `window.achilles.server.request('/total')`. only a revision with the `sql` grant gets these server-side helpers:

- `await ctx.sql(sql, parameters = [])` runs one statement; bind values with `?`, not string interpolation. it returns `{columns, rows, changes}`. `rows` contains arrays in column order; `changes` is the affected-row count for direct writes when reported by SQLite, zero for reads.
- `await ctx.transaction([{sql, parameters}, ...])` runs up to 32 statements in order and returns an array of the same results. if any statement fails, all writes in that call roll back. errors have `code` and, when applicable, a zero-based `statementIndex`.

parameters and results use JSON strings, numbers, and null. blobs are not returned directly; use `hex()` for binary results. for exact 64-bit integers outside JavaScript's safe integer range, bind decimal strings and return the values as text. calls are bounded by time, statement size, and result size (1,000 rows and 512 KiB of encoded row/column data per call). schema changes belong in migrations. attach/detach, extensions, file functions, explicit transaction control, and unsafe pragmas are not allowed.

list every `migrations/NNNN_name.sql` file in `page.json` in strictly increasing number order. achilles tests pending migrations on a copy before activation, then applies them atomically with a digest ledger. don't edit applied files or add a migration before one that's already applied. restoring old code does not roll back its database. the database and its snapshots stay on the host, outside the runner and revision package.

`query_page_db({sql, parameters?})` is the page-bound MCP tool for one read-only statement. it returns the same result object (`changes: 0`) or `{error, statement_index?}`. it does not take a page or path selector and does not create a missing database.

### inbound webhooks

map a named webhook to a declared job in `page.json`: `"webhooks": {"incoming": {"job": "refresh", "delivery_id_header": "X-Delivery-ID"}}`. the hook starts disabled. issue a bearer in page health, or call `configure_page_webhook({name: "incoming", action: "rotate"})` from that page's MCP session. save the new bearer when it appears; it is not shown again. use `revoke` to disable the hook. rotating or revoking does not cancel jobs already queued.

send JSON by `POST` to the returned `/api/hooks/<public-id>` path with `Authorization: Bearer <bearer>`. the job gets `{body, headers}`; only a normalized JSON content type is forwarded. a declared delivery ID header is required on every request, and retries with the same ID get the original `202` receipt; achilles remembers the newest 1000 delivery IDs per hook. without that declaration each request queues a new job. requests have a 1 MiB limit, including the stored input envelope.

a job named by a webhook gets 3 attempts when its `page.json` entry omits `max_attempts`, because the sender already has its `202` and will not resend. a failed job keeps its thrown message (up to 2 KiB) and the last 16 KiB of its attempt's logs, with secret values masked; `inspect_page_job` and page health show both, and `list_page_jobs` shows the message. a failed job keeps its stored input: retry it with **Retry with same input** in page health, `retry_page_job({id})` from the page's MCP session, or `POST /api/pages/<id>/jobs/<job-id>/retry` from the shell. a retry queues a new job on the active revision and leaves the failed one unchanged; retrying the same failed job again returns that first retry instead of queueing another.

achilles serves webhooks on loopback. for external delivery, keep achilles on loopback and configure a reverse proxy with TLS that exposes only `/api/hooks/*` and sends a loopback `Host` upstream. do not expose the shell, discovery, MCP or page runtime routes.

### live page events

`window.achilles.events.subscribe(listener)` returns an unsubscribe function. the first pull in a frame replays the retained timeline, then new events arrive in order. listeners share that feed. the shell authenticates each bounded poll and keeps the bearer outside the frame. if a listener returns a promise, the frame waits for it before pulling more events. unsubscribe when the view no longer needs updates.

- `{type: "event", id, page_id, revision, kind, state, created_at, trace_id, summary, detail}` is a timeline entry. `id` is a decimal string. `revision` and `trace_id` may be null. the timeline includes events from earlier revisions, such as jobs pinned to older code.
- `{type: "reset", page_id, oldest_id}` means the cursor fell behind retention. refresh job or app state from its source of truth; the retained events follow the reset. `oldest_id` is null if no entries remain.

jobs can call `await ctx.job.progress(percent)` with an integer from 0 through 100. it writes a `kind: "job"` entry with a `progress N%` summary, subject to the same host call budget as SQL and enqueue. it does not change the job's status. queued, running, progress, and terminal events share the `trace_id` in the enqueue receipt. when a job succeeds, its queued, running and progress entries are removed, so it keeps one timeline entry; failed attempts keep all of theirs. successful route calls write no timeline entry; failed ones do. use the trace to match events to a job; use durable job or app state, not the bounded timeline, to decide what work is complete.

### page secrets

list names, not values, in `page.json`, for example `"secrets": ["API_KEY"]`. names start with `A`–`Z` and contain only uppercase letters, digits, and underscores (up to 64 characters). a route or job export receives the declared and granted values as strings in its second argument, `ctx.secrets` (for example `ctx.secrets.API_KEY`). ask the user to set values in **Page health → Secrets**; `inspect_page` only shows declared, granted, and missing names. a missing or revoked secret does not stop the page: later route and job calls still run, but that name is absent from `ctx.secrets`, and the timeline shows one `Secret unavailable: NAME` error each time the set of unavailable names changes. an invocation already running keeps its snapshot. jobs receive secrets through `ctx.secrets`, not through durable input: if input contains a granted value, achilles accepts the job but masks the exact value before storing or delivering that input.

a grant lets the page use and transmit the value. achilles redacts exact values from collected server output and logs, not split, encoded, or transformed values. a page can deliberately write a granted value to its own SQL database; `query_page_db` redacts currently stored secret values, not values deleted or replaced after the write.

## development

`AGENTS.md` lists the checks CI runs. the server is `src/achilles`, the web app is `apps/web` (react, vite, bun, and fulcrum packages built from the pin in `fulcrum.rev`), and `scripts` holds the real-zeta gate (`scripts/gate/main.ts`), the eval harness, and the dev launcher. test fixtures are synthetic.

## eval harness

see [EVALS.md](EVALS.md) for how to run one task or the suite, read the report, and add a task.

run one scripted task with `make eval TASK=record-crud`. the suite covers page data, concurrent edits, approvals, reconnects, restarts, and multi-chat behavior. use `N=2` for repeats and `MODEL=provider/model` to override the settings-resolved model. `make eval-stack` starts a retained private stack for a ux test; it prints the local achilles url, model, tool policy, and retained state path. the stack uses `--tools 'achilles__*,mcp_discover'` and never forwards api-key environment variables.

use `make stop` to stop only processes started by `make dev`.

use `make dev PORT=5297` for another port. use `ACHILLES_ZETA_DISCOVERY=/path/to/serve.json make dev` to attach to an existing zeta serve instead. the attached serve and its mcp commands must be provided by the same zeta selection; default runs use `.cache/zeta/.venv/bin/zeta`.

`ZETA_HOME` defaults to `~/.zeta`. the private serve uses this zeta home and its settings; for oauth compatibility, set `oauth_compat = true` under `[anthropic]` in `settings.toml` or set `ZETA_ANTHROPIC_OAUTH_COMPAT=1`. `make dev` backs up an existing mcp file once as `mcp.json.achilles-backup` and preserves other servers. its private discovery file defaults to `~/.local/share/achilles/run/serve.json`.
