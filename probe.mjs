import { spawn, execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { appendFileSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { startTaskdesk } from './scripts/design-audit.mjs';

const electron = createRequire(import.meta.url)('electron');
const nativeClick = process.argv[2];
const exec = promisify(execFile);
const account = 'probe@example.invalid';
const fixture = `
history.replaceState(history.state, '', '/#/settings/accounts');
window.issue1438 = { events: [], loginRequests: 0 };
for (const type of ['pointerdown', 'mousedown', 'mouseup', 'click']) {
  addEventListener(type, event => {
    const button = event.target.closest?.('button');
    window.issue1438.events.push({ type, trusted: event.isTrusted, label: button?.textContent.trim(), x: event.clientX, y: event.clientY });
  }, true);
}
const realFetch = window.fetch.bind(window);
window.fetch = (resource, options) => {
  const url = new URL(resource instanceof Request ? resource.url : resource, location.href);
  if (url.origin === location.origin) {
    if (url.pathname === '/api/me') return realFetch(resource, options).then(async response => Response.json({ ...await response.json(), multiplayer: false }));
    if (url.pathname === '/api/accounts') return Promise.resolve(Response.json([{ n: 1, email: '${account}', org: '', plan: '', active: false, expired: true, usage: null, token: false }]));
    if (url.pathname === '/api/accounts/login') {
      window.issue1438.loginRequests++;
      return Promise.resolve(Response.json({ error: 'Synthetic sign-in stopped after recording the request' }, { status: 503 }));
    }
  }
  return realFetch(resource, options);
};
`;
const asset = readdirSync('dist/assets').find(name => /^index-.*\.js$/.test(name));
if (!asset) throw new Error('Built app entry missing');
const assetPath = 'dist/assets/' + asset;
writeFileSync(assetPath, fixture + '\n' + readFileSync(assetPath, 'utf8'));
const desktopEntry = 'electron/main.cjs';
const desktopSource = readFileSync(desktopEntry, 'utf8');
const normalShow = "win.once('ready-to-show', () => {\n    win.setBounds(startBounds());\n    win.show();";
if (!desktopSource.includes(normalShow)) throw new Error('Startup window hook changed');
writeFileSync(desktopEntry, desktopSource.replace(normalShow, normalShow.replace('win.show();', 'win.showInactive();')));
appendFileSync(desktopEntry, `
app.on('browser-window-created', (_event, window) => {
  window.on('focus', () => console.log('[1438] window focused'));
  window.on('blur', () => console.log('[1438] window blurred'));
  window.webContents.on('did-finish-load', () => console.log('[1438] did-finish-load', window.getContentBounds()));
});
ipcMain.on('window:clicked', event => {
  console.log('[1438] preload received mousedown', 'app active:', app.isActive());
});
`);

async function until(check, reason, timeout = 9500) {
  const end = Date.now() + timeout;
  let lastError;
  while (Date.now() < end) {
    try {
      const result = await check();
      if (result) return result;
    } catch (error) { lastError = error.message; }
    await delay(50);
  }
  throw new Error(reason + (lastError ? ' (' + lastError + ')' : ''));
}

async function debugPort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function run(url, action) {
  await exec('/usr/bin/open', ['-a', 'Finder']);
  const port = await debugPort();
  const child = spawn(electron, ['--remote-debugging-port=' + port, 'electron/main.cjs'], {
    env: { ...process.env, TASKDESK_URL: url, TASKDESK_LOCAL_SERVICE: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk; });
  let socket;
  try {
    const target = await until(async () => {
      const targets = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
      return targets.find(target => target.type === 'page' && target.url.startsWith(url));
    }, 'Electron did not load the settings page');
    socket = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
    await exec('/usr/bin/open', ['-a', 'Finder']);
    let id = 0;
    const pending = new Map();
    socket.onmessage = ({ data }) => {
      const message = JSON.parse(data);
      pending.get(message.id)?.(message);
    };
    async function evaluate(fn, argument) {
      const current = ++id;
      const response = await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => { pending.delete(current); reject(new Error('CDP evaluation timed out')); }, 1500);
        pending.set(current, message => { clearTimeout(timeout); pending.delete(current); resolve(message); });
        socket.send(JSON.stringify({ id: current, method: 'Runtime.evaluate', params: {
          expression: '(' + fn + ')(' + JSON.stringify(argument) + ')', returnByValue: true,
        } }));
      });
      if (response.error || response.result.exceptionDetails) throw new Error(JSON.stringify(response.error || response.result.exceptionDetails));
      return response.result.result.value;
    }
    const inactiveAt = await until(() => evaluate(() => !document.hasFocus() && { age: Math.round(performance.now()) }), 'Taskdesk never lost focus after Finder activation');
    if (action === 'Sign in again') {
      await until(() => evaluate(() => {
        const menu = document.querySelector('.pcard-menu button[aria-label*="probe@example.invalid"]');
        if (!menu) return false;
        if (menu.getAttribute('aria-expanded') === 'false') menu.click();
        return true;
      }), 'Synthetic account menu never became available');
    }
    const point = await until(() => evaluate(label => {
      const button = [...document.querySelectorAll('button')].find(button => button.textContent.trim().startsWith(label));
      if (!button || !window.issue1438 || document.hasFocus() || performance.now() < 3000) return null;
      const rect = button.getBoundingClientRect();
      const x = Math.round(rect.x + rect.width / 2), y = Math.round(rect.y + rect.height / 2);
      if (document.elementFromPoint(x, y)?.closest('button') !== button) return null;
      return { x, y, age: Math.round(performance.now()), origin: performance.timeOrigin, focused: document.hasFocus() };
    }, action), 'Target button never became hittable');
    const bounds = [...output.matchAll(/\[1438\] did-finish-load \{ x: (-?\d+), y: (-?\d+), width: (\d+), height: (\d+) \}/g)].at(-1);
    if (!bounds) throw new Error('Electron did not report native content bounds');
    const actualPID = child.pid;
    const click = await exec(nativeClick, [String(Number(bounds[1]) + point.x), String(Number(bounds[2]) + point.y), String(actualPID)]);
    console.log(action, 'confirmed unfocused at', inactiveAt.age, 'ms and clicked at', point.age, 'ms from navigation.', click.stdout.trim());
    await delay(400);
    const result = await evaluate(() => ({
      events: window.issue1438.events, loginRequests: window.issue1438.loginRequests,
      emailInput: !!document.querySelector('input[type="email"]'), origin: performance.timeOrigin,
    }));
    const preload = output.includes('[1438] preload received mousedown');
    const focusedAfter = output.includes('[1438] window focused');
    const trustedClick = result.events.some(event => event.type === 'click' && event.trusted && event.label?.startsWith(action));
    const effect = action === 'Sign in again' ? result.loginRequests === 1 : result.emailInput;
    console.log(JSON.stringify({ action, inactiveAt, before: point, preload, focusedAfter, trustedClick, effect, result }));
    if (point.age > 5000) throw new Error('Click was outside the reported 3–5 s window');
    if (!preload || !trustedClick || !effect || result.origin !== point.origin) throw new Error('Native input did not complete the expected path');
    return true;
  } catch (error) {
    console.error(action + ': ' + error.message);
    if (error.stdout) console.error(error.stdout);
    return false;
  } finally {
    console.log(output.trim());
    socket?.close();
    child.kill();
    await Promise.race([once(child, 'exit'), delay(1500)]);
  }
}

const app = await startTaskdesk();
try {
  for (const action of ['Add a Claude account', 'Sign in again']) {
    if (!await run(app.url, action)) process.exitCode = 1;
  }
} finally {
  await app.stop();
}

