/**
 * Stream Literal - Efeitos Visuais da Tela de Login (Nebulosa + Estrelas + Logo Orbital 3D)
 * - 100% acelerado por GPU no login
 * - Pausa automaticamente (cancelAnimationFrame) assim que o usuário entra na sala (0% CPU/GPU durante streams)
 */
(function () {
  const loginContainer = document.getElementById('login-container');
  const nebulaLayer = document.getElementById('login-nebula-layer');
  const canvas = document.getElementById('login-starfield');
  const logoStage = document.getElementById('login-orbital-logo');

  if (!loginContainer || !canvas || !logoStage) {
    window.LoginFX = { pause() {}, resume() {}, setWarping() {} };
    return;
  }

  const ctx = canvas.getContext('2d');
  const reducedMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  // 3 planetas/luas em 2 órbitas elípticas inclinadas com profundidade Z real (passam atrás e na frente da logo)
  const planets = [
    {
      el: document.getElementById('login-planet-1'),
      rx: 56, ry: 20, tiltDeg: -24, speed: 0.72, angle: 0.3, size: 15,
      bg: 'radial-gradient(circle at 30% 28%, #60a5fa 0%, #1d4ed8 46%, #0b112e 100%)',
      glow: '0 0 12px rgba(56, 189, 248, 0.7), inset -3px -3px 6px rgba(0, 0, 0, 0.7)'
    },
    {
      el: document.getElementById('login-planet-2'),
      rx: 56, ry: 20, tiltDeg: -24, speed: 0.72, angle: Math.PI + 0.5, size: 9,
      bg: 'radial-gradient(circle at 32% 30%, #f0abfc 0%, #9333ea 52%, #1e1038 100%)',
      glow: '0 0 10px rgba(217, 70, 239, 0.75), inset -2px -2px 4px rgba(0, 0, 0, 0.65)'
    },
    {
      el: document.getElementById('login-planet-3'),
      rx: 49, ry: 17, tiltDeg: 34, speed: -1.08, angle: 2.1, size: 6,
      bg: 'radial-gradient(circle at 35% 35%, #ffffff 0%, #67e8f9 45%, #38bdf8 100%)',
      glow: '0 0 12px rgba(103, 232, 249, 0.95)'
    }
  ].filter((p) => Boolean(p.el));

  planets.forEach((p) => {
    p.el.style.width = `${p.size}px`;
    p.el.style.height = `${p.size}px`;
    p.el.style.background = p.bg;
    p.el.style.boxShadow = p.glow;
    p.el.style.left = '50%';
    p.el.style.top = '50%';
    p.el.style.marginLeft = `${-p.size / 2}px`;
    p.el.style.marginTop = `${-p.size / 2}px`;
  });

  let width = 0;
  let height = 0;
  const stars = [];
  const STAR_COUNT = 65;
  let shootingStar = null;
  let nextShootAt = performance.now() + 5000;

  let mouseX = 0;
  let mouseY = 0;
  let smoothX = 0;
  let smoothY = 0;

  let speedMultiplier = 1;
  let targetSpeedMultiplier = 1;
  let isWarping = false;
  let rafId = null;
  let lastTime = performance.now();

  function resizeCanvas() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    width = window.innerWidth || 1280;
    height = window.innerHeight || 720;
    canvas.width = Math.floor(width * dpr);
    canvas.height = Math.floor(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    if (stars.length === 0) {
      for (let i = 0; i < STAR_COUNT; i++) {
        stars.push({
          x: Math.random(),
          y: Math.random(),
          r: 0.6 + Math.random() * 1.35,
          baseAlpha: 0.24 + Math.random() * 0.54,
          phase: Math.random() * Math.PI * 2,
          twinkleSpeed: 0.8 + Math.random() * 1.5,
          hue: Math.random() > 0.7 ? '210, 100%, 88%' : (Math.random() > 0.5 ? '265, 100%, 88%' : '0, 0%, 100%')
        });
      }
    }
  }

  function renderPlanets(dt) {
    for (const p of planets) {
      if (!reducedMotion) {
        p.angle += p.speed * speedMultiplier * dt;
      }
      const localX = Math.cos(p.angle) * p.rx;
      const localY = Math.sin(p.angle) * p.ry;
      const rad = (p.tiltDeg * Math.PI) / 180;
      const x = localX * Math.cos(rad) - localY * Math.sin(rad);
      const y = localX * Math.sin(rad) + localY * Math.cos(rad);
      const depth = Math.sin(p.angle);
      const scale = 0.76 + (depth + 1) * 0.22;
      const opacity = 0.55 + (depth + 1) * 0.225;

      p.el.style.zIndex = depth >= 0 ? '8' : '3';
      p.el.style.transform = `translate3d(${x.toFixed(2)}px, ${y.toFixed(2)}px, 0) scale(${scale.toFixed(3)})`;
      p.el.style.opacity = opacity.toFixed(2);
    }
  }

  function renderStars(now, dt) {
    ctx.clearRect(0, 0, width, height);
    const tSec = now / 1000;
    const offsetX = reducedMotion ? 0 : -smoothX * 8;
    const offsetY = reducedMotion ? 0 : -smoothY * 6;

    for (const s of stars) {
      const alpha = reducedMotion
        ? s.baseAlpha
        : s.baseAlpha * (0.65 + 0.35 * Math.sin(tSec * s.twinkleSpeed + s.phase));
      ctx.fillStyle = `hsla(${s.hue}, ${alpha.toFixed(3)})`;
      ctx.beginPath();
      ctx.arc(s.x * width + offsetX * s.r, s.y * height + offsetY * s.r, s.r, 0, Math.PI * 2);
      ctx.fill();
    }

    if (reducedMotion) return;

    if (!shootingStar && now >= nextShootAt) {
      shootingStar = {
        x: width * (0.15 + Math.random() * 0.65),
        y: height * (0.05 + Math.random() * 0.28),
        vx: 500 + Math.random() * 240,
        vy: 200 + Math.random() * 110,
        life: 0,
        maxLife: 0.65
      };
    }

    if (shootingStar) {
      shootingStar.life += dt;
      const prog = shootingStar.life / shootingStar.maxLife;
      if (prog >= 1) {
        shootingStar = null;
        nextShootAt = now + 8000 + Math.random() * 7500;
      } else {
        const sx = shootingStar.x + shootingStar.vx * shootingStar.life;
        const sy = shootingStar.y + shootingStar.vy * shootingStar.life;
        const tailLen = 90;
        const mag = Math.hypot(shootingStar.vx, shootingStar.vy);
        const tx = sx - (shootingStar.vx / mag) * tailLen;
        const ty = sy - (shootingStar.vy / mag) * tailLen;
        const alpha = Math.sin(prog * Math.PI) * 0.8;
        const grad = ctx.createLinearGradient(sx, sy, tx, ty);
        grad.addColorStop(0, `rgba(224, 242, 254, ${alpha.toFixed(2)})`);
        grad.addColorStop(1, 'rgba(99, 102, 241, 0)');
        ctx.strokeStyle = grad;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(sx, sy);
        ctx.lineTo(tx, ty);
        ctx.stroke();
      }
    }
  }

  function isLoginVisible() {
    if (document.hidden) return false;
    const style = window.getComputedStyle(loginContainer);
    return style.display !== 'none' && style.visibility !== 'hidden';
  }

  function tick(now) {
    if (!isLoginVisible()) {
      pause();
      return;
    }

    const dt = Math.min((now - lastTime) / 1000, 0.05);
    lastTime = now;

    speedMultiplier += (targetSpeedMultiplier - speedMultiplier) * Math.min(1, dt * 4);
    renderPlanets(dt);

    if (!reducedMotion && nebulaLayer) {
      smoothX += (mouseX - smoothX) * Math.min(1, dt * 3);
      smoothY += (mouseY - smoothY) * Math.min(1, dt * 3);
      nebulaLayer.style.transform = `translate3d(${(-smoothX * 16).toFixed(1)}px, ${(-smoothY * 12).toFixed(1)}px, 0)`;
    }

    renderStars(now, dt);

    if (!reducedMotion) {
      rafId = requestAnimationFrame(tick);
    }
  }

  function pause() {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    loginContainer.classList.add('fx-paused');
  }

  function resume() {
    if (!isLoginVisible()) {
      pause();
      return;
    }
    loginContainer.classList.remove('fx-paused');
    resizeCanvas();
    if (reducedMotion) {
      renderPlanets(0);
      renderStars(performance.now(), 0);
      return;
    }
    if (rafId === null) {
      lastTime = performance.now();
      rafId = requestAnimationFrame(tick);
    }
  }

  function setWarping(active) {
    isWarping = Boolean(active);
    loginContainer.classList.toggle('is-warping', isWarping);
    targetSpeedMultiplier = isWarping ? 6.5 : 1;
  }

  logoStage.addEventListener('mouseenter', () => {
    if (!isWarping) targetSpeedMultiplier = 2.6;
  });
  logoStage.addEventListener('mouseleave', () => {
    if (!isWarping) targetSpeedMultiplier = 1;
  });

  window.addEventListener('mousemove', (e) => {
    if (rafId === null) return;
    mouseX = (e.clientX / (window.innerWidth || 1) - 0.5) * 2;
    mouseY = (e.clientY / (window.innerHeight || 1) - 0.5) * 2;
  }, { passive: true });

  window.addEventListener('resize', () => {
    if (isLoginVisible()) resizeCanvas();
  }, { passive: true });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) pause();
    else resume();
  });

  // Observa automaticamente mudanças de display no #login-container (zero vazamento de CPU dentro da sala!)
  const observer = new MutationObserver(() => {
    if (isLoginVisible()) resume();
    else pause();
  });
  observer.observe(loginContainer, { attributes: true, attributeFilter: ['style', 'class'] });

  window.LoginFX = { pause, resume, setWarping };

  // Inicia apenas se o login estiver visível
  resume();
})();
