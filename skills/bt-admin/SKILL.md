---
name: bt-admin
description: "The Babylon Toolkit Admin Skill is the one place to see and clean up everything the bt-* skills leave under a project's `.agents/` folder — feature specs, plans and dashboards (bt-spec / bt-plan / bt-execute), recons, profiles, gauntlets, optimize runs, prototypes and agent tests. It writes a master dashboard (`.agents/dashboard.html`) listing every piece of work with its kind, status, size, age and open follow-ups, and deletes what the user is done with — by name, kind, status or age — always shown as a dry run first and deleted only when the user confirms. `serve` runs the same dashboard on localhost with working Delete buttons. Use when the user wants to see, tidy, clean up, prune or delete old specs, plans, runs, recons, profiles, gauntlets, prototypes or anything else in `.agents/` (e.g. `/bt-admin`, `/bt-admin clean --status complete --older-than 30d`, `/bt-admin serve`)."
allowed-tools: Read, Glob, Bash
---

Show the user everything under the project's `.agents/` folder and delete what they are done with. Follow the project's agent instructions (AGENTS.md / CLAUDE.md / .github/copilot-instructions.md). The user's message after the skill name is the `arguments`.

```
/bt-admin                                   # refresh the dashboard and open it (a snapshot: copy clean commands from it)
/bt-admin serve                             # the live dashboard on localhost — Delete buttons work
/bt-admin list                              # the inventory as text, here in the chat
/bt-admin clean specs/kart-shadows recon/session-camera
/bt-admin clean --kind feature --status complete,incomplete --older-than 30d
/bt-admin clean --kind prototype,cache
/bt-admin clean --all                       # every item no guard protects
/bt-admin --project ~/Games/RacingGame      # any of the above, for another project, from anywhere
/bt-admin clean --kind prototype --project ~/Games/RacingGame
```

**Which project.** Without `--project`, bt-admin manages the nearest `.agents/` folder at or above the folder it runs in, so it works from the project root or from anywhere inside the project. `--project <folder>` points it at any project from anywhere: the project folder, a folder inside it, or its `.agents/` folder. The search never goes up into the home folder: `~/.agents/` holds another host's global skills, not a project's work. When no project is found, it says so and changes nothing.

Every step runs one script, `scripts/agents.mjs` in this skill's folder. `<skill>` below is the absolute path of the folder that holds this SKILL.md (for example `~/.claude/skills/bt-admin`). It needs Node 18+ and nothing else. **When the user names a project (`--project <folder>`, a path, or a project they pointed at earlier), add `--project <folder>` to every command below**; otherwise run it from the session's folder.

## What it manages

| Kind | Where | One item is | Status from |
|---|---|---|---|
| `feature` | `.agents/specs/<slug>/` (and older flat `<slug>_spec.md` / `_plan.md` files) | the feature's whole folder | its dashboard data (`specified` · `planned` · `in-progress` · `paused` · `complete` · `incomplete`) |
| `recon` | `.agents/recon/` | `<slug>_recon.md` + `<slug>_guide.md` + `<slug>_recon/` together | always `done` |
| `profile` | `.agents/profile/<slug>/` | the profile's whole folder (its recons included) | `data/progress.js` (`running` · `done` · `stopped` · `failed`) |
| `gauntlet` | `.agents/gauntlet/<name>/` | the job's whole workspace | `progress.md` (`parked`, or `done` when every part passed) |
| `optimize` | `.agents/optimize/<Scene>/` | one source or working copy's reports | `done` |
| `cache` | `.agents/optimize/.qa-tools/` | bt-optimize's QA tools (copied in again on its next run) | `done` |
| `prototype` | `.agents/prototypes/<NN-slug>/`, `_directions.md` | one prototype, or the batch's directions | `done` |
| `tests` | `.agents/tests/` | every agent test outside a plan | `done` |

Anything else under `.agents/` is **not managed**: it is listed (`.agents/skills/` and `AGENTS.md` are another host's skill install) and never deleted. The folders that hold the work (`specs/`, `recon/` …) are never deleted either, only what is inside them, and the default ones keep their `.gitkeep`. Only `.agents/` is touched: an optimized Unity scene, a build or source code is never part of an item.

**Guards.** An item is *guarded* while it is running or was changed in the last 30 minutes, while a feature still has **open follow-ups** (they would be lost — spec them first, or accept losing them), and for bt-optimize's `exporter-settings-undo.txt` (it restores the exporter settings bt-optimize changed). A filter never picks a guarded item; naming it with `--force` does.

## Steps

**Dashboard (no arguments, or `dashboard`).** Run `node <skill>/scripts/agents.mjs dashboard --open`. It writes `.agents/dashboard.html` and its data `.agents/dashboard.js` — a snapshot; running `/bt-admin` again refreshes it — and opens it. Reply with the page path, the totals and the three largest or oldest items worth cleaning, in a few lines. When there is no `.agents/` folder, say so; create nothing.

**Live dashboard (`serve`).** Start `node <skill>/scripts/agents.mjs serve --open` in the background (it stops itself after 4 hours; `--port`, `--max-hours` change that) and give the user the `http://127.0.0.1:…/` address it prints. Every Delete on that page asks the user to confirm in the browser, so the user is the one deciding; nothing more to confirm in chat. Stop the server when the user says they are done.

**List (`list`, `scan`).** Run `node <skill>/scripts/agents.mjs scan` and show its output.

**Clean (`clean …`).** Deleting the user's work is a destructive act: the user confirms before anything is deleted.
1. Run `node <skill>/scripts/agents.mjs clean <the user's ids and flags>` without `--yes`. It deletes nothing and prints every item it would delete, every item it skips and why, the space it would free and the command that deletes them.
2. Show that plan to the user and ask **one** question: delete these? List the skipped guarded items with their reason, so the user can name one with `--force` if they mean it. Skip the question only when the user's own message already says `--yes` (or "without asking").
3. On a yes, run the same command with `--yes`. Report what was deleted and the space freed, and remind the user that tracked files come back with `git checkout` until they commit the deletion. If `.agents/dashboard.html` exists, the helper has already refreshed it.

Words the user may use map onto the flags: "finished" or "done" features → `--kind feature --status complete,incomplete`; "old" → `--older-than 30d` unless they give an age; "the prototypes I didn't pick" → name the prototype ids they did not pick.

## Rules

- **Only the user decides what is deleted.** bt-admin deletes nothing without the user's confirmation, and no other skill — and no agent on its own initiative — cleans up `.agents/`: they leave their work where they wrote it.
- **Never move, rename or reorganise** work under `.agents/`; the choices are keep or delete.
- **Never touch git.** No staging, commits or branches; a deletion stays in the working tree until the user commits it.
- **Never delete what is not managed**, and never outside `.agents/`. The helper refuses both; never work around it with `rm`.
