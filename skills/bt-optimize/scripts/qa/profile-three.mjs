/**
 * bt-optimize three.js profiler: measures a scene running in the ThreeTemplate page (`/play?scene=…`, a development
 * server) at pinned camera poses, and writes the JSON shape `compare-profiles.mjs` reads — so the Blender → three.js
 * pass compares before and after exactly as the Unity → BabylonJS pass does.
 *
 * Per pin it records frame times from `requestAnimationFrame` (FPS, p50 / p95 / worst frame), and from the renderer
 * the template exposes in development (`window.GameManager.DebugState.renderer`): draw calls per frame split by pass
 * (shadow maps, other render targets, the main pass), triangles, and the geometries, textures and programs the
 * renderer holds. One recorded frame per pin accounts for every main-pass draw by the scene object that owns it
 * (`drawOwners`, measured per draw through the renderer's `info.update`), with every repeated shape whose copies
 * still cost one draw each. The camera is pinned by applying the recorded pose before every main-pass render, so an
 * orbit or follow camera that keeps writing the camera cannot move the view while it is measured.
 *
 * Usage:
 *   node profile-three.mjs --base http://localhost:5331 --scene /scenes/sample-scene.glb --pin 4,8 \
 *     --shots ./shots --out before.json
 *   node profile-three.mjs --base http://localhost:5331 --scene /scenes/sample-scene_optimized.glb \
 *     --poses before.json --shots ./shots-after --out after.json
 *
 * Flags: --route (/play) · --pin <seconds after ready, comma-separated> · --poses <an earlier profile JSON: replay
 * its pins' poses> · --window <seconds measured per pin> (4) · --settle <seconds after pinning, before measuring> (2)
 * · --shots <folder> · --out <file> · --port <DevTools port> (9381) · --width / --height (1600 × 900) ·
 * --ready-timeout <seconds> (90) · --cdp <path of the Agent Reference's bt-cdp.mjs>.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

/** Where the Agent Reference installs bt-cdp.mjs, the headless Chrome rig every bt-* skill drives pages with. */
const DEFAULT_CDP_PATH = path.join(os.homedir(), ".claude", "toolkit", "reference", "references", "scripts", "bt-cdp.mjs");

/** Defaults for the command-line flags. */
const DEFAULTS = Object.freeze({
    base: "http://localhost:5331",
    route: "/play",
    window: 4,
    settle: 2,
    port: 9381,
    width: 1600,
    height: 900,
    readyTimeout: 90,
});

/** Milliseconds per second. */
const MILLISECONDS_PER_SECOND = 1000;

/** How long the page must keep its instrumentation before the scene counts as settled (a Vite dependency reload). */
const RELOAD_GUARD_MILLISECONDS = 2500;

/** How many times the profiler re-attaches after the page reloads under it (Vite reloads once on a cold start). */
const MAXIMUM_ATTACH_ATTEMPTS = 3;

/** Percentiles reported for frame times. */
const MEDIAN_PERCENTILE = 50;
const HIGH_PERCENTILE = 95;

/**
 * The script installed in the page once the scene is shown. It wraps the renderer's `render` (pass accounting and the
 * camera pin) and its `info.update` (per-draw owners), and runs a `requestAnimationFrame` clock. It returns true when
 * the instrumentation is in place.
 */
const INSTRUMENTATION_SOURCE = String.raw`(() => {
  const debugState = window.GameManager && window.GameManager.DebugState;
  if (!debugState || !debugState.renderer) return false;
  const renderer = debugState.renderer;
  if (window.__btProfile && window.__btProfile.renderer === renderer) return true;
  const profile = {
    renderer, pinnedPose: null, recording: false, frameTimes: [], frames: [], ownerFrame: null, captureOwners: false,
    callStack: [], passDraws: { main: 0, shadowMaps: 0, otherTargets: 0 }, shadowCameras: new WeakMap(), ownerDraws: [],
  };
  const isShadowCamera = (camera) => {
    if (profile.shadowCameras.has(camera)) return profile.shadowCameras.get(camera);
    let found = false;
    debugState.scene.traverse((node) => { if (node.isLight && node.shadow && node.shadow.camera === camera) found = true; });
    profile.shadowCameras.set(camera, found);
    return found;
  };
  const applyPinnedPose = (camera) => {
    const pose = profile.pinnedPose;
    camera.position.fromArray(pose.position);
    camera.quaternion.fromArray(pose.rotation);
    if (pose.fov != null && camera.isPerspectiveCamera && camera.fov !== pose.fov) {
      camera.fov = pose.fov;
      camera.updateProjectionMatrix();
    }
  };
  const finishFrame = () => {
    if (profile.recording) {
      profile.frames.push({ ...profile.passDraws, triangles: renderer.info.render.triangles || 0 });
    }
    if (profile.captureOwners) {
      profile.ownerFrame = { draws: profile.ownerDraws, frameMainDraws: profile.passDraws.main };
      profile.captureOwners = false;
    }
    profile.ownerDraws = [];
    profile.passDraws = { main: 0, shadowMaps: 0, otherTargets: 0 };
  };
  const originalRender = renderer.render;
  renderer.render = function (scene, camera) {
    const isMain = camera === window.GameManager.DebugState?.camera;
    const pass = isMain ? "main" : isShadowCamera(camera) ? "shadowMaps" : "otherTargets";
    if (isMain && profile.callStack.length === 0 && profile.pinnedPose) applyPinnedPose(camera);
    const call = { pass, start: renderer.info.render.drawCalls, childDraws: 0 };
    profile.callStack.push(call);
    try {
      return originalRender.call(this, scene, camera);
    } finally {
      profile.callStack.pop();
      const total = renderer.info.render.drawCalls - call.start;
      profile.passDraws[pass] += total - call.childDraws;
      const parent = profile.callStack[profile.callStack.length - 1];
      if (parent) parent.childDraws += total;
      else if (isMain) finishFrame();
    }
  };
  const info = renderer.info;
  const originalUpdate = info.update;
  info.update = function (object, count, instanceCount) {
    if (profile.captureOwners && typeof object === "object" && object !== null) {
      const current = profile.callStack[profile.callStack.length - 1];
      profile.ownerDraws.push({ object, pass: current ? current.pass : "main", instanceCount });
    }
    return originalUpdate.call(this, object, count, instanceCount);
  };
  const tick = (timestamp) => {
    if (profile.recording) profile.frameTimes.push(timestamp);
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  window.__btProfile = profile;
  return true;
})()`;

/**
 * The page-side census: what the scene holds and what the renderer reports. Missing renderer fields come back null.
 */
const CENSUS_SOURCE = String.raw`(() => {
  const { renderer, scene } = window.GameManager.DebugState;
  const meshes = [];
  const materials = new Set();
  const lights = [];
  scene.traverse((node) => {
    if (node.isMesh && node.visible) {
      meshes.push(node);
      (Array.isArray(node.material) ? node.material : [node.material]).forEach((material) => materials.add(material));
    }
    if (node.isLight) lights.push({ name: node.name || node.type, type: node.type, castShadow: node.castShadow === true });
  });
  const memory = renderer.info.memory || {};
  const backend = renderer.backend || {};
  const canvas = renderer.domElement;
  return {
    engine: "three.js " + (window.__THREE__ || ""),
    backend: backend.isWebGPUBackend ? "WebGPU" : backend.isWebGLBackend ? "WebGL2" : "unknown",
    renderSize: canvas ? [canvas.width, canvas.height] : null,
    meshes: meshes.length,
    instancedMeshes: meshes.filter((mesh) => mesh.isInstancedMesh).length,
    instances: meshes.reduce((total, mesh) => total + (mesh.isInstancedMesh ? mesh.count : 1), 0),
    materials: materials.size,
    lights,
    shadows: lights.filter((light) => light.castShadow),
    postProcesses: 0,
    geometries: memory.geometries ?? null,
    textures: memory.textures ?? null,
    programs: memory.programs ?? renderer.info.programs?.length ?? null,
  };
})()`;

/**
 * The page-side draw-owner accounting of the frame recorded with `captureOwners`: main-pass draws by owning object,
 * shadow-map draws per owner, and every repeated shape (same geometry size and material) with what stops its copies
 * sharing one draw.
 */
const OWNERS_SOURCE = String.raw`(() => {
  const profile = window.__btProfile;
  const scene = window.GameManager.DebugState.scene;
  const frame = profile.ownerFrame;
  if (!frame) return null;
  const ownerOf = (object) => {
    const chain = [];
    for (let node = object; node && node !== scene; node = node.parent) chain.push(node);
    const top = chain.length >= 2 ? chain[chain.length - 2] : chain[chain.length - 1];
    const name = (top && top.name) || (object.name || object.type);
    return name.replace(/[._ -]?\d+$/, "*");
  };
  const shapeOf = (object) => {
    const geometry = object.geometry || {};
    const positions = geometry.attributes && geometry.attributes.position ? geometry.attributes.position.count : 0;
    const indices = geometry.index ? geometry.index.count : 0;
    const material = Array.isArray(object.material) ? object.material.map((entry) => entry.uuid).join("+") : object.material?.uuid;
    return positions + ":" + indices + ":" + material;
  };
  const owners = new Map();
  const shapes = new Map();
  for (const draw of frame.draws) {
    const ownerName = ownerOf(draw.object);
    if (!owners.has(ownerName)) owners.set(ownerName, { owner: ownerName, draws: 0, skinned: 0, instances: 0, lightmapped: 0, shadowCasters: 0, objects: new Set() });
    const owner = owners.get(ownerName);
    if (draw.pass === "shadowMaps") { owner.shadowCasters += 1; continue; }
    if (draw.pass !== "main") continue;
    owner.draws += 1;
    if (!owner.objects.has(draw.object)) {
      owner.objects.add(draw.object);
      if (draw.object.isSkinnedMesh) owner.skinned += 1;
      if (draw.object.isInstancedMesh) owner.instances += 1;
      if (draw.object.material && draw.object.material.lightMap) owner.lightmapped += 1;
    }
    const shapeKey = shapeOf(draw.object);
    if (!shapes.has(shapeKey)) shapes.set(shapeKey, { shape: (draw.object.name || draw.object.type).replace(/[._ -]?\d+$/, ""), owner: ownerName, objects: new Set(), copies: 0, draws: 0 });
    const shape = shapes.get(shapeKey);
    shape.draws += 1;
    if (!shape.objects.has(draw.object)) {
      shape.objects.add(draw.object);
      shape.copies += draw.object.isInstancedMesh ? draw.object.count : 1;
    }
  }
  const ownerList = [...owners.values()].filter((owner) => owner.draws > 0 || owner.shadowCasters > 0)
    .map(({ objects, ...owner }) => owner).sort((first, second) => second.draws - first.draws);
  const repeats = [...shapes.values()].filter((shape) => shape.copies > 1).map(({ objects, ...shape }) => ({
    ...shape,
    blocker: shape.draws > 1 ? "each copy is its own mesh (not instanced): link the copies in Blender (optimize_scene.py tune)" : null,
  })).sort((first, second) => second.draws - first.draws);
  const mainDraws = ownerList.reduce((total, owner) => total + owner.draws, 0);
  return { mainDraws, frameMainDraws: frame.frameMainDraws, owners: ownerList, repeats };
})()`;

/**
 * Reads `--name value` pairs from the command line.
 * @param {string[]} argv - process.argv.slice(2)
 * @returns {Record<string, string>} the parsed flags
 */
function parseArguments(argv) {
    const flags = {};
    for (let i = 0; i < argv.length; i += 2) flags[argv[i].replace(/^--/, "")] = argv[i + 1];
    return flags;
}

/**
 * Turns the flags into the run's options, with defaults.
 * @param {Record<string, string>} flags - parsed flags
 * @returns {{base: string, route: string, scene: string, pins: number[], posesFile: string|null, windowSeconds: number,
 *   settleSeconds: number, shots: string|null, out: string, port: number, width: number, height: number,
 *   readyTimeoutSeconds: number, cdpPath: string}} the options
 * @throws {Error} when the scene or the pins are missing
 */
function readOptions(flags) {
    if (!flags.scene) throw new Error("Pass --scene /scenes/<file>.glb");
    if (!flags.pin && !flags.poses) throw new Error("Pass --pin <seconds,…> or --poses <earlier profile JSON>");
    return {
        base: (flags.base || DEFAULTS.base).replace(/\/$/, ""),
        route: flags.route || DEFAULTS.route,
        scene: flags.scene,
        pins: flags.pin ? flags.pin.split(",").map(Number).sort((first, second) => first - second) : [],
        posesFile: flags.poses ? path.resolve(flags.poses) : null,
        windowSeconds: Number(flags.window || DEFAULTS.window),
        settleSeconds: Number(flags.settle || DEFAULTS.settle),
        shots: flags.shots ? path.resolve(flags.shots) : null,
        out: path.resolve(flags.out || "profile-three.json"),
        port: Number(flags.port || DEFAULTS.port),
        width: Number(flags.width || DEFAULTS.width),
        height: Number(flags.height || DEFAULTS.height),
        readyTimeoutSeconds: Number(flags["ready-timeout"] || DEFAULTS.readyTimeout),
        cdpPath: path.resolve(flags.cdp || process.env.BT_CDP || DEFAULT_CDP_PATH),
    };
}

/**
 * The pins to measure: the poses of an earlier profile (replayed exactly), or times at which to record new poses.
 * @param {ReturnType<typeof readOptions>} options - the run's options
 * @returns {{atSeconds: number, pose: object|null}[]} the pins in time order
 */
function plannedPins(options) {
    if (!options.posesFile) return options.pins.map((atSeconds) => ({ atSeconds, pose: null }));
    const earlier = JSON.parse(fs.readFileSync(options.posesFile, "utf8"));
    return earlier.pins.map((pin) => ({ atSeconds: pin.atSeconds, pose: pin.pinned }));
}

/**
 * Waits a number of seconds.
 * @param {number} seconds - how long
 * @returns {Promise<void>}
 */
function waitSeconds(seconds) {
    return new Promise((resolve) => setTimeout(resolve, seconds * MILLISECONDS_PER_SECOND));
}

/**
 * Waits for the scene to be shown and installs the instrumentation, re-attaching when the page reloads under it
 * (Vite reloads once while it optimizes dependencies on a cold start).
 * @param {object} page - the bt-cdp page driver
 * @param {number} timeoutSeconds - how long to wait for the scene
 * @returns {Promise<void>}
 * @throws {Error} when the page never settles
 */
async function attachWhenReady(page, timeoutSeconds) {
    for (let attempt = 1; attempt <= MAXIMUM_ATTACH_ATTEMPTS; attempt++) {
        await page.waitFor("window.GameManager?.DebugState?.renderer != null", timeoutSeconds * MILLISECONDS_PER_SECOND);
        await page.evaluate(INSTRUMENTATION_SOURCE);
        await waitSeconds(RELOAD_GUARD_MILLISECONDS / MILLISECONDS_PER_SECOND);
        const stillAttached = await page.evaluate("window.__btProfile != null && window.__btProfile.frames != null").catch(() => false);
        if (stillAttached) return;
    }
    throw new Error("The page kept reloading; the scene never settled.");
}

/**
 * Reads the camera's pose as the profile records it.
 * @param {object} page - the bt-cdp page driver
 * @returns {Promise<{position: number[], rotation: number[], fov: number|null, near: number, far: number}>} the pose
 */
function readCameraPose(page) {
    return page.evaluate(`(() => { const camera = window.GameManager.DebugState.camera;
      return { position: camera.position.toArray(), rotation: camera.quaternion.toArray(),
        fov: camera.isPerspectiveCamera ? camera.fov : null, near: camera.near, far: camera.far }; })()`);
}

/**
 * Computes a percentile of sorted numbers.
 * @param {number[]} sortedValues - ascending values
 * @param {number} percentile - 0 to 100
 * @returns {number|null} the value, or null for no values
 */
function percentileOf(sortedValues, percentile) {
    if (sortedValues.length === 0) return null;
    const index = Math.min(sortedValues.length - 1, Math.floor((percentile / 100) * sortedValues.length));
    return sortedValues[index];
}

/**
 * Averages one field over the recorded frames.
 * @param {object[]} frames - per-frame records
 * @param {string} field - the field to average
 * @returns {number} the rounded mean (0 for no frames)
 */
function meanOf(frames, field) {
    if (frames.length === 0) return 0;
    return Math.round(frames.reduce((total, frame) => total + frame[field], 0) / frames.length);
}

/**
 * Turns one measured window into the `baseline` block compare-profiles reads.
 * @param {{frameTimes: number[], frames: object[]}} measurement - the page's records for the window
 * @param {object} census - the renderer census taken at the end of the window
 * @returns {object} the baseline
 */
function summariseWindow(measurement, census) {
    const { frameTimes, frames } = measurement;
    const intervals = frameTimes.slice(1).map((timestamp, index) => timestamp - frameTimes[index]);
    const sortedIntervals = [...intervals].sort((first, second) => first - second);
    const meanInterval = intervals.length ? intervals.reduce((total, value) => total + value, 0) / intervals.length : null;
    const passes = { shadowMaps: meanOf(frames, "shadowMaps"), otherTargets: meanOf(frames, "otherTargets"), main: meanOf(frames, "main") };
    return {
        fps: meanInterval ? MILLISECONDS_PER_SECOND / meanInterval : null,
        p50Ms: percentileOf(sortedIntervals, MEDIAN_PERCENTILE),
        p95Ms: percentileOf(sortedIntervals, HIGH_PERCENTILE),
        worstMs: sortedIntervals.length ? sortedIntervals[sortedIntervals.length - 1] : null,
        frames: frames.length,
        drawCalls: passes.shadowMaps + passes.otherTargets + passes.main,
        passes,
        triangles: meanOf(frames, "triangles"),
        activeMeshes: census.meshes,
        geometries: census.geometries,
        textures: census.textures,
        programs: census.programs,
    };
}

/**
 * Pins the camera at one pose, lets it settle, records one owner frame and a measurement window, and takes the shot.
 * @param {object} page - the bt-cdp page driver
 * @param {{atSeconds: number, pose: object|null}} pin - the pin
 * @param {ReturnType<typeof readOptions>} options - the run's options
 * @returns {Promise<object>} the pin's profile entry
 */
async function measurePin(page, pin, options) {
    const pose = pin.pose ?? await readCameraPose(page);
    await page.evaluate(`window.__btProfile.pinnedPose = ${JSON.stringify(pose)}; true`);
    await waitSeconds(options.settleSeconds);
    await page.evaluate("window.__btProfile.ownerFrame = null; window.__btProfile.captureOwners = true; true");
    await page.waitFor("window.__btProfile.ownerFrame != null", MILLISECONDS_PER_SECOND * options.windowSeconds);
    const drawOwners = await page.evaluate(OWNERS_SOURCE);
    await page.evaluate("Object.assign(window.__btProfile, { frameTimes: [], frames: [], recording: true }); true");
    await waitSeconds(options.windowSeconds);
    const measurement = await page.evaluate("(() => { const profile = window.__btProfile; profile.recording = false; return { frameTimes: profile.frameTimes, frames: profile.frames }; })()");
    const census = await page.evaluate(CENSUS_SOURCE);
    let shot = null;
    if (options.shots) shot = await page.screenshot(path.join(options.shots, `pin-${pin.atSeconds}s.png`));
    return { atSeconds: pin.atSeconds, pinned: pose, baseline: summariseWindow(measurement, census), drawOwners, shot };
}

/**
 * Prints a short per-pin summary to stderr, so a run is readable without opening the JSON.
 * @param {object} result - the profile written to disk
 */
function printSummary(result) {
    process.stderr.write(`${result.scene} on ${result.census.backend}: ${result.census.meshes} meshes (${result.census.instancedMeshes} instanced), ${result.consoleErrors.length} console errors\n`);
    for (const pin of result.pins) {
        const baseline = pin.baseline;
        process.stderr.write(`  pin ${pin.atSeconds}s: ${baseline.fps?.toFixed(1)} FPS, draws ${baseline.drawCalls} (main ${baseline.passes.main}, shadow ${baseline.passes.shadowMaps}), triangles ${baseline.triangles}\n`);
    }
}

/** Entry point: loads the page, measures every pin, and writes the profile JSON. */
async function main() {
    const options = readOptions(parseArguments(process.argv.slice(2)));
    const { launchChrome, openPage } = await import(pathToFileURL(options.cdpPath).href);
    const pins = plannedPins(options);
    const url = `${options.base}${options.route}?scene=${encodeURIComponent(options.scene)}`;
    const chrome = await launchChrome({ port: options.port });
    try {
        const page = await openPage({ port: options.port, url, width: options.width, height: options.height });
        await attachWhenReady(page, options.readyTimeoutSeconds);
        const readyAt = Date.now();
        const measuredPins = [];
        for (const pin of pins) {
            const waitForPin = pin.atSeconds - (Date.now() - readyAt) / MILLISECONDS_PER_SECOND;
            if (waitForPin > 0) await waitSeconds(waitForPin);
            measuredPins.push(await measurePin(page, pin, options));
        }
        const result = {
            tool: "profile-three",
            url,
            scene: options.scene,
            measuredAt: new Date().toISOString(),
            census: await page.evaluate(CENSUS_SOURCE),
            pins: measuredPins,
            consoleErrors: page.consoleErrors().map((message) => message.text),
        };
        fs.mkdirSync(path.dirname(options.out), { recursive: true });
        fs.writeFileSync(options.out, JSON.stringify(result, null, 2));
        printSummary(result);
        await page.close();
    } finally {
        chrome.kill();
    }
}

main().catch((error) => {
    process.stderr.write(String(error && error.stack ? error.stack : error) + "\n");
    process.exit(1);
});
