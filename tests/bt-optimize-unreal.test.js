'use strict';

// bt-optimize, Unreal -> WASM pass: the report readers in scripts/qa run on fixtures recorded from the pass's real run on
// the UnrealToolkit test project's Lvl_Test01 (survey.json and tune.json from optimize_level.py) and on debug:stats
// answers in the shape the UnrealToolkit plugin sends them. No Unreal editor or browser is needed.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const SKILL_DIRECTORY = path.join(__dirname, '..', 'skills', 'bt-optimize');
const QA_DIRECTORY = path.join(SKILL_DIRECTORY, 'scripts', 'qa');
const FIXTURE_DIRECTORY = path.join(__dirname, 'fixtures', 'bt-optimize-unreal');

/** The repeated cube of the test project's Lvl_Test01 and how many separate actors place it. */
const CUBE_MESH = '/Engine/BasicShapes/Cube';
const CUBE_COPIES = 225;

/** Epoch milliseconds of the fixture server log's run start and its OnLoadComplete. */
const RUN_STARTED_AT = 1765339999000;
const READY_AT = 1765340005000;

/**
 * Reads one fixture file.
 * @param {string} name - The file name in the fixture folder.
 * @returns {string} The text.
 */
function readFixtureText(name) {
  return fs.readFileSync(path.join(FIXTURE_DIRECTORY, name), 'utf8');
}

/**
 * Imports one of the pass's ES modules.
 * @param {string} name - The file name in scripts/qa.
 * @returns {Promise<any>} The module.
 */
function importQa(name) {
  return import(pathToFileURL(path.join(QA_DIRECTORY, name)).href);
}

test('the survey report parser reads a recorded survey', async () => {
  const { readSurvey, protectedChanges } = await importQa('unreal-report.mjs');
  const survey = JSON.parse(readFixtureText('survey.json'));
  const summary = readSurvey(survey);

  assert.equal(summary.level, '/Game/Maps/Lvl_Test01');
  assert.equal(summary.project, 'TestProject');
  assert.deepEqual(
    { actors: summary.totals.actors, meshComponents: summary.totals.meshComponents, drawsEstimate: summary.totals.drawsEstimate, repeatedGroups: summary.totals.repeatedGroups, repeatedActors: summary.totals.repeatedActors, static: summary.totals.static, movable: summary.totals.movable, lights: summary.totals.lights, naniteMeshes: summary.totals.naniteMeshes },
    { actors: 232, meshComponents: 226, drawsEstimate: 226, repeatedGroups: 1, repeatedActors: CUBE_COPIES, static: 226, movable: 0, lights: 2, naniteMeshes: 0 },
  );
  assert.equal(summary.repeatedGroups.length, 1, 'one repeated group: the cubes');
  const cubes = summary.largestGroup;
  assert.equal(cubes.mesh, CUBE_MESH);
  assert.equal(cubes.count, CUBE_COPIES);
  assert.deepEqual(cubes.materials, ['/Game/Levels/Level01/MI_Level01_Prop']);
  assert.equal(cubes.movers, 0, 'nothing moves the cubes, so they can be instanced');
  assert.ok(summary.webUnsupported.includes('r.DynamicGlobalIlluminationMethod=1'), 'Lumen GI is reported as not run on the web');
  assert.ok(summary.proposals.some((proposal) => proposal.setting.startsWith('r.GenerateMeshDistanceFields')), 'distance fields are proposed off for the web build');
  assert.throws(() => readSurvey({ tool: 'something else' }), /Not a bt-optimize Unreal survey/);

  const tune = JSON.parse(readFixtureText('tune.json'));
  assert.deepEqual(protectedChanges(tune), [], 'the recorded tune changed no protected level or chunk label');
  assert.equal(tune.output, '/Game/Maps/Lvl_Test01_Optimized');
  assert.equal(tune.changes.find((change) => change.kind === 'instance').instances, CUBE_COPIES);
  const touched = structuredClone(tune);
  touched.sourceUnchanged = false;
  touched.protectedFiles[0].unchanged = false;
  assert.equal(protectedChanges(touched).length, 2, 'a moved source hash and a moved chunk label are both reported');
});

test('the profile reader turns debug:stats samples into the compare shape', async () => {
  const { buildProfile, sampleFromWindow, servedDownload, playUrl } = await importQa('profile-unreal.mjs');
  const measured = JSON.parse(readFixtureText('debug-stats-windows.json'));
  const profile = buildProfile({ ...measured, consoleErrors: [] });

  assert.equal(profile.tool, 'profile-unreal');
  assert.equal(profile.hasDebugStats, true);
  assert.equal(profile.drawCallsSource, 'webgpu');
  assert.deepEqual(profile.notes, []);
  assert.ok(Array.isArray(profile.census.lights) && Array.isArray(profile.census.shadows), 'census has the arrays compare-profiles reads');
  assert.deepEqual(profile.load, measured.load);
  assert.equal(profile.download.totalBytes, 72403428);
  assert.equal(profile.samples.length, 2);

  const [first, second] = profile.samples;
  assert.equal(first.atSeconds, 10);
  assert.equal(first.drawCalls, 26, 'median of 26, 26, 27');
  assert.equal(first.primitivesDrawn, 11330);
  assert.equal(first.frameTimeMs, 18.4, 'median of 18.4, 19.1, 17.9');
  assert.equal(first.drawCallsSource, 'webgpu');
  assert.equal(first.primitivesSource, 'scene');
  assert.equal(first.statsSamples, 3);
  assert.equal(first.frames, 7);
  assert.equal(first.worstMs, 33.4);
  assert.equal(first.p50Ms, 16.7);
  for (const field of ['fps', 'p95Ms', 'worstMs', 'drawCalls']) assert.equal(typeof first[field], 'number', `${field} is what compare-profiles prints`);
  assert.equal(second.drawCalls, 26);
  assert.equal(second.frameTimeMs, 19.5);

  const mixed = sampleFromWindow({ atSeconds: 1, frameDeltasMs: [16.7], stats: [{ drawCallsSource: 'webgpu' }, { drawCallsSource: 'scene' }] });
  assert.equal(mixed.drawCallsSource, 'mixed: webgpu, scene');
  const withoutPlugin = buildProfile({ ...measured, load: { ...measured.load, onLoadCompleteMs: null, pageReadyMs: 5214 }, windows: [{ atSeconds: 10, frameDeltasMs: [16.7, 16.7], stats: [] }] });
  assert.equal(withoutPlugin.hasDebugStats, false);
  assert.equal(withoutPlugin.samples[0].drawCalls, null);
  assert.match(withoutPlugin.notes[0], /need a Development build with the UnrealToolkit plugin/);
  assert.match(withoutPlugin.notes[1], /ue-ready/);

  const served = servedDownload(readFixtureText('serve-log.jsonl'), RUN_STARTED_AT, READY_AT);
  assert.equal(served.requests, 5, 'the response from before the run is left out');
  assert.equal(served.totalBytes, 30019445);
  assert.equal(served.afterReadyBytes, 5000, 'the late chunk came after ready');
  assert.deepEqual(served.files.find((file) => file.path.endsWith('pakchunk0-Wasm.ucas')), { path: '/TestProject/Content/Paks/pakchunk0-Wasm.ucas', bytes: 2000, requests: 2 });

  const url = new URL(playUrl({ host: 'http://localhost:5322', build: 'http://localhost:8901/index.html', level: '/Game/Maps/Lvl_Test01_Optimized', webgpuStats: 60 }));
  assert.equal(new URL(url.searchParams.get('scene')).searchParams.get('args'), '/Game/Maps/Lvl_Test01_Optimized -WebGPUStats=60');
});

test("the skill's game-platform router names all four routes", () => {
  const skill = fs.readFileSync(path.join(SKILL_DIRECTORY, 'SKILL.md'), 'utf8');
  const router = skill.slice(skill.indexOf('# Game platform — pick the route first'), skill.indexOf('# Invocation'));
  const routes = [
    ['Unity → BabylonJS', 'planning.md'],
    ['Blender → three.js', 'platforms/blender-three.md'],
    ['Unreal → WASM', 'platforms/unreal-wasm.md'],
    ['Unity → Web', 'platforms/unity-web.md'],
  ];
  for (const [route, document] of routes) {
    const row = router.split('\n').find((line) => line.startsWith(`| **${route}**`));
    assert.ok(row, `the router has a ${route} row`);
    assert.ok(row.includes(document), `the ${route} row points at ${document}`);
    if (document.startsWith('platforms/')) assert.ok(fs.existsSync(path.join(SKILL_DIRECTORY, document)), `${document} exists`);
  }
  assert.doesNotMatch(router, /document is coming/, 'no route is a placeholder any more');
  const planning = fs.readFileSync(path.join(SKILL_DIRECTORY, 'planning.md'), 'utf8');
  assert.match(planning, /## Unreal → WASM \(R1–R8\)/);
});
