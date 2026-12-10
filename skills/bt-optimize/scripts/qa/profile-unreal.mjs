/**
 * bt-optimize Unreal → WASM profiler: measures a packaged Unreal Engine web game (UE 5.9 Wasm) running inside
 * UnrealTemplate's `/play` page (the game in an iframe, talking to the host through the UnrealToolkit plugin) at fixed
 * times after `OnLoadComplete` (the engine page's `ue-ready` event for an export without the plugin), and writes the JSON shape `compare-profiles.mjs` reads — so the Unreal pass compares
 * before and after the way the other passes do.
 *
 * For each time it records frame times from the host page's `requestAnimationFrame` (FPS, p50 / p95 / worst frame), and —
 * in a Development build with the plugin — the plugin's `debug:stats` answer, asked several times across the window:
 * frame time, draw calls and primitives (median of the answers) and where the counts come from (`drawCallsSource`:
 * `webgpu` = the WebGPU RHI's own draw counter, `rhi`, or `scene` = mesh sections of the rendered static meshes). The
 * WebGPU RHI counts draws only when the game starts with `-WebGPUStats=N`, so the profiler adds it to the page link
 * (`--webgpu-stats 60`; `0` leaves the link alone). It also records the time to `OnLoadComplete`, the download by file —
 * what the export server sent during the run (its `--log-json` file, `--server-log`), split into the start-up download
 * (before `OnLoadComplete`) and what came after (late chunks) — and the export folder's files as stored
 * (`--export-dir`, a `.br` counted instead of its raw file), plus a screenshot per time. An export without the plugin
 * (MyProject) still gets frame times and download size; the report says that draw-call figures need the plugin.
 *
 * Usage:
 *   node profile-unreal.mjs --host http://localhost:5322 --build http://localhost:8902/index.html \
 *     --level /Game/Maps/Lvl_Test01 --server-log serve-8902.jsonl --export-dir UnrealToolkit/Export/Wasm \
 *     --times 10,15,20 --shots ./shots-before --out before.json
 *   node profile-unreal.mjs --host http://localhost:5322 --build http://localhost:8901/index.html \
 *     --level /Game/Maps/Lvl_Test01_Optimized --server-log serve-8901.jsonl --out after.json
 *   node profile-unreal.mjs --host http://localhost:5322 --build http://localhost:8974/index.html \
 *     --level /Game/FirstPerson/Lvl_FirstPerson --webgpu-stats 0 --out myproject.json
 *
 * Flags: --host (UnrealTemplate dev server) · --build (the export's index.html) · --level (start level; empty for the
 * export's default map) · --times <seconds after OnLoadComplete, comma-separated> (10,15,20) · --window <seconds measured
 * per time> (3) · --webgpu-stats <frames per WEBGPU_FRAME line, 0 = off> (60) · --args "<more UE arguments for the
 * link, e.g. -dpcvars=… for a diagnostic arm; Development pages only>" · --server-log <the export server's
 * --log-json file> · --export-dir <served export folder> · --shots <folder> · --out <file> · --port <DevTools port>
 * (9384) · --width / --height (1440 × 900) · --ready-timeout <seconds> (300) · --cdp <path of bt-cdp.mjs>.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { percentile } from "./profile-unity.mjs";

/** Where the Agent Reference installs bt-cdp.mjs, the headless Chrome rig every bt-* skill drives pages with. */
const DEFAULT_CDP_PATH = path.join(os.homedir(), ".claude", "toolkit", "reference", "references", "scripts", "bt-cdp.mjs");

/** Defaults for the command-line flags. */
const DEFAULTS = Object.freeze({
    host: "http://localhost:5322",
    build: "http://localhost:8901/index.html",
    level: "",
    times: "10,15,20",
    window: 3,
    webgpuStats: 60,
    port: 9384,
    width: 1440,
    height: 900,
    readyTimeout: 300,
});

/** Milliseconds per second. */
const MILLISECONDS_PER_SECOND = 1000;

/** How often `debug:stats` is asked during a measuring window, in milliseconds. */
const STATS_INTERVAL_MILLISECONDS = 400;

/** How long one `debug:stats` answer may take, in milliseconds. */
const STATS_REPLY_TIMEOUT_MILLISECONDS = 3000;

/** How long the host page is polled between checks while waiting, in milliseconds. */
const POLL_MILLISECONDS = 100;

/** Request ids the profiler uses, far above the host bus's own counter so they never collide. */
const FIRST_REQUEST_ID = 920000;

/** Percentiles reported for frame times. */
const MEDIAN_PERCENTILE = 50;
const HIGH_PERCENTILE = 95;

/** The numeric `debug:stats` fields of the UnrealToolkit plugin, mapped to their names in a profile sample. */
const STATS_FIELDS = Object.freeze({
    frameTimeMilliseconds: "frameTimeMs",
    drawCalls: "drawCalls",
    primitivesDrawn: "primitivesDrawn",
});

/** The text `debug:stats` fields that say where the counts come from. */
const SOURCE_FIELDS = Object.freeze({ drawCallsSource: "drawCallsSource", primitivesSource: "primitivesSource" });

/** Messages whose arrival time the load record keeps, as `<key>Ms` (milliseconds since the host page's navigation). */
const LOAD_MESSAGES = Object.freeze({ firstProgress: "OnLoadProgress", bridgeReady: "bridge:ready", onLoadComplete: "OnLoadComplete", pageReady: "page:ue-ready" });

/**
 * The page expression that is true once the game is ready to measure: OnLoadComplete from the plugin, or — when no
 * bridge:ready ever came (an export without the plugin) — the engine page's own ue-ready event.
 */
const READY_CONDITION = `(() => { const log = window.__btUnrealLog; const has = (name) => log.some((entry) => entry.message === name);
  return has("OnLoadComplete") || (has("page:ue-ready") && !has("bridge:ready")); })()`;

/** Attempts and spacing for removing Chrome's scratch profile while the killed browser lets go of it. */
const PROFILE_REMOVE_RETRIES = 10;
const PROFILE_REMOVE_RETRY_MILLISECONDS = 300;

/** The suffix of the Brotli copy the engine's server sends in place of a file. */
const BROTLI_SUFFIX = ".br";

/** The tag the game frame's copy of the page's `ue-ready` event travels under (ignored by the bus). */
const PAGE_READY_TAG = "bt-unreal-page-ready";

/** The log name the page's own `ue-ready` event is recorded under: the ready signal of an export without the plugin. */
const PAGE_READY_MESSAGE = "page:ue-ready";

/**
 * Installed in every frame before any page script: in the top page it records every bus envelope the game posts, with
 * its arrival time and wall-clock time; in the game frame it forwards the engine page's `ue-ready` event to the top page,
 * so an export without the plugin (no OnLoadComplete) still has a ready moment to measure from.
 */
const RECORDER_SOURCE = `(() => {
  if (window.top !== window) {
    window.addEventListener("ue-ready", () => window.top.postMessage({ source: ${JSON.stringify(PAGE_READY_TAG)} }, "*"), { once: true });
    return;
  }
  const log = [];
  window.__btUnrealLog = log;
  window.addEventListener("message", (event) => {
    const envelope = event.data;
    if (envelope == null || typeof envelope !== "object") return;
    if (envelope.source === ${JSON.stringify(PAGE_READY_TAG)}) { log.push({ message: ${JSON.stringify(PAGE_READY_MESSAGE)}, data: null, time: performance.now(), wall: Date.now() }); return; }
    if (envelope.source !== "eventbus") return;
    log.push({ message: envelope.message, data: envelope.data === undefined ? null : envelope.data, replyTo: envelope.replyTo, time: performance.now(), wall: Date.now() });
  }, true);
})();`;

/** Starts the host page's frame clock: every `requestAnimationFrame` time is kept while `recording` is on. */
const FRAME_CLOCK_SOURCE = `(() => {
  if (window.__btUnrealFrames) return true;
  const clock = { recording: false, times: [] };
  window.__btUnrealFrames = clock;
  const tick = (time) => { if (clock.recording) clock.times.push(time); requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
  return true;
})()`;

/** Dashed flag names mapped to the option names DEFAULTS uses. */
const FLAG_ALIASES = Object.freeze({ "webgpu-stats": "webgpuStats", "ready-timeout": "readyTimeout" });

/**
 * Reads `--name value` flags; dashed names in FLAG_ALIASES become their option names, other names stay as written.
 * @param {string[]} argv - process.argv.slice(2)
 * @returns {Record<string, string>} The flags by name.
 */
function parseFlags(argv) {
    const flags = {};
    for (let i = 0; i < argv.length; i++) {
        if (!argv[i].startsWith("--")) continue;
        const name = argv[i].slice(2);
        flags[FLAG_ALIASES[name] ?? name] = argv[i + 1];
    }
    return flags;
}

/**
 * Turns one measuring window into a compare-profiles sample: frame times from the host page, the median of the
 * `debug:stats` answers, and the count sources the answers name (the last one, or "mixed: a, b").
 * @param {{atSeconds: number, frameDeltasMs: number[], stats: object[]}} measurement - One window's raw measurements.
 * @returns {object} The sample: atSeconds, frames, fps, p50Ms, p95Ms, worstMs, frameTimeMs, drawCalls, primitivesDrawn,
 *   drawCallsSource, primitivesSource and statsSamples.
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
    for (const [statsName, sampleName] of Object.entries(SOURCE_FIELDS)) {
        const sources = [...new Set(measurement.stats.map((answer) => answer[statsName]).filter(Boolean))];
        sample[sampleName] = sources.length <= 1 ? (sources[0] ?? null) : `mixed: ${sources.join(", ")}`;
    }
    sample.statsSamples = measurement.stats.length;
    return sample;
}

/**
 * Builds the profile JSON in the shape compare-profiles.mjs reads (`census`, `samples`) plus the Unreal fields
 * (`load`, `download`, `hasDebugStats`, `drawCallsSource`, `notes`).
 * @param {{meta: object, load: object, download: object|null, windows: object[], consoleErrors?: string[]}} measured - The raw run.
 * @returns {object} The profile.
 */
export function buildProfile(measured) {
    const samples = measured.windows.map(sampleFromWindow);
    const hasDebugStats = samples.some((sample) => sample.statsSamples > 0);
    const drawCallsSource = samples.map((sample) => sample.drawCallsSource).filter(Boolean).pop() ?? null;
    const notes = [];
    if (!hasDebugStats) notes.push("No debug:stats answer: draw calls and primitives need a Development build with the UnrealToolkit plugin.");
    if (hasDebugStats && drawCallsSource === "scene") notes.push("Draw calls are the scene count (mesh sections of the rendered static meshes, main pass only): start the game with -WebGPUStats=N (--webgpu-stats) for the WebGPU RHI's own count.");
    if (measured.load.onLoadCompleteMs == null && measured.load.pageReadyMs != null) notes.push("No OnLoadComplete (no plugin): times are measured from the engine page's ue-ready event.");
    if (measured.load.onLoadCompleteMs == null && measured.load.pageReadyMs == null) notes.push("Neither OnLoadComplete nor ue-ready arrived: times are measured from when the wait gave up, not from load.");
    return {
        tool: "profile-unreal",
        ...measured.meta,
        hasDebugStats,
        drawCallsSource,
        census: { engine: "Unreal Engine Wasm (WebGPU)", meshes: "—", materials: "—", lights: [], shadows: [], postProcesses: "—" },
        load: measured.load,
        download: measured.download,
        samples,
        notes,
        consoleErrors: measured.consoleErrors ?? [],
    };
}

/**
 * Sums the export server's responses during a run (the engine's serve.py `--log-json` lines: `t0` epoch seconds, `path`,
 * `bytes`) by file, split at OnLoadComplete into the start-up download and what came after (late chunks).
 * @param {string} text - The log file's text.
 * @param {number} sinceEpochMilliseconds - Only responses that started at or after this time (the run's start).
 * @param {number|null} readyEpochMilliseconds - OnLoadComplete's wall-clock time, or null.
 * @returns {{totalBytes: number, startupBytes: number, afterReadyBytes: number, requests: number, files: {path: string, bytes: number, requests: number}[]}} Largest first.
 */
export function servedDownload(text, sinceEpochMilliseconds, readyEpochMilliseconds) {
    const byPath = new Map();
    let startupBytes = 0;
    let afterReadyBytes = 0;
    let requests = 0;
    for (const line of text.split("\n")) {
        if (line.trim() === "") continue;
        const record = JSON.parse(line);
        const startedAt = record.t0 * MILLISECONDS_PER_SECOND;
        if (startedAt < sinceEpochMilliseconds || typeof record.bytes !== "number") continue;
        const entry = byPath.get(record.path) ?? { path: record.path, bytes: 0, requests: 0 };
        entry.bytes += record.bytes;
        entry.requests += 1;
        byPath.set(record.path, entry);
        requests += 1;
        if (readyEpochMilliseconds != null && startedAt > readyEpochMilliseconds) afterReadyBytes += record.bytes;
        else startupBytes += record.bytes;
    }
    const files = [...byPath.values()].sort((first, second) => second.bytes - first.bytes);
    return { totalBytes: startupBytes + afterReadyBytes, startupBytes, afterReadyBytes, requests, files };
}

/**
 * Lists an export folder's files as the engine's server sends them: a file with a `.br` copy counts as the copy, the
 * copy itself is not listed twice.
 * @param {string} folder - The export folder (holds index.html).
 * @returns {{folder: string, totalBytes: number, files: {path: string, bytes: number}[]}} Largest first.
 */
export function exportFolderSize(folder) {
    const files = [];
    const walk = (directory) => {
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
            const fullPath = path.join(directory, entry.name);
            if (entry.isDirectory()) { walk(fullPath); continue; }
            if (entry.name.endsWith(BROTLI_SUFFIX)) continue;
            const brotliPath = fullPath + BROTLI_SUFFIX;
            const sentPath = fs.existsSync(brotliPath) ? brotliPath : fullPath;
            files.push({ path: path.relative(folder, sentPath).split(path.sep).join("/"), bytes: fs.statSync(sentPath).size });
        }
    };
    walk(folder);
    files.sort((first, second) => second.bytes - first.bytes);
    return { folder: path.resolve(folder), totalBytes: files.reduce((sum, file) => sum + file.bytes, 0), files };
}

/**
 * The /play URL that opens a level of the export (UnrealTemplate's development `?scene=<scene URL>` parameter, the
 * scene URL being `index.html?args=<level> [-WebGPUStats=N] [extra UE arguments]`).
 * @param {{host: string, build: string, level: string, webgpuStats: number, args?: string}} options - The run's options.
 * @returns {string} The absolute /play URL.
 */
export function playUrl(options) {
    const args = [options.level, Number(options.webgpuStats) > 0 ? `-WebGPUStats=${Number(options.webgpuStats)}` : "", options.args ?? ""].filter(Boolean).join(" ");
    const sceneUrl = args ? `${options.build}?args=${encodeURIComponent(args)}` : options.build;
    return `${options.host}/play?scene=${encodeURIComponent(sceneUrl)}`;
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
 * Reads the arrival of the first envelope with a given message name.
 * @param {any} page - The bt-cdp page.
 * @param {string} message - The message name.
 * @returns {Promise<{time: number, wall: number}|null>} Milliseconds since navigation and epoch milliseconds, or null.
 */
async function arrival(page, message) {
    return page.evaluate(`(() => { const entry = window.__btUnrealLog.find((item) => item.message === ${JSON.stringify(message)}); return entry ? { time: Math.round(entry.time), wall: entry.wall } : null; })()`);
}

/**
 * Asks the game for `debug:stats` once and waits for the answer.
 * @param {any} page - The bt-cdp page.
 * @param {string} buildOrigin - The export's origin (the frame is posted to at it).
 * @param {number} requestId - A request id no one else uses.
 * @returns {Promise<object|null>} The answer's data, or null when none arrived in time.
 */
async function requestStats(page, buildOrigin, requestId) {
    await page.evaluate(`document.querySelector("iframe").contentWindow.postMessage({ source: "eventbus", message: "debug:stats", requestId: ${requestId} }, ${JSON.stringify(buildOrigin)}); true`);
    const deadline = Date.now() + STATS_REPLY_TIMEOUT_MILLISECONDS;
    while (Date.now() < deadline) {
        const answer = await page.evaluate(`(() => { const entry = window.__btUnrealLog.find((item) => item.replyTo === ${requestId}); return entry ? entry.data : null; })()`);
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
    await page.evaluate(`window.__btUnrealFrames.times = []; window.__btUnrealFrames.recording = true; true`);
    const stats = [];
    const windowEnd = Date.now() + context.windowSeconds * MILLISECONDS_PER_SECOND;
    while (Date.now() < windowEnd) {
        if (context.statsAvailable) {
            const answer = await requestStats(page, context.buildOrigin, context.nextRequestId());
            if (answer) stats.push(answer);
        }
        await pause(STATS_INTERVAL_MILLISECONDS);
    }
    const times = await page.evaluate(`(() => { const clock = window.__btUnrealFrames; clock.recording = false; return clock.times.slice(); })()`);
    const frameDeltasMs = times.slice(1).map((time, index) => time - times[index]);
    return { atSeconds: context.atSeconds, frameDeltasMs, stats };
}

/**
 * Builds the run's download record from the server log and the export folder, whichever were given.
 * @param {Record<string, string>} options - The run's options.
 * @param {number} runStartedAt - Epoch milliseconds when the page was opened.
 * @param {number|null} readyWall - OnLoadComplete's epoch milliseconds, or null.
 * @returns {object|null} The download record, or null when neither source was given.
 */
function downloadRecord(options, runStartedAt, readyWall) {
    const served = options["server-log"] && fs.existsSync(options["server-log"]) ? servedDownload(fs.readFileSync(options["server-log"], "utf8"), runStartedAt, readyWall) : null;
    const folder = options["export-dir"] ? exportFolderSize(options["export-dir"]) : null;
    if (!served && !folder) return null;
    return { totalBytes: served ? served.totalBytes : folder.totalBytes, measuredFrom: served ? "server log" : "export folder", served, folder };
}

/**
 * Opens the game, waits for OnLoadComplete, and measures each requested time after it.
 * @param {Record<string, string>} flags - The command-line flags.
 * @returns {Promise<object>} The profile.
 */
async function profile(flags) {
    const options = { ...DEFAULTS, ...flags };
    const times = String(options.times).split(",").map(Number).filter((value) => value >= 0).sort((first, second) => first - second);
    const buildOrigin = new URL(options.build).origin;
    const { launchChrome, openPage } = await import(pathToFileURL(options.cdp ?? process.env.BT_CDP ?? DEFAULT_CDP_PATH).href);
    const profileDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "bt-profile-unreal-"));
    const chrome = await launchChrome({ port: Number(options.port), profileDirectory });
    let requestId = FIRST_REQUEST_ID;
    try {
        const page = await openPage({ port: Number(options.port), url: "about:blank", width: Number(options.width), height: Number(options.height) });
        // A headless page has no focus, and the Unreal page pauses an unfocused game
        await page.send("Emulation.setFocusEmulationEnabled", { enabled: true });
        await page.send("Page.addScriptToEvaluateOnNewDocument", { source: RECORDER_SOURCE });
        const url = playUrl(options);
        const runStartedAt = Date.now();
        await page.navigate(url);
        await page.evaluate(FRAME_CLOCK_SOURCE);
        const loaded = await page.waitFor(READY_CONDITION, Number(options.readyTimeout) * MILLISECONDS_PER_SECOND).then(() => true, () => false);
        const load = {};
        let readyWall = null;
        for (const [field, message] of Object.entries(LOAD_MESSAGES)) {
            const arrived = await arrival(page, message);
            load[`${field}Ms`] = arrived ? arrived.time : null;
            if ((message === "OnLoadComplete" || message === PAGE_READY_MESSAGE) && arrived && readyWall == null) readyWall = arrived.wall;
        }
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
            meta: { url, level: options.level || null, build: options.build, webgpuStatsFrames: Number(options.webgpuStats), extraArgs: options.args ?? null, measuredAt: new Date().toISOString(), windowSeconds: Number(options.window), times },
            load,
            download: downloadRecord(options, runStartedAt, readyWall),
            windows,
            consoleErrors,
        });
    } finally {
        chrome.kill();
        fs.rmSync(profileDirectory, { recursive: true, force: true, maxRetries: PROFILE_REMOVE_RETRIES, retryDelay: PROFILE_REMOVE_RETRY_MILLISECONDS });
    }
}

/** Entry point: profiles, writes the JSON and prints a short summary. */
async function main() {
    const flags = parseFlags(process.argv.slice(2));
    const result = await profile(flags);
    const output = flags.out ?? "profile-unreal.json";
    fs.mkdirSync(path.dirname(path.resolve(output)), { recursive: true });
    fs.writeFileSync(output, JSON.stringify(result, null, 2) + "\n");
    const lines = result.samples.map((sample) => `  ${sample.atSeconds}s: ${sample.fps?.toFixed(1) ?? "—"} fps, p95 ${sample.p95Ms?.toFixed(1) ?? "—"} ms, game frame ${sample.frameTimeMs?.toFixed(1) ?? "—"} ms, draws ${sample.drawCalls} (${sample.drawCallsSource}), primitives ${sample.primitivesDrawn} (${sample.primitivesSource})`);
    process.stdout.write(`profile-unreal: ${result.level ?? "default map"}, OnLoadComplete at ${result.load.onLoadCompleteMs} ms, download ${result.download?.totalBytes ?? "?"} bytes (${result.download?.measuredFrom ?? "not measured"}) → ${output}\n${lines.join("\n")}\n`);
    if (result.notes.length > 0) process.stdout.write(result.notes.map((note) => `  note: ${note}`).join("\n") + "\n");
}

const isCommandLine = process.argv[1] != null && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isCommandLine) {
    main().catch((error) => {
        process.stderr.write(`profile-unreal: ${error.stack ?? error}\n`);
        process.exit(1);
    });
}
