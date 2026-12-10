/**
 * bt-optimize report table: compares profile-browser.mjs runs of the same views (pinned with --poses, or timeline
 * runs with the same --times) and prints a Markdown table — FPS, frame times, draws per pass, active meshes; for
 * profile-unity.mjs runs also draw calls, batches, SetPass calls, the graphics API, load time and download size; for
 * profile-unreal.mjs runs the game's frame time, draw calls, primitives, load time and download.
 *
 * Usage:
 *   node compare-profiles.mjs --label Original,Optimized before-pinned.json after-pinned.json [more.json …]
 */
import fs from "node:fs";
import path from "node:path";

/**
 * Reads `--name value` pairs and positional file arguments.
 * @param {string[]} argv - process.argv.slice(2)
 * @returns {{flags: Record<string, string>, files: string[]}}
 */
function parseArguments(argv) {
    const flags = {};
    const files = [];
    for (let i = 0; i < argv.length; i++) {
        if (argv[i].startsWith("--")) flags[argv[i].slice(2)] = argv[++i];
        else files.push(argv[i]);
    }
    return { flags, files };
}

/** Formats a number change as "a → b (±x%)". */
function change(before, after, digits = 0) {
    if (before == null || after == null) return "—";
    const percent = before !== 0 ? Math.round(((after - before) / before) * 100) : 0;
    return `${before.toFixed(digits)} → **${after.toFixed(digits)}** (${percent >= 0 ? "+" : ""}${percent}%)`;
}

/** How many owners and repeated shapes each pin's accounting tables list. */
const DRAW_OWNER_ROWS = 12;

/** The owner name profile-browser.mjs gives main-pass draws no scene object's render call made. */
const UNOWNED = "(unowned)";

/**
 * Whether a run's accounting measured its draws per render call (profiles from before that have no frameMainDraws
 * and no "(unowned)" entry, so a missing owner there means "not measured", not "no draws").
 * @param {object|null} accounting - one run's drawOwners at a pin
 */
function isMeasured(accounting) {
    return accounting != null && accounting.frameMainDraws != null;
}

/**
 * The owner names one pin's table lists: the top DRAW_OWNER_ROWS of every run, plus "(unowned)" whenever a run
 * measured its draws, so a draw no object owns is never cut off the table (and a measured 0 shows every draw owned).
 * @param {(object|null)[]} accountings - each run's drawOwners at this pin (null when the run has none)
 * @returns {string[]} the owner names, in first-seen order
 */
function tableOwnerNames(accountings) {
    const present = accountings.filter(Boolean);
    const topOwners = present.flatMap((accounting) => accounting.owners.slice(0, DRAW_OWNER_ROWS).map((owner) => owner.owner));
    const showUnowned = present.some((accounting) => isMeasured(accounting) || accounting.owners.some((owner) => owner.owner === UNOWNED));
    return [...new Set(showUnowned ? [...topOwners, UNOWNED] : topOwners)];
}

/**
 * One run's draws for one owner: its draws, 0 when the run lists no such owner, "—" when the run has no accounting
 * (or, for "(unowned)", did not measure draws per render call).
 * @param {object|null} accounting - the run's drawOwners at this pin
 * @param {string} ownerName - the owner of this table row
 * @returns {number|string} the cell value
 */
function ownerDrawsCell(accounting, ownerName) {
    if (accounting == null) return "—";
    const owner = accounting.owners.find((candidate) => candidate.owner === ownerName);
    if (owner) return owner.draws;
    if (ownerName === UNOWNED && !isMeasured(accounting)) return "—";
    return 0;
}

/**
 * The last run's description column for one owner: its skinned / instanced / lightmapped mesh counts, or for
 * "(unowned)" the classes whose render made those draws.
 * @param {object|undefined} latest - the owner's entry in the last run, if it has one
 * @returns {string} the cell text
 */
function ownerKinds(latest) {
    if (!latest) return "—";
    if (latest.sources) return `made by ${latest.sources.join(", ")}`;
    return `${latest.skinned} / ${latest.instances} / ${latest.lightmapped}`;
}

/**
 * Appends, per pinned view, the main-pass draws by owning scene object for every run side by side (with any
 * "(unowned)" draws), the accounted total beside the frame's measured main-pass draws, then the last run's repeated
 * shapes that still cost one draw per copy and why. A pin the last run has no accounting for is skipped, and a run
 * without accounting shows "—"; runs profiled before draws were measured per render call have no frameMainDraws (and
 * no "(unowned)" entry) and show "—" in those rows.
 * @param {string[]} lines - the report lines to append to
 * @param {object[]} runs - the parsed profile runs, in label order
 * @param {(index: number) => string} name - the label of run `index`
 */
function appendDrawOwners(lines, runs, name) {
    const last = runs[runs.length - 1];
    for (const pin of last.pins) {
        const accountings = runs.map((run) => (run.pins || []).find((candidate) => candidate.atSeconds === pin.atSeconds)?.drawOwners ?? null);
        const lastAccounting = accountings[accountings.length - 1];
        if (lastAccounting == null) continue;
        lines.push(`**Main-pass draws by owner — ${pin.atSeconds} s view**`);
        lines.push("");
        lines.push(`| Owner | ${runs.map((_, index) => name(index)).join(" | ")} | Skinned / instanced / lightmapped meshes (${name(runs.length - 1)}) | Shadow-map casters (${name(runs.length - 1)}) |`);
        lines.push(`|---|${runs.map(() => "---").join("|")}|---|---|`);
        for (const ownerName of tableOwnerNames(accountings)) {
            const cells = accountings.map((accounting) => ownerDrawsCell(accounting, ownerName));
            const latest = lastAccounting.owners.find((owner) => owner.owner === ownerName);
            lines.push(`| ${ownerName} | ${cells.join(" | ")} | ${ownerKinds(latest)} | ${latest?.shadowCasters ?? "—"} |`);
        }
        lines.push(`| **All main-pass draws** (mainDraws) | ${accountings.map((accounting) => (accounting ? `**${accounting.mainDraws}**` : "—")).join(" | ")} | | |`);
        lines.push(`| Main-pass draws of the same frame (frameMainDraws) | ${accountings.map((accounting) => accounting?.frameMainDraws ?? "—").join(" | ")} | | |`);
        lines.push("");
        const costly = lastAccounting.repeats.filter((repeat) => repeat.blocker != null).slice(0, DRAW_OWNER_ROWS);
        if (costly.length === 0) continue;
        lines.push(`Repeated shapes still drawn once per copy (${name(runs.length - 1)}):`);
        lines.push("");
        lines.push("| Shape | Owner | Copies | Draws | Why the copies do not share one draw |");
        lines.push("|---|---|---|---|---|");
        for (const repeat of costly) lines.push(`| ${repeat.shape} | ${repeat.owner} | ${repeat.copies} | ${repeat.draws} | ${repeat.blocker} |`);
        lines.push("");
    }
}

/**
 * Formats a byte count as megabytes.
 * @param {number|null|undefined} bytes - The byte count.
 * @returns {number|null} Megabytes, or null.
 */
function megabytes(bytes) {
    return bytes == null ? null : bytes / (1024 * 1024);
}

/**
 * Appends the Unity Web player rows when the runs come from profile-unity.mjs: draw calls, batches, SetPass calls,
 * triangles and the graphics API at each time, then the time to OnLoadComplete and the download size. Runs from the
 * other profilers have none of these fields and print nothing here.
 * @param {string[]} lines - The report lines to append to.
 * @param {object[]} runs - The parsed profile runs, in label order.
 * @param {(index: number) => string} name - The label of run `index`.
 */
function appendUnityPlayer(lines, runs, name) {
    const first = runs[0], last = runs[runs.length - 1];
    if (first.tool !== "profile-unity" || last.tool !== "profile-unity") return;
    lines.push("");
    lines.push(`| Time after OnLoadComplete | Draw calls | Batches | SetPass calls | Triangles | Graphics API |`);
    lines.push(`|---|---|---|---|---|---|`);
    for (const sample of first.samples) {
        const other = last.samples.find((candidate) => candidate.atSeconds === sample.atSeconds);
        if (!other) continue;
        lines.push(`| ${sample.atSeconds} s | ${change(sample.drawCalls, other.drawCalls)} | ${change(sample.batches, other.batches)} | ${change(sample.setPassCalls, other.setPassCalls)} | ${change(sample.triangles, other.triangles)} | ${sample.graphicsApi ?? "—"} → **${other.graphicsApi ?? "—"}** |`);
    }
    lines.push("");
    lines.push(`| | ${runs.map((_, index) => name(index)).join(" | ")} |`);
    lines.push(`|---|${runs.map(() => "---").join("|")}|`);
    lines.push(`| Time to OnLoadComplete (ms) | ${runs.map((run) => run.load?.onLoadCompleteMs ?? "—").join(" | ")} |`);
    lines.push(`| Download, as served (MB) | ${runs.map((run) => megabytes(run.download?.totalBytes)?.toFixed(1) ?? "—").join(" | ")} |`);
    lines.push(`| Download, gzip estimate (MB) | ${runs.map((run) => megabytes(run.download?.gzipBytes)?.toFixed(1) ?? "—").join(" | ")} |`);
    lines.push(`| Download, Brotli estimate (MB) | ${runs.map((run) => megabytes(run.download?.brotliBytes)?.toFixed(1) ?? "—").join(" | ")} |`);
    lines.push(`| Graphics API | ${runs.map((run) => run.graphicsApi ?? "—").join(" | ")} |`);
    lines.push("");
    lines.push("A counter the Web player does not provide reads 0 (Unity reports no batch count on the web).");
}

/**
 * Appends the Unreal Engine web game rows when the runs come from profile-unreal.mjs: the game's frame time, draw calls
 * and primitives from the plugin's debug:stats at each time (with where each count comes from), then the time to
 * OnLoadComplete (or the page's ue-ready for an export without the plugin) and the download, as the export server sent it
 * (start-up and after ready) and as the export folder stores it. Runs from the other profilers print nothing here.
 * @param {string[]} lines - The report lines to append to.
 * @param {object[]} runs - The parsed profile runs, in label order.
 * @param {(index: number) => string} name - The label of run `index`.
 */
function appendUnrealGame(lines, runs, name) {
    const first = runs[0], last = runs[runs.length - 1];
    if (first.tool !== "profile-unreal" || last.tool !== "profile-unreal") return;
    lines.push("");
    lines.push(`| Time after ready | Game frame ms | Draw calls | Primitives | Draw-call source |`);
    lines.push(`|---|---|---|---|---|`);
    for (const sample of first.samples) {
        const other = last.samples.find((candidate) => candidate.atSeconds === sample.atSeconds);
        if (!other) continue;
        lines.push(`| ${sample.atSeconds} s | ${change(sample.frameTimeMs, other.frameTimeMs, 1)} | ${change(sample.drawCalls, other.drawCalls)} | ${change(sample.primitivesDrawn, other.primitivesDrawn)} | ${sample.drawCallsSource ?? "—"} → ${other.drawCallsSource ?? "—"} |`);
    }
    const served = (run, key) => megabytes(run.download?.served?.[key])?.toFixed(1) ?? "—";
    lines.push("");
    lines.push(`| | ${runs.map((_, index) => name(index)).join(" | ")} |`);
    lines.push(`|---|${runs.map(() => "---").join("|")}|`);
    lines.push(`| Time to OnLoadComplete (ms) | ${runs.map((run) => run.load?.onLoadCompleteMs ?? "—").join(" | ")} |`);
    lines.push(`| Time to the page's ue-ready (ms) | ${runs.map((run) => run.load?.pageReadyMs ?? "—").join(" | ")} |`);
    lines.push(`| Download sent during the run (MB) | ${runs.map((run) => served(run, "totalBytes")).join(" | ")} |`);
    lines.push(`| — before ready / after ready (MB) | ${runs.map((run) => `${served(run, "startupBytes")} / ${served(run, "afterReadyBytes")}`).join(" | ")} |`);
    lines.push(`| Export folder as served, .br preferred (MB) | ${runs.map((run) => megabytes(run.download?.folder?.totalBytes)?.toFixed(1) ?? "—").join(" | ")} |`);
    lines.push("");
    lines.push("Draw-call source: webgpu = the WebGPU RHI's own count (every pass); scene = mesh sections of the rendered static meshes (main pass, before the renderer merges identical draws).");
}

/** Entry point. */
function main() {
    const { flags, files } = parseArguments(process.argv.slice(2));
    if (files.length < 2) throw new Error("Pass at least two profile JSON files (before, after).");
    const runs = files.map((file) => JSON.parse(fs.readFileSync(path.resolve(file), "utf8")));
    const labels = (flags.label || "").split(",").filter(Boolean);
    const name = (index) => labels[index] || path.basename(files[index], ".json");
    const lines = [];

    lines.push(`| | ${runs.map((_, i) => name(i)).join(" | ")} |`);
    lines.push(`|---|${runs.map(() => "---").join("|")}|`);
    const census = (key) => runs.map((run) => (run.census ? run.census[key] : "")).join(" | ");
    lines.push(`| Meshes | ${census("meshes")} |`);
    lines.push(`| Materials | ${census("materials")} |`);
    lines.push(`| Lights / shadow generators | ${runs.map((run) => run.census ? `${run.census.lights.length} / ${run.census.shadows.length}` : "").join(" | ")} |`);
    lines.push(`| Post passes | ${census("postProcesses")} |`);
    lines.push("");

    const first = runs[0], last = runs[runs.length - 1];
    if (first.pins && last.pins) {
        lines.push(`| View | FPS | p50 frame ms | p95 frame ms | Draws / frame | Shadow-map draws | Depth / other target draws | Main-pass draws | Active meshes |`);
        lines.push(`|---|---|---|---|---|---|---|---|---|`);
        for (const pin of first.pins) {
            const other = last.pins.find((candidate) => candidate.atSeconds === pin.atSeconds);
            if (!other) continue;
            const a = pin.baseline, b = other.baseline;
            lines.push(`| ${pin.atSeconds} s @ ${pin.pinned.position ? pin.pinned.position.map((v) => v.toFixed(1)).join(",") : pin.pinned} | ${change(a.fps, b.fps, 1)} | ${change(a.p50Ms, b.p50Ms, 1)} | ${change(a.p95Ms, b.p95Ms, 1)} | ${change(a.drawCalls, b.drawCalls)} | ${change(a.passes.shadowMaps, b.passes.shadowMaps)} | ${change(a.passes.otherTargets, b.passes.otherTargets)} | ${change(a.passes.main, b.passes.main)} | ${change(a.activeMeshes, b.activeMeshes)} |`);
        }
        lines.push("");
        appendDrawOwners(lines, runs, name);
    }
    if (first.samples && last.samples) {
        lines.push(`| Timeline | FPS | p95 frame ms | Worst frame ms | Draws / frame |`);
        lines.push(`|---|---|---|---|---|`);
        for (const sample of first.samples) {
            const other = last.samples.find((candidate) => candidate.atSeconds === sample.atSeconds);
            if (!other) continue;
            lines.push(`| ${sample.atSeconds} s | ${change(sample.fps, other.fps, 1)} | ${change(sample.p95Ms, other.p95Ms)} | ${change(sample.worstMs, other.worstMs)} | ${change(sample.drawCalls, other.drawCalls)} |`);
        }
        const mean = (run, key) => run.samples.reduce((sum, s) => sum + s[key], 0) / run.samples.length;
        const worst = (run) => Math.max(...run.samples.map((s) => s.worstMs));
        lines.push(`| **Average / worst** | ${change(mean(first, "fps"), mean(last, "fps"), 1)} | ${change(mean(first, "p95Ms"), mean(last, "p95Ms"))} | ${change(worst(first), worst(last))} | ${change(mean(first, "drawCalls"), mean(last, "drawCalls"))} |`);
        lines.push("");
        lines.push("Timeline rows are moments after load; a lighter scene loads sooner, so its tour can be ahead — compare pinned views for like-for-like numbers.");
    }
    appendUnityPlayer(lines, runs, name);
    appendUnrealGame(lines, runs, name);
    process.stdout.write(lines.join("\n") + "\n");
}

main();
