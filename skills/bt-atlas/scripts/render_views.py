"""
bt-atlas: render a model wearing one or more skin textures from labelled views, in one contact sheet.

A skin is judged on the model, never on the flat atlas: seams, mirrored text, stripes that break across islands and
decals on the wrong side only show in 3D. Each view is named after the axis the camera looks from, in Blender world
space (right-handed, +Z up), so the sheet also tells you which way the model faces before you write a painter design:
  +x / -x / +y / -y / +z   straight views from that side;  iso views such as "+x-y+z" look from that corner.
The default set is "+x,-x,-y,+y,+x-y+z,-x+y+z". glTF / GLB models import with their front facing -y.

Workbench render with the texture as the colour and studio lighting: fast, deterministic, no light setup, so the
colours on the sheet are the texture's colours.

Usage (headless Blender):
  Blender --background --factory-startup --python-exit-code 1 --python render_views.py -- <model> <sheet.png> \
      --skin <material>=<texture.png> [--skin <material>=<texture.png> ...] [--views +x,-x,...] [--size 640x400] \
      [--label "Home"] [--pose rest|current]
<model> is .fbx, .glb, .gltf, .obj or .blend. Materials not named keep their own look. Rigged models render in their
rest (bind) pose by default, the pose surface_map.py maps them in, so the coordinates you read off match the design.
"""
import argparse
import json
import math
import os
import subprocess
import sys

import bpy
import numpy as np
from mathutils import Matrix, Vector

DEFAULT_VIEWS = "+x,-x,-y,+y,+x-y+z,-x+y+z"
DEFAULT_SIZE = "640x400"
FIELD_OF_VIEW_DEGREES = 30.0
FRAMING_MARGIN = 1.15               # camera distance over the distance that just fits the bounding sphere
BACKGROUND = (0.42, 0.45, 0.5)
LABEL_HEIGHT = 26


def main():
    """Parses the arguments after `--`, renders every view and writes the sheet."""
    arguments = parse_arguments(sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else [])
    import_model(arguments.model)
    set_pose(arguments.pose)
    apply_skins(dict(skin.split("=", 1) for skin in arguments.skin or []))
    width, height = (int(value) for value in arguments.size.lower().split("x"))
    centre, radius = bounding_sphere()
    camera = add_camera()
    setup_render(width, height)
    frames = []
    scratch_folder = os.path.join(os.path.dirname(os.path.abspath(arguments.sheet)), ".render_views")
    os.makedirs(scratch_folder, exist_ok=True)
    for index, view in enumerate(arguments.views.split(",")):
        place_camera(camera, view_direction(view.strip()), centre, radius)
        frame_path = os.path.join(scratch_folder, f"view_{index:02d}.png")
        bpy.context.scene.render.filepath = frame_path
        bpy.ops.render.render(write_still=True)
        frames.append((view.strip(), frame_path))
    write_sheet(frames, width, height, arguments.sheet, arguments.label)
    for _, frame_path in frames:
        os.remove(frame_path)
    os.rmdir(scratch_folder)
    print(f"WROTE {arguments.sheet}")


def parse_arguments(argument_list):
    """The command line (module docstring)."""
    parser = argparse.ArgumentParser(prog="render_views.py")
    parser.add_argument("model")
    parser.add_argument("sheet")
    parser.add_argument("--skin", action="append", help="<material>=<texture.png> (repeatable)")
    parser.add_argument("--views", default=DEFAULT_VIEWS)
    parser.add_argument("--size", default=DEFAULT_SIZE, help="each view's pixels, WIDTHxHEIGHT")
    parser.add_argument("--label", default="", help="text in front of every view's name")
    parser.add_argument("--pose", choices=("rest", "current"), default="rest",
                        help="rigged models: render in the rest (bind) pose (default) or the pose the file opens in")
    return parser.parse_args(argument_list)


def import_model(path):
    """Loads the model into an empty scene (or opens a .blend)."""
    extension = os.path.splitext(path)[1].lower()
    if extension == ".blend":
        bpy.ops.wm.open_mainfile(filepath=path)
        return
    bpy.ops.wm.read_factory_settings(use_empty=True)
    if extension == ".fbx":
        bpy.ops.import_scene.fbx(filepath=path)
    elif extension in (".glb", ".gltf"):
        bpy.ops.import_scene.gltf(filepath=path)
    elif extension == ".obj":
        bpy.ops.wm.obj_import(filepath=path)
    else:
        raise SystemExit(f"render_views.py: unsupported model type {extension}")


def set_pose(pose):
    """Puts every armature in its rest (bind) pose, or leaves the imported pose with "current"; returns the rigs."""
    rigs = [obj for obj in bpy.context.scene.objects if obj.type == "ARMATURE"]
    for rig in rigs:
        rig.data.pose_position = "REST" if pose == "rest" else "POSE"
    bpy.context.view_layer.update()
    return rigs


def apply_skins(skins):
    """Gives each named material an image-texture node with its skin, active, so Workbench shows it."""
    for material_name, texture_path in skins.items():
        material = bpy.data.materials.get(material_name)
        if material is None:
            raise SystemExit(f"render_views.py: no material {material_name}; materials: "
                             f"{sorted(item.name for item in bpy.data.materials)}")
        material.use_nodes = True
        nodes = material.node_tree.nodes
        texture = nodes.new("ShaderNodeTexImage")
        texture.image = bpy.data.images.load(os.path.abspath(texture_path), check_existing=False)
        output = next((node for node in nodes if node.type == "OUTPUT_MATERIAL"), None) or \
            nodes.new("ShaderNodeOutputMaterial")
        shader = nodes.new("ShaderNodeBsdfPrincipled")
        material.node_tree.links.new(texture.outputs["Color"], shader.inputs["Base Color"])
        material.node_tree.links.new(shader.outputs["BSDF"], output.inputs["Surface"])
        nodes.active = texture


def bounding_sphere():
    """(centre, radius) around every mesh's world bounding box."""
    corners = [obj.matrix_world @ Vector(corner) for obj in bpy.context.scene.objects if obj.type == "MESH"
               for corner in obj.bound_box]
    if not corners:
        raise SystemExit("render_views.py: the model has no mesh")
    low = Vector((min(c.x for c in corners), min(c.y for c in corners), min(c.z for c in corners)))
    high = Vector((max(c.x for c in corners), max(c.y for c in corners), max(c.z for c in corners)))
    return (low + high) / 2.0, (high - low).length / 2.0


def add_camera():
    """A perspective camera, made the scene's camera."""
    data = bpy.data.cameras.new("ViewCamera")
    data.angle = math.radians(FIELD_OF_VIEW_DEGREES)
    camera = bpy.data.objects.new("ViewCamera", data)
    bpy.context.scene.collection.objects.link(camera)
    bpy.context.scene.camera = camera
    return camera


def view_direction(view):
    """Unit vector from the model towards the camera for a view name such as '+x' or '+x-y+z'."""
    direction = Vector((0.0, 0.0, 0.0))
    index = 0
    while index < len(view):
        sign = -1.0 if view[index] == "-" else 1.0
        axis = "xyz".index(view[index + 1])
        direction[axis] += sign
        index += 2
    if direction.length == 0:
        raise SystemExit(f"render_views.py: bad view {view}")
    return direction.normalized()


def place_camera(camera, direction, centre, radius):
    """Puts the camera along `direction` from the centre, far enough to frame the whole model, looking at it."""
    distance = radius / math.sin(math.radians(FIELD_OF_VIEW_DEGREES) / 2.0) * FRAMING_MARGIN
    location = centre + direction * distance
    forward = -direction
    world_up = Vector((0.0, 1.0, 0.0)) if abs(direction.z) > 0.99 else Vector((0.0, 0.0, 1.0))
    right = forward.cross(world_up).normalized()
    up = right.cross(forward).normalized()
    rotation = Matrix((right, up, -forward)).transposed()           # a camera looks down its local -Z
    camera.matrix_world = Matrix.Translation(location) @ rotation.to_4x4()
    camera.data.clip_start = distance / 1000.0
    camera.data.clip_end = distance * 10.0


def setup_render(width, height):
    """Workbench, texture colour, studio light, flat background."""
    scene = bpy.context.scene
    scene.render.engine = "BLENDER_WORKBENCH"
    scene.render.resolution_x, scene.render.resolution_y = width, height
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"
    shading = scene.display.shading
    shading.light = "STUDIO"
    shading.color_type = "TEXTURE"
    shading.background_type = "VIEWPORT"
    shading.background_color = BACKGROUND
    scene.render.film_transparent = False
    world = bpy.data.worlds.new("ViewWorld")
    world.color = BACKGROUND
    scene.world = world


def write_sheet(frames, width, height, path, label):
    """Lays the views out three to a row with their names above them, using Blender's image API."""
    columns = min(3, len(frames))
    rows = (len(frames) + columns - 1) // columns
    cell_height = height + LABEL_HEIGHT
    sheet_width, sheet_height = columns * width, rows * cell_height
    pixels = np.tile(np.array([0.12, 0.12, 0.14, 1.0], np.float32), (sheet_height, sheet_width, 1))
    for index, (_, frame_path) in enumerate(frames):
        image = bpy.data.images.load(frame_path)
        frame_pixels = np.empty(width * height * 4, np.float32)
        image.pixels.foreach_get(frame_pixels)
        column, row = index % columns, rows - 1 - index // columns          # Blender images start bottom-left
        bottom = row * cell_height
        pixels[bottom:bottom + height, column * width:(column + 1) * width] = frame_pixels.reshape(height, width, 4)
        bpy.data.images.remove(image)
    sheet = bpy.data.images.new("ViewSheet", sheet_width, sheet_height, alpha=True)
    sheet.pixels.foreach_set(pixels.ravel())
    sheet.filepath_raw = path
    sheet.file_format = "PNG"
    sheet.save()
    write_labels(path, [f"{label} {view}".strip() for view, _ in frames], columns, width, cell_height)


def write_labels(path, labels, columns, width, cell_height):
    """
    Draws each view's name in its label strip. Blender's own Python has no Pillow, so this runs the system python3
    (bt-atlas needs Pillow there anyway); without either the views stay unlabelled and their order is printed.
    """
    script = (
        "import json, sys\n"
        "from PIL import Image, ImageDraw\n"
        "path, labels, columns, width, cell_height = json.loads(sys.argv[1])\n"
        "image = Image.open(path).convert('RGB')\n"
        "draw = ImageDraw.Draw(image)\n"
        "for index, text in enumerate(labels):\n"
        "    draw.text(((index % columns) * width + 8, (index // columns) * cell_height + 6), text, "
        "fill=(235, 235, 235))\n"
        "image.save(path)\n"
    )
    payload = json.dumps([path, labels, columns, width, cell_height])
    for python in ("python3", "python"):
        try:
            if subprocess.run([python, "-c", script, payload], capture_output=True).returncode == 0:
                return
        except OSError:
            continue
    print(f"render_views.py: no Python with Pillow found, views left unlabelled (order: {', '.join(labels)})")

main()
