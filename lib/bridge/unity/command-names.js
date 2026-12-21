'use strict';

/**
 * The helper's single source for the Unity command vocabulary: every Pipeline 0.x flat command name and parameter
 * name with the Pipeline 1.x name it became, the command tier tables, and the normalisation that turns any name a
 * model sends into the 1.x name the policy classifies and the Unity CLI runs.
 *
 * Pinned to the App Builder's `app/lib/bridge/unity-command-names.ts`: both ends embed the same tables, generated
 * once from the Pipeline 1.1.0 command catalog, so the two tiers cannot drift. Change both copies and their named
 * cases (`tests/bridge-policy.test.js` here; `tiers.spec.ts`, `validate.spec.ts`, `pricing.spec.ts` and
 * `unity-command-names.spec.ts` there) together.
 */

/**
 * @typedef {Record<string, unknown>} CommandParams
 * @typedef {{ name: string, params: CommandParams, legacyName?: string }} NormalizedCommand
 */

/**
 * Every Pipeline 0.x flat command name → its 1.x grouped name. A Babylon Toolkit name (`bt_<name>` → `bt <name>`)
 * is a rule in `normalizeCommandName`, not entries, so a toolkit command added later needs no table change.
 */
const LEGACY_COMMAND_NAMES = Object.freeze({
  add_animator_layer: 'animation.animator add_layer',
  add_animator_parameter: 'animation.animator add_parameter',
  add_animator_state: 'animation.animator add_state',
  add_animator_transition: 'animation.animator add_transition',
  add_component: 'component add',
  add_scene_to_build: 'scene add_to_build',
  add_timeline_clip: 'animation.timeline add_clip',
  add_timeline_track: 'animation.timeline add_track',
  apply_prefab_overrides: 'prefab apply_overrides',
  attach_script: 'script attach',
  audit: 'diagnostics run_audit',
  audit_status: 'diagnostics audit_status',
  bake_lighting: 'lighting bake',
  bake_navmesh: 'navmesh bake',
  bake_navmesh_surfaces: 'navmesh bake_surfaces',
  bake_occlusion_culling: 'occlusion bake',
  batch: 'job batch',
  build: 'build run',
  build_player: 'build run',
  build_status: 'build status',
  cancel_lighting_bake: 'lighting cancel_bake',
  cancel_navmesh_bake: 'navmesh cancel_bake',
  cancel_occlusion_bake: 'occlusion cancel_bake',
  cancel_tests: 'test cancel',
  capture_game_view: 'capture game_view',
  capture_scene_view: 'capture scene_view',
  clear_baked_lighting: 'lighting clear_bake',
  clear_console: 'console clear',
  clear_navmesh: 'navmesh clear_bake',
  clear_occlusion_culling: 'occlusion clear_bake',
  console: 'console get',
  console_status: 'console status',
  copy_asset: 'asset copy',
  create_animation_clip: 'animation.clip create',
  create_animator_controller: 'animation.animator create_controller',
  create_asset: 'asset create',
  create_folder: 'asset create_folder',
  create_gameobject: 'gameobject create',
  create_gameobjects: 'gameobject create_many',
  create_prefab: 'prefab create',
  create_prefab_variant: 'prefab create_variant',
  create_scene: 'scene create',
  create_script: 'script create',
  create_timeline: 'animation.timeline create',
  delete_asset: 'asset delete',
  delete_gameobject: 'gameobject delete',
  editor_focus: 'editor focus',
  editor_pause: 'editor.playmode pause',
  editor_play: 'editor.playmode start',
  editor_status: 'editor status',
  editor_stop: 'editor.playmode stop',
  eval: 'script eval',
  eval_file: 'script eval',
  find_assets: 'asset find',
  find_gameobjects: 'gameobject find',
  get_animation_clip: 'animation.clip get',
  get_animator_controller: 'animation.animator get_controller',
  get_audio_settings: 'settings.audio get',
  get_authoring_root: 'authoring get_root',
  get_build_settings: 'build get_settings',
  get_component_properties: 'component get_properties',
  get_graphics_settings: 'settings.graphics get',
  get_import_settings: 'asset get_import_settings',
  get_input_settings: 'settings.input get',
  get_lighting_settings: 'lighting get_settings',
  get_material_properties: 'material get_properties',
  get_navmesh_settings: 'navmesh get_settings',
  get_performance_stats: 'diagnostics get_performance',
  get_physics_settings: 'settings.physics get',
  get_player_settings: 'settings.player get',
  get_quality_settings: 'settings.quality get',
  get_runtime_pipeline_settings: 'settings.runtime_pipeline get',
  get_scene_hierarchy: 'scene get_hierarchy',
  get_selection: 'gameobject get_selection',
  get_serialized_fields: 'component get_fields',
  get_shader_properties: 'material get_shader_properties',
  get_tags_layers: 'settings.tags_layers get',
  get_time_settings: 'settings.time get',
  get_timeline: 'animation.timeline get',
  import_asset: 'asset import',
  instantiate_prefab: 'prefab instantiate',
  lighting_bake_status: 'lighting bake_status',
  list_build_profiles: 'build list_profiles',
  list_build_targets: 'build.target list',
  list_open_scenes: 'scene list_open',
  list_shaders: 'material list_shaders',
  list_tests: 'test list',
  menu: 'editor invoke_menu',
  move_asset: 'asset move',
  navmesh_bake_status: 'navmesh bake_status',
  occlusion_bake_status: 'occlusion bake_status',
  open_scene: 'scene open',
  package_add: 'package add',
  package_list: 'package list',
  package_remove: 'package remove',
  package_resolve: 'package resolve',
  package_search: 'package search',
  package_status: 'package status',
  read_text_file: 'asset read_text',
  recompile: 'script recompile',
  recompile_status: 'script recompile_status',
  reload_file: 'script.methodreload reload',
  reload_file_editor_interpreter: 'script.methodreload reload_editor',
  reload_file_player_interpreter: 'script.methodreload reload_player',
  remove_animation_curve: 'animation.clip remove_curve',
  remove_component: 'component remove',
  remove_scene_from_build: 'scene remove_from_build',
  rename_asset: 'asset rename',
  rename_gameobject: 'gameobject rename',
  revert_prefab_overrides: 'prefab revert_overrides',
  run: 'script run',
  run_script: 'script run',
  run_tests: 'test run',
  save_all: 'editor save_all',
  save_prefab_contents: 'prefab save_contents',
  save_scene: 'scene save',
  screenshot: 'capture game_view',
  search: 'editor search',
  set_active: 'gameobject set_active',
  set_active_scene: 'scene set_active',
  set_animation_curve: 'animation.clip set_curve',
  set_audio_settings: 'settings.audio set',
  set_authoring_root: 'authoring set_root',
  set_autotick: 'editor set_auto_tick',
  set_build_settings: 'build set_settings',
  set_component_properties: 'component set_properties',
  set_graphics_settings: 'settings.graphics set',
  set_import_settings: 'asset set_import_settings',
  set_input_settings: 'settings.input set',
  set_layer: 'gameobject set_layer',
  set_lighting_settings: 'lighting set_settings',
  set_material_properties: 'material set_properties',
  set_navmesh_settings: 'navmesh set_settings',
  set_parent: 'gameobject set_parent',
  set_physics_settings: 'settings.physics set',
  set_player_settings: 'settings.player set',
  set_quality_settings: 'settings.quality set',
  set_runtime_pipeline_settings: 'settings.runtime_pipeline set',
  set_selection: 'gameobject set_selection',
  set_serialized_field: 'component set_field',
  set_tag: 'gameobject set_tag',
  set_tags_layers: 'settings.tags_layers set',
  set_time_settings: 'settings.time set',
  set_transform: 'gameobject set_transform',
  switch_build_target: 'build.target switch',
  switch_build_target_status: 'build.target switch_status',
  test_status: 'test status',
  unpack_prefab: 'prefab unpack',
  wait_cancel: 'job wait_cancel',
  wait_for: 'job wait',
  wait_status: 'job wait_status',
  write_text_file: 'asset write_text',
});

/** The 0.x prefix of a Babylon Toolkit command name (`bt_export_level`). */
const LEGACY_TOOLKIT_PREFIX = 'bt_';

/** The 1.x group of the Babylon Toolkit commands (`bt export_level`). */
const TOOLKIT_GROUP = 'bt';

/** Per 1.x command name, each 0.x parameter name → the 1.x name the catalog lists (mostly kebab-case). */
const LEGACY_PARAMETER_NAMES = Object.freeze({
  'animation.animator add_layer': Object.freeze({ blendingMode: 'blending-mode', dry_run: 'dry-run' }),
  'animation.animator add_parameter': Object.freeze({ defaultValue: 'default-value', dry_run: 'dry-run' }),
  'animation.animator add_state': Object.freeze({ dry_run: 'dry-run', isDefault: 'is-default' }),
  'animation.animator add_transition': Object.freeze({ dry_run: 'dry-run', exitTime: 'exit-time', fromState: 'from-state', hasExitTime: 'has-exit-time', hasFixedDuration: 'has-fixed-duration', toState: 'to-state' }),
  'animation.animator create_controller': Object.freeze({ dry_run: 'dry-run' }),
  'animation.clip create': Object.freeze({ dry_run: 'dry-run', frameRate: 'frame-rate' }),
  'animation.clip get': Object.freeze({ includeKeys: 'include-keys' }),
  'animation.clip remove_curve': Object.freeze({ dry_run: 'dry-run' }),
  'animation.clip set_curve': Object.freeze({ dry_run: 'dry-run' }),
  'animation.timeline add_clip': Object.freeze({ dry_run: 'dry-run' }),
  'animation.timeline add_track': Object.freeze({ dry_run: 'dry-run', parentTrack: 'parent-track', trackType: 'track-type' }),
  'animation.timeline create': Object.freeze({ dry_run: 'dry-run', frameRate: 'frame-rate' }),
  'asset copy': Object.freeze({ dry_run: 'dry-run' }),
  'asset create': Object.freeze({ dry_run: 'dry-run' }),
  'asset delete': Object.freeze({ dry_run: 'dry-run' }),
  'asset find': Object.freeze({ search_in: 'search-in' }),
  'asset import': Object.freeze({ dry_run: 'dry-run' }),
  'asset move': Object.freeze({ dry_run: 'dry-run' }),
  'asset read_text': Object.freeze({ max_bytes: 'max-bytes' }),
  'asset rename': Object.freeze({ dry_run: 'dry-run', new_name: 'new-name' }),
  'asset set_import_settings': Object.freeze({ dry_run: 'dry-run' }),
  'asset write_text': Object.freeze({ dry_run: 'dry-run' }),
  'build run': Object.freeze({ dry_run: 'dry-run', outputPath: 'output-path', profileName: 'profile-name' }),
  'build set_settings': Object.freeze({ dry_run: 'dry-run' }),
  'capture game_view': Object.freeze({ include_inline_image: 'include-inline-image', max_resolution: 'max-resolution', output: 'output-path', save_path: 'output-path' }),
  'capture scene_view': Object.freeze({ include_inline_image: 'include-inline-image', max_resolution: 'max-resolution', output: 'output-path', save_path: 'output-path' }),
  'console get': Object.freeze({ since_session: 'since-session' }),
  'diagnostics run_audit': Object.freeze({ output: 'output-path' }),
  'editor set_auto_tick': Object.freeze({ enable: 'enabled', interval_ms: 'interval-ms' }),
  'gameobject find': Object.freeze({ hierarchy_path: 'hierarchy-path', include_inactive: 'include-inactive' }),
  'gameobject set_parent': Object.freeze({ world_position_stays: 'world-position-stays' }),
  'gameobject set_selection': Object.freeze({ instance_ids: 'instance-ids' }),
  'job batch': Object.freeze({ commands: 'operations', dry_run: 'dry-run', on_error: 'on-error', result_fields: 'result-fields' }),
  'job wait': Object.freeze({ on_met: 'on-met', poll_interval_ms: 'poll-interval-ms', return_history: 'return-history', timeout_s: 'timeout', tolerate_missing: 'tolerate-missing' }),
  'job wait_cancel': Object.freeze({ wait_id: 'wait-id' }),
  'job wait_status': Object.freeze({ wait_id: 'wait-id' }),
  'lighting bake': Object.freeze({ dry_run: 'dry-run' }),
  'lighting clear_bake': Object.freeze({ dry_run: 'dry-run', include_disk_cache: 'include-disk-cache' }),
  'lighting set_settings': Object.freeze({ dry_run: 'dry-run' }),
  'material list_shaders': Object.freeze({ includeBuiltin: 'include-builtin' }),
  'material set_properties': Object.freeze({ disableKeywords: 'disable-keywords', dry_run: 'dry-run', enableKeywords: 'enable-keywords', renderQueue: 'render-queue' }),
  'navmesh bake': Object.freeze({ dry_run: 'dry-run' }),
  'navmesh clear_bake': Object.freeze({ dry_run: 'dry-run' }),
  'navmesh set_settings': Object.freeze({ dry_run: 'dry-run' }),
  'occlusion bake': Object.freeze({ backface_threshold: 'backface-threshold', dry_run: 'dry-run', smallest_hole: 'smallest-hole', smallest_occluder: 'smallest-occluder' }),
  'occlusion clear_bake': Object.freeze({ dry_run: 'dry-run' }),
  'package add': Object.freeze({ dry_run: 'dry-run', identifier: 'name' }),
  'package list': Object.freeze({ include_indirect: 'include-indirect' }),
  'package remove': Object.freeze({ dry_run: 'dry-run', identifier: 'name' }),
  'prefab instantiate': Object.freeze({ scene_path: 'scene-path' }),
  'prefab save_contents': Object.freeze({ new_name: 'new-name', rename_child: 'rename-child', set_active_child: 'set-active-child' }),
  'script create': Object.freeze({ base_class: 'base-class' }),
  'script run': Object.freeze({ dry_run: 'dry-run' }),
  'script.methodreload reload': Object.freeze({ assemblyDir: 'assembly-dir' }),
  'script.methodreload reload_editor': Object.freeze({ assemblyDir: 'assembly-dir' }),
  'settings.audio set': Object.freeze({ dry_run: 'dry-run' }),
  'settings.graphics set': Object.freeze({ dry_run: 'dry-run' }),
  'settings.input set': Object.freeze({ dry_run: 'dry-run' }),
  'settings.physics set': Object.freeze({ dry_run: 'dry-run' }),
  'settings.player set': Object.freeze({ dry_run: 'dry-run' }),
  'settings.quality set': Object.freeze({ dry_run: 'dry-run' }),
  'settings.runtime_pipeline set': Object.freeze({ dry_run: 'dry-run' }),
  'settings.tags_layers set': Object.freeze({ dry_run: 'dry-run' }),
  'settings.time set': Object.freeze({ dry_run: 'dry-run' }),
  'test run': Object.freeze({ async_tests: 'async-tests', filter_type: 'filter-type', include_explicit: 'include-explicit' }),
});

/**
 * Parameter names every command renames, whatever its own table says: Pipeline 1.x spells the dry-run switch
 * `dry-run` on every command that takes one, so a 0.x `dry_run` is never passed through.
 */
const UNIVERSAL_PARAMETER_NAMES = Object.freeze({ dry_run: 'dry-run' });

/**
 * 0.x parameters given in milliseconds → the 1.x parameter that takes whole seconds. An explicit seconds value
 * always wins and is never multiplied.
 */
const MILLISECOND_PARAMETERS = Object.freeze({ timeout_ms: 'timeout', time_budget_ms: 'timeout' });

/** Milliseconds in one second, for the millisecond-parameter rule. */
const MILLISECONDS_PER_SECOND = 1000;

/** The 0.x capture command whose `view` parameter chose between the game and scene views. */
const LEGACY_SCREENSHOT = 'screenshot';

/** The legacy `screenshot` view that maps to `capture scene_view`; every other view is the game view. */
const SCENE_VIEW = 'scene';

/** The 1.x command a legacy `screenshot` with `view: 'scene'` becomes. */
const CAPTURE_SCENE_VIEW = 'capture scene_view';

/** The 1.x batch command: its inner `operations` are normalised and tiered one by one. */
const BATCH_COMMAND = 'job batch';

/** Commands that run arbitrary C#: tier `scripts`, refused when the user has scripts off. */
const SCRIPT_COMMAND_NAMES = Object.freeze([
  'script eval',
  'script run',
]);

/** Commands that always ask the user first: project-settings writes, builds, menus, quitting, deploys. */
const CONSENT_COMMAND_NAMES = Object.freeze([
  'asset set_import_settings',
  'bt automation',
  'bt deploy',
  'build run',
  'build set_settings',
  'editor invoke_menu',
  'editor quit',
  'lighting set_settings',
  'navmesh set_settings',
  'package resolve',
  'settings.audio set',
  'settings.graphics set',
  'settings.input set',
  'settings.multiplayer_roles set',
  'settings.physics set',
  'settings.player set',
  'settings.quality set',
  'settings.runtime_pipeline set',
  'settings.tags_layers set',
  'settings.time set',
]);

/** A command whose verb starts with one of these, in any group, is destructive and asks first. */
const DESTRUCTIVE_VERB_PREFIXES = Object.freeze([
  'delete',
  'remove',
  'move',
  'rename',
  'clear',
  'reset',
  'uninstall',
]);

/** Commands that run straight away. Anything not named in a tier table asks first (default deny). */
const ALLOWED_COMMAND_NAMES = Object.freeze([
  'animation.animator add_layer',
  'animation.animator add_parameter',
  'animation.animator add_state',
  'animation.animator add_transition',
  'animation.animator create_controller',
  'animation.animator get_controller',
  'animation.clip create',
  'animation.clip get',
  'animation.clip set_curve',
  'animation.timeline add_clip',
  'animation.timeline add_track',
  'animation.timeline create',
  'animation.timeline get',
  'asset create',
  'asset create_folder',
  'asset find',
  'asset get_import_settings',
  'asset import',
  'authoring get_root',
  'authoring set_root',
  'bt bake_timelines',
  'bt build_content_manifest',
  'bt build_game_assets',
  'bt build_game_assets_status',
  'bt build_project',
  'bt deploy_status',
  'bt deploy_targets',
  'bt devserver_start',
  'bt devserver_status',
  'bt export_animation',
  'bt export_level',
  'bt export_prefab',
  'bt license',
  'bt refresh',
  'bt status',
  'build get_settings',
  'build list_profiles',
  'build.target list',
  'capture game_view',
  'capture scene_view',
  'component add',
  'component get_fields',
  'component get_properties',
  'component set_field',
  'component set_properties',
  'console get',
  'console status',
  'diagnostics get_performance',
  'editor focus',
  'editor save_all',
  'editor search',
  'editor set_auto_tick',
  'editor status',
  'editor.playmode pause',
  'editor.playmode start',
  'editor.playmode stop',
  'gameobject create',
  'gameobject create_many',
  'gameobject find',
  'gameobject get_selection',
  'gameobject set_active',
  'gameobject set_layer',
  'gameobject set_parent',
  'gameobject set_selection',
  'gameobject set_tag',
  'gameobject set_transform',
  'job wait',
  'lighting bake',
  'lighting get_settings',
  'material get_properties',
  'material get_shader_properties',
  'material list_shaders',
  'material set_properties',
  'navmesh bake',
  'navmesh bake_surfaces',
  'navmesh get_settings',
  'occlusion bake',
  'package add',
  'package status',
  'prefab apply_overrides',
  'prefab create',
  'prefab create_variant',
  'prefab instantiate',
  'prefab save_contents',
  'scene add_to_build',
  'scene create',
  'scene get_hierarchy',
  'scene list_open',
  'scene open',
  'scene save',
  'scene set_active',
  'script attach',
  'script create',
  'script recompile',
  'script recompile_status',
  'settings.audio get',
  'settings.graphics get',
  'settings.input get',
  'settings.physics get',
  'settings.player get',
  'settings.quality get',
  'settings.runtime_pipeline get',
  'settings.tags_layers get',
  'settings.time get',
  'test list',
  'test run',
]);

/** Commands that may run for minutes, so the helper gives them its long timeout. */
const LONG_COMMAND_NAMES = Object.freeze([
  'bt build_game_assets',
  'bt build_project',
  'bt export_animation',
  'bt export_level',
  'bt export_prefab',
  'lighting bake',
  'navmesh bake',
  'navmesh bake_surfaces',
  'occlusion bake',
  'script run',
  'test run',
]);

/** The exact model-facing sentences and tier reasons, shared word for word with the App Builder. */
const COMMAND_MESSAGES = Object.freeze({
  invalidName: 'The command name must be a lower-case Unity command name such as "gameobject set_transform" — call unity_list_commands to see them.',
  unrecognised: 'unrecognised command — asking first',
  batchWithoutList: 'a batch without an operations list — asking first',
  batchEntryWithoutName: 'a batch entry without a command name — asking first',
  nestedBatch: 'a nested job batch — asking first',
});

/** A 1.x name: `<group>[.<subgroup>]* <verb>`, lower case, digits and `_`, one single space. */
const GROUPED_COMMAND_NAME = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)* [a-z][a-z0-9_]*$/;

/** A 0.x flat name (`delete_gameobject`), still accepted and normalised before it is classified. */
const LEGACY_FLAT_COMMAND_NAME = /^[a-z][a-z0-9_]{1,63}$/;

/** The longest command name either form may have, in characters. */
const MAX_COMMAND_NAME_CHARS = 64;

/**
 * Whether a value is a well-formed Unity command name: a 1.x grouped name of at most 64 characters, or a 0.x flat
 * name. Extra or odd whitespace, upper case, a third word or a smuggled option is refused, never repaired.
 * @param {unknown} name - The name a model sent.
 * @returns {boolean}
 */
function isUnityCommandName(name) {
  if (typeof name !== 'string') return false;
  const isGroupedName = name.length <= MAX_COMMAND_NAME_CHARS && GROUPED_COMMAND_NAME.test(name);
  return isGroupedName || LEGACY_FLAT_COMMAND_NAME.test(name);
}

/**
 * Splits a command name into its group and its verb at the last space.
 * @example splitCommandName('editor.playmode start') // { group: 'editor.playmode', verb: 'start' }
 * @example splitCommandName('delete_gameobject') // { group: '', verb: 'delete_gameobject' }
 * @param {string} name - A 1.x grouped name, or a flat name.
 * @returns {{ group: string, verb: string }} A flat name has the empty group and is its own verb.
 */
function splitCommandName(name) {
  const spaceIndex = name.lastIndexOf(' ');
  if (spaceIndex === -1) return { group: '', verb: name };
  return { group: name.slice(0, spaceIndex), verb: name.slice(spaceIndex + 1) };
}

/**
 * The 1.x form of a Unity command call: the 0.x name translated, its legacy parameter names renamed, millisecond
 * timeouts turned into seconds and, for a `job batch`, every inner operation normalised the same way (one level: a
 * nested batch is left for the classifier to refuse). A 1.x name passes through, its parameters still translated.
 * The inputs are never mutated.
 * @example normalizeUnityCommand('package_add', { identifier: 'com.unity.cinemachine' })
 * // { name: 'package add', params: { name: 'com.unity.cinemachine' }, legacyName: 'package_add' }
 * @param {string} name - The command name the model called, 0.x or 1.x.
 * @param {unknown} params - Its parameters; anything but a plain object counts as none.
 * @returns {NormalizedCommand} `legacyName` is the name the model called, present only when it was translated.
 */
function normalizeUnityCommand(name, params) {
  return normalizeCommand(name, params, true);
}

/**
 * Normalises one command call, optionally descending into a batch's inner operations.
 * @param {string} name - The command name the model called.
 * @param {unknown} params - Its parameters.
 * @param {boolean} normalizesOperations - Whether a `job batch`'s inner operations are normalised too.
 * @returns {NormalizedCommand}
 */
function normalizeCommand(name, params, normalizesOperations) {
  const sourceParams = isPlainObject(params) ? params : {};
  const commandName = normalizeCommandName(name, sourceParams);
  const isLegacyScreenshot = name === LEGACY_SCREENSHOT;
  const translatedParams = normalizeParameters(commandName, isLegacyScreenshot ? withoutView(sourceParams) : sourceParams);
  const normalizedParams =
    normalizesOperations && commandName === BATCH_COMMAND ? withNormalizedOperations(translatedParams) : translatedParams;
  if (commandName === name) return { name: commandName, params: normalizedParams };
  return { name: commandName, params: normalizedParams, legacyName: name };
}

/**
 * The 1.x name of a command: the legacy table, then the toolkit rule; any other name is returned unchanged.
 * @param {string} name - The command name the model called.
 * @param {CommandParams} params - Its parameters (a legacy `screenshot`'s `view` picks the capture command).
 * @returns {string}
 */
function normalizeCommandName(name, params) {
  if (name === LEGACY_SCREENSHOT && params.view === SCENE_VIEW) return CAPTURE_SCENE_VIEW;
  if (hasOwn(LEGACY_COMMAND_NAMES, name)) return LEGACY_COMMAND_NAMES[name];
  const isLegacyToolkitName = name.startsWith(LEGACY_TOOLKIT_PREFIX) && name.length > LEGACY_TOOLKIT_PREFIX.length;
  if (isLegacyToolkitName) return `${TOOLKIT_GROUP} ${name.slice(LEGACY_TOOLKIT_PREFIX.length)}`;
  return name;
}

/**
 * A copy of a legacy `screenshot`'s parameters without `view`, which only chose the 1.x command.
 * @param {CommandParams} params
 * @returns {CommandParams}
 */
function withoutView(params) {
  const rest = { ...params };
  delete rest.view;
  return rest;
}

/**
 * A copy of a command's parameters with every legacy name renamed: the command's own table, then the universal
 * renames, then the millisecond rule.
 * @param {string} commandName - The 1.x command name.
 * @param {CommandParams} params - The parameters as sent.
 * @returns {CommandParams}
 */
function normalizeParameters(commandName, params) {
  const normalized = { ...params };
  if (hasOwn(LEGACY_PARAMETER_NAMES, commandName)) renameKeys(normalized, LEGACY_PARAMETER_NAMES[commandName]);
  renameKeys(normalized, UNIVERSAL_PARAMETER_NAMES);
  convertMilliseconds(normalized);
  return normalized;
}

/**
 * Renames keys in place. When the new key is already given, the explicit new key wins and the old one is dropped.
 * @param {CommandParams} params - A copy the caller owns.
 * @param {Readonly<Record<string, string>>} renames - Old key → new key.
 */
function renameKeys(params, renames) {
  for (const [oldKey, newKey] of Object.entries(renames)) {
    if (!hasOwn(params, oldKey)) continue;
    if (!hasOwn(params, newKey)) params[newKey] = params[oldKey];
    delete params[oldKey];
  }
}

/**
 * Turns millisecond parameters into whole seconds (rounded up) in place. An explicit seconds value wins, and the
 * millisecond key is dropped either way; a value that is not a finite number is left as sent, for the command to
 * reject.
 * @param {CommandParams} params - A copy the caller owns.
 */
function convertMilliseconds(params) {
  for (const [millisecondKey, secondsKey] of Object.entries(MILLISECOND_PARAMETERS)) {
    if (!hasOwn(params, millisecondKey)) continue;
    const milliseconds = params[millisecondKey];
    const isMilliseconds = typeof milliseconds === 'number' && Number.isFinite(milliseconds);
    if (!isMilliseconds) continue;
    if (!hasOwn(params, secondsKey)) params[secondsKey] = Math.ceil(milliseconds / MILLISECONDS_PER_SECOND);
    delete params[millisecondKey];
  }
}

/**
 * A batch's parameters with each inner operation normalised (`commands` has already become `operations`).
 * @param {CommandParams} params - The batch's translated parameters.
 * @returns {CommandParams}
 */
function withNormalizedOperations(params) {
  if (!Array.isArray(params.operations)) return params;
  return { ...params, operations: params.operations.map(normalizeBatchEntry) };
}

/**
 * One batch entry in its 1.x shape `{ id?, command, params }`: a legacy `name` becomes `command`, and the inner
 * command's name and parameters are normalised without descending into a nested batch. An entry with no command
 * name is copied as sent, for the classifier to refuse.
 * @param {unknown} entry - One entry of the batch's list.
 * @returns {unknown}
 */
function normalizeBatchEntry(entry) {
  if (!isPlainObject(entry)) return entry;
  const hasCommand = typeof entry.command === 'string';
  const innerName = hasCommand ? entry.command : entry.name;
  if (typeof innerName !== 'string') return { ...entry };
  const inner = normalizeCommand(innerName, entry.params, false);
  /** @type {CommandParams} */
  const normalizedEntry = { ...entry, command: inner.name };
  if (!hasCommand) delete normalizedEntry.name;
  if (isPlainObject(entry.params)) normalizedEntry.params = inner.params;
  return normalizedEntry;
}

/**
 * Whether a record has its own key — never one inherited from `Object.prototype` (`constructor`, `__proto__`).
 * @param {object} record
 * @param {string} key
 * @returns {boolean}
 */
function hasOwn(record, key) {
  return Object.prototype.hasOwnProperty.call(record, key);
}

/**
 * Whether a value is a plain JSON object (not an array, null or class instance).
 * @param {unknown} value
 * @returns {value is CommandParams}
 */
function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

module.exports = {
  LEGACY_COMMAND_NAMES,
  LEGACY_TOOLKIT_PREFIX,
  TOOLKIT_GROUP,
  LEGACY_PARAMETER_NAMES,
  UNIVERSAL_PARAMETER_NAMES,
  MILLISECOND_PARAMETERS,
  BATCH_COMMAND,
  SCRIPT_COMMAND_NAMES,
  CONSENT_COMMAND_NAMES,
  DESTRUCTIVE_VERB_PREFIXES,
  ALLOWED_COMMAND_NAMES,
  LONG_COMMAND_NAMES,
  COMMAND_MESSAGES,
  GROUPED_COMMAND_NAME,
  LEGACY_FLAT_COMMAND_NAME,
  MAX_COMMAND_NAME_CHARS,
  isUnityCommandName,
  splitCommandName,
  normalizeUnityCommand,
};
