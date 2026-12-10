/**
 * bt-optimize Unreal → WASM report: reads the pass's survey and tune JSON (from scripts/unreal/optimize_level.py) and
 * the before → after table compare-profiles.mjs made from its profiles (profile-unreal.mjs), and writes `report.md` — the level to package, what changed and why,
 * what stayed and why, the proposals for the project's owner, the protected-file hashes, and the before → after tables.
 *
 * Usage:
 *   node unreal-report.mjs --dir <report folder> [--survey survey.json] [--tune tune.json]
 *     [--compare compare.md] [--export-url http://localhost:8901/index.html?args=/Game/…]
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

/** The tool name optimize_level.py writes into every report. */
const SURVEY_TOOL = "bt-optimize-unreal";

/** Repeated groups listed in the report. */
const REPORT_GROUP_ROWS = 12;

/**
 * Reads a survey report into the summary the plan, the report and the tests use.
 * @param {object} survey - The parsed survey JSON.
 * @returns {{level: string, project: string, totals: object, repeatedGroups: object[], largestGroup: object|null,
 *   webUnsupported: string[], webSettings: object[], proposals: object[]}} The summary.
 * @throws {Error} When the JSON is not an optimize_level.py survey.
 */
export function readSurvey(survey) {
    if (survey?.tool !== SURVEY_TOOL || survey.command !== "survey") throw new Error("Not a bt-optimize Unreal survey (tool bt-optimize-unreal, command survey)");
    const repeatedGroups = [...survey.repeatedGroups].sort((first, second) => second.count - first.count);
    return {
        level: survey.level,
        project: survey.project.name,
        totals: survey.totals,
        repeatedGroups,
        largestGroup: repeatedGroups[0] ?? null,
        webUnsupported: [
            ...survey.webUnsupported.settings.map((finding) => `${finding.setting}=${finding.value}`),
            ...(survey.webUnsupported.naniteMeshes.length > 0 ? [`${survey.webUnsupported.naniteMeshes.length} Nanite meshes`] : []),
        ],
        webSettings: survey.webSettings,
        proposals: survey.proposals,
    };
}

/**
 * Lists every way a tune report says the source level, another level or a chunk label changed.
 * @param {object} tune - The parsed tune JSON.
 * @returns {string[]} One line per problem; empty when nothing protected changed.
 */
export function protectedChanges(tune) {
    const problems = [];
    if (tune.output === tune.source) problems.push(`the working copy is the source level ${tune.source}`);
    if (!tune.sourceUnchanged) problems.push(`${tune.sourceFile} changed (${tune.sourceHashBefore} → ${tune.sourceHashAfter})`);
    for (const entry of tune.protectedFiles) {
        if (!entry.unchanged) problems.push(`${entry.file} changed during tune`);
    }
    return problems;
}

/**
 * Reads a JSON file of the report folder, or returns null when it is missing.
 * @param {string} filePath - The file.
 * @returns {object|null} The parsed JSON.
 */
function readOptional(filePath) {
    return filePath && fs.existsSync(filePath) ? JSON.parse(fs.readFileSync(filePath, "utf8")) : null;
}

/**
 * Writes the report's Markdown lines for one survey.
 * @param {ReturnType<typeof readSurvey>} summary - The survey summary.
 * @returns {string[]} The lines.
 */
function surveyLines(summary) {
    const totals = summary.totals;
    const lines = [`## Survey — ${summary.level}`, "",
        `${totals.actors} actors, ${totals.meshComponents} mesh components (${totals.instancedComponents} instanced, ${totals.instances} instances), ${totals.triangles} triangles, about ${totals.drawsEstimate} mesh draws per pass; ${totals.movable} Movable / ${totals.static} Static; ${totals.lights} lights (${totals.shadowCastingLights} cast shadows); ${totals.shadowCasters} shadow casters (${totals.smallShadowCasters} small); ${totals.textures} textures; ${totals.naniteMeshes} Nanite meshes.`, ""];
    if (summary.repeatedGroups.length > 0) {
        lines.push("| Repeated mesh | Copies | Movable | Largest side (cm) | Casts shadow |", "|---|---|---|---|---|");
        for (const group of summary.repeatedGroups.slice(0, REPORT_GROUP_ROWS)) lines.push(`| ${group.mesh} | ${group.count} | ${group.movable} | ${group.largestSideCm} | ${group.castShadow} |`);
        lines.push("");
    }
    if (summary.webUnsupported.length > 0) lines.push(`Not run on the web tiers: ${summary.webUnsupported.join(", ")}.`, "");
    for (const setting of summary.webSettings) lines.push(`Web-only setting kept: \`${setting.key}=${setting.value}\` (${setting.file}) — ${setting.reason ?? "no reason given"}`);
    return lines;
}

/**
 * Writes the report's Markdown lines for the tune.
 * @param {object} tune - The parsed tune JSON.
 * @param {string|undefined} exportUrl - Where the packaged copy plays.
 * @returns {string[]} The lines.
 */
function tuneLines(tune, exportUrl) {
    const lines = ["## Package this level", "", `- Working copy: **${tune.output}** (source ${tune.source}, untouched: ${tune.sourceUnchanged})`,
        `- ${tune.mapsToCook}`];
    if (exportUrl) lines.push(`- Plays at ${exportUrl}`);
    lines.push("", "## What changed and why", "");
    for (const change of tune.changes) lines.push(`- **${change.kind}** — ${change.target}: ${change.change} (${change.objects} objects). ${change.why}`);
    lines.push("", "## What stayed and why", "");
    for (const item of tune.leftAlone) lines.push(`- ${item.target}: ${item.why}`);
    lines.push("", "## Proposals for the project (never changed by the pass)", "");
    for (const proposal of tune.proposals) lines.push(`- **${proposal.setting}** — ${proposal.proposal}. ${proposal.why}`);
    const problems = protectedChanges(tune);
    lines.push("", "## Protected files", "", problems.length === 0 ? `All ${tune.protectedFiles.length} other levels and chunk labels hash the same before and after.` : problems.map((problem) => `- ${problem}`).join("\n"));
    return lines;
}

/** Entry point: writes report.md into --dir. */
function main() {
    const flags = {};
    const argv = process.argv.slice(2);
    for (let i = 0; i < argv.length; i += 2) flags[argv[i].replace(/^--/, "")] = argv[i + 1];
    const folder = flags.dir ?? ".";
    const resolve = (name, fallback) => path.join(folder, flags[name] ?? fallback);
    const survey = readOptional(resolve("survey", "survey.json"));
    const tune = readOptional(resolve("tune", "tune.json"));
    const compareFile = resolve("compare", "compare.md");
    const lines = ["# bt-optimize — Unreal → WASM report", ""];
    if (tune) lines.push(...tuneLines(tune, flags["export-url"]), "");
    if (survey) lines.push(...surveyLines(readSurvey(survey)), "");
    if (fs.existsSync(compareFile)) lines.push("## Before → after (profile-unreal, debug:stats)", "", fs.readFileSync(compareFile, "utf8"));
    const output = path.join(folder, "report.md");
    fs.writeFileSync(output, lines.join("\n") + "\n");
    process.stdout.write(`unreal-report: ${output}\n`);
}

const isCommandLine = process.argv[1] != null && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isCommandLine) main();
