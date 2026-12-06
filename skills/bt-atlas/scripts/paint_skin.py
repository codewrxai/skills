#!/usr/bin/env python3
"""
bt-atlas painter mode, step 2: paint skins in the model's 3D frame from a JSON design file — character outfits and
team kits, armour and creature markings, vehicle liveries, prop and weapon finishes: any model, any number of variants.

Every texel that surface_map.py mapped knows its 3D point, normal and the object (part) it belongs to, so a design
says WHERE paint goes in model space (a band round the chest, everything facing up, the left side, one named part)
instead of in UV space. Bands and stripes therefore run straight across UV seams, symmetric designs come out
symmetric, and decals (images, text, discs) are projected onto the surface so they read the right way round from the
side that shows them, even on a mirrored UV layout. Texels the paint mask leaves out keep the base texture exactly.

Painting runs at the map's resolution (usually 4096) and is area-downsampled to the output size, and every texel an
edge or a decal runs through is supersampled (N x N points across the texel), so edges are anti-aliased.

Design file (JSON; paths are relative to it; every key below the first block is optional):
  {
    "surfaces": "outfit_map.npz",          surface_map.py output
    "base": "outfit_albedo.png",             the texture the skins start from (kept outside the paint mask)
    "size": 2048,                          output size (default: the base's)
    "mask": {"source": "all"},             which texels a skin may paint, 0..1 (see MASK SOURCES)
    "paintWhere": <selector>,              optional 3D restriction of the mask
    "shade": {"source": "base", "reference": "median"},   multiply paint by the base's shading (see SHADE)
    "alpha": "base",                       output alpha: "base" (copy it), "opaque" or "none" (RGB)
    "supersamples": 4,
    "palettes": {"red": {"primary": "#D62718", "secondary": "#1F4FBF", "number": "1"}},
    "styles": {"Home": {"layers": [...]}},
    "skins": [{"name": "red-home", "palette": "red", "style": "Home",
                  "output": "out/{palette}_{style}.png"}],
    "layers": [...], "output": "out.png"   a single skin without palettes / styles
  }
A skin entry may override any top-level key (base, mask, shade, size, ...). "$key" anywhere in its layers is
replaced by the entry's "variables", then its palette; "{key}" in "output" by the entry's own fields.

LAYERS, composited in order (later layers on top):
  {"type": "fill", "colour": "#RRGGBB", "where": <selector>, "opacity": 1.0}
  {"type": "decal", "name": "chest crest",
   art, one of:  "image": "emblem.png"     RGBA (straight alpha)
                 "text": "1", "font": "Bold.ttf", "colour": "#FFF", "outline": {"colour": "#000", "width": 0.08}
                 "shape": "disc" | "rect", "colour": "#FFF", "border": {"colour": "#000", "width": 0.1}
   placement:    "centre": [x, y, z], "normal": [x, y, z] (the way the surface faces),
                 "up": [0, 0, 1] (which way is up on the art; default +Z, Blender's up),
                 "right": [x, y, z] (optional: overrides the computed right), "rotation": degrees,
                 "width": w and/or "height": h (model units; one of them keeps the art's aspect),
                 "depth": d (how far off its plane it reaches; default 2 % of the model's size),
                 "facing": 0.35 (only texels whose normal faces the decal's normal at least this much),
                 "mirror": true (also place the mirror image on the other side, still reading correctly),
                 "allowShared": false (see CHECKS)}
  A decal reads correctly for a viewer looking at it against its normal with "up" pointing up: its right is that
  viewer's right (right-handed frame: right = cross(-normal, up)).
SELECTORS (every key given must hold):
  "parts": ["*Helmet*"]                                     object names (glob)
  "box": {"min": [x, y, z], "max": [x, y, z]}                use null for an open side
  "facing": {"direction": [0, 0, 1], "min": 0.5, "max": 1}   the normal's cosine to a direction
  "plane": {"point": [..], "normal": [..]}                   the half-space the normal points into
  "band": {"point": [..], "normal": [..], "width": w, "offset": 0}   |signed distance - offset| <= w / 2: stripes,
                                                             pinstripes, slashes (tilt the normal)
  "radial": {"centre": [..], "axis": [..], "min": r0, "max": r1}     distance from a line: arm / leg / tail rings,
                                                             cuffs, rims, tubes
  "symmetric": true                                          test the point reflected onto the positive side of the
                                                             mirror plane (left and right get the same paint)
  "any": [<selector>, ...], "not": <selector>
MASK SOURCES ({"source": ...}):
  "all"                                    every mapped texel
  "image", "path", "invert": false         a greyscale image, white = paint
  "alpha", "path" (default base), "paint": "transparent" | "opaque"    a texture's alpha channel
  "disagreement", "paths": [...], "threshold": 24, "minIsland": 1500, "close": 2
                                           paint where several existing skins of the same layout differ: exactly
                                           the paintable area (what stays alike — faces, hands, tyres, trim,
                                           mechanical parts — is kept)
SHADE: {"source": "base" | path, "reference": "median" | value 0..255, "min": 0.0, "max": 1.5}
  paint x (source HSV value / reference), so baked ambient occlusion, cloth folds and panel lines in a grey or
  coloured base
  survive the repaint; "median" is the median value over the painted texels.
CHECKS (the run fails, naming the layer, rather than ship a broken skin):
  - a decal that lands on no texel (wrong centre, normal or facing);
  - a decal on texels that show more than once (mirrored or reused islands) unless "allowShared": it would appear
    mirrored or duplicated elsewhere; move it onto texels only one side uses;
  - warnings: a decal partly outside the paint mask, a non-symmetric fill on shared texels (only one side's paint can
    show there).

Usage:
  python3 paint_skin.py <design.json> [--only <skin name> ...] [--jobs N] [--preview <contact_sheet.png>]
  python3 paint_skin.py --describe <surfaces.npz> [--debug <png>]
--describe prints the parts, their bounds and the mirror flags; --debug writes the sheet with mapped texels grey,
mirrored-shared texels red and other reused texels orange.
"""
import argparse
import fnmatch
import json
import os
import sys
from concurrent.futures import ProcessPoolExecutor
from dataclasses import dataclass


def ensure_dependencies():
    """Installs Pillow, numpy and scipy on first run, so only Python itself is needed."""
    import importlib
    import subprocess
    for module, package in (("PIL", "pillow"), ("numpy", "numpy"), ("scipy", "scipy")):
        try:
            importlib.import_module(module)
        except ImportError:
            print(f"[painter] installing missing dependency: {package} ...")
            subprocess.check_call([sys.executable, "-m", "pip", "install", "--user", "--quiet", package])


ensure_dependencies()

import numpy as np                                            # noqa: E402
from PIL import Image, ImageDraw, ImageFont                   # noqa: E402
from scipy import ndimage                                     # noqa: E402

CHUNK_TEXELS = 250000               # texels painted at once (bounds the memory of the supersample grids)
CORNER_STEPS = ((-0.5, -0.5), (0.5, -0.5), (-0.5, 0.5), (0.5, 0.5))
EDGE_TOLERANCE = 1.0 / 255.0        # corner colours further apart than this make a texel an edge texel
DEFAULT_SUPERSAMPLES = 4
DEFAULT_DECAL_DEPTH_SHARE = 0.02    # of the model's diagonal
DEFAULT_DECAL_FACING = 0.35
DEFAULT_UP = (0.0, 0.0, 1.0)
DECAL_COVERED_ALPHA = 0.5           # a texel this much under a decal counts as covered
MASK_PAINT_LEVEL = 0.5              # mask weight at or above this counts as paint (median shade, checks)
TEXT_ART_HEIGHT = 256               # pixels of cap height text art is drawn at
SHAPE_ART_SIZE = 512
DISAGREEMENT_DEFAULTS = {"threshold": 24.0, "minIsland": 1500, "close": 2}
FONT_CANDIDATES = (
    "/System/Library/Fonts/Supplemental/Arial Bold.ttf", "/System/Library/Fonts/Helvetica.ttc",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf", "/usr/share/fonts/dejavu/DejaVuSans-Bold.ttf",
    "C:/Windows/Fonts/arialbd.ttf",
)
PREVIEW_CELL = 512
PREVIEW_HEADER = 28
DEBUG_COLOURS = {"mapped": (110, 110, 110), "shared": (230, 40, 40), "reused": (240, 150, 30)}


def main():
    """Parses the command line and runs the command."""
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("design", nargs="?", help="design JSON")
    parser.add_argument("--describe", metavar="SURFACES", help="print a surface map's parts and flags")
    parser.add_argument("--debug", metavar="PNG", help="--describe: write the flag map")
    parser.add_argument("--only", action="append", help="paint only this skin (repeatable)")
    parser.add_argument("--jobs", type=int, default=1, help="skins painted in parallel processes")
    parser.add_argument("--preview", metavar="PNG", help="contact sheet of the written skins")
    arguments = parser.parse_args()
    if arguments.describe:
        describe(arguments.describe, arguments.debug)
        return
    if not arguments.design:
        parser.error("give a design JSON or --describe <surfaces.npz>")
    skins = expand_design(arguments.design, arguments.only)
    if arguments.jobs > 1 and len(skins) > 1:
        with ProcessPoolExecutor(max_workers=arguments.jobs) as pool:
            results = list(pool.map(paint_skin_job, skins))
    else:
        results = [paint_skin_job(skin) for skin in skins]
    failed = [result for result in results if result["errors"]]
    for result in results:
        for warning in result["warnings"]:
            print(f"WARNING [{result['name']}] {warning}")
        for error in result["errors"]:
            print(f"ERROR [{result['name']}] {error}")
        if not result["errors"]:
            print(f"WROTE {result['output']}")
    if arguments.preview and len(failed) < len(results):
        write_preview([result for result in results if not result["errors"]], arguments.preview)
        print(f"WROTE {arguments.preview}")
    if failed:
        sys.exit(1)


# ---------------------------------------------------------------- design


def expand_design(design_path, only=None):
    """The design's skins, each a complete dict (top-level keys merged under its own, variables resolved)."""
    with open(design_path, encoding="utf-8") as design_file:
        design = json.load(design_file)
    folder = os.path.dirname(os.path.abspath(design_path))
    shared = {key: value for key, value in design.items() if key not in ("palettes", "styles", "skins")}
    entries = design.get("skins") or [{"name": os.path.splitext(os.path.basename(design_path))[0]}]
    skins = []
    for entry in entries:
        skin = {**shared, **entry}
        name = skin.get("name") or "{palette}_{style}".format(**{"palette": "", "style": "", **skin})
        skin["name"] = name
        if only and name not in only:
            continue
        palette = skin.get("palette") or {}
        if isinstance(palette, str):
            if palette not in design.get("palettes", {}):
                raise SystemExit(f"skin {name}: unknown palette {palette}")
            palette = design["palettes"][palette]
        if "style" in skin and "layers" not in entry:
            if skin["style"] not in design.get("styles", {}):
                raise SystemExit(f"skin {name}: unknown style {skin['style']}")
            skin["layers"] = design["styles"][skin["style"]]["layers"]
        variables = {**palette, **skin.get("variables", {})}
        skin["layers"] = resolve_variables(skin.get("layers", []), variables, name)
        skin["paintWhere"] = resolve_variables(skin.get("paintWhere"), variables, name)
        fields = {key: value for key, value in skin.items() if isinstance(value, (str, int, float))}
        if "output" not in skin:
            raise SystemExit(f"skin {name}: no output path")
        skin["output"] = absolute(folder, skin["output"].format(**fields))
        skin["folder"] = folder
        skins.append(skin)
    if not skins:
        raise SystemExit("no skin to paint (check --only)")
    return skins


def resolve_variables(value, variables, skin_name):
    """`value` with every "$name" string replaced by variables[name] (recursively)."""
    if isinstance(value, str) and value.startswith("$"):
        key = value[1:]
        if key not in variables:
            raise SystemExit(f"skin {skin_name}: no variable or palette entry '{key}'")
        return variables[key]
    if isinstance(value, list):
        return [resolve_variables(item, variables, skin_name) for item in value]
    if isinstance(value, dict):
        return {key: resolve_variables(item, variables, skin_name) for key, item in value.items()}
    return value


def absolute(folder, path):
    """`path` resolved against the design's folder."""
    return path if os.path.isabs(path) else os.path.normpath(os.path.join(folder, path))


# ---------------------------------------------------------------- surfaces


@dataclass
class SurfaceMap:
    """A surface_map.py sheet: per texel rows / columns / triangle / flags, per triangle maps, metadata."""
    rows: np.ndarray
    columns: np.ndarray
    triangle: np.ndarray
    shared_sides: np.ndarray
    reused: np.ndarray
    part_of_triangle: np.ndarray
    corner_normals: np.ndarray
    per_column: np.ndarray
    per_row: np.ndarray
    texel_corners: np.ndarray
    corner_positions: np.ndarray
    to_barycentric: np.ndarray
    part_names: list
    part_bounds: np.ndarray
    bounds: np.ndarray
    resolution: int
    mirror_axis: int
    mirror_centre: float

    @property
    def diagonal(self):
        """Length of the model's bounding-box diagonal."""
        return float(np.linalg.norm(self.bounds[1] - self.bounds[0]))


SURFACE_MAPS = {}                   # path -> SurfaceMap, so skins painted in one process share one load


def load_surface_map(path):
    """Loads a surface_map.py .npz (once per process)."""
    if path not in SURFACE_MAPS:
        SURFACE_MAPS[path] = read_surface_map(path)
    return SURFACE_MAPS[path]


def read_surface_map(path):
    """Reads a surface_map.py .npz."""
    with np.load(path) as data:
        texel_corners = data["texel_corners"].astype(np.float64)
        edges = np.stack([texel_corners[:, 1] - texel_corners[:, 0], texel_corners[:, 2] - texel_corners[:, 0]], axis=2)
        determinants = np.linalg.det(edges)
        safe = np.abs(determinants) > 1e-12
        to_barycentric = np.zeros_like(edges)
        to_barycentric[safe] = np.linalg.inv(edges[safe])
        return SurfaceMap(
            rows=data["y"].astype(np.int64), columns=data["x"].astype(np.int64), triangle=data["triangle"],
            shared_sides=data["shared_sides"], reused=data["reused"], part_of_triangle=data["part"],
            corner_normals=data["corner_normals"], per_column=data["per_column"].astype(np.float64),
            per_row=data["per_row"].astype(np.float64), texel_corners=texel_corners,
            corner_positions=data["corner_positions"].astype(np.float64), to_barycentric=to_barycentric,
            part_names=[str(name) for name in data["part_names"]], part_bounds=data["part_bounds"],
            bounds=data["bounds"].astype(np.float64), resolution=int(data["resolution"]),
            mirror_axis=int(data["mirror_axis"]), mirror_centre=float(data["mirror_centre"]))


@dataclass
class Texels:
    """A batch of texels with their 3D samples."""
    rows: np.ndarray
    columns: np.ndarray
    position: np.ndarray
    normal: np.ndarray
    per_column: np.ndarray
    per_row: np.ndarray
    part: np.ndarray
    shared_sides: np.ndarray
    reused: np.ndarray
    weight: np.ndarray

    def __len__(self):
        return len(self.rows)

    def subset(self, selection):
        """The texels where `selection` holds."""
        return Texels(*(getattr(self, field)[selection] for field in self.__dataclass_fields__))


def texel_samples(surfaces, indices, weight):
    """Texels (3D point, interpolated normal, derivatives, part, flags) for surface-map indices."""
    triangle = surfaces.triangle[indices]
    centres = np.column_stack([surfaces.columns[indices] + 0.5, surfaces.rows[indices] + 0.5])
    offsets = centres - surfaces.texel_corners[triangle, 0]
    per_column, per_row = surfaces.per_column[triangle], surfaces.per_row[triangle]
    position = surfaces.corner_positions[triangle, 0] + offsets[:, :1] * per_column + offsets[:, 1:] * per_row
    weights_12 = np.einsum("tij,tj->ti", surfaces.to_barycentric[triangle], offsets)
    weights = np.clip(np.column_stack([1.0 - weights_12.sum(axis=1), weights_12]), 0.0, 1.0)
    weights /= np.maximum(weights.sum(axis=1, keepdims=True), 1e-9)
    normal = unit_rows(np.einsum("ti,tij->tj", weights, surfaces.corner_normals[triangle].astype(np.float64)))
    return Texels(surfaces.rows[indices], surfaces.columns[indices], position, normal, per_column, per_row,
                  surfaces.part_of_triangle[triangle], surfaces.shared_sides[indices], surfaces.reused[indices],
                  weight[surfaces.rows[indices], surfaces.columns[indices]])


def unit(vector):
    """The vector scaled to length 1."""
    vector = np.asarray(vector, np.float64)
    length = np.linalg.norm(vector)
    if length == 0:
        raise ValueError("zero-length direction in the design")
    return vector / length


def unit_rows(vectors):
    """Each row scaled to length 1 (zero rows stay zero)."""
    lengths = np.linalg.norm(vectors, axis=1, keepdims=True)
    return np.divide(vectors, lengths, out=np.zeros_like(vectors), where=lengths > 0)


# ---------------------------------------------------------------- selectors


class Selector:
    """A compiled selector (module docstring): `test(points, normals, parts)` -> bool array."""

    def __init__(self, spec, surfaces):
        self.spec = spec or {}
        self.surfaces = surfaces
        unknown = set(self.spec) - {"parts", "box", "facing", "plane", "band", "radial", "symmetric", "any", "not",
                                    "all"}
        if unknown:
            raise ValueError(f"unknown selector keys {sorted(unknown)}")
        self.part_codes = None
        if "parts" in self.spec:
            patterns = self.spec["parts"] if isinstance(self.spec["parts"], list) else [self.spec["parts"]]
            self.part_codes = [code for code, name in enumerate(surfaces.part_names)
                               if any(fnmatch.fnmatchcase(name, pattern) for pattern in patterns)]
            if not self.part_codes:
                raise ValueError(f"no part matches {patterns} (parts: {surfaces.part_names})")
        self.children_any = [Selector(child, surfaces) for child in self.spec.get("any", [])]
        self.children_all = [Selector(child, surfaces) for child in self.spec.get("all", [])]
        self.child_not = Selector(self.spec["not"], surfaces) if "not" in self.spec else None

    @property
    def symmetric(self):
        """True when the selector paints both sides of the mirror plane alike."""
        if self.spec.get("symmetric"):
            return True
        geometric = {"parts", "box", "facing", "plane", "band", "radial"} & set(self.spec)
        children = self.children_any + self.children_all + ([self.child_not] if self.child_not else [])
        return not geometric and all(child.symmetric for child in children)

    def test(self, points, normals, parts):
        """Bool array: which points the selector picks."""
        spec = self.spec
        if spec.get("symmetric"):
            points, normals = reflect_to_positive(points, normals, self.surfaces)
        keep = np.ones(len(points), bool)
        if self.part_codes is not None:
            keep &= np.isin(parts, self.part_codes)
        if "box" in spec:
            for axis in range(3):
                low, high = (spec["box"].get("min") or [None] * 3)[axis], (spec["box"].get("max") or [None] * 3)[axis]
                if low is not None:
                    keep &= points[:, axis] >= low
                if high is not None:
                    keep &= points[:, axis] <= high
        if "facing" in spec:
            cosine = normals @ unit(spec["facing"]["direction"])
            keep &= (cosine >= spec["facing"].get("min", -1.0)) & (cosine <= spec["facing"].get("max", 1.0))
        if "plane" in spec:
            keep &= (points - np.asarray(spec["plane"]["point"], np.float64)) @ unit(spec["plane"]["normal"]) >= 0.0
        if "band" in spec:
            band = spec["band"]
            distance = (points - np.asarray(band["point"], np.float64)) @ unit(band["normal"]) - band.get("offset", 0.0)
            keep &= np.abs(distance) <= band["width"] / 2.0
        if "radial" in spec:
            radial = spec["radial"]
            offsets = points - np.asarray(radial["centre"], np.float64)
            axis_direction = unit(radial["axis"])
            radius = np.linalg.norm(offsets - np.outer(offsets @ axis_direction, axis_direction), axis=1)
            keep &= (radius >= radial.get("min", 0.0)) & (radius <= radial.get("max", np.inf))
        if self.children_any:
            any_match = np.zeros(len(points), bool)
            for child in self.children_any:
                any_match |= child.test(points, normals, parts)
            keep &= any_match
        for child in self.children_all:
            keep &= child.test(points, normals, parts)
        if self.child_not is not None:
            keep &= ~self.child_not.test(points, normals, parts)
        return keep


def reflect_to_positive(points, normals, surfaces):
    """Points (and their normals) on the negative side of the mirror plane reflected onto the positive side."""
    axis = surfaces.mirror_axis
    if axis < 0:
        raise ValueError("'symmetric' needs a surface map made with a mirror axis")
    negative = points[:, axis] < surfaces.mirror_centre
    if not negative.any():
        return points, normals
    points, normals = points.copy(), normals.copy()
    points[negative, axis] = 2.0 * surfaces.mirror_centre - points[negative, axis]
    normals[negative, axis] = -normals[negative, axis]
    return points, normals


def mirror_points(points, normals, surfaces):
    """Every point (and normal) reflected across the mirror plane."""
    axis = surfaces.mirror_axis
    points, normals = points.copy(), normals.copy()
    points[:, axis] = 2.0 * surfaces.mirror_centre - points[:, axis]
    normals[:, axis] = -normals[:, axis]
    return points, normals


# ---------------------------------------------------------------- colours and art


def parse_colour(value):
    """'#RRGGBB' or [r, g, b] (0..255) -> float RGB 0..1."""
    if isinstance(value, str):
        digits = value.lstrip("#")
        if len(digits) != 6:
            raise ValueError(f"colour {value} is not #RRGGBB")
        return np.array([int(digits[index:index + 2], 16) for index in (0, 2, 4)], np.float64) / 255.0
    return np.asarray(value, np.float64)[:3] / 255.0


def load_image_art(path):
    """An RGBA image as premultiplied float art (H x W x 4, 0..1)."""
    rgba = np.asarray(Image.open(path).convert("RGBA"), np.float64) / 255.0
    return np.dstack([rgba[:, :, :3] * rgba[:, :, 3:4], rgba[:, :, 3]])


def find_font(path):
    """The font to draw text with: the given one, else the first system font found."""
    for candidate in ([path] if path else []) + list(FONT_CANDIDATES):
        if candidate and os.path.exists(candidate):
            return candidate
    raise ValueError("no font found: give the text decal a 'font' path")


def text_art(spec, folder):
    """Premultiplied art of a text decal (cap height TEXT_ART_HEIGHT px, outline optional, trimmed)."""
    font_path = find_font(absolute(folder, spec["font"]) if spec.get("font") else None)
    text = str(spec["text"])
    font = ImageFont.truetype(font_path, TEXT_ART_HEIGHT)
    outline = spec.get("outline")
    stroke = int(round(outline.get("width", 0.08) * TEXT_ART_HEIGHT)) if outline else 0
    left, top, right, bottom = ImageDraw.Draw(Image.new("L", (1, 1))).textbbox((0, 0), text, font=font,
                                                                               stroke_width=stroke)
    margin = stroke + 4
    canvas = Image.new("RGBA", (right - left + 2 * margin, bottom - top + 2 * margin), (0, 0, 0, 0))
    fill = tuple(int(round(channel * 255)) for channel in parse_colour(spec.get("colour", "#FFFFFF")))
    stroke_fill = tuple(int(round(channel * 255)) for channel in parse_colour(outline["colour"])) if outline else None
    ImageDraw.Draw(canvas).text((margin - left, margin - top), text, font=font, fill=fill + (255,),
                                stroke_width=stroke, stroke_fill=(stroke_fill + (255,)) if stroke_fill else None)
    rgba = np.asarray(canvas, np.float64) / 255.0
    return np.dstack([rgba[:, :, :3] * rgba[:, :, 3:4], rgba[:, :, 3]])


def shape_art(spec):
    """Premultiplied art of a disc or rectangle decal, with an optional border."""
    size = SHAPE_ART_SIZE
    centres = (np.arange(size) + 0.5) / (size / 2.0) - 1.0
    across, down = np.meshgrid(centres, centres)
    pixel = 2.0 / size
    if spec["shape"] == "disc":
        distance_inside = 1.0 - np.hypot(across, down)
    elif spec["shape"] == "rect":
        distance_inside = 1.0 - np.maximum(np.abs(across), np.abs(down))
    else:
        raise ValueError(f"unknown shape {spec['shape']} (disc or rect)")
    coverage = np.clip(distance_inside / pixel + 0.5, 0.0, 1.0)
    colour = np.broadcast_to(parse_colour(spec.get("colour", "#FFFFFF")), (size, size, 3)).copy()
    border = spec.get("border")
    if border:
        inner = np.clip((distance_inside - border.get("width", 0.1) * 2.0) / pixel + 0.5, 0.0, 1.0)[:, :, None]
        colour = parse_colour(border["colour"]) * (1.0 - inner) + colour * inner
    return np.dstack([colour * coverage[:, :, None], coverage])


def bilinear_rgba(art, rows, columns):
    """Premultiplied art sampled bilinearly at fractional pixel coordinates; transparent outside."""
    height, width = art.shape[:2]
    rows, columns = rows - 0.5, columns - 0.5
    top, left = np.floor(rows).astype(np.int64), np.floor(columns).astype(np.int64)
    down, across = rows - top, columns - left
    result = np.zeros((len(rows), 4))
    for row_step, column_step, weight in ((0, 0, (1 - down) * (1 - across)), (0, 1, (1 - down) * across),
                                          (1, 0, down * (1 - across)), (1, 1, down * across)):
        sample_rows, sample_columns = top + row_step, left + column_step
        inside = (sample_rows >= 0) & (sample_rows < height) & (sample_columns >= 0) & (sample_columns < width)
        result[inside] += art[sample_rows[inside], sample_columns[inside]] * weight[inside, None]
    return result


# ---------------------------------------------------------------- layers


class FillLayer:
    """A flat colour where a selector holds."""

    def __init__(self, spec, surfaces, index):
        self.name = spec.get("name", f"layer {index} (fill)")
        self.colour = parse_colour(spec["colour"])
        self.opacity = float(spec.get("opacity", 1.0))
        self.selector = Selector(spec.get("where"), surfaces)

    def sample(self, points, normals, parts):
        """Premultiplied RGBA (points x 4)."""
        alpha = self.selector.test(points, normals, parts) * self.opacity
        return np.column_stack([np.outer(alpha, self.colour), alpha])


class DecalLayer:
    """Flat art projected along its normal onto the texels that face it (module docstring)."""

    def __init__(self, spec, surfaces, folder, index, mirrored=False):
        self.spec = spec
        self.name = spec.get("name", f"layer {index} (decal)") + (" (mirror)" if mirrored else "")
        self.allow_shared = bool(spec.get("allowShared", False))
        self.art = decal_art(spec, folder)
        centre = np.asarray(spec["centre"], np.float64)
        normal = unit(spec["normal"])
        up_hint = unit(spec.get("up", DEFAULT_UP))
        explicit_right = unit(spec["right"]) if "right" in spec else None
        if mirrored:
            axis = surfaces.mirror_axis
            if axis < 0:
                raise ValueError(f"{self.name}: 'mirror' needs a surface map made with a mirror axis")
            centre, normal, up_hint = centre.copy(), normal.copy(), up_hint.copy()
            centre[axis] = 2.0 * surfaces.mirror_centre - centre[axis]
            normal[axis], up_hint[axis] = -normal[axis], -up_hint[axis]
            if explicit_right is not None:
                explicit_right = explicit_right.copy()
                explicit_right[axis] = -explicit_right[axis]
                explicit_right = -explicit_right                      # a reflection would read backwards
        right = explicit_right if explicit_right is not None else np.cross(-normal, up_hint)
        if np.linalg.norm(right) < 1e-6:
            raise ValueError(f"{self.name}: 'up' is parallel to the normal; give another 'up' or a 'right'")
        right = unit(right - (right @ normal) * normal)
        up = unit(np.cross(normal, right))
        angle = np.radians(spec.get("rotation", 0.0))
        self.right = right * np.cos(angle) + up * np.sin(angle)
        self.up = up * np.cos(angle) - right * np.sin(angle)
        self.centre, self.normal = centre, normal
        aspect = self.art.shape[1] / self.art.shape[0]
        if "width" not in spec and "height" not in spec:
            raise ValueError(f"{self.name}: give a width or a height")
        self.width = float(spec["width"]) if "width" in spec else float(spec["height"]) * aspect
        self.height = float(spec["height"]) if "height" in spec else float(spec["width"]) / aspect
        self.depth = float(spec.get("depth", DEFAULT_DECAL_DEPTH_SHARE * surfaces.diagonal))
        self.facing = float(spec.get("facing", DEFAULT_DECAL_FACING))

    def coordinates(self, points):
        """(along right, along up, depth along the normal) relative to the decal's centre."""
        offsets = points - self.centre
        return offsets @ self.right, offsets @ self.up, offsets @ self.normal

    def footprint(self, texels):
        """True for texels the decal may touch (its box plus a texel's reach, within depth, facing it)."""
        reach = np.maximum(np.linalg.norm(texels.per_column, axis=1), np.linalg.norm(texels.per_row, axis=1))
        along_right, along_up, depth = self.coordinates(texels.position)
        return ((np.abs(along_right) <= self.width / 2.0 + reach) & (np.abs(along_up) <= self.height / 2.0 + reach)
                & (np.abs(depth) <= self.depth) & (texels.normal @ self.normal >= self.facing))

    def sample(self, points, normals, parts):
        """Premultiplied RGBA (points x 4); transparent off the decal."""
        along_right, along_up, depth = self.coordinates(points)
        rows = (0.5 - along_up / self.height) * self.art.shape[0]
        columns = (0.5 + along_right / self.width) * self.art.shape[1]
        on_surface = (np.abs(depth) <= self.depth) & (normals @ self.normal >= self.facing)
        return bilinear_rgba(self.art, rows, columns) * on_surface[:, None]


def decal_art(spec, folder):
    """The decal's premultiplied art from its image, text or shape."""
    if "image" in spec:
        return load_image_art(absolute(folder, spec["image"]))
    if "text" in spec:
        return text_art(spec, folder)
    if "shape" in spec:
        return shape_art(spec)
    raise ValueError(f"decal {spec.get('name', '')}: give an image, a text or a shape")


def build_layers(skin, surfaces):
    """The skin's compiled layers, mirrored decals expanded."""
    layers = []
    for index, spec in enumerate(skin.get("layers", [])):
        kind = spec.get("type")
        if kind == "fill":
            layers.append(FillLayer(spec, surfaces, index))
        elif kind == "decal":
            layers.append(DecalLayer(spec, surfaces, skin["folder"], index))
            if spec.get("mirror"):
                layers.append(DecalLayer(spec, surfaces, skin["folder"], index, mirrored=True))
        else:
            raise ValueError(f"layer {index}: unknown type {kind} (fill or decal)")
    return layers


def composite(layers, points, normals, parts):
    """The layers over transparent: premultiplied RGBA (points x 4)."""
    result = np.zeros((len(points), 4))
    for layer in layers:
        sample = layer.sample(points, normals, parts)
        result = sample + result * (1.0 - sample[:, 3:4])
    return result


# ---------------------------------------------------------------- masks and shading


def resized(image, resolution, resample=Image.BILINEAR):
    """A PIL image at resolution x resolution."""
    return image if image.size == (resolution, resolution) else image.resize((resolution, resolution), resample)


def paint_weight(skin, surfaces):
    """N x N float 0..1: how much of each texel the skin may paint."""
    spec = skin.get("mask") or {"source": "all"}
    resolution = surfaces.resolution
    source = spec.get("source", "all")
    if source == "all":
        return np.ones((resolution, resolution), np.float32)
    if source == "image":
        mask = np.asarray(resized(Image.open(absolute(skin["folder"], spec["path"])).convert("L"), resolution),
                          np.float32) / 255.0
        return 1.0 - mask if spec.get("invert") else mask
    if source == "alpha":
        path = absolute(skin["folder"], spec.get("path") or skin["base"])
        alpha = np.asarray(resized(Image.open(path).convert("RGBA"), resolution), np.float32)[:, :, 3] / 255.0
        return 1.0 - alpha if spec.get("paint", "transparent") == "transparent" else alpha
    if source == "disagreement":
        return disagreement_mask(spec, skin["folder"], resolution)
    raise ValueError(f"unknown mask source {source}")


def disagreement_mask(spec, folder, resolution):
    """Where several skins of one layout differ: their paintable area (module docstring)."""
    settings = {**DISAGREEMENT_DEFAULTS, **spec}
    paths = [absolute(folder, path) for path in settings["paths"]]
    if len(paths) < 2:
        raise ValueError("a disagreement mask needs at least two skins")
    images = np.stack([np.asarray(resized(Image.open(path).convert("RGB"), resolution), np.float32)
                       for path in paths])
    spread = (images.max(axis=0) - images.min(axis=0)).max(axis=2)
    paint = spread > settings["threshold"]
    if settings["close"]:
        paint = ndimage.binary_closing(paint, iterations=int(settings["close"]))
    paint = ndimage.binary_fill_holes(paint)
    labels, count = ndimage.label(paint)
    if count:
        areas = ndimage.sum(paint, labels, index=np.arange(1, count + 1))
        paint = np.isin(labels, np.flatnonzero(areas >= settings["minIsland"]) + 1)
    return ndimage.gaussian_filter(paint.astype(np.float32), 0.7)


def shade_map(skin, surfaces, base_rgb, weight):
    """N x N multiplier keeping the base's shading (module docstring SHADE), or None."""
    spec = skin.get("shade")
    if not spec:
        return None
    source = spec.get("source", "base")
    if source == "base":
        image = base_rgb
    else:
        image = np.asarray(resized(Image.open(absolute(skin["folder"], source)).convert("RGB"),
                                   surfaces.resolution), np.float32) / 255.0
    value = image.max(axis=2)
    reference = spec.get("reference", "median")
    if reference == "median":
        mapped_weight = weight[surfaces.rows, surfaces.columns]
        painted = mapped_weight >= MASK_PAINT_LEVEL
        values = value[surfaces.rows[painted], surfaces.columns[painted]]
        reference = float(np.median(values)) if len(values) else 1.0
    else:
        reference = float(reference) / 255.0
    return np.clip(value / max(reference, 1e-6), spec.get("min", 0.0), spec.get("max", 1.5))


# ---------------------------------------------------------------- painting


def paint_skin_job(skin):
    """Paints one skin; returns {name, output, errors, warnings, thumbnail}."""
    result = {"name": skin["name"], "output": skin["output"], "errors": [], "warnings": []}
    try:
        image = paint_skin(skin, result["warnings"])
    except ValueError as error:
        result["errors"].append(str(error))
        return result
    os.makedirs(os.path.dirname(skin["output"]), exist_ok=True)
    Image.fromarray(image).save(skin["output"])
    result["thumbnail"] = np.asarray(Image.fromarray(image).convert("RGB").resize((PREVIEW_CELL, PREVIEW_CELL),
                                                                                  Image.LANCZOS))
    return result


def paint_skin(skin, warnings):
    """The skin as a uint8 image at its output size."""
    surfaces = load_surface_map(absolute(skin["folder"], skin["surfaces"]))
    base_image = Image.open(absolute(skin["folder"], skin["base"]))
    has_alpha = "A" in base_image.getbands()
    size = int(skin.get("size", base_image.size[0]))
    base = np.asarray(resized(base_image.convert("RGBA"), surfaces.resolution, Image.LANCZOS), np.float32) / 255.0
    base_rgb, base_alpha = base[:, :, :3], base[:, :, 3]
    weight = paint_weight(skin, surfaces)
    layers = build_layers(skin, surfaces)
    paint_where = Selector(skin["paintWhere"], surfaces) if skin.get("paintWhere") else None
    supersamples = int(skin.get("supersamples", DEFAULT_SUPERSAMPLES))
    candidates = np.flatnonzero(weight[surfaces.rows, surfaces.columns] > 0.0)
    canvas = base_rgb.copy()
    shading = shade_map(skin, surfaces, base_rgb, weight)
    check_layers(layers, surfaces, candidates, weight, warnings)
    for start in range(0, len(candidates), CHUNK_TEXELS):
        texels = texel_samples(surfaces, candidates[start:start + CHUNK_TEXELS], weight)
        if paint_where is not None:
            texels.weight = texels.weight * paint_where.test(texels.position, texels.normal, texels.part)
        paint = texel_paint(layers, texels, supersamples)
        colour = paint[:, :3] * (shading[texels.rows, texels.columns][:, None] if shading is not None else 1.0)
        current = canvas[texels.rows, texels.columns]
        painted = colour + current * (1.0 - paint[:, 3:4])
        mix = texels.weight[:, None]
        canvas[texels.rows, texels.columns] = painted * mix + current * (1.0 - mix)
    alpha_mode = skin.get("alpha", "base" if has_alpha else "none")
    if alpha_mode == "none":
        channels = canvas
    else:
        alpha = base_alpha if alpha_mode == "base" else np.ones_like(base_alpha)
        channels = np.dstack([canvas, alpha])
    return downsample(channels, size)


def texel_paint(layers, texels, supersamples):
    """Premultiplied RGBA per texel: centre sample, or the supersample mean where an edge or decal runs through."""
    centre = composite(layers, texels.position, texels.normal, texels.part)
    edge = np.zeros(len(texels), bool)
    for column_step, row_step in CORNER_STEPS:
        corner = texels.position + column_step * texels.per_column + row_step * texels.per_row
        edge |= np.abs(composite(layers, corner, texels.normal, texels.part) - centre).max(axis=1) > EDGE_TOLERANCE
    if supersamples > 1 and edge.any():
        centre[edge] = supersampled(layers, texels.subset(edge), supersamples)
    return centre


def supersampled(layers, texels, supersamples):
    """Mean premultiplied RGBA of an N x N grid of points across each texel."""
    steps = (np.arange(supersamples) + 0.5) / supersamples - 0.5
    column_steps, row_steps = (grid.ravel() for grid in np.meshgrid(steps, steps))
    points = (texels.position[:, None, :] + column_steps[None, :, None] * texels.per_column[:, None, :]
              + row_steps[None, :, None] * texels.per_row[:, None, :]).reshape(-1, 3)
    count = len(column_steps)
    samples = composite(layers, points, np.repeat(texels.normal, count, axis=0), np.repeat(texels.part, count))
    return samples.reshape(len(texels), count, 4).mean(axis=1)


def downsample(channels, size):
    """A float image (0..1) area-averaged to size x size, as uint8."""
    resolution = channels.shape[0]
    if resolution % size == 0:
        block = resolution // size
        averaged = channels.reshape(size, block, size, block, channels.shape[2]).mean(axis=(1, 3))
    else:
        averaged = np.dstack([np.asarray(Image.fromarray(channels[:, :, channel].astype(np.float32))
                                         .resize((size, size), Image.BOX)) for channel in range(channels.shape[2])])
    return np.round(np.clip(averaged, 0.0, 1.0) * 255.0).astype(np.uint8)


# ---------------------------------------------------------------- checks


def check_layers(layers, surfaces, candidates, weight, warnings):
    """Refuses misplaced decals and decals on texels that show more than once; warns about fills on shared texels."""
    all_texels = np.arange(len(surfaces.rows))
    for layer in layers:
        if isinstance(layer, DecalLayer):
            covered, shared, unpainted = 0, 0, 0
            for start in range(0, len(all_texels), CHUNK_TEXELS * 4):
                texels = texel_samples(surfaces, all_texels[start:start + CHUNK_TEXELS * 4], weight)
                near = layer.footprint(texels)
                if near.any():
                    near_texels = texels.subset(near)
                    on = layer.sample(near_texels.position, near_texels.normal, near_texels.part)[:, 3] \
                        >= DECAL_COVERED_ALPHA
                    covered += int(on.sum())
                    shared += int((on & (near_texels.shared_sides | near_texels.reused)).sum())
                    unpainted += int((on & (near_texels.weight < MASK_PAINT_LEVEL)).sum())
                # A mirrored texel stores only its negative-side point; its other-side twin is the reflection, so a
                # decal there would land on the same texels and is just as shared.
                if surfaces.mirror_axis >= 0 and texels.shared_sides.any():
                    twins = texels.subset(texels.shared_sides)
                    twins.position, twins.normal = mirror_points(twins.position, twins.normal, surfaces)
                    near_twins = layer.footprint(twins)
                    if near_twins.any():
                        twins = twins.subset(near_twins)
                        on_twin = layer.sample(twins.position, twins.normal, twins.part)[:, 3] >= DECAL_COVERED_ALPHA
                        covered += int(on_twin.sum())
                        shared += int(on_twin.sum())
            if covered == 0:
                raise ValueError(f"{layer.name} lands on no texel: check its centre, normal, size and facing")
            if shared and not layer.allow_shared:
                raise ValueError(f"{layer.name} covers {shared} texels that show more than once on the model "
                                 f"(mirrored or reused UV islands): it would appear mirrored or duplicated. Move it "
                                 f"onto texels only one side uses, or set allowShared")
            if unpainted:
                warnings.append(f"{layer.name}: {100.0 * unpainted / covered:.0f}% of it falls outside the paint mask "
                                f"and will not show there")
        elif surfaces.mirror_axis >= 0 and not layer.selector.symmetric:
            shared_indices = candidates[surfaces.shared_sides[candidates]]
            if len(shared_indices) == 0:
                continue
            texels = texel_samples(surfaces, shared_indices[:CHUNK_TEXELS * 4], weight)
            here = layer.selector.test(texels.position, texels.normal, texels.part)
            mirrored_points, mirrored_normals = mirror_points(texels.position, texels.normal, surfaces)
            there = layer.selector.test(mirrored_points, mirrored_normals, texels.part)
            differing = int((here != there).sum())
            if differing:
                warnings.append(f"{layer.name} paints {differing} of {len(here)} mirrored-shared texels checked "
                                f"differently on the two sides; both sides show the negative side's paint there "
                                f"(add \"symmetric\": true, or keep one-sided paint off mirrored islands)")


# ---------------------------------------------------------------- describe and preview


def describe(path, debug_path=None):
    """Prints the surface map's parts, bounds and flags; optionally writes the flag map."""
    surfaces = load_surface_map(path)
    axis_name = "xyz"[surfaces.mirror_axis] if surfaces.mirror_axis >= 0 else "none"
    print(f"SHEET {surfaces.resolution}^2, {len(surfaces.rows)} mapped texels, mirror axis {axis_name} at "
          f"{surfaces.mirror_centre}, shared_sides {int(surfaces.shared_sides.sum())}, "
          f"reused {int(surfaces.reused.sum())}")
    print(f"MODEL min {np.round(surfaces.bounds[0], 4).tolist()} max {np.round(surfaces.bounds[1], 4).tolist()}")
    texel_parts = surfaces.part_of_triangle[surfaces.triangle]
    for code, name in enumerate(surfaces.part_names):
        low, high = surfaces.part_bounds[code]
        print(f"PART {name}: {int(np.count_nonzero(texel_parts == code))} texels, "
              f"min {np.round(low.astype(float), 4).tolist()} max {np.round(high.astype(float), 4).tolist()}")
    if debug_path:
        image = np.zeros((surfaces.resolution, surfaces.resolution, 3), np.uint8)
        image[surfaces.rows, surfaces.columns] = DEBUG_COLOURS["mapped"]
        reused_only = surfaces.reused & ~surfaces.shared_sides
        image[surfaces.rows[reused_only], surfaces.columns[reused_only]] = DEBUG_COLOURS["reused"]
        image[surfaces.rows[surfaces.shared_sides], surfaces.columns[surfaces.shared_sides]] = DEBUG_COLOURS["shared"]
        Image.fromarray(image).resize((1024, 1024), Image.NEAREST).save(debug_path)
        print(f"WROTE {debug_path}")


def write_preview(results, path):
    """A contact sheet of the painted skins, four to a row, each labelled."""
    columns = min(4, len(results))
    rows = (len(results) + columns - 1) // columns
    sheet = Image.new("RGB", (columns * PREVIEW_CELL, rows * (PREVIEW_CELL + PREVIEW_HEADER)), (32, 34, 40))
    draw = ImageDraw.Draw(sheet)
    for index, result in enumerate(results):
        left, top = (index % columns) * PREVIEW_CELL, (index // columns) * (PREVIEW_CELL + PREVIEW_HEADER)
        draw.text((left + 8, top + 6), result["name"], fill=(235, 235, 235))
        sheet.paste(Image.fromarray(result["thumbnail"]), (left, top + PREVIEW_HEADER))
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    sheet.save(path)


if __name__ == "__main__":
    main()
