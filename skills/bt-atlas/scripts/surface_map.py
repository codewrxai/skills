"""
bt-atlas painter mode, step 1: map every texel of one texture sheet back to its point on the 3D model.

A texture sheet is the image one or more materials sample. Every texel centre that a triangle drawn with one of
those materials covers (plus a few texels of padding around each triangle, so mip-maps never pull in unpainted
texels) is recorded once, with the triangle that owns it. paint_skin.py then paints in the model's own 3D frame,
so stripes run straight across seams and text reads the right way round, whatever the UV layout looks like.

Two kinds of texel are flagged, because art placed on them shows up more than once on the model:
  shared_sides  the texel lies inside triangles on both sides of the mirror plane (a mirrored UV island: the left
                and right sides sample the same texels). Symmetric paint is fine there; text or an emblem would show
                mirrored on the other side.
  reused        the texel lies well inside two or more triangles (mirrored islands, stacked islands, repeated parts
                such as both gloves, boots or wheels drawn from one island).
A texel covered by several triangles belongs to the one it lies deepest in; ties go to the triangle on the negative
side of the mirror plane.

Frame: Blender world space after import (right-handed, +Z up, metres as imported). glTF / GLB files import with the
asset's front facing Blender -Y; FBX files keep their authoring axes as the importer converts them. Run with --list
first to see the objects, materials and bounds, and render_views.py to see which side is which.
Rigged models (characters, creatures) are mapped in their rest (bind) pose by default — the T- or A-pose the skin was
authored on, the same every run whatever animation the file opens on; --pose current keeps the pose as imported.

Output .npz (compressed). Per texel, row-major over the sheet (x right, y down; texel = (u * N, (1 - v) * N)):
    x, y                uint16          sheet column / row
    triangle            int32           owning triangle (index into the per-triangle arrays)
    shared_sides        bool            see above
    reused              bool            see above
Per triangle:
    part                uint16          index into part_names (the object the triangle belongs to)
    face_normal         float32 (t, 3)  unit face normal
    corner_normals      float32 (t, 3, 3)  unit vertex normals at the corners (smooth / split normals)
    per_column          float32 (t, 3)  change of 3D position per texel step right (+x)
    per_row             float32 (t, 3)  change of 3D position per texel step down (+y)
    texel_corners       float32 (t, 3, 2)  the corners in sheet texels (x, y)
    corner_positions    float32 (t, 3, 3)  the 3D corners
Metadata: part_names, part_bounds (parts, 2, 3), bounds (2, 3), resolution, materials, mirror_axis (-1 = none),
mirror_centre, frame, source.
A texel's 3D point is exact from its triangle's affine map:
    position = corner_positions[t, 0] + (texel centre - texel_corners[t, 0]) @ (per_column[t], per_row[t])

Usage (headless Blender; the flags matter: without --python-exit-code a failing script still exits 0):
  Blender --background --factory-startup --python-exit-code 1 --python surface_map.py -- <model> --list
  Blender --background --factory-startup --python-exit-code 1 --python surface_map.py -- <model> <out.npz> \
      --material <name> [--material <name> ...] [--objects <glob> ...] [--resolution 4096] [--uv-map <name>] \
      [--mirror-axis x|y|z|none] [--mirror-centre 0] [--pad 6] [--pose rest|current]
<model> is .fbx, .glb, .gltf, .obj or .blend.
"""
import argparse
import fnmatch
import os
import sys

import bpy
import numpy as np

DEFAULT_RESOLUTION = 4096
DEFAULT_PAD = 6.0                       # texels recorded outside each triangle (mip padding)
REUSE_DEPTH = 0.5                       # texels: a texel this deep inside two triangles is reused
DEPTH_TIE = 1e-4                        # texels: a later triangle must lie this much deeper to take a texel over
MINIMUM_UV_DETERMINANT = 1e-9           # texel^2: triangles with less UV area are skipped
MINIMUM_FACE_AREA = 1e-14               # doubled area: 3D-degenerate triangles have no normal and are skipped
SIDE_DEAD_BAND_SHARE = 1e-3             # of the model's size: triangle centres this close to the mirror plane are
                                        # on neither side
AXES = {"x": 0, "y": 1, "z": 2, "none": -1}
FRAME = "Blender world space after import: right-handed, +Z up"


def main():
    """Parses the arguments after `--` and lists the model or writes the map."""
    arguments = parse_arguments(sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else [])
    import_model(arguments.model)
    rigs = set_pose(arguments.pose)
    if arguments.list:
        list_model(rigs, arguments.pose)
        return
    if not arguments.output or not arguments.material:
        raise SystemExit("surface_map.py: give <out.npz> and at least one --material (run --list to see them)")
    triangles = sheet_triangles(arguments.material, arguments.objects, arguments.uv_map, arguments.resolution)
    records = map_sheet(triangles, arguments)
    write_map(arguments, triangles, records)


def parse_arguments(argument_list):
    """The command line (module docstring)."""
    parser = argparse.ArgumentParser(prog="surface_map.py", description=__doc__.split("\n\n")[0])
    parser.add_argument("model")
    parser.add_argument("output", nargs="?")
    parser.add_argument("--list", action="store_true", help="print objects, materials and bounds, write nothing")
    parser.add_argument("--material", action="append", help="material drawn with this sheet (repeatable)")
    parser.add_argument("--objects", action="append", help="only objects whose name matches this glob (repeatable)")
    parser.add_argument("--resolution", type=int, default=DEFAULT_RESOLUTION, help="sheet texels per side")
    parser.add_argument("--uv-map", help="UV map name (default: the active render UV map)")
    parser.add_argument("--mirror-axis", choices=sorted(AXES), default="x", help="axis across the mirror plane")
    parser.add_argument("--mirror-centre", type=float, default=0.0, help="the mirror plane's coordinate")
    parser.add_argument("--pad", type=float, default=DEFAULT_PAD, help="texels recorded outside each triangle")
    parser.add_argument("--pose", choices=("rest", "current"), default="rest",
                        help="rigged models: paint in the rest (bind) pose (default) or the pose the file opens in")
    return parser.parse_args(argument_list)


# ---------------------------------------------------------------- import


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
        raise SystemExit(f"surface_map.py: unsupported model type {extension}")


def set_pose(pose):
    """Puts every armature in its rest (bind) pose, or leaves the imported pose with "current"; returns the rigs."""
    rigs = [obj for obj in bpy.context.scene.objects if obj.type == "ARMATURE"]
    for rig in rigs:
        rig.data.pose_position = "REST" if pose == "rest" else "POSE"
    bpy.context.view_layer.update()
    return rigs


def mesh_objects():
    """Every mesh object in the scene, by name."""
    return sorted((obj for obj in bpy.context.scene.objects if obj.type == "MESH"), key=lambda obj: obj.name)


def list_model(rigs, pose):
    """Prints each rig, then each mesh object's materials, UV maps, triangle count and world bounds."""
    for rig in rigs:
        print(f"RIG {rig.name}: {len(rig.data.bones)} bones, mapped in its {pose} pose")
    depsgraph = bpy.context.evaluated_depsgraph_get()
    everything = []
    for obj in mesh_objects():
        evaluated = obj.evaluated_get(depsgraph)
        mesh = evaluated.to_mesh()
        corners = world_corners(mesh, evaluated.matrix_world)
        everything.append(corners)
        materials = [material.name if material else "<none>" for material in mesh.materials]
        uv_maps = [layer.name + (" (render)" if layer.active_render else "") for layer in mesh.uv_layers]
        mesh.calc_loop_triangles()
        print(f"OBJECT {obj.name}: {len(mesh.loop_triangles)} triangles, materials {materials}, uv maps {uv_maps}, "
              f"min {corners.min(axis=0).round(4).tolist()} max {corners.max(axis=0).round(4).tolist()}")
        evaluated.to_mesh_clear()
    if everything:
        corners = np.concatenate(everything)
        print(f"MODEL min {corners.min(axis=0).round(4).tolist()} max {corners.max(axis=0).round(4).tolist()} "
              f"({FRAME})")


def world_corners(mesh, matrix_world):
    """(vertices x 3) world-space vertex positions."""
    local = np.empty(len(mesh.vertices) * 3)
    mesh.vertices.foreach_get("co", local)
    local = local.reshape(-1, 3)
    matrix = np.array(matrix_world)
    return local @ matrix[:3, :3].T + matrix[:3, 3]


# ---------------------------------------------------------------- triangles


def sheet_triangles(material_names, object_globs, uv_map, resolution):
    """
    Every triangle drawn with one of the materials (in the objects that match the globs): dict of texel corners
    (t, 3, 2), world corners (t, 3, 3), corner normals (t, 3, 3), unit face normals (t, 3), part codes (t,), plus
    part_names and the per-part bounds.
    """
    depsgraph = bpy.context.evaluated_depsgraph_get()
    pieces, part_names, part_bounds = [], [], []
    for obj in mesh_objects():
        if object_globs and not any(fnmatch.fnmatchcase(obj.name, pattern) for pattern in object_globs):
            continue
        evaluated = obj.evaluated_get(depsgraph)
        mesh = evaluated.to_mesh()
        piece = object_triangles(mesh, evaluated.matrix_world, set(material_names), uv_map, resolution, obj.name)
        evaluated.to_mesh_clear()
        if piece is None:
            continue
        piece["parts"] = np.full(len(piece["points"]), len(part_names), np.uint16)
        corners = piece["points"].reshape(-1, 3)
        part_bounds.append([corners.min(axis=0), corners.max(axis=0)])
        part_names.append(obj.name)
        pieces.append(piece)
    if not pieces:
        raise SystemExit(f"surface_map.py: no triangle uses {sorted(material_names)} (run --list)")
    triangles = {key: np.concatenate([piece[key] for piece in pieces]) for key in pieces[0]}
    triangles["part_names"] = part_names
    triangles["part_bounds"] = np.array(part_bounds, np.float32)
    return triangles


def object_triangles(mesh, matrix_world, material_names, uv_map, resolution, object_name):
    """One object's triangles drawn with the materials, in world space, or None when it has none."""
    slots = [index for index, material in enumerate(mesh.materials) if material and material.name in material_names]
    if not slots:
        return None
    layer = uv_layer(mesh, uv_map, object_name)
    mesh.calc_loop_triangles()
    count = len(mesh.loop_triangles)
    loops = np.empty(count * 3, np.int64)
    mesh.loop_triangles.foreach_get("loops", loops)
    loops = loops.reshape(-1, 3)
    material_index = np.empty(count, np.int64)
    mesh.loop_triangles.foreach_get("material_index", material_index)
    keep = np.isin(material_index, slots)
    if not keep.any():
        return None
    loops = loops[keep]
    loop_vertices = np.empty(len(mesh.loops), np.int64)
    mesh.loops.foreach_get("vertex_index", loop_vertices)
    uvs = np.empty(len(mesh.loops) * 2)
    layer.data.foreach_get("uv", uvs)
    uvs = uvs.reshape(-1, 2)
    normals = np.empty(len(mesh.loops) * 3)
    mesh.corner_normals.foreach_get("vector", normals)
    normals = normals.reshape(-1, 3)
    matrix = np.array(matrix_world)
    points = world_corners(mesh, matrix_world)[loop_vertices[loops]]
    normal_matrix = np.linalg.inv(matrix[:3, :3]).T                    # normals transform by the inverse transpose
    corner_normals = unit_rows(normals[loops].reshape(-1, 3) @ normal_matrix.T).reshape(-1, 3, 3)
    texel_uvs = uvs[loops]
    texels = np.stack([texel_uvs[..., 0] * resolution, (1.0 - texel_uvs[..., 1]) * resolution], axis=-1)
    face_normals = np.cross(points[:, 1] - points[:, 0], points[:, 2] - points[:, 0])
    lengths = np.linalg.norm(face_normals, axis=1)
    solid = lengths > MINIMUM_FACE_AREA
    return {"texels": texels[solid], "points": points[solid], "corner_normals": corner_normals[solid],
            "normals": face_normals[solid] / lengths[solid, None]}


def uv_layer(mesh, uv_map, object_name):
    """The named UV map, else the active render one."""
    if uv_map:
        if uv_map not in mesh.uv_layers:
            raise SystemExit(f"surface_map.py: {object_name} has no UV map {uv_map}")
        return mesh.uv_layers[uv_map]
    for layer in mesh.uv_layers:
        if layer.active_render:
            return layer
    if not mesh.uv_layers:
        raise SystemExit(f"surface_map.py: {object_name} has no UV map")
    return mesh.uv_layers[0]


def unit_rows(vectors):
    """Each row scaled to length 1 (zero rows stay zero)."""
    lengths = np.linalg.norm(vectors, axis=1, keepdims=True)
    return np.divide(vectors, lengths, out=np.zeros_like(vectors), where=lengths > 0)


# ---------------------------------------------------------------- texels


def map_sheet(triangles, arguments):
    """The per-texel records (module docstring) of the sheet's triangles."""
    resolution = arguments.resolution
    best_depth = np.full((resolution, resolution), -np.inf, np.float32)
    owner = np.full((resolution, resolution), -1, np.int32)
    deep_count = np.zeros((resolution, resolution), np.uint8)
    covered_negative = np.zeros((resolution, resolution), bool)
    covered_positive = np.zeros((resolution, resolution), bool)
    axis = AXES[arguments.mirror_axis]
    corners = triangles["points"].reshape(-1, 3)
    dead_band = SIDE_DEAD_BAND_SHARE * float(np.linalg.norm(corners.max(axis=0) - corners.min(axis=0)))
    side = (triangles["points"][:, :, axis].mean(axis=1) - arguments.mirror_centre) if axis >= 0 \
        else np.zeros(len(triangles["points"]))
    linear_maps = np.zeros((len(side), 3, 2))
    for index in np.argsort(side, kind="stable"):                   # the negative side first: it wins ties
        footprint = triangle_footprint(triangles["texels"][index], resolution, arguments.pad)
        if footprint is None:
            continue
        rows, columns, depth, to_barycentric = footprint
        corner_points = triangles["points"][index]
        linear_maps[index] = np.column_stack([corner_points[1] - corner_points[0],
                                              corner_points[2] - corner_points[0]]) @ to_barycentric
        takes = depth > best_depth[rows, columns] + DEPTH_TIE
        best_depth[rows[takes], columns[takes]] = depth[takes]
        owner[rows[takes], columns[takes]] = index
        deep = depth >= REUSE_DEPTH
        deep_count[rows[deep], columns[deep]] = np.minimum(deep_count[rows[deep], columns[deep]], 254) + 1
        inside = depth >= 0
        if side[index] < -dead_band:
            covered_negative[rows[inside], columns[inside]] = True
        elif side[index] > dead_band:
            covered_positive[rows[inside], columns[inside]] = True
    rows, columns = np.nonzero(owner >= 0)
    return {
        "x": columns.astype(np.uint16), "y": rows.astype(np.uint16), "triangle": owner[rows, columns],
        "shared_sides": (covered_negative & covered_positive)[rows, columns],
        "reused": (deep_count >= 2)[rows, columns],
        "per_column": linear_maps[:, :, 0].astype(np.float32), "per_row": linear_maps[:, :, 1].astype(np.float32),
    }


def triangle_footprint(texel_corners, resolution, pad):
    """
    (rows, columns, signed depth in texels, texel-to-barycentric matrix) of the texel centres within `pad` texels of
    one UV triangle, or None for a triangle with no UV area. Depth is the distance to the nearest edge, negative
    outside.
    """
    edges = np.column_stack([texel_corners[1] - texel_corners[0], texel_corners[2] - texel_corners[0]])
    determinant = np.linalg.det(edges)
    if abs(determinant) < MINIMUM_UV_DETERMINANT:
        return None
    to_barycentric = np.linalg.inv(edges)
    lowest = np.maximum(np.floor(texel_corners.min(axis=0) - pad).astype(int), 0)
    highest = np.minimum(np.ceil(texel_corners.max(axis=0) + pad).astype(int), resolution - 1)
    if np.any(highest < lowest):
        return None
    columns, rows = np.meshgrid(np.arange(lowest[0], highest[0] + 1), np.arange(lowest[1], highest[1] + 1))
    columns, rows = columns.ravel(), rows.ravel()
    offsets = np.column_stack([columns + 0.5, rows + 0.5]) - texel_corners[0]
    weights_12 = offsets @ to_barycentric.T
    weights = np.column_stack([1.0 - weights_12.sum(axis=1), weights_12])
    # Distance to each edge = barycentric weight x the altitude onto that edge.
    opposite_edges = texel_corners[[1, 2, 0]] - texel_corners[[2, 0, 1]]
    altitudes = abs(determinant) / np.linalg.norm(opposite_edges, axis=1)
    depth = (weights * altitudes).min(axis=1)
    keep = depth >= -pad
    return rows[keep], columns[keep], depth[keep], to_barycentric


# ---------------------------------------------------------------- output


def write_map(arguments, triangles, records):
    """Writes the .npz and prints one summary line per part plus the flags."""
    corners = triangles["points"].reshape(-1, 3)
    arrays = {
        "x": records["x"], "y": records["y"], "triangle": records["triangle"],
        "shared_sides": records["shared_sides"], "reused": records["reused"],
        "part": triangles["parts"], "face_normal": triangles["normals"].astype(np.float32),
        "corner_normals": triangles["corner_normals"].astype(np.float32),
        "per_column": records["per_column"], "per_row": records["per_row"],
        "texel_corners": triangles["texels"].astype(np.float32),
        "corner_positions": triangles["points"].astype(np.float32),
        "part_names": np.array(triangles["part_names"]), "part_bounds": triangles["part_bounds"],
        "bounds": np.array([corners.min(axis=0), corners.max(axis=0)], np.float32),
        "resolution": np.array(arguments.resolution), "materials": np.array(arguments.material),
        "mirror_axis": np.array(AXES[arguments.mirror_axis]), "mirror_centre": np.array(arguments.mirror_centre),
        "frame": np.array(FRAME), "source": np.array(os.path.abspath(arguments.model)),
    }
    os.makedirs(os.path.dirname(os.path.abspath(arguments.output)), exist_ok=True)
    np.savez_compressed(arguments.output, **arrays)
    texel_parts = triangles["parts"][records["triangle"]]
    for code, name in enumerate(triangles["part_names"]):
        low, high = triangles["part_bounds"][code]
        note = "" if np.count_nonzero(texel_parts == code) else " (every texel owned by another part: reused UVs)"
        print(f"PART {name}: {int(np.count_nonzero(texel_parts == code))} texels{note}, "
              f"min {np.round(low.astype(float), 4).tolist()} max {np.round(high.astype(float), 4).tolist()}")
    print(f"SHEET {len(records['x'])} texels of {arguments.resolution}^2, "
          f"shared_sides {int(records['shared_sides'].sum())}, reused {int(records['reused'].sum())}, "
          f"model min {corners.min(axis=0).round(4).tolist()} max {corners.max(axis=0).round(4).tolist()}")
    print(f"WROTE {arguments.output} ({os.path.getsize(arguments.output) / 1e6:.1f} MB)")


main()
