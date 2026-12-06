'use strict';

// bt-atlas painter mode: surface_map.py, paint_skin.py, render_views.py and key_art.py against a fixture with known
// answers. The fixture is a box whose +x and -x faces share one mirrored UV island and whose front (-y) and top (+z)
// faces have islands of their own, so every texel's 3D point is known exactly. The Blender tests run only when
// bt-blender's launcher finds Blender; every test needs a python3 with Pillow, numpy and scipy (skipped otherwise).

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
