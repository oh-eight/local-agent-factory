// The workflow as a three.js scene: a ring of particles with eight stage
// nodes and a bead that runs build -> review, bounces back on a fail, and only
// goes on to the risk check, the security review and mq on a pass.
import * as THREE from 'https://cdn.jsdelivr.net/npm/three@0.160.0/build/three.module.js';

export const STAGES = ['blueprint', 'cut-list', 'build', 'review', 'risk', 'security', 'mq', 'main'];

export function mountLoop(canvas, opts = {}) {
  const accent = new THREE.Color(opts.accent || '#A24BF5');
  const second = new THREE.Color(opts.second || '#C49BFF');
  const withToken = opts.token !== false;
  const onStage = opts.onStage || (() => {});
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;

  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(38, 1, 0.1, 100);
  camera.position.set(0, 0, opts.distance || 11);

  const world = new THREE.Group();
  world.rotation.x = opts.tilt ?? 1.08;
  world.rotation.z = -0.25;
  scene.add(world);

  const R = 3.2;
  // Dust ring
  const N = opts.particles || 2200;
  const pos = new Float32Array(N * 3), col = new Float32Array(N * 3), seed = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    const a = Math.random() * Math.PI * 2;
    const spread = (Math.random() ** 2) * (Math.random() < 0.5 ? -1 : 1);
    const r = R + spread * 0.9;
    pos[i * 3] = Math.cos(a) * r;
    pos[i * 3 + 1] = Math.sin(a) * r;
    pos[i * 3 + 2] = (Math.random() - 0.5) * 0.5 * (1 - Math.abs(spread));
    const c = accent.clone().lerp(second, Math.random() * 0.6).multiplyScalar(0.35 + Math.random() * 0.65);
    col.set([c.r, c.g, c.b], i * 3);
    seed[i] = Math.random() * 6.28;
  }
  const dustGeo = new THREE.BufferGeometry();
  dustGeo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  dustGeo.setAttribute('color', new THREE.BufferAttribute(col, 3));
  const dot = makeDot();
  const dust = new THREE.Points(dustGeo, new THREE.PointsMaterial({
    size: opts.dust || 0.085, map: dot, vertexColors: true, transparent: true, depthWrite: false,
    blending: THREE.AdditiveBlending, opacity: 0.9,
  }));
  world.add(dust);

  // Far stars
  const S = 600, sp = new Float32Array(S * 3);
  for (let i = 0; i < S; i++) sp.set([(Math.random() - 0.5) * 40, (Math.random() - 0.5) * 24, -8 - Math.random() * 20], i * 3);
  const starGeo = new THREE.BufferGeometry();
  starGeo.setAttribute('position', new THREE.BufferAttribute(sp, 3));
  scene.add(new THREE.Points(starGeo, new THREE.PointsMaterial({ size: 0.06, map: dot, color: 0x8b7aa8, transparent: true, opacity: 0.5, depthWrite: false })));

  // Stage nodes
  const nodes = STAGES.map((_, i) => {
    const a = angleOf(i);
    const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: dot, color: 0xffffff, transparent: true, opacity: 0.55, depthWrite: false, blending: THREE.AdditiveBlending }));
    s.position.set(Math.cos(a) * R, Math.sin(a) * R, 0);
    s.scale.setScalar(0.32);
    world.add(s);
    return s;
  });

  // Optional HTML labels that follow the nodes.
  const labels = opts.labels ? STAGES.map((name) => {
    const el = document.createElement('span');
    el.className = 'node-label'; el.textContent = name;
    opts.labels.appendChild(el);
    return el;
  }) : [];
  const proj = new THREE.Vector3();
  function placeLabels(at) {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    labels.forEach((el, i) => {
      nodes[i].getWorldPosition(proj).project(camera);
      el.style.transform = `translate(${(proj.x * 0.5 + 0.5) * w}px, ${(-proj.y * 0.5 + 0.5) * h}px)`;
      el.classList.toggle('on', i === at);
    });
  }

  // Token and its trail
  const token = new THREE.Sprite(new THREE.SpriteMaterial({ map: dot, color: 0xffffff, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending }));
  token.scale.setScalar(0.7);
  const glow = new THREE.Sprite(new THREE.SpriteMaterial({ map: dot, color: accent, transparent: true, opacity: 0.6, depthWrite: false, blending: THREE.AdditiveBlending }));
  glow.scale.setScalar(1.5);
  token.add(glow);
  const T = 60, trailPos = new Float32Array(T * 3);
  const trailGeo = new THREE.BufferGeometry();
  trailGeo.setAttribute('position', new THREE.BufferAttribute(trailPos, 3));
  const trail = new THREE.Line(trailGeo, new THREE.LineBasicMaterial({ color: accent, transparent: true, opacity: 0.7, blending: THREE.AdditiveBlending }));
  // Bounce chord, review -> build
  const chordGeo = new THREE.BufferGeometry();
  chordGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(3 * 32), 3));
  const chord = new THREE.Line(chordGeo, new THREE.LineBasicMaterial({ color: 0xE8256E, transparent: true, opacity: 0, blending: THREE.AdditiveBlending }));
  if (withToken) { world.add(token, trail, chord); }

  // Script: round 1 bounces, round 2 passes, the risk check says high.
  // Each step: from stage index, to stage index, duration (s), what to say.
  const BACK = [3, 2];
  const script = [
    { from: 0, to: 1, d: 1.4, say: ['cut-list', 0, '—'] },
    { from: 1, to: 2, d: 1.4, say: ['build', 0, '—'] },
    { from: 2, to: 3, d: 1.4, say: ['review', 0, '—'] },
    { hold: 1.2, say: ['review', 0, 'fail'], at: 3 },
    { back: true, d: 1.3, say: ['build', 1, 'bounced'] },
    { from: 2, to: 3, d: 1.2, say: ['review', 1, '—'] },
    { hold: 1.0, say: ['review', 1, 'pass'], at: 3 },
    { from: 3, to: 4, d: 0.9, say: ['risk', 1, 'high'] },
    { from: 4, to: 5, d: 1.0, say: ['security', 1, 'no blocker'] },
    { from: 5, to: 6, d: 1.0, say: ['mq run', 1, 'verify green'] },
    { from: 6, to: 7, d: 1.0, say: ['merged', 1, 'main advanced'] },
    { hold: 2.2, say: ['merged', 1, 'main advanced'], at: 7 },
    { from: 7, to: 0, d: 1.4, say: ['blueprint', 0, '—'] },
  ];
  let step = 0, t0 = 0, lastSaid = null, running = true, visible = true;
  const tmp = new THREE.Vector3();
  for (let i = 0; i < T; i++) trailPos.set([0, R, 0], i * 3);

  function angleOf(i) { return Math.PI / 2 - (i / STAGES.length) * Math.PI * 2; }
  function ring(a, out) { return out.set(Math.cos(a) * R, Math.sin(a) * R, 0); }
  function ease(x) { return x < 0.5 ? 4 * x * x * x : 1 - (-2 * x + 2) ** 3 / 2; }

  function place(now) {
    const s = script[step];
    let k = (now - t0) / (s.d || s.hold);
    if (k >= 1) {
      step = (step + 1) % script.length; t0 = now; k = 0;
      if (step === 0) for (let i = 0; i < T; i++) trailPos.set([token.position.x, token.position.y, 0], i * 3);
      return place(now);
    }
    const cur = script[step];
    if (lastSaid !== step) { lastSaid = step; onStage(...cur.say); }
    chord.material.opacity = Math.max(0, chord.material.opacity - 0.02);
    if (cur.hold) {
      ring(angleOf(cur.at), token.position);
      token.scale.setScalar(0.7 + Math.sin(k * Math.PI * 4) * 0.12);
      return;
    }
    token.scale.setScalar(0.7);
    if (cur.back) {
      // Arc through the inside of the ring from review back to build.
      const a = ring(angleOf(BACK[0]), new THREE.Vector3()), b = ring(angleOf(BACK[1]), new THREE.Vector3());
      const mid = a.clone().add(b).multiplyScalar(-0.15);
      const e = ease(k);
      bez(a, mid, b, e, token.position);
      const arr = chordGeo.attributes.position.array;
      for (let i = 0; i < 32; i++) { bez(a, mid, b, i / 31, tmp); arr.set([tmp.x, tmp.y, tmp.z], i * 3); }
      chordGeo.attributes.position.needsUpdate = true;
      chord.material.opacity = 0.9;
      return;
    }
    const a0 = angleOf(cur.from), a1 = angleOf(cur.to);
    let da = a1 - a0; if (da > 0) da -= Math.PI * 2;
    ring(a0 + da * ease(k), token.position);
  }
  function bez(a, m, b, t, out) {
    const u = 1 - t;
    return out.set(u * u * a.x + 2 * u * t * m.x + t * t * b.x, u * u * a.y + 2 * u * t * m.y + t * t * b.y, 0.6 * Math.sin(t * Math.PI));
  }

  function resize() {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.position.z = (opts.distance || 11) * Math.max(1, 1.25 / camera.aspect);
    // Leave room for copy on the left when the canvas is wide.
    world.position.x = opts.offset && camera.aspect > 1.15 ? opts.offset * Math.min(1, (camera.aspect - 1.15) * 2) : 0;
    camera.updateProjectionMatrix();
  }
  const ro = new ResizeObserver(() => { resize(); if (reduced) { renderer.render(scene, camera); placeLabels(7); } }); ro.observe(canvas); resize();
  const io = new IntersectionObserver(([e]) => { visible = e.isIntersecting; }); io.observe(canvas);

  const clock = new THREE.Clock();
  function frame() {
    requestAnimationFrame(frame);
    if (!visible || !running) return;
    const now = clock.getElapsedTime();
    world.rotation.z = -0.25 + Math.sin(now * 0.08) * 0.12;
    dust.rotation.z = -now * 0.02;
    if (withToken) {
      place(now);
      trailPos.copyWithin(3, 0, (T - 1) * 3);
      trailPos.set([token.position.x, token.position.y, token.position.z], 0);
      trailGeo.attributes.position.needsUpdate = true;
      const at = STAGES.findIndex((_, i) => ring(angleOf(i), tmp).distanceTo(token.position) < 0.35);
      nodes.forEach((n, i) => { n.material.opacity += ((i === at ? 1 : 0.45) - n.material.opacity) * 0.15; n.scale.setScalar(i === at ? 0.55 : 0.32); });
      placeLabels(at);
    }
    renderer.render(scene, camera);
  }
  if (reduced) {
    if (withToken) { ring(angleOf(7), token.position); onStage('merged', 1, 'main advanced'); }
    renderer.render(scene, camera);
    placeLabels(7);
    requestAnimationFrame(() => renderer.render(scene, camera));
  } else {
    frame();
  }

  return {
    pause() { running = false; }, play() { running = true; },
    setAccent(hex) { accent.set(hex); glow.material.color.set(hex); trail.material.color.set(hex); },
    renderer,
  };
}

function makeDot() {
  const c = document.createElement('canvas'); c.width = c.height = 64;
  const g = c.getContext('2d');
  const grd = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  grd.addColorStop(0, 'rgba(255,255,255,1)');
  grd.addColorStop(0.25, 'rgba(255,255,255,.65)');
  grd.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = grd; g.fillRect(0, 0, 64, 64);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace;
  return t;
}
