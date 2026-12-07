/* global window */
(function initStages4And5() {
  const ns = (window.TidepoolDemo = window.TidepoolDemo || {});
  const c = ns.core;

  function buildForceGraph(seed) {
    const rng = c.createRng(`${seed}-s4`);
    const nodeCount = 32;
    const nodes = [];

    for (let i = 0; i < nodeCount; i += 1) {
      const isBase = i % 2 === 0;
      const isMerchant = i % 4 === 0 || i % 5 === 0;
      const bandY = isBase
        ? 360 + (rng() - 0.5) * 210
        : 680 + (rng() - 0.5) * 210;
      const bandX = 280 + (i / nodeCount) * 1060 + (rng() - 0.5) * 140;
      nodes.push({
        id: i,
        x: bandX,
        y: bandY,
        vx: 0,
        vy: 0,
        isBase,
        isMerchant,
        color: isBase ? c.PALETTE.base : c.PALETTE.unichain,
        phase: rng() * Math.PI * 2,
      });
    }

    // Build same-chain edges (buyer -> merchant/peer)
    const edges = [];
    for (let i = 0; i < nodeCount; i += 1) {
      const a = nodes[i];
      const candidates = nodes.filter(
        (b) => b.id !== a.id && b.isBase === a.isBase,
      );
      candidates.sort(
        (p, q) =>
          Math.hypot(p.x - a.x, p.y - a.y) - Math.hypot(q.x - a.x, q.y - a.y),
      );
      for (let k = 0; k < 3 && k < candidates.length; k += 1) {
        const b = candidates[k];
        edges.push({
          from: a,
          to: b,
          curve: (rng() - 0.5) * 56,
          color: a.color,
        });
      }
    }

    // Deterministic force-directed relaxation
    for (let iter = 0; iter < 110; iter += 1) {
      for (let i = 0; i < nodes.length; i += 1) {
        for (let j = i + 1; j < nodes.length; j += 1) {
          const dx = nodes[j].x - nodes[i].x;
          const dy = nodes[j].y - nodes[i].y;
          const distSq = dx * dx + dy * dy + 1;
          if (distSq < 28000) {
            const f = 1900 / distSq;
            nodes[i].vx -= dx * f;
            nodes[i].vy -= dy * f;
            nodes[j].vx += dx * f;
            nodes[j].vy += dy * f;
          }
        }
      }
      for (let e = 0; e < edges.length; e += 1) {
        const edge = edges[e];
        const dx = edge.to.x - edge.from.x;
        const dy = edge.to.y - edge.from.y;
        const dist = Math.hypot(dx, dy) || 1;
        const pull = (dist - 165) * 0.012;
        edge.from.vx += (dx / dist) * pull;
        edge.from.vy += (dy / dist) * pull;
        edge.to.vx -= (dx / dist) * pull;
        edge.to.vy -= (dy / dist) * pull;
      }
      for (let i = 0; i < nodes.length; i += 1) {
        const n = nodes[i];
        n.x = c.clamp(n.x + n.vx * 0.35, 220, 1380);
        n.y = c.clamp(n.y + n.vy * 0.35, 210, 900);
        n.vx *= 0.65;
        n.vy *= 0.65;
      }
    }

    // Hundreds of micro-dots (320 continuous loops along graph edges)
    const microDots = [];
    for (let i = 0; i < 320; i += 1) {
      const edge = edges[i % edges.length];
      const period = 1.6 + rng() * 1.4;
      microDots.push({
        edge,
        period,
        offset: rng() * period,
        atomic: rng() > 0.78 ? 150000n : rng() > 0.35 ? 100000n : 50000n,
      });
    }

    return { nodes, edges, microDots };
  }

  function drawCalloutLabel(ctx, text, x, y, targetX, targetY, alpha) {
    if (alpha <= 0) return;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.strokeStyle = c.PALETTE.aqua;
    ctx.lineWidth = 1.5;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(x, y + 12);
    ctx.lineTo(targetX, targetY);
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.font = `600 18px ${c.FONT_SANS}`;
    const w = ctx.measureText(text).width + 26;
    c.drawRoundedRect(ctx, x - w / 2, y - 16, w, 32, 16);
    ctx.fillStyle = c.PALETTE.panel;
    ctx.fill();
    ctx.strokeStyle = c.PALETTE.aqua;
    ctx.lineWidth = 1.5;
    ctx.stroke();

    ctx.fillStyle = c.PALETTE.textBright;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, x, y + 1);
    ctx.restore();
  }

  function createStage4(seed, options) {
    const graph = buildForceGraph(seed);
    const showLabels = Boolean(options && options.labels);

    const lhPos = { x: 960, y: 118 };
    const basePool = { x: 1620, y: 390 };
    const uniPool = { x: 1620, y: 690 };
    const roadYs = [250, 390, 540, 690, 830];

    const sweepCycle = 4.6;

    return {
      id: 4,
      name: showLabels ? 'Swarm (labeled finale)' : 'Swarm (cold open)',
      duration: 24,
      render(ctx, t) {
        c.drawBackground(ctx, true);

        // Subtle horizontal lane guides
        for (let i = 0; i < roadYs.length; i += 1) {
          const y = roadYs[i];
          const isBase = i === 1;
          const isUni = i === 3;
          c.drawLane(ctx, {
            x1: 140,
            x2: 1780,
            y,
            color: isBase
              ? c.PALETTE.base
              : isUni
                ? c.PALETTE.unichain
                : c.PALETTE.slate,
            dashed: !isBase && !isUni,
            alpha: isBase || isUni ? 0.45 : 0.35,
            bandHalf: 18,
          });
        }

        // Graph edges
        ctx.save();
        ctx.lineWidth = 1.2;
        for (let i = 0; i < graph.edges.length; i += 1) {
          const e = graph.edges[i];
          const mx = (e.from.x + e.to.x) / 2;
          const my = (e.from.y + e.to.y) / 2 + e.curve;
          ctx.strokeStyle = c.hexToRgba(e.color, 0.16);
          ctx.beginPath();
          ctx.moveTo(e.from.x, e.from.y);
          ctx.quadraticCurveTo(mx, my, e.to.x, e.to.y);
          ctx.stroke();
        }
        ctx.restore();

        // Micro-dots streaming along edges (hundreds of dots)
        for (let i = 0; i < graph.microDots.length; i += 1) {
          const d = graph.microDots[i];
          const phase = ((t + d.offset) % d.period) / d.period;
          if (phase > 0.78) continue;
          const u = c.easeInOutCubic(phase / 0.78);
          const { from, to, curve } = d.edge;
          const mx = (from.x + to.x) / 2;
          const my = (from.y + to.y) / 2 + curve;
          const inv = 1 - u;
          const x = inv * inv * from.x + 2 * inv * u * mx + u * u * to.x;
          const y = inv * inv * from.y + 2 * inv * u * my + u * u * to.y;
          c.drawDot(ctx, {
            x,
            y,
            atomic: d.atomic,
            color: d.edge.color,
            alpha: 0.88,
          });
        }

        // Agent nodes (both buyers & merchants)
        const baseBuyers = graph.nodes.filter((n) => !n.isMerchant && n.isBase);
        const merchantNodesList = graph.nodes.filter((n) => n.isMerchant);
        const repBuyer = baseBuyers[0] || graph.nodes[0];
        const repMerchant = merchantNodesList[1] || merchantNodesList[0];

        for (let i = 0; i < graph.nodes.length; i += 1) {
          const n = graph.nodes[i];
          const bob = Math.sin(t * 1.4 + n.phase) * 3;
          const nx = n.x;
          const ny = n.y + bob;
          if (n.isMerchant) {
            c.drawOctopus(ctx, {
              x: nx,
              y: ny,
              scale: 0.5,
              tentacleTips: [],
            });
          } else {
            c.drawBuyer(ctx, {
              x: nx,
              y: ny,
              color: n.color,
              radius: 9,
            });
          }
        }

        // Periodic sweeps with lighthouse pulses
        const sweepLocal = t % sweepCycle;
        const sweepU = sweepLocal / sweepCycle;
        const cycleIdx = Math.floor(t / sweepCycle);
        const merchantNodes = graph.nodes.filter((n) => n.isMerchant);
        const activeMerch =
          merchantNodes[cycleIdx % merchantNodes.length] || graph.nodes[0];

        const pulse =
          sweepU < 0.32 ? (sweepU % 0.16) / 0.16 : sweepU > 0.8 ? 0.3 : 0;

        c.drawLighthouse(ctx, {
          x: lhPos.x,
          y: lhPos.y,
          pulse,
        });

        // Expanding aqua pulse ring from lighthouse across the swarm
        if (sweepU < 0.45) {
          const ringR = c.easeInOutCubic(sweepU / 0.45) * 950;
          ctx.save();
          ctx.beginPath();
          ctx.arc(lhPos.x, lhPos.y, ringR, 0.12 * Math.PI, 0.88 * Math.PI);
          ctx.strokeStyle = c.hexToRgba(
            c.PALETTE.aqua,
            (1 - sweepU / 0.45) * 0.45,
          );
          ctx.lineWidth = 2;
          ctx.stroke();
          ctx.restore();
        }

        const poolReserved = sweepU < 0.65;
        const poolRipple =
          sweepU >= 0.55 && sweepU < 0.85 ? (sweepU - 0.55) / 0.3 : 0;

        c.drawLpBasin(ctx, {
          x: basePool.x,
          y: basePool.y,
          color: c.PALETTE.base,
          radius: 50,
          reserved: poolReserved,
          ripple: poolRipple,
          seed: 401,
          dotCount: 7,
        });
        c.drawLpBasin(ctx, {
          x: uniPool.x,
          y: uniPool.y,
          color: c.PALETTE.unichain,
          radius: 50,
          reserved: poolReserved,
          ripple: poolRipple,
          seed: 402,
          dotCount: 7,
        });

        // Sweep droplets along respective lanes
        if (sweepU >= 0.34 && sweepU < 0.68) {
          const move = c.easeInOutCubic((sweepU - 0.34) / 0.34);
          const srcX = c.lerp(activeMerch.x, basePool.x, move);
          const dstX = c.lerp(uniPool.x, activeMerch.x, move);
          c.drawDot(ctx, {
            x: srcX,
            y: basePool.y,
            atomic: 1000000n,
            color: c.PALETTE.base,
            glow: 0.65,
          });
          c.drawDot(ctx, {
            x: dstX,
            y: uniPool.y,
            atomic: 997000n,
            color: c.PALETTE.unichain,
            glow: 0.65,
          });
        }

        if (sweepU >= 0.62 && sweepU < 0.86) {
          const sp = (sweepU - 0.62) / 0.24;
          c.drawFeeSpark(ctx, {
            x: basePool.x + sp * 36,
            y: basePool.y - sp * 42,
            alpha: 1 - sp,
          });
        }

        // Labeled finale variant (?labels=1)
        if (showLabels) {
          const labelAlpha = c.smoothWindow(t, 0.4, 1.5);
          if (repBuyer) {
            drawCalloutLabel(
              ctx,
              'buyers',
              repBuyer.x - 40,
              140,
              repBuyer.x,
              repBuyer.y - 16,
              labelAlpha,
            );
          }
          if (repMerchant) {
            drawCalloutLabel(
              ctx,
              'merchants',
              repMerchant.x + 20,
              140,
              repMerchant.x,
              repMerchant.y - 22,
              labelAlpha,
            );
          }
          drawCalloutLabel(
            ctx,
            'Reactive',
            1140,
            100,
            lhPos.x + 20,
            lhPos.y,
            labelAlpha,
          );
          drawCalloutLabel(
            ctx,
            'LP pools',
            1620,
            270,
            basePool.x,
            basePool.y - 52,
            labelAlpha,
          );
        }
      },
    };
  }

  function createStage5(_seed, options) {
    const bgMode = options && options.bg === 'green' ? 'green' : 'transparent';
    const initialSteps = Math.max(
      0,
      Math.min(10, Number((options && options.steps) || 0)),
    );

    let steps = initialSteps;
    let lastStepAt = -10;
    let displayRatio = initialSteps / 10;

    return {
      id: 5,
      name: 'Gauge overlay',
      duration: 25,
      bgMode,
      onSpace(elapsed) {
        if (steps < 10) {
          steps += 1;
          lastStepAt = elapsed;
        }
        return true;
      },
      reset() {
        steps = initialSteps;
        lastStepAt = -10;
        displayRatio = initialSteps / 10;
      },
      getSteps() {
        return steps;
      },
      render(ctx, t) {
        ctx.clearRect(0, 0, c.WIDTH, c.HEIGHT);
        if (bgMode === 'green') {
          ctx.fillStyle = '#00FF00';
          ctx.fillRect(0, 0, c.WIDTH, c.HEIGHT);
        }

        const panelW = 640;
        const panelH = 260;
        const px = (c.WIDTH - panelW) / 2;
        const py = (c.HEIGHT - panelH) / 2;

        const targetRatio = steps / 10;
        displayRatio += (targetRatio - displayRatio) * 0.16;

        const atomic = BigInt(steps) * 100000n;
        const full = atomic >= 1000000n;

        // Compact Tidepool Night overlay panel
        ctx.save();
        c.drawRoundedRect(ctx, px, py, panelW, panelH, 18);
        ctx.fillStyle = c.PALETTE.panel;
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = full ? c.PALETTE.aqua : c.PALETTE.grid;
        ctx.stroke();

        // Header
        ctx.font = `600 18px ${c.FONT_SANS}`;
        ctx.fillStyle = c.PALETTE.textBright;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText('Base vault', px + 34, py + 42);

        ctx.font = `500 14px ${c.FONT_MONO}`;
        ctx.fillStyle = full ? c.PALETTE.aqua : c.PALETTE.muted;
        ctx.textAlign = 'right';
        ctx.fillText(
          full ? 'sweep ready' : 'rule: sweep at 1.00',
          px + panelW - 34,
          py + 42,
        );

        // Large mono readout
        ctx.font = `700 44px ${c.FONT_MONO}`;
        ctx.fillStyle = full ? c.PALETTE.aqua : c.PALETTE.textBright;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(`${c.formatUsdc(atomic, 2)} / 1.00`, px + 34, py + 114);

        ctx.font = `600 18px ${c.FONT_MONO}`;
        ctx.fillStyle = c.PALETTE.muted;
        ctx.textAlign = 'right';
        ctx.fillText('USDC', px + panelW - 34, py + 120);

        // Precision 10-step bar
        const barX = px + 34;
        const barY = py + 178;
        const barW = panelW - 68;
        const barH = 26;

        c.drawRoundedRect(ctx, barX, barY, barW, barH, 8);
        ctx.fillStyle = '#070B14';
        ctx.fill();
        ctx.strokeStyle = c.PALETTE.grid;
        ctx.lineWidth = 1.5;
        ctx.stroke();

        if (displayRatio > 0.002) {
          c.drawRoundedRect(
            ctx,
            barX,
            barY,
            Math.max(12, barW * c.clamp(displayRatio, 0, 1)),
            barH,
            8,
          );
          ctx.fillStyle = full ? c.PALETTE.aqua : c.PALETTE.base;
          ctx.fill();
        }

        // 10 step divider notches
        ctx.strokeStyle = c.hexToRgba(c.PALETTE.bg, 0.75);
        ctx.lineWidth = 2;
        for (let i = 1; i < 10; i += 1) {
          const tx = barX + (barW * i) / 10;
          ctx.beginPath();
          ctx.moveTo(tx, barY + 2);
          ctx.lineTo(tx, barY + barH - 2);
          ctx.stroke();
        }

        // Threshold tick at 1.00
        ctx.strokeStyle = c.PALETTE.aqua;
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.moveTo(barX + barW - 1, barY - 8);
        ctx.lineTo(barX + barW - 1, barY + barH + 8);
        ctx.stroke();

        // Incoming 0.10 payment dot animation on Space
        const dt = t - lastStepAt;
        if (dt >= 0 && dt < 0.65) {
          const u = c.easeInOutCubic(dt / 0.65);
          const dotX = c.lerp(px - 60, barX + barW * targetRatio, u);
          const dotY = c.lerp(py + 191, barY + barH / 2, u);
          c.drawDot(ctx, {
            x: dotX,
            y: dotY,
            atomic: 100000n,
            color: c.PALETTE.base,
            glow: 0.6,
          });
        }

        ctx.restore();
      },
    };
  }

  ns.stages4And5 = {
    createStage4,
    createStage5,
  };
})();
