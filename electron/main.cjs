const { app, BrowserWindow, dialog, Menu, nativeImage, session, shell, Tray, utilityProcess } = require('electron');
const { join } = require('node:path');
const { createServer } = require('node:net');
const { setTimeout: delay } = require('node:timers/promises');

const APP_ORIGIN = 'http://127.0.0.1';
const APP_PARTITION = 'persist:deepai-gateway';
const SERVER_START_TIMEOUT_MS = 30_000;
const SERVER_STOP_TIMEOUT_MS = 5_000;

let service;
let serverPort;
let mainWindow;
let authWindow;
let swarmAuthWindow;
let tray;
let stopping = false;
let isQuitting = false;

app.setName('DeepAI Gateway');
app.setPath('userData', join(app.getPath('appData'), 'deepai-gateway'));

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', showMainWindow);

  app.whenReady().then(async () => {
    try {
      createTray();
      serverPort = await findAvailablePort();
      await startServer(serverPort);
      await createMainWindow();
    } catch (error) {
      dialog.showErrorBox('DeepAI Gateway could not start', error.message);
      app.quit();
    }
  });

  app.on('activate', showMainWindow);

  app.on('before-quit', (event) => {
    isQuitting = true;
    if (!service || stopping) return;
    event.preventDefault();
    stopServer().finally(() => app.quit());
  });

  app.on('will-quit', () => {
    tray?.destroy();
    tray = undefined;
    try { authWindow?.destroy(); } catch {}
    authWindow = undefined;
    try { swarmAuthWindow?.destroy(); } catch {}
    swarmAuthWindow = undefined;
  });
}

function startServer(port) {
  return new Promise((resolve, reject) => {
    const dbPath = join(app.getPath('userData'), 'data', 'gateway.db');
    service = utilityProcess.fork(join(__dirname, '..', 'src', 'server.js'), [], {
      cwd: app.getPath('userData'),
      serviceName: 'DeepAI Gateway server',
      stdio: 'pipe',
      env: {
        ...process.env,
        NODE_ENV: 'production',
        HOST: '127.0.0.1',
        PORT: String(port),
        PUBLIC_URL: `${APP_ORIGIN}:${port}`,
        DATABASE: dbPath,
        TRUST_PROXY: '0',
        COOKIE_SECURE: '0',
      },
    });

    let settled = false;
    let timer;
    const finish = (error, port) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(port);
    };

    service.stdout?.on('data', (chunk) => process.stdout.write(`[gateway] ${chunk}`));
    service.stderr?.on('data', (chunk) => process.stderr.write(`[gateway] ${chunk}`));
    service.on('message', (message) => {
      if (message?.type === 'ready' && message.port === port) finish(null, message.port);
      else if (message?.type === 'signed-in') syncSignedInSession(message);
    });
    service.once('error', (error) => finish(error));
    service.once('exit', (code) => {
      if (!stopping) finish(new Error(`The gateway server exited before it was ready (code ${code}).`));
    });

    timer = setTimeout(() => {
      finish(new Error('The gateway server did not become ready in time.'));
      service?.kill();
    }, SERVER_START_TIMEOUT_MS);
  });
}

async function createMainWindow() {
  const window = new BrowserWindow({
    width: 1440,
    height: 960,
    minWidth: 760,
    minHeight: 620,
    show: false,
    title: 'DeepAI Gateway',
    icon: join(app.getAppPath(), 'public', 'icon.png'),
    backgroundColor: '#f7f8fa',
    autoHideMenuBar: true,
    webPreferences: {
      partition: APP_PARTITION,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: true,
    },
  });
  mainWindow = window;
  window.once('ready-to-show', () => window.show());
  window.on('close', (event) => {
    if (isQuitting) return;
    event.preventDefault();
    window.hide();
  });
  window.on('closed', () => {
    if (mainWindow === window) mainWindow = undefined;
  });

  window.webContents.setWindowOpenHandler(({ url }) => {
    if (isHttpUrl(url)) {
      if (isSwarmAuthUrl(url)) {
        openSwarmAuthWindow(url).catch((error) => console.error('Could not open the account-connection window:', error));
      } else {
        openExternalReliably(url);
      }
    }
    return { action: 'deny' };
  });

  window.webContents.on('will-navigate', (event, url) => {
    if (!isAllowedNavigation(url)) {
      event.preventDefault();
      if (isHttpUrl(url)) openExternalReliably(url);
    }
  });

  await window.loadURL(`${APP_ORIGIN}:${serverPort}/`);
}

/**
 * Opens the default browser on the FIRST click. Some desktop portals answer
 * the first xdg-open while still warming up, so retry once, and if the host
 * still refuses, finish the flow inside an in-app window instead of doing
 * nothing. Any in-app auth window closes itself when DeepAI hands control
 * back to the local gateway.
 */
function openExternalReliably(url) {
  shell.openExternal(url).catch(() => {
    setTimeout(() => {
      shell.openExternal(url).catch(() => {
        openAuthFallbackWindow(url).catch((error) => {
          console.error('Could not open the sign-in page anywhere:', error);
        });
      });
    }, 700);
  });
}

async function openAuthFallbackWindow(url) {
  if (authWindow && !authWindow.isDestroyed()) {
    await authWindow.loadURL(url);
    authWindow.show();
    return;
  }
  authWindow = new BrowserWindow({
    width: 520,
    height: 820,
    title: 'DeepAI sign-in',
    autoHideMenuBar: true,
    webPreferences: {
      partition: APP_PARTITION,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  authWindow.on('closed', () => {
    authWindow = undefined;
  });
  // The flow is done once it lands back on the local gateway; syncSignedIn
  // has the session by then, so bring the dashboard forward and close this.
  authWindow.webContents.on('will-redirect', (event, target) => {
    if (isAllowedNavigation(target)) {
      event.preventDefault();
      showMainWindow();
      authWindow?.close();
    }
  });
  authWindow.webContents.on('will-navigate', (event, target) => {
    if (isAllowedNavigation(target)) {
      event.preventDefault();
      showMainWindow();
      authWindow?.close();
    }
  });
  await authWindow.loadURL(url);
}

/**
 * Swarm consent window. Uses its own persistent partition so it is
 * deliberately ISOLATED from the operator's personal DeepAI session (the
 * default browser is usually already signed in as them, which would hijack
 * the flow). Whatever account signs in here stays signed in for future
 * consent rounds, like a built-in private window.
 */
async function openSwarmAuthWindow(url) {
  if (swarmAuthWindow && !swarmAuthWindow.isDestroyed()) {
    await swarmAuthWindow.loadURL(url);
    swarmAuthWindow.show();
    return;
  }
  swarmAuthWindow = new BrowserWindow({
    width: 560,
    height: 860,
    title: 'DeepAI account connection',
    autoHideMenuBar: true,
    webPreferences: {
      partition: SWARM_AUTH_PARTITION,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  swarmAuthWindow.on('closed', () => {
    swarmAuthWindow = undefined;
  });
  const conclude = () => {
    showMainWindow();
    if (swarmAuthWindow && !swarmAuthWindow.isDestroyed()) swarmAuthWindow.close();
  };
  swarmAuthWindow.webContents.on('will-redirect', (event, target) => {
    // When DeepAI hands control back to the local gateway, the round trip is done.
    if (isAllowedNavigation(target)) {
      event.preventDefault();
      conclude();
    }
  });
  swarmAuthWindow.webContents.on('will-navigate', (event, target) => {
    if (isAllowedNavigation(target)) {
      event.preventDefault();
      conclude();
    }
  });
  await swarmAuthWindow.loadURL(url);
}

/** Finish-setup links carry this marker so they open in the isolated window. */
const SWARM_AUTH_MARKER = 'dg-swarm-auth';
const SWARM_AUTH_PARTITION = 'persist:swarm-auth';

function isSwarmAuthUrl(value) {
  try {
    const url = new URL(value);
    // The gateway's own connection-helper pages also run isolated, so the
    // swarm account's session never touches the operator partition.
    if (url.origin === `${APP_ORIGIN}:${serverPort}` && url.pathname.startsWith('/swarm-connect/')) return true;
    const host = url.hostname.replace(/^www\./, '');
    const onDeepai = host === 'deepai.org' || host === 'api.deepai.org';
    return onDeepai
      && (url.hash === `#${SWARM_AUTH_MARKER}`
        || url.searchParams.get('process') === 'connect');
  } catch {
    return false;
  }
}

function createTray() {
  const icon = nativeImage.createFromPath(join(app.getAppPath(), 'public', 'icon-32.png'));
  tray = new Tray(icon);
  tray.setToolTip('DeepAI Gateway is running');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open DeepAI Gateway', click: showMainWindow },
    { type: 'separator' },
    { label: 'Quit DeepAI Gateway', click: () => app.quit() },
  ]));
  tray.on('click', showMainWindow);
  tray.on('double-click', showMainWindow);
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    if (serverPort) {
      createMainWindow().catch((error) => dialog.showErrorBox('DeepAI Gateway', error.message));
    }
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function findAvailablePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      probe.close((error) => {
        if (error) reject(error);
        else if (port === 0) reject(new Error('Could not reserve a local gateway port.'));
        else resolve(port);
      });
    });
  });
}

async function syncSignedInSession(message) {
  if (typeof message.token !== 'string' || message.token.length < 20
    || !Number.isFinite(message.expiresAt) || message.expiresAt <= Date.now()) return;
  try {
    const browserSession = session.fromPartition(APP_PARTITION);
    await browserSession.cookies.set({
      url: `${APP_ORIGIN}:${serverPort}/`,
      name: 'dg_session',
      value: message.token,
      expirationDate: message.expiresAt / 1000,
      httpOnly: true,
      sameSite: 'lax',
    });
    if (mainWindow && !mainWindow.isDestroyed()) await mainWindow.webContents.reload();
  } catch (error) {
    console.error('Could not sync browser sign-in to the dashboard:', error);
  }
}

function isAllowedNavigation(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'http:'
      && url.hostname === '127.0.0.1'
      && Number(url.port) === serverPort;
  } catch {
    return false;
  }
}

function isHttpUrl(value) {
  try {
    const protocol = new URL(value).protocol;
    return protocol === 'https:' || protocol === 'http:';
  } catch {
    return false;
  }
}

async function stopServer() {
  if (!service || stopping) return;
  stopping = true;
  const child = service;
  service = undefined;
  const exit = new Promise((resolve) => child.once('exit', resolve));
  child.kill();
  await Promise.race([exit, delay(SERVER_STOP_TIMEOUT_MS)]);
}
