'use strict';

// bt-optimize, Blender -> three.js pass: optimize_scene.py's survey, tune and export run on a scene generated in a
// scratch folder (40 copies of one barrel, each its own mesh datablock, ten of them with their location applied into
// the vertices; two touching stone blocks of different sizes; a stone sphere apart from them; a textured ground). The tests run only when
// bt-blender's launcher finds Blender and are skipped otherwise.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SKILLS_DIRECTORY = path.join(__dirname, '..', 'skills');
const OPTIMIZE_SCRIPT = path.join(SKILLS_DIRECTORY, 'bt-optimize', 'scripts', 'blender', 'optimize_scene.py');
const BLENDER_LAUNCHER = path.join(SKILLS_DIRECTORY, 'bt-blender', 'scripts', 'bt-blender.mjs');

/** Longest any one Blender run may take. */
const RUN_TIMEOUT_MS = 300000;
/** How many copies of the repeated prop the fixture holds, and how many of them have their location applied. */
const BARREL_COUNT = 40;
const APPLIED_LOCATION_BARRELS = 10;
/** Barrel grid spacing in metres (the fixture and the position check use the same layout). */
const BARREL_SPACING = 1.5;
const BARRELS_PER_ROW = 8;
/** The fixture's ground texture size and the cap tune is given, in pixels. */
const GROUND_TEXTURE_PIXELS = 256;
const TEXTURE_CAP_PIXELS = 128;
/** Meshes the export holds besides the barrel: the ground, the joined stone blocks and the stone sphere. */
const UNIQUE_OTHER_MESHES = 3;
/** Positions must survive tune to within this distance, in metres. */
const POSITION_TOLERANCE = 1e-4;
/** The line bt-blender's tool contract prints its JSON result on. */
const RESULT_PREFIX = 'BT_BLENDER_RESULT ';
/** GLB layout: header bytes, chunk header bytes. */
const GLB_HEADER_BYTES = 12;
const GLB_CHUNK_HEADER_BYTES = 8;

/** The Blender the launcher would use, or undefined. */
const BLENDER = (() => {
  const probe = spawnSync(process.execPath, [BLENDER_LAUNCHER, '--which-blender'], { encoding: 'utf8' });
  return probe.status === 0 ? probe.stdout.trim() : undefined;
})();
const NEEDS_BLENDER = { skip: !BLENDER && 'Blender not found' };

/** Builds the fixture scene; run inside Blender with the output path after `--`. */
const FIXTURE_SCRIPT = `
import sys
import bpy

out_path = sys.argv[sys.argv.index("--") + 1]
bpy.ops.wm.read_factory_settings(use_empty=True)

def material(name, color):
    created = bpy.data.materials.new(name)
    created.use_nodes = True
    created.node_tree.nodes["Principled BSDF"].inputs["Base Color"].default_value = color
    return created

wood = material("Wood", (0.5, 0.3, 0.1, 1.0))
stone = material("Stone", (0.5, 0.5, 0.5, 1.0))
grass = material("Grass", (0.2, 0.6, 0.2, 1.0))
image = bpy.data.images.new("GroundTexture", ${GROUND_TEXTURE_PIXELS}, ${GROUND_TEXTURE_PIXELS})
image.pack()
texture_node = grass.node_tree.nodes.new("ShaderNodeTexImage")
texture_node.image = image
grass.node_tree.links.new(texture_node.outputs["Color"], grass.node_tree.nodes["Principled BSDF"].inputs["Base Color"])

for index in range(${BARREL_COUNT}):
    location = ((index % ${BARRELS_PER_ROW}) * ${BARREL_SPACING}, (index // ${BARRELS_PER_ROW}) * ${BARREL_SPACING}, 0.5)
    bpy.ops.mesh.primitive_cylinder_add(vertices=12, radius=0.4, depth=1.0, location=location)
    barrel = bpy.context.active_object
    barrel.name = f"Barrel{index + 1:02d}"
    barrel.data.materials.append(wood)
    if index >= ${BARREL_COUNT - APPLIED_LOCATION_BARRELS}:
        bpy.ops.object.transform_apply(location=True, rotation=False, scale=False)

bpy.ops.mesh.primitive_plane_add(size=30.0, location=(5.0, 3.0, 0.0))
bpy.context.active_object.name = "Ground"
bpy.context.active_object.data.materials.append(grass)
bpy.ops.mesh.primitive_cube_add(size=1.0, location=(-6.0, 0.0, 0.5))
bpy.context.active_object.name = "BlockA"
bpy.context.active_object.data.materials.append(stone)
bpy.ops.mesh.primitive_cube_add(size=0.6, location=(-6.0, 0.8, 0.3))
bpy.context.active_object.name = "BlockB"
bpy.context.active_object.data.materials.append(stone)
bpy.ops.mesh.primitive_uv_sphere_add(radius=1.0, location=(-12.0, 8.0, 1.0))
bpy.context.active_object.name = "Tower"
bpy.context.active_object.data.materials.append(stone)
bpy.ops.wm.save_as_mainfile(filepath=out_path)
`;

/** Reads the working copy's barrels: their mesh datablocks and world-space bounding-box centres. */
const INSPECT_SCRIPT = `
import json
import bpy
from mathutils import Vector

barrels = sorted((obj for obj in bpy.data.objects if obj.type == "MESH" and obj.name.startswith("Barrel")),
                 key=lambda obj: obj.name)
centres = []
for barrel in barrels:
    corners = [barrel.matrix_world @ Vector(corner) for corner in barrel.bound_box]
    centres.append([sum(corner[axis] for corner in corners) / 8 for axis in range(3)])
print("INSPECT " + json.dumps({"meshes": sorted({barrel.data.name for barrel in barrels}), "count": len(barrels),
                               "centres": centres, "objects": sorted(obj.name for obj in bpy.data.objects)}))
`;

/** Paths shared by the tests, filled in by the `before` hook. */
const fixture = { folder: '', scene: '', workingCopy: '', glb: '', sourceHashBefore: '', sourceTimeBefore: 0 };
/** The results of the survey, tune and export runs, filled in by the `before` hook. */
const results = { survey: null, surveyReport: null, tune: null, tuneReport: null, exported: null };

/**
 * Runs Blender in the background on a script with arguments after `--`.
 * @param {string} script The Python script path.
 * @param {string[]} scriptArguments Its arguments.
 * @param {string} [blendFile] A .blend to open first.
 * @returns {{ code: number, output: string }}
 */
function runBlender(script, scriptArguments, blendFile) {
  const openFile = blendFile ? [blendFile] : [];
  const commandLine = ['--background', '--factory-startup', ...openFile, '--python-exit-code', '1', '--python', script, '--', ...scriptArguments];
  const result = spawnSync(BLENDER, commandLine, { encoding: 'utf8', timeout: RUN_TIMEOUT_MS });
  return { code: result.status, output: `${result.stdout}${result.stderr}` };
}

/**
 * Runs one optimize_scene.py command and returns its JSON result line.
 * @param {string[]} commandArguments The command and its options.
 * @returns {object} The parsed result.
 */
function optimize(commandArguments) {
  const { code, output } = runBlender(OPTIMIZE_SCRIPT, commandArguments);
  const resultLine = output.split('\n').find((line) => line.startsWith(RESULT_PREFIX));
  assert.ok(resultLine, `no result line from ${commandArguments[0]} (exit ${code}):\n${output.slice(-2000)}`);
  const result = JSON.parse(resultLine.slice(RESULT_PREFIX.length));
  assert.equal(code, 0, `${commandArguments[0]} failed: ${resultLine}`);
  return result;
}

/**
 * The SHA-256 of a file.
 * @param {string} filePath The file.
 * @returns {string}
 */
function sha256(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

/**
 * The JSON chunk of a GLB.
 * @param {string} filePath The .glb.
 * @returns {object}
 */
function readGlbJson(filePath) {
  const data = fs.readFileSync(filePath);
  const jsonLength = data.readUInt32LE(GLB_HEADER_BYTES);
  const jsonStart = GLB_HEADER_BYTES + GLB_CHUNK_HEADER_BYTES;
  return JSON.parse(data.subarray(jsonStart, jsonStart + jsonLength).toString('utf8'));
}

/**
 * Where the fixture put barrel `index` (0-based): its bounding-box centre in world space.
 * @param {number} index The barrel index.
 * @returns {number[]}
 */
function expectedBarrelCentre(index) {
  return [(index % BARRELS_PER_ROW) * BARREL_SPACING, Math.floor(index / BARRELS_PER_ROW) * BARREL_SPACING, 0.5];
}

before(() => {
  if (!BLENDER) return;
  fixture.folder = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-optimize-blender-'));
  fixture.scene = path.join(fixture.folder, 'yard.blend');
  fixture.workingCopy = path.join(fixture.folder, 'yard_optimized.blend');
  fixture.glb = path.join(fixture.folder, 'export', 'yard_optimized.glb');
  const fixtureScript = path.join(fixture.folder, 'build_fixture.py');
  fs.writeFileSync(fixtureScript, FIXTURE_SCRIPT);
  const built = runBlender(fixtureScript, [fixture.scene]);
  assert.equal(built.code, 0, `fixture build failed:\n${built.output.slice(-2000)}`);
  fixture.sourceHashBefore = sha256(fixture.scene);
  fixture.sourceTimeBefore = fs.statSync(fixture.scene).mtimeMs;
  const reports = path.join(fixture.folder, 'reports');
  results.survey = optimize(['survey', '--scene', fixture.scene, '--report', path.join(reports, 'survey.json')]);
  results.surveyReport = JSON.parse(fs.readFileSync(results.survey.report, 'utf8'));
  results.tune = optimize(['tune', '--scene', fixture.scene, '--report', path.join(reports, 'tune.json'),
    '--max-texture', String(TEXTURE_CAP_PIXELS)]);
  results.tuneReport = JSON.parse(fs.readFileSync(results.tune.report, 'utf8'));
  results.exported = optimize(['export', '--scene', fixture.workingCopy, '--out', fixture.glb, '--report', path.join(reports, 'export.json')]);
});

after(() => {
  if (fixture.folder) fs.rmSync(fixture.folder, { recursive: true, force: true });
});

test('survey finds the repeated prop', NEEDS_BLENDER, () => {
  const barrelGroups = results.surveyReport.repeatedGroups.filter((group) => group.objects.some((name) => name.startsWith('Barrel')));
  assert.equal(barrelGroups.length, 1, 'the barrels are one group, reported once');
  const [barrels] = barrelGroups;
  assert.equal(barrels.count, BARREL_COUNT);
  assert.equal(barrels.shape, 'Barrel');
  assert.equal(barrels.meshDatablocks, BARREL_COUNT, 'each copy has its own mesh in the source');
  assert.equal(barrels.drawsNow, BARREL_COUNT);
  assert.equal(barrels.drawsAfter, 1);
  assert.equal(barrels.blocker, null);
  assert.deepEqual(results.surveyReport.joinPlan.map((join) => join.objects), [['BlockA', 'BlockB']], 'only the touching stone blocks join');
  assert.deepEqual(results.surveyReport.oversizedTextures, [], 'the default cap keeps a 256 px texture');
});

test('tune never writes the source file', NEEDS_BLENDER, () => {
  assert.equal(sha256(fixture.scene), fixture.sourceHashBefore, 'the source bytes are unchanged');
  assert.equal(fs.statSync(fixture.scene).mtimeMs, fixture.sourceTimeBefore, 'the source modification time is unchanged');
  assert.equal(results.tune.sourceUnchanged, true);
  assert.equal(results.tune.workingCopy, fixture.workingCopy, 'the default working copy is <scene>_optimized.blend');
  assert.ok(fs.existsSync(fixture.workingCopy));
  assert.ok(!fs.existsSync(`${fixture.workingCopy}1`), 'no .blend1 backup beside the working copy');
  const refused = runBlender(OPTIMIZE_SCRIPT, ['tune', '--scene', fixture.scene, '--out', fixture.scene]);
  assert.equal(refused.code, 2, 'tune refuses --out pointing at the source');
  assert.equal(sha256(fixture.scene), fixture.sourceHashBefore);
});

test('tune turns repeats into linked duplicates', NEEDS_BLENDER, (t) => {
  const inspectScript = path.join(fixture.folder, 'inspect.py');
  fs.writeFileSync(inspectScript, INSPECT_SCRIPT);
  const { code, output } = runBlender(inspectScript, [], fixture.workingCopy);
  assert.equal(code, 0, output.slice(-2000));
  const inspected = JSON.parse(output.split('\n').find((line) => line.startsWith('INSPECT ')).slice('INSPECT '.length));
  assert.equal(inspected.count, BARREL_COUNT);
  assert.equal(inspected.meshes.length, 1, `the copies share one mesh datablock: ${inspected.meshes}`);
  inspected.centres.forEach((centre, index) => {
    expectedBarrelCentre(index).forEach((expected, axis) => {
      assert.ok(Math.abs(centre[axis] - expected) < POSITION_TOLERANCE, `Barrel${index + 1} kept its place (axis ${axis}: ${centre[axis]} vs ${expected})`);
    });
  });
  assert.ok(inspected.objects.includes('Barrel_instances'), 'the copies sit under one parent empty');
  assert.ok(inspected.objects.includes('Stone_joined') && !inspected.objects.includes('BlockB'), 'the touching blocks were joined');
  const steps = results.tuneReport.changes.map((change) => change.step);
  assert.deepEqual(steps, ['instance', 'join', 'texture', 'purge']);
  const textureChange = results.tuneReport.changes.find((change) => change.step === 'texture');
  assert.deepEqual(textureChange.to, [TEXTURE_CAP_PIXELS, TEXTURE_CAP_PIXELS]);
  assert.ok(results.tuneReport.changes.every((change) => change.reason.length > 0), 'every change has its reason');
  assert.equal(results.tuneReport.changes[0].originsMoved, APPLIED_LOCATION_BARRELS, 'applied-location copies had their origin moved');
  t.diagnostic(`draws ${results.tune.drawsBefore} -> ${results.tune.drawsAfter}`);
});

test('export writes EXT_mesh_gpu_instancing', NEEDS_BLENDER, () => {
  const document = readGlbJson(fixture.glb);
  assert.ok(document.extensionsUsed.includes('EXT_mesh_gpu_instancing'), `extensions: ${document.extensionsUsed}`);
  assert.ok(document.extensionsUsed.includes('EXT_meshopt_compression'), 'bt-blender meshopt settings are used');
  const instancedNodes = document.nodes.filter((node) => node.extensions && node.extensions.EXT_mesh_gpu_instancing);
  assert.equal(instancedNodes.length, 1, 'one instanced node for the barrels');
  const [barrelNode] = instancedNodes;
  const translation = barrelNode.extensions.EXT_mesh_gpu_instancing.attributes.TRANSLATION;
  assert.equal(document.accessors[translation].count, BARREL_COUNT);
  const otherMeshNodes = document.nodes.filter((node) => node.mesh !== undefined && node !== barrelNode);
  assert.ok(otherMeshNodes.every((node) => node.mesh !== barrelNode.mesh && !node.name.startsWith('Barrel')), 'no barrel left as its own node');
  assert.equal(document.meshes.length, 1 + UNIQUE_OTHER_MESHES, 'one mesh for the repeated prop, beside the ground, the joined blocks and the sphere');
  assert.equal(results.exported.gpuInstanced[0].instances, BARREL_COUNT);
});
