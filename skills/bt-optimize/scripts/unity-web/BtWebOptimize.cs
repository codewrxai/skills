using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using UnityEditor;
using UnityEditor.Build;
using UnityEditor.Build.Profile;
using UnityEditor.Build.Reporting;
using UnityEditor.SceneManagement;
using UnityEngine;
using UnityEngine.Rendering;
using UnityEngine.SceneManagement;

/// <summary>
/// bt-optimize engine for the Unity → Web route (a Unity project shipped as its own WebGL / WebGPU player). It surveys
/// scenes and the Web player settings, tunes a working copy of one scene (<c>&lt;Scene&gt;_Optimized.unity</c>) and a
/// separate build profile (<c>Web_Optimized</c>) whose own player-setting overrides carry every settings change, verifies
/// the copy against its source, and builds the optimized player. The source scene, the project's default build profile
/// and its Player Settings are never written.
/// Copy it to <c>AgentScripts/bt-optimize/</c> (outside <c>Assets/</c>, so it never triggers a recompile) and run each
/// entry point in a running Editor:
/// <c>unity command script run --file AgentScripts/bt-optimize/BtWebOptimize.cs --entry BtWebOptimize.Survey --args '["{…}"]'</c>.
/// Every entry point takes one JSON options string and returns a one-line summary; its full result is the JSON report
/// it writes.
/// </summary>
public static class BtWebOptimize
{
    /// <summary>Where the optimized build profile goes by default: outside the folder the project's own build script scans.</summary>
    private const string DefaultProfilePath = "Assets/Settings/Optimized Build Profiles/Web_Optimized.asset";

    /// <summary>The project's Player Settings file, hashed to prove the pass never changed it.</summary>
    private const string ProjectSettingsPath = "ProjectSettings/ProjectSettings.asset";

    /// <summary>The project's global scene list, hashed to prove the pass never changed it.</summary>
    private const string EditorBuildSettingsPath = "ProjectSettings/EditorBuildSettings.asset";

    /// <summary>Copies of one mesh and material set needed before they count as a repeated group.</summary>
    private const int DefaultInstanceFrom = 4;

    /// <summary>A renderer whose largest bounds side is under this many meters stops casting shadows.</summary>
    private const float DefaultSmallPropMeters = 0.5f;

    /// <summary>A static renderer whose largest bounds side reaches this many meters is marked Occluder Static.</summary>
    private const float DefaultOccluderMeters = 2f;

    /// <summary>Meshes with at least this many triangles and no LOD group get a culling LOD group.</summary>
    private const int DefaultLodFromTriangles = 2000;

    /// <summary>Screen height (0–1) under which the generated LOD group culls its renderer.</summary>
    private const float DefaultLodCullScreenHeight = 0.01f;

    /// <summary>Positions, rotations and scales must match their source within this tolerance.</summary>
    private const float TransformTolerance = 1e-4f;

    /// <summary>How many of the largest textures and audio clips the survey lists.</summary>
    private const int LargestAssetsListed = 10;

    /// <summary>How many sample object paths each repeated group lists.</summary>
    private const int GroupSamplePaths = 3;

    /// <summary>Triangles in one index triple.</summary>
    private const int IndicesPerTriangle = 3;

    /// <summary>Component types that move or animate an object, so it can never be static.</summary>
    private static readonly string[] MoverTypeNames = { "Animator", "Animation", "Rigidbody", "Rigidbody2D", "PlayableDirector", "ArticulationBody", "CharacterController" };

    // ------------------------------------------------------------------------------------------------------------
    // Options and reports (written and read by the Json helper at the end of this file)
    // ------------------------------------------------------------------------------------------------------------

    /// <summary>Options shared by every entry point; each reads the fields it needs. Unknown option names are refused.</summary>
    [Serializable]
    public class Options
    {
        /// <summary>Scenes to survey (Survey). Default: the source, else every enabled scene in the global scene list.</summary>
        public string[] scenes = new string[0];
        /// <summary>The source scene asset path, e.g. <c>Assets/Scenes/Scene01.unity</c>.</summary>
        public string source = "";
        /// <summary>The working copy. Default: <c>&lt;source folder&gt;/&lt;Name&gt;_Optimized.unity</c>.</summary>
        public string output = "";
        /// <summary>The optimized build profile asset.</summary>
        public string profile = DefaultProfilePath;
        /// <summary>The profile the optimized one starts from. Default: the active WebGL build profile.</summary>
        public string baseProfile = "";
        /// <summary>Absolute path of the JSON report this entry point writes.</summary>
        public string report = "";
        /// <summary>Copies needed before a mesh and material set counts as repeated.</summary>
        public int instanceFrom = DefaultInstanceFrom;
        /// <summary>Largest bounds side (meters) under which a renderer stops casting shadows; 0 turns the step off.</summary>
        public float smallPropMeters = DefaultSmallPropMeters;
        /// <summary>Largest bounds side (meters) from which a static renderer becomes Occluder Static.</summary>
        public float occluderMeters = DefaultOccluderMeters;
        /// <summary>Triangles from which a mesh with no LOD group gets a culling LOD group; 0 turns the step off.</summary>
        public int lodFromTriangles = DefaultLodFromTriangles;
        /// <summary>Screen height (0–1) under which a generated LOD group culls.</summary>
        public float lodCullScreenHeight = DefaultLodCullScreenHeight;
        /// <summary>Bake occlusion culling for the copy when it has occluders.</summary>
        public bool bakeOcclusion = true;
        /// <summary>WebGPU first with WebGL2 as the fallback (false: keep the base profile's graphics APIs).</summary>
        public bool webgpu = true;
        /// <summary>brotli (smallest; browsers decode it natively only over HTTPS) or gzip (natively everywhere).</summary>
        public string compression = "brotli";
        /// <summary>Managed stripping level name: Minimal, Low, Medium or High.</summary>
        public string strippingLevel = "High";
        /// <summary>IL2CPP code generation name: OptimizeSize or OptimizeSpeed.</summary>
        public string codeGeneration = "OptimizeSize";
        /// <summary>Web code optimization name: DiskSize, DiskSizeLTO, RuntimeSpeed, RuntimeSpeedLTO or BuildTimes.</summary>
        public string codeOptimization = "DiskSize";
        /// <summary>Exception support name: None, ExplicitlyThrownExceptionsOnly, FullWithoutStacktrace, FullWithStacktrace; "" keeps it.</summary>
        public string exceptionSupport = "";
        /// <summary>Cache the build's data in IndexedDB between visits.</summary>
        public bool dataCaching = true;
        /// <summary>Turn static batching on in the profile, so Batching Static copies draw as one batch.</summary>
        public bool staticBatching = true;
        /// <summary>Object names (or prefixes ending in *) never tuned.</summary>
        public string[] exclude = new string[0];
        /// <summary>Tune: list every change and write nothing.</summary>
        public bool dryRun = false;
        /// <summary>Build: absolute output folder.</summary>
        public string buildOutput = "";
        /// <summary>Build: a development player (needed for the bus's <c>debug:stats</c>).</summary>
        public bool development = true;
    }

    /// <summary>One mesh and material set and every renderer that draws it.</summary>
    [Serializable]
    public class RendererGroup
    {
        public string mesh;
        public string[] materials;
        public int count;
        public int trianglesEach;
        public int submeshes;
        public bool repeated;
        public int staticCount;
        public int batchingStaticCount;
        public int movers;
        public bool instancingOnAllMaterials;
        public string srpBatcher;
        public int shadowCasters;
        public string[] samplePaths;
    }

    /// <summary>One material the scene uses.</summary>
    [Serializable]
    public class MaterialInfo
    {
        public string path;
        public string shader;
        public bool gpuInstancing;
        public string srpBatcher;
        public int renderers;
    }

    /// <summary>One light in the scene.</summary>
    [Serializable]
    public class LightInfo
    {
        public string path;
        public string type;
        public string mode;
        public string shadows;
    }

    /// <summary>One texture or audio clip the scene depends on.</summary>
    [Serializable]
    public class AssetSize
    {
        public string path;
        public string detail;
        public long bytes;
    }

    /// <summary>The survey of one scene.</summary>
    [Serializable]
    public class SceneSurvey
    {
        public string path;
        public int gameObjects;
        public int renderers;
        public int skinnedRenderers;
        public int triangles;
        public int drawsEstimate;
        public int staticRenderers;
        public int batchingStaticRenderers;
        public int shadowCasters;
        public int repeatedGroups;
        public int repeatedRenderers;
        public int lodGroups;
        public bool occlusionBaked;
        public List<RendererGroup> groups = new List<RendererGroup>();
        public List<MaterialInfo> materials = new List<MaterialInfo>();
        public List<LightInfo> lights = new List<LightInfo>();
        public List<AssetSize> largestTextures = new List<AssetSize>();
        public List<AssetSize> largestAudio = new List<AssetSize>();
    }

    /// <summary>The Web player settings a profile builds with.</summary>
    [Serializable]
    public class WebSettings
    {
        public string profile;
        public bool hasPlayerSettingsOverride;
        public bool autoGraphicsApi;
        public string[] graphicsApis;
        public string compression;
        public bool decompressionFallback;
        public string strippingLevel;
        public bool stripEngineCode;
        public string codeGeneration;
        public string codeOptimization;
        public string exceptionSupport;
        public bool dataCaching;
        public bool wasm2023;
        public bool staticBatching;
        public string textureCompression;
        public string debugSymbols;
        public string template;
        public string[] scenes;
    }

    /// <summary>The render pipeline's settings that cost frame time on the web.</summary>
    [Serializable]
    public class PipelineInfo
    {
        public string asset;
        public string type;
        public string srpBatcher;
        public string shadowDistance;
        public string shadowCascades;
    }

    /// <summary>The survey report.</summary>
    [Serializable]
    public class SurveyReport
    {
        public string tool = "BtWebOptimize.Survey";
        public string unityVersion;
        public string surveyedAt;
        public int instanceFrom;
        public PipelineInfo renderPipeline;
        public List<WebSettings> profiles = new List<WebSettings>();
        public List<SceneSurvey> scenes = new List<SceneSurvey>();
        public SurveyTotals totals = new SurveyTotals();
    }

    /// <summary>Totals across every surveyed scene.</summary>
    [Serializable]
    public class SurveyTotals
    {
        public int scenes;
        public int renderers;
        public int triangles;
        public int drawsEstimate;
        public int repeatedGroups;
        public int repeatedRenderers;
        public int shadowCasters;
    }

    /// <summary>One change the tune made, or would make in a dry run.</summary>
    [Serializable]
    public class TuneChange
    {
        public string kind;
        public string target;
        public int objects;
        public string change;
        public string reason;
    }

    /// <summary>A protected file's hash before and after the run.</summary>
    [Serializable]
    public class ProtectedFile
    {
        public string path;
        public string role;
        public string before;
        public string after;
        public bool unchanged;
    }

    /// <summary>The tune report.</summary>
    [Serializable]
    public class TuneReport
    {
        public string tool = "BtWebOptimize.Tune";
        public string unityVersion;
        public string tunedAt;
        public bool dryRun;
        public string source;
        public string output;
        public string profile;
        public string baseProfile;
        public List<string> changedAssets = new List<string>();
        public List<TuneChange> changes = new List<TuneChange>();
        public List<TuneChange> leftAlone = new List<TuneChange>();
        public List<ProtectedFile> protectedFiles = new List<ProtectedFile>();
        public bool sourceUnchanged;
        public WebSettings profileSettings;
    }

    /// <summary>One problem Verify found.</summary>
    [Serializable]
    public class VerifyProblem
    {
        public string path;
        public string problem;
    }

    /// <summary>The verify report.</summary>
    [Serializable]
    public class VerifyReport
    {
        public string tool = "BtWebOptimize.Verify";
        public string verifiedAt;
        public string source;
        public string output;
        public int sourceObjects;
        public int matchedObjects;
        public int visibleRenderers;
        public int shadowCastingChanged;
        public bool profileScenesStartWithCopy;
        public List<ProtectedFile> protectedFiles = new List<ProtectedFile>();
        public List<VerifyProblem> problems = new List<VerifyProblem>();
        public int problemCount;
    }

    /// <summary>One file of a build's output.</summary>
    [Serializable]
    public class BuildFile
    {
        public string path;
        public long bytes;
    }

    /// <summary>The build report.</summary>
    [Serializable]
    public class BuildResultReport
    {
        public string tool = "BtWebOptimize.Build";
        public string builtAt;
        public string profile;
        public string output;
        public bool development;
        public string result;
        public double seconds;
        public int errors;
        public int warnings;
        public long totalBytes;
        public string[] scenes;
        public List<BuildFile> files = new List<BuildFile>();
        public List<string> warningMessages = new List<string>();
    }

    // ------------------------------------------------------------------------------------------------------------
    // Survey
    // ------------------------------------------------------------------------------------------------------------

    /// <summary>
    /// Surveys each scene (renderers, how often each mesh and material set repeats, static flags, GPU instancing and
    /// SRP Batcher compatibility, lights and shadow casters, LOD groups, occlusion data, the largest textures and audio
    /// clips) and the Web player settings of every WebGL build profile, and writes the JSON report. Read-only.
    /// </summary>
    /// <param name="optionsJson">An <see cref="Options"/> JSON string (scenes or source, report, instanceFrom).</param>
    /// <returns>A one-line summary.</returns>
    public static string Survey(string optionsJson)
    {
        Options options = ReadOptions(optionsJson);
        RefuseDirtyScenes();
        string[] scenePaths = SurveyScenePaths(options);
        string previousScene = SceneManager.GetActiveScene().path;
        var report = new SurveyReport
        {
            unityVersion = Application.unityVersion,
            surveyedAt = DateTime.UtcNow.ToString("o"),
            instanceFrom = options.instanceFrom,
            renderPipeline = DescribePipeline(),
        };
        foreach (BuildProfile profile in WebProfiles()) report.profiles.Add(ReadWebSettings(profile));
        foreach (string scenePath in scenePaths)
        {
            EditorSceneManager.OpenScene(scenePath, OpenSceneMode.Single);
            report.scenes.Add(SurveyOpenScene(scenePath, options));
        }
        RestoreScene(previousScene);
        report.totals = SumTotals(report.scenes);
        WriteJson(options.report, report);
        return $"survey: {report.totals.scenes} scene(s), {report.totals.renderers} renderers, {report.totals.repeatedGroups} repeated group(s) covering {report.totals.repeatedRenderers} renderers, ~{report.totals.drawsEstimate} draws before batching → {options.report}";
    }

    /// <summary>Surveys the open scene.</summary>
    /// <param name="scenePath">The scene's asset path.</param>
    /// <param name="options">The run's options.</param>
    /// <returns>The scene's survey.</returns>
    private static SceneSurvey SurveyOpenScene(string scenePath, Options options)
    {
        Renderer[] renderers = UnityEngine.Object.FindObjectsByType<Renderer>(FindObjectsInactive.Exclude);
        var survey = new SceneSurvey
        {
            path = scenePath,
            gameObjects = UnityEngine.Object.FindObjectsByType<Transform>(FindObjectsInactive.Include).Length,
            lodGroups = UnityEngine.Object.FindObjectsByType<LODGroup>(FindObjectsInactive.Exclude).Length,
            occlusionBaked = StaticOcclusionCulling.umbraDataSize > 0,
        };
        foreach (Renderer renderer in renderers)
        {
            if (renderer is SkinnedMeshRenderer) survey.skinnedRenderers++;
            survey.renderers++;
            StaticEditorFlags flags = GameObjectUtility.GetStaticEditorFlags(renderer.gameObject);
            if (flags != 0) survey.staticRenderers++;
            if ((flags & StaticEditorFlags.BatchingStatic) != 0) survey.batchingStaticRenderers++;
            if (renderer.shadowCastingMode != ShadowCastingMode.Off) survey.shadowCasters++;
            Mesh mesh = MeshOf(renderer);
            survey.triangles += mesh != null ? TriangleCount(mesh) : 0;
            survey.drawsEstimate += Math.Max(1, renderer.sharedMaterials.Length);
        }
        survey.groups = GroupRenderers(renderers, options.instanceFrom);
        survey.repeatedGroups = survey.groups.Count(group => group.repeated);
        survey.repeatedRenderers = survey.groups.Where(group => group.repeated).Sum(group => group.count);
        survey.materials = DescribeMaterials(renderers);
        survey.lights = UnityEngine.Object.FindObjectsByType<Light>(FindObjectsInactive.Exclude)
            .Select(light => new LightInfo { path = PathOf(light.transform), type = light.type.ToString(), mode = light.lightmapBakeType.ToString(), shadows = light.shadows.ToString() })
            .ToList();
        AddLargestAssets(scenePath, survey);
        return survey;
    }

    /// <summary>Groups renderers by mesh and material set, largest groups first.</summary>
    /// <param name="renderers">The scene's renderers.</param>
    /// <param name="instanceFrom">Copies needed for a group to count as repeated.</param>
    /// <returns>The groups.</returns>
    private static List<RendererGroup> GroupRenderers(Renderer[] renderers, int instanceFrom)
    {
        var groups = new List<RendererGroup>();
        foreach (IGrouping<string, Renderer> grouping in renderers.Where(renderer => MeshOf(renderer) != null).GroupBy(GroupKey))
        {
            Renderer first = grouping.First();
            Mesh mesh = MeshOf(first);
            Material[] materials = first.sharedMaterials;
            groups.Add(new RendererGroup
            {
                mesh = DescribeAsset(mesh),
                materials = materials.Select(DescribeAsset).ToArray(),
                count = grouping.Count(),
                trianglesEach = TriangleCount(mesh),
                submeshes = mesh.subMeshCount,
                repeated = instanceFrom > 0 && grouping.Count() >= instanceFrom,
                staticCount = grouping.Count(renderer => GameObjectUtility.GetStaticEditorFlags(renderer.gameObject) != 0),
                batchingStaticCount = grouping.Count(renderer => (GameObjectUtility.GetStaticEditorFlags(renderer.gameObject) & StaticEditorFlags.BatchingStatic) != 0),
                movers = grouping.Count(renderer => MayMove(renderer.transform)),
                instancingOnAllMaterials = materials.All(material => material != null && material.enableInstancing),
                srpBatcher = string.Join(" / ", materials.Select(material => material != null ? SrpBatcherState(material.shader) : "unknown").Distinct()),
                shadowCasters = grouping.Count(renderer => renderer.shadowCastingMode != ShadowCastingMode.Off),
                samplePaths = grouping.Take(GroupSamplePaths).Select(renderer => PathOf(renderer.transform)).ToArray(),
            });
        }
        return groups.OrderByDescending(group => group.count).ToList();
    }

    /// <summary>Describes every material the renderers use, with its instancing and SRP Batcher state.</summary>
    /// <param name="renderers">The scene's renderers.</param>
    /// <returns>One entry per material.</returns>
    private static List<MaterialInfo> DescribeMaterials(Renderer[] renderers)
    {
        return renderers.SelectMany(renderer => renderer.sharedMaterials).Where(material => material != null)
            .GroupBy(material => material)
            .Select(grouping => new MaterialInfo
            {
                path = DescribeAsset(grouping.Key),
                shader = grouping.Key.shader != null ? grouping.Key.shader.name : "(none)",
                gpuInstancing = grouping.Key.enableInstancing,
                srpBatcher = SrpBatcherState(grouping.Key.shader),
                renderers = grouping.Count(),
            }).ToList();
    }

    /// <summary>Adds the scene's largest texture and audio dependencies (by imported storage size).</summary>
    /// <param name="scenePath">The scene's asset path.</param>
    /// <param name="survey">The survey to fill.</param>
    private static void AddLargestAssets(string scenePath, SceneSurvey survey)
    {
        string[] dependencies = AssetDatabase.GetDependencies(scenePath, true);
        survey.largestTextures = dependencies
            .Select(path => (path, texture: AssetDatabase.LoadAssetAtPath<Texture>(path)))
            .Where(entry => entry.texture != null)
            .Select(entry => new AssetSize { path = entry.path, detail = $"{entry.texture.width}x{entry.texture.height} {entry.texture.graphicsFormat}", bytes = UnityEngine.Profiling.Profiler.GetRuntimeMemorySizeLong(entry.texture) })
            .OrderByDescending(entry => entry.bytes).Take(LargestAssetsListed).ToList();
        survey.largestAudio = dependencies
            .Select(path => (path, clip: AssetDatabase.LoadAssetAtPath<AudioClip>(path)))
            .Where(entry => entry.clip != null)
            .Select(entry => new AssetSize { path = entry.path, detail = $"{entry.clip.length:F1} s, {entry.clip.channels} ch", bytes = new FileInfo(entry.path).Length })
            .OrderByDescending(entry => entry.bytes).Take(LargestAssetsListed).ToList();
    }

    /// <summary>Adds up every scene's survey.</summary>
    /// <param name="scenes">The scene surveys.</param>
    /// <returns>The totals.</returns>
    private static SurveyTotals SumTotals(List<SceneSurvey> scenes)
    {
        return new SurveyTotals
        {
            scenes = scenes.Count,
            renderers = scenes.Sum(scene => scene.renderers),
            triangles = scenes.Sum(scene => scene.triangles),
            drawsEstimate = scenes.Sum(scene => scene.drawsEstimate),
            repeatedGroups = scenes.Sum(scene => scene.repeatedGroups),
            repeatedRenderers = scenes.Sum(scene => scene.repeatedRenderers),
            shadowCasters = scenes.Sum(scene => scene.shadowCasters),
        };
    }

    // ------------------------------------------------------------------------------------------------------------
    // Tune
    // ------------------------------------------------------------------------------------------------------------

    /// <summary>
    /// Rebuilds the working copy from the source and tunes it (repeated non-moving meshes made Batching Static, repeated
    /// moving ones drawn from instancing-enabled copies of their materials, non-moving renderers made static, small
    /// props stop casting shadows, dense meshes get a culling LOD group, occlusion baked), then rebuilds the
    /// <c>Web_Optimized</c> build profile from the base profile with its own player-setting overrides (WebGPU first with
    /// WebGL2 fallback, compression, stripping, IL2CPP code generation, code optimization, data caching, static
    /// batching) and the copy in its scene list. Hashes the protected files before and after; the report lists every
    /// change with its reason.
    /// </summary>
    /// <param name="optionsJson">An <see cref="Options"/> JSON string.</param>
    /// <returns>A one-line summary.</returns>
    /// <exception cref="InvalidOperationException">The source is missing, the copy would overwrite it, a scene is dirty or a protected file changed.</exception>
    public static string Tune(string optionsJson)
    {
        Options options = ReadOptions(optionsJson);
        RefuseDirtyScenes();
        string source = RequireScene(options.source);
        string output = string.IsNullOrEmpty(options.output) ? DefaultCopyPath(source) : options.output;
        if (string.Equals(Path.GetFullPath(output), Path.GetFullPath(source), StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("The working copy must not be the source scene.");
        BuildProfile baseProfile = ResolveBaseProfile(options);
        string baseProfilePath = AssetDatabase.GetAssetPath(baseProfile);
        if (string.Equals(options.profile, baseProfilePath, StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("The optimized profile must not be the base profile.");

        var report = new TuneReport
        {
            unityVersion = Application.unityVersion,
            tunedAt = DateTime.UtcNow.ToString("o"),
            dryRun = options.dryRun,
            source = source,
            output = output,
            profile = options.profile,
            baseProfile = baseProfilePath,
        };
        Dictionary<string, string> hashesBefore = HashProtectedFiles(source, baseProfilePath);
        string previousScene = SceneManager.GetActiveScene().path;

        TuneSceneCopy(source, output, options, report);
        TuneProfile(baseProfile, options, source, output, report);

        RestoreScene(previousScene);
        report.protectedFiles = CompareProtectedFiles(hashesBefore, HashProtectedFiles(source, baseProfilePath));
        report.sourceUnchanged = report.protectedFiles.All(file => file.unchanged);
        WriteJson(options.report, report);
        if (!report.sourceUnchanged) throw new InvalidOperationException("A protected file changed during Tune: " + string.Join(", ", report.protectedFiles.Where(file => !file.unchanged).Select(file => file.path)));
        return $"tune{(options.dryRun ? " (dry run)" : "")}: {report.changes.Count} change(s), {report.leftAlone.Count} left alone, protected files unchanged={report.sourceUnchanged} → {options.report}";
    }

    /// <summary>Copies the source to the working copy and applies the scene steps to the copy.</summary>
    /// <param name="source">The source scene.</param>
    /// <param name="output">The working copy.</param>
    /// <param name="options">The run's options.</param>
    /// <param name="report">The report to fill.</param>
    private static void TuneSceneCopy(string source, string output, Options options, TuneReport report)
    {
        if (options.dryRun)
        {
            EditorSceneManager.OpenScene(source, OpenSceneMode.Single);
        }
        else
        {
            Directory.CreateDirectory(Path.GetDirectoryName(output));
            if (AssetDatabase.LoadAssetAtPath<SceneAsset>(output) != null) AssetDatabase.DeleteAsset(output);
            if (!AssetDatabase.CopyAsset(source, output)) throw new InvalidOperationException($"Could not copy {source} to {output}.");
            report.changedAssets.Add(output);
            EditorSceneManager.OpenScene(output, OpenSceneMode.Single);
        }
        Renderer[] renderers = UnityEngine.Object.FindObjectsByType<Renderer>(FindObjectsInactive.Include)
            .Where(renderer => !IsExcluded(renderer.transform, options.exclude)).ToArray();
        TuneRepeatedGroups(renderers, output, options, report);
        TuneStaticFlags(renderers, options, report);
        TuneSmallPropShadows(renderers, options, report);
        TuneLodGroups(renderers, options, report);
        if (options.dryRun) return;
        Scene copy = SceneManager.GetActiveScene();
        EditorSceneManager.MarkSceneDirty(copy);
        EditorSceneManager.SaveScene(copy);
        BakeOcclusion(renderers, output, options, report);
    }

    /// <summary>
    /// Repeated groups: copies that never move become Batching Static (one batch once the profile turns static batching
    /// on); copies that move are drawn from an instancing-enabled copy of their materials (the source materials stay
    /// untouched).
    /// </summary>
    /// <param name="renderers">The copy's renderers.</param>
    /// <param name="output">The working copy (its folder holds the material copies).</param>
    /// <param name="options">The run's options.</param>
    /// <param name="report">The report to fill.</param>
    private static void TuneRepeatedGroups(Renderer[] renderers, string output, Options options, TuneReport report)
    {
        foreach (IGrouping<string, Renderer> group in renderers.Where(renderer => MeshOf(renderer) != null && renderer is MeshRenderer).GroupBy(GroupKey))
        {
            int count = group.Count();
            string meshName = DescribeAsset(MeshOf(group.First()));
            if (options.instanceFrom <= 0 || count < options.instanceFrom)
            {
                if (count > 1) report.leftAlone.Add(new TuneChange { kind = "scene", target = meshName, objects = count, change = "kept as drawn", reason = $"{count} copies, below --instance-from {options.instanceFrom}" });
                continue;
            }
            Renderer[] stillCopies = group.Where(renderer => !MayMove(renderer.transform)).ToArray();
            Renderer[] movingCopies = group.Where(renderer => MayMove(renderer.transform)).ToArray();
            if (stillCopies.Length > 0)
            {
                foreach (Renderer renderer in stillCopies) AddStaticFlags(renderer.gameObject, StaticEditorFlags.BatchingStatic, options.dryRun);
                report.changes.Add(new TuneChange
                {
                    kind = "scene", target = meshName, objects = stillCopies.Length, change = "Batching Static",
                    reason = $"{stillCopies.Length} copies of one mesh and material set that never move: static batching merges them into one batch per material, where the SRP Batcher still issues one draw per copy",
                });
            }
            if (movingCopies.Length > 0) InstanceMovingCopies(movingCopies, meshName, output, options, report);
        }
    }

    /// <summary>Draws moving copies from instancing-enabled copies of their materials.</summary>
    /// <param name="movingCopies">Copies that move or animate.</param>
    /// <param name="meshName">The group's mesh, for the report.</param>
    /// <param name="output">The working copy (its folder holds the material copies).</param>
    /// <param name="options">The run's options.</param>
    /// <param name="report">The report to fill.</param>
    private static void InstanceMovingCopies(Renderer[] movingCopies, string meshName, string output, Options options, TuneReport report)
    {
        Material[] sourceMaterials = movingCopies[0].sharedMaterials;
        if (sourceMaterials.All(material => material != null && material.enableInstancing))
        {
            report.leftAlone.Add(new TuneChange { kind = "scene", target = meshName, objects = movingCopies.Length, change = "already instanced", reason = "every material already has GPU instancing on" });
            return;
        }
        Material[] instancedMaterials = sourceMaterials.Select(material => InstancedCopyOf(material, output, options.dryRun, report)).ToArray();
        if (!options.dryRun)
        {
            foreach (Renderer renderer in movingCopies) renderer.sharedMaterials = instancedMaterials;
        }
        report.changes.Add(new TuneChange
        {
            kind = "material", target = meshName, objects = movingCopies.Length, change = "drawn from instancing-enabled material copies",
            reason = "copies that move cannot be static; GPU instancing draws them together where the SRP Batcher does not take them (the source materials are untouched)",
        });
    }

    /// <summary>Returns (creating once) a copy of a material with GPU instancing on, beside the working copy.</summary>
    /// <param name="material">The source material.</param>
    /// <param name="output">The working copy.</param>
    /// <param name="dryRun">When true nothing is written and the source material is returned.</param>
    /// <param name="report">The report the new asset is listed in.</param>
    /// <returns>The instancing-enabled copy.</returns>
    private static Material InstancedCopyOf(Material material, string output, bool dryRun, TuneReport report)
    {
        if (material == null || dryRun) return material;
        string folder = Path.Combine(Path.GetDirectoryName(output), Path.GetFileNameWithoutExtension(output) + "_Materials").Replace('\\', '/');
        Directory.CreateDirectory(folder);
        string copyPath = $"{folder}/{material.name}_Instanced.mat";
        var copy = AssetDatabase.LoadAssetAtPath<Material>(copyPath);
        if (copy == null)
        {
            copy = new Material(material) { enableInstancing = true };
            AssetDatabase.CreateAsset(copy, copyPath);
            report.changedAssets.Add(copyPath);
        }
        return copy;
    }

    /// <summary>Marks every non-moving renderer Batching and Occludee Static, and large ones Occluder Static too.</summary>
    /// <param name="renderers">The copy's renderers.</param>
    /// <param name="options">The run's options.</param>
    /// <param name="report">The report to fill.</param>
    private static void TuneStaticFlags(Renderer[] renderers, Options options, TuneReport report)
    {
        int madeStatic = 0;
        int occluders = 0;
        foreach (Renderer renderer in renderers)
        {
            if (MayMove(renderer.transform) || renderer is SkinnedMeshRenderer) continue;
            StaticEditorFlags wanted = StaticEditorFlags.BatchingStatic | StaticEditorFlags.OccludeeStatic;
            bool isLarge = LargestSide(renderer.bounds) >= options.occluderMeters;
            if (isLarge) wanted |= StaticEditorFlags.OccluderStatic;
            StaticEditorFlags current = GameObjectUtility.GetStaticEditorFlags(renderer.gameObject);
            if ((current & wanted) == wanted) continue;
            AddStaticFlags(renderer.gameObject, wanted, options.dryRun);
            madeStatic++;
            if (isLarge) occluders++;
        }
        if (madeStatic == 0) return;
        report.changes.Add(new TuneChange
        {
            kind = "scene", target = "renderers that never move", objects = madeStatic, change = $"Batching + Occludee Static ({occluders} large ones Occluder Static too)",
            reason = "no Animator, Animation, Rigidbody, PlayableDirector or script on the object or its parents moves them; static objects batch and take part in occlusion culling (Contribute GI is not set, so lighting stays as it is)",
        });
    }

    /// <summary>Stops small props from casting shadows.</summary>
    /// <param name="renderers">The copy's renderers.</param>
    /// <param name="options">The run's options.</param>
    /// <param name="report">The report to fill.</param>
    private static void TuneSmallPropShadows(Renderer[] renderers, Options options, TuneReport report)
    {
        if (options.smallPropMeters <= 0) return;
        Renderer[] smallCasters = renderers.Where(renderer => renderer.shadowCastingMode != ShadowCastingMode.Off && LargestSide(renderer.bounds) < options.smallPropMeters).ToArray();
        if (smallCasters.Length == 0)
        {
            report.leftAlone.Add(new TuneChange { kind = "scene", target = "shadow casters", objects = 0, change = "kept", reason = $"no shadow caster is smaller than {options.smallPropMeters} m" });
            return;
        }
        if (!options.dryRun)
        {
            foreach (Renderer renderer in smallCasters) renderer.shadowCastingMode = ShadowCastingMode.Off;
        }
        report.changes.Add(new TuneChange
        {
            kind = "scene", target = "small props", objects = smallCasters.Length, change = "Cast Shadows Off",
            reason = $"largest side under {options.smallPropMeters} m: their shadows are a few pixels but each costs a draw in every shadow cascade",
        });
    }

    /// <summary>Gives dense meshes without a LOD group a one-level LOD group that culls them when tiny on screen.</summary>
    /// <param name="renderers">The copy's renderers.</param>
    /// <param name="options">The run's options.</param>
    /// <param name="report">The report to fill.</param>
    private static void TuneLodGroups(Renderer[] renderers, Options options, TuneReport report)
    {
        if (options.lodFromTriangles <= 0) return;
        Renderer[] dense = renderers.Where(renderer => renderer is MeshRenderer && MeshOf(renderer) != null
            && TriangleCount(MeshOf(renderer)) >= options.lodFromTriangles && renderer.GetComponentInParent<LODGroup>() == null).ToArray();
        if (dense.Length == 0)
        {
            report.leftAlone.Add(new TuneChange { kind = "scene", target = "LOD groups", objects = 0, change = "none added", reason = $"no mesh without a LOD group has {options.lodFromTriangles} triangles or more" });
            return;
        }
        if (!options.dryRun)
        {
            foreach (Renderer renderer in dense)
            {
                LODGroup lodGroup = renderer.gameObject.AddComponent<LODGroup>();
                lodGroup.SetLODs(new[] { new LOD(options.lodCullScreenHeight, new[] { renderer }) });
                lodGroup.RecalculateBounds();
            }
        }
        report.changes.Add(new TuneChange
        {
            kind = "lod", target = "dense meshes", objects = dense.Length, change = $"culling LOD group (culled under {options.lodCullScreenHeight:P0} of the screen height)",
            reason = $"{options.lodFromTriangles}+ triangles with no LOD group: it stops drawing when it covers a few pixels; add simplified levels in the source asset for more",
        });
    }

    /// <summary>Bakes occlusion culling for the open copy when it has occluders.</summary>
    /// <param name="renderers">The copy's renderers.</param>
    /// <param name="output">The working copy.</param>
    /// <param name="options">The run's options.</param>
    /// <param name="report">The report to fill.</param>
    private static void BakeOcclusion(Renderer[] renderers, string output, Options options, TuneReport report)
    {
        int occluders = renderers.Count(renderer => (GameObjectUtility.GetStaticEditorFlags(renderer.gameObject) & StaticEditorFlags.OccluderStatic) != 0);
        if (!options.bakeOcclusion || occluders == 0)
        {
            report.leftAlone.Add(new TuneChange { kind = "occlusion", target = output, objects = occluders, change = "not baked", reason = options.bakeOcclusion ? "the copy has no Occluder Static renderer" : "--no-occlusion" });
            return;
        }
        bool baked = StaticOcclusionCulling.Compute();
        EditorSceneManager.SaveScene(SceneManager.GetActiveScene());
        report.changes.Add(new TuneChange
        {
            kind = "occlusion", target = output, objects = occluders, change = DescribeOcclusionBake(baked),
            reason = "objects hidden behind large static occluders are skipped on the CPU before they cost a draw",
        });
        string dataFolder = Path.Combine(Path.GetDirectoryName(output), Path.GetFileNameWithoutExtension(output)).Replace('\\', '/');
        if (baked && AssetDatabase.IsValidFolder(dataFolder)) report.changedAssets.Add(dataFolder);
    }

    /// <summary>Describes an occlusion bake's outcome, including a bake that found nothing large enough to occlude.</summary>
    /// <param name="baked">Whether the bake ran.</param>
    /// <returns>The change text.</returns>
    private static string DescribeOcclusionBake(bool baked)
    {
        if (!baked) return "occlusion bake failed";
        int dataBytes = StaticOcclusionCulling.umbraDataSize;
        if (dataBytes > 0) return $"occlusion culling baked ({dataBytes} bytes of occlusion data)";
        return $"occlusion baked with no occlusion data: no occluder reaches the bake's smallest occluder ({StaticOcclusionCulling.smallestOccluder} m), so nothing is culled by occlusion";
    }

    /// <summary>
    /// Rebuilds the optimized profile as a copy of the base profile, gives it its own Player Settings and scene list,
    /// and applies the Web player settings with the profile active (the documented way to write a profile's overrides);
    /// the previously active profile is restored afterwards.
    /// </summary>
    /// <param name="baseProfile">The profile to start from.</param>
    /// <param name="options">The run's options.</param>
    /// <param name="source">The source scene.</param>
    /// <param name="output">The working copy.</param>
    /// <param name="report">The report to fill.</param>
    private static void TuneProfile(BuildProfile baseProfile, Options options, string source, string output, TuneReport report)
    {
        string[] scenes = OptimizedSceneList(baseProfile, source, output);
        if (options.dryRun)
        {
            report.changes.Add(new TuneChange { kind = "profile", target = options.profile, objects = scenes.Length, change = "would be rebuilt from " + AssetDatabase.GetAssetPath(baseProfile), reason = "settings changes live in the optimized profile only" });
            return;
        }
        if (AssetDatabase.LoadAssetAtPath<BuildProfile>(options.profile) != null) AssetDatabase.DeleteAsset(options.profile);
        EnsureFolder(Path.GetDirectoryName(options.profile).Replace('\\', '/'));
        if (!AssetDatabase.CopyAsset(AssetDatabase.GetAssetPath(baseProfile), options.profile)) throw new InvalidOperationException("Could not copy the base profile to " + options.profile);
        report.changedAssets.Add(options.profile);
        var profile = AssetDatabase.LoadAssetAtPath<BuildProfile>(options.profile);
        profile.overrideGlobalScenes = true;
        profile.scenes = scenes.Select(path => new EditorBuildSettingsScene(path, true)).ToArray();
        report.changes.Add(new TuneChange { kind = "profile", target = options.profile, objects = scenes.Length, change = "own scene list: " + string.Join(", ", scenes), reason = "the build starts in the working copy, which replaces the source in the list; the global scene list is untouched" });
        // A copied profile may already carry the base profile's own Player Settings; otherwise give it a copy of the global ones.
        if (!HasOwnPlayerSettings(profile)) CreateOwnPlayerSettings(profile);

        BuildProfile previousActive = BuildProfile.GetActiveBuildProfile();
        BuildProfile.SetActiveBuildProfile(profile);
        try
        {
            ApplyWebPlayerSettings(options, report);
            SetCodeOptimization(profile, options.codeOptimization, report);
            SerializeOwnPlayerSettings(profile);
            EditorUtility.SetDirty(profile);
            AssetDatabase.SaveAssets();
        }
        finally
        {
            BuildProfile.SetActiveBuildProfile(previousActive);
        }
        AssetDatabase.SaveAssets();
        report.profileSettings = ReadWebSettings(profile);
    }

    /// <summary>Applies the Web player settings through the PlayerSettings API while the optimized profile is active.</summary>
    /// <param name="options">The run's options.</param>
    /// <param name="report">The report to fill.</param>
    private static void ApplyWebPlayerSettings(Options options, TuneReport report)
    {
        string target = "Web_Optimized player settings";
        if (options.webgpu)
        {
            PlayerSettings.SetUseDefaultGraphicsAPIs(BuildTarget.WebGL, false);
            PlayerSettings.SetGraphicsAPIs(BuildTarget.WebGL, new[] { GraphicsDeviceType.WebGPU, GraphicsDeviceType.OpenGLES3 });
            report.changes.Add(new TuneChange { kind = "profile", target = target, objects = 1, change = "Graphics APIs: WebGPU, WebGL 2 (Auto Graphics API off)", reason = "Unity never enables WebGPU automatically; the first API in the list is tried first and the next is the fallback, so browsers without WebGPU still run on WebGL 2" });
        }
        WebGLCompressionFormat compression = ParseEnum(options.compression, WebGLCompressionFormat.Brotli);
        PlayerSettings.WebGL.compressionFormat = compression;
        PlayerSettings.WebGL.decompressionFallback = false;
        report.changes.Add(new TuneChange { kind = "profile", target = target, objects = 1, change = $"Compression Format: {compression} (no decompression fallback)", reason = compression == WebGLCompressionFormat.Brotli ? "smallest download; browsers decode Brotli natively only over HTTPS, so the host must serve it over HTTPS with Content-Encoding: br" : "decoded natively by every browser over HTTP and HTTPS; the server sends Content-Encoding: gzip" });
        ManagedStrippingLevel stripping = ParseEnum(options.strippingLevel, ManagedStrippingLevel.High);
        PlayerSettings.SetManagedStrippingLevel(NamedBuildTarget.WebGL, stripping);
        PlayerSettings.stripEngineCode = true;
        report.changes.Add(new TuneChange { kind = "profile", target = target, objects = 1, change = $"Managed Stripping Level: {stripping}, Strip Engine Code on", reason = "a much smaller executable; code only reached by reflection needs a link.xml" });
        Il2CppCodeGeneration codeGeneration = ParseEnum(options.codeGeneration, Il2CppCodeGeneration.OptimizeSize);
        PlayerSettings.SetIl2CppCodeGeneration(NamedBuildTarget.WebGL, codeGeneration);
        report.changes.Add(new TuneChange { kind = "profile", target = target, objects = 1, change = $"IL2CPP Code Generation: {codeGeneration}", reason = "less generated code: a smaller build and faster builds, for a small runtime cost" });
        if (!string.IsNullOrEmpty(options.exceptionSupport))
        {
            WebGLExceptionSupport exceptions = ParseEnum(options.exceptionSupport, WebGLExceptionSupport.ExplicitlyThrownExceptionsOnly);
            PlayerSettings.WebGL.exceptionSupport = exceptions;
            report.changes.Add(new TuneChange { kind = "profile", target = target, objects = 1, change = $"Enable Exceptions: {exceptions}", reason = "None is smallest and fastest for release builds, but any thrown exception stops the player" });
        }
        else
        {
            report.leftAlone.Add(new TuneChange { kind = "profile", target = target, objects = 1, change = $"Enable Exceptions kept: {PlayerSettings.WebGL.exceptionSupport}", reason = "code that catches exceptions (JSON parsing in the message bus) needs them; with WebAssembly 2023 on they cost little" });
        }
        PlayerSettings.WebGL.dataCaching = options.dataCaching;
        report.changes.Add(new TuneChange { kind = "profile", target = target, objects = 1, change = $"Data Caching: {options.dataCaching}", reason = "the browser keeps the build's data in IndexedDB, so a return visit downloads only what changed" });
        if (!PlayerSettings.WebGL.wasm2023)
        {
            PlayerSettings.WebGL.wasm2023 = true;
            report.changes.Add(new TuneChange { kind = "profile", target = target, objects = 1, change = "Target WebAssembly 2023: on", reason = "smaller, faster code and exception handling without overhead" });
        }
        if (options.staticBatching)
        {
            PlayerSettings.SetStaticBatchingForPlatform(BuildTarget.WebGL, true);
            report.changes.Add(new TuneChange { kind = "profile", target = target, objects = 1, change = "Static Batching: on", reason = "Batching Static objects are only merged into batches when the platform's static batching is on" });
        }
    }

    /// <summary>Sets the Web platform's code optimization on the profile (a platform build setting, not a player setting).</summary>
    /// <param name="profile">The optimized profile.</param>
    /// <param name="optimizationName">The <c>WasmCodeOptimization</c> value name.</param>
    /// <param name="report">The report to fill.</param>
    private static void SetCodeOptimization(BuildProfile profile, string optimizationName, TuneReport report)
    {
        object platformSettings = typeof(BuildProfile).GetProperty("platformBuildProfile", BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic)?.GetValue(profile);
        PropertyInfo property = platformSettings?.GetType().GetProperty("codeOptimization", BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic);
        if (property == null || !property.PropertyType.IsEnum || !Enum.GetNames(property.PropertyType).Contains(optimizationName))
        {
            report.leftAlone.Add(new TuneChange { kind = "profile", target = "Web platform settings", objects = 1, change = "Code Optimization kept", reason = $"this editor exposes no Web code optimization named {optimizationName}" });
            return;
        }
        property.SetValue(platformSettings, Enum.Parse(property.PropertyType, optimizationName));
        report.changes.Add(new TuneChange { kind = "profile", target = "Web platform settings", objects = 1, change = $"Code Optimization: {optimizationName}", reason = "optimizes the WebAssembly for download size (the LTO variants shrink it further at a much longer build)" });
    }

    /// <summary>The base profile's build scenes with the source replaced by the copy (the copy first when the source is absent).</summary>
    /// <param name="baseProfile">The base profile.</param>
    /// <param name="source">The source scene.</param>
    /// <param name="output">The working copy.</param>
    /// <returns>The optimized profile's scene paths.</returns>
    private static string[] OptimizedSceneList(BuildProfile baseProfile, string source, string output)
    {
        List<string> scenes = baseProfile.GetScenesForBuild().Where(scene => scene.enabled).Select(scene => scene.path).ToList();
        int sourceIndex = scenes.IndexOf(source);
        if (sourceIndex >= 0) scenes[sourceIndex] = output;
        else scenes.Insert(0, output);
        return scenes.Distinct().ToArray();
    }

    // ------------------------------------------------------------------------------------------------------------
    // Verify
    // ------------------------------------------------------------------------------------------------------------

    /// <summary>
    /// Checks the working copy against its source: every source object is in the copy at the same path and place,
    /// every visible renderer is still visible with the same mesh, the optimized profile's scene list starts with the
    /// copy, and the protected files hash as they did before Tune (read from the tune report beside this report).
    /// </summary>
    /// <param name="optionsJson">An <see cref="Options"/> JSON string (source, output, profile, baseProfile, report).</param>
    /// <returns>A one-line summary ending in problems=N.</returns>
    public static string Verify(string optionsJson)
    {
        Options options = ReadOptions(optionsJson);
        RefuseDirtyScenes();
        string source = RequireScene(options.source);
        string output = RequireScene(string.IsNullOrEmpty(options.output) ? DefaultCopyPath(source) : options.output);
        string baseProfilePath = AssetDatabase.GetAssetPath(ResolveBaseProfile(options));
        var report = new VerifyReport { verifiedAt = DateTime.UtcNow.ToString("o"), source = source, output = output };
        string previousScene = SceneManager.GetActiveScene().path;

        Dictionary<string, ObjectState> sourceStates = CaptureObjectStates(source);
        Dictionary<string, ObjectState> copyStates = CaptureObjectStates(output);
        CompareObjectStates(sourceStates, copyStates, report);

        var profile = AssetDatabase.LoadAssetAtPath<BuildProfile>(options.profile);
        report.profileScenesStartWithCopy = profile != null && profile.overrideGlobalScenes && profile.scenes.Length > 0 && profile.scenes[0].path == output;
        if (!report.profileScenesStartWithCopy) report.problems.Add(new VerifyProblem { path = options.profile, problem = "the optimized profile's scene list does not start with the working copy" });

        report.protectedFiles = CompareProtectedFiles(ReadTuneHashes(options.report), HashProtectedFiles(source, baseProfilePath));
        foreach (ProtectedFile file in report.protectedFiles.Where(file => !file.unchanged)) report.problems.Add(new VerifyProblem { path = file.path, problem = "changed since before Tune" });

        RestoreScene(previousScene);
        report.problemCount = report.problems.Count;
        WriteJson(options.report, report);
        return $"verify: {report.matchedObjects}/{report.sourceObjects} objects matched, {report.visibleRenderers} visible renderers, shadow casting changed on {report.shadowCastingChanged}, problems={report.problemCount} → {options.report}";
    }

    /// <summary>What Verify compares for one object.</summary>
    private struct ObjectState
    {
        public Vector3 position;
        public Quaternion rotation;
        public Vector3 scale;
        public bool active;
        public bool rendererVisible;
        public string mesh;
        public bool castsShadows;
    }

    /// <summary>Opens a scene and records every object's world transform, visibility and mesh, keyed by hierarchy path.</summary>
    /// <param name="scenePath">The scene to read.</param>
    /// <returns>The states by path (a duplicate path gets its sibling-index path as a suffix).</returns>
    private static Dictionary<string, ObjectState> CaptureObjectStates(string scenePath)
    {
        EditorSceneManager.OpenScene(scenePath, OpenSceneMode.Single);
        var states = new Dictionary<string, ObjectState>();
        foreach (Transform transform in UnityEngine.Object.FindObjectsByType<Transform>(FindObjectsInactive.Include))
        {
            Renderer renderer = transform.GetComponent<Renderer>();
            string key = PathOf(transform);
            if (states.ContainsKey(key)) key = $"{key}#{SiblingPath(transform)}";
            states[key] = new ObjectState
            {
                position = transform.position,
                rotation = transform.rotation,
                scale = transform.lossyScale,
                active = transform.gameObject.activeInHierarchy,
                rendererVisible = renderer != null && renderer.enabled && transform.gameObject.activeInHierarchy,
                mesh = renderer != null ? DescribeAsset(MeshOf(renderer)) : null,
                castsShadows = renderer != null && renderer.shadowCastingMode != ShadowCastingMode.Off,
            };
        }
        return states;
    }

    /// <summary>Compares the copy's objects with the source's and records every difference that changes what is seen.</summary>
    /// <param name="sourceStates">The source's objects.</param>
    /// <param name="copyStates">The copy's objects.</param>
    /// <param name="report">The report to fill.</param>
    private static void CompareObjectStates(Dictionary<string, ObjectState> sourceStates, Dictionary<string, ObjectState> copyStates, VerifyReport report)
    {
        report.sourceObjects = sourceStates.Count;
        foreach (KeyValuePair<string, ObjectState> entry in sourceStates)
        {
            if (!copyStates.TryGetValue(entry.Key, out ObjectState copy))
            {
                report.problems.Add(new VerifyProblem { path = entry.Key, problem = "missing from the copy" });
                continue;
            }
            ObjectState original = entry.Value;
            bool samePlace = (original.position - copy.position).magnitude <= TransformTolerance
                && Quaternion.Angle(original.rotation, copy.rotation) <= TransformTolerance
                && (original.scale - copy.scale).magnitude <= TransformTolerance;
            if (!samePlace) report.problems.Add(new VerifyProblem { path = entry.Key, problem = "moved, rotated or scaled" });
            if (original.active && !copy.active) report.problems.Add(new VerifyProblem { path = entry.Key, problem = "inactive in the copy" });
            if (original.rendererVisible && !copy.rendererVisible) report.problems.Add(new VerifyProblem { path = entry.Key, problem = "visible in the source, hidden in the copy" });
            if (original.mesh != copy.mesh) report.problems.Add(new VerifyProblem { path = entry.Key, problem = $"mesh {original.mesh} became {copy.mesh}" });
            if (original.castsShadows != copy.castsShadows) report.shadowCastingChanged++;
            if (copy.rendererVisible) report.visibleRenderers++;
            if (samePlace) report.matchedObjects++;
        }
    }

    /// <summary>Reads the "before" hashes from the tune report written beside the verify report.</summary>
    /// <param name="verifyReportPath">The verify report's path; tune.json is read from its folder.</param>
    /// <returns>The hashes by path; empty when no tune report exists.</returns>
    private static Dictionary<string, string> ReadTuneHashes(string verifyReportPath)
    {
        string tunePath = Path.Combine(Path.GetDirectoryName(verifyReportPath) ?? ".", "tune.json");
        if (!File.Exists(tunePath)) return new Dictionary<string, string>();
        var tune = Json.Parse(File.ReadAllText(tunePath)) as Dictionary<string, object>;
        var files = tune != null && tune.TryGetValue("protectedFiles", out object list) ? list as List<object> : null;
        if (files == null) return new Dictionary<string, string>();
        return files.OfType<Dictionary<string, object>>().ToDictionary(file => (string)file["path"], file => (string)file["before"]);
    }

    // ------------------------------------------------------------------------------------------------------------
    // Build
    // ------------------------------------------------------------------------------------------------------------

    /// <summary>
    /// Builds the player with the optimized profile (activated for the build, the previous active profile restored
    /// afterwards) into <c>buildOutput</c>, a development player by default so the bus answers <c>debug:stats</c>.
    /// Writes the build report with every output file and its size.
    /// </summary>
    /// <param name="optionsJson">An <see cref="Options"/> JSON string (profile, buildOutput, development, report).</param>
    /// <returns>A one-line summary starting with the build result.</returns>
    public static string Build(string optionsJson)
    {
        Options options = ReadOptions(optionsJson);
        var profile = AssetDatabase.LoadAssetAtPath<BuildProfile>(options.profile);
        if (profile == null) throw new InvalidOperationException("No build profile at " + options.profile + ": run Tune first.");
        if (string.IsNullOrEmpty(options.buildOutput)) throw new InvalidOperationException("buildOutput is required.");
        string outputFolder = Path.GetFullPath(options.buildOutput);
        Directory.CreateDirectory(outputFolder);
        BuildProfile previousActive = BuildProfile.GetActiveBuildProfile();
        BuildReport buildReport;
        BuildProfile.SetActiveBuildProfile(profile);
        try
        {
            buildReport = BuildPipeline.BuildPlayer(new BuildPlayerWithProfileOptions
            {
                buildProfile = profile,
                locationPathName = outputFolder,
                options = options.development ? BuildOptions.Development : BuildOptions.None,
            });
        }
        finally
        {
            BuildProfile.SetActiveBuildProfile(previousActive);
        }
        BuildResultReport report = DescribeBuild(buildReport, profile, outputFolder, options.development);
        WriteJson(options.report, report);
        return $"build {report.result}: {report.totalBytes} bytes in {outputFolder} ({report.seconds:F0} s, {report.errors} errors, {report.warnings} warnings) → {options.report}";
    }

    /// <summary>Turns Unity's build report into the pass's build report.</summary>
    /// <param name="buildReport">Unity's report.</param>
    /// <param name="profile">The profile built.</param>
    /// <param name="outputFolder">The output folder.</param>
    /// <param name="development">Whether it was a development player.</param>
    /// <returns>The build report.</returns>
    private static BuildResultReport DescribeBuild(BuildReport buildReport, BuildProfile profile, string outputFolder, bool development)
    {
        var report = new BuildResultReport
        {
            builtAt = DateTime.UtcNow.ToString("o"),
            profile = AssetDatabase.GetAssetPath(profile),
            output = outputFolder,
            development = development,
            result = buildReport.summary.result.ToString(),
            seconds = buildReport.summary.totalTime.TotalSeconds,
            errors = buildReport.summary.totalErrors,
            warnings = buildReport.summary.totalWarnings,
            scenes = profile.GetScenesForBuild().Where(scene => scene.enabled).Select(scene => scene.path).ToArray(),
        };
        foreach (string file in Directory.GetFiles(outputFolder, "*", SearchOption.AllDirectories))
        {
            long bytes = new FileInfo(file).Length;
            report.files.Add(new BuildFile { path = file.Substring(outputFolder.Length).TrimStart(Path.DirectorySeparatorChar).Replace('\\', '/'), bytes = bytes });
            report.totalBytes += bytes;
        }
        report.warningMessages = buildReport.steps.SelectMany(step => step.messages)
            .Where(message => message.type == LogType.Warning).Select(message => message.content.Split('\n')[0]).Distinct().ToList();
        return report;
    }

    // ------------------------------------------------------------------------------------------------------------
    // Settings and profiles
    // ------------------------------------------------------------------------------------------------------------

    /// <summary>Every WebGL build profile in the project.</summary>
    /// <returns>The profiles.</returns>
    private static IEnumerable<BuildProfile> WebProfiles()
    {
        return AssetDatabase.FindAssets("t:BuildProfile")
            .Select(guid => AssetDatabase.LoadAssetAtPath<BuildProfile>(AssetDatabase.GUIDToAssetPath(guid)))
            .Where(profile => profile != null && ProfileTarget(profile) == BuildTarget.WebGL);
    }

    /// <summary>The build target a profile builds for.</summary>
    /// <param name="profile">The profile.</param>
    /// <returns>Its target, or NoTarget when unreadable.</returns>
    private static BuildTarget ProfileTarget(BuildProfile profile)
    {
        object value = typeof(BuildProfile).GetProperty("buildTarget", BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic)?.GetValue(profile);
        return value is BuildTarget target ? target : BuildTarget.NoTarget;
    }

    /// <summary>The base profile: the one named in the options, else the active WebGL profile, else the first WebGL profile that is not the optimized one.</summary>
    /// <param name="options">The run's options.</param>
    /// <returns>The base profile.</returns>
    /// <exception cref="InvalidOperationException">The project has no WebGL build profile.</exception>
    private static BuildProfile ResolveBaseProfile(Options options)
    {
        if (!string.IsNullOrEmpty(options.baseProfile))
        {
            var named = AssetDatabase.LoadAssetAtPath<BuildProfile>(options.baseProfile);
            if (named == null) throw new InvalidOperationException("No build profile at " + options.baseProfile);
            return named;
        }
        BuildProfile active = BuildProfile.GetActiveBuildProfile();
        if (active != null && ProfileTarget(active) == BuildTarget.WebGL && AssetDatabase.GetAssetPath(active) != options.profile) return active;
        BuildProfile first = WebProfiles().FirstOrDefault(profile => AssetDatabase.GetAssetPath(profile) != options.profile);
        if (first == null) throw new InvalidOperationException("The project has no WebGL build profile: create one with `unity command build create_profile --name WebGL --platform WebGL`.");
        return first;
    }

    /// <summary>Reads the Web player settings a profile builds with (activating it briefly when it has its own overrides).</summary>
    /// <param name="profile">The profile.</param>
    /// <returns>Its settings.</returns>
    private static WebSettings ReadWebSettings(BuildProfile profile)
    {
        bool hasOverride = HasOwnPlayerSettings(profile);
        BuildProfile previousActive = BuildProfile.GetActiveBuildProfile();
        bool switchProfile = hasOverride && previousActive != profile;
        if (switchProfile) BuildProfile.SetActiveBuildProfile(profile);
        try
        {
            return new WebSettings
            {
                profile = AssetDatabase.GetAssetPath(profile),
                hasPlayerSettingsOverride = hasOverride,
                autoGraphicsApi = PlayerSettings.GetUseDefaultGraphicsAPIs(BuildTarget.WebGL),
                graphicsApis = PlayerSettings.GetGraphicsAPIs(BuildTarget.WebGL).Select(api => api.ToString()).ToArray(),
                compression = PlayerSettings.WebGL.compressionFormat.ToString(),
                decompressionFallback = PlayerSettings.WebGL.decompressionFallback,
                strippingLevel = PlayerSettings.GetManagedStrippingLevel(NamedBuildTarget.WebGL).ToString(),
                stripEngineCode = PlayerSettings.stripEngineCode,
                codeGeneration = PlayerSettings.GetIl2CppCodeGeneration(NamedBuildTarget.WebGL).ToString(),
                codeOptimization = ReadCodeOptimization(profile),
                exceptionSupport = PlayerSettings.WebGL.exceptionSupport.ToString(),
                dataCaching = PlayerSettings.WebGL.dataCaching,
                wasm2023 = PlayerSettings.WebGL.wasm2023,
                staticBatching = PlayerSettings.GetStaticBatchingForPlatform(BuildTarget.WebGL),
                textureCompression = ReadTextureCompression(),
                debugSymbols = PlayerSettings.WebGL.debugSymbolMode.ToString(),
                template = PlayerSettings.WebGL.template,
                scenes = profile.GetScenesForBuild().Where(scene => scene.enabled).Select(scene => scene.path).ToArray(),
            };
        }
        finally
        {
            if (switchProfile) BuildProfile.SetActiveBuildProfile(previousActive);
        }
    }

    /// <summary>
    /// Gives a profile its own Player Settings, starting as a copy of the global ones (what the Build Profiles window's
    /// "Customize player settings" does). In 6000.6 <c>CreateComponent&lt;PlayerSettings&gt;</c> refuses because
    /// <c>GetComponent</c> already answers with the global fallback, so the editor's own method is called.
    /// </summary>
    /// <param name="profile">The profile.</param>
    /// <exception cref="InvalidOperationException">The profile still has no Player Settings of its own afterwards.</exception>
    private static void CreateOwnPlayerSettings(BuildProfile profile)
    {
        MethodInfo createFromGlobal = typeof(BuildProfile).GetMethod("CreatePlayerSettingsFromGlobal", BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic);
        if (createFromGlobal != null) createFromGlobal.Invoke(profile, null);
        else profile.CreateComponent<PlayerSettings>();
        if (!HasOwnPlayerSettings(profile)) throw new InvalidOperationException("Could not give " + profile.name + " its own Player Settings.");
    }

    /// <summary>
    /// Writes the profile's live Player Settings into the profile asset's serialized overrides. Values set through the
    /// PlayerSettings API while the profile is active live in memory until this runs; without it the saved asset keeps
    /// the copy of the global settings it was created with.
    /// </summary>
    /// <param name="profile">The active profile.</param>
    private static void SerializeOwnPlayerSettings(BuildProfile profile)
    {
        typeof(BuildProfile).GetMethod("SerializePlayerSettings", BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic)?.Invoke(profile, null);
    }

    /// <summary>Whether a profile carries its own Player Settings (its serialized overrides; GetComponent would return the global ones otherwise).</summary>
    /// <param name="profile">The profile.</param>
    /// <returns>True when it has its own.</returns>
    private static bool HasOwnPlayerSettings(BuildProfile profile)
    {
        MethodInfo hasSerialized = typeof(BuildProfile).GetMethod("HasSerializedPlayerSettings", BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic);
        if (hasSerialized != null) return (bool)hasSerialized.Invoke(profile, null);
        object own = typeof(BuildProfile).GetProperty("playerSettings", BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic)?.GetValue(profile);
        return own != null;
    }

    /// <summary>Reads the profile's Web code optimization.</summary>
    /// <param name="profile">The profile.</param>
    /// <returns>The value name, or "unknown".</returns>
    private static string ReadCodeOptimization(BuildProfile profile)
    {
        object platformSettings = typeof(BuildProfile).GetProperty("platformBuildProfile", BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic)?.GetValue(profile);
        object value = platformSettings?.GetType().GetProperty("codeOptimization", BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic)?.GetValue(platformSettings);
        return value?.ToString() ?? "unknown";
    }

    /// <summary>Describes the render pipeline asset in use: SRP Batcher, shadow distance and cascades.</summary>
    /// <returns>The pipeline description.</returns>
    private static PipelineInfo DescribePipeline()
    {
        RenderPipelineAsset asset = GraphicsSettings.currentRenderPipeline;
        if (asset == null) return new PipelineInfo { asset = "(built-in)", type = "Built-in", srpBatcher = "n/a", shadowDistance = QualitySettings.shadowDistance.ToString("F1"), shadowCascades = QualitySettings.shadowCascades.ToString() };
        return new PipelineInfo
        {
            asset = AssetDatabase.GetAssetPath(asset),
            type = asset.GetType().Name,
            srpBatcher = ReadProperty(asset, "useSRPBatcher"),
            shadowDistance = ReadProperty(asset, "shadowDistance"),
            shadowCascades = ReadProperty(asset, "shadowCascadeCount"),
        };
    }

    // ------------------------------------------------------------------------------------------------------------
    // Protected files
    // ------------------------------------------------------------------------------------------------------------

    /// <summary>Hashes the files the pass must never change: the source scene, the base profile, Player Settings and the global scene list.</summary>
    /// <param name="source">The source scene.</param>
    /// <param name="baseProfilePath">The base profile asset.</param>
    /// <returns>SHA-256 by path.</returns>
    private static Dictionary<string, string> HashProtectedFiles(string source, string baseProfilePath)
    {
        return new[] { source, baseProfilePath, ProjectSettingsPath, EditorBuildSettingsPath }
            .Distinct()
            .ToDictionary(path => path, HashFile);
    }

    /// <summary>Pairs before and after hashes.</summary>
    /// <param name="before">Hashes before.</param>
    /// <param name="after">Hashes after.</param>
    /// <returns>One entry per file.</returns>
    private static List<ProtectedFile> CompareProtectedFiles(Dictionary<string, string> before, Dictionary<string, string> after)
    {
        return after.Select(entry => new ProtectedFile
        {
            path = entry.Key,
            role = RoleOf(entry.Key),
            before = before.TryGetValue(entry.Key, out string hash) ? hash : "(not recorded)",
            after = entry.Value,
            unchanged = before.TryGetValue(entry.Key, out string recorded) && recorded == entry.Value,
        }).ToList();
    }

    /// <summary>Names what a protected file is.</summary>
    /// <param name="path">The file.</param>
    /// <returns>source scene, default profile, player settings or global scene list.</returns>
    private static string RoleOf(string path)
    {
        if (path == ProjectSettingsPath) return "player settings";
        if (path == EditorBuildSettingsPath) return "global scene list";
        return path.EndsWith(".unity", StringComparison.OrdinalIgnoreCase) ? "source scene" : "default profile";
    }

    /// <summary>SHA-256 of a file in the project, or "(missing)".</summary>
    /// <param name="path">A path relative to the project.</param>
    /// <returns>The lowercase hex hash.</returns>
    private static string HashFile(string path)
    {
        if (!File.Exists(path)) return "(missing)";
        using (SHA256 sha = SHA256.Create())
        using (FileStream stream = File.OpenRead(path))
        {
            return BitConverter.ToString(sha.ComputeHash(stream)).Replace("-", "").ToLowerInvariant();
        }
    }

    // ------------------------------------------------------------------------------------------------------------
    // Helpers
    // ------------------------------------------------------------------------------------------------------------

    /// <summary>Parses the options JSON (an empty string gives the defaults).</summary>
    /// <param name="optionsJson">The JSON.</param>
    /// <returns>The options.</returns>
    private static Options ReadOptions(string optionsJson)
    {
        Options options = string.IsNullOrWhiteSpace(optionsJson) ? new Options() : Json.ReadInto(new Options(), optionsJson);
        if (string.IsNullOrEmpty(options.profile)) options.profile = DefaultProfilePath;
        if (string.IsNullOrEmpty(options.report)) throw new InvalidOperationException("Options need \"report\": the absolute path of the JSON report to write.");
        return options;
    }

    /// <summary>Scenes Survey reads: the named scenes, else the source, else the enabled global scene list.</summary>
    /// <param name="options">The run's options.</param>
    /// <returns>The scene paths.</returns>
    private static string[] SurveyScenePaths(Options options)
    {
        if (options.scenes != null && options.scenes.Length > 0) return options.scenes.Select(RequireScene).ToArray();
        if (!string.IsNullOrEmpty(options.source)) return new[] { RequireScene(options.source) };
        return EditorBuildSettings.scenes.Where(scene => scene.enabled).Select(scene => scene.path).ToArray();
    }

    /// <summary>Refuses to run while an open scene has unsaved changes: the pass opens scenes and must not lose work.</summary>
    /// <exception cref="InvalidOperationException">An open scene is dirty.</exception>
    private static void RefuseDirtyScenes()
    {
        for (int i = 0; i < SceneManager.sceneCount; i++)
        {
            Scene scene = SceneManager.GetSceneAt(i);
            if (scene.isDirty) throw new InvalidOperationException($"The open scene {scene.path} has unsaved changes: save or discard them first.");
        }
    }

    /// <summary>Checks a scene asset exists.</summary>
    /// <param name="path">The scene path.</param>
    /// <returns>The path.</returns>
    /// <exception cref="InvalidOperationException">No scene at the path.</exception>
    private static string RequireScene(string path)
    {
        if (string.IsNullOrEmpty(path) || AssetDatabase.LoadAssetAtPath<SceneAsset>(path) == null) throw new InvalidOperationException("No scene at " + path);
        return path;
    }

    /// <summary>Reopens the scene that was open before the run, if it still exists.</summary>
    /// <param name="scenePath">The scene path ("" for an untitled scene).</param>
    private static void RestoreScene(string scenePath)
    {
        if (!string.IsNullOrEmpty(scenePath) && File.Exists(scenePath)) EditorSceneManager.OpenScene(scenePath, OpenSceneMode.Single);
    }

    /// <summary>The default working copy: <c>&lt;source folder&gt;/&lt;Name&gt;_Optimized.unity</c>.</summary>
    /// <param name="source">The source scene.</param>
    /// <returns>The copy's path.</returns>
    private static string DefaultCopyPath(string source)
    {
        return $"{Path.GetDirectoryName(source).Replace('\\', '/')}/{Path.GetFileNameWithoutExtension(source)}_Optimized.unity";
    }

    /// <summary>Creates an asset folder and its parents.</summary>
    /// <param name="folder">A folder under Assets/.</param>
    private static void EnsureFolder(string folder)
    {
        if (AssetDatabase.IsValidFolder(folder)) return;
        string parent = Path.GetDirectoryName(folder).Replace('\\', '/');
        EnsureFolder(parent);
        AssetDatabase.CreateFolder(parent, Path.GetFileName(folder));
    }

    /// <summary>The mesh a renderer draws.</summary>
    /// <param name="renderer">The renderer.</param>
    /// <returns>Its mesh, or null.</returns>
    private static Mesh MeshOf(Renderer renderer)
    {
        if (renderer is SkinnedMeshRenderer skinned) return skinned.sharedMesh;
        MeshFilter filter = renderer.GetComponent<MeshFilter>();
        return filter != null ? filter.sharedMesh : null;
    }

    /// <summary>The key copies of one mesh and material set share.</summary>
    /// <param name="renderer">The renderer.</param>
    /// <returns>The key.</returns>
    private static string GroupKey(Renderer renderer)
    {
        Mesh mesh = MeshOf(renderer);
        return (mesh != null ? mesh.GetEntityId().ToString() : "0") + ":" + string.Join(",", renderer.sharedMaterials.Select(material => material != null ? material.GetEntityId().ToString() : "0"));
    }

    /// <summary>Triangles in a mesh, across its submeshes.</summary>
    /// <param name="mesh">The mesh.</param>
    /// <returns>The triangle count.</returns>
    private static int TriangleCount(Mesh mesh)
    {
        long indices = 0;
        for (int i = 0; i < mesh.subMeshCount; i++) indices += mesh.GetIndexCount(i);
        return (int)(indices / IndicesPerTriangle);
    }

    /// <summary>Whether something moves or animates the object: a mover component or a script on it or a parent.</summary>
    /// <param name="transform">The object.</param>
    /// <returns>True when it may move.</returns>
    private static bool MayMove(Transform transform)
    {
        for (Transform current = transform; current != null; current = current.parent)
        {
            foreach (Component component in current.GetComponents<Component>())
            {
                if (component == null) continue;
                if (MoverTypeNames.Contains(component.GetType().Name)) return true;
                if (component is MonoBehaviour && !IsUnityRenderingComponent(component)) return true;
            }
        }
        return false;
    }

    /// <summary>Whether a MonoBehaviour is a Unity rendering helper that never moves its object (camera / light data).</summary>
    /// <param name="component">The component.</param>
    /// <returns>True for UniversalAdditionalCameraData / LightData and similar.</returns>
    private static bool IsUnityRenderingComponent(Component component)
    {
        string space = component.GetType().Namespace ?? "";
        return space.StartsWith("UnityEngine.Rendering", StringComparison.Ordinal);
    }

    /// <summary>Whether an object or a parent is named in the exclude list (names, or prefixes ending in *).</summary>
    /// <param name="transform">The object.</param>
    /// <param name="exclude">The exclude list.</param>
    /// <returns>True when excluded.</returns>
    private static bool IsExcluded(Transform transform, string[] exclude)
    {
        if (exclude == null || exclude.Length == 0) return false;
        for (Transform current = transform; current != null; current = current.parent)
        {
            foreach (string pattern in exclude)
            {
                bool matches = pattern.EndsWith("*") ? current.name.StartsWith(pattern.TrimEnd('*'), StringComparison.Ordinal) : current.name == pattern;
                if (matches) return true;
            }
        }
        return false;
    }

    /// <summary>Adds static flags to an object, keeping the ones it has.</summary>
    /// <param name="gameObject">The object.</param>
    /// <param name="flags">Flags to add.</param>
    /// <param name="dryRun">When true nothing changes.</param>
    private static void AddStaticFlags(GameObject gameObject, StaticEditorFlags flags, bool dryRun)
    {
        if (dryRun) return;
        GameObjectUtility.SetStaticEditorFlags(gameObject, GameObjectUtility.GetStaticEditorFlags(gameObject) | flags);
    }

    /// <summary>The largest side of a bounds box, in meters.</summary>
    /// <param name="bounds">The bounds.</param>
    /// <returns>The largest side.</returns>
    private static float LargestSide(Bounds bounds)
    {
        return Mathf.Max(bounds.size.x, Mathf.Max(bounds.size.y, bounds.size.z));
    }

    /// <summary>A shader's SRP Batcher compatibility, read through the editor's internal check.</summary>
    /// <param name="shader">The shader.</param>
    /// <returns>compatible, not compatible with the editor's reason, or unknown.</returns>
    private static string SrpBatcherState(Shader shader)
    {
        if (shader == null) return "unknown";
        MethodInfo codeMethod = typeof(ShaderUtil).GetMethod("GetSRPBatcherCompatibilityCode", BindingFlags.Static | BindingFlags.NonPublic | BindingFlags.Public);
        MethodInfo reasonMethod = typeof(ShaderUtil).GetMethod("GetSRPBatcherCompatibilityIssueReason", BindingFlags.Static | BindingFlags.NonPublic | BindingFlags.Public);
        if (codeMethod == null) return "unknown";
        try
        {
            int code = (int)codeMethod.Invoke(null, new object[] { shader, 0 });
            if (code == 0) return "compatible";
            string reason = reasonMethod != null ? (string)reasonMethod.Invoke(null, new object[] { shader, 0, code }) : "";
            // A shader the editor has not compiled for its graphics API this session (batch mode) reports "Not initialized".
            if (reason.StartsWith("Not initialized", StringComparison.Ordinal)) return "unknown (shader not compiled in this editor session)";
            return "not compatible: " + reason;
        }
        catch (TargetInvocationException)
        {
            return "unknown";
        }
    }

    /// <summary>Reads a public property as text, or "unknown".</summary>
    /// <param name="target">The object.</param>
    /// <param name="propertyName">The property.</param>
    /// <returns>The value as text.</returns>
    private static string ReadProperty(object target, string propertyName)
    {
        object value = target.GetType().GetProperty(propertyName, BindingFlags.Instance | BindingFlags.Public)?.GetValue(target);
        return value?.ToString() ?? "unknown";
    }

    /// <summary>An asset's path (or its name with the containing asset for a built-in or sub-asset).</summary>
    /// <param name="asset">The asset.</param>
    /// <returns>A readable name.</returns>
    private static string DescribeAsset(UnityEngine.Object asset)
    {
        if (asset == null) return "(none)";
        string path = AssetDatabase.GetAssetPath(asset);
        if (string.IsNullOrEmpty(path)) return asset.name;
        return AssetDatabase.IsMainAsset(asset) ? path : $"{path}:{asset.name}";
    }

    /// <summary>An object's hierarchy path, e.g. <c>Pillars/Pillar_00_00</c>.</summary>
    /// <param name="transform">The object.</param>
    /// <returns>The path.</returns>
    private static string PathOf(Transform transform)
    {
        var names = new List<string>();
        for (Transform current = transform; current != null; current = current.parent) names.Insert(0, current.name);
        return string.Join("/", names);
    }

    /// <summary>An object's sibling indices from the root, e.g. <c>3.0.12</c>: tells apart objects with the same path.</summary>
    /// <param name="transform">The object.</param>
    /// <returns>The sibling-index path.</returns>
    private static string SiblingPath(Transform transform)
    {
        var indices = new List<string>();
        for (Transform current = transform; current != null; current = current.parent) indices.Insert(0, current.GetSiblingIndex().ToString());
        return string.Join(".", indices);
    }

    /// <summary>The Web platform's default texture compression format (read through the editor's internal accessor).</summary>
    /// <returns>The format name, or "unknown".</returns>
    private static string ReadTextureCompression()
    {
        MethodInfo method = typeof(PlayerSettings).GetMethod("GetDefaultTextureCompressionFormat", BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic, null, new[] { typeof(BuildTarget) }, null);
        return method?.Invoke(null, new object[] { BuildTarget.WebGL })?.ToString() ?? "unknown";
    }

    /// <summary>Parses an enum value by name, case-insensitively.</summary>
    /// <typeparam name="TEnum">The enum.</typeparam>
    /// <param name="name">The value name.</param>
    /// <param name="fallback">The value when the name is empty.</param>
    /// <returns>The value.</returns>
    /// <exception cref="ArgumentException">The name is not a value of the enum.</exception>
    private static TEnum ParseEnum<TEnum>(string name, TEnum fallback) where TEnum : struct
    {
        if (string.IsNullOrEmpty(name)) return fallback;
        if (Enum.TryParse(name, true, out TEnum value)) return value;
        throw new ArgumentException($"{name} is not one of {string.Join(", ", Enum.GetNames(typeof(TEnum)))}");
    }

    /// <summary>Writes a report as indented JSON, creating its folder.</summary>
    /// <param name="path">The absolute report path.</param>
    /// <param name="report">The report object.</param>
    private static void WriteJson(string path, object report)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(path));
        File.WriteAllText(path, Json.Write(report), new UTF8Encoding(false));
    }

    /// <summary>
    /// A small JSON reader and writer. Unity's JsonUtility cannot see the types of a script compiled in memory by
    /// <c>script run</c> (it writes only their top-level primitive fields), so the reports are written by reflection over
    /// public fields, and the options are parsed into dictionaries and lists and copied onto <see cref="Options"/>.
    /// </summary>
    private static class Json
    {
        /// <summary>Spaces per indentation level in written JSON.</summary>
        private const int IndentSpaces = 2;

        /// <summary>Writes an object (public fields, lists, arrays, strings, numbers, booleans) as indented JSON.</summary>
        /// <param name="value">The object.</param>
        /// <returns>The JSON text.</returns>
        public static string Write(object value)
        {
            var builder = new StringBuilder();
            WriteValue(builder, value, 0);
            return builder.Append('\n').ToString();
        }

        /// <summary>Copies the fields named in a JSON object onto a target's public fields of the same name.</summary>
        /// <typeparam name="T">The target type.</typeparam>
        /// <param name="target">The object to fill (its defaults stay for fields the JSON leaves out).</param>
        /// <param name="json">A JSON object.</param>
        /// <returns>The target.</returns>
        /// <exception cref="ArgumentException">The JSON is not an object.</exception>
        public static T ReadInto<T>(T target, string json)
        {
            if (!(Parse(json) is Dictionary<string, object> fields)) throw new ArgumentException("The options must be a JSON object.");
            foreach (KeyValuePair<string, object> entry in fields)
            {
                FieldInfo field = typeof(T).GetField(entry.Key, BindingFlags.Instance | BindingFlags.Public);
                if (field == null) throw new ArgumentException($"Unknown option \"{entry.Key}\".");
                field.SetValue(target, Convert(entry.Value, field.FieldType));
            }
            return target;
        }

        /// <summary>Parses JSON into dictionaries, lists, strings, doubles, booleans and nulls.</summary>
        /// <param name="json">The JSON text.</param>
        /// <returns>The parsed value.</returns>
        public static object Parse(string json)
        {
            int position = 0;
            object value = ParseValue(json, ref position);
            SkipWhitespace(json, ref position);
            if (position != json.Length) throw new ArgumentException($"Unexpected text at {position} in the JSON.");
            return value;
        }

        /// <summary>Converts a parsed value to a field's type.</summary>
        /// <param name="value">The parsed value.</param>
        /// <param name="type">The field type.</param>
        /// <returns>The converted value.</returns>
        private static object Convert(object value, Type type)
        {
            if (type == typeof(string[])) return ((List<object>)value).Select(item => item?.ToString() ?? "").ToArray();
            if (type == typeof(int)) return System.Convert.ToInt32(value, System.Globalization.CultureInfo.InvariantCulture);
            if (type == typeof(float)) return System.Convert.ToSingle(value, System.Globalization.CultureInfo.InvariantCulture);
            if (type == typeof(bool)) return (bool)value;
            return value?.ToString() ?? "";
        }

        /// <summary>Writes one value.</summary>
        /// <param name="builder">The output.</param>
        /// <param name="value">The value.</param>
        /// <param name="depth">The indentation depth.</param>
        private static void WriteValue(StringBuilder builder, object value, int depth)
        {
            switch (value)
            {
                case null: builder.Append("null"); return;
                case string text: WriteString(builder, text); return;
                case bool flag: builder.Append(flag ? "true" : "false"); return;
                case float single: builder.Append(single.ToString("R", System.Globalization.CultureInfo.InvariantCulture)); return;
                case double number: builder.Append(number.ToString("R", System.Globalization.CultureInfo.InvariantCulture)); return;
                case int or long: builder.Append(System.Convert.ToString(value, System.Globalization.CultureInfo.InvariantCulture)); return;
                case System.Collections.IEnumerable items: WriteArray(builder, items, depth); return;
                default: WriteObject(builder, value, depth); return;
            }
        }

        /// <summary>Writes a list or array.</summary>
        /// <param name="builder">The output.</param>
        /// <param name="items">The items.</param>
        /// <param name="depth">The indentation depth.</param>
        private static void WriteArray(StringBuilder builder, System.Collections.IEnumerable items, int depth)
        {
            List<object> list = items.Cast<object>().ToList();
            if (list.Count == 0) { builder.Append("[]"); return; }
            builder.Append("[\n");
            for (int i = 0; i < list.Count; i++)
            {
                builder.Append(' ', (depth + 1) * IndentSpaces);
                WriteValue(builder, list[i], depth + 1);
                builder.Append(i < list.Count - 1 ? ",\n" : "\n");
            }
            builder.Append(' ', depth * IndentSpaces).Append(']');
        }

        /// <summary>Writes an object's public fields in declaration order.</summary>
        /// <param name="builder">The output.</param>
        /// <param name="value">The object.</param>
        /// <param name="depth">The indentation depth.</param>
        private static void WriteObject(StringBuilder builder, object value, int depth)
        {
            FieldInfo[] fields = value.GetType().GetFields(BindingFlags.Instance | BindingFlags.Public);
            builder.Append("{\n");
            for (int i = 0; i < fields.Length; i++)
            {
                builder.Append(' ', (depth + 1) * IndentSpaces);
                WriteString(builder, fields[i].Name);
                builder.Append(": ");
                WriteValue(builder, fields[i].GetValue(value), depth + 1);
                builder.Append(i < fields.Length - 1 ? ",\n" : "\n");
            }
            builder.Append(' ', depth * IndentSpaces).Append('}');
        }

        /// <summary>Writes a quoted, escaped string.</summary>
        /// <param name="builder">The output.</param>
        /// <param name="text">The text.</param>
        private static void WriteString(StringBuilder builder, string text)
        {
            builder.Append('"');
            foreach (char character in text)
            {
                if (character == '"' || character == '\\') builder.Append('\\').Append(character);
                else if (character == '\n') builder.Append("\\n");
                else if (character < ' ') builder.Append("\\u").Append(((int)character).ToString("x4"));
                else builder.Append(character);
            }
            builder.Append('"');
        }

        /// <summary>Parses the value at the position.</summary>
        /// <param name="json">The JSON text.</param>
        /// <param name="position">The read position, advanced past the value.</param>
        /// <returns>The value.</returns>
        private static object ParseValue(string json, ref int position)
        {
            SkipWhitespace(json, ref position);
            if (position >= json.Length) throw new ArgumentException("The JSON ended early.");
            char next = json[position];
            if (next == '{') return ParseObject(json, ref position);
            if (next == '[') return ParseArray(json, ref position);
            if (next == '"') return ParseString(json, ref position);
            if (MatchWord(json, ref position, "true")) return true;
            if (MatchWord(json, ref position, "false")) return false;
            if (MatchWord(json, ref position, "null")) return null;
            int start = position;
            while (position < json.Length && "+-0123456789.eE".IndexOf(json[position]) >= 0) position++;
            if (start == position) throw new ArgumentException($"Unexpected character '{next}' at {position} in the JSON.");
            return double.Parse(json.Substring(start, position - start), System.Globalization.CultureInfo.InvariantCulture);
        }

        /// <summary>Parses an object.</summary>
        /// <param name="json">The JSON text.</param>
        /// <param name="position">The read position, on the opening brace.</param>
        /// <returns>The fields.</returns>
        private static Dictionary<string, object> ParseObject(string json, ref int position)
        {
            var fields = new Dictionary<string, object>();
            position++;
            SkipWhitespace(json, ref position);
            if (json[position] == '}') { position++; return fields; }
            while (true)
            {
                SkipWhitespace(json, ref position);
                string name = ParseString(json, ref position);
                SkipWhitespace(json, ref position);
                Expect(json, ref position, ':');
                fields[name] = ParseValue(json, ref position);
                SkipWhitespace(json, ref position);
                if (json[position] == '}') { position++; return fields; }
                Expect(json, ref position, ',');
            }
        }

        /// <summary>Parses an array.</summary>
        /// <param name="json">The JSON text.</param>
        /// <param name="position">The read position, on the opening bracket.</param>
        /// <returns>The items.</returns>
        private static List<object> ParseArray(string json, ref int position)
        {
            var items = new List<object>();
            position++;
            SkipWhitespace(json, ref position);
            if (json[position] == ']') { position++; return items; }
            while (true)
            {
                items.Add(ParseValue(json, ref position));
                SkipWhitespace(json, ref position);
                if (json[position] == ']') { position++; return items; }
                Expect(json, ref position, ',');
            }
        }

        /// <summary>Parses a string with its escapes.</summary>
        /// <param name="json">The JSON text.</param>
        /// <param name="position">The read position, on the opening quote.</param>
        /// <returns>The string.</returns>
        private static string ParseString(string json, ref int position)
        {
            Expect(json, ref position, '"');
            var builder = new StringBuilder();
            while (json[position] != '"')
            {
                char character = json[position++];
                if (character != '\\') { builder.Append(character); continue; }
                char escaped = json[position++];
                switch (escaped)
                {
                    case 'n': builder.Append('\n'); break;
                    case 't': builder.Append('\t'); break;
                    case 'r': builder.Append('\r'); break;
                    case 'b': builder.Append('\b'); break;
                    case 'f': builder.Append('\f'); break;
                    case 'u': builder.Append((char)System.Convert.ToInt32(json.Substring(position, 4), 16)); position += 4; break;
                    default: builder.Append(escaped); break;
                }
            }
            position++;
            return builder.ToString();
        }

        /// <summary>Consumes a literal word when it is next.</summary>
        /// <param name="json">The JSON text.</param>
        /// <param name="position">The read position, advanced past the word when it matched.</param>
        /// <param name="word">The word.</param>
        /// <returns>True when it matched.</returns>
        private static bool MatchWord(string json, ref int position, string word)
        {
            if (string.CompareOrdinal(json, position, word, 0, word.Length) != 0) return false;
            position += word.Length;
            return true;
        }

        /// <summary>Consumes one expected character.</summary>
        /// <param name="json">The JSON text.</param>
        /// <param name="position">The read position.</param>
        /// <param name="expected">The character.</param>
        /// <exception cref="ArgumentException">Another character is next.</exception>
        private static void Expect(string json, ref int position, char expected)
        {
            if (position >= json.Length || json[position] != expected) throw new ArgumentException($"Expected '{expected}' at {position} in the JSON.");
            position++;
        }

        /// <summary>Skips spaces, tabs and line breaks.</summary>
        /// <param name="json">The JSON text.</param>
        /// <param name="position">The read position.</param>
        private static void SkipWhitespace(string json, ref int position)
        {
            while (position < json.Length && char.IsWhiteSpace(json[position])) position++;
        }
    }
}
