// Temporary probe for issue #144 (removed before review): does `taskkill /PID <p> /T /F` end a
// process that names <p> as its parent but was created before <p>, because its real parent had
// that PID earlier? Windows only.
//
// Each round:
// 1. A (node) starts O (`ping -n 3600`, detached, so it outlives A) and exits: O keeps A's PID as
//    its parent PID.
// 2. New `cmd.exe /k` processes are started (and killed by handle) until one, P, gets A's PID.
// 3. In "control" rounds P starts a real child Q (`start /b ping`), created after P.
// 4. Safety gate: every process naming P's PID as parent is O, or created after P. Otherwise the
//    round is skipped (a runner process with a stale parent PID must never be put at risk).
// 5. `taskkill /PID P /T /F`, then the process list again: is O alive? Are P and Q gone?
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';

if (process.platform !== 'win32') throw new Error('Windows only');

const ROUNDS = Number(process.env.PROBE_ROUNDS ?? 6);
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
const same = (list, p) => list.find((e) => e.pid === p.pid && e.created === p.created);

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

const orphans = [];
try {
  for (let round = 0; round < ROUNDS && Date.now() < deadline; round++) {
    const mode = round % 2 === 0 ? 'control' : 'none';
    const { aPid, oPid } = await startOrphan();
    const started = Date.now();
    const { p, spawns } = await candidate(aPid);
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
    const below = list.filter((e) => e.ppid === p.pid && e.pid !== p.pid);
    const realChildren = below.filter(
      (e) => e.pid !== oPid && pInfo?.created !== undefined && e.created >= pInfo.created,
    );
    const foreign = below.filter((e) => e.pid !== oPid && !realChildren.includes(e));
    const oInfo = list.find((e) => e.pid === oPid);
    const shapeOk =
      pInfo && oInfo && oInfo.ppid === p.pid && oInfo.created < pInfo.created && foreign.length === 0;
    if (!shapeOk) {
      log(
        `- round ${round} (${mode}): skipped, shape not as planned. P ${fmt(pInfo)}; O ${fmt(oInfo)}; ` +
          `foreign below P: ${foreign.map(fmt).join('; ') || 'none'}`,
      );
      p.kill();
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
    const result = {
      round,
      mode,
      spawnsUntilReuse: spawns,
      msUntilReuse: ms,
      p: fmt(pInfo),
      o: fmt(oInfo),
      realChildren: realChildren.map(fmt),
      taskkill: taskkill.replaceAll(/\s+/g, ' '),
      pAlive: Boolean(same(after, pInfo)),
      oAlive: Boolean(same(after, oInfo)),
      realChildrenAlive: realChildren.filter((e) => same(after, e)).map(fmt),
    };
    results.push(result);
    log(`- round ${round} (${mode}): \`${JSON.stringify(result)}\``);
    for (const e of realChildren) if (same(after, e)) execFileSync('taskkill', ['/PID', String(e.pid), '/F']);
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

const conclusive = results.length;
const spared = results.filter((r) => r.oAlive && !r.pAlive && r.realChildrenAlive.length === 0);
log(
  `\n**${String(spared.length)} of ${String(conclusive)} conclusive rounds: taskkill /T ended P and ` +
    'its real children and left the older process O alive.**',
);
if (conclusive === 0) process.exit(1);
