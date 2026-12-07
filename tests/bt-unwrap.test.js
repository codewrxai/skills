'use strict';

// bt-unwrap: the launcher (Blender found through bt-blender's shared blender-launch.mjs), bt-blender's `unwrap`
// pass-through, and the pipeline itself on a small generated model with the defects it exists to fix. The Blender
// tests run only when the launcher finds Blender and are skipped otherwise.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SKILLS_DIRECTORY = path.join(__dirname, '..', 'skills');
const UNWRAP_DIRECTORY = path.join(SKILLS_DIRECTORY, 'bt-unwrap');
const UNWRAP_LAUNCHER = path.join(UNWRAP_DIRECTORY, 'scripts', 'bt-unwrap.mjs');
const BLENDER_LAUNCHER = path.join(SKILLS_DIRECTORY, 'bt-blender', 'scripts', 'bt-blender.mjs');
const SHARED_LAUNCH_MODULE = path.join(SKILLS_DIRECTORY, 'bt-blender', 'scripts', 'blender-launch.mjs');

/** Longest any one Blender run may take. */
const RUN_TIMEOUT_MS = 600000;
/** The face budget the pipeline test asks for. */
const FACE_BUDGET = 300;
/** The front-to-back length the pipeline test asks for, in metres. */
const TARGET_LENGTH = 1.8;

/** The Blender the launcher would use, or undefined. */
const BLENDER = (() => {
  const probe = spawnSync(process.execPath, [UNWRAP_LAUNCHER, '--which-blender'], { encoding: 'utf8' });
  return probe.status === 0 ? probe.stdout.trim() : undefined;
})();
const NEEDS_BLENDER = { skip: !BLENDER && 'Blender not found' };

/**
 * A scratch folder removed after the test.
 * @param {import('node:test').TestContext} t The test.
 * @returns {string}
 */
function scratch(t) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-unwrap-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  return folder;
}

/**
 * Runs a Node launcher.
 * @param {string} launcher The launcher script.
 * @param {string[]} commandArguments Its arguments.
 * @returns {{ code: number, output: string }}
 */
function run(launcher, commandArguments) {
  const result = spawnSync(process.execPath, [launcher, ...commandArguments], { encoding: 'utf8', timeout: RUN_TIMEOUT_MS });
  return { code: result.status, output: `${result.stdout}${result.stderr}` };
}

/**
 * Writes an OBJ the way AI generators leave a mesh: an ellipsoid 2 m wide, 1 m long and 0.6 m tall (after Blender
 * turns OBJ's Y-up to Z-up) with every quad's vertices unwelded, plus one floating triangle three metres away.
 * @param {string} folder Where to write it.
 * @returns {string} The OBJ path.
 */
function writeLumpyObj(folder) {
  const rings = 12;
  const segments = 24;
  const ringPoints = [];
  for (let ring = 0; ring <= rings; ring++) {
    const polar = (Math.PI * ring) / rings;
    for (let segment = 0; segment < segments; segment++) {
      const azimuth = (2 * Math.PI * segment) / segments;
      ringPoints.push([Math.sin(polar) * Math.cos(azimuth), Math.sin(polar) * Math.sin(azimuth) * 0.3, Math.cos(polar) * 0.5]);
    }
  }
  const lines = [];
  let vertexCount = 0;
  const addVertex = (point) => {
    lines.push(`v ${point.map((value) => value.toFixed(5)).join(' ')}`);
    vertexCount += 1;
    return vertexCount;
  };
  for (let ring = 0; ring < rings; ring++) {
    for (let segment = 0; segment < segments; segment++) {
      const next = (segment + 1) % segments;
      const corners = [ring * segments + segment, ring * segments + next, (ring + 1) * segments + next, (ring + 1) * segments + segment];
      lines.push(`f ${corners.map((index) => addVertex(ringPoints[index])).join(' ')}`);
    }
  }
  const debris = [[3, 3, 3], [3.01, 3, 3], [3, 3.01, 3]].map(addVertex);
  lines.push(`f ${debris.join(' ')}`);
  const file = path.join(folder, 'lumpy.obj');
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
}

/**
 * Reads a GLB's JSON chunk.
 * @param {string} file The GLB.
 * @returns {any}
 */
function readGlbJson(file) {
  const bytes = fs.readFileSync(file);
  assert.equal(bytes.toString('ascii', 0, 4), 'glTF');
  const chunkLength = bytes.readUInt32LE(12);
  return JSON.parse(bytes.toString('utf8', 20, 20 + chunkLength));
}

/**
 * Copies files into a fake skills folder, to run a launcher without one of its sibling skills.
 * @param {string} root The fake skills folder.
 * @param {string[]} relativePaths Paths under skills/ to copy.
 */
function copySkillFiles(root, relativePaths) {
  for (const relativePath of relativePaths) {
    const target = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(SKILLS_DIRECTORY, relativePath), target);
  }
}

test('bt-unwrap and bt-blender find Blender through one shared module', () => {
  const launchers = [UNWRAP_LAUNCHER, BLENDER_LAUNCHER].map((file) => fs.readFileSync(file, 'utf8'));
  assert.ok(fs.existsSync(SHARED_LAUNCH_MODULE));
  for (const source of launchers) {
    assert.match(source, /blender-launch\.mjs/);
    assert.doesNotMatch(source, /function (findBlender|installedBlenderCandidates|isOnPath)\b/, 'no private copy of the Blender search');
  }
  const missing = run(UNWRAP_LAUNCHER, ['--blender', '/no/such/blender', '--which-blender']);
  assert.equal(missing.code, 1);
  assert.match(missing.output, /bt-unwrap: Blender not found at \/no\/such\/blender/);
});

test('bt-unwrap says plainly when the bt-blender skill is not installed beside it', (t) => {
  const fakeSkills = scratch(t);
  copySkillFiles(fakeSkills, ['bt-unwrap/scripts/bt-unwrap.mjs']);
  const result = run(path.join(fakeSkills, 'bt-unwrap/scripts/bt-unwrap.mjs'), ['--which-blender']);
  assert.equal(result.code, 1);
  assert.match(result.output, /needs the bt-blender skill installed beside it/);
});

test('bt-blender unwrap is listed, and says plainly when bt-unwrap is not installed', (t) => {
  const listed = JSON.parse(run(BLENDER_LAUNCHER, ['--list']).output);
  assert.ok(listed.tools.some((tool) => tool.name === 'unwrap'));
  const fakeSkills = scratch(t);
  copySkillFiles(fakeSkills, ['bt-blender/scripts/bt-blender.mjs', 'bt-blender/scripts/blender-launch.mjs']);
  const result = run(path.join(fakeSkills, 'bt-blender/scripts/bt-blender.mjs'), ['unwrap', 'model.glb']);
  assert.equal(result.code, 1);
  assert.match(JSON.parse(result.output).error, /the bt-unwrap skill is not installed beside bt-blender/);
});

test('bt-blender unwrap hands every option to bt-unwrap, launcher options included', NEEDS_BLENDER, () => {
  const direct = run(UNWRAP_LAUNCHER, ['--which-blender']);
  const before = run(BLENDER_LAUNCHER, ['--blender', BLENDER, 'unwrap', '--which-blender']);
  const after = run(BLENDER_LAUNCHER, ['unwrap', '--blender', BLENDER, '--which-blender']);
  assert.equal(direct.output.trim(), BLENDER);
  assert.equal(before.output.trim(), BLENDER);
  assert.equal(after.output.trim(), BLENDER);
  const refused = run(BLENDER_LAUNCHER, ['unwrap', '--blender', '/no/such/blender', '--which-blender']);
  assert.equal(refused.code, 1);
  assert.match(refused.output, /bt-unwrap: Blender not found/);
});

test('bad input fails with a one-line reason, and the source model is never overwritten', NEEDS_BLENDER, (t) => {
  const folder = scratch(t);
  const missing = run(UNWRAP_LAUNCHER, [path.join(folder, 'missing.obj')]);
  assert.equal(missing.code, 1);
  assert.match(missing.output, /bt-unwrap: FAILED input file not found/);
  const model = writeLumpyObj(folder);
  const overwrite = run(UNWRAP_LAUNCHER, [model, '--output', model]);
  assert.equal(overwrite.code, 2);
  assert.match(overwrite.output, /would overwrite the input model/);
  const badChoice = run(UNWRAP_LAUNCHER, [model, '--projections', '7']);
  assert.notEqual(badChoice.code, 0);
  assert.match(badChoice.output, /invalid choice: '7'/);
});

test('a rough model is repaired, decimated, sized without its debris, re-UVed, baked and exported with LODs', NEEDS_BLENDER, (t) => {
  const folder = scratch(t);
  const model = writeLumpyObj(folder);
  const outDirectory = path.join(folder, 'out');
  const result = run(UNWRAP_LAUNCHER, [model, '--out-dir', outDirectory, '--faces', String(FACE_BUDGET), '--length', String(TARGET_LENGTH),
    '--unwrap', 'smart', '--texture-size', '256', '--lods', '0.5', '--no-preview']);
  assert.equal(result.code, 0, result.output);
  assert.match(result.output, /bt-unwrap: DONE/);

  const report = JSON.parse(fs.readFileSync(path.join(outDirectory, 'lumpy_report.json'), 'utf8'));
  const cleanup = report.steps.cleanup.per_object[0];
  assert.equal(cleanup.debris_faces_removed, 1, 'the floating triangle is removed');
  assert.ok(cleanup.vertices_merged > 0, 'the unwelded quads are welded');
  assert.ok(report.steps.decimate.triangles_after <= FACE_BUDGET);

  const [width, length, height] = report.steps.orientation.size_meters;
  assert.equal(report.steps.orientation.refit_after_cleanup, true);
  assert.ok(Math.abs(length - TARGET_LENGTH) < 0.01, `length ${length} m: measured without the debris`);
  assert.ok(Math.abs(width - 2 * TARGET_LENGTH) < 0.01 && Math.abs(height - 0.6 * TARGET_LENGTH) < 0.01, `size ${width} x ${height} m keeps the proportions`);

  const glb = readGlbJson(path.join(outDirectory, 'lumpy.glb'));
  assert.equal(glb.meshes.length, 1);
  assert.equal(glb.materials.length, 1, 'one PBR material');
  assert.ok(glb.images.length >= 1, 'baked textures are embedded');
  assert.ok(glb.meshes[0].primitives[0].attributes.TEXCOORD_0 !== undefined, 'the new UV layout is exported');
  assert.ok(fs.existsSync(path.join(outDirectory, 'lumpy_lod1.glb')), 'the LOD shares the textures in its own file');
});

test('bt-blender unwrap runs the same pipeline (analyze only)', NEEDS_BLENDER, (t) => {
  const folder = scratch(t);
  const model = writeLumpyObj(folder);
  const outDirectory = path.join(folder, 'analysis');
  const result = run(BLENDER_LAUNCHER, ['unwrap', model, '--analyze', '--out-dir', outDirectory]);
  assert.equal(result.code, 0, result.output);
  assert.match(result.output, /bt-unwrap: DONE/);
  assert.ok(fs.existsSync(path.join(outDirectory, 'lumpy_report.json')));
  assert.ok(!fs.existsSync(path.join(outDirectory, 'lumpy.glb')), 'analyze writes no model');
});

test('no __pycache__ is written into the bt-unwrap skill', NEEDS_BLENDER, () => {
  const found = [];
  const walk = (folder) => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (entry.name === '__pycache__') found.push(path.join(folder, entry.name));
      else walk(path.join(folder, entry.name));
    }
  };
  walk(UNWRAP_DIRECTORY);
  assert.deepEqual(found, []);
});
