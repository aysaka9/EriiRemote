let appData = { config: {}, aliases: {}, favorites: [], knownDevices: {}, quickLaunches: {} };
let peerState = { ok: false, local: null, peers: [], relays: [], engineMode: 'stopped' };
let activeView = 'device'; // 'device' | 'all' | 'direct' | 'favorites' | 'settings'
let selectedKey = null;
let windowVisible = true;
const metricsCache = new Map(); // ip -> { ts, data }

function toast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(window._t);
  window._t = setTimeout(() => el.classList.remove('show'), 2400);
}

function escapeHtml(s) {
  return String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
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

function randomString(len) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  let out = '';
  for (let i = 0; i < len; i++) out += chars[Math.floor(Math.random() * chars.length)];
  return out;
}

function getNasPorts() {
  const cfg = appData.config || {};
  return {
    http: Number(cfg.nas_http_port) || 5666,
    https: Number(cfg.nas_https_port) || 5667
  };
}

function isNasDevice(dev) {
  const name = (dev.hostname || '').toLowerCase();
  return name.includes('nas') || name.includes('fnos') || name.includes('synology') || name.includes('unraid');
}

function getAllDeviceModels() {
  const map = new Map();
  for (const p of (peerState.peers || [])) {
    const key = p.hostname || p.ipv4;
    const known = (appData.knownDevices && appData.knownDevices[key]) || {};
    map.set(key, {
      key,
      hostname: p.hostname || p.ipv4,
      displayName: appData.aliases[key] || p.hostname || p.ipv4,
      ipv4: p.ipv4,
      mac: known.mac || '',
      appVersion: known.appVersion || '',
      online: true,
      cost: p.cost || 'p2p',
      lat: p.lat_ms && p.lat_ms !== '-' ? `${Number(p.lat_ms).toFixed(0)}ms` : '',
      nat: p.nat_type || '-',
      tunnel: p.tunnel_proto || '-',
      rx: p.rx_bytes || '0 B',
      tx: p.tx_bytes || '0 B',
      isNas: isNasDevice(p)
    });
  }
  for (const [key, info] of Object.entries(appData.knownDevices || {})) {
    if (!map.has(key)) {
      map.set(key, {
        key,
        hostname: info.hostname || key,
        displayName: appData.aliases[key] || info.hostname || key,
        ipv4: info.ipv4 || '',
        mac: info.mac || '',
        appVersion: info.appVersion || '',
        online: false,
        cost: 'offline',
        lat: '',
        nat: '-',
        tunnel: '-',
        rx: '-',
        tx: '-',
        isNas: isNasDevice(info)
      });
    }
  }
  const list = Array.from(map.values());
  list.sort((a, b) => Number(b.online) - Number(a.online) || a.displayName.localeCompare(b.displayName));
  return list;
}

function renderSidebar() {
  const devices = getAllDeviceModels();
  const onlineList = devices.filter((d) => d.online);
  document.getElementById('onlineCount').textContent = String(onlineList.length);

  const dot = document.getElementById('engineDot');
  const txt = document.getElementById('localIpText');
  if (peerState.ok && peerState.local && peerState.local.ipv4) {
    dot.className = 'status-dot online';
    txt.textContent = `本机 ${peerState.local.ipv4}`;
  } else if (peerState.engineMode === 'unconfigured') {
    dot.className = 'status-dot offline';
    txt.textContent = '点击设置配置局域网';
  } else {
    dot.className = 'status-dot connecting';
    txt.textContent = peerState.error || '正在接入局域网...';
  }

  if (!selectedKey && devices.length > 0) {
    selectedKey = devices[0].key;
  }

  const container = document.getElementById('sidebarDevices');
  if (devices.length === 0) {
    container.innerHTML = `<div style="padding:10px 12px;font-size:12px;color:var(--text-muted);">暂未发现其他在线设备</div>`;
  } else {
    container.innerHTML = devices.map((d) => {
      const isActive = activeView === 'device' && selectedKey === d.key;
      const iconSvg = d.isNas
        ? `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="4" width="18" height="6" rx="1.5"/><rect x="3" y="14" width="18" height="6" rx="1.5"/><circle cx="7" cy="7" r="1" fill="currentColor"/><circle cx="7" cy="17" r="1" fill="currentColor"/></svg>`
        : `<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><path d="M3 5.5L10.5 4.4V11.3H3V5.5ZM11.5 4.2L21 2.8V11.3H11.5V4.2ZM3 12.3H10.5V19.2L3 18.1V12.3ZM11.5 12.3H21V20.8L11.5 19.4V12.3Z"/></svg>`;
      const isOutdated = d.appVersion && appData.appVersion && compareVersions(d.appVersion, appData.appVersion) < 0;
      return `
        <button class="nav-item ${isActive ? 'active' : ''}" data-dev="${escapeHtml(d.key)}">
          <span class="dev-dot ${d.online ? 'on' : 'off'}"></span>
          <span class="dev-badge-icon ${d.online ? (d.isNas ? 'nas' : '') : 'offline'}">${iconSvg}</span>
          <div class="dev-name-wrap">
            <div class="dev-name ${d.online ? '' : 'offline'}">${escapeHtml(d.displayName)}</div>
            ${d.appVersion ? `<div class="dev-ver-sub ${isOutdated ? 'outdated' : ''}">v${escapeHtml(d.appVersion)}${isOutdated ? ' · 旧版' : ''}</div>` : ''}
          </div>
          ${d.online && d.lat ? `<span class="dev-lat">${escapeHtml(d.lat)}</span>` : ''}
        </button>`;
    }).join('');
    container.querySelectorAll('[data-dev]').forEach((btn) => {
      btn.addEventListener('click', () => {
        selectedKey = btn.dataset.dev;
        activeView = 'device';
        renderAll();
      });
    });
  }

  ['navAllDevices', 'navDirect', 'navFavorites', 'navSettings'].forEach((id) => {
    document.getElementById(id).classList.remove('active');
  });
  if (activeView === 'all') document.getElementById('navAllDevices').classList.add('active');
  if (activeView === 'direct') document.getElementById('navDirect').classList.add('active');
  if (activeView === 'favorites') document.getElementById('navFavorites').classList.add('active');
  if (activeView === 'settings') document.getElementById('navSettings').classList.add('active');
}

function renderDeviceDetail() {
  const panel = document.getElementById('mainPanel');
  const devices = getAllDeviceModels();
  const dev = devices.find((d) => d.key === selectedKey) || devices[0];
  const nasPorts = getNasPorts();

  if (!dev) {
    const needSetup = peerState.engineMode === 'unconfigured';
    panel.innerHTML = `
      <div style="height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;color:var(--text-sub);">
        <div style="font-size:19px;font-weight:700;color:var(--text-main);margin-bottom:8px;">
          ${needSetup ? '欢迎使用 Erii 远程！请先配置你的私有局域网' : '正在等待其他设备上线'}
        </div>
        <div style="font-size:13px;max-width:440px;line-height:1.7;">
          ${needSetup
            ? '这是开源纯净版，未内置任何私有密钥。请点击下方按钮前往「设置」，一键随机生成或填入你自己的局域网名称与密钥，多台设备填写相同凭证即可自动组建加密局域网。'
            : `本机已接入异地局域网 <b>${escapeHtml(appData.config.network_name || '')}</b>。<br/>在其他电脑上安装本程序（或 EasyTier）并填入相同局域网凭证后，设备会自动出现在左侧列表。`}
        </div>
        <div style="margin-top:18px;display:flex;gap:10px;">
          ${needSetup
            ? `<button class="btn-primary" id="goSetupBtn">立即前往设置</button>`
            : `<button class="btn-primary" onclick="refreshPeers(true)">立即刷新</button>`}
        </div>
      </div>`;
    const goBtn = document.getElementById('goSetupBtn');
    if (goBtn) goBtn.addEventListener('click', () => { activeView = 'settings'; renderAll(); });
    return;
  }

  const isFav = (appData.favorites || []).includes(dev.key);
  const isP2p = dev.cost === 'p2p';
  const quickItems = (appData.quickLaunches && appData.quickLaunches[dev.key]) || [];

  const connectMode = (appData.config && appData.config.default_connect_mode) || 'apollo';
  const apOpts = {
    resolution: 'auto',
    fps: 60,
    displayMode: 'windowed',
    bitrateMbps: 25,
    ...((appData.config && appData.config.apollo_options) || {})
  };
  const modeMeta = {
    apollo: { cta: '进入桌面 (Apollo 4K 高刷) →', sub: `Apollo 虚拟屏 · 全系统快捷键透传 · ${apOpts.resolution === 'auto' ? '自适应本机分辨率' : apOpts.resolution} ${apOpts.fps}fps · ${dev.ipv4}` },
    rdp: { cta: '进入桌面 (微软 RDP) →', sub: `Windows 原生远程桌面 (动态分辨率) · ${dev.ipv4}` },
    webrtc: { cta: '进入桌面 (WebRTC 应急直连) →', sub: `零外部软件 · 免密码应急控屏 · ${dev.ipv4}` }
  }[connectMode] || { cta: '进入桌面 →', sub: dev.ipv4 };

  const ctaText = dev.online
    ? (dev.isNas ? '打开 NAS 管理后台 →' : modeMeta.cta)
    : (dev.mac ? '⚡ 远程开机 (WOL)' : '⚡ 绑定 MAC 并远程开机');
  const subText = dev.online
    ? (dev.isNas ? `高速直连 · http://${dev.ipv4}:${nasPorts.http}` : modeMeta.sub)
    : (dev.mac ? `已记录 MAC：${dev.mac} · 支持局域网及跨网协同唤醒` : `上次记录 IP：${dev.ipv4 || '未知'} · 点击设置 MAC 地址以启用远程开机`);

  panel.innerHTML = `
    <div class="dev-top-bar">
      <div class="dev-title-group">
        <span class="online-pill ${dev.online ? '' : 'offline'}">
          <span class="dot"></span>${dev.online ? '在线' : '离线'}
        </span>
        <h1 class="dev-main-title">${escapeHtml(dev.displayName)}</h1>
        ${dev.ipv4 ? `<button class="ip-chip" id="copyDevIp" title="点击复制 IP">${escapeHtml(dev.ipv4)}</button>` : ''}
        ${dev.online ? `<span class="meta-pill ${isP2p ? '' : 'relay'}">${isP2p ? 'P2P 直连' : escapeHtml(dev.cost)} ${dev.lat ? '· ' + escapeHtml(dev.lat) : ''}</span>` : ''}
        ${dev.appVersion ? `<span class="ver-pill ${appData.appVersion && compareVersions(dev.appVersion, appData.appVersion) < 0 ? 'outdated' : ''}">Erii v${escapeHtml(dev.appVersion)}</span>` : ''}
      </div>
      <div class="top-actions">
        <button class="subtle-btn" id="btnPower">⏻ 电源管理</button>
        <button class="subtle-btn ${isFav ? 'starred' : ''}" id="btnFav">${isFav ? '★ 已收藏' : '☆ 收藏'}</button>
        <button class="subtle-btn" id="btnRename">✎ 备注名</button>
      </div>
    </div>

    <div class="hero-wrapper">
      ${dev.online && !dev.isNas ? `
      <div class="mode-switch-bar">
        <span style="font-size:12px;font-weight:600;color:var(--text-sub);">连接引擎</span>
        <div class="mode-pills">
          <button class="mode-pill ${connectMode === 'apollo' ? 'active' : ''}" data-cmode="apollo">🎮 Apollo 4K高刷</button>
          <button class="mode-pill ${connectMode === 'rdp' ? 'active' : ''}" data-cmode="rdp">🪟 微软 RDP</button>
          <button class="mode-pill ${connectMode === 'webrtc' ? 'active' : ''}" data-cmode="webrtc">⚡ WebRTC 应急</button>
        </div>
      </div>
      ${connectMode === 'apollo' ? `
      <div class="apollo-opts-bar" style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding:8px 14px;background:#fff;border-bottom:1px solid var(--border);font-size:12px;">
        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
          <select class="select" id="apRes" style="padding:4px 8px;font-size:12px;width:auto;">
            <option value="auto" ${apOpts.resolution==='auto'?'selected':''}>分辨率：自适应本机</option>
            <option value="1920x1080" ${apOpts.resolution==='1920x1080'?'selected':''}>1080P (1920×1080)</option>
            <option value="2560x1440" ${apOpts.resolution==='2560x1440'?'selected':''}>2K (2560×1440)</option>
            <option value="2560x1600" ${apOpts.resolution==='2560x1600'?'selected':''}>2.5K (2560×1600)</option>
            <option value="3840x2160" ${apOpts.resolution==='3840x2160'?'selected':''}>4K (3840×2160)</option>
          </select>
          <select class="select" id="apFps" style="padding:4px 8px;font-size:12px;width:auto;">
            <option value="60" ${Number(apOpts.fps)===60?'selected':''}>60 FPS</option>
            <option value="120" ${Number(apOpts.fps)===120?'selected':''}>120 FPS</option>
            <option value="30" ${Number(apOpts.fps)===30?'selected':''}>30 FPS</option>
          </select>
          <select class="select" id="apMode" style="padding:4px 8px;font-size:12px;width:auto;">
            <option value="windowed" ${apOpts.displayMode==='windowed'?'selected':''}>窗口化</option>
            <option value="borderless" ${apOpts.displayMode==='borderless'?'selected':''}>无边框全屏</option>
            <option value="fullscreen" ${apOpts.displayMode==='fullscreen'?'selected':''}>独占全屏</option>
          </select>
          <select class="select" id="apBitrate" style="padding:4px 8px;font-size:12px;width:auto;">
            <option value="15" ${Number(apOpts.bitrateMbps)===15?'selected':''}>15 Mbps</option>
            <option value="25" ${Number(apOpts.bitrateMbps)===25?'selected':''}>25 Mbps (推荐)</option>
            <option value="40" ${Number(apOpts.bitrateMbps)===40?'selected':''}>40 Mbps (超清)</option>
            <option value="60" ${Number(apOpts.bitrateMbps)===60?'selected':''}>60 Mbps (极清)</option>
          </select>
        </div>
        <span style="font-size:11px;color:var(--text-muted);">全快捷键已启用 · Ctrl+Alt+Shift+X 切全屏 · +Q 退出</span>
      </div>` : ''}` : ''}
      <div class="hero-banner ${dev.online ? '' : 'offline'} ${dev.isNas ? 'nas-theme' : ''}" id="heroConnect">
        <div class="hero-orb"></div>
        <div class="hero-ring"></div>
        <div class="hero-cta">${ctaText}</div>
        <div class="hero-sub">${subText}</div>
      </div>
      <div class="hero-toolbar">
        <button class="tool-btn" id="toolFiles">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>
          </svg>
          文件传输
        </button>
        <button class="tool-btn" id="toolTerminal">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
            <polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/>
          </svg>
          远程终端
        </button>
        <button class="tool-btn" id="toolPortMap">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M4 12h16M14 6l6 6-6 6M10 18l-6-6 6-6"/>
          </svg>
          端口映射
        </button>
        <button class="tool-btn" id="toolClipboard">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
            <rect x="9" y="2" width="6" height="4" rx="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/>
          </svg>
          剪贴板
        </button>
        <button class="tool-btn" id="toolMoonlight">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
            <rect x="2" y="6" width="20" height="12" rx="3"/><path d="M6 12h4M8 10v4M15 11h.01M18 13h.01"/>
          </svg>
          ${dev.isNas ? `HTTPS ${nasPorts.https}` : 'Apollo 配对'}
        </button>
      </div>
    </div>

    ${dev.online && !dev.isNas ? `
    <div class="metrics-strip" id="metricsStrip">
      <div class="metric-chip"><span class="metric-label">CPU 占用</span><span class="metric-val" id="mCpu">检测中...</span><div class="metric-bar"><span id="mCpuBar" style="width:0%"></span></div></div>
      <div class="metric-chip"><span class="metric-label">内存使用</span><span class="metric-val" id="mMem">-</span><div class="metric-bar"><span id="mMemBar" style="width:0%"></span></div></div>
      <div class="metric-chip"><span class="metric-label">系统盘 (C:) 可用</span><span class="metric-val" id="mDisk">-</span></div>
      <div class="metric-chip"><span class="metric-label">已运行时长</span><span class="metric-val" id="mUp">-</span></div>
    </div>` : ''}

    <div class="section-title">
      <span>快速启动</span>
      <span style="font-size:12px;color:var(--text-muted);font-weight:400;">NAT: ${escapeHtml(dev.nat)} · 协议: ${escapeHtml(dev.tunnel)} · 收/发: ${escapeHtml(dev.rx)} / ${escapeHtml(dev.tx)}${dev.appVersion ? ` · Erii v${escapeHtml(dev.appVersion)}` : ''}</span>
    </div>
    <div class="quick-box ${quickItems.length === 0 ? 'empty' : ''}">
      ${quickItems.map((q, idx) => `
        <div class="quick-item" data-qidx="${idx}">
          <button class="quick-del" data-qdel="${idx}" title="删除">×</button>
          <div class="quick-item-icon">
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2">
              <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/>
            </svg>
          </div>
          <div class="quick-item-name">${escapeHtml(q.name)}</div>
          <div class="quick-item-sub">${escapeHtml(q.type === 'smb' ? '共享目录' : q.type === 'rdp' ? '远程桌面' : '网页入口')}</div>
        </div>
      `).join('')}
      <button class="add-quick-btn" id="btnAddQuick">
        <div class="add-quick-circle">+</div>
        <span style="font-size:13px;">添加</span>
      </button>
    </div>
  `;

  const copyBtn = document.getElementById('copyDevIp');
  if (copyBtn) {
    copyBtn.addEventListener('click', () => {
      navigator.clipboard.writeText(dev.ipv4);
      toast(`已复制 IP：${dev.ipv4}`);
    });
  }

  function formatBytes(bytes) {
    if (!bytes && bytes !== 0) return '-';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let v = Number(bytes);
    let i = 0;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
    return `${i === 0 ? v : v.toFixed(1)} ${units[i]}`;
  }

  async function openFileTransferModal(targetDev) {
    const card = document.getElementById('modalCard');
    card.classList.add('wide');
    showModal(`
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:12px;">
        <h3 class="modal-title" style="margin:0;">共享文件互传 · ${escapeHtml(targetDev.displayName)}</h3>
        <div style="display:flex;gap:6px;">
          <button class="subtle-btn" id="ftOpenLocal">📂 本机共享目录</button>
          <button class="subtle-btn" id="ftOpenSmb">SMB 共享</button>
        </div>
      </div>
      <div class="drop-area" id="ftDrop">
        <div style="font-size:13px;font-weight:600;color:var(--text-main);">拖拽文件到这里，或点击选择文件发送给对方</div>
        <div style="font-size:11px;color:var(--text-muted);margin-top:4px;">文件将直接存入对方「文档\\EriiRemote共享」文件夹（走局域网加密直连）</div>
      </div>
      <div class="ft-prog" id="ftProg"></div>
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
        <span style="font-size:12px;font-weight:600;color:var(--text-sub);">对方共享文件夹内容</span>
        <button class="subtle-btn" id="ftRefresh" style="height:26px;font-size:11px;">刷新列表</button>
      </div>
      <div class="ft-list" id="ftList"><div style="padding:20px;text-align:center;font-size:12px;color:var(--text-muted);">正在读取对方共享目录...</div></div>
      <div class="modal-actions">
        <button class="btn-sec" onclick="closeModal()">关闭</button>
      </div>
    `);

    async function loadRemoteList() {
      const listEl = document.getElementById('ftList');
      if (!listEl) return;
      const res = await window.eriiApi.listRemoteFiles(targetDev.ipv4);
      if (!res.ok) {
        listEl.innerHTML = `<div style="padding:20px;text-align:center;font-size:12px;color:var(--danger);">${escapeHtml(res.error || '读取失败')}</div>`;
        return;
      }
      if (!res.files.length) {
        listEl.innerHTML = `<div style="padding:22px;text-align:center;font-size:12px;color:var(--text-muted);">对方共享文件夹暂无文件，直接拖拽文件到上方即可发送给对方</div>`;
        return;
      }
      listEl.innerHTML = res.files.map((f) => `
        <div class="ft-item">
          <div style="min-width:0;flex:1;">
            <div class="ft-name">${escapeHtml(f.name)}</div>
            <div class="ft-meta">${formatBytes(f.size)} · ${new Date(f.mtime).toLocaleString()}</div>
          </div>
          <div style="display:flex;gap:6px;flex-shrink:0;">
            <button class="btn-primary" style="padding:5px 11px;font-size:12px;" data-ftdl="${escapeHtml(f.name)}">下载</button>
            <button class="btn-sec" style="padding:5px 9px;font-size:12px;color:var(--danger);" data-ftdel="${escapeHtml(f.name)}">删除</button>
          </div>
        </div>
      `).join('');

      listEl.querySelectorAll('[data-ftdl]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const fname = btn.dataset.ftdl;
          btn.disabled = true; btn.textContent = '下载中...';
          const r = await window.eriiApi.downloadFileFromPeer(targetDev.ipv4, fname);
          btn.disabled = false; btn.textContent = '下载';
          if (r.ok) {
            toast(`已下载到本机共享目录：${fname}`);
            window.eriiApi.revealFile(r.localPath);
          } else {
            toast(r.error || '下载失败');
          }
        });
      });

      listEl.querySelectorAll('[data-ftdel]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const fname = btn.dataset.ftdel;
          if (!confirm(`确定删除对方共享文件夹中的「${fname}」吗？`)) return;
          const ok = await window.eriiApi.deleteRemoteFile(targetDev.ipv4, fname);
          if (ok && ok.ok) { toast('已删除'); loadRemoteList(); }
          else toast('删除失败');
        });
      });
    }

    document.getElementById('ftOpenLocal').addEventListener('click', () => window.eriiApi.openShareDir());
    document.getElementById('ftOpenSmb').addEventListener('click', () => window.eriiApi.openSmb(targetDev.ipv4));
    document.getElementById('ftRefresh').addEventListener('click', loadRemoteList);

    const dropEl = document.getElementById('ftDrop');
    dropEl.addEventListener('click', async () => {
      const r = await window.eriiApi.uploadFilesToPeer(targetDev.ipv4, []);
      if (r && r.ok) { toast(`已发送 ${r.count} 个文件到对方共享文件夹`); loadRemoteList(); }
      else if (r && !r.canceled) toast(r.error || '发送失败');
    });
    dropEl.addEventListener('dragover', (e) => { e.preventDefault(); dropEl.classList.add('drag'); });
    dropEl.addEventListener('dragleave', () => dropEl.classList.remove('drag'));
    dropEl.addEventListener('drop', async (e) => {
      e.preventDefault();
      dropEl.classList.remove('drag');
      const paths = Array.from(e.dataTransfer.files || []).map((f) => f.path).filter(Boolean);
      if (!paths.length) return;
      const r = await window.eriiApi.uploadFilesToPeer(targetDev.ipv4, paths);
      if (r && r.ok) { toast(`已发送 ${r.count} 个文件到对方共享文件夹`); loadRemoteList(); }
      else toast((r && r.error) || '发送失败');
    });

    loadRemoteList();
  }

  async function triggerWake(macAddr) {
    const onlineIps = (peerState.peers || []).map((p) => p.ipv4).filter(Boolean);
    const res = await window.eriiApi.wakeDevice(macAddr, onlineIps);
    if (res.ok) toast(res.message);
    else toast(res.error || '发送唤醒包失败');
  }

  function openPowerModal() {
    showModal(`
      <h3 class="modal-title">远程电源管理 · ${escapeHtml(dev.displayName)}</h3>
      <div class="power-grid">
        ${dev.online ? `
          <button class="power-btn" data-pact="lock">🔒 锁定屏幕</button>
          <button class="power-btn" data-pact="screen_off">🖤 隐私息屏</button>
          <button class="power-btn" data-pact="mute">🔇 静音 / 取消静音</button>
          <button class="power-btn" data-pact="sleep">🌙 远程睡眠</button>
          <button class="power-btn" data-pact="reboot">🔄 远程重启 (5秒)</button>
          <button class="power-btn danger" data-pact="shutdown">⏻ 远程关机 (5秒)</button>
          <button class="power-btn" data-pact="cancel" style="grid-column:1/-1;">↩ 取消计划关机/重启</button>
          <button class="power-btn" id="modalInstallVddBtn" style="grid-column:1/-1;">🖥️ 一键远程安装开源虚拟显示器 (无屏服务器专用)</button>
        ` : `
          <button class="power-btn wake" id="modalWakeBtn">⚡ 发送远程开机魔术包 (Wake-on-LAN)</button>
        `}
      </div>
      <div class="form-row" style="margin-bottom:6px;">
        <label>设备物理网卡 MAC 地址（用于离线远程开机）</label>
        <div style="display:flex;gap:8px;">
          <input class="input" id="macInput" value="${escapeHtml(dev.mac || '')}" placeholder="例如 AA:BB:CC:DD:EE:FF" />
          <button class="btn-sec" id="saveMacBtn" style="white-space:nowrap;">保存 MAC</button>
        </div>
        <div class="hint">两台电脑均运行 Erii 远程时会自动同步 MAC；远程开机需目标主板 BIOS 开启 Wake-on-LAN。</div>
      </div>
      <div class="modal-actions">
        <button class="btn-sec" onclick="closeModal()">关闭</button>
      </div>
    `);

    document.querySelectorAll('[data-pact]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const act = btn.dataset.pact;
        if ((act === 'shutdown' || act === 'reboot') && !confirm(`确定要对 ${dev.displayName} 执行「${act === 'shutdown' ? '远程关机' : '远程重启'}」吗？`)) {
          return;
        }
        const res = await window.eriiApi.remotePower(dev.ipv4, act);
        if (res.ok) {
          toast(res.message);
          closeModal();
        } else {
          toast(res.error || '指令执行失败');
        }
      });
    });

    const vddModalBtn = document.getElementById('modalInstallVddBtn');
    if (vddModalBtn) {
      vddModalBtn.addEventListener('click', async () => {
        vddModalBtn.disabled = true;
        vddModalBtn.textContent = '⏳ 正在给目标电脑下载并安装虚拟显示器驱动（约 20 秒）...';
        const r = await window.eriiApi.installVddRemote(dev.ipv4);
        vddModalBtn.disabled = false;
        vddModalBtn.textContent = '🖥️ 一键远程安装开源虚拟显示器 (无屏服务器专用)';
        if (r && r.ok) { toast(r.message || '虚拟显示器安装成功！'); closeModal(); }
        else toast((r && r.error) || '远程安装失败');
      });
    }

    const wakeBtn = document.getElementById('modalWakeBtn');
    if (wakeBtn) {
      wakeBtn.addEventListener('click', async () => {
        const macVal = document.getElementById('macInput').value.trim();
        if (!macVal) return toast('请先在下方输入该设备的物理网卡 MAC 地址');
        if (!appData.knownDevices[dev.key]) appData.knownDevices[dev.key] = { hostname: dev.hostname, ipv4: dev.ipv4 };
        appData.knownDevices[dev.key].mac = macVal;
        await window.eriiApi.saveMeta({ knownDevices: appData.knownDevices });
        await triggerWake(macVal);
        closeModal();
        renderAll();
      });
    }

    document.getElementById('saveMacBtn').addEventListener('click', async () => {
      const macVal = document.getElementById('macInput').value.trim();
      if (!appData.knownDevices[dev.key]) appData.knownDevices[dev.key] = { hostname: dev.hostname, ipv4: dev.ipv4 };
      appData.knownDevices[dev.key].mac = macVal;
      await window.eriiApi.saveMeta({ knownDevices: appData.knownDevices });
      toast('MAC 地址已保存');
      renderAll();
    });
  }

  document.getElementById('btnPower').addEventListener('click', openPowerModal);

  panel.querySelectorAll('[data-cmode]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const m = btn.dataset.cmode;
      if (!appData.config) appData.config = {};
      appData.config.default_connect_mode = m;
      await window.eriiApi.saveMeta({ default_connect_mode: m });
      renderDeviceDetail();
    });
  });

  const saveApOpts = async () => {
    const next = {
      resolution: document.getElementById('apRes')?.value || 'auto',
      fps: Number(document.getElementById('apFps')?.value) || 60,
      displayMode: document.getElementById('apMode')?.value || 'windowed',
      bitrateMbps: Number(document.getElementById('apBitrate')?.value) || 25
    };
    if (!appData.config) appData.config = {};
    appData.config.apollo_options = next;
    await window.eriiApi.saveMeta({ apollo_options: next });
  };
  ['apRes', 'apFps', 'apMode', 'apBitrate'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.addEventListener('change', saveApOpts);
  });

  document.getElementById('heroConnect').addEventListener('click', async () => {
    if (!dev.online) {
      if (dev.mac) {
        await triggerWake(dev.mac);
      } else {
        openPowerModal();
      }
      return;
    }
    if (dev.isNas) {
      await window.eriiApi.openUrl(`http://${dev.ipv4}:${nasPorts.http}`);
      toast('正在打开 NAS 后台...');
    } else if (connectMode === 'webrtc') {
      await window.eriiApi.connectWebRtc(dev.ipv4, dev.displayName);
      toast(`正在建立 WebRTC 应急控屏连接：${dev.displayName}...`);
    } else if (connectMode === 'apollo') {
      const curApOpts = (appData.config && appData.config.apollo_options) || apOpts;
      toast(`正在免 PIN 校验并拉起 Apollo 4K 串流（全快捷键透传）：${dev.displayName}...`);
      const res = await window.eriiApi.connectApollo(dev.ipv4, dev.displayName, curApOpts);
      if (res && !res.ok && res.notFound) {
        toast('未检测到 Moonlight-Qt，正在后台为您自动静默安装...');
        window.eriiApi.installMoonlightNow();
      } else if (res && !res.ok && res.remoteApolloMissing) {
        showModal(`
          <h3 class="modal-title">目标电脑尚未安装 Apollo 被控端</h3>
          <div style="font-size:13px;color:var(--text-sub);line-height:1.6;">
            <b>${escapeHtml(dev.displayName)}</b> 目前未安装 Apollo（含 SudoVDA 虚拟显示器），因此无法建立 Apollo 4K 串流。点击下方按钮可直接远程为目标电脑静默安装并自动初始化。
          </div>
          <div class="modal-actions">
            <button class="btn-sec" onclick="closeModal()">取消</button>
            <button class="btn-primary" id="btnRemoteInstApollo">🚀 一键远程给目标电脑安装 Apollo</button>
          </div>
        `);
        document.getElementById('btnRemoteInstApollo').addEventListener('click', async (ev) => {
          const b = ev.target;
          b.disabled = true;
          b.textContent = '⏳ 正在给目标电脑下载并安装 Apollo（约 30~60 秒）...';
          const ir = await window.eriiApi.installApolloRemote(dev.ipv4);
          if (ir && ir.ok) {
            toast(ir.message || 'Apollo 远程安装成功！');
            closeModal();
          } else {
            b.disabled = false;
            b.textContent = '🚀 一键远程给目标电脑安装 Apollo';
            toast((ir && ir.error) || '远程安装失败');
          }
        });
      }
    } else {
      await window.eriiApi.connectRdp(dev.ipv4, dev.hostname);
      toast(`正在通过微软 RDP 连接 ${dev.displayName}...`);
    }
  });

  document.getElementById('toolFiles').addEventListener('click', async () => {
    if (!dev.online) return toast('设备离线');
    if (dev.isNas) {
      await window.eriiApi.openSmb(dev.ipv4);
      toast(`正在打开 \\\\${dev.ipv4} 共享文件...`);
      return;
    }
    openFileTransferModal(dev);
  });

  function formatUptime(sec) {
    const d = Math.floor(sec / 86400);
    const h = Math.floor((sec % 86400) / 3600);
    const m = Math.floor((sec % 3600) / 60);
    if (d > 0) return `${d}天 ${h}小时`;
    if (h > 0) return `${h}小时 ${m}分`;
    return `${m}分钟`;
  }

  if (dev.online && !dev.isNas && window.eriiApi.getPeerMetrics) {
    const applyMetrics = (m) => {
      const cpuEl = document.getElementById('mCpu');
      if (!cpuEl) return;
      if (!m || !m.ok) {
        cpuEl.textContent = '需对方 v2.0+';
        return;
      }
      cpuEl.textContent = `${m.cpuPercent}% (${m.cpuCores}核)`;
      document.getElementById('mCpuBar').style.width = `${m.cpuPercent}%`;
      document.getElementById('mMem').textContent = `${m.memUsedGb}/${m.memTotalGb} GB (${m.memPercent}%)`;
      document.getElementById('mMemBar').style.width = `${m.memPercent}%`;
      document.getElementById('mDisk').textContent = m.diskC || '-';
      document.getElementById('mUp').textContent = formatUptime(m.uptimeSec || 0);
    };
    const cached = metricsCache.get(dev.ipv4);
    if (cached && Date.now() - cached.ts < 15000) {
      applyMetrics(cached.data);
    } else {
      if (cached) applyMetrics(cached.data);
      window.eriiApi.getPeerMetrics(dev.ipv4).then((m) => {
        metricsCache.set(dev.ipv4, { ts: Date.now(), data: m });
        applyMetrics(m);
      });
    }
  }

  function openRemoteTerminalModal(targetDev) {
    document.getElementById('modalCard').classList.add('wide');
    let cwd = '';
    const history = [];
    let histIdx = -1;
    showModal(`
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:10px;">
        <h3 class="modal-title" style="margin:0;">免配置远程终端 · ${escapeHtml(targetDev.displayName)}</h3>
        <div style="display:flex;gap:6px;">
          <button class="subtle-btn" id="termPingBtn" style="height:26px;font-size:11px;">本机 Ping 测速</button>
          <button class="subtle-btn" id="termClearBtn" style="height:26px;font-size:11px;">清屏</button>
        </div>
      </div>
      <div class="term-out" id="termOut">已连接 ${escapeHtml(targetDev.displayName)} (${escapeHtml(targetDev.ipv4)}) PowerShell 远程执行通道。\n输入任意命令回车执行（支持 cd 切换目录、上下键翻历史命令）。\n</div>
      <div class="term-input-row">
        <input class="input" id="termInput" placeholder="输入 PowerShell 命令，例如: ipconfig / dir / tasklist / systeminfo" />
        <button class="btn-primary" id="termSendBtn" style="white-space:nowrap;">执行</button>
      </div>
      <div class="modal-actions">
        <button class="btn-sec" onclick="closeModal()">关闭</button>
      </div>
    `);
    const outEl = document.getElementById('termOut');
    const inEl = document.getElementById('termInput');
    setTimeout(() => inEl.focus(), 50);

    async function runCmd() {
      const cmd = inEl.value.trim();
      if (!cmd) return;
      history.unshift(cmd);
      histIdx = -1;
      inEl.value = '';
      outEl.innerHTML += `\n<span class="term-cmd-line">PS ${escapeHtml(cwd || '~')}> ${escapeHtml(cmd)}</span>\n`;
      outEl.scrollTop = outEl.scrollHeight;
      inEl.disabled = true;
      const res = await window.eriiApi.peerExec(targetDev.ipv4, cmd, cwd);
      inEl.disabled = false;
      inEl.focus();
      if (!res || !res.ok) {
        outEl.innerHTML += `<span class="term-err">${escapeHtml((res && res.error) || '执行失败')}</span>\n`;
      } else {
        if (res.cwd) cwd = res.cwd;
        if (res.stdout) outEl.innerHTML += `${escapeHtml(res.stdout)}`;
        if (res.stderr) outEl.innerHTML += `<span class="term-err">${escapeHtml(res.stderr)}</span>`;
      }
      outEl.scrollTop = outEl.scrollHeight;
    }

    document.getElementById('termSendBtn').addEventListener('click', runCmd);
    document.getElementById('termClearBtn').addEventListener('click', () => { outEl.innerHTML = ''; });
    document.getElementById('termPingBtn').addEventListener('click', () => window.eriiApi.openTerminal(targetDev.ipv4));
    inEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') runCmd();
      else if (e.key === 'ArrowUp' && history.length) {
        e.preventDefault();
        histIdx = Math.min(histIdx + 1, history.length - 1);
        inEl.value = history[histIdx];
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        histIdx = Math.max(histIdx - 1, -1);
        inEl.value = histIdx >= 0 ? history[histIdx] : '';
      }
    });
  }

  async function openPortMapModal(targetDev) {
    document.getElementById('modalCard').classList.add('wide');
    showModal(`
      <h3 class="modal-title">TCP 端口映射（经由 ${escapeHtml(targetDev.displayName)} 访问其内网服务）</h3>
      <div class="pm-form">
        <div>
          <label style="font-size:11px;color:var(--text-sub);display:block;margin-bottom:3px;">规则名称</label>
          <input class="input" id="pmName" placeholder="例如：公司内网OA / 数据库" />
        </div>
        <div>
          <label style="font-size:11px;color:var(--text-sub);display:block;margin-bottom:3px;">本机监听端口</label>
          <input class="input" type="number" id="pmLocalPort" value="18080" />
        </div>
        <div>
          <label style="font-size:11px;color:var(--text-sub);display:block;margin-bottom:3px;">目标内网 IP 或域名（对方能访问的）</label>
          <input class="input" id="pmTargetHost" value="127.0.0.1" placeholder="如 192.168.10.50" />
        </div>
        <div>
          <label style="font-size:11px;color:var(--text-sub);display:block;margin-bottom:3px;">目标端口</label>
          <input class="input" type="number" id="pmTargetPort" value="8080" />
        </div>
        <div style="grid-column:1/-1;display:flex;justify-content:flex-end;">
          <button class="btn-primary" id="pmAddStartBtn">+ 创建并启动映射</button>
        </div>
      </div>
      <div class="ft-list" id="pmList"><div style="padding:18px;text-align:center;font-size:12px;color:var(--text-muted);">加载中...</div></div>
      <div class="modal-actions">
        <button class="btn-sec" onclick="closeModal()">关闭</button>
      </div>
    `);

    async function loadList() {
      const res = await window.eriiApi.portMapList();
      const listEl = document.getElementById('pmList');
      if (!listEl) return;
      const items = (res && res.mappings) || [];
      if (!items.length) {
        listEl.innerHTML = `<div style="padding:20px;text-align:center;font-size:12px;color:var(--text-muted);">暂无端口映射规则。创建后直接访问 http://127.0.0.1:本地端口 即可透传访问对方内网网页或服务。</div>`;
        return;
      }
      listEl.innerHTML = items.map((r) => `
        <div class="ft-item">
          <div>
            <div class="ft-name">${escapeHtml(r.name)} <span class="pm-badge ${r.running ? 'on' : 'off'}">${r.running ? '运行中' : '已停止'}</span></div>
            <div class="ft-meta">127.0.0.1:${r.localPort} → [${escapeHtml(r.peerName || r.peerIp)}] → ${escapeHtml(r.targetHost)}:${r.targetPort}</div>
          </div>
          <div style="display:flex;gap:6px;flex-shrink:0;">
            ${r.running ? `<button class="subtle-btn" style="height:26px;font-size:11px;" data-pmopen="${r.localPort}">浏览器打开</button>` : ''}
            <button class="btn-sec" style="padding:4px 9px;font-size:12px;" data-pmtoggle="${escapeHtml(r.id)}">${r.running ? '停止' : '启动'}</button>
            <button class="btn-sec" style="padding:4px 9px;font-size:12px;color:var(--danger);" data-pmdel="${escapeHtml(r.id)}">删除</button>
          </div>
        </div>
      `).join('');

      listEl.querySelectorAll('[data-pmopen]').forEach((b) => {
        b.addEventListener('click', () => window.eriiApi.openUrl(`http://127.0.0.1:${b.dataset.pmopen}`));
      });
      listEl.querySelectorAll('[data-pmtoggle]').forEach((b) => {
        b.addEventListener('click', async () => {
          const rule = items.find((x) => x.id === b.dataset.pmtoggle);
          if (!rule) return;
          if (rule.running) {
            await window.eriiApi.portMapStop(rule.id);
            toast('映射已停止');
          } else {
            const sr = await window.eriiApi.portMapStart(rule);
            if (sr.ok) toast(`映射已启动：127.0.0.1:${rule.localPort}`);
            else toast(sr.error || '启动失败');
          }
          loadList();
        });
      });
      listEl.querySelectorAll('[data-pmdel]').forEach((b) => {
        b.addEventListener('click', async () => {
          await window.eriiApi.portMapDelete(b.dataset.pmdel);
          toast('已删除规则');
          loadList();
        });
      });
    }

    document.getElementById('pmAddStartBtn').addEventListener('click', async () => {
      const rule = {
        name: document.getElementById('pmName').value.trim(),
        localPort: Number(document.getElementById('pmLocalPort').value),
        peerIp: targetDev.ipv4,
        peerName: targetDev.displayName,
        targetHost: document.getElementById('pmTargetHost').value.trim(),
        targetPort: Number(document.getElementById('pmTargetPort').value)
      };
      const sr = await window.eriiApi.portMapStart(rule);
      if (sr.ok) {
        toast(`端口映射已启动：127.0.0.1:${rule.localPort}`);
        loadList();
      } else {
        toast(sr.error || '创建失败');
      }
    });

    loadList();
  }

  function openClipboardModal(targetDev) {
    showModal(`
      <h3 class="modal-title">跨设备剪贴板同步 · ${escapeHtml(targetDev.displayName)}</h3>
      <div class="form-row">
        <textarea class="textarea" id="clipText" style="min-height:130px;" placeholder="点下方按钮读取对方剪贴板，或在这里输入文本推送到对方剪贴板..."></textarea>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;">
        <button class="btn-primary" id="clipPushLocal">⚡ 秒推本机剪贴板给对方</button>
        <button class="btn-sec" id="clipPull">📥 读取对方剪贴板</button>
        <button class="btn-sec" id="clipPushBox">📤 推送上方文本</button>
      </div>
      <div class="modal-actions">
        <button class="btn-sec" onclick="closeModal()">关闭</button>
      </div>
    `);
    document.getElementById('clipPushLocal').addEventListener('click', async () => {
      const r = await window.eriiApi.peerClipboardSet(targetDev.ipv4, '__LOCAL__');
      if (r.ok) {
        document.getElementById('clipText').value = r.text || '';
        toast('已将本机剪贴板推送给对方');
      } else toast(r.error || '推送失败');
    });
    document.getElementById('clipPull').addEventListener('click', async () => {
      const r = await window.eriiApi.peerClipboardGet(targetDev.ipv4);
      if (r.ok) {
        document.getElementById('clipText').value = r.text || '';
        navigator.clipboard.writeText(r.text || '').catch(() => {});
        toast('已读取对方剪贴板并复制到本机');
      } else toast(r.error || '读取失败');
    });
    document.getElementById('clipPushBox').addEventListener('click', async () => {
      const txt = document.getElementById('clipText').value;
      const r = await window.eriiApi.peerClipboardSet(targetDev.ipv4, txt);
      if (r.ok) toast('已写入对方剪贴板');
      else toast(r.error || '写入失败');
    });
  }

  document.getElementById('toolMoonlight').addEventListener('click', async () => {
    if (!dev.online) return toast('设备离线');
    if (dev.isNas) {
      const url = `https://${dev.ipv4}:${nasPorts.https}`;
      window.eriiApi.openUrl(url);
      toast(`正在打开 ${url}`);
      return;
    }
    showModal(`
      <h3 class="modal-title">免网页提交 Apollo 配对 PIN · ${escapeHtml(dev.displayName)}</h3>
      <div class="form-row">
        <label>输入 Moonlight / Artemis 屏幕上显示的 4 位配对 PIN 码</label>
        <input class="input" id="apolloPinIn" maxlength="4" placeholder="例如 1234" />
        <div class="hint">自动走 17988 加密通道向目标电脑 Apollo 提交配对，无需进 47990 网页或输密码。</div>
      </div>
      <div class="modal-actions">
        <button class="btn-sec" onclick="closeModal()">取消</button>
        <button class="btn-primary" id="submitPinBtn">一键完成配对</button>
      </div>
    `);
    document.getElementById('submitPinBtn').addEventListener('click', async () => {
      const pin = document.getElementById('apolloPinIn').value.trim();
      if (!/^\d{4}$/.test(pin)) return toast('请输入 4 位数字 PIN 码');
      const r = await window.eriiApi.apolloPairPeer(dev.ipv4, pin);
      if (r && r.ok) { toast('✅ Apollo 配对成功！切换到「Apollo 4K高刷」即可串流'); closeModal(); }
      else toast((r && r.error) || '配对失败');
    });
  });

  document.getElementById('toolTerminal').addEventListener('click', () => {
    if (!dev.online) return toast('设备离线');
    if (dev.isNas) return window.eriiApi.openTerminal(dev.ipv4);
    openRemoteTerminalModal(dev);
  });

  document.getElementById('toolPortMap').addEventListener('click', () => {
    if (!dev.online) return toast('设备离线');
    openPortMapModal(dev);
  });

  document.getElementById('toolClipboard').addEventListener('click', () => {
    if (!dev.online) return toast('设备离线');
    if (dev.isNas) return toast('NAS 设备不支持剪贴板同步');
    openClipboardModal(dev);
  });

  document.getElementById('btnFav').addEventListener('click', async () => {
    const favs = new Set(appData.favorites || []);
    if (favs.has(dev.key)) favs.delete(dev.key); else favs.add(dev.key);
    appData.favorites = Array.from(favs);
    await window.eriiApi.saveMeta({ favorites: appData.favorites });
    renderAll();
  });

  document.getElementById('btnRename').addEventListener('click', () => {
    showModal(`
      <h3 class="modal-title">修改设备备注名</h3>
      <div class="form-row">
        <label>原始主机名：${escapeHtml(dev.hostname)}</label>
        <input class="input" id="aliasInput" value="${escapeHtml(dev.displayName)}" placeholder="例如：家里主力机 / 飞牛NAS" />
      </div>
      <div class="modal-actions">
        <button class="btn-sec" onclick="closeModal()">取消</button>
        <button class="btn-primary" id="saveAliasBtn">保存</button>
      </div>
    `);
    document.getElementById('saveAliasBtn').addEventListener('click', async () => {
      const val = document.getElementById('aliasInput').value.trim();
      if (val) appData.aliases[dev.key] = val;
      else delete appData.aliases[dev.key];
      await window.eriiApi.saveMeta({ aliases: appData.aliases });
      closeModal();
      renderAll();
      toast('备注名已更新');
    });
  });

  document.getElementById('btnAddQuick').addEventListener('click', () => {
    showModal(`
      <h3 class="modal-title">添加快速启动项</h3>
      <div class="form-row">
        <label>名称</label>
        <input class="input" id="qName" placeholder="例如：Apollo后台 / 共享盘 / NAS后台" />
      </div>
      <div class="form-row">
        <label>类型</label>
        <select class="select" id="qType">
          <option value="url">打开网页地址 (URL)</option>
          <option value="smb">打开 Windows 共享文件夹 (SMB)</option>
          <option value="rdp">Windows 远程桌面 (RDP)</option>
        </select>
      </div>
      <div class="form-row" id="qTargetRow">
        <label>地址 / 端口</label>
        <input class="input" id="qTarget" value="http://${escapeHtml(dev.ipv4)}:8088" placeholder="例如 https://${escapeHtml(dev.ipv4)}:47990" />
      </div>
      <div class="modal-actions">
        <button class="btn-sec" onclick="closeModal()">取消</button>
        <button class="btn-primary" id="saveQuickBtn">添加</button>
      </div>
    `);
    document.getElementById('saveQuickBtn').addEventListener('click', async () => {
      const name = document.getElementById('qName').value.trim();
      const type = document.getElementById('qType').value;
      const target = document.getElementById('qTarget').value.trim();
      if (!name) return toast('请输入名称');
      if (!appData.quickLaunches[dev.key]) appData.quickLaunches[dev.key] = [];
      appData.quickLaunches[dev.key].push({ name, type, target });
      await window.eriiApi.saveMeta({ quickLaunches: appData.quickLaunches });
      closeModal();
      renderDeviceDetail();
      toast('已添加快速启动项');
    });
  });

  panel.querySelectorAll('[data-qidx]').forEach((card) => {
    card.addEventListener('click', (e) => {
      if (e.target.dataset.qdel !== undefined) return;
      const item = quickItems[Number(card.dataset.qidx)];
      if (!item) return;
      if (item.type === 'rdp') window.eriiApi.connectRdp(dev.ipv4, dev.hostname);
      else if (item.type === 'smb') window.eriiApi.openSmb(dev.ipv4);
      else window.eriiApi.openUrl(item.target);
    });
  });

  panel.querySelectorAll('[data-qdel]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const idx = Number(btn.dataset.qdel);
      appData.quickLaunches[dev.key].splice(idx, 1);
      await window.eriiApi.saveMeta({ quickLaunches: appData.quickLaunches });
      renderDeviceDetail();
    });
  });
}

function renderDevicesGrid(onlyFavorites = false) {
  const panel = document.getElementById('mainPanel');
  let list = getAllDeviceModels();
  if (onlyFavorites) {
    const favs = new Set(appData.favorites || []);
    list = list.filter((d) => favs.has(d.key));
  }
  panel.innerHTML = `
    <div class="dev-top-bar">
      <h1 class="dev-main-title">${onlyFavorites ? '收藏设备' : '全部设备'}</h1>
      <button class="subtle-btn" onclick="refreshPeers(true)">刷新状态</button>
    </div>
    ${list.length === 0 ? `<div style="color:var(--text-muted);padding:40px 0;text-align:center;">暂无设备</div>` : `
    <div class="devices-grid">
      ${list.map((d) => `
        <div class="dev-card" data-open="${escapeHtml(d.key)}">
          <div class="dev-card-head">
            <div style="display:flex;align-items:center;gap:8px;">
              <span class="dev-badge-icon ${d.online ? (d.isNas ? 'nas' : '') : 'offline'}">${d.isNas ? 'N' : 'W'}</span>
              <strong>${escapeHtml(d.displayName)}</strong>
            </div>
            <span class="online-pill ${d.online ? '' : 'offline'}" style="padding:2px 8px;font-size:11px;">
              <span class="dot"></span>${d.online ? '在线' : '离线'}
            </span>
          </div>
          <div class="dev-card-kv"><span>虚拟 IP</span><code>${escapeHtml(d.ipv4 || '-')}</code></div>
          <div class="dev-card-kv"><span>连接方式</span><span>${d.online ? `${escapeHtml(d.cost)} ${escapeHtml(d.lat)}` : '离线'}</span></div>
          <div class="dev-card-kv"><span>软件版本</span><span>${d.appVersion ? `v${escapeHtml(d.appVersion)}` : '-'}</span></div>
          <div class="dev-card-kv"><span>NAT 类型</span><span>${escapeHtml(d.nat)}</span></div>
        </div>
      `).join('')}
    </div>`}
  `;
  panel.querySelectorAll('[data-open]').forEach((el) => {
    el.addEventListener('click', () => {
      selectedKey = el.dataset.open;
      activeView = 'device';
      renderAll();
    });
  });
}

function renderDirectConnect() {
  const panel = document.getElementById('mainPanel');
  const nasPorts = getNasPorts();
  panel.innerHTML = `
    <div class="dev-top-bar"><h1 class="dev-main-title">IP 快速直连</h1></div>
    <div class="form-card">
      <div class="form-row">
        <label>目标设备虚拟 IP 或局域网 IP</label>
        <input class="input" id="directIp" placeholder="例如 10.126.126.10" />
      </div>
      <div style="display:flex;gap:10px;flex-wrap:wrap;">
        <button class="btn-primary" id="directRdp">进入远程桌面 (RDP)</button>
        <button class="btn-sec" id="directSmb">打开共享文件 (SMB)</button>
        <button class="btn-sec" id="directWeb">打开 NAS HTTP (${nasPorts.http})</button>
        <button class="btn-sec" id="directWebHttps">打开 NAS HTTPS (${nasPorts.https})</button>
      </div>
    </div>
  `;
  const getIp = () => document.getElementById('directIp').value.trim();
  document.getElementById('directRdp').addEventListener('click', () => {
    const ip = getIp(); if (!ip) return toast('请输入 IP');
    window.eriiApi.connectRdp(ip);
  });
  document.getElementById('directSmb').addEventListener('click', () => {
    const ip = getIp(); if (!ip) return toast('请输入 IP');
    window.eriiApi.openSmb(ip);
  });
  document.getElementById('directWeb').addEventListener('click', () => {
    const ip = getIp(); if (!ip) return toast('请输入 IP');
    window.eriiApi.openUrl(`http://${ip}:${nasPorts.http}`);
  });
  document.getElementById('directWebHttps').addEventListener('click', () => {
    const ip = getIp(); if (!ip) return toast('请输入 IP');
    window.eriiApi.openUrl(`https://${ip}:${nasPorts.https}`);
  });
}

function renderSettings() {
  const panel = document.getElementById('mainPanel');
  const cfg = appData.config || {};
  const nasPorts = getNasPorts();
  const peersText = (cfg.public_peers || []).join('\n');
  const modeLabel = peerState.engineMode === 'external'
    ? '已接管系统后台 EasyTier 服务'
    : peerState.engineMode === 'builtin'
      ? '内置 EasyTier 引擎运行中'
      : peerState.engineMode === 'unconfigured'
        ? '待配置局域网凭证'
        : '引擎未启动';

  panel.innerHTML = `
    <div class="dev-top-bar">
      <h1 class="dev-main-title">软件与局域网设置 <span style="font-size:13px;color:var(--text-muted);font-weight:500;">v${escapeHtml(appData.appVersion || '')}</span></h1>
      <span class="meta-pill">${modeLabel}</span>
    </div>
    <div class="form-card">
      <div class="form-row">
        <label>本机在局域网中的显示名称 (Hostname)</label>
        <input class="input" id="cfgHost" value="${escapeHtml(cfg.hostname || '')}" />
      </div>
      <div class="form-row">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
          <label style="margin:0;">私有局域网名称 (Network Name)</label>
          <button class="subtle-btn" id="btnGenRand" style="height:26px;font-size:11px;">🎲 随机生成网络名与密钥</button>
        </div>
        <input class="input" id="cfgNet" value="${escapeHtml(cfg.network_name || '')}" placeholder="例如 my-private-lan（多台设备需填一致）" />
      </div>
      <div class="form-row">
        <label>私有局域网密钥 (Network Secret)</label>
        <input class="input" type="text" id="cfgSecret" value="${escapeHtml(cfg.network_secret || '')}" placeholder="建议 12~20 位高强度随机密码" />
      </div>
      <div class="form-row">
        <label>静态虚拟 IP（留空则自动 DHCP 分配，推荐留空防冲突）</label>
        <input class="input" id="cfgStaticIp" value="${escapeHtml(cfg.use_dhcp ? '' : (cfg.static_ip || ''))}" placeholder="留空表示自动 DHCP，或填如 10.126.126.10" />
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;">
        <div class="form-row">
          <label>NAS 默认 HTTP 端口</label>
          <input class="input" type="number" id="cfgNasHttp" value="${nasPorts.http}" />
        </div>
        <div class="form-row">
          <label>NAS 默认 HTTPS 端口</label>
          <input class="input" type="number" id="cfgNasHttps" value="${nasPorts.https}" />
        </div>
      </div>
      <div class="form-row">
        <label>握手节点列表（每行一个，可添加自己的私有节点或社区公共节点）</label>
        <textarea class="textarea" id="cfgPeers">${escapeHtml(peersText)}</textarea>
      </div>
      <div class="form-row switch-row">
        <div>
          <label style="margin:0;">允许被同局域网设备远程开关机 / 重启 / 锁屏</label>
          <div class="hint">本机物理网卡 MAC：<code>${escapeHtml(appData.localMac || '未检测到')}</code></div>
        </div>
        <input type="checkbox" id="cfgAllowPower" ${cfg.allow_remote_power !== false ? 'checked' : ''} style="width:18px;height:18px;cursor:pointer;" />
      </div>
      <div class="form-row switch-row">
        <div>
          <label style="margin:0;">开源虚拟显示器驱动 (Virtual Display Driver · 无屏主机专用)</label>
          <div class="hint">为未接显示器的电脑/服务器虚拟出一块 1080P/4K 显示器，彻底解决 WebRTC 无屏幕无法捕获问题</div>
        </div>
        <button class="subtle-btn" id="btnInstVddLocal">🖥️ 一键安装到本机</button>
      </div>
      <div class="form-row switch-row">
        <div>
          <label style="margin:0;">Apollo 被控端（可选：SudoVDA 虚拟显示器 + 4K 120Hz 硬件编码）</label>
          <div class="hint">${appData.apolloReady
            ? '✅ 已安装并自动初始化凭证，可直接被控 4K 高刷串流'
            : (appData.apolloState === 'installing'
              ? '⏳ 正在后台静默下载安装 Apollo...'
              : '未安装（若使用 Apollo 4K 高刷模式可点击右侧一键安装）')}</div>
        </div>
        ${appData.apolloReady ? '' : '<button class="subtle-btn" id="btnInstApollo">一键安装</button>'}
      </div>
      <div class="form-row switch-row">
        <div>
          <label style="margin:0;">Moonlight-Qt 控制端（可选：4K 120Hz 硬件解码串流）</label>
          <div class="hint">${appData.moonlightReady
            ? '✅ 已安装就绪，Apollo 模式下可直接点击进入 4K 桌面'
            : (appData.moonlightState === 'installing'
              ? '⏳ 正在后台静默下载安装 Moonlight-Qt...'
              : '未安装（若使用 Apollo 4K 高刷模式可点击右侧一键安装）')}</div>
        </div>
        ${appData.moonlightReady ? '' : '<button class="subtle-btn" id="btnInstMoonlight">一键安装</button>'}
      </div>
      <div class="form-row switch-row">
        <div>
          <label style="margin:0;">现代版远程桌面客户端（微软 RDP 模式窗口拖拽动态分辨率）</label>
          <div class="hint">${appData.msrdcReady
            ? '✅ 已安装 Microsoft Remote Desktop (msrdc.exe)，窗口调整大小自动重设远端分辨率'
            : (appData.msrdcState === 'installing'
              ? '⏳ 正在后台自动下载安装 Microsoft Remote Desktop，安装完成后自动切换'
              : '未检测到现代版客户端（当前回退使用系统 mstsc 智能缩放）')}</div>
        </div>
      </div>
      <div class="form-row switch-row">
        <div>
          <label style="margin:0;">多屏扩展模式（本地双显示器同时显示远端双屏桌面）</label>
          <div class="hint">开启后 RDP 全屏铺满你的所有显示器；关闭时为单屏窗口化（支持动态分辨率）</div>
        </div>
        <input type="checkbox" id="cfgMultiMon" ${cfg.rdp_multimon === true ? 'checked' : ''} style="width:18px;height:18px;cursor:pointer;" />
      </div>
      <div class="form-row switch-row">
        <div>
          <label style="margin:0;">老板键（全局热键一键隐藏/恢复本程序与所有远程桌面窗口）</label>
          <div class="hint" style="display:flex;align-items:center;gap:8px;margin-top:5px;">
            <span>快捷键：</span>
            <input class="input" id="cfgBossKey" value="${escapeHtml(cfg.boss_key || 'Alt+Q')}" style="width:120px;padding:4px 8px;font-size:12px;" placeholder="如 Alt+Q" />
          </div>
        </div>
        <input type="checkbox" id="cfgBossKeyEnabled" ${cfg.boss_key_enabled !== false ? 'checked' : ''} style="width:18px;height:18px;cursor:pointer;" />
      </div>
      <div class="form-row switch-row">
        <div>
          <label style="margin:0;">关闭 RDP UDP 传输（仅走 TCP，缓解抖动与 Win11 卡死）</label>
          <div class="hint">仅关闭远程桌面内层 UDP，不影响 EasyTier P2P 直连；办公更稳，重新连接 RDP 后生效</div>
        </div>
        <input type="checkbox" id="cfgDisableRdpUdp" ${cfg.rdp_disable_udp === true ? 'checked' : ''} style="width:18px;height:18px;cursor:pointer;" />
      </div>
      <div class="form-row switch-row">
        <div>
          <label style="margin:0;">本机共享文件夹（互传文件默认目录）</label>
          <div class="hint"><code>${escapeHtml(appData.shareDir || '文档\\EriiRemote共享')}</code></div>
        </div>
        <button class="subtle-btn" id="btnOpenShareDir">📂 打开文件夹</button>
      </div>
      <div class="form-row switch-row">
        <div>
          <label style="margin:0;">自动同步局域网内最新握手节点（一处修改，全网自动生效）</label>
          <div class="hint">任意一台电脑更新握手节点列表后，同局域网内其他运行 v3.3.0+ 的设备会自动同步并重连</div>
        </div>
        <input type="checkbox" id="cfgAutoSyncPeers" ${cfg.auto_sync_peers !== false ? 'checked' : ''} style="width:18px;height:18px;cursor:pointer;" />
      </div>
      <div class="form-row switch-row">
        <div>
          <label style="margin:0;">无人值守自动静默升级（默认关闭，推荐手动点击升级更安全）</label>
          <div class="hint">开启后发现局域网新版本将自动下载并重启安装；关闭时仅提示，可随时点下方按钮一键升级</div>
        </div>
        <input type="checkbox" id="cfgAutoUpdate" ${cfg.auto_update === true ? 'checked' : ''} style="width:18px;height:18px;cursor:pointer;" />
      </div>
      <div class="form-row switch-row">
        <label style="margin:0;">开机自动启动 Erii 远程</label>
        <input type="checkbox" id="cfgAutoStart" ${cfg.autoStart ? 'checked' : ''} style="width:18px;height:18px;cursor:pointer;" />
      </div>
      <div style="display:flex;gap:10px;margin-top:18px;flex-wrap:wrap;">
        <button class="btn-primary" id="btnSaveCfg">保存并连接</button>
        <button class="btn-sec" id="btnRestartEngine">重启组网引擎</button>
        <button class="btn-sec" id="btnCopyMobilePair">📱 复制安卓配对码</button>
        <button class="btn-sec" id="btnCheckUpdate">🔄 检查局域网更新</button>
        <button class="btn-sec" id="btnOpenLog">📄 查看运行日志</button>
      </div>
    </div>
  `;

  const btnInstVdd = document.getElementById('btnInstVddLocal');
  if (btnInstVdd) {
    btnInstVdd.addEventListener('click', async () => {
      btnInstVdd.disabled = true;
      btnInstVdd.textContent = '安装中...';
      toast('正在后台下载并安装开源虚拟显示器驱动（约 20 秒）...');
      const r = await window.eriiApi.installVddLocal();
      btnInstVdd.disabled = false;
      btnInstVdd.textContent = '🖥️ 一键安装到本机';
      if (r && r.ok) toast(r.message || '虚拟显示器安装成功');
      else toast((r && r.error) || '安装失败');
    });
  }

  const btnInstApollo = document.getElementById('btnInstApollo');
  if (btnInstApollo) {
    btnInstApollo.addEventListener('click', () => {
      toast('正在后台下载并静默安装 Apollo...');
      window.eriiApi.installApolloNow();
    });
  }
  const btnInstMoon = document.getElementById('btnInstMoonlight');
  if (btnInstMoon) {
    btnInstMoon.addEventListener('click', () => {
      toast('正在后台下载并静默安装 Moonlight-Qt...');
      window.eriiApi.installMoonlightNow();
    });
  }

  document.getElementById('btnOpenShareDir').addEventListener('click', () => {
    window.eriiApi.openShareDir();
  });

  document.getElementById('btnGenRand').addEventListener('click', () => {
    document.getElementById('cfgNet').value = 'erii-lan-' + randomString(6).toLowerCase();
    document.getElementById('cfgSecret').value = randomString(16);
    toast('已生成高强度随机网络名与密钥，请点击保存');
  });

  document.getElementById('btnSaveCfg').addEventListener('click', async () => {
    const netName = document.getElementById('cfgNet').value.trim();
    const netSecret = document.getElementById('cfgSecret').value.trim();
    if (!netName || !netSecret) {
      return toast('请先填写局域网名称和密钥（或点击右上角随机生成）');
    }
    const staticIp = document.getElementById('cfgStaticIp').value.trim();
    const newCfg = {
      hostname: document.getElementById('cfgHost').value.trim(),
      network_name: netName,
      network_secret: netSecret,
      use_dhcp: staticIp === '',
      static_ip: staticIp,
      nas_http_port: Number(document.getElementById('cfgNasHttp').value) || 5666,
      nas_https_port: Number(document.getElementById('cfgNasHttps').value) || 5667,
      public_peers: document.getElementById('cfgPeers').value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
      allow_remote_power: document.getElementById('cfgAllowPower').checked,
      rdp_disable_udp: document.getElementById('cfgDisableRdpUdp').checked,
      rdp_multimon: document.getElementById('cfgMultiMon').checked,
      boss_key_enabled: document.getElementById('cfgBossKeyEnabled').checked,
      boss_key: document.getElementById('cfgBossKey').value.trim() || 'Alt+Q',
      auto_sync_peers: document.getElementById('cfgAutoSyncPeers').checked,
      auto_update: document.getElementById('cfgAutoUpdate').checked,
      autoStart: document.getElementById('cfgAutoStart').checked
    };
    const saveRes = await window.eriiApi.saveConfig(newCfg);
    appData = await window.eriiApi.getAppData();
    if (saveRes && saveRes.engine && saveRes.engine.note) {
      toast(saveRes.engine.note);
    } else if (saveRes && saveRes.autoStart && !saveRes.autoStart.ok) {
      toast('配置已保存，但设置开机自启失败（请以管理员身份运行）');
    } else {
      toast('设置已保存，正在重连异地局域网...');
    }
    setTimeout(() => refreshPeers(false), 1800);
  });

  document.getElementById('btnRestartEngine').addEventListener('click', async () => {
    await window.eriiApi.restartEngine();
    toast('已触发引擎重连');
    setTimeout(() => refreshPeers(false), 1800);
  });

  document.getElementById('btnCopyMobilePair').addEventListener('click', async () => {
    const res = await window.eriiApi.getMobilePairCode();
    if (!res || !res.ok) return toast((res && res.error) || '生成配对码失败');
    navigator.clipboard.writeText(res.code);
    toast('已复制安卓配对码！在 Erii 远程手机端「设置 → 一键导入配对码」粘贴即可');
  });

  document.getElementById('btnCheckUpdate').addEventListener('click', async () => {
    toast('正在检查局域网内设备版本...');
    const res = await window.eriiApi.checkLanUpdate();
    if (res && !res.updating) toast(res.message || res.error || '当前已是最新版本');
  });

  document.getElementById('btnOpenLog').addEventListener('click', () => {
    window.eriiApi.openLogFile();
  });
}

function showModal(html) {
  document.getElementById('modalCard').innerHTML = html;
  document.getElementById('modalMask').classList.add('show');
}
function closeModal() {
  document.getElementById('modalMask').classList.remove('show');
  document.getElementById('modalCard').classList.remove('wide');
}
window.closeModal = closeModal;

function renderAll() {
  renderSidebar();
  if (activeView === 'device') renderDeviceDetail();
  else if (activeView === 'all') renderDevicesGrid(false);
  else if (activeView === 'favorites') renderDevicesGrid(true);
  else if (activeView === 'direct') renderDirectConnect();
  else if (activeView === 'settings') renderSettings();
}

async function refreshPeers(showMsg = false) {
  peerState = await window.eriiApi.getPeers();
  if (peerState.knownDevices) appData.knownDevices = peerState.knownDevices;
  // Never overwrite form inputs on settings/direct pages or while a modal is open
  const modalOpen = document.getElementById('modalMask').classList.contains('show');
  if (!showMsg && (activeView === 'settings' || activeView === 'direct' || modalOpen)) {
    renderSidebar();
  } else {
    renderAll();
  }
  if (showMsg) toast('已刷新在线设备状态');
}
window.refreshPeers = refreshPeers;

(async function init() {
  document.getElementById('btnMin').addEventListener('click', () => window.eriiApi.minimize());
  document.getElementById('btnMax').addEventListener('click', () => window.eriiApi.maximize());
  document.getElementById('btnClose').addEventListener('click', () => window.eriiApi.close());
  document.getElementById('btnRefresh').addEventListener('click', () => refreshPeers(true));
  document.getElementById('localIpPill').addEventListener('click', () => {
    if (peerState.engineMode === 'unconfigured') {
      activeView = 'settings';
      renderAll();
      return;
    }
    if (peerState.local && peerState.local.ipv4) {
      navigator.clipboard.writeText(peerState.local.ipv4);
      toast(`已复制本机虚拟 IP：${peerState.local.ipv4}`);
    }
  });
  document.getElementById('navAllDevices').addEventListener('click', () => { activeView = 'all'; renderAll(); });
  document.getElementById('navDirect').addEventListener('click', () => { activeView = 'direct'; renderAll(); });
  document.getElementById('navFavorites').addEventListener('click', () => { activeView = 'favorites'; renderAll(); });
  document.getElementById('navSettings').addEventListener('click', () => { activeView = 'settings'; renderAll(); });
  document.getElementById('modalMask').addEventListener('click', (e) => {
    if (e.target.id === 'modalMask') closeModal();
  });

  appData = await window.eriiApi.getAppData();
  if (window.eriiApi.onUpdateStatus) {
    let notifiedVer = '';
    window.eriiApi.onUpdateStatus((s) => {
      if (s.stage === 'available' && notifiedVer !== s.version) {
        notifiedVer = s.version;
        toast(`发现局域网新版本 v${s.version}（来自 ${s.from}），可到「设置 → 检查局域网更新」一键升级`);
      }
      else if (s.stage === 'found') toast(`正在从 ${s.from} 同步新版本 v${s.version}...`);
      else if (s.stage === 'downloading') toast(`正在同步新版本... ${s.percent}%`);
      else if (s.stage === 'installing') toast(`新版本 v${s.version} 校验通过，即将静默升级并重启`);
      else if (s.stage === 'failed') toast('局域网同步升级失败，请检查日志');
      else if (s.stage === 'apollo-installing') toast('正在后台自动静默安装 Apollo（含虚拟显示器）...');
      else if (s.stage === 'apollo-ready') { appData.apolloReady = true; toast('✅ Apollo 被控端已自动安装并初始化完成！'); }
      else if (s.stage === 'moonlight-installing') toast('正在后台自动静默安装 Moonlight-Qt 控制端...');
      else if (s.stage === 'moonlight-ready') { appData.moonlightReady = true; toast('✅ Moonlight-Qt 控制端已自动安装就绪！'); }
      else if (s.stage === 'peers-synced') {
        window.eriiApi.getAppData().then((d) => { appData = d; });
        toast(`✅ 已从 ${s.from} 自动同步 ${s.count} 个最新握手节点并重连`);
      }
      else if (s.stage === 'msrdc-installing') toast('正在后台自动安装微软现代版远程桌面（支持窗口动态分辨率）...');
      else if (s.stage === 'msrdc-ready') {
        appData.msrdcReady = true;
        appData.msrdcState = 'installed';
        toast('✅ 微软现代版远程桌面已自动安装就绪，窗口缩放现已支持动态分辨率！');
      }
    });
  }
  if (window.eriiApi.onFileTransferProgress) {
    window.eriiApi.onFileTransferProgress((s) => {
      const el = document.getElementById('ftProg');
      if (!el) return;
      el.style.display = 'block';
      el.textContent = `${s.direction === 'upload' ? '正在发送' : '正在下载'}：${s.name} (${s.percent}%)`;
      if (s.percent >= 100) {
        setTimeout(() => { if (el) el.style.display = 'none'; }, 1500);
      }
    });
  }
  await refreshPeers(false);
  if (window.eriiApi.onWindowVisibility) {
    window.eriiApi.onWindowVisibility((visible) => {
      windowVisible = Boolean(visible);
      if (windowVisible) refreshPeers(false);
    });
  }
  // Only poll from renderer while window is visible; when minimized to tray, main-process 60s watchdog handles everything at ~0% CPU
  setInterval(() => {
    if (!windowVisible || document.hidden) return;
    refreshPeers(false);
  }, 8000);
})();
