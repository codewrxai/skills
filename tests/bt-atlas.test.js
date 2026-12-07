'use strict';

// bt-atlas painter and template modes: surface_map.py, paint_skin.py, render_views.py, key_art.py and
// paint_template.py against fixtures with known answers. The first fixture is a box whose +x and -x faces share one
// mirrored UV island and whose front (-y) and top (+z) faces have islands of their own, so every texel's 3D point is
// known exactly. The second is a closed box whose every face is a 4 x 4 grid of quads, each quad on its own small,
// tilted UV island (a fragmented layout). The Blender tests run only when bt-blender's launcher finds Blender; every
// test needs a python3 with Pillow, numpy and scipy (skipped otherwise).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SCRIPTS = path.join(__dirname, '..', 'skills', 'bt-atlas', 'scripts');
const BLENDER_LAUNCHER = path.join(__dirname, '..', 'skills', 'bt-blender', 'scripts', 'bt-blender.mjs');
const RUN_TIMEOUT_MS = 600000;
const SHEET_SIZE = 512;

const PYTHON = (() => {
  const probe = spawnSync('python3', ['-c', 'import PIL, numpy, scipy'], { encoding: 'utf8' });
  return probe.status === 0 ? 'python3' : undefined;
})();
const BLENDER = (() => {
  const probe = spawnSync(process.execPath, [BLENDER_LAUNCHER, '--which-blender'], { encoding: 'utf8' });
  return probe.status === 0 ? probe.stdout.trim() : undefined;
})();
const NEEDS_PYTHON = { skip: !PYTHON && 'python3 with Pillow, numpy and scipy not found' };
const NEEDS_BOTH = { skip: (!PYTHON && 'python3 with Pillow, numpy and scipy not found') || (!BLENDER && 'Blender not found') };

// The box: x -1..1, y -2..2 (front at -y), z 0..1. UV islands as functions of the 3D point, per face:
//   +x and -x  u = 0.05 + 0.4 (y + 2) / 4,  v = 0.05 + 0.4 z          (one island, mirrored: both sides share it)
//   -y (front) u = 0.55 + 0.4 (x + 1) / 2,  v = 0.05 + 0.4 z
//   +z (top)   u = 0.05 + 0.4 (x + 1) / 2,  v = 0.55 + 0.4 (y + 2) / 4
const FIXTURE = `
import sys, bpy, bmesh
out = sys.argv[sys.argv.index("--") + 1]
bpy.ops.wm.read_factory_settings(use_empty=True)
faces = {
    "+x": [(1, -2, 0), (1, 2, 0), (1, 2, 1), (1, -2, 1)],
    "-x": [(-1, -2, 0), (-1, 2, 0), (-1, 2, 1), (-1, -2, 1)],
    "-y": [(-1, -2, 0), (1, -2, 0), (1, -2, 1), (-1, -2, 1)],
    "+z": [(-1, -2, 1), (1, -2, 1), (1, 2, 1), (-1, 2, 1)],
}
outward = {"+x": (1, 0, 0), "-x": (-1, 0, 0), "-y": (0, -1, 0), "+z": (0, 0, 1)}
def uv(face, point):
    x, y, z = point
    if face in ("+x", "-x"):
        return (0.05 + 0.4 * (y + 2) / 4, 0.05 + 0.4 * z)
    if face == "-y":
        return (0.55 + 0.4 * (x + 1) / 2, 0.05 + 0.4 * z)
    return (0.05 + 0.4 * (x + 1) / 2, 0.55 + 0.4 * (y + 2) / 4)
mesh = bpy.data.meshes.new("Box")
bm = bmesh.new()
uv_layer = bm.loops.layers.uv.new("UVMap")
for name, corners in faces.items():
    face = bm.faces.new([bm.verts.new(corner) for corner in corners])
    face.normal_update()
    if face.normal.dot(outward[name]) < 0:
        face.normal_flip()
    for loop in face.loops:
        loop[uv_layer].uv = uv(name, tuple(loop.vert.co))
bm.to_mesh(mesh)
bm.free()
material = bpy.data.materials.new("Paint")
mesh.materials.append(material)
obj = bpy.data.objects.new("Box", mesh)
bpy.context.scene.collection.objects.link(obj)
bpy.ops.wm.save_as_mainfile(filepath=out)
`;

// The fragmented box: x -1..1, y -2..2 (front at -y), z 0..1, closed (it has a bottom), every face a 4 x 4 grid of
// quads sharing vertices. Each quad has its own UV island, a small square turned 37 degrees more than the last.
const GRID_FIXTURE = `
import math, sys, bpy, bmesh
out = sys.argv[sys.argv.index("--") + 1]
bpy.ops.wm.read_factory_settings(use_empty=True)
mesh = bpy.data.meshes.new("Grid")
bm = bmesh.new()
bmesh.ops.create_cube(bm, size=2.0)
bmesh.ops.scale(bm, vec=(1.0, 2.0, 0.5), verts=bm.verts)
bmesh.ops.translate(bm, vec=(0.0, 0.0, 0.5), verts=bm.verts)
bmesh.ops.subdivide_edges(bm, edges=bm.edges[:], cuts=3, use_grid_fill=True)
uv_layer = bm.loops.layers.uv.new("UVMap")
corners = [(-0.035, -0.035), (0.035, -0.035), (0.035, 0.035), (-0.035, 0.035)]
for index, face in enumerate(bm.faces):
    centre = (0.05 + 0.1 * (index % 10), 0.05 + 0.1 * (index // 10))
    angle = math.radians(37 * index)
    for loop, (x, y) in zip(face.loops, corners):
        loop[uv_layer].uv = (centre[0] + x * math.cos(angle) - y * math.sin(angle),
                             centre[1] + x * math.sin(angle) + y * math.cos(angle))
bm.to_mesh(mesh)
bm.free()
mesh.materials.append(bpy.data.materials.new("Paint"))
obj = bpy.data.objects.new("Grid", mesh)
bpy.context.scene.collection.objects.link(obj)
bpy.ops.wm.save_as_mainfile(filepath=out)
`;

// Measures one object's +x faces on one UV map: how many UV islands they form, the worst angle of an island outline
// edge off the U / V axes, how much of their UV box they fill, and how many faces of the object face down.
const MEASURE_SIDE = `
import json, math, sys, bpy
model, object_name, uv_name = sys.argv[sys.argv.index("--") + 1:][:3]
bpy.ops.wm.open_mainfile(filepath=model)
mesh = bpy.data.objects[object_name].data
uvs = mesh.uv_layers[uv_name].data
side = [polygon for polygon in mesh.polygons if polygon.normal.x > 0.99]
parents = {}
def root(key):
    while parents.setdefault(key, key) != key:
        key = parents[key]
    return key
edges, area, points = {}, 0.0, []
for polygon in side:
    loops = list(polygon.loop_indices)
    keys = [(mesh.loops[loop].vertex_index, round(uvs[loop].uv.x, 5), round(uvs[loop].uv.y, 5)) for loop in loops]
    for key in keys[1:]:
        parents[root(key)] = root(keys[0])
    corners = [uvs[loop].uv.copy() for loop in loops]
    points += corners
    area += 0.5 * sum(corners[i - 1].x * corners[i].y - corners[i].x * corners[i - 1].y for i in range(len(corners)))
    for first, second in zip(loops, loops[1:] + loops[:1]):
        key = tuple(sorted((mesh.loops[first].vertex_index, mesh.loops[second].vertex_index)))
        edges.setdefault(key, []).append(uvs[second].uv - uvs[first].uv)
outline = [vectors[0] for vectors in edges.values() if len(vectors) == 1]
worst = max([abs((math.degrees(math.atan2(v.y, v.x)) + 45.0) % 90.0 - 45.0) for v in outline], default=0.0)
box = (max([p.x for p in points], default=0) - min([p.x for p in points], default=0)) * \\
    (max([p.y for p in points], default=0) - min([p.y for p in points], default=0))
print("MEASURE " + json.dumps({"faces": len(side), "islands": len({root(key) for key in list(parents)}),
                               "worstEdgeDegrees": worst, "boxFill": area / box if box else 0.0,
                               "downFaces": sum(1 for polygon in mesh.polygons if polygon.normal.z < -0.99)}))
`;

// Compares every face of the template's Grid_Trim with the source face at the same corners: each corner must keep its
// source UV exactly. Faces are matched by their corner positions (rounded), so welds and splits do not matter.
const TRIM_UV_CHECK = `
import json, sys, bpy
source_path, template_path = sys.argv[sys.argv.index("--") + 1:][:2]
def corners(obj):
    mesh, uvs = obj.data, obj.data.uv_layers["UVMap"].data
    faces = {}
    for polygon in mesh.polygons:
        points = [(tuple(round(c, 4) for c in obj.matrix_world @ mesh.vertices[mesh.loops[loop].vertex_index].co),
                   tuple(uvs[loop].uv)) for loop in polygon.loop_indices]
        faces[tuple(sorted(point for point, _ in points))] = sorted(points)
    return faces
if source_path.endswith(".blend"):
    bpy.ops.wm.open_mainfile(filepath=source_path)
else:
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=source_path)
source = corners(bpy.data.objects["Grid"])
bpy.ops.wm.open_mainfile(filepath=template_path)
trim = corners(bpy.data.objects["Grid_Trim"])
print("TRIM " + json.dumps({"faces": len(trim), "matched": sum(1 for key in trim if key in source),
                            "kept": sum(1 for key, value in trim.items() if source.get(key) == value)}))
`;

// Exports a .blend fixture to .glb: the glTF importer then splits vertices along every UV seam.
const EXPORT_GLB = `
import sys, bpy
source, out = sys.argv[sys.argv.index("--") + 1:][:2]
bpy.ops.wm.open_mainfile(filepath=source)
bpy.ops.export_scene.gltf(filepath=out, export_format="GLB")
`;

// Shrinks the fixture box, skins it to a posed bone and exports .glb: the glTF importer then gives the bone a
// radius-1 Icosphere display shape that encloses the whole model, as it does for small rigged characters.
const RIGGED_GLB = `
import sys, bpy
source, out = sys.argv[sys.argv.index("--") + 1:][:2]
bpy.ops.wm.open_mainfile(filepath=source)
box = bpy.data.objects["Box"]
for vertex in box.data.vertices:
    vertex.co *= 0.3
armature = bpy.data.armatures.new("Rig")
rig = bpy.data.objects.new("Rig", armature)
bpy.context.scene.collection.objects.link(rig)
bpy.context.view_layer.objects.active = rig
bpy.ops.object.mode_set(mode="EDIT")
bone = armature.edit_bones.new("Root")
bone.head, bone.tail = (0, 0, 0), (0, 0, 0.3)
bpy.ops.object.mode_set(mode="OBJECT")
box.parent = rig
group = box.vertex_groups.new(name="Root")
group.add([vertex.index for vertex in box.data.vertices], 1.0, "REPLACE")
box.modifiers.new("Armature", "ARMATURE").object = rig
rig.pose.bones["Root"].location = (0, 1, 0)
bpy.ops.export_scene.gltf(filepath=out, export_format="GLB")
`;

// A body facing -x (x -2..2, y -1..1 bulging out to 1.15 at mid height, z 0..1) with two wheel-arch cut-outs in
// each side's bottom edge. The two sides are triangulated along opposite diagonals, so they mirror as surfaces but
// not face for face (as in many exported models). A separate "Wheel" draws the same material.
const ARCH_FIXTURE = `
import math, sys, bpy, bmesh
out = sys.argv[sys.argv.index("--") + 1]
bpy.ops.wm.read_factory_settings(use_empty=True)
LENGTH, HALF_WIDTH, BULGE, ROWS = 2.0, 1.0, 0.15, 4
ARCHES, RADIUS = (-1.0, 1.0), 0.4
def bottom(x):
    return max([math.sqrt(max(RADIUS ** 2 - (x - centre) ** 2, 0.0)) for centre in ARCHES])
columns = sorted(set([round(-LENGTH + 4 * LENGTH * i / 40 / 2, 4) for i in range(41)] +
                     [round(centre + RADIUS * math.cos(math.pi * k / 8), 4) for centre in ARCHES for k in range(9)]))
mesh = bmesh.new()
grid = {}
for side in (-1, 1):
    for i, x in enumerate(columns):
        for j in range(ROWS + 1):
            z = bottom(x) + (1.0 - bottom(x)) * j / ROWS
            grid[side, i, j] = mesh.verts.new((x, side * (HALF_WIDTH + BULGE * math.sin(math.pi * z)), z))
def quad(corners, outward):
    face = mesh.faces.new(corners)
    face.normal_update()
    if face.normal.dot(outward) < 0:
        face.normal_flip()
for i in range(len(columns) - 1):
    for side in (-1, 1):
        for j in range(ROWS):
            a, b, c, d = grid[side, i, j], grid[side, i + 1, j], grid[side, i + 1, j + 1], grid[side, i, j + 1]
            halves = ([a, b, c], [a, c, d]) if side < 0 else ([a, b, d], [b, c, d])
            for half in halves:
                quad(half, (0, side, 0))
    quad([grid[-1, i, ROWS], grid[-1, i + 1, ROWS], grid[1, i + 1, ROWS], grid[1, i, ROWS]], (0, 0, 1))
    quad([grid[-1, i, 0], grid[-1, i + 1, 0], grid[1, i + 1, 0], grid[1, i, 0]], (0, 0, -1))
for i, sign in ((0, -1), (len(columns) - 1, 1)):
    for j in range(ROWS):
        quad([grid[-1, i, j], grid[1, i, j], grid[1, i, j + 1], grid[-1, i, j + 1]], (sign, 0, 0))
data = bpy.data.meshes.new("Body")
mesh.to_mesh(data)
mesh.free()
body = bpy.data.objects.new("Body", data)
bpy.context.scene.collection.objects.link(body)
data.materials.append(bpy.data.materials.new("Paint"))
bpy.context.view_layer.objects.active = body
body.select_set(True)
bpy.ops.object.mode_set(mode="EDIT")
bpy.ops.mesh.select_all(action="SELECT")
bpy.ops.uv.smart_project()
bpy.ops.object.mode_set(mode="OBJECT")
bpy.ops.mesh.primitive_cube_add(size=0.2, location=(0, 0, -20))
bpy.context.active_object.name = "Wheel"
bpy.context.active_object.data.materials.append(data.materials[0])
bpy.ops.wm.save_as_mainfile(filepath=out)
`;

function scratch(t) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-atlas-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  return folder;
}

function blender(script, args) {
  return spawnSync(BLENDER, ['--background', '--factory-startup', '--python-exit-code', '1', '--python', script, '--', ...args],
    { encoding: 'utf8', timeout: RUN_TIMEOUT_MS });
}

function python(args, options = {}) {
  return spawnSync(PYTHON, args, { encoding: 'utf8', timeout: RUN_TIMEOUT_MS, ...options });
}

/** RGB of a texture at a UV point (v up), read with Pillow. */
function pixelAt(image, u, v) {
  const read = python(['-c', `
import sys
from PIL import Image
image = Image.open(sys.argv[1]).convert("RGB")
u, v = float(sys.argv[2]), float(sys.argv[3])
print(*image.getpixel((min(int(u * image.width), image.width - 1), min(int((1 - v) * image.height), image.height - 1))))
`, image, String(u), String(v)]);
  assert.equal(read.status, 0, read.stderr);
  return read.stdout.trim().split(/\s+/).map(Number);
}

function near(actual, expected, tolerance = 12) {
  return actual.every((channel, index) => Math.abs(channel - expected[index]) <= tolerance);
}

/** Builds the fixture box and maps its sheet; returns { folder, model, map, stdout }. */
function mappedFixture(t) {
  const folder = scratch(t);
  const fixture = path.join(folder, 'fixture.py');
  const model = path.join(folder, 'box.blend');
  fs.writeFileSync(fixture, FIXTURE);
  const built = blender(fixture, [model]);
  assert.equal(built.status, 0, built.stdout + built.stderr);
  const map = path.join(folder, 'box.npz');
  const mapped = blender(path.join(SCRIPTS, 'surface_map.py'), [model, map, '--material', 'Paint', '--resolution', String(SHEET_SIZE * 2)]);
  assert.equal(mapped.status, 0, mapped.stdout + mapped.stderr);
  const base = path.join(folder, 'base.png');
  const made = python(['-c', `from PIL import Image; Image.new("RGB", (${SHEET_SIZE}, ${SHEET_SIZE}), (128, 128, 128)).save("${base}")`]);
  assert.equal(made.status, 0, made.stderr);
  return { folder, model, map, base, stdout: mapped.stdout };
}

/** Builds a fixture from its Blender script into folder/name.blend; returns the path. */
function buildFixture(folder, name, source) {
  const script = path.join(folder, `${name}.py`);
  const model = path.join(folder, `${name}.blend`);
  fs.writeFileSync(script, source);
  const built = blender(script, [model]);
  assert.equal(built.status, 0, built.stdout + built.stderr);
  return model;
}

/** Runs paint_template.py on a model's Paint material; returns { out, report }. */
function makeTemplate(folder, model, extra = []) {
  const out = path.join(folder, 'template');
  const run = blender(path.join(SCRIPTS, 'paint_template.py'),
    [model, 'Paint', out, '--resolution', String(SHEET_SIZE), '--python3', PYTHON, ...extra]);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  return { out, report: JSON.parse(fs.readFileSync(path.join(out, 'template.json'), 'utf8')) };
}

/** Exports a .blend fixture as .glb next to it; returns the .glb path. */
function exportGlb(folder, model) {
  const script = path.join(folder, 'export_glb.py');
  const glb = model.replace(/\.blend$/, '.glb');
  fs.writeFileSync(script, EXPORT_GLB);
  const run = blender(script, [model, glb]);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  return glb;
}

/** Asserts that every face of the template's Grid_Trim keeps its source corners' UVs exactly. */
function assertTrimUvsKept(folder, source, template) {
  const script = path.join(folder, 'trim_check.py');
  fs.writeFileSync(script, TRIM_UV_CHECK);
  const run = blender(script, [source, template]);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const counts = JSON.parse(run.stdout.match(/^TRIM (.*)$/m)[1]);
  assert.ok(counts.faces > 0, 'the template has trim faces');
  assert.equal(counts.matched, counts.faces, 'every trim face is a source face');
  assert.equal(counts.kept, counts.faces, 'every trim corner keeps its source UV');
}

/** MEASURE_SIDE's numbers for one object and UV map of a model. */
function measureSide(folder, model, objectName, uvName) {
  const script = path.join(folder, 'measure.py');
  fs.writeFileSync(script, MEASURE_SIDE);
  const run = blender(script, [model, objectName, uvName]);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  return JSON.parse(run.stdout.match(/^MEASURE (.*)$/m)[1]);
}

// Skins the fixture box to one bone and moves that bone, as an animated character file opens off its bind pose.
const RIG_FIXTURE = `
import sys, bpy
source, out = sys.argv[sys.argv.index("--") + 1:][:2]
bpy.ops.wm.open_mainfile(filepath=source)
box = bpy.data.objects["Box"]
armature = bpy.data.armatures.new("Rig")
rig = bpy.data.objects.new("Rig", armature)
bpy.context.scene.collection.objects.link(rig)
bpy.context.view_layer.objects.active = rig
bpy.ops.object.mode_set(mode="EDIT")
bone = armature.edit_bones.new("Root")
bone.head, bone.tail = (0, 0, 0), (0, 0, 1)
bpy.ops.object.mode_set(mode="OBJECT")
group = box.vertex_groups.new(name="Root")
group.add([vertex.index for vertex in box.data.vertices], 1.0, "REPLACE")
box.modifiers.new("Armature", "ARMATURE").object = rig
rig.pose.bones["Root"].location = (0, 3, 0)
bpy.ops.wm.save_as_mainfile(filepath=out)
`;

function writeDesign(folder, name, design) {
  const file = path.join(folder, `${name}.json`);
  fs.writeFileSync(file, JSON.stringify(design, null, 1));
  return file;
}

test('surface_map flags the mirrored island and nothing else', NEEDS_BOTH, (t) => {
  const { map } = mappedFixture(t);
  const counted = python(['-c', `
import numpy as np, sys
data = np.load(sys.argv[1])
x, y, shared = data["x"], data["y"], data["shared_sides"]
size = int(data["resolution"])
u, v = (x + 0.5) / size, 1 - (y + 0.5) / size
side_island = (u > 0.07) & (u < 0.43) & (v > 0.07) & (v < 0.43)
front_island = (u > 0.57) & (v < 0.43)
print(int(shared[side_island].mean() > 0.99), int(shared[front_island].sum()), int(data["mirror_axis"]))
`, map]);
  assert.equal(counted.status, 0, counted.stderr);
  assert.deepEqual(counted.stdout.trim().split(' ').map(Number), [1, 0, 0]);
});

test('surface_map maps a rigged model in its rest pose unless asked for the current one', NEEDS_BOTH, (t) => {
  const { folder, model } = mappedFixture(t);
  const rigScript = path.join(folder, 'rig.py');
  const rigged = path.join(folder, 'rigged.blend');
  fs.writeFileSync(rigScript, RIG_FIXTURE);
  const built = blender(rigScript, [model, rigged]);
  assert.equal(built.status, 0, built.stdout + built.stderr);
  const listed = blender(path.join(SCRIPTS, 'surface_map.py'), [rigged, '--list']);
  assert.equal(listed.status, 0, listed.stdout + listed.stderr);
  assert.match(listed.stdout, /RIG Rig: 1 bones, mapped in its rest pose/);
  const boundsOf = (pose) => {
    const map = path.join(folder, `${pose}.npz`);
    const mapped = blender(path.join(SCRIPTS, 'surface_map.py'), [rigged, map, '--material', 'Paint', '--resolution', '256', '--pose', pose]);
    assert.equal(mapped.status, 0, mapped.stdout + mapped.stderr);
    const read = python(['-c', 'import numpy as np, sys; print(*np.load(sys.argv[1])["bounds"].round(3).ravel())', map]);
    assert.equal(read.status, 0, read.stderr);
    return read.stdout.trim().split(/\s+/).map(Number);
  };
  assert.deepEqual(boundsOf('rest'), [-1, -2, 0, 1, 2, 1]);
  assert.notDeepEqual(boundsOf('current'), [-1, -2, 0, 1, 2, 1]);
});

test('paint_skin places decals reading correctly, mirrors symmetric fills and refuses one-sided art on mirrored texels', NEEDS_BOTH, (t) => {
  const { folder, map, base } = mappedFixture(t);
  const art = path.join(folder, 'split.png');
  const drawn = python(['-c', `from PIL import Image; image = Image.new("RGBA", (200, 100), (230, 20, 20, 255)); image.paste((20, 20, 230, 255), (100, 0, 200, 100)); image.save("${art}")`]);
  assert.equal(drawn.status, 0, drawn.stderr);
  const output = path.join(folder, 'out.png');
  const design = writeDesign(folder, 'good', {
    surfaces: map, base, size: SHEET_SIZE, alpha: 'none',
    layers: [
      { type: 'fill', colour: '#404040' },
      { type: 'fill', colour: '#20C020', where: { symmetric: true, band: { point: [0.5, 0, 0], normal: [1, 0, 0], width: 0.2 }, facing: { direction: [0, 0, 1], min: 0.5 } } },
      { type: 'decal', name: 'split', image: art, centre: [0, -2, 0.5], normal: [0, -1, 0], width: 1.2 },
    ],
    output,
  });
  const run = python([path.join(SCRIPTS, 'paint_skin.py'), design]);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  // Front face, seen from ahead (-y) with +z up: the viewer's right is +x, so the art's left (red) is at -x.
  assert.ok(near(pixelAt(output, 0.55 + 0.4 * (-0.4 + 1) / 2, 0.05 + 0.4 * 0.5), [230, 20, 20]), 'red half at -x');
  assert.ok(near(pixelAt(output, 0.55 + 0.4 * (0.4 + 1) / 2, 0.05 + 0.4 * 0.5), [20, 20, 230]), 'blue half at +x');
  // Top face: the symmetric band paints x = +0.5 and x = -0.5, not the centre.
  assert.ok(near(pixelAt(output, 0.05 + 0.4 * (0.5 + 1) / 2, 0.75), [32, 192, 32]), 'band at +x');
  assert.ok(near(pixelAt(output, 0.05 + 0.4 * (-0.5 + 1) / 2, 0.75), [32, 192, 32]), 'band at -x');
  assert.ok(near(pixelAt(output, 0.25, 0.75), [64, 64, 64]), 'no band at the centre');

  const refused = writeDesign(folder, 'refused', {
    surfaces: map, base, size: SHEET_SIZE, output: path.join(folder, 'refused.png'),
    layers: [{ type: 'decal', name: 'side text', text: '12', colour: '#FFFFFF', centre: [1, 0, 0.5], normal: [1, 0, 0], height: 0.4 }],
  });
  const refusal = python([path.join(SCRIPTS, 'paint_skin.py'), refused]);
  assert.equal(refusal.status, 1);
  assert.match(refusal.stdout, /side text covers \d+ texels that show more than once/);

  const nowhere = writeDesign(folder, 'nowhere', {
    surfaces: map, base, size: SHEET_SIZE, output: path.join(folder, 'nowhere.png'),
    layers: [{ type: 'decal', name: 'lost', shape: 'disc', centre: [0, 5, 0.5], normal: [0, 1, 0], width: 0.3 }],
  });
  const lost = python([path.join(SCRIPTS, 'paint_skin.py'), nowhere]);
  assert.equal(lost.status, 1);
  assert.match(lost.stdout, /lost lands on no texel/);
});

test('paint_skin expands palettes x styles and names outputs from their fields', NEEDS_BOTH, (t) => {
  const { folder, map, base } = mappedFixture(t);
  const design = writeDesign(folder, 'family', {
    surfaces: map, base, size: SHEET_SIZE, alpha: 'none',
    palettes: { red: { main: '#C02020' }, blue: { main: '#2020C0' } },
    styles: { Plain: { layers: [{ type: 'fill', colour: '$main' }] } },
    skins: [
      { palette: 'red', style: 'Plain', name: 'red', output: 'out/{palette}_{style}.png' },
      { palette: 'blue', style: 'Plain', name: 'blue', output: 'out/{palette}_{style}.png' },
    ],
  });
  const run = python([path.join(SCRIPTS, 'paint_skin.py'), design, '--jobs', '2', '--preview', path.join(folder, 'sheet.png')]);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.ok(near(pixelAt(path.join(folder, 'out', 'red_Plain.png'), 0.7, 0.2), [192, 32, 32]));
  assert.ok(near(pixelAt(path.join(folder, 'out', 'blue_Plain.png'), 0.7, 0.2), [32, 32, 192]));
  assert.ok(near(pixelAt(path.join(folder, 'out', 'red_Plain.png'), 0.97, 0.97), [128, 128, 128]), 'unmapped texels keep the base');
  assert.ok(fs.existsSync(path.join(folder, 'sheet.png')));
});

test('render_views renders labelled views of a skinned model', NEEDS_BOTH, (t) => {
  const { folder, model, base } = mappedFixture(t);
  const sheet = path.join(folder, 'views.png');
  const run = blender(path.join(SCRIPTS, 'render_views.py'), [model, sheet, '--skin', `Paint=${base}`, '--views', '+x,-y', '--size', '160x100']);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const size = python(['-c', `from PIL import Image; print(*Image.open("${sheet}").size)`]);
  assert.equal(size.stdout.trim(), '320 126');
});

test('key_art keys a chroma-key background to transparency without a green fringe', NEEDS_PYTHON, (t) => {
  const folder = scratch(t);
  const raw = path.join(folder, 'raw.png');
  const keyed = path.join(folder, 'keyed.png');
  const drawn = python(['-c', `
from PIL import Image, ImageDraw
image = Image.new("RGB", (600, 400), (0, 255, 0))
ImageDraw.Draw(image).ellipse((150, 50, 450, 350), fill=(210, 40, 30))
image.save("${raw}")`]);
  assert.equal(drawn.status, 0, drawn.stderr);
  const run = python([path.join(SCRIPTS, 'key_art.py'), raw, keyed, '--size', '256']);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const checked = python(['-c', `
import numpy as np
from PIL import Image
pixels = np.asarray(Image.open("${keyed}")).astype(int)
green = (pixels[..., 1] - np.maximum(pixels[..., 0], pixels[..., 2]) > 30) & (pixels[..., 3] > 0)
print(pixels.shape[0], pixels.shape[1], pixels[0, 0, 3], int(green.sum()), *pixels[128, 128, :3])`]);
  const [height, width, cornerAlpha, greenPixels, red, green, blue] = checked.stdout.trim().split(/\s+/).map(Number);
  assert.deepEqual([height, width, cornerAlpha, greenPixels], [256, 256, 0, 0]);
  assert.ok(near([red, green, blue], [210, 40, 30]));
});

/** Asserts what a template of the mirrored box must hold: separate, upright, unmirrored sides, packed as a pair. */
function assertSidesLaidOut(folder, out, report) {
  const map = path.join(folder, 'template.npz');
  const mapped = blender(path.join(SCRIPTS, 'surface_map.py'),
    [path.join(out, 'template.blend'), map, '--material', 'Paint', '--resolution', String(SHEET_SIZE * 2)]);
  assert.equal(mapped.status, 0, mapped.stdout + mapped.stderr);
  const laidOut = sideFacts(map);
  assert.equal(laidOut.shared, 0, 'no texel on both sides of the mirror plane');
  assert.equal(laidOut.reused, 0, 'no texel used twice');
  assert.ok(laidOut.sidesApart, 'the two sides are separate islands');
  for (const side of ['left', 'right']) {
    assert.ok(laidOut[`${side}ReadsRight`] > 0.99, `${side} side: +U runs to the viewer's right (never mirrored)`);
    assert.ok(laidOut[`${side}Upright`] > 0.99, `${side} side: +V is the model's up`);
  }
  assert.equal(report.sheet.mirroredFaces, 0);
  assert.equal(report.sheet.overlapTexels, 0);
  const pair = report.panels.filter((panel) => panel.facing === 'left' || panel.facing === 'right');
  assert.equal(pair.length, 2);
  assert.equal(pair[0].partner, pair[1].name, 'left and right sides are packed as one pair');
}

/**
 * Per side face of a surface map: is +U the right of a viewer facing it (+y seen from +x, -y seen from -x), is +V
 * the model's up, and do the two sides lie apart on the sheet? Plus the map's shared and reused texel counts.
 */
function sideFacts(map) {
  const measured = python(['-c', `
import json, sys
import numpy as np
data = np.load(sys.argv[1])
normals, columns, rows = data["face_normal"], data["per_column"], data["per_row"]
columns = columns / np.linalg.norm(columns, axis=1, keepdims=True)
rows = rows / np.linalg.norm(rows, axis=1, keepdims=True)
result = {"shared": int(data["shared_sides"].sum()), "reused": int(data["reused"].sum())}
boxes = {}
for name, sign in (("left", 1), ("right", -1)):
    faces = normals[:, 0] * sign > 0.99
    result[name + "ReadsRight"] = float((columns[faces, 1] * sign).min())
    result[name + "Upright"] = float((-rows[faces, 2]).min())
    corners = data["texel_corners"][faces].reshape(-1, 2)
    boxes[name] = (corners.min(axis=0), corners.max(axis=0))
apart = (boxes["left"][1] <= boxes["right"][0]) | (boxes["right"][1] <= boxes["left"][0])
result["sidesApart"] = bool(apart.any())
print(json.dumps(result))
`, map]);
  assert.equal(measured.status, 0, measured.stderr);
  return JSON.parse(measured.stdout);
}

test('paint_template: mirrored sides become separate upright islands (surface_map shared_sides 0)', NEEDS_BOTH, (t) => {
  const { folder, model, map: oldMap } = mappedFixture(t);
  const old = sideFacts(oldMap);
  assert.ok(old.shared > 0 && old.rightReadsRight < -0.99, 'the fixture starts mirrored: -x reads backwards');
  const { out, report } = makeTemplate(folder, model);
  assertSidesLaidOut(folder, out, report);
});

test('paint_template: fragmented panel becomes one straightened island', NEEDS_BOTH, (t) => {
  const folder = scratch(t);
  const model = buildFixture(folder, 'grid', GRID_FIXTURE);
  const before = measureSide(folder, model, 'Grid', 'UVMap');
  assert.equal(before.faces, 16);
  assert.equal(before.islands, 16, 'the fixture starts fragmented');
  assert.ok(before.worstEdgeDegrees > 30, 'and tilted');
  const { out, report } = makeTemplate(folder, model);
  const template = path.join(out, 'template.blend');
  const after = measureSide(folder, template, 'Grid', 'PaintUV');
  assert.equal(after.faces, 16);
  assert.equal(after.islands, 1, 'the side is one island');
  assert.ok(after.worstEdgeDegrees <= 0.5, `outline within 0.5 degrees of U / V (got ${after.worstEdgeDegrees})`);
  assert.ok(after.boxFill >= 0.99, `the island fills its box (got ${after.boxFill})`);
  assert.equal(after.downFaces, 0, 'nothing facing down is paint');
  const trim = measureSide(folder, template, 'Grid_Trim', 'UVMap');
  assert.equal(trim.downFaces, 16, 'the bottom stays trim');
  assertTrimUvsKept(folder, model, template);
  assert.equal(report.sheet.islands, 5);
  assert.equal(report.sheet.overlapTexels, 0);
  assert.ok(report.sheet.densitySpread <= 0.1, `one texel density (spread ${report.sheet.densitySpread})`);
  for (const name of ['template_wire.png', 'template_mask.png', 'template_islands.png', 'template_kit.ora']) {
    assert.ok(fs.existsSync(path.join(out, name)), `${name} written`);
  }
});

test('paint_template: --rebake keeps a flat-render match', NEEDS_BOTH, (t) => {
  const { folder, model } = mappedFixture(t);
  const texture = path.join(folder, 'old.png');
  const painted = python(['-c', `
import numpy as np
from PIL import Image
v, u = np.mgrid[0:${SHEET_SIZE}, 0:${SHEET_SIZE}] / ${SHEET_SIZE}
v = 1 - v
checker = ((np.floor(u * 8) + np.floor(v * 8)) % 2) * 30
rgb = np.stack((40 + 180 * u + checker, 40 + 180 * v, 128 + 60 * np.sin(u * 12) * np.cos(v * 9) + checker), -1)
Image.fromarray(rgb.clip(0, 255).astype(np.uint8)).save("${texture}")`]);
  assert.equal(painted.status, 0, painted.stderr);
  const { out } = makeTemplate(folder, model, ['--rebake', texture]);
  const rebaked = path.join(out, 'rebaked', 'old.png');
  const render = (name, modelPath, skin) => {
    const sheet = path.join(folder, `${name}.png`);
    const run = blender(path.join(SCRIPTS, 'render_views.py'),
      [modelPath, sheet, '--skin', `Paint=${skin}`, '--views', '+x,-x,-y,+x-y+z', '--size', '320x200']);
    assert.equal(run.status, 0, run.stdout + run.stderr);
    return sheet;
  };
  const oldRender = render('old', model, texture);
  const newRender = render('new', path.join(out, 'template.blend'), rebaked);
  const unbaked = render('unbaked', path.join(out, 'template.blend'), texture);
  const metrics = (first, second) => {
    const run = python(['-c', `
import sys
import numpy as np
from PIL import Image
old, new = (np.asarray(Image.open(path).convert("RGB"), dtype=np.float32) for path in sys.argv[1:3])
difference = np.abs(old - new).mean(axis=2)
model = (np.abs(old - old[-1, -1]).max(axis=2) > 6) | (np.abs(new - old[-1, -1]).max(axis=2) > 6)
rows, columns = (size // 16 * 16 for size in difference.shape)
blocks = difference[:rows, :columns].reshape(rows // 16, 16, columns // 16, 16).mean(axis=(1, 3))
print(difference[model].mean(), blocks.max())`, first, second]);
    assert.equal(run.status, 0, run.stderr);
    return run.stdout.trim().split(/\s+/).map(Number);
  };
  const [mean, worstBlock] = metrics(oldRender, newRender);
  assert.ok(mean <= 2, `mean channel difference ${mean} <= 2/255`);
  assert.ok(worstBlock <= 10, `worst 16 x 16 block ${worstBlock} <= 10/255`);
  const [controlMean] = metrics(oldRender, unbaked);
  assert.ok(controlMean > 5, `the old map on the new UVs fails the same proof (control mean ${controlMean})`);
});

test('paint_template: a glTF model split at its UV seams is welded and laid out the same way', NEEDS_BOTH, (t) => {
  const { folder, model } = mappedFixture(t);
  const { out, report } = makeTemplate(folder, exportGlb(folder, model));
  const weld = report.template.weld.Box;
  const welded = `${weld.verticesBefore} -> ${weld.verticesAfter}`;
  assert.ok(weld.verticesAfter < weld.verticesBefore, `seam splits welded (${welded})`);
  assert.equal(weld.maxCornerShift, 0, 'no corner moved');
  assertSidesLaidOut(folder, out, report);

  const gridFolder = path.join(folder, 'grid');
  fs.mkdirSync(gridFolder);
  const grid = exportGlb(gridFolder, buildFixture(gridFolder, 'grid', GRID_FIXTURE));
  const gridTemplate = makeTemplate(gridFolder, grid);
  const template = path.join(gridTemplate.out, 'template.blend');
  const side = measureSide(gridFolder, template, 'Grid', 'PaintUV');
  assert.equal(side.islands, 1, 'the side split into 16 pieces by the importer is one island');
  assert.ok(side.worstEdgeDegrees <= 0.5, `outline within 0.5 degrees of U / V (got ${side.worstEdgeDegrees})`);
  assert.ok(side.boxFill >= 0.99, `the island fills its box (got ${side.boxFill})`);
  assert.equal(gridTemplate.report.sheet.islands, 5);
  assert.equal(gridTemplate.report.sheet.overlapTexels, 0);
  assert.equal(gridTemplate.report.sheet.mirroredFaces, 0);
  assertTrimUvsKept(gridFolder, grid, template);
});

test('paint_template: a rigged glTF model is laid out in its rest pose, its bone shapes never hiding it', NEEDS_BOTH, (t) => {
  const { folder, model } = mappedFixture(t);
  const script = path.join(folder, 'rigged_glb.py');
  const glb = path.join(folder, 'rigged.glb');
  fs.writeFileSync(script, RIGGED_GLB);
  const exported = blender(script, [model, glb]);
  assert.equal(exported.status, 0, exported.stdout + exported.stderr);
  const { out, report } = makeTemplate(folder, glb);
  assert.ok(report.template.removedBoneShapes.length > 0, 'the importer\'s bone display shape is removed');
  assert.ok(report.selection.paintFaces > 0, 'paint is found inside the bone shape');
  assertSidesLaidOut(folder, out, report);
});

test('paint_template: arched mirrored sides are laid out as matching twins (spaced --front -x)', NEEDS_BOTH, (t) => {
  const folder = scratch(t);
  const model = buildFixture(folder, 'arch', ARCH_FIXTURE);
  const { report } = makeTemplate(folder, model, ['--front', '-x', '--parts', 'Body']);
  assert.equal(report.frame.front, '-x', 'the spaced negative axis is read as the front');
  assert.deepEqual(report.template.keptOnOldUvs, ['Wheel'], 'a part left out keeps the old texture (trim material)');
  assert.equal(report.frame.mirrorAxis, 1, 'the mirror plane is across the model\'s right (+y)');
  const sides = report.panels.filter((panel) => panel.facing === 'left' || panel.facing === 'right');
  assert.equal(sides.length, 2);
  const [first, second] = sides;
  assert.equal(first.partner, second.name, 'the sides are packed as one pair');
  assert.ok(sides.some((panel) => panel.layout.startsWith('twin of')), 'one side is laid out as the other\'s twin');
  const size = (panel) => [0, 1].map((axis) => panel.uvBox.max[axis] - panel.uvBox.min[axis]);
  for (const axis of [0, 1]) {
    const [one, other] = [size(first)[axis], size(second)[axis]];
    const matches = Math.abs(one - other) <= 1e-3 * Math.max(one, other);
    assert.ok(matches, `box ${'UV'[axis]} sizes match (${one}, ${other})`);
  }
  assert.ok(Math.abs(first.uvArea - second.uvArea) <= 0.005 * first.uvArea, 'UV areas match');
  for (const panel of sides) {
    assert.ok(panel.uprightErrorDegrees <= 1, `${panel.name}: upright (${panel.uprightErrorDegrees} degrees)`);
    assert.equal(panel.mirroredFaces, 0, `${panel.name}: reads unmirrored`);
  }
  assert.equal(report.sheet.overlapTexels, 0);
  assert.equal(report.sheet.mirroredFaces, 0);
});
