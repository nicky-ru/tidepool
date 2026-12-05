import { useEffect, useRef } from 'react';

const PALETTE = {
  bg: '#070B14',
  panel: '#0E1626',
  grid: '#1B2740',
  base: '#3B7BFF',
  unichain: '#FF3FB4',
  aqua: '#2EE6C9',
  amber: '#FFC857',
  slate: '#3A4560',
  muted: '#64748B',
  text: '#E2E8F0',
  textBright: '#F8FAFC',
};

const FONT_SANS =
  "'Inter', ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, sans-serif";
const FONT_MONO =
  "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace";

const SCENE_W = 1040;
const SCENE_H = 440;
const LOOP_DURATION = 11.0;
const STEP_NAMES = ['prepare', 'commit', 'debit', 'payout', 'finalize'];

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function easeInOutCubic(t: number): number {
  const x = clamp(t, 0, 1);
  return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
}

function hexToRgba(hex: string, alpha: number): string {
  const clean = hex.replace('#', '');
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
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

function drawLane(
  ctx: CanvasRenderingContext2D,
  opts: {
    x1: number;
    x2: number;
    y: number;
    color: string;
    label: string;
    dashed?: boolean;
  },
) {
  const { x1, x2, y, color, label, dashed = false } = opts;
  ctx.save();
  if (!dashed) {
    ctx.fillStyle = hexToRgba(color, 0.055);
    ctx.fillRect(x1, y - 20, x2 - x1, 40);
  }
  ctx.strokeStyle = color;
  ctx.lineWidth = dashed ? 1.25 : 1.75;
  if (dashed) {
    ctx.setLineDash([6, 6]);
    ctx.globalAlpha = 0.55;
  }
  ctx.beginPath();
  ctx.moveTo(x1, y);
  ctx.lineTo(x2, y);
  ctx.stroke();
  ctx.setLineDash([]);

  ctx.font = `600 11px ${FONT_SANS}`;
  ctx.fillStyle = dashed ? PALETTE.muted : color;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'bottom';
  ctx.fillText(label, x1, y - (dashed ? 8 : 24));
  ctx.restore();
}

function drawBuyer(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  color: string,
  pulse: number,
) {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.6;
  ctx.fillStyle = hexToRgba(color, 0.1 + pulse * 0.16);
  ctx.beginPath();
  ctx.arc(x, y, 7.5, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(x, y - 7.5);
  ctx.lineTo(x, y - 13);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(x, y - 14.5, 1.5, 0, Math.PI * 2);
  ctx.fillStyle = color;
  ctx.fill();
  ctx.restore();
}

function drawDot(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  radius: number,
  color: string,
  glow = 0,
  label?: string,
) {
  if (radius <= 0) return;
  ctx.save();
  if (glow > 0) {
    ctx.beginPath();
    ctx.arc(x, y, radius + 4 + glow * 3, 0, Math.PI * 2);
    ctx.fillStyle = hexToRgba(color, 0.2 * glow);
    ctx.fill();
  }
  ctx.beginPath();
  ctx.arc(x, y, radius, 0, Math.PI * 2);
  ctx.fillStyle = color;
  ctx.fill();
  ctx.lineWidth = 1.25;
  ctx.strokeStyle = hexToRgba('#FFFFFF', 0.35);
  ctx.stroke();

  if (label) {
    ctx.font = `600 11px ${FONT_MONO}`;
    ctx.fillStyle = PALETTE.textBright;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    ctx.fillText(label, x, y - radius - 5);
  }
  ctx.restore();
}

function drawVaultGauge(
  ctx: CanvasRenderingContext2D,
  opts: {
    x: number;
    y: number;
    ratio: number;
    valueText: string;
    color: string;
    reserved?: boolean;
    committed?: boolean;
  },
) {
  const { x, y, ratio, valueText, color, reserved, committed } = opts;
  const w = 128;
  const h = 42;
  const left = x - w / 2;
  const top = y - h / 2;
  const full = ratio >= 1;

  ctx.save();
  drawRoundedRect(ctx, left, top, w, h, 8);
  ctx.fillStyle = PALETTE.panel;
  ctx.fill();
  ctx.lineWidth = reserved || committed ? 1.8 : 1.3;
  ctx.strokeStyle = committed
    ? PALETTE.aqua
    : reserved
      ? PALETTE.amber
      : full
        ? color
        : PALETTE.grid;
  ctx.stroke();

  if (reserved || committed) {
    drawRoundedRect(ctx, left - 3, top - 3, w + 6, h + 6, 10);
    ctx.strokeStyle = hexToRgba(committed ? PALETTE.aqua : PALETTE.amber, 0.5);
    ctx.lineWidth = 1.2;
    ctx.stroke();
  }

  const barX = left + 10;
  const barY = top + h - 14;
  const barW = w - 20;
  const barH = 6;

  drawRoundedRect(ctx, barX, barY, barW, barH, 3);
  ctx.fillStyle = '#090F1C';
  ctx.fill();
  ctx.strokeStyle = PALETTE.grid;
  ctx.lineWidth = 1;
  ctx.stroke();

  if (ratio > 0) {
    drawRoundedRect(
      ctx,
      barX,
      barY,
      Math.max(4, barW * clamp(ratio, 0, 1)),
      barH,
      3,
    );
    ctx.fillStyle = full ? PALETTE.aqua : color;
    ctx.fill();
  }

  ctx.font = `600 11px ${FONT_MONO}`;
  ctx.fillStyle = full ? PALETTE.aqua : PALETTE.textBright;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  ctx.fillText(valueText, x, top + 7);
  ctx.restore();
}

function drawLpBasin(
  ctx: CanvasRenderingContext2D,
  opts: {
    x: number;
    y: number;
    color: string;
    radius: number;
    dashed?: boolean;
    reserved?: boolean;
    committed?: boolean;
    ripple?: number;
    subLabel?: string | undefined;
    feeText?: string | undefined;
    dotCount?: number;
  },
) {
  const {
    x,
    y,
    color,
    radius,
    dashed = false,
    reserved = false,
    committed = false,
    ripple = 0,
    subLabel,
    feeText,
    dotCount = 5,
  } = opts;
  ctx.save();
  if (dashed) {
    ctx.setLineDash([5, 5]);
    ctx.globalAlpha = 0.5;
  }

  ctx.beginPath();
  ctx.arc(x, y, radius, 0, Math.PI * 2);
  ctx.fillStyle = dashed ? hexToRgba(PALETTE.slate, 0.06) : PALETTE.panel;
  ctx.fill();
  ctx.lineWidth = 1.75;
  ctx.strokeStyle = dashed ? PALETTE.slate : color;
  ctx.stroke();

  ctx.beginPath();
  ctx.arc(x, y, radius * 0.68, 0, Math.PI * 2);
  ctx.strokeStyle = hexToRgba(dashed ? PALETTE.slate : PALETTE.aqua, 0.35);
  ctx.lineWidth = 1.2;
  ctx.stroke();
  ctx.setLineDash([]);

  if (reserved || committed) {
    ctx.beginPath();
    ctx.arc(x, y, radius + 5, 0, Math.PI * 2);
    ctx.strokeStyle = committed ? PALETTE.aqua : PALETTE.amber;
    ctx.lineWidth = 1.6;
    ctx.stroke();
  }

  if (ripple > 0 && ripple < 1) {
    ctx.beginPath();
    ctx.arc(x, y, radius * (0.45 + ripple * 0.85), 0, Math.PI * 2);
    ctx.strokeStyle = hexToRgba(PALETTE.aqua, (1 - ripple) * 0.75);
    ctx.lineWidth = 1.75;
    ctx.stroke();
  }

  if (!dashed) {
    for (let i = 0; i < dotCount; i += 1) {
      const ang = (i / dotCount) * Math.PI * 2 + 0.4;
      const dist = radius * 0.36;
      ctx.beginPath();
      ctx.arc(
        x + Math.cos(ang) * dist,
        y + Math.sin(ang) * dist,
        3.2,
        0,
        Math.PI * 2,
      );
      ctx.fillStyle = hexToRgba(color, 0.78);
      ctx.fill();
    }
  }

  if (subLabel) {
    ctx.font = `500 10.5px ${FONT_MONO}`;
    ctx.fillStyle = PALETTE.text;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillText(subLabel, x, y + radius + 6);
  }

  if (feeText) {
    ctx.font = `600 11px ${FONT_MONO}`;
    ctx.fillStyle = PALETTE.amber;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    ctx.fillText(feeText, x, y - radius - 6);
  }
  ctx.restore();
}

function drawLighthouse(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  pulse: number,
) {
  ctx.save();
  ctx.fillStyle = hexToRgba(PALETTE.aqua, 0.12 + pulse * 0.16);
  ctx.strokeStyle = PALETTE.aqua;
  ctx.lineWidth = 1.75;

  ctx.beginPath();
  ctx.moveTo(x - 10, y + 18);
  ctx.lineTo(x - 6, y - 10);
  ctx.lineTo(x + 6, y - 10);
  ctx.lineTo(x + 10, y + 18);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();

  ctx.beginPath();
  ctx.arc(x, y - 15, 5, 0, Math.PI * 2);
  ctx.fillStyle = pulse > 0 ? PALETTE.aqua : hexToRgba(PALETTE.aqua, 0.38);
  ctx.fill();
  ctx.stroke();

  if (pulse > 0) {
    for (let i = 0; i < 2; i += 1) {
      const p = clamp(pulse - i * 0.28, 0, 1);
      if (p <= 0 || p >= 1) continue;
      ctx.beginPath();
      ctx.arc(x, y - 15, 12 + p * 28, Math.PI * 0.15, Math.PI * 0.85);
      ctx.strokeStyle = hexToRgba(PALETTE.aqua, (1 - p) * 0.85);
      ctx.lineWidth = 1.6;
      ctx.stroke();
    }
  }

  ctx.font = `600 12px ${FONT_SANS}`;
  ctx.fillStyle = PALETTE.aqua;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'bottom';
  ctx.fillText('Reactive Lasna', x, y - 24);
  ctx.restore();
}

function drawPulseRay(
  ctx: CanvasRenderingContext2D,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  progress: number,
) {
  if (progress <= 0 || progress >= 1) return;
  ctx.save();
  const px = lerp(x1, x2, progress);
  const py = lerp(y1, y2, progress);

  ctx.strokeStyle = hexToRgba(PALETTE.aqua, 0.35 * (1 - progress * 0.35));
  ctx.lineWidth = 1.25;
  ctx.setLineDash([4, 5]);
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.stroke();
  ctx.setLineDash([]);

  ctx.beginPath();
  ctx.arc(px, py, 4.5, 0, Math.PI * 2);
  ctx.fillStyle = PALETTE.aqua;
  ctx.fill();
  ctx.beginPath();
  ctx.arc(px, py, 10, 0, Math.PI * 2);
  ctx.strokeStyle = hexToRgba(PALETTE.aqua, 0.5);
  ctx.lineWidth = 1.25;
  ctx.stroke();
  ctx.restore();
}

function drawMerchantNode(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  payoutPulse: number,
  balanceLabel?: string,
) {
  ctx.save();
  const r = 22;
  if (payoutPulse > 0) {
    ctx.beginPath();
    ctx.arc(x, y, r + 12 * payoutPulse, 0, Math.PI * 2);
    ctx.strokeStyle = hexToRgba(PALETTE.aqua, 0.6 * (1 - payoutPulse));
    ctx.lineWidth = 1.75;
    ctx.stroke();
  }

  drawRoundedRect(ctx, x - 34, y - 20, 68, 40, 10);
  ctx.fillStyle = PALETTE.panel;
  ctx.fill();
  ctx.strokeStyle = PALETTE.aqua;
  ctx.lineWidth = 1.75;
  ctx.stroke();

  ctx.font = `600 11px ${FONT_SANS}`;
  ctx.fillStyle = PALETTE.aqua;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('Merchant', x, y);

  if (balanceLabel) {
    ctx.font = `600 11px ${FONT_MONO}`;
    ctx.fillStyle = PALETTE.unichain;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillText(balanceLabel, x, y + 26);
  }
  ctx.restore();
}

function drawStepTicker(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  activeIndex: number,
) {
  ctx.save();
  const pillW = 490;
  const pillH = 32;
  drawRoundedRect(ctx, x - pillW / 2, y - pillH / 2, pillW, pillH, 16);
  ctx.fillStyle = PALETTE.panel;
  ctx.fill();
  ctx.strokeStyle = PALETTE.grid;
  ctx.lineWidth = 1.2;
  ctx.stroke();

  const stepSpan = 92;
  const startX = x - stepSpan * 2;
  ctx.font = `600 11px ${FONT_MONO}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  for (let i = 0; i < STEP_NAMES.length; i += 1) {
    const sx = startX + i * stepSpan;
    const active = i === activeIndex;
    const done = activeIndex > i;

    if (active) {
      drawRoundedRect(ctx, sx - 36, y - 10, 72, 20, 10);
      ctx.fillStyle = hexToRgba(PALETTE.aqua, 0.16);
      ctx.fill();
      ctx.strokeStyle = PALETTE.aqua;
      ctx.lineWidth = 1.2;
      ctx.stroke();
    }

    ctx.fillStyle = active ? PALETTE.aqua : done ? PALETTE.text : PALETTE.muted;
    ctx.fillText(STEP_NAMES[i] ?? '', sx, y + 0.5);

    if (i < STEP_NAMES.length - 1) {
      ctx.fillStyle = PALETTE.slate;
      ctx.fillText('→', sx + stepSpan / 2, y + 0.5);
    }
  }
  ctx.restore();
}

const BASE_PAYMENTS = [
  { start: 0.4, end: 1.25, dy: -22 },
  { start: 1.15, end: 2.0, dy: 22 },
  { start: 1.9, end: 2.75, dy: -22 },
  { start: 2.65, end: 3.5, dy: 22 },
];

const UNI_PAYMENTS = [
  { start: 0.9, end: 1.8, dy: 0 },
  { start: 5.2, end: 6.1, dy: 0 },
];

function renderScene(ctx: CanvasRenderingContext2D, t: number) {
  ctx.fillStyle = PALETTE.bg;
  ctx.fillRect(0, 0, SCENE_W, SCENE_H);

  // Subtle architectural grid
  ctx.save();
  ctx.strokeStyle = PALETTE.grid;
  ctx.lineWidth = 1;
  ctx.globalAlpha = 0.35;
  ctx.beginPath();
  for (let x = 48; x < SCENE_W; x += 48) {
    ctx.moveTo(x, 0);
    ctx.lineTo(x, SCENE_H);
  }
  for (let y = 48; y < SCENE_H; y += 48) {
    ctx.moveTo(0, y);
    ctx.lineTo(SCENE_W, y);
  }
  ctx.stroke();
  ctx.restore();

  const baseY = 148;
  const road1Y = 216;
  const uniY = 286;
  const road2Y = 348;

  // Lanes: 2 active + 2 dim dashed roadmap lanes
  drawLane(ctx, {
    x1: 44,
    x2: SCENE_W - 44,
    y: baseY,
    color: PALETTE.base,
    label: 'Base Sepolia',
  });
  drawLane(ctx, {
    x1: 44,
    x2: SCENE_W - 44,
    y: road1Y,
    color: PALETTE.slate,
    label: 'roadmap',
    dashed: true,
  });
  drawLane(ctx, {
    x1: 44,
    x2: SCENE_W - 44,
    y: uniY,
    color: PALETTE.unichain,
    label: 'Unichain Sepolia',
  });
  drawLane(ctx, {
    x1: 44,
    x2: SCENE_W - 44,
    y: road2Y,
    color: PALETTE.slate,
    label: 'roadmap',
    dashed: true,
  });

  const buyerX = 88;
  const vaultX = 330;
  const poolX = 640;
  const merchantX = 885;
  const lhX = 520;
  const lhY = 64;

  // Buyers
  const baseBuyerFiringTop = BASE_PAYMENTS.some(
    (p) => p.dy < 0 && t >= p.start - 0.1 && t <= p.start + 0.3,
  );
  const baseBuyerFiringBot = BASE_PAYMENTS.some(
    (p) => p.dy > 0 && t >= p.start - 0.1 && t <= p.start + 0.3,
  );
  const uniBuyerFiring = UNI_PAYMENTS.some(
    (p) => t >= p.start - 0.1 && t <= p.start + 0.3,
  );

  drawBuyer(ctx, buyerX, baseY - 22, PALETTE.base, baseBuyerFiringTop ? 1 : 0);
  drawBuyer(
    ctx,
    buyerX + 18,
    baseY + 22,
    PALETTE.base,
    baseBuyerFiringBot ? 1 : 0,
  );
  drawBuyer(ctx, buyerX, uniY, PALETTE.unichain, uniBuyerFiring ? 1 : 0);

  // Sweep phase timing within the 11s loop
  const sweepStart = 3.8;
  const sweepDur = 5.6;
  const inSweep = t >= sweepStart && t <= sweepStart + sweepDur;
  const u = inSweep
    ? (t - sweepStart) / sweepDur
    : t > sweepStart + sweepDur
      ? 1
      : 0;

  let activeStep = -1;
  if (inSweep) {
    if (u >= 0.78) activeStep = 4;
    else if (u >= 0.56) activeStep = 3;
    else if (u >= 0.38) activeStep = 2;
    else if (u >= 0.2) activeStep = 1;
    else activeStep = 0;
  } else if (t > sweepStart + sweepDur) {
    activeStep = 4;
  }

  const debited = t >= sweepStart + sweepDur * 0.38;
  const paid = t >= sweepStart + sweepDur * 0.66;

  // Lighthouse pulse
  let lhPulse = 0;
  if (inSweep && u < 0.2) lhPulse = u / 0.2;
  else if (inSweep && u >= 0.2 && u < 0.38) lhPulse = (u - 0.2) / 0.18;
  else if (inSweep && u >= 0.78 && u < 0.96) lhPulse = (u - 0.78) / 0.18;

  drawLighthouse(ctx, lhX, lhY, lhPulse);

  // LP Basins (active + dim roadmap)
  const reserved = inSweep && u < 0.66;
  const committed = inSweep && u >= 0.2 && u < 0.78;
  const ripple = inSweep && u >= 0.62 && u < 0.9 ? (u - 0.62) / 0.28 : 0;

  drawLpBasin(ctx, {
    x: poolX,
    y: baseY,
    color: PALETTE.base,
    radius: 34,
    reserved,
    committed,
    ripple,
    subLabel: paid ? '6.00 USDC' : '5.00 USDC',
    feeText: paid ? '+0.002 LP' : undefined,
    dotCount: paid ? 7 : 5,
  });
  drawLpBasin(ctx, {
    x: poolX,
    y: road1Y,
    color: PALETTE.slate,
    radius: 20,
    dashed: true,
  });
  drawLpBasin(ctx, {
    x: poolX,
    y: uniY,
    color: PALETTE.unichain,
    radius: 34,
    reserved,
    committed,
    ripple,
    subLabel: paid ? '4.003 USDC' : '5.00 USDC',
    dotCount: paid ? 4 : 5,
  });
  drawLpBasin(ctx, {
    x: poolX,
    y: road2Y,
    color: PALETTE.slate,
    radius: 20,
    dashed: true,
  });

  // Merchant node on Unichain (home lane)
  const payoutPulse = inSweep && u >= 0.64 && u < 0.88 ? (u - 0.64) / 0.24 : 0;
  drawMerchantNode(
    ctx,
    merchantX,
    uniY,
    payoutPulse,
    paid ? '+0.997 USDC' : undefined,
  );

  // Micropayment dots flowing from buyers into vaults
  for (const p of BASE_PAYMENTS) {
    if (t >= p.start && t <= p.end) {
      const m = easeInOutCubic((t - p.start) / (p.end - p.start));
      drawDot(
        ctx,
        lerp(buyerX + 10, vaultX - 64, m),
        baseY + p.dy * (1 - m * 0.85),
        4.8,
        PALETTE.base,
        0.5,
      );
    }
  }
  for (const p of UNI_PAYMENTS) {
    if (t >= p.start && t <= p.end) {
      const m = easeInOutCubic((t - p.start) / (p.end - p.start));
      drawDot(
        ctx,
        lerp(buyerX + 10, vaultX - 64, m),
        uniY,
        4.8,
        PALETTE.unichain,
        0.5,
      );
    }
  }

  // Vault gauges
  const arrivedBase = BASE_PAYMENTS.filter((p) => t >= p.end).length;
  const baseTenths = debited ? 0 : 6 + arrivedBase;
  const baseText = `${(baseTenths / 10).toFixed(2)} / 1.00`;

  drawVaultGauge(ctx, {
    x: vaultX,
    y: baseY,
    ratio: baseTenths / 10,
    valueText: baseText,
    color: PALETTE.base,
    reserved: inSweep && u < 0.38,
    committed: inSweep && u >= 0.2 && u < 0.44,
  });

  drawVaultGauge(ctx, {
    x: vaultX,
    y: uniY,
    ratio: 0.2,
    valueText: '0.20 / 1.00',
    color: PALETTE.unichain,
  });

  // Reactive callback rays (prepare & commit)
  if (inSweep && u < 0.2) {
    const p = u / 0.2;
    drawPulseRay(ctx, lhX, lhY + 12, vaultX, baseY - 22, p);
    drawPulseRay(ctx, lhX, lhY + 12, poolX, uniY - 34, p);
  } else if (inSweep && u >= 0.2 && u < 0.38) {
    const p = (u - 0.2) / 0.18;
    drawPulseRay(ctx, lhX, lhY + 12, poolX, baseY - 34, p);
    drawPulseRay(ctx, lhX, lhY + 12, poolX, uniY - 34, p);
  }

  // Simultaneous horizontal debit (Base vault -> Base LP basin)
  // and destination payout (Unichain LP basin -> Merchant) — never crossing lanes
  if (inSweep && u >= 0.38 && u < 0.66) {
    const move = easeInOutCubic((u - 0.38) / 0.28);
    const debitX = lerp(vaultX + 64, poolX, move);
    const payoutX = lerp(poolX, merchantX - 36, move);
    const sinkScale = move > 0.85 ? 1 - (move - 0.85) / 0.15 : 1;
    const riseScale = move < 0.15 ? move / 0.15 : 1;

    drawDot(ctx, debitX, baseY, 10.5 * sinkScale, PALETTE.base, 0.8, '1.00');
    drawDot(
      ctx,
      payoutX,
      uniY,
      10.3 * riseScale,
      PALETTE.unichain,
      0.8,
      '0.997',
    );
  }

  drawStepTicker(ctx, SCENE_W / 2, 404, activeStep);
}

export function HeroCanvas() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return undefined;
    const ctx = canvas.getContext('2d');
    if (!ctx) return undefined;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = SCENE_W * dpr;
    canvas.height = SCENE_H * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const reducedMotion = window.matchMedia(
      '(prefers-reduced-motion: reduce)',
    ).matches;

    if (reducedMotion) {
      // Static mid-sweep frame showing simultaneous debit & payout
      renderScene(ctx, 6.7);
      return undefined;
    }

    let frameId = 0;
    const startMs = performance.now();

    const tick = (now: number) => {
      const elapsed = ((now - startMs) / 1000) % LOOP_DURATION;
      renderScene(ctx, elapsed);
      frameId = window.requestAnimationFrame(tick);
    };

    frameId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(frameId);
  }, []);

  return (
    <canvas
      ref={canvasRef}
      className="tp-hero-canvas"
      role="img"
      aria-label="Animated diagram of Tidepool: micropayments enter non-custodial Base Sepolia and Unichain Sepolia vaults, Reactive Lasna coordinates prepare and commit callbacks, and Base LP debit occurs simultaneously with Unichain LP payout to the merchant without bridging."
    />
  );
}
