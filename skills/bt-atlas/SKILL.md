---
name: bt-atlas
description: "The Texture Atlas Skill makes skin sets for the BabylonJS game platform's TOOLKIT.TextureAtlasSkin — texture variations of any UV-mapped 3D model (characters, creatures, vehicles, props, weapons, buildings) that are drop-in swaps for the same geometry and UVs, switched at runtime by index. Two painting modes: the default repaints the flat atlas with AI image generation and composites it back strictly inside the UV islands (painterly / organic changes: clothing, skin tones, faces, fur, camo, materials, weathering); `--painter` paints by script in the model's 3D frame from a JSON design (team kits, faction and clan colours, armour trims, creature markings, vehicle liveries, stripes, two-tone splits, numbers, names, text and logos that must read correctly, exact brand colours, palette x style families), so bands run straight across UV seams and decals never mirror, even on mirrored or reused UV islands; rigged models are painted in their rest pose. `--template` first gives a model hand-paintable UVs — a paint template of a few big, upright, never-mirrored panels at one texel density, packed with left / right pairs side by side, the hidden and underside trim split off on its old UVs, the existing textures re-baked onto it, and a labelled wire sheet and paint kit for people to paint on — when mirrored or fragmented UVs fight a livery, kit or marking design. Use whenever the user wants skins, outfits, colour variants, team or faction looks, liveries or texture variants for a model. Works for any model, asset or genre."
---

# What this skill makes

A **skin set** for `TOOLKIT.TextureAtlasSkin`: N textures for one model, all the same size and on the model's own UVs,
that the game switches between by index (`setSkinIndex`). Any model qualifies — a character's outfits, a team's kits,
a creature's colour morphs, a weapon's finishes, a vehicle's liveries, a building's paint schemes. Both modes produce
the same kind of output; they differ only in how the slices are painted. Deliver them the same way either way
(**Deliver the set**, below). A third step, `--template`, prepares the canvas: it gives the model hand-paintable UVs
that either mode (or a person) then paints on.

The runtime switch (`TOOLKIT.TextureAtlasSkin`) is specific to the BabylonJS game platform. The textures themselves are
plain images on the model's own UVs, so a three.js, Unreal Engine WASM or Unity WebGL game can swap them with its own
material code.

# Invocation

```
/bt-atlas <base-texture> <uv-layout> <variation-brief>                       # default: AI repaint of the atlas
/bt-atlas --painter <model> <material>[,<material>] <base-texture> <brief>   # painter mode: painted in 3D by script
/bt-atlas --template <model> <material> <base-texture>                       # make hand-paintable UVs first
```
- **`<base-texture>`** — the existing skin; defines overall look & feel (painter mode keeps it outside the paint mask).
- **`<uv-layout>`** — the wireframe/island map for the same texture (default mode only).
- **`<model>`** — the mesh the texture is on: FBX, GLB / glTF, OBJ or .blend, rigged or not (painter mode only).
- **`<material>`** — the material(s) that sample the texture (painter and template modes; `surface_map.py --list`
  shows them).
- **`<variation-brief>`** — how to vary the texture: how many variants, colours, styles, text, what to keep.
- If any input is missing, ask for it before starting. Never guess a file path or URL.

Examples:
```
/bt-atlas knight_albedo.png knight_uv.png "6 variants: rusted, gilded, blackened steel; keep the face and the cloth"
/bt-atlas --painter footballer.fbx Kit kit_albedo.png "8 team kits: two-tone shirt, sleeve bands, crest on the chest, player number on the back"
/bt-atlas --painter dragon.glb Body dragon_albedo.png "4 clan colourings: back stripes, belly colour, a clan rune on each shoulder"
/bt-atlas --painter car.glb Body body_albedo.png "8 liveries: two-tone split, twin stripes, a number on both doors"
/bt-atlas --template robot.glb Armour armour_albedo.png      # mirrored, fragmented armour UVs -> paintable panels
```

---

# Choose the mode

State the mode and the reason in one line, then go.

- **`--painter`** when the design must line up with the 3D shape or read correctly: team kits and faction colours,
  armour trims, creature markings, vehicle liveries, stripes, bands, two-tone splits, numbers, names, text, crests,
  logos and emblems, exact hex colours, a palette x style family. Also use it when the UV layout is mirrored or reused
  (left and right share texels, so text would mirror), or has many small islands a stripe must cross.
- **Default (AI repaint)** when the change is painterly or organic, on a clean layout, with nothing to align or read:
  fabric, skin tones, faces, hair, fur, scales, camo, materials, rust and weathering.
- **`--template` first** when the model's UVs fight the design: left and right share mirrored islands (a number or
  name could never differ per side), one surface is cut into many small or tilted islands, or people will paint
  liveries, kits or markings by hand. It is a one-time step per model; then paint on the template with either mode.

Painter and template modes need the model and Blender. The default mode needs the UV-layout image. They combine: an
AI-generated emblem placed by the painter, AI weathering over a painter design, or either one on a template. The full
decision guide, procedure, design format and recipes are in `<skilldir>/references/painter.md`. **Read it before any
painter run.**

## Painter mode (`--painter`) in brief

1. `surface_map.py <model> --list` (headless Blender): rigs, objects, materials, bounds. Pick the sheet's material(s).
2. `surface_map.py <model> <sheet.npz> --material <name> --resolution 4096` maps every texel's 3D point, normal and
   part, and flags texels on mirrored or reused islands. Rigged models are mapped in their rest (bind) pose.
3. `render_views.py <model> <views.png> --skin <material>=<base.png>` to learn the frame (Blender world, +Z up; glTF
   models face -Y) and read off coordinates. `paint_skin.py --describe <sheet.npz> --debug <png>` gives bounds and flags.
4. Paint mask (`all` / `alpha` / `image` / `disagreement` of existing skins). Check it with one loud fill on the model.
5. Design JSON: palettes x styles of fills (`plane`, `band`, `box`, `facing`, `radial`, `parts`, `symmetric`) and
   decals (`image` / `text` / `shape`, `mirror` for both sides). Emblems come from the image tool on chroma-key green,
   keyed with `key_art.py`.
6. `paint_skin.py <design.json> --jobs 4 --preview <sheet.png>`. It fails, naming the layer, on a decal that lands
   nowhere or on texels that show more than once.
7. `render_views.py` per skin: judge every skin on the model from every side (text reads correctly on both sides,
   bands continuous, nothing painted that should be kept). Fix and re-paint.
8. Deliver the set (below).

Blender runs headless as `<Blender> --background --factory-startup --python-exit-code 1 --python <script> -- <args>`.

## Template mode (`--template`) in brief

The rules, targets, outputs and proof are in `<skilldir>/references/paint-template.md`. **Read it before a template
run.**

1. Learn the frame with `render_views.py` (glTF faces -Y, +Z up: the defaults; FBX: pass `--front` / `--up`,
   e.g. `--front -x`).
2. `paint_template.py <model> <material> <out-folder> --rebake <base-texture> [--skins <existing skins> ...]`
   (headless Blender). The invocation's `<base-texture>` is passed as `--rebake`, and `<out-folder>` is a
   `PaintTemplate/` folder next to the model unless the user names one. Seam splits from the importer (glTF / GLB)
   are welded first; rigged models are laid out in their rest pose, with bone display shapes removed. The script
   selects the paint (visible, not facing down or inward, cut as whole regions along creases), lays each panel out
   as one upright, unmirrored, straightened island at one texel density (projected along its facing first, relaxed
   or unwrapped only when that would squash or fold it), lays a mirrored right panel out as the twin of its left
   one, packs left / right pairs together and small panels in a bottom strip, splits off the trim
   (`<object>_Trim`, material `<material>_Trim`, old UVs), and writes `template.blend` (`PaintUV` first),
   `template.json`, the labelled wire, mask and island sheets, the `.ora` paint kit and the re-baked maps.
3. Check `template.json`: the targets met or missed, `disputedTrim` (with `--skins`), the panel names.
4. Prove it: render old against new (`render_views.py`, then `paint_template.py compare`: mean <= 2/255, every
   16x16 block <= 10/255), and `surface_map.py ... --uv-map PaintUV` reports 0 `shared_sides` and 0 `reused`.
5. Paint on the template: by hand on the kit, with the default mode (`template_islands.png` is the `<uv-layout>`),
   or with `--painter`. Deliver two paired sets: paint slices on the template, trim slices as they were.

## Deliver the set (both modes)

- **Same size, same format.** Every slice of one set stacks into one texture array: paint or composite every variant
  of a sheet at the same size, and import them with the same settings (sRGB colour, mip-maps, max size, compression).
- **One set per sheet, paired by index.** A model whose skin spans several sheets (body + head, hull + wheels,
  armour + cloth) gets one set per sheet, and variant *n* is slice *n* of **every** set, so one index switches the
  whole model. Name files so the order is obvious (`<Sheet>_<NN>_<Name>.png`).
- **A manifest per set** names the variants in order: `{"count": 3, "skins": [{"index": 0, "name": "Home"}, …]}`.
- **Wire it.** One `TextureAtlasSkin` per renderer that changes: its `albedoSlices` (plus any normal / metallic /
  emissive sets), `textureData` = the manifest, and `defaultIndex` = the starting variant. Index 0 is the base look
  unless you say otherwise.
- **Check in the browser.** The Unity editor shows only the base material; skins apply at runtime. A transpiled Shader
  Graph material also needs `TextureAtlasSkin.RegisterGraphChannels` with the **sampled** texture name. See the Agent
  Reference's Custom Shader Code Instructions, "Model skins and variants".

The rest of this file is the **default (AI repaint) mode**.

---

# Generate Texture Atlas (UV-safe atlas variations)

Create N variations of a model's base color texture atlas using AI image
generation, guaranteeing every output keeps the **exact same UV layout** as the
base so it can be swapped onto the same model geometry/UVs without re-mapping.

Use the user's message after the skill name as the `arguments`.

The core trick: AI image editors will not respect UV-island edges on their own —
they bleed paint into the empty/padding areas and sometimes shift islands. So we
**never ship the raw AI output**. We generate, then **mask-and-composite**: keep
only the pixels inside the UV-island footprint from the AI image and take
everything else verbatim from the base texture.

This skill is general purpose. It makes no assumption about where islands sit in
the atlas (top/bottom/left/right) — the mask is derived automatically from the
UV layout image.

## Inputs you need from the user (ask if missing)
1. **Base color texture** (PNG) — the existing skin; defines overall look & feel.
   A local file path or an `http(s)://` URL both work.
2. **UV layout image** (PNG) — the wireframe/island map for the same texture
   (white island outlines on dark background is the typical export). If only a
   combined "all submeshes" layout exists, that works too. A local file path or
   an `http(s)://` URL both work.
3. **What to vary vs preserve** — e.g. "change clothing + face, keep the horse
   hide and the eye island". Inspect the base + layout yourself to identify the
   islands; confirm ambiguous ones with the user.
4. **Number of variations and a brief per-variation description** (the creative
   direction: skin tones, faces, color schemes, materials, etc.).
5. **Output directory** — default to a `SkinVariations/` folder next to the base
   texture if not specified.

If the base texture or UV layout isn't supplied at all, ask for it — don't
guess or substitute a placeholder. If it IS supplied (local path or URL) but is
wrong (path doesn't exist, URL isn't reachable / doesn't return an image, or
the content isn't actually an image), STOP before generating anything — do not
guess, substitute a different file, or continue with a partial setup. Tell the
user exactly which input failed and why, and ask for a corrected path/URL.

## Tools
- **Image generation**: pick the backend in this order:
  1. the tool or model the user named (e.g. "use nano-banana-2", "use Flux", "use Higgsfield");
  2. the **kie** image MCP (`kie-image-mcp`), the **default** where configured;
  3. the **Higgsfield API**, when the project's `.env` has `HIGGSFIELD_API_KEY` (checked by shape only, never printed);
  4. the **Higgsfield CLI** (`@higgsfield/cli`) where installed and signed in;
  5. the host's built-in image generation, or any other configured image tool.

  Whichever tool is used, pass BOTH the base texture and the UV layout as reference
  images to it. Match `aspect_ratio` to the texture (usually `1:1`), request a
  resolution/size close to the texture size (e.g. `2K` for 2048px), and request
  PNG output. If no image-generation tool is available at all, tell the user
  and ask them to configure one before proceeding.

  - **kie**: `generate_image` with `reference_paths: [<base.png>, <uv_layout.png>]`
    (in that order), `out_path: <scratch>/raw/skin_var_NN.png`, `output_format: "png"`.
  - **Higgsfield API** (`HIGGSFIELD_API_KEY`): see the Agent Reference's `web-higgsfield-cli.md`. Run the
    installed wrapper in place, never a copy:
    `HF_API="https://raw.githubusercontent.com/babylontoolkit/agent/main/references/higgsfield/hf-api.mjs"`.
    1. **Use an edit model that takes both references in order**: `alibaba/qwen-image-3/edit` (1–3 ordered
       references, the closest match to "keep this layout") or `xai/grok-imagine-image-2.0` (up to 10). Base first:
       ```
       node "$HF_API" alibaba/qwen-image-3/edit --out <scratch>/raw/gen_NN --set prompt="<prompt>" \
            --file image_urls[]=<base.png> --file image_urls[]=<uv_layout.png> \
            --set resolution=2k --set aspect_ratio=1:1
       ```
    2. **Estimate first**: the same command with `--estimate` in place of `--out <dir>`. Tell the user the
       per-variant cost before a large batch.
    3. The wrapper saves `<request_id>_<field>.png` in the `--out` folder and lists it under `files` on stdout.
       Move it to `<scratch>/raw/skin_var_NN.png`. `composite_skin.py` resizes it to the base texture's size, so
       a 2K output for a 4K texture needs no extra step (the API image models stop at 2K).
    4. Run several variants as parallel calls from the shell, each with its own `--out` folder.
  - **Higgsfield CLI** (no API key): see the Agent Reference's `web-higgsfield-cli.md`. Install it locally
    (`npm i -D @higgsfield/cli`) and add the reference's download wrapper as `scripts/hf-generate.mjs` in
    the project. The CLI only returns URLs; the wrapper saves the file.
    1. **Upload both references once** and reuse the IDs for every variant, because every call that names
       a local path re-uploads it:
       `node_modules/.bin/higgsfield upload create <base.png> --json` and the same for `<uv_layout.png>`.
       Each returns `{ "id", … }`.
    2. **Use a model that takes several reference images**: `gpt_image_2_5` (default), `nano_banana_2`, or
       `seedream_v4_5`. Never use `z_image`, which accepts no references. Repeat the flag, base first:
       ```
       node scripts/hf-generate.mjs nano_banana_2 --prompt "<prompt>" \
            --image-references <base_id> --image-references <uv_id> \
            --aspect_ratio 1:1 --resolution 2k --out <scratch>/raw/skin_var_NN.png
       ```
    3. **Cost first**: run the same command once with `--cost` in place of `--out` (`nano_banana_2` at
       `2k` with references was 2 credits per image when verified). Tell the user the per-variant cost
       before a large batch.
    4. Run several variants as parallel wrapper calls from the shell, each with its own `--out`.
    5. The wrapper downloads each result to `--out`. `composite_skin.py` resizes it to the base texture's
       size itself, so an output at a different size needs no extra step.
- **Helper scripts** live in the `scripts/` folder next to this SKILL.md
  (need Python 3 + Pillow + numpy; the painter scripts also scipy, and Blender for the two Blender ones):
  - `scripts/uv_island_mask.py`  — build the island mask from the UV layout.
  - `scripts/composite_skin.py`  — composite one AI output through the mask onto the base.
  - `scripts/preview.py`         — `mask-overlay` to verify the mask; `sheet` for a contact sheet.
  - `scripts/surface_map.py`     — painter mode (Blender): map a texture sheet's texels to the 3D model.
  - `scripts/paint_skin.py`      — painter mode: paint skins from a design JSON.
  - `scripts/render_views.py`    — (Blender) render the model wearing skins from labelled views; useful in both modes.
  - `scripts/paint_template.py`  — template mode (Blender, then python3): hand-paintable UVs, sheets, kit, re-bakes.
  - `scripts/key_art.py`         — key AI art on a chroma-key background into an RGBA decal.
  Resolve `<skilldir>` as the directory containing this SKILL.md file, so scripts
  are at `<skilldir>/scripts/`. Install deps once if needed:
  `python3 -m pip install -r <skilldir>/scripts/requirements.txt`
  (or `python3 -m pip install pillow numpy`). Each script also auto-installs its
  own missing deps on first run.

## Procedure

### 0. Validate inputs
Confirm the base texture and UV layout are both usable before doing anything
else:
- **Local path**: confirm it exists and opens as a valid image.
- **URL**: confirm it's reachable and actually returns image content, then
  download it once into `<scratch>/` (e.g. `base_source.png` /
  `uv_layout_source.png`) — the helper scripts below only work on local files,
  so use these downloaded copies as "`<base.png>`"/"`<uv_layout.png>`" for every
  step from here on.

If either input fails validation, stop and report which one and why (missing /
wrong path / URL unreachable / not an image) instead of proceeding — never fall
back to a default or unrelated file.

### 1. Inspect
Read the base texture and the UV layout as images. Note the texture pixel size
(`sips -g pixelWidth -g pixelHeight <file>` on macOS, or open the image and check
its dimensions). Decide which islands change and which are preserved.

### 2. Build the UV-island mask
```
python3 <skilldir>/scripts/uv_island_mask.py <uv_layout.png> <scratch>/island_mask.png --size <TEXSIZE>
```
Defaults: `--radius 9 --thresh 35`. Increase `--radius` if big internal triangles
leave holes; lower `--thresh` if the wireframe is faint. Coverage is printed —
sanity check it (a full-body atlas is typically 20–50%).

### 3. Verify the mask (do not skip)
```
python3 <skilldir>/scripts/preview.py mask-overlay <base.png> <scratch>/island_mask.png <scratch>/overlay.png
```
Read `overlay.png`. The red tint MUST cover exactly the islands you intend to
change and NOT the preserved islands / dead space. If it's inverted or off,
re-run step 2 with adjusted params (the script already auto-strips a white border
frame; if the layout has unusual framing, that is the usual culprit).

### 4. Generate each raw variation
Save raw AI outputs to `<scratch>/raw/skin_var_NN.png` (NOT the final folder).
Use this prompt template with the chosen image-generation tool (the platform's
default, or whichever one the user named), filling the per-variation creative
bits and the preserve/change lists for the specific asset:

```
You are editing a {W}x{H} game model TEXTURE ATLAS (UV unwrap). Reference image 1
is the base color atlas (use it as the guide for overall look, layout and
proportions). Reference image 2 is the UV ISLAND MAP showing exact wireframe
outlines of every UV island.

ABSOLUTE LAYOUT RULES (this is a skin swap for one shared model — the UV layout
MUST match exactly):
- Reproduce reference image 1's GEOMETRY/LAYOUT exactly: every UV island stays in
  the same position, size, rotation and shape. Painted detail must fit inside the
  same island outlines.
- Keep these islands unchanged: {LIST WHAT TO PRESERVE}.
- Do NOT add any new art, portrait or object anywhere. Do NOT paint into the
  empty/black/white background. Paint ONLY inside existing colored islands.
- You may recolor/repattern ONLY: {LIST WHAT TO CHANGE}.
- Flat evenly-lit albedo/diffuse texture, no baked shadows.

VARIATION DETAILS: {creative description for this variant}
```
Generating several variants in parallel is fine. The raw output will likely bleed
outside the islands — that is expected and removed in the next step.

### 5. Composite through the mask -> final skins
For each variant:
```
python3 <skilldir>/scripts/composite_skin.py <base.png> <scratch>/island_mask.png \
    <scratch>/raw/skin_var_NN.png <FINAL_DIR>/skin_var_NN.png
```
This writes the shippable skin: island pixels from the AI image, everything else
identical to the base. Optional `--feather` (default 1.0px) softens the seam.

### 6. Review
```
python3 <skilldir>/scripts/preview.py sheet <scratch>/contact_sheet.png <FINAL_DIR>/skin_var_*.png
```
Read the contact sheet (and crop into key islands like faces if needed) to
confirm variety and quality. Regenerate any weak variants by repeating steps 4–5
for just those indices.

## Notes & gotchas
- Always pass BOTH base + UV layout as references to the generator; never rely on
  the prompt alone to hold the layout. On the Higgsfield API that means two
  `--file image_urls[]=` inputs, base first; on the CLI, two `--image-references` flags, base first.
- Generated outputs (kie or Higgsfield) must end up as local files in `<scratch>/raw/`;
  never reference a remote result URL from the finals or the engine project.
- The mask is the safety net. If a variant's island content is shifted inside its
  island, the composite clips it to the island shape — re-prompt that variant
  rather than widening the mask.
- Keep raw AI outputs separate from finals so you can re-composite without
  re-generating (e.g. after tuning the mask).
- For engine import (Unity, Unreal, BabylonJS, three.js), the finals go in the project's
  texture folder; the engine generates its own meta/import settings.

## How to use this skill
- Invoke it directly (e.g. the `/bt-atlas` slash command, if your tool derives one
  from this folder), or just ask in chat for new texture/skin variants — this
  skill applies whenever the request matches its description.
- Provide: the base color texture path, the UV layout image path, how many
  variations you want, and which islands to change vs preserve (a short
  creative direction per variation helps too). For example:
  > `/bt-atlas textures/hero_base.png textures/hero_uv_layout.png 4 vary armor color and face, keep the sword and hair`
- Anything you omit will be asked for before generation starts (see **Inputs**
  below). You can also name a specific image-generation tool/model to use (see
  **Tools** below) — otherwise the default available one is used.
- Output lands in `SkinVariations/` next to the base texture unless you specify
  another output directory.
- For team kits, faction colours, markings, liveries, stripes, numbers, names, text or
  logos — or any model whose left and right share UV islands — use painter mode instead, e.g.
  > `/bt-atlas --painter models/player.fbx Kit textures/kit.png 6 team kits with a crest on the chest and a number on the back`
  and give the model, the material(s) and the base texture (see **Choose the mode**).
