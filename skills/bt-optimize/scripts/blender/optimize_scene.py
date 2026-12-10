"""
optimize_scene -- the Blender side of bt-optimize's Blender -> three.js pass: survey a .blend for what costs
draw calls in three.js, tune a working copy of it, and export the copy as a web GLB.

    blender --background --factory-startup --python-exit-code 1 --python optimize_scene.py -- <command> \
        --scene scene.blend [--out ...] [--report report.json] [options]

Commands:
  survey  Reads the scene and writes a JSON report: per object its triangles, materials, texture sizes,
          modifiers and geometry hash; the groups of objects whose mesh data is identical (one draw each in
          three.js today, one instanced draw once they share a mesh); the static meshes that could be joined;
          the textures over the cap; totals with the draw calls before and after the tune. Changes nothing.
  tune    Opens the source, applies the changes and saves them ONLY to the working copy
          (default <scene>_optimized.blend beside it; the source file is never written):
            1. identical meshes become linked duplicates of one mesh datablock, under one parent empty, so the
               glTF exporter writes them as EXT_mesh_gpu_instancing (three.js InstancedMesh, one draw);
            2. static meshes that share their materials and sit in the same area cell are joined when that
               removes draws;
            3. textures larger than the cap are resized (and packed) in the copy;
            4. unused data is purged.
          Every change is listed with its reason in the JSON report and a Markdown twin.
  export  Exports a .blend (the working copy) to GLB through bt-blender's export_asset settings: modifiers
          applied, Y up, EXT_mesh_gpu_instancing, EXT_meshopt_compression and WebP textures. The report holds
          the file summary (and, with --compare, the summary of another GLB beside it).

Objects named in the game's code (--code <folder>) or by --exclude are never instanced or joined: both remove
the object as a node the game can look up by name.

The result line and exit codes follow bt-blender's tool contract (tool_common): one "BT_BLENDER_RESULT {json}"
line; exit 0 passed, 1 failed, 2 bad options.
"""
import fnmatch
import hashlib
import os
import re
import sys
import types

import bpy
import numpy as np
from mathutils import Matrix, Vector

TOOL_NAME = "bt-optimize/optimize_scene"
SCRIPT_DIRECTORY = os.path.dirname(os.path.abspath(__file__))

# bt-blender is installed beside bt-optimize; its export settings and tool contract are reused, never copied.
BT_BLENDER_SCRIPTS = os.path.normpath(os.path.join(SCRIPT_DIRECTORY, "..", "..", "..", "bt-blender", "scripts",
                                                   "blender"))
BT_BLENDER_ENVIRONMENT_VARIABLE = "BT_BLENDER_SCRIPTS"


def _import_bt_blender():
    """
    Imports bt-blender's tool_common and export_asset modules from the installed skill beside this one (or the
    folder named by BT_BLENDER_SCRIPTS).

    :returns: (tool_common, export_asset).
    :raises ImportError: when bt-blender is not installed beside bt-optimize.
    """
    folder = os.environ.get(BT_BLENDER_ENVIRONMENT_VARIABLE, BT_BLENDER_SCRIPTS)
    if not os.path.isfile(os.path.join(folder, "export_asset.py")):
        raise ImportError(f"bt-blender's scripts were not found at {folder}: install the bt-blender skill beside "
                          f"bt-optimize, or set {BT_BLENDER_ENVIRONMENT_VARIABLE}")
    if folder not in sys.path:
        sys.path.insert(0, folder)
    # Importing must never leave a __pycache__ folder inside an installed skill.
    sys.dont_write_bytecode = True
    import export_asset  # noqa: E402  (bt-blender module, found through the path above)
    import tool_common  # noqa: E402
    return tool_common, export_asset


tool_common, export_asset = _import_bt_blender()

COMMANDS = ("survey", "tune", "export")

# Default working-copy suffix: <scene>_optimized.blend beside the source.
WORKING_COPY_SUFFIX = "_optimized"

# A mesh drawn this many times or more (same geometry, same materials) becomes one instanced draw.
DEFAULT_INSTANCE_FROM = 2

# Join controls: how close two pieces' bounding boxes must come to count as sitting together, and how far a
# joined group may reach past its largest piece (both metres).
DEFAULT_GAP_METERS = 0.25
DEFAULT_SPREAD_METERS = 3.0

# Textures larger than this many pixels on their longest side are resized in the working copy.
DEFAULT_MAX_TEXTURE_PIXELS = 2048

# Two copies match when every vertex lies within this distance (metres) and every UV within this amount.
POSITION_TOLERANCE_METERS = 1e-4
UV_TOLERANCE = 1e-4

# How many hex digits of a topology hash a shape id shows.
SHORT_HASH_DIGITS = 10

# Suffix of the parent empty the copies of one repeated mesh are gathered under.
INSTANCE_PARENT_SUFFIX = "_instances"

# Name suffix of a joined object.
JOINED_SUFFIX = "_joined"

# File-reading cap for the --code name scan, and the source file types it reads.
CODE_FILE_MAX_BYTES = 2 * 1024 * 1024
CODE_FILE_EXTENSIONS = (".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json", ".vue", ".svelte", ".html")
CODE_SKIPPED_FOLDERS = {"node_modules", "dist", "build", ".git", ".vite"}

# A trailing copy number ("Crate07", "Tree.003", "Pillar_2"), stripped to name a repeated shape.
TRAILING_NUMBER = re.compile(r"[._ -]?\d+$")

# Digits and separators left at the end of a common name prefix ("TreeCanopy0" -> "TreeCanopy").
TRAILING_SEPARATORS = re.compile(r"[\d._ -]+$")

# A common name prefix shorter than this does not name a shape.
MINIMUM_SHAPE_NAME_LENGTH = 3

# Triangles per polygon side beyond the first two (a polygon with n sides is n - 2 triangles).
POLYGON_TRIANGLE_OFFSET = 2

# How many bytes are read at a time when a file is hashed.
FILE_HASH_CHUNK_BYTES = 1024 * 1024


# --------------------------------------------------------------------------------------------- options

def build_parser():
    """
    The command-line options shared by the three commands.

    :returns: A bt-blender ToolArgumentParser (bad options are reported as JSON, never as a usage exit).
    """
    parser = tool_common.ToolArgumentParser(prog="optimize_scene.py", description=__doc__.split("\n\n")[0])
    parser.add_argument("command", choices=COMMANDS, help="survey | tune | export")
    parser.add_argument("--scene", required=True, help="the .blend to read (tune: the source; export: the copy)")
    parser.add_argument("--out", help="tune: the working copy (default <scene>_optimized.blend); export: the GLB")
    parser.add_argument("--report", help="the JSON report (default beside --out, or beside the scene for survey)")
    parser.add_argument("--instance-from", type=int, default=DEFAULT_INSTANCE_FROM,
                        help="copies needed before a repeated mesh is instanced (0 turns instancing off)")
    parser.add_argument("--no-join", action="store_true", help="never join static meshes")
    parser.add_argument("--gap", type=float, default=DEFAULT_GAP_METERS,
                        help="metres between two pieces' bounding boxes that still count as sitting together")
    parser.add_argument("--spread", type=float, default=DEFAULT_SPREAD_METERS,
                        help="metres a joined group may reach past its largest piece")
    parser.add_argument("--max-texture", type=int, default=DEFAULT_MAX_TEXTURE_PIXELS,
                        help="longest texture side kept, pixels (0 keeps every size)")
    parser.add_argument("--exclude", default="", help="comma-separated object names or Prefix* never changed")
    parser.add_argument("--code", action="append", default=[],
                        help="a game code folder; object names found in it are never instanced or joined")
    parser.add_argument("--compare", help="export: another GLB whose summary is reported beside the new one")
    parser.add_argument("--no-meshopt", action="store_true", help="export: no EXT_meshopt_compression")
    parser.add_argument("--no-webp", action="store_true", help="export: keep PNG / JPEG textures")
    return parser


# --------------------------------------------------------------------------------------------- hashing and shapes

def file_sha256(path: str) -> str:
    """
    The SHA-256 of a file, used to prove the source .blend is never written.

    :param path: The file.
    :returns: The hex digest.
    """
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(FILE_HASH_CHUNK_BYTES), b""):
            digest.update(chunk)
    return digest.hexdigest()


def mesh_positions(mesh) -> np.ndarray:
    """The mesh's vertex positions as an (n, 3) array."""
    positions = np.empty(len(mesh.vertices) * 3, dtype=np.float64)
    mesh.vertices.foreach_get("co", positions)
    return positions.reshape(-1, 3)


def mesh_uv_layers(mesh) -> list:
    """Every UV layer of the mesh as a flat array of coordinates."""
    layers = []
    for uv_layer in mesh.uv_layers:
        coordinates = np.empty(len(uv_layer.data) * 2, dtype=np.float64)
        uv_layer.data.foreach_get("uv", coordinates)
        layers.append(coordinates)
    return layers


def mesh_topology_hash(mesh) -> str:
    """
    A hash of what must match exactly between copies: vertex, corner and face counts, the face corners, the face
    material indices and the number of UV layers. Coordinates are compared separately, with a tolerance.

    :param mesh: A bpy.types.Mesh.
    :returns: The hex digest.
    """
    digest = hashlib.sha1(f"{len(mesh.vertices)}:{len(mesh.loops)}:{len(mesh.polygons)}:{len(mesh.uv_layers)}"
                          .encode("utf-8"))
    corner_vertices = np.empty(len(mesh.loops), dtype=np.int64)
    mesh.loops.foreach_get("vertex_index", corner_vertices)
    digest.update(corner_vertices.tobytes())
    face_starts = np.empty(len(mesh.polygons), dtype=np.int64)
    mesh.polygons.foreach_get("loop_start", face_starts)
    digest.update(face_starts.tobytes())
    face_materials = np.empty(len(mesh.polygons), dtype=np.int64)
    mesh.polygons.foreach_get("material_index", face_materials)
    digest.update(face_materials.tobytes())
    return digest.hexdigest()


class MeshShape:
    """
    What one object draws, in a form two objects can be compared by: the exact topology hash, plus vertex positions
    (measured from an offset) and UVs compared within a tolerance. Separate but identical primitives carry float
    noise (0.14375006 against 0.14374994 in one measured UV), so rounding before hashing would split them.
    """

    def __init__(self, topology: str, positions: np.ndarray, uv_layers: list, offset: Vector):
        """
        :param topology: mesh_topology_hash (of the base and, with modifiers, the evaluated mesh).
        :param positions: Vertex positions minus the offset.
        :param uv_layers: Flat UV arrays.
        :param offset: Where the geometry sits in the object's space (zero when compared in place).
        """
        self.topology = topology
        self.positions = positions
        self.uv_layers = uv_layers
        self.offset = offset

    def matches(self, other) -> bool:
        """True when the other shape draws the same thing (same topology, coordinates within tolerance)."""
        if self.topology != other.topology or self.positions.shape != other.positions.shape:
            return False
        if not np.allclose(self.positions, other.positions, rtol=0.0, atol=POSITION_TOLERANCE_METERS):
            return False
        return all(np.allclose(mine, theirs, rtol=0.0, atol=UV_TOLERANCE)
                   for mine, theirs in zip(self.uv_layers, other.uv_layers))


def object_shape(obj, depsgraph) -> MeshShape:
    """
    The shape an object draws. A plain mesh is measured from the minimum corner of its vertices, so copies whose
    location was applied into the vertices ("Apply > Location") still match. A mesh with modifiers or shape keys is
    measured in place, base and evaluated mesh both (a modifier may depend on where the vertices are, and copies
    with different modifier settings must never be linked).

    :param obj: A mesh object.
    :param depsgraph: The evaluated dependency graph.
    :returns: The MeshShape.
    """
    base_positions = mesh_positions(obj.data)
    if not obj.modifiers and obj.data.shape_keys is None:
        offset = Vector(base_positions.min(axis=0).tolist()) if len(base_positions) else Vector((0.0, 0.0, 0.0))
        return MeshShape(mesh_topology_hash(obj.data), base_positions - np.array(offset[:]),
                         mesh_uv_layers(obj.data), offset)
    evaluated_object = obj.evaluated_get(depsgraph)
    evaluated_mesh = evaluated_object.to_mesh()
    try:
        topology = hashlib.sha1(f"{mesh_topology_hash(obj.data)}:{mesh_topology_hash(evaluated_mesh)}"
                                .encode("utf-8")).hexdigest()
        positions = np.concatenate([base_positions, mesh_positions(evaluated_mesh)])
        uv_layers = mesh_uv_layers(obj.data) + mesh_uv_layers(evaluated_mesh)
    finally:
        evaluated_object.to_mesh_clear()
    return MeshShape(topology, positions, uv_layers, Vector((0.0, 0.0, 0.0)))


# --------------------------------------------------------------------------------------------- survey helpers

def material_names(obj) -> list:
    """The material of each of the object's slots, by name ("" for an empty slot)."""
    return [slot.material.name if slot.material else "" for slot in obj.material_slots]


def material_images(materials) -> list:
    """
    Every image used by image-texture nodes of the given materials, once each.

    :param materials: bpy.types.Material values (None entries are skipped).
    :returns: bpy.types.Image values.
    """
    images, seen = [], set()
    for material in materials:
        if material is None or material.node_tree is None:
            continue
        for node in material.node_tree.nodes:
            image = getattr(node, "image", None) if node.type == "TEX_IMAGE" else None
            if image is not None and image.name not in seen:
                seen.add(image.name)
                images.append(image)
    return images


def triangle_count(mesh) -> int:
    """Triangles a mesh draws once triangulated."""
    return sum(len(polygon.vertices) - POLYGON_TRIANGLE_OFFSET for polygon in mesh.polygons)


def evaluated_triangle_count(obj, depsgraph) -> int:
    """Triangles the object draws after its modifiers."""
    if not obj.modifiers:
        return triangle_count(obj.data)
    evaluated_object = obj.evaluated_get(depsgraph)
    evaluated_mesh = evaluated_object.to_mesh()
    try:
        return triangle_count(evaluated_mesh)
    finally:
        evaluated_object.to_mesh_clear()


def is_animated(obj) -> bool:
    """True when the object or its mesh carries animation data with an action or drivers."""
    for owner in (obj, obj.data):
        animation = getattr(owner, "animation_data", None)
        if animation is not None and (animation.action is not None or len(animation.drivers) > 0):
            return True
    return False


def custom_property_names(obj) -> list:
    """The object's custom properties: the glTF exporter writes them as node extras a game can read."""
    return [key for key in obj.keys() if not key.startswith("_") and key not in {"cycles"}]


def world_bounds(obj) -> tuple:
    """
    The object's world-space bounding box.

    :param obj: An object.
    :returns: (minimum corner, maximum corner) as Vectors.
    """
    corners = [obj.matrix_world @ Vector(corner) for corner in obj.bound_box]
    minimum = Vector([min(corner[axis] for corner in corners) for axis in range(3)])
    maximum = Vector([max(corner[axis] for corner in corners) for axis in range(3)])
    return minimum, maximum


def shape_name(objects) -> str:
    """
    A readable name for a repeated shape: the copies' common name prefix without trailing digits or separators
    ("Crate01".."Crate48" -> "Crate", "GatePillarLeft" + "GatePillarRight" -> "GatePillar"), or the first copy's
    name without its copy number when they share too little.
    """
    names = sorted(obj.name for obj in objects)
    common_prefix = TRAILING_SEPARATORS.sub("", os.path.commonprefix(names))
    if len(common_prefix) >= MINIMUM_SHAPE_NAME_LENGTH:
        return common_prefix
    return TRAILING_NUMBER.sub("", names[0]) or names[0]


def draws_for(obj) -> int:
    """The draw calls one copy of the object costs in three.js: one per material slot its mesh uses (min 1)."""
    return max(1, len(obj.material_slots))


def parse_exclusions(text: str) -> list:
    """Splits the --exclude list into names and fnmatch patterns ("Prefix*")."""
    return [entry.strip() for entry in text.split(",") if entry.strip()]


def is_excluded(name: str, patterns: list) -> bool:
    """True when an object name matches an --exclude entry."""
    return any(fnmatch.fnmatchcase(name, pattern) for pattern in patterns)


def iter_code_files(folders: list):
    """
    Yields the text source files under the game code folders (skipping dependency and build folders).

    :param folders: Folder paths from --code.
    """
    for folder in folders:
        for root, directories, files in os.walk(os.path.abspath(folder)):
            directories[:] = [name for name in directories if name not in CODE_SKIPPED_FOLDERS]
            for file_name in files:
                if file_name.endswith(CODE_FILE_EXTENSIONS):
                    yield os.path.join(root, file_name)


def names_in_code(names: list, folders: list) -> dict:
    """
    Which object names appear as whole words in the game's code (it may look the objects up by name).

    :param names: Object names to look for.
    :param folders: Folder paths from --code.
    :returns: {name: first file that mentions it}.
    """
    found = {}
    if not folders or not names:
        return found
    patterns = {name: re.compile(r"(?<![\w.])" + re.escape(name) + r"(?![\w])") for name in names}
    for path in iter_code_files(folders):
        if os.path.getsize(path) > CODE_FILE_MAX_BYTES:
            continue
        with open(path, "r", encoding="utf-8", errors="ignore") as handle:
            text = handle.read()
        for name, pattern in patterns.items():
            if name not in found and pattern.search(text):
                found[name] = path
    return found


# --------------------------------------------------------------------------------------------- survey

def scene_mesh_objects() -> list:
    """The visible, rendered mesh objects of the scene (helpers starting "_" skipped, as every bt tool does)."""
    return [obj for obj in bpy.context.scene.objects
            if obj.type == "MESH" and not obj.name.startswith("_") and obj.visible_get() and not obj.hide_render]


def describe_object(obj, depsgraph, shape_id: str) -> dict:
    """
    One object's survey entry.

    :param obj: A mesh object.
    :param depsgraph: The evaluated dependency graph.
    :param shape_id: Its shape id from repeat_groups (copies of one shape share it).
    :returns: The entry.
    """
    materials = [slot.material for slot in obj.material_slots]
    minimum, maximum = world_bounds(obj)
    return {
        "name": obj.name,
        "mesh": obj.data.name,
        "meshUsers": obj.data.users,
        "triangles": evaluated_triangle_count(obj, depsgraph),
        "materials": material_names(obj),
        "textures": [{"image": image.name, "size": list(image.size)} for image in material_images(materials)],
        "modifiers": [modifier.type for modifier in obj.modifiers],
        "parent": obj.parent.name if obj.parent else None,
        "children": len(obj.children),
        "animated": is_animated(obj),
        "customProperties": custom_property_names(obj),
        "draws": draws_for(obj),
        "shapeId": shape_id,
        "center": [round(value, 3) for value in (minimum + maximum) / 2],
        "size": [round(value, 3) for value in maximum - minimum],
    }


def protected_reasons(objects: list, options) -> dict:
    """
    Why objects must keep their own node: excluded by --exclude, or named in the game's code.

    :param objects: Mesh objects.
    :param options: Parsed options.
    :returns: {object name: reason}.
    """
    patterns = parse_exclusions(options.exclude)
    reasons = {obj.name: "excluded (--exclude)" for obj in objects if is_excluded(obj.name, patterns)}
    for name, path in names_in_code([obj.name for obj in objects], options.code).items():
        reasons.setdefault(name, f"named in the game code ({path})")
    return reasons


def repeat_groups(objects: list, depsgraph) -> tuple:
    """
    Groups objects that draw the same shape with the same materials.

    :param objects: Mesh objects.
    :param depsgraph: The evaluated dependency graph.
    :returns: ({object name: (shape id, geometry offset)}, [list of objects per group with two or more copies]).
    """
    shapes, buckets = {}, {}
    shape_count = 0
    for obj in objects:
        shape = object_shape(obj, depsgraph)
        subgroups = buckets.setdefault((shape.topology, tuple(material_names(obj))), [])
        subgroup = next((candidate for candidate in subgroups if candidate["shape"].matches(shape)), None)
        if subgroup is None:
            shape_count += 1
            subgroup = {"shape": shape, "id": f"{shape_count}:{shape.topology[:SHORT_HASH_DIGITS]}", "members": []}
            subgroups.append(subgroup)
        subgroup["members"].append(obj)
        shapes[obj.name] = (subgroup["id"], shape.offset)
    groups = [sorted(subgroup["members"], key=lambda obj: obj.name)
              for subgroups in buckets.values() for subgroup in subgroups if len(subgroup["members"]) > 1]
    groups.sort(key=lambda members: (-len(members), members[0].name))
    return shapes, groups


def instancing_blocker(members: list, protected: dict, instance_from: int) -> str:
    """
    Why a repeated group will not become one instanced draw, or None when it will.

    :param members: The group's objects.
    :param protected: protected_reasons output.
    :param instance_from: The --instance-from threshold.
    :returns: The reason, or None.
    """
    if instance_from <= 0:
        return "instancing turned off (--instance-from 0)"
    if len(members) < instance_from:
        return f"{len(members)} copies, below --instance-from {instance_from}"
    kept = [obj.name for obj in members if obj.name in protected]
    if kept:
        return f"{len(kept)} copies keep their own node: {protected[kept[0]]}"
    if any(obj.children for obj in members):
        return "a copy has children (glTF instancing needs leaf nodes)"
    if any(is_animated(obj) for obj in members):
        return "a copy is animated (instances share one node)"
    return None


def describe_group(members: list, blocker) -> dict:
    """One repeated group's survey entry."""
    draws_each = draws_for(members[0])
    return {
        "shape": shape_name(members),
        "count": len(members),
        "objects": [obj.name for obj in members],
        "meshDatablocks": len({obj.data.name for obj in members}),
        "materials": material_names(members[0]),
        "trianglesEach": triangle_count(members[0].data),
        "drawsNow": draws_each * len(members),
        "drawsAfter": draws_each if blocker is None else draws_each * len(members),
        "blocker": blocker,
    }


def join_candidates(objects: list, instanced_names: set, protected: dict, options) -> tuple:
    """
    Plans which unique static meshes to join: same materials, same parent, bounding boxes touching (within --gap,
    so the pieces sit together), and the group reaching at most --spread past its largest piece.

    :param objects: Mesh objects.
    :param instanced_names: Objects the instancing step takes.
    :param protected: protected_reasons output.
    :param options: Parsed options.
    :returns: ([[objects] per join group], {object name: why it is not joined} for the rest).
    """
    kept, buckets = {}, {}
    for obj in objects:
        reason = join_blocker(obj, instanced_names, protected)
        if reason is not None:
            kept[obj.name] = reason
            continue
        parent_name = obj.parent.name if obj.parent else ""
        buckets.setdefault((tuple(material_names(obj)), parent_name), []).append(obj)
    groups = []
    for members in buckets.values():
        for cluster in touching_clusters(members, options.gap):
            group = within_spread(cluster, options.spread) if len(cluster) > 1 else cluster
            for obj in cluster:
                if obj not in group or len(group) == 1:
                    kept[obj.name] = "no piece with the same materials sits against it (within --gap / --spread)"
            if len(group) > 1:
                groups.append(sorted(group, key=lambda obj: obj.name))
    groups.sort(key=lambda members: members[0].name)
    return groups, kept


def join_blocker(obj, instanced_names: set, protected: dict):
    """
    Why one object is never joined, or None when it may be.

    :param obj: A mesh object.
    :param instanced_names: Objects the instancing step takes.
    :param protected: protected_reasons output.
    :returns: The reason, or None.
    """
    if obj.name in instanced_names:
        return "instanced"
    if obj.name in protected:
        return protected[obj.name]
    if obj.data.users > 1:
        return "its mesh is shared (a linked duplicate)"
    if is_animated(obj) or obj.constraints:
        return "animated or constrained (it moves on its own)"
    if obj.children:
        return "has children"
    if obj.modifiers:
        return "has modifiers (joining would drop them)"
    if obj.data.shape_keys is not None:
        return "has shape keys"
    if custom_property_names(obj):
        return "has custom properties (exported as extras the game may read)"
    return None


def boxes_touch(first: tuple, second: tuple, gap: float) -> bool:
    """
    True when two world bounding boxes overlap or come within the gap of each other on every axis.

    :param first: (minimum, maximum) of one box.
    :param second: (minimum, maximum) of the other.
    :param gap: Allowed distance between them, metres.
    """
    return all(first[0][axis] - gap <= second[1][axis] and second[0][axis] - gap <= first[1][axis]
               for axis in range(3))


def touching_clusters(members: list, gap: float) -> list:
    """
    Splits objects into clusters whose bounding boxes touch, directly or through other members.

    :param members: Candidate objects with the same materials and parent.
    :param gap: The --gap tolerance, metres.
    :returns: Lists of objects, one per cluster.
    """
    bounds = {obj.name: world_bounds(obj) for obj in members}
    unvisited = list(members)
    clusters = []
    while unvisited:
        cluster = [unvisited.pop(0)]
        index = 0
        while index < len(cluster):
            current = cluster[index]
            touching = [obj for obj in unvisited if boxes_touch(bounds[current.name], bounds[obj.name], gap)]
            for obj in touching:
                unvisited.remove(obj)
            cluster.extend(touching)
            index += 1
        clusters.append(cluster)
    return clusters


def within_spread(members: list, spread: float) -> list:
    """
    The members that fit one join group: the largest piece first, then the nearest pieces while the group's
    bounding box stays within --spread of the largest piece's longest side.

    :param members: Candidate objects in one bucket.
    :param spread: The --spread limit, metres.
    :returns: The objects to join (one object means no join).
    """
    bounds = {obj.name: world_bounds(obj) for obj in members}

    def longest_side(name):
        minimum, maximum = bounds[name]
        return max(maximum - minimum)

    largest = max(members, key=lambda obj: longest_side(obj.name))
    limit = longest_side(largest.name) + spread
    largest_center = (bounds[largest.name][0] + bounds[largest.name][1]) / 2
    ordered = sorted(members, key=lambda obj: ((bounds[obj.name][0] + bounds[obj.name][1]) / 2
                                              - largest_center).length)
    group_minimum, group_maximum = bounds[largest.name][0].copy(), bounds[largest.name][1].copy()
    group = [largest]
    for obj in ordered:
        if obj is largest:
            continue
        minimum, maximum = bounds[obj.name]
        trial_minimum = Vector(map(min, group_minimum, minimum))
        trial_maximum = Vector(map(max, group_maximum, maximum))
        if max(trial_maximum - trial_minimum) > limit:
            continue
        group_minimum, group_maximum = trial_minimum, trial_maximum
        group.append(obj)
    return group


def oversized_images(objects: list, max_pixels: int) -> list:
    """The images the objects' materials use whose longest side exceeds the cap."""
    if max_pixels <= 0:
        return []
    materials = [slot.material for obj in objects for slot in obj.material_slots]
    return [image for image in material_images(materials) if max(image.size) > max_pixels]


def build_survey(options) -> dict:
    """
    Surveys the open scene: objects, repeated groups, join plan, oversized textures and totals.

    :param options: Parsed options.
    :returns: The survey report (it also carries the live objects under "_live" for tune; removed before writing).
    """
    depsgraph = bpy.context.evaluated_depsgraph_get()
    objects = scene_mesh_objects()
    protected = protected_reasons(objects, options)
    hashes, groups = repeat_groups(objects, depsgraph)
    group_entries, instanced_groups = [], []
    for members in groups:
        blocker = instancing_blocker(members, protected, options.instance_from)
        group_entries.append(describe_group(members, blocker))
        if blocker is None:
            instanced_groups.append(members)
    instanced_names = {obj.name for members in instanced_groups for obj in members}
    join_groups, not_joined = ([], {}) if options.no_join else join_candidates(objects, instanced_names,
                                                                              protected, options)
    images = oversized_images(objects, options.max_texture)
    draws_before = sum(draws_for(obj) for obj in objects)
    draws_saved_instancing = sum(draws_for(members[0]) * (len(members) - 1) for members in instanced_groups)
    draws_saved_joining = sum(len(members) - 1 for members in join_groups)
    all_materials = {name for obj in objects for name in material_names(obj) if name}
    all_images = {image.name for image in material_images([slot.material for obj in objects
                                                           for slot in obj.material_slots])}
    return {
        "scene": bpy.data.filepath,
        "options": {"instanceFrom": options.instance_from, "join": not options.no_join, "gapMeters": options.gap,
                    "spreadMeters": options.spread, "maxTexture": options.max_texture,
                    "exclude": parse_exclusions(options.exclude), "code": options.code},
        "objects": [describe_object(obj, depsgraph, hashes[obj.name][0]) for obj in objects],
        "repeatedGroups": group_entries,
        "joinPlan": [{"objects": [obj.name for obj in members], "materials": material_names(members[0]),
                      "drawsSaved": len(members) - 1} for members in join_groups],
        "notJoined": not_joined,
        "protected": protected,
        "oversizedTextures": [{"image": image.name, "size": list(image.size)} for image in images],
        "totals": {
            "objects": len(bpy.context.scene.objects),
            "meshObjects": len(objects),
            "meshDatablocks": len({obj.data.name for obj in objects}),
            "uniqueShapes": len({shape_id for shape_id, _offset in hashes.values()}),
            "triangles": sum(evaluated_triangle_count(obj, depsgraph) for obj in objects),
            "materials": len(all_materials),
            "images": len(all_images),
            "drawsBefore": draws_before,
            "drawsAfter": draws_before - draws_saved_instancing - draws_saved_joining,
            "drawsSavedByInstancing": draws_saved_instancing,
            "drawsSavedByJoining": draws_saved_joining,
        },
        "_live": {"instanced": instanced_groups, "joins": join_groups, "images": images,
                  "offsets": {name: offset for name, (_shape_id, offset) in hashes.items()}},
    }


# --------------------------------------------------------------------------------------------- tune steps

def link_collections(target, like) -> None:
    """Links a new object into the same collections as another object."""
    for collection in like.users_collection:
        collection.objects.link(target)


def instance_group(members: list, offsets: dict) -> dict:
    """
    Makes a repeated group one instanced draw: every copy uses the first copy's mesh datablock (a linked
    duplicate), and the copies are gathered under one parent empty — the glTF exporter writes the children of a
    node that share a mesh as EXT_mesh_gpu_instancing. Every copy keeps its world-space geometry exactly: a copy
    whose location had been applied into its vertices has its origin moved by the difference of the offsets.

    :param members: The group's objects (leaves, not animated, same materials and shape).
    :param offsets: {object name: geometry offset} from the survey's shape comparison.
    :returns: The change record.
    """
    shared_mesh = members[0].data
    shared_parent = members[0].parent
    shared_offset = offsets[members[0].name]
    replaced_meshes = sorted({obj.data.name for obj in members[1:] if obj.data is not shared_mesh})
    origins_moved = 0
    for obj in members[1:]:
        offset_difference = offsets[obj.name] - shared_offset
        if offset_difference.length > 0.0:
            obj.matrix_world = obj.matrix_world @ Matrix.Translation(offset_difference)
            origins_moved += 1
        obj.data = shared_mesh
    parent_name = shape_name(members) + INSTANCE_PARENT_SUFFIX
    instance_parent = bpy.data.objects.new(parent_name, None)
    link_collections(instance_parent, members[0])
    same_parent = all(obj.parent is shared_parent for obj in members)
    if same_parent and shared_parent is not None:
        instance_parent.parent = shared_parent
        instance_parent.matrix_parent_inverse = Matrix.Identity(4)
        instance_parent.matrix_world = shared_parent.matrix_world.copy()
    for obj in members:
        world_matrix = obj.matrix_world.copy()
        obj.parent = instance_parent
        obj.matrix_parent_inverse = Matrix.Identity(4)
        obj.matrix_world = world_matrix
    note = "" if len(shared_mesh.materials) <= 1 else (" Note: the mesh has several materials; check the export "
                                                       "lists every primitive of the instanced mesh.")
    return {
        "step": "instance",
        "objects": [obj.name for obj in members],
        "sharedMesh": shared_mesh.name,
        "parent": instance_parent.name,
        "replacedMeshes": replaced_meshes,
        "originsMoved": origins_moved,
        "drawsSaved": draws_for(members[0]) * (len(members) - 1),
        "reason": (f"{len(members)} copies of one shape with the same materials drew {len(members)} times; as "
                   f"linked duplicates under one parent they export as EXT_mesh_gpu_instancing and draw once." + note),
    }


def join_group(members: list) -> dict:
    """
    Joins static meshes that share their materials and sit together into one object (one draw per material).

    :param members: The objects to join (no modifiers, no children, single-user meshes).
    :returns: The change record.
    """
    target = members[0]
    names = [obj.name for obj in members]
    bpy.ops.object.select_all(action="DESELECT")
    for obj in members:
        obj.select_set(True)
    with bpy.context.temp_override(active_object=target, object=target, selected_objects=members,
                                   selected_editable_objects=members):
        outcome = bpy.ops.object.join()
    if "FINISHED" not in outcome:
        raise RuntimeError(f"join of {names} did not finish: {outcome}")
    material_label = (material_names(target) or ["mesh"])[0] or "mesh"
    target.name = f"{material_label}{JOINED_SUFFIX}"
    return {
        "step": "join",
        "objects": names,
        "result": target.name,
        "drawsSaved": len(members) - 1,
        "reason": (f"{len(members)} static meshes with the same materials ({', '.join(material_names(target))}) in "
                   f"contact with each other drew {len(members)} times; joined they draw once."),
    }


def resize_image(image, max_pixels: int) -> dict:
    """
    Scales an image so its longest side is the cap, and packs the scaled pixels into the working copy (an
    external file would otherwise be read again at full size).

    :param image: The bpy image.
    :param max_pixels: The cap.
    :returns: The change record.
    """
    width, height = image.size
    scale = max_pixels / max(width, height)
    new_size = (max(1, round(width * scale)), max(1, round(height * scale)))
    image.scale(*new_size)
    image.pack()
    return {"step": "texture", "image": image.name, "from": [width, height], "to": list(new_size),
            "reason": f"{width}x{height} is over the {max_pixels} px cap: GPU memory and download size fall about "
                      f"{round((width * height) / (new_size[0] * new_size[1]))}x."}


def purge_unused() -> dict:
    """
    Removes data nothing uses any more (the meshes the linked duplicates replaced, unused materials and images).

    :returns: The change record with the counts removed.
    """
    collections = ("meshes", "materials", "images", "textures", "node_groups")
    before = {name: len(getattr(bpy.data, name)) for name in collections}
    bpy.data.orphans_purge(do_local_ids=True, do_linked_ids=True, do_recursive=True)
    removed = {name: before[name] - len(getattr(bpy.data, name)) for name in collections}
    return {"step": "purge", "removed": removed,
            "reason": "unused data still ships in the file and slows saving and loading; nothing visible uses it."}


def default_working_copy(scene_path: str) -> str:
    """<scene>_optimized.blend beside the source."""
    stem, extension = os.path.splitext(scene_path)
    return f"{stem}{WORKING_COPY_SUFFIX}{extension}"


def tune_markdown(report: dict) -> str:
    """
    The tune report as Markdown: what changed and why, and what was left alone.

    :param report: The tune JSON report.
    :returns: Markdown text.
    """
    lines = [f"# Tune — {os.path.basename(report['workingCopy'])}", "",
             f"Source (never written): `{report['source']}` — unchanged: **{report['sourceUnchanged']}**", "",
             f"Estimated draws (one per material slot per mesh, before the shadow pass): "
             f"{report['drawsBefore']} → **{report['drawsAfter']}**", "", "## Changes", "",
             "| Step | Objects | Draws saved | Why |", "|---|---|---|---|"]
    for change in report["changes"]:
        objects = change.get("objects") or [change.get("image", "")]
        label = f"{objects[0]} … ({len(objects)})" if len(objects) > 3 else ", ".join(objects)
        if change["step"] == "purge":
            label = ", ".join(f"{count} {name}" for name, count in change["removed"].items() if count) or "nothing"
        lines.append(f"| {change['step']} | {label} | {change.get('drawsSaved', '—')} | {change['reason']} |")
    lines += ["", "## Left alone", "", "| Object | Why |", "|---|---|"]
    for name, reason in sorted(report["leftAlone"].items()):
        lines.append(f"| {name} | {reason} |")
    return "\n".join(lines) + "\n"


# --------------------------------------------------------------------------------------------- commands

def report_path(options, default_folder: str, default_name: str) -> str:
    """The --report path, or a default file in a default folder."""
    return os.path.abspath(options.report) if options.report else os.path.join(default_folder, default_name)


def run_survey(options) -> dict:
    """
    survey: reads the scene and writes the survey JSON; changes nothing.

    :param options: Parsed options.
    :returns: The tool result.
    """
    scene_path = os.path.abspath(options.scene)
    tool_common.load_model(scene_path)
    survey = build_survey(options)
    survey.pop("_live")
    stem = os.path.splitext(os.path.basename(scene_path))[0]
    written = tool_common.write_json(report_path(options, os.path.dirname(scene_path), f"{stem}.survey.json"),
                                     survey)
    return {"report": written, "totals": survey["totals"],
            "repeatedGroups": [{key: group[key] for key in ("shape", "count", "blocker")}
                               for group in survey["repeatedGroups"]]}


def run_tune(options) -> dict:
    """
    tune: opens the source, applies the changes and saves them only to the working copy. Re-runnable: every run
    starts again from the source.

    :param options: Parsed options.
    :returns: The tool result (pass is False when the source changed, which must never happen).
    :raises tool_common.OptionsError: when --out names the source.
    """
    source_path = os.path.abspath(options.scene)
    working_copy = os.path.abspath(options.out) if options.out else default_working_copy(source_path)
    if os.path.realpath(working_copy) == os.path.realpath(source_path):
        raise tool_common.OptionsError("--out must not be the source scene: tune never writes the source")
    source_hash = file_sha256(source_path)
    source_modified = os.path.getmtime(source_path)
    tool_common.load_model(source_path)
    survey = build_survey(options)
    live = survey.pop("_live")
    changes = [instance_group(members, live["offsets"]) for members in live["instanced"]]
    changes += [join_group(members) for members in live["joins"]]
    changes += [resize_image(image, options.max_texture) for image in live["images"]]
    changes.append(purge_unused())
    # Factory settings keep one backup version; a working copy needs none (it is rebuilt from the source).
    bpy.context.preferences.filepaths.save_version = 0
    bpy.ops.wm.save_as_mainfile(filepath=working_copy, copy=False)
    source_unchanged = file_sha256(source_path) == source_hash and os.path.getmtime(source_path) == source_modified
    left_alone = {group["shape"]: group["blocker"] for group in survey["repeatedGroups"] if group["blocker"]}
    left_alone.update({name: reason for name, reason in survey["notJoined"].items() if reason != "instanced"})
    report = {"source": source_path, "workingCopy": working_copy, "sourceSha256": source_hash,
              "sourceUnchanged": source_unchanged, "drawsBefore": survey["totals"]["drawsBefore"],
              "drawsAfter": survey["totals"]["drawsAfter"], "changes": changes, "leftAlone": left_alone,
              "survey": survey}
    stem = os.path.splitext(os.path.basename(working_copy))[0]
    written = tool_common.write_json(report_path(options, os.path.dirname(working_copy), f"{stem}.tune.json"),
                                     report)
    markdown_path = os.path.splitext(written)[0] + ".md"
    with open(markdown_path, "w", encoding="utf-8") as handle:
        handle.write(tune_markdown(report))
    return {"pass": source_unchanged, "workingCopy": working_copy, "report": written, "markdown": markdown_path,
            "sourceUnchanged": source_unchanged, "drawsBefore": report["drawsBefore"],
            "drawsAfter": report["drawsAfter"],
            "changes": [{key: change[key] for key in change if key in ("step", "drawsSaved", "parent", "result",
                                                                         "image")} for change in changes]}


def gpu_instancing_summary(document: dict) -> list:
    """
    The nodes of a glTF document that carry EXT_mesh_gpu_instancing, with their mesh and instance count.

    :param document: The glTF JSON.
    :returns: [{"node", "mesh", "instances"}].
    """
    accessors = document.get("accessors", [])
    meshes = document.get("meshes", [])
    instanced = []
    for node in document.get("nodes", []):
        extension = node.get("extensions", {}).get("EXT_mesh_gpu_instancing")
        if extension is None:
            continue
        attributes = extension.get("attributes", {})
        first_accessor = next(iter(attributes.values()), None)
        mesh_index = node.get("mesh")
        instanced.append({"node": node.get("name"), "mesh": meshes[mesh_index].get("name") if mesh_index is not None
                          else None, "instances": accessors[first_accessor]["count"] if first_accessor is not None
                          else 0})
    return instanced


def summarise_glb(path: str) -> dict:
    """bt-blender's glTF summary plus the GPU-instanced nodes."""
    summary = export_asset.summarise_gltf(path)
    summary["gpuInstanced"] = gpu_instancing_summary(export_asset.read_gltf_json(path))
    return summary


def run_export(options) -> dict:
    """
    export: writes the scene as a web GLB with bt-blender's export settings (EXT_mesh_gpu_instancing, meshopt and
    WebP unless turned off).

    :param options: Parsed options.
    :returns: The tool result.
    :raises tool_common.OptionsError: when --out is missing or not a .glb.
    """
    if not options.out or not options.out.lower().endswith(".glb"):
        raise tool_common.OptionsError("export needs --out <file>.glb")
    scene_path = os.path.abspath(options.scene)
    out = os.path.abspath(options.out)
    tool_common.load_model(scene_path)
    warnings, errors = [], []
    objects, instances = export_asset.resolve_instances(export_asset.export_objects(None), False, True, errors)
    objects, skipped = export_asset.drop_meshless(objects, warnings)
    export_asset._select(objects)
    converted = export_asset.convert_float_images(objects)
    tangents = export_asset.has_normal_map(objects)
    export_options = types.SimpleNamespace(draco=None, meshopt=not options.no_meshopt, webp=not options.no_webp,
                                           gpu_instances=True)
    settings = export_asset.gltf_settings("glb", export_asset._has_armature(objects), tangents, export_options)
    export_asset.export_file(out, "glb", objects, tangents, warnings, settings)
    report = {"scene": scene_path, "file": out, "settings": settings, "convertedImages": converted,
              "geometryNodesInstances": instances, "skippedObjects": skipped, "warnings": warnings,
              "errors": errors, "summary": summarise_glb(out)}
    if options.compare:
        report["compare"] = summarise_glb(os.path.abspath(options.compare))
    written = tool_common.write_json(report_path(options, os.path.dirname(out),
                                                 os.path.splitext(os.path.basename(out))[0] + ".export.json"), report)
    summary = report["summary"]
    return {"pass": not errors, "file": out, "report": written, "bytes": summary["bytes"],
            "meshes": summary["meshes"], "nodes": summary["nodes"], "extensions": summary["extensions_used"],
            "gpuInstanced": summary["gpuInstanced"], "errors": errors}


COMMAND_RUNNERS = {"survey": run_survey, "tune": run_tune, "export": run_export}


def run(options) -> dict:
    """Dispatches the parsed command."""
    return {"command": options.command, **COMMAND_RUNNERS[options.command](options)}


if __name__ == "__main__":
    tool_common.run_tool(TOOL_NAME, build_parser(), run)
