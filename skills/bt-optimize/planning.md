# Planning optimization work — the bt-optimize playbook for bt-spec, bt-plan and bt-execute

Read this when a spec, a plan (Quick or full) or a plan task is about making a Unity scene run faster or lighter as
BabylonJS web content — "optimize `Level01.unity`", "create a quick plan to optimize …", "spec out optimizing the
forest level", "cut the draw calls", "this level runs at 30 FPS in the browser". The work itself is bt-optimize's
pipeline (`SKILL.md`): the spec records the decisions below, the plan arranges bt-optimize's phases as tasks, and
bt-execute's builders run the skill's scripts — **never re-implement them**. Running `/bt-optimize <scene>` directly
does the same work in one go; a spec or plan adds the dashboard, checkpoints and an independent verifier.

Not this playbook: a slow web app, script or UI (that is bt-profile), or authoring a new level.

**Pick the game platform first** (`SKILL.md` → *Game platform — pick the route first*). The decisions and tasks below
O1–O11 are the **Unity → BabylonJS** pass. A Blender scene for a three.js game follows **Blender → three.js (B1–B7)**
at the end of this playbook, a Unity project shipped as its own Web player follows **Unity → Web (U1–U8)** after
it, and an Unreal Engine web game follows **Unreal → WASM (R1–R8)** at the very end.

## What every optimization delivers

1. **One scene to export.** All work happens on the working copy `<Scene>_Optimized.unity` beside the source. The
   source is never edited and stays the before/after baseline. The working copy is the scene to export and to load in
   the game from then on. Its generated folders sit beside it and are part of it — never delete them while it is in
   use: `<Scene>_Optimized/` (baked lighting), `_UnskinnedMeshes/`, `_RetargetedClips/`, `_VatCrowd/`,
   `_CombinedMeshes/`. The report and the final message name the scene to export in their first lines, with that
   table, so nobody has to guess which file is "the optimized one".
2. **Measured, not guessed.** Frame rate, frame time and draws per pass (shadow maps, depth, main, post) before → after
   at the same pinned camera poses, plus the main-pass draws split by the object that owns them (`drawOwners`).
3. **The same look.** Unity captures of source and copy at the pinned poses, browser shots at the same poses, and —
   when a web game loads the scene — a look in the game through the game's own camera (the export viewer's default
   camera renders without the scene's post-processing).

## The standard decisions

State each in the spec's Functional Requirements / Decisions, or the plan's Codebase Analysis (Quick Plan) or
Decisions log (Heavy Plan). Change one only on the user's word or on measured evidence, and say which.

| # | Decision | Default | How it is proven |
|---|---|---|---|
| O1 | Work on the working copy; the source is the baseline | `--out` default `<Scene>_Optimized.unity`, rebuilt with `--reset` when the plan starts over | `BtCombine.PrepareCopy`; `working-copy.txt` names the source |
| O2 | Account for every draw before planning fixes | Pinned poses `--pin 40,60,75` (inside the scene's own motion) saved to the feature's `tests/poses-pinned.json` and replayed with `--poses` | Every owner group of 5%+ of main-pass draws is fixed or has a measured reason; `mainDraws` equals `passes.main` |
| O3 | Unskin every skinned mesh that does not deform | Tune `unskinRigid` — one-bone imports, offset bind poses, script hosts, renderer curves, frozen poses | `BtOptimize.Verify`: no rigid skinned mesh left; every remaining SkinnedMeshRenderer has its reason in `tune.md` |
| O4 | Instance every repeated mesh | `instanceRepeatsFrom` 4; **2** when the user asks to instance "wherever possible" | Every repeated shape in `drawOwners.repeats` is one instanced draw or listed with its reason; `Verify`: no repeat lightmapped or probe-lit |
| O5 | Nothing that moves is static | Tune `unfreezeAnimated` (static objects a clip, Timeline or physics body moves) | `Verify`: no static mover |
| O6 | Deforming crowds draw instanced | Tune `vatCrowdsFrom` 4: AnimatorControlRig VAT mode, VAT materials, renderer world scale 1, probes off | One draw per crowd material in view, each copy still animating its own state in the browser. One draw for a whole multi-colour crowd needs the runtime per-skin texture array (`shader-materials.md`) — a web-game follow-up |
| O7 | Lighting | Practical point / spot lights with no browser driver baked; shadowed ones stay runtime with shadows off. **"Keep the current look / lighting"** → `--keep-gi` and the copy's lighting settings equal the source's | `Verify`: lighting equal to the source, no new GI contributors (with `--keep-gi`); captures match |
| O8 | Merge static meshes only when it saves draws | Run `BtCombine.Analyze`; merge when `combine-plan.md` shows draws saved. A level already drawn as one renderer per material saves nothing → `--no-combine`, recorded with the plan's numbers | `BtCombine.Verify` problems=0 when merged |
| O9 | Prune shadow casters whose shadow lands on nothing visible | Candidates from `survey.md` (flat surfaces) and the browser's per-cascade dump (`--casters true`: roads, ground, water, far backdrops); `BtOptimize.PruneShadowCasters` with the list | Each entry kept only when Unity captures at every pinned pose show no shadow change; shadow-map draws fall |
| O10 | Project-wide levers are proposals, not changes | Shadow cascade count / distance, KTX2 textures, CSS-pixel resolution change every scene: measure and propose them as follow-ups unless the user asked | — |
| O11 | Anything the engine cannot do is a re-runnable script | One project script (`AgentScripts/<slug>/…`) with entry points run after Tune, each safe to re-run after `--reset` | The report's **Redo after `--reset`** lists the full sequence |

**Questions worth asking** (at most one, with the recommended default; everything else is inferred and stated):
keep the current lighting exactly (O7 `--keep-gi`, no merging) or allow a re-bake that merging needs — default: keep
when the lighting was hand-tuned or the user praises the current look, otherwise allow. Never ask about thresholds,
poses or tools — the defaults above are the answer.

**Find these in the project before writing** (never ask): the scene path; whether its export is current
(`bt_status` → `exportRoot`, `scenes/<scene>.gltf`); which web game code loads the export by name (search the web app
for the lower-cased scene file name) — the plan's last task points it at the optimized export, a one-line change; an
earlier run's `.agents/optimize/<Scene>/` (survey, profiles, poses) to reuse; Animators, Timelines and crowds the
survey names.

## The standard task list

All Unity tasks share one track (one editor per project). Each phase runs one costly session (export + pinned
profile) that proves every task in it.

### Phase 1 — Baseline and the instancing pass

- **T1 — Baseline, draw by draw.** Export the source when stale; bt-optimize Phases 0–2 with `--analyze` and the
  pinned profile run with `--casters true`; copy the pinned poses to `tests/poses-pinned.json`. Write
  `tests/baseline.md`: draws per pass and FPS at each pin, the per-owner table, every repeated shape and what stops it
  instancing, every SkinnedMeshRenderer with its verdict, the shadow casters per cascade. Unity captures of the source
  at every pinned pose (`PoseView`) — the look reference.
  Tests: `mainDraws` = `passes.main` at every pin; every SkinnedMeshRenderer has a verdict. Verify level: live.
- **T2 — Working copy: unskin, unfreeze, instance, VAT crowds, lights; bake; export; measure.** Phase 3 (`PrepareCopy`,
  `Tune` with the decided options; Analyze / Apply only when O8 says merge), Phase 4 (bake, `BtOptimize.Verify`,
  `BtCombine.Verify` when merged), Phase 5 captures at the pinned poses, Phase 6 export + pinned profile replaying
  `tests/poses-pinned.json`, `compare-profiles` into `tests/compare-T2.md`.
  Tests: `Verify` problems=0. Acceptance: main-pass draws fall at every pin; every repeat one draw or its reason;
  captures match T1's; 0 console errors. Verify level: live.

### Phase 2 — Shadow casters, final proof

- **T3 — Prune shadow casters.** From T2's per-cascade dump and the survey's candidates write
  `tests/shadow-casters.md` (each caster's draws per cascade, verdict and reason); `PruneShadowCasters` with the prune
  list; captures at every pinned pose — drop any entry whose removal shows, re-run the prune; re-bake; `Verify`.
  Acceptance: shadow-map draws fall at the pins; every shadow visible in T1's captures is still there.
  Verify level: live.
- **T4 — Final measure, game check, report.** One export; pinned + timeline profiles; `compare-profiles` T1 → final into
  `tests/compare-final.md`; point the web game at the optimized export when it loads the source's; drive the game to
  the pinned views and check the look through the game's own camera (post-processing on), animated props and crowds
  animating, 0 console errors; bt-optimize Phase 8 report with **Export this scene**, **Draws by owner**, **What stayed
  and why** and **Redo after `--reset`**. Verify level: live.

Add a task only for real extra work: a merge pass worth its own checkpoint, a project script (O11), a runtime
follow-up the user asked for (a per-skin VAT array, a camera's post chain). Put a project-wide lever (O10) in the
follow-ups, not the plan.

**Estimate:** Unity rate per task; the first VAT crowd in a project and the game check are outsized (2×). Biggest
uncertainty to name: whether the crowd's Animators keep their own state in the VAT export, and how long the bake takes.

## Executing it (bt-execute)

- Builders copy the skill's `scripts/` into `AgentScripts/bt-optimize/` and `scripts/qa/` into
  `.agents/optimize/.qa-tools/` (Phase 0) and run them; the plan's task brief carries the relevant `SKILL.md` phases and
  the Tune JSON. Never hand-edit the working copy outside a script: `--reset` would lose it.
- The verifier gets **What this skill guarantees** from `SKILL.md`, the `Verify` output and the paired captures. A
  pinned comparison counts only when the paired shots show the same view.
- Snapshots per visual task: the Unity capture and the browser shot at one pinned pose, before → after.
- Never commit, and never delete the source, the working copy or an earlier copy; tidying old scenes is the user's call.

---

## Blender → three.js (B1–B7)

The pass is [`platforms/blender-three.md`](platforms/blender-three.md): `scripts/blender/optimize_scene.py`
(`survey`, `tune`, `export`) and `scripts/qa/profile-three.mjs`, compared with `compare-profiles.mjs`. Use it for
"optimize `content/level.blend`", "the three.js scene draws too much", "instance the props in this .blend".

### What it delivers

1. **One GLB to load.** The working copy `<scene>_optimized.blend` beside the source and its export
   `content/export/<scene>_optimized.glb`; the source `.blend` and its GLB stay the baseline. The game's one scene URL
   is pointed at the optimized GLB.
2. **Measured, not guessed.** Draw calls per pass (shadow maps, other targets, main), frame times, triangles,
   geometries, textures and programs before → after at the same pinned poses, plus `drawOwners` per pin.
3. **The same look.** Pinned shots of both GLBs at every pose, side by side, and a clean console.

### The standard decisions

| # | Decision | Default | How it is proven |
|---|---|---|---|
| B1 | Work on the working copy; the source is the baseline | `tune` writes `<scene>_optimized.blend`, always rebuilt from the source | `tune.json` → `sourceUnchanged: true`; the source's hash and modification time unchanged |
| B2 | Account for every draw before planning | Pinned poses (`--pin 3,6`, plus a close view of the repeated props in a poses file) saved to the feature's `tests/poses-pinned.json` and replayed with `--poses` | Every owner group of 5%+ of main-pass draws is fixed or has a reason; `mainDraws` = `frameMainDraws` |
| B3 | Instance every repeated mesh | `--instance-from 2`: identical copies (same topology, coordinates within 0.1 mm, same materials) become linked duplicates under one parent and export as `EXT_mesh_gpu_instancing` | `export.json` → `gpuInstanced` lists each group with its count; `drawOwners.repeats` has no blocker left for them |
| B4 | Never remove a node the game uses | Names found in the game's code (`--code src`) and `--exclude` are never instanced or joined | `survey.json` → `protected` with the file that names each |
| B5 | Join only neighbours | Unique static meshes with the same materials whose boxes touch (`--gap 0.25`, `--spread 3`) | `tune.md` lists each join and its draws saved |
| B6 | Web export settings | bt-blender's `export_asset` settings with GPU instancing, meshopt and WebP; textures capped at 2048 px | `export.json` → `settings`, `extensions_used`, bytes before → after |
| B7 | Lights, shadows, materials and LOD are game code | Reported with their measured cost, proposed as follow-ups, never changed by the pass | — |

**Questions worth asking:** none by default. Ask only when the game finds objects by a pattern the code search
cannot see (names built at run time): which objects must keep their own node — default: the `--code` search result.

**Find these in the project before writing** (never ask): the `.blend` and its current GLB (`content/export/`); the
code that loads it (`grep -rn "<scene>.glb" src`); the dev server command and a free port; an earlier run's
`.agents/optimize/<scene>/` or `tests/poses-pinned.json` to reuse.

### The standard task list

Blender work on one project stays on one track.

- **T1 — Baseline, draw by draw.** Phase 0–2 of `platforms/blender-three.md`: profile the current GLB at pinned poses
  (`tests/poses-pinned.json`), survey the source; write `tests/baseline.md` with draws per pass, the per-owner table,
  every repeated group with its blocker, and the join plan. Tests: `mainDraws` = `frameMainDraws` at every pin.
  Verify level: live.
- **T2 — Tune, export, measure, point the game.** Phases 3–6: `tune` (the decided options), `export --compare`, the
  after profile replaying the poses, `compare-profiles` into `tests/compare-pinned.md`, the paired shots, the game's
  scene URL changed to the optimized GLB, the report. Tests: the source hash unchanged; every instanced group in
  `export.json` → `gpuInstanced`. Acceptance: fewer draws at every pin, the same look in the paired shots, no console
  error. Verify level: live.

Add a task only for real extra work: re-making copies that differ by rotation or scale as linked duplicates in the
source (the user's call — the source is theirs), or a game-code follow-up (LOD, fewer shadow casters).

**Estimate:** small — the Blender runs take seconds; the time is in the two profile runs and the look check.


---

## Unity → Web (U1–U8)

The pass is [`platforms/unity-web.md`](platforms/unity-web.md): `scripts/unity-web/BtWebOptimize.cs` (`Survey`,
`Tune`, `Verify`, `Build`) run in the project's Editor, `scripts/qa/profile-unity.mjs` (the player in UnityTemplate),
compared with `compare-profiles.mjs` and reported by `unity-web-report.mjs`. Use it for a Unity project shipped as its
own Web player: "optimize the Unity WebGL build", "make Scene01 use WebGPU", "the Unity web player draws too much",
"shrink the Unity web download". Never for a Unity project whose scenes go through the Babylon Toolkit exporter
(that is Unity → BabylonJS, O1–O11).

### What it delivers

1. **One build to ship.** The working copy `<Scene>_Optimized.unity`, the `Web_Optimized` build profile (its own
   player-setting overrides and scene list, the copy first) and the optimized player in its own folder; the source
   scene, the default profile, Player Settings and the global scene list stay the baseline.
2. **Measured, not guessed.** Draw calls, SetPass calls, triangles, FPS and frame times at the same seconds after
   `OnLoadComplete`, the time to `OnLoadComplete`, and the download size by file (as served, and gzip / Brotli
   estimates for development builds, which Unity never compresses).
3. **WebGPU first, WebGL 2 still runs.** The optimized player reports WebGPU in a WebGPU browser and WebGL 2 with
   `navigator.gpu` removed, both with a clean console.
4. **The same look.** Screenshots at each measured time, before / after / fallback, side by side.

### The standard decisions

| # | Decision | Default | How it is proven |
|---|---|---|---|
| U1 | Scene changes on a working copy; the source is the baseline | `Tune` rebuilds `<Scene>_Optimized.unity` from the source every run | `tune.json` → `protectedFiles` unchanged, `sourceUnchanged: true`; `verify.json` → `problems=0` |
| U2 | Settings changes in a separate profile only | `Web_Optimized` in `Assets/Settings/Optimized Build Profiles/` (out of the default profile's folder), a copy of the default profile with its own Player Settings | The default profile, `ProjectSettings.asset` and `EditorBuildSettings.asset` hash the same before and after |
| U3 | Measure at fixed times after `OnLoadComplete`, development players | `--times 5,10,15 --window 3`; `debug:stats` from the web message bus | Both runs have `hasDebugStats: true` and the same `times` |
| U4 | Repeated props that never move are batched | ≥ 4 copies of one mesh and material set with nothing moving them → Batching Static, and static batching on in the profile; moving copies get instancing in material copies | Draw calls before → after; `tune.json` lists the group |
| U5 | WebGPU first, WebGL 2 fallback | Auto Graphics API off; WebGPU, WebGL 2 | `after-webgpu.json` → `graphicsApi: WebGPU`; `after-webgl2.json` (`--webgpu off`) → `OpenGLES3`; no console errors |
| U6 | Build size | Managed stripping High, Strip Engine Code, IL2CPP Optimize Size, Web code optimization Disk Size, WebAssembly 2023, data caching on; exceptions kept | `download` before → after; the player still answers the bus |
| U7 | Compression for the host | Brotli for HTTPS hosting; gzip when the host is plain HTTP (Chrome and Firefox decode Brotli only over HTTPS); development builds are uncompressed either way | `profileSettings.compression`; the report says what is served |
| U8 | Lights, the render pipeline asset, materials and textures are reported, not changed | The pipeline asset is shared by every profile | `survey.json` lists them with their cost |

**Questions worth asking:** none by default. Ask only when the host serves over plain HTTP in production (gzip
instead of Brotli) or the game reflects over its own types (High stripping needs a `link.xml`).

**Find these in the project before writing** (never ask): the source scene and the build's scene list; the default
WebGL profile; the project's build script and static server (for the UnityToolkit test project
`UnityToolkit/Tools/build-webgl.sh` and `serve-export.mjs`); the UnityTemplate dev-server origins the build's bus
allows; whether a verifier or another track uses the same Unity project (one Editor at a time).

### The standard task list

Unity work on one project stays on one track.

- **T1 — Baseline, survey, tune, verify.** Phases 0–3 of `platforms/unity-web.md`: profile the current build
  (`tests/before.json`), `Survey`, `Tune`, `Verify`. Tests: the survey parser reads the recorded survey; the tune
  report names neither the source nor the default profile as changed. Verify level: unit.
- **T2 — Build, measure, compare, report.** Phases 4–6: `Build` the development player into its own folder, serve it,
  profile on WebGPU and with WebGPU off, `compare-profiles`, `unity-web-report`, the paired shots. Acceptance: fewer
  draw calls for the repeated group, a smaller download, WebGPU and WebGL 2 both running with a clean console, the
  same look. Verify level: live.

Add a task only for real extra work: a `link.xml` for reflection-heavy code, a release build served over HTTPS with
Brotli, or a follow-up on the render pipeline asset (shadow distance and cascades, shared by every profile).

**Estimate:** small — Tune and Verify take seconds; the optimized build a minute or two (a first IL2CPP build longer);
the time is in the three profile runs.


---

## Unreal → WASM (R1–R8)

The pass is [`platforms/unreal-wasm.md`](platforms/unreal-wasm.md): `scripts/unreal/optimize_level.py` (`survey`,
`tune`) run in a headless Unreal Editor, `scripts/qa/profile-unreal.mjs` (the packaged game in UnrealTemplate),
compared with `compare-profiles.mjs` and reported by `unreal-report.mjs`. It builds on the engine's
`Engine/Platforms/Wasm/Docs/Performance.md`, `SupportMatrix.md` and `Skills/web-perf-hillclimb/` instead of repeating
them. Use it for "optimize `/Game/Maps/Level01` for the web", "the Unreal web build draws too much", "instance the
repeated props in this Unreal level".

### What it delivers

1. **One level to package.** The working copy `<Level>_Optimized` beside the source (with `_Materials/` / `_Meshes/`
   copies when needed), packaged into its own export with the copy added on the BuildCookRun command line; the source
   level, the other levels, `MapsToCook` and the chunk labels stay the baseline.
2. **Measured, not guessed.** The plugin's `debug:stats` (Development builds) at the same seconds after
   `OnLoadComplete`: draw calls from the WebGPU RHI's own counter (`-WebGPUStats=N` in the link) **and** the scene count
   (mesh draws before the renderer merges them), primitives, the game's frame time; host frame times; time to ready; the
   download by file as served (before and after ready).
3. **The same look.** Screenshots at each measured time, before and after, side by side.

### The standard decisions

| # | Decision | Default | How it is proven |
|---|---|---|---|
| R1 | One level, on a working copy; the source is the baseline | `tune` rebuilds `<Level>_Optimized` every run; other levels and chunk labels untouched | `tune.json` → `sourceUnchanged`, `otherLevelsAndChunkLabelsUnchanged`, `protectedFiles` hashes |
| R2 | Measure at fixed times after `OnLoadComplete`, Development builds with the plugin | `--times 10,15,20 --window 3`, `-WebGPUStats=60` in the link, plus a scene-count run (`--webgpu-stats 0`) | Both runs have `hasDebugStats: true`; `drawCallsSource` is `webgpu` (and `scene` for the second pair) |
| R3 | Repeated static props become instanced | ≥ 4 plain StaticMeshActors of one mesh, material set and shadow flag, nothing moving them → one InstancedStaticMeshComponent | `tune.json` lists the group; scene draws fall; `survey` of the copy shows the instanced component |
| R4 | Instanced materials compile for instances | Copies of the material chain with *Used with Instanced Static Meshes* in `<out>_Materials/`; the source materials untouched | The after shots show the original colours (a missing usage draws grey) |
| R5 | Static, shadows, LODs | Movable props nothing moves → Static; props under 50 cm → no shadow; ≥ 2000-triangle meshes with one LOD → three LODs on copies | `tune.json` changes and `leftAlone`, each with its reason |
| R6 | Package the copy separately, one level | `EXPORT_DIR=<new folder> package-wasm.sh -map=<MapsToCook levels>+<copy>`; play it with `index.html?args=<copy>` | The baseline export is unchanged; the copy loads with a clean console |
| R7 | Project-wide settings are proposals | Renderer tier, prewarm lists, texture sets, quality presets, web-only cvars (distance fields, occlusion queries) — measured as web-perf-hillclimb arms when the owner wants them | `survey.json` → `proposals`, `webUnsupported`, `webSettings` (each existing web-only line with its comment) |
| R8 | A read-only project is never written | Survey a copy of its project files; serve its export in place with the server's log in scratch | `find <project> -newer <marker>` prints nothing |

**Questions worth asking:** none by default. Ask only when Blueprints or the level script find actors by reference that
`--exclude` must protect (names the survey cannot see).

**Find these in the project before writing** (never ask): the level and its export (Development, with the plugin); the
packaging script and server (the test project: `UnrealToolkit/Tools/package-wasm.sh`, `serve-export.sh`); the
UnrealTemplate dev-server origins the project's `AllowedOrigins` lists; `MapsToCook` and the chunk labels; whether
another track uses the same Unreal project (one cook at a time).

### The standard task list

Unreal work on one project stays on one track (one cook at a time).

- **T1 — Baseline, survey, tune.** Phases 0–3 of `platforms/unreal-wasm.md`: profile the current export (both draw
  sources), `survey`, `tune`, `survey` the copy. Tests: the survey parser reads the recorded survey; the tune report
  names no protected file as changed. Verify level: unit.
- **T2 — Package, measure, compare, report.** Phases 4–6: package the copy into its own export, serve it, profile at the
  same times, `compare-profiles`, `unreal-report`, the paired shots. Acceptance: fewer scene draws for the repeated
  group (and RHI draws where the renderer had not already merged them), the same look, no console error.
  Verify level: live.

Add a task only for real extra work: a web-perf-hillclimb job for a proposal the owner accepted (one arm per change,
A/A pairs), prewarm lists, or a texture-set cook for phones.

**Estimate:** small — survey and tune take seconds per level; an incremental package a few minutes (a cold one about
five); the time is in the packages and the profile runs.
