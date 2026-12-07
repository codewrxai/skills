"""
bt-atlas template mode (`--template`): give one material of any model a clean, hand-paintable UV layout — a paint
template — and move its existing textures onto it.

A model's own UVs are laid out for the texture artist who made them: left and right sides often share one mirrored
island (text painted there reads backwards on one side), and a single surface can be cut into dozens of small,
tilted islands. Liveries, team kits, markings and decals need the opposite: a few big upright panels a person can
paint in any image editor. This script makes that layout on the same geometry, in four stages, after a weld:

0. WELD. Importers such as glTF / GLB split vertices along every old UV seam and hard edge; each object's vertices
   are welded where they share a position, every corner keeping its UVs (checked byte for byte) and its shading
   normal, so the old islands do not come back as panel boundaries (``weld_seam_splits``).
1. SELECT. Every face of the material is classified as paint or trim. Paint is the outer skin a design changes:
   faces that can be seen from outside the model, that do not face down, that do not face in toward the mirror
   plane, and whose facing (the nearest of the six axis directions of the model's frame, smoothed over neighbours)
   is one of the paint facings. Optional `--skins` (existing skins of the same UVs) add evidence: a part (a
   vertex-connected shell) carries paint only when the skins disagree on at least half its area. The paint is cut
   as whole regions, never face by face: every face is labelled trim or a facing by minimising a crease-weighted
   Potts energy (each face pays for the label its evidence argues against, each boundary pays its length, cheaply
   only along creases), with each face's costs averaged with its mirror partner so both sides are cut alike. Small
   panels merge into their neighbours; slivers with no neighbour become trim.
2. LAY OUT. Each panel (one connected region of one facing within one part) becomes one island of a new UV map,
   flattened by the first clean method (no fold, no collapsed face, no self-overlap): its projection along its
   facing (kept when faces squashed below half their area are at most PLANAR_SQUASHED_SHARE of it), that
   projection relaxed by Minimize Stretch (curved panels keep their outline's shape), or a conformal unwrap
   relaxed the same way. Each island is scaled to its true area (one texel density everywhere), flipped back when
   mirrored (the right side is laid out as seen from the right, so text reads correctly), turned upright (the
   model's up to +V on side, front and rear panels; its front to +V on top and bottom panels), then turned at
   most STRAIGHTEN_LIMIT_DEGREES more so its longest straight outline lies exactly along U or V. A left / right
   pair whose panels cover mirrored surfaces is laid out as twins: the right panel reads its UVs off the left
   one's layout at its mirrored points (U negated), so both match in shape, box and area even when the two sides
   are triangulated differently. Pairs are packed side by side as one unit; units are packed by shape (not box),
   large ones in rows from the top, small ones in a strip along the bottom, with a gutter between islands, at the
   largest scale that fits.
3. SPLIT. Each object of the material becomes two: the object itself keeps only the paint faces, with the template
   as its FIRST UV map `PaintUV` (what exporters write as UV0) and the old map kept after it; `<object>_Trim` keeps
   every other face on its old UVs, with the material copy `<material>_Trim` (its name starts with the material's
   name, so a tint script matching that prefix still tints it). Vertex positions and shading normals are unchanged.
   Any other object that draws the material (left out by --parts, or with no paint face) keeps its old UVs and
   moves to `<material>_Trim` too (``keep_on_old_uvs``).
4. SHEETS AND RE-BAKE (system python3 with Pillow, numpy and scipy; run automatically). The labelled wire overlay,
   the paint mask, the island map, a blank grey sheet and an OpenRaster paint kit, and `--rebake` maps moved from
   the old UV map to the template texel by texel: each template texel's barycentrics give the same point of the
   same triangle on the old map, which is sampled bilinearly (colour and alpha alike). `--rebake-normal` maps are
   re-expressed from the old map's tangent frames to the template's. Every texel off the islands takes the colour
   of the nearest island texel, so gutters never bleed at any mip level.

Frame: Blender world space after import (+Z up). glTF / GLB models face -Y (the defaults `--front -y --up z`); FBX
files keep their authoring axes, so check with bt-atlas render_views.py and pass `--front` / `--up` (a negative
axis either way: `--front -x` or `--front=-x`). The model's right is front x up; its left is the opposite. Rigged
models are selected and laid out in their rest (bind) pose, as surface_map.py maps them; each armature's pose
setting is put back before saving. Bone display shapes an importer added (the glTF importer gives bones an
Icosphere that can enclose a small character) are deleted after import; a .blend keeps its own. Either way only
rendered meshes (not hidden from rendering, drawn solid or textured, not a bone shape) hide faces from the
visibility rays.

Outputs in <out-folder>:
  template.blend       the split model (paint objects on PaintUV, `<object>_Trim` objects on the old UVs)
  template.json        selection (per part: area, livery evidence; trim reasons; disputed trim), panels (name, part,
                       facing, side, partner, UV box, area, density, upright error, straight edge) and the sheet
                       (islands, fill, density spread, overlap texels, mirrored faces), checked against the targets
  template_data.npz    per template triangle: old and new UVs and both tangent frames (the re-bake's input)
  template_wire.png    transparent overlay: island outlines, panel names, an UP / FRONT arrow along +V, seam ticks
  template_mask.png    white on the paint islands, black elsewhere
  template_islands.png every island in its own colour, outlined, on black (the UV-layout image for the default mode)
  template_blank.png   neutral grey to paint on
  template_kit.ora     OpenRaster (GIMP, Krita, MyPaint): base (the first re-baked map, or the blank) under the wire
  rebaked/<name>       each --rebake / --rebake-normal map on the template, the source's size and channels

Usage (headless Blender; the flags matter: without --python-exit-code a failing script still exits 0):
  Blender --background --factory-startup --python-exit-code 1 --python paint_template.py -- \
      <model> <material> <out-folder> [--resolution 4096] [--gutter 16] [--parts <glob> ...] [--uv-map <name>] \
      [--front -y] [--up z] [--mirror-axis x|y|z|none] [--mirror-centre 0] [--paint-facings top,front,rear,left,right] \
      [--rays 64] [--skins <old-skin.png> ...] [--rebake <map.png> ...] [--rebake-normal <normal.png> ...] \
      [--islands 10-25] [--fill 0.55] [--spread 0.10] [--edge-degrees 3] [--python3 python3]
  <model> is .fbx, .glb, .gltf, .obj or .blend. Only the stages after the layout, again (python3):
  python3 paint_template.py finish <out-folder> [--rebake <map.png> ...] [--rebake-normal <normal.png> ...]
  The render proof (two renders of the same view, old model + old map against template model + re-baked map):
  python3 paint_template.py compare <old-render.png> <new-render.png> [--mean 2] [--block 10]
"""
import argparse
import colorsys
import fnmatch
import json
import math
import os
import re
import subprocess
import sys
import zipfile
from io import BytesIO

import numpy as np

try:
    import bmesh
    import bpy
    from mathutils import Vector
    from mathutils.bvhtree import BVHTree
    from mathutils.kdtree import KDTree
except ImportError:
    bpy = None  # the finish and compare stages run in the system python3

# ----------------------------------------------------------------------------------------------- names and frame

PAINT_UV = "PaintUV"
TRIM_SUFFIX = "_Trim"
OUTPUT_BLEND = "template.blend"
OUTPUT_REPORT = "template.json"
OUTPUT_DATA = "template_data.npz"
REBAKE_FOLDER = "rebaked"
FACINGS = ("top", "bottom", "front", "rear", "left", "right")
FACING_WORDS = {"top": "top", "bottom": "bottom", "front": "front", "rear": "rear", "left": "left side",
                "right": "right side"}
MIRRORED_FACING = {"left": "right", "right": "left"}
TOP_FACINGS = ("top", "bottom")
DEFAULT_PAINT_FACINGS = "top,front,rear,left,right"
TRIM = 0                                # label 0 is trim, label 1 + i is FACINGS[i]
MIRRORED_LABELS = np.array([TRIM] + [1 + FACINGS.index(MIRRORED_FACING.get(facing, facing)) for facing in FACINGS])

RENDERED_DISPLAY_TYPES = ("SOLID", "TEXTURED")  # meshes drawn as wire or bounds are guides, not surfaces

# ---------------------------------------------------------------------------------------------------- welding

WELD_SHARE = 1e-5                       # of an object's size: vertices this close are one (seam splits)
EXACT_WELD_SHARE = 1e-9                 # the fallback when that weld would drop a face with area
DEGENERATE_AREA_SHARE = 1e-10           # of the size squared: a face the weld may drop has no more area than this
SOURCE_CORNER_ATTRIBUTE = "paint_template_source_corner"

# ---------------------------------------------------------------------------------------------------- selection

SMOOTHING_PASSES = 8                    # facing smoothing: each face takes the facing it and its neighbours hold
SELF_WEIGHT = 0.5                       # most (neighbours weighted by shared edge length), this many times
DOWNWARD_COSINE = -0.7                  # a normal pointing down more steeply than this (44 degrees) faces down
DEFAULT_RAYS = 64                       # visibility directions spread over the sphere (Fibonacci lattice)
MINIMUM_VISIBLE_COSINE = 0.02           # a ray leaves on the face's outer side
SAMPLE_PULL = 0.5                       # rays start at the centre and halfway from it to each corner
RAY_OFFSET_SHARE = 1e-4                 # of the model's size: ray origins are lifted this far off the face
RAY_SELF_HITS = 3                       # a ray that hits its own face (non-planar polygon) steps past, this often
CENTRE_BAND_SHARE = 0.005               # of the model's size: faces this close to the mirror plane have no side
MIRROR_TOLERANCE_SHARE = 0.005          # of the model's size: a face's mirror partner lies this close
LIVERY_PART_SHARE = 0.5                 # with --skins: a part carries paint when they disagree on this share
SKIN_SAMPLE_SIZE = 512                  # skins are read at this size for the disagreement
DISAGREEMENT_DEVIATION = 0.06           # a face disagrees when the skins' colours spread more than this (0..1)
SAMPLE_WEIGHTS = np.array([(1 / 3, 1 / 3, 1 / 3), (0.6, 0.2, 0.2), (0.2, 0.6, 0.2), (0.2, 0.2, 0.6)])
# The labelling energy (areas in model units squared, lengths in model units):
#   trim:    TRIM_COST x area when the face is paint evidence (visible, not down, not inward, its part paints,
#            within EVIDENCE_COSINE of a paint facing);
#   facing:  FACING_COST x area x (1 - cos(normal, facing)), + EXPOSURE_COST x area when hidden / down / inward,
#            + UNAVAILABLE_COST when the facing is not a paint facing, its part carries none, or a side facing lies
#            on the far side of the mirror plane;
#   boundary between two labels: SMOOTHNESS_SHARE x model size x edge length x exp(-(dihedral / CREASE)^2).
TRIM_COST = 1.0
FACING_COST = 1.0
EXPOSURE_COST = 2.0
UNAVAILABLE_COST = 1e3
EVIDENCE_COSINE = 0.5
SMOOTHNESS_SHARE = 0.015
CREASE_DEGREES = 30.0
LABEL_SWEEPS = 12                       # iterated-conditional-modes sweeps over the faces (stops when stable)
MERGE_SHARE = 0.015                     # of the paint area: a smaller panel joins its longest-boundary neighbour
SLIVER_SHARE = 0.004                    # of the paint area: a smaller panel joins any neighbour, or becomes trim
MERGE_FACING_COSINE = math.cos(math.radians(85.0))  # a small panel joins only a neighbour facing within this
MERGE_ROUNDS = 20

# ------------------------------------------------------------------------------------------------------- layout

DEFAULT_RESOLUTION = 4096
GUTTER_AT_4096 = 16
MINIMUM_GUTTER = 2
RELAX_ITERATIONS = 100                  # Minimize Stretch iterations (relaxed and conformal layouts)
PLANAR_MINIMUM_RATIO = 0.5              # a face keeping less than this share of its area in a projection is squashed
PLANAR_SQUASHED_SHARE = 0.02            # a planar layout is kept when squashed faces are at most this share of area
FOLD_RATIO = 0.01                       # a face keeping less than this share of its area folds back or collapses
RELAX_START_BLEND = 0.1                 # the relaxed layout starts this share of the way from planar to conformal
SELF_OVERLAP_RASTER = 256               # an island is checked for overlapping itself on a raster of this size
STRAIGHTEN_LIMIT_DEGREES = 9.5          # an upright island turns at most this much to straighten an edge
RUN_TURN_DEGREES = 3.0                  # a straight outline run: each edge within this of the run's first edge
PACKING_RASTER = 1024
PACKING_ORDERS = ("area", "height", "width", "box")
SCALE_SEARCH_STEPS = 14
STRIP_SHARE = 0.02                      # of the paint area: smaller panels pack together in the bottom strip
EDGE_SAMPLE_PIXELS = 0.25
OVERLAP_RASTER = 2048
OVERLAP_EDGE_EPSILON = 1e-6
PAIR_DISTANCE_SHARE = 0.02              # of the model's size: mirrored panel centroids this close form a pair
PAIR_AREA_RATIO = 0.8                   # ... and the smaller panel has at least this share of the larger's area
TWIN_UNMATCHED_SHARE = 0.1              # a pair is laid out as twins when at most this share of either is unmatched
AXIS_OPTIONS = ("--front", "--up")      # options whose value can start with '-' ("--front -y")
AXIS_VALUE = re.compile(r"[+-]?[xyz]", re.IGNORECASE)
DEFAULT_TARGETS = {"islands": "10-25", "fill": 0.55, "spread": 0.10, "edgeDegrees": 3.0}

# ------------------------------------------------------------------------------------------- sheets and re-bake

FONT_CANDIDATES = ("/System/Library/Fonts/Supplemental/Arial Bold.ttf", "/Library/Fonts/Arial Bold.ttf",
                   "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf", "C:/Windows/Fonts/arialbd.ttf")
OUTLINE_COLOUR = (15, 15, 20, 255)
LABEL_COLOUR = (255, 255, 255, 255)
LABEL_STROKE = (10, 10, 14, 255)
ARROW_COLOUR = (230, 40, 40, 255)
TICK_COLOUR = (255, 165, 0, 255)
NEUTRAL_GREY = (128, 128, 128)
LABEL_LINE_CHARACTERS = 16
LARGEST_LABEL_SHARE = 1 / 32            # of the sheet: label font size limits
SMALLEST_LABEL_SHARE = 1 / 160
OUTLINE_SHARE = 1 / 1024                # of the sheet: line widths
TICK_SHARE = 1 / 230
DISTANCE_RASTER = 1024                  # label placement works on a raster of this size
RIDGE_SHARE = 0.9                       # labels sit where the island is at least this share of its deepest
GOLDEN_RATIO_STEP = 0.618034            # hue step between island colours (neighbours never look alike)
ORA_MIMETYPE = "image/openraster"
THUMBNAIL_PIXELS = 256
EDGE_SLACK = 1e-6
NORMAL_BATCH = 1 << 18
DEFAULT_MEAN_LIMIT = 2.0                # render proof: mean channel difference over the model's pixels (0..255)
DEFAULT_BLOCK_LIMIT = 10.0              # ... and the worst BLOCK_PIXELS x BLOCK_PIXELS block mean
BLOCK_PIXELS = 16
BACKGROUND_TOLERANCE = 6


# =============================================================================================== shared helpers

def union_find_components(count, pairs):
    """Connected components of `count` items linked by (N, 2) index pairs: (count,) component ids, 0.."""
    parents = list(range(count))

    def root(item):
        """The item's component root, compressing the path."""
        while parents[item] != item:
            parents[item] = parents[parents[item]]
            item = parents[item]
        return item

    for first, second in np.asarray(pairs, dtype=np.int64).reshape(-1, 2).tolist():
        first_root, second_root = root(first), root(second)
        if first_root != second_root:
            parents[max(first_root, second_root)] = min(first_root, second_root)
    roots = np.array([root(item) for item in range(count)], dtype=np.int64)
    return np.unique(roots, return_inverse=True)[1]


def axis_deviation(angle):
    """How far (degrees, signed, -45..45) an angle is from the nearest of the U and V axes."""
    return (angle + 45.0) % 90.0 - 45.0


def points_in_triangle(points, triangle):
    """True for 2D points strictly inside a triangle (either winding)."""
    sides = []
    for i in range(3):
        start, end = triangle[i], triangle[(i + 1) % 3]
        edge = end - start
        sides.append(edge[0] * (points[:, 1] - start[1]) - edge[1] * (points[:, 0] - start[0]))
    sides = np.stack(sides, axis=1)
    return np.all(sides > OVERLAP_EDGE_EPSILON, axis=1) | np.all(sides < -OVERLAP_EDGE_EPSILON, axis=1)


def default_gutter(resolution):
    """The gutter in sheet pixels: 16 at 4096, scaled with the resolution, never under MINIMUM_GUTTER."""
    return max(MINIMUM_GUTTER, int(round(GUTTER_AT_4096 * resolution / DEFAULT_RESOLUTION)))


# ================================================================================================ the frame

class ModelFrame:
    """The model's six facing directions and its mirror plane, in Blender world space."""

    def __init__(self, front, up, mirror_axis, mirror_centre, bounds):
        """
        :param front: Axis string the model's front faces ("-y").
        :param up: Axis string of the model's up ("z").
        :param mirror_axis: "x", "y", "z", "none", or None for the axis of the model's right.
        :param mirror_centre: Coordinate of the mirror plane along its axis.
        :param bounds: (2, 3) world bounds of the faces laid out.
        """
        self.front = axis_vector(front)
        self.up = axis_vector(up)
        if abs(float(self.front @ self.up)) > 1e-6:
            raise SystemExit("paint_template.py: --front and --up must be perpendicular axes")
        self.right = np.cross(self.front, self.up)
        self.vectors = np.array([self.up, -self.up, self.front, -self.front, -self.right, self.right])
        if mirror_axis is None:
            mirror_axis = "xyz"[int(np.argmax(np.abs(self.right)))]
        self.mirror_axis = None if mirror_axis == "none" else "xyz".index(mirror_axis)
        self.mirror_centre = mirror_centre
        self.size = float(np.linalg.norm(bounds[1] - bounds[0]))
        self.left = -self.right

    def facing_vector(self, facing):
        """The unit vector of a facing name."""
        return self.vectors[FACINGS.index(facing)]

    def reflect(self, points):
        """Points reflected across the mirror plane."""
        reflected = np.array(points, dtype=float, copy=True)
        reflected[..., self.mirror_axis] = 2.0 * self.mirror_centre - reflected[..., self.mirror_axis]
        return reflected

    def side_of(self, point):
        """Which half of the model a point lies in: "left", "right" or "centre" (within the centre band)."""
        if self.mirror_axis is None:
            return "centre"
        offset = float((np.asarray(point) - self.mirror_point()) @ self.left)
        band = CENTRE_BAND_SHARE * self.size
        return "left" if offset > band else "right" if offset < -band else "centre"

    def mirror_point(self):
        """A point on the mirror plane."""
        point = np.zeros(3)
        point[self.mirror_axis] = self.mirror_centre
        return point


def axis_vector(text):
    """A signed axis string ("-y", "z", "+x") as a unit vector."""
    sign = -1.0 if text.startswith("-") else 1.0
    letter = text.lstrip("+-").lower()
    if letter not in ("x", "y", "z"):
        raise SystemExit(f"paint_template.py: {text!r} is not an axis (x, y, z with an optional sign)")
    vector = np.zeros(3)
    vector["xyz".index(letter)] = sign
    return vector


# =============================================================================================== mesh data

class MeshData:
    """One mesh object's polygons in world space, as arrays."""

    def __init__(self, obj, face_offset=0):
        """
        :param obj: A mesh object.
        :param face_offset: Global index of its first face (faces of several objects are numbered together).
        """
        mesh = obj.data
        self.obj = obj
        self.face_offset = face_offset
        self.face_count = len(mesh.polygons)
        local = np.empty(len(mesh.vertices) * 3)
        mesh.vertices.foreach_get("co", local)
        matrix = np.array(obj.matrix_world)
        self.positions = local.reshape(-1, 3) @ matrix[:3, :3].T + matrix[:3, 3]
        self.loop_vertices = foreach_integers(mesh.loops, "vertex_index", len(mesh.loops))
        self.loop_edges = foreach_integers(mesh.loops, "edge_index", len(mesh.loops))
        self.loop_starts = foreach_integers(mesh.polygons, "loop_start", self.face_count)
        self.loop_totals = foreach_integers(mesh.polygons, "loop_total", self.face_count)
        self.loop_faces = np.repeat(np.arange(self.face_count), self.loop_totals)
        self.materials = foreach_integers(mesh.polygons, "material_index", self.face_count)
        self.measure_faces()

    def measure_faces(self):
        """Unit normals (Newell's method, so mirrored transforms stay outward), centres and areas of every face."""
        corners = self.positions[self.loop_vertices]
        following = corners[self.next_loops()]
        newell = np.zeros((self.face_count, 3))
        np.add.at(newell, self.loop_faces, np.cross(corners, following))
        lengths = np.linalg.norm(newell, axis=1)
        self.areas = 0.5 * lengths
        self.normals = newell / np.maximum(lengths, 1e-20)[:, None]
        sums = np.zeros((self.face_count, 3))
        np.add.at(sums, self.loop_faces, corners)
        self.centres = sums / self.loop_totals[:, None]

    def next_loops(self):
        """(L,) the next loop of every loop around its face."""
        offsets = np.arange(len(self.loop_faces)) - self.loop_starts[self.loop_faces]
        return self.loop_starts[self.loop_faces] + (offsets + 1) % self.loop_totals[self.loop_faces]

    def face_corners(self, face):
        """Vertex indices of a face's corners, in order."""
        start = self.loop_starts[face]
        return self.loop_vertices[start:start + self.loop_totals[face]]

    def adjacency(self):
        """
        Faces sharing a manifold edge: ((N, 2) face pairs, (N,) edge lengths, (N,) dihedral angles in degrees),
        local face indices.
        """
        order = np.argsort(self.loop_edges, kind="stable")
        edges, faces = self.loop_edges[order], self.loop_faces[order]
        firsts = np.nonzero(np.r_[True, edges[1:] != edges[:-1]])[0]
        counts = np.diff(np.r_[firsts, len(edges)])
        manifold = firsts[counts == 2]
        pairs = np.stack((faces[manifold], faces[manifold + 1]), axis=1)
        pairs = pairs[pairs[:, 0] != pairs[:, 1]]
        edge_vertices = foreach_integers(self.obj.data.edges, "vertices", len(self.obj.data.edges) * 2).reshape(-1, 2)
        edge_ids = edges[manifold][faces[manifold] != faces[manifold + 1]]
        ends = self.positions[edge_vertices[edge_ids]]
        lengths = np.linalg.norm(ends[:, 1] - ends[:, 0], axis=1)
        cosines = np.clip(np.einsum("ij,ij->i", self.normals[pairs[:, 0]], self.normals[pairs[:, 1]]), -1.0, 1.0)
        return pairs, lengths, np.degrees(np.arccos(cosines))

    def vertex_shells(self):
        """(F,) the vertex-connected shell of every face, numbered 0.. by descending area."""
        first_corner = self.loop_vertices[self.loop_starts]
        links = np.stack((np.repeat(first_corner, self.loop_totals), self.loop_vertices), axis=1)
        vertex_component = union_find_components(len(self.positions), links)
        shells = np.unique(vertex_component[first_corner], return_inverse=True)[1]
        areas = np.bincount(shells, weights=self.areas)
        rank = np.empty(len(areas), dtype=np.int64)
        rank[np.argsort(-areas, kind="stable")] = np.arange(len(areas))
        return rank[shells]


def foreach_integers(collection, attribute, count):
    """An integer attribute of a Blender collection as an array."""
    values = np.empty(count, dtype=np.int32)
    collection.foreach_get(attribute, values)
    return values.astype(np.int64)


# ============================================================================================== model loading

def import_model(path):
    """Opens or imports the model into an empty scene."""
    path = os.path.abspath(path)
    extension = os.path.splitext(path)[1].lower()
    if extension == ".blend":
        bpy.ops.wm.open_mainfile(filepath=path)
        return
    bpy.ops.wm.read_factory_settings(use_empty=True)
    importers = {".fbx": bpy.ops.import_scene.fbx, ".glb": bpy.ops.import_scene.gltf,
                 ".gltf": bpy.ops.import_scene.gltf, ".obj": bpy.ops.wm.obj_import}
    if extension not in importers:
        raise SystemExit(f"paint_template.py: cannot open {extension} files (fbx, glb, gltf, obj, blend)")
    importers[extension](filepath=path)


def bone_shapes():
    """Every object an armature of the scene uses as a bone display shape."""
    return {bone.custom_shape for obj in bpy.context.scene.objects if obj.type == "ARMATURE"
            for bone in obj.pose.bones if bone.custom_shape is not None}


def remove_bone_shapes(model_path):
    """
    Deletes the bone display shapes an importer added (the glTF importer gives bones an Icosphere): they are not
    part of the model and would export as a stray mesh. A .blend keeps its artist's shapes; they hide nothing
    either way (is_occluder). Returns the names deleted.
    """
    if os.path.splitext(model_path)[1].lower() == ".blend":
        return []
    shapes = bone_shapes()
    names = sorted(shape.name for shape in shapes)
    for shape in shapes:
        bpy.data.objects.remove(shape)
    return names


def set_rest_pose():
    """
    Puts every armature in its rest (bind) pose, as surface_map.py maps rigged models by default; returns
    {armature: its pose setting} to restore before saving. The layout itself reads each mesh's stored (rest) shape.
    """
    settings = {}
    for obj in bpy.context.scene.objects:
        if obj.type == "ARMATURE":
            settings[obj.name] = obj.data.pose_position
            obj.data.pose_position = "REST"
    bpy.context.view_layer.update()
    return settings


def restore_poses(settings):
    """Gives every armature back the pose setting it was imported with."""
    for name, pose_position in settings.items():
        bpy.data.objects[name].data.pose_position = pose_position


def material_objects(material_name, part_globs):
    """The mesh objects that draw the material, filtered by the --parts globs; each with its own mesh data."""
    objects = []
    for obj in bpy.context.scene.objects:
        if obj.type != "MESH" or material_name not in [slot.name for slot in obj.material_slots]:
            continue
        if part_globs and not any(fnmatch.fnmatch(obj.name, pattern) for pattern in part_globs):
            continue
        if obj.data.users > 1:
            obj.data = obj.data.copy()
        objects.append(obj)
    if not objects:
        materials = sorted(material.name for material in bpy.data.materials)
        raise SystemExit(f"paint_template.py: no mesh draws {material_name!r}; materials: {materials}")
    return objects


def material_slot_indices(obj, material_name):
    """The slot indices of an object that hold the material."""
    return [index for index, slot in enumerate(obj.material_slots) if slot.name == material_name]


def old_uv_name(obj, requested):
    """The UV map the textures use today: --uv-map, else the object's active render map."""
    layers = obj.data.uv_layers
    if requested:
        if requested not in layers:
            raise SystemExit(f"paint_template.py: {obj.name} has no UV map {requested!r}")
        return requested
    active = next((layer for layer in layers if layer.active_render), None) or layers.active
    if active is None:
        raise SystemExit(f"paint_template.py: {obj.name} has no UV map")
    return active.name


def corner_positions(mesh_data):
    """(L, 3) the world position of every face corner of a MeshData."""
    return mesh_data.positions[mesh_data.loop_vertices]


def uv_layer_values(obj):
    """Every UV map of an object: {name: (L, 2) values}."""
    return {layer.name: loop_uvs(obj, layer.name) for layer in obj.data.uv_layers}


def weld_seam_splits(obj):
    """
    Welds vertices that share a position. Importers such as glTF / GLB and some OBJ split them along every UV seam
    and hard edge, and panels, parts and the unwrap must see one connected surface, not the old UV islands.

    Every corner is tagged with its source corner first, so after the weld each corner's UVs are proved equal to its
    source's (byte for byte) and its source's shading normal is set back as a custom normal. The weld may drop faces
    that collapse (zero-area triangles whose corners coincide); any dropped face with area is refused. Tries
    WELD_SHARE of the object's size, then an exact weld, and keeps the mesh unwelded when neither is clean.
    Returns {verticesBefore, verticesAfter, droppedDegenerateFaces, maxCornerShift}.
    """
    source = MeshData(obj)
    source_normals = corner_normals(obj.data)
    source_uvs = uv_layer_values(obj)
    source_positions = corner_positions(source)
    size = float(np.linalg.norm(source.positions.max(axis=0) - source.positions.min(axis=0)))
    report = {"verticesBefore": len(obj.data.vertices), "verticesAfter": len(obj.data.vertices),
              "droppedDegenerateFaces": 0, "maxCornerShift": 0.0}
    local_size = size / max(max(abs(scale) for scale in obj.matrix_world.to_scale()), 1e-20)
    original = obj.data.copy()
    for distance in (WELD_SHARE * local_size, EXACT_WELD_SHARE * local_size):
        sources = welded_corner_sources(obj, distance)
        dropped = np.setdiff1d(np.arange(source.face_count), source.loop_faces[sources])
        uvs_kept = all(np.array_equal(values[sources], loop_uvs(obj, name)) for name, values in source_uvs.items())
        if uvs_kept and np.all(source.areas[dropped] <= DEGENERATE_AREA_SHARE * size * size):
            obj.data.normals_split_custom_set(source_normals[sources].tolist())
            shift = np.abs(corner_positions(MeshData(obj)) - source_positions[sources]).max()
            report.update(verticesAfter=len(obj.data.vertices), droppedDegenerateFaces=int(len(dropped)),
                          maxCornerShift=float(shift))
            bpy.data.meshes.remove(original)
            return report
        welded = obj.data
        obj.data = original.copy()
        bpy.data.meshes.remove(welded)
    bpy.data.meshes.remove(original)
    print(f"paint_template.py: {obj.name} kept unwelded (a weld would drop a face with area or change a UV)")
    return report


def welded_corner_sources(obj, distance):
    """Welds the object's vertices within a distance; returns (L,) the source corner of every corner after it."""
    mesh = obj.data
    tag = mesh.attributes.new(SOURCE_CORNER_ATTRIBUTE, "INT", "CORNER")
    tag.data.foreach_set("value", np.arange(len(mesh.loops), dtype=np.int32))
    edit = bmesh.new()
    edit.from_mesh(mesh)
    bmesh.ops.remove_doubles(edit, verts=edit.verts[:], dist=distance)
    edit.to_mesh(mesh)
    edit.free()
    sources = foreach_integers(mesh.attributes[SOURCE_CORNER_ATTRIBUTE].data, "value", len(mesh.loops))
    mesh.attributes.remove(mesh.attributes[SOURCE_CORNER_ATTRIBUTE])
    return sources


# ================================================================================================= selection

class FaceTable:
    """Every face of the material's objects, numbered together, with the per-face facts the selection uses."""

    def __init__(self, objects, material_name, frame_options):
        """
        :param objects: The mesh objects drawing the material.
        :param material_name: The material.
        :param frame_options: Parsed arguments (front, up, mirror_axis, mirror_centre).
        """
        self.meshes, offset = [], 0
        for obj in objects:
            self.meshes.append(MeshData(obj, offset))
            offset += self.meshes[-1].face_count
        self.count = offset
        self.normals = np.concatenate([mesh.normals for mesh in self.meshes])
        self.centres = np.concatenate([mesh.centres for mesh in self.meshes])
        self.areas = np.concatenate([mesh.areas for mesh in self.meshes])
        self.in_material = np.concatenate([np.isin(mesh.materials, material_slot_indices(mesh.obj, material_name))
                                           for mesh in self.meshes])
        selected = self.centres[self.in_material]
        bounds = np.stack((selected.min(axis=0), selected.max(axis=0)))
        self.frame = ModelFrame(frame_options.front, frame_options.up, frame_options.mirror_axis,
                                frame_options.mirror_centre, bounds)
        self.pairs, self.edge_lengths, self.dihedrals = self.joined_adjacency()
        self.parts, self.part_names = self.named_parts()

    def joined_adjacency(self):
        """Face pairs across shared edges of faces in the material, global indices (pairs, lengths, dihedrals)."""
        pairs, lengths, dihedrals = [], [], []
        for mesh in self.meshes:
            mesh_pairs, mesh_lengths, mesh_dihedrals = mesh.adjacency()
            pairs.append(mesh_pairs + mesh.face_offset)
            lengths.append(mesh_lengths)
            dihedrals.append(mesh_dihedrals)
        pairs, lengths, dihedrals = np.concatenate(pairs), np.concatenate(lengths), np.concatenate(dihedrals)
        inside = self.in_material[pairs[:, 0]] & self.in_material[pairs[:, 1]]
        return pairs[inside], lengths[inside], dihedrals[inside]

    def named_parts(self):
        """(F,) every face's part (a vertex-connected shell of one object) and the parts' names."""
        parts, names = np.zeros(self.count, dtype=np.int64), []
        for mesh in self.meshes:
            shells = mesh.vertex_shells()
            in_material = self.in_material[mesh.face_offset:mesh.face_offset + mesh.face_count]
            used = np.unique(shells[in_material])
            for ordinal, shell in enumerate(used, start=1):
                parts[mesh.face_offset:mesh.face_offset + mesh.face_count][shells == shell] = len(names)
                names.append(mesh.obj.name if len(used) == 1 else f"{mesh.obj.name} part {ordinal}")
        return parts, names


def nearest_facings(table):
    """(F,) index into FACINGS of the axis direction nearest each face's normal."""
    return np.argmax(table.normals @ table.frame.vectors.T, axis=1)


def smoothed_facings(table):
    """
    Each face's facing: the nearest axis direction, then smoothed SMOOTHING_PASSES times (a face takes the facing it
    and its neighbours, weighted by shared edge length, hold most).
    """
    votes = np.zeros((table.count, len(FACINGS)))
    votes[np.arange(table.count), nearest_facings(table)] = 1.0
    first, second = table.pairs[:, 0], table.pairs[:, 1]
    weights = table.edge_lengths[:, None]
    for _ in range(SMOOTHING_PASSES):
        gathered = np.zeros_like(votes)
        np.add.at(gathered, first, votes[second] * weights)
        np.add.at(gathered, second, votes[first] * weights)
        totals = np.maximum(gathered.sum(axis=1, keepdims=True), 1e-20)
        blended = SELF_WEIGHT * votes + (1.0 - SELF_WEIGHT) * gathered / totals
        votes = np.zeros_like(votes)
        votes[np.arange(table.count), np.argmax(blended, axis=1)] = 1.0
    return np.argmax(votes, axis=1)


def ray_directions(count):
    """Unit directions spread evenly over the sphere (a Fibonacci lattice)."""
    steps = np.arange(count) + 0.5
    polar = np.arccos(1.0 - 2.0 * steps / count)
    azimuth = math.pi * (1.0 + math.sqrt(5.0)) * steps
    return np.stack((np.cos(azimuth) * np.sin(polar), np.sin(azimuth) * np.sin(polar), np.cos(polar)), axis=1)


def is_occluder(obj, guides):
    """
    True for a mesh that shows when the model renders: not hidden from rendering, drawn solid or textured, with
    faces, and not one of the guides (bone display shapes). Helper meshes (bounds, wire guides, hidden proxies)
    hide nothing.
    """
    has_faces = obj.type == "MESH" and len(obj.data.polygons) > 0
    rendered = not obj.hide_render and obj.display_type in RENDERED_DISPLAY_TYPES
    return has_faces and rendered and obj not in guides


def scene_bvh(table):
    """
    A BVH of every rendered mesh of the model, world space, the table's faces first (so a hit polygon index below
    table.count is that face); and (P,) the name of the object each polygon belongs to.
    """
    vertices, polygons, owners = [], [], []
    listed = {mesh.obj.name for mesh in table.meshes}
    guides = bone_shapes()
    others = [MeshData(obj) for obj in bpy.context.scene.objects
              if is_occluder(obj, guides) and obj.name not in listed]
    for mesh in table.meshes + others:
        offset = len(vertices)
        vertices += [Vector(position) for position in mesh.positions]
        polygons += [[int(vertex) + offset for vertex in mesh.face_corners(face)] for face in range(mesh.face_count)]
        owners += [mesh.obj.name] * mesh.face_count
    return BVHTree.FromPolygons(vertices, polygons), owners


def ray_escapes(bvh, origin, direction, own_face, step):
    """
    Where a ray from a face goes: (True, None) when it leaves the model without hitting anything but the face it
    started from, else (False, the polygon index it hit).
    """
    for _ in range(RAY_SELF_HITS + 1):
        location, _, index, _ = bvh.ray_cast(origin, direction)
        if location is None:
            return True, None
        if index != own_face:
            return False, index
        origin = location + direction * step
    return False, own_face


def visible_faces(table, ray_count):
    """
    True for every face of the material from which a ray escapes the model: from its centre or halfway to a corner,
    along any of `ray_count` directions on its outer side (tried nearest the normal first, so most stop early).
    Also returns {object name: hidden faces whose first ray (along the normal) it blocks}, to explain a model whose
    faces all come out hidden.
    """
    bvh, owners = scene_bvh(table)
    directions = ray_directions(ray_count)
    lift = RAY_OFFSET_SHARE * table.frame.size
    visible = np.zeros(table.count, dtype=bool)
    blockers = {}
    for mesh in table.meshes:
        for face in range(mesh.face_count):
            index = mesh.face_offset + face
            if not table.in_material[index]:
                continue
            normal = table.normals[index]
            cosines = directions @ normal
            outward = directions[np.argsort(-cosines)][np.sort(cosines)[::-1] >= MINIMUM_VISIBLE_COSINE]
            centre = table.centres[index]
            corners = mesh.positions[mesh.face_corners(face)]
            origins = np.vstack((centre, centre + SAMPLE_PULL * (corners - centre))) + normal * lift
            first_blocker = None
            for direction, origin in ((direction, origin) for direction in outward for origin in origins):
                escaped, hit = ray_escapes(bvh, Vector(origin), Vector(direction), index, lift)
                if escaped:
                    visible[index] = True
                    break
                first_blocker = owners[hit] if first_blocker is None else first_blocker
            if not visible[index] and first_blocker is not None:
                blockers[first_blocker] = blockers.get(first_blocker, 0) + 1
    return visible, blockers


def inward_faces(table, facings):
    """True for side-facing faces that face toward the mirror plane from their own half (inner walls)."""
    if table.frame.mirror_axis is None:
        return np.zeros(table.count, dtype=bool)
    inward = np.zeros(table.count, dtype=bool)
    for facing, opposite_side in (("left", "right"), ("right", "left")):
        on_opposite = np.array([table.frame.side_of(centre) == opposite_side for centre in table.centres])
        inward |= (facings == FACINGS.index(facing)) & on_opposite
    return inward


def mirror_partners(table):
    """Each face's mirror partner (the face nearest its reflected centre, within tolerance), or -1."""
    partners = np.full(table.count, -1)
    if table.frame.mirror_axis is None:
        return partners
    tree = KDTree(table.count)
    for face, centre in enumerate(table.centres):
        tree.insert(Vector(centre), face)
    tree.balance()
    tolerance = MIRROR_TOLERANCE_SHARE * table.frame.size
    for face, reflected in enumerate(table.frame.reflect(table.centres)):
        _, partner, distance = tree.find(Vector(reflected))
        if distance <= tolerance and table.in_material[partner]:
            partners[face] = partner
    return partners


# ------------------------------------------------------------------------------------- skins (livery evidence)

def load_skin_pixels(paths):
    """The skins as (S, H, W, 3) float arrays at SKIN_SAMPLE_SIZE, read with Blender's image API (row 0 = v 0)."""
    skins = []
    for path in paths:
        image = bpy.data.images.load(os.path.abspath(path), check_existing=False)
        image.scale(SKIN_SAMPLE_SIZE, SKIN_SAMPLE_SIZE)
        pixels = np.empty(SKIN_SAMPLE_SIZE * SKIN_SAMPLE_SIZE * 4, dtype=np.float32)
        image.pixels.foreach_get(pixels)
        skins.append(pixels.reshape(SKIN_SAMPLE_SIZE, SKIN_SAMPLE_SIZE, 4)[..., :3])
        bpy.data.images.remove(image)
    return np.stack(skins)


def face_disagreement(table, skin_paths, uv_names):
    """
    (F,) True where the skins disagree: the spread of their colours, at four points of each triangle of the face on
    the old UV map, is above DISAGREEMENT_DEVIATION at any of them. None without skins.
    """
    if not skin_paths:
        return None
    skins = load_skin_pixels(skin_paths)
    disagrees = np.zeros(table.count, dtype=bool)
    for mesh in table.meshes:
        uvs = loop_uvs(mesh.obj, uv_names[mesh.obj.name])
        mesh.obj.data.calc_loop_triangles()
        for triangle in mesh.obj.data.loop_triangles:
            corners = uvs[list(triangle.loops)]
            points = SAMPLE_WEIGHTS @ corners
            columns = np.clip((points[:, 0] % 1.0 * SKIN_SAMPLE_SIZE).astype(int), 0, SKIN_SAMPLE_SIZE - 1)
            rows = np.clip((points[:, 1] % 1.0 * SKIN_SAMPLE_SIZE).astype(int), 0, SKIN_SAMPLE_SIZE - 1)
            spread = skins[:, rows, columns].std(axis=0).mean(axis=1)
            if np.any(spread > DISAGREEMENT_DEVIATION):
                disagrees[mesh.face_offset + triangle.polygon_index] = True
    return disagrees


def livery_parts(table, disagreement):
    """(P,) True for parts that carry paint, and (P,) the disagreeing share of each part's area (None)."""
    part_count = len(table.part_names)
    if disagreement is None:
        return np.ones(part_count, dtype=bool), None
    in_material = table.in_material
    total = np.bincount(table.parts[in_material], weights=table.areas[in_material], minlength=part_count)
    disagreeing_faces = in_material & disagreement
    disagreeing = np.bincount(table.parts[disagreeing_faces], weights=table.areas[disagreeing_faces],
                              minlength=part_count)
    share = disagreeing / np.maximum(total, 1e-20)
    return share >= LIVERY_PART_SHARE, share


# ------------------------------------------------------------------------------------------- the labelling

class PaintSelection:
    """The paint / trim labelling of every face of the material, and the panels it makes."""

    def __init__(self, table, arguments, uv_names):
        """
        :param table: The FaceTable.
        :param arguments: Parsed arguments (paint_facings, rays, skins).
        :param uv_names: Each object's old UV map name.
        """
        self.table = table
        self.paint_facings = [facing.strip() for facing in arguments.paint_facings.split(",") if facing.strip()]
        unknown = set(self.paint_facings) - set(FACINGS)
        if unknown:
            raise SystemExit(f"paint_template.py: unknown --paint-facings {sorted(unknown)}; use {FACINGS}")
        self.facings = smoothed_facings(table)
        self.visible, self.blockers = visible_faces(table, arguments.rays)
        self.down = table.normals @ table.frame.up < DOWNWARD_COSINE
        self.inward = inward_faces(table, self.facings)
        self.disagreement = face_disagreement(table, arguments.skins, uv_names)
        self.part_paints, self.part_shares = livery_parts(table, self.disagreement)
        self.partners = mirror_partners(table)
        self.labels = self.cut()
        self.panels = self.panelize()

    def evidence(self):
        """(F,) True for faces that argue for paint: visible, not down, not inward, a paint part, near a facing."""
        paint_vectors = np.array([self.table.frame.facing_vector(facing) for facing in self.paint_facings])
        near_facing = (self.table.normals @ paint_vectors.T).max(axis=1) >= EVIDENCE_COSINE
        return self.table.in_material & self.visible & ~self.down & ~self.inward & \
            self.part_paints[self.table.parts] & near_facing

    def unary_costs(self):
        """(F, 1 + 6) the labelling energy's per-face costs, averaged with each face's mirror partner."""
        table = self.table
        areas = table.areas[:, None]
        cosines = table.normals @ table.frame.vectors.T
        exposed = (~self.visible | self.down | self.inward)[:, None]
        facing_costs = FACING_COST * areas * (1.0 - cosines) + EXPOSURE_COST * areas * exposed
        for index, facing in enumerate(FACINGS):
            unavailable = (facing not in self.paint_facings) | ~self.part_paints[table.parts]
            if facing in MIRRORED_FACING:
                unavailable = unavailable | np.array([table.frame.side_of(centre) == MIRRORED_FACING[facing]
                                                      for centre in table.centres])
            facing_costs[:, index] += UNAVAILABLE_COST * unavailable
        trim_costs = TRIM_COST * table.areas * self.evidence()
        costs = np.concatenate((trim_costs[:, None], facing_costs), axis=1)
        costs[~table.in_material] = 0.0
        return self.mirror_averaged(costs)

    def mirror_averaged(self, costs):
        """Costs averaged with each face's mirror partner's (its left and right labels swapped)."""
        partners = self.partners
        averaged = costs.copy()
        paired = partners >= 0
        averaged[paired] = 0.5 * (costs[paired] + costs[partners[paired]][:, MIRRORED_LABELS])
        return averaged

    def boundary_weights(self):
        """Per face pair: what a label boundary across it costs (length, cheap across creases)."""
        crease = np.exp(-(self.table.dihedrals / CREASE_DEGREES) ** 2)
        return SMOOTHNESS_SHARE * self.table.frame.size * self.table.edge_lengths * crease

    def cut(self):
        """
        Labels every face of the material trim or a facing by minimising the labelling energy with iterated
        conditional modes (each face in turn takes the label that costs least given its neighbours' labels), from
        the per-face best labels, until no face changes or LABEL_SWEEPS sweeps. A face and its mirror partner
        change together (the partner to the mirrored label), so the cut stays symmetric where the mesh is.
        """
        unary = self.unary_costs()
        labels = np.argmin(unary, axis=1)
        labels[~self.table.in_material] = TRIM
        neighbours = self.neighbour_lists(self.boundary_weights())

        def label_totals(face):
            """What each label costs the face given its neighbours' current labels."""
            others, weights = neighbours[face]
            return unary[face] + weights.sum() - np.bincount(labels[others], weights=weights,
                                                              minlength=unary.shape[1])

        for _ in range(LABEL_SWEEPS):
            changed = 0
            for face in np.nonzero(self.table.in_material)[0]:
                partner = self.mutual_partner(face)
                if partner is not None and partner < face:
                    continue
                totals = label_totals(face)
                if partner is not None:
                    totals = totals + label_totals(partner)[MIRRORED_LABELS]
                best = int(np.argmin(totals))
                if best != labels[face] and totals[best] < totals[labels[face]] - 1e-12:
                    labels[face] = best
                    if partner is not None:
                        labels[partner] = MIRRORED_LABELS[best]
                    changed += 1
            if changed == 0:
                break
        return labels

    def mutual_partner(self, face):
        """The face's mirror partner when each is the other's (and not itself), else None."""
        partner = int(self.partners[face])
        if partner < 0 or partner == face or self.partners[partner] != face:
            return None
        return partner

    def neighbour_lists(self, weights):
        """Per face: (neighbour faces, boundary weights)."""
        lists = [([], []) for _ in range(self.table.count)]
        for (first, second), weight in zip(self.table.pairs.tolist(), weights.tolist()):
            lists[first][0].append(second)
            lists[first][1].append(weight)
            lists[second][0].append(first)
            lists[second][1].append(weight)
        return [(np.array(others, dtype=np.int64), np.array(face_weights)) for others, face_weights in lists]

    def panelize(self):
        """
        (F,) every face's panel (-1 for trim): connected regions of one label within one part, small ones merged
        into their longest-boundary neighbour (MERGE_SHARE, SLIVER_SHARE), round after round until none merges.
        """
        for _ in range(MERGE_ROUNDS):
            if not self.merge_small_panels(self.regions()):
                break
        return self.regions()

    def regions(self):
        """(F,) connected regions of equal non-trim labels within one part, numbered 0.. (-1 for trim)."""
        table = self.table
        first, second = table.pairs[:, 0], table.pairs[:, 1]
        same = (self.labels[first] == self.labels[second]) & (table.parts[first] == table.parts[second]) & \
            (self.labels[first] != TRIM)
        components = union_find_components(table.count, table.pairs[same])
        paint = self.labels != TRIM
        panels = np.full(table.count, -1)
        panels[paint] = np.unique(components[paint], return_inverse=True)[1]
        return panels

    def merge_small_panels(self, panels):
        """
        One merge round, smallest panel first: each panel under MERGE_SHARE of the paint area takes the label of
        its best neighbour (``best_neighbour``); a sliver with no neighbour becomes trim. A panel that changed or
        took one in this round waits for the next (its region is recomputed first). True when any panel changed.
        """
        table = self.table
        paint = panels >= 0
        if not paint.any():
            return False
        areas = np.bincount(panels[paint], weights=table.areas[paint])
        total = areas.sum()
        touched = set()
        for panel in np.argsort(areas).tolist():
            if areas[panel] >= MERGE_SHARE * total:
                break
            if panel in touched:
                continue
            is_sliver = areas[panel] < SLIVER_SHARE * total
            neighbour = self.best_neighbour(panels, panel, is_sliver)
            if neighbour is not None and neighbour not in touched:
                self.labels[panels == panel] = self.labels[panels == neighbour][0]
                touched.update((panel, neighbour))
            elif neighbour is None and is_sliver:
                self.labels[panels == panel] = TRIM
                touched.add(panel)
        return bool(touched)

    def best_neighbour(self, panels, panel, any_facing):
        """
        The panel of the same part sharing the longest boundary with `panel` whose mean normal lies within
        MERGE_FACING_COSINE of its own (any facing when `any_facing`), or None.
        """
        table = self.table
        first, second = panels[table.pairs[:, 0]], panels[table.pairs[:, 1]]
        touching = ((first == panel) & (second >= 0) & (second != panel)) | \
            ((second == panel) & (first >= 0) & (first != panel))
        if not touching.any():
            return None
        others = np.where(first[touching] == panel, second[touching], first[touching])
        lengths = np.bincount(others, weights=table.edge_lengths[touching])
        own_normal = self.mean_normal(panels == panel)
        for candidate in np.argsort(-lengths):
            if lengths[candidate] <= 0.0:
                break
            same_part = table.parts[panels == candidate][0] == table.parts[panels == panel][0]
            facing_fits = any_facing or self.mean_normal(panels == candidate) @ own_normal >= MERGE_FACING_COSINE
            if same_part and facing_fits:
                return int(candidate)
        return None

    def mean_normal(self, members):
        """The area-weighted unit mean normal of some faces."""
        total = (self.table.normals[members] * self.table.areas[members][:, None]).sum(axis=0)
        return total / max(np.linalg.norm(total), 1e-20)

    def why_no_paint(self):
        """One line on why every face is trim: the counts per rule, and the object that hides the most faces."""
        candidates = self.table.in_material
        counts = {"hidden": int((candidates & ~self.visible).sum()), "facing down": int((candidates & self.down).sum()),
                  "facing inward": int((candidates & self.inward).sum())}
        summary = ", ".join(f"{count} {rule}" for rule, count in counts.items())
        line = f"of {int(candidates.sum())} faces, {summary}"
        if self.blockers:
            blocker = max(self.blockers, key=self.blockers.get)
            line += (f"; {blocker!r} hides {self.blockers[blocker]} of them (a helper or enclosing mesh? hide it "
                     f"from rendering or delete it)")
        return line + "; otherwise check --front / --up and --paint-facings"

    def trim_reason(self, face):
        """Why a face of the material is trim."""
        if not self.part_paints[self.table.parts[face]]:
            return "part carries no paint (the skins agree on it)"
        if not self.visible[face]:
            return "hidden"
        if self.down[face]:
            return "faces down"
        if self.inward[face]:
            return "faces inward"
        if FACINGS[self.facings[face]] not in self.paint_facings:
            return f"faces {FACINGS[self.facings[face]]}"
        return "cut with its surroundings"

    def panel_descriptions(self):
        """Per panel id: {id, name, part, facing, side, area, centroid, normal}; names unique."""
        table = self.table
        described, used_names = [], {}
        for panel in range(int(self.panels.max()) + 1):
            members = self.panels == panel
            facing = FACINGS[int(self.labels[members][0]) - 1]
            centroid = (table.centres[members] * table.areas[members][:, None]).sum(axis=0) / table.areas[members].sum()
            name = f"{table.part_names[int(table.parts[members][0])]} — {FACING_WORDS[facing]}"
            used_names[name] = used_names.get(name, 0) + 1
            if used_names[name] > 1:
                name = f"{name} {used_names[name]}"
            described.append({"id": panel, "name": name, "part": table.part_names[int(table.parts[members][0])],
                              "facing": facing, "side": table.frame.side_of(centroid),
                              "area": float(table.areas[members].sum()), "centroid": centroid,
                              "faces": int(members.sum())})
        return described

    def report(self):
        """The selection's part of template.json: parts, trim reasons and disputed trim."""
        table = self.table
        trim = table.in_material & (self.panels < 0)
        reasons = {}
        for face in np.nonzero(trim)[0]:
            reason = self.trim_reason(face)
            reasons[reason] = reasons.get(reason, 0.0) + float(table.areas[face])
        parts = []
        for index, name in enumerate(table.part_names):
            members = table.in_material & (table.parts == index)
            painted = members & (self.panels >= 0)
            parts.append({"name": name, "area": round(float(table.areas[members].sum()), 6),
                          "paintArea": round(float(table.areas[painted].sum()), 6),
                          "carriesPaint": bool(self.part_paints[index]),
                          "skinDisagreement": None if self.part_shares is None else
                          round(float(self.part_shares[index]), 4)})
        trim_areas = {reason: round(area, 6) for reason, area in reasons.items()}
        return {"faces": int(table.in_material.sum()), "paintFaces": int((self.panels >= 0).sum()),
                "trimFaces": int(trim.sum()), "trimAreaByReason": trim_areas,
                "parts": parts, "disputedTrim": self.disputed_trim(trim)}

    def disputed_trim(self, trim):
        """Trim faces facing up or outward that the skins disagree on, by part, facing and reason (for review)."""
        if self.disagreement is None:
            return []
        groups = {}
        outward = {"top", "front", "rear", "left", "right"}
        for face in np.nonzero(trim & self.disagreement)[0]:
            facing = FACINGS[self.facings[face]]
            if facing not in outward:
                continue
            key = (self.table.part_names[self.table.parts[face]], facing, self.trim_reason(face))
            groups[key] = groups.get(key, 0.0) + float(self.table.areas[face])
        return [{"part": part, "facing": facing, "reason": reason, "area": round(area, 6)}
                for (part, facing, reason), area in sorted(groups.items())]


# ===================================================================================================== split

def corner_normals(mesh):
    """(L, 3) the shading normal of every face corner."""
    values = np.empty(len(mesh.loops) * 3)
    mesh.corner_normals.foreach_get("vector", values)
    return values.reshape(-1, 3)


def keep_faces(obj, keep):
    """Deletes every face of an object's mesh not in `keep` (and loose vertices), keeping its shading normals."""
    loop_owner = np.repeat(np.arange(len(obj.data.polygons)), foreach_integers(obj.data.polygons, "loop_total",
                                                                               len(obj.data.polygons)))
    normals = corner_normals(obj.data)
    edit = bmesh.new()
    edit.from_mesh(obj.data)
    edit.faces.ensure_lookup_table()
    bmesh.ops.delete(edit, geom=[edit.faces[index] for index in np.nonzero(~keep)[0]], context="FACES_ONLY")
    bmesh.ops.delete(edit, geom=[vertex for vertex in edit.verts if not vertex.link_faces], context="VERTS")
    edit.to_mesh(obj.data)
    edit.free()
    obj.data.normals_split_custom_set(normals[keep[loop_owner]].tolist())


def split_object(obj, paint_faces, material_name, trim_material):
    """
    Splits an object in two: the object keeps only its paint faces (one slot, the material), and a copy named
    `<object>_Trim` keeps every other face, its slots of the material swapped for the trim material. Returns
    (the trim object, {UV map: (L, 2) the UVs its corners must keep}), or (None, None) when every face is paint.
    """
    trim, expected_uvs = None, None
    loop_owner = np.repeat(np.arange(len(obj.data.polygons)),
                           foreach_integers(obj.data.polygons, "loop_total", len(obj.data.polygons)))
    if not paint_faces.all():
        trim = obj.copy()
        trim.data = obj.data.copy()
        trim.name = trim.data.name = obj.name + TRIM_SUFFIX
        for collection in obj.users_collection:
            collection.objects.link(trim)
        trim_corners = ~paint_faces[loop_owner]
        expected_uvs = {name: values[trim_corners] for name, values in uv_layer_values(obj).items()}
        keep_faces(trim, ~paint_faces)
        for index in material_slot_indices(trim, material_name):
            trim.material_slots[index].material = trim_material
    keep_faces(obj, paint_faces)
    material = bpy.data.materials[material_name]
    obj.data.materials.clear()
    obj.data.materials.append(material)
    obj.data.polygons.foreach_set("material_index", np.zeros(len(obj.data.polygons), dtype=np.int32))
    return trim, expected_uvs


def keep_on_old_uvs(material_name, trim_material, laid_out):
    """
    Points every other object that draws the material (left out by --parts, or with no paint face) at the trim
    material: it keeps its old UVs, so it must keep sampling the old texture. Returns their names.
    """
    kept = []
    for obj in bpy.context.scene.objects:
        if obj.type != "MESH" or obj in laid_out:
            continue
        slots = material_slot_indices(obj, material_name)
        for index in slots:
            obj.material_slots[index].material = trim_material
        if slots:
            kept.append(obj.name)
    return sorted(kept)


def check_trim_uvs(trims):
    """Stops unless every trim object's corners still hold exactly their source UVs, byte for byte."""
    for trim, expected_uvs in trims:
        for name, values in expected_uvs.items():
            if not np.array_equal(values, loop_uvs(trim, name)):
                raise SystemExit(f"paint_template.py: {trim.name} lost its source UVs on {name} (please report)")


def add_paint_uv(obj):
    """Gives the object PaintUV as its first UV map (the one exporters write as UV0), every old map kept after."""
    layers = obj.data.uv_layers
    originals = [(layer.name, loop_uvs(obj, layer.name)) for layer in layers]
    layers.new(name=PAINT_UV)
    for name, values in originals:
        layers.remove(layers[name])
        layers.new(name=name).data.foreach_set("uv", values.ravel())
    layers.active = layers[PAINT_UV]
    layers[PAINT_UV].active_render = True


def loop_uvs(obj, layer_name):
    """(L, 2) UVs of one UV map."""
    values = np.empty(len(obj.data.loops) * 2)
    obj.data.uv_layers[layer_name].data.foreach_get("uv", values)
    return values.reshape(-1, 2)


def unwrap_panels(obj, panel_of_face):
    """
    Seams on every panel boundary and open edge (nowhere else), then a conformal unwrap of every face into PaintUV
    relaxed by Minimize Stretch, with only this object selected: the fallback layout of every panel. The view
    layer is updated first: a trim object linked moments ago is not listed in it before, would stay selected (a
    copy keeps its source's selection) and would have its old UVs unwrapped too.
    """
    edit = bmesh.new()
    edit.from_mesh(obj.data)
    for edge in edit.edges:
        owners = {int(panel_of_face[face.index]) for face in edge.link_faces}
        edge.seam = len(owners) > 1 or len(edge.link_faces) < 2
    edit.to_mesh(obj.data)
    edit.free()
    bpy.context.view_layer.update()
    for other in bpy.context.view_layer.objects:
        other.select_set(other == obj)
    bpy.context.view_layer.objects.active = obj
    bpy.ops.object.mode_set(mode="EDIT")
    bpy.ops.mesh.select_all(action="SELECT")
    bpy.ops.uv.unwrap(method="CONFORMAL", margin=0.0)
    bpy.ops.uv.select_all(action="SELECT")
    bpy.ops.uv.minimize_stretch(iterations=RELAX_ITERATIONS)
    bpy.ops.object.mode_set(mode="OBJECT")


def fan_triangles(mesh, faces):
    """Some faces as fan triangles: (T, 3) loop indices."""
    triangles = []
    for face in faces:
        start = mesh.loop_starts[face]
        for offset in range(1, mesh.loop_totals[face] - 1):
            triangles.append((start, start + offset, start + offset + 1))
    return np.array(triangles, dtype=np.int64).reshape(-1, 3)


def upright_vector(facing, frame):
    """The model direction that runs up (+V) on a panel: its front on top and bottom panels, its up elsewhere."""
    return frame.front if facing in TOP_FACINGS else frame.up


def panel_corners(mesh, faces):
    """(C,) the loop indices of some faces."""
    return np.nonzero(np.isin(mesh.loop_faces, faces))[0]


def planar_uvs(mesh, faces, facing, frame):
    """
    (C, 2) the panel's corners projected along its facing, as seen by a viewer facing it: +U to the viewer's
    right, +V the panel's upright direction (so faces wound outward stay counter-clockwise).
    """
    normal = frame.facing_vector(facing)
    upright = upright_vector(facing, frame)
    right = np.cross(upright, normal)
    points = mesh.positions[mesh.loop_vertices[panel_corners(mesh, faces)]]
    return np.stack((points @ right, points @ upright), axis=1)


def face_uv_areas(mesh, faces, uvs):
    """(F,) the signed UV area of each of some faces (sorted indices), positive counter-clockwise."""
    triangles = fan_triangles(mesh, faces)
    corners = uvs[triangles]
    first, second = corners[:, 1] - corners[:, 0], corners[:, 2] - corners[:, 0]
    signed = 0.5 * (first[:, 0] * second[:, 1] - first[:, 1] * second[:, 0])
    owners = np.searchsorted(faces, mesh.loop_faces[triangles[:, 0]])
    return np.bincount(owners, weights=signed, minlength=len(faces))


def area_ratios(mesh, faces, uvs):
    """
    (F,) each face's UV area over its own area, once the panel's UVs are scaled to its true area and turned to
    wind like its faces: 1 is undistorted, near 0 squashed, below 0 folded back.
    """
    face_areas = face_uv_areas(mesh, faces, uvs)
    total = face_areas.sum()
    true_areas = mesh.areas[faces]
    scale = math.copysign(true_areas.sum() / max(abs(total), 1e-20), total)
    return face_areas * scale / np.maximum(true_areas, 1e-20)


def overlaps_itself(mesh, faces, uvs):
    """True when two of the panel's triangles cover one texel of a SELF_OVERLAP_RASTER raster of its box."""
    triangles = uvs[fan_triangles(mesh, faces)]
    low = triangles.reshape(-1, 2).min(axis=0)
    extent = max(float((triangles.reshape(-1, 2) - low).max()), 1e-20)
    pixels = (triangles - low) / extent * (SELF_OVERLAP_RASTER - 1)
    return bool((coverage_counts(pixels, SELF_OVERLAP_RASTER) > 1).any())


def is_clean_layout(mesh, faces, uvs, squash_limit):
    """True when no face folds, the squashed faces stay within a share of the area and nothing overlaps."""
    ratios = area_ratios(mesh, faces, uvs)
    areas = mesh.areas[faces]
    if (ratios < FOLD_RATIO).any():
        return False
    squashed = float(areas[ratios < PLANAR_MINIMUM_RATIO].sum() / max(areas.sum(), 1e-20))
    return squashed <= squash_limit and not overlaps_itself(mesh, faces, uvs)


def relax_faces(obj, faces, start_uvs):
    """
    Minimize Stretch on some faces of the object's PaintUV, starting from the given (L, 2) UVs (only those faces
    are selected, so the others keep theirs). Returns the object's UVs after it.
    """
    obj.data.uv_layers[PAINT_UV].data.foreach_set("uv", start_uvs.ravel())
    bpy.ops.object.mode_set(mode="EDIT")
    bpy.ops.mesh.select_mode(type="FACE")
    edit = bmesh.from_edit_mesh(obj.data)
    chosen = set(faces.tolist())
    for face in edit.faces:
        face.select_set(face.index in chosen)
    edit.select_flush_mode()
    bmesh.update_edit_mesh(obj.data)
    bpy.ops.uv.select_all(action="SELECT")
    bpy.ops.uv.minimize_stretch(iterations=RELAX_ITERATIONS)
    bpy.ops.object.mode_set(mode="OBJECT")
    return loop_uvs(obj, PAINT_UV)


def aligned_to(points, target, mirrored):
    """
    (N, 2) points moved onto target points by the similarity (turn, scale, shift; mirrored first when their
    windings differ) that fits them best, so a blend of the two never cancels a triangle out.
    """
    points = points - points.mean(axis=0)
    centre = target.mean(axis=0)
    if mirrored:
        points = points * np.array((-1.0, 1.0))
    source = points[:, 0] + 1j * points[:, 1]
    wanted = (target[:, 0] - centre[0]) + 1j * (target[:, 1] - centre[1])
    factor = np.vdot(source, wanted) / max(float(np.vdot(source, source).real), 1e-20)
    moved = factor * source
    return np.stack((moved.real, moved.imag), axis=1) + centre


def panel_layout(obj, mesh, faces, facing, frame, conformal):
    """
    A panel's flat layout and how it was made (the first clean one wins): "planar", its projection along its
    facing; "relaxed", that projection (blended RELAX_START_BLEND toward the conformal one, so no face starts
    collapsed) relaxed by Minimize Stretch (a curved panel keeps its outline's shape); "conformal", the conformal
    unwrap. Returns (method, (L, 2) object UVs with this panel's corners set).
    """
    corners = panel_corners(mesh, faces)
    planar = conformal.copy()
    planar[corners] = planar_uvs(mesh, faces, facing, frame)
    if is_clean_layout(mesh, faces, planar, PLANAR_SQUASHED_SHARE):
        return "planar", planar
    start = planar.copy()
    mirrored = face_uv_areas(mesh, faces, conformal).sum() * face_uv_areas(mesh, faces, planar).sum() < 0.0
    aligned = aligned_to(conformal[corners], planar[corners], mirrored)
    start[corners] = (1.0 - RELAX_START_BLEND) * planar[corners] + RELAX_START_BLEND * aligned
    relaxed = relax_faces(obj, faces, start)
    if is_clean_layout(mesh, faces, relaxed, 1.0):
        return "relaxed", relaxed
    return "conformal", conformal


# ==================================================================================================== layout

class PanelIsland:
    """One panel laid out flat: model units, unmirrored and upright, then straightened (UV units after packing)."""

    def __init__(self, panel, faces, mesh, flat_uvs, frame, layout):
        """
        :param panel: The panel's description (PaintSelection.panel_descriptions).
        :param faces: Its face indices in the paint object.
        :param mesh: The paint object as MeshData.
        :param flat_uvs: (L, 2) the object's UVs after the unwrap (this island's corners are updated in place).
        :param frame: The ModelFrame.
        :param layout: How the flat layout was made (panel_layout).
        """
        self.panel = panel
        self.faces = faces
        self.mesh = mesh
        self.layout = layout
        self.corners = panel_corners(mesh, faces)
        self.area = float(mesh.areas[faces].sum())
        self.upright = upright_vector(panel["facing"], frame)
        self.upright_word = "FRONT" if panel["facing"] in TOP_FACINGS else "UP"
        self.coordinates = flat_uvs
        signed_area = self.signed_areas().sum()
        self.coordinates[self.corners] *= math.sqrt(self.area / max(abs(signed_area), 1e-20))
        self.flipped = bool(signed_area < 0.0)
        if self.flipped:
            self.coordinates[self.corners, 0] *= -1.0
        up = self.uv_direction(self.upright)
        self.turn(math.degrees(math.atan2(up[1], up[0])) - 90.0)
        self.straightened_degrees = 0.0
        self.partner = None

    def fan(self):
        """The island's faces as fan triangles: (T, 3) loop indices."""
        return fan_triangles(self.mesh, self.faces)

    def copy_reflected(self, source, uvs):
        """Takes its mirror partner's layout as its own (twin_corner_uvs): the reflected twin of the source."""
        self.coordinates[self.corners] = uvs
        self.flipped = True
        self.straightened_degrees = -source.straightened_degrees
        self.layout = f"twin of {source.panel['name']}"

    def signed_areas(self):
        """Signed UV area of every fan triangle (positive when it winds like its face seen from outside)."""
        triangles = self.coordinates[self.fan()]
        first, second = triangles[:, 1] - triangles[:, 0], triangles[:, 2] - triangles[:, 0]
        return 0.5 * (first[:, 0] * second[:, 1] - first[:, 1] * second[:, 0])

    def face_signed_areas(self):
        """Signed UV area per face of the island."""
        owners = self.mesh.loop_faces[self.fan()[:, 0]]
        return np.bincount(owners, weights=self.signed_areas(), minlength=self.mesh.face_count)[self.faces]

    def uv_direction(self, vector):
        """The UV direction a world direction takes on the island (each triangle's 3D-to-UV map, area weighted)."""
        triangles = self.fan()
        positions = self.mesh.positions[self.mesh.loop_vertices[triangles]]
        uvs = self.coordinates[triangles]
        total = np.zeros(2)
        for corner_positions, corner_uvs in zip(positions, uvs):
            edges = np.stack((corner_positions[1] - corner_positions[0], corner_positions[2] - corner_positions[0]),
                             axis=1)
            uv_edges = np.stack((corner_uvs[1] - corner_uvs[0], corner_uvs[2] - corner_uvs[0]), axis=1)
            area = 0.5 * np.linalg.norm(np.cross(edges[:, 0], edges[:, 1]))
            if area > 0.0:
                total += uv_edges @ np.linalg.pinv(edges) @ vector * area
        return total / max(np.linalg.norm(total), 1e-20)

    def upright_error_degrees(self):
        """Degrees between +V and the direction the island's upright vector takes."""
        direction = self.uv_direction(self.upright)
        return math.degrees(math.atan2(abs(direction[0]), direction[1]))

    def turn(self, degrees):
        """Turns the island clockwise by some degrees about the UV origin."""
        radians = math.radians(-degrees)
        rotation = np.array(((math.cos(radians), -math.sin(radians)), (math.sin(radians), math.cos(radians))))
        self.coordinates[self.corners] = self.coordinates[self.corners] @ rotation.T

    def straighten(self):
        """
        Turns the island (at most STRAIGHTEN_LIMIT_DEGREES; quarter turns would break upright) so its longest
        straight outline run near an axis lies exactly on it; ties go to the longer run.
        """
        runs = boundary_runs(self)
        best_turn, best_score = 0.0, None
        for _, angle in runs:
            turn = axis_deviation(angle)
            if abs(turn) > STRAIGHTEN_LIMIT_DEGREES:
                continue
            straight = straight_edge([(length, other - turn) for length, other in runs], STRAIGHTEN_LIMIT_DEGREES)
            score = (round(abs(axis_deviation(straight[1])), 6), -straight[0])
            if best_score is None or score < best_score:
                best_turn, best_score = turn, score
        self.turn(best_turn)
        self.straightened_degrees = best_turn

    def box(self):
        """(minimum, maximum) corner of the island's coordinates."""
        points = self.coordinates[self.corners]
        return points.min(axis=0), points.max(axis=0)

    def size(self):
        """Width and height of the island's box."""
        low, high = self.box()
        return high - low


def boundary_runs(island):
    """
    The straight runs of an island's outline: chains of boundary edges (used by one face of the island), each edge
    within RUN_TURN_DEGREES of its run's first edge. [(length, chord angle in degrees)] in island units.
    """
    following = island.mesh.next_loops()
    starts = island.mesh.loop_vertices[island.corners]
    ends = island.mesh.loop_vertices[following[island.corners]]
    counts = {}
    for key in zip(np.minimum(starts, ends).tolist(), np.maximum(starts, ends).tolist()):
        counts[key] = counts.get(key, 0) + 1
    outgoing = {}
    for corner, start, end in zip(island.corners.tolist(), starts.tolist(), ends.tolist()):
        if counts[(min(start, end), max(start, end))] == 1:
            outgoing[start] = corner
    runs, used = [], set()
    for first in list(outgoing.values()):
        if first in used:
            continue
        chain, corner = [], first
        while corner is not None and corner not in used:
            used.add(corner)
            chain.append(corner)
            corner = outgoing.get(int(island.mesh.loop_vertices[following[corner]]))
        chain = np.array(chain, dtype=np.int64)
        runs += straight_runs(island.coordinates[chain], island.coordinates[following[chain]])
    return runs


def straight_runs(starts, ends):
    """Splits one outline into straight runs: [(length, chord angle in degrees)]."""
    vectors = ends - starts
    angles = np.degrees(np.arctan2(vectors[:, 1], vectors[:, 0]))
    lengths = np.linalg.norm(vectors, axis=1)
    runs, first = [], 0
    for index in range(1, len(vectors) + 1):
        turned = index == len(vectors) or \
            abs((angles[index] - angles[first] + 180.0) % 360.0 - 180.0) > RUN_TURN_DEGREES
        if turned:
            chord = ends[index - 1] - starts[first]
            runs.append((float(lengths[first:index].sum()), float(np.degrees(np.arctan2(chord[1], chord[0])))))
            first = index
    return runs


def straight_edge(runs, limit_degrees):
    """The longest run within some degrees of the U or V axis, or None."""
    near = [run for run in runs if abs(axis_deviation(run[1])) <= limit_degrees]
    return max(near) if near else None


def pair_partners(islands, frame):
    """Links mirrored panels (mirrored facing, reflected centroid within PAIR_DISTANCE_SHARE, similar area)."""
    if frame.mirror_axis is None:
        return
    tolerance = PAIR_DISTANCE_SHARE * frame.size
    for island in islands:
        if island.partner is not None or island.panel["side"] != "left":
            continue
        wanted = MIRRORED_FACING.get(island.panel["facing"], island.panel["facing"])
        reflected = frame.reflect(island.panel["centroid"])
        for other in islands:
            if other is island or other.partner is not None or other.panel["facing"] != wanted:
                continue
            close = np.linalg.norm(other.panel["centroid"] - reflected) <= tolerance
            similar = min(other.area, island.area) >= PAIR_AREA_RATIO * max(other.area, island.area)
            if close and similar:
                island.partner, other.partner = other, island
                break


def twin_corner_uvs(source, twin, frame):
    """
    (C, 2) UVs for the twin's corners read off the source's layout at their mirrored positions, U negated so the
    twin reads unmirrored from its own side; None unless the two panels cover mirrored surfaces (at most
    TWIN_UNMATCHED_SHARE of either panel's area farther than MIRROR_TOLERANCE_SHARE from the other's mirror image).
    A corner just past the source's outline takes the nearest source triangle's map, extended.
    """
    tolerance = MIRROR_TOLERANCE_SHARE * frame.size
    source_bvh, source_triangles = triangle_bvh(source.mesh, source.fan())
    twin_bvh, _ = triangle_bvh(twin.mesh, twin.fan())
    unmatched = (unmatched_share(twin, frame.reflect(twin.mesh.centres[twin.faces]), source_bvh, tolerance),
                 unmatched_share(source, frame.reflect(source.mesh.centres[source.faces]), twin_bvh, tolerance))
    if max(unmatched) > TWIN_UNMATCHED_SHARE:
        return None
    uvs = np.empty((len(twin.corners), 2))
    for index, point in enumerate(frame.reflect(twin.mesh.positions[twin.mesh.loop_vertices[twin.corners]])):
        triangle = source_triangles[source_bvh.find_nearest(Vector(point))[2]]
        weights = affine_weights(point, source.mesh.positions[source.mesh.loop_vertices[triangle]])
        uvs[index] = weights @ source.coordinates[triangle]
    return uvs * np.array((-1.0, 1.0))


def triangle_bvh(mesh, triangles):
    """A BVH of some (T, 3) loop-index triangles of a mesh, and the triangles (BVH index i is triangle i)."""
    vertices = [Vector(position) for position in mesh.positions]
    return BVHTree.FromPolygons(vertices, mesh.loop_vertices[triangles].tolist()), triangles


def unmatched_share(island, points, other_bvh, tolerance):
    """The share of an island's area whose faces' (given, mirrored) centres lie off the other panel's surface."""
    areas = island.mesh.areas[island.faces]
    far = np.array([other_bvh.find_nearest(Vector(point))[3] > tolerance for point in points])
    return float(areas[far].sum() / max(areas.sum(), 1e-20))


def affine_weights(point, corners):
    """(3,) weights of a point projected onto a triangle's plane (negative past an edge: the map extended)."""
    edges = np.stack((corners[1] - corners[0], corners[2] - corners[0]), axis=1)
    (second, third), *_ = np.linalg.lstsq(edges, point - corners[0], rcond=None)
    return np.array((1.0 - second - third, second, third))


def lay_out_twins(islands, frame):
    """
    Lays each right-hand partner out as the reflected twin of its left panel (twin_corner_uvs) when the panels
    cover mirrored surfaces and the twin layout is clean, so a pair matches in shape, box and area.
    """
    for island in islands:
        twin = island.partner
        if twin is None or island.panel["side"] != "left":
            continue
        uvs = twin_corner_uvs(island, twin, frame)
        if uvs is None:
            continue
        candidate = twin.coordinates.copy()
        candidate[twin.corners] = uvs
        if is_clean_layout(twin.mesh, twin.faces, candidate, 1.0):
            twin.copy_reflected(island, uvs)


def packing_units(islands):
    """Units packed as one: (left, right) pairs side by side, and single panels."""
    units = []
    for island in islands:
        if island.partner is None:
            units.append((island,))
        elif island.panel["side"] == "left":
            units.append((island, island.partner))
    return units


class SheetPacker:
    """Packs units of islands by their shapes into the unit square (see the module docstring, stage 2)."""

    def __init__(self, islands, resolution, gutter):
        """
        :param islands: Every PanelIsland, upright and straightened, in model units.
        :param resolution: The sheet's size in pixels.
        :param gutter: The gutter between islands in sheet pixels.
        """
        self.islands = islands
        self.total_area = sum(island.area for island in islands)
        self.gutter_pixels = int(math.ceil(gutter * PACKING_RASTER / resolution)) + 1
        self.stacked = False

    def unit_coordinates(self, unit, gutter):
        """
        A unit's islands a gutter apart, left panel first: side by side, or stacked with the left panel on top
        when the packer tries pairs stacked. [(island, (N, 2) coordinates from the unit's lower left)].
        """
        placed, offset = [], 0.0
        for island in (reversed(unit) if self.stacked else unit):
            low, high = island.box()
            shift = np.array((0.0, offset)) if self.stacked else np.array((offset, 0.0))
            placed.append((island, island.coordinates[island.corners] - low + shift))
            offset += (high - low)[1 if self.stacked else 0] + gutter
        return placed

    def unit_box(self, unit):
        """A unit's width and height in model units (no gutter)."""
        sizes = np.array([island.size() for island in unit])
        if self.stacked:
            return sizes[:, 0].max(), sizes[:, 1].sum()
        return sizes[:, 0].sum(), sizes[:, 1].max()

    def unit_mask(self, unit, scale):
        """The unit's footprint on the packing raster at a scale (UV per model unit), grown by the gutter."""
        gutter = self.gutter_pixels
        placed = self.unit_coordinates(unit, gutter / (PACKING_RASTER * scale))
        width = max(float(points[:, 0].max()) for _, points in placed)
        height = max(float(points[:, 1].max()) for _, points in placed)
        columns = int(math.ceil(width * scale * PACKING_RASTER)) + 1 + 2 * gutter
        rows = int(math.ceil(height * scale * PACKING_RASTER)) + 1 + 2 * gutter
        mask = np.zeros((rows, columns), dtype=bool)
        for island, points in placed:
            corner_index = {corner: i for i, corner in enumerate(island.corners)}
            for triangle in island.fan():
                pixels = points[[corner_index[corner] for corner in triangle]] * scale * PACKING_RASTER
                pixels = np.stack((pixels[:, 0] + gutter, rows - gutter - 1 - pixels[:, 1]), axis=1)
                fill_triangle(mask, pixels)
        return grow(mask, gutter)

    def is_strip_unit(self, unit):
        """True when every panel of the unit is small enough for the bottom strip."""
        return all(island.area < STRIP_SHARE * self.total_area for island in unit)

    def place_units(self, units, scale):
        """
        Places the units in order: large ones at the first free spot from the top, strip units from the bottom.
        [(unit, (row, column), footprint shape)] or None when one does not fit.
        """
        occupied = np.zeros((PACKING_RASTER, PACKING_RASTER), dtype=bool)
        placements = []
        for unit in units:
            mask = self.unit_mask(unit, scale)
            spot = lowest_free_spot(occupied, mask) if self.is_strip_unit(unit) else first_free_spot(occupied, mask)
            if spot is None:
                return None
            core = ~grow(~mask, self.gutter_pixels)
            occupied[spot[0]:spot[0] + mask.shape[0], spot[1]:spot[1] + mask.shape[1]] |= core
            placements.append((unit, spot, mask.shape))
        return placements

    def orders(self, units):
        """The unit orders tried (PACKING_ORDERS), each largest first by its own measure."""
        measures = {"area": lambda unit: sum(island.area for island in unit),
                    "height": lambda unit: self.unit_box(unit)[1], "width": lambda unit: self.unit_box(unit)[0],
                    "box": lambda unit: float(np.prod(self.unit_box(unit)))}
        return [sorted(units, key=lambda unit: -measures[name](unit)) for name in PACKING_ORDERS]

    def largest_scale(self, units):
        """The largest scale (UV per model unit) at which the units, in this order, all fit (bisection)."""
        low, high = 0.0, math.sqrt(1.0 / self.total_area)
        for _ in range(SCALE_SEARCH_STEPS):
            middle = 0.5 * (low + high)
            low, high = (middle, high) if self.place_units(units, middle) else (low, middle)
        return low

    def pack(self, units):
        """
        Packs in every order, with pairs side by side and (when there are pairs) stacked, keeps the arrangement
        that fits largest and moves every island there. Returns the scale (UV per model unit).
        """
        arrangements = (False, True) if any(len(unit) == 2 for unit in units) else (False,)
        candidates = []
        for stacked in arrangements:
            self.stacked = stacked
            candidates += [(self.largest_scale(order), stacked, order) for order in self.orders(units)]
        scale, self.stacked, units = max(candidates, key=lambda candidate: candidate[0])
        for unit, (row, column), (rows, _) in self.place_units(units, scale):
            bottom_row = row + rows - self.gutter_pixels - 1
            origin = np.array((column + self.gutter_pixels, PACKING_RASTER - bottom_row)) / PACKING_RASTER
            for island, points in self.unit_coordinates(unit, self.gutter_pixels / (PACKING_RASTER * scale)):
                island.coordinates[island.corners] = points * scale + origin
        return scale


def fill_triangle(mask, triangle):
    """Marks the mask texels a (column, row) triangle covers or its edges run through (slivers keep their texels)."""
    limit = (mask.shape[1] - 1, mask.shape[0] - 1)
    low = np.maximum(np.floor(triangle.min(axis=0)).astype(int), 0)
    high = np.minimum(np.ceil(triangle.max(axis=0)).astype(int), limit)
    columns, rows = np.meshgrid(np.arange(low[0], high[0] + 1), np.arange(low[1], high[1] + 1))
    centres = np.stack((columns.ravel() + 0.5, rows.ravel() + 0.5), axis=1)
    inside = points_in_triangle(centres, triangle)
    mask[rows.ravel()[inside], columns.ravel()[inside]] = True
    for i in range(3):
        start, end = triangle[i], triangle[(i + 1) % 3]
        steps = int(math.ceil(np.linalg.norm(end - start) / EDGE_SAMPLE_PIXELS)) + 1
        points = start + np.linspace(0.0, 1.0, steps + 1)[:, None] * (end - start)
        texels = np.clip(np.floor(points).astype(int), 0, limit)
        mask[texels[:, 1], texels[:, 0]] = True


def grow(mask, pixels):
    """The mask grown by some pixels in every direction (a square dilation)."""
    grown = mask.copy()
    for _ in range(pixels):
        step = grown.copy()
        step[1:, :] |= grown[:-1, :]
        step[:-1, :] |= grown[1:, :]
        step[:, 1:] |= grown[:, :-1]
        step[:, :-1] |= grown[:, 1:]
        grown = step
    return grown


def first_free_spot(occupied, mask):
    """The highest, then left-most (row, column) where the mask fits over no occupied texel (FFT), or None."""
    rows, columns = occupied.shape
    if mask.shape[0] > rows or mask.shape[1] > columns:
        return None
    padded = np.zeros(occupied.shape)
    padded[:mask.shape[0], :mask.shape[1]] = mask
    overlap = np.fft.irfft2(np.fft.rfft2(occupied.astype(float)) * np.conj(np.fft.rfft2(padded)), s=occupied.shape)
    free = np.argwhere(overlap[:rows - mask.shape[0] + 1, :columns - mask.shape[1] + 1] < 0.5)
    return tuple(free[0]) if len(free) else None


def lowest_free_spot(occupied, mask):
    """The lowest, then left-most (row, column) where the mask fits."""
    spot = first_free_spot(occupied[::-1], mask[::-1])
    if spot is None:
        return None
    return occupied.shape[0] - spot[0] - mask.shape[0], spot[1]


def coverage_counts(triangles, size):
    """(size, size) how many of some (T, 3, 2) triangles in pixel units cover each texel centre."""
    coverage = np.zeros((size, size), dtype=np.int32)
    for triangle in triangles:
        low = np.floor(triangle.min(axis=0)).astype(int)
        high = np.ceil(triangle.max(axis=0)).astype(int)
        columns, rows = np.meshgrid(np.arange(low[0], high[0] + 1), np.arange(low[1], high[1] + 1))
        centres = np.stack((columns.ravel() + 0.5, rows.ravel() + 0.5), axis=1)
        inside = points_in_triangle(centres, triangle)
        coverage[np.clip(rows.ravel()[inside], 0, size - 1), np.clip(columns.ravel()[inside], 0, size - 1)] += 1
    return coverage


def overlap_texels(islands):
    """Texel centres of an OVERLAP_RASTER sheet covered by two or more template triangles."""
    triangles = np.concatenate([island.coordinates[island.fan()] for island in islands]) * OVERLAP_RASTER
    return int((coverage_counts(triangles, OVERLAP_RASTER) > 1).sum())


# ===================================================================================================== report

def panel_report(island, scale, resolution, edge_degrees):
    """One panel's entry of template.json."""
    low, high = island.box()
    uv_area = float(island.signed_areas().sum())
    straight = straight_edge(boundary_runs(island), edge_degrees)
    return {
        "name": island.panel["name"], "part": island.panel["part"], "facing": island.panel["facing"],
        "side": island.panel["side"], "object": island.mesh.obj.name, "faces": len(island.faces),
        "partner": island.partner.panel["name"] if island.partner else None, "layout": island.layout,
        "uvBox": {"min": np.round(low, 6).tolist(), "max": np.round(high, 6).tolist()},
        "upright": f"+V = model {island.upright_word.lower()}",
        "uprightErrorDegrees": round(island.upright_error_degrees(), 3),
        "area": round(island.area, 6), "uvArea": round(uv_area, 6),
        "texelsPerUnit": round(math.sqrt(max(uv_area, 0.0) / island.area) * resolution, 3),
        "flippedToUnmirror": island.flipped, "mirroredFaces": int((island.face_signed_areas() < 0.0).sum()),
        "straightenedDegrees": round(island.straightened_degrees, 3),
        "straightEdgePixels": round(straight[0] * resolution, 1) if straight else None,
        "straightEdgeDeviationDegrees": round(abs(axis_deviation(straight[1])), 3) if straight else None,
        "scaleUvPerUnit": scale,
    }


def sheet_report(islands, panels, resolution, gutter, targets):
    """The sheet's metrics (islands, fill, density spread, overlap, mirrored faces) and the targets they meet."""
    densities = [panel["texelsPerUnit"] for panel in panels]
    deviations = [panel["straightEdgeDeviationDegrees"] for panel in panels
                  if panel["straightEdgeDeviationDegrees"] is not None]
    sheet = {
        "size": resolution, "gutterPixels": gutter, "islands": len(islands),
        "fill": round(sum(panel["uvArea"] for panel in panels), 4),
        "densitySpread": round((max(densities) - min(densities)) / max(min(densities), 1e-20), 6),
        "overlapTexels": overlap_texels(islands), "overlapRaster": OVERLAP_RASTER,
        "mirroredFaces": sum(panel["mirroredFaces"] for panel in panels),
        "worstUprightErrorDegrees": max(panel["uprightErrorDegrees"] for panel in panels),
        "worstStraightEdgeDeviationDegrees": max(deviations) if deviations else None,
        "panelsWithoutStraightEdge": [panel["name"] for panel in panels if panel["straightEdgePixels"] is None],
    }
    sheet["targets"] = target_checks(sheet, targets)
    return sheet


def target_checks(sheet, targets):
    """Each target with the sheet's value and whether it is met."""
    lowest, highest = (int(value) for value in targets["islands"].split("-"))
    worst_edge = sheet["worstStraightEdgeDeviationDegrees"]
    return {
        "islands": {"target": targets["islands"], "value": sheet["islands"],
                    "met": lowest <= sheet["islands"] <= highest},
        "fill": {"target": f">= {targets['fill']}", "value": sheet["fill"], "met": sheet["fill"] >= targets["fill"]},
        "densitySpread": {"target": f"<= {targets['spread']}", "value": sheet["densitySpread"],
                          "met": sheet["densitySpread"] <= targets["spread"]},
        "overlap": {"target": 0, "value": sheet["overlapTexels"], "met": sheet["overlapTexels"] == 0},
        "mirrored": {"target": 0, "value": sheet["mirroredFaces"], "met": sheet["mirroredFaces"] == 0},
        "straightEdges": {"target": f"every panel within {targets['edgeDegrees']} degrees",
                          "value": len(sheet["panelsWithoutStraightEdge"]),
                          "met": not sheet["panelsWithoutStraightEdge"] and
                          (worst_edge is None or worst_edge <= targets["edgeDegrees"])},
    }


def island_outlines(island):
    """The island's outline segments in UV: (N, 2, 2)."""
    following = island.mesh.next_loops()
    starts = island.mesh.loop_vertices[island.corners]
    ends = island.mesh.loop_vertices[following[island.corners]]
    keys = list(zip(np.minimum(starts, ends).tolist(), np.maximum(starts, ends).tolist()))
    counts = {}
    for key in keys:
        counts[key] = counts.get(key, 0) + 1
    outline = [corner for corner, key in zip(island.corners.tolist(), keys) if counts[key] == 1]
    return np.stack((island.coordinates[outline], island.coordinates[following[outline]]), axis=1)


def seam_segments(islands):
    """Pairs of UV segments where two panels meet on the model (the same mesh edge on two islands): (N, 2, 2, 2)."""
    segments = []
    by_mesh = {}
    for island in islands:
        by_mesh.setdefault(island.mesh.obj.name, []).append(island)
    for group in by_mesh.values():
        mesh = group[0].mesh
        following = mesh.next_loops()
        edge_sides = {}
        for island in group:
            for corner in island.corners.tolist():
                start, end = int(mesh.loop_vertices[corner]), int(mesh.loop_vertices[following[corner]])
                edge_sides.setdefault((min(start, end), max(start, end)), []).append(
                    (island, (island.coordinates[corner], island.coordinates[following[corner]])))
        for sides in edge_sides.values():
            if len(sides) == 2 and sides[0][0] is not sides[1][0]:
                segments.append((sides[0][1], sides[1][1]))
    return np.array(segments, dtype=float).reshape(-1, 2, 2, 2)


# ============================================================================================ triangle data

def tangent_frames(obj, uv_name):
    """
    Per loop: (tangent (L, 3), bitangent sign (L,), normal (L, 3)) of one UV map, world space. MikkTSpace through
    Blender (what glTF / FBX exporters and engines use); per-triangle frames from the UV gradient when the mesh has
    polygons MikkTSpace refuses.
    """
    mesh = obj.data
    rotation = np.array(obj.matrix_world)[:3, :3]
    normals = corner_normals(mesh) @ np.linalg.inv(rotation)
    try:
        mesh.calc_tangents(uvmap=uv_name)
        tangents = np.empty(len(mesh.loops) * 3)
        signs = np.empty(len(mesh.loops))
        mesh.loops.foreach_get("tangent", tangents)
        mesh.loops.foreach_get("bitangent_sign", signs)
        tangents = tangents.reshape(-1, 3) @ rotation.T
        mesh.free_tangents()
    except RuntimeError:
        tangents, signs = gradient_tangents(obj, uv_name, normals)
    return unit_rows(tangents), signs, unit_rows(normals)


def unit_rows(vectors):
    """Every row of an (N, 3) array scaled to unit length."""
    return vectors / np.maximum(np.linalg.norm(vectors, axis=1, keepdims=True), 1e-20)


def gradient_tangents(obj, uv_name, normals):
    """Per-loop tangents (dP/du of the loop's triangle, made perpendicular to the normal) and bitangent signs."""
    data = MeshData(obj)
    uvs = loop_uvs(obj, uv_name)
    tangents, signs = np.zeros((len(uvs), 3)), np.ones(len(uvs))
    obj.data.calc_loop_triangles()
    for triangle in obj.data.loop_triangles:
        loops = list(triangle.loops)
        positions = data.positions[data.loop_vertices[loops]]
        edges = np.stack((positions[1] - positions[0], positions[2] - positions[0]))
        uv_edges = np.stack((uvs[loops[1]] - uvs[loops[0]], uvs[loops[2]] - uvs[loops[0]]))
        determinant = np.linalg.det(uv_edges)
        if abs(determinant) < 1e-20:
            continue
        gradient = np.linalg.inv(uv_edges) @ edges
        for loop in loops:
            tangent = gradient[0] - normals[loop] * (normals[loop] @ gradient[0])
            tangents[loop] = tangent
            signs[loop] = 1.0 if np.cross(normals[loop], tangent) @ gradient[1] >= 0.0 else -1.0
    return tangents, signs


def triangle_data(islands, paint_objects, uv_names):
    """
    Per template triangle (every paint object's loop triangles): new and old UVs, both tangent frames, the corner
    normals and the island (its index in template.json's panels), as the arrays template_data.npz holds.
    """
    columns = {key: [] for key in ("new_uv", "old_uv", "new_tangent", "new_sign", "old_tangent", "old_sign",
                                   "normal", "panel")}
    for obj in paint_objects:
        mesh = obj.data
        mesh.calc_loop_triangles()
        loops = np.array([list(triangle.loops) for triangle in mesh.loop_triangles], dtype=np.int64)
        island_of_face = np.full(len(mesh.polygons), -1)
        for index, island in enumerate(islands):
            if island.mesh.obj is obj:
                island_of_face[island.faces] = index
        polygons = np.array([triangle.polygon_index for triangle in mesh.loop_triangles], dtype=np.int64)
        columns["panel"].append(island_of_face[polygons])
        new_tangent, new_sign, normal = tangent_frames(obj, PAINT_UV)
        old_tangent, old_sign, _ = tangent_frames(obj, uv_names[obj.name])
        columns["new_uv"].append(loop_uvs(obj, PAINT_UV)[loops])
        columns["old_uv"].append(loop_uvs(obj, uv_names[obj.name])[loops])
        columns["new_tangent"].append(new_tangent[loops])
        columns["new_sign"].append(new_sign[loops])
        columns["old_tangent"].append(old_tangent[loops])
        columns["old_sign"].append(old_sign[loops])
        columns["normal"].append(normal[loops])
    arrays = {key: np.concatenate(values).astype(np.float32) for key, values in columns.items()}
    arrays["panel"] = arrays["panel"].astype(np.int32)
    return arrays


# ===================================================================================================== Blender

def make_template(arguments):
    """The Blender stage: select, split, unwrap, lay out and pack; writes the model, the report and the data."""
    import_model(arguments.model)
    removed_shapes = remove_bone_shapes(arguments.model)
    poses = set_rest_pose()
    objects = material_objects(arguments.material, arguments.parts)
    welds = {obj.name: weld_seam_splits(obj) for obj in objects}
    uv_names = {obj.name: old_uv_name(obj, arguments.uv_map) for obj in objects}
    table = FaceTable(objects, arguments.material, arguments)
    selection = PaintSelection(table, arguments, uv_names)
    if selection.panels.max() < 0:
        raise SystemExit(f"paint_template.py: no face qualifies as paint: {selection.why_no_paint()}")
    descriptions = selection.panel_descriptions()
    trim_material = bpy.data.materials[arguments.material].copy()
    trim_material.name = arguments.material + TRIM_SUFFIX
    islands, trims = [], []
    for mesh in table.meshes:
        panel_of_face = selection.panels[mesh.face_offset:mesh.face_offset + mesh.face_count]
        if not (panel_of_face >= 0).any():
            continue
        trims.append(split_object(mesh.obj, panel_of_face >= 0, arguments.material, trim_material))
        islands += lay_out_object(mesh.obj, panel_of_face[panel_of_face >= 0], descriptions, table.frame)
    for island in islands:
        island.straighten()
    pair_partners(islands, table.frame)
    lay_out_twins(islands, table.frame)
    scale = SheetPacker(islands, arguments.resolution, arguments.gutter).pack(packing_units(islands))
    paint_objects = list(dict.fromkeys(island.mesh.obj for island in islands))
    for obj in paint_objects:
        obj.data.uv_layers[PAINT_UV].data.foreach_set("uv", islands_of(islands, obj)[0].coordinates.ravel())
    trims = [(trim, expected_uvs) for trim, expected_uvs in trims if trim is not None]
    check_trim_uvs(trims)
    kept = keep_on_old_uvs(arguments.material, trim_material, set(paint_objects) | {trim for trim, _ in trims})
    restore_poses(poses)
    preparation = {"weld": welds, "removedBoneShapes": removed_shapes, "keptOnOldUvs": kept}
    save_outputs(arguments, selection, islands, scale, paint_objects, [trim for trim, _ in trims], uv_names,
                 preparation)


def lay_out_object(obj, paint_panels, descriptions, frame):
    """Adds PaintUV to a paint object, lays its panels out flat and returns their islands (upright, unpacked)."""
    add_paint_uv(obj)
    unwrap_panels(obj, paint_panels)
    mesh = MeshData(obj)
    conformal = loop_uvs(obj, PAINT_UV)
    flat_uvs = conformal.copy()
    panels = []
    for panel in np.unique(paint_panels):
        faces = np.nonzero(paint_panels == panel)[0]
        layout, uvs = panel_layout(obj, mesh, faces, descriptions[panel]["facing"], frame, conformal)
        corners = panel_corners(mesh, faces)
        flat_uvs[corners] = uvs[corners]
        panels.append((panel, faces, layout))
    return [PanelIsland(descriptions[panel], faces, mesh, flat_uvs, frame, layout) for panel, faces, layout in panels]


def islands_of(islands, obj):
    """The islands laid out on one object."""
    return [island for island in islands if island.mesh.obj is obj]


def save_outputs(arguments, selection, islands, scale, paint_objects, trim_objects, uv_names, preparation):
    """Writes template.json, template_data.npz and template.blend, then runs the sheets and re-bake stage."""
    folder = os.path.abspath(arguments.out_folder)
    os.makedirs(folder, exist_ok=True)
    targets = {"islands": arguments.islands, "fill": arguments.fill, "spread": arguments.spread,
               "edgeDegrees": arguments.edge_degrees}
    panels = [panel_report(island, scale, arguments.resolution, arguments.edge_degrees) for island in islands]
    document = {
        "model": os.path.abspath(arguments.model), "material": arguments.material,
        "frame": {"front": arguments.front, "up": arguments.up, "mirrorAxis": selection.table.frame.mirror_axis,
                  "mirrorCentre": arguments.mirror_centre, "paintFacings": selection.paint_facings},
        "template": {"uvMap": PAINT_UV, "oldUvMaps": uv_names, "paintObjects": [obj.name for obj in paint_objects],
                     "trimObjects": [obj.name for obj in trim_objects],
                     "trimMaterial": arguments.material + TRIM_SUFFIX, **preparation},
        "selection": selection.report(),
        "sheet": sheet_report(islands, panels, arguments.resolution, arguments.gutter, targets),
        "panels": panels,
        "outlines": [{"name": island.panel["name"], "upright": island.upright_word,
                      "segments": np.round(island_outlines(island), 6).tolist()} for island in islands],
        "seams": np.round(seam_segments(islands), 6).tolist(),
    }
    with open(os.path.join(folder, OUTPUT_REPORT), "w") as handle:
        json.dump(document, handle, indent=1)
    np.savez_compressed(os.path.join(folder, OUTPUT_DATA), resolution=arguments.resolution,
                        **triangle_data(islands, paint_objects, uv_names))
    bpy.context.preferences.filepaths.save_version = 0
    bpy.ops.wm.save_as_mainfile(filepath=os.path.join(folder, OUTPUT_BLEND))
    sheet = document["sheet"]
    print(f"TEMPLATE {len(islands)} islands, fill {sheet['fill']:.3f}, density spread {sheet['densitySpread']:.4f}, "
          f"overlap {sheet['overlapTexels']}, mirrored {sheet['mirroredFaces']}, "
          f"worst upright {sheet['worstUprightErrorDegrees']:.2f} deg")
    for name, check in sheet["targets"].items():
        print(f"TARGET {name}: {check['value']} ({check['target']}) {'met' if check['met'] else 'MISSED'}")
    run_finish_stage(arguments, folder)


def run_finish_stage(arguments, folder):
    """Runs this script's finish stage in the system python3 (Pillow, numpy and scipy live there, not in Blender)."""
    command = [arguments.python3, os.path.abspath(__file__), "finish", folder]
    for path in arguments.rebake:
        command += ["--rebake", os.path.abspath(path)]
    for path in arguments.rebake_normal:
        command += ["--rebake-normal", os.path.abspath(path)]
    sys.stdout.flush()
    finished = subprocess.run(command)
    if finished.returncode != 0:
        raise SystemExit(f"paint_template.py: the sheets and re-bake stage failed ({' '.join(command)})")


def joined_axis_values(argument_list):
    """
    The arguments with every spaced axis value joined to its option ("--front", "-y" -> "--front=-y"): argparse
    would read "-y" as an option of its own.
    """
    joined, index = [], 0
    while index < len(argument_list):
        token = argument_list[index]
        following = argument_list[index + 1] if index + 1 < len(argument_list) else ""
        if token in AXIS_OPTIONS and AXIS_VALUE.fullmatch(following):
            joined.append(f"{token}={following}")
            index += 2
            continue
        joined.append(token)
        index += 1
    return joined


def parse_blender_arguments(argument_list):
    """The command line after Blender's `--`."""
    parser = argparse.ArgumentParser(prog="paint_template.py", description="Make a hand-paintable paint template.")
    parser.add_argument("model", help=".fbx, .glb, .gltf, .obj or .blend")
    parser.add_argument("material", help="the material whose texture gets the template")
    parser.add_argument("out_folder", help="where the template, report, sheets and re-baked maps go")
    parser.add_argument("--resolution", type=int, default=DEFAULT_RESOLUTION, help="sheet size in pixels")
    parser.add_argument("--gutter", type=int, help="pixels between islands (default 16 at 4096, scaled)")
    parser.add_argument("--parts", nargs="+", default=[], help="object-name globs to lay out (default: all)")
    parser.add_argument("--uv-map", help="the UV map the textures use today (default: the active render map)")
    parser.add_argument("--front", default="-y", help="the axis the model's front faces (glTF imports: -y)")
    parser.add_argument("--up", default="z", help="the model's up axis")
    parser.add_argument("--mirror-axis", choices=("x", "y", "z", "none"), help="default: the model's right axis")
    parser.add_argument("--mirror-centre", type=float, default=0.0)
    parser.add_argument("--paint-facings", default=DEFAULT_PAINT_FACINGS, help=f"of {', '.join(FACINGS)}")
    parser.add_argument("--rays", type=int, default=DEFAULT_RAYS, help="visibility directions over the sphere")
    parser.add_argument("--skins", nargs="+", default=[], help="existing skins on the old UVs (paint evidence)")
    parser.add_argument("--rebake", nargs="+", default=[], help="colour / data maps to move onto the template")
    parser.add_argument("--rebake-normal", nargs="+", default=[], help="tangent-space normal maps to move")
    parser.add_argument("--islands", default=DEFAULT_TARGETS["islands"], help="target island count range")
    parser.add_argument("--fill", type=float, default=DEFAULT_TARGETS["fill"], help="target sheet fill")
    parser.add_argument("--spread", type=float, default=DEFAULT_TARGETS["spread"], help="target density spread")
    parser.add_argument("--edge-degrees", type=float, default=DEFAULT_TARGETS["edgeDegrees"],
                        help="a straight edge lies within this of U or V")
    parser.add_argument("--python3", default="python3", help="a python3 with Pillow, numpy and scipy")
    arguments = parser.parse_args(joined_axis_values(argument_list))
    if arguments.gutter is None:
        arguments.gutter = default_gutter(arguments.resolution)
    return arguments


# ========================================================================================= sheets (python3)

def load_font(pixels):
    """A bold font at a size: the first of FONT_CANDIDATES found, else Pillow's own."""
    from PIL import ImageFont
    for path in FONT_CANDIDATES:
        if os.path.exists(path):
            return ImageFont.truetype(path, pixels)
    return ImageFont.load_default(size=pixels)


def to_pixels(uvs, size):
    """UV points (..., 2) to image pixels (x right, y down)."""
    points = np.asarray(uvs, dtype=float) * size
    return np.stack((points[..., 0], size - points[..., 1]), axis=-1)


def triangle_mask(triangles, size):
    """Coverage of UV triangles (T, 3, 2) at a size, as a bool array (row 0 at the top)."""
    from PIL import Image, ImageDraw
    image = Image.new("1", (size, size), 0)
    draw = ImageDraw.Draw(image)
    for triangle in to_pixels(triangles, size):
        draw.polygon([tuple(point) for point in triangle], fill=1, outline=1)
    return np.asarray(image, dtype=bool)


def panel_masks(data, panel_count, size):
    """Per panel: its coverage at `size` (bool, row 0 at the top), from its template triangles."""
    return [triangle_mask(data["new_uv"][data["panel"] == panel], size) for panel in range(panel_count)]


def deepest_point(mask):
    """
    Where a label sits in an island: of the pixels nearly as deep inside the mask as its deepest (RIDGE_SHARE),
    the one nearest the island's centroid. ((x, y), its distance to the outside).
    """
    from scipy import ndimage
    distance = ndimage.distance_transform_edt(np.pad(mask, 1))[1:-1, 1:-1]
    ridge = np.argwhere(distance >= RIDGE_SHARE * distance.max())
    centroid = np.argwhere(mask).mean(axis=0)
    row, column = ridge[int(np.argmin(np.linalg.norm(ridge - centroid, axis=1)))]
    return (int(column), int(row)), float(distance[row, column])


def label_lines(name):
    """A panel name as short upper-case lines: the part words wrapped, then the facing on its own line."""
    part, _, facing = name.partition(" — ")
    lines, line = [], ""
    for word in part.upper().split():
        if line and len(line) + 1 + len(word) > LABEL_LINE_CHARACTERS:
            lines.append(line)
            line = word
        else:
            line = f"{line} {word}".strip()
    lines.append(line)
    if facing:
        lines.append(facing.upper())
    return lines


def block_size(lines, font, stroke):
    """(width, height, line height) of centred text lines."""
    boxes = [font.getbbox(line, stroke_width=stroke) for line in lines]
    line_height = max(box[3] - box[1] for box in boxes)
    return max(box[2] - box[0] for box in boxes), line_height * len(lines), line_height


def draw_label(draw, outline, mask, size):
    """Draws a panel's name and its UP / FRONT arrow (pointing to +V) at the point deepest inside its island."""
    scale = size / mask.shape[0]
    (column, row), depth = deepest_point(mask)
    centre = np.array((column, row)) * scale
    room = 1.4 * depth * scale
    lines = label_lines(outline["name"])
    font_pixels = int(size * LARGEST_LABEL_SHARE)
    smallest = max(8, int(size * SMALLEST_LABEL_SHARE))
    while True:
        font = load_font(font_pixels)
        stroke = max(1, font_pixels // 12)
        width, height, line_height = block_size(lines, font, stroke)
        arrow_height = 2 * line_height
        if (width <= room and height + arrow_height <= room) or font_pixels <= smallest:
            break
        font_pixels = max(smallest, int(font_pixels * 0.85))
    top = centre[1] - (height + arrow_height) / 2
    arrow_width = max(2, font_pixels // 6)
    draw_arrow(draw, (centre[0], top + arrow_height), (centre[0], top), arrow_width)
    draw.text((centre[0] + 3 * arrow_width, top + arrow_height / 4), outline["upright"], font=font,
              fill=ARROW_COLOUR, stroke_width=stroke, stroke_fill=LABEL_STROKE)
    for index, line in enumerate(lines):
        line_width = font.getbbox(line, stroke_width=stroke)[2]
        draw.text((centre[0] - line_width / 2, top + arrow_height + index * line_height), line, font=font,
                  fill=LABEL_COLOUR, stroke_width=stroke, stroke_fill=LABEL_STROKE)


def draw_arrow(draw, start, end, width):
    """An arrow from start to end (pixels) with a filled head."""
    start, end = np.array(start, dtype=float), np.array(end, dtype=float)
    direction = (end - start) / max(np.linalg.norm(end - start), 1e-9)
    across = np.array((-direction[1], direction[0]))
    head = 3.5 * width
    base = end - direction * head
    draw.line([tuple(start), tuple(base)], fill=ARROW_COLOUR, width=width)
    draw.polygon([tuple(end), tuple(base + across * head * 0.6), tuple(base - across * head * 0.6)],
                 fill=ARROW_COLOUR)


def seam_ticks(draw, seams, size):
    """Short ticks across the middle of both sides of every seam: a stripe crossing it must be painted on both."""
    tick = max(4, int(size * TICK_SHARE))
    for pair in seams:
        for start, end in to_pixels(np.array(pair), size):
            middle = (start + end) / 2
            direction = (end - start) / max(np.linalg.norm(end - start), 1e-9)
            across = np.array((-direction[1], direction[0])) * tick
            draw.line([tuple(middle - across), tuple(middle + across)], fill=TICK_COLOUR,
                      width=max(1, int(size * OUTLINE_SHARE)))


def wire_image(document, masks, size):
    """The labelled wire overlay (RGBA, transparent): outlines, seam ticks, names and arrows."""
    from PIL import Image, ImageDraw
    image = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    draw = ImageDraw.Draw(image)
    width = max(1, int(size * OUTLINE_SHARE))
    for outline in document["outlines"]:
        for start, end in to_pixels(np.array(outline["segments"]).reshape(-1, 2, 2), size):
            draw.line([tuple(start), tuple(end)], fill=OUTLINE_COLOUR, width=width)
    seam_ticks(draw, document["seams"], size)
    for outline, mask in zip(document["outlines"], masks):
        draw_label(draw, outline, mask, size)
    return image


def islands_image(document, data, size):
    """Every island in its own colour with a white outline, on black."""
    from PIL import Image, ImageDraw
    image = Image.new("RGB", (size, size), (0, 0, 0))
    draw = ImageDraw.Draw(image)
    for panel in range(len(document["outlines"])):
        hue = (panel * GOLDEN_RATIO_STEP) % 1.0
        colour = tuple(int(channel * 255) for channel in colorsys.hsv_to_rgb(hue, 0.55, 0.85))
        for triangle in to_pixels(data["new_uv"][data["panel"] == panel], size):
            draw.polygon([tuple(point) for point in triangle], fill=colour, outline=colour)
    for outline in document["outlines"]:
        for start, end in to_pixels(np.array(outline["segments"]).reshape(-1, 2, 2), size):
            draw.line([tuple(start), tuple(end)], fill=(255, 255, 255), width=max(1, int(size * OUTLINE_SHARE)))
    return image


def png_bytes(image):
    """An image encoded as PNG bytes."""
    buffer = BytesIO()
    image.save(buffer, "PNG")
    return buffer.getvalue()


def write_ora(path, size, base, wire):
    """An OpenRaster paint kit: mimetype stored first, the stack (wire over base), layers, merged image, thumbnail."""
    layers = (("wire", "data/wire.png"), ("base", "data/base.png"))
    entries = "\n".join(f'  <layer name="{name}" src="{source}" x="0" y="0" opacity="1.0" visibility="visible"/>'
                        for name, source in layers)
    stack = (f'<?xml version="1.0" encoding="UTF-8"?>\n<image version="0.0.3" w="{size}" h="{size}">\n'
             f'<stack>\n{entries}\n</stack>\n</image>\n')
    merged = base.convert("RGBA")
    merged.alpha_composite(wire)
    thumbnail = merged.copy()
    thumbnail.thumbnail((THUMBNAIL_PIXELS, THUMBNAIL_PIXELS))
    with zipfile.ZipFile(path, "w") as archive:
        archive.writestr(zipfile.ZipInfo("mimetype"), ORA_MIMETYPE, compress_type=zipfile.ZIP_STORED)
        archive.writestr("stack.xml", stack, compress_type=zipfile.ZIP_DEFLATED)
        archive.writestr("data/wire.png", png_bytes(wire), compress_type=zipfile.ZIP_STORED)
        archive.writestr("data/base.png", png_bytes(base), compress_type=zipfile.ZIP_STORED)
        archive.writestr("Thumbnails/thumbnail.png", png_bytes(thumbnail), compress_type=zipfile.ZIP_STORED)
        archive.writestr("mergedimage.png", png_bytes(merged), compress_type=zipfile.ZIP_STORED)


def write_sheets(folder, document, data, kit_base):
    """Writes the wire, mask, islands and blank sheets and the .ora kit; returns their file names."""
    from PIL import Image
    size = int(data["resolution"])
    masks = panel_masks(data, len(document["outlines"]), DISTANCE_RASTER)
    paint_mask = triangle_mask(data["new_uv"], size)
    files = {"wire": "template_wire.png", "mask": "template_mask.png", "islands": "template_islands.png",
             "blank": "template_blank.png", "kit": "template_kit.ora"}
    wire = wire_image(document, masks, size)
    wire.save(os.path.join(folder, files["wire"]))
    Image.fromarray(paint_mask.astype(np.uint8) * 255).save(os.path.join(folder, files["mask"]))
    islands_image(document, data, size).save(os.path.join(folder, files["islands"]))
    blank = Image.new("RGB", (size, size), NEUTRAL_GREY)
    blank.save(os.path.join(folder, files["blank"]))
    base = Image.open(kit_base).convert("RGB").resize((size, size), Image.LANCZOS) if kit_base else blank
    write_ora(os.path.join(folder, files["kit"]), size, base, wire)
    return files


# ========================================================================================= re-bake (python3)

def rasterise(new_uvs, size):
    """
    Every texel centre of a size x size sheet inside a template triangle: (flat texel indices, triangle,
    (N, 3) barycentric weights). Rows run from the top of the image (v = 1).
    """
    indices, owners, weights = [], [], []
    for triangle, corners in enumerate(new_uvs.astype(np.float64) * size):
        corners = np.stack((corners[:, 0], size - corners[:, 1]), axis=1)
        low = np.maximum(np.floor(corners.min(axis=0)).astype(int), 0)
        high = np.minimum(np.ceil(corners.max(axis=0)).astype(int), size - 1)
        columns, rows = np.meshgrid(np.arange(low[0], high[0] + 1), np.arange(low[1], high[1] + 1))
        centres = np.stack((columns.ravel() + 0.5, rows.ravel() + 0.5), axis=1)
        barycentric = barycentric_weights(centres, corners)
        inside = np.all(barycentric >= -EDGE_SLACK, axis=1)
        indices.append(rows.ravel()[inside] * size + columns.ravel()[inside])
        owners.append(np.full(int(inside.sum()), triangle))
        weights.append(barycentric[inside])
    indices, owners, weights = np.concatenate(indices), np.concatenate(owners), np.concatenate(weights)
    _, first = np.unique(indices, return_index=True)
    return indices[first], owners[first], weights[first]


def barycentric_weights(points, corners):
    """(N, 3) barycentric weights of 2D points in a triangle (all -1 for a degenerate triangle)."""
    first, second = corners[1] - corners[0], corners[2] - corners[0]
    determinant = first[0] * second[1] - first[1] * second[0]
    if abs(determinant) < 1e-12:
        return np.full((len(points), 3), -1.0)
    offsets = points - corners[0]
    weight_second = (offsets[:, 0] * second[1] - offsets[:, 1] * second[0]) / determinant
    weight_third = (first[0] * offsets[:, 1] - first[1] * offsets[:, 0]) / determinant
    return np.stack((1.0 - weight_second - weight_third, weight_second, weight_third), axis=1)


def interpolate(values, owners, weights):
    """Per-texel interpolation of per-corner triangle values: (T, 3, C) -> (N, C)."""
    return np.einsum("nc,ncd->nd", weights, values[owners])


def sample_bilinear(image, uvs):
    """Bilinear samples (N, C) of an image (H, W, C floats, row 0 at the top) at UVs, wrapping like a repeat sampler."""
    height, width = image.shape[:2]
    columns = (uvs[:, 0] % 1.0) * width - 0.5
    rows = (1.0 - uvs[:, 1] % 1.0) * height - 0.5
    left, top = np.floor(columns).astype(int), np.floor(rows).astype(int)
    across, down = (columns - left)[:, None], (rows - top)[:, None]
    right, bottom = (left + 1) % width, (top + 1) % height
    left, top = left % width, top % height
    upper = image[top, left] * (1.0 - across) + image[top, right] * across
    lower = image[bottom, left] * (1.0 - across) + image[bottom, right] * across
    return upper * (1.0 - down) + lower * down


class TemplateRaster:
    """The template's texels at one size, and the nearest island texel of every other texel (the gutter fill)."""

    def __init__(self, data, size):
        """
        :param data: template_data.npz's arrays.
        :param size: The sheet size in pixels.
        """
        from scipy import ndimage
        self.data = data
        self.size = size
        self.indices, self.owners, self.weights = rasterise(data["new_uv"], size)
        covered = np.zeros(size * size, dtype=bool)
        covered[self.indices] = True
        nearest = ndimage.distance_transform_edt(~covered.reshape(size, size), return_distances=False,
                                                 return_indices=True)
        self.nearest = nearest[0].ravel() * size + nearest[1].ravel()
        self.old_uvs = interpolate(data["old_uv"], self.owners, self.weights)

    def sheet(self, texel_values):
        """A full sheet (size, size, C) from the island texels' values, every other texel filled."""
        sheet = np.zeros((self.size * self.size, texel_values.shape[1]), dtype=np.float32)
        sheet[self.indices] = texel_values
        return sheet[self.nearest].reshape(self.size, self.size, -1)

    def resample(self, image):
        """A map read through the template (colour, alpha and any other channel alike)."""
        return self.sheet(sample_bilinear(image, self.old_uvs).astype(np.float32))

    def renormal(self, image):
        """A tangent-space normal map (OpenGL +Y) moved from the old map's tangent frames to the template's."""
        encoded = sample_bilinear(image[..., :3], self.old_uvs)
        values = np.empty((len(self.indices), 3), dtype=np.float32)
        for start in range(0, len(self.indices), NORMAL_BATCH):
            batch = slice(start, start + NORMAL_BATCH)
            surface = self.to_surface(encoded[batch] * 2.0 - 1.0, "old", batch)
            values[batch] = self.to_tangent_space(surface, "new", batch) * 0.5 + 0.5
        return self.sheet(values)

    def frame(self, which, batch):
        """Per-texel (tangent, bitangent, normal) of one UV map's frame, interpolated."""
        owners, weights = self.owners[batch], self.weights[batch]
        normals = interpolate(self.data["normal"], owners, weights)
        tangents = interpolate(self.data[f"{which}_tangent"], owners, weights)
        signs = interpolate(self.data[f"{which}_sign"][..., None], owners, weights)
        return tangents, np.sign(signs) * np.cross(normals, tangents), normals

    def to_surface(self, tangent_normals, which, batch):
        """Tangent-space normals (N, 3) to unit normals in the model's space."""
        tangents, bitangents, normals = self.frame(which, batch)
        surface = tangent_normals[:, :1] * tangents + tangent_normals[:, 1:2] * bitangents + \
            tangent_normals[:, 2:] * normals
        return surface / np.maximum(np.linalg.norm(surface, axis=1, keepdims=True), 1e-12)

    def to_tangent_space(self, surface_normals, which, batch):
        """Unit normals in the model's space to unit tangent-space normals (x with T x0 + B x1 + N x2 = n)."""
        tangents, bitangents, normals = self.frame(which, batch)
        solved = np.linalg.solve(np.stack((tangents, bitangents, normals), axis=2), surface_normals[..., None])[..., 0]
        return solved / np.maximum(np.linalg.norm(solved, axis=1, keepdims=True), 1e-12)


def read_image(path):
    """An image as (H, W, C) floats 0..1 and its Pillow mode (palette images become RGBA)."""
    from PIL import Image
    with Image.open(path) as image:
        if image.mode not in ("L", "RGB", "RGBA"):
            image = image.convert("RGBA")
        mode = image.mode
        pixels = np.asarray(image, dtype=np.float32) / 255.0
    return (pixels[..., None] if pixels.ndim == 2 else pixels), mode


def write_image(sheet, mode, path):
    """Writes a sheet in a Pillow mode."""
    from PIL import Image
    pixels = np.clip(np.round(sheet * 255.0), 0, 255).astype(np.uint8)
    Image.fromarray(pixels[..., 0] if mode == "L" else pixels).save(path)


def rebake_maps(folder, data, colour_maps, normal_maps):
    """Moves every map onto the template (rebaked/<name>, the source's size and mode); returns the entries."""
    rasters, entries = {}, []
    for path, is_normal in [(path, False) for path in colour_maps] + [(path, True) for path in normal_maps]:
        image, mode = read_image(path)
        size = image.shape[0]
        if image.shape[1] != size:
            raise SystemExit(f"paint_template.py: {path} is not square")
        if size not in rasters:
            rasters[size] = TemplateRaster(data, size)
        if is_normal:
            sheet = rasters[size].renormal(image)
            if mode == "RGBA":
                sheet = np.concatenate((sheet, np.ones(sheet.shape[:2] + (1,), dtype=sheet.dtype)), axis=2)
        else:
            sheet = rasters[size].resample(image)
        target = os.path.join(folder, REBAKE_FOLDER, os.path.basename(path))
        os.makedirs(os.path.dirname(target), exist_ok=True)
        write_image(sheet, mode, target)
        print(f"REBAKED {target} ({size}, {mode}{', normal' if is_normal else ''})")
        entries.append({"source": os.path.abspath(path), "target": target, "size": size, "mode": mode,
                        "normal": is_normal})
    return entries


def finish(arguments):
    """The python3 stage: sheets, paint kit and re-bakes; records them in template.json."""
    folder = os.path.abspath(arguments.out_folder)
    report_path = os.path.join(folder, OUTPUT_REPORT)
    with open(report_path) as handle:
        document = json.load(handle)
    data = dict(np.load(os.path.join(folder, OUTPUT_DATA)))
    rebaked = rebake_maps(folder, data, arguments.rebake, arguments.rebake_normal)
    kit_base = next((entry["target"] for entry in rebaked if not entry["normal"]), None)
    document["sheets"] = write_sheets(folder, document, data, kit_base)
    document["rebaked"] = rebaked
    with open(report_path, "w") as handle:
        json.dump(document, handle, indent=1)
    print(f"SHEETS {', '.join(document['sheets'].values())} in {folder}")


# ======================================================================================= compare (python3)

def difference_metrics(old_path, new_path):
    """
    The render proof's metrics of two renders of one view: the mean channel difference over the model's pixels and
    the worst BLOCK_PIXELS block mean (0..255).
    """
    from PIL import Image
    old = np.asarray(Image.open(old_path).convert("RGB"), dtype=np.float32)
    new = np.asarray(Image.open(new_path).convert("RGB"), dtype=np.float32)
    if old.shape != new.shape:
        raise SystemExit(f"paint_template.py: {old_path} and {new_path} differ in size")
    difference = np.abs(old - new).mean(axis=2)
    background = old[-1, -1]
    model = (np.abs(old - background).max(axis=2) > BACKGROUND_TOLERANCE) | \
        (np.abs(new - background).max(axis=2) > BACKGROUND_TOLERANCE)
    rows, columns = (dimension // BLOCK_PIXELS * BLOCK_PIXELS for dimension in difference.shape)
    blocks = difference[:rows, :columns].reshape(rows // BLOCK_PIXELS, BLOCK_PIXELS, columns // BLOCK_PIXELS,
                                                 BLOCK_PIXELS).mean(axis=(1, 3))
    mean = float(difference[model].mean()) if model.any() else 0.0
    return mean, float(blocks.max())


def compare(arguments):
    """Prints the render proof's metrics and exits 1 when they miss the limits."""
    mean, worst_block = difference_metrics(arguments.old_render, arguments.new_render)
    passed = mean <= arguments.mean and worst_block <= arguments.block
    print(f"MATCH mean {mean:.3f} worst-block {worst_block:.3f} (limits {arguments.mean}, {arguments.block}) "
          f"{'PASS' if passed else 'FAIL'}")
    if not passed:
        raise SystemExit(1)


def parse_python_arguments(argument_list):
    """The python3 command line: finish or compare."""
    parser = argparse.ArgumentParser(prog="paint_template.py")
    stages = parser.add_subparsers(dest="stage", required=True)
    finishing = stages.add_parser("finish", help="sheets, paint kit and re-bakes for a laid-out template")
    finishing.add_argument("out_folder")
    finishing.add_argument("--rebake", action="append", default=[])
    finishing.add_argument("--rebake-normal", action="append", default=[])
    comparing = stages.add_parser("compare", help="the render proof: old render against new render")
    comparing.add_argument("old_render")
    comparing.add_argument("new_render")
    comparing.add_argument("--mean", type=float, default=DEFAULT_MEAN_LIMIT)
    comparing.add_argument("--block", type=float, default=DEFAULT_BLOCK_LIMIT)
    return parser.parse_args(argument_list)


def main():
    """Blender runs the template stage; python3 runs finish or compare."""
    if bpy is not None:
        make_template(parse_blender_arguments(sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []))
        return
    arguments = parse_python_arguments(sys.argv[1:])
    if arguments.stage == "finish":
        finish(arguments)
    else:
        compare(arguments)


if __name__ == "__main__":
    main()
