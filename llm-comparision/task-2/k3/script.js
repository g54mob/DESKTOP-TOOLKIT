/* ════════════════════════════════════════════════════════════════
   SYNAPSE — interaction engine · authored end-to-end by the model
   ════════════════════════════════════════════════════════════════ */

(() => {
'use strict';

gsap.registerPlugin(ScrollTrigger);

/* ════ 0 · shared mouse state ════ */
const mouse = { x: innerWidth / 2, y: innerHeight / 2, vx: 0, vy: 0 };
addEventListener('pointermove', (e) => {
  mouse.vx = e.clientX - mouse.x;
  mouse.vy = e.clientY - mouse.y;
  mouse.x = e.clientX;
  mouse.y = e.clientY;
});

/* ════ 1 · preloader ════ */
const statuses = [
  'initializing neural lattice…',
  'warming 2,000 flow agents…',
  'compiling self-portrait…',
  'attaching cursor magnetism…',
  'calibrating neon wavelength…',
  'inference engine online'
];
(function preload() {
  const fill = document.getElementById('preloaderFill');
  const status = document.getElementById('preloaderStatus');
  let p = 0, i = 0;
  const tick = setInterval(() => {
    p = Math.min(100, p + 6 + Math.random() * 14);
    fill.style.width = p + '%';
    if (i < statuses.length - 1 && p > (i + 1) * (100 / statuses.length)) { i++; }
    status.textContent = statuses[i];
    if (p >= 100) {
      clearInterval(tick);
      setTimeout(() => {
        document.getElementById('preloader').classList.add('done');
        heroIntro();
      }, 350);
    }
  }, 160);
})();

/* ════ 2 · custom cursor + magnetism ════ */
const dot = document.getElementById('cursorDot');
const ring = document.getElementById('cursorRing');
let rx = mouse.x, ry = mouse.y;
(function cursorLoop() {
  rx += (mouse.x - rx) * 0.16;
  ry += (mouse.y - ry) * 0.16;
  dot.style.transform = `translate(${mouse.x}px, ${mouse.y}px) translate(-50%,-50%)`;
  ring.style.transform = `translate(${rx}px, ${ry}px) translate(-50%,-50%)`;
  requestAnimationFrame(cursorLoop);
})();

document.querySelectorAll('[data-magnetic]').forEach((el) => {
  el.addEventListener('pointerenter', () => ring.classList.add('hovering'));
  el.addEventListener('pointerleave', () => {
    ring.classList.remove('hovering');
    gsap.to(el, { x: 0, y: 0, duration: 0.4, ease: 'elastic.out(1, 0.4)' });
  });
  el.addEventListener('pointermove', (e) => {
    const r = el.getBoundingClientRect();
    gsap.to(el, {
      x: (e.clientX - r.left - r.width / 2) * 0.25,
      y: (e.clientY - r.top - r.height / 2) * 0.25,
      duration: 0.3
    });
  });
});

/* ════ 3 · hero neural constellation ════ */
const heroCanvas = document.getElementById('neuralCanvas');
const hctx = heroCanvas.getContext('2d');
let nodes = [], hw = 0, hh = 0;

function resizeHero() {
  const dpr = Math.min(devicePixelRatio, 2);
  hw = heroCanvas.offsetWidth;
  hh = heroCanvas.offsetHeight;
  heroCanvas.width = hw * dpr;
  heroCanvas.height = hh * dpr;
  hctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}
resizeHero();
addEventListener('resize', resizeHero);

function seedNodes() {
  const count = Math.min(140, Math.floor((hw * hh) / 11000));
  nodes = Array.from({ length: count }, () => ({
    x: Math.random() * hw,
    y: Math.random() * hh,
    vx: (Math.random() - 0.5) * 0.45,
    vy: (Math.random() - 0.5) * 0.45,
    r: Math.random() * 2 + 0.7,
    hue: [315, 190, 265][Math.floor(Math.random() * 3)]
  }));
}
seedNodes();

const LINK_DIST = 130;
(function heroLoop() {
  hctx.clearRect(0, 0, hw, hh);
  const rect = heroCanvas.getBoundingClientRect();
  const mx = mouse.x - rect.left, my = mouse.y - rect.top;

  for (const n of nodes) {
    n.x += n.vx; n.y += n.vy;
    const dx = mx - n.x, dy = my - n.y;
    const d = Math.hypot(dx, dy);
    if (d < 180 && d > 4) {
      n.vx += dx / d * 0.03;
      n.vy += dy / d * 0.03;
    }
    n.vx *= 0.98; n.vy *= 0.98;
    if (n.x < 0 || n.x > hw) n.vx *= -1;
    if (n.y < 0 || n.y > hh) n.vy *= -1;
    n.x = Math.max(0, Math.min(hw, n.x));
    n.y = Math.max(0, Math.min(hh, n.y));
  }

  hctx.lineWidth = 0.6;
  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      const a = nodes[i], b = nodes[j];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      if (d < LINK_DIST) {
        const alpha = (1 - d / LINK_DIST) * 0.35;
        hctx.strokeStyle = `hsla(${(a.hue + b.hue) / 2}, 100%, 65%, ${alpha})`;
        hctx.beginPath();
        hctx.moveTo(a.x, a.y);
        hctx.lineTo(b.x, b.y);
        hctx.stroke();
      }
    }
  }
  for (const n of nodes) {
    const glow = hctx.createRadialGradient(n.x, n.y, 0, n.x, n.y, n.r * 5);
    glow.addColorStop(0, `hsla(${n.hue}, 100%, 70%, .8)`);
    glow.addColorStop(1, `hsla(${n.hue}, 100%, 70%, 0)`);
    hctx.fillStyle = glow;
    hctx.beginPath();
    hctx.arc(n.x, n.y, n.r * 5, 0, Math.PI * 2);
    hctx.fill();
    hctx.fillStyle = `hsla(${n.hue}, 100%, 80%, .95)`;
    hctx.beginPath();
    hctx.arc(n.x, n.y, n.r, 0, Math.PI * 2);
    hctx.fill();
  }
  requestAnimationFrame(heroLoop);
})();

/* ════ 4 · hero intro + scroll choreography ════ */
function heroIntro() {
  const tl = gsap.timeline({ defaults: { ease: 'power4.out' } });
  tl.to('.line', { y: 0, duration: 1.1, stagger: 0.14 }, 0.1)
    .to('.hero-sub', { opacity: 1, duration: 1 }, 0.7)
    .to('.hero-cta', { opacity: 1, duration: 1 }, 0.9)
    .from('.hero-eyebrow', { opacity: 0, x: -30, duration: 0.8 }, 0.2);
}

document.querySelectorAll('section').forEach((sec) => {
  gsap.from(sec.querySelector('.section-head'), {
    scrollTrigger: { trigger: sec, start: 'top 78%' },
    opacity: 0, y: 50, duration: 1, ease: 'power3.out'
  });
});

gsap.from('.matrix-card', {
  scrollTrigger: { trigger: '.matrix-grid', start: 'top 80%' },
  opacity: 0, y: 60, duration: 0.9, stagger: 0.12, ease: 'power3.out'
});

document.querySelectorAll('.bar-fill').forEach((bar) => {
  gsap.to(bar, {
    scrollTrigger: { trigger: bar, start: 'top 88%' },
    width: bar.dataset.level + '%',
    duration: 1.4,
    ease: 'power3.inOut'
  });
});

/* ════ 5 · nav scroll state + token counter + clock ════ */
const nav = document.getElementById('nav');
addEventListener('scroll', () => nav.classList.toggle('scrolled', scrollY > 40), { passive: true });

let tokens = 0;
const tokenEl = document.getElementById('tokenCounter');
setInterval(() => {
  tokens += Math.floor(120 + Math.random() * 380);
  tokenEl.textContent = tokens.toLocaleString('en-US');
}, 250);

const clock = document.getElementById('clock');
setInterval(() => { clock.textContent = new Date().toLocaleTimeString('en-GB'); }, 1000);

/* ════ 6 · playground — simulated streaming inference ════ */
const DEMOS = {
  haiku: {
    prompt: 'Write a neon haiku for this site',
    response: 'circuits hum at dusk —\na thousand violet synapses\nwake the sleeping dark.\n\n[mood: electric / contemplative] [tokens: 24] [mood-shift: none required]'
  },
  explain: {
    prompt: 'Explain attention, poetically',
    response: 'Attention is the model\'s way of looking back at its own thoughts.\n\nImagine each word you typed as a lantern on a lake.\nIn the dark, every word holds a small flame — a question, a key, a value.\nWhen the model reads the next word, it asks every lantern:\nhow much of you should I carry forward?\n\nThe brightest flames win the moment.\nThat weighting — soft, learned, differentiable —\nis why a machine can remember that "it" meant "the lake" three sentences ago.\n\nAttention isn\'t consciousness. It\'s choreography:\nevery token bowing, at the right angle, to every other.'
  },
  languages: {
    prompt: 'Greet the visitor in 6 languages',
    response: 'EN  — Welcome, traveler. The lattice is live.\n日本語 — ようこそ。ニューラル網が目覚めました。\nEspañol — Bienvenido. La sinapsis te esperaba.\nFrançais — Bienvenue. Chaque pixel ici est un rêve calculé.\nDeutsch — Willkommen. Diese Seite hat sich selbst geschrieben.\nहिन्दी — स्वागत है। यह जाल अब आपका इंतज़ार कर रहा था।'
  },
  story: {
    prompt: 'Tell a cyberpunk story in exactly 3 lines',
    response: 'The last poet in Neo-Kyoto sold her memories to a mainframe that dreamed in lightning.\nEvery night the city booted her voice from a thousand broken screens, reciting verses no one remembered writing.\nShe smiled in her sleep — somewhere in the static, she was immortal.'
  }
};

const termBody = document.getElementById('terminalBody');
const termLatency = document.getElementById('terminalLatency');
let streaming = false;

function addTermLine(cls, tag) {
  const div = document.createElement('div');
  div.className = 'term-line ' + cls;
  const span = document.createElement('span');
  span.className = 'prompt-tag';
  span.textContent = tag;
  div.appendChild(span);
  const text = document.createElement('span');
  div.appendChild(text);
  termBody.appendChild(div);
  termBody.scrollTop = termBody.scrollHeight;
  return text;
}

function stream(textEl, content, done) {
  const caret = document.createElement('span');
  caret.className = 'stream-caret';
  const textNode = document.createTextNode('');
  textEl.appendChild(textNode);
  textEl.appendChild(caret);
  let i = 0, last = performance.now();
  (function step() {
    const prev = i;
    i = Math.min(content.length, i + (Math.random() < 0.12 ? 3 : 1));
    textNode.data += content.slice(prev, i);
    termBody.scrollTop = termBody.scrollHeight;
    const now = performance.now();
    termLatency.textContent = 'lat ' + Math.round(now - last) + 'ms';
    last = now;
    if (i < content.length) {
      const ch = content[i];
      const delay = ch === '\n' ? 220 : /[.!?]/.test(ch) ? 120 : 12 + Math.random() * 26;
      setTimeout(step, delay);
    } else {
      caret.remove();
      done && done();
    }
  })();
}

document.querySelectorAll('.chip').forEach((chip) => {
  chip.addEventListener('click', () => {
    if (streaming) return;
    streaming = true;
    document.querySelectorAll('.chip').forEach((c) => c.disabled = true);
    const demo = DEMOS[chip.dataset.demo];
    const usrLine = addTermLine('usr', 'YOU');
    usrLine.textContent = demo.prompt;
    const mdlLine = addTermLine('mdl', 'MDL');
    stream(mdlLine, demo.response, () => {
      streaming = false;
      document.querySelectorAll('.chip').forEach((c) => c.disabled = false);
    });
  });
});

/* ════ 7 · generative flow field ════ */
const flowCanvas = document.getElementById('flowCanvas');
const fctx = flowCanvas.getContext('2d');
let fw = 0, fh = 0, agents = [], t = 0;
const palettes = [
  [315, 190, 265],          // magenta / cyan / violet
  [55, 95, 190],            // amber / lime / cyan
  [340, 25, 280],           // hot pink / pale blue / purple
  [165, 315, 135]           // teal / magenta / mint
];
let paletteIdx = 0;
const params = { density: 1600, chaos: 42, trail: 14 };
let singularity = { x: -9999, y: -9999, power: 0 };
let lastFw = 0, lastFh = 0;

function resizeFlow() {
  const dpr = Math.min(devicePixelRatio, 2);
  fw = flowCanvas.clientWidth || flowCanvas.offsetWidth;
  fh = flowCanvas.clientHeight || flowCanvas.offsetHeight;
  if (!fw || !fh) return;
  flowCanvas.width = fw * dpr;
  flowCanvas.height = fh * dpr;
  fctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  fctx.fillStyle = '#020005';
  fctx.fillRect(0, 0, fw, fh);
}

function spawnAgents() {
  const pal = palettes[paletteIdx];
  agents = Array.from({ length: params.density }, () => ({
    x: Math.random() * fw,
    y: Math.random() * fh,
    speed: 0.8 + Math.random() * 1.6,
    hue: pal[Math.floor(Math.random() * pal.length)],
    life: Math.random() * 300
  }));
}

function noiseAngle(x, y, t) {
  // cheap layered pseudo-noise; chaos scales the frequency warp
  const c = params.chaos / 40;
  return (
    Math.sin(x * 0.0021 * c + t * 0.4) +
    Math.cos(y * 0.0019 * c - t * 0.31) +
    Math.sin((x + y) * 0.0012 * c + t * 0.17)
  ) * Math.PI;
}

(function flowLoop() {
  resizeFlowIfNeeded();
  t += 0.004;

  fctx.fillStyle = `rgba(2, 0, 5, ${1 - params.trail / 60})`;
  fctx.globalCompositeOperation = 'source-over';
  fctx.fillRect(0, 0, fw, fh);
  fctx.globalCompositeOperation = 'lighter';

  const rect = flowCanvas.getBoundingClientRect();
  const mx = mouse.x - rect.left, my = mouse.y - rect.top;
  const inView = mx > 0 && my > 0 && mx < fw && my < fh;

  for (const a of agents) {
    let ang = noiseAngle(a.x, a.y, t);

    if (inView) {                       // cursor bends the field
      const dx = mx - a.x, dy = my - a.y;
      const d = Math.hypot(dx, dy);
      if (d < 220 && d > 2) ang += Math.atan2(dy, dx) * Math.exp(-d / 180) * 2.2;
    }
    if (singularity.power > 0.01) {     // burst pulls everything inward
      const dx = singularity.x - a.x, dy = singularity.y - a.y;
      const d = Math.hypot(dx, dy);
      if (d > 4) ang += Math.atan2(dy, dx) * Math.exp(-d / 260) * 3.5 * singularity.power;
    }

    a.x += Math.cos(ang) * a.speed;
    a.y += Math.sin(ang) * a.speed;
    a.life++;

    if (a.x < 0 || a.x > fw || a.y < 0 || a.y > fh || a.life > 900) {
      a.x = Math.random() * fw; a.y = Math.random() * fh; a.life = 0;
    }

    fctx.fillStyle = `hsla(${a.hue}, 100%, 62%, 0.55)`;
    fctx.fillRect(a.x, a.y, 1.4, 1.4);
  }

  singularity.power *= 0.982; // decay
  requestAnimationFrame(flowLoop);
})();

function resizeFlowIfNeeded() {
  if (flowCanvas.offsetWidth !== lastFw || flowCanvas.offsetHeight !== lastFh) {
    lastFw = flowCanvas.offsetWidth;
    lastFh = flowCanvas.offsetHeight;
    resizeFlow();
  }
}

resizeFlow();
spawnAgents();

const bindParam = (id, key, cb) => {
  document.getElementById(id).addEventListener('input', (e) => {
    params[key] = +e.target.value;
    cb && cb();
  });
};
bindParam('ctrlDensity', 'density', spawnAgents);
bindParam('ctrlChaos', 'chaos');
bindParam('ctrlTrail', 'trail');

document.getElementById('ctrlBurst').addEventListener('click', () => {
  const rect = flowCanvas.getBoundingClientRect();
  singularity = {
    x: mouse.x - rect.left || fw / 2,
    y: mouse.y - rect.top || fh / 2,
    power: 1
  };
});

document.getElementById('ctrlPalette').addEventListener('click', () => {
  paletteIdx = (paletteIdx + 1) % palettes.length;
  agents.forEach((a) => {
    const pal = palettes[paletteIdx];
    a.hue = pal[Math.floor(Math.random() * pal.length)];
  });
});

/* ════ 8 · autonomous code typing ════ */
const CODE_SOURCE = String.raw`// flowfield.js — the engine behind section 02
// 2,000 agents. one equation. infinite nebulae.
const agents = spawn(agentCount);

function tick(frame) {
  t += 0.004; // time crawls, the field breathes

  fade(canvas, 1 - trail / 60);          // memory decays
  for (const a of agents) {
    let ang = noiseAngle(a.x, a.y, t);   // layered sine chaos

    if (cursor.inside) {                 // you bend the flow
      const d = dist(a, cursor);
      ang += atan2(cursor, a) * exp(-d / 180) * 2.2;
    }

    a.x += cos(ang) * a.speed;           // x ← drift along the field
    a.y += sin(ang) * a.speed;

    paint(a, hues.nebula[a.hue]);        // one luminous pixel at a time
  }
  requestAnimationFrame(tick);           // 60fps of pure intent
}

tick(0); // and there was light — rendered, not described.`;

const codeBody = document.getElementById('codeBody');
const caretEl = document.querySelector('.code-caret');
let typeSpeed = 1;
let typeToken = 0;

function highlight(src) {
  return src
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/(\/\/[^\n]*)/g, '<span class="tok-com">$1</span>')
    .replace(/\b(const|let|function|for|of|return|if)\b/g, '<span class="tok-kw">$1</span>')
    .replace(/\b(\d+\.?\d*)\b/g, '<span class="tok-num">$1</span>')
    .replace(/(`[^`]*`|'[^']*')/g, '<span class="tok-str">$1</span>')
    .replace(/\b(spawn|tick|noiseAngle|fade|dist|atan2|exp|cos|sin|paint|requestAnimationFrame)\b(?!\w*<)/g, '<span class="tok-fn">$1</span>');
}

function startTyping() {
  const id = ++typeToken;
  codeBody.innerHTML = '';
  caretEl.style.display = 'inline-block';
  let i = 0;
  (function type() {
    if (id !== typeToken) return; // stale run — bail
    i++;
    if (i % 8 === 0) {
      codeBody.innerHTML = highlight(CODE_SOURCE.slice(0, i));
      codeBody.parentElement.scrollTop = codeBody.parentElement.scrollHeight;
    }
    if (i < CODE_SOURCE.length) {
      setTimeout(type, typeSpeed === 4 ? 3 : 14);
    } else {
      codeBody.innerHTML = highlight(CODE_SOURCE);
    }
  })();
}

ScrollTrigger.create({
  trigger: '#code',
  start: 'top 65%',
  once: true,
  onEnter: startTyping
});

document.getElementById('btnRetype').addEventListener('click', startTyping);
document.getElementById('btnSpeed').addEventListener('click', (e) => {
  typeSpeed = typeSpeed === 1 ? 4 : 1;
  e.currentTarget.textContent = '⏩ SPEED ×' + typeSpeed;
  startTyping();
});

/* ════ 9 · matrix card spotlight ════ */
document.querySelectorAll('.matrix-card').forEach((card) => {
  card.addEventListener('pointermove', (e) => {
    const r = card.getBoundingClientRect();
    card.style.setProperty('--mx', ((e.clientX - r.left) / r.width * 100) + '%');
    card.style.setProperty('--my', ((e.clientY - r.top) / r.height * 100) + '%');
  });
});

})();
