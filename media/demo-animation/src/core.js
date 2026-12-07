/* global window */
(function initCore() {
  const ns = (window.TidepoolDemo = window.TidepoolDemo || {});

  const WIDTH = 1920;
  const HEIGHT = 1080;

  const PALETTE = {
    bg: '#070B14',
    panel: '#0E1626',
    grid: '#1B2740',
    base: '#3B7BFF',
    unichain: '#FF3FB4',
    aqua: '#2EE6C9',
    amber: '#FFC857',
    slate: '#3A4560',
    text: '#E2E8F0',
    textBright: '#F8FAFC',
    muted: '#8B9BB4',
  };

  const FONT_SANS =
    "'Inter', ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, sans-serif";
  const FONT_MONO =
    "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace";

  const USDC_UNIT = 1000000n;
  const STEP_NAMES = ['prepare', 'commit', 'debit', 'payout', 'finalize'];

  function hashSeed(seedInput) {
    const str = String(seedInput == null ? '402' : seedInput);
    let h = 2166136261;
    for (let i = 0; i < str.length; i += 1) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  function createRng(seedInput) {
    let a = hashSeed(seedInput) || 402;
    return function nextRandom() {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function clamp(v, min, max) {
    if (v < min) return min;
    if (v > max) return max;
    return v;
  }

  function lerp(a, b, t) {
    return a + (b - a) * t;
  }

  function easeInOutCubic(t) {
    const x = clamp(t, 0, 1);
    return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
  }

  function smoothWindow(t, start, end) {
    if (end <= start) return t >= end ? 1 : 0;
    return easeInOutCubic((t - start) / (end - start));
  }

  function formatUsdc(atomicValue, minDecimals) {
    const val =
      typeof atomicValue === 'bigint' ? atomicValue : BigInt(atomicValue);
    const neg = val < 0n;
    const abs = neg ? -val : val;
    const whole = abs / USDC_UNIT;
    const frac = (abs % USDC_UNIT).toString().padStart(6, '0');
    const trimmed = frac.replace(/0+$/, '');
    const targetLen = Math.max(
      minDecimals == null ? 2 : minDecimals,
      trimmed.length,
    );
    const fracStr = frac.slice(0, targetLen);
    return `${neg ? '-' : ''}${whole.toString()}.${fracStr}`;
  }

  // Dot area is strictly proportional to integer atomic USDC amount.
  // 0.10 USDC (100,000 atomic) -> r = 5.5px; 1.00 USDC (1,000,000 atomic) -> r = 17.39px.
  function usdcRadius(atomicValue) {
    const val =
      typeof atomicValue === 'bigint' ? Number(atomicValue) : atomicValue;
    if (val <= 0) return 0;
    return 5.5 * Math.sqrt(val / 100000);
  }

  function hexToRgba(hex, alpha) {
    const clean = hex.replace('#', '');
    const r = parseInt(clean.slice(0, 2), 16);
    const g = parseInt(clean.slice(2, 4), 16);
    const b = parseInt(clean.slice(4, 6), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }

  function drawRoundedRect(ctx, x, y, w, h, r) {
    const radius = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + radius, y);
    ctx.lineTo(x + w - radius, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
    ctx.lineTo(x + w, y + h - radius);
    ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
    ctx.lineTo(x + radius, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
    ctx.lineTo(x, y + radius);
    ctx.quadraticCurveTo(x, y, x + radius, y);
    ctx.closePath();
  }

  function drawBackground(ctx, showGrid) {
    ctx.fillStyle = PALETTE.bg;
    ctx.fillRect(0, 0, WIDTH, HEIGHT);
    if (!showGrid) return;

    ctx.save();
    ctx.strokeStyle = PALETTE.grid;
    ctx.lineWidth = 1;
    ctx.globalAlpha = 0.45;
    const step = 60;
    ctx.beginPath();
    for (let x = step; x < WIDTH; x += step) {
      ctx.moveTo(x, 0);
      ctx.lineTo(x, HEIGHT);
    }
    for (let y = step; y < HEIGHT; y += step) {
      ctx.moveTo(0, y);
      ctx.lineTo(WIDTH, y);
    }
    ctx.stroke();
    ctx.restore();
  }

  function drawLane(ctx, opts) {
    const {
      x1,
      x2,
      y,
      color,
      label,
      dashed = false,
      alpha = 1,
      bandHalf = 28,
      labelX,
    } = opts;
    ctx.save();
    ctx.globalAlpha = alpha;

    if (!dashed) {
      ctx.fillStyle = hexToRgba(color, 0.055);
      ctx.fillRect(x1, y - bandHalf, x2 - x1, bandHalf * 2);
    }

    ctx.strokeStyle = color;
    ctx.lineWidth = dashed ? 1.5 : 2;
    if (dashed) {
      ctx.setLineDash([8, 8]);
    }
    ctx.beginPath();
    ctx.moveTo(x1, y);
    ctx.lineTo(x2, y);
    ctx.stroke();
    ctx.setLineDash([]);

    if (label) {
      ctx.font = `600 16px ${FONT_SANS}`;
      ctx.fillStyle = dashed ? PALETTE.muted : color;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'bottom';
      ctx.fillText(label, labelX != null ? labelX : x1, y - bandHalf - 8);
    }
    ctx.restore();
  }

  function drawBuyer(ctx, opts) {
    const { x, y, color, radius = 12, alpha = 1, pulse = 0 } = opts;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.fillStyle = hexToRgba(color, 0.1 + pulse * 0.12);

    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    // Minimal antenna line
    ctx.beginPath();
    ctx.moveTo(x, y - radius);
    ctx.lineTo(x, y - radius - 8);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(x, y - radius - 10, 2, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.restore();
  }

  function drawDot(ctx, opts) {
    const {
      x,
      y,
      atomic,
      color,
      alpha = 1,
      glow = 0,
      minRadius = 0,
      label,
    } = opts;
    const r = Math.max(minRadius, usdcRadius(atomic));
    if (r <= 0 || alpha <= 0) return;
    ctx.save();
    ctx.globalAlpha = alpha;

    if (glow > 0) {
      ctx.beginPath();
      ctx.arc(x, y, r + 6 + glow * 4, 0, Math.PI * 2);
      ctx.fillStyle = hexToRgba(color, 0.18 * glow);
      ctx.fill();
    }

    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();

    ctx.lineWidth = 1.5;
    ctx.strokeStyle = hexToRgba('#FFFFFF', 0.35);
    ctx.stroke();

    if (label) {
      ctx.font = `500 13px ${FONT_MONO}`;
      ctx.fillStyle = PALETTE.textBright;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'bottom';
      ctx.fillText(label, x, y - r - 6);
    }
    ctx.restore();
  }

  function drawFeeSpark(ctx, opts) {
    const { x, y, alpha = 1, label } = opts;
    if (alpha <= 0) return;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.strokeStyle = PALETTE.amber;
    ctx.fillStyle = PALETTE.amber;
    ctx.lineWidth = 2;

    // 4-point crisp amber spark
    ctx.beginPath();
    ctx.arc(x, y, 4, 0, Math.PI * 2);
    ctx.fill();

    const arm = 10;
    ctx.beginPath();
    ctx.moveTo(x - arm, y);
    ctx.lineTo(x + arm, y);
    ctx.moveTo(x, y - arm);
    ctx.lineTo(x, y + arm);
    ctx.stroke();

    if (label) {
      ctx.font = `600 14px ${FONT_MONO}`;
      ctx.fillStyle = PALETTE.amber;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'bottom';
      ctx.fillText(label, x, y - 14);
    }
    ctx.restore();
  }

  function drawOctopus(ctx, opts) {
    const {
      x,
      y,
      tentacleTips = [],
      scale = 1,
      alpha = 1,
      label,
      labelYOffset = -58,
      payoutPulse = 0,
      balanceLabel,
    } = opts;
    ctx.save();
    ctx.globalAlpha = alpha;

    // Draw tentacles from body base to each lane tip
    for (let i = 0; i < tentacleTips.length; i += 1) {
      const tip = tentacleTips[i];
      const dashed = Boolean(tip.dashed);
      const startX = x + (tip.x < x ? -22 * scale : 22 * scale);
      const startY = y + 10 * scale;
      const cp1x = lerp(startX, tip.x, 0.45);
      const cp1y = startY + (tip.y - startY) * 0.15;
      const cp2x = lerp(startX, tip.x, 0.55);
      const cp2y = tip.y;

      ctx.save();
      ctx.strokeStyle = dashed ? PALETTE.slate : PALETTE.aqua;
      ctx.lineWidth = dashed ? 1.5 : 2.2;
      ctx.globalAlpha = alpha * (dashed ? 0.6 : 0.85);
      if (dashed) ctx.setLineDash([6, 6]);
      ctx.beginPath();
      ctx.moveTo(startX, startY);
      ctx.bezierCurveTo(cp1x, cp1y, cp2x, cp2y, tip.x, tip.y);
      ctx.stroke();
      ctx.restore();
    }

    // Body silhouette (flat vector aqua outline + 10% tint)
    const r = 34 * scale;
    if (payoutPulse > 0) {
      ctx.beginPath();
      ctx.arc(x, y, r + 14 * payoutPulse, 0, Math.PI * 2);
      ctx.strokeStyle = hexToRgba(PALETTE.aqua, 0.55 * (1 - payoutPulse));
      ctx.lineWidth = 2;
      ctx.stroke();
    }

    ctx.fillStyle = hexToRgba(PALETTE.aqua, 0.12);
    ctx.strokeStyle = PALETTE.aqua;
    ctx.lineWidth = 2.2;

    ctx.beginPath();
    ctx.arc(x, y - 4 * scale, r, Math.PI * 0.88, Math.PI * 0.12, false);
    ctx.quadraticCurveTo(
      x + r * 0.65,
      y + r * 0.72,
      x + r * 0.25,
      y + r * 0.58,
    );
    ctx.quadraticCurveTo(x, y + r * 0.75, x - r * 0.25, y + r * 0.58);
    ctx.quadraticCurveTo(
      x - r * 0.65,
      y + r * 0.72,
      x - r * 0.92,
      y + r * 0.34,
    );
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    // Calm minimalist eyes
    ctx.fillStyle = PALETTE.aqua;
    ctx.beginPath();
    ctx.arc(x - 10 * scale, y - 2 * scale, 2.8 * scale, 0, Math.PI * 2);
    ctx.arc(x + 10 * scale, y - 2 * scale, 2.8 * scale, 0, Math.PI * 2);
    ctx.fill();

    if (label) {
      ctx.font = `600 17px ${FONT_SANS}`;
      ctx.fillStyle = PALETTE.aqua;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'bottom';
      ctx.fillText(label, x, y + labelYOffset * scale);
    }

    if (balanceLabel) {
      ctx.font = `600 15px ${FONT_MONO}`;
      ctx.fillStyle = PALETTE.unichain;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      ctx.fillText(balanceLabel, x, y + 40 * scale);
    }

    ctx.restore();
  }

  function drawVaultGauge(ctx, opts) {
    const {
      x,
      y,
      atomic,
      thresholdAtomic = 1000000n,
      color,
      width = 176,
      height = 56,
      alpha = 1,
      reserved = false,
      committed = false,
      label,
      compact = false,
    } = opts;
    ctx.save();
    ctx.globalAlpha = alpha;

    const left = x - width / 2;
    const top = y - height / 2;
    const ratio = clamp(Number(atomic) / Number(thresholdAtomic), 0, 1);
    const full = atomic >= thresholdAtomic;

    // Panel
    drawRoundedRect(ctx, left, top, width, height, 10);
    ctx.fillStyle = PALETTE.panel;
    ctx.fill();
    ctx.lineWidth = reserved || committed ? 2 : 1.5;
    ctx.strokeStyle = committed
      ? PALETTE.aqua
      : reserved
        ? PALETTE.amber
        : full
          ? color
          : PALETTE.grid;
    ctx.stroke();

    // Reservation halo
    if (reserved || committed) {
      drawRoundedRect(ctx, left - 4, top - 4, width + 8, height + 8, 13);
      ctx.strokeStyle = hexToRgba(
        committed ? PALETTE.aqua : PALETTE.amber,
        0.55,
      );
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }

    // Track
    const pad = compact ? 10 : 14;
    const barW = width - pad * 2;
    const barH = compact ? 8 : 10;
    const barX = left + pad;
    const barY = top + height - pad - barH;

    drawRoundedRect(ctx, barX, barY, barW, barH, 4);
    ctx.fillStyle = '#090F1C';
    ctx.fill();
    ctx.strokeStyle = PALETTE.grid;
    ctx.lineWidth = 1;
    ctx.stroke();

    if (ratio > 0) {
      drawRoundedRect(ctx, barX, barY, Math.max(6, barW * ratio), barH, 4);
      ctx.fillStyle = full ? PALETTE.aqua : color;
      ctx.fill();
    }

    // Threshold tick at right edge
    ctx.strokeStyle = PALETTE.aqua;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(barX + barW - 1, barY - 4);
    ctx.lineTo(barX + barW - 1, barY + barH + 4);
    ctx.stroke();

    // Numeric mono readout
    const textStr = `${formatUsdc(atomic, 2)} / ${formatUsdc(thresholdAtomic, 2)}`;
    ctx.font = `600 ${compact ? 13 : 15}px ${FONT_MONO}`;
    ctx.fillStyle = full ? PALETTE.aqua : PALETTE.textBright;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillText(textStr, x, top + (compact ? 8 : 10));

    if (label) {
      ctx.font = `500 13px ${FONT_SANS}`;
      ctx.fillStyle = PALETTE.muted;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'bottom';
      ctx.fillText(label, x, top - 6);
    }

    ctx.restore();
  }

  function drawLpBasin(ctx, opts) {
    const {
      x,
      y,
      color,
      radius = 58,
      alpha = 1,
      dashed = false,
      reserved = false,
      committed = false,
      ripple = 0,
      feeText,
      subLabel,
      seed = 7,
      dotCount = 6,
    } = opts;
    ctx.save();
    ctx.globalAlpha = alpha;

    if (dashed) ctx.setLineDash([6, 6]);

    // Outer basin
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.fillStyle = dashed ? hexToRgba(PALETTE.slate, 0.06) : PALETTE.panel;
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = dashed ? PALETTE.slate : color;
    ctx.stroke();

    // Inner concentric ring
    ctx.beginPath();
    ctx.arc(x, y, radius * 0.7, 0, Math.PI * 2);
    ctx.strokeStyle = hexToRgba(dashed ? PALETTE.slate : PALETTE.aqua, 0.35);
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.setLineDash([]);

    if (reserved || committed) {
      ctx.beginPath();
      ctx.arc(x, y, radius + 7, 0, Math.PI * 2);
      ctx.strokeStyle = committed ? PALETTE.aqua : PALETTE.amber;
      ctx.lineWidth = 2;
      ctx.stroke();
    }

    if (ripple > 0 && ripple < 1) {
      ctx.beginPath();
      ctx.arc(x, y, radius * (0.4 + ripple * 0.9), 0, Math.PI * 2);
      ctx.strokeStyle = hexToRgba(PALETTE.aqua, (1 - ripple) * 0.75);
      ctx.lineWidth = 2;
      ctx.stroke();
    }

    // Idle liquidity dots inside basin
    if (!dashed) {
      const rng = createRng(seed);
      for (let i = 0; i < dotCount; i += 1) {
        const ang = rng() * Math.PI * 2;
        const dist = (0.18 + rng() * 0.42) * radius;
        ctx.beginPath();
        ctx.arc(
          x + Math.cos(ang) * dist,
          y + Math.sin(ang) * dist,
          4.2,
          0,
          Math.PI * 2,
        );
        ctx.fillStyle = hexToRgba(color, 0.75);
        ctx.fill();
      }
    }

    if (subLabel) {
      ctx.font = `500 13px ${FONT_MONO}`;
      ctx.fillStyle = PALETTE.text;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      ctx.fillText(subLabel, x, y + radius + 10);
    }

    if (feeText) {
      ctx.font = `600 14px ${FONT_MONO}`;
      ctx.fillStyle = PALETTE.amber;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'bottom';
      ctx.fillText(feeText, x, y - radius - 10);
    }

    ctx.restore();
  }

  function drawLighthouse(ctx, opts) {
    const { x, y, alpha = 1, pulse = 0, label } = opts;
    ctx.save();
    ctx.globalAlpha = alpha;

    // Slim minimalist tower
    ctx.fillStyle = hexToRgba(PALETTE.aqua, 0.12 + pulse * 0.15);
    ctx.strokeStyle = PALETTE.aqua;
    ctx.lineWidth = 2;

    ctx.beginPath();
    ctx.moveTo(x - 14, y + 26);
    ctx.lineTo(x - 8, y - 14);
    ctx.lineTo(x + 8, y - 14);
    ctx.lineTo(x + 14, y + 26);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    // Lantern cap
    ctx.beginPath();
    ctx.arc(x, y - 20, 7, 0, Math.PI * 2);
    ctx.fillStyle = pulse > 0 ? PALETTE.aqua : hexToRgba(PALETTE.aqua, 0.35);
    ctx.fill();
    ctx.stroke();

    // Beacon pulse arcs
    if (pulse > 0) {
      for (let i = 0; i < 2; i += 1) {
        const p = clamp(pulse - i * 0.25, 0, 1);
        if (p <= 0 || p >= 1) continue;
        ctx.beginPath();
        ctx.arc(x, y - 20, 16 + p * 38, Math.PI * 0.15, Math.PI * 0.85);
        ctx.strokeStyle = hexToRgba(PALETTE.aqua, (1 - p) * 0.85);
        ctx.lineWidth = 2;
        ctx.stroke();
      }
    }

    if (label) {
      ctx.font = `600 17px ${FONT_SANS}`;
      ctx.fillStyle = PALETTE.aqua;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'bottom';
      ctx.fillText(label, x, y - 36);
    }

    ctx.restore();
  }

  function drawPulseRay(ctx, opts) {
    const { x1, y1, x2, y2, progress, alpha = 1, color = PALETTE.aqua } = opts;
    if (progress <= 0 || progress >= 1) return;
    ctx.save();
    ctx.globalAlpha = alpha;

    const px = lerp(x1, x2, progress);
    const py = lerp(y1, y2, progress);

    ctx.strokeStyle = hexToRgba(color, 0.35 * (1 - progress * 0.4));
    ctx.lineWidth = 1.5;
    ctx.setLineDash([5, 6]);
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.beginPath();
    ctx.arc(px, py, 6, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.beginPath();
    ctx.arc(px, py, 14, 0, Math.PI * 2);
    ctx.strokeStyle = hexToRgba(color, 0.55);
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.restore();
  }

  function drawProtocolMark(ctx, opts) {
    const { x, y, alpha = 1, feeText, pulse = 0 } = opts;
    ctx.save();
    ctx.globalAlpha = alpha;

    drawRoundedRect(ctx, x - 48, y - 22, 96, 44, 10);
    ctx.fillStyle = PALETTE.panel;
    ctx.fill();
    ctx.strokeStyle = pulse > 0 ? PALETTE.amber : PALETTE.grid;
    ctx.lineWidth = pulse > 0 ? 2 : 1.5;
    ctx.stroke();

    ctx.font = `600 13px ${FONT_SANS}`;
    ctx.fillStyle = PALETTE.muted;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('protocol', x, y);

    if (feeText) {
      ctx.font = `600 14px ${FONT_MONO}`;
      ctx.fillStyle = PALETTE.amber;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'bottom';
      ctx.fillText(feeText, x, y - 28);
    }

    ctx.restore();
  }

  function drawBillsMark(ctx, opts) {
    const { x, y, alpha = 1, pulse = 0 } = opts;
    ctx.save();
    ctx.globalAlpha = alpha;

    drawRoundedRect(ctx, x - 48, y - 28, 96, 56, 10);
    ctx.fillStyle = PALETTE.panel;
    ctx.fill();
    ctx.strokeStyle = pulse > 0.3 ? PALETTE.amber : PALETTE.unichain;
    ctx.lineWidth = 2;
    ctx.stroke();

    if (pulse > 0) {
      drawRoundedRect(ctx, x - 54, y - 34, 108, 68, 13);
      ctx.strokeStyle = hexToRgba(PALETTE.amber, 0.35 * pulse);
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }

    ctx.font = `600 16px ${FONT_SANS}`;
    ctx.fillStyle = PALETTE.textBright;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('bills', x, y - 7);

    ctx.font = `500 12px ${FONT_MONO}`;
    ctx.fillStyle = PALETTE.amber;
    ctx.fillText('1.00 due', x, y + 13);

    ctx.restore();
  }

  function drawStepTicker(ctx, opts) {
    const { x, y, activeIndex, alpha = 1 } = opts;
    if (alpha <= 0) return;
    ctx.save();
    ctx.globalAlpha = alpha;

    const pillW = 670;
    const pillH = 44;
    drawRoundedRect(ctx, x - pillW / 2, y - pillH / 2, pillW, pillH, 22);
    ctx.fillStyle = PALETTE.panel;
    ctx.fill();
    ctx.strokeStyle = PALETTE.grid;
    ctx.lineWidth = 1.5;
    ctx.stroke();

    const stepSpan = 124;
    const startX = x - stepSpan * 2;
    ctx.font = `600 14px ${FONT_MONO}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    for (let i = 0; i < STEP_NAMES.length; i += 1) {
      const sx = startX + i * stepSpan;
      const active = i === activeIndex;
      const done = activeIndex > i;

      if (active) {
        drawRoundedRect(ctx, sx - 48, y - 14, 96, 28, 14);
        ctx.fillStyle = hexToRgba(PALETTE.aqua, 0.16);
        ctx.fill();
        ctx.strokeStyle = PALETTE.aqua;
        ctx.lineWidth = 1.5;
        ctx.stroke();
      }

      ctx.fillStyle = active
        ? PALETTE.aqua
        : done
          ? PALETTE.text
          : PALETTE.muted;
      ctx.fillText(STEP_NAMES[i], sx, y + 1);

      if (i < STEP_NAMES.length - 1) {
        ctx.fillStyle = PALETTE.slate;
        ctx.fillText('→', sx + stepSpan / 2, y + 1);
      }
    }

    ctx.restore();
  }

  function drawCaption(ctx, text, y = 1005, alpha = 1) {
    if (!text || alpha <= 0) return;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.font = `500 26px ${FONT_SANS}`;
    ctx.fillStyle = PALETTE.textBright;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, WIDTH / 2, y);
    ctx.restore();
  }

  ns.core = {
    WIDTH,
    HEIGHT,
    PALETTE,
    FONT_SANS,
    FONT_MONO,
    USDC_UNIT,
    STEP_NAMES,
    createRng,
    clamp,
    lerp,
    easeInOutCubic,
    smoothWindow,
    formatUsdc,
    usdcRadius,
    hexToRgba,
    drawRoundedRect,
    drawBackground,
    drawLane,
    drawBuyer,
    drawDot,
    drawFeeSpark,
    drawOctopus,
    drawVaultGauge,
    drawLpBasin,
    drawLighthouse,
    drawPulseRay,
    drawProtocolMark,
    drawBillsMark,
    drawStepTicker,
    drawCaption,
  };
})();
