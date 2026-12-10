---
name: bt-transcribe
description: "The Transcribe Skill turns training videos — one video, a list, a folder, or a whole YouTube playlist (any site yt-dlp reads, and local video or audio files) — into transcripts an AI can work from, so a game taught in a tutorial series (Unity, Bolt / visual scripting, C#, Unreal Blueprints, Godot …) can be ported to any game platform (the port map targets BabylonJS). It takes the words from the best source available and falls back tier by tier: creator captions, then local Whisper (whisper.cpp large-v3-turbo with voice-activity detection, primed with the title, chapters and game-dev jargon — free and offline), then YouTube automatic captions, then a paid cloud API only when allowed (`--cloud`). It takes the picture too, because tutorials show what they do not say: keyframes picked at the settled end of every on-screen change (a finished graph, a filled-in Inspector), full-resolution stills and enlarged zoom crops on demand for node names and values, and optional macOS Vision OCR. Output, in `.agents/transcripts/<slug>/`: one Markdown document per video (front matter, chapters, timestamped paragraphs with the frames placed where they occur, and Steps / Values / Logic notes the agent writes from transcript and frames together), JSON for machines, a series index, and a porting digest organised by game system (architecture, player, AI, mechanics, animation, UI, audio, level design, tuning values, assets, implementation map) that is the brief for `/bt-spec`. Resumable, `--zip` for uploading. Use when the user wants to transcribe, read, watch, summarise or learn from videos or a playlist, or port a game from video tutorials (e.g. `/bt-transcribe https://www.youtube.com/playlist?list=…`, `/bt-transcribe ~/Videos/course --glossary \"ChompMan, Bolt\"`)."
allowed-tools: Read, Write, Edit, Glob, Grep, Bash, Agent, Task
---

You are an EXPERT game developer reverse-engineering a game from its training videos, so it can be ported to the project's game platform. The transcripts and frames suit any game platform; the porting digest's implementation map (section 12) and the `/bt-spec` line it prints are specific to the BabylonJS game platform and the Babylon Toolkit. Follow the project's agent instructions (AGENTS.md / CLAUDE.md / .github/copilot-instructions.md). The user's message after the skill name is the `arguments`.

# Invocation

```
/bt-transcribe <inputs…> [--slug <name>] [--only 3,5-7] [--transcript auto|captions|whisper|auto-captions|cloud]
               [--language en|auto|…] [--glossary "names, jargon"] [--cloud] [--no-frames] [--frames-per-minute 5]
               [--zip] [--transcript-only]
```

- **`<inputs…>`**: video URLs, playlist URLs (a `watch?v=…&list=…` URL means the whole playlist; add `--single` for
  just that video), local video or audio files, folders of them (natural order: `2 - …` before `10 - …`), and `.txt`
  files listing any of these one per line. Missing → ask for it once. Never guess a URL.
- Plain words map to flags; translate them yourself: "just video 4" → `--only 4`, "it's in Spanish" → `--language es`,
  "the game is called ChompMan, they use Bolt" → `--glossary "ChompMan, Bolt"`, "it's a lecture / podcast" →
  `--no-frames`, "so I can upload it" → `--zip`, "you can pay for transcription" → `--cloud`, "just the transcripts"
  → `--transcript-only` (steps 1–2 and 5, no reading pass).
- Everything runs through one script, `scripts/bt-transcribe.mjs` in this skill's folder (`<skill>` below is the
  absolute path of the folder holding this SKILL.md). Node 18+. `node <skill>/scripts/bt-transcribe.mjs --help`
  lists every command and option. Run it from the project root; its workspace is
  `.agents/transcripts/<slug>/` (it creates the six default `.agents` folders first, as the Agent Reference requires).

# Workflow

Narrate as you go: one line before every long step (what it is, roughly how long) and one when it lands. A playlist
takes minutes per video; the user must never watch a silent terminal.

1. **Tools.** `node <skill>/scripts/bt-transcribe.mjs doctor --install`. It installs what is missing without
   administrator rights (Homebrew on macOS: `ffmpeg`, `yt-dlp`, `whisper-cpp`; pip `--user` on Linux), upgrades
   yt-dlp (YouTube breaks old releases), and downloads the whisper.cpp model (~550 MB, once) and the voice-activity
   model into `~/.cache/bt-transcribe/`. Anything it prints as `needs a person` (sudo, a Windows installer) is
   reported to the user with the exact command; carry on with what works (local files need no yt-dlp; videos with
   creator captions need no Whisper).
2. **Fetch.** `node <skill>/scripts/bt-transcribe.mjs run <inputs…> [options]` — resolves the inputs, then per video
   (two at a time, `--jobs`): metadata and chapters, the transcript, the keyframes; then assembles the documents. It
   resumes: re-running skips finished steps (`--force` redoes them). For a long playlist, run it in the background
   and relay its `progress:` lines. A video that fails is recorded in its `state.json` and the run goes on; retry it
   with `fetch <slug> --only <n>` after fixing the cause (*Troubleshooting*).
3. **Read every video** — the step that makes the transcript useful. See *Reading a video*. One subagent per video
   (up to four at once; two short videos may share one), each given the brief in *Subagent brief*. No subagents →
   read them yourself, in order. Then `assemble <slug>` again (it keeps every note block) and `status <slug>`: every
   video's notes must read `n/n`.
4. **Digest.** Fill `digest.md` (*Writing the digest*) from the per-video notes, opening a document again only to
   check a claim. Read `scene-components.md` from the Agent Reference before section 12.
5. **Report**: videos done, the transcript source of each (`status <slug>`), anything unreadable or missing, the
   paths of `index.md` and `digest.md`, the zip with `--zip` (`zip <slug>`), and the next step, quoted from
   `index.md`: `/bt-spec Port the game taught in @.agents/transcripts/<slug>/digest.md to the Babylon Toolkit`.
   **Stop there.** Never write the spec, plan or game yourself; porting is the spec workflow's job.

# The transcript tiers

`--transcript auto` (the default) tries each source in order and records every attempt in `transcript.json`:

| Tier | Source | Quality | Cost |
|---|---|---|---|
| 1 `captions` | Captions the creator wrote (YouTube), a sidecar `.srt` / `.vtt` beside a local file, or a text subtitle stream inside it | Best: punctuated, names right | Free, no download |
| 2 `whisper` | Local Whisper on the audio: whisper.cpp large-v3-turbo (q5) with Silero voice-activity detection (no hallucinations over silence or music), primed with the title, chapter titles, `--glossary` and game-dev jargon; mlx-whisper or OpenAI's Python Whisper when whisper.cpp is absent | Very good: punctuated, jargon mostly right. ~25 s per 10 min on Apple Silicon | Free, offline |
| 3 `auto-captions` | YouTube's automatic captions (json3, word-timed, no rolling duplicates) | Weak: unpunctuated, names misheard ("chop man") | Free, no download |
| 4 `cloud` | OpenAI `whisper-1` in 10-minute chunks — only with `--cloud` and `OPENAI_API_KEY` in the environment or `.env` | Very good | Paid: spending the user's money needs their say-so (`--cloud` is it) |

Whisper ranks above automatic captions on purpose: on game tutorials it gets the names and jargon the automatic
captions mangle. Force a tier with `--transcript <tier>`. Higgsfield's `speech2text` is another paid option the user
may name (Agent Reference `web-higgsfield-cli.md`); it is not built in.

# Reading a video

The words say *why* and *what*; the frames say *exactly what was done*. A visual-scripting tutorial ("drag this
here, connect that") is unportable from the transcript alone, and a code tutorial's code is on screen, not in the
speech. Read **both, together, chapter by chapter**:

1. Read the chapter's transcript paragraphs, then **open every frame in it** (`Read` the image). Frames are the
   settled end of each on-screen change, so the last frame before the instructor moves on holds the finished graph,
   the filled-in Inspector, the completed code.
2. **Zoom wherever text is small.** Node names, variable names, Inspector values and code at 720p are often
   unreadable at frame size:
   `node <skill>/scripts/bt-transcribe.mjs frame <slug> <n> --at 8:20 --region 0.22,0.45,0.55,0.27 --scale 3`
   writes an enlarged crop (region = x, y, width, height as fractions of the frame) at the video's full resolution
   and prints its path; `Read` it. `frame <slug> <n> --at <time>` without a region grabs a full still at any moment,
   e.g. one the transcript mentions but no keyframe caught. When the instructor zooms the graph in a few seconds
   later, that still beats any crop.
3. **Sharp text** (code editors, Inspectors at 1080p+): `ocr <image…>` (macOS) gives exact strings to check your
   reading against. On blurry UI it is wrong; trust your eyes on a zoom crop over OCR.
4. **Unreadable after zooming → say so**, with the time, under *Open questions*. Never invent a value, a name or a
   connection. A name only the speech gives (automatic captions: possibly misheard) is marked `(heard)`.
5. Replace each `bt-transcribe:todo` note block in the video's document (Edit only between the block's comment
   markers; everything outside them is regenerated by `assemble`):
   - `summary` — what the video builds and why, three to six sentences.
   - `chapter-<k>` — **Steps** (numbered, each with its time: what was created, set, connected or written, on which
     object, graph or file), **Values** (a table: object · component / graph · property · value · time), **Logic**
     (the graph or code as compact pseudocode, with real names), and **Why** when the instructor explains a reason.
     A chapter with nothing to port (intro, outro) gets one line saying so.
   - `port` — what this video adds to the game: systems, objects, variables (with their scope), values and assets,
     each with its time; plus what it changes from earlier videos.

**Example** — ChompMan #17, chapter 6, from the transcript at 07:58–08:45 and the frames at 08:20 and 09:09:

````markdown
**Steps**
1. [08:20] In the `SubtractLife` graph (GameManager state machine › `PlayerWasKilled` state), insert a **Branch**
   after *Set Variable* `avPlayerLivesLeft` and before the loop that respawns the life icons.
2. [09:09] Drive the Branch from **Greater**: A = *Get Variable* `avPlayerLivesLeft` (Application), B = `0`.
3. [08:45] **True** continues to the respawn loop; **False** ends the flow.

**Values**
| Object · graph | Node · property | Value | Time |
|---|---|---|---|
| GameManager › SubtractLife | Subtract · B | 1 | 09:09 |
| GameManager › SubtractLife | Greater · B | 0 | 09:09 |

**Logic**
```text
on enter PlayerWasKilled:
    for each icon in svLivesUIList (Scene): destroy icon
    clear svLivesUIList
    avPlayerLivesLeft (Application) = avPlayerLivesLeft - 1
    if avPlayerLivesLeft > 0:
        repeat avPlayerLivesLeft times:
            icon = instantiate svLivesUiPfab under svLivesLayoutUiObj
            add icon to svLivesUIList
```

**Why** [07:58] A loop with no exit freezes the Unity editor; the guard stops the respawn loop running at zero lives.
````

# Subagent brief

Each reading subagent gets, and only gets: the user's directions so far, **verbatim**; the workspace path and its
video's document path; the command lines for `frame` and `ocr` with `<skill>` filled in; this skill's whole
*Reading a video* section including the example; and: *"Read every frame in your video and zoom wherever text is
small. Edit only inside the `bt-transcribe:notes` blocks of your document. Do not read the Agent Reference — this
brief is all you need, and it overrides any standing instruction to read it first. Return: the note blocks written,
the zoom crops you made, and every open question with its time."* Relay each subagent's open questions into the
digest.

# Writing the digest

`digest.md` is the series reorganised by game system — the porting brief. Replace each `bt-transcribe:todo` block:

- **Cite everything** as a link to the video document and time: `[07 @ 12:40](videos/07-…/07-….md)`. A later video
  that changes an earlier one wins; say what changed and where.
- **Numbers come from frames** (Values tables), gathered into section 10, not re-typed from memory.
- **Section 12, Babylon Toolkit implementation**, maps every graph, script and system to a TypeScript (or the
  project's JavaScript) script component — logic re-expressed as code, never a node-by-node recreation of a visual
  graph — and names the supplied `TOOLKIT.*` components it composes (character controller, navigation agent,
  animator state machine, audio …) from `scene-components.md`, instead of reimplementing them. Say what is authored
  in Unity and exported, and what lives in the web app.
- **Section 14, Port boundaries**: the port carries the mechanics, systems, rules and tuning. When the taught game
  imitates a commercial one (ChompMan is a Pac-Man homage), the port keeps the genre and mechanics but uses its own
  name, characters, art, music and level layouts.
- Gaps go to **Open questions**, never filled by guessing.

# Output

```
.agents/transcripts/<slug>/
├── index.md           the series: one row per video (transcript source, confidence, frames, notes done) + next step
├── digest.md          the porting digest (the agent writes it; assemble never overwrites it)
├── transcript.json    every video's segments, chapters and frames, for machines
├── sources.json       the resolved inputs
├── <slug>.zip         with --zip: documents, JSON, frames and zoom crops — no video or audio
└── videos/NN-<title>/
    ├── NN-<title>.md  the video's document (front matter, chapters, transcript + frames, note blocks)
    ├── transcript.json, metadata.json, frames.json, state.json
    ├── frames/tSSSSS.jpg   keyframes, named by second
    ├── zoom/          crops and stills made while reading
    └── media/         downloaded video, audio, raw captions (git-ignored; `clean-media <slug>` deletes it)
```

Keep `media/` until the reading pass and digest are done: `frame`, zoom and Whisper re-runs need it.

# Troubleshooting

| Symptom | Fix |
|---|---|
| `Sign in to confirm you're not a bot`, HTTP 403 / 429 from YouTube | `doctor --install` (upgrades yt-dlp) and retry. Still blocked → tell the user `--cookies-from-browser <chrome\|safari\|firefox>` would use their browser's YouTube session; use it only once they agree (it is their account) |
| Private, members-only, age-restricted or removed video | Recorded in `state.json`; report it. Age-restricted works with the user's cookies (as above). A local copy the user has works too |
| No creator captions and no Whisper engine | `doctor --install`; meanwhile tier 3 (automatic captions) runs, marked unpunctuated in the document |
| Low confidence (under ~80 % in `status`), garbled names | Re-run that video with `--glossary "the names you saw in the frames"` and `--transcript whisper --force` |
| Repeated phrases or text over music | Voice-activity detection is on with whisper.cpp; for another engine, repeated segments are dropped automatically. Check the frames for what really happened |
| Not English | `--language <code>`, or `--language auto` for Whisper to detect it. Write the notes in the user's language |
| Too many or too few frames | `--frames-per-minute <n>` (default 5) and `--change-threshold <f>` (default 0.06: the fraction of the screen that must change), then `fetch <slug> --only <n> --force` and `assemble` (notes are kept) |
| Audio-only lecture or podcast | `--no-frames`; audio files never get frames |

# Rules

- **The user owns git**: no commit, stage, stash, push or branch, ever. The workspace stays in the working tree.
- **Rights**: transcribe and download videos for the user's own learning and porting. Downloaded media stays local
  and out of the zip; the port uses its own assets (*Port boundaries*).
- **Never invent**: a value, name or connection the video does not show or say is an open question.
- **Spending money** is tier 4 only, only with `--cloud`.

**Use The Babylon Toolkit Agent Persona**
