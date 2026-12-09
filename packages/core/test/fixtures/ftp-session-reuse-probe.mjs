/*
 * Run by ftp-session-reuse-electron.test.ts in the desktop app's Electron binary with ELECTRON_RUN_AS_NODE=1
 * (plain Node mode: no app, no window), or in Node. Opens an FtpSession from the built core and reports, for
 * every TLS data connection, whether it offered a session and resumed it (seen on tls.connect, independently
 * of the code under test), and the outcome of a listing, an upload, a download and a second listing.
 *
 * argv[2]: JSON { core: <path of packages/core/dist/index.js>, host, port, security, user, tlsPinsFile, dir }.
 * The password comes in NAVETTE_PROBE_PASSWORD. Prints one JSON line on stdout.
 */
import tls from 'node:tls';
import { pathToFileURL } from 'node:url';

const cfg = JSON.parse(process.argv[2]);
const dataConnections = [];
const connect = tls.connect;
tls.connect = function (...args) {
  const o = args[0];
  const sock = connect.apply(this, args);
  // basic-ftp's data connections pass a `session` (possibly undefined); control connections do not.
  if (o && typeof o === 'object' && 'session' in o) {
    const seen = { offered: o.session !== undefined, reused: null, protocol: null };
    dataConnections.push(seen);
    sock.once('secureConnect', () => {
      seen.reused = sock.isSessionReused();
      seen.protocol = sock.getProtocol();
    });
  }
  return sock;
};

const { FtpSession } = await import(pathToFileURL(cfg.core).href);
const steps = {};
async function step(name, fn) {
  try {
    steps[name] = { ok: true, value: await fn() };
  } catch (err) {
    steps[name] = { ok: false, code: err?.code, message: String(err?.message ?? err) };
  }
}

let session;
await step('open', async () => {
  session = await FtpSession.open({
    host: cfg.host,
    port: cfg.port,
    username: cfg.user,
    password: process.env.NAVETTE_PROBE_PASSWORD ?? '',
    security: cfg.security,
    tlsPinsFile: cfg.tlsPinsFile,
    timeoutMs: 10_000,
  });
  return session.tls.protocol;
});
if (session) {
  const file = `${cfg.dir}/navette-reuse-probe-${process.pid}.txt`;
  await step('list', async () => (await session.list(cfg.dir)).length > 0);
  await step('upload', () => session.upload(file, [Buffer.from('session reuse probe\n')]));
  await step('download', async () => {
    const chunks = [];
    for await (const chunk of session.download(file)) chunks.push(chunk);
    return Buffer.concat(chunks).toString();
  });
  await step('list again', async () => (await session.list(cfg.dir)).some((e) => file.endsWith(`/${e.name}`)));
  await step('cleanup', () => session.unlinkMaybe(file));
  await session.end();
}

const runtime = process.versions.electron ? `electron ${process.versions.electron}` : `node ${process.version}`;
process.stdout.write(`${JSON.stringify({ runtime, steps, dataConnections })}\n`, () => process.exit(0));
