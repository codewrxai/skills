'use strict';

// bt-optimize, Unity -> Web pass: the report readers in scripts/qa run on fixtures recorded from the pass's real run on
// the UnityToolkit test project's Scene01 (survey.json and tune.json from BtWebOptimize.cs) and on debug:stats answers
// in the shape the web message bus sends them. No Unity editor or browser is needed.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const QA_DIRECTORY = path.join(__dirname, '..', 'skills', 'bt-optimize', 'scripts', 'qa');
const FIXTURE_DIRECTORY = path.join(__dirname, 'fixtures', 'bt-optimize-unity-web');

/** The repeated pillar mesh of the test project's Scene01 and how many copies the fixture survey holds. */
const PILLAR_MESH = 'Library/unity default resources:Cube';
const PILLAR_COPIES = 225;

/**
 * Reads one fixture JSON.
 * @param {string} name - The file name in the fixture folder.
 * @returns {any} The parsed JSON.
 */
function readFixture(name) {
  return JSON.parse(fs.readFileSync(path.join(FIXTURE_DIRECTORY, name), 'utf8'));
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
  const { readSurvey } = await importQa('unity-web-report.mjs');
  const survey = readFixture('survey.json');
  const summary = readSurvey(survey);

  assert.deepEqual(summary.totals, { scenes: 1, renderers: 226, triangles: 2900, drawsEstimate: 226, repeatedGroups: 1, repeatedRenderers: 225, shadowCasters: 226 });
  assert.equal(summary.repeatedGroups.length, 1, 'one repeated group: the pillars');
  const [pillars] = summary.repeatedGroups;
  assert.equal(pillars.scene, 'Assets/Scenes/Scene01.unity');
  assert.equal(pillars.mesh, PILLAR_MESH);
  assert.equal(pillars.count, PILLAR_COPIES);
  assert.deepEqual(pillars.materials, ['Assets/Materials/Scene01_Pillar.mat']);
  assert.equal(pillars.movers, 0, 'nothing moves the pillars, so they can be static');
  assert.equal(pillars.batchingStatic, 0, 'the source has no static flags');
  assert.equal(summary.webProfiles[0].staticBatching, false, 'the default profile has static batching off');
  assert.deepEqual(summary.webProfiles[0].graphicsApis, ['OpenGLES3']);
  assert.throws(() => readSurvey({ tool: 'something else' }), /Not a BtWebOptimize survey/);
});

test('the profile reader turns debug:stats samples into the compare shape, including the graphics API', async () => {
  const { buildProfile, sampleFromWindow } = await importQa('profile-unity.mjs');
  const measured = readFixture('debug-stats-windows.json');
  const profile = buildProfile({ ...measured, consoleErrors: [] });

  assert.equal(profile.tool, 'profile-unity');
  assert.equal(profile.graphicsApi, 'WebGPU');
  assert.equal(profile.hasDebugStats, true);
  assert.deepEqual(profile.notes, []);
  assert.ok(Array.isArray(profile.census.lights) && Array.isArray(profile.census.shadows), 'census has the arrays compare-profiles reads');
  assert.equal(profile.census.graphicsApi, 'WebGPU');
  assert.deepEqual(profile.load, measured.load);
  assert.equal(profile.download.totalBytes, 66366523);
  assert.equal(profile.samples.length, 2);

  const [first, second] = profile.samples;
  assert.equal(first.atSeconds, 5);
  assert.equal(first.drawCalls, 35, 'median of 35, 35, 36');
  assert.equal(first.batches, 0);
  assert.equal(first.setPassCalls, 4);
  assert.equal(first.triangles, 5803);
  assert.equal(first.frameTimeMs, 17.0);
  assert.equal(first.mainThreadMs, 16.6);
  assert.equal(first.graphicsApi, 'WebGPU');
  assert.equal(first.statsSamples, 3);
  assert.equal(first.frames, 7);
  assert.equal(first.worstMs, 33.4);
  assert.equal(first.p50Ms, 16.7);
  for (const field of ['fps', 'p95Ms', 'worstMs', 'drawCalls']) assert.equal(typeof first[field], 'number', `${field} is what compare-profiles prints`);
  assert.equal(second.drawCalls, 35);
  assert.equal(second.graphicsApi, 'WebGPU');

  const mixed = sampleFromWindow({ atSeconds: 1, frameDeltasMs: [16.7], stats: [{ graphicsApi: 'WebGPU' }, { graphicsApi: 'OpenGLES3' }] });
  assert.equal(mixed.graphicsApi, 'mixed: WebGPU, OpenGLES3');
  const withoutPackage = buildProfile({ ...measured, windows: [{ atSeconds: 5, frameDeltasMs: [16.7, 16.7], stats: [] }] });
  assert.equal(withoutPackage.hasDebugStats, false);
  assert.equal(withoutPackage.samples[0].drawCalls, null);
  assert.match(withoutPackage.notes[0], /need a development player/);
});

test('the tune report never names the source scene or the default profile as changed', async () => {
  const { protectedChanges } = await importQa('unity-web-report.mjs');
  const tune = readFixture('tune.json');

  assert.deepEqual(protectedChanges(tune), []);
  assert.equal(tune.sourceUnchanged, true);
  assert.ok(tune.changedAssets.includes(tune.output), 'the working copy is what changed');
  assert.ok(tune.changedAssets.includes(tune.profile), 'the optimized profile is what changed');
  assert.notEqual(tune.output, tune.source);
  assert.notEqual(tune.profile, tune.baseProfile);

  const touchedSource = structuredClone(tune);
  touchedSource.changedAssets.push(tune.source);
  touchedSource.protectedFiles[1].unchanged = false;
  const violations = protectedChanges(touchedSource);
  assert.equal(violations.length, 2, 'both the listed asset and the moved hash are reported');
  assert.match(violations[0], /Scene01\.unity/);
});
