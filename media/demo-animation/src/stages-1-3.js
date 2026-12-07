/* global window */
(function initStages1To3() {
  const ns = (window.TidepoolDemo = window.TidepoolDemo || {});
  const c = ns.core;

  function renderPayments(ctx, payments, t, xFrom, xTo, y, color) {
    for (let i = 0; i < payments.length; i += 1) {
      const p = payments[i];
      if (t >= p.start && t <= p.end) {
        const u = c.easeInOutCubic((t - p.start) / (p.end - p.start));
        const px = c.lerp(xFrom + (p.xJitter || 0), xTo, u);
        const py = y + (p.yOffset || 0) * (1 - u * 0.85);
        c.drawDot(ctx, {
          x: px,
          y: py,
          atomic: p.atomic,
          color,
          glow: 0.45,
        });
      }
    }
  }

  function countArrivedAtomic(payments, t) {
    let total = 0n;
    for (let i = 0; i < payments.length; i += 1) {
      if (t >= payments[i].end) {
        total += payments[i].atomic;
      }
    }
    return total;
  }

  function evaluateSweepPhase(t, start, dur) {
    if (t < start || t > start + dur) {
      return { active: false, u: t > start + dur ? 1 : 0, step: -1 };
    }
    const u = (t - start) / dur;
    let step = 0;
    if (u >= 0.76) step = 4;
    else if (u >= 0.6) step = 3;
    else if (u >= 0.42) step = 2;
    else if (u >= 0.22) step = 1;
    return { active: true, u, step };
  }

  function drawSweepEffects(ctx, opts) {
    const {
      u,
      lighthousePos,
      srcVaultPos,
      srcPoolPos,
      dstPoolPos,
      merchantPos,
      protocolPos,
      srcColor,
      dstColor,
    } = opts;

    // 1. Prepare pulse (0.00 - 0.22)
    if (u >= 0 && u < 0.22) {
      const p = u / 0.22;
      c.drawPulseRay(ctx, {
        x1: lighthousePos.x,
        y1: lighthousePos.y,
        x2: srcVaultPos.x,
        y2: srcVaultPos.y,
        progress: p,
      });
      c.drawPulseRay(ctx, {
        x1: lighthousePos.x,
        y1: lighthousePos.y,
        x2: dstPoolPos.x,
        y2: dstPoolPos.y,
        progress: p,
      });
    }

    // 2. Commit pulse (0.22 - 0.42)
    if (u >= 0.22 && u < 0.42) {
      const p = (u - 0.22) / 0.2;
      c.drawPulseRay(ctx, {
        x1: lighthousePos.x,
        y1: lighthousePos.y,
        x2: srcPoolPos.x,
        y2: srcPoolPos.y,
        progress: p,
      });
      c.drawPulseRay(ctx, {
        x1: lighthousePos.x,
        y1: lighthousePos.y,
        x2: dstPoolPos.x,
        y2: dstPoolPos.y,
        progress: p,
      });
    }

    // 3 & 4. Simultaneous horizontal debit (1.00) & payout (0.997)
    if (u >= 0.42 && u < 0.66) {
      const move = c.easeInOutCubic((u - 0.42) / 0.24);
      const debitX = c.lerp(srcVaultPos.x, srcPoolPos.x, move);
      const payoutX = c.lerp(dstPoolPos.x, merchantPos.x, move);
      c.drawDot(ctx, {
        x: debitX,
        y: srcVaultPos.y,
        atomic: 1000000n,
        color: srcColor,
        glow: 0.7,
        label: '1.00',
      });
      c.drawDot(ctx, {
        x: payoutX,
        y: dstPoolPos.y,
        atomic: 997000n,
        color: dstColor,
        glow: 0.7,
        label: '0.997',
      });
    }

    // 5. Fee spark split: 0.003 -> 0.002 LP + 0.001 protocol (0.64 - 0.84)
    if (u >= 0.64 && u < 0.84) {
      const split = c.easeInOutCubic((u - 0.64) / 0.2);
      c.drawFeeSpark(ctx, {
        x: srcPoolPos.x - 16,
        y: srcPoolPos.y - 42 - split * 14,
        alpha: 1 - split * 0.35,
        label: split < 0.35 ? '0.003' : '+0.002',
      });
      if (protocolPos) {
        const px = c.lerp(srcPoolPos.x + 28, protocolPos.x, split);
        const py =
          c.lerp(srcPoolPos.y, protocolPos.y, split) +
          Math.sin(split * Math.PI) * 26;
        c.drawFeeSpark(ctx, {
          x: px,
          y: py,
          alpha: 1,
          label: '0.001',
        });
      }
    }
  }

  function createStage1(seed) {
    const rng = c.createRng(`${seed}-s1`);
    const baseBuyers = [-68, -22, 24, 68].map((dy, idx) => ({
      x: 240 + (idx % 2) * 32,
      y: 390 + dy,
      dy,
    }));
    const uniBuyer = { x: 240, y: 690 };

    const uniPayments = [
      { start: 2.0, end: 2.75, atomic: 100000n, yOffset: 0 },
    ];
    const basePayments = [];
    for (let i = 0; i < 10; i += 1) {
      const buyer = baseBuyers[i % baseBuyers.length];
      const start = 3.8 + i * 1.32;
      const dur = 0.72 + rng() * 0.14;
      basePayments.push({
        start,
        end: start + dur,
        atomic: 100000n,
        xJitter: buyer.x - 240,
        yOffset: buyer.dy,
      });
    }

    return {
      id: 1,
      name: 'Problem',
      duration: 23,
      render(ctx, t) {
        c.drawBackground(ctx, true);

        const baseY = 390;
        const uniY = 690;
        c.drawLane(ctx, {
          x1: 180,
          x2: 1740,
          y: baseY,
          color: c.PALETTE.base,
          label: 'Base',
        });
        c.drawLane(ctx, {
          x1: 180,
          x2: 1740,
          y: uniY,
          color: c.PALETTE.unichain,
          label: 'Unichain',
        });

        // Buyers
        for (let i = 0; i < baseBuyers.length; i += 1) {
          const b = baseBuyers[i];
          const firing = basePayments.some(
            (p) =>
              p.yOffset === b.dy && t >= p.start - 0.12 && t <= p.start + 0.3,
          );
          c.drawBuyer(ctx, {
            x: b.x,
            y: b.y,
            color: c.PALETTE.base,
            pulse: firing ? 1 : 0,
          });
        }
        const uniFiring = t >= 1.85 && t <= 2.35;
        c.drawBuyer(ctx, {
          x: uniBuyer.x,
          y: uniBuyer.y,
          color: c.PALETTE.unichain,
          pulse: uniFiring ? 1 : 0,
        });

        // Merchant octopus (body sits in home lane: Unichain)
        const merchantX = 1320;
        const baseVaultX = 1040;
        const uniVaultX = 1040;

        c.drawOctopus(ctx, {
          x: merchantX,
          y: uniY,
          tentacleTips: [
            { x: baseVaultX + 86, y: baseY },
            { x: uniVaultX + 86, y: uniY },
          ],
          label: 'Merchant',
        });

        // Payments
        renderPayments(
          ctx,
          basePayments,
          t,
          240,
          baseVaultX - 86,
          baseY,
          c.PALETTE.base,
        );
        renderPayments(
          ctx,
          uniPayments,
          t,
          240,
          uniVaultX - 86,
          uniY,
          c.PALETTE.unichain,
        );

        // Vault fill gauges
        const baseAtomic = countArrivedAtomic(basePayments, t);
        const uniAtomic = countArrivedAtomic(uniPayments, t);

        c.drawVaultGauge(ctx, {
          x: baseVaultX,
          y: baseY,
          atomic: baseAtomic,
          color: c.PALETTE.base,
        });
        c.drawVaultGauge(ctx, {
          x: uniVaultX,
          y: uniY,
          atomic: uniAtomic,
          color: c.PALETTE.unichain,
        });

        // Stranded 1.00 droplet badge once Base vault fills
        if (baseAtomic >= 1000000n) {
          const pulse = 0.5 + 0.5 * Math.sin((t - 16.5) * 4);
          c.drawDot(ctx, {
            x: baseVaultX,
            y: baseY - 62,
            atomic: 1000000n,
            color: c.PALETTE.base,
            glow: 0.4 + pulse * 0.4,
            label: '1.00 stuck',
          });
        }

        // Bills mark on Unichain lane
        const billsPulse = t > 16 ? 0.5 + 0.5 * Math.sin((t - 16) * 4.5) : 0.15;
        c.drawBillsMark(ctx, {
          x: 1580,
          y: uniY,
          pulse: billsPulse,
        });

        c.drawCaption(
          ctx,
          'paid here · spends there',
          990,
          c.smoothWindow(t, 1.0, 2.2),
        );
      },
    };
  }

  function createStage2(seed) {
    const rng = c.createRng(`${seed}-s2`);
    const baseY = 430;
    const uniY = 740;

    const baseBuyers = [-54, -18, 18, 54].map((dy, idx) => ({
      x: 220 + (idx % 2) * 28,
      y: baseY + dy,
      dy,
    }));

    const basePayments = [];
    for (let i = 0; i < 4; i += 1) {
      const buyer = baseBuyers[i % baseBuyers.length];
      const start = 2.8 + i * 1.25;
      const dur = 0.72 + rng() * 0.12;
      basePayments.push({
        start,
        end: start + dur,
        atomic: 100000n,
        xJitter: buyer.x - 220,
        yOffset: buyer.dy,
      });
    }

    const sweepStart = 8.8;
    const sweepDur = 11.4;

    return {
      id: 2,
      name: 'Two roles + first sweep',
      duration: 26,
      render(ctx, t) {
        c.drawBackground(ctx, true);

        const roleAlpha = c.smoothWindow(t, 0.2, 1.8);
        const lhPos = { x: 960, y: 145 };
        const merchantPos = { x: 900, y: uniY };
        const baseVaultPos = { x: 700, y: baseY };
        const uniVaultPos = { x: 700, y: uniY };
        const basePoolPos = { x: 1440, y: baseY };
        const uniPoolPos = { x: 1440, y: uniY };
        const protocolPos = { x: 1680, y: baseY };

        c.drawLane(ctx, {
          x1: 160,
          x2: 1760,
          y: baseY,
          color: c.PALETTE.base,
          label: 'Base',
        });
        c.drawLane(ctx, {
          x1: 160,
          x2: 1760,
          y: uniY,
          color: c.PALETTE.unichain,
          label: 'Unichain',
        });

        // Buyers
        for (let i = 0; i < baseBuyers.length; i += 1) {
          const b = baseBuyers[i];
          const firing = basePayments.some(
            (p) =>
              p.yOffset === b.dy && t >= p.start - 0.1 && t <= p.start + 0.3,
          );
          c.drawBuyer(ctx, {
            x: b.x,
            y: b.y,
            color: c.PALETTE.base,
            pulse: firing ? 1 : 0,
          });
        }
        c.drawBuyer(ctx, {
          x: 220,
          y: uniY,
          color: c.PALETTE.unichain,
        });

        const sweep = evaluateSweepPhase(t, sweepStart, sweepDur);
        const debited = t >= sweepStart + sweepDur * 0.42;
        const paid = t >= sweepStart + sweepDur * 0.66;
        const finalized = t >= sweepStart + sweepDur * 0.76;

        // Reactive lighthouse
        let lhPulse = 0;
        if (sweep.active && sweep.u < 0.22) lhPulse = sweep.u / 0.22;
        else if (sweep.active && sweep.u >= 0.22 && sweep.u < 0.42)
          lhPulse = (sweep.u - 0.22) / 0.2;
        else if (sweep.active && sweep.u >= 0.76 && sweep.u < 0.96)
          lhPulse = (sweep.u - 0.76) / 0.2;

        c.drawLighthouse(ctx, {
          x: lhPos.x,
          y: lhPos.y,
          alpha: roleAlpha,
          pulse: lhPulse,
          label: 'Reactive Network',
        });

        // Role label for LP column
        ctx.save();
        ctx.globalAlpha = roleAlpha;
        ctx.font = `600 17px ${c.FONT_SANS}`;
        ctx.fillStyle = c.PALETTE.textBright;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'bottom';
        ctx.fillText('Liquidity providers', basePoolPos.x, baseY - 98);
        ctx.restore();

        // LP pools
        const reserved = sweep.active && sweep.u < 0.66;
        const committed = sweep.active && sweep.u >= 0.22 && sweep.u < 0.76;
        const basePoolBalance = paid ? 6000000n : 5000000n;
        const uniPoolBalance = paid ? 4003000n : 5000000n;
        const poolRipple =
          sweep.active && sweep.u >= 0.64 && sweep.u < 0.9
            ? (sweep.u - 0.64) / 0.26
            : 0;

        c.drawLpBasin(ctx, {
          x: basePoolPos.x,
          y: basePoolPos.y,
          color: c.PALETTE.base,
          alpha: roleAlpha,
          reserved,
          committed,
          ripple: poolRipple,
          feeText: paid ? '+0.002 LP fee' : undefined,
          subLabel: `${c.formatUsdc(basePoolBalance, 2)} USDC`,
          seed: 101,
          dotCount: paid ? 8 : 6,
        });

        c.drawLpBasin(ctx, {
          x: uniPoolPos.x,
          y: uniPoolPos.y,
          color: c.PALETTE.unichain,
          alpha: roleAlpha,
          reserved,
          committed,
          ripple: poolRipple,
          subLabel: `${c.formatUsdc(uniPoolBalance, 2)} USDC`,
          seed: 202,
          dotCount: paid ? 4 : 6,
        });

        c.drawProtocolMark(ctx, {
          x: protocolPos.x,
          y: protocolPos.y,
          alpha: roleAlpha,
          feeText: paid ? '+0.001' : undefined,
          pulse: sweep.active && sweep.u >= 0.75 && sweep.u < 0.92 ? 1 : 0,
        });

        // Merchant octopus
        const payoutPulse =
          sweep.active && sweep.u >= 0.64 && sweep.u < 0.85
            ? (sweep.u - 0.64) / 0.21
            : 0;
        c.drawOctopus(ctx, {
          x: merchantPos.x,
          y: merchantPos.y,
          tentacleTips: [
            { x: baseVaultPos.x + 86, y: baseY },
            { x: uniVaultPos.x + 86, y: uniY },
          ],
          label: 'Merchant',
          payoutPulse,
          balanceLabel: paid ? '+0.997 USDC' : undefined,
        });

        // Incoming 0.10 payments
        renderPayments(
          ctx,
          basePayments,
          t,
          220,
          baseVaultPos.x - 86,
          baseY,
          c.PALETTE.base,
        );

        const baseAtomic = debited
          ? 0n
          : 600000n + countArrivedAtomic(basePayments, t);

        c.drawVaultGauge(ctx, {
          x: baseVaultPos.x,
          y: baseVaultPos.y,
          atomic: baseAtomic,
          color: c.PALETTE.base,
          reserved: sweep.active && sweep.u < 0.42,
          committed: sweep.active && sweep.u >= 0.22 && sweep.u < 0.45,
        });
        c.drawVaultGauge(ctx, {
          x: uniVaultPos.x,
          y: uniVaultPos.y,
          atomic: 100000n,
          color: c.PALETTE.unichain,
        });

        if (sweep.active) {
          drawSweepEffects(ctx, {
            u: sweep.u,
            lighthousePos: lhPos,
            srcVaultPos: baseVaultPos,
            srcPoolPos: basePoolPos,
            dstPoolPos: uniPoolPos,
            merchantPos,
            protocolPos,
            srcColor: c.PALETTE.base,
            dstColor: c.PALETTE.unichain,
          });
        }

        const tickerStep = finalized ? 4 : sweep.active ? sweep.step : -1;
        c.drawStepTicker(ctx, {
          x: 960,
          y: 910,
          activeIndex: tickerStep,
          alpha: c.smoothWindow(t, 7.6, 8.6),
        });

        c.drawCaption(
          ctx,
          'nothing is bridged',
          995,
          c.smoothWindow(t, 1.2, 2.4),
        );
      },
    };
  }

  function createStage3(seed) {
    const rng = c.createRng(`${seed}-s3`);
    const laneYs = [255, 395, 535, 675, 815];
    const baseY = laneYs[0];
    const uniY = laneYs[2];
    const roadY = laneYs[3];

    // 30 buyers split across the 2 bright lanes, clear of lane labels
    const buyers = [];
    for (let i = 0; i < 15; i += 1) {
      const col = Math.floor(i / 3);
      const row = i % 3;
      buyers.push({
        x: 245 + col * 42,
        y: baseY - 34 + row * 34,
        laneY: baseY,
        color: c.PALETTE.base,
      });
    }
    for (let i = 0; i < 15; i += 1) {
      const col = Math.floor(i / 3);
      const row = i % 3;
      buyers.push({
        x: 245 + col * 42,
        y: uniY - 34 + row * 34,
        laneY: uniY,
        color: c.PALETTE.unichain,
      });
    }

    // 3 merchants with 3 different home lanes
    const merchants = [
      {
        id: 'm1',
        x: 1060,
        homeY: baseY,
        srcY: uniY,
        dstY: baseY,
        srcColor: c.PALETTE.unichain,
        dstColor: c.PALETTE.base,
        vaultX: 730,
      },
      {
        id: 'm2',
        x: 1210,
        homeY: uniY,
        srcY: baseY,
        dstY: uniY,
        srcColor: c.PALETTE.base,
        dstColor: c.PALETTE.unichain,
        vaultX: 730,
      },
      {
        id: 'm3',
        x: 1360,
        homeY: roadY,
        srcY: baseY,
        dstY: uniY,
        srcColor: c.PALETTE.base,
        dstColor: c.PALETTE.unichain,
        vaultX: 890,
      },
    ];

    // Generate dense deterministic micropayments
    const stream = [];
    for (let i = 0; i < 72; i += 1) {
      const b = buyers[i % buyers.length];
      const start = 0.6 + i * 0.35 + rng() * 0.15;
      const dur = 0.65 + rng() * 0.22;
      const onBase = b.laneY === baseY;
      const targetVaultX = onBase ? (i % 3 === 2 ? 890 : 730) : 730;
      stream.push({
        start,
        end: start + dur,
        atomic: rng() > 0.72 ? 250000n : 100000n,
        buyer: b,
        targetX: targetVaultX - 75,
        laneY: b.laneY,
        color: b.color,
      });
    }

    // Overlapping sweeps across the 26s stage
    const sweeps = [
      { merchantIdx: 1, start: 2.8, dur: 6.0 },
      { merchantIdx: 0, start: 5.2, dur: 6.0 },
      { merchantIdx: 2, start: 7.8, dur: 6.0 },
      { merchantIdx: 1, start: 11.4, dur: 6.0 },
      { merchantIdx: 0, start: 14.0, dur: 6.0 },
      { merchantIdx: 2, start: 17.2, dur: 6.0 },
      { merchantIdx: 1, start: 20.0, dur: 6.0 },
    ];

    return {
      id: 3,
      name: 'Scale',
      duration: 26,
      render(ctx, t) {
        c.drawBackground(ctx, true);

        const lhPos = { x: 960, y: 100 };
        const poolX = 1585;
        const protocolByY = {
          [baseY]: { x: 1760, y: baseY },
          [uniY]: { x: 1760, y: uniY },
        };

        // 2 bright lanes + 3 dim dashed lanes
        c.drawLane(ctx, {
          x1: 140,
          x2: 1810,
          y: laneYs[0],
          color: c.PALETTE.base,
          label: 'Base',
          bandHalf: 24,
        });
        c.drawLane(ctx, {
          x1: 140,
          x2: 1810,
          y: laneYs[1],
          color: c.PALETTE.slate,
          label: 'roadmap',
          dashed: true,
          bandHalf: 20,
        });
        c.drawLane(ctx, {
          x1: 140,
          x2: 1810,
          y: laneYs[2],
          color: c.PALETTE.unichain,
          label: 'Unichain',
          bandHalf: 24,
        });
        c.drawLane(ctx, {
          x1: 140,
          x2: 1810,
          y: laneYs[3],
          color: c.PALETTE.slate,
          dashed: true,
          bandHalf: 20,
        });
        c.drawLane(ctx, {
          x1: 140,
          x2: 1810,
          y: laneYs[4],
          color: c.PALETTE.slate,
          dashed: true,
          bandHalf: 20,
        });

        // 30 buyers
        for (let i = 0; i < buyers.length; i += 1) {
          const b = buyers[i];
          c.drawBuyer(ctx, {
            x: b.x,
            y: b.y,
            color: b.color,
            radius: 7.5,
          });
        }

        // Active sweep checks
        let maxLhPulse = 0;
        let basePoolReserved = false;
        let uniPoolReserved = false;
        let anyFee = false;

        for (let s = 0; s < sweeps.length; s += 1) {
          const sw = sweeps[s];
          const ev = evaluateSweepPhase(t, sw.start, sw.dur);
          if (ev.active) {
            if (ev.u < 0.42) {
              maxLhPulse = Math.max(maxLhPulse, (ev.u % 0.22) / 0.22);
            }
            if (ev.u < 0.72) {
              basePoolReserved = true;
              uniPoolReserved = true;
            }
          }
          if (t >= sw.start + sw.dur * 0.66) {
            anyFee = true;
          }
        }

        c.drawLighthouse(ctx, {
          x: lhPos.x,
          y: lhPos.y,
          pulse: maxLhPulse,
          label: 'Reactive',
        });

        // LP basins on all 5 lanes (2 bright, 3 dim)
        for (let l = 0; l < laneYs.length; l += 1) {
          const y = laneYs[l];
          const isBase = l === 0;
          const isUni = l === 2;
          const dashed = !isBase && !isUni;
          c.drawLpBasin(ctx, {
            x: poolX,
            y,
            color: isBase
              ? c.PALETTE.base
              : isUni
                ? c.PALETTE.unichain
                : c.PALETTE.slate,
            radius: dashed ? 36 : 48,
            dashed,
            reserved: !dashed && (isBase ? basePoolReserved : uniPoolReserved),
            seed: 300 + l * 19,
            dotCount: 5,
          });
        }

        c.drawProtocolMark(ctx, {
          x: protocolByY[baseY].x,
          y: protocolByY[baseY].y,
          feeText: anyFee ? '+fees' : undefined,
        });
        c.drawProtocolMark(ctx, {
          x: protocolByY[uniY].x,
          y: protocolByY[uniY].y,
          feeText: anyFee ? '+fees' : undefined,
        });

        // 3 merchants in 3 different home lanes
        for (let m = 0; m < merchants.length; m += 1) {
          const merch = merchants[m];
          const tips = laneYs.map((ly) => ({
            x: merch.vaultX + 70,
            y: ly,
            dashed: ly !== baseY && ly !== uniY,
          }));
          c.drawOctopus(ctx, {
            x: merch.x,
            y: merch.homeY,
            scale: 0.76,
            tentacleTips: tips,
          });
        }

        // Streamed micropayments
        for (let i = 0; i < stream.length; i += 1) {
          const p = stream[i];
          if (t >= p.start && t <= p.end) {
            const u = c.easeInOutCubic((t - p.start) / (p.end - p.start));
            c.drawDot(ctx, {
              x: c.lerp(p.buyer.x, p.targetX, u),
              y: c.lerp(p.buyer.y, p.laneY, u),
              atomic: p.atomic,
              color: p.color,
              glow: 0.3,
            });
          }
        }

        // Vault gauges on bright lanes
        const v1Sweep = sweeps.some(
          (s) => s.merchantIdx === 0 && t >= s.start && t <= s.start + s.dur,
        );
        const v2Sweep = sweeps.some(
          (s) => s.merchantIdx === 1 && t >= s.start && t <= s.start + s.dur,
        );
        const v3Sweep = sweeps.some(
          (s) => s.merchantIdx === 2 && t >= s.start && t <= s.start + s.dur,
        );

        const modCycle = (offset) =>
          BigInt(Math.floor(((t * 1.4 + offset) % 10) + 1)) * 100000n;

        c.drawVaultGauge(ctx, {
          x: 730,
          y: baseY,
          atomic: v2Sweep ? 1000000n : modCycle(4),
          color: c.PALETTE.base,
          width: 146,
          height: 46,
          compact: true,
          reserved: v2Sweep,
        });
        c.drawVaultGauge(ctx, {
          x: 730,
          y: uniY,
          atomic: v1Sweep ? 1000000n : modCycle(1),
          color: c.PALETTE.unichain,
          width: 146,
          height: 46,
          compact: true,
          reserved: v1Sweep,
        });
        c.drawVaultGauge(ctx, {
          x: 890,
          y: baseY - 56,
          atomic: v3Sweep ? 1000000n : modCycle(7),
          color: c.PALETTE.base,
          width: 136,
          height: 42,
          compact: true,
          reserved: v3Sweep,
        });

        // Overlapping sweep animations
        for (let s = 0; s < sweeps.length; s += 1) {
          const sw = sweeps[s];
          const ev = evaluateSweepPhase(t, sw.start, sw.dur);
          if (!ev.active) continue;
          const merch = merchants[sw.merchantIdx];
          drawSweepEffects(ctx, {
            u: ev.u,
            lighthousePos: lhPos,
            srcVaultPos: { x: merch.vaultX, y: merch.srcY },
            srcPoolPos: { x: poolX, y: merch.srcY },
            dstPoolPos: { x: poolX, y: merch.dstY },
            merchantPos: { x: merch.x, y: merch.dstY },
            protocolPos: protocolByY[merch.srcY],
            srcColor: merch.srcColor,
            dstColor: merch.dstColor,
          });
        }

        c.drawCaption(ctx, 'many buyers · one sweep rule', 990, 1);
      },
    };
  }

  ns.stages1To3 = {
    createStage1,
    createStage2,
    createStage3,
  };
})();
