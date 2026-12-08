# {{seriesTitle}} — Porting Digest

> Source: {{seriesUrl}} · {{videoCount}} videos · {{totalDuration}} · transcribed {{date}} by bt-transcribe
>
> The whole series reorganised by game system, ready to port to the Babylon Toolkit. Every claim cites the video and
> time it came from as a link, e.g. `[07 @ 12:40](videos/07-…/07-….md)`. Values come from frames and zoom crops, not
> guesses; anything the videos never showed clearly goes under **Open questions**, never invented.
> Hand it to the spec workflow: `/bt-spec Port the game taught in @<this file> to the Babylon Toolkit`.

## 1. Game overview

<!-- bt-transcribe:notes:digest-overview -->
> {{todo}} — what the game is, the core loop, how a round starts, is won and is lost, and the order the series builds it in.
<!-- /bt-transcribe:notes:digest-overview -->

## 2. Game architecture

<!-- bt-transcribe:notes:digest-architecture -->
> {{todo}} — scenes, manager objects, game systems and state machines, and how they talk to each other (variables, events, messages). A short tree or diagram of the objects that own logic.
<!-- /bt-transcribe:notes:digest-architecture -->

## 3. Player controller

<!-- bt-transcribe:notes:digest-player -->
> {{todo}} — movement, input (keys, gamepad, touch), navigation rules, camera, collisions, death and respawn.
<!-- /bt-transcribe:notes:digest-player -->

## 4. Enemy and NPC AI

<!-- bt-transcribe:notes:digest-ai -->
> {{todo}} — every enemy type and variant: its state machine (states, transitions and their conditions), targeting and pathing, speeds and timers per state, spawning and respawning.
<!-- /bt-transcribe:notes:digest-ai -->

## 5. Game mechanics

<!-- bt-transcribe:notes:digest-mechanics -->
> {{todo}} — pickups, power-ups, scoring, lives, timers, level progression, bonus items, teleports: each rule with its numbers.
<!-- /bt-transcribe:notes:digest-mechanics -->

## 6. Animation

<!-- bt-transcribe:notes:digest-animation -->
> {{todo}} — character animation and transitions, blend shapes, material and colour changes, effects, and what triggers each.
<!-- /bt-transcribe:notes:digest-animation -->

## 7. User interface

<!-- bt-transcribe:notes:digest-ui -->
> {{todo}} — menus, HUD, pause, game-over and level screens: each element, what it shows and when, and the navigation between screens.
<!-- /bt-transcribe:notes:digest-ui -->

## 8. Audio

<!-- bt-transcribe:notes:digest-audio -->
> {{todo}} — music and sound effects, and the event that plays, loops or stops each.
<!-- /bt-transcribe:notes:digest-audio -->

## 9. Level design

<!-- bt-transcribe:notes:digest-level -->
> {{todo}} — layout, spawn points, triggers and zones, teleports, lighting, camera framing; how levels differ from each other.
<!-- /bt-transcribe:notes:digest-level -->

## 10. Tuning values

<!-- bt-transcribe:notes:digest-values -->
> {{todo}} — one table of every number the videos set: | Value | Object · component · property | Setting | Source |.
<!-- /bt-transcribe:notes:digest-values -->

## 11. Assets

<!-- bt-transcribe:notes:digest-assets -->
> {{todo}} — models, textures, materials, sounds, fonts and project files the series uses, where they come from (links in the video descriptions), and which the port must replace with its own.
<!-- /bt-transcribe:notes:digest-assets -->

## 12. Babylon Toolkit implementation

<!-- bt-transcribe:notes:digest-babylon -->
> {{todo}} — the port map. One row per graph, script or system: | Source (graph / script, video @ time) | Babylon Toolkit script component (TypeScript class) | TOOLKIT components it composes | Authored in Unity or in the web app | Notes |. Visual-scripting graphs become TypeScript script components that implement their logic, never a node-by-node recreation of the graph. Name the supplied `TOOLKIT.*` components to compose (scene-components.md) instead of reimplementing them.
<!-- /bt-transcribe:notes:digest-babylon -->

## 13. Open questions

<!-- bt-transcribe:notes:digest-questions -->
> {{todo}} — everything the videos did not show clearly (an unreadable value, an off-screen graph, a step skipped between videos), each with where it should have been.
<!-- /bt-transcribe:notes:digest-questions -->

## 14. Port boundaries

<!-- bt-transcribe:notes:digest-boundaries -->
> {{todo}} — what is ported (mechanics, systems, rules, tuning) and what the port makes its own. When the taught game imitates a commercial game, the port keeps the genre and mechanics but uses its own name, characters, art, music and level layouts.
<!-- /bt-transcribe:notes:digest-boundaries -->
