# bt-optimize — the Unreal → WASM pass

The route for an **Unreal Engine 5.9 web game** (the engine's Wasm platform: WebGPU, the mobile forward and deferred
tiers — the Unreal Engine WASM game platform, UnrealTemplate's `/play` page framing `<export>/index.html?args=/Game/<level>`).
It measures the packaged game in UnrealTemplate, surveys **one level** and the project's web settings in a headless
editor, tunes a **duplicate of the level** (`<Level>_Optimized`, never the source), packages the duplicate into a
**separate export**, measures again at the same times after `OnLoadComplete`, and reports. `SKILL.md`'s router sends a
`.uproject`, a `/Game/…` level or an UnrealTemplate project here; `planning.md` R1–R8 is the playbook for a spec or plan
of the same work.

**Build on the engine's own web documents, do not repeat them.** Read once, from the engine root:
`Engine/Platforms/Wasm/Docs/Performance.md` (renderer tiers, frame pacing, threads, memory, start-up, shader and
pipeline compiles, prewarm lists), `SupportMatrix.md` (browsers, what the web tiers do not run: Nanite, virtual shadow
maps, hardware ray tracing) and the engine skill `Engine/Platforms/Wasm/Skills/web-perf-hillclimb/` (A/A-paired arms,
new-frame FPS, the look check). This pass is the **level** side of that work — content changes on a copy, proven with
the plugin's counters; runtime cvars and project config are hill-climb arms, and this pass only proposes them.

---

# Invocation

```
/bt-optimize --platform:unreal <Project.uproject> --level:/Game/Maps/Level [--out:/Game/Maps/Level_Optimized]
             [--analyze] [--instance-from:4] [--small-prop:50] [--lod-from:2000] [--exclude:Name1,Prefix*]
             [--times:10,15,20] [--no-package] [--no-browser]
```

- **`--level:`** — the one level to optimize. **It is never written**: tune duplicates it and edits only the copy. Other
  levels, `MapsToCook` and the chunk labels (Primary Asset Labels) are left alone and hashed to prove it.
- **`--out:`** — the working copy (default `<level>_Optimized`, beside the source).
- **`--analyze`** — measure and survey only (and `tune --dry-run` for the plan); changes nothing.
- **`--instance-from:`** — copies of one mesh, material set and shadow flag before they become one instanced static
  mesh component (default `4`).
- **`--small-prop:`** — props whose largest side is under this many **centimetres** stop casting shadows (default `50`).
- **`--lod-from:`** — meshes with this many triangles and one LOD get generated LODs, on copies (default `2000`).
- **`--exclude:`** — actor labels (or `Prefix*`) never tuned: actors a Blueprint or the level script finds by reference.
- **`--times:`** — seconds after `OnLoadComplete` at which the game is measured (default `10,15,20`).

Map them onto `optimize_level.py`: `--instance-from N`, `--small-prop-cm M`, `--lod-from N`, `--exclude A,B*`,
`--output <path>`, `--dry-run`.

# What this pass guarantees

1. **Measured before and after, at the same times.** `profile-unreal.mjs` opens the game in UnrealTemplate, waits for
   `OnLoadComplete` (the engine page's `ue-ready` when the export has no plugin), and measures at the same seconds after
   it in both exports: host frame times, and — in Development builds with the UnrealToolkit plugin — `debug:stats`
   (the game's frame time, draw calls, primitives and where each count comes from), the time to ready, and the download
   by file as the server sent it. `compare-profiles.mjs` prints the tables.
2. **The source level is untouched; one level at a time.** Tune hashes the source level, every other level and every
   chunk label before and after (`sourceUnchanged`, `protectedFiles`, `otherLevelsAndChunkLabelsUnchanged` in
   `tune.json`) and fails if any moved. Shared assets are never edited: dense meshes get LODs on copies, and materials
   that lack the instanced-mesh usage are copied (`<out>_Meshes/`, `<out>_Materials/`).
3. **Every change has its reason.** `tune.json` lists each change (kind, target, objects, change, why), what was left
   alone and why, and the project-wide proposals.
4. **Project settings are proposals.** Renderer tier, texture sets, device profiles and quality presets, prewarm lists,
   web-only cvars: reported with the engine document that backs them, never changed.
5. **It looks the same.** A screenshot per measured time in each run, side by side.
6. **A read-only project stays read-only.** A project the user must not write (D14-style) is surveyed on a copy of its
   project files (`.uproject`, `Config/`, `Content/`, `Platforms/`, the editor binaries); its export is served in place
   by a server whose log goes to scratch. `find <project> -newer <marker>` proves nothing changed.

# How an Unreal web frame spends its draws — what to look for

Measured on the UnrealToolkit test project (`UnrealToolkit/TestProject`, UE 5.9 Wasm Development, mobile deferred tier,
Chrome on macOS) — `Lvl_Test01`: a floor, a sun, a sky light, fog and 225 separate StaticMeshActors of one cube and one
material instance:

- **The WebGPU RHI leaves the engine's draw counters at 0.** `GNumDrawCallsRHI` / `GNumPrimitivesDrawnRHI` come from
  the GPU profiler's event stream, and the WebGPU RHI emits only frame-time and frame-boundary events into it. The
  plugin's `debug:stats` therefore reads the RHI's own draw counter from its `WEBGPU_FRAME` log line (the game must start
  with `-WebGPUStats=N`: `profile-unreal.mjs` adds `-WebGPUStats=60` to the link) and falls back to a **scene count**
  (mesh sections of the static meshes rendered in the last frames, main pass, before any merging). `drawCallsSource`
  says which (`webgpu`, `rhi`, `scene`). Primitives are always the scene count on the web (`primitivesSource: scene`).
- **The renderer already merges identical static draws.** With GPU Scene on the mobile renderer, the 225 cubes cost the
  RHI a handful of instanced draws: `Lvl_Test01` issues 26 RHI draws a frame (every pass), `Lvl_Test03` with 30 rotated
  cones 22. Replacing the 225 actors with one instanced static mesh component leaves the RHI count at 26 and cuts the
  scene's mesh draws 227 → 3 — the renderer stops tracking, culling and building draw commands for 224 primitives
  (CPU work per frame). Expect RHI draws to fall only where the copies differ in what the merge needs (Movable copies,
  per-primitive data, different LODs); the scene count always shows the instancing.
- **An instanced component needs a material with the instanced-mesh usage.** The editor adds *Used with Instanced
  Static Meshes* when a person places one; a headless tune does not, and the cooked game then draws every instance with
  the default (grey) material. Tune copies the material chain beside the copy with the usage on.
- **Frame rate is not the measure here.** A small level runs at the browser's 60 Hz either way. Measure the
  heavy cases the hill-climb way (`-dpcvars=t.MaxFPS=0,r.VSync=0`, one tier per run, A/A pairs — web-perf-hillclimb) when
  a level is really GPU- or command-bound.
- **Download size is the code and chunk 0.** The test export sends 69 MB before ready (the `.wasm` and chunk 0); the
  optimized level adds ~4 KB. MyProject's FirstPerson export sends 95.8 MB, 87.1 MB of it before `ue-ready`
  (42.5 MB `.wasm`, 29.2 MB chunk-0 `.ucas`). Late chunks (`pakchunk1+`) arrive after ready.

# The tune rules — and why each exists

Enforced by `scripts/unreal/optimize_level.py` (`tune`).

| Step | Rule | Why |
|---|---|---|
| Work on a copy | `<Level>_Optimized` is rebuilt from the source on every run (an old copy is removed first); the copy may never be the source | The source stays the baseline; a re-run is a reset |
| Repeated props | ≥ `instance-from` plain StaticMeshActors of one mesh, material set and shadow flag, none moving or excluded → one actor with one InstancedStaticMeshComponent (Static, same materials, collision profile, transforms) | One component draws every copy per section per pass, and the scene tracks one primitive instead of hundreds |
| Instanced materials | A material whose base lacks *Used with Instanced Static Meshes* → a copy of its chain in `<out>_Materials/` with the usage on | Without it the cook leaves out the instanced shaders and the copies draw grey; the source materials keep serving every other level |
| Never moves | A Movable plain StaticMeshActor with no physics, movement component, attach parent or own class → Static | Static primitives keep cached draw commands and shadow depths |
| Small props | Largest side under `small-prop` cm → Cast Shadow off | A few shadow pixels for one more draw in every cascade |
| Dense meshes | ≥ `lod-from` triangles, one LOD, not Nanite → three generated LODs (100 / 50 / 25 % at screen sizes 1.0 / 0.4 / 0.15) on a copy in `<out>_Meshes/`, the copy level pointed at it | Distant copies draw a fraction of the triangles; the shared mesh stays as it is |
| Lights, Blueprints, World Partition, chunks | Reported, never changed; `MapsToCook` and the chunk labels are not edited | They change lighting, logic or every level's packaging |

Reported by `survey`, never changed: actors by class; every mesh with triangles, LODs, Nanite and placements; movers;
lights and shadow casters; textures with their sizes (asset registry); the project's renderer settings the web tiers do
not run (Lumen GI and reflections, distance fields, virtual shadow maps, ray tracing, Nanite) and the web-only settings it
already carries in `Platforms/Wasm/Config/` with the comment above each line as its reason (MyProject:
`r.AllowOcclusionQueries=False` — objects blinked with late occlusion results).

---

# Pipeline

Set these once (the UnrealToolkit test project; adjust for another project):

```bash
SKILL_DIR=<absolute path of the bt-optimize skill>
UE=/Volumes/External/UnrealEngine/UE_5.9
PROJECT=<absolute .uproject>;  LEVEL=/Game/Maps/Lvl_Test01;  OUT=${LEVEL}_Optimized
REPORT=<absolute report folder>               # <project>/.agents/optimize/<Level>_Wasm, or the feature's tests/ folder
HOST=http://localhost:<UnrealTemplate dev port>   # an origin the export's AllowedOrigins lists (quoted in the ini)
CDP_PORT=<free DevTools port>;  PORT_BEFORE=<port>;  PORT_AFTER=<port>
SERVE="$UE/Engine/Binaries/ThirdParty/Python3/Mac/bin/python3 -I -B $UE/Engine/Platforms/Wasm/Build/Tools/web/serve.py"
ue_py() {  # ue_py <optimize_level.py arguments> — one headless editor run
  "$UE/Engine/Binaries/Mac/UnrealEditor-Cmd" "$PROJECT" -run=pythonscript -script="$SKILL_DIR/scripts/unreal/optimize_level.py $*" \
    -EnablePlugins=PythonScriptPlugin,EditorScriptingUtilities -unattended -nosplash -nullrhi -abslog="$REPORT/editor.log"
  grep -h "BTOPT" "$REPORT/editor.log" | tail -3     # the last line is "BTOPT DONE ok" or "BTOPT DONE failed: …"
}
```

## Phase 0 — Preflight

- The editor modules are compiled (a C++ project: `Engine/Build/BatchFiles/Mac/Build.sh <Project>Editor Mac Development
  -Project=$PROJECT`); a commandlet with stale modules exits instead of asking.
- The baseline export is a **Development** build with the UnrealToolkit plugin (Test and Shipping pages drop link
  arguments and the plugin compiles `debug:stats` out). Package it with the project's own script — for the test
  project `sh UnrealToolkit/Tools/package-wasm.sh` (→ `UnrealToolkit/Export/Wasm`).
- Serve it with a response log in scratch: `$SERVE --root <export>/Wasm --port $PORT_BEFORE --log-json <scratch>/before.jsonl`.
- UnrealTemplate on an allowed origin: `npx vite --mode testproject --port <port> --strictPort` (scene list overrides on
  the command line, e.g. `env VITE_SCENE_BASE_URL=… VITE_SCENE_LIST='…' npx vite …`; never edit the template).
- A read-only project: copy `*.uproject Config Content Platforms Source` and `Binaries/<Platform>/{UnrealEditor.modules,
  UnrealEditor.uclasses,libUnrealEditor-<Project>.dylib}` to scratch, touch a marker, and run `survey` on the copy.
- `shasum -a 256 <Content>/…/<Level>.umap` — recorded for the report.

## Phase 1 — Measure the current export

```bash
node "$SKILL_DIR/scripts/qa/profile-unreal.mjs" --host $HOST --build http://localhost:$PORT_BEFORE/index.html --level $LEVEL \
  --server-log <scratch>/before.jsonl --export-dir <export>/Wasm --times 10,15,20 --port $CDP_PORT \
  --shots "$REPORT/shots-before" --out "$REPORT/before.json"
# the scene count too (no -WebGPUStats in the link): mesh draws before the renderer merges them
node "$SKILL_DIR/scripts/qa/profile-unreal.mjs" … --webgpu-stats 0 --times 10,15 --out "$REPORT/before-scene.json"
```

`hasDebugStats: false` means no plugin or a non-Development build: frame times and download still count; say draw calls
need the plugin.

## Phase 2 — Survey and plan

```bash
ue_py survey --level $LEVEL --report "$REPORT/survey.json"
ue_py tune --level $LEVEL --dry-run --report "$REPORT/tune-plan.json"
```

Tell the user the frame (draws by source, the largest repeated group, what the web does not run) and the plan in a few
lines. `--analyze` stops here.

## Phase 3 — Tune

```bash
ue_py tune --level $LEVEL --report "$REPORT/tune.json"      # + --instance-from / --small-prop-cm / --lod-from / --exclude
ue_py survey --level $OUT --report "$REPORT/survey-optimized.json"   # the copy: instanced components, draws estimate
```

`tune.json` must say `sourceUnchanged: true` and `otherLevelsAndChunkLabelsUnchanged: true` (tune exits with an error
otherwise).

## Phase 4 — Package the copy into its own export

Add the copy to the cooked maps **on the command line** — `MapsToCook` and the chunk labels stay as they are, the copy
(unlabelled) lands in chunk 0 — and archive into a separate folder:

```bash
EXPORT_DIR=$PWD/UnrealToolkit/Export-Optimized sh UnrealToolkit/Tools/package-wasm.sh \
  -map=/Game/Maps/Lvl_Test01+/Game/Maps/Lvl_Test02+/Game/Maps/Lvl_Test03+/Game/Maps/Lvl_Test01_Optimized
$SERVE --root UnrealToolkit/Export-Optimized/Wasm --port $PORT_AFTER --log-json <scratch>/after.jsonl &
```

The copy plays at `index.html?args=$OUT` (and `bridge:open-level` cannot open it, since it is not in `MapsToCook`).
Never package into the baseline's folder.

## Phase 5 — Measure again, compare, look

```bash
P="$SKILL_DIR/scripts/qa/profile-unreal.mjs"
node "$P" --host $HOST --build http://localhost:$PORT_AFTER/index.html --level $OUT --server-log <scratch>/after.jsonl \
  --export-dir UnrealToolkit/Export-Optimized/Wasm --times 10,15,20 --port $CDP_PORT --shots "$REPORT/shots-after" --out "$REPORT/after.json"
node "$P" … --level $OUT --webgpu-stats 0 --times 10,15 --out "$REPORT/after-scene.json"
C="$SKILL_DIR/scripts/qa/compare-profiles.mjs"
node "$C" --label Original,Optimized "$REPORT/before.json" "$REPORT/after.json" > "$REPORT/compare.md"
node "$C" --label Original,Optimized "$REPORT/before-scene.json" "$REPORT/after-scene.json" > "$REPORT/compare-scene.md"
```

Compare each pair of shots (`shots-before/t-<s>s.png` ↔ `shots-after/t-<s>s.png`): the same view, colours, shadows.

## Phase 6 — Report

```bash
node "$SKILL_DIR/scripts/qa/unreal-report.mjs" --dir "$REPORT" --export-url "http://localhost:$PORT_AFTER/index.html?args=$OUT"
```

`report.md` opens with **Package this level** (the copy, the `-map=` line, where it plays), then what changed and why,
what stayed and why, the proposals, the protected-file hashes, the survey and the before → after tables. Reply with the
side-by-side shots and both draw counts (RHI and scene), each named by its source.

---

# Files this pass writes

| Path | What |
|---|---|
| `Content/…/<Level>_Optimized.umap` | the working copy (tuned) |
| `Content/…/<Level>_Optimized_Materials/` | material copies with the instanced-mesh usage, when the source lacks it |
| `Content/…/<Level>_Optimized_Meshes/` | mesh copies with generated LODs, when a mesh qualifies |
| `<separate export>/Wasm` | the optimized export (the test project: `UnrealToolkit/Export-Optimized/Wasm`) |
| `$REPORT/survey*.json`, `tune*.json` | the editor's reports |
| `$REPORT/before*.json`, `after*.json`, `compare*.md`, `shots-*/`, `report.md` | the profiles, comparisons, shots and the report |

# Troubleshooting

| Symptom | Fix |
|---|---|
| The commandlet exits at once, "modules are missing or built with a different engine version" | Build the editor target first (Phase 0) |
| `debug:stats` draw calls are 0 | An old plugin: rebuild with the plugin's frame-stats fix (`WebMessageFrameStats.cpp`); the RHI counters are 0 on WebGPU |
| `drawCallsSource: scene` although `--webgpu-stats 60` was passed | The link's arguments were dropped (a Test / Shipping page, or `ue-query-args` not `all`), or the game runs on another RHI |
| The instanced copies draw grey | The material lacks *Used with Instanced Static Meshes*; tune copies it — re-run tune and repackage |
| `DuplicateAsset failed: An asset already exists` | An old copy stayed in memory; tune removes the file and rescans — re-run it |
| Survey shows a handful of actors on a World Partition level | The actors were not loaded: tune and survey load every actor desc (`WorldPartitionBlueprintLibrary`) — check `worldPartition.actorDescs` |
| No `OnLoadComplete` | No plugin, or the host origin is not in `AllowedOrigins` (quote it: Unreal cuts an unquoted value at `//`); the profiler then measures from the page's `ue-ready` |
| RHI draws unchanged after instancing | Expected when the renderer already merged the copies (GPU Scene); the scene count shows the cut. Report both |
