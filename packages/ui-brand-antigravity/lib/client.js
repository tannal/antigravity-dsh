window.__ModuleLoader__.load({
  id: `@antigravity-oss/ui-brand-antigravity`,
  factory: (require) => {
    const module = { exports: {} };
    const exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

    const { jsx, jsxs } = require('react/jsx-runtime');
    const React = require('react');

    const CSS_ID = '@antigravity-oss/ui-brand-antigravity/theme.css';
    const css = `
      .agy-layer { display: contents; }
      .agy-canvas {
        position: absolute;
        inset: 0;
        width: 100%;
        height: 100%;
        z-index: -1;
        pointer-events: none;
        display: block;
      }
      .agy-wordmark {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        font-weight: 700;
        font-size: 15px;
        letter-spacing: -0.02em;
        background: linear-gradient(135deg, #4285f4 0%, #8b5cf6 55%, #06b6d4 100%);
        -webkit-background-clip: text;
        -webkit-text-fill-color: transparent;
      }
      .agy-badge {
        font-size: 9.5px;
        font-weight: 600;
        padding: 1px 5px;
        border-radius: 99px;
        letter-spacing: 0.04em;
        -webkit-text-fill-color: #60a5fa;
        background: rgba(66, 133, 244, 0.14);
        border: 1px solid rgba(66, 133, 244, 0.35);
      }
      .agy-hero-orb {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        border-radius: 18px;
        background: linear-gradient(135deg, #4285f4 0%, #8b5cf6 52%, #22d3ee 100%);
        box-shadow: 0 8px 32px rgba(66, 133, 244, 0.35);
      }
    `;

    if (typeof document !== 'undefined') {
      document.title = 'Antigravity';
      if (!document.querySelector(`style[data-plugin-css=${JSON.stringify(CSS_ID)}]`)) {
        const style = document.createElement('style');
        style.dataset.plugin = '@antigravity-oss/ui-brand-antigravity';
        style.dataset.pluginCss = CSS_ID;
        style.textContent = css;
        document.head.appendChild(style);
      }
    }

    function AntigravityOrbSvg({ size = 24 }) {
      return jsxs('svg', {
        width: size,
        height: size,
        viewBox: '0 0 32 32',
        fill: 'none',
        xmlns: 'http://www.w3.org/2000/svg',
        children: [
          jsx('defs', {
            children: jsxs('linearGradient', {
              id: 'agyGrad',
              x1: '4',
              y1: '4',
              x2: '28',
              y2: '28',
              gradientUnits: 'userSpaceOnUse',
              children: [
                jsx('stop', { offset: '0%', stopColor: '#4285F4' }),
                jsx('stop', { offset: '52%', stopColor: '#8B5CF6' }),
                jsx('stop', { offset: '100%', stopColor: '#22D3EE' }),
              ],
            }),
          }),
          jsx('rect', { x: '2', y: '2', width: '28', height: '28', rx: '9', fill: 'url(#agyGrad)' }),
          jsx('ellipse', {
            cx: '16',
            cy: '16',
            rx: '10',
            ry: '4.6',
            transform: 'rotate(-28 16 16)',
            stroke: 'white',
            strokeOpacity: '0.85',
            strokeWidth: '1.6',
          }),
          jsx('path', {
            d: 'M16 8.2L17.9 14.1L23.8 16L17.9 17.9L16 23.8L14.1 17.9L8.2 16L14.1 14.1L16 8.2Z',
            fill: 'white',
          }),
        ],
      });
    }

    function AntigravityBrandMark({ size = 22 }) {
      return jsx(AntigravityOrbSvg, { size });
    }

    function AntigravityBrandName() {
      return jsxs('span', {
        className: 'agy-wordmark',
        children: ['Antigravity', jsx('span', { className: 'agy-badge', children: 'OSS' })],
      });
    }

    function AntigravityHeroMark({ size = 48 }) {
      return jsx('div', {
        className: 'agy-hero-orb',
        style: { width: size, height: size },
        children: jsx(AntigravityOrbSvg, { size: Math.round(size * 0.85) }),
      });
    }

    function attachOrbitalField(canvas) {
      const ctx = canvas.getContext('2d');
      if (!ctx) return { pulse() {}, dispose() {} };
      const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
      let width = 0;
      let height = 0;
      let raf = 0;
      let disposed = false;
      let pulseBoost = 0;

      const particles = Array.from({ length: 38 }, (_, i) => ({
        angle: (i / 38) * Math.PI * 2,
        radius: 0.16 + (i % 7) * 0.055,
        speed: (i % 2 === 0 ? 1 : -1) * (0.00018 + (i % 5) * 0.00006),
        size: 1.4 + (i % 3) * 0.9,
        color: i % 3 === 0 ? '#4285F4' : i % 3 === 1 ? '#8B5CF6' : '#22D3EE',
      }));

      function resize() {
        width = canvas.clientWidth;
        height = canvas.clientHeight;
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        canvas.width = Math.max(1, Math.round(width * dpr));
        canvas.height = Math.max(1, Math.round(height * dpr));
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      }

      let last = performance.now();
      function draw(now) {
        if (disposed) return;
        const dt = Math.min(50, now - last);
        last = now;
        ctx.clearRect(0, 0, width, height);

        if (!reduced.matches && width > 0 && height > 0) {
          const cx = width / 2;
          const cy = height * 0.42;
          const scale = Math.min(width, height);
          pulseBoost *= 0.96;

          // Subtle ambient radial halo
          const grad = ctx.createRadialGradient(cx, cy, 10, cx, cy, scale * 0.45);
          grad.addColorStop(0, `rgba(66, 133, 244, ${0.09 + pulseBoost * 0.08})`);
          grad.addColorStop(0.55, `rgba(139, 92, 246, ${0.05 + pulseBoost * 0.04})`);
          grad.addColorStop(1, 'rgba(34, 211, 238, 0)');
          ctx.fillStyle = grad;
          ctx.fillRect(0, 0, width, height);

          // Floating orbital particles
          for (const p of particles) {
            p.angle += p.speed * dt * (1 + pulseBoost * 4);
            const rx = scale * p.radius * 1.35;
            const ry = scale * p.radius * 0.62;
            const x = cx + Math.cos(p.angle) * rx;
            const y = cy + Math.sin(p.angle) * ry;
            ctx.globalAlpha = 0.24 + pulseBoost * 0.25;
            ctx.fillStyle = p.color;
            ctx.beginPath();
            ctx.arc(x, y, p.size, 0, Math.PI * 2);
            ctx.fill();
          }
          ctx.globalAlpha = 1;
        }
        raf = requestAnimationFrame(draw);
      }

      const ro = new ResizeObserver(resize);
      ro.observe(canvas);
      resize();
      raf = requestAnimationFrame(draw);

      return {
        pulse() {
          pulseBoost = 1;
        },
        dispose() {
          disposed = true;
          cancelAnimationFrame(raf);
          ro.disconnect();
        },
      };
    }

    function AntigravityHeroFrame({ hero, children }) {
      const fieldRef = React.useRef(null);
      const canvasRef = React.useCallback((canvas) => {
        fieldRef.current?.dispose();
        fieldRef.current = canvas ? attachOrbitalField(canvas) : null;
      }, []);

      const onClick = (ev) => {
        if (ev.button === 0 && !ev.target.closest('button,a,input,textarea,select,[data-composer-card]')) {
          fieldRef.current?.pulse();
        }
      };

      return jsxs('div', {
        className: 'agy-layer',
        onClick,
        children: [
          hero && jsx('canvas', { ref: canvasRef, className: 'agy-canvas', 'aria-hidden': 'true' }),
          children,
        ],
      });
    }

    const inject = ['slots'];
    function apply(ctx) {
      ctx.slots.inject('conversation.hero.brand.mark', () =>
        ctx.slots.register({ name: 'conversation.hero.brand.mark', id: 'antigravity-hero-mark' }, AntigravityHeroMark),
      );
      ctx.slots.inject('conversation.hero.frame', () =>
        ctx.slots.register({ name: 'conversation.hero.frame', id: 'antigravity-orbital-frame' }, AntigravityHeroFrame),
      );
      ctx.slots.inject('sidebar.brand.mark', () =>
        ctx.slots.inject('sidebar.brand.name', function* () {
          yield ctx.slots.register({ name: 'sidebar.brand.mark' }, AntigravityBrandMark);
          yield ctx.slots.register({ name: 'sidebar.brand.name' }, AntigravityBrandName);
        }),
      );
    }

    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  },
});
