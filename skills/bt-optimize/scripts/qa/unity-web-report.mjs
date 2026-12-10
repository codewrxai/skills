/**
 * bt-optimize Unity → Web report: reads the JSON the pass writes into its report folder — `survey.json`, `tune.json`,
 * `verify.json` (BtWebOptimize.cs), `build.json` (BtWebOptimize.Build) and the profiles (profile-unity.mjs) — and
 * writes `report.md`: the build to ship, draw calls / load time / download size before → after, the graphics API on
 * WebGPU and on the WebGL 2 fallback, every change with its reason, what stayed and why, and the protected-file hashes.
 * The readers are exported for the skill's tests.
 *
 * Usage:
 *   node unity-web-report.mjs --dir <report folder> [--before before.json] [--after after-webgpu.json]
 *     [--fallback after-webgl2.json] [--build-url http://localhost:8961/index.html] [--out report.md]
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

/** Bytes per megabyte, for the report's sizes. */
const BYTES_PER_MEGABYTE = 1024 * 1024;

/** Graphics API names as Unity reports them, in the words the report uses. */
const GRAPHICS_API_NAMES = Object.freeze({ WebGPU: "WebGPU", OpenGLES3: "WebGL 2" });

/**
 * Reads a recorded survey: its totals and every repeated mesh group, largest first.
 * @param {object} survey - The parsed survey.json.
 * @returns {{totals: object, repeatedGroups: {scene: string, mesh: string, materials: string[], count: number, movers: number, batchingStatic: number, shadowCasters: number}[], webProfiles: object[]}} The summary.
 */
export function readSurvey(survey) {
    if (survey?.tool !== "BtWebOptimize.Survey") throw new Error("Not a BtWebOptimize survey report.");
    const repeatedGroups = survey.scenes.flatMap((scene) => scene.groups
        .filter((group) => group.repeated)
        .map((group) => ({
            scene: scene.path,
            mesh: group.mesh,
            materials: group.materials,
            count: group.count,
            movers: group.movers,
            batchingStatic: group.batchingStaticCount,
            shadowCasters: group.shadowCasters,
        })));
    repeatedGroups.sort((first, second) => second.count - first.count);
    return { totals: survey.totals, repeatedGroups, webProfiles: survey.profiles };
}

/**
 * Lists every place a tune report names the source scene or the base (default) build profile as changed: in
 * `changedAssets`, as a change's `target`, or as a protected file whose hash moved.
 * @param {object} tune - The parsed tune.json.
 * @returns {string[]} One line per violation; empty when the source and the default profile were left alone.
 */
export function protectedChanges(tune) {
    if (tune?.tool !== "BtWebOptimize.Tune") throw new Error("Not a BtWebOptimize tune report.");
    const protectedPaths = [tune.source, tune.baseProfile];
    const violations = [];
    for (const asset of tune.changedAssets) {
        if (protectedPaths.includes(asset)) violations.push(`changedAssets names ${asset}`);
    }
    for (const change of tune.changes) {
        if (protectedPaths.includes(change.target)) violations.push(`a change targets ${change.target}: ${change.change}`);
    }
    for (const file of tune.protectedFiles) {
        if (!file.unchanged) violations.push(`${file.path} (${file.role}) changed: ${file.before} → ${file.after}`);
    }
    if (protectedPaths.some((protectedPath) => !tune.protectedFiles.some((file) => file.path === protectedPath))) {
        violations.push("the report does not hash the source scene and the default profile");
    }
    return violations;
}

/**
 * Formats a byte count in megabytes.
 * @param {number|null|undefined} bytes - The byte count.
 * @returns {string} For example "63.3 MB", or "—".
 */
function formatMegabytes(bytes) {
    return bytes == null ? "—" : `${(bytes / BYTES_PER_MEGABYTE).toFixed(1)} MB`;
}

/**
 * Formats a before → after change with its percentage.
 * @param {number|null|undefined} before - The before value.
 * @param {number|null|undefined} after - The after value.
 * @param {(value: number) => string} [format] - Formats one value.
 * @returns {string} For example "454 → **35** (-92%)".
 */
function formatChange(before, after, format = String) {
    if (before == null || after == null) return "—";
    const percent = before !== 0 ? Math.round(((after - before) / before) * 100) : 0;
    return `${format(before)} → **${format(after)}** (${percent >= 0 ? "+" : ""}${percent}%)`;
}

/**
 * The median of one sample field across a profile's times.
 * @param {object} profile - A profile-unity.mjs run.
 * @param {string} field - The sample field.
 * @returns {number|null} The median, or null.
 */
function medianOf(profile, field) {
    const values = profile.samples.map((sample) => sample[field]).filter((value) => typeof value === "number").sort((first, second) => first - second);
    return values.length > 0 ? values[Math.floor(values.length / 2)] : null;
}

/**
 * Names a graphics API in the report's words.
 * @param {string|null} api - Unity's name.
 * @returns {string} The display name.
 */
function apiName(api) {
    return api == null ? "unknown" : (GRAPHICS_API_NAMES[api] ?? api);
}

/**
 * Builds the report's Markdown.
 * @param {{survey: object, tune: object, verify: object|null, build: object|null, before: object, after: object, fallback: object|null, buildUrl: string}} inputs - The parsed reports.
 * @returns {string} The Markdown.
 */
export function renderReport(inputs) {
    const { survey, tune, verify, build, before, after, fallback, buildUrl } = inputs;
    const surveySummary = readSurvey(survey);
    const violations = protectedChanges(tune);
    const largest = surveySummary.repeatedGroups[0];
    const lines = [];
    lines.push(`# bt-optimize — Unity → Web pass: ${path.basename(tune.source, ".unity")}`);
    lines.push("");
    lines.push("## Ship this build");
    lines.push("");
    lines.push(`- **Scene:** \`${tune.output}\` (the working copy; \`${tune.source}\` is the untouched baseline).`);
    lines.push(`- **Build profile:** \`${tune.profile}\` (its own player-setting overrides; \`${tune.baseProfile}\` and Player Settings untouched).`);
    lines.push(`- **Build:** \`${build?.output ?? "—"}\` (${build?.development ? "development" : "release"} player, ${build?.result ?? "not built"}, scenes ${build?.scenes?.map((scene) => path.basename(scene, ".unity")).join(", ") ?? "—"}); open \`${buildUrl}?scene=${path.basename(tune.output, ".unity")}\`.`);
    lines.push("");
    lines.push("## Before → after (same times after OnLoadComplete)");
    lines.push("");
    lines.push("| | Before | After (WebGPU) | After, WebGPU removed (fallback) |");
    lines.push("|---|---|---|---|");
    lines.push(`| Graphics API | ${apiName(before.graphicsApi)} | ${apiName(after.graphicsApi)} | ${apiName(fallback?.graphicsApi ?? null)} |`);
    lines.push(`| Draw calls (median) | ${medianOf(before, "drawCalls")} | ${formatChange(medianOf(before, "drawCalls"), medianOf(after, "drawCalls"))} | ${fallback ? formatChange(medianOf(before, "drawCalls"), medianOf(fallback, "drawCalls")) : "—"} |`);
    lines.push(`| Batches (median) | ${medianOf(before, "batches")} | ${medianOf(after, "batches")} | ${fallback ? medianOf(fallback, "batches") : "—"} |`);
    lines.push(`| SetPass calls (median) | ${medianOf(before, "setPassCalls")} | ${medianOf(after, "setPassCalls")} | ${fallback ? medianOf(fallback, "setPassCalls") : "—"} |`);
    lines.push(`| Triangles (median) | ${medianOf(before, "triangles")} | ${medianOf(after, "triangles")} | ${fallback ? medianOf(fallback, "triangles") : "—"} |`);
    lines.push(`| FPS (median) | ${medianOf(before, "fps")?.toFixed(1)} | ${medianOf(after, "fps")?.toFixed(1)} | ${fallback ? medianOf(fallback, "fps")?.toFixed(1) : "—"} |`);
    lines.push(`| Time to OnLoadComplete | ${before.load.onLoadCompleteMs} ms | ${formatChange(before.load.onLoadCompleteMs, after.load.onLoadCompleteMs, (value) => `${value} ms`)} | ${fallback ? `${fallback.load.onLoadCompleteMs} ms` : "—"} |`);
    lines.push(`| Download, as served | ${formatMegabytes(before.download?.totalBytes)} | ${formatChange(before.download?.totalBytes, after.download?.totalBytes, formatMegabytes)} | same build |`);
    lines.push(`| Download, gzip estimate | ${formatMegabytes(before.download?.gzipBytes)} | ${formatChange(before.download?.gzipBytes, after.download?.gzipBytes, formatMegabytes)} | |`);
    lines.push(`| Download, Brotli estimate | ${formatMegabytes(before.download?.brotliBytes)} | ${formatChange(before.download?.brotliBytes, after.download?.brotliBytes, formatMegabytes)} | |`);
    lines.push(`| Console errors | ${before.consoleErrors.length} | ${after.consoleErrors.length} | ${fallback ? fallback.consoleErrors.length : "—"} |`);
    lines.push("");
    lines.push("Development players are never compressed (Unity applies Compression Format to release builds only), so \"as served\" is the uncompressed size; the gzip and Brotli columns estimate what the release build downloads. The Web player reports no batch count (it reads 0).");
    lines.push("");
    lines.push("## What the survey found");
    lines.push("");
    lines.push(`${surveySummary.totals.renderers} renderers, ${surveySummary.totals.triangles} triangles, ~${surveySummary.totals.drawsEstimate} draws before batching, ${surveySummary.totals.shadowCasters} shadow casters; ${surveySummary.totals.repeatedGroups} repeated group(s).`);
    if (largest) lines.push(`Largest repeated group: \`${largest.mesh}\` × ${largest.count} with ${largest.materials.join(", ")} (${largest.movers} moving, ${largest.batchingStatic} Batching Static, ${largest.shadowCasters} casting shadows).`);
    for (const profile of surveySummary.webProfiles) {
        lines.push(`Profile \`${profile.profile}\`: graphics APIs ${profile.autoGraphicsApi ? "automatic" : ""} ${profile.graphicsApis.join(", ")}; compression ${profile.compression}; stripping ${profile.strippingLevel}; IL2CPP ${profile.codeGeneration}; code optimization ${profile.codeOptimization}; static batching ${profile.staticBatching ? "on" : "off"}.`);
    }
    lines.push("");
    lines.push("## What changed and why");
    lines.push("");
    lines.push("| Kind | Target | Objects | Change | Why |");
    lines.push("|---|---|---|---|---|");
    for (const change of tune.changes) lines.push(`| ${change.kind} | \`${change.target}\` | ${change.objects} | ${change.change} | ${change.reason} |`);
    lines.push("");
    lines.push("## What stayed and why");
    lines.push("");
    for (const kept of tune.leftAlone) lines.push(`- **${kept.target}** — ${kept.change}: ${kept.reason}.`);
    lines.push("");
    lines.push("## Verify and protected files");
    lines.push("");
    if (verify) lines.push(`Verify: ${verify.matchedObjects}/${verify.sourceObjects} objects in place, ${verify.visibleRenderers} visible renderers, shadow casting changed on ${verify.shadowCastingChanged}, profile scenes start with the copy: ${verify.profileScenesStartWithCopy}, **problems=${verify.problemCount}**.`);
    lines.push("");
    lines.push("| File | Role | SHA-256 before | After | Unchanged |");
    lines.push("|---|---|---|---|---|");
    for (const file of (verify ?? tune).protectedFiles) lines.push(`| \`${file.path}\` | ${file.role} | \`${file.before.slice(0, 12)}…\` | \`${file.after.slice(0, 12)}…\` | ${file.unchanged ? "yes" : "**NO**"} |`);
    lines.push("");
    lines.push(violations.length === 0 ? "The tune report names neither the source scene nor the default profile as changed." : `**Protected files changed:** ${violations.join("; ")}`);
    lines.push("");
    return lines.join("\n");
}

/**
 * Reads a JSON file, or returns null when it does not exist.
 * @param {string} filePath - The file.
 * @returns {object|null} The parsed JSON.
 */
function readJsonIfPresent(filePath) {
    return fs.existsSync(filePath) ? JSON.parse(fs.readFileSync(filePath, "utf8")) : null;
}

/** Entry point: reads the report folder and writes report.md. */
function main() {
    const flags = {};
    const argv = process.argv.slice(2);
    for (let i = 0; i < argv.length; i++) if (argv[i].startsWith("--")) flags[argv[i].slice(2)] = argv[i + 1];
    const folder = flags.dir ?? ".";
    const inFolder = (name) => path.resolve(folder, name);
    const markdown = renderReport({
        survey: readJsonIfPresent(inFolder("survey.json")),
        tune: readJsonIfPresent(inFolder("tune.json")),
        verify: readJsonIfPresent(inFolder("verify.json")),
        build: readJsonIfPresent(inFolder("build.json")),
        before: readJsonIfPresent(inFolder(flags.before ?? "before.json")),
        after: readJsonIfPresent(inFolder(flags.after ?? "after-webgpu.json")),
        fallback: readJsonIfPresent(inFolder(flags.fallback ?? "after-webgl2.json")),
        buildUrl: flags["build-url"] ?? "http://localhost:8961/index.html",
    });
    const output = flags.out ?? inFolder("report.md");
    fs.writeFileSync(output, markdown);
    process.stdout.write(`unity-web-report: wrote ${output}\n`);
}

const isCommandLine = process.argv[1] != null && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isCommandLine) main();
