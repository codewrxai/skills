# bt-optimize — the Unity → Web pass

The route for a Unity project shipped as **its own Web player** (Unity's WebGL / WebGPU build — the Unity WebGL game
platform, UnityTemplate's `/play` page framing `<build>/index.html?scene=<Scene>`), never one whose scenes go through
the Babylon Toolkit exporter. It measures the running player, surveys the scene and the Web player settings, tunes a
**working copy** of the scene (`<Scene>_Optimized.unity`) and a **separate build profile** (`Web_Optimized`, with its
own player-setting overrides), verifies the copy, builds the optimized player, measures again at the same times after
`OnLoadComplete` — on WebGPU and on the WebGL 2 fallback — and reports. `SKILL.md`'s router sends a Unity Web-player
project here; `planning.md` U1–U8 is the playbook for a spec or plan of the same work.

---

# Invocation

```
/bt-optimize --platform:unity-web <Assets/…/Scene.unity> [--out:<Scene>_Optimized.unity] [--profile:<asset path>]
             [--base-profile:<asset path>] [--analyze] [--instance-from:4] [--small-prop:0.5] [--lod-from:2000]
             [--no-occlusion] [--no-webgpu] [--compression:brotli|gzip] [--stripping:High] [--exceptions:<name>]
             [--no-data-caching] [--exclude:Name1,Prefix*] [--times:5,10,15] [--release] [--no-browser]
```

- **`<Scene.unity>`** — the source scene. **It is never written**: Tune copies it and edits only the copy.
- **`--out:`** — the working copy (default `<source folder>/<Scene>_Optimized.unity`).
- **`--profile:`** — the optimized build profile (default `Assets/Settings/Optimized Build Profiles/Web_Optimized.asset`,
  outside `Assets/Settings/Build Profiles/` so a project build script that picks "the first Web profile" there keeps
  building the default one). **`--base-profile:`** — the profile it starts from (default: the active WebGL profile).
- **`--analyze`** — measure and survey only; changes nothing.
- **`--instance-from:`** — copies of one mesh and material set before they count as repeated (default `4`).
- **`--small-prop:`** — renderers whose largest side is under this many meters stop casting shadows (default `0.5`; `0` off).
- **`--lod-from:`** — meshes with this many triangles and no LOD group get a culling LOD group (default `2000`; `0` off).
- **`--no-occlusion`** — skip the occlusion bake of the copy.
- **`--no-webgpu`** — keep the base profile's graphics APIs instead of WebGPU first with WebGL 2 as the fallback.
- **`--compression:`** — `brotli` (default: smallest; browsers decode it natively **only over HTTPS**) or `gzip`
  (native over HTTP and HTTPS). Applies to **release** builds only — Unity never compresses a development build.
- **`--stripping:`** — managed stripping level (default `High`). **`--exceptions:`** — exception support (default:
  kept; `None` is smallest, but any thrown exception then stops the player).
- **`--no-data-caching`** — leave IndexedDB data caching off.
- **`--exclude:`** — objects (names or `Prefix*`) never tuned.
- **`--times:`** — seconds after `OnLoadComplete` at which the player is measured (default `5,10,15`).
- **`--release`** — build a release player instead of a development one (the bus's `debug:stats` — draw calls, the
  graphics API — answers only in development players, so the before → after proof is made on development builds).

Map flags into the options JSON: `--instance-from:N` → `"instanceFrom":N`, `--small-prop:M` → `"smallPropMeters":M`,
`--lod-from:N` → `"lodFromTriangles":N`, `--no-occlusion` → `"bakeOcclusion":false`, `--no-webgpu` → `"webgpu":false`,
`--compression:` → `"compression"`, `--stripping:` → `"strippingLevel"`, `--exceptions:` → `"exceptionSupport"`,
`--no-data-caching` → `"dataCaching":false`, `--exclude:A,B*` → `"exclude":["A","B*"]`, `--profile:` → `"profile"`,
`--base-profile:` → `"baseProfile"`, `--out:` → `"output"`, `--release` → `"development":false`.

# What this pass guarantees

1. **Measured before and after, at the same times.** `profile-unity.mjs` opens the player in UnityTemplate, waits for
   `OnLoadComplete`, and measures at the same seconds after it in both builds: host frame times, and — in development
   players — the bus's `debug:stats` (draw calls, batches, SetPass calls, triangles, the graphics API), plus the time to
   `OnLoadComplete` and the download size by file. `compare-profiles.mjs` prints the tables.
2. **The source and the default settings are untouched.** Scene changes go into the working copy; settings changes go
   into `Web_Optimized`'s **own** player-setting overrides. Tune hashes the source scene, the base profile,
   `ProjectSettings/ProjectSettings.asset` and `ProjectSettings/EditorBuildSettings.asset` before and after
   (`protectedFiles`, `sourceUnchanged` in `tune.json`) and fails if any moved; Verify checks them again.
3. **WebGPU first, WebGL 2 still runs.** The optimized profile lists WebGPU then WebGL 2; the pass profiles it once in
   a WebGPU browser (`graphicsApi: WebGPU`) and once with `navigator.gpu` removed (`--webgpu off` →
   `graphicsApi: OpenGLES3`), both with a clean console.
4. **Every change has its reason.** `tune.json` lists each change (kind, target, objects, change, why) and what was
   left alone (and why).
5. **It looks the same.** A screenshot per measured time in each run, side by side; Verify proves every source object
   is in the copy at the same place, still visible, with the same mesh.
6. **One build to ship, named.** The report opens with the scene, the profile and the build folder.
7. **Re-runnable.** Tune always rebuilds the copy from the source and the profile from the base profile.

# How a Unity Web frame spends its draws — what to look for

Measured on the UnityToolkit test project's `Scene01` (URP, one directional light with soft shadows, 225 pillars that
are separate GameObjects sharing the built-in cube and one material):

- **One draw per renderer per pass.** The SRP Batcher (on in URP) cuts SetPass calls — the baseline shows 4 — but
  still issues one draw per renderer: 454 draws a frame for 226 renderers (main pass plus the shadow cascades).
- **Static batching is the lever for repeated props that never move.** Batching Static copies are merged at build time
  into one vertex / index buffer per material, so contiguous copies draw together: 454 → 35 draws, on WebGPU and on
  WebGL 2 alike. It needs **the platform's static batching on** — off by default for Web in a URP template project —
  so the profile turns it on.
- **GPU instancing does not help under the SRP Batcher.** URP takes SRP Batcher–compatible renderers first, so a copy
  with instancing on still draws through the SRP Batcher. Tune turns instancing on (in copies of the materials) only
  for repeated copies that move and therefore cannot be static.
- **WebGPU is opt-in.** Unity never enables WebGPU automatically: Auto Graphics API off, WebGPU first and WebGL 2 next
  in the list; the loader tries the first API and falls back to the next. Unity 6000.6's manual lists WebGPU's
  limits: no async compute, dynamic resolution or cubemap arrays; no synchronous GPU readback (`Texture2D.GetPixels`,
  `ScreenCapture.CaptureScreenshot` do not work — use `AsyncGPUReadback`); not every browser has every WebGPU extension
  Unity uses (some texture formats are missing on Safari and Firefox). A WebGPU Device Filter asset
  (`PlayerSettings.webGPUDeviceFilterListAsset`) can keep known-bad browsers on WebGL 2.
- **Download size is code first.** The baseline development build is 107 MB uncompressed, 98 MB of it WebAssembly.
  High managed stripping, IL2CPP *Optimize for code size*, Strip Engine Code and the Web code optimization *Disk Size*
  cut it to 63 MB (≈ 26 → 18 MB gzip, 21 → 15 MB Brotli).
- **Development builds are never compressed.** Unity applies Compression Format to release builds only, so a
  development build is served without `Content-Encoding` whatever the profile says. Brotli needs HTTPS in Chrome and
  Firefox; serve gzip (or Brotli with the decompression fallback) when the host is plain HTTP.
- **Unity reports no batch count on the web** (`debug:stats` → `batches: 0`); draw calls and SetPass calls are the
  measures.
- **Occlusion culling needs real occluders.** The bake keeps nothing when no static object reaches its smallest
  occluder (5 m by default): pillars of at most 3 m produce no occlusion data. Tune reports that instead of claiming a gain.

# The tune rules — and why each exists

Enforced by `scripts/unity-web/BtWebOptimize.cs` (`Tune`).

| Step | Rule | Why |
|---|---|---|
| Work on a copy | `<Scene>_Optimized.unity` is rebuilt from the source on every run; the copy may never be the source | The source stays the baseline; `--reset` is just another Tune |
| Repeated, never moves | ≥ `instanceFrom` copies of one mesh and material set with no Animator, Animation, Rigidbody, PlayableDirector, CharacterController or script on them or a parent → Batching Static | Static batching merges them into one batch per material |
| Repeated, moves | Instancing on, in copies of the materials beside the copy (`<Scene>_Optimized_Materials/`) | They cannot be static; the source materials stay untouched |
| Never moves | Batching + Occludee Static; Occluder Static when the largest side is ≥ 2 m. Contribute GI is never set | Static objects batch and take part in occlusion culling; Contribute GI would need a lightmap bake and would change the lighting |
| Small props | Largest side under `smallPropMeters` → Cast Shadows Off | A few shadow pixels for a draw in every cascade |
| Dense meshes | ≥ `lodFromTriangles` triangles, no LOD group → a one-level LOD group that culls under 1% screen height | Stops drawing what covers a few pixels; simplified levels belong in the source asset |
| Occlusion | Baked for the copy when it has occluders; an empty bake is reported as such | Hidden objects skipped before they cost a draw |
| Profile | `Web_Optimized` = a copy of the base profile with its own Player Settings and scene list (the copy replaces the source) | The project's default profile and Player Settings never change |
| Graphics APIs | Auto off; WebGPU, WebGL 2 | WebGPU where the browser has it; WebGL 2 everywhere else |
| Size | Managed stripping High, Strip Engine Code, IL2CPP Optimize Size, Web code optimization Disk Size, WebAssembly 2023 | The executable is most of the download |
| Compression | Brotli (or gzip), no decompression fallback | Native decoding; Brotli only over HTTPS |
| Data caching | On | A return visit downloads only what changed |
| Static batching | On | Without it Batching Static flags do nothing on this platform |
| Exceptions | Kept unless `--exceptions` | Code that catches exceptions (JSON parsing in the message bus) breaks with None; WebAssembly 2023 makes them cheap |

Reported, never changed: lights and their shadow settings, the render pipeline asset (shadow distance, cascades, SRP
Batcher — shared by every profile), materials and shaders, textures and audio (listed by size in the survey).

---

# Pipeline

Set these once (the UnityToolkit test project; adjust for another project):

```bash
SKILL_DIR=<absolute path of the bt-optimize skill>
PROJ=<absolute Unity project path>                       # holds Assets/
SOURCE=Assets/Scenes/Scene01.unity; NAME=$(basename "$SOURCE" .unity)
REPORT=<absolute report folder>                          # $PROJ/.agents/optimize/${NAME}_Web, or the feature's tests/ folder
BUILD_BEFORE=<served baseline build folder>; BUILD_AFTER=<new folder for the optimized build>
HOST=http://localhost:<UnityTemplate dev port>; PORT_BEFORE=<port>; PORT_AFTER=<port>; CDP_PORT=<free DevTools port>
WAIT=<Agent Reference>/references/scripts/wait.mjs
web() {  # web <Method> '<options JSON>'
  unity command script run --file AgentScripts/bt-optimize/BtWebOptimize.cs --entry "BtWebOptimize.$1" \
    --args "$(python3 -c 'import json,sys; print(json.dumps([sys.argv[1]]))' "$2")" \
    --timeout 1800 --project-path "$PROJ" --format json | python3 -c "import json,sys; d=json.load(sys.stdin); print(d.get('result') or d)"
}
```

Older Pipeline packages name the command `run_script` (`unity command run_script --file … --entry …`).

## Phase 0 — Preflight

- One Editor on the project: when none is running, start a resident headless one —
  `"<editor>/Unity.app/Contents/MacOS/Unity" -batchmode -projectPath "$PROJ" -logFile "$PROJ/Logs/bt-web-optimize.log" &`
  (no `-quit`) — and gate on `unity command --project-path "$PROJ"`. Never a second Editor on the same project (wait
  until `pgrep -fl "Unity.*$PROJ"` is empty first); quit it with `unity command editor quit --discard true` when done.
- The Web build module installed for that editor; a WebGL build profile in the project.
- `mkdir -p "$PROJ/AgentScripts/bt-optimize" && cp "$SKILL_DIR/scripts/unity-web/BtWebOptimize.cs" "$PROJ/AgentScripts/bt-optimize/"`
  (outside `Assets/`: no import, no recompile).
- The baseline build is current and served (the project's own build script and server — for the test project
  `UnityToolkit/Tools/build-webgl.sh` and `node UnityToolkit/Tools/serve-export.mjs --port $PORT_BEFORE`), and
  UnityTemplate's dev server runs on an origin the build's bus allows.
- `shasum -a 256 "$PROJ/$SOURCE" "$PROJ/ProjectSettings/ProjectSettings.asset" "<default profile asset>"` — recorded for the report.

## Phase 1 — Measure the current build

```bash
node "$SKILL_DIR/scripts/qa/profile-unity.mjs" --host $HOST --build http://localhost:$PORT_BEFORE/index.html \
  --scene $NAME --build-dir "$BUILD_BEFORE" --estimate-compressed true --times 5,10,15 --window 3 --port $CDP_PORT \
  --shots "$REPORT/shots-before" --out "$REPORT/before.json"
```

Read `graphicsApi`, `load.onLoadCompleteMs`, `download` (`totalBytes`, per file, gzip / Brotli estimates) and each
sample's `drawCalls`, `setPassCalls`, `triangles`, FPS and p95. `hasDebugStats: false` means the build has no bus or
is a release player: frame times, load time and download size still count; say draw calls need a development build.

## Phase 2 — Survey and plan

```bash
web Survey "{\"source\":\"$SOURCE\",\"report\":\"$REPORT/survey.json\"}"
web Tune "{\"source\":\"$SOURCE\",\"dryRun\":true,\"report\":\"$REPORT/tune-plan.json\"}"
```

The survey lists per scene the renderers, every mesh and material set with its count, movers, static flags, GPU
instancing and SRP Batcher state, lights and shadow casters, LOD groups, occlusion data, the largest textures and audio
clips; per WebGL profile the graphics APIs, compression, stripping, IL2CPP code generation, code optimization,
exceptions, data caching, static batching and scene list; and the render pipeline's SRP Batcher, shadow distance and
cascades. Tell the user the frame (draws, the largest repeated group, the settings that cost size) and the plan in a
few lines. `--analyze` stops here.

## Phase 3 — Tune and verify

```bash
web Tune "{\"source\":\"$SOURCE\",\"compression\":\"brotli\",\"report\":\"$REPORT/tune.json\"}"   # + the run's options
web Verify "{\"source\":\"$SOURCE\",\"report\":\"$REPORT/verify.json\"}"                           # problems=0
```

Tune exits with an error if a protected file changed; Verify must end `problems=0`.

## Phase 4 — Build the optimized player

```bash
web Build "{\"buildOutput\":\"$BUILD_AFTER\",\"development\":true,\"report\":\"$REPORT/build.json\"}"
node <project build server> --root "$BUILD_AFTER" --port $PORT_AFTER &
```

`Build` activates `Web_Optimized` for the build and restores the previous active profile; `build.json` lists every
output file with its size and the build's warnings. Never build into the baseline's folder.

## Phase 5 — Measure again, on WebGPU and on the WebGL 2 fallback, compare, look

```bash
P="$SKILL_DIR/scripts/qa/profile-unity.mjs"
node "$P" --host $HOST --build http://localhost:$PORT_AFTER/index.html --scene ${NAME}_Optimized --build-dir "$BUILD_AFTER" \
  --estimate-compressed true --times 5,10,15 --window 3 --port $CDP_PORT --shots "$REPORT/shots-after" --out "$REPORT/after-webgpu.json"
node "$P" --host $HOST --build http://localhost:$PORT_AFTER/index.html --scene ${NAME}_Optimized --build-dir "$BUILD_AFTER" \
  --times 5,10,15 --window 3 --port $CDP_PORT --webgpu off --shots "$REPORT/shots-webgl2" --out "$REPORT/after-webgl2.json"
node "$SKILL_DIR/scripts/qa/compare-profiles.mjs" --label Original,Optimized "$REPORT/before.json" "$REPORT/after-webgpu.json" > "$REPORT/compare.md"
```

`after-webgpu.json` must say `graphicsApi: WebGPU` (the agent's headless Chrome enables WebGPU) and
`after-webgl2.json` `OpenGLES3`, both with no console errors. Compare each pair of shots
(`shots-before/t-<s>s.png` ↔ `shots-after/t-<s>s.png` ↔ `shots-webgl2/t-<s>s.png`): the same view, materials, shadows
and brightness.

## Phase 6 — Report

```bash
node "$SKILL_DIR/scripts/qa/unity-web-report.mjs" --dir "$REPORT" --build-url http://localhost:$PORT_AFTER/index.html
```

`report.md` opens with **Ship this build** (the scene, the profile, the build folder and its URL), then draw calls,
SetPass calls, triangles and FPS before → after on WebGPU and on the fallback, time to `OnLoadComplete`, download size
(as served and as gzip / Brotli estimates), what changed and why, what stayed and why, Verify and the protected-file
hashes. Reply with the side-by-side shots. To ship: build `Web_Optimized` as a release player (`"development":false`)
and serve its `.br` files over HTTPS with `Content-Encoding: br` (or choose gzip).

---

# Files this pass writes

| Path | What |
|---|---|
| `Assets/…/<Scene>_Optimized.unity` | the working copy (tuned) |
| `Assets/…/<Scene>_Optimized/` | its occlusion data, when baked |
| `Assets/…/<Scene>_Optimized_Materials/` | instancing-enabled material copies, when a repeated group moves |
| `Assets/Settings/Optimized Build Profiles/Web_Optimized.asset` | the optimized build profile (its own Player Settings and scene list) |
| `$BUILD_AFTER/` | the optimized player |
| `$REPORT/survey.json`, `tune.json`, `verify.json`, `build.json` | the engine's reports |
| `$REPORT/before.json`, `after-webgpu.json`, `after-webgl2.json`, `compare.md`, `shots-*/`, `report.md` | the profiles, the comparison, the shots and the report |
| `AgentScripts/bt-optimize/BtWebOptimize.cs` | the engine (outside `Assets/`) |

# Troubleshooting

| Symptom | Fix |
|---|---|
| `No command named 'script run'` | An older Pipeline package: use `unity command run_script --file … --entry …` |
| `The open scene … has unsaved changes` | Save or discard it in the Editor (ask the user); the pass never does it for them |
| `A protected file changed during Tune` | Stop and report: something else wrote Player Settings or the default profile; Tune's own writes go only to the copy and `Web_Optimized` |
| `hasDebugStats: false` on a development build | The build has no `com.codewrx.webmessagebus`, or its `debug:stats` code was compiled out: the package compiles it under `ENABLE_PROFILER` / `UNITY_INCLUDE_INSTRUMENTATION` (6000.6 development players define `ENABLE_PROFILER`, not `UNITY_INCLUDE_INSTRUMENTATION`) |
| `graphicsApi` stays `OpenGLES3` in a WebGPU browser | The profile's Auto Graphics API is on, or WebGPU is not first (`survey.json` → profiles); a WebGPU Device Filter asset may deny the browser |
| The project's build script builds `Web_Optimized` instead of its default | It picks the first Web profile in its folder: keep `Web_Optimized` in its own folder (the default) |
| Draw calls unchanged after Tune | Static batching off in the profile (`profileSettings.staticBatching`), or the copies move (`survey.json` → `movers`) |
| The build is uncompressed | It is a development build: Unity compresses release builds only |
| The player breaks after High stripping | Code reached only by reflection was stripped: add a `link.xml`, or rerun Tune with `--stripping:Medium` |
