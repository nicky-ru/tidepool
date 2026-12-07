/* global window, document, requestAnimationFrame, performance, URLSearchParams */
(function initMain() {
  const ns = (window.TidepoolDemo = window.TidepoolDemo || {});
  const c = ns.core;
  const s13 = ns.stages1To3;
  const s45 = ns.stages4And5;

  const params = new URLSearchParams(window.location.search);
  const seed = params.get('seed') || '402';
  const labels = params.get('labels') === '1';
  const bg = params.get('bg') || '';
  const initialSteps = params.get('steps') || '0';
  const initialTimeParam = params.get('t');
  const startStageParam = parseInt(params.get('stage') || '1', 10);

  let hudVisible = params.get('hud') === '1';
  let loopEnabled = params.get('loop') !== '0';

  const canvas = document.getElementById('stage');
  const ctx = canvas.getContext('2d');
  const hudEl = document.getElementById('hud');
  const hudStageEl = document.getElementById('hud-stage');
  const hudTimeEl = document.getElementById('hud-time');
  const hudLoopEl = document.getElementById('hud-loop');
  const hudHintsEl = document.getElementById('hud-hints');

  function buildStages() {
    return [
      s13.createStage1(seed),
      s13.createStage2(seed),
      s13.createStage3(seed),
      s45.createStage4(seed, { labels }),
      s45.createStage5(seed, { bg, steps: initialSteps }),
    ];
  }

  const stages = buildStages();
  let stageIdx = Number.isNaN(startStageParam)
    ? 0
    : c.clamp(startStageParam - 1, 0, stages.length - 1);

  let stageStartMs = performance.now();
  let fixedTime =
    initialTimeParam !== null && !Number.isNaN(parseFloat(initialTimeParam))
      ? Math.max(0, parseFloat(initialTimeParam))
      : null;

  function applyBodyStyle(stage) {
    document.body.classList.remove('bg-transparent', 'bg-green');
    if (stage.id === 5) {
      document.body.classList.add(
        stage.bgMode === 'green' ? 'bg-green' : 'bg-transparent',
      );
    }
  }

  function updateHud(stage, elapsed) {
    if (!hudVisible) {
      hudEl.classList.add('hidden');
      return;
    }
    hudEl.classList.remove('hidden');
    hudStageEl.textContent = `Stage ${stage.id}/5 · ${stage.name}`;
    hudTimeEl.textContent = `${elapsed.toFixed(1)}s / ${stage.duration}s`;
    hudLoopEl.textContent = loopEnabled ? 'LOOP ON' : 'HOLD';
    hudHintsEl.textContent =
      stage.id === 5
        ? 'Space: +0.10 · →/←: stage · R: reset · H: HUD'
        : '→/Space: next · ←: prev · R: restart · L: loop · H: HUD';
  }

  function setStage(newIdx) {
    stageIdx = (newIdx + stages.length) % stages.length;
    fixedTime = null;
    stageStartMs = performance.now();
    const stage = stages[stageIdx];
    if (stage.reset) stage.reset();
    applyBodyStyle(stage);
  }

  // Cursor auto-hide after 1.5s inactivity for clean screen recordings
  let cursorTimer = null;
  function showCursorTemporarily() {
    document.body.classList.remove('cursor-hidden');
    if (cursorTimer) window.clearTimeout(cursorTimer);
    cursorTimer = window.setTimeout(() => {
      document.body.classList.add('cursor-hidden');
    }, 1500);
  }
  window.addEventListener('mousemove', showCursorTemporarily, {
    passive: true,
  });
  showCursorTemporarily();

  window.addEventListener('keydown', (ev) => {
    const stage = stages[stageIdx];
    if (ev.code === 'ArrowRight') {
      ev.preventDefault();
      setStage(stageIdx + 1);
    } else if (ev.code === 'Space') {
      ev.preventDefault();
      const elapsed =
        fixedTime !== null
          ? fixedTime
          : (performance.now() - stageStartMs) / 1000;
      if (stage.onSpace && stage.onSpace(elapsed)) {
        return;
      }
      setStage(stageIdx + 1);
    } else if (ev.code === 'ArrowLeft') {
      ev.preventDefault();
      setStage(stageIdx - 1);
    } else if (ev.code === 'KeyR') {
      ev.preventDefault();
      fixedTime = null;
      stageStartMs = performance.now();
      if (stage.reset) stage.reset();
    } else if (ev.code === 'KeyH') {
      ev.preventDefault();
      hudVisible = !hudVisible;
    } else if (ev.code === 'KeyL') {
      ev.preventDefault();
      loopEnabled = !loopEnabled;
    }
  });

  // Expose read-only state for automated verification & screenshots
  window.__TIDEPOOL_DEMO__ = {
    getState() {
      const stage = stages[stageIdx];
      return {
        stageId: stage.id,
        stageName: stage.name,
        seed,
        labels,
        hudVisible,
        loopEnabled,
        width: canvas.width,
        height: canvas.height,
      };
    },
    jumpTo(stageNumber, seconds) {
      const idx = c.clamp(stageNumber - 1, 0, stages.length - 1);
      stageIdx = idx;
      const stage = stages[stageIdx];
      if (stage.reset) stage.reset();
      applyBodyStyle(stage);
      fixedTime = typeof seconds === 'number' ? Math.max(0, seconds) : null;
      stageStartMs = performance.now();
    },
  };

  applyBodyStyle(stages[stageIdx]);

  function tick(now) {
    const stage = stages[stageIdx];
    let elapsed = fixedTime !== null ? fixedTime : (now - stageStartMs) / 1000;

    if (fixedTime === null && elapsed > stage.duration) {
      if (loopEnabled && stage.id !== 5) {
        stageStartMs = now;
        elapsed = 0;
      } else {
        elapsed = stage.duration;
      }
    }

    stage.render(ctx, elapsed);
    updateHud(stage, elapsed);
    requestAnimationFrame(tick);
  }

  requestAnimationFrame(tick);
})();
