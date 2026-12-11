import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const exec = promisify(execFile);
const pointer = process.argv[2];
const phases = [];
const source = '/Applications/Taskdesk.app/Contents/MacOS/Taskdesk';
const results = path.join(process.env.RUNNER_TEMP, 'taskdesk-1538');
mkdirSync(results, { recursive: true });
const predicate = 'process != "log" AND (eventMessage CONTAINS[c] "SystemPolicyAppBundles" OR eventMessage CONTAINS[c] "prevented from modifying")';
let child, helperProcess, server, stream, streamText = '', taskdeskOutput = '';
let browserReady = false, requestPanel = false, panelReply = null, pollCount = 0;
const nativeHelper = '/Applications/Taskdesk.app/Contents/Resources/app/electron/taskdesk-allow';

async function mark(label) {
  const time = Date.now();
  phases.push({ label, time });
  console.log(new Date(time).toISOString(), label);
}
async function until(check, message, timeout = 14000) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try {
      const answer = await check();
      if (answer) return answer;
    } catch (e) { last = e.message; }
    await delay(180);
  }
  throw new Error(message + (last ? ' (' + last + ')' : ''));
}
async function snap() {
  return JSON.parse((await exec(pointer, ['snapshot'], { timeout: 8000 })).stdout);
}
function relevant(state) {
  return {
    trusted: state.axTrusted, eventPosting: state.postAllowed, settingsFrontmost: state.settingsFrontmost,
    settings: state.windows.filter(window => window.level === 0 && /Settings/i.test(window.owner)),
    helper: state.windows.filter(window => /taskdesk-allow|Taskdesk/i.test(window.owner) && Math.abs(window.rect[2] - 300) <= 2 && Math.abs(window.rect[3] - 150) <= 2),
    candidates: state.nodes.filter(node => node.rect.length >= 4).slice(0, 20),
    driverListed: state.nodes.some(node => /cua ?driver/i.test(node.label)),
  };
}
const move = (kind, from, to) => exec(pointer, [kind, ...from, ...to].map(String), { timeout: 8000 });
function overlaps(rect, pos) {
  return pos[0] >= rect[0] && pos[0] < rect[0] + rect[2] && pos[1] >= rect[1] && pos[1] < rect[1] + rect[3];
}
async function listViolationWindow() {
  const out = await exec('/usr/bin/sudo', ['/usr/bin/log','show','--last','90s','--info','--debug','--style','ndjson','--predicate',predicate], {
    timeout: 45000, maxBuffer: 4 * 1024 * 1024,
  });
  return out.stdout;
}
function summarize(raw) {
  const summary = [];
  for (const line of raw.split('\n')) {
    let item;
    try { item = JSON.parse(line); } catch { continue; }
    const time = Date.parse(item.timestamp);
    if (!Number.isFinite(time) || time < (phases[0]?.time ?? Infinity)) continue;
    const phase = phases.findLast(entry => entry.time <= time)?.label;
    const message = item.eventMessage ?? '';
    if (summary.some(row => row.phase === phase && row.message === message && row.time === item.timestamp)) continue;
    summary.push({ phase, time: item.timestamp, process: String(item.processImagePath || '').split('/').at(-1), message });
  }
  console.log('App Management records by phase:', JSON.stringify(summary, null, 2));
}
try {
  stream = spawn('/usr/bin/sudo', ['/usr/bin/log','stream','--level','debug','--style','ndjson','--predicate',predicate], { stdio: ['ignore','pipe','pipe'] });
  stream.stdout.on('data', d => { streamText += d; });
  stream.stderr.on('data', d => { if (streamText.length < 1000) console.log(String(d).trim()); });
  server = createServer((req, res) => {
    if (req.url === '/api/version') return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ mode:'mac', version:'0.5.139' }));

    if (req.url === '/probe-command') {
      browserReady = true;
      pollCount++;
      return res.writeHead(200, { 'content-type': 'application/json', 'cache-control':'no-store' }).end(JSON.stringify(requestPanel));
    }
    if (req.url === '/probe-invoked') { console.log('Renderer reached permission invocation'); return res.writeHead(204).end(); }
    if (req.url?.startsWith('/probe-reply?')) {
      panelReply = new URL(req.url, 'http://localhost').searchParams.get('value');
      return res.writeHead(204).end();
    }
    res.writeHead(200, { 'content-type':'text/html' }).end(`<!doctype html>
      <html data-live="1"><title>Taskdesk 1538 fixture</title><main>Permission panel trace</main>
      <script>
        async function probe() {
          try {
            const command = await (await fetch('/probe-command')).json();
            if (!command) { setTimeout(probe, 200); return; }
            let result;
            await fetch('/probe-invoked');
            try { result = await window.taskdeskApp.askPermission('cua'); }
            catch (error) { result = String(error); }
            await fetch('/probe-reply?value=' + encodeURIComponent(result));
          } catch (error) {
            setTimeout(probe, 250);
          }
        }
        probe();
      </script></html>`);
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  await mark('desktop baseline, panel closed');
  child = spawn(source, [`--user-data-dir=${path.join(results, 'profile')}`], {
    env: { ...process.env, TASKDESK_URL: url, TASKDESK_LOCAL_SERVICE:'0', TASKDESK_CUA_UPDATE:'0', CUA_DRIVER_RS_TELEMETRY_ENABLED:'0', DO_NOT_TRACK:'1' },
    stdio: ['ignore','pipe','pipe'],
  });
  for (const s of [child.stdout, child.stderr]) s.on('data', d => { taskdeskOutput += d; });
  await until(() => browserReady, 'Signed Taskdesk did not run the localhost fixture', 20000);

  await mark('warming up System Settings before starting the helper');
  await exec('/usr/bin/open', ['/System/Applications/System Settings.app'], { timeout: 12000 });
  let warmSnapshot;
  await until(async () => {
    warmSnapshot = await snap();
    return relevant(warmSnapshot).settings.length;
  }, 'System Settings never produced a visible window on the hosted runner', 65000).catch(error => {
    console.log('System Settings warm-up snapshot:', JSON.stringify(warmSnapshot));
    throw error;
  });
  await mark('idle permission panel');
  requestPanel = true;

  let route = 'Taskdesk IPC';
  try {
    const response = await until(() => panelReply, 'Signed Taskdesk did not acknowledge permission IPC', 5500);
    if (response !== 'true') throw new Error('Taskdesk did not start its Cua Driver helper: ' + response);
  } catch (error) {
    console.error(error.message, 'fixture polls:', pollCount);
    const alreadyRunning = (await exec('/usr/bin/pgrep', ['-fl','taskdesk-allow']).catch(() => ({ stdout:'' }))).stdout.trim();
    if (alreadyRunning) {
      console.log('Taskdesk helper is already running:', alreadyRunning);
    } else {
      route = 'signed helper launched directly (different parent attribution)';
      await mark('idle permission panel, direct helper fallback');
      helperProcess = spawn(nativeHelper, ['--steps','accessibility,screenRecording','--app','/Applications/CuaDriver.app',
        '--name','Cua Driver','--cua','/Applications/CuaDriver.app/Contents/MacOS/cua-driver'],
        { stdio:['ignore','pipe','pipe'] });
      helperProcess.on('error', error => { taskdeskOutput += '[allow] ' + error.message + '\\n'; });
      for (const s of [helperProcess.stdout, helperProcess.stderr]) s.on('data', d => { taskdeskOutput += '[allow] ' + d; });
    }
  }
  console.log('Permission helper launch route:', route);
  const workers = await exec('/usr/bin/pgrep', ['-fl','taskdesk-allow|cua-driver']).catch(() => ({ stdout:'' }));
  console.log('Permission helpers:', workers.stdout.trim());
  await mark('launching the Accessibility pane through LaunchServices');
  await exec('/usr/bin/open', ['-a','/System/Applications/System Settings.app','x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility'], { timeout: 12000 });
  await mark('waiting for the idle drag panel');
  let lastSnapshot;
  const visible = await until(async () => {
    lastSnapshot = await snap();
    const state = relevant(lastSnapshot);
    return state.settingsFrontmost && state.settings.length && state.helper.length && state;
  }, 'System Settings or the permission panel was not visible', 23000).catch(error => {
    console.log('Last native snapshot:', JSON.stringify(lastSnapshot));
    throw error;
  });
  console.log('Idle panel:', JSON.stringify(visible));
  if (!visible.eventPosting) throw new Error('Runner cannot send native input');
  await delay(11500);
  const before = relevant(await snap());
  const frame = before.helper[0].rect;
  const from = [frame[0] + 50, frame[1] + 52];
  const cancelAt = [from[0] + 85, from[1] + 12];
  await mark('drag started and held inside helper');
  await move('start', from, cancelAt);
  await delay(4200);
  await mark('cancelled drag with Escape');
  await move('cancel', from, cancelAt);
  await delay(2800);
  const afterCancel = relevant(await snap());
  console.log('After cancellation:', JSON.stringify(afterCancel));
  const window = afterCancel.settings[0]?.rect;
  const helper = afterCancel.helper[0]?.rect;
  if (!window || !helper || !afterCancel.settingsFrontmost) throw new Error('Settings or helper disappeared after cancellation');
  const start = [helper[0] + 50, helper[1] + 52];
  const scrollAreas = afterCancel.candidates
    .filter(node => ['AXTable','AXList','AXScrollArea'].includes(node.role) && node.rect[0] >= window[0] + window[2] * 0.21 && node.rect[2] > 170 && node.rect[3] > 50)
    .sort((a,b) => a.rect[2]*a.rect[3] - b.rect[2]*b.rect[3]);
  const list = scrollAreas[0]?.rect;
  const dest = list ? [list[0] + list[2]*0.62, list[1] + list[3]*0.38] : [window[0] + window[2]*0.72, window[1] + window[3]*0.38];
  if (overlaps(helper, dest) || !overlaps(window, dest)) throw new Error('The intended drop point does not belong to System Settings content');
  console.log('Drop geometry:', JSON.stringify({ start, dest, list, window, helper }));
  await mark('drag over System Settings, button held');
  await move('start', start, dest);
  await delay(3600);
  await mark('mouse released over System Settings');
  await move('drop', start, dest);
  await delay(4800);
  const afterDrop = relevant(await snap());
  console.log('After drop:', JSON.stringify(afterDrop));
  console.log('Drop verified in the Settings accessibility tree:', !afterCancel.driverListed && afterDrop.driverListed);
  if (!afterCancel.driverListed && afterDrop.driverListed) console.log('Cua Driver was added during the drop phase.');
  else process.exitCode = 2;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await mark('trace finished');
  await delay(800);
  stream?.kill('SIGTERM');
  let historical = '';
  try { historical = await listViolationWindow(); } catch (e) { console.error('Could not read persisted unified log:', e.message); }
  writeFileSync(path.join(results,'unified-log.ndjson'), streamText + '\n' + historical);
  summarize(streamText + '\n' + historical);
  writeFileSync(path.join(results,'phases.json'), JSON.stringify(phases,null,2));
  console.log('Captured raw log lines:', streamText.split('\n').length, historical.split('\n').length);
  console.log('Helper activity:', taskdeskOutput.split('\n').slice(-35).join('\n'));
  helperProcess?.kill('SIGTERM');
  child?.kill('SIGTERM');
  if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  setTimeout(() => process.exit(process.exitCode || 0), 300).unref();
}
