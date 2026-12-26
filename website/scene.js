// A night road seen from above the asphalt. Two streams of light, one per
// network, run side by side and become one road as the visitor scrolls.
(() => {
  const canvas = document.getElementById('scene');
  const ctx = canvas.getContext('2d', { alpha: false });
  const steps = document.getElementById('steps');
  const button = document.getElementById('motion');
  const calm = matchMedia('(prefers-reduced-motion: reduce)');
  const HORIZON = 0.64;
  const FAR = 60;
  let width, height, unit, backdrop;
  let merge = 0;
  let paused = calm.matches;
  let last = 0;

  let seed = 7;
  const random = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;

  const streaks = Array.from({ length: 340 }, (_, i) => ({
    side: i % 2 ? 1 : -1,
    lane: (random() - 0.5) * 2,
    height: random() ** 3 * 0.5,
    z: random() * FAR,
    speed: 9 + random() * 13,
    length: 1.5 + random() * 5,
    power: 0.35 + random() * 0.65,
  }));

  // Sky, glow and skyline never change, so they are painted once per size.
  function paintBackdrop() {
    backdrop = document.createElement('canvas');
    backdrop.width = width;
    backdrop.height = height;
    const c = backdrop.getContext('2d');
    const y = height * HORIZON;
    const sky = c.createLinearGradient(0, 0, 0, y);
    sky.addColorStop(0, '#030303');
    sky.addColorStop(0.65, '#0d0d0d');
    sky.addColorStop(1, '#2b2624');
    c.fillStyle = sky;
    c.fillRect(0, 0, width, y);
    const glow = c.createRadialGradient(width / 2, y, 0, width / 2, y, Math.max(width, height) * 0.5);
    glow.addColorStop(0, 'rgba(255,110,60,.50)');
    glow.addColorStop(0.25, 'rgba(255,80,35,.17)');
    glow.addColorStop(1, 'rgba(255,60,20,0)');
    c.fillStyle = glow;
    c.fillRect(0, 0, width, height);

    seed = 42;
    for (const [shade, tall, wide] of [['#1c1816', 0.17, 0.03], ['#0a0909', 0.11, 0.045]]) {
      for (let x = -20; x < width; ) {
        const w = unit * wide * (0.5 + random());
        const edge = Math.abs(x + w / 2 - width / 2) / (width / 2);
        const h = height * tall * (0.12 + random() * 0.88) * (0.25 + edge * 0.75);
        c.fillStyle = shade;
        c.fillRect(x, y - h, w + 1, h);
        for (let k = 0; k < 5; k++) {
          if (random() < 0.5) continue;
          c.fillStyle = `rgba(255,215,190,${0.1 + random() * 0.35})`;
          c.fillRect(x + random() * w * 0.85, y - h + random() * h * 0.85, unit * 0.0016 + 0.5, unit * 0.0022 + 0.5);
        }
        x += w * (0.9 + random() * 0.5);
      }
    }
    const ground = c.createLinearGradient(0, y, 0, height);
    ground.addColorStop(0, '#1a1210');
    ground.addColorStop(0.2, '#0a0808');
    ground.addColorStop(1, '#030303');
    c.fillStyle = ground;
    c.fillRect(0, y, width, height - y);
  }

  function resize() {
    const scale = Math.min(devicePixelRatio || 1, 1.5);
    width = canvas.width = Math.round(innerWidth * scale);
    height = canvas.height = Math.round(innerHeight * scale);
    unit = Math.max(Math.min(width, height * 1.8), height * 0.7);
    paintBackdrop();
    draw(0);
  }

  const point = (s, z) => {
    // Apart: the roads leave the frame left and right. Together: one road.
    const spread = (1 - merge) * (2.1 + 0.02 * (FAR - z));
    const x = s.side * spread + s.lane * (0.75 + merge * 0.55);
    const f = (unit * 0.42) / z;
    return [width / 2 + x * f, height * HORIZON + (1 - s.height) * 0.95 * f];
  };

  function draw(seconds) {
    ctx.globalCompositeOperation = 'source-over';
    ctx.drawImage(backdrop, 0, 0);
    ctx.globalCompositeOperation = 'lighter';
    ctx.lineCap = 'round';
    for (const s of streaks) {
      s.z -= s.speed * (1 + merge * 0.9) * seconds;
      if (s.z < 0.35) s.z = FAR * (0.8 + Math.random() * 0.2);
      const [x1, y1] = point(s, s.z);
      const [x2, y2] = point(s, s.z + s.length);
      const near = Math.min(1, (FAR - s.z) / 14);
      const size = Math.min(unit * 0.02, (unit * 0.011) / s.z + 0.5);
      const color = s.side < 0 ? '255,240,228' : '255,59,20';
      for (const [grow, alpha] of [[5, 0.07], [2.2, 0.16], [0.8, 0.85]]) {
        ctx.strokeStyle = `rgba(${color},${alpha * s.power * near})`;
        ctx.lineWidth = size * grow;
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);
        ctx.stroke();
      }
    }
  }

  function readScroll() {
    const box = steps.getBoundingClientRect();
    // From the first step filling the screen to the last one.
    const t = Math.min(1, Math.max(0, -box.top / (box.height - innerHeight)));
    merge = t * t * (3 - 2 * t);
    if (paused) draw(0);
  }

  function frame(now) {
    if (paused) return;
    draw(Math.min(0.05, (now - last) / 1000));
    last = now;
    requestAnimationFrame(frame);
  }
  function setPaused(value) {
    const wasPaused = paused;
    paused = value;
    button.textContent = paused ? 'Play motion' : 'Pause motion';
    if (wasPaused && !paused) {
      last = performance.now();
      requestAnimationFrame(frame);
    }
  }

  button.addEventListener('click', () => setPaused(!paused));
  calm.addEventListener('change', () => setPaused(calm.matches));
  addEventListener('scroll', readScroll, { passive: true });
  addEventListener('resize', () => {
    resize();
    readScroll();
  });
  resize();
  readScroll();
  setPaused(paused);
  if (!paused) requestAnimationFrame(frame);
})();
