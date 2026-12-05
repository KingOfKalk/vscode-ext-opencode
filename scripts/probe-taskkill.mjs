// Temporary probe for issue #144 (removed before review): does `taskkill /PID <p> /T /F` end a
// process that names <p> as its parent but was created before <p>, because its real parent had
// that PID earlier? Windows only.
//
// Each round:
// 1. A (node) starts O (`ping -n 3600`, detached, so it outlives A) and exits: O keeps A's PID as
//    its parent PID.
// 2. New `cmd.exe /k` processes are started (and killed by handle) until one, P, gets A's PID.
//    "deep" rounds: a root P (node) starts the candidates itself, so the reused PID belongs to P's
//    real child Q (detached: not in P's job object, only taskkill can end it), with O below Q.
// 3. "control" rounds: P starts a real child (`start /b ping`), created after P.
// 4. Safety gate: every process naming P's (or Q's) PID as parent is O, Q, or created after its
//    parent. Otherwise the round is skipped: a runner process with a stale parent PID must never
//    be put at risk.
// 5. `taskkill /PID P /T /F`, then the process list again: is O alive? Are P, Q and the real
//    children gone?
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

if (process.platform !== 'win32') throw new Error('Windows only');

const ROUNDS = Number(process.env.PROBE_ROUNDS ?? 12);
const MAX_SPAWNS = 30_000;
const deadline = Date.now() + 14 * 60_000;

const CIM =
  '[Console]::OutputEncoding = [Text.Encoding]::UTF8; ' +
  'Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, ' +
  "@{ n = 'Created'; e = { if ($_.CreationDate) { $_.CreationDate.ToFileTimeUtc().ToString() } } } | " +
  'ConvertTo-Json -Compress';

function processes() {
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', CIM], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  const parsed = JSON.parse(out);
  return (Array.isArray(parsed) ? parsed : [parsed]).map((e) => ({
    pid: e.ProcessId,
    ppid: e.ParentProcessId,
    name: e.Name,
    created: e.Created ? BigInt(e.Created) : undefined,
  }));
}

const fmt = (p) =>
  p ? `${p.pid} ${p.name} (parent ${p.ppid}, created ${String(p.created)})` : '(not found)';
const same = (list, p) => p && list.find((e) => e.pid === p.pid && e.created === p.created);

const results = [];
const log = (line) => {
  console.log(line);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`);
};

async function startOrphan() {
  const code =
    "const c = require('node:child_process').spawn('ping', ['-n', '3600', '127.0.0.1'], " +
    "{ detached: true, stdio: 'ignore', windowsHide: true }); console.log(c.pid); c.unref();";
  const a = spawn(process.execPath, ['-e', code], {
    stdio: ['ignore', 'pipe', 'inherit'],
    windowsHide: true,
  });
  let out = '';
  a.stdout.on('data', (d) => (out += d));
  await once(a, 'close');
  return { aPid: a.pid, oPid: Number(out.trim()) };
}

async function candidate(aPid) {
  for (let n = 1; n <= MAX_SPAWNS && Date.now() < deadline; n++) {
    const c = spawn('cmd.exe', ['/d', '/q', '/k'], {
      stdio: ['pipe', 'ignore', 'ignore'],
      windowsHide: true,
    });
    c.stdin.on('error', () => undefined);
    c.on('error', () => undefined);
    if (c.pid === aPid) return { p: c, spawns: n };
    c.kill();
    if (c.exitCode === null && c.signalCode === null) await once(c, 'exit');
  }
  return { p: undefined, spawns: MAX_SPAWNS };
}

const HELPER =
  "const { spawn } = require('node:child_process'); const { once } = require('node:events');" +
  'const t = Number(process.argv[1]); (async () => { for (let n = 1; n <= 30000; n++) {' +
  "const c = spawn('cmd.exe', ['/d', '/q', '/k'], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true, detached: true });" +
  "c.on('error', () => {}); c.stdin.on('error', () => {});" +
  "if (c.pid === t) { console.log('hit ' + c.pid + ' ' + n); setInterval(() => {}, 1e9); return; }" +
  "c.kill(); if (c.exitCode === null && c.signalCode === null) await once(c, 'exit'); }" +
  "console.log('miss'); process.exit(0); })();";

async function deepCandidate(aPid) {
  const r = spawn(process.execPath, ['-e', HELPER, String(aPid)], {
    stdio: ['ignore', 'pipe', 'inherit'],
    windowsHide: true,
  });
  r.on('error', () => undefined);
  const line = await Promise.race([
    once(r.stdout, 'data').then(([d]) => String(d).trim()),
    sleep(Math.max(0, deadline - Date.now())).then(() => 'miss'),
  ]);
  const match = /^hit (\d+) (\d+)/.exec(line);
  if (!match) {
    r.kill();
    return { p: undefined, spawns: MAX_SPAWNS };
  }
  return { p: r, q: Number(match[1]), spawns: Number(match[2]) };
}

const MODES = ['control', 'none', 'deep'];
const orphans = [];
try {
  for (let round = 0; round < ROUNDS && Date.now() < deadline; round++) {
    const mode = MODES[round % MODES.length];
    const { aPid, oPid } = await startOrphan();
    const started = Date.now();
    const { p, q, spawns } = mode === 'deep' ? await deepCandidate(aPid) : await candidate(aPid);
    const ms = Date.now() - started;
    let list = processes();
    const o = list.find((e) => e.pid === oPid);
    if (o) orphans.push(o);
    if (!p) {
      log(`- round ${round} (${mode}): PID ${aPid} not reused after ${spawns} spawns, ${ms} ms`);
      continue;
    }
    if (mode === 'control') {
      p.stdin.write('start "" /b ping -n 3600 127.0.0.1\r\n');
      await sleep(1500);
      list = processes();
    }
    const pInfo = list.find((e) => e.pid === p.pid);
    const qInfo = q === undefined ? undefined : list.find((e) => e.pid === q);
    const realChildren = [];
    const foreign = [];
    for (const parent of [pInfo, qInfo].filter(Boolean)) {
      for (const e of list.filter((x) => x.ppid === parent.pid && x.pid !== parent.pid)) {
        if (e.pid === oPid || e === qInfo) continue;
        if (parent.created !== undefined && e.created >= parent.created) realChildren.push(e);
        else foreign.push(e);
      }
    }
    const oInfo = list.find((e) => e.pid === oPid);
    const reused = qInfo ?? pInfo;
    const shapeOk =
      pInfo &&
      (mode !== 'deep' || (qInfo && qInfo.ppid === pInfo.pid && qInfo.created >= pInfo.created)) &&
      oInfo &&
      oInfo.ppid === reused.pid &&
      oInfo.created < reused.created &&
      foreign.length === 0;
    if (!shapeOk) {
      log(
        `- round ${round} (${mode}): skipped, shape not as planned. P ${fmt(pInfo)}; Q ${fmt(qInfo)}; ` +
          `O ${fmt(oInfo)}; foreign: ${foreign.map(fmt).join('; ') || 'none'}`,
      );
      p.kill();
      if (qInfo) execFileSync('taskkill', ['/PID', String(qInfo.pid), '/F']);
      continue;
    }
    let taskkill;
    try {
      taskkill = execFileSync('taskkill', ['/PID', String(p.pid), '/T', '/F'], {
        encoding: 'utf8',
        windowsHide: true,
      }).trim();
    } catch (error) {
      taskkill = `exit ${String(error.status)}: ${String(error.stdout).trim()} ${String(error.stderr).trim()}`;
    }
    await sleep(1000);
    const after = processes();
    const tree = [...(qInfo ? [qInfo] : []), ...realChildren];
    const result = {
      round,
      mode,
      spawnsUntilReuse: spawns,
      msUntilReuse: ms,
      p: fmt(pInfo),
      ...(qInfo ? { q: fmt(qInfo) } : {}),
      o: fmt(oInfo),
      realChildren: realChildren.map(fmt),
      taskkill: taskkill.replaceAll(/\s+/g, ' '),
      pAlive: Boolean(same(after, pInfo)),
      oAlive: Boolean(same(after, oInfo)),
      treeAlive: tree.filter((e) => same(after, e)).map(fmt),
    };
    results.push(result);
    log(`- round ${round} (${mode}): \`${JSON.stringify(result)}\``);
    for (const e of tree) if (same(after, e)) execFileSync('taskkill', ['/PID', String(e.pid), '/F']);
  }
} finally {
  // O processes, by PID only while the list shows the same process.
  const now = processes();
  for (const o of orphans) {
    if (same(now, o)) {
      try {
        execFileSync('taskkill', ['/PID', String(o.pid), '/F'], { windowsHide: true });
      } catch {
        // Gone.
      }
    }
  }
}

const spared = results.filter((r) => r.oAlive && !r.pAlive && r.treeAlive.length === 0);
log(
  `\n**${String(spared.length)} of ${String(results.length)} conclusive rounds: taskkill /T ended ` +
    'P and its real tree and left the older process O alive.**',
);
if (results.length === 0) process.exit(1);
