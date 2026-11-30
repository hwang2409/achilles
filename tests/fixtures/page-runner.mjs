import { existsSync, readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { lookup } from 'node:dns/promises';

export const identity = input => ({ pid: process.pid, ppid: process.ppid, input });
export const stall = () => Bun.sleep(60_000);
export const exit = () => process.exit(42);
export const overflow = () => 'x'.repeat(1_100_000);
export const logOverflow = async () => {
  process.stderr.write('x'.repeat(70_000));
  await Bun.sleep(60_000);
};
export const badResponse = () => { process.stdout.write('not a frame\n'); return null; };
export const killSupervisor = () => { process.kill(process.ppid, 'SIGKILL'); return Bun.sleep(60_000); };
export const orphan = () => {
  spawn('/bin/sleep', ['60'], { detached: true, stdio: 'ignore' }).unref();
  return null;
};
export const oom = () => {
  const keep = [];
  for (;;) keep.push(Buffer.alloc(16 * 1024 * 1024, 42));
};
export const listener = async () => {
  const server = Bun.serve({ hostname: '0.0.0.0', port: 32801, fetch: () => new Response('peer') });
  await Bun.sleep(25_000);
  server.stop();
};

async function request(url, headers) {
  try {
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(1200), redirect: 'error' });
    return `reachable:${response.status}`;
  } catch {
    return 'unreachable';
  }
}
export async function isolation({ port, origin, peer, fixture, paths }) {
  // Derive bridge gateway from the kernel route instead of probing unrelated host ports.
  const route = readFileSync('/proc/net/route', 'utf8').split('\n').map(l => l.trim().split(/\s+/));
  const hex = route.find(l => l[1] === '00000000')[2];
  const gateway = Buffer.from(hex, 'hex').reverse().join('.');
  const headers = { host: `127.0.0.1:${port}`, origin, 'sec-fetch-site': 'same-origin',
    'sec-fetch-dest': 'script', 'x-achilles-shell': 'synthetic-guess' };
  const lima = await lookup('host.lima.internal', { all: true }).catch(() => []);
  const hosts = ['127.0.0.1', 'host.docker.internal', 'host.lima.internal', gateway,
    ...lima.filter(a => a.family === 4).map(a => a.address)];
  const probes = hosts.flatMap(host => [
    [`${host}/sentinel`, `http://${host}:${port}/test-loopback`],
    [`${host}/discovery`, `http://${host}:${port}/api/zeta/discovery`, headers],
  ]);
  probes.push(['peer', peer], ['vm-published', fixture], ['benchmark-net', 'http://198.18.0.1']);
  const network = Object.fromEntries(await Promise.all(probes.map(async ([key, url, headers]) =>
    [key, await request(url, headers)])));
  const files = Object.fromEntries([...paths, '/var/run/docker.sock', '/run/docker.sock',
    `/proc/${process.ppid}/fd/0`, `/proc/${process.ppid}/fd/1`,
  ].map(path => [path, existsSync(path)]));
  const status = readFileSync('/proc/self/status', 'utf8');
  return { positive: await request('https://example.com/'), network, files,
    caps: status.match(/^Cap(?:Inh|Prm|Eff|Bnd|Amb):\s+([a-f0-9]+)$/gm),
    noNewPrivs: /^NoNewPrivs:\s+1$/m.test(status) };
}
