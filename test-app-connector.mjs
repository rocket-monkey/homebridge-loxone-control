// Unit tests for the app-protocol connector (remoteMode=app), added v3.1.0.
// Run with: node test-app-connector.mjs (after npm run build).
//
// These cover the DETERMINISTIC parts that do not need a live Miniserver:
//   - command-array → native Loxone IO command translation
//   - enriched-event → stateContainer synthesis + routing into onStatusUpdate
//   - identifier → uuidAction command routing to the client
//   - control name→UUID map build (controlStateMaps)
// The live login / relay / real per-control value shapes can only be verified
// once Remote Connect is reachable again (firmware update); not covered here.

import { LoxoneAppConnector, toNativeCommand, jalousieStateText } from "./dist/loxone/appConnector.js";

let failed = 0;
function expect(name, actual, expected) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  const ok = a === e;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  actual=${a}  expected=${e}`);
  if (!ok) failed++;
}

// ── 1. toNativeCommand ────────────────────────────────────────────────────
expect("cmd on", toNativeCommand(["on"]), "on");
expect("cmd off", toNativeCommand(["off"]), "off");
expect("cmd auto", toNativeCommand(["auto"]), "auto");
expect("cmd stop", toNativeCommand(["stop"]), "stop");
expect("cmd FullUp", toNativeCommand(["FullUp"]), "FullUp");
expect("cmd FullDown", toNativeCommand(["FullDown"]), "FullDown");
expect("cmd NoAuto", toNativeCommand(["NoAuto"]), "NoAuto");
expect("cmd numeric position", toNativeCommand(["50"]), "50");
expect("cmd brightness drops override", toNativeCommand(["50", "override"]), "50");
expect("cmd fan level", toNativeCommand(["4"]), "4");
expect("cmd shade (pass-through)", toNativeCommand(["shade"]), "shade");
expect("cmd empty", toNativeCommand([]), "");
expect("cmd null-safe", toNativeCommand([null, undefined, "on"]), "on");

// ── Shared fakes ──────────────────────────────────────────────────────────
function makeStructure() {
  const state = { uuid: { toString: () => "state-uuid-1" }, name: "active" };
  const control = {
    uuidAction: "0f12aaaa-bbbb",
    type: "Switch",
    name: "Licht",
    room: { name: "Küche" },
    statesByName: new Map([["active", state]]),
  };
  state.parentControl = control;
  return { state, control };
}
function makePlatform() {
  const captured = {};
  return {
    captured,
    logger: { info() {}, debug() {}, warn() {}, error() {} },
    config: { loxoneMiniServerId: "SN", loxoneUser: "u", loxonePassword: "p" },
    onStatusUpdate(sc) { captured.stateContainer = sc; },
    onReady() { captured.ready = true; },
    applyControlStateMaps(m) { captured.maps = m; },
  };
}

// ── 2. enriched event → stateContainer synthesis ──────────────────────────
{
  const { state, control } = makeStructure();
  const platform = makePlatform();
  const conn = new LoxoneAppConnector(platform);
  conn.onEnrichedEvent({ value: 1, state }, "value");
  const sc = platform.captured.stateContainer;
  expect("event → control.type", sc?.control?.type, "Switch");
  expect("event → control.uuidAction", sc?.control?.uuidAction, control.uuidAction);
  expect("event → newVals keyed by state uuid", sc?.newVals, { "state-uuid-1": 1 });
  expect("event → control.states name map", sc?.control?.states, { active: "state-uuid-1" });
}

// Merged state map, main value first — the web connector's contract.
// Regression for 2026-12-01: single-state events (text `jLocked`, numeric
// `lockedOn`) were forwarded alone, the accessories read the first entry as
// the main value, and an OFF light showed as ON (turn-on became a no-op).
// State order below is the real Miniserver order for a Switch.
{
  const mk = (uuid, name) => ({ uuid: { toString: () => uuid }, name });
  const jLocked = mk("u-jlocked", "jLocked");
  const active = mk("u-active", "active");
  const lockedOn = mk("u-lockedon", "lockedOn");
  const control = {
    uuidAction: "0f12aaaa-cccc",
    type: "Switch",
    name: "Beleuchtung",
    room: { name: "WC-Dusche" },
    statesByName: new Map([["jLocked", jLocked], ["active", active], ["lockedOn", lockedOn]]),
  };
  for (const s of [jLocked, active, lockedOn]) s.parentControl = control;
  const platform = makePlatform();
  const conn = new LoxoneAppConnector(platform);

  conn.onEnrichedEvent({ text: "", state: jLocked }, "text");
  expect("held back until main state known (text first)", platform.captured.stateContainer, undefined);
  conn.onEnrichedEvent({ value: 1, state: lockedOn }, "value");
  expect("held back until main state known (side state first)", platform.captured.stateContainer, undefined);

  conn.onEnrichedEvent({ value: 0, state: active }, "value");
  let sc = platform.captured.stateContainer;
  expect("main value is FIRST entry", Object.keys(sc.newVals)[0], "u-active");
  expect("merged map: main, numeric, text", sc.newVals, {
    "u-active": 0,
    "u-lockedon": 1,
    "u-jlocked": { uuid: "u-jlocked", text: "" },
  });

  conn.onEnrichedEvent({ text: "locked", state: jLocked }, "text");
  sc = platform.captured.stateContainer;
  expect("text event keeps main first (light stays OFF)", sc.newVals[Object.keys(sc.newVals)[0]], 0);
  expect("text event carries stateText", sc.stateText, "locked");

  conn.onEnrichedEvent({ value: 1, state: active }, "value");
  sc = platform.captured.stateContainer;
  expect("main update → ON", sc.newVals[Object.keys(sc.newVals)[0]], 1);
}

// Jalousie: the blinds accessory reads entries 0/1/2 as up/down/position, so
// numeric states must stay in STRUCTURE order (text states go last) and
// nothing may be dispatched while a state is still missing. Also covers the
// CentralJalousie broadcast rebuilt from the members' autoActive states.
{
  const mk = (uuid, name) => ({ uuid: { toString: () => uuid }, name });
  const mkBlind = (id) => {
    const st = {
      jLocked: mk(`${id}-jl`, "jLocked"),
      up: mk(`${id}-up`, "up"),
      down: mk(`${id}-down`, "down"),
      position: mk(`${id}-pos`, "position"),
      autoActive: mk(`${id}-auto`, "autoActive"),
    };
    const control = {
      uuidAction: id,
      type: "Jalousie",
      name: `Blind ${id}`,
      room: { name: "Office" },
      statesByName: new Map(Object.entries(st)),
    };
    for (const s of Object.values(st)) s.parentControl = control;
    return { control, st };
  };
  const a = mkBlind("blind-a");
  const b = mkBlind("blind-b");
  const central = {
    uuidAction: "central-1",
    type: "CentralJalousie",
    name: "All Blinds",
    room: { name: "Zentral" },
    structureSection: { details: { controls: [{ uuid: "blind-a" }, { uuid: "blind-b" }] } },
    statesByName: new Map(),
  };
  const seen = [];
  const platform = makePlatform();
  platform.onStatusUpdate = (sc) => seen.push(sc);
  const conn = new LoxoneAppConnector(platform);
  conn.client = { controls: new Map([["blind-a", a.control], ["blind-b", b.control], ["central-1", central]]) };

  const feed = (blind, pos, auto) => {
    conn.onEnrichedEvent({ value: pos, state: blind.st.position }, "value");
    conn.onEnrichedEvent({ text: "", state: blind.st.jLocked }, "text");
    conn.onEnrichedEvent({ value: 0, state: blind.st.up }, "value");
    conn.onEnrichedEvent({ value: auto, state: blind.st.autoActive }, "value");
    conn.onEnrichedEvent({ value: 0, state: blind.st.down }, "value");
  };
  feed(a, 0.6, 1);
  expect("blind dispatched only once complete", seen.length, 1);
  expect("blind order up,down,position,…,text", Object.keys(seen[0].newVals), [
    "blind-a-up", "blind-a-down", "blind-a-pos", "blind-a-auto", "blind-a-jl",
  ]);
  expect("blind position at index 2", Object.values(seen[0].newVals)[2], 0.6);
  expect("central held back until all members known", seen.filter((s) => s.control.type === "CentralJalousie").length, 0);
  feed(b, 0, 0);
  const centralMsgs = seen.filter((s) => s.control.type === "CentralJalousie");
  expect("central broadcast emitted", centralMsgs.length, 1);
  expect("central broadcast shape", centralMsgs[0].newVals, [
    { controlUUID: "blind-a", autoActive: true },
    { controlUUID: "blind-b", autoActive: false },
  ]);
}

// Jalousie state text — mirrors the Loxone web app's slat rule
expect("slats: tilted (live Office Blinds values)", jalousieStateText({ up: 0, down: 0, position: 0.6005, shadePosition: 0.6075 }), "61% closed, slats tilted");
expect("slats: horizontal", jalousieStateText({ position: 0.5, shadePosition: 0.02 }), "50% closed, slats horizontal");
expect("slats: vertical when closed", jalousieStateText({ position: 1, shadePosition: 1 }), "Closed, slats vertical");
expect("fully open has no slat part", jalousieStateText({ position: 0, shadePosition: 0.5 }), "Open");
expect("moving has no slat part", jalousieStateText({ down: 1, position: 0.3, shadePosition: 0.5 }), "30%");
expect("shutter has no slats", jalousieStateText({ position: 0.5, shadePosition: 0.5 }, 1), "50% closed");

// Dimmer: `position` is the main value even though `min`/`max` are numeric too
{
  const mk = (uuid, name) => ({ uuid: { toString: () => uuid }, name });
  const position = mk("u-pos", "position");
  const max = mk("u-max", "max");
  const control = {
    uuidAction: "0f12aaaa-dddd",
    type: "Dimmer",
    name: "Spot",
    room: { name: "Bad" },
    statesByName: new Map([["position", position], ["max", max]]),
  };
  for (const s of [position, max]) s.parentControl = control;
  const platform = makePlatform();
  const conn = new LoxoneAppConnector(platform);
  conn.onEnrichedEvent({ value: 100, state: max }, "value");
  expect("dimmer held back until position known", platform.captured.stateContainer, undefined);
  conn.onEnrichedEvent({ value: 40, state: position }, "value");
  expect("dimmer position first", platform.captured.stateContainer.newVals, { "u-pos": 40, "u-max": 100 });
}

// unenriched event (no state) is skipped, not crashing
{
  const platform = makePlatform();
  const conn = new LoxoneAppConnector(platform);
  conn.onEnrichedEvent({ value: 1 }, "value");
  expect("unenriched event skipped", platform.captured.stateContainer, undefined);
}

// ── 3. control() routing to client ────────────────────────────────────────
{
  const { control } = makeStructure();
  const platform = makePlatform();
  const conn = new LoxoneAppConnector(platform);
  const sent = {};
  conn.client = { control: (uuid, cmd) => { sent.uuid = uuid; sent.cmd = cmd; return Promise.resolve({}); } };
  conn.ready = true;
  const id = `Küche • Licht:type=Switch:${control.uuidAction}`;
  const err = await conn.control(id, ["on"]);
  expect("control routes uuid", sent.uuid, control.uuidAction);
  expect("control routes native cmd", sent.cmd, "on");
  expect("control returns null on success", err, null);
}

// not ready → returns an error string, does not throw
{
  const platform = makePlatform();
  const conn = new LoxoneAppConnector(platform);
  const err = await conn.control("x:type=Switch:uuid", ["on"]);
  expect("control not-ready guarded", typeof err, "string");
}

// ── 4. buildControlStateMaps ──────────────────────────────────────────────
{
  const { control } = makeStructure();
  const platform = makePlatform();
  const conn = new LoxoneAppConnector(platform);
  conn.client = { controls: new Map([[control.uuidAction, control]]) };
  conn.buildControlStateMaps();
  expect("controlStateMaps structure", platform.captured.maps, {
    "0f12aaaa-bbbb": { active: "state-uuid-1" },
  });
}

console.log(failed === 0 ? "\nALL APP-CONNECTOR TESTS PASSED" : `\n${failed} TESTS FAILED`);
process.exit(failed === 0 ? 0 : 1);
