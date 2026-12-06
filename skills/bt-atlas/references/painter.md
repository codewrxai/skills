# bt-atlas painter mode (`--painter`)

Painter mode paints skins by script, in the model's own 3D frame, instead of asking an image model to repaint the flat
atlas. It works on any model: characters and creatures (rigged or not), vehicles, props, weapons, buildings.

1. Every texel of the texture is first mapped back to its point, normal and object on the model (`surface_map.py`).
2. A JSON design then says **where in 3D** each colour, band, number, name or emblem goes (`paint_skin.py`).
3. The result is reviewed **on the model** from labelled views (`render_views.py`).

Texels outside the paint mask keep the base texture byte for byte, so every output is a drop-in skin for the same
mesh and UVs, ready to stack into a `TOOLKIT.TextureAtlasSkin` set.

Scripts (in `<skilldir>/scripts/`):

| Script | Runs in | Does |
|---|---|---|
| `surface_map.py` | headless Blender | lists a model's rigs, objects, materials and bounds (`--list`); maps one texture sheet's texels to 3D (`.npz`), flagging texels that show more than once |
| `paint_skin.py` | Python 3 | paints one or many skins from a design JSON; `--describe` prints a map's parts and flags, `--debug` draws them |
| `render_views.py` | headless Blender | renders the model wearing skins from labelled views into one contact sheet |
| `key_art.py` | Python 3 | keys AI-generated art on a flat chroma-key colour into a clean RGBA decal |

Blender always runs headless with three flags: `--background --factory-startup --python-exit-code 1`. Without the
exit-code flag a failing script still exits 0. Find Blender the usual way: the Agent Reference's Blender guide, or
`node <bt-blender>/scripts/bt-blender.mjs --which-blender`, which prints its path.

---

## 1. When painter mode is the right tool

Choose per request, say which mode and why in one line, and go. Use **painter mode** when any of these hold:

- **The design is graphic and must line up with the shape.** Examples:
  - characters: team kits (hoops, halves, sleeve and cuff bands, collars, shorts in a second colour)
  - factions: faction and clan colours, armour trims and edging
  - creatures: markings (a dorsal stripe, belly colour, banded tails)
  - vehicles: liveries (two-tone splits, stripes, slashes)
  - props and weapons: team colours on named parts, grip wraps, hazard chevrons
- **It carries text, numbers or logos that must read correctly.** Player numbers and names, crests, faction emblems,
  runes, unit markings, race numbers, wordmarks. An image model mangles text and cannot know which way an island is
  turned.
- **The UV layout is mirrored or reused.** Here the left and right halves of a body, both gloves, all four wheels or
  every repeated panel sample the same texels. Text or an emblem painted in UV space shows up mirrored or duplicated.
  Painter mode detects those texels and refuses to put one-sided art on them.
- **The layout has many small islands**, as on a hard-surface model or an AI-generated or photogrammetry mesh after
  unwrapping. A band that crosses ten islands stays continuous only when it is painted in 3D.
- **Exact colours and a consistent family.** Brand or team colours as hex, N palettes x M styles of one design, every
  variant identical in layout. It is deterministic, re-runnable, and costs nothing per extra variant.
- **Parts of the texture must be kept exactly**, such as faces, hands, eyes, hair, tyres, trim or mechanical parts.
  The paint mask guarantees it.

Use the **default AI repaint mode** when the change is painterly or organic and nothing has to line up with the 3D
shape or read as text, on a texture whose layout is clean. Examples: a different fabric, skin tone, face, hair, fur
or scale pattern, camo, a material such as rusted, gilded or blackened metal, weathering, or any "same thing,
different look" variation.

**Combine them** when it helps:
- Generate an emblem with the image tool on a chroma-key background, key it with `key_art.py`, and let the painter
  place it.
- Run the default mode over a painter skin to add wear. Keep the decals out of its change list.

Painter mode needs **the model** (FBX, GLB / glTF, OBJ or .blend), **the base texture** and **Blender**. It never
needs the UV-layout image the default mode uses.

---

## 2. Procedure

1. **Inspect the model.** `surface_map.py <model> --list` prints any rigs, then every mesh object with its materials,
   UV maps, triangle count and world bounds. Note which material(s) sample the texture you are re-skinning. One
   sheet can be shared by several objects (a body, its gloves and boots on one atlas; a chassis and its four wheels).
2. **Map the sheet.**
   `surface_map.py <model> <sheet.npz> --material <name> [--material <name>] [--resolution 4096] [--mirror-axis x]`.
   - Use 4096 (or twice the output size) so edges are anti-aliased after the downsample.
   - The summary prints texels per part, `shared_sides` (mirrored islands) and `reused` (any texel drawn more than
     once).
   - A part with 0 texels has all its texels owned by another part: its UVs are reused (left and right gloves or
     wheels drawn from one island).
   - **Rigged models are mapped in their rest (bind) pose** (§2.1).
3. **Learn the frame.** Render the base: `render_views.py <model> <base_views.png> --skin <material>=<base.png>`.
   - The views are named after the side the camera looks from (`+x`, `-x`, `-y`, …, and corners such as
     `+x-y+z`), in Blender world space (right-handed, **+Z up**).
   - glTF / GLB models face **-Y**.
   - Read off which axis is across, which way is the front, and the coordinates of the features you will paint.
   - `paint_skin.py --describe <sheet.npz>` prints the bounds. `--debug <png>` draws the sheet: mapped texels grey,
     mirrored-shared texels red, other reused texels orange.
4. **Choose the paint mask**: which texels a skin may change (§4). Check it before painting anything detailed.
5. **Write the design JSON** (§3): palettes, styles, skins. Start with the big shapes (the base colour, the split),
   then bands, then decals.
6. **Paint.** `paint_skin.py <design.json> [--jobs 4] [--preview <sheet.png>]`. It fails, naming the layer, on a decal
   that lands nowhere or on texels that show more than once (§6). Fix the design rather than forcing it.
7. **Review on the model**, every skin, from every side:
   `render_views.py <model> <views.png> --skin <material>=<skin.png> [--skin <other material>=<its skin>] --label <name>`.
   Check:
   - text and numbers read correctly on **both** sides;
   - bands continue across seams;
   - nothing is painted where it should not be (faces, hands, glass, tyres, trim);
   - splits and bands sit where intended;
   - there are no hard steps at UV seams.

   Fix, re-paint and re-render.
8. **Deliver** (§7): same-size slices per sheet, one manifest per sheet, indexes paired across sheets.

### 2.1 Rigged characters and creatures

- **Rest pose by default.** `surface_map.py` and `render_views.py` put every armature in its rest (bind) pose: the
  T- or A-pose the skin was authored on. Coordinates are then stable, whatever animation the file opens on.
  - `--pose current` keeps the pose as imported. Use it only when the file's rest pose is unusable.
  - Give both scripts the same `--pose`.
- **Limbs in the rest pose lie along fixed axes.** In a T-pose the arms run along ±x, so a sleeve or cuff band is a
  `band` whose normal is `[1, 0, 0]`, at the cuff's x, with `symmetric: true`. A leg band's normal is `[0, 0, 1]`
  at the knee's height. In an A-pose, tilt the normal along the arm.
- **Character UVs are usually mirrored** across the body's centre (x = 0), so the left and right halves share texels.
  - Symmetric paint (hoops, sleeve colours, a belly colour) is fine.
  - A one-sided crest, a number across the back or a name is refused there.
  - Kits made for numbers usually have unmirrored front and back panels: check with `--debug` before designing.
  - If the area you need is mirrored, re-UV it first (`bt-unwrap` or Blender) and map again.
- **Keep the person.** Faces, hands, eyes, hair and skin almost always stay. Use an `alpha` or `image` mask, the
  `disagreement` of existing outfits, or `paintWhere` with `parts` to limit paint to the clothing or armour objects.
- **Several sheets.** A character often has a body sheet and a head sheet; map and paint each one, and pair the
  indexes (§7).

---

## 3. The design file

One JSON file can describe a whole family of skins. Paths are relative to the file. This example is a team kit on a
character standing in a T-pose, facing -Y, 1.8 units tall:

```json
{
  "surfaces": "kit_map.npz",
  "base": "kit_albedo.png",
  "size": 2048,
  "mask": {"source": "image", "path": "kit_mask.png"},
  "shade": {"source": "base", "reference": "median"},
  "palettes": {
    "home": {"primary": "#C8102E", "secondary": "#FFFFFF", "trim": "#101820", "number": "9", "player": "ROSSI"},
    "away": {"primary": "#0B3D91", "secondary": "#F2C230", "trim": "#FFFFFF", "number": "9", "player": "ROSSI"}
  },
  "styles": {
    "Hoops": {"layers": [
      {"type": "fill", "colour": "$primary"},
      {"type": "fill", "colour": "$secondary", "where": {"symmetric": true, "any": [
        {"band": {"point": [0, 0, 1.18], "normal": [0, 0, 1], "width": 0.07}},
        {"band": {"point": [0, 0, 1.34], "normal": [0, 0, 1], "width": 0.07}}]}},
      {"type": "fill", "colour": "$trim", "where": {"symmetric": true, "band": {"point": [0.52, 0, 0], "normal": [1, 0, 0], "width": 0.03}}},
      {"type": "fill", "colour": "$trim", "where": {"symmetric": true, "plane": {"point": [0, 0, 0.98], "normal": [0, 0, -1]}}},
      {"type": "decal", "name": "crest", "image": "crest.png", "centre": [0.09, -0.135, 1.42], "normal": [0, -1, 0], "width": 0.08},
      {"type": "decal", "name": "back number", "text": "$number", "colour": "$secondary",
       "outline": {"colour": "$trim", "width": 0.06}, "centre": [0, 0.14, 1.27], "normal": [0, 1, 0], "height": 0.2},
      {"type": "decal", "name": "back name", "text": "$player", "colour": "$secondary",
       "centre": [0, 0.13, 1.45], "normal": [0, 1, 0], "height": 0.045}
    ]}
  },
  "skins": [
    {"name": "home", "palette": "home", "style": "Hoops", "output": "out/Kit_00_{palette}.png"},
    {"name": "away", "palette": "away", "style": "Hoops", "output": "out/Kit_01_{palette}.png"}
  ]
}
```

That design paints:
- a primary shirt with two hoops in the secondary colour;
- trim-coloured cuffs on both sleeves (one `band` at x = 0.52 with `symmetric`);
- shorts in the trim colour (everything below z = 0.98);
- a crest on the left chest (the wearer's left is +x when the model faces -Y);
- a number and a name on the back that read correctly from behind.

The mask (white = kit) keeps the head, arms and legs. The base's cloth folds carry into the new colours (`shade`).
The crest and the back text assume unmirrored front and back panels; on a mirrored torso they are refused (§6).

Rules for the file:
- **Top-level keys** (`surfaces`, `base`, `size`, `mask`, `paintWhere`, `shade`, `alpha`, `supersamples`) apply to
  every skin. A skin entry may override any of them (a different base or mask per skin).
- **`$name`** in a layer is replaced by the skin's `variables`, then its palette. **`{key}`** in `output` is
  replaced by the entry's own fields (`{palette}`, `{style}`, `{name}`).
- A single skin needs no palettes or styles: `{"surfaces": …, "base": …, "layers": […], "output": "skin.png"}`.
- `alpha` sets the output's alpha channel:
  - `base` copies the base's alpha. Keep it when the alpha carries a mask the shader reads.
  - `opaque` writes it fully opaque.
  - `none` writes RGB only.

### Layers (composited in order, later on top)

**Fill**: `{"type": "fill", "colour": "#RRGGBB", "where": <selector>, "opacity": 1.0}`. Without `where` it covers every
paintable texel, as a base coat.

**Decal**: flat art projected along its normal onto the surface that faces it.

| Key | Meaning |
|---|---|
| `image` / `text` / `shape` | The art. `image` is an RGBA image (straight alpha). `text` takes `font`, `colour` and an optional `outline: {colour, width}`, where width is a share of the letter height. `shape` is `"disc"` or `"rect"`, with `colour` and an optional `border: {colour, width}` |
| `centre`, `normal` | where it sits and which way the surface faces there (outwards) |
| `up` | which way is up on the art; default `[0, 0, 1]` (Blender's up). Give `[0, -1, 0]` or the like for art on a top surface |
| `right` | overrides the computed right (rarely needed) |
| `width` / `height` | in model units; give one to keep the art's aspect |
| `rotation` | degrees, counter-clockwise as seen by the viewer |
| `depth` | how far off its plane it reaches (default 2 % of the model's diagonal). Lower it on thin parts (a cape, a blade, a fin) so it does not reach through to the far side |
| `facing` | only texels whose normal faces the decal's normal at least this much (cosine, default 0.35) |
| `mirror` | also place the reflection on the other side of the mirror plane, **still reading correctly** |
| `allowShared` | let it cover texels that show more than once (only for symmetric art such as a plain disc) |

A decal reads correctly for a viewer who looks at it against its normal with `up` pointing up: its right is that
viewer's right (`right = cross(-normal, up)` in the right-handed frame). With `mirror`, the copy gets the reflected
centre, normal and up and recomputes right, so "12" stays "12" on the far side, never "21" backwards.

### Selectors

Every key given must hold (AND); `any` is OR; `not` inverts.

| Key | Picks |
|---|---|
| `parts: ["*Helmet*", "*Pauldron*"]` | texels of objects whose name matches a glob |
| `box: {min: [x, y, z], max: [x, y, z]}` | inside a box; `null` leaves a side open |
| `facing: {direction, min, max}` | the normal's cosine to a direction in a range (tops: `[0,0,1]` min 0.5; undersides and bellies: `[0,0,-1]`; sides: `[1,0,0]` with `symmetric`) |
| `plane: {point, normal}` | the half-space the normal points into: two-tone splits, shorts / trousers, a lower hull (tilt the normal to make the split rise or fall) |
| `band: {point, normal, width, offset}` | a slab: hoops, cuffs, stripes, pinstripes, slashes (tilt the normal), chequer rows |
| `radial: {centre, axis, min, max}` | distance from a line: rings round a limb, tail, barrel, handle or wheel rim |
| `symmetric: true` | test the point reflected onto the positive side, so both sides get the same paint |
| `any: […]`, `all: […]`, `not: {…}` | combine |

For repeated features, two stripes either side of the centreline are **one** `band` at `x = +offset` with
`symmetric: true`. A chequer is a few `band`s along one axis combined with `any`, intersected with bands along the
other.

---

## 4. Paint masks

The mask says which texels a skin may change (0..1; soft edges blend with the base). `paintWhere: <selector>`
narrows it further in 3D.

| `mask.source` | Use when |
|---|---|
| `all` | the whole sheet is paint (a sheet with nothing to keep) |
| `alpha` (`path`, default the base; `paint: transparent / opaque`) | the base (or a mask texture) carries the paint area in its alpha: a "paintable" base whose transparent texels are paint |
| `image` (`path`, `invert`) | you have a greyscale mask, white = paint (a kit mask that leaves out skin and face) |
| `disagreement` (`paths: [3+ skins]`, `threshold`, `minIsland`, `close`) | the model already has several skins: paint exactly where they differ. Everything they share is kept (a face, hands, buckles, tyres, trim, mechanical parts). Raise `minIsland` (texels at the map resolution) on sheets of many small parts so specks drop out |

Check the mask once on the model before detailed work: paint a single loud fill (`#FF00FF`) and render it. Anything
magenta that should not change, or anything grey that should, means the mask needs work.

**Shading.** A flat fill over a base with baked ambient occlusion, cloth folds, panel lines or rim shading loses them.
With `"shade": {"source": "base", "reference": "median"}`, every painted colour is multiplied by the base's brightness
over the median brightness of the painted area, so the base's shading carries into the new colours. Use it when the
base is a real coloured skin. Leave it off for a flat, neutral "paintable" base.

---

## 5. Recipes

**Characters**
- **Hoops / halves**: `band`s with a `[0, 0, 1]` normal for hoops. For halves, a `plane` with a `[1, 0, 0]` normal,
  but only on unmirrored UVs (on mirrored ones both halves show one colour).
- **Sleeves, cuffs, collars**: in a T-pose, `band` with a `[1, 0, 0]` normal at the cuff's x, `symmetric: true`. The
  collar is a `radial` round the neck's vertical axis between two radii, limited by a thin `box` in z.
- **Trousers / shorts / skirt**: `plane` at the waist with a `[0, 0, -1]` normal, `symmetric: true`.
- **Number and name on the back**: `text` decals with a `[0, 1, 0]` normal (a model facing -Y) and an `outline`. A
  front number is the same with a `[0, -1, 0]` normal.
- **Crest or badge on the chest**: an `image` decal on one side. Check that side's texels are not mirrored.
- **Armour trims**: `parts` for the armour pieces plus a thin `band` or `radial` along the edge, or a `facing` limit
  for the outer faces only.
- **Shoulder emblems on both pauldrons**: one decal with `mirror: true`, so both read correctly. It needs unshared
  texels; mirrored pauldrons take only symmetric art (with `allowShared`).

**Creatures**
- **Dorsal stripe**: `band` with a `[1, 0, 0]` normal at x = 0 (straddles the centreline, symmetric by nature), limited
  by `facing: {direction: [0, 0, 1], min: 0.2}`.
- **Belly colour**: `facing: {direction: [0, 0, -1], min: 0.3}`, `symmetric: true`.
- **Tail or leg rings**: `radial` round the limb's axis in the rest pose, combined with `band`s along it.
- **Spots, scales, fur patterns**: the default AI repaint mode, or the painter for the colours plus the default mode
  for the texture.

**Vehicles**
- **Two-tone split**: `fill` primary, then `fill` secondary `where: {plane: {point: [0, 0, z], normal: [0, 0, -1]}}`,
  then a `band` on the same plane with a small width in a trim colour for the pinstripe.
- **Stripes over the top**: a `band` across the centreline (`normal: [1, 0, 0]` when x is across), or two with
  `symmetric`. Limit them with `box` or `facing` to the top surfaces.
- **A slash on each side**: a `band` whose normal is tilted from the long axis (`[0, cos a, sin a]`), restricted by
  `facing: {direction: [1, 0, 0], min: 0.5}` and `symmetric: true`.
- **Coloured rims or hubs**: `parts` for the wheel objects, plus a `radial` round the axle for rings.
- **Number roundel**: a `disc` decal with a `border`, then a `text` decal at the same centre, both with `mirror`.

**Props, weapons, buildings**
- **Team colour on chosen parts**: `parts` (the grip, the stock, the shield face, the door).
- **Grip wraps, barrel bands**: `radial` round the handle's or barrel's axis, combined with `band`s along it.
- **Hazard chevrons**: two or more tilted `band`s combined with `any`, inside a `box`.
- **Signage or wordmarks**: a `text` decal with its `normal` facing out of the panel and `up` along +z (or along the
  panel's slope). For a split panel, use two decals, one word each.

**Any model**
- **AI emblem**: generate it on chroma-key green (magenta when the art is green), run
  `key_art.py raw.png emblem.png`, then use an `image` decal. Keep emblems bold and simple: they are seen at a few
  dozen pixels.
- **Many variants**: palettes x styles in one file. `--jobs` paints them in parallel; `--preview` writes a flat
  contact sheet. Then run `render_views.py` per skin for the real review.

---

## 6. Checks: what painter mode refuses, and why

- **A decal that lands on no texel**: the centre, normal, size or facing is wrong. Re-read the coordinates on the
  views.
- **A decal on texels that show more than once**: on a mirrored island the same texels are the left and the right
  side, so text painted there is backwards on one side. On a reused island it appears on every copy. Fixes:
  - move the decal onto texels only one side uses (`--debug` shows them grey, shared red or orange);
  - shrink it;
  - for art that is symmetric anyway (a plain disc), set `allowShared`.

  If the decal must go there, the model needs unmirrored UVs for that area first: re-UV it (`bt-unwrap` or Blender)
  and re-run `surface_map.py`.
- **Warning: a non-symmetric fill on mirrored texels**: both sides show one side's paint there. Make the fill
  `symmetric`, or keep one-sided paint off mirrored islands.
- **Warning: a decal partly outside the paint mask**: the masked part will not show.

A mirrored texel belongs to the triangle on the negative side of the mirror plane; the positive side reads the same
texel. Symmetric paint is therefore always safe on mirrored islands.

---

## 7. Delivering skins for runtime switching

Skins are delivered as `TOOLKIT.TextureAtlasSkin` sets (the Agent Reference's Custom Shader Code Instructions, "Model
skins and variants"):

- **Every slice of one set is the same size and format**, because they are stacked into one texture array. Paint every
  skin of a sheet at the same `size`.
- **One set per sheet, paired by index.** A model whose skin spans several sheets (body + head, armour + cloth, hull +
  wheels) gets one set per sheet. Skin *n* is slice *n* of **every** set, so one index switches the whole model. Paint
  them from one design family (the same palettes and style names) so they stay paired.
- **A manifest per set** names the skins in order: `{"count": 3, "skins": [{"index": 0, "name": "Home"}, …]}`.
- **Index 0 is the starting skin** unless the component's default index says otherwise.
- Name files so their order is obvious (`<Sheet>_<NN>_<Name>.png`), and import them with the same settings (sRGB
  colour, mip-maps, the same max size and compression).
