# bt-atlas template mode (`--template`): hand-paintable UVs

Template mode gives one material of a model a **paint template**: a new UV layout made for people and scripts to paint
on, on the same geometry, with the model's existing textures moved onto it. It works on any model — a robot's armour
plates, a car body, a shield, a creature's hide, a building's facade.

```
/bt-atlas --template <model> <material> <base-texture>
```

One headless Blender run of `<skilldir>/scripts/paint_template.py` selects the paint, lays it out, splits the model,
writes the labelled sheets and the paint kit, and re-bakes `<base-texture>` (and any other maps) onto the template.

## 1. When to make a template

Make one before painting skins when the model's own UVs fight the design:

- **Mirrored or reused islands.** The left and right sides share texels (`surface_map.py` reports `shared_sides` or
  `reused`). Symmetric paint is fine there, but a number, a name or a logo reads backwards on one side, and the two
  sides can never differ.
- **Fragmented islands.** One surface is cut into many small, tilted islands. A stripe that crosses it must be
  painted piece by piece, and nobody can paint it by hand.
- **Livery, kit, marking or decal work** that people will paint in an image editor (Photoshop, Krita, GIMP), or that
  a community will mod: they need big upright panels that look like the model.
- **Many skins to come.** A template is made once; every later skin is cheaper on it, by hand, by `--painter` or by
  the default AI repaint.

Skip it when the layout is already clean (few large islands, nothing mirrored), or when the change is painterly and
the default AI repaint handles it on the existing UVs.

## 2. The rules

**Paint or trim.** Every face of the material is paint or trim:

- **Trim** when it is hidden (no ray from it escapes the model in any direction on its outer side), faces down,
  faces in toward the mirror plane from its own half (inner walls), or its part carries no paint.
- **Paint** when its facing — the nearest of the model's six axis directions (top, bottom, front, rear, left side,
  right side), smoothed over neighbours — is one of the paint facings (default: all but bottom).
- **With `--skins`** (existing skins on the old UVs) a part (a vertex-connected shell) carries paint only when the
  skins disagree on at least half its area. Faces, hands, tyres, vents and mechanical parts stay alike across skins
  and so stay trim. Trim faces facing up or outward that the skins do disagree on are listed in the report under
  `disputedTrim`, with their reason, for review.
- **Whole regions, never face by face.** The labels come from minimising one energy. Each face pays for the label
  its evidence argues against. Each boundary between labels pays its length, and is cheap only along creases. Each
  face's costs are averaged with its mirror partner's, so both sides are cut alike. Paint boundaries therefore run
  along creases or in short straight runs.
- Small panels merge into the neighbour they share the most boundary with. Slivers with no neighbour become trim.

**Panels and islands.** A panel is one connected region of one facing within one part. It is named for a painter
from its part and facing ("Shield — front", "Torso — left side"). Each panel becomes **one island**:

- **Flattened by the first clean method** — no fold, no collapsed face, no overlap with itself — reported per
  panel as `layout` in `template.json`:
  1. `planar`: projected along its facing, as seen by a viewer facing it. Kept when faces squashed below half
     their area make up at most 2 % of the panel, so a flat or gently curved panel keeps its real outline.
  2. `relaxed`: that projection (blended 10 % toward the conformal unwrap, so no face starts collapsed) relaxed
     by Minimize Stretch. A curved panel keeps its outline's shape.
  3. `conformal`: a conformal unwrap relaxed by Minimize Stretch.
- **Mirrored pairs are twins.** When a left / right pair covers mirrored surfaces (at most 10 % of either side
  off the other's mirror image), the right panel takes its UVs from the left one's layout at its mirrored
  points, with U negated (`layout`: `twin of <left panel>`). Both sides then match in shape, box and area, even
  when the two sides are triangulated differently. Where the paint selection itself differs between the sides,
  the twin also covers the faces only it has (the left layout extended over them), so its box can be a little
  larger.
- **One texel density:** every island is scaled to its true area.
- **Never mirrored:** a mirrored island is flipped back, so the right side is laid out as seen from the right, and
  text reads correctly on both sides.
- **Upright:** the model's up points to +V on side, front and rear panels; its front points to +V on top and bottom
  panels.
- **Straight:** after that, each island is turned at most 9.5° so its longest straight outline lies exactly along U
  or V. Only small turns are allowed, because a quarter turn would break the upright rule.

**Packing.** Left / right pairs (mirrored facing, reflected centroid, similar area) are packed as one unit, left
panel first, side by side or stacked, whichever fits larger. Units are packed by their shapes, not their boxes, at
the largest scale that fits. Large units fill rows from the top. Small panels (each under 2 % of the paint area)
share a strip along the bottom. Islands are a gutter apart: 16 px at 4096, 8 px at 2048.

**Targets** (options; reported met or missed in `template.json`, never enforced):

| Target | Default | Option |
|---|---|---|
| Island count | 10–25 | `--islands 10-25` |
| Fill (island area / sheet) | ≥ 0.55 | `--fill 0.55` |
| Density spread between panels | ≤ 10 % | `--spread 0.10` |
| Overlap and mirrored faces | 0 and 0 | — |
| Every panel has an outline run within this of U / V | 3° | `--edge-degrees 3` |
| Gutter | 16 px at 4096 | `--gutter 16` |

A simple model (a box, a shield) gives fewer islands than 10, and that is fine. A long, thin part (a limb, a rail)
limits the fill. Read the misses as information about the model, not as failures to fix by force.

**When `overlap` is not 0.** Islands never overlap each other (the packer keeps a gutter between their shapes), so
overlap texels come from inside one island: a panel that folds onto itself when flattened (every method folded it,
so it fell back to `conformal`). A ring or tube with no
cut (a band round a limb, a collar), or a panel that wraps more than half way round a curved part, has no flat
layout without a seam. Find the panel in `template.json` (its `uvBox`) and on `template_wire.png`, then either split
it: pass `--paint-facings` without the facing that joins it, or give the part its own object and lay it out with
`--parts`. Or accept a few texels where the fold is hidden. A handful of texels on a sliver is harmless; hundreds
are a fold a painter will see.

## 3. Run it

```
<Blender> --background --factory-startup --python-exit-code 1 --python <skilldir>/scripts/paint_template.py -- \
    <model> <material> <out-folder> --rebake <base-texture> [--rebake <roughness.png> ...] \
    [--rebake-normal <normal.png>] [--skins <skin1.png> <skin2.png> ...] [--resolution 4096] \
    [--front -y --up z] [--mirror-axis x] [--parts "Hull*" ...] [--paint-facings top,front,rear,left,right]
```

- **Frame.** glTF / GLB files import facing −Y with +Z up (the defaults). FBX files keep their authoring axes, so
  check with `render_views.py` and pass `--front` / `--up` (a negative axis either way: `--front -x` or
  `--front=-x`). The model's right is front × up. The mirror plane is
  across the right axis at 0 unless `--mirror-axis` / `--mirror-centre` say otherwise (`none` for an asymmetric
  model).
- **Parts.** Every object that draws `<material>` is laid out unless `--parts` globs pick some. A part is a
  vertex-connected shell. An object with one shell is named after the object; otherwise the shells are numbered by
  size ("Robot part 2"). An object that draws `<material>` but is not laid out (left out by `--parts`, or with no
  paint face, such as an accessory sharing the atlas) keeps its old UVs, so it is moved to `<material>_Trim` with
  the trim and keeps the old texture. `template.json` → `template.keptOnOldUvs` lists them.
- **The old UV map** is the active render map, unless `--uv-map` names another.
- **Seam splits are welded first.** Importers such as glTF / GLB (and some OBJ) split every vertex along the old
  UV seams and hard edges, so the old islands would come back as panel boundaries. Each object's vertices are
  welded where they share a position. Only the vertex list changes: every corner keeps its UVs, which are checked
  byte for byte, and its shading normal (set back as a custom normal). Zero-area faces that collapse in the weld
  are dropped, so the template's face count can be lower than the source's (never by a face with area).
  `template.json` → `template.weld` reports the vertex counts, the dropped faces and the largest corner shift (0
  for importer splits). Every trim corner is checked to hold its source UVs before the model is saved.
- **Rigged models** are selected and laid out in their rest (bind) pose, as `surface_map.py` maps them by default;
  each armature's pose setting is put back before saving. Bone display shapes an importer added are deleted after
  import: the glTF importer gives bones an Icosphere of radius 1 that encloses a small character and would hide
  every face. `template.json` → `template.removedBoneShapes` lists them. A .blend keeps its artist's bone shapes;
  they never hide paint either.
- **Only rendered meshes hide paint.** A face is visible when a ray from it escapes past every mesh that is not
  hidden from rendering and is drawn solid or textured; wire, bounds and render-hidden helpers never block. When
  no face qualifies, the error counts the hidden, down-facing and inward-facing faces and names the object that
  hides most of them — hide that helper or enclosing mesh from rendering, or delete it, then run again.
- `python3 paint_template.py finish <out-folder> --rebake <map>` re-bakes more maps later without laying out again.

**Outputs** in `<out-folder>`:

| File | What it is |
|---|---|
| `template.blend` | the split model. Each object keeps its paint faces, with `PaintUV` as its **first** UV map (what exporters write as UV0) and its old maps after it. `<object>_Trim` keeps every other face on its old UVs, with the material `<material>_Trim` |
| `template.json` | the weld, the selection (parts, trim area by reason, disputed trim), every panel (name, part, facing, side, partner, UV box, density, upright error, straight edge), the sheet metrics and targets, the outlines and seams |
| `template_data.npz` | per template triangle: old and new UVs and both tangent frames (the re-bake's input) |
| `template_wire.png` | transparent overlay: outlines, panel names, an **UP** / **FRONT** arrow along +V, and orange ticks on both sides of every seam where two panels meet (a stripe crossing a seam must be painted on both islands) |
| `template_mask.png` | white on the paint islands, black elsewhere |
| `template_islands.png` | each island in its own colour with a white outline, on black |
| `template_blank.png` | neutral grey to start from |
| `template_kit.ora` | OpenRaster file (Krita, GIMP, MyPaint): the re-baked base (or the blank) under the wire layer |
| `rebaked/<name>` | each `--rebake` / `--rebake-normal` map on the template, at the source's size and channels |

**Re-bake.** Geometry is identical, so each template texel's barycentrics give the same point of the same triangle
on the old map, which is sampled bilinearly (colour and alpha alike). `--rebake-normal` maps are re-expressed from
the old map's tangent frames to the template's (MikkTSpace, OpenGL +Y). Every texel off the islands takes the
nearest island texel, so gutters never bleed at any mip level. Source files are never changed.

## 4. The trim split and paired skin sets

The template covers only the paint. Trim keeps its old UVs and its old textures, so nothing that already looks
right is touched.

- **Two renderers, two skin sets.** The paint object samples the template. The `<object>_Trim` object samples the old
  sheet. Each gets its own `TextureAtlasSkin`: the paint set holds the new slices (re-baked, then painted), and the
  trim set keeps today's slices and manifest as they are.
- **Indexes stay paired.** Skin *n* is slice *n* of both sets, in the same order, with one manifest per set (see
  `SKILL.md`, **Deliver the set**). A new look adds one paint slice and, by default, reuses an existing trim slice
  (repeat its file in the trim set), so the index still lines up.
- **Tints still match.** `<material>_Trim` starts with the material's name, so a runtime tint script that matches
  materials by a name prefix tints both halves.
- **Cost:** one more draw call per model instance (two meshes instead of one).
- Export `template.blend` with the bt-blender export (glTF / GLB) or your FBX pipeline. `PaintUV` is UV0 of the paint
  meshes. The trim meshes keep their old UV0.

## 5. Painting on the template

- **By hand:** open `template_kit.ora` (or put `template_wire.png` over `template_blank.png` / the re-baked base).
  Paint under the wire layer. Arrows show which way is up on the model, and seam ticks mark where a stripe must
  continue onto the next island. Hide the wire, export PNG, and the result is a paint slice.
- **Default mode (AI repaint):** `template_islands.png` is the `<uv-layout>` input and a re-baked map is the
  `<base-texture>`. The panels are big and upright, so the image model sees a recognisable unfolded shape instead of
  confetti.
- **`--painter`:** run `surface_map.py <template.blend> <map.npz> --material <material> --uv-map PaintUV`. It now
  reports `shared_sides 0` and `reused 0`, so every decal, number and name can sit on one side alone.

## 6. Prove it

The proof is renders, not pixels of the flat sheet. For every re-baked map, render the old model with the old map
and `template.blend` with the re-baked map, from the same views (the `<material>_Trim` skin only when the model has
trim). Then compare each pair:

```
<Blender> ... --python <skilldir>/scripts/render_views.py -- <model> old.png --skin <material>=<base-texture> \
    --views +x,-x,-y,+y,+z,+x-y+z
<Blender> ... --python <skilldir>/scripts/render_views.py -- <out>/template.blend new.png \
    --skin <material>=<out>/rebaked/<base-texture> --skin <material>_Trim=<base-texture> --views +x,-x,-y,+y,+z,+x-y+z
python3 <skilldir>/scripts/paint_template.py compare old.png new.png      # mean <= 2/255, every 16x16 block <= 10/255
```

- **Match:** the mean channel difference over the model's pixels is ≤ 2/255, and no 16 × 16 block mean is above
  10/255.
- **Mirroring:** `surface_map.py` on the paint material over `PaintUV` reports 0 `shared_sides` and 0 `reused`.
- **Painter test:** a `paint_skin.py` design with a number on both sides and a band across the front reads correctly
  on both sides in `render_views.py`.
- A normal map is proven the same way, through a lit render of both models (Cycles or EEVEE with the normal map
  wired in) instead of the flat Workbench views.
