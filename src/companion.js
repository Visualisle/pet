"use strict";

const NIGHT_AGENT_IDS = new Set(["claude-code", "codex"]);
const TREAT_KINDS = new Set(["apple", "milk"]);
const BEDTIME_BLOCK_STATES = new Set(["error", "notification", "attention", "sweeping", "carrying"]);
const TREAT_BLOCK_STATES = new Set(["error", "notification", "sweeping", "carrying"]);

const ROAM_DELAY_MIN_MS = 30_000;
const ROAM_DELAY_MAX_MS = 58_000;
const ROAM_DISTANCE_X = 170;
const ROAM_DISTANCE_Y = 64;
const ROAM_MIN_STEP = 64;
const ROAM_DURATION_MIN_MS = 2_300;
const ROAM_DURATION_MAX_MS = 4_200;
const ROAM_SPEED_PX_PER_MS = 0.06;

const TREAT_SCENE_MS = {
  apple: 3_200,
  milk: 3_400,
};

const TREAT_RETRY_MS = 1_500;
const MANUAL_ROAM_RETRY_MS = 160;
const BEDTIME_CHECK_MS = 5_000;
const BEDTIME_LOOK_MIN_MS = 16_000;
const BEDTIME_LOOK_MAX_MS = 28_000;
const BEDTIME_LOOK_MS = 2_400;
const BEDTIME_RISE_MS = 700;
const BEDTIME_SETTLE_MS = 900;
const BEDTIME_PAUSE_MIN_MS = 10 * 60 * 1000;
const BEDTIME_PAUSE_MAX_MS = 15 * 60 * 1000;
const BEDTIME_MOVE_DURATION_MIN_MS = 2_100;
const BEDTIME_MOVE_DURATION_MAX_MS = 3_400;
const ROAM_VISUAL_PRIORITY = 1;
const BEDTIME_PRIORITY = 9;
const TREAT_PRIORITY = 9;

function clamp01(v) {
  return Math.max(0, Math.min(1, v));
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function easeInOut(t) {
  return t < 0.5
    ? 4 * t * t * t
    : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

function isBedtimeScene(kind) {
  return typeof kind === "string" && kind.startsWith("bedtime-");
}

module.exports = function initCompanion(ctx) {
  const setTimeoutFn = ctx.setTimeout || setTimeout;
  const clearTimeoutFn = ctx.clearTimeout || clearTimeout;
  const setIntervalFn = ctx.setInterval || setInterval;
  const clearIntervalFn = ctx.clearInterval || clearInterval;
  const nowFn = typeof ctx.now === "function" ? ctx.now : Date.now;
  const randomFn = typeof ctx.random === "function" ? ctx.random : Math.random;

  let roamTimer = null;
  let heartbeatTimer = null;
  let treatRetryTimer = null;
  let sceneTimer = null;
  let moveTimer = null;
  let moveToken = 0;
  let activeScene = null;
  let sceneVisible = false;
  let pendingTreat = null;
  let pendingManualRoam = false;
  let moveVisualClear = null;
  let manualRoamRetryTimer = null;
  let moveMotionState = null;

  let bedtimeActive = false;
  let bedtimePausedUntil = 0;
  let bedtimeLookTimer = null;
  let bedtimeMoveTimer = null;
  let lastInteractionAt = 0;

  function randInt(min, max) {
    const lo = Math.min(min, max);
    const hi = Math.max(min, max);
    return Math.round(lo + randomFn() * (hi - lo));
  }

  function clearScene() {
    activeScene = null;
    if (!sceneVisible) return;
    sceneVisible = false;
    ctx.sendToRenderer("companion-scene", null);
  }

  function getBounds() {
    return ctx.win && !ctx.win.isDestroyed() ? ctx.win.getBounds() : null;
  }

  function getBaseState() {
    if (typeof ctx.resolveBaseDisplayState === "function") return ctx.resolveBaseDisplayState();
    return ctx.currentState || "idle";
  }

  function hasTargetNightSession() {
    if (!ctx.sessions) return false;
    for (const session of ctx.sessions.values()) {
      if (!session || session.headless) continue;
      if (NIGHT_AGENT_IDS.has(session.agentId)) return true;
    }
    return false;
  }

  function canAnimate() {
    if (!ctx.win || ctx.win.isDestroyed()) return false;
    if (ctx.doNotDisturb || ctx.petHidden) return false;
    if (ctx.miniMode || ctx.miniTransitioning) return false;
    if (ctx.dragLocked || ctx.menuOpen) return false;
    return true;
  }

  function canRoam() {
    if (!canAnimate()) return false;
    if (bedtimeActive || activeScene || pendingTreat) return false;
    if (ctx.pendingPermissions && ctx.pendingPermissions.length) return false;
    return getBaseState() === "idle";
  }

  function canPlayManualRoamNow() {
    if (!pendingManualRoam) return false;
    if (!ctx.win || ctx.win.isDestroyed()) return false;
    if (ctx.doNotDisturb || ctx.petHidden) return false;
    if (ctx.miniMode || ctx.miniTransitioning) return false;
    if (ctx.dragLocked || ctx.menuOpen) return false;
    if (bedtimeActive || activeScene || pendingTreat) return false;
    if (ctx.pendingPermissions && ctx.pendingPermissions.length) return false;
    return !TREAT_BLOCK_STATES.has(getBaseState());
  }

  function isAfterBedtime() {
    const now = new Date(nowFn());
    const hour = now.getHours();
    return hour >= 22 || hour < 6;
  }

  function shouldRunBedtime() {
    if (!canAnimate()) return false;
    if (activeScene && !isBedtimeScene(activeScene)) return false;
    if (!isAfterBedtime()) return false;
    if (nowFn() < bedtimePausedUntil) return false;
    if (ctx.pendingPermissions && ctx.pendingPermissions.length) return false;
    if (!hasTargetNightSession()) return false;
    return !BEDTIME_BLOCK_STATES.has(getBaseState());
  }

  function canPlayTreatNow() {
    if (!pendingTreat) return false;
    if (!canAnimate() || bedtimeActive || activeScene) return false;
    if (ctx.pendingPermissions && ctx.pendingPermissions.length) return false;
    return !TREAT_BLOCK_STATES.has(getBaseState());
  }

  function maybeRepositionBubbles() {
    if (!ctx.bubbleFollowPet || typeof ctx.repositionBubbles !== "function") return;
    ctx.repositionBubbles();
  }

  function setMoveMotion(moving, facing) {
    const next = moving ? { moving: true, facing: facing === "left" ? "left" : "right" } : null;
    if (
      (moveMotionState === null && next === null) ||
      (moveMotionState && next
        && moveMotionState.moving === next.moving
        && moveMotionState.facing === next.facing)
    ) {
      return;
    }
    moveMotionState = next;
    if (typeof ctx.sendToRenderer === "function") {
      ctx.sendToRenderer("companion-motion", next || { moving: false, facing: null });
    }
  }

  function finishMove(callback) {
    if (typeof ctx.flushRuntimeStateToPrefs === "function") {
      try { ctx.flushRuntimeStateToPrefs(); } catch {}
    }
    if (typeof callback === "function") callback();
  }

  function clearMoveVisual() {
    if (typeof moveVisualClear !== "function") return;
    const clear = moveVisualClear;
    moveVisualClear = null;
    try { clear(); } catch {}
  }

  function setBedtimeVisual(state) {
    if (typeof ctx.setCompanionVisualState !== "function") return;
    ctx.setCompanionVisualState(state, null, BEDTIME_PRIORITY);
  }

  function resolveMoveHint(key) {
    if (!key || typeof ctx.resolveHint !== "function") return null;
    return ctx.resolveHint(key) || null;
  }

  function setMoveVisual(options = {}) {
    clearMoveVisual();
    if (!options.state || typeof ctx.setCompanionVisualState !== "function") return;
    ctx.setCompanionVisualState(
      options.state,
      resolveMoveHint(options.hintKey),
      Number.isFinite(options.priority) ? options.priority : undefined
    );
    moveVisualClear = () => {
      if (typeof ctx.clearCompanionVisualState === "function") ctx.clearCompanionVisualState();
    };
  }

  function stopMoveAnimation() {
    moveToken += 1;
    if (moveTimer) {
      clearTimeoutFn(moveTimer);
      moveTimer = null;
    }
    setMoveMotion(false, null);
    clearMoveVisual();
  }

  function animateMove(target, durationMs, callback, options = {}) {
    const bounds = getBounds();
    if (!bounds) return;
    stopMoveAnimation();
    if (!target || (bounds.x === target.x && bounds.y === target.y)) {
      finishMove(callback);
      return;
    }
    setMoveVisual(options);
    setMoveMotion(true, target.x < bounds.x ? "left" : "right");
    const token = moveToken;
    const startX = bounds.x;
    const startY = bounds.y;
    const start = nowFn();
    const width = bounds.width;
    const height = bounds.height;

    const completeMove = () => {
      setMoveMotion(false, null);
      clearMoveVisual();
      finishMove(callback);
    };

    const step = () => {
      if (token !== moveToken) return;
      const winBounds = getBounds();
      if (!winBounds) return;
      if (!canAnimate()) {
        completeMove();
        return;
      }

      const elapsed = nowFn() - start;
      const t = clamp01(durationMs <= 0 ? 1 : elapsed / durationMs);
      const eased = easeInOut(t);
      const nextX = Math.round(lerp(startX, target.x, eased));
      const nextY = Math.round(lerp(startY, target.y, eased));

      ctx.win.setBounds({ x: nextX, y: nextY, width, height });
      if (typeof ctx.syncHitWin === "function") ctx.syncHitWin();
      maybeRepositionBubbles();

      if (t >= 1) {
        moveTimer = null;
        completeMove();
        return;
      }
      moveTimer = setTimeoutFn(step, 16);
    };

    step();
  }

  function clampTarget(x, y, width, height) {
    if (typeof ctx.clampToScreen === "function") return ctx.clampToScreen(x, y, width, height);
    return { x, y };
  }

  function pickRoamTarget(bounds) {
    const dx = randInt(-ROAM_DISTANCE_X, ROAM_DISTANCE_X);
    const dy = randInt(-ROAM_DISTANCE_Y, ROAM_DISTANCE_Y);
    const safeDx = Math.abs(dx) < ROAM_MIN_STEP ? (dx < 0 ? -ROAM_MIN_STEP : ROAM_MIN_STEP) : dx;
    const safeDy = Math.abs(dy) < 24 ? (dy < 0 ? -24 : 24) : dy;
    return clampTarget(bounds.x + safeDx, bounds.y + safeDy, bounds.width, bounds.height);
  }

  function pickBedtimeTarget(bounds) {
    const wa = typeof ctx.getNearestWorkArea === "function"
      ? ctx.getNearestWorkArea(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2)
      : { x: bounds.x, y: bounds.y, width: bounds.width * 2, height: bounds.height * 2 };
    const marginX = Math.round(bounds.width * 0.18);
    const marginTop = Math.round(wa.height * 0.16);
    const marginBottom = Math.round(bounds.height * 0.1);
    const rawX = randInt(wa.x - marginX, wa.x + wa.width - bounds.width + marginX);
    const rawY = randInt(wa.y + marginTop, wa.y + wa.height - bounds.height - marginBottom);
    return clampTarget(rawX, rawY, bounds.width, bounds.height);
  }

  function playRoam() {
    const manual = pendingManualRoam;
    if (manual) {
      if (!canPlayManualRoamNow()) return false;
      pendingManualRoam = false;
    } else if (!canRoam()) {
      return false;
    }
    const bounds = getBounds();
    if (!bounds) return false;
    const target = pickRoamTarget(bounds);
    const distance = Math.hypot(target.x - bounds.x, target.y - bounds.y);
    const duration = Math.max(
      ROAM_DURATION_MIN_MS,
      Math.min(ROAM_DURATION_MAX_MS, Math.round(distance / ROAM_SPEED_PX_PER_MS))
    );
    animateMove(target, duration, () => {
      if (!bedtimeActive) queueRoam();
    }, {
      state: "idle",
      hintKey: "companion-walk",
      priority: ROAM_VISUAL_PRIORITY,
    });
    return true;
  }

  function scheduleManualRoamRetry(delayMs = MANUAL_ROAM_RETRY_MS) {
    if (manualRoamRetryTimer || !pendingManualRoam) return;
    manualRoamRetryTimer = setTimeoutFn(() => {
      manualRoamRetryTimer = null;
      maybePlayManualRoam();
    }, delayMs);
  }

  function maybePlayManualRoam() {
    if (!pendingManualRoam) return;
    if (!canPlayManualRoamNow()) {
      scheduleManualRoamRetry();
      return;
    }
    playRoam();
  }

  function queueRoam() {
    if (roamTimer) return;
    if (!canRoam()) return;
    roamTimer = setTimeoutFn(() => {
      roamTimer = null;
      if (!playRoam()) {
        queueRoam();
        return;
      }
    }, randInt(ROAM_DELAY_MIN_MS, ROAM_DELAY_MAX_MS));
  }

  function cancelRoam() {
    if (roamTimer) {
      clearTimeoutFn(roamTimer);
      roamTimer = null;
    }
  }

  function clearBedtimeTimers() {
    if (bedtimeLookTimer) {
      clearTimeoutFn(bedtimeLookTimer);
      bedtimeLookTimer = null;
    }
    if (bedtimeMoveTimer) {
      clearTimeoutFn(bedtimeMoveTimer);
      bedtimeMoveTimer = null;
    }
  }

  function stopBedtime() {
    clearBedtimeTimers();
    if (!bedtimeActive) return;
    bedtimeActive = false;
    if (typeof ctx.clearCompanionVisualState === "function") ctx.clearCompanionVisualState();
    clearScene();
  }

  function pauseBedtime() {
    bedtimePausedUntil = nowFn() + randInt(BEDTIME_PAUSE_MIN_MS, BEDTIME_PAUSE_MAX_MS);
    stopBedtime();
  }

  function finishBedtimeCycle() {
    if (!bedtimeActive || !shouldRunBedtime()) {
      stopBedtime();
      return;
    }
    clearScene();
    setBedtimeVisual("sleeping");
    scheduleBedtimeLook();
  }

  function runBedtimeSettle() {
    if (!bedtimeActive || !shouldRunBedtime()) {
      stopBedtime();
      return;
    }
    activeScene = "bedtime-settle";
    setBedtimeVisual("collapsing");
    bedtimeMoveTimer = setTimeoutFn(() => {
      bedtimeMoveTimer = null;
      activeScene = null;
      finishBedtimeCycle();
    }, BEDTIME_SETTLE_MS);
  }

  function runBedtimeWalk(interactionMark) {
    if (!bedtimeActive || !shouldRunBedtime()) {
      stopBedtime();
      return;
    }
    if (lastInteractionAt > interactionMark) {
      pauseBedtime();
      return;
    }
    clearScene();
    const bounds = getBounds();
    if (!bounds) {
      stopBedtime();
      return;
    }
    const target = pickBedtimeTarget(bounds);
    const distance = Math.hypot(target.x - bounds.x, target.y - bounds.y);
    const duration = randInt(
      BEDTIME_MOVE_DURATION_MIN_MS,
      Math.max(BEDTIME_MOVE_DURATION_MIN_MS, Math.min(BEDTIME_MOVE_DURATION_MAX_MS, Math.round(distance * 10)))
    );
    animateMove(target, duration, () => {
      runBedtimeSettle();
    }, {
      state: "idle",
      hintKey: "companion-walk",
      priority: BEDTIME_PRIORITY,
    });
  }

  function runBedtimeRise(interactionMark) {
    if (!bedtimeActive || !shouldRunBedtime()) {
      stopBedtime();
      return;
    }
    if (lastInteractionAt > interactionMark) {
      pauseBedtime();
      return;
    }
    activeScene = "bedtime-rise";
    setBedtimeVisual("waking");
    bedtimeMoveTimer = setTimeoutFn(() => {
      bedtimeMoveTimer = null;
      activeScene = null;
      runBedtimeWalk(interactionMark);
    }, BEDTIME_RISE_MS);
  }

  function scheduleBedtimeLook() {
    if (!bedtimeActive) return;
    if (bedtimeLookTimer) clearTimeoutFn(bedtimeLookTimer);
    bedtimeLookTimer = setTimeoutFn(() => {
      bedtimeLookTimer = null;
      if (!bedtimeActive || !shouldRunBedtime()) {
        stopBedtime();
        return;
      }
      const interactionMark = lastInteractionAt;
      activeScene = "bedtime-look";
      ctx.setCompanionVisualState(
        "sleeping",
        resolveMoveHint("companion-sleep-peek"),
        BEDTIME_PRIORITY
      );
      bedtimeMoveTimer = setTimeoutFn(() => {
        bedtimeMoveTimer = null;
        activeScene = null;
        runBedtimeRise(interactionMark);
      }, BEDTIME_LOOK_MS);
    }, randInt(BEDTIME_LOOK_MIN_MS, BEDTIME_LOOK_MAX_MS));
  }

  function startBedtime() {
    if (bedtimeActive || !shouldRunBedtime()) return;
    bedtimeActive = true;
    cancelRoam();
    stopMoveAnimation();
    setBedtimeVisual("sleeping");
    scheduleBedtimeLook();
  }

  function scheduleTreatRetry(delayMs = TREAT_RETRY_MS) {
    if (treatRetryTimer || !pendingTreat) return;
    treatRetryTimer = setTimeoutFn(() => {
      treatRetryTimer = null;
      maybePlayTreat();
    }, delayMs);
  }

  function maybePlayTreat() {
    if (!pendingTreat) return;
    if (!canPlayTreatNow()) {
      scheduleTreatRetry();
      return;
    }
    const kind = pendingTreat;
    pendingTreat = null;
    clearScene();
    stopMoveAnimation();
    cancelRoam();
    activeScene = kind;
    if (typeof ctx.resetIdleTimer === "function") {
      try { ctx.resetIdleTimer(); } catch {}
    }
    if (typeof ctx.setCompanionVisualState === "function") {
      ctx.setCompanionVisualState("attention", null, TREAT_PRIORITY);
    }
    const duration = TREAT_SCENE_MS[kind] || 3_000;
    ctx.sendToRenderer("companion-scene", { kind, duration });
    sceneVisible = true;
    if (sceneTimer) clearTimeoutFn(sceneTimer);
    sceneTimer = setTimeoutFn(() => {
      sceneTimer = null;
      activeScene = null;
      clearScene();
      if (typeof ctx.clearCompanionVisualState === "function") ctx.clearCompanionVisualState();
      if (pendingTreat) scheduleTreatRetry(300);
      else if (!bedtimeActive) queueRoam();
    }, duration);
  }

  function heartbeat() {
    if (bedtimeActive) {
      if (!shouldRunBedtime()) stopBedtime();
    } else if (shouldRunBedtime()) {
      startBedtime();
    }

    if (!bedtimeActive && pendingTreat) maybePlayTreat();
    if (!bedtimeActive && pendingManualRoam) maybePlayManualRoam();

    if (!bedtimeActive && !activeScene && !pendingManualRoam) queueRoam();
    if (bedtimeActive) cancelRoam();
  }

  function markUserInteraction() {
    lastInteractionAt = nowFn();
    stopMoveAnimation();
    if (typeof ctx.resetIdleTimer === "function") {
      try { ctx.resetIdleTimer(); } catch {}
    }
    if (bedtimeActive) {
      pauseBedtime();
    }
    if (!activeScene) queueRoam();
  }

  function requestTreat(kind) {
    if (!TREAT_KINDS.has(kind)) return false;
    pendingTreat = kind;
    markUserInteraction();
    maybePlayTreat();
    return true;
  }

  function requestRoamNow() {
    cancelRoam();
    pendingManualRoam = true;
    maybePlayManualRoam();
    return true;
  }

  function start() {
    if (!heartbeatTimer) heartbeatTimer = setIntervalFn(heartbeat, BEDTIME_CHECK_MS);
    heartbeat();
  }

  function cleanup() {
    cancelRoam();
    clearBedtimeTimers();
    stopMoveAnimation();
    if (heartbeatTimer) {
      clearIntervalFn(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (treatRetryTimer) {
      clearTimeoutFn(treatRetryTimer);
      treatRetryTimer = null;
    }
    if (sceneTimer) {
      clearTimeoutFn(sceneTimer);
      sceneTimer = null;
    }
    if (manualRoamRetryTimer) {
      clearTimeoutFn(manualRoamRetryTimer);
      manualRoamRetryTimer = null;
    }
    pendingTreat = null;
    pendingManualRoam = false;
    stopBedtime();
    clearScene();
  }

  return {
    start,
    cleanup,
    requestTreat,
    requestRoamNow,
    markUserInteraction,
    heartbeat,
    isBedtimeActive: () => bedtimeActive,
    getPendingTreat: () => pendingTreat,
    getBedtimePausedUntil: () => bedtimePausedUntil,
  };
};
