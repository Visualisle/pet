"use strict";

const { describe, it, beforeEach, afterEach, mock } = require("node:test");
const assert = require("node:assert");

const initCompanion = require("../src/companion");

function makeCtx(overrides = {}) {
  const bounds = { x: 200, y: 220, width: 120, height: 120 };
  const events = [];
  const visualStates = [];
  let clearCount = 0;
  let resetCount = 0;

  const ctx = {
    win: {
      isDestroyed() { return false; },
      getBounds() { return { ...bounds }; },
      setBounds(next) {
        bounds.x = next.x;
        bounds.y = next.y;
        bounds.width = next.width;
        bounds.height = next.height;
      },
    },
    sessions: new Map(),
    doNotDisturb: false,
    petHidden: false,
    miniMode: false,
    miniTransitioning: false,
    dragLocked: false,
    menuOpen: false,
    bubbleFollowPet: false,
    pendingPermissions: [],
    resolveBaseDisplayState: () => "idle",
    resolveHint: () => null,
    setCompanionVisualState(state, svgOverride, priority) {
      visualStates.push({ state, svgOverride: svgOverride || null, priority });
    },
    clearCompanionVisualState() {
      clearCount += 1;
    },
    sendToRenderer(channel, payload) {
      events.push({ channel, payload });
    },
    syncHitWin() {},
    repositionBubbles() {},
    flushRuntimeStateToPrefs() {},
    clampToScreen(x, y, width, height) {
      return {
        x: Math.max(0, Math.min(800 - width, x)),
        y: Math.max(0, Math.min(600 - height, y)),
      };
    },
    getNearestWorkArea() {
      return { x: 0, y: 0, width: 800, height: 600 };
    },
    resetIdleTimer() {
      resetCount += 1;
    },
    now: () => Date.now(),
    random: () => 0,
    ...overrides,
  };

  return {
    ctx,
    bounds,
    events,
    visualStates,
    getClearCount: () => clearCount,
    getResetCount: () => resetCount,
  };
}

describe("companion behaviors", () => {
  let companion;
  let fixture;

  beforeEach(() => {
    mock.timers.enable({
      apis: ["setTimeout", "setInterval", "Date"],
      now: new Date("2026-04-17T22:30:00+08:00"),
    });
  });

  afterEach(() => {
    if (companion) companion.cleanup();
    mock.timers.reset();
    companion = null;
    fixture = null;
  });

  it("interrupts a working visual to play a treat, then clears back to the underlying state", () => {
    fixture = makeCtx({
      resolveBaseDisplayState: () => "working",
    });
    companion = initCompanion(fixture.ctx);

    assert.strictEqual(companion.requestTreat("milk"), true);
    assert.strictEqual(companion.getPendingTreat(), null);
    assert.strictEqual(fixture.getResetCount(), 2);
    assert.strictEqual(fixture.events.length, 1);
    assert.deepStrictEqual(fixture.events[0], {
      channel: "companion-scene",
      payload: { kind: "milk", duration: 3400 },
    });
    assert.deepStrictEqual(fixture.visualStates.at(-1), {
      state: "attention",
      svgOverride: null,
      priority: 9,
    });

    mock.timers.tick(3400);
    assert.deepStrictEqual(fixture.events.at(-1), {
      channel: "companion-scene",
      payload: null,
    });
    assert.strictEqual(fixture.getClearCount(), 1);
  });

  it("uses a walking visual while idle roaming is in progress", () => {
    fixture = makeCtx({
      resolveHint: (token) => token === "companion-walk" ? "companion-walk.svg" : null,
    });
    companion = initCompanion(fixture.ctx);

    const startX = fixture.bounds.x;
    const startY = fixture.bounds.y;
    companion.start();
    mock.timers.tick(30000);

    assert.deepStrictEqual(fixture.visualStates.at(-1), {
      state: "idle",
      svgOverride: "companion-walk.svg",
      priority: 1,
    });
    assert.deepStrictEqual(fixture.events[0], {
      channel: "companion-motion",
      payload: { moving: true, facing: "left" },
    });

    mock.timers.tick(5000);

    assert.ok(fixture.bounds.x !== startX || fixture.bounds.y !== startY);
    assert.strictEqual(fixture.getClearCount(), 1);
    assert.deepStrictEqual(fixture.events.at(-1), {
      channel: "companion-motion",
      payload: { moving: false, facing: null },
    });
  });

  it("can start roaming immediately on demand", () => {
    fixture = makeCtx({
      resolveHint: (token) => token === "companion-walk" ? "companion-walk.svg" : null,
    });
    companion = initCompanion(fixture.ctx);

    const startX = fixture.bounds.x;
    const startY = fixture.bounds.y;

    assert.strictEqual(companion.requestRoamNow(), true);
    assert.deepStrictEqual(fixture.visualStates.at(-1), {
      state: "idle",
      svgOverride: "companion-walk.svg",
      priority: 1,
    });
    assert.deepStrictEqual(fixture.events[0], {
      channel: "companion-motion",
      payload: { moving: true, facing: "left" },
    });

    mock.timers.tick(5000);

    assert.ok(fixture.bounds.x !== startX || fixture.bounds.y !== startY);
    assert.deepStrictEqual(fixture.events.at(-1), {
      channel: "companion-motion",
      payload: { moving: false, facing: null },
    });
  });

  it("can start roaming on demand even while the base state is working", () => {
    fixture = makeCtx({
      resolveBaseDisplayState: () => "working",
      resolveHint: (token) => token === "companion-walk" ? "companion-walk.svg" : null,
    });
    companion = initCompanion(fixture.ctx);

    assert.strictEqual(companion.requestRoamNow(), true);
    assert.deepStrictEqual(fixture.visualStates.at(-1), {
      state: "idle",
      svgOverride: "companion-walk.svg",
      priority: 1,
    });
    assert.deepStrictEqual(fixture.events[0], {
      channel: "companion-motion",
      payload: { moving: true, facing: "left" },
    });
  });

  it("retries a manual roam after the context menu closes", () => {
    let menuOpen = true;
    fixture = makeCtx({
      resolveHint: (token) => token === "companion-walk" ? "companion-walk.svg" : null,
    });
    Object.defineProperty(fixture.ctx, "menuOpen", {
      configurable: true,
      enumerable: true,
      get() { return menuOpen; },
    });
    companion = initCompanion(fixture.ctx);

    assert.strictEqual(companion.requestRoamNow(), true);
    assert.deepStrictEqual(fixture.events, []);

    menuOpen = false;
    mock.timers.tick(160);

    assert.deepStrictEqual(fixture.visualStates.at(-1), {
      state: "idle",
      svgOverride: "companion-walk.svg",
      priority: 1,
    });
    assert.deepStrictEqual(fixture.events[0], {
      channel: "companion-motion",
      payload: { moving: true, facing: "left" },
    });
  });

  it("keeps the bedtime pose still, then wakes, walks, and settles back to sleep if ignored", () => {
    fixture = makeCtx({
      resolveBaseDisplayState: () => "working",
      resolveHint: (token) => {
        if (token === "companion-walk") return "companion-walk.svg";
        if (token === "companion-sleep-peek") return "companion-sleep-peek.svg";
        return null;
      },
      sessions: new Map([
        ["s1", { agentId: "codex", headless: false }],
      ]),
    });
    companion = initCompanion(fixture.ctx);

    const startX = fixture.bounds.x;
    const startY = fixture.bounds.y;
    companion.heartbeat();

    assert.strictEqual(companion.isBedtimeActive(), true);
    assert.deepStrictEqual(fixture.visualStates[0], {
      state: "sleeping",
      svgOverride: null,
      priority: 9,
    });

    mock.timers.tick(16000);
    assert.strictEqual(fixture.bounds.x, startX);
    assert.strictEqual(fixture.bounds.y, startY);
    assert.deepStrictEqual(fixture.visualStates.at(-1), {
      state: "sleeping",
      svgOverride: "companion-sleep-peek.svg",
      priority: 9,
    });

    mock.timers.tick(2400);
    assert.deepStrictEqual(fixture.visualStates.at(-1), {
      state: "waking",
      svgOverride: null,
      priority: 9,
    });

    mock.timers.tick(700);
    assert.deepStrictEqual(fixture.visualStates.at(-1), {
      state: "idle",
      svgOverride: "companion-walk.svg",
      priority: 9,
    });
    for (let i = 0; i < 150; i += 1) {
      mock.timers.tick(16);
    }
    assert.strictEqual(companion.isBedtimeActive(), true);
    assert.ok(fixture.bounds.x !== startX || fixture.bounds.y !== startY);
    assert.deepStrictEqual(fixture.visualStates.at(-1), {
      state: "collapsing",
      svgOverride: null,
      priority: 9,
    });

    mock.timers.tick(900);
    assert.deepStrictEqual(fixture.visualStates.at(-1), {
      state: "sleeping",
      svgOverride: null,
      priority: 9,
    });
    assert.strictEqual(fixture.events.some((entry) => entry.channel === "companion-scene"), false);
  });

  it("pauses bedtime mode when the user interacts", () => {
    fixture = makeCtx({
      resolveBaseDisplayState: () => "thinking",
      sessions: new Map([
        ["s1", { agentId: "claude-code", headless: false }],
      ]),
    });
    companion = initCompanion(fixture.ctx);

    companion.heartbeat();
    assert.strictEqual(companion.isBedtimeActive(), true);

    companion.markUserInteraction();

    assert.strictEqual(companion.isBedtimeActive(), false);
    assert.ok(companion.getBedtimePausedUntil() > Date.now());
    assert.strictEqual(fixture.getClearCount(), 1);
  });

  it("allows bedtime mode after midnight but before 06:00", () => {
    fixture = makeCtx({
      now: () => Date.now() + (4.5 * 60 * 60 * 1000),
      resolveBaseDisplayState: () => "working",
      sessions: new Map([
        ["s1", { agentId: "claude-code", headless: false }],
      ]),
    });
    companion = initCompanion(fixture.ctx);

    companion.heartbeat();

    assert.strictEqual(companion.isBedtimeActive(), true);
    assert.deepStrictEqual(fixture.visualStates.at(-1), {
      state: "sleeping",
      svgOverride: null,
      priority: 9,
    });
  });

  it("does not start bedtime mode after 06:00", () => {
    fixture = makeCtx({
      now: () => Date.now() + (10.5 * 60 * 60 * 1000),
      resolveBaseDisplayState: () => "working",
      sessions: new Map([
        ["s1", { agentId: "codex", headless: false }],
      ]),
    });
    companion = initCompanion(fixture.ctx);

    companion.heartbeat();

    assert.strictEqual(companion.isBedtimeActive(), false);
    assert.deepStrictEqual(fixture.visualStates, []);
  });

  it("exits bedtime mode once the clock passes 06:00", () => {
    let nowOffset = 0;
    fixture = makeCtx({
      now: () => Date.now() + nowOffset,
      resolveBaseDisplayState: () => "working",
      sessions: new Map([
        ["s1", { agentId: "codex", headless: false }],
      ]),
    });
    companion = initCompanion(fixture.ctx);

    companion.heartbeat();
    assert.strictEqual(companion.isBedtimeActive(), true);

    nowOffset = 7.5 * 60 * 60 * 1000;
    companion.heartbeat();

    assert.strictEqual(companion.isBedtimeActive(), false);
    assert.strictEqual(fixture.getClearCount(), 1);
  });
});
