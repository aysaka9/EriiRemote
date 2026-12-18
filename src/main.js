const { app, BrowserWindow, ipcMain, Tray, Menu, shell, nativeImage, dialog, clipboard, globalShortcut, powerMonitor, desktopCapturer, screen } = require('electron');

// CRITICAL for WebRTC over EasyTier virtual LAN: emit real IPv4 host candidates instead of mDNS *.local
app.commandLine.appendSwitch('disable-features', 'WebRtcHideLocalIpsWithMdns');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
const path = require('path');
const fs = require('fs');
const os = require('os');
const net = require('net');
const http = require('http');
const https = require('https');
const dgram = require('dgram');
const crypto = require('crypto');
const { spawn, execFile, execFileSync } = require('child_process');

const CONTROL_PORT = 17988;

let mainWindow = null;
let tray = null;
let easytierProc = null;
let controlServer = null;
let isQuitting = false;
let bossHidden = false;
const activePortTunnels = new Map(); // id -> { server, rule }
let lastCpuSample = null;
let cachedDiskInfo = { ts: 0, text: '' };
let engineMode = 'stopped'; // 'builtin' | 'external' | 'unconfigured' | 'stopped' | 'error'
let engineLastError = '';
let cachedAppData = null;
let manualStoppingEngine = false;
let engineRestartAttempts = 0;
let engineRestartTimer = null;
let controlServerRetryCount = 0;
let rtcHostWin = null;
let inputAgentProc = null;
const rtcPendingOffers = new Map();
const rtcViewerTargets = new Map();
let apolloInstallState = 'unknown';
let moonlightInstallState = 'unknown';

function ensureInputAgent() {
  if (inputAgentProc && !inputAgentProc.killed) return inputAgentProc;
  const srcScript = path.join(__dirname, 'input-agent.ps1');
  if (!fs.existsSync(srcScript)) return null;
  // Extract out of app.asar to real filesystem so powershell.exe can execute it
  const realScript = path.join(app.getPath('userData'), 'input-agent.ps1');
  try {
    fs.writeFileSync(realScript, '\uFEFF' + fs.readFileSync(srcScript, 'utf8'), 'utf8');
  } catch (e) {
    writeLog('ERROR', `Failed to extract input-agent.ps1: ${e.message || e}`);
    return null;
  }
  inputAgentProc = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', realScript], {
    windowsHide: true,
    stdio: ['pipe', 'ignore', 'ignore']
  });
  inputAgentProc.on('exit', () => { inputAgentProc = null; });
  return inputAgentProc;
}

function stopInputAgent() {
  if (inputAgentProc) {
    try { inputAgentProc.kill(); } catch {}
    inputAgentProc = null;
  }
}

function ensureRtcHostWindow() {
  return new Promise((resolve) => {
    if (rtcHostWin && !rtcHostWin.isDestroyed()) return resolve(rtcHostWin);
    rtcHostWin = new BrowserWindow({
      width: 320,
      height: 240,
      show: false,
      webPreferences: {
        preload: path.join(__dirname, 'rtc-preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false
      }
    });
    rtcHostWin.webContents.setBackgroundThrottling(false);
    rtcHostWin.loadFile(path.join(__dirname, 'rtc-host.html'));
    rtcHostWin.webContents.once('did-finish-load', () => resolve(rtcHostWin));
    rtcHostWin.on('closed', () => { rtcHostWin = null; stopInputAgent(); });
  });
}

function stopRtcHostSession() {
  if (rtcHostWin && !rtcHostWin.isDestroyed()) {
    try { rtcHostWin.webContents.send('rtc-host-stop'); } catch {}
    try { rtcHostWin.close(); } catch {}
    rtcHostWin = null;
  }
  stopInputAgent();
}

function getApolloConfigDir() {
  const exe = findApolloExeGlobal();
  if (!exe) return null;
  const dir = path.join(path.dirname(exe), 'config');
  return fs.existsSync(dir) ? dir : null;
}

function getLocalMoonlightIdentity() {
  return new Promise((resolve) => {
    const ps = [
      '$p = "HKCU:\\Software\\Moonlight Game Streaming Project\\Moonlight"',
      'if (-not (Test-Path $p)) { Write-Output "{}"; exit 0 }',
      '$item = Get-ItemProperty -Path $p -ErrorAction SilentlyContinue',
      '$uid = [string]$item.uniqueid',
      '$certRaw = $item.certificate',
      '$certStr = ""',
      'if ($certRaw -is [byte[]]) { $certStr = [System.Text.Encoding]::UTF8.GetString($certRaw) } elseif ($certRaw) { $certStr = [string]$certRaw }',
      '@{ uniqueid = $uid; cert = $certStr } | ConvertTo-Json -Compress'
    ].join('; ');
    execFile('powershell.exe', ['-NoProfile', '-Command', ps], { windowsHide: true, timeout: 6000 }, (_err, stdout) => {
      try {
        const obj = JSON.parse(String(stdout || '{}').trim() || '{}');
        // Strip Qt QSettings @ByteArray(...) wrapper and extract clean PEM certificate
        const m = String(obj && obj.cert || '').match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/);
        if (m) {
          const cleanCert = m[0].replace(/\r\n/g, '\n') + '\n';
          return resolve({ ok: true, uniqueid: obj.uniqueid || '', cert: cleanCert });
        }
      } catch {}
      resolve({ ok: false });
    });
  });
}

function registerMoonlightHostInRegistry(ip, hostname, uuid, srvcertPem) {
  return new Promise((resolve) => {
    const m = String(srvcertPem || '').match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/);
    if (!m) return resolve(false);
    const cleanPem = m[0].replace(/\r\n/g, '\n') + '\n';
    // Qt QSettings on Windows stores QByteArray as REG_SZ "@ByteArray(<raw>)"
    const qtByteArray = `@ByteArray(${cleanPem})`;
    const tmpCert = path.join(app.getPath('userData'), 'tmp-srvcert.txt');
    try { fs.writeFileSync(tmpCert, qtByteArray, 'utf8'); } catch { return resolve(false); }
    const esc = (s) => String(s || '').replace(/'/g, "''");
    const ps = [
      '$base = "HKCU:\\Software\\Moonlight Game Streaming Project\\Moonlight\\hosts"',
      'if (-not (Test-Path $base)) { New-Item -Path $base -Force | Out-Null }',
      '$size = (Get-ItemProperty -Path $base -Name size -ErrorAction SilentlyContinue).size',
      'if ($null -eq $size) { $size = 0 } else { $size = [int]$size }',
      `$targetUuid = '${esc(uuid)}'`,
      `$targetIp = '${esc(ip)}'`,
      `$targetHost = '${esc(hostname || ip)}'`,
      `$certStr = [System.IO.File]::ReadAllText('${esc(tmpCert)}', [System.Text.Encoding]::UTF8)`,
      '$foundIdx = 0',
      'for ($i = 1; $i -le $size; $i++) {',
      '  $sub = Join-Path $base "$i"',
      '  if (Test-Path $sub) {',
      '    $u = (Get-ItemProperty -Path $sub -Name uuid -ErrorAction SilentlyContinue).uuid',
      '    if ($u -eq $targetUuid) { $foundIdx = $i; break }',
      '  }',
      '}',
      'if ($foundIdx -eq 0) { $size = $size + 1; $foundIdx = $size; Set-ItemProperty -Path $base -Name size -Value $size -Type DWord }',
      '$sub = Join-Path $base "$foundIdx"',
      'if (-not (Test-Path $sub)) { New-Item -Path $sub -Force | Out-Null }',
      'Set-ItemProperty -Path $sub -Name hostname -Value $targetHost -Type String',
      'Set-ItemProperty -Path $sub -Name uuid -Value $targetUuid -Type String',
      'Set-ItemProperty -Path $sub -Name localaddress -Value $targetIp -Type String',
      'Set-ItemProperty -Path $sub -Name localport -Value 47989 -Type DWord',
      'Set-ItemProperty -Path $sub -Name manualaddress -Value $targetIp -Type String',
      'Set-ItemProperty -Path $sub -Name manualport -Value 47989 -Type DWord',
      'Set-ItemProperty -Path $sub -Name srvcert -Value $certStr -Type String',
      'Write-Output "OK"'
    ].join('; ');
    execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], { windowsHide: true, timeout: 8000 }, (err, stdout) => {
      try { fs.rmSync(tmpCert, { force: true }); } catch {}
      resolve(!err && String(stdout || '').includes('OK'));
    });
  });
}

function waitForLocalPort(port, timeoutMs = 15000) {
  return new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs;
    const probe = () => {
      const sock = net.connect(port, '127.0.0.1');
      sock.setTimeout(1000);
      sock.once('connect', () => { sock.destroy(); resolve(true); });
      sock.once('error', () => {
        sock.destroy();
        if (Date.now() < deadline) setTimeout(probe, 600);
        else resolve(false);
      });
      sock.once('timeout', () => {
        sock.destroy();
        if (Date.now() < deadline) setTimeout(probe, 600);
        else resolve(false);
      });
    };
    probe();
  });
}

async function autoPairApolloWithPeer(ip, hostname) {
  const token = getAuthToken(loadAppData().config);
  if (!token || !ip) return { ok: false };
  let id = await getLocalMoonlightIdentity();
  if (!id.ok) {
    // First-time Moonlight run: trigger CLI once so Moonlight-Qt generates its own RSA client cert in Registry
    const exe = findMoonlightExe();
    if (exe) {
      await new Promise((resolve) => {
        execFile(exe, ['list', '127.0.0.1'], { windowsHide: true, timeout: 3500 }, () => resolve());
      });
      id = await getLocalMoonlightIdentity();
    }
  }
  if (!id.ok) return { ok: false, reason: 'no-client-cert' };

  const clientName = `EriiRemote-${(loadAppData().config.hostname || os.hostname()).trim()}`;
  const clientUuid = crypto.createHash('md5').update(id.cert.trim()).digest('hex')
    .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5').toUpperCase();

  const res = await httpJsonRequest(ip, 'POST', '/api/apollo/auto-pair', {
    name: clientName,
    cert: id.cert,
    uuid: clientUuid
  }, token, 10000);

  if (res.status !== 200 || !res.data || !res.data.ok || !res.data.uniqueid || !res.data.srvcert) {
    return { ok: false };
  }
  await registerMoonlightHostInRegistry(ip, hostname || ip, res.data.uniqueid, res.data.srvcert);
  writeLog('INFO', `Zero-PIN Apollo auto-pair succeeded with ${ip} (newlyAdded=${Boolean(res.data.newlyAdded)})`);
  return { ok: true, newlyAdded: Boolean(res.data.newlyAdded) };
}

function getDerivedApolloCreds(cfg) {
  const name = (cfg && cfg.network_name ? cfg.network_name : '').trim();
  const secret = (cfg && cfg.network_secret ? cfg.network_secret : '').trim();
  if (!name || !secret) return null;
  const h = crypto.createHash('sha256').update(`${name}:${secret}:erii-apollo-v1`).digest('hex').slice(0, 12);
  return { user: 'erii', pass: `Erii!${h}` };
}

function findApolloExeGlobal() {
  const candidates = [
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Apollo', 'sunshine.exe'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Sunshine', 'sunshine.exe'),
    'D:\\Apollo\\sunshine.exe',
    'C:\\Apollo\\sunshine.exe'
  ];
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

function checkApolloRunning() {
  return new Promise((resolve) => {
    execFile('tasklist', ['/FI', 'IMAGENAME eq sunshine.exe', '/NH'], { windowsHide: true }, (err, stdout) => {
      if (err) return resolve(false);
      resolve(String(stdout).toLowerCase().includes('sunshine.exe'));
    });
  });
}

function submitApolloPinLocal(pin, user, pass) {
  return new Promise((resolve) => {
    const payload = JSON.stringify({ pin: String(pin || '').trim(), name: 'EriiRemote-Client' });
    const auth = Buffer.from(`${user}:${pass}`).toString('base64');
    const req = https.request({
      hostname: '127.0.0.1',
      port: 47990,
      path: '/api/pin',
      method: 'POST',
      rejectUnauthorized: false,
      timeout: 5000,
      headers: {
        'Authorization': `Basic ${auth}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload)
      }
    }, (res) => {
      let raw = '';
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        try {
          const obj = JSON.parse(raw || '{}');
          resolve({ ok: res.statusCode === 200 && obj.status !== false, status: res.statusCode, raw });
        } catch {
          resolve({ ok: res.statusCode === 200, status: res.statusCode, raw });
        }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'Apollo 响应超时' }); });
    req.on('error', (e) => resolve({ ok: false, error: String(e.message || e) }));
    req.write(payload);
    req.end();
  });
}

function fetchLatestGithubAssetUrl(repo, nameRegex) {
  return new Promise((resolve) => {
    const req = https.get(`https://api.github.com/repos/${repo}/releases/latest`, {
      timeout: 15000,
      headers: { 'User-Agent': 'EriiRemote' }
    }, (res) => {
      let raw = '';
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        try {
          const rel = JSON.parse(raw || '{}');
          const assets = Array.isArray(rel.assets) ? rel.assets : [];
          const hit = assets.find((a) => a && a.name && nameRegex.test(a.name) && a.browser_download_url);
          resolve(hit ? { ok: true, url: hit.browser_download_url, name: hit.name } : { ok: false, error: '未匹配到安装包' });
        } catch (e) {
          resolve({ ok: false, error: String(e.message || e) });
        }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'GitHub API 超时' }); });
    req.on('error', (e) => resolve({ ok: false, error: String(e.message || e) }));
  });
}

async function ensureApolloCredsAndStart() {
  const exe = findApolloExeGlobal();
  if (!exe) return false;
  const cfg = loadAppData().config;
  const creds = getDerivedApolloCreds(cfg);
  if (creds) {
    const marker = path.join(app.getPath('userData'), 'apollo-creds-init.json');
    let inited = '';
    try { inited = JSON.parse(fs.readFileSync(marker, 'utf8')).sig || ''; } catch {}
    const sig = `${creds.user}:${creds.pass}`;
    if (inited !== sig) {
      await new Promise((resolve) => {
        execFile(exe, ['--creds', creds.user, creds.pass], { cwd: path.dirname(exe), windowsHide: true, timeout: 10000 }, () => resolve());
      });
      try { fs.writeFileSync(marker, JSON.stringify({ sig }), 'utf8'); } catch {}
      writeLog('INFO', 'Auto-initialized Apollo credentials via --creds');
    }
  }
  const running = await checkApolloRunning();
  if (!running) {
    try {
      spawn(exe, [], { cwd: path.dirname(exe), detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } catch {}
  }
  return true;
}

async function ensureApolloInstalled() {
  if (findApolloExeGlobal()) {
    apolloInstallState = 'installed';
    await ensureApolloCredsAndStart();
    return { ok: true, state: 'installed' };
  }
  if (apolloInstallState === 'installing') return { ok: false, state: 'installing' };
  apolloInstallState = 'installing';
  notifyRenderer('update-status', { stage: 'apollo-installing' });
  try {
    const asset = await fetchLatestGithubAssetUrl('ClassicOldSong/Apollo', /Apollo.*\.exe$/i);
    if (!asset.ok) { apolloInstallState = 'failed'; return { ok: false, error: asset.error }; }
    const dir = path.join(app.getPath('userData'), 'updates');
    fs.mkdirSync(dir, { recursive: true });
    const dest = path.join(dir, 'Apollo-Setup.exe');
    const dl = await downloadFileWithRedirect(asset.url, dest);
    if (!dl.ok) { apolloInstallState = 'failed'; return { ok: false, error: dl.error }; }
    await new Promise((resolve) => { execFile(dest, ['/S'], { windowsHide: true, timeout: 180000 }, () => resolve()); });
    try { fs.rmSync(dest, { force: true }); } catch {}
    if (findApolloExeGlobal()) {
      apolloInstallState = 'installed';
      await ensureApolloCredsAndStart();
      notifyRenderer('update-status', { stage: 'apollo-ready' });
      return { ok: true, state: 'installed' };
    }
    apolloInstallState = 'failed';
    return { ok: false, state: 'failed' };
  } catch (e) {
    apolloInstallState = 'failed';
    return { ok: false, error: String(e.message || e) };
  }
}

async function ensureMoonlightInstalled() {
  if (findMoonlightExe()) {
    moonlightInstallState = 'installed';
    return { ok: true, state: 'installed' };
  }
  if (moonlightInstallState === 'installing') return { ok: false, state: 'installing' };
  moonlightInstallState = 'installing';
  notifyRenderer('update-status', { stage: 'moonlight-installing' });
  try {
    const asset = await fetchLatestGithubAssetUrl('moonlight-stream/moonlight-qt', /MoonlightSetup-.*\.exe$/i);
    if (!asset.ok) { moonlightInstallState = 'failed'; return { ok: false, error: asset.error }; }
    const dir = path.join(app.getPath('userData'), 'updates');
    fs.mkdirSync(dir, { recursive: true });
    const dest = path.join(dir, 'Moonlight-Setup.exe');
    const dl = await downloadFileWithRedirect(asset.url, dest);
    if (!dl.ok) { moonlightInstallState = 'failed'; return { ok: false, error: dl.error }; }
    await new Promise((resolve) => { execFile(dest, ['/VERYSILENT', '/NORESTART'], { windowsHide: true, timeout: 180000 }, () => resolve()); });
    try { fs.rmSync(dest, { force: true }); } catch {}
    if (findMoonlightExe()) {
      moonlightInstallState = 'installed';
      notifyRenderer('update-status', { stage: 'moonlight-ready' });
      return { ok: true, state: 'installed' };
    }
    moonlightInstallState = 'failed';
    return { ok: false, state: 'failed' };
  } catch (e) {
    moonlightInstallState = 'failed';
    return { ok: false, error: String(e.message || e) };
  }
}

const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
}

const START_MINIMIZED = process.argv.includes('--minimized');

process.on('uncaughtException', (err) => {
  try {
    writeLog('ERROR', `uncaughtException: ${(err && err.stack) ? err.stack : String(err)}`);
  } catch {}
});

process.on('unhandledRejection', (reason) => {
  try {
    writeLog('ERROR', `unhandledRejection: ${(reason && reason.stack) ? reason.stack : String(reason)}`);
  } catch {}
});

app.on('child-process-gone', (_e, details) => {
  try {
    writeLog('WARN', `child-process-gone: type=${details && details.type} reason=${details && details.reason} exitCode=${details && details.exitCode}`);
  } catch {}
});

// Keep app alive in tray even if all windows are closed/recreated unexpectedly
app.on('window-all-closed', (e) => {
  if (!isQuitting) {
    e.preventDefault();
  }
});

function getResourcePath(...parts) {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, ...parts);
  }
  return path.join(__dirname, '..', 'resources', ...parts);
}

function getAssetPath(...parts) {
  return path.join(__dirname, '..', 'assets', ...parts);
}

function getDataFilePath() {
  return path.join(app.getPath('userData'), 'erii-remote-data.json');
}

function getLogFilePath() {
  const dir = path.join(app.getPath('userData'), 'logs');
  try { fs.mkdirSync(dir, { recursive: true }); } catch {}
  return path.join(dir, 'erii-remote.log');
}

function writeLog(level, msg) {
  try {
    const p = getLogFilePath();
    if (fs.existsSync(p) && fs.statSync(p).size > 2 * 1024 * 1024) {
      const bak = `${p}.old`;
      try { fs.rmSync(bak, { force: true }); } catch {}
      fs.renameSync(p, bak);
    }
    const ts = new Date().toISOString();
    fs.appendFileSync(p, `[${ts}] [${level}] ${msg}\r\n`, 'utf8');
  } catch {}
}

function loadDefaultConfig() {
  const defPath = getResourcePath('default_config.json');
  try {
    const raw = fs.readFileSync(defPath, 'utf-8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch {
    return {
      network_name: '',
      network_secret: '',
      public_peers: [
        'tcp://et.sumnight.top:11010',
        'tcp://easytier.weiai.org.cn:11010',
        'tcp://225284.xyz:11010'
      ],
      use_dhcp: true,
      static_ip: '',
      nas_http_port: 5666,
      nas_https_port: 5667,
      allow_remote_power: true
    };
  }
}

function loadAppData() {
  if (cachedAppData) return cachedAppData;
  const filePath = getDataFilePath();
  const defCfg = loadDefaultConfig();
  const fallback = {
    config: {
      ...defCfg,
      hostname: os.hostname(),
      autoStart: false,
      allow_remote_power: true
    },
    aliases: {},
    favorites: [],
    knownDevices: {},
    quickLaunches: {},
    portMappings: []
  };
  if (!fs.existsSync(filePath)) {
    saveAppData(fallback);
    return fallback;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    cachedAppData = {
      ...fallback,
      ...parsed,
      config: { ...fallback.config, ...(parsed.config || {}) }
    };
    return cachedAppData;
  } catch {
    cachedAppData = fallback;
    return fallback;
  }
}

function saveAppData(data) {
  cachedAppData = data;
  const filePath = getDataFilePath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf-8');
}

function getShareDir() {
  const data = loadAppData();
  const dir = (data.config && data.config.share_dir && data.config.share_dir.trim())
    ? data.config.share_dir.trim()
    : path.join(app.getPath('documents'), 'EriiRemote共享');
  try { fs.mkdirSync(dir, { recursive: true }); } catch {}
  return dir;
}

let vddInstallInProgress = false;

function installVirtualDisplayDriverLocal() {
  return new Promise((resolve) => {
    if (vddInstallInProgress) return resolve({ ok: false, error: '虚拟显示器驱动正在安装中，请稍候约 20 秒...' });
    vddInstallInProgress = true;
    writeLog('INFO', 'Starting silent Virtual Display Driver (VDD) installation...');
    const ps = [
      '$ErrorActionPreference = "Stop"',
      'Add-Type -AssemblyName System.IO.Compression.FileSystem',
      '$tempDir = Join-Path $env:TEMP ("EriiVDD_" + [DateTimeOffset]::UtcNow.ToUnixTimeSeconds())',
      'New-Item -ItemType Directory -Path $tempDir -Force | Out-Null',
      '$nefUrl = "https://github.com/nefarius/nefcon/releases/download/v1.14.0/nefcon_v1.14.0.zip"',
      '$drvUrl = "https://github.com/VirtualDrivers/Virtual-Display-Driver/releases/download/25.7.23/VirtualDisplayDriver-x86.Driver.Only.zip"',
      '$nefZip = Join-Path $tempDir "nefcon.zip"',
      '$drvZip = Join-Path $tempDir "driver.zip"',
      'Invoke-WebRequest -Uri $nefUrl -OutFile $nefZip -UseBasicParsing',
      '[System.IO.Compression.ZipFile]::ExtractToDirectory($nefZip, $tempDir)',
      'Invoke-WebRequest -Uri $drvUrl -OutFile $drvZip -UseBasicParsing',
      '[System.IO.Compression.ZipFile]::ExtractToDirectory($drvZip, $tempDir)',
      '$catFile = Get-ChildItem -Path $tempDir -Filter "mttvdd.cat" -Recurse | Select-Object -First 1',
      '$infFile = Get-ChildItem -Path $tempDir -Filter "MttVDD.inf" -Recurse | Select-Object -First 1',
      'if (-not $catFile -or -not $infFile) { throw "未在驱动包中找到 MttVDD.inf / mttvdd.cat" }',
      '$certs = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2Collection',
      '$certs.Import([System.IO.File]::ReadAllBytes($catFile.FullName))',
      '$certsDir = Join-Path $tempDir "certs"; New-Item -ItemType Directory -Path $certsDir -Force | Out-Null',
      'foreach ($c in $certs) { $cf = Join-Path $certsDir ($c.Thumbprint + ".cer"); [System.IO.File]::WriteAllBytes($cf, $c.Export([System.Security.Cryptography.X509Certificates.X509ContentType]::Cert)); Import-Certificate -FilePath $cf -CertStoreLocation "Cert:\\LocalMachine\\TrustedPublisher" | Out-Null }',
      '$nefExe = Join-Path $tempDir "x64\\nefconw.exe"',
      '& $nefExe --remove-device-node --hardware-id Root\\MttVDD --class-guid 4d36e968-e325-11ce-bfc1-08002be10318 2>$null | Out-Null',
      '& $nefExe --create-device-node --class-name Display --class-guid 4d36e968-e325-11ce-bfc1-08002be10318 --hardware-id Root\\MttVDD | Out-Null',
      '& $nefExe --install-driver --inf-path $infFile.FullName | Out-Null',
      'Start-Sleep -Seconds 3',
      'Remove-Item -Path $tempDir -Recurse -Force -ErrorAction SilentlyContinue',
      'Write-Output "VDD_INSTALL_OK"'
    ].join('; ');
    execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], { windowsHide: true, timeout: 120000 }, (err, stdout, stderr) => {
      vddInstallInProgress = false;
      const out = String(stdout || '');
      if (!err && out.includes('VDD_INSTALL_OK')) {
        writeLog('INFO', 'Virtual Display Driver (VDD) installed successfully');
        return resolve({ ok: true, message: '✅ 开源虚拟显示器驱动 (VDD) 已安装完成！无屏主机现已虚拟出 1080P/4K 显示器，可直接 WebRTC 连接。' });
      }
      const errMsg = String(stderr || (err && err.message) || out || '安装失败').trim().slice(-240);
      writeLog('ERROR', `VDD install failed: ${errMsg}`);
      resolve({ ok: false, error: `虚拟显示器安装失败：${errMsg}` });
    });
  });
}

function getAuthToken(cfg) {
  const name = (cfg && cfg.network_name ? cfg.network_name : '').trim();
  const secret = (cfg && cfg.network_secret ? cfg.network_secret : '').trim();
  if (!name || !secret) return '';
  return crypto.createHash('sha256').update(`${name}:${secret}:erii-power-v1`).digest('hex');
}

// Get physical NIC MAC addresses & per-interface IPv4/broadcast pairs for reliable WOL on Windows
function getLocalNetworkMeta() {
  const ifaces = os.networkInterfaces();
  const ethernetMacs = [];
  const otherMacs = [];
  const sendTargets = []; // { localIp, broadcast }
  for (const [name, entries] of Object.entries(ifaces)) {
    const low = name.toLowerCase();
    const isVirtual = low.includes('vethernet') || low.includes('virtual') || low.includes('vmware') ||
      low.includes('vbox') || low.startsWith('et_') || low.includes('wintun') || low.includes('tailscale') ||
      low.includes('loopback') || low.includes('bluetooth') || low.includes('zerotier') || low.includes('radmin');
    const isEthernet = low.includes('ethernet') || low.includes('以太网') || low.includes('本地连接') || low.startsWith('eth') || low.startsWith('enp');
    for (const info of (entries || [])) {
      if (info.family === 'IPv4' && !info.internal && !isVirtual) {
        if (info.mac && info.mac !== '00:00:00:00:00:00') {
          const formatted = info.mac.toUpperCase();
          if (isEthernet) {
            if (!ethernetMacs.includes(formatted)) ethernetMacs.push(formatted);
          } else {
            if (!otherMacs.includes(formatted)) otherMacs.push(formatted);
          }
        }
        if (info.address && info.netmask) {
          const ipParts = info.address.split('.').map(Number);
          const maskParts = info.netmask.split('.').map(Number);
          if (ipParts.length === 4 && maskParts.length === 4) {
            const bcast = ipParts.map((p, i) => (p | (~maskParts[i] & 255))).join('.');
            sendTargets.push({ localIp: info.address, broadcast: bcast });
          }
        }
      }
    }
  }
  const macs = [...ethernetMacs, ...otherMacs];
  return { primaryMac: macs[0] || '', macs, sendTargets };
}

function normalizeMac(mac) {
  const hex = String(mac || '').replace(/[^0-9a-fA-F]/g, '').toUpperCase();
  if (hex.length !== 12) return '';
  return hex.match(/.{2}/g).join(':');
}

function sendPacketFromInterface(packet, localIp, targets) {
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      try { sock.close(); } catch {}
      resolve(ok);
    };
    sock.on('error', () => finish(false));
    const bindArgs = localIp ? [0, localIp] : [0];
    sock.bind(...bindArgs, () => {
      try { sock.setBroadcast(true); } catch {}
      let pending = targets.length * 2;
      const done = () => {
        pending -= 1;
        if (pending <= 0) finish(true);
      };
      for (const addr of targets) {
        sock.send(packet, 0, packet.length, 9, addr, done);
        sock.send(packet, 0, packet.length, 7, addr, done);
      }
    });
    setTimeout(() => finish(true), 1500);
  });
}

async function sendMagicPacketLocal(macStr) {
  const clean = normalizeMac(macStr);
  if (!clean) return { ok: false, error: '无效的 MAC 地址' };
  const macBytes = Buffer.from(clean.replace(/:/g, ''), 'hex');
  const packet = Buffer.alloc(6 + 16 * 6, 0xff);
  for (let i = 0; i < 16; i++) {
    macBytes.copy(packet, 6 + i * 6);
  }
  const { sendTargets } = getLocalNetworkMeta();
  const tasks = [];
  // Explicitly bind to every physical NIC's IPv4 so Windows never routes WOL only to the virtual EasyTier NIC
  for (const t of sendTargets) {
    const addrs = t.broadcast === '255.255.255.255' ? ['255.255.255.255'] : [t.broadcast, '255.255.255.255'];
    tasks.push(sendPacketFromInterface(packet, t.localIp, addrs));
  }
  if (tasks.length === 0) {
    tasks.push(sendPacketFromInterface(packet, null, ['255.255.255.255']));
  }
  const results = await Promise.all(tasks);
  return { ok: results.some(Boolean), mac: clean, nicCount: tasks.length };
}

function httpJsonRequest(ip, method, reqPath, bodyObj, token, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const payload = bodyObj ? JSON.stringify(bodyObj) : '';
    const req = http.request({
      hostname: ip,
      port: CONTROL_PORT,
      path: reqPath,
      method,
      timeout: timeoutMs,
      headers: {
        'X-Erii-Token': token || '',
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {})
      }
    }, (res) => {
      let raw = '';
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, data: JSON.parse(raw || '{}') });
        } catch {
          resolve({ status: res.statusCode, data: {} });
        }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, error: 'timeout' }); });
    req.on('error', (e) => resolve({ status: 0, error: String(e.message || e) }));
    if (payload) req.write(payload);
    req.end();
  });
}

function sampleCpuPercent() {
  const cpus = os.cpus();
  let idle = 0;
  let total = 0;
  for (const c of cpus) {
    for (const k of Object.keys(c.times)) total += c.times[k];
    idle += c.times.idle;
  }
  if (!lastCpuSample) {
    lastCpuSample = { idle, total };
    return 0;
  }
  const diffIdle = idle - lastCpuSample.idle;
  const diffTotal = total - lastCpuSample.total;
  lastCpuSample = { idle, total };
  if (diffTotal <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((1 - diffIdle / diffTotal) * 100)));
}

function getSystemDiskFree() {
  if (Date.now() - cachedDiskInfo.ts < 30000 && cachedDiskInfo.text) {
    return Promise.resolve(cachedDiskInfo.text);
  }
  try {
    if (typeof fs.statfsSync === 'function') {
      const st = fs.statfsSync('C:\\');
      const freeGb = ((st.bavail * st.bsize) / (1024 ** 3)).toFixed(1);
      const totalGb = Math.round((st.blocks * st.bsize) / (1024 ** 3));
      const txt = `${freeGb}/${totalGb} GB`;
      cachedDiskInfo = { ts: Date.now(), text: txt };
      return Promise.resolve(txt);
    }
  } catch {}
  return Promise.resolve('-');
}

async function collectLocalMetrics() {
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const usedMem = totalMem - freeMem;
  const cpuPct = sampleCpuPercent();
  const diskC = await getSystemDiskFree();
  return {
    ok: true,
    cpuPercent: cpuPct,
    cpuCores: os.cpus().length,
    memUsedGb: Number((usedMem / (1024 ** 3)).toFixed(1)),
    memTotalGb: Number((totalMem / (1024 ** 3)).toFixed(1)),
    memPercent: Math.round((usedMem / totalMem) * 100),
    uptimeSec: Math.floor(os.uptime()),
    diskC
  };
}

function toggleBossKey() {
  bossHidden = !bossHidden;
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (bossHidden) mainWindow.hide();
    else { mainWindow.show(); mainWindow.focus(); }
  }
  // Hide or restore all msrdc.exe / mstsc.exe remote desktop windows cleanly via Win32 ShowWindow
  const swFlag = bossHidden ? 0 : 9; // 0 = SW_HIDE, 9 = SW_RESTORE
  const ps = [
    'Add-Type -Name Win32Hide -Namespace Erii -MemberDefinition "[DllImport(\\"user32.dll\\")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);" -ErrorAction SilentlyContinue;',
    `$procs = Get-Process -Name msrdc,mstsc -ErrorAction SilentlyContinue;`,
    `foreach($p in $procs){ if($p.MainWindowHandle -ne 0){ [Erii.Win32Hide]::ShowWindow($p.MainWindowHandle, ${swFlag}) | Out-Null } }`
  ].join(' ');
  execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], { windowsHide: true }, () => {});
}

function registerBossKeyShortcut(cfg) {
  try { globalShortcut.unregisterAll(); } catch {}
  if (!cfg || cfg.boss_key_enabled === false) return { ok: true, disabled: true };
  const accel = (cfg.boss_key && cfg.boss_key.trim()) ? cfg.boss_key.trim() : 'Alt+Q';
  try {
    const ok = globalShortcut.register(accel, toggleBossKey);
    writeLog('INFO', `Boss key shortcut (${accel}) registered: ${ok}`);
    return { ok, accel };
  } catch (e) {
    writeLog('WARN', `Boss key register failed (${accel}): ${e.message || e}`);
    return { ok: false, error: String(e.message || e) };
  }
}

function startControlServer() {
  if (controlServer) return;
  controlServer = http.createServer((req, res) => {
    const sendJson = (status, obj) => {
      if (res.writableEnded || res.headersSent) return;
      try {
        const buf = Buffer.from(JSON.stringify(obj), 'utf-8');
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': buf.length });
        res.end(buf);
      } catch {}
    };

    const pipeFileToRes = (filePath) => {
      try {
        const st = fs.statSync(filePath);
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': st.size });
        const rs = fs.createReadStream(filePath);
        rs.on('error', (err) => {
          writeLog('WARN', `Stream read error (${path.basename(filePath)}): ${err.message || err}`);
          try { if (!res.writableEnded) res.end(); } catch {}
        });
        res.on('close', () => { try { rs.destroy(); } catch {} });
        rs.pipe(res);
      } catch (e) {
        sendJson(500, { ok: false, error: String(e.message || e) });
      }
    };

    const data = loadAppData();
    const expectedToken = getAuthToken(data.config);
    const gotToken = String(req.headers['x-erii-token'] || '');
    if (!expectedToken || gotToken !== expectedToken) {
      return sendJson(401, { ok: false, error: 'unauthorized' });
    }

    const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;

    if (req.method === 'GET' && pathname === '/api/info') {
      const meta = getLocalNetworkMeta();
      return sendJson(200, {
        ok: true,
        hostname: data.config.hostname || os.hostname(),
        mac: meta.primaryMac,
        macs: meta.macs,
        allow_remote_power: data.config.allow_remote_power !== false,
        appVersion: app.getVersion()
      });
    }

    if (req.method === 'GET' && pathname === '/api/peers') {
      queryPeers().then((st) => {
        const latest = loadAppData();
        sendJson(200, {
          ok: Boolean(st && st.ok),
          local: st ? st.local : null,
          peers: (st && st.peers) || [],
          knownDevices: latest.knownDevices || {},
          aliases: latest.aliases || {},
          nas_http_port: Number(latest.config.nas_http_port) || 5666,
          nas_https_port: Number(latest.config.nas_https_port) || 5667,
          appVersion: app.getVersion()
        });
      }).catch(() => sendJson(500, { ok: false, error: 'query peers failed' }));
      return;
    }

    if (req.method === 'GET' && pathname === '/api/version') {
      Promise.all([getAsarInfo(), getInstallerInfo()]).then(([asar, inst]) => {
        sendJson(200, {
          ok: true,
          version: app.getVersion(),
          asar: asar ? { sha256: asar.sha256, size: asar.size } : null,
          installer: inst ? { sha256: inst.sha256, size: inst.size } : null,
          public_peers: Array.isArray(data.config.public_peers) ? data.config.public_peers : [],
          peers_updated_at: Number(data.config.peers_updated_at) || 0
        });
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/peers-sync') {
      let raw = '';
      req.on('data', (c) => { if (raw.length < 32768) raw += c; });
      req.on('end', () => {
        let body = {};
        try { body = JSON.parse(raw || '{}'); } catch {}
        const applied = applySyncedPeers(body.public_peers, body.peers_updated_at, body.from || '局域网节点');
        sendJson(200, { ok: true, applied });
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/asar') {
      const p = getLocalAsarPath();
      if (!p) return sendJson(404, { ok: false, error: 'asar not available' });
      pipeFileToRes(p);
      return;
    }

    if (req.method === 'GET' && pathname === '/api/installer') {
      const p = getLocalInstallerPath();
      if (!p) return sendJson(404, { ok: false, error: 'installer not available' });
      pipeFileToRes(p);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/rtc/offer') {
      let raw = '';
      req.on('data', (c) => { if (raw.length < 512 * 1024) raw += c; });
      req.on('end', async () => {
        let body = {};
        try { body = JSON.parse(raw || '{}'); } catch {}
        if (!body.sdp) return sendJson(400, { ok: false, error: 'missing sdp' });
        try {
          const win = await ensureRtcHostWindow();
          ensureInputAgent();
          const reqId = `rtc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
          const timer = setTimeout(() => {
            if (rtcPendingOffers.has(reqId)) {
              rtcPendingOffers.delete(reqId);
              sendJson(504, { ok: false, error: 'WebRTC 握手超时' });
            }
          }, 12000);
          rtcPendingOffers.set(reqId, (ans) => {
            clearTimeout(timer);
            sendJson(ans && ans.ok ? 200 : 500, ans || { ok: false, error: 'empty answer' });
          });
          win.webContents.send('rtc-host-offer', {
            reqId,
            sdp: body.sdp,
            type: body.type || 'offer',
            maxWidth: body.maxWidth || 1920,
            maxFps: body.maxFps || 60
          });
        } catch (e) {
          sendJson(500, { ok: false, error: String(e.message || e) });
        }
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/rtc/stop') {
      stopRtcHostSession();
      return sendJson(200, { ok: true });
    }

    if (req.method === 'GET' && pathname === '/api/apollo/status') {
      checkApolloRunning().then((running) => {
        sendJson(200, {
          ok: true,
          installed: Boolean(findApolloExeGlobal()),
          running,
          webPort: 47990,
          streamPort: 47989
        });
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/apollo/install') {
      if (data.config.allow_remote_power === false) {
        return sendJson(403, { ok: false, error: '目标设备已关闭远程控制权限' });
      }
      ensureApolloInstalled().then((r) => sendJson(r.ok ? 200 : 500, r));
      return;
    }

    if (req.method === 'POST' && pathname === '/api/apollo/auto-pair') {
      let raw = '';
      req.on('data', (c) => { if (raw.length < 65536) raw += c; });
      req.on('end', async () => {
        let body = {};
        try { body = JSON.parse(raw || '{}'); } catch {}
        const certMatch = String(body.cert || '').match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/);
        const clientCert = certMatch ? (certMatch[0].replace(/\r\n/g, '\n') + '\n') : '';
        const clientName = String(body.name || 'EriiRemote-Client').trim();
        const clientUuid = String(body.uuid || crypto.randomUUID()).toUpperCase();
        if (!clientCert) {
          return sendJson(400, { ok: false, error: '无效的客户端证书' });
        }
        const cfgDir = getApolloConfigDir();
        if (!cfgDir) return sendJson(404, { ok: false, error: '被控端尚未安装 Apollo' });
        const statePath = path.join(cfgDir, 'sunshine_state.json');
        const certPath = path.join(cfgDir, 'credentials', 'cacert.pem');
        if (!fs.existsSync(statePath) || !fs.existsSync(certPath)) {
          return sendJson(404, { ok: false, error: '被控端 Apollo 尚未初始化完成' });
        }
        try {
          const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
          if (!state.root) state.root = {};
          if (!Array.isArray(state.root.named_devices)) state.root.named_devices = [];
          const norm = (s) => {
            const m = String(s || '').match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/);
            return m ? (m[0].replace(/\r\n/g, '\n') + '\n') : String(s || '').trim();
          };
          // Self-heal any previously corrupted entries (e.g. @ByteArray wrapper or string booleans)
          let healed = false;
          for (const d of state.root.named_devices) {
            const clean = norm(d.cert);
            if (d.cert !== clean) { d.cert = clean; healed = true; }
            if (typeof d.perm !== 'number') { d.perm = Number(d.perm) || 119480064; healed = true; }
            for (const bk of ['always_use_virtual_display', 'allow_client_commands', 'enable_legacy_ordering']) {
              if (typeof d[bk] !== 'boolean') { d[bk] = (d[bk] === true || d[bk] === 'true'); healed = true; }
            }
          }
          const exists = state.root.named_devices.some((d) => norm(d.cert) === clientCert);
          let newlyAdded = false;
          if (!exists) {
            state.root.named_devices.push({
              name: clientName,
              cert: clientCert,
              uuid: clientUuid,
              perm: 119480064,
              always_use_virtual_display: true,
              allow_client_commands: true,
              display_mode: '',
              enable_legacy_ordering: false
            });
            newlyAdded = true;
          }
          if (newlyAdded || healed) {
            fs.writeFileSync(statePath, JSON.stringify(state, null, 4), 'utf8');
            writeLog('INFO', `Updated Apollo sunshine_state.json (newlyAdded=${newlyAdded}, healed=${healed}), reloading Apollo...`);
            const exe = findApolloExeGlobal();
            if (exe) {
              await new Promise((r) => execFile('taskkill', ['/F', '/IM', 'sunshine.exe'], { windowsHide: true }, () => r()));
              await new Promise((r) => setTimeout(r, 700));
              // If ApolloService is installed it auto-restarts; otherwise spawn directly
              const runningNow = await checkApolloRunning();
              if (!runningNow) {
                spawn(exe, [], { cwd: path.dirname(exe), detached: true, stdio: 'ignore', windowsHide: true }).unref();
              }
              await waitForLocalPort(47989, 15000);
            }
          } else {
            const ready = await waitForLocalPort(47989, 1500);
            if (!ready) await ensureApolloCredsAndStart().then(() => waitForLocalPort(47989, 12000));
          }
          const srvcert = fs.readFileSync(certPath, 'utf8');
          return sendJson(200, {
            ok: true,
            uniqueid: state.root.uniqueid || '',
            srvcert,
            newlyAdded
          });
        } catch (e) {
          return sendJson(500, { ok: false, error: String(e.message || e) });
        }
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/apollo/pair') {
      let raw = '';
      req.on('data', (c) => { if (raw.length < 8192) raw += c; });
      req.on('end', async () => {
        let body = {};
        try { body = JSON.parse(raw || '{}'); } catch {}
        const pin = String(body.pin || '').trim();
        if (!/^\d{4}$/.test(pin)) return sendJson(400, { ok: false, error: 'PIN 码必须为 4 位数字' });
        const derived = getDerivedApolloCreds(data.config);
        const user = (data.config.apollo_user || (derived && derived.user) || '').trim();
        const pass = (data.config.apollo_pass || (derived && derived.pass) || '').trim();
        if (!user || !pass) return sendJson(400, { ok: false, error: '请先配置局域网密钥' });
        const r = await submitApolloPinLocal(pin, user, pass);
        return sendJson(r.ok ? 200 : 500, r);
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/vdd/install') {
      if (data.config.allow_remote_power === false) {
        return sendJson(403, { ok: false, error: '目标设备已关闭远程控制权限' });
      }
      installVirtualDisplayDriverLocal().then((r) => sendJson(r.ok ? 200 : 500, r));
      return;
    }

    if (req.method === 'GET' && pathname === '/api/metrics') {
      collectLocalMetrics().then((m) => sendJson(200, m));
      return;
    }

    if (req.method === 'GET' && pathname === '/api/clipboard') {
      return sendJson(200, { ok: true, text: clipboard.readText() || '' });
    }

    if (req.method === 'POST' && pathname === '/api/clipboard') {
      let raw = '';
      req.on('data', (c) => { if (raw.length < 2 * 1024 * 1024) raw += c; });
      req.on('end', () => {
        let body = {};
        try { body = JSON.parse(raw || '{}'); } catch {}
        clipboard.writeText(String(body.text || ''));
        return sendJson(200, { ok: true });
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/exec') {
      if (data.config.allow_remote_power === false) {
        return sendJson(403, { ok: false, error: '目标设备已关闭远程控制权限' });
      }
      let raw = '';
      req.on('data', (c) => { if (raw.length < 65536) raw += c; });
      req.on('end', () => {
        let body = {};
        try { body = JSON.parse(raw || '{}'); } catch {}
        const command = String(body.command || '').trim();
        if (!command) return sendJson(400, { ok: false, error: '命令不能为空' });
        const cwd = (body.cwd && fs.existsSync(body.cwd)) ? body.cwd : os.homedir();
        const psCmd = `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8; ${command}; Write-Output "__ERII_CWD__$((Get-Location).Path)"`;
        execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psCmd], {
          cwd,
          windowsHide: true,
          timeout: 30000,
          maxBuffer: 2 * 1024 * 1024
        }, (err, stdout, stderr) => {
          let out = String(stdout || '');
          let nextCwd = cwd;
          const m = out.match(/__ERII_CWD__([^\r\n]+)/);
          if (m) {
            nextCwd = m[1].trim();
            out = out.replace(/(\r?\n)?__ERII_CWD__[^\r\n]+(\r?\n)?/g, '');
          }
          return sendJson(200, {
            ok: true,
            stdout: out,
            stderr: String(stderr || ''),
            exitCode: err ? (err.code || 1) : 0,
            cwd: nextCwd
          });
        });
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/files') {
      const shareDir = getShareDir();
      try {
        const entries = fs.readdirSync(shareDir, { withFileTypes: true });
        const files = [];
        for (const ent of entries) {
          if (!ent.isFile()) continue;
          const st = fs.statSync(path.join(shareDir, ent.name));
          files.push({ name: ent.name, size: st.size, mtime: st.mtimeMs });
        }
        files.sort((a, b) => b.mtime - a.mtime);
        return sendJson(200, { ok: true, shareDir, files });
      } catch (e) {
        return sendJson(500, { ok: false, error: String(e.message || e) });
      }
    }

    if (req.method === 'GET' && pathname === '/api/files/download') {
      const rawName = parsedUrl.searchParams.get('name') || '';
      const safeName = path.basename(rawName);
      const target = path.join(getShareDir(), safeName);
      if (!safeName || !fs.existsSync(target) || !fs.statSync(target).isFile()) {
        return sendJson(404, { ok: false, error: 'file not found' });
      }
      pipeFileToRes(target);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/files/upload') {
      const rawName = parsedUrl.searchParams.get('name') || `upload_${Date.now()}.bin`;
      const safeName = path.basename(rawName).trim() || `upload_${Date.now()}.bin`;
      const dest = path.join(getShareDir(), safeName);
      const tmp = `${dest}.part`;
      const out = fs.createWriteStream(tmp);
      let failed = false;
      req.on('error', () => {
        failed = true;
        out.destroy();
        try { fs.rmSync(tmp, { force: true }); } catch {}
      });
      out.on('error', (e) => {
        failed = true;
        try { fs.rmSync(tmp, { force: true }); } catch {}
        sendJson(500, { ok: false, error: String(e.message || e) });
      });
      out.on('finish', () => {
        if (failed) return;
        try {
          fs.renameSync(tmp, dest);
          sendJson(200, { ok: true, name: safeName });
        } catch (e) {
          sendJson(500, { ok: false, error: String(e.message || e) });
        }
      });
      req.pipe(out);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/files/delete') {
      let raw = '';
      req.on('data', (c) => { if (raw.length < 16384) raw += c; });
      req.on('end', () => {
        let body = {};
        try { body = JSON.parse(raw || '{}'); } catch {}
        const safeName = path.basename(String(body.name || ''));
        const target = path.join(getShareDir(), safeName);
        if (!safeName || !fs.existsSync(target) || !fs.statSync(target).isFile()) {
          return sendJson(404, { ok: false, error: 'file not found' });
        }
        try {
          fs.unlinkSync(target);
          return sendJson(200, { ok: true });
        } catch (e) {
          return sendJson(500, { ok: false, error: String(e.message || e) });
        }
      });
      return;
    }

    if (req.method === 'POST' && (pathname === '/api/power' || pathname === '/api/wol')) {
      let raw = '';
      req.on('data', (chunk) => { if (raw.length < 16384) raw += chunk; });
      req.on('end', async () => {
        let body = {};
        try { body = JSON.parse(raw || '{}'); } catch {}

        if (req.url === '/api/wol') {
          const wolRes = await sendMagicPacketLocal(body.mac);
          return sendJson(wolRes.ok ? 200 : 400, wolRes);
        }

        if (data.config.allow_remote_power === false) {
          return sendJson(403, { ok: false, error: '目标设备已在设置中关闭「允许远程电源控制」' });
        }

        const action = body.action;
        if (action === 'shutdown') {
          spawn('shutdown.exe', ['/s', '/t', '5', '/c', 'Erii远程：正在执行远程关机（5秒后关闭）'], { windowsHide: true }).unref();
          return sendJson(200, { ok: true, message: '已下发关机指令（目标电脑 5 秒后关机）' });
        }
        if (action === 'reboot') {
          spawn('shutdown.exe', ['/r', '/t', '5', '/c', 'Erii远程：正在执行远程重启（5秒后重启）'], { windowsHide: true }).unref();
          return sendJson(200, { ok: true, message: '已下发重启指令（目标电脑 5 秒后重启）' });
        }
        if (action === 'cancel') {
          spawn('shutdown.exe', ['/a'], { windowsHide: true }).unref();
          return sendJson(200, { ok: true, message: '已取消目标电脑的计划关机/重启' });
        }
        if (action === 'lock') {
          spawn('rundll32.exe', ['user32.dll,LockWorkStation'], { windowsHide: true }).unref();
          return sendJson(200, { ok: true, message: '已锁定目标电脑屏幕' });
        }
        if (action === 'sleep') {
          spawn('rundll32.exe', ['powrprof.dll,SetSuspendState', '0,1,0'], { windowsHide: true }).unref();
          return sendJson(200, { ok: true, message: '已下发睡眠指令' });
        }
        if (action === 'screen_off') {
          const ps = 'Add-Type -Name Mon -Namespace Erii -MemberDefinition "[DllImport(\\"user32.dll\\")] public static extern int SendMessage(int hWnd, int hMsg, int wParam, int lParam);"; [Erii.Mon]::SendMessage(0xffff, 0x0112, 0xf170, 2) | Out-Null';
          execFile('powershell.exe', ['-NoProfile', '-Command', ps], { windowsHide: true }, () => {});
          return sendJson(200, { ok: true, message: '已关闭目标电脑显示器（隐私息屏）' });
        }
        if (action === 'mute') {
          const ps = '(New-Object -ComObject WScript.Shell).SendKeys([char]173)';
          execFile('powershell.exe', ['-NoProfile', '-Command', ps], { windowsHide: true }, () => {});
          return sendJson(200, { ok: true, message: '已切换目标电脑静音状态' });
        }
        return sendJson(400, { ok: false, error: '未知的电源指令' });
      });
      return;
    }

    sendJson(404, { ok: false, error: 'not found' });
  });

  // HTTP CONNECT tunnel for zero-dependency TCP port mapping via peer
  controlServer.on('connect', (req, clientSocket, head) => {
    const data = loadAppData();
    const expectedToken = getAuthToken(data.config);
    const gotToken = String(req.headers['x-erii-token'] || '');
    if (!expectedToken || gotToken !== expectedToken) {
      clientSocket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      return clientSocket.destroy();
    }
    const parts = String(req.url || '').split(':');
    const targetPort = parseInt(parts.pop(), 10);
    const targetHost = parts.join(':').replace(/^\[|\]$/g, '');
    if (!targetHost || !targetPort || targetPort < 1 || targetPort > 65535) {
      clientSocket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      return clientSocket.destroy();
    }
    const remoteSocket = net.connect(targetPort, targetHost, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length) remoteSocket.write(head);
      remoteSocket.pipe(clientSocket);
      clientSocket.pipe(remoteSocket);
    });
    remoteSocket.on('error', () => {
      try { clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n'); } catch {}
      clientSocket.destroy();
    });
    clientSocket.on('error', () => remoteSocket.destroy());
    clientSocket.on('close', () => remoteSocket.destroy());
    remoteSocket.on('close', () => clientSocket.destroy());
  });

  controlServer.on('error', (err) => {
    writeLog('WARN', `Control server error: ${err.code || err.message}`);
    if (err && err.code === 'EADDRINUSE' && controlServerRetryCount < 5 && !isQuitting) {
      controlServerRetryCount += 1;
      setTimeout(() => {
        try {
          if (controlServer) {
            controlServer.close();
            controlServer = null;
          }
        } catch {}
        startControlServer();
      }, 2000);
    }
  });
  controlServer.listen(CONTROL_PORT, '0.0.0.0', () => {
    controlServerRetryCount = 0;
  });
}

// ===================== LAN peer-to-peer auto update =====================
let updateInProgress = false;
let installerHashCache = null;
let asarHashCache = null;
const peerVersionCheckedAt = new Map();

function getLocalAsarPath() {
  if (!app.isPackaged) return null;
  const p = path.join(process.resourcesPath, 'app.asar');
  return fs.existsSync(p) ? p : null;
}

function getAsarInfo() {
  return new Promise((resolve) => {
    const p = getLocalAsarPath();
    if (!p) return resolve(null);
    let st;
    try { st = fs.statSync(p); } catch { return resolve(null); }
    if (asarHashCache && asarHashCache.path === p &&
      asarHashCache.mtimeMs === st.mtimeMs && asarHashCache.size === st.size) {
      return resolve(asarHashCache);
    }
    const hash = crypto.createHash('sha256');
    fs.createReadStream(p)
      .on('data', (c) => hash.update(c))
      .on('error', () => resolve(null))
      .on('end', () => {
        asarHashCache = { path: p, mtimeMs: st.mtimeMs, size: st.size, sha256: hash.digest('hex') };
        resolve(asarHashCache);
      });
  });
}

function getLocalInstallerPath() {
  if (!app.isPackaged) return null;
  const p = path.join(path.dirname(process.execPath), 'update', 'EriiRemote-Setup.exe');
  return fs.existsSync(p) ? p : null;
}

function getInstallerInfo() {
  return new Promise((resolve) => {
    const p = getLocalInstallerPath();
    if (!p) return resolve(null);
    let st;
    try { st = fs.statSync(p); } catch { return resolve(null); }
    if (installerHashCache && installerHashCache.path === p &&
      installerHashCache.mtimeMs === st.mtimeMs && installerHashCache.size === st.size) {
      return resolve(installerHashCache);
    }
    const hash = crypto.createHash('sha256');
    fs.createReadStream(p)
      .on('data', (c) => hash.update(c))
      .on('error', () => resolve(null))
      .on('end', () => {
        installerHashCache = { path: p, mtimeMs: st.mtimeMs, size: st.size, sha256: hash.digest('hex') };
        resolve(installerHashCache);
      });
  });
}

function compareVersions(a, b) {
  const pa = String(a || '0').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '0').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d > 0 ? 1 : -1;
  }
  return 0;
}

function notifyRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function downloadFileFromPeer(ip, token, reqPath, dest, expectedSha, expectedSize) {
  return new Promise((resolve) => {
    const tmp = `${dest}.part`;
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      if (!ok) { try { fs.rmSync(tmp, { force: true }); } catch {} }
      resolve(ok);
    };
    const req = http.request({
      hostname: ip,
      port: CONTROL_PORT,
      path: reqPath,
      method: 'GET',
      timeout: 120000,
      headers: { 'X-Erii-Token': token }
    }, (res) => {
      if (res.statusCode !== 200) { res.resume(); return finish(false); }
      const hash = crypto.createHash('sha256');
      const out = fs.createWriteStream(tmp);
      let received = 0;
      let lastPct = -1;
      res.on('data', (chunk) => {
        hash.update(chunk);
        received += chunk.length;
        if (expectedSize) {
          const pct = Math.floor((received * 100) / expectedSize);
          if (pct !== lastPct && pct % 20 === 0) {
            lastPct = pct;
            notifyRenderer('update-status', { stage: 'downloading', percent: pct });
          }
        }
      });
      res.on('error', () => finish(false));
      out.on('error', () => finish(false));
      out.on('finish', () => {
        out.close(() => {
          if (hash.digest('hex') !== expectedSha) return finish(false);
          try {
            fs.renameSync(tmp, dest);
            finish(true);
          } catch {
            finish(false);
          }
        });
      });
      res.pipe(out);
    });
    req.on('timeout', () => { req.destroy(); finish(false); });
    req.on('error', () => finish(false));
    req.end();
  });
}

let lastBatchUpdateCheckAt = 0;

function sanitizePeerUris(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const s = String(item || '').trim();
    if (!s || !/^(tcp|udp|wg|ws|wss|quic):\/\//i.test(s)) continue;
    if (!seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
    if (out.length >= 30) break;
  }
  return out;
}

function applySyncedPeers(incomingPeers, incomingTs, fromName) {
  const data = loadAppData();
  if (data.config.auto_sync_peers === false) return false;
  const ts = Number(incomingTs) || 0;
  const localTs = Number(data.config.peers_updated_at) || 0;
  if (ts <= localTs) return false;
  const clean = sanitizePeerUris(incomingPeers);
  if (!clean.length) return false;
  const curStr = JSON.stringify(sanitizePeerUris(data.config.public_peers));
  const newStr = JSON.stringify(clean);
  data.config.peers_updated_at = ts;
  if (curStr === newStr) {
    saveAppData(data);
    return false;
  }
  data.config.public_peers = clean;
  saveAppData(data);
  writeLog('INFO', `Auto-synced ${clean.length} public_peers from ${fromName} (ts=${ts})`);
  notifyRenderer('update-status', { stage: 'peers-synced', count: clean.length, from: fromName });
  if (engineMode === 'builtin' && !isQuitting) {
    startEasyTierEngine(true).catch(() => {});
  }
  return true;
}

async function findHighestPeerUpdate(peers, token) {
  const validPeers = (peers || []).filter((p) => p && p.ipv4);
  if (!token || !validPeers.length) return null;

  const probed = await Promise.all(validPeers.map(async (p) => {
    const res = await httpJsonRequest(p.ipv4, 'GET', '/api/version', null, token, 2500);
    if (res.status !== 200 || !res.data || !res.data.version) return null;
    return { peer: p, data: res.data };
  }));

  const latest = loadAppData();
  let dirty = false;
  let best = null;
  let bestPeersItem = null;
  for (const item of probed) {
    if (!item) continue;
    const key = item.peer.hostname || item.peer.ipv4;
    if (!latest.knownDevices[key]) {
      latest.knownDevices[key] = { hostname: item.peer.hostname, ipv4: item.peer.ipv4, lastSeen: Date.now() };
    }
    if (latest.knownDevices[key].appVersion !== item.data.version) {
      latest.knownDevices[key].appVersion = item.data.version;
      dirty = true;
    }
    if (Array.isArray(item.data.public_peers) && item.data.public_peers.length && Number(item.data.peers_updated_at) > 0) {
      if (!bestPeersItem || Number(item.data.peers_updated_at) > Number(bestPeersItem.data.peers_updated_at)) {
        bestPeersItem = item;
      }
    }
    const asar = item.data.asar;
    const inst = item.data.installer;
    if ((!asar || !asar.sha256) && (!inst || !inst.sha256)) continue;
    if (compareVersions(item.data.version, app.getVersion()) <= 0) continue;
    if (!best || compareVersions(item.data.version, best.data.version) > 0) {
      best = item;
    }
  }
  if (dirty) saveAppData(latest);
  if (bestPeersItem) {
    applySyncedPeers(
      bestPeersItem.data.public_peers,
      bestPeersItem.data.peers_updated_at,
      bestPeersItem.peer.hostname || bestPeersItem.peer.ipv4
    );
  }
  return best;
}

const probedVerIps = new Set();
async function probePeerVersionIfMissing(peer, data, token) {
  if (!token || !peer.ipv4) return;
  const key = peer.hostname || peer.ipv4;
  if (probedVerIps.has(peer.ipv4)) return;
  probedVerIps.add(peer.ipv4);
  setTimeout(() => probedVerIps.delete(peer.ipv4), 60000);
  const res = await httpJsonRequest(peer.ipv4, 'GET', '/api/version', null, token, 2000);
  if (res.status === 200 && res.data && res.data.version) {
    const latest = loadAppData();
    if (!latest.knownDevices[key]) {
      latest.knownDevices[key] = { hostname: peer.hostname, ipv4: peer.ipv4, lastSeen: Date.now() };
    }
    if (latest.knownDevices[key].appVersion !== res.data.version) {
      latest.knownDevices[key].appVersion = res.data.version;
      saveAppData(latest);
    }
  }
}

function launchDetachedPs1ViaVbs(dir, ps1Path) {
  // Empirically verified on Windows: wscript.exe + WScript.Shell.Run(..., 0, False)
  // launches a truly detached, zero-window PowerShell process that 100% survives app.exit(0).
  const vbsPath = path.join(dir, 'launch-update.vbs');
  const vbsContent = [
    'Set sh = CreateObject("WScript.Shell")',
    `sh.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File ""${ps1Path}""", 0, False`
  ].join('\r\n') + '\r\n';
  fs.writeFileSync(vbsPath, vbsContent, 'utf8');
  execFileSync('wscript.exe', [vbsPath], { windowsHide: true });
}

async function checkAllPeersUpdate(peers, token, force = false) {
  if (!token || updateInProgress) return false;
  if (!force && Date.now() - lastBatchUpdateCheckAt < 60 * 1000) return false;
  lastBatchUpdateCheckAt = Date.now();

  const best = await findHighestPeerUpdate(peers, token);
  if (!best) return false;

  const peer = best.peer;
  const res = { status: 200, data: best.data };
  const key = peer.hostname || peer.ipv4;
  const latest = loadAppData();

  if (!app.isPackaged) return false;
  const asarInfo = res.data.asar;
  const inst = res.data.installer;

  // By default only notify the user instead of killing a remote machine unattended.
  if (!force && latest.config.auto_update !== true) {
    notifyRenderer('update-status', { stage: 'available', version: res.data.version, from: key });
    return false;
  }
  if (updateInProgress) return false;

  updateInProgress = true;
  const version = res.data.version;
  const escPs = (s) => String(s || '').replace(/'/g, "''");
  try {
    notifyRenderer('update-status', { stage: 'found', version, from: key });
    const dir = path.join(app.getPath('userData'), 'updates');
    fs.mkdirSync(dir, { recursive: true });
    const updLog = path.join(app.getPath('userData'), 'logs', 'updater.log');
    const ps1Path = path.join(dir, 'run-update.ps1');

    // Preferred fast path: 140KB app.asar hot-swap (keeps easytier-core.exe & RDP alive, ~2s restart!)
    if (asarInfo && asarInfo.sha256 && getLocalAsarPath()) {
      writeLog('INFO', `Downloading fast asar update v${version} from ${key} (${peer.ipv4})...`);
      const newAsar = path.join(dir, `app-${version}.asar`);
      const ok = await downloadFileFromPeer(peer.ipv4, token, '/api/asar', newAsar, asarInfo.sha256, asarInfo.size);
      if (ok) {
        writeLog('INFO', `Verified asar v${version}, launching hot-swap updater via wscript...`);
        notifyRenderer('update-status', { stage: 'installing', version });
        const targetAsar = getLocalAsarPath();
        setTimeout(() => {
          const ps1Content = [
            '$ErrorActionPreference = "Continue"',
            `$log = '${escPs(updLog)}'`,
            'function Log($m) { Add-Content -Path $log -Value ("[" + (Get-Date -Format "yyyy-MM-dd HH:mm:ss") + "] " + $m) -Encoding UTF8 }',
            `Log "Asar hot-swap updater started for v${version} (oldPid=${process.pid})"`,
            'Start-Sleep -Seconds 2',
            `Stop-Process -Id ${process.pid} -Force -ErrorAction SilentlyContinue`,
            'Start-Sleep -Milliseconds 500',
            `$src = '${escPs(newAsar)}'`,
            `$dst = '${escPs(targetAsar)}'`,
            '$swapped = $false',
            'for ($i = 0; $i -lt 10; $i++) {',
            '  try {',
            '    Copy-Item -LiteralPath $src -Destination $dst -Force -ErrorAction Stop',
            '    $swapped = $true',
            '    break',
            '  } catch {',
            '    Log "Copy retry $i failed: $($_.Exception.Message)"',
            '    Start-Sleep -Milliseconds 500',
            '  }',
            '}',
            'Log "Asar swap result: $swapped"',
            `$exePath = '${escPs(process.execPath)}'`,
            'if (Test-Path -LiteralPath $exePath) {',
            '  Log "Relaunching: $exePath"',
            '  Start-Process -FilePath $exePath',
            '}',
            `Remove-Item -LiteralPath '${escPs(ps1Path)}' -Force -ErrorAction SilentlyContinue`
          ].join('\r\n') + '\r\n';
          fs.writeFileSync(ps1Path, '\uFEFF' + ps1Content, 'utf8');
          try {
            launchDetachedPs1ViaVbs(dir, ps1Path);
          } catch (e) {
            writeLog('ERROR', `wscript launch failed: ${e.message || e}`);
            updateInProgress = false;
            return;
          }
          isQuitting = true;
          // Do NOT kill easytierProc so EasyTier tunnel & RDP stay connected during the 2-second relaunch!
          if (controlServer) { try { controlServer.close(); } catch {} }
          app.exit(0);
        }, 800);
        return true;
      }
      writeLog('WARN', `Asar download failed, falling back to full installer if available`);
    }

    // Fallback: full NSIS installer via verified wscript launcher
    if (!inst || !inst.sha256) {
      notifyRenderer('update-status', { stage: 'failed', version });
      updateInProgress = false;
      return false;
    }
    writeLog('INFO', `Found full installer update v${version} from ${key} (${peer.ipv4}), downloading...`);
    const dest = path.join(dir, `EriiRemote-Setup-${version}.exe`);
    const ok = await downloadFileFromPeer(peer.ipv4, token, '/api/installer', dest, inst.sha256, inst.size);
    if (!ok) {
      writeLog('ERROR', `Failed to download/verify installer v${version} from ${peer.ipv4}`);
      notifyRenderer('update-status', { stage: 'failed', version });
      updateInProgress = false;
      return false;
    }
    writeLog('INFO', `Downloaded & verified v${version}, launching silent installer via wscript...`);
    notifyRenderer('update-status', { stage: 'installing', version });
    setTimeout(async () => {
      const ps1Content = [
        '$ErrorActionPreference = "Continue"',
        `$log = '${escPs(updLog)}'`,
        'function Log($m) { Add-Content -Path $log -Value ("[" + (Get-Date -Format "yyyy-MM-dd HH:mm:ss") + "] " + $m) -Encoding UTF8 }',
        'Log "Full installer updater started"',
        'Start-Sleep -Seconds 3',
        `$installer = '${escPs(dest)}'`,
        `$exePath = '${escPs(process.execPath)}'`,
        'Log "Running silent installer: $installer"',
        'try {',
        '  $p = Start-Process -FilePath $installer -ArgumentList "/S" -Wait -PassThru',
        '  Log "Installer exited with code: $($p.ExitCode)"',
        '} catch {',
        '  Log "Installer error: $($_.Exception.Message)"',
        '}',
        'Start-Sleep -Seconds 2',
        '$candidates = @($exePath, (Join-Path $env:ProgramFiles "Erii远程\\Erii远程.exe"), (Join-Path $env:LOCALAPPDATA "Programs\\erii-remote\\Erii远程.exe"))',
        'foreach ($c in $candidates) {',
        '  if ($c -and (Test-Path -LiteralPath $c)) {',
        '    Log "Relaunching: $c"',
        '    Start-Process -FilePath $c',
        '    break',
        '  }',
        '}',
        `Remove-Item -LiteralPath '${escPs(ps1Path)}' -Force -ErrorAction SilentlyContinue`
      ].join('\r\n') + '\r\n';
      fs.writeFileSync(ps1Path, '\uFEFF' + ps1Content, 'utf8');
      try {
        launchDetachedPs1ViaVbs(dir, ps1Path);
      } catch (e) {
        writeLog('ERROR', `wscript launch failed: ${e.message || e}`);
        updateInProgress = false;
        return;
      }
      isQuitting = true;
      if (easytierProc && easytierProc.pid) {
        await killProcessSync(easytierProc.pid);
      }
      if (controlServer) { try { controlServer.close(); } catch {} }
      app.exit(0);
    }, 1000);
    return true;
  } catch (e) {
    writeLog('ERROR', `Update flow error: ${e.message || e}`);
    updateInProgress = false;
    return false;
  }
}

function ensureFirewallRule() {
  execFile('netsh', ['advfirewall', 'firewall', 'show', 'rule', 'name=EriiRemote-Control'], { windowsHide: true }, (err, stdout) => {
    if (!err && String(stdout).includes('EriiRemote-Control')) return;
    execFile('netsh', [
      'advfirewall', 'firewall', 'add', 'rule', 'name=EriiRemote-Control',
      'dir=in', 'action=allow', 'protocol=TCP', `localport=${CONTROL_PORT}`, 'profile=any'
    ], { windowsHide: true }, () => {});
  });
  // Allow EriiRemote.exe inbound UDP/TCP on all profiles so WebRTC media & DataChannel over EasyTier are never blocked by Windows Firewall
  if (app.isPackaged) {
    execFile('netsh', ['advfirewall', 'firewall', 'delete', 'rule', 'name=EriiRemote-WebRTC-App'], { windowsHide: true }, () => {
      execFile('netsh', [
        'advfirewall', 'firewall', 'add', 'rule', 'name=EriiRemote-WebRTC-App',
        'dir=in', 'action=allow', `program=${process.execPath}`, 'enable=yes', 'profile=any'
      ], { windowsHide: true }, () => {});
    });
  }
}

// Enable WDDM graphics display driver for RDP ("Use WDDM graphics display driver for Remote Desktop Connections")
function ensureRdpWddmPolicy() {
  const key = 'HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows NT\\Terminal Services';
  execFile('reg', ['add', key, '/v', 'fEnableWddmDriver', '/t', 'REG_DWORD', '/d', '1', '/f'], { windowsHide: true }, () => {});
}

// Toggle Microsoft official RDP client UDP transport policy (fClientDisableUDP)
function applyRdpUdpPolicy(disableUdp) {
  const key = 'HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows NT\\Terminal Services\\Client';
  const val = disableUdp ? '1' : '0';
  execFile('reg', ['add', key, '/v', 'fClientDisableUDP', '/t', 'REG_DWORD', '/d', val, '/f'], { windowsHide: true }, () => {});
}

function checkExternalEasyTier() {
  return new Promise((resolve) => {
    execFile('tasklist', ['/FI', 'IMAGENAME eq easytier-core.exe', '/NH'], { windowsHide: true }, (err, stdout) => {
      if (err) return resolve(false);
      resolve(String(stdout).toLowerCase().includes('easytier-core.exe'));
    });
  });
}

function killProcessSync(pid) {
  return new Promise((resolve) => {
    if (!pid) return resolve();
    execFile('taskkill', ['/F', '/T', '/PID', String(pid)], { windowsHide: true }, () => resolve());
  });
}

function getUserStoppedFlagPath() {
  return path.join(app.getPath('userData'), 'user-stopped.flag');
}

function setUserStoppedFlag(stopped) {
  try {
    const p = getUserStoppedFlagPath();
    if (stopped) {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, String(Date.now()), 'utf8');
    } else if (fs.existsSync(p)) {
      fs.rmSync(p, { force: true });
    }
  } catch {}
}

function writeGuardianVbs() {
  const vbsPath = path.join(app.getPath('userData'), 'guardian.vbs');
  const flagPath = getUserStoppedFlagPath();
  const exePath = process.execPath;
  const exeName = path.basename(exePath);
  const escVbs = (s) => String(s || '').replace(/"/g, '""');
  const vbs = [
    'On Error Resume Next',
    'Set fso = CreateObject("Scripting.FileSystemObject")',
    `If fso.FileExists("${escVbs(flagPath)}") Then WScript.Quit 0`,
    `If Not fso.FileExists("${escVbs(exePath)}") Then WScript.Quit 0`,
    'Set wmi = GetObject("winmgmts://./root/cimv2")',
    `Set procs = wmi.ExecQuery("SELECT ProcessId FROM Win32_Process WHERE Name = '${exeName.replace(/'/g, "''")}'")`,
    'If procs.Count = 0 Then',
    '  Set sh = CreateObject("WScript.Shell")',
    `  sh.Run """${escVbs(exePath)}"" --minimized", 0, False`,
    'End If'
  ].join('\r\n') + '\r\n';
  fs.mkdirSync(path.dirname(vbsPath), { recursive: true });
  fs.writeFileSync(vbsPath, vbs, 'utf8');
  return vbsPath;
}

// Zero-resident-RAM crash guardian via Windows Task Scheduler (runs 30ms every 3 min, 0 MB idle RAM)
function ensureWindowsGuardian(enable) {
  return new Promise((resolve) => {
    if (!app.isPackaged) return resolve({ ok: true, skipped: true });
    const guardTask = 'EriiRemote_Guardian';
    if (!enable) {
      execFile('schtasks', ['/Delete', '/TN', guardTask, '/F'], { windowsHide: true }, () => resolve({ ok: true }));
      return;
    }
    try {
      const vbsPath = writeGuardianVbs();
      const esc = (s) => String(s || '').replace(/'/g, "''");
      const ps = [
        `$action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument '//B //Nologo "${esc(vbsPath)}"'`,
        `$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 3)`,
        `$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Highest`,
        `$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 1)`,
        `Register-ScheduledTask -TaskName '${guardTask}' -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null`
      ].join('; ');
      execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], { windowsHide: true, timeout: 15000 }, (err) => {
        if (!err) writeLog('INFO', 'Windows crash guardian task (EriiRemote_Guardian) registered (3-min interval, 0 MB idle)');
        resolve({ ok: !err });
      });
    } catch {
      resolve({ ok: false });
    }
  });
}

function setWindowsAutoStart(enable) {
  return new Promise((resolve) => {
    try { app.setLoginItemSettings({ openAtLogin: false }); } catch {}
    if (!app.isPackaged) return resolve({ ok: true, skipped: true });
    const taskName = 'EriiRemote_AutoStart';
    if (enable) {
      const esc = (s) => String(s || '').replace(/'/g, "''");
      const ps = [
        `$action = New-ScheduledTaskAction -Execute '${esc(process.execPath)}' -Argument '--minimized'`,
        `$trigger = New-ScheduledTaskTrigger -AtLogOn`,
        `$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Highest`,
        `$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Days 0) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)`,
        `Register-ScheduledTask -TaskName '${taskName}' -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null`
      ].join('; ');
      execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], { windowsHide: true, timeout: 15000 }, async (err, _stdout, stderr) => {
        await ensureWindowsGuardian(true);
        if (!err) return resolve({ ok: true });
        // Fallback to schtasks if PowerShell ScheduledTasks module fails
        execFile('schtasks', [
          '/Create', '/TN', taskName,
          '/TR', `"${process.execPath}" --minimized`,
          '/SC', 'ONLOGON',
          '/RL', 'HIGHEST',
          '/F'
        ], { windowsHide: true }, (err2, _out2, stderr2) => {
          resolve({ ok: !err2, error: err2 ? String(stderr2 || stderr || err2.message) : '' });
        });
      });
    } else {
      ensureWindowsGuardian(false).then(() => {
        execFile('schtasks', ['/Delete', '/TN', taskName, '/F'], { windowsHide: true }, () => {
          resolve({ ok: true });
        });
      });
    }
  });
}

async function startEasyTierEngine(forceRestart = false) {
  const data = loadAppData();
  const cfg = data.config;

  if (forceRestart) {
    manualStoppingEngine = true;
    if (engineRestartTimer) { clearTimeout(engineRestartTimer); engineRestartTimer = null; }
    if (easytierProc) {
      const oldProc = easytierProc;
      easytierProc = null;
      await killProcessSync(oldProc.pid);
      await new Promise((r) => setTimeout(r, 600));
    } else if (engineMode === 'external' || await checkExternalEasyTier()) {
      // Stop standalone easytier-core.exe so the new config (e.g. static IP) can take effect
      await new Promise((r) => {
        execFile('taskkill', ['/F', '/IM', 'easytier-core.exe'], { windowsHide: true }, () => r());
      });
      await new Promise((r) => setTimeout(r, 700));
    }
    manualStoppingEngine = false;
  }

  if (!easytierProc) {
    const externalRunning = await checkExternalEasyTier();
    if (externalRunning) {
      engineMode = 'external';
      engineLastError = '';
      return {
        ok: true,
        mode: 'external',
        note: forceRestart ? '检测到系统后台 EasyTier 服务仍在运行，配置未覆盖该外部服务' : ''
      };
    }
  } else {
    engineMode = 'builtin';
    return { ok: true, mode: 'builtin' };
  }

  if (!cfg.network_name || !cfg.network_name.trim() || !cfg.network_secret || !cfg.network_secret.trim()) {
    engineMode = 'unconfigured';
    engineLastError = '请先在设置中配置局域网名称和密钥';
    return { ok: false, mode: 'unconfigured', error: engineLastError };
  }

  const coreExe = getResourcePath('easytier', 'easytier-core.exe');
  if (!fs.existsSync(coreExe)) {
    engineMode = 'error';
    engineLastError = '未找到内置 easytier-core.exe，请先运行 npm run download-easytier';
    return { ok: false, error: engineLastError };
  }

  const args = [
    '-r', '127.0.0.1:25888',
    '--network-name', cfg.network_name.trim(),
    '--network-secret', cfg.network_secret.trim(),
    '--hostname', (cfg.hostname || os.hostname()).trim(),
    '--enable-kcp-proxy'
  ];
  if (!cfg.use_dhcp && cfg.static_ip && cfg.static_ip.trim()) {
    args.push('--ipv4', cfg.static_ip.trim());
  } else {
    args.push('--dhcp');
  }
  const peers = Array.isArray(cfg.public_peers) ? cfg.public_peers : [];
  for (const p of peers) {
    if (p && p.trim()) args.push('-p', p.trim());
  }

  try {
    engineLastError = '';
    // CRITICAL: ignore stdout so the 64KB Windows pipe buffer NEVER fills up and deadlocks easytier-core's RPC server!
    const proc = spawn(coreExe, args, {
      cwd: path.dirname(coreExe),
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe']
    });
    easytierProc = proc;
    engineMode = 'builtin';
    writeLog('INFO', `Started built-in easytier-core (pid=${proc.pid}, dhcp=${Boolean(cfg.use_dhcp)}, static=${cfg.static_ip || ''})`);

    proc.stderr.on('data', (chunk) => {
      if (easytierProc !== proc) return;
      const msg = chunk.toString('utf-8').trim();
      if (msg) {
        engineLastError = msg.slice(-300);
        writeLog('WARN', `easytier-core stderr: ${engineLastError}`);
      }
    });
    proc.on('exit', (code) => {
      if (easytierProc !== proc) return;
      writeLog('WARN', `easytier-core exited with code ${code}`);
      easytierProc = null;
      if (!isQuitting && !manualStoppingEngine) {
        engineMode = code === 0 ? 'stopped' : 'error';
        // Auto-heal: restart crashed easytier-core with exponential backoff (3s -> 6s -> 15s -> 30s)
        const delays = [3000, 6000, 15000, 30000];
        const delay = delays[Math.min(engineRestartAttempts, delays.length - 1)];
        engineRestartAttempts += 1;
        writeLog('INFO', `Watchdog scheduling easytier-core auto-restart #${engineRestartAttempts} in ${delay}ms`);
        if (engineRestartTimer) clearTimeout(engineRestartTimer);
        engineRestartTimer = setTimeout(() => {
          engineRestartTimer = null;
          if (!isQuitting && !easytierProc) startEasyTierEngine(false).catch(() => {});
        }, delay);
      }
    });
    engineRestartAttempts = 0;
    return { ok: true, mode: 'builtin' };
  } catch (e) {
    engineMode = 'error';
    engineLastError = String(e.message || e);
    writeLog('ERROR', `Failed to spawn easytier-core: ${engineLastError}`);
    return { ok: false, error: engineLastError };
  }
}

// Auto-probe peer MAC address from its EriiRemote control service (non-blocking)
const probedMacIps = new Set();
async function probePeerMacIfNeeded(peer, data, token) {
  if (!token || !peer.ipv4) return;
  const key = peer.hostname || peer.ipv4;
  const existing = data.knownDevices[key];
  if (existing && existing.mac) return;
  if (probedMacIps.has(peer.ipv4)) return;
  probedMacIps.add(peer.ipv4);
  setTimeout(() => probedMacIps.delete(peer.ipv4), 60000);

  const res = await httpJsonRequest(peer.ipv4, 'GET', '/api/info', null, token, 2000);
  if (res.status === 200 && res.data && res.data.mac) {
    const latest = loadAppData();
    if (!latest.knownDevices[key]) {
      latest.knownDevices[key] = { hostname: peer.hostname, ipv4: peer.ipv4, lastSeen: Date.now() };
    }
    latest.knownDevices[key].mac = normalizeMac(res.data.mac);
    saveAppData(latest);
  }
}

let inFlightPeerQuery = null;
let lastGoodPeerState = null;
let consecutivePeerFailures = 0;
let skipSlowPeerUntil = 0;

function runCliJson(cliExe, portalAddr, subcmd, timeoutMs) {
  return new Promise((resolve) => {
    const args = portalAddr ? ['-p', portalAddr, '-o', 'json', subcmd] : ['-o', 'json', subcmd];
    execFile(cliExe, args, { windowsHide: true, timeout: timeoutMs }, (err, stdout) => {
      if (err) return resolve({ ok: false });
      try {
        const list = JSON.parse(stdout);
        return resolve({ ok: true, list: Array.isArray(list) ? list : [] });
      } catch {
        return resolve({ ok: false });
      }
    });
  });
}

async function execCliPeer(cliExe, portalAddr) {
  if (Date.now() > skipSlowPeerUntil) {
    const peerRes = await runCliJson(cliExe, portalAddr, 'peer', 2500);
    if (peerRes.ok) return peerRes;
    // `easytier-cli peer` can hang when a public server RPC stalls; fall back to instant `route`
    writeLog('WARN', `easytier-cli peer (${portalAddr}) failed/timed out, switching to route fallback`);
    skipSlowPeerUntil = Date.now() + 2 * 60 * 1000;
  }
  const routeRes = await runCliJson(cliExe, portalAddr, 'route', 3000);
  if (!routeRes.ok) return { ok: false };
  const mapped = routeRes.list.map((r) => ({
    ipv4: String(r.ipv4 || '').split('/')[0].trim(),
    hostname: r.hostname || '',
    cost: r.next_hop_hostname === 'Local'
      ? 'Local'
      : (r.next_hop_ipv4 === 'DIRECT' ? 'p2p' : `relay(${r.path_len || 2})`),
    lat_ms: r.next_hop_lat !== undefined && r.next_hop_lat !== null ? String(r.next_hop_lat) : '-',
    nat_type: '-',
    tunnel_proto: r.next_hop_ipv4 === 'DIRECT' ? 'p2p' : 'relay',
    rx_bytes: '-',
    tx_bytes: '-'
  }));
  return { ok: true, list: mapped };
}

function queryPeers() {
  if (inFlightPeerQuery) return inFlightPeerQuery;
  inFlightPeerQuery = (async () => {
    try {
      if (engineMode === 'unconfigured') {
        lastGoodPeerState = null;
        return {
          ok: false,
          error: '待配置局域网密钥',
          peers: [],
          relays: [],
          local: null,
          engineMode,
          engineLastError
        };
      }
      const cliExe = getResourcePath('easytier', 'easytier-cli.exe');
      if (!fs.existsSync(cliExe)) {
        return { ok: false, error: '未找到 easytier-cli.exe', peers: [], relays: [], local: null, engineMode };
      }

      const portals = ['127.0.0.1:25888', '127.0.0.1:15888'];

      let cliRes = await execCliPeer(cliExe, portals[0]);
      if (!cliRes.ok) {
        cliRes = await execCliPeer(cliExe, portals[1]);
      }

      if (!cliRes.ok) {
        consecutivePeerFailures += 1;
        if (lastGoodPeerState && consecutivePeerFailures < 3) {
          return { ...lastGoodPeerState, engineMode, engineLastError };
        }
        return {
          ok: false,
          error: '正在连接异地局域网...',
          peers: [],
          relays: [],
          local: null,
          engineMode,
          engineLastError
        };
      }

      consecutivePeerFailures = 0;
      const list = cliRes.list;
      let local = null;
      const peers = [];
      const relays = [];
      for (const item of list) {
        if (item.cost === 'Local') {
          local = item;
        } else if (item.ipv4 && item.ipv4.trim() !== '') {
          peers.push(item);
        } else {
          relays.push(item);
        }
      }
      const data = loadAppData();
      const token = getAuthToken(data.config);
      let dirty = false;
      for (const p of peers) {
        const key = p.hostname || p.ipv4;
        const existing = data.knownDevices[key];
        if (!existing || existing.ipv4 !== p.ipv4) {
          data.knownDevices[key] = {
            ...(existing || {}),
            hostname: p.hostname,
            ipv4: p.ipv4,
            lastSeen: Date.now()
          };
          dirty = true;
        } else {
          data.knownDevices[key].lastSeen = Date.now();
        }
        probePeerMacIfNeeded(p, data, token);
        probePeerVersionIfMissing(p, data, token);
      }
      if (dirty) saveAppData(data);
      checkAllPeersUpdate(peers, token, false);

      const state = {
        ok: true,
        local,
        peers,
        relays,
        knownDevices: data.knownDevices,
        engineMode,
        engineLastError
      };
      lastGoodPeerState = state;
      return state;
    } finally {
      inFlightPeerQuery = null;
    }
  })();
  return inFlightPeerQuery;
}

function findMoonlightExe() {
  const candidates = [
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Moonlight Game Streaming', 'Moonlight.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Moonlight Game Streaming', 'Moonlight.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Moonlight Game Streaming', 'Moonlight.exe')
  ];
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

function createWindow(showNow = !START_MINIMIZED) {
  const iconPath = getAssetPath('icon.png');
  mainWindow = new BrowserWindow({
    width: 1080,
    height: 700,
    minWidth: 920,
    minHeight: 600,
    show: showNow,
    frame: false,
    title: 'Erii 远程',
    icon: iconPath,
    backgroundColor: '#f5f7fb',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: true
    }
  });

  mainWindow.loadFile(path.join(__dirname, 'index.html'));

  mainWindow.webContents.on('did-finish-load', () => {
    if (!showNow && mainWindow && !mainWindow.isDestroyed()) {
      notifyRenderer('window-visibility', false);
    }
  });

  // Auto-recover if Chromium renderer/GPU crashes (e.g. after Windows Modern Standby wake)
  mainWindow.webContents.on('render-process-gone', (_e, details) => {
    writeLog('ERROR', `Main renderer gone: reason=${details && details.reason} exitCode=${details && details.exitCode}, recreating hidden window...`);
    if (isQuitting) return;
    const wasVisible = Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible());
    try { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.destroy(); } catch {}
    mainWindow = null;
    setTimeout(() => {
      if (!isQuitting && !mainWindow) createWindow(wasVisible);
    }, 1500);
  });

  mainWindow.on('show', () => notifyRenderer('window-visibility', true));
  mainWindow.on('restore', () => notifyRenderer('window-visibility', true));
  mainWindow.on('minimize', () => notifyRenderer('window-visibility', false));
  mainWindow.on('hide', () => {
    notifyRenderer('window-visibility', false);
    // Trim Chromium cache when minimized to tray for minimal background memory footprint
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.session.clearCache().catch(() => {});
    }
  });

  mainWindow.on('close', (e) => {
    if (!isQuitting) {
      e.preventDefault();
      mainWindow.hide();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow(true);
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function createTray() {
  const iconImg = nativeImage.createFromPath(getAssetPath('icon.png')).resize({ width: 16, height: 16 });
  tray = new Tray(iconImg);
  tray.setToolTip('Erii 远程 - 异地局域网控制中心');
  const contextMenu = Menu.buildFromTemplate([
    { label: '打开 Erii 远程', click: () => showMainWindow() },
    { label: '重新连接局域网', click: () => startEasyTierEngine(true) },
    { type: 'separator' },
    {
      label: '退出程序',
      click: () => {
        isQuitting = true;
        setUserStoppedFlag(true);
        if (easytierProc) {
          try { easytierProc.kill(); } catch {}
        }
        if (controlServer) {
          try { controlServer.close(); } catch {}
        }
        app.quit();
      }
    }
  ]);
  tray.setContextMenu(contextMenu);
  tray.on('double-click', () => showMainWindow());
}

app.on('second-instance', () => {
  setUserStoppedFlag(false);
  showMainWindow();
});

app.whenReady().then(async () => {
  setUserStoppedFlag(false);
  writeLog('INFO', `EriiRemote v${app.getVersion()} starting (packaged=${app.isPackaged}, minimized=${START_MINIMIZED})`);
  createWindow(!START_MINIMIZED);
  createTray();
  getShareDir();
  startControlServer();
  ensureFirewallRule();
  ensureRdpWddmPolicy();
  const initCfg = loadAppData().config;
  applyRdpUdpPolicy(Boolean(initCfg.rdp_disable_udp));
  registerBossKeyShortcut(initCfg);
  if (initCfg.autoStart) ensureWindowsGuardian(true).catch(() => {});
  ensureRdpSigningCert().catch(() => {});
  ensureMsrdcInstalled().catch(() => {});
  if (findApolloExeGlobal()) ensureApolloCredsAndStart().catch(() => {});
  await startEasyTierEngine(false);
  // Main-process 60s lightweight watchdog: peer discovery, LAN update check, and dead-tunnel self-healing
  setInterval(async () => {
    if (isQuitting) return;
    if (engineMode === 'builtin' && !easytierProc && !engineRestartTimer) {
      writeLog('WARN', 'Watchdog: built-in easytier-core missing, restarting...');
      await startEasyTierEngine(false).catch(() => {});
    }
    const st = await queryPeers().catch(() => null);
    if (engineMode === 'builtin' && (!st || !st.ok) && consecutivePeerFailures >= 5) {
      writeLog('WARN', `Watchdog: ${consecutivePeerFailures} consecutive RPC failures, restarting easytier-core...`);
      consecutivePeerFailures = 0;
      await startEasyTierEngine(true).catch(() => {});
    }
  }, 60 * 1000);

  // Auto-heal EasyTier tunnel after Windows wakes from sleep / hibernate
  powerMonitor.on('resume', () => {
    writeLog('INFO', 'System resumed from sleep/hibernate, checking EasyTier tunnel in 4s...');
    setTimeout(async () => {
      if (isQuitting) return;
      const st = await queryPeers().catch(() => null);
      if ((!st || !st.ok) && engineMode === 'builtin') {
        writeLog('WARN', 'Post-resume check failed, restarting easytier-core...');
        await startEasyTierEngine(true).catch(() => {});
      }
    }, 4000);
  });
});

app.on('before-quit', () => {
  isQuitting = true;
  stopRtcHostSession();
  if (easytierProc) {
    try { easytierProc.kill(); } catch {}
  }
  if (controlServer) {
    try { controlServer.close(); } catch {}
  }
});

// IPC Handlers
ipcMain.on('win-minimize', () => mainWindow && mainWindow.minimize());
ipcMain.on('win-maximize', () => {
  if (!mainWindow) return;
  if (mainWindow.isMaximized()) mainWindow.unmaximize();
  else mainWindow.maximize();
});
ipcMain.on('win-close', () => mainWindow && mainWindow.hide());

ipcMain.handle('get-peers', () => queryPeers());
ipcMain.handle('get-app-data', () => {
  const d = loadAppData();
  d.localMac = getLocalNetworkMeta().primaryMac;
  d.appVersion = app.getVersion();
  d.shareDir = getShareDir();
  d.logFile = getLogFilePath();
  d.msrdcReady = Boolean(findMsrdcExe());
  d.msrdcState = d.msrdcReady ? 'installed' : msrdcInstallState;
  d.apolloReady = Boolean(findApolloExeGlobal());
  d.apolloState = d.apolloReady ? 'installed' : apolloInstallState;
  d.moonlightReady = Boolean(findMoonlightExe());
  d.moonlightState = d.moonlightReady ? 'installed' : moonlightInstallState;
  return d;
});

ipcMain.handle('save-config', async (_e, newCfg) => {
  const data = loadAppData();
  const oldPeersJson = JSON.stringify(sanitizePeerUris(data.config.public_peers));
  data.config = { ...data.config, ...newCfg };
  const newCleanPeers = sanitizePeerUris(data.config.public_peers);
  const peersChanged = newCleanPeers.length > 0 && JSON.stringify(newCleanPeers) !== oldPeersJson;
  if (peersChanged || (newCleanPeers.length > 0 && !data.config.peers_updated_at)) {
    data.config.public_peers = newCleanPeers;
    data.config.peers_updated_at = Date.now();
  }
  saveAppData(data);
  applyRdpUdpPolicy(Boolean(data.config.rdp_disable_udp));
  registerBossKeyShortcut(data.config);
  const autoRes = await setWindowsAutoStart(Boolean(data.config.autoStart));
  // Immediately push updated handshake nodes to all currently online peers before restarting local engine
  if (peersChanged && lastGoodPeerState && Array.isArray(lastGoodPeerState.peers) && lastGoodPeerState.peers.length) {
    const token = getAuthToken(data.config);
    const fromName = data.config.hostname || os.hostname();
    if (token) {
      Promise.all(lastGoodPeerState.peers.map((p) =>
        p && p.ipv4 ? httpJsonRequest(p.ipv4, 'POST', '/api/peers-sync', {
          public_peers: data.config.public_peers,
          peers_updated_at: data.config.peers_updated_at,
          from: fromName
        }, token, 2500) : Promise.resolve()
      )).catch(() => {});
    }
  }
  const res = await startEasyTierEngine(true);
  return { ok: true, engine: res, autoStart: autoRes };
});

ipcMain.handle('save-meta', (_e, patch) => {
  const data = loadAppData();
  if (patch.aliases) data.aliases = patch.aliases;
  if (patch.favorites) data.favorites = patch.favorites;
  if (patch.quickLaunches) data.quickLaunches = patch.quickLaunches;
  if (patch.knownDevices) data.knownDevices = patch.knownDevices;
  if (patch.default_connect_mode) data.config.default_connect_mode = patch.default_connect_mode;
  if (patch.apollo_options) data.config.apollo_options = { ...(data.config.apollo_options || {}), ...patch.apollo_options };
  saveAppData(data);
  return { ok: true };
});

// ===================== Microsoft Modern Remote Desktop (msrdc.exe) =====================
const MSRDC_MSI_URL = 'https://go.microsoft.com/fwlink/?linkid=2139369';
let msrdcInstallState = 'unknown'; // 'installed' | 'installing' | 'failed' | 'unknown'

function findMsrdcExe() {
  const candidates = [
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Remote Desktop', 'msrdc.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Remote Desktop', 'msrdc.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Apps', 'Remote Desktop', 'msrdc.exe')
  ];
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

function downloadFileWithRedirect(urlStr, destPath, redirectsLeft = 6) {
  return new Promise((resolve) => {
    const mod = urlStr.startsWith('https:') ? https : http;
    const req = mod.get(urlStr, { timeout: 60000 }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirectsLeft > 0) {
        res.resume();
        const nextUrl = new URL(res.headers.location, urlStr).toString();
        return downloadFileWithRedirect(nextUrl, destPath, redirectsLeft - 1).then(resolve);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return resolve({ ok: false, error: `HTTP ${res.statusCode}` });
      }
      const tmp = `${destPath}.part`;
      const out = fs.createWriteStream(tmp);
      res.on('error', (e) => { out.destroy(); resolve({ ok: false, error: String(e.message || e) }); });
      out.on('error', (e) => resolve({ ok: false, error: String(e.message || e) }));
      out.on('finish', () => {
        out.close(() => {
          try {
            fs.renameSync(tmp, destPath);
            resolve({ ok: true });
          } catch (e) {
            resolve({ ok: false, error: String(e.message || e) });
          }
        });
      });
      res.pipe(out);
    });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'timeout' }); });
    req.on('error', (e) => resolve({ ok: false, error: String(e.message || e) }));
  });
}

async function ensureMsrdcInstalled() {
  if (findMsrdcExe()) {
    msrdcInstallState = 'installed';
    return { ok: true, state: 'installed' };
  }
  if (msrdcInstallState === 'installing') {
    return { ok: false, state: 'installing' };
  }
  msrdcInstallState = 'installing';
  writeLog('INFO', 'Microsoft Remote Desktop (msrdc.exe) not found, downloading official MSI in background...');
  notifyRenderer('update-status', { stage: 'msrdc-installing' });
  try {
    const dir = path.join(app.getPath('userData'), 'updates');
    fs.mkdirSync(dir, { recursive: true });
    const msiPath = path.join(dir, 'RemoteDesktop_x64.msi');
    const dl = await downloadFileWithRedirect(MSRDC_MSI_URL, msiPath);
    if (!dl.ok) {
      msrdcInstallState = 'failed';
      writeLog('WARN', `Failed to download MSRDC MSI: ${dl.error}`);
      return { ok: false, state: 'failed', error: dl.error };
    }
    writeLog('INFO', `Downloaded MSRDC MSI (${msiPath}), installing silently...`);
    const exitCode = await new Promise((resolve) => {
      execFile('msiexec.exe', ['/i', msiPath, '/qn', '/norestart', 'ALLUSERS=1'], { windowsHide: true, timeout: 180000 }, (err) => {
        resolve(err ? (err.code || 1) : 0);
      });
    });
    try { fs.rmSync(msiPath, { force: true }); } catch {}
    if (findMsrdcExe()) {
      msrdcInstallState = 'installed';
      writeLog('INFO', `MSRDC installed successfully (exit=${exitCode})`);
      notifyRenderer('update-status', { stage: 'msrdc-ready' });
      return { ok: true, state: 'installed' };
    }
    msrdcInstallState = 'failed';
    writeLog('WARN', `MSRDC install finished (exit=${exitCode}) but msrdc.exe not found`);
    return { ok: false, state: 'failed' };
  } catch (e) {
    msrdcInstallState = 'failed';
    writeLog('ERROR', `MSRDC auto-install exception: ${e.message || e}`);
    return { ok: false, state: 'failed', error: String(e.message || e) };
  }
}

let cachedRdpSignerThumbprint = '';

function getRdpSignerCachePath() {
  return path.join(app.getPath('userData'), 'rdp-signer.json');
}

// Create/trust a local self-signed code-signing cert once so rdpsign.exe can sign .rdp files
// and suppress the "Unknown publisher / Remote Desktop Connection Security Warning" dialog.
function ensureRdpSigningCert() {
  return new Promise((resolve) => {
    const cachePath = getRdpSignerCachePath();
    if (cachedRdpSignerThumbprint) return resolve(cachedRdpSignerThumbprint);
    if (fs.existsSync(cachePath)) {
      try {
        const cached = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
        if (cached && cached.sha1) {
          cachedRdpSignerThumbprint = cached.sha1.toUpperCase();
          return resolve(cachedRdpSignerThumbprint);
        }
      } catch {}
    }

    const psScript = [
      '$ErrorActionPreference = "Stop"',
      '$subj = "CN=EriiRemote Local RDP Signer"',
      '$cert = Get-ChildItem Cert:\\CurrentUser\\My | Where-Object { $_.Subject -eq $subj -and $_.HasPrivateKey } | Select-Object -First 1',
      'if (-not $cert) {',
      '  $cert = New-SelfSignedCertificate -Subject $subj -Type CodeSigningCert -CertStoreLocation Cert:\\CurrentUser\\My -KeyExportPolicy Exportable -KeyLength 2048 -HashAlgorithm SHA256 -NotAfter (Get-Date).AddYears(10)',
      '}',
      '$tmpCer = Join-Path $env:TEMP ("erii-rdp-signer-" + $cert.Thumbprint + ".cer")',
      'Export-Certificate -Cert $cert -FilePath $tmpCer -Force | Out-Null',
      'Import-Certificate -FilePath $tmpCer -CertStoreLocation Cert:\\LocalMachine\\Root | Out-Null',
      'Import-Certificate -FilePath $tmpCer -CertStoreLocation Cert:\\LocalMachine\\TrustedPublisher | Out-Null',
      'Remove-Item -LiteralPath $tmpCer -Force -ErrorAction SilentlyContinue',
      '$sha1 = $cert.Thumbprint.ToUpper()',
      '$sha256 = ([BitConverter]::ToString($cert.GetCertHash("SHA256")) -replace "-", "").ToUpper()',
      '$regPath = "HKLM:\\SOFTWARE\\Policies\\Microsoft\\Windows NT\\Terminal Services"',
      'if (-not (Test-Path $regPath)) { New-Item -Path $regPath -Force | Out-Null }',
      '$existing = (Get-ItemProperty -Path $regPath -Name "TrustedCertThumbprints" -ErrorAction SilentlyContinue).TrustedCertThumbprints',
      '$list = @()',
      'if ($existing) { $list = ($existing -split ",") | ForEach-Object { $_.Trim().ToUpper() } | Where-Object { $_ } }',
      'if ($list -notcontains $sha1) { $list += $sha1 }',
      'Set-ItemProperty -Path $regPath -Name "TrustedCertThumbprints" -Value ($list -join ",") -Type String',
      'Write-Output ("OK:" + $sha256 + ":" + $sha1)'
    ].join('; ');

    execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psScript], { windowsHide: true, timeout: 25000 }, (err, stdout, stderr) => {
      if (err) {
        writeLog('WARN', `ensureRdpSigningCert failed: ${String(stderr || err.message).trim().slice(0, 200)}`);
        return resolve('');
      }
      const m = String(stdout || '').match(/OK:([0-9A-F]{64}):([0-9A-F]{40})/i);
      if (m) {
        cachedRdpSignerThumbprint = m[2].toUpperCase();
        try {
          fs.writeFileSync(cachePath, JSON.stringify({ sha256: m[1].toUpperCase(), sha1: cachedRdpSignerThumbprint }), 'utf8');
        } catch {}
        writeLog('INFO', `RDP local signing cert ready (sha1=${cachedRdpSignerThumbprint})`);
        return resolve(cachedRdpSignerThumbprint);
      }
      resolve('');
    });
  });
}

function trustRdpLocalDevice(target) {
  if (!target) return;
  const key = 'HKCU\\Software\\Microsoft\\Terminal Server Client\\LocalDevices';
  try {
    execFileSync('reg', ['add', key, '/v', target, '/t', 'REG_DWORD', '/d', '255', '/f'], { windowsHide: true });
  } catch {}
}

function writeMsrdcRdpFile(target) {
  const rdpDir = path.join(app.getPath('userData'), 'rdp');
  fs.mkdirSync(rdpDir, { recursive: true });
  const safeName = String(target || 'default').replace(/[^a-zA-Z0-9._-]/g, '_');
  const filePath = path.join(rdpDir, `${safeName}.rdp`);
  const multimon = Boolean(loadAppData().config.rdp_multimon);
  const content = [
    `full address:s:${target}`,
    `screen mode id:i:${multimon ? 2 : 1}`,
    'keyboardhook:i:1',
    'dynamic resolution:i:1',
    'smart sizing:i:0',
    'desktopwidth:i:1600',
    'desktopheight:i:900',
    'redirectclipboard:i:1',
    'redirectprinters:i:0',
    'redirectsmartcards:i:0',
    'redirectwebauthn:i:0',
    'redirectcomports:i:0',
    'redirectposdevices:i:0',
    'drivestoredirect:s:',
    `use multimon:i:${multimon ? 1 : 0}`,
    'authentication level:i:2',
    'prompt for credentials on client:i:1'
  ].join('\r\n') + '\r\n';
  // Write standard UTF-16LE with BOM so rdpsign.exe signs cleanly
  const buf = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(content, 'utf16le')]);
  fs.writeFileSync(filePath, buf);
  if (cachedRdpSignerThumbprint) {
    try {
      // Note: rdpsign.exe /sha256 expects the certificate's SHA-1 Thumbprint (not SHA-256 hash)
      execFileSync('rdpsign.exe', ['/sha256', cachedRdpSignerThumbprint, '/q', filePath], { windowsHide: true, timeout: 5000 });
    } catch (e) {
      writeLog('WARN', `rdpsign failed: ${e.message || e}`);
    }
  }
  return filePath;
}

// Ensure mstsc's Default.rdp enables smart sizing as fallback when msrdc.exe is not installed yet
function ensureRdpDynamicResolution() {
  try {
    const p = path.join(app.getPath('documents'), 'Default.rdp');
    const wanted = { 'dynamic resolution': 'i:1', 'smart sizing': 'i:1', 'keyboardhook': 'i:1' };
    let text = '';
    const exists = fs.existsSync(p);
    if (exists) {
      const buf = fs.readFileSync(p);
      text = (buf[0] === 0xff && buf[1] === 0xfe)
        ? buf.slice(2).toString('utf16le')
        : buf.toString('utf8').replace(/^\uFEFF/, '');
    }
    const lines = text.split(/\r?\n/).filter((l) => l.trim() !== '');
    let changed = !exists;
    for (const [k, v] of Object.entries(wanted)) {
      const line = `${k}:${v}`;
      const idx = lines.findIndex((l) => l.toLowerCase().startsWith(`${k}:`));
      if (idx >= 0) {
        if (lines[idx] !== line) { lines[idx] = line; changed = true; }
      } else {
        lines.push(line);
        changed = true;
      }
    }
    if (!changed) return;
    const out = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(lines.join('\r\n') + '\r\n', 'utf16le')]);
    if (exists) {
      // Default.rdp is a hidden file; open with r+ to avoid EPERM on Windows
      const fd = fs.openSync(p, 'r+');
      try {
        fs.ftruncateSync(fd, 0);
        fs.writeSync(fd, out, 0, out.length, 0);
      } finally {
        fs.closeSync(fd);
      }
    } else {
      fs.writeFileSync(p, out);
    }
  } catch {}
}

function toEriiDomain(hostname) {
  const label = String(hostname || '').trim().toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '');
  return label ? `${label}.erii` : '';
}

let lastHostsSignature = '';
function syncHostsEntries(entries) {
  try {
    const valid = (entries || [])
      .map((e) => ({ ip: String(e.ip || '').trim(), domain: toEriiDomain(e.hostname) }))
      .filter((e) => e.ip && e.domain);
    if (!valid.length) return false;
    const sig = valid.map((e) => `${e.ip}=${e.domain}`).sort().join('|');
    if (sig === lastHostsSignature) return true;

    const hostsPath = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'drivers', 'etc', 'hosts');
    const raw = fs.existsSync(hostsPath) ? fs.readFileSync(hostsPath, 'utf8') : '';
    const eol = raw.includes('\r\n') ? '\r\n' : '\n';
    const domains = new Set(valid.map((e) => e.domain));
    const lines = raw.split(/\r?\n/).filter((line) => {
      const m = line.match(/#\s*EriiRemote:([^\s]+)/);
      if (m && domains.has(m[1])) return false;
      return true;
    });
    while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
    for (const e of valid) {
      lines.push(`${e.ip} ${e.domain} # EriiRemote:${e.domain}`);
    }
    fs.writeFileSync(hostsPath, lines.join(eol) + eol, 'utf8');
    lastHostsSignature = sig;
    return true;
  } catch {
    return false;
  }
}

ipcMain.handle('connect-webrtc', (_e, { ip, hostname }) => {
  if (!ip) return { ok: false, error: '无效 IP' };
  const viewer = new BrowserWindow({
    width: 1280,
    height: 760,
    minWidth: 640,
    minHeight: 400,
    title: `Erii WebRTC · ${hostname || ip}`,
    icon: getAssetPath('icon.png'),
    backgroundColor: '#0b0f19',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'rtc-preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  const wcId = viewer.webContents.id;
  rtcViewerTargets.set(wcId, { ip, name: hostname || ip });
  viewer.on('closed', () => rtcViewerTargets.delete(wcId));
  viewer.loadFile(path.join(__dirname, 'rtc-viewer.html'));
  return { ok: true, target: ip, client: 'webrtc' };
});

ipcMain.handle('connect-apollo', async (_e, { ip, hostname, options }) => {
  if (!ip) return { ok: false, error: '无效 IP' };
  const exe = findMoonlightExe();
  if (!exe) {
    return { ok: false, notFound: true, error: '未检测到 Moonlight-Qt 客户端' };
  }
  const token = getAuthToken(loadAppData().config);
  if (token) {
    const st = await httpJsonRequest(ip, 'GET', '/api/apollo/status', null, token, 3500);
    if (st.status === 200 && st.data && st.data.ok && !st.data.installed) {
      return { ok: false, remoteApolloMissing: true, error: '目标电脑尚未安装 Apollo 被控端' };
    }
  }
  // Zero-PIN automatic bidirectional certificate pairing over 17988 before launching Moonlight stream!
  await autoPairApolloWithPeer(ip, hostname).catch(() => {});

  const opts = options || {};
  let resStr = String(opts.resolution || 'auto');
  if (resStr === 'auto') {
    try {
      const disp = screen.getPrimaryDisplay();
      const sf = disp.scaleFactor || 1;
      const w = Math.round((disp.size.width || 1920) * sf);
      const h = Math.round((disp.size.height || 1080) * sf);
      resStr = `${w}x${h}`;
    } catch {
      resStr = '1920x1080';
    }
  }
  const fps = String(Number(opts.fps) || 60);
  const bitrateKbps = String((Number(opts.bitrateMbps) || 25) * 1000);
  const displayMode = ['windowed', 'borderless', 'fullscreen'].includes(opts.displayMode) ? opts.displayMode : 'windowed';

  const args = [
    'stream',
    '--resolution', resStr,
    '--fps', fps,
    '--bitrate', bitrateKbps,
    '--display-mode', displayMode,
    '--capture-system-keys', 'always',
    '--absolute-mouse',
    '--quit-after',
    ip,
    'Desktop'
  ];
  writeLog('INFO', `Launching Moonlight-Qt: ${args.join(' ')}`);
  spawn(exe, args, { detached: true, stdio: 'ignore' }).unref();
  return { ok: true, target: ip, client: 'apollo-moonlight', resolution: resStr, fps, displayMode };
});

ipcMain.handle('install-apollo-remote', async (_e, ip) => {
  const token = getAuthToken(loadAppData().config);
  if (!token || !ip) return { ok: false, error: '请先配置局域网密钥' };
  const res = await httpJsonRequest(ip, 'POST', '/api/apollo/install', {}, token, 185000);
  if (res.status === 200 && res.data && res.data.ok) return { ok: true, message: '✅ 目标电脑已自动安装并启动 Apollo 被控端！' };
  return { ok: false, error: (res.data && res.data.error) || res.error || '远程安装 Apollo 失败（请确认目标电脑已升级至 v3.1.0+）' };
});

ipcMain.handle('rtc-get-screen-source', async () => {
  const tryGet = async () => {
    try {
      const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
      if (sources && sources.length > 0) return { ok: true, id: sources[0].id, name: sources[0].name };
    } catch (e) {
      writeLog('WARN', `desktopCapturer failed: ${e.message || e}`);
    }
    return null;
  };

  let hit = await tryGet();
  if (hit) return hit;

  // If the host PC was previously connected via RDP and disconnected, Windows leaves the session headless.
  // Re-attach the active user session to the physical console via tscon (requires Admin, which EriiRemote has).
  try {
    const ps = "$s = (quser 2>$null | Select-String -Pattern 'Disc|Active' | Select-Object -First 1); if($s){ $parts = ($s.ToString().Trim() -split '\\s+'); $id = $parts | Where-Object { $_ -match '^\\d+$' } | Select-Object -First 1; if($id){ tscon $id /dest:console 2>$null } }";
    await new Promise((r) => execFile('powershell.exe', ['-NoProfile', '-Command', ps], { windowsHide: true, timeout: 4000 }, () => r()));
    await new Promise((r) => setTimeout(r, 700));
  } catch {}

  hit = await tryGet();
  if (hit) return hit;

  return {
    ok: false,
    error: '目标电脑当前无可用桌面画面（常见原因：1. 目标机正处于锁屏界面；2. 此前用微软 RDP 连接后断开导致桌面会话挂起；3. 目标机未接显示器且未装虚拟屏）。建议先解锁目标机，或切到「Apollo 4K高刷 / 微软 RDP」连接。'
  };
});
ipcMain.on('rtc-host-answer', (_e, { reqId, payload }) => {
  const cb = rtcPendingOffers.get(reqId);
  if (cb) { rtcPendingOffers.delete(reqId); cb(payload); }
});
ipcMain.on('rtc-host-input', (_e, cmd) => {
  const proc = ensureInputAgent();
  if (proc && proc.stdin && !proc.stdin.destroyed && typeof cmd === 'string') {
    try { proc.stdin.write(cmd + '\n'); } catch {}
  }
});
ipcMain.handle('rtc-viewer-target', (e) => rtcViewerTargets.get(e.sender.id) || { ip: '', name: '' });
ipcMain.handle('rtc-send-offer', async (_e, { ip, offer }) => {
  const token = getAuthToken(loadAppData().config);
  if (!token || !ip) return { ok: false, error: '请先配置局域网密钥' };
  const res = await httpJsonRequest(ip, 'POST', '/api/rtc/offer', offer, token, 15000);
  if (res.status === 200 && res.data && res.data.ok) return res.data;
  return { ok: false, error: (res.data && res.data.error) || res.error || 'WebRTC 握手失败（请确认目标电脑已升级至 v3.0+）' };
});
ipcMain.handle('rtc-stop-peer', async (_e, ip) => {
  const token = getAuthToken(loadAppData().config);
  if (!token || !ip) return { ok: false };
  await httpJsonRequest(ip, 'POST', '/api/rtc/stop', {}, token, 3000);
  return { ok: true };
});
ipcMain.handle('apollo-pair-peer', async (_e, { ip, pin }) => {
  const token = getAuthToken(loadAppData().config);
  if (!token || !ip) return { ok: false, error: '请先配置局域网密钥' };
  const res = await httpJsonRequest(ip, 'POST', '/api/apollo/pair', { pin }, token, 6000);
  if (res.status === 200 && res.data && res.data.ok) return { ok: true };
  return { ok: false, error: (res.data && res.data.error) || res.error || '配对失败' };
});
ipcMain.handle('install-apollo-now', () => ensureApolloInstalled());
ipcMain.handle('install-moonlight-now', () => ensureMoonlightInstalled());
ipcMain.handle('install-vdd-local', () => installVirtualDisplayDriverLocal());
ipcMain.handle('install-vdd-remote', async (_e, ip) => {
  const token = getAuthToken(loadAppData().config);
  if (!token || !ip) return { ok: false, error: '请先配置局域网密钥' };
  const res = await httpJsonRequest(ip, 'POST', '/api/vdd/install', {}, token, 125000);
  if (res.status === 200 && res.data && res.data.ok) return res.data;
  return { ok: false, error: (res.data && res.data.error) || res.error || '远程安装失败（请确认目标电脑已升级至 v3.0.4+ 且能访问 GitHub）' };
});

ipcMain.handle('connect-rdp', async (_e, payload) => {
  const ip = typeof payload === 'string' ? payload : (payload && payload.ip);
  const hostname = typeof payload === 'object' && payload ? payload.hostname : '';
  if (!ip) return { ok: false, error: '无效 IP' };
  let target = ip;
  const domain = toEriiDomain(hostname);
  if (domain && syncHostsEntries([{ ip, hostname }])) {
    target = domain;
  }
  const msrdcExe = findMsrdcExe();
  if (msrdcExe) {
    trustRdpLocalDevice(target);
    if (!cachedRdpSignerThumbprint) await ensureRdpSigningCert();
    const rdpFile = writeMsrdcRdpFile(target);
    spawn(msrdcExe, [rdpFile], { detached: true, stdio: 'ignore' }).unref();
    return { ok: true, target, client: 'msrdc' };
  }
  ensureRdpDynamicResolution();
  spawn('mstsc.exe', [`/v:${target}`], { detached: true, stdio: 'ignore' }).unref();
  return { ok: true, target, client: 'mstsc' };
});

ipcMain.handle('connect-moonlight', (_e, ip) => {
  const exe = findMoonlightExe();
  if (!exe) {
    return { ok: false, notFound: true, message: '本机未检测到 Moonlight 客户端' };
  }
  spawn(exe, [], { detached: true, stdio: 'ignore' }).unref();
  return { ok: true, ip };
});

ipcMain.handle('open-smb', (_e, ip) => {
  if (!ip) return { ok: false };
  spawn('explorer.exe', [`\\\\${ip}`], { detached: true, stdio: 'ignore' }).unref();
  return { ok: true };
});

ipcMain.handle('open-url', (_e, url) => {
  if (url) shell.openExternal(url);
  return { ok: true };
});

ipcMain.handle('open-terminal', (_e, ip) => {
  if (!ip) return { ok: false };
  spawn('cmd.exe', ['/c', 'start', 'cmd.exe', '/k', `title Erii远程终端 - ${ip} && ping -n 4 ${ip}`], {
    detached: true,
    stdio: 'ignore',
    windowsHide: false
  }).unref();
  return { ok: true };
});

ipcMain.handle('ping-device', (_e, ip) => {
  return new Promise((resolve) => {
    execFile('ping', ['-n', '2', '-w', '1500', ip], { windowsHide: true }, (err, stdout) => {
      const out = String(stdout || '');
      const m = out.match(/(\d+)\s*ms/i);
      resolve({ ok: !err, ms: m ? Number(m[1]) : null, raw: out });
    });
  });
});

ipcMain.handle('remote-power', async (_e, { ip, action }) => {
  const data = loadAppData();
  const token = getAuthToken(data.config);
  if (!token) return { ok: false, error: '请先配置局域网密钥' };
  const res = await httpJsonRequest(ip, 'POST', '/api/power', { action }, token, 4000);
  if (res.status === 200 && res.data && res.data.ok) {
    return { ok: true, message: res.data.message || '指令已执行' };
  }
  if (res.status === 403) {
    return { ok: false, error: res.data.error || '目标设备未开启远程电源控制' };
  }
  if (res.status === 401) {
    return { ok: false, error: '密钥校验失败，请确保两端局域网密钥一致' };
  }
  return { ok: false, error: '无法连接目标电源服务（请确认目标电脑运行着 Erii 远程 v1.1+ 且放行 17988 端口）' };
});

ipcMain.handle('wake-device', async (_e, { mac, onlinePeerIps }) => {
  const clean = normalizeMac(mac);
  if (!clean) return { ok: false, error: 'MAC 地址格式无效（示例：AA:BB:CC:DD:EE:FF）' };
  const data = loadAppData();
  const token = getAuthToken(data.config);

  // 1. Broadcast locally
  const localRes = await sendMagicPacketLocal(clean);

  // 2. Ask all currently online peers running EriiRemote to relay WOL on their physical LANs
  let relaySuccess = 0;
  const ips = Array.isArray(onlinePeerIps) ? onlinePeerIps : [];
  if (token && ips.length > 0) {
    const results = await Promise.all(
      ips.map((ip) => httpJsonRequest(ip, 'POST', '/api/wol', { mac: clean }, token, 2500))
    );
    relaySuccess = results.filter((r) => r.status === 200 && r.data && r.data.ok).length;
  }

  return {
    ok: localRes.ok || relaySuccess > 0,
    mac: clean,
    relaySuccess,
    message: relaySuccess > 0
      ? `已发送唤醒包至 ${clean}（本机 + ${relaySuccess} 台在线节点协同广播）`
      : `已在本机局域网发送唤醒包至 ${clean}`
  };
});

function uploadSingleFileToPeer(ip, token, filePath) {
  return new Promise((resolve) => {
    let st;
    try { st = fs.statSync(filePath); } catch { return resolve({ ok: false, error: '无法读取文件' }); }
    const fileName = path.basename(filePath);
    const req = http.request({
      hostname: ip,
      port: CONTROL_PORT,
      path: `/api/files/upload?name=${encodeURIComponent(fileName)}`,
      method: 'POST',
      headers: {
        'X-Erii-Token': token,
        'Content-Type': 'application/octet-stream',
        'Content-Length': st.size
      }
    }, (res) => {
      let raw = '';
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        try {
          const parsed = JSON.parse(raw || '{}');
          resolve({ ok: res.statusCode === 200 && parsed.ok, name: fileName, error: parsed.error });
        } catch {
          resolve({ ok: res.statusCode === 200, name: fileName });
        }
      });
    });
    req.on('error', (e) => resolve({ ok: false, error: String(e.message || e) }));
    let sent = 0;
    let lastPct = -1;
    const rs = fs.createReadStream(filePath);
    rs.on('data', (chunk) => {
      sent += chunk.length;
      if (st.size > 0) {
        const pct = Math.floor((sent * 100) / st.size);
        if (pct !== lastPct && (pct % 5 === 0 || pct === 100)) {
          lastPct = pct;
          notifyRenderer('file-transfer-progress', { direction: 'upload', name: fileName, percent: pct });
        }
      }
    });
    rs.on('error', (e) => { req.destroy(); resolve({ ok: false, error: String(e.message || e) }); });
    rs.pipe(req);
  });
}

function downloadSingleFileFromPeer(ip, token, fileName) {
  return new Promise((resolve) => {
    const dest = path.join(getShareDir(), path.basename(fileName));
    const tmp = `${dest}.part`;
    let settled = false;
    const finish = (resObj) => {
      if (settled) return;
      settled = true;
      if (!resObj.ok) { try { fs.rmSync(tmp, { force: true }); } catch {} }
      resolve(resObj);
    };
    const req = http.request({
      hostname: ip,
      port: CONTROL_PORT,
      path: `/api/files/download?name=${encodeURIComponent(fileName)}`,
      method: 'GET',
      headers: { 'X-Erii-Token': token }
    }, (res) => {
      if (res.statusCode !== 200) { res.resume(); return finish({ ok: false, error: '下载失败' }); }
      const total = parseInt(res.headers['content-length'] || '0', 10) || 0;
      const out = fs.createWriteStream(tmp);
      let got = 0;
      let lastPct = -1;
      res.on('data', (chunk) => {
        got += chunk.length;
        if (total > 0) {
          const pct = Math.floor((got * 100) / total);
          if (pct !== lastPct && (pct % 5 === 0 || pct === 100)) {
            lastPct = pct;
            notifyRenderer('file-transfer-progress', { direction: 'download', name: fileName, percent: pct });
          }
        }
      });
      res.on('error', (e) => finish({ ok: false, error: String(e.message || e) }));
      out.on('error', (e) => finish({ ok: false, error: String(e.message || e) }));
      out.on('finish', () => {
        out.close(() => {
          try {
            fs.renameSync(tmp, dest);
            finish({ ok: true, localPath: dest });
          } catch (e) {
            finish({ ok: false, error: String(e.message || e) });
          }
        });
      });
      res.pipe(out);
    });
    req.on('error', (e) => finish({ ok: false, error: String(e.message || e) }));
    req.end();
  });
}

ipcMain.handle('open-share-dir', () => {
  const dir = getShareDir();
  shell.openPath(dir);
  return { ok: true, dir };
});

ipcMain.handle('reveal-file', (_e, filePath) => {
  if (filePath && fs.existsSync(filePath)) shell.showItemInFolder(filePath);
  return { ok: true };
});

ipcMain.handle('list-remote-files', async (_e, ip) => {
  const data = loadAppData();
  const token = getAuthToken(data.config);
  if (!token) return { ok: false, error: '请先配置局域网密钥' };
  const res = await httpJsonRequest(ip, 'GET', '/api/files', null, token, 4000);
  if (res.status === 200 && res.data && res.data.ok) {
    return { ok: true, files: res.data.files || [], shareDir: res.data.shareDir || '' };
  }
  return { ok: false, error: '无法连接对方文件服务（请确认对方已升级至 v1.3.0+）' };
});

ipcMain.handle('upload-files-to-peer', async (_e, { ip, filePaths }) => {
  const data = loadAppData();
  const token = getAuthToken(data.config);
  if (!token) return { ok: false, error: '请先配置局域网密钥' };

  let targets = Array.isArray(filePaths) ? filePaths.filter(Boolean) : [];
  if (targets.length === 0) {
    const picked = await dialog.showOpenDialog(mainWindow, {
      title: '选择要发送到对方共享文件夹的文件',
      properties: ['openFile', 'multiSelections']
    });
    if (picked.canceled || !picked.filePaths.length) return { ok: false, canceled: true };
    targets = picked.filePaths;
  }

  let successCount = 0;
  for (const fp of targets) {
    const r = await uploadSingleFileToPeer(ip, token, fp);
    if (r.ok) successCount += 1;
  }
  return { ok: successCount > 0, count: successCount, total: targets.length };
});

ipcMain.handle('download-file-from-peer', async (_e, { ip, name }) => {
  const data = loadAppData();
  const token = getAuthToken(data.config);
  if (!token) return { ok: false, error: '请先配置局域网密钥' };
  return downloadSingleFileFromPeer(ip, token, name);
});

ipcMain.handle('delete-remote-file', async (_e, { ip, name }) => {
  const data = loadAppData();
  const token = getAuthToken(data.config);
  if (!token) return { ok: false, error: '请先配置局域网密钥' };
  const res = await httpJsonRequest(ip, 'POST', '/api/files/delete', { name }, token, 3500);
  return { ok: res.status === 200 && res.data && res.data.ok };
});

ipcMain.handle('check-lan-update', async () => {
  const data = loadAppData();
  const token = getAuthToken(data.config);
  if (!token) return { ok: false, error: '请先配置局域网密钥' };
  const q = await queryPeers();
  const peers = (q && q.peers) || [];
  const started = await checkAllPeersUpdate(peers, token, true);
  if (started) return { ok: true, updating: true };
  return { ok: true, updating: false, message: '当前已是局域网内最新版本' };
});

ipcMain.handle('open-log-file', () => {
  const p = getLogFilePath();
  if (fs.existsSync(p)) shell.showItemInFolder(p);
  else shell.openPath(path.dirname(p));
  return { ok: true, path: p };
});

// ===================== v2.0 IPC: Metrics, Clipboard, Remote Terminal, Port Mapping =====================
ipcMain.handle('get-peer-metrics', async (_e, ip) => {
  const token = getAuthToken(loadAppData().config);
  if (!token || !ip) return { ok: false };
  const res = await httpJsonRequest(ip, 'GET', '/api/metrics', null, token, 3000);
  return (res.status === 200 && res.data && res.data.ok) ? res.data : { ok: false };
});

ipcMain.handle('peer-clipboard-get', async (_e, ip) => {
  const token = getAuthToken(loadAppData().config);
  if (!token || !ip) return { ok: false, error: '未配置密钥' };
  const res = await httpJsonRequest(ip, 'GET', '/api/clipboard', null, token, 3500);
  if (res.status === 200 && res.data && res.data.ok) return { ok: true, text: res.data.text || '' };
  return { ok: false, error: '无法读取对方剪贴板（请确认对方已升级至 v2.0+）' };
});

ipcMain.handle('peer-clipboard-set', async (_e, { ip, text }) => {
  const token = getAuthToken(loadAppData().config);
  if (!token || !ip) return { ok: false, error: '未配置密钥' };
  const payloadText = text === '__LOCAL__' ? (clipboard.readText() || '') : String(text || '');
  const res = await httpJsonRequest(ip, 'POST', '/api/clipboard', { text: payloadText }, token, 3500);
  if (res.status === 200 && res.data && res.data.ok) return { ok: true, text: payloadText };
  return { ok: false, error: '无法写入对方剪贴板（请确认对方已升级至 v2.0+）' };
});

ipcMain.handle('peer-exec', async (_e, { ip, command, cwd }) => {
  const token = getAuthToken(loadAppData().config);
  if (!token || !ip) return { ok: false, error: '未配置密钥' };
  const res = await httpJsonRequest(ip, 'POST', '/api/exec', { command, cwd }, token, 32000);
  if (res.status === 200 && res.data && res.data.ok) return res.data;
  if (res.status === 403) return { ok: false, error: res.data.error || '目标设备未开启远程控制权限' };
  return { ok: false, error: '无法连接目标终端服务（请确认对方已升级至 v2.0+）' };
});

function stopPortTunnel(id) {
  const entry = activePortTunnels.get(id);
  if (entry) {
    try { entry.server.close(); } catch {}
    activePortTunnels.delete(id);
  }
}

ipcMain.handle('port-map-list', () => {
  const data = loadAppData();
  const list = (data.portMappings || []).map((r) => ({
    ...r,
    running: activePortTunnels.has(r.id)
  }));
  return { ok: true, mappings: list };
});

ipcMain.handle('port-map-start', (_e, rule) => {
  return new Promise((resolve) => {
    const data = loadAppData();
    const token = getAuthToken(data.config);
    if (!token) return resolve({ ok: false, error: '请先配置局域网密钥' });
    const id = rule.id || `pm_${Date.now()}`;
    const localPort = Number(rule.localPort);
    const peerIp = String(rule.peerIp || '').trim();
    const targetHost = String(rule.targetHost || '').trim();
    const targetPort = Number(rule.targetPort);
    if (!localPort || !peerIp || !targetHost || !targetPort) {
      return resolve({ ok: false, error: '请填写完整的端口映射参数' });
    }
    stopPortTunnel(id);

    const server = net.createServer((localSock) => {
      localSock.on('error', () => { try { localSock.destroy(); } catch {} });
      const proxyReq = http.request({
        hostname: peerIp,
        port: CONTROL_PORT,
        method: 'CONNECT',
        path: `${targetHost}:${targetPort}`,
        headers: { 'X-Erii-Token': token }
      });
      proxyReq.on('connect', (res, remoteSock, head) => {
        if (res.statusCode !== 200) {
          localSock.destroy();
          remoteSock.destroy();
          return;
        }
        if (head && head.length) localSock.write(head);
        localSock.pipe(remoteSock);
        remoteSock.pipe(localSock);
        localSock.on('error', () => remoteSock.destroy());
        remoteSock.on('error', () => localSock.destroy());
      });
      proxyReq.on('error', () => localSock.destroy());
      proxyReq.end();
    });

    server.on('error', (err) => {
      resolve({ ok: false, error: `本地端口 ${localPort} 启动失败：${err.message}` });
    });
    server.listen(localPort, '127.0.0.1', () => {
      const savedRule = { id, name: rule.name || `${targetHost}:${targetPort}`, localPort, peerIp, peerName: rule.peerName || peerIp, targetHost, targetPort };
      activePortTunnels.set(id, { server, rule: savedRule });
      const idx = (data.portMappings || []).findIndex((x) => x.id === id);
      if (!data.portMappings) data.portMappings = [];
      if (idx >= 0) data.portMappings[idx] = savedRule;
      else data.portMappings.push(savedRule);
      saveAppData(data);
      writeLog('INFO', `Port map started: 127.0.0.1:${localPort} -> [${peerIp}] -> ${targetHost}:${targetPort}`);
      resolve({ ok: true, rule: { ...savedRule, running: true } });
    });
  });
});

ipcMain.handle('port-map-stop', (_e, id) => {
  stopPortTunnel(id);
  return { ok: true };
});

ipcMain.handle('port-map-delete', (_e, id) => {
  stopPortTunnel(id);
  const data = loadAppData();
  data.portMappings = (data.portMappings || []).filter((x) => x.id !== id);
  saveAppData(data);
  return { ok: true };
});

ipcMain.handle('restart-engine', () => startEasyTierEngine(true));

ipcMain.handle('get-mobile-pair-code', async () => {
  const data = loadAppData();
  const cfg = data.config || {};
  if (!cfg.network_name || !cfg.network_secret) {
    return { ok: false, error: '请先配置局域网名称与密钥' };
  }
  const st = lastGoodPeerState || await queryPeers().catch(() => null);
  const localIp = (st && st.local && st.local.ipv4) ? st.local.ipv4 : (cfg.static_ip || '');
  const payload = {
    n: cfg.network_name.trim(),
    s: cfg.network_secret.trim(),
    a: localIp,
    p: Array.isArray(cfg.public_peers) ? cfg.public_peers : [],
    nh: Number(cfg.nas_http_port) || 5666,
    ns: Number(cfg.nas_https_port) || 5667
  };
  const code = 'erii://pair/' + Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
  return { ok: true, code, localIp };
});
