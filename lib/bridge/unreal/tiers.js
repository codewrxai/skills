'use strict';

/**
 * The Unreal Editor tool tiers (plan D-P4): which of the editor's MCP tools run straight away, which need the
 * Allow scripts switch, which ask the user first and which never run.
 *
 * The App Builder keeps a TypeScript copy (`app/lib/bridge/unreal-tiers.ts`) with the same constants and the same
 * test table; change both copies and both tables together. THIS copy is the wall on the user's machine: the helper
 * classifies every call again from the editor's live tool listing, whatever the server decided.
 *
 * A tool is named `<Qualifier>.<ToolsetClass>.<Tool>` (the qualifier is the module, or a Python package path), so
 * every segment before the last one names the toolset. Matching is case-insensitive on every OS.
 */

/**
 * @typedef {'allowed'|'scripts'|'consent'|'refused'} UnrealTier
 * @typedef {{ tier: UnrealTier, reason?: string }} UnrealTierDecision
 * @typedef {{ name: string, accessMode?: string, arguments?: Record<string, unknown> }} UnrealToolCall
 *   `accessMode` is the tool's `annotations.accessMode` from the editor's listing: `read`, `write` or `execute`.
 * @typedef {(toolName: string) => string|undefined} UnrealAccessModeLookup
 *   The access mode of a tool by its full name, from the live listing; used for the tool a `call_tool` names.
 */

/**
 * The toolsets Unreal Engine 5.9 ships under `Engine/Plugins/Experimental/Toolsets`: the plugin folders, the module
 * qualifiers and the toolset classes found in their sources (`UToolsetDefinition` subclasses, `IToolsetProvider`
 * subsystems and Python `ToolsetDefinition` classes and packages). A tool none of whose toolset segments is listed
 * here asks the user first.
 * @type {readonly string[]}
 */
const KNOWN_UNREAL_TOOLSETS = Object.freeze([
  // plugin folders and module qualifiers
  'AIModuleToolset',
  'AgentPluginToolset',
  'AllMetaHumanToolsets',
  'AllToolsets',
  'AnimBlueprintToolset',
  'AnimationAssistantToolset',
  'AutomationTestToolset',
  'BlueprintToolsets',
  'CaptureManagerToolset',
  'ChaosClothAssetToolset',
  'CheatsToolset',
  'CommonUIToolset',
  'ConfigSettingsToolset',
  'ConsoleToolset',
  'ConversationToolset',
  'DataRegistryToolset',
  'DataflowAgent',
  'EditorToolset',
  'FileSystemToolset',
  'GASToolsets',
  'GameFeaturesToolset',
  'GameplayTagsToolset',
  'GeometryToolset',
  'InputToolset',
  'KnowledgeBaseToolset',
  'LiveCodingToolset',
  'MCPClientToolset',
  'MVVMToolset',
  'MediaToolset',
  'MetaHumanAnimatorToolset',
  'MetaHumanCalibrationProcessingToolset',
  'MetaHumanDepthGeneratorToolset',
  'MetaHumanGenerator',
  'MetaHumanToolsetCore',
  'MetaSoundToolset',
  'MovieRenderPipelineToolset',
  'MutableAgentSkills',
  'NavMeshToolset',
  'NiagaraToolsets',
  'PCGToolset',
  'PerfToolset',
  'PhysicsToolsets',
  'PluginToolset',
  'RewindDebuggerToolset',
  'SceneCaptureToolset',
  'SequencerAnimMixerToolset',
  'ShellToolset',
  'SlateInspectorToolset',
  'StateTreeToolset',
  'TextureGraphToolset',
  'WidgetAnimationToolset',
  'WidgetStaticAnalysisToolset',
  'WorldConditionsToolset',
  // toolset classes whose names differ from their plugin folder
  'AbilitySystemInspectorToolset',
  'ActorToolset',
  'AnimBlueprintDslToolset',
  'AssetToolset',
  'AttributeSetToolset',
  'BehaviorTreeToolset',
  'BlueprintDslToolset',
  'BlueprintToolset',
  'CaptureManagerInspectionTools',
  'CsvProfilerToolset',
  'CurveAtlasToolset',
  'CurveTableToolset',
  'DataAssetToolset',
  'DataRegistryTools',
  'DataTableToolset',
  'DataflowAgentToolset',
  'EditorAppToolset',
  'EnvironmentQueryToolset',
  'GameplayAbilityToolset',
  'GameplayCueToolset',
  'GpuProfilerToolset',
  'KnowledgeBaseTools',
  'LevelToolset',
  'MaterialInstanceToolset',
  'MaterialToolset',
  'MemoryToolset',
  'MetaSoundAuthoringToolset',
  'MetaSoundDiscoveryToolset',
  'MetaSoundInspectionToolset',
  'NiagaraToolset',
  'ObjectToolset',
  'PCGSpatialToolset',
  'PhysicsAssetToolset',
  'PrimitiveToolset',
  'RewindDebuggerVLogToolset',
  'SequencerDirectorToolset',
  'SkeletalMeshToolset',
  'SoundWaveToolset',
  'StaticMeshToolset',
  'StatsToolset',
  'StringTableToolset',
  'TextureGraphTools',
  'TextureToolset',
  'UndoHistoryToolset',
  'UserDefinedEnumToolset',
  'UserDefinedStructToolset',
  'WorldConditionTools',
  // Python toolsets: their classes and the package qualifiers they are published under
  'BlueprintDiffTools',
  'ControlRigTools',
  'ConversationTools',
  'GeometryTools',
  'MetaHumanToolset',
  'PythonScriptingTools',
  'SequencerAnimMixerTools',
  'animation_toolset',
  'conversation_toolset',
  'editor_toolset',
  'geometry_toolset',
  'metahuman_toolset',
  'sequencer_animmixer_toolset',
  'state_tree_toolset',
]);

/**
 * The toolsets that never run through the Desktop Client Bridge in this first version (D-P4): they reach the file
 * system, a shell, plugins, engine config, other MCP servers, a knowledge base, agent plugins, cheats or game
 * features. The companion project's ToolsetRegistry block list carries the same names. `KnowledgeBaseTools` is the
 * class inside `KnowledgeBaseToolset`, listed too so the class alone is refused.
 * @type {readonly string[]}
 */
const REFUSED_UNREAL_TOOLSETS = Object.freeze([
  'FileSystemToolset',
  'ShellToolset',
  'PluginToolset',
  'ConfigSettingsToolset',
  'MCPClientToolset',
  'KnowledgeBaseToolset',
  'KnowledgeBaseTools',
  'AgentPluginToolset',
  'CheatsToolset',
  'GameFeaturesToolset',
]);

/** The toolset whose every tool rebuilds and hot-reloads C++ code, so it needs the Allow scripts switch. */
const LIVE_CODING_TOOLSET = 'LiveCodingToolset';

/**
 * A `write` tool whose own name matches this deletes, overwrites, renames or moves something, so it asks first.
 * A bare `Move` is the asset toolset's move-or-rename (`EditorToolset.AssetToolset.Move`); `Move<Thing>` tools that
 * reorder nodes inside one graph do not match.
 */
const UNREAL_DESTRUCTIVE_TOOL_PATTERN = /(Delete|Overwrite|Rename|Move(Asset|Assets|Folder|Directory|Level|Map|File)|^Move$)/i;

/** Argument names that make a `write` call replace what is already there when they are `true` (compared case-insensitively). */
const OVERWRITE_ARGUMENT_NAMES = Object.freeze(['overwrite', 'boverwrite']);

/** The tool-search meta-tool that dispatches to another tool; it takes the tier of the tool it names. */
const UNREAL_CALL_TOOL = 'call_tool';

/** The tool-search meta-tools that only describe what the editor offers. */
const UNREAL_DISCOVERY_META_TOOLS = Object.freeze(['list_toolsets', 'describe_toolsets', 'describe_tools']);

/** All four tool-search meta-tools; an editor listing exactly these is in tool-search mode. */
const UNREAL_META_TOOLS = Object.freeze([...UNREAL_DISCOVERY_META_TOOLS, UNREAL_CALL_TOOL]);

/** The access modes the ToolsetRegistry writes into `annotations.accessMode`. */
const UNREAL_ACCESS_MODES = Object.freeze(['read', 'write', 'execute']);

const KNOWN_LOWER = new Set(KNOWN_UNREAL_TOOLSETS.map((name) => name.toLowerCase()));
const REFUSED_LOWER = new Set(REFUSED_UNREAL_TOOLSETS.map((name) => name.toLowerCase()));
const LIVE_CODING_LOWER = new Set([LIVE_CODING_TOOLSET.toLowerCase()]);

/**
 * The toolset segments of a full tool name: every dot-separated segment before the tool itself.
 * @param {string} toolName - For example `EditorToolset.LevelToolset.SpawnActor`.
 * @returns {string[]} For example `['EditorToolset', 'LevelToolset']`; empty for a top-level tool.
 */
function toolsetSegmentsOf(toolName) {
  const segments = toolName.split('.');
  return segments.slice(0, -1).filter((segment) => segment.length > 0);
}

/**
 * The tool's own name: the last dot-separated segment.
 * @param {string} toolName
 * @returns {string}
 */
function bareToolName(toolName) {
  const segments = toolName.split('.');
  return segments[segments.length - 1];
}

/**
 * The toolset a full tool name belongs to, as the editor's catalog names it: everything before the last dot.
 * @param {string} toolName - For example `EditorToolset.LevelToolset.SpawnActor`.
 * @returns {string} For example `EditorToolset.LevelToolset`; empty for a top-level tool.
 */
function toolsetOf(toolName) {
  const lastDot = toolName.lastIndexOf('.');
  return lastDot > 0 ? toolName.slice(0, lastDot) : '';
}

/**
 * Whether any toolset segment of the tool name is in a lower-cased name set.
 * @param {string} toolName
 * @param {Set<string>} lowerNames
 * @returns {boolean}
 */
function hasToolsetIn(toolName, lowerNames) {
  return toolsetSegmentsOf(toolName).some((segment) => lowerNames.has(segment.toLowerCase()));
}

/**
 * Whether the call asks a tool to overwrite: an argument named `overwrite` or `bOverwrite` set to `true`.
 * @param {Record<string, unknown>|undefined} toolArguments
 * @returns {boolean}
 */
function asksToOverwrite(toolArguments) {
  if (!toolArguments || typeof toolArguments !== 'object') return false;
  return Object.entries(toolArguments).some(([key, value]) => value === true && OVERWRITE_ARGUMENT_NAMES.includes(key.toLowerCase()));
}

/**
 * The full name of the tool a `call_tool` dispatches to, the way the editor resolves it: `toolset_name` plus
 * `tool_name` (which may already carry the toolset prefix), or `tool_name` alone for a top-level tool.
 * @param {Record<string, unknown>|undefined} metaArguments - The `call_tool` arguments.
 * @returns {string|undefined} Undefined when the call names no tool.
 */
function innerToolName(metaArguments) {
  if (!metaArguments || typeof metaArguments !== 'object') return undefined;
  const toolName = metaArguments.tool_name;
  if (typeof toolName !== 'string' || toolName.length === 0) return undefined;
  const toolsetName = metaArguments.toolset_name;
  if (typeof toolsetName !== 'string' || toolsetName.length === 0) return toolName;
  const prefix = `${toolsetName}.`;
  const unqualified = toolName.toLowerCase().startsWith(prefix.toLowerCase()) ? toolName.slice(prefix.length) : toolName;
  return `${toolsetName}.${unqualified}`;
}

/**
 * Classifies one call of an Unreal Editor MCP tool (D-P4), in this order:
 * 1. the discovery meta-tools are `allowed`, and `call_tool` takes the tier of the tool it names;
 * 2. a toolset in `REFUSED_UNREAL_TOOLSETS` is `refused`;
 * 3. anything in `LiveCodingToolset` is `scripts`;
 * 4. a missing or unknown access mode, or a toolset not in `KNOWN_UNREAL_TOOLSETS`, is `consent`;
 * 5. an `execute` tool is `scripts`;
 * 6. a `write` tool that deletes, overwrites, renames or moves, or is called with `overwrite: true`, is `consent`;
 * 7. every other `read` or `write` tool is `allowed`.
 * @param {UnrealToolCall} call - The tool's full name, its listed access mode and the call's arguments.
 * @param {UnrealAccessModeLookup} [lookupAccessMode] - Finds the access mode of the tool a `call_tool` names.
 * @returns {UnrealTierDecision}
 * @example
 * classifyUnrealTool({ name: 'EditorToolset.AssetToolset.DeleteAsset', accessMode: 'write' }); // { tier: 'consent', … }
 */
function classifyUnrealTool(call, lookupAccessMode) {
  const name = call && typeof call.name === 'string' ? call.name : '';
  if (name.length === 0) return { tier: 'refused', reason: 'the call names no Unreal Editor tool' };

  if (UNREAL_DISCOVERY_META_TOOLS.includes(name)) return { tier: 'allowed' };
  if (name === UNREAL_CALL_TOOL) {
    const inner = innerToolName(call.arguments);
    if (!inner) return { tier: 'refused', reason: 'call_tool names no tool' };
    if (inner === UNREAL_CALL_TOOL) return { tier: 'refused', reason: 'call_tool cannot call itself' };
    const innerArguments = call.arguments && typeof call.arguments.arguments === 'object' ? /** @type {Record<string, unknown>} */ (call.arguments.arguments) : undefined;
    const innerAccessMode = lookupAccessMode ? lookupAccessMode(inner) : undefined;
    return classifyUnrealTool({ name: inner, accessMode: innerAccessMode, arguments: innerArguments }, lookupAccessMode);
  }

  if (hasToolsetIn(name, REFUSED_LOWER)) {
    return { tier: 'refused', reason: `${toolsetOf(name)} tools are not available through the Desktop Client Bridge` };
  }
  if (hasToolsetIn(name, LIVE_CODING_LOWER)) return { tier: 'scripts' };

  const accessMode = typeof call.accessMode === 'string' ? call.accessMode.toLowerCase() : undefined;
  if (!accessMode || !UNREAL_ACCESS_MODES.includes(accessMode)) {
    return { tier: 'consent', reason: 'the tool does not say whether it reads, writes or executes — asking first' };
  }
  if (!hasToolsetIn(name, KNOWN_LOWER)) {
    return { tier: 'consent', reason: 'a toolset the Desktop Client Bridge does not know — asking first' };
  }
  if (accessMode === 'execute') return { tier: 'scripts' };
  if (accessMode === 'write' && UNREAL_DESTRUCTIVE_TOOL_PATTERN.test(bareToolName(name))) {
    return { tier: 'consent', reason: 'the tool deletes, overwrites, renames or moves something' };
  }
  if (accessMode === 'write' && asksToOverwrite(call.arguments)) {
    return { tier: 'consent', reason: 'the call overwrites something that exists' };
  }
  return { tier: 'allowed' };
}

module.exports = {
  KNOWN_UNREAL_TOOLSETS,
  REFUSED_UNREAL_TOOLSETS,
  LIVE_CODING_TOOLSET,
  UNREAL_DESTRUCTIVE_TOOL_PATTERN,
  OVERWRITE_ARGUMENT_NAMES,
  UNREAL_CALL_TOOL,
  UNREAL_DISCOVERY_META_TOOLS,
  UNREAL_META_TOOLS,
  UNREAL_ACCESS_MODES,
  classifyUnrealTool,
  innerToolName,
  toolsetOf,
  bareToolName,
};
