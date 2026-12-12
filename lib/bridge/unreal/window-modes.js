'use strict';

/**
 * The Unreal Editor window modes the bridge may use, as proven live by headless-unreal-control T1 (plan D2).
 *
 * Proof on macOS (UE 5.9, AgentDemo): the editor spawned with `-RenderOffScreen` opened no window at all
 * (System Events counted 0 windows, the screen showed none), served MCP with more than 2,000 tools, and returned a
 * 640 × 360 `SceneCaptureToolset.SceneCaptureToolset.Capture` of `Lvl_Start` that shows the level. On SIGTERM the
 * engine shut down within seconds (MCP port released, log closed), but the process then spun in its static teardown
 * (`FShaderSymbolExport` map destructors) for over 90 s and had to be killed; the windowed `open` launch did the same,
 * so a stop must keep its kill fallback. `open -g -j -n -a` failed the window check: its editor created a window
 * ("AgentDemo - Unreal Editor"), merely with the app hidden.
 *
 * Nothing else in the helper guesses these values; a platform that is not listed here is unsupported.
 */

/** How the hidden editor is launched, as proven live by headless-unreal-control T1 (D2). */
const HIDDEN_EDITOR_RECIPE = Object.freeze({
  /** Node platform names where the recipe was proven; empty when no recipe passed. */
  platforms: Object.freeze(['darwin']),
  /** 'spawn' adds extraArguments to the normal launch; 'macos-open-hidden' launches through `open -g -j -n -a`. */
  launcher: 'spawn',
  /** Engine switches added to the MCP launch for a hidden window. */
  extraArguments: Object.freeze(['-RenderOffScreen']),
});

/**
 * The editor tool that saves changed levels before a window switch, and its arguments. The UE 5.9 MCP server lists
 * no tool that saves every dirty package, so this is the plan's fallback: it saves the current level together with
 * its unsaved external (One File Per Actor) packages, and takes no arguments.
 */
const LEVEL_SAVE_TOOL = Object.freeze({ name: 'EditorToolset.LevelToolset.SaveCurrentLevel', arguments: Object.freeze({}) });

/**
 * True when the hidden editor was proven on this platform.
 * @param {NodeJS.Platform} platform - A Node platform name, such as `process.platform`.
 * @returns {boolean}
 */
function isHiddenEditorSupported(platform) {
  return HIDDEN_EDITOR_RECIPE.platforms.includes(platform);
}

module.exports = { HIDDEN_EDITOR_RECIPE, LEVEL_SAVE_TOOL, isHiddenEditorSupported };
