/**
 * bt-optimize Unity Web profiler: measures a Unity WebGL / WebGPU player running inside UnityTemplate's `/play` page
 * (the game in an iframe, talking to the host through `com.codewrx.webmessagebus`) at fixed times after
 * `OnLoadComplete`, and writes the JSON shape `compare-profiles.mjs` reads — so the Unity → Web pass compares before and
 * after the way the other passes do.
 *
 * For each time it records frame times from the host page's `requestAnimationFrame` (FPS, p50 / p95 / worst frame),
 * and — in a development player — the bus's `debug:stats` answer, asked several times across the window: frame time,
 * main-thread time, draw calls, batches, SetPass calls, triangles and the active graphics API (median of the
 * answers). It also records the time to `OnLoadComplete` (and to the first `OnLoadProgress` and `bridge:ready`), the
 * build's download size by file (from the served build folder) and a screenshot per time. A build without the
 * package still gets frame times and download size; the report says that draw-call figures need the package.
 *
 * `--webgpu off` removes `navigator.gpu` in every frame before any page script runs, so Unity's loader falls back to
 * the next graphics API in the build's list (WebGL 2) — the check that a WebGPU-first build still runs without WebGPU.
 *
 * Usage:
 *   node profile-unity.mjs --host http://localhost:5324 --build http://localhost:8960/index.html --scene Scene01 \
 *     --build-dir UnityToolkit/Export --times 5,10,15 --shots ./shots-before --out before.json
 *   node profile-unity.mjs --host http://localhost:5324 --build http://localhost:8961/index.html \
 *     --scene Scene01_Optimized --build-dir UnityToolkit/Export-Optimized --times 5,10,15 --out after.json
 *   node profile-unity.mjs … --webgpu off --out after-webgl2.json
 *
 * Flags: --host (UnityTemplate dev server) · --build (the build's index.html) · --scene (start scene name) ·
 * --times <seconds after OnLoadComplete, comma-separated> (5,10,15) · --window <seconds measured per time> (2) ·
 * --build-dir <served build folder, for download sizes> · --estimate-compressed true (gzip / Brotli size of each file, for
 * development builds, which Unity never compresses) · --shots <folder> · --out <file> · --port <DevTools port>
 * (9383) · --width / --height (1440 × 900) · --ready-timeout <seconds> (180) · --webgpu on|off (on) ·
 * --cdp <path of the Agent Reference's bt-cdp.mjs>.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import zlib from "node:zlib";

/** Where the Agent Reference installs bt-cdp.mjs, the headless Chrome rig every bt-* skill drives pages with. */
const DEFAULT_CDP_PATH = path.join(os.homedir(), ".claude", "toolkit", "reference", "references", "scripts", "bt-cdp.mjs");

/** Defaults for the command-line flags. */
const DEFAULTS = Object.freeze({
    host: "http://localhost:5324",
    build: "http://localhost:8960/index.html",
    scene: "Scene01",
    times: "5,10,15",
    window: 2,
    port: 9383,
    width: 1440,
    height: 900,
    readyTimeout: 180,
    webgpu: "on",
});

/** Milliseconds per second. */
const MILLISECONDS_PER_SECOND = 1000;

/** How often `debug:stats` is asked during a measuring window, in milliseconds. */
const STATS_INTERVAL_MILLISECONDS = 250;

/** How long one `debug:stats` answer may take, in milliseconds. */
const STATS_REPLY_TIMEOUT_MILLISECONDS = 3000;

/** How long the host page is polled between checks while waiting, in milliseconds. */
const POLL_MILLISECONDS = 100;

/** Request ids the profiler uses, far above the host bus's own counter so they never collide. */
const FIRST_REQUEST_ID = 910000;

/** Percentiles reported for frame times. */
const MEDIAN_PERCENTILE = 50;
const HIGH_PERCENTILE = 95;

/** The numeric `debug:stats` fields, mapped to their names in a profile sample. */
const STATS_FIELDS = Object.freeze({
    frameTimeMilliseconds: "frameTimeMs",
    mainThreadMilliseconds: "mainThreadMs",
    drawCalls: "drawCalls",
    batches: "batches",
    setPassCalls: "setPassCalls",
    triangles: "triangles",
});

/** Messages whose arrival time the load record keeps, as `<key>Ms` (milliseconds since the host page's navigation). */
const LOAD_MESSAGES = Object.freeze({ firstProgress: "OnLoadProgress", bridgeReady: "bridge:ready", onLoadComplete: "OnLoadComplete" });

/**
 * Installed in every frame before any page script. In the top page it records every bus envelope the game posts
 * (with its arrival time) and runs nothing else; with WebGPU off it also hides `navigator.gpu` in every frame.
 * @param {boolean} hideWebGpu - Remove `navigator.gpu` so the player falls back to WebGL 2.
 * @returns {string} The script source.
 */
function recorderSource(hideWebGpu) {
    return `(() => {
  if (${hideWebGpu}) { try { delete Navigator.prototype.gpu; } catch (error) {} }
  if (window.top !== window) return;
  const log = [];
  window.__btUnityLog = log;
  window.addEventListener("message", (event) => {
    const envelope = event.data;
    if (envelope == null || typeof envelope !== "object" || envelope.source !== "eventbus") return;
    log.push({ message: envelope.message, data: envelope.data === undefined ? null : envelope.data, replyTo: envelope.replyTo, time: performance.now() });
  }, true);
})();`;
}

/** Starts the host page's frame clock: every `requestAnimationFrame` time is kept while `recording` is on. */
const FRAME_CLOCK_SOURCE = `(() => {
  if (window.__btUnityFrames) return true;
  const clock = { recording: false, times: [] };
  window.__btUnityFrames = clock;
  const tick = (time) => { if (clock.recording) clock.times.push(time); requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
  return true;
})()`;

/**
 * Reads `--name value` flags.
 * @param {string[]} argv - process.argv.slice(2)
 * @returns {Record<string, string>} The flags by name.
 */
function parseFlags(argv) {
    const flags = {};
    for (let i = 0; i < argv.length; i++) {
        if (argv[i].startsWith("--")) flags[argv[i].slice(2)] = argv[i + 1];
    }
    return flags;
}

/**
 * Returns a percentile of a list of numbers.
 * @param {number[]} values - The values; not changed.
 * @param {number} percentile - 0 to 100.
 * @returns {number|null} The value at that percentile, or null for an empty list.
 */
export function percentile(values, percentile) {
    if (values.length === 0) return null;
    const sorted = [...values].sort((first, second) => first - second);
    const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((percentile / 100) * sorted.length) - 1));
    return sorted[index];
}

/**
 * Turns one measuring window into a compare-profiles sample: frame times from the host page and the median of the
 * `debug:stats` answers (numbers), with the graphics API the answers name (the last one, or "mixed: A, B").
 * @param {{atSeconds: number, frameDeltasMs: number[], stats: object[]}} measurement - One window's raw measurements.
 * @returns {object} The sample: atSeconds, frames, fps, p50Ms, p95Ms, worstMs, the stats fields, graphicsApi and statsSamples.
 */
export function sampleFromWindow(measurement) {
    const deltas = measurement.frameDeltasMs.filter((delta) => delta > 0);
    const meanDelta = deltas.length > 0 ? deltas.reduce((sum, delta) => sum + delta, 0) / deltas.length : null;
    const sample = {
        atSeconds: measurement.atSeconds,
        frames: deltas.length,
        fps: meanDelta ? MILLISECONDS_PER_SECOND / meanDelta : null,
        p50Ms: percentile(deltas, MEDIAN_PERCENTILE),
        p95Ms: percentile(deltas, HIGH_PERCENTILE),
        worstMs: deltas.length > 0 ? Math.max(...deltas) : null,
    };
    for (const [statsName, sampleName] of Object.entries(STATS_FIELDS)) {
        const values = measurement.stats.map((answer) => answer[statsName]).filter((value) => typeof value === "number");
        sample[sampleName] = percentile(values, MEDIAN_PERCENTILE);
    }
    const apis = [...new Set(measurement.stats.map((answer) => answer.graphicsApi).filter(Boolean))];
    sample.graphicsApi = apis.length <= 1 ? (apis[0] ?? null) : `mixed: ${apis.join(", ")}`;
    sample.statsSamples = measurement.stats.length;
    return sample;
}

/**
 * Builds the profile JSON in the shape compare-profiles.mjs reads (`census`, `samples`) plus the Unity Web fields
 * (`load`, `download`, `graphicsApi`, `hasDebugStats`, `notes`).
 * @param {{meta: object, load: object, download: object|null, windows: object[], consoleErrors?: string[]}} measured - The raw run.
 * @returns {object} The profile.
 */
export function buildProfile(measured) {
    const samples = measured.windows.map(sampleFromWindow);
    const hasDebugStats = samples.some((sample) => sample.statsSamples > 0);
    const graphicsApi = samples.map((sample) => sample.graphicsApi).filter(Boolean).pop() ?? null;
    const notes = [];
    if (!hasDebugStats) notes.push("No debug:stats answer: draw calls, batches, SetPass calls, triangles and the graphics API need a development player with com.codewrx.webmessagebus.");
    if (measured.load.onLoadCompleteMs == null) notes.push("OnLoadComplete never arrived: times are measured from when the wait gave up, not from load.");
    return {
        tool: "profile-unity",
        ...measured.meta,
        graphicsApi,
        hasDebugStats,
        census: { engine: "Unity Web player", graphicsApi: graphicsApi ?? "unknown", meshes: "—", materials: "—", lights: [], shadows: [], postProcesses: "—" },
        load: measured.load,
        download: measured.download,
        samples,
        notes,
        consoleErrors: measured.consoleErrors ?? [],
    };
}

/** gzip level and Brotli quality of the release-size estimate (`--estimate-compressed`). */
const ESTIMATE_GZIP_LEVEL = 9;
const ESTIMATE_BROTLI_QUALITY = 9;

/** File extensions a Unity Web build serves already compressed. */
const COMPRESSED_EXTENSIONS = new Set([".gz", ".br"]);

/**
 * Estimates what an uncompressed file would download as when a release build compresses it: gzip (level 9) and
 * Brotli (quality 9). Development players are never compressed, so this is how their download sizes are compared
 * with what the release build ships.
 * @param {string} filePath - The file.
 * @returns {{gzipBytes: number, brotliBytes: number}} The compressed sizes.
 */
function estimateCompressed(filePath) {
    const bytes = fs.readFileSync(filePath);
    if (COMPRESSED_EXTENSIONS.has(path.extname(filePath))) return { gzipBytes: bytes.length, brotliBytes: bytes.length };
    return {
        gzipBytes: zlib.gzipSync(bytes, { level: ESTIMATE_GZIP_LEVEL }).length,
        brotliBytes: zlib.brotliCompressSync(bytes, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: ESTIMATE_BROTLI_QUALITY, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: bytes.length } }).length,
    };
}

/**
 * Lists a served build folder's files and sizes (what the browser downloads; compressed files as stored), optionally
 * with gzip / Brotli estimates of each file for a development build, which Unity never compresses.
 * @param {string} folder - The build folder (holds index.html and Build/).
 * @param {boolean} [estimate=false] - Add `gzipBytes` / `brotliBytes` per file and in total.
 * @returns {{folder: string, totalBytes: number, files: {path: string, bytes: number}[]}} The sizes, largest first.
 */
export function measureDownload(folder, estimate = false) {
    const files = [];
    const walk = (directory) => {
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
            const fullPath = path.join(directory, entry.name);
            if (entry.isDirectory()) walk(fullPath);
            else files.push({ path: path.relative(folder, fullPath).split(path.sep).join("/"), bytes: fs.statSync(fullPath).size, ...(estimate ? estimateCompressed(fullPath) : {}) });
        }
    };
    walk(folder);
    files.sort((first, second) => second.bytes - first.bytes);
    const download = { folder: path.resolve(folder), totalBytes: files.reduce((sum, file) => sum + file.bytes, 0), files };
    if (!estimate) return download;
    download.gzipBytes = files.reduce((sum, file) => sum + file.gzipBytes, 0);
    download.brotliBytes = files.reduce((sum, file) => sum + file.brotliBytes, 0);
    return download;
}

/**
 * The `/play` URL that opens a scene of the build (UnityTemplate's development `?scene=<scene URL>` parameter).
 * @param {string} host - The dev server's origin.
 * @param {string} build - The build's index.html URL.
 * @param {string} scene - The start scene name.
 * @returns {string} The absolute /play URL.
 */
function playUrl(host, build, scene) {
    const sceneUrl = `${build}?scene=${encodeURIComponent(scene)}`;
    return `${host}/play?scene=${encodeURIComponent(sceneUrl)}`;
}

/**
 * Waits for an amount of real time (used only to pace measurement inside a page session).
 * @param {number} milliseconds - How long.
 * @returns {Promise<void>} Resolves after it.
 */
function pause(milliseconds) {
    return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/**
 * Reads the arrival time of the first envelope with a given message name.
 * @param {any} page - The bt-cdp page.
 * @param {string} message - The message name.
 * @returns {Promise<number|null>} Milliseconds since the host page's navigation started, or null.
 */
async function arrivalTime(page, message) {
    return page.evaluate(`(() => { const entry = window.__btUnityLog.find((item) => item.message === ${JSON.stringify(message)}); return entry ? Math.round(entry.time) : null; })()`);
}

/**
 * Asks the game for `debug:stats` once and waits for the answer.
 * @param {any} page - The bt-cdp page.
 * @param {string} buildOrigin - The build's origin (the frame is posted to at it).
 * @param {number} requestId - A request id no one else uses.
 * @returns {Promise<object|null>} The answer's data, or null when none arrived in time.
 */
async function requestStats(page, buildOrigin, requestId) {
    await page.evaluate(`document.querySelector("iframe").contentWindow.postMessage({ source: "eventbus", message: "debug:stats", requestId: ${requestId} }, ${JSON.stringify(buildOrigin)}); true`);
    const deadline = Date.now() + STATS_REPLY_TIMEOUT_MILLISECONDS;
    while (Date.now() < deadline) {
        const answer = await page.evaluate(`(() => { const entry = window.__btUnityLog.find((item) => item.replyTo === ${requestId}); return entry ? entry.data : null; })()`);
        if (answer) return answer;
        await pause(POLL_MILLISECONDS);
    }
    return null;
}

/**
 * Measures one window: records host frame times and asks for `debug:stats` every STATS_INTERVAL_MILLISECONDS.
 * @param {any} page - The bt-cdp page.
 * @param {{buildOrigin: string, windowSeconds: number, atSeconds: number, nextRequestId: () => number, statsAvailable: boolean}} context - The window.
 * @returns {Promise<{atSeconds: number, frameDeltasMs: number[], stats: object[]}>} The raw window.
 */
async function measureWindow(page, context) {
    await page.evaluate(`window.__btUnityFrames.times = []; window.__btUnityFrames.recording = true; true`);
    const stats = [];
    const windowEnd = Date.now() + context.windowSeconds * MILLISECONDS_PER_SECOND;
    while (Date.now() < windowEnd) {
        if (context.statsAvailable) {
            const answer = await requestStats(page, context.buildOrigin, context.nextRequestId());
            if (answer) stats.push(answer);
        }
        await pause(STATS_INTERVAL_MILLISECONDS);
    }
    const times = await page.evaluate(`(() => { const clock = window.__btUnityFrames; clock.recording = false; return clock.times.slice(); })()`);
    const frameDeltasMs = times.slice(1).map((time, index) => time - times[index]);
    return { atSeconds: context.atSeconds, frameDeltasMs, stats };
}

/** Attempts and spacing for removing Chrome's scratch profile while the killed browser lets go of it. */
const PROFILE_REMOVE_RETRIES = 10;
const PROFILE_REMOVE_RETRY_MILLISECONDS = 300;

/**
 * Removes the scratch Chrome profile; a folder Chrome still holds is left for the OS to clean, never an error.
 * @param {string} profileDirectory - The scratch profile folder.
 */
function removeScratchProfile(profileDirectory) {
    try {
        fs.rmSync(profileDirectory, { recursive: true, force: true, maxRetries: PROFILE_REMOVE_RETRIES, retryDelay: PROFILE_REMOVE_RETRY_MILLISECONDS });
    } catch {
        // Chrome may still be writing its profile as it exits; the folder is in the OS temp directory.
    }
}

/**
 * Opens the player, waits for OnLoadComplete, and measures each requested time after it.
 * @param {Record<string, string>} flags - The command-line flags.
 * @returns {Promise<object>} The profile.
 */
async function profile(flags) {
    const options = { ...DEFAULTS, ...flags };
    const times = String(options.times).split(",").map(Number).filter((value) => value >= 0).sort((first, second) => first - second);
    const hideWebGpu = options.webgpu === "off";
    const buildOrigin = new URL(options.build).origin;
    const { launchChrome, openPage } = await import(pathToFileURL(options.cdp ?? process.env.BT_CDP ?? DEFAULT_CDP_PATH).href);
    const profileDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "bt-profile-unity-"));
    const chrome = await launchChrome({ port: Number(options.port), profileDirectory });
    let requestId = FIRST_REQUEST_ID;
    try {
        const page = await openPage({ port: Number(options.port), url: "about:blank", width: Number(options.width), height: Number(options.height) });
        await page.send("Page.addScriptToEvaluateOnNewDocument", { source: recorderSource(hideWebGpu) });
        const url = playUrl(options.host, options.build, options.scene);
        await page.navigate(url);
        await page.evaluate(FRAME_CLOCK_SOURCE);
        const loaded = await page.waitFor(`window.__btUnityLog.some((entry) => entry.message === "OnLoadComplete")`, Number(options.readyTimeout) * MILLISECONDS_PER_SECOND).then(() => true, () => false);
        const load = {};
        for (const [field, message] of Object.entries(LOAD_MESSAGES)) load[`${field}Ms`] = await arrivalTime(page, message);
        const startedAt = Date.now();
        const windows = [];
        let statsAvailable = loaded;
        for (const atSeconds of times) {
            const waitMilliseconds = startedAt + atSeconds * MILLISECONDS_PER_SECOND - Date.now();
            if (waitMilliseconds > 0) await pause(waitMilliseconds);
            if (options.shots) {
                fs.mkdirSync(options.shots, { recursive: true });
                await page.screenshot(path.join(options.shots, `t-${atSeconds}s.png`));
            }
            const measurement = await measureWindow(page, { buildOrigin, windowSeconds: Number(options.window), atSeconds, nextRequestId: () => requestId++, statsAvailable });
            if (measurement.stats.length === 0) statsAvailable = false;
            windows.push(measurement);
        }
        const consoleErrors = page.consoleErrors().map((message) => message.text);
        await page.close();
        return buildProfile({
            meta: { url, scene: options.scene, build: options.build, webgpuInBrowser: !hideWebGpu, measuredAt: new Date().toISOString(), windowSeconds: Number(options.window), times },
            load,
            download: options["build-dir"] ? measureDownload(options["build-dir"], options["estimate-compressed"] === "true") : null,
            windows,
            consoleErrors,
        });
    } finally {
        chrome.kill();
        removeScratchProfile(profileDirectory);
    }
}

/** Entry point: profiles, writes the JSON and prints a short summary. */
async function main() {
    const flags = parseFlags(process.argv.slice(2));
    const result = await profile(flags);
    const output = flags.out ?? "profile-unity.json";
    fs.mkdirSync(path.dirname(path.resolve(output)), { recursive: true });
    fs.writeFileSync(output, JSON.stringify(result, null, 2) + "\n");
    const lines = result.samples.map((sample) => `  ${sample.atSeconds}s: ${sample.fps?.toFixed(1)} fps, p95 ${sample.p95Ms?.toFixed(1)} ms, draws ${sample.drawCalls}, batches ${sample.batches}, SetPass ${sample.setPassCalls}, ${sample.graphicsApi}`);
    process.stdout.write(`profile-unity: ${result.scene} on ${result.graphicsApi ?? "unknown API"}, OnLoadComplete at ${result.load.onLoadCompleteMs} ms, download ${result.download?.totalBytes ?? "?"} bytes → ${output}\n${lines.join("\n")}\n`);
    if (result.notes.length > 0) process.stdout.write(result.notes.map((note) => `  note: ${note}`).join("\n") + "\n");
}

const isCommandLine = process.argv[1] != null && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isCommandLine) {
    main().catch((error) => {
        process.stderr.write(`profile-unity: ${error.stack ?? error}\n`);
        process.exit(1);
    });
}
