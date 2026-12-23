# bt-optimize — the Blender → ThreeJS pass

The route for a ThreeJS game whose scenes are built in Blender and exported as GLB (ThreeTemplate: `content/*.blend`
→ `content/export/*.glb`, served at `/scenes/` in development and loaded at `/play?scene=/scenes/<file>.glb`). It
measures the running page, surveys the `.blend`, tunes a **working copy** (never the source), exports it with
bt-blender's web settings, measures again at the same pinned camera poses and reports. `SKILL.md`'s router sends a
`.blend` argument or a ThreeJS project here; `planning.md` B1–B7 is the playbook for a spec or plan of the same work.

---

# Invocation

```
/bt-optimize <scene.blend> [--out:<scene>_optimized.blend] [--glb:<content/export/…>.glb] [--analyze]
             [--instance-from:2] [--no-join] [--gap:0.25] [--spread:3] [--max-texture:2048]
             [--exclude:Name1,Prefix*] [--no-meshopt] [--no-webp] [--pins:3,6] [--no-browser]
```

- **`<scene.blend>`** — the source scene. **It is never written**: `tune` opens it and saves only the working copy.
- **`--out:`** — the working copy (default `<scene>_optimized.blend` beside the source). **`--glb:`** — its export
  (default `content/export/<scene>_optimized.glb`, next to the source's export).
- **`--analyze`** — measure and survey only; changes nothing.
- **`--instance-from:`** — copies of one shape (same geometry, same materials) needed before they become one
  instanced draw (default `2`; `0` turns instancing off).
- **`--no-join`**, **`--gap:`** (metres between bounding boxes that still count as touching, default `0.25`),
  **`--spread:`** (metres a joined group may reach past its largest piece, default `3`).
- **`--max-texture:`** — longest texture side kept, pixels (default `2048`; `0` keeps every size).
- **`--exclude:`** — objects (names or `Prefix*`) never instanced or joined.
- **`--no-meshopt` / `--no-webp`** — export without `EXT_meshopt_compression` / WebP textures.
- **`--pins:`** — seconds after the scene is shown at which the camera pose is recorded (default `3,6`). Replay an
  earlier run's poses (or a hand-made poses file) instead, so every run of the scene is measured from the same views.

# What this pass guarantees

1. **Measured before and after, at the same views.** `profile-three.mjs` pins the camera at recorded poses and
   measures draw calls per pass, frame times, triangles, geometries, textures and programs; the after run replays the
   before run's poses. `compare-profiles.mjs` prints the tables — the same report the Unity → BabylonJS pass gives.
2. **The source is untouched.** `tune` hashes the source before and after (`sourceUnchanged` in `tune.json`; the run
   fails if it ever changed), refuses `--out` pointing at it, and writes no `.blend1` backup beside the copy.
3. **Every draw is accounted for.** `drawOwners` at each pin splits the main-pass draws by owning object, measured per
   draw through the renderer's `info.update`, and lists every repeated shape still drawn once per copy with why.
4. **Every change has its reason.** `tune.json` / `tune.md` list each change (objects, draws saved, why) and what was
   left alone (and why).
5. **It looks the same.** Pinned shots of the original and the optimized GLB at every pose, side by side; the page
   loads the optimized GLB with no console error.
6. **One GLB to load, named.** The report opens with the working copy, its GLB, and the one-line scene URL change
   that points the game at it.
7. **Re-runnable.** `tune` always starts again from the source; rerunning `tune` + `export` rebuilds the result.

# How a ThreeJS frame spends its time — what to look for

Measured on ThreeTemplate's sample courtyard (65 objects, 48 of them crates, each its own mesh datablock):

- **One draw per mesh per material, again per shadow-casting light.** ThreeJS has no automatic batching: 65 meshes
  drew 66 main-pass draws (the renderer's own output pass is one more, `Output Color Transform`) and the sun's shadow
  map drew all 65 again — 131 draws a frame for a scene of eight distinct shapes.
- **Instancing is the big lever.** `EXT_mesh_gpu_instancing` loads as one `InstancedMesh`: 48 crates are one draw in
  the main pass and one in each shadow map. An instanced mesh frustum-culls as a whole (all copies or none), so on a
  close view the original's culled draws come back as part of one draw — still far fewer.
- **Blender's exporter writes the extension only for linked duplicates under one parent.** Copies must share one mesh
  datablock and be children of the same node; separate datablocks — what `Add > Mesh` per copy, imports and many
  generators leave — export as separate meshes even when they are identical.
- **"Identical" needs a tolerance.** Separate but identical primitives carry float noise (one measured UV: 0.14375006
  against 0.14374994), so `tune` compares topology exactly and coordinates within 0.1 mm. A copy whose location was
  applied into its vertices (`Apply > Location`) differs only by an offset: it is matched from its geometry's corner
  and its origin is moved by the difference, so its world-space geometry is unchanged.
- **Instancing compiles one more shader variant per material.** The instanced and non-instanced versions of a material
  are separate programs (6 → 10 on the sample): a one-off compile cost at load, far smaller than the draws saved.
- **Joining pays only for pieces that sit together.** Two meshes with the same material that touch (a fountain's basin
  and its column) draw once joined; joining pieces across the scene makes one mesh that never culls.
- **Shadows multiply everything.** Each shadow-casting light renders every caster again; a point light six times.
  Light setup lives in the game code (the template's game mode), not the `.blend`: report it, never change it.
- **Download size.** bt-blender's meshopt + WebP settings shrank the sample GLB 478 KB → 54 KB (with the instancing).

# The tune rules — and why each exists

Enforced by `scripts/blender/optimize_scene.py` (`tune`).

| Step | Rule | Why |
|---|---|---|
| Protect named objects | An object named in the game's code (`--code <src folder>`, whole-word search of `.ts/.tsx/.js/.jsx/.json/…`) or by `--exclude` is never instanced or joined | Instancing and joining both remove the object as a node; a game that calls `getObjectByName("Crate07")` would lose it |
| Instance repeats | Mesh objects with the same topology, coordinates within tolerance and the same materials, `--instance-from` copies or more, become linked duplicates of the first copy's mesh, parented (world transform kept) under one empty `<Shape>_instances` | The glTF exporter turns the children of one node that share a mesh into `EXT_mesh_gpu_instancing`; ThreeJS draws them as one `InstancedMesh` |
| Never instance | A copy with children, animation data or drivers, or one kept by the rule above | glTF instancing needs leaf nodes that do not move on their own |
| Modifiers compare in place | A mesh with modifiers or shape keys matches only a copy whose base and evaluated meshes both match where they are | A modifier may depend on where the vertices are; copies with different modifier settings must never share a mesh |
| Join neighbours | Unique static meshes with the same materials and parent whose bounding boxes touch (within `--gap`) and stay within `--spread` of the largest piece are joined into `<Material>_joined` | One draw instead of several, with culling kept local |
| Never join | Instanced or protected objects, shared meshes, animated or constrained objects, objects with children, modifiers (a join drops them), shape keys or custom properties (exported as glTF extras the game may read) | Each would change what the game sees or can find |
| Cap textures | Images over `--max-texture` on their longest side are scaled down in the copy and packed into it | GPU memory and download size; packing keeps the scaled pixels (an external file would be read again at full size) |
| Purge | Unused meshes, materials, images, textures and node groups are removed | The meshes the linked duplicates replaced still ship otherwise |

Reported, never changed: lights and shadows (game code), materials and shaders, LOD (a ThreeJS `LOD` is game code;
propose it when a dense mesh fills little of the screen), Draco versus meshopt (meshopt is the default because the
template's loader decodes it and it is faster to decode).

---

# Pipeline

Set these once (ThreeTemplate; adjust the folders for another ThreeJS project):

```bash
SKILL_DIR=<absolute path of the bt-optimize skill>
PROJECT=<absolute path of the ThreeJS project>          # holds content/ and src/
SOURCE="$PROJECT/content/<scene>.blend"
NAME=$(basename "$SOURCE" .blend)
COPY="$PROJECT/content/${NAME}_optimized.blend"
GLB_BEFORE="$PROJECT/content/export/$NAME.glb"; GLB_AFTER="$PROJECT/content/export/${NAME}_optimized.glb"
REPORT="$PROJECT/.agents/optimize/$NAME"                  # or the feature's tests/ folder in a plan
PORT=<free dev server port>; CDP_PORT=<free DevTools port>
BLENDER=$(node <bt-blender skill>/scripts/bt-blender.mjs --which-blender)
optimize() { "$BLENDER" --background --factory-startup --python-exit-code 1 \
  --python "$SKILL_DIR/scripts/blender/optimize_scene.py" -- "$@" | grep '^BT_BLENDER_RESULT'; }
```

## Phase 0 — Preflight

- Blender found (`--which-blender`), bt-blender installed beside bt-optimize (`optimize_scene.py` imports its
  `export_asset` settings and tool contract; `BT_BLENDER_SCRIPTS` points elsewhere).
- The Agent Reference's `references/scripts/bt-cdp.mjs` installed (`profile-three.mjs` drives Chrome with it;
  `--cdp <path>` or `BT_CDP` when it lives elsewhere). No `npm install` is needed for the ThreeJS tools.
- The source's export is current: `$GLB_BEFORE` newer than `$SOURCE`, otherwise export the source first (with the
  project's own export step, so "before" is what the game ships today).
- Start the project's dev server: `cd "$PROJECT" && npx vite --port $PORT --strictPort` (run it in the background).
  Its first load optimizes dependencies and reloads once; `profile-three.mjs` re-attaches after that reload.
- `shasum -a 256 "$SOURCE"` — recorded for the report.

## Phase 1 — Measure the current export

```bash
mkdir -p "$REPORT"
node "$SKILL_DIR/scripts/qa/profile-three.mjs" --base http://localhost:$PORT --port $CDP_PORT \
  --scene /scenes/$NAME.glb --pin 3,6 --window 4 --settle 2 --shots "$REPORT/shots-before" --out "$REPORT/before-pinned.json"
```

`--pin` records the camera's pose at each moment (position, quaternion, field of view, clip planes) and holds it:
the pose is applied before every main-pass render, so an orbit or follow camera cannot move the view while it is
measured. When the game's camera never moves on its own, add hand-picked views to a poses file (`{"pins":[{"atSeconds":
3,"pinned":{"position":[…],"rotation":[x,y,z,w],"fov":50}}]}`) and pass `--poses` — a close view of the repeated props
shows what the overview hides. Read the JSON: `census` (backend WebGPU / WebGL2, meshes, instanced meshes, materials,
lights and shadow casters, geometries, textures, programs), per pin `baseline` (FPS, p50 / p95 / worst frame ms,
`drawCalls`, `passes.shadowMaps` / `otherTargets` / `main`, triangles) and `drawOwners` (`mainDraws` equals
`frameMainDraws` by construction; `repeats` names every shape drawn once per copy).

## Phase 2 — Survey and plan

```bash
optimize survey --scene "$SOURCE" --code "$PROJECT/src" --report "$REPORT/survey.json"
```

The survey lists per object its triangles, materials, texture sizes, modifiers, parent, animation, custom properties
and shape id; `repeatedGroups` (each once, with its count, the draws now and after, and its blocker); `joinPlan`;
`notJoined` and `protected` with reasons; `oversizedTextures`; and `totals` (`drawsBefore` → `drawsAfter`, one draw
per material slot per mesh, before the shadow pass). Put the profile's `drawOwners` beside it: every owner group of 5%
or more of the main-pass draws is fixed by the plan or has a written reason. Tell the user the frame (draws per pass,
top owners, repeated shapes) and the plan in a few lines. `--analyze` stops here; otherwise continue without waiting —
the source is safe.

## Phase 3 — Tune the working copy

```bash
optimize tune --scene "$SOURCE" --out "$COPY" --code "$PROJECT/src" --report "$REPORT/tune.json"   # + the run's options
```

Read `tune.md`: each change with its reason, `sourceUnchanged: true`, and what was left alone. The run exits 1 if the
source changed — stop and report it.

## Phase 4 — Export

```bash
optimize export --scene "$COPY" --out "$GLB_AFTER" --compare "$GLB_BEFORE" --report "$REPORT/export.json"
```

The export uses bt-blender's `export_asset` glTF settings (modifiers applied, Y up, tangents for normal-mapped
materials, float images converted to 8-bit sRGB, Geometry Nodes instances shipped as GPU instances) with
`EXT_mesh_gpu_instancing`, `EXT_meshopt_compression` and WebP. `export.json` → `summary` (bytes, nodes, meshes,
primitives, triangles, materials, textures, extensions, `gpuInstanced` nodes with their instance counts) and `compare`
(the same for the original GLB). `gltf-stats.mjs` reads `.gltf` exports; for GLBs these two summaries are the file
comparison.

## Phase 5 — Measure again, compare, look

```bash
node "$SKILL_DIR/scripts/qa/profile-three.mjs" --base http://localhost:$PORT --port $CDP_PORT \
  --scene /scenes/${NAME}_optimized.glb --poses "$REPORT/before-pinned.json" --window 4 --settle 2 \
  --shots "$REPORT/shots-after" --out "$REPORT/after-pinned.json"
node "$SKILL_DIR/scripts/qa/compare-profiles.mjs" --label Original,Optimized "$REPORT/before-pinned.json" "$REPORT/after-pinned.json" > "$REPORT/compare-pinned.md"
```

Compare every pair of shots (`shots-before/pin-<t>s.png` ↔ `shots-after/pin-<t>s.png`): the same view, the same
materials, shadows and brightness. Both runs must list no console errors (`consoleErrors`). `compare-browser.mjs`
drives the Babylon Toolkit player page, so this pass takes its side-by-side from these pinned shots instead.

## Phase 6 — Point the game at the optimized GLB

Search the game for the source's GLB name (`grep -rn "$NAME.glb" "$PROJECT/src"`, the route's `sceneUrl`, a scene
catalog) and change that one URL to `${NAME}_optimized.glb`; play through the game's own camera with a clean console.
Scenes are served from `content/export/` by default; if this game keeps its GLBs in `public/`, copy the optimized one there.

## Phase 7 — Report

Write `$REPORT/report.md` and reply with images. Open with **Load this scene**: the working copy, its GLB, the source
(untouched — the baseline) and the one-line scene URL change. Then: draw calls per pass before → after at each pin
(`compare-pinned.md`), frame times, triangles, geometries / textures / programs, file size and meshes (`export.json`);
**what changed and why** (`tune.md`); **draws by owner** at each pin and the repeated shapes still drawn per copy, with
why; **what stayed and why** (protected objects, modifiers, lights in game code); the side-by-side shots; anything
skipped, stated as such; **Redo**: the `tune` and `export` commands with their options.

---

# Files this pass writes

| Path | What |
|---|---|
| `content/<scene>_optimized.blend` | the working copy (tuned) |
| `content/export/<scene>_optimized.glb` | its export — the GLB the game loads |
| `$REPORT/survey.json` | the survey of the source |
| `$REPORT/tune.json`, `tune.md` | every change with its reason, what was left alone, the source hash check |
| `$REPORT/export.json` | the export settings and file summaries (optimized and original) |
| `$REPORT/before-pinned.json`, `after-pinned.json`, `compare-pinned.md`, `shots-*/` | the profiles, the comparison and the pinned shots |
| `$REPORT/report.md` | the report |

# Troubleshooting

| Symptom | Fix |
|---|---|
| `bt-blender's scripts were not found` | Install bt-blender beside bt-optimize, or set `BT_BLENDER_SCRIPTS` to its `scripts/blender` folder |
| A repeated prop is not in `repeatedGroups` | Its copies differ: different materials, topology, a modifier setting, or rotation / scale applied into the vertices (only an applied location is matched). Re-make the copies as linked duplicates in Blender, or accept the draws |
| A group has a blocker | Read it: children, animation, a name in the game code (`--code`), `--exclude`, or below `--instance-from` |
| `export` lists no `gpuInstanced` node for a group | The copies were not leaves under one parent in the copy: run `tune` again from the source (never hand-edit the copy) |
| `profile-three`: timed out waiting for `GameManager.DebugState` | The page is not a development build, the route or `--scene` path is wrong, or the GLB failed to load (see `consoleErrors`) |
| Draw counts jump between pins | The view moved: pass `--poses` from the before run; check that the shots match |
| The optimized scene is missing an object the game uses | It was instanced or joined: add the name to `--exclude` (or let `--code` find it) and rerun `tune` + `export` |
