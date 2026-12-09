const api = window.headphoneApi;

const btLinkPill = document.getElementById('btLinkPill');
const modelTitle = document.getElementById('modelTitle');
const macText = document.getElementById('macText');
const fwText = document.getElementById('fwText');
const dseeText = document.getElementById('dseeText');
const btReconnectBtn = document.getElementById('btReconnectBtn');
const rfcommToggleBtn = document.getElementById('rfcommToggleBtn');
const refreshBtn = document.getElementById('refreshBtn');
const batText = document.getElementById('batText');
const batBars = document.getElementById('batBars');

const routeBannerText = document.getElementById('routeBannerText');
const routeSummaryText = document.getElementById('routeSummaryText');

const ancOffBtn = document.getElementById('ancOffBtn');
const ancOnBtn = document.getElementById('ancOnBtn');
const ancAmbBtn = document.getElementById('ancAmbBtn');
const ambLevelSlider = document.getElementById('ambLevelSlider');
const ambLevelText = document.getElementById('ambLevelText');
const voiceFocusChk = document.getElementById('voiceFocusChk');

const eqSliders = Array.from(document.querySelectorAll('.eq-slider'));
const eqVals = [0, 1, 2, 3, 4, 5].map((i) => document.getElementById(`eqVal${i}`));
const presetBtns = Array.from(document.querySelectorAll('[data-preset]'));

const routeCards = Array.from(document.querySelectorAll('.route-card'));
const extMicSelect = document.getElementById('extMicSelect');
const quickStereoBtn = document.getElementById('quickStereoBtn');
const quickHfpBtn = document.getElementById('quickHfpBtn');

const stereoDefBadge = document.getElementById('stereoDefBadge');
const stereoMuteBtn = document.getElementById('stereoMuteBtn');
const stereoVolSlider = document.getElementById('stereoVolSlider');
const stereoVolText = document.getElementById('stereoVolText');
const stereoAppsText = document.getElementById('stereoAppsText');

const hfpOutDefBadge = document.getElementById('hfpOutDefBadge');
const hfpOutMuteBtn = document.getElementById('hfpOutMuteBtn');
const hfpOutVolSlider = document.getElementById('hfpOutVolSlider');
const hfpOutVolText = document.getElementById('hfpOutVolText');
const hfpOutAppsText = document.getElementById('hfpOutAppsText');

const hfpMicDefBadge = document.getElementById('hfpMicDefBadge');
const hfpMicBoostBtn = document.getElementById('hfpMicBoostBtn');
const hfpMicMuteBtn = document.getElementById('hfpMicMuteBtn');
const micBoostSlider = document.getElementById('micBoostSlider');
const micBoostText = document.getElementById('micBoostText');
const micPeakFill = document.getElementById('micPeakFill');
const hfpMicVolSlider = document.getElementById('hfpMicVolSlider');
const hfpMicVolText = document.getElementById('hfpMicVolText');
const hfpMicAppsText = document.getElementById('hfpMicAppsText');

const lastEventText = document.getElementById('lastEventText');
const trayBtn = document.getElementById('trayBtn');
const minBtn = document.getElementById('minBtn');
const closeBtn = document.getElementById('closeBtn');
const quitBtn = document.getElementById('quitBtn');

const tabAudioBtn = document.getElementById('tabAudioBtn');
const tabBatteryBtn = document.getElementById('tabBatteryBtn');
const paneAudio = document.getElementById('paneAudio');
const paneBattery = document.getElementById('paneBattery');

const batWindowStatus = document.getElementById('batWindowStatus');
const batZoneFill = document.getElementById('batZoneFill');
const batZoneLabel = document.getElementById('batZoneLabel');
const batStatCurrent = document.getElementById('batStatCurrent');
const batStatTimeTo80 = document.getElementById('batStatTimeTo80');
const batStatToday = document.getElementById('batStatToday');
const batStatCycles = document.getElementById('batStatCycles');
const chargeTimerBadge = document.getElementById('chargeTimerBadge');
const chargeTimerText = document.getElementById('chargeTimerText');
const chargeSourceSelect = document.getElementById('chargeSourceSelect');
const autoPcUsbChk = document.getElementById('autoPcUsbChk');
const startPcUsb80Btn = document.getElementById('startPcUsb80Btn');
const startTimer80Btn = document.getElementById('startTimer80Btn');
const stopTimerBtn = document.getElementById('stopTimerBtn');
const exportDiscordBtn = document.getElementById('exportDiscordBtn');
const exportBatBtn = document.getElementById('exportBatBtn');
const importBatBtn = document.getElementById('importBatBtn');
const chargeEventsTbody = document.getElementById('chargeEventsTbody');
const dailyBatteryTbody = document.getElementById('dailyBatteryTbody');
const batAvgHint = document.getElementById('batAvgHint');

let currentState = null;
let currentBatteryLog = null;
let draggingSlider = null;
let chimePlayedForTimer = 0;

const EQ_PRESETS = {
  flat:    { code: 0x00, bands: [10, 10, 10, 10, 10, 10] },
  bass:    { code: 0xa0, bands: [16, 14, 11, 10, 11, 12] },
  vocal:   { code: 0xa0, bands: [8,  10, 14, 15, 13, 11] },
  bright:  { code: 0xa0, bands: [11, 10, 11, 13, 15, 16] },
  excited: { code: 0xa0, bands: [15, 13, 10, 12, 15, 16] },
};

function fmtSignedEq(rawVal) {
  const d = Number(rawVal) - 10;
  return d > 0 ? `+${d}` : `${d}`;
}

function shortDevName(name) {
  if (!name) return '--';
  if (name.includes('WH-CH720N Stereo')) return 'WH-CH720N Stereo (HD)';
  if (name.includes('WH-CH720N Hands-Free')) return 'WH-CH720N Hands-Free';
  return name.length > 30 ? name.slice(0, 28) + '..' : name;
}

function renderState(st) {
  if (!st) return;
  currentState = st;

  // Title bar BT link badge
  if (!st.rfcommEnabled) {
    btLinkPill.textContent = 'BT MDR: PAUSED (PHONE FREE)';
    btLinkPill.className = 'link-pill paused';
    rfcommToggleBtn.textContent = 'BT LINK: PAUSED';
  } else if (st.sonyConnected) {
    btLinkPill.textContent = 'BT MDR: LINKED';
    btLinkPill.className = 'link-pill online';
    rfcommToggleBtn.textContent = 'BT LINK: ON';
  } else {
    btLinkPill.textContent = 'BT MDR: SCANNING';
    btLinkPill.className = 'link-pill';
    rfcommToggleBtn.textContent = 'BT LINK: ON';
  }

  modelTitle.textContent = `SONY ${st.model || 'WH-CH720N'}`;
  macText.textContent = st.mac || '--';
  fwText.textContent = st.firmware && st.firmware !== '--' ? `v${st.firmware}` : '--';
  dseeText.textContent = st.dsee ? 'ON' : 'OFF';

  // Battery
  if (st.battery >= 0) {
    batText.textContent = `${st.battery}%${st.charging ? '+' : ''}`;
    batText.style.color = st.battery <= 20 ? 'var(--accent)' : 'var(--ok)';
  } else {
    batText.textContent = '--%';
  }
  const segs = Array.from(batBars.querySelectorAll('.bat-seg'));
  const activeSegs = st.battery >= 0 ? Math.ceil((st.battery / 100) * segs.length) : 0;
  segs.forEach((seg, idx) => {
    seg.className = 'bat-seg';
    if (idx < activeSegs) {
      seg.classList.add(st.battery <= 20 ? 'low' : 'on');
    }
  });

  // Route banner
  routeBannerText.textContent = st.activeRouteBanner || '';
  routeBannerText.className = 'route-banner-text';
  if (st.hfpMicActiveApps && st.hfpMicActiveApps.length > 0) {
    routeBannerText.classList.add('call');
  } else if (st.routingMode === 'hd-lock') {
    routeBannerText.classList.add('lock');
  }
  routeSummaryText.textContent =
    `Out: ${shortDevName(st.defaultRenderConsoleName)} | Mic: ${shortDevName(st.defaultCaptureConsoleName)}`;

  // ANC buttons
  ancOffBtn.classList.toggle('active', st.ancMode === 'off');
  ancOnBtn.classList.toggle('active', st.ancMode === 'anc');
  ancAmbBtn.classList.toggle('active', st.ancMode === 'ambient');

  if (draggingSlider !== ambLevelSlider) {
    ambLevelSlider.value = st.ambientLevel || 20;
    ambLevelText.textContent = st.ambientLevel || 20;
  }
  voiceFocusChk.checked = !!st.voiceFocus;

  // 6-band EQ
  if (Array.isArray(st.eqBands) && st.eqBands.length === 6) {
    st.eqBands.forEach((val, idx) => {
      if (draggingSlider !== eqSliders[idx]) {
        eqSliders[idx].value = val;
        eqVals[idx].textContent = fmtSignedEq(val);
      }
    });
  }

  // Routing mode cards
  routeCards.forEach((card) => {
    card.classList.toggle('active', card.dataset.route === st.routingMode);
  });

  // External Mic select options
  if (Array.isArray(st.externalMics)) {
    const prevKey = Array.from(extMicSelect.options).map((o) => `${o.value}:${o.textContent}`).join('|');
    const nextKey = st.externalMics.map((m) => `${m.id}:${m.name}`).join('|');
    if (prevKey !== nextKey) {
      extMicSelect.innerHTML = '';
      if (st.externalMics.length === 0) {
        const opt = document.createElement('option');
        opt.value = '';
        opt.textContent = 'No external microphones found';
        extMicSelect.appendChild(opt);
      } else {
        st.externalMics.forEach((m) => {
          const opt = document.createElement('option');
          opt.value = m.id;
          opt.textContent = m.name;
          extMicSelect.appendChild(opt);
        });
      }
    }
    if (st.preferredExtMicId && extMicSelect.value !== st.preferredExtMicId) {
      extMicSelect.value = st.preferredExtMicId;
    }
    if (extMicSelect._syncRetroDd) extMicSelect._syncRetroDd();
  }

  // Endpoint 1: Stereo Out
  const isStereoMediaDef = st.stereoRenderId && st.defaultRenderConsoleId === st.stereoRenderId;
  const isStereoCommDef = st.stereoRenderId && st.defaultRenderCommId === st.stereoRenderId;
  stereoDefBadge.textContent =
    isStereoMediaDef && isStereoCommDef
      ? 'DEFAULT: ALL'
      : isStereoMediaDef
        ? 'DEFAULT: YOUTUBE/MEDIA'
        : 'STANDBY';
  stereoDefBadge.className = 'ep-badge' + (isStereoMediaDef ? ' def-media' : '');
  stereoMuteBtn.classList.toggle('active', !!st.stereoMute);
  stereoMuteBtn.textContent = st.stereoMute ? 'MUTED' : 'MUTE';
  if (draggingSlider !== stereoVolSlider) {
    stereoVolSlider.value = st.stereoVol || 0;
    stereoVolText.textContent = `${st.stereoVol || 0}%`;
  }
  stereoAppsText.innerHTML =
    st.stereoActiveApps && st.stereoActiveApps.length > 0
      ? `Apps playing: <b>${st.stereoActiveApps.join(', ')}</b>`
      : 'Apps playing: none';

  // Endpoint 2: Hands-Free Out
  const isHfpMediaDef = st.hfpRenderId && st.defaultRenderConsoleId === st.hfpRenderId;
  const isHfpCommDef = st.hfpRenderId && st.defaultRenderCommId === st.hfpRenderId;
  hfpOutDefBadge.textContent =
    isHfpMediaDef && isHfpCommDef
      ? 'DEFAULT: ALL (CALL)'
      : isHfpCommDef
        ? 'DEFAULT: DISCORD/COMM'
        : 'STANDBY';
  hfpOutDefBadge.className = 'ep-badge' + (isHfpMediaDef || isHfpCommDef ? ' def-comm' : '');
  hfpOutMuteBtn.classList.toggle('active', !!st.hfpOutMute);
  hfpOutMuteBtn.textContent = st.hfpOutMute ? 'MUTED' : 'MUTE';
  if (draggingSlider !== hfpOutVolSlider) {
    hfpOutVolSlider.value = st.hfpOutVol || 0;
    hfpOutVolText.textContent = `${st.hfpOutVol || 0}%`;
  }
  hfpOutAppsText.innerHTML =
    st.hfpOutActiveApps && st.hfpOutActiveApps.length > 0
      ? `Apps playing: <b>${st.hfpOutActiveApps.join(', ')}</b>`
      : 'Apps playing: none';

  // Endpoint 3: Sony Voice Mic + DSP Pre-Amp
  const dspActive = !!st.dspActive;
  hfpMicDefBadge.textContent = dspActive ? 'DSP ACTIVE (48kHz)' : 'DSP STANDBY';
  hfpMicDefBadge.className = 'ep-badge' + (dspActive ? ' def-media' : ' def-comm');
  hfpMicMuteBtn.classList.toggle('active', !!st.hfpMicMute);
  hfpMicMuteBtn.textContent = st.hfpMicMute ? 'MUTED' : 'MUTE';
  if (draggingSlider !== micBoostSlider && Number.isFinite(st.micBoostDb)) {
    micBoostSlider.value = st.micBoostDb;
    micBoostText.textContent = `+${st.micBoostDb}dB`;
  }
  if (draggingSlider !== hfpMicVolSlider) {
    hfpMicVolSlider.value = st.hfpMicVol || 0;
    hfpMicVolText.textContent = `${st.hfpMicVol || 0}%`;
  }
  const peakPct = Math.max(0, Math.min(100, Number(st.micPeakPct) || 0));
  micPeakFill.style.width = `${peakPct}%`;
  micPeakFill.style.background = peakPct > 85 ? 'var(--amber)' : 'var(--ok)';
  hfpMicAppsText.innerHTML =
    st.hfpMicActiveApps && st.hfpMicActiveApps.length > 0
      ? `Apps recording (+${st.micBoostDb || 22}dB DSP): <b>${st.hfpMicActiveApps.join(', ')}</b>`
      : 'Apps recording: none (Sony stays in HD Stereo)';

  lastEventText.textContent = st.lastEventNote || 'Ready';
}

// -- Wire ANC / Ambient Controls --
ancOffBtn.addEventListener('click', () => {
  api.setAnc('off', Number(ambLevelSlider.value), voiceFocusChk.checked);
});

ancOnBtn.addEventListener('click', () => {
  api.setAnc('anc', Number(ambLevelSlider.value), voiceFocusChk.checked);
});

ancAmbBtn.addEventListener('click', () => {
  api.setAnc('ambient', Number(ambLevelSlider.value), voiceFocusChk.checked);
});

ambLevelSlider.addEventListener('mousedown', () => { draggingSlider = ambLevelSlider; });
ambLevelSlider.addEventListener('input', () => {
  ambLevelText.textContent = ambLevelSlider.value;
});
ambLevelSlider.addEventListener('change', () => {
  draggingSlider = null;
  api.setAnc('ambient', Number(ambLevelSlider.value), voiceFocusChk.checked);
});

voiceFocusChk.addEventListener('change', () => {
  const mode = currentState ? currentState.ancMode : 'ambient';
  api.setAnc(mode, Number(ambLevelSlider.value), voiceFocusChk.checked);
});

// -- Wire 6-Band Hardware EQ --
function sendCurrentEq(presetCode) {
  const bands = eqSliders.map((s) => Number(s.value));
  api.setEq(presetCode !== undefined ? presetCode : 0xa0, bands);
}

eqSliders.forEach((slider, idx) => {
  slider.addEventListener('mousedown', () => { draggingSlider = slider; });
  slider.addEventListener('input', () => {
    eqVals[idx].textContent = fmtSignedEq(slider.value);
  });
  slider.addEventListener('change', () => {
    draggingSlider = null;
    sendCurrentEq(0xa0);
  });
});

presetBtns.forEach((btn) => {
  btn.addEventListener('click', () => {
    const p = EQ_PRESETS[btn.dataset.preset];
    if (!p) return;
    p.bands.forEach((val, idx) => {
      eqSliders[idx].value = val;
      eqVals[idx].textContent = fmtSignedEq(val);
    });
    api.setEq(p.code, p.bands);
  });
});

// -- Wire Smart Audio Router --
routeCards.forEach((card) => {
  card.addEventListener('click', () => {
    api.setRouting(card.dataset.route, extMicSelect.value);
  });
});

extMicSelect.addEventListener('change', () => {
  api.setExtMic(extMicSelect.value);
});

quickStereoBtn.addEventListener('click', () => {
  api.audioCmd('quick-stereo');
});

quickHfpBtn.addEventListener('click', () => {
  api.audioCmd('quick-handsfree');
});

// -- Wire Endpoint Volumes & Mutes --
stereoVolSlider.addEventListener('mousedown', () => { draggingSlider = stereoVolSlider; });
stereoVolSlider.addEventListener('input', () => {
  stereoVolText.textContent = `${stereoVolSlider.value}%`;
  api.audioCmd(`vol-stereo|${stereoVolSlider.value}`);
});
stereoVolSlider.addEventListener('change', () => { draggingSlider = null; });

stereoMuteBtn.addEventListener('click', () => {
  const next = !(currentState && currentState.stereoMute);
  api.audioCmd(`mute-stereo|${next ? '1' : '0'}`);
});

hfpOutVolSlider.addEventListener('mousedown', () => { draggingSlider = hfpOutVolSlider; });
hfpOutVolSlider.addEventListener('input', () => {
  hfpOutVolText.textContent = `${hfpOutVolSlider.value}%`;
  api.audioCmd(`vol-hfp-out|${hfpOutVolSlider.value}`);
});
hfpOutVolSlider.addEventListener('change', () => { draggingSlider = null; });

hfpOutMuteBtn.addEventListener('click', () => {
  const next = !(currentState && currentState.hfpOutMute);
  api.audioCmd(`mute-hfp-out|${next ? '1' : '0'}`);
});

micBoostSlider.addEventListener('mousedown', () => { draggingSlider = micBoostSlider; });
micBoostSlider.addEventListener('input', () => {
  micBoostText.textContent = `+${micBoostSlider.value}dB`;
  api.audioCmd(`mic-boost-db|${micBoostSlider.value}`);
});
micBoostSlider.addEventListener('change', () => { draggingSlider = null; });

hfpMicVolSlider.addEventListener('mousedown', () => { draggingSlider = hfpMicVolSlider; });
hfpMicVolSlider.addEventListener('input', () => {
  hfpMicVolText.textContent = `${hfpMicVolSlider.value}%`;
  api.audioCmd(`vol-hfp-mic|${hfpMicVolSlider.value}`);
});
hfpMicVolSlider.addEventListener('change', () => { draggingSlider = null; });

hfpMicMuteBtn.addEventListener('click', () => {
  const next = !(currentState && currentState.hfpMicMute);
  api.audioCmd(`mute-hfp-mic|${next ? '1' : '0'}`);
});

hfpMicBoostBtn.addEventListener('click', () => {
  micBoostSlider.value = 22;
  micBoostText.textContent = '+22dB';
  hfpMicVolSlider.value = 100;
  hfpMicVolText.textContent = '100%';
  api.audioCmd('mic-boost-db|22');
  api.audioCmd('vol-hfp-mic|100');
  api.audioCmd('mute-hfp-mic|0');
});

// -- Header & Window Controls --
btReconnectBtn.addEventListener('click', () => {
  api.audioCmd('bt-reconnect');
});
rfcommToggleBtn.addEventListener('click', () => {
  const next = !(currentState && currentState.rfcommEnabled);
  api.setRfcomm(next);
});

refreshBtn.addEventListener('click', () => {
  api.refreshSony();
});

trayBtn.addEventListener('click', () => api.hideToTray());
minBtn.addEventListener('click', () => api.minimize());
closeBtn.addEventListener('click', () => api.quit());
quitBtn.addEventListener('click', () => api.quit());

// -- Tab Switching & Battery Tracker (battery.json) --
tabAudioBtn.addEventListener('click', () => {
  tabAudioBtn.classList.add('active');
  tabBatteryBtn.classList.remove('active');
  paneAudio.classList.add('active');
  paneBattery.classList.remove('active');
});

tabBatteryBtn.addEventListener('click', () => {
  tabBatteryBtn.classList.add('active');
  tabAudioBtn.classList.remove('active');
  paneBattery.classList.add('active');
  paneAudio.classList.remove('active');
  renderBatteryLog(currentBatteryLog);
});

function play80Chime() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    [523.25, 659.25, 783.99, 1046.5].forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.value = freq;
      g.gain.setValueAtTime(0.15, ctx.currentTime + idx * 0.14);
      g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + idx * 0.14 + 0.25);
      osc.connect(g);
      g.connect(ctx.destination);
      osc.start(ctx.currentTime + idx * 0.14);
      osc.stop(ctx.currentTime + idx * 0.14 + 0.26);
    });
  } catch (_) {}
}

function todayKeyLocal() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function renderBatteryLog(log) {
  if (!log) return;
  currentBatteryLog = log;

  const livePct =
    currentState && currentState.battery >= 0
      ? currentState.battery
      : log.lastKnownPct >= 0
        ? log.lastKnownPct
        : 47;

  const inZone = livePct >= 25 && livePct <= 80;
  batZoneFill.style.width = `${Math.max(0, Math.min(100, livePct))}%`;
  batZoneFill.style.background =
    livePct <= 25 ? 'var(--accent)' : livePct > 80 ? 'var(--amber)' : 'var(--ok)';
  batZoneLabel.textContent =
    livePct <= 25
      ? `${livePct}% -- CHARGE NOW (Below 25% Floor)`
      : livePct >= 80
        ? `${livePct}% -- UNPLUG CHARGER (At/Above 80% Cap)`
        : `${livePct}% -- Optimal 25%-80% Sweet Spot`;
  batWindowStatus.textContent = inZone ? 'Status: Optimal 25%-80% Zone' : 'Status: Action Needed';

  batStatCurrent.textContent =
    currentState && currentState.sonyConnected && currentState.battery >= 0
      ? `${livePct}% (Live)`
      : `${livePct}% (Last Seen)`;

  if (livePct >= 80) {
    batStatTimeTo80.textContent = '0 min (At 80%+)';
  } else {
    const need = 80 - livePct;
    const mins = Math.round(need * (log.minsPerPct || 1.8));
    batStatTimeTo80.textContent = `~${mins} min (+${need}%)`;
  }

  const tk = todayKeyLocal();
  const todayRec = (log.daily && log.daily[tk]) || { depletedPct: 0, chargedPct: 0 };
  batStatToday.textContent = `-${todayRec.depletedPct || 0}% / +${todayRec.chargedPct || 0}%`;

  const eqCycles = ((log.totalChargedPct || 0) / 100).toFixed(2);
  batStatCycles.textContent = `${eqCycles} / ${log.ratedCycles || 500}`;

  if (chargeSourceSelect && log.chargeSource) {
    chargeSourceSelect.value = log.chargeSource;
    if (chargeSourceSelect._syncRetroDd) chargeSourceSelect._syncRetroDd();
  }
  if (autoPcUsbChk && typeof log.autoStartOnPcUsb === 'boolean') {
    autoPcUsbChk.checked = log.autoStartOnPcUsb;
  }

  // Daily table
  const dayKeys = Object.keys(log.daily || {}).sort().reverse();
  if (dayKeys.length === 0) {
    dailyBatteryTbody.innerHTML =
      '<tr><td colspan="5" style="color:var(--text-muted);">No daily records yet.</td></tr>';
  } else {
    let totalDep = 0;
    dailyBatteryTbody.innerHTML = dayKeys
      .map((k) => {
        const r = log.daily[k];
        totalDep += r.depletedPct || 0;
        return `<tr>
          <td><b>${r.date}</b></td>
          <td>${r.startPct}% -&gt; ${r.endPct}%</td>
          <td>${r.minPct}% / ${r.maxPct}%</td>
          <td style="color:var(--accent);">-${r.depletedPct || 0}%</td>
          <td style="color:var(--ok);">+${r.chargedPct || 0}% (${r.chargeCount || 0}x)</td>
        </tr>`;
      })
      .join('');
    const avgDep = Math.max(1, Math.round(totalDep / dayKeys.length));
    const daysPer55 = (55 / avgDep).toFixed(1);
    batAvgHint.textContent = `Avg: -${avgDep}%/day -> Charge every ~${daysPer55} days (25%->80%)`;
  }

  // Charge events table
  const events = Array.isArray(log.chargeEvents) ? log.chargeEvents.slice().reverse() : [];
  if (events.length === 0) {
    chargeEventsTbody.innerHTML =
      '<tr><td colspan="4" style="color:var(--text-muted);">No charge increases logged yet. Whenever WH-CH720N reconnects with a higher %, it logs here automatically.</td></tr>';
  } else {
    chargeEventsTbody.innerHTML = events
      .slice(0, 25)
      .map((ev) => {
        const shortTs = (ev.ts || '').replace('T', ' ').slice(0, 16);
        const srcTag = ev.source === 'pc-usb' ? ' [PC USB]' : ev.source === 'powerbank-22w' ? ' [22W PB]' : ev.source === 'wall-10w' ? ' [WALL]' : '';
        return `<tr>
          <td>${shortTs}${srcTag}</td>
          <td>${ev.fromPct}% -&gt; <b>${ev.toPct}%</b></td>
          <td style="color:var(--ok);">+${ev.addedPct}%</td>
          <td>+${ev.eqCycles} cyc</td>
        </tr>`;
      })
      .join('');
  }

  updateChargeTimerUi();
}

function updateChargeTimerUi() {
  if (!currentBatteryLog || !currentBatteryLog.chargeTimer || !currentBatteryLog.chargeTimer.active) {
    chargeTimerBadge.textContent = 'IDLE';
    chargeTimerBadge.className = 'ep-badge';
    return;
  }
  const ct = currentBatteryLog.chargeTimer;
  const now = Date.now();
  const totalMs = Math.max(1000, ct.targetAtMs - ct.startedAtMs);
  const elapsedMs = Math.max(0, now - ct.startedAtMs);
  const remMs = Math.max(0, ct.targetAtMs - now);
  const progress = Math.min(1, elapsedMs / totalMs);
  const estPct = Math.min(ct.targetPct, Math.round(ct.startPct + (ct.targetPct - ct.startPct) * progress));

  if (remMs <= 0) {
    chargeTimerBadge.textContent = `REACHED ${ct.targetPct}% -- UNPLUG NOW!`;
    chargeTimerBadge.className = 'ep-badge def-media';
    const srcName = ct.source === 'pc-usb' ? 'PC Motherboard USB port' : ct.source === 'powerbank-22w' ? '22.5W Power Bank' : 'Wall Charger';
    chargeTimerText.textContent = `Estimated battery has reached ${ct.targetPct}% on ${srcName}! Unplug your WH-CH720N now and power it on to sync exact % into battery.json.`;
    if (chimePlayedForTimer !== ct.startedAtMs) {
      chimePlayedForTimer = ct.startedAtMs;
      play80Chime();
    }
  } else {
    const remMin = Math.floor(remMs / 60000);
    const remSec = Math.floor((remMs % 60000) / 1000);
    const srcShort = ct.source === 'pc-usb' ? 'PC USB' : ct.source === 'powerbank-22w' ? '22W PB' : 'WALL';
    chargeTimerBadge.textContent = `${srcShort}: ~${estPct}% (${remMin}m ${remSec}s left)`;
    chargeTimerBadge.className = 'ep-badge def-comm';
    chargeTimerText.textContent = `[${srcShort}] Started at ${ct.startPct}% -> Target ${ct.targetPct}% | Est. Now: ~${estPct}% | Unplug in ${remMin}m ${String(remSec).padStart(2, '0')}s.`;
  }
}

setInterval(updateChargeTimerUi, 1000);

// -- Custom Retro Monospace Dropdown Enhancer --
function enhanceRetroSelect(selectEl) {
  if (!selectEl || selectEl._retroWrapped) return;
  selectEl._retroWrapped = true;
  selectEl.style.display = 'none';

  const wrap = document.createElement('div');
  wrap.className = 'retro-dd-wrap';
  selectEl.parentNode.insertBefore(wrap, selectEl);
  wrap.appendChild(selectEl);

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'retro-dd-btn';
  const lblSpan = document.createElement('span');
  const arrowSpan = document.createElement('span');
  arrowSpan.className = 'retro-dd-arrow';
  arrowSpan.textContent = 'v';
  btn.appendChild(lblSpan);
  btn.appendChild(arrowSpan);

  const menu = document.createElement('div');
  menu.className = 'retro-dd-menu';

  wrap.appendChild(btn);
  wrap.appendChild(menu);

  function syncUi() {
    const opts = Array.from(selectEl.options);
    const selOpt = opts.find((o) => o.value === selectEl.value) || opts[0];
    lblSpan.textContent = selOpt ? selOpt.textContent : '--';
    menu.innerHTML = '';
    opts.forEach((o) => {
      const item = document.createElement('div');
      item.className = 'retro-dd-item' + (o.value === selectEl.value ? ' selected' : '');
      item.textContent = o.textContent;
      item.addEventListener('click', (e) => {
        e.stopPropagation();
        selectEl.value = o.value;
        wrap.classList.remove('open');
        syncUi();
        selectEl.dispatchEvent(new Event('change'));
      });
      menu.appendChild(item);
    });
  }

  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    const wasOpen = wrap.classList.contains('open');
    document.querySelectorAll('.retro-dd-wrap.open').forEach((w) => w.classList.remove('open'));
    if (!wasOpen) {
      syncUi();
      wrap.classList.add('open');
    }
  });

  selectEl._syncRetroDd = syncUi;
  syncUi();
}

document.addEventListener('click', () => {
  document.querySelectorAll('.retro-dd-wrap.open').forEach((w) => w.classList.remove('open'));
});

enhanceRetroSelect(extMicSelect);
enhanceRetroSelect(chargeSourceSelect);

chargeSourceSelect.addEventListener('change', () => {
  api.setChargeSource(chargeSourceSelect.value, autoPcUsbChk.checked);
});

autoPcUsbChk.addEventListener('change', () => {
  api.setChargeSource(chargeSourceSelect.value, autoPcUsbChk.checked);
});

startPcUsb80Btn.addEventListener('click', () => {
  chargeSourceSelect.value = 'pc-usb';
  if (chargeSourceSelect._syncRetroDd) chargeSourceSelect._syncRetroDd();
  api.startChargeTimer(80, 'pc-usb');
  lastEventText.textContent = 'PC Motherboard USB 80% Charge Timer started (5V 0.5A)';
});

startTimer80Btn.addEventListener('click', () => {
  api.startChargeTimer(80, chargeSourceSelect.value);
});

stopTimerBtn.addEventListener('click', () => {
  api.stopChargeTimer();
});

exportDiscordBtn.addEventListener('click', async () => {
  exportDiscordBtn.disabled = true;
  exportDiscordBtn.textContent = 'SENDING...';
  lastEventText.textContent = 'Uploading battery.json to Discord webhook...';
  const res = await api.exportBatteryDiscord();
  exportDiscordBtn.disabled = false;
  exportDiscordBtn.textContent = 'EXPORT TO DISCORD';
  if (res && res.ok) {
    lastEventText.textContent = 'Uploaded battery.json to Discord channel OK!';
  } else {
    lastEventText.textContent = `Discord export failed: ${(res && res.error) || 'Unknown error'}`;
  }
});

exportBatBtn.addEventListener('click', async () => {
  const res = await api.exportBatteryJson();
  if (res && res.ok) {
    lastEventText.textContent = `Exported battery.json -> ${res.filePath}`;
  }
});

importBatBtn.addEventListener('click', async () => {
  const res = await api.importBatteryJson();
  if (res && res.ok) {
    lastEventText.textContent = `Imported battery.json <- ${res.filePath}`;
  }
});

api.onState((st) => {
  renderState(st);
  if (currentBatteryLog) renderBatteryLog(currentBatteryLog);
});
api.onBatteryLog(renderBatteryLog);
api.getState().then(renderState);
api.getBatteryLog().then(renderBatteryLog);
