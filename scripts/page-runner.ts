import { Console } from 'node:console';
import { once } from 'node:events';
import { dlopen, ptr, toArrayBuffer } from 'bun:ffi';

const FRAME = 2 * 1024 * 1024;
const BODY = 1024 * 1024;
const LOG = 64 * 1024;
const MESSAGE = 2048;
const revisionFile = '/run/achilles-server.mjs';
const decoder = new TextDecoder('utf-8', { fatal: true });
const encode = (value: unknown) => JSON.stringify(value);

async function* lines(stream: AsyncIterable<Uint8Array>) {
  const buf = Buffer.alloc(FRAME);
  let used = 0;
  for await (const input of stream) {
    const chunk = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
    for (let offset = 0; offset < chunk.length;) {
      const end = chunk.indexOf(10, offset);
      const count = (end < 0 ? chunk.length : end) - offset;
      if (used + count >= FRAME) throw Error('frame');
      chunk.copy(buf, used, offset, offset + count);
      used += count;
      if (end < 0) break;
      const frame = JSON.parse(decoder.decode(buf.subarray(0, used)));
      buf.fill(0, 0, used);
      yield frame;
      used = 0;
      offset = end + 1;
    }
  }
  if (used) throw Error('frame');
}

// Invoked only in production Docker. Never load a page in the supervisor process.
async function child() {
  globalThis.console = new Console(process.stderr);
  const requests = lines(process.stdin);
  const { value: { name, input, context } } = await requests.next();
  await requests.return(undefined);
  let pending: ((value: any) => void) | undefined;
  if (context.sql || context.jobs) process.on('message', value => pending?.(value));
  let queue = Promise.resolve();
  function request(operations: object) {
    const response = queue.then(() => new Promise<any>(resolve => {
      pending = resolve;
      process.send!({ operations });
    }));
    queue = response.then(() => {}, () => {});
    return response.then(value => {
      if (value.error) throw Object.assign(new Error(value.error), { code: value.error, statementIndex: value.statement_index });
      return value.results;
    });
  }
  const { sql: grant, jobs, job, ...identity } = context;
  const ctx = {
    ...identity, log: (...args: unknown[]) => console.log(...args),
    ...(jobs ? {
      enqueueJob: (name: string, input: unknown = null, options: { idempotencyKey?: string } = {}) =>
        request({ enqueue_job: { name, input, idempotency_key: options.idempotencyKey } }),
    } : {}),
    ...(job ? { job: { ...job, progress: (percent: number) => request({ job_progress: percent }) } } : {}),
    ...(grant ? {
      sql: async (sql: string, parameters: unknown[] = []) => (await request({ statements: [{ sql, parameters }] }))[0],
      transaction: (statements: object[]) => request({ statements, transaction: true }),
    } : {}),
  };
  let result;
  try {
    const exports = await import(revisionFile);
    result = typeof exports[name] === 'function'
      ? { value: (await exports[name](input, ctx)) ?? null }
      : { error: 'export_not_found' };
  } catch (thrown: any) {
    // The stack goes to the attempt's logs; the bounded message travels with the error code.
    let message = '';
    try { message = String(thrown?.message ?? thrown).slice(0, MESSAGE); } catch { /* unprintable */ }
    let stack = message;
    try { stack = String(thrown?.stack ?? message); } catch { /* unprintable */ }
    await new Promise<void>(resolve => process.stderr.write(stack + '\n', () => resolve()));
    result = message ? { error: 'handler_failed', message } : { error: 'handler_failed' };
  }
  await queue;
  let wire;
  try {
    wire = encode(result);
  } catch {
    wire = encode({ error: 'handler_failed' });
  }
  if (Buffer.byteLength(wire) > BODY) wire = encode({ error: 'result_too_large' });
  await new Promise<void>((resolve, reject) => {
    process.stdout.write(wire + '\n', error => error ? reject(error) : resolve());
  });
  process.exit(0);
}

function processGuard() {
  const { symbols: libc } = dlopen('libc.so.6', {
    prctl: { args: ['i32', 'u64', 'u64', 'u64', 'u64'], returns: 'i32' },
    waitpid: { args: ['i32', 'ptr', 'i32'], returns: 'i32' },
    __errno_location: { args: [], returns: 'ptr' },
  });
  // Same uid, so hide this process's control FDs and adopt any detached descendants.
  if (libc.prctl(4, 0, 0, 0, 0) || libc.prctl(36, 1, 0, 0, 0)) throw Error('prctl');
  const errno = new Int32Array(toArrayBuffer(libc.__errno_location(), 0, 4));
  const status = new Int32Array(1);
  return () => {
    let pid: number;
    do { pid = libc.waitpid(-1, ptr(status), 1); } while (pid > 0);
    // If any child remains (even a double fork), discard the whole container.
    if (pid !== -1 || errno[0] !== 10) process.exit(70); // ECHILD
  };
}

async function collect(stream: ReadableStream<Uint8Array>, limit: number, overflow: () => void) {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > limit) {
      overflow();
      break;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function invoke(frame, drained: () => void, abort: AbortSignal, capability: (operations: unknown) => Promise<any>) {
  const proc = Bun.spawn([process.execPath, import.meta.path, '--child'], {
    cwd: '/tmp', env: { HOME: '/tmp', PATH: '/usr/local/bin:/usr/bin:/bin' },
    stdin: new Blob([encode({ name: frame.name, input: frame.input, context: {
      pageId: frame.page, revision: frame.revision, traceId: frame.trace, sql: frame.sql,
      jobs: frame.jobs, job: frame.job, secrets: frame.secrets ?? {},
    } }) + '\n']),
    stdout: 'pipe', stderr: 'pipe',
    ...(frame.sql || frame.jobs ? { serialization: 'json' as const, ipc: (message, child) => {
      if (!message || Object.keys(message).length !== 1 || !Object.hasOwn(message, 'operations')) return stop('handler_protocol');
      if (Buffer.byteLength(encode(message.operations)) > BODY) {
        child.send({ error: 'sql_invalid' });
        return;
      }
      if (inFlight) return stop('handler_protocol');
      inFlight = capability(message.operations).then(result => {
        inFlight = undefined;
        if (!exited) child.send(result);
      });
      void inFlight.catch(() => process.exit(70));
    } } : {}),
  });
  let inFlight: Promise<void> | undefined;
  let exited = false;
  delete frame.secrets;
  let error: string | undefined;
  function stop(code: string) {
    error ??= code;
    proc.kill(9);
  }
  const cancel = () => stop('handler_exit');
  abort.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(() => stop('handler_timeout'), frame.timeout_ms);
  const out = collect(proc.stdout, BODY, () => stop('result_too_large'));
  let logOverflow = false;
  const err = collect(proc.stderr, LOG, () => {
    logOverflow = true;
    stop('handler_log_overflow');
  });
  try {
    const code = await proc.exited;
    exited = true;
    drained();
    await inFlight;
    const [data, logs] = await Promise.all([out, err]);
    const detail = frame.trace ? { logs: logOverflow ? '' : logs.toString("utf8") } : {};
    if (error) return { error, ...detail };
    if (code === 137 || proc.signalCode === 'SIGKILL') process.exit(70);
    if (code !== 0) return { error: 'handler_exit', ...detail };
    try {
      const result = JSON.parse(decoder.decode(data));
      if (result && Object.keys(result).length === 1) {
        if (Object.hasOwn(result, 'value')) return { value: result.value, ...detail };
        if (['export_not_found', 'handler_failed', 'result_too_large'].includes(result.error)) {
          return { error: result.error, ...detail };
        }
      }
      if (result && Object.keys(result).length === 2 && result.error === 'handler_failed'
          && typeof result.message === 'string' && result.message.length <= MESSAGE) {
        return { error: result.error, message: result.message, ...detail };
      }
    } catch { /* invalid child response */ }
    return { error: 'handler_protocol', ...detail };
  } finally {
    clearTimeout(timer);
    abort.removeEventListener('abort', cancel);
  }
}

async function send(frame: object) {
  const wire = encode({ v: 1, ...frame }) + '\n';
  if (Buffer.byteLength(wire) > FRAME) process.exit(70);
  if (!process.stdout.write(wire)) await once(process.stdout, 'drain');
}

const digest = /^[a-f0-9]{64}$/;
async function supervisor() {
  const drained = processGuard();
  let active: Promise<void> | undefined;
  const abort = new AbortController();
  let reply: { seq: number, resolve: (value: unknown) => void } | undefined;
  let heartbeating = false;
  await send({ kind: 'ready' });
  const heartbeat = setInterval(async () => {
    if (heartbeating) return;
    heartbeating = true;
    try { await send({ kind: 'heartbeat' }); } catch { process.exit(70); }
    heartbeating = false;
  }, 15_000);
  try {
    for await (const f of lines(process.stdin)) {
      if (active && f?.v === 1 && f.kind === 'capability_result' && reply && f.seq === reply.seq) {
        const { resolve } = reply;
        reply = undefined;
        resolve(f.result);
        continue;
      }
      if (active || f?.v !== 1 || f.kind !== 'invoke' || Object.keys(f).length !== 9 + Number(Object.hasOwn(f, 'trace')) + Number(Object.hasOwn(f, 'sql')) + Number(Object.hasOwn(f, 'jobs')) + Number(Object.hasOwn(f, 'job')) + Number(Object.hasOwn(f, 'secrets'))
          || (Object.hasOwn(f, 'sql') && f.sql !== true)
          || (Object.hasOwn(f, 'jobs') && f.jobs !== true)
          || (Object.hasOwn(f, 'job') && (f.jobs !== true || !f.job || Object.keys(f.job).length !== 3
            || typeof f.job.id !== 'string' || !/^[a-f0-9]{32}$/.test(f.job.id)
            || typeof f.job.name !== 'string' || !/^[A-Za-z][\w-]{0,63}$/.test(f.job.name)
            || !Number.isSafeInteger(f.job.attempt) || f.job.attempt < 1 || f.job.attempt > 10))
          || (Object.hasOwn(f, 'trace') && (typeof f.trace !== 'string' || !/^[a-f0-9]{32}$/.test(f.trace)))
          || (Object.hasOwn(f, 'secrets') && (
            !f.secrets || typeof f.secrets !== 'object' || Array.isArray(f.secrets)
            || Object.keys(f.secrets).length > 32
            || Object.entries(f.secrets).some(([name, value]) => !/^[A-Z][A-Z0-9_]{0,63}$/.test(name)
              || typeof value !== 'string' || !value || Buffer.byteLength(value) > 4096)
          ))
          || !/^[a-z0-9_-]{1,64}$/.test(f.page)
          || !Number.isSafeInteger(f.revision) || f.revision < 1
          || typeof f.token !== 'string' || !digest.test(f.token)
          || typeof f.id !== 'string' || !/^[a-f0-9]{32}$/.test(f.id)
          || typeof f.name !== 'string' || !/^[A-Za-z_$][\w$]{0,127}$/.test(f.name)
          || !Object.hasOwn(f, 'input') || Buffer.byteLength(encode(f.input)) > BODY
          || !Number.isSafeInteger(f.timeout_ms) || f.timeout_ms < 1 || f.timeout_ms > (f.job ? 900_000 : 30_000)) {
        process.exit(70);
      }
      active = (async () => {
        let seq = 0;
        const result = await invoke(f, drained, abort.signal, async operations => {
          if (abort.signal.aborted) return { error: 'invocation_stopped' };
          const result = new Promise(resolve => { reply = { seq: ++seq, resolve }; });
          await send({ kind: 'capability', id: f.id, token: f.token, page: f.page,
            revision: f.revision, seq, operations });
          return result;
        });
        active = undefined;
        if (!abort.signal.aborted) await send({ kind: 'result', id: f.id, token: f.token, page: f.page,
          revision: f.revision, ...result });
      })().catch(() => process.exit(70));
    }
  } finally {
    clearInterval(heartbeat);
    abort.abort();
    reply?.resolve({ error: 'invocation_stopped' });
    await active;
  }
}

try {
  if (process.argv[2] === '--child') await child();
  else await supervisor();
} catch {
  process.exit(70);
}
