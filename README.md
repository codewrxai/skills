CODEWRX: Bolt Desktop Agent (3.3.1)

The bolt desktop agent is the companion of the codewrx.ai 3D App Builder: the multi-platform `bt-*` skills, the local Agent Reference, the `codewrx` CLI console and the Unity / Blender bridge. It owns the entire pipeline end to end — frontend and UI design, gameplay code, shaders, generated art and audio, 3D models in headless Blender, whole game levels and prefabs in a terminal-driven Unity or Unreal Editor, the web build, the dev server, and visual QA by screenshotting both editor and the running browser.

It is multi-platform: it builds web games on four game platforms — BabylonJS (the default, with the Babylon Toolkit runtime and its Unity exporter), Phaser, ThreeJS, Unreal Engine WASM and Unity WebGL (WASM). Universal [Agent Skills](https://agentskills.io): the `bt-` prefix stands for bolt.diy, the custom harness codewrx.ai is built on, and where a skill or one of its modes is specific to one game platform, its description says so.
Each `SKILL.md` follows the open standard, so the **same file works unchanged** in Claude Code, Codex CLI, and GitHub Copilot.

## Install

```bash
npm install -g @codewrx/bolt-desktop-agent
```

or, without installing anything globally:

```bash
npx @codewrx/bolt-desktop-agent install
```

That installs **every skill** into every skills directory and the **Agent Persona** into every
global instruction file, on macOS, Linux and Windows, and downloads the **Agent Reference** with
all its sub-documents into `~/.claude/toolkit/reference/` (see *The local Agent Reference* below).
Codex targets also enable outbound network access in their workspace-write configuration.
Restart your agent session to pick up the skills, instructions and configuration.

### Commands

| Command | What it does |
|---------|--------------|
| `codewrx install` | Install skills + persona into every target (the default) |
| `codewrx update` | Fetch the newest release from npm, reinstall it, and prune dropped skills |
| `codewrx uninstall` | Remove what it installed — and nothing else |
| `codewrx doctor` | Verify the install; prints `INSTALL OK` or lists what is missing, then which Unity Editors (and whether they build for the web), Unreal Engines and Blender this computer has |
| `codewrx targets` | Show every target and the paths it writes to |
| `codewrx bridge` | Connect this computer to the App Builder so it can drive Unity, Unreal and Blender |
| `codewrx blender` | The Blender the bridge uses (5.3 or newer): `status`, `install`, `update`, `remove` |
| `codewrx diskinfo` | Show where your disk space is going — read-only, macOS, Windows and Linux |
| `codewrx kill` | Free a port or range of ports, stop processes by id, or list listening ports — macOS, Windows and Linux |
| `codewrx deploy` | Upload a folder to a website, on Amazon S3 (with CloudFront) or an FTP server; only new and changed files are sent |

| Option | Effect |
|--------|--------|
| `--project` | Install into the current directory instead of your home directory |
| `--targets claude,agents` | Restrict to specific targets |
| `--legacy-codex` | Also write `~/.codex/skills` for pre-`.agents` Codex builds |
| `--no-persona` | Install skills only; leave instruction files alone |
| `--persona-only` | Install/refresh the Agent Persona only; do not copy skills |
| `--no-self-update` | `update` only: reinstall the bundled files; do not fetch npm |
| `--no-reference` | Do not download the Agent Reference; agents read it from GitHub |
| `--reference-from <dir>` | Install the Agent Reference from a local checkout instead of GitHub (offline, or to try unpublished Reference edits) |
| `--dry-run` | Print what would happen and change nothing |
| `--json` | Machine-readable output |

### The local Agent Reference

Agents read the [Agent Reference](https://github.com/codewrxai/agent), and the project's game-platform document it routes to, before any work.
`codewrx install` and `codewrx update` download it — `reference.md`, every sub-document, the training
examples and the 2.7 MB API declarations — into `~/.claude/toolkit/reference/`, beside the Unity helper
scripts the Reference keeps in `~/.claude/toolkit/` (a `--project` install uses `.claude/toolkit/reference/`
in the project). Every link into the Reference repo is rewritten to the local file — in the copy and in the
installed skills — and the Reference's `curl … -o ~/.claude/toolkit/…` download commands become `cp`
from the copy, so agents read files instead of fetching pages:

- **Faster and more reliable** — no network round trip per document, and no failed fetch stopping a run.
- **Fewer tokens** — an agent searches a large document and reads only the section it needs, where a
  fetch is all or nothing (`unity-exporter-cli.md` and `unity-authoring-recipes.md` are about 30k tokens
  each); and nothing reaches it summarized or cut short.
- **The same in every agent** — Claude Code, Codex, Copilot, Gemini CLI and Antigravity all read files.
- **In step with the skills** — the copy is the one the installed skills were written against.

The copy comes from GitHub at install time, not from the npm package, so a Reference edit reaches agents
with `codewrx update` — no npm release needed. If the download fails, an existing copy is kept; with no
copy at all, the skills and persona keep the GitHub addresses and agents read the Reference from there.
The persona names the local folder and keeps GitHub as the fallback for any file that is missing.
Claude Code asks before reading outside the project, so a global install adds one read-only rule —
`Read(~/.claude/toolkit/reference/**)` — to `~/.claude/settings.json` (uninstall removes it, and only if
the installer added it). A global Claude Code install also trusts the toolkit's Unity bridge commands with
two rules, so they run without a prompt and are not refused as a "deploy" in auto mode:
`Bash(unity command bt *)` covers the Unity Pipeline 1.x `bt` command group (`bt status`, `bt build_project`,
`bt export_level`, `bt devserver_start` and the rest), and `Bash(unity command bt_*)` is a transition rule for
toolkit builds on Pipeline 0.x, which still register the flat `bt_<name>` commands — it goes away one release after
the toolkit ships the `bt` group. `codewrx update` adds whichever rule is missing, so an older install gains the new
one, and uninstall removes both the same way. It also adds a Claude Code `PreToolUse` hook on `Bash` that blocks a `sleep N` of 3 seconds
or more — inside `until` / `while` loops too — and points the agent at the Agent Reference's `wait.mjs`, which waits
for a port, URL, file, log line or command output instead; uninstall removes only that hook. `codewrx doctor` checks that every local link resolves and says when GitHub has a
newer Reference.

### Disk usage report

```bash
codewrx diskinfo                 # print the report and save Desktop/disk-report-YYYY-MM-DD-HHMM.txt
codewrx diskinfo --no-save       # print only
codewrx diskinfo --folder ~/Documents/Repos   # scan just this folder
codewrx diskinfo --out report.txt
codewrx diskinfo --json          # machine-readable
```

One read-only pass over your home folder and the main system folders (`/Applications`, `/Library`,
`/usr/local` … on macOS; `Program Files`, `ProgramData` on Windows). It reports the volumes, the
largest folders, known space hogs (Unity editors and caches, Xcode DerivedData and simulators,
npm / Yarn / pnpm / pip / NuGet caches, Docker and WSL disks, VS Code's C++ cache, Steam, backups,
Trash / Recycle Bin), every `node_modules`, the Unity `Library/` and Unreal `Intermediate/` folders
that rebuild themselves, the largest files, and suggested cleanup commands. Nothing is deleted or run.

`--folder <dir>` scans that one folder instead (`~` and relative paths work): its largest items,
the known space hogs, `node_modules`, Unity / Unreal projects and big files inside it — nothing
outside it is walked.

### Freeing ports

```bash
codewrx kill --port 4444              # stop whatever is listening on port 4444
codewrx kill --port 4444 8888         # several ports (or 4444,8888)
codewrx kill --port 8000-8010         # an inclusive range
codewrx kill --pid 51234              # stop a process by id (or 51234,51240)
codewrx kill --list                   # every listening port with its process id and name
codewrx kill --list 3000-3999         # just these ports; stops nothing
codewrx kill --list --pid 51234       # the ports that process listens on
codewrx kill --port 4444 --force      # skip the polite request and force-kill at once
codewrx kill --pid 51234 --force      # the same for a process id (-9 works too)
```

Exactly one of `--port`, `--pid` or `--list` says what the values are, so a bare
number is never guessed to be a port or a process id.

Use it when a dev server is still holding its port and you need to restart it. With
`--port`, only processes *listening* on a port are matched, so a browser tab connected to your dev
server is left alone. On macOS and Linux each process gets SIGTERM, then SIGKILL if
it is still running after 3 seconds. On Windows the process and its children are
force-killed with `taskkill /T /F`. Afterwards the ports are checked again, and any
process a watcher (nodemon, pm2 …) has already restarted is reported. Ports are found
with `lsof` on macOS, `ss` (or `lsof`) on Linux, and `netstat` on Windows. A process
owned by another user needs `sudo`. codewrx will not stop itself, the system init
process, or the Windows System process.

### Deploying to S3 or FTP

`codewrx deploy` uploads a folder to your website: a web build such as `dist`, a Unity export, or a
Unity Web or Unreal build. You always say where it goes, `aws` (Amazon S3) or `ftp`.

```bash
# Amazon S3, with everything on the command line
codewrx deploy aws --folder ./dist --bucket my-bucket --region us-east-1 \
                   --remote-path mygame --cloudfront E1234567890 --host https://www.example.com

# An FTP server
codewrx deploy ftp --folder ./dist --address ftp://ftp.example.com/public_html/mygame \
                   --username me --host https://www.example.com/mygame

codewrx deploy aws --target "Production"                  # every value from deploy.json
codewrx deploy ftp --target "Production" --folder ./dist  # deploy.json, with one value replaced
codewrx deploy aws --target "Production" --dry-run        # only show what would happen
codewrx deploy aws --target "Production" --yes            # for scripts: do not ask
```

**Your first deploy**

1. Run your deploy command with `--dry-run`. The first time, it asks for your AWS keys or your FTP login, and saves
   them for that bucket or FTP address. Then it lists every file it would upload, and uploads nothing.
2. Run it again without `--dry-run`. It shows the plan and asks `Deploy now? (y/N)`; only `y` starts the upload.

Without a terminal, for example on a build server, nobody can answer a question. The command then
stops before it uploads anything, unless the login is known and you add `--yes`.

**Other commands**

```bash
codewrx deploy targets                             # list the targets in deploy.json
codewrx deploy login aws                           # replace the AWS keys saved for the target's bucket
codewrx deploy login aws --profile client-b        # create or update a profile in ~/.aws/credentials
codewrx deploy login ftp                           # replace the login saved for the target's FTP address
codewrx deploy logout aws                          # remove the keys of the target's bucket (or: logout ftp); --all removes all
codewrx deploy init                                # write a starter deploy.json
codewrx deploy manifest --folder ./export/scenes   # build content-manifest.json without Unity
codewrx deploy manifest --folder ./export/scenes --check   # only check it; exit code 1 when out of date
codewrx deploy invalidate --target "Production"    # refresh CloudFront without a deploy
codewrx deploy help aws                            # every option of one command
```

**Targets in `deploy.json`**

A target is a named set of values, so you do not have to type them each time. The file is the one the
Unity exporter uses. It is looked for in the current folder, then in `Assets/[Config]` of the Unity
project around it, or pass `--config <file>`. An option always wins over the target's value. With only
one target of a kind you can leave `--target` out. When you pass `--bucket` or `--address` without
`--target`, `deploy.json` is not used.

```json
{
  "aws": [
    {
      "deployType": "Production",
      "regionName": "us-east-1",
      "bucketName": "my-bucket",
      "remotePath": "mygame",
      "cloudFront": "E1234567890",
      "hostAddress": "https://www.example.com",
      "sourceFolder": "dist"
    }
  ],
  "ftp": [
    {
      "deploy": "Production",
      "address": "ftp://ftp.example.com/public_html/mygame",
      "host": "https://www.example.com/mygame",
      "secure": true,
      "binary": true,
      "passive": true,
      "folder": "dist"
    }
  ]
}
```

| AWS option | `deploy.json` field | What it is |
|------------|---------------------|------------|
| `--target` | `deployType` | The target's name |
| `--bucket` | `bucketName` | The bucket's plain name (required) |
| `--region` | `regionName` | `us-east-1`, or the exporter's form `USEast1`. A region newer than this version's list is accepted with a warning |
| `--remote-path` | `remotePath` | Folder in the bucket; empty or `/` is the whole bucket |
| `--cloudfront` | `cloudFront` | ID of the CloudFront distribution to refresh after the upload |
| `--host` | `hostAddress` | Public address, used to show where the site is |
| `--folder` | `sourceFolder` | Local folder to upload |
| `--profile` | `profile` | Use the keys of this profile in `~/.aws/credentials` instead of a saved login |
| `--endpoint` | `endpoint` | Address of other storage that speaks the S3 protocol |
| `--cache-control` | `cacheControl` | How long browsers keep content files, e.g. `"public, max-age=3600"` |
| `--acl` | `acl` | Ready-made S3 permission for the files, e.g. `public-read` |
| `--no-invalidate` | `invalidate` (`false`) | Do not refresh CloudFront |

| FTP option | `deploy.json` field | What it is |
|------------|---------------------|------------|
| `--target` | `deploy` | The target's name |
| `--address` | `address` | `ftp://server[:port]/folder`, starting at the login folder (required); `ftp://server/%2Ffolder` starts at the server's root. Write `@` in a folder name as `%40` |
| `--host` | `host` | Public address of the deployed folder |
| `--folder` | `folder` | Local folder to upload |
| `--username` | `username` | Login name |
| `--secure` / `--no-secure` | `secure` | Encrypt with TLS (the default), or send everything unencrypted, the password too |
| `--binary` / `--ascii` | `binary` | Send files as they are (the default), or convert the line ends of text files |
| `--passive` / `--active` | `passive` | Who opens the data connection; passive (the default) works behind most routers |
| `--timeout` | `timeout` | Seconds to wait for a silent server (30). A deploy to a server that stopped answering ends after about three times this |
| `--allow-invalid-certificate` | `allowInvalidCertificate` | Accept a TLS certificate that cannot be checked |

SFTP is a different protocol and is not supported.

| Option for both | Effect |
|-----------------|--------|
| `--dry-run` | Show the plan with every file; change nothing, here or on the server. Only a login you type in is saved |
| `--yes` | Do not ask before the upload |
| `--force` | Upload every file, also the unchanged ones |
| `--rehash` | Read every local file again instead of trusting its size and date |
| `--exclude <pattern>` | Leave files out, e.g. `"*.map"` or `"docs/**"`; repeat it for more. The `deploy.json` field is the list `exclude` |
| `--no-manifest` | Upload the content manifest as it is, without checking it |
| `--config <file>` | Use this `deploy.json` |
| `--json` | Print one JSON object, for scripts |
| `--help` | Show the help |

**How unchanged files are skipped**

Each deploy leaves a `checksum.json` next to your files on the server: a list of every file with a
fingerprint of its content. The next deploy skips a file only when its fingerprint is in that list, the
file is still on the server, and its size there is right. The Unity exporter's S3 deploy uses the same
file, so you can switch between the two without uploading everything again.

On FTP, files that another program replaced after the last deploy, such as Unity's FTP window, are uploaded again. The
plan shows them as `changed on server`. This needs a server that reports file times, which most do. With one that does
not, add `--force` after using another program.

- Files on the server that are not in your folder are counted in the plan and never deleted.
- Content is uploaded first, then `.html` pages, then manifests, so a page never names a file that is not there yet.
- After a failed upload or Ctrl+C, run the same command again: it continues with what is missing.
  When only the CloudFront refresh is missing, the message gives the command for it.
- If the command was killed (a power cut, a closed terminal), `checksum.json` may be out of date. Run the next deploy to S3 with
  `--force`. An FTP deploy notices it by itself when the server reports file times.
- `--cache-control` is stored with each file as it is uploaded, so changing it does not affect files that are
  skipped. Add `--force` once to change it for all of them. With `--cache-control`, pages and manifests are
  always checked for a new version.
- `*.meta`, `.DS_Store`, `Thumbs.db`, `.git`, `.env*` and `deploy.json` are never uploaded.

**The content manifest**

The Babylon Toolkit runtime reads `content-manifest.json` to know which files a scene needs. When your folder has one and
it no longer matches the files, the deploy rebuilds it first and says so; no Unity is needed. In a Unity
project a missing one is created. A plain web folder without one is left alone. An existing
`bt-shell-manifest.json` is refreshed in the same way.

**Keys and passwords**

**The first deploy to a bucket or an FTP address asks for its keys or password and remembers them.** They are saved
once the server has accepted them, so a mistyped key is simply asked for again. Every bucket and every FTP address has
its own login, so projects can belong to different accounts without any setup. The AWS command-line tool is not needed.

The logins are in `~/.codewrx/deploy-credentials.json`, which only you can read. They are never options, because options
stay in your shell history, and they do not belong in `deploy.json`. To replace a key or password, run
`codewrx deploy login aws` or `codewrx deploy login ftp`; with several targets, add `--target`. Without a
`deploy.json`, name the bucket or address: `codewrx deploy login aws --bucket my-bucket`.

Two other sources, for those who need them:

- **Environment variables**, for build servers: `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` (and
  `AWS_SESSION_TOKEN`), or `CODEWRX_FTP_USERNAME` and `CODEWRX_FTP_PASSWORD`. They are used before a saved login.
- **An AWS profile**, if you already keep keys in `~/.aws/credentials`: pass `--profile client-b`, or put
  `"profile": "client-b"` in the target. Then only that profile is used. The file is not read unless you name a
  profile. The Unity exporter ignores the field.
  `codewrx deploy login aws --profile client-b` creates the profile or replaces its keys, and leaves the rest of that
  file as it is. To remove a profile, edit the file: other tools may use it.

A profile that signs in with SSO or a role has no keys of its own. Export them first, then deploy without `--profile`:

```bash
eval "$(aws configure export-credentials --profile my-profile --format env)"
```

**The smallest AWS policy**

Replace the bucket, folder, account and distribution. Add `s3:PutObjectAcl` beside `s3:PutObject` only if
you use `--acl`, and leave the last block out if you do not use CloudFront.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    { "Effect": "Allow", "Action": "s3:ListBucket", "Resource": "arn:aws:s3:::my-bucket" },
    { "Effect": "Allow", "Action": ["s3:GetObject", "s3:PutObject"], "Resource": "arn:aws:s3:::my-bucket/mygame/*" },
    { "Effect": "Allow", "Action": "cloudfront:CreateInvalidation", "Resource": "arn:aws:cloudfront::123456789012:distribution/E1234567890" }
  ]
}
```

**For AI agents:** run a real deploy only when the user asked for that deploy. `--dry-run` is always safe.

Exit codes: `0` done, `1` failed or cancelled, `2` wrong usage, or the question could not be asked.

### Updating

```bash
codewrx update
```

`update` asks npm for the newest published version. If there is one it upgrades the
global package for you — with whichever manager installed it (`npm`, `pnpm`, `yarn`
or `bun`) — then hands over to the freshly installed CLI to copy the new skills,
refresh the persona, and prune skills the new release no longer ships.

If the upgrade is not possible it says so and continues with what is on disk:

- running through `npx`, from a git checkout, a `npm link`ed working copy, or as a
  project dependency — there is no global package to upgrade, so it reinstalls the
  bundled files
- the registry is unreachable — it reinstalls the version you already have
- the global install needs elevated permissions — it prints the exact command to run
- npm reports success but this CLI still runs the old version — you have more than
  one Node/npm on PATH, and it tells you which path was left behind

Use `--no-self-update` to skip the npm check entirely.

### What it writes

| Target | Skills | Agent Persona |
|--------|--------|---------------|
| Claude Code | `~/.claude/skills/` | `~/.claude/CLAUDE.md` |
| Codex / Copilot / Antigravity | `~/.agents/skills/` | `~/.agents/AGENTS.md` |
| Codex chat clients | — | `~/.codex/AGENTS.md` |
| Gemini CLI | — | `~/.gemini/GEMINI.md` |
| Legacy Codex CLI (`--legacy-codex`) | `~/.codex/skills/` | — |

Gemini CLI is a separate entry on purpose: it reads `GEMINI.md`, **not** `AGENTS.md`, so
`~/.agents/AGENTS.md` alone never reaches it.

Codex installs (the default `codex` target, or `codex-legacy`) also merge the shipped
[`.codex/config.toml`](.codex/config.toml) setting into `~/.codex/config.toml`, or
`<project>/.codex/config.toml` with `--project`:

```toml
[sandbox_workspace_write]
network_access = true
```

This allows outbound network access to all domains while using the workspace-write
sandbox, including fetching the Agent Reference from GitHub. It does not change the
sandbox mode, filesystem permissions or approval policy. Managed policies can override
this setting; project configuration applies only to trusted projects.

Install, update and the global npm postinstall hook apply this setting whenever a Codex
target is selected, including `--persona-only` and `--no-persona` runs. An existing
`network_access = false` is changed to `true`; other settings and comments are preserved.
Changed configurations are backed up to `config.toml.bak`; repeated installs are idempotent
and `--dry-run` writes nothing. Standard TOML sections and root dotted keys are supported;
an inline `sandbox_workspace_write = { ... }` table is left untouched with an actionable
error, so convert it to the section form above before retrying.
`codewrx doctor` checks the setting, and `codewrx targets` lists its destination.
Uninstall retains this configuration and its backup as user preferences. Selecting only
non-Codex targets leaves Codex configuration untouched.

Your instruction files are never truncated. The persona goes in as a managed block:

```markdown
<!-- BEGIN DESKTOP AGENT PERSONA v1 -->
...
<!-- END DESKTOP AGENT PERSONA -->
```

Re-running rewrites only what is between those markers, so the persona can be revised in a
later release while everything else in the file is left exactly as you wrote it. An older
unmarked persona is converted to a managed block automatically; a persona you have reworded
yourself is detected and left alone. Every modified file is backed up to `<file>.bak` first.

Skill folders are tracked in `~/.codewrx/install-manifest.json`, so `update` and
`uninstall` only ever touch folders this package installed — a skill you wrote yourself that
happens to be named `bt-something` is safe.

## Desktop Client Bridge (Unity, Unreal, Blender)

`codewrx bridge` connects this computer to the 3D App Builder, so the builder's
chat can open, create, edit and export Unity and Unreal projects and drive Blender here.

Creating a Unity Engine or Unreal Engine project in the App Builder needs the bridge: paired, online, and
reporting Unity or Unreal Engine 5.9 or newer. BabylonJS (the App Builder's default) and ThreeJS do not —
without the bridge their scenes are built in code — but Blender content for ThreeJS and Unity content for
BabylonJS come through the bridge.

Open the Desktop Client Bridge dialog in the App Builder (the cube icon in the chat box), copy the one
command it shows, and run it once in a terminal:

```bash
npx @codewrx/bolt-desktop-agent@latest bridge --install-service --pair K7QM-2XWD
```

The command carries a single-use install code (valid for 10 minutes) that pairs this computer with
your account — you never type a code anywhere. `--install-service` then copies the helper to
`~/.codewrx/service/` and starts it now and every time you log in (a launchd agent on
macOS, a systemd user unit on Linux, a Startup-folder script on Windows). It logs to
`~/.codewrx/bridge.log` (rotated at 5 MB). Run the command again to change the settings —
it re-installs and restarts the service. `codewrx bridge --uninstall-service` stops it and stops
starting it at login; the pairing is kept until `codewrx bridge logout`.

The App Builder and the Desktop Agent are released together. When the App Builder needs a newer helper it
says so: run the install command from the dialog again, which replaces the service's copy of the helper.
`codewrx update` renews the command-line package only.

### Where projects live

The 3D content of a game lives in a companion project, in the editor its game platform uses. New ones go
in each editor's own default folder, which is created with the first project:

| Projects | Companion of | Default folder |
|----------|--------------|----------------|
| Unity | BabylonJS and Unity Engine games | The Unity Hub's project location, else `~/Documents/Unity Projects` |
| Unreal | Unreal Engine games | `~/Documents/Unreal Projects` |
| Blender | ThreeJS games | `~/Documents/Blender Projects` |

You can name another folder in the chat when a project is created; the bridge asks you first. A project
anywhere on this computer is opened once by its path, which asks you first too, and is known by name from
then on. Your App Builder projects folder holds only your web apps, one folder per project.

Every job names the project it works in, so the App Builder can work in any project this computer knows
and switch between two of them from one job to the next. Two projects that share a name are told apart as
`<folder>/<name>`. Only folder and project NAMES are sent to the App Builder, never a path.

`--projects <folder>` is optional and for Unity only: new Unity projects then go in that folder instead of
the Unity Hub's. A reinstall without it forgets an earlier folder. Run in a terminal (without
`--install-service`), the bridge uses the same default folders, and also serves the Unity project you
start it in.

The same Unreal jobs run from a terminal with `codewrx unreal`. Commands that ask first in the chat, or run
a script, need `--yes` here:

```bash
codewrx unreal create MyGame                        # in ~/Documents/Unreal Projects (--path <folder> --yes: elsewhere)
codewrx unreal adopt <path/to/Game.uproject> --yes  # add the bridge to an existing project
codewrx unreal open <abs/Game.uproject> --yes       # remember a project anywhere, to name it from then on
codewrx unreal status --project MyGame              # without --project: the folder you are in, else the only project
codewrx unreal package                              # a quick test build for this computer
codewrx unreal package --release                    # the build to publish, for computers
codewrx unreal package --mobile                     # the build to publish, for computers, phones and tablets
```

`codewrx unreal --help` lists the rest.

### Servers and options

The helper talks to the production App Builder by default. `--server <url>` (or `BTK_BRIDGE_SERVER`)
points it at another one — the dialog adds it to the command for you when it is needed. `--server`
may be repeated to serve several App Builders at once (for example a local development server and
production): each is paired once, with its own install code, and they share one job queue, so two
builders never drive Unity at the same time.

| Option | Effect |
|--------|--------|
| `--pair <code>` | The install code from the Desktop Client Bridge dialog |
| `--install-service` | Pair, then start the bridge now and at every login |
| `--uninstall-service` | Stop the service and remove it (the pairing is kept) |
| `--server <url>` | Another App Builder — `https://`, or `http://localhost` for development (repeatable) |
| `--projects <folder>` | Optional: another folder for Unity projects (repeatable; new projects go in the first one; created if missing when the service is installed). Default: the Unity Hub's project location, else `~/Documents/Unity Projects` |
| `--unity <path>` | Also serve this Unity project (repeatable) |
| `--blender <path>` | The Blender executable to check first (also `BLENDER`); used only when it is 5.3 or newer |
| `--unreal <path>` | An Unreal Engine 5.9 or newer root folder to use (default: discovered) |
| `--no-scripts` | Never run C# or Python scripts on this computer, whatever Allow scripts says |

Without `--install-service`, `codewrx bridge [--pair <code>]` runs the bridge in the terminal until
Ctrl-C. With no stored pairing and no `--pair`, it says so and exits: copy the install command from
the Desktop Client Bridge dialog. `codewrx bridge status` shows the App Builders this computer is paired with
and whether the service is installed; `codewrx bridge logout [--server <url>]` unpairs it (all App
Builders by default) and deletes the credentials. `codewrx doctor` reports the service state too.
Credentials and service settings live in `~/.codewrx/bridge.json`, readable by you only.

### Blender

Unity and Unreal Engine are yours to install: you sign in and accept their licences, and the bridge never
installs or removes them. Blender is the bridge's: when no usable Blender (5.3 or newer) is found, it
installs the newest stable official release, its SHA-256 checked, as the normal Blender app you can open
too. A usable Blender you installed yourself is used as it is.

| OS | Where the bridge installs Blender |
|----|-----------------------------------|
| macOS | `/Applications/Blender.app` (`~/Applications/Blender.app` when `/Applications` is not writable) |
| Windows | `%LOCALAPPDATA%\Programs\Blender Foundation\Blender <major.minor>\`, with a Start Menu shortcut |
| Linux | `~/.local/opt/blender-<version>/`, with `~/.local/share/applications/blender.desktop` |

The bridge records the install it made in `~/.codewrx/bridge.json` and only ever updates or removes that
one. Replacing a Blender you installed needs your consent, and removing always does; a Blender you
installed is never removed. The same commands work in a terminal:

```bash
codewrx blender status                  # which Blender the bridge uses: path, version, usable, bridge-managed
codewrx blender install [--root <dir>]  # install when none is usable
codewrx blender update [--yes]          # update the bridge's own install (--yes replaces one you installed)
codewrx blender remove --yes            # remove the bridge's own install
```

`--root <dir>` (or `CODEWRX_APPLICATIONS_DIR`) installs into another folder instead of the Applications location.

Blender is the modeling software on every game platform. A BabylonJS, Unity Engine or Unreal Engine game's
models are made in Blender inside its Unity or Unreal project, then imported there. A ThreeJS game's Blender
work lives in a project of its own, `~/Documents/Blender Projects/<Name>/`: the `.blend` sources, an `export/`
folder for the GLBs, and the helper's `.bridge/`. The helper serves `export/` at `http://localhost:<port>/` (the first free port from 8950) to the
App Builder and to local pages, and the game points `VITE_SCENE_BASE_URL` at it while you develop — the
GLBs are never copied into the app.

### What runs when

Everything the App Builder asks for falls into one of three tiers, and this computer enforces
them itself:

| Tier | What it covers | When it runs |
|------|----------------|--------------|
| allowed | Listing projects, opening them by name and creating them in the default folder; reading the project and ordinary edits; installing Blender and updating the bridge's own install; serving a Blender project's `export/` | Straight away |
| scripts | Running C# or Python scripts | Only when **Allow scripts** is on for this computer in the App Builder's Desktop Client Bridge dialog (on by default), and never with `--no-scripts` |
| consent | Deleting, moving, renaming, building, changing project settings; opening a project by its path, or creating one in a folder you named; adopting a folder as a Blender project; replacing a Blender you installed; removing the bridge's Blender | Only after you approve it in the chat |

The service is opt-in: `codewrx install`, `codewrx update` and the npm postinstall never start,
pair or schedule the bridge.

## Skills

| Skill | Command | What it does |
|-------|---------|--------------|
| [`bt-spec`](skills/bt-spec/SKILL.md) | `/bt-spec` | Turn a short idea into a feature spec file (on whatever branch you have checked out — no skill creates branches or commits), plus the feature's dashboard with the `bt-plan` commands to copy. Add `--grill-me` to be interviewed first, `--parity` to allow numeric parity bars in the acceptance criteria. Runs in `TIME MATTERS` mode by default; `--no-time-limit` turns it off. |
| [`bt-plan`](skills/bt-plan/SKILL.md) | `/bt-plan` | Produce a detailed, task-checklist technical plan from a spec. Add `--heavy` for a decision-complete plan that keeps a long, fresh-context-per-task run cohesive, and `--parity` for numeric parity gates instead of the default functional proof. Runs in `TIME MATTERS` mode by default; `--no-time-limit` turns it off. |
| [`bt-execute`](skills/bt-execute/SKILL.md) | `/bt-execute` | Implement one task, a range (`T3-T7`, `T12-`, `NEXT:3`) or all remaining tasks from a plan/spec; with no task id it runs the next unchecked task. Add `--auto-pilot` for an unattended overnight run that never stops for human input, `--strict` for an adversarial verifier on every task, and `--verbose` for an in-depth write-up of every task and the After Action Report on the dashboard. Runs in `TIME MATTERS` mode by default; `--no-time-limit` turns it off. |
| [`bt-recon`](skills/bt-recon/SKILL.md) | `/bt-recon` | Deep-dive existing code — a subsystem named in a brief, or the whole codebase — and write an evidence-cited technical grounding spec (`.agents/recon/<slug>_recon.md`) plus, when it has UI, a plain-language user guide (`.agents/recon/<slug>_guide.md`). Built for taking over undocumented code; `bt-spec` and `bt-plan` read the recon as grounding. Includes an observe-only live pass when the brief gives a URL; `--refresh` updates a recon after code changes. |
| [`bt-convert`](skills/bt-convert/SKILL.md) | `/bt-convert` | Convert source code to Babylon Toolkit TypeScript (BabylonJS game platform only). |
| [`bt-copycat`](skills/bt-copycat/SKILL.md) | `/bt-copycat` | Re-create the specified website adapted to specified genre. |
| [`bt-landing`](skills/bt-landing/SKILL.md) | `/bt-landing` | Re-design the landing page, splash screen, preloader and custom overlays. |
| [`bt-gauntlet`](skills/bt-gauntlet/SKILL.md) | `/bt-gauntlet` | Agent based gauntlet loop engineering — web games, Unity levels, or Blender models. ([usage guide](#babylon-toolkit-loop-engineering-gauntlet-loop)) |
| [`bt-prototype`](skills/bt-prototype/SKILL.md) | `/bt-prototype` | Create any number of award winning frontend prototypes. |
| [`bt-design`](skills/bt-design/SKILL.md) | `/bt-design` | Implement high quality frontend and in-game designs. |
| [`bt-hero`](skills/bt-hero/SKILL.md) | `/bt-hero` | Create smooth cinematic 3D scrolling hero sections. |
| [`bt-atlas`](skills/bt-atlas/SKILL.md) | `/bt-atlas` | Make `TextureAtlasSkin` skin sets (BabylonJS game platform) for any model (characters, creatures, vehicles, props, weapons, buildings) that drop onto the same mesh and UVs: AI repaint of the atlas composited inside the UV islands (default: outfits, materials, faces, fur, weathering), or `--painter` (team kits, faction colours, markings, liveries, numbers, names, text and logos) painted by script in the model's 3D frame, rigged models in their rest pose, so designs line up across UV seams and never mirror on mirrored UV islands. |
| [`bt-unwrap`](skills/bt-unwrap/SKILL.md) | `/bt-unwrap` | Turn a rough AI-generated (or any) 3D model into a clean, web-ready game asset in one headless Blender run: repair the geometry, decimate to a face budget (lost shape re-baked as a normal map), orient it to glTF forward (BabylonJS, ThreeJS) at real-world scale, give it a new UV layout of large islands (less space for surfaces nobody sees), bake the source textures onto it, and paint the sharp reference images back on — straight and three-quarter views, each camera solved from the silhouette, one view per face, seams kept off logos, and the model's own texture kept where images and geometry disagree (engines, cockpits) — so a melted, fragmented texture comes out crisp instead of smeared. GLB / glTF / FBX / OBJ / USD / PLY / STL / Alembic / .blend in; GLB / glTF / FBX / OBJ / USD / .blend out with 2048 WebP textures (4096 on request), a single-sided PBR material, optional Draco and LODs, before/after renders, coverage and clutter maps, the UV island map for `bt-atlas`, and a JSON report with acceptance checks for plans. `--refs`, `--faces`, `--length`, `--texture-size`, `--unwrap views\|smart\|keep`, `--analyze`. It finds Blender through bt-blender's shared launcher module, so it needs the bt-blender skill installed beside it (codewrx installs every skill together); `bt-blender.mjs unwrap …` runs the same pipeline. |
| [`bt-blender`](skills/bt-blender/SKILL.md) | `/bt-blender` | Model game assets in headless Blender from reference images, a sketch sheet or a description, with a tested construction kit (rounded sections with real corner radii lofted through stations, lathed and traced parts, subdivision cages whose holding loops hit a target radius, radius-driven bevels, smooth shading with crisp design lines, welds that keep hard edges, moulded parts inflated from one silhouette). A **standard build** (the default) uses the references as a guide: a short brief, the views registered to scale, their outlines traced so sizes are read instead of guessed, the primary masses first, then one overlay sheet of reference and model outlines and a render at the asset's real in-game pixel height, with two correction passes at most. A **parity build** (`build … --parity`) makes the references the acceptance test: a view-consistency check, a real-scale blueprint, traced design curves with stamped parts and a trace gate, a parts-coverage check, a gated blockout, then every pass graded against the references — station widths MATCH / CLOSE / WRONG, corner radii (equal depth on the model, circle fit on images), shading continuity and a world-scale silhouette IoU gate. Both tiers run an asset QA gate (z-fighting, floating parts, flipped or inside-out normals, topology, UV overlap, empty material slots, skin weights) and an assembly check (gaps, embed depth, attachments, spec sizes), and export glTF / GLB for BabylonJS (float bakes converted to sRGB bytes, tangents, Geometry Nodes instances realised or GPU-instanced, optional Draco / meshopt / WebP, Khronos glTF-Validator) or FBX by the Unity case table, re-imported to prove the size. Eleven domain references with tested helper modules cover hard surface, vehicles, environments, characters and creatures, rigging and animation, sculpting and retopology, UVs and PBR bakes, Geometry Nodes, procedural generation, engine export and art style. `trace`, `overlay-sheet`, `review-render`, `qa-check`, `assembly-check`, `export`, `run <build.py>`; parity adds `view-consistency`, `blueprint`, `trace-adherence`, `coverage-check`, `measure-stations`, `world-gate`. `unwrap` passes straight through to the separate bt-unwrap skill for repairing and re-texturing an existing model. |
| [`bt-optimize`](skills/bt-optimize/SKILL.md) | `/bt-optimize` | Make an exported Unity scene run fast in the browser: profile the BabylonJS frame (draw calls per pass, every main-pass draw by the object that owns it, shadow casters per cascade, lights, post-processing), then fix the causes on a copy of the scene — the one scene to export afterwards: rigid skinned meshes turned into plain meshes, repeated props instanced (off lightmaps and light probes), static objects that animate unfrozen, repeated deforming characters made an instanced VAT crowd, practical lights baked, point / spot shadows removed, shadow casters that shadow nothing visible pruned, static / lightmap unlocks, and static meshes and LOD groups merged when that saves draws; then re-bake, verify the copy against its source, export, and prove frame rate and look against the original in Unity, the browser and the game. Its `planning.md` is the playbook bt-spec and bt-plan follow to spec or Quick Plan the same work ("create a quick plan to optimize Level01.unity"). `--no-combine`, `--combine-only`, `--keep-gi`, `--instance-from:2`. |
| [`bt-profile`](skills/bt-profile/SKILL.md) | `/bt-profile` | Find what makes a web app slow and list the fixes (spec them with `/bt-spec`, or apply them with `--auto-fix`) — built for browser games, usable on babylon.js, ThreeJS, Unreal WASM and Unity WebGL games and any front end (give it a URL and the project folder): drive the running game in Chrome through a repeatable scenario (a cold load, a level start, a countdown), record the CPU profile, allocations, every frame and every GPU pipeline compile (with `--gpu-cold`, as on a first visit), map each millisecond to its source line and owner (your code, the toolkit runtime, BabylonJS, Havok, React), then list the fixes, or with `--auto-fix` apply them one at a time and re-measure each. Writes `.agents/profile/<slug>/dashboard.html` (live progress, Print / Download PDF) and a spec-ready `findings.md`. `--auto-fix`, `--snapshots`, `--watch`, `--gpu-cold`, `--stop`, `--resume`, `--restart`, `--project`, `--slug`. |
| [`bt-transcribe`](skills/bt-transcribe/SKILL.md) | `/bt-transcribe` | Turn training videos — one video, a list, a folder or a whole YouTube playlist (any site yt-dlp reads, plus local video and audio files) — into transcripts an AI can port a game from. The words come from the best source available, falling back tier by tier: creator captions (or a sidecar / embedded subtitle track), local Whisper (whisper.cpp large-v3-turbo with voice-activity detection, primed with the title, chapters and game-dev jargon — free and offline), YouTube automatic captions, then a paid cloud API only with `--cloud`. The picture comes too, because tutorials show what they do not say: keyframes at the settled end of every on-screen change (a finished graph, a filled-in Inspector), full-resolution stills and enlarged zoom crops on demand for node names and values, and optional macOS Vision OCR. Writes `.agents/transcripts/<slug>/`: a Markdown document per video (front matter, chapters, timestamped paragraphs with frames in place, and Steps / Values / Logic notes the agent writes from transcript and frames together), JSON, an index, and a porting digest by game system (architecture, player, AI, mechanics, animation, UI, audio, level design, tuning values, assets, runtime implementation map) that is the brief for `/bt-spec`. Resumable; `zip` bundles it for upload. `doctor --install`, `run`, `fetch --only`, `frame --at --region`, `ocr`, `status`, `zip`, `clean-media`. |
| [`bt-admin`](skills/bt-admin/SKILL.md) | `/bt-admin` | One dashboard (`.agents/dashboard.html`) of everything the bt-* skills leave under `.agents/` — features, recons, profiles, gauntlets, optimize runs, prototypes, agent tests — with kind, status, size, age and open follow-ups, and cleanup of what you are done with: `/bt-admin clean <ids>` or by `--kind`, `--status`, `--older-than`, always a dry run first and deleted only when you confirm. `/bt-admin serve` puts working Delete buttons on the dashboard (localhost only). Work that is running, just changed or still has open follow-ups is guarded, and anything it did not write (another host's `.agents/skills/`) is never touched. |

Every tool derives the slash-command from the **folder name** (`bt-spec/` → `/bt-spec`) and reads
the frontmatter `name` + `description` to decide when the skill applies. The `allowed-tools`
line is honored by Claude Code (auto-approves those tools) and safely ignored by Codex and
Copilot.

### Feature folders and the dashboard

Every feature gets one folder, created by `bt-spec` — or by `bt-plan` in Quick Plan mode when you
start without a spec:

```
.agents/specs/<slug>/
  dashboard.html                   the feature dashboard — double-click to open in a browser
  documents/<slug>_spec.md         the spec (bt-spec; absent for a Quick Plan)
  documents/<slug>_plan.md         the plan (bt-plan)
  documents/<slug>_autopilot.md    the run log (bt-execute)
  documents/<slug>_dashboard.js    the dashboard's data, updated task by task
  documents/<slug>_live.js         what is happening this minute, written by the helper (git-ignored)
  snapshots/                       meaningful snapshots of the build
  tests/                           every test the plan's tasks write
```

`dashboard.html` is a live dashboard for the whole feature. `bt-plan` writes it as a roadmap (every
phase and task pending, with the time estimate); `bt-execute` updates it **task by task**, not phase
by phase: a *Now* banner says which task is being worked on and what is happening this minute (the
dashboard helper rewrites a small live-status file each time a task starts, is built, is being verified,
fails into a fix round or is done, and each time a snapshot is added; between those the agents write it
before anything slow, never 15 minutes apart, and a background watchdog writes a heartbeat naming the
latest file that changed after 10 quiet minutes), and each task's result appears the moment it is built. An open tab keeps itself current: it
re-reads its data in the background (every 10 s during a run, every 30 s otherwise) and refreshes
only when something changed — a task result, a finished run, the next run starting, or a plan
reopened because you added a task after it was complete (the dashboard drops back to *paused* and
the After Action Report is revised when the new work is done). A `check` at every phase boundary and
at run end fails if anything was skipped — a plan without its dashboard, tasks that differ from the plan,
a *complete* that is not, a visual task with no snapshot, frames saved to `snapshots/` that never reached
the page, a ticked task with no verifier result. Phase by
phase and task by task it shows what was actually done, files, tests, verifier verdicts, attempts,
decisions, deferrals and follow-ups. Follow-ups are numbered `F1`, `F2` … and each comes with a
`/bt-spec Fix F1 from @…/documents/<slug>_followups.md` command to copy (tick several to spec them together),
the same way bt-profile hands its fixes to bt-spec. The snapshots tell the story of the build, taken from the captures
the work already makes (never an extra session just for a picture): a plan-wide "before" ahead of T1;
for every visual task a **progression** from the same camera as each meaningful layer lands (a terrain:
heightmap → textures → roads → trees → foliage → lighting) — the builder's before, milestone and built
frames, then the verifier's verified frames — played back as a storyboard, plus before/after sliders and
stills where those prove the point, and one plan-wide before/after in the After Action Report. They reach
the page while the task is being built: the helper refuses to mark a task built while a frame saved for it
is not on the dashboard, or a visual task built with no frame at all. When later work
revises an earlier result, the earlier entry is marked **Updated** with who changed it and why —
nothing is rewritten silently.

The top of the page follows the feature. bt-spec creates the dashboard with the spec, and until there is a plan it shows **Plan this feature** — the `bt-plan` commands to copy (a standard plan, `--heavy`, `--parity`, `--no-time-limit`) and a builder for those options plus a brief; bt-plan then fills in the phases and tasks (a Quick Plan, with no spec, creates the dashboard there). Before the first run it shows **Start this plan** — ready-made `bt-execute` commands with copy buttons (every task unattended, every task with you on hand, one phase, the first task, fully written up) and a builder for any task range with `--auto-pilot`, `--strict`, `--verbose` or `--no-time-limit`; a paused plan shows the same as **Continue this plan**. While a run is going it shows **Current run activity** — the *Now*
banner and the milestones so far. Once the run is over, that slot becomes the **After Action Report**
(marked *Interim* if the plan is not finished yet), and the milestone history folds into the Milestone
activity logs at the bottom. The After Action Report is the whole plan's execution summarized — what
was built, how it was proven, what surprised, the run's figures — around **one before/after for the
plan as a whole**, taken from the same camera before the first task and after the last — and a
**Testing and verification** section: each test suite's final result from one last full run, what is
not covered, and every task's tests, test cases, live check and verifier result. Every project keeps three default `.agents` folders, created together the first time any of them is needed and kept with a `.gitkeep` even while empty: `specs/` (one folder per feature), `profile/` and `recon/`. A finished feature stays in `specs/` until you clean it up — run [`/bt-admin`](skills/bt-admin/SKILL.md) for one dashboard of everything under `.agents/` and delete what you are done with. The agent never moves or deletes a feature folder on its own; a feature missing from `specs/` is never treated as an error, and a reopened plan runs from wherever its folder is. Recon docs
stay in `.agents/recon/`; older flat specs and plans in `.agents/specs/` keep working where they are.

Add `--verbose` to `bt-execute` for a fully written-up dashboard: every task card gains its approach
and why, each file's change, every test case and acceptance item with evidence, each failed attempt
with its root cause and fix, the live check and the time spent, and the After Action Report adds an
in-depth debrief (architecture, problems and resolutions, deviations from the plan, known limitations,
lessons learned, estimate vs actual, next steps). It changes what is written, not how the work is
verified.

### Heavy plans (`/bt-plan --heavy`)

A plan can hold 50+ tasks and run for days, with each task executed by `bt-execute` in a fresh
context. The only thing that survives between tasks is the plan file. `--heavy` makes `bt-plan`
write it as the feature's shared memory: a numbered `## Decisions` log (every choice, its
rationale, what was rejected, which tasks it binds), a `## Design Reference` (file map, interfaces
written as code, data shapes, algorithms with their constants, edge-case policy, verbatim
conventions to mirror, exact API usage, test strategy), and self-contained tasks that cite those
sections by name instead of relying on memory of earlier tasks. Before the plan is final, a fresh
read-only subagent audits it as a cold executor and every gap it finds is fixed. The result is
that task 40 uses the same names, shapes and patterns as task 3 — whichever session or day runs
it. Without the flag, `bt-plan` produces its standard plan; `bt-execute` runs either kind the
same way.

### Proportional verification (`/bt-execute` default) and `--strict`

Execution time is dominated by verification, not by the code edits, so the loop is sized to the
feature. `bt-spec` records a `size` (small / medium / large); `bt-plan` uses it to set the task
budget (a small feature is 1–3 tasks in one phase), groups tasks into phases, marks each task's
`Verify level` (`standard` or `live`), and never pins absolute test counts. By default every task
is checked once: the builder writes and runs the task's named tests (in the feature folder's `tests/`)
and takes one quick look — one capture or one scripted probe, never the full live proof — then **one
independent verifier per phase** checks it with a scoped charter (Acceptance, the Verify commands, the
tests re-run and judged for coverage, a diff review for real defects). The verifier is the only live
checker: it does Unity/browser QA on any task whose correctness shows only at runtime (rendering,
visuals, interaction, Unity↔Babylon parity) plus one end-to-end check at the end. A failed task goes
back to the builder that wrote it, and the same verifier — resumed, not a fresh one — re-checks only
what failed. A queue of three tasks or fewer is built inline, with one verifier at the end; when the
plan gives tasks `Track:` letters, one builder per track works in parallel on its own files, and a
phase's verifier starts once all its tracks are built. Agents wait with the Agent Reference's
`wait.mjs` (never a shell `sleep`) and drive the browser with its `bt-cdp.mjs` — their own headless
Chrome, never yours.
Docs are read once by the orchestrator and handed to subagents as a brief instead of every
subagent re-fetching the Agent Reference.

```
/bt-execute --strict @.agents/specs/<feature>/documents/<feature>_plan.md ALL
/bt-execute --auto-pilot --strict @.agents/specs/<feature>/documents/<feature>_plan.md ALL
```

Proof is sized the same way. By default a feature is proven **functionally**: tests, cheap
reference-value fixtures where a reference exists, and for anything on screen a look at the
running result in the browser — against the spec and `DESIGN.md`, or beside a reference image
when there is one — judged by the independent verifier — with no ledgers, md5 records, archived
capture trees or standing gate suites unless the brief asks. Numeric parity gates (pixel
thresholds, repeats, every engine on every criterion) are opt-in: `/bt-spec --parity …` or
`/bt-plan --parity …`. Every plan ends with an `## Estimated execution time` section that splits
**build** from **prove** hours, so you can see before running it where the time will go.

`--strict` restores full rigor: an adversarial verifier on **every task** (mutation checks,
oracles, re-deriving from the plan as it sees fit), live QA on every task with a rendered or
exported surface, a full fresh re-verify on each fix attempt, and a 5-attempt fix loop. It
combines with `--auto-pilot`. There is no separate testing subagent in either mode — the
builder writes the tests and the independent verifier judges them.

### Unattended runs (`/bt-execute --auto-pilot`)

```
/bt-execute --auto-pilot @.agents/specs/<feature>/documents/<feature>_plan.md ALL
```

Auto-pilot is for running a 50-task plan overnight. There is no one to ask, so `bt-execute`
owns the whole pipeline — code, UI, shaders, generated art and audio, Blender, Unity, export,
build, dev server and visual QA — and makes every call itself: it first looks the answer up in the
brief, plan, spec and `SPEC.md`, then the Agent Reference and the project's game-platform document (on
BabylonJS: Unity → interactive glTF → script components), then the codebase, then senior-developer default — and logs each
one. It never asks a question and never ends its
turn until the requested range, or every task, is done; it stops early only for a missing plan, a
bad range, a stop point named in the brief, or you telling it to stop. Nothing is relaxed on quality: every task still has passing tests
and goes through an independent verifier, and a box only flips on a genuine PASS.
What changes is that a failure never halts the run: a failing task gets a bounded fix loop (3
attempts, 5 under `--strict`), is then marked `⏭️ DEFERRED (auto-pilot): <reason>` in the plan, and the run moves
on; deferred tasks get one more pass at the end. Nothing is ever committed, staged, branched or
pushed: every change stays in your working tree, and you commit when you choose. A `<slug>_autopilot.md` run log next to the plan records every task outcome,
decision and deferral for you to read in the morning, plus clock times per phase and per task
(interactive runs log the clock times too) so bt-plan's time estimates can be recalibrated from
real runs. Re-running the same command resumes and re-attempts anything deferred.

One thing the skill cannot do is answer the host's tool-permission prompts — start the session
in a non-prompting permission mode (Claude Code auto / bypass-permissions) and leave Unity,
Blender and the dev server reachable if the plan needs them.

## Universal Installations

Where each tool looks for GLOBAL skills (**Default Installation** — `~` = your home directory):

| Tool | macOS / Linux | Windows |
|------|---------------|---------|
| Claude Code | `~/.claude/skills/` | `%USERPROFILE%\.claude\skills\` |
| OpenAI Codex | `~/.agents/skills/` | `%USERPROFILE%\.agents\skills\` |
| GitHub Copilot | `~/.agents/skills/` | `%USERPROFILE%\.agents\skills\` |
| Gemini CLI / Antigravity | `~/.agents/skills/` | `%USERPROFILE%\.agents\skills\` |

> On macOS `~` expands to `/Users/<user>/`, on Linux to `/home/<user>/`,
> and on Windows `%USERPROFILE%` expands to `C:\Users\<user>\`.

Where each tool looks for PROJECT-LOCAL skills (only when the user explicitly requests a project install):

| Tool | Project skills directory |
|------|--------------------------|
| Claude Code | `.claude/skills/` |
| OpenAI Codex | `.agents/skills/` |
| GitHub Copilot | `.agents/skills/` |
| Gemini CLI / Antigravity | `.agents/skills/` |

> **Note:** Install skills into **BOTH** the `.claude/skills/` and `.agents/skills/`
> locations for maximum coverage — `.claude/skills/` for Claude Code, `.agents/skills/`
> for everything else (Codex, Copilot, Gemini CLI, Antigravity). By default use the
> GLOBAL (per-user home) locations; use the project-local locations only when the user
> explicitly asks for a project install. Copy **whole folders** into each — the
> `bt-atlas/scripts/` + `bt-atlas/references/`, `bt-unwrap/scripts/`, `bt-blender/scripts/` + `bt-blender/references/`, `bt-optimize/scripts/`, `bt-profile/scripts/` + `bt-profile/templates/` and `bt-transcribe/scripts/` + `bt-transcribe/templates/` assets must be present in every location.


# AI Loop Engineering (Gauntlet Loop)

**What it is in one line:** you give it a brief and a quality bar; it interviews you, locks a **target image** and the **cameras** every screenshot is taken from, writes a loop card, then runs rounds of *build → capture real evidence → fresh harsh critic scores a rubric and returns the full gap list → record* until the success condition passes or a boundary fires. All state lives in `.agents/gauntlet/<name>/`, so you can stop any time and resume days or weeks later.

### Two deliverable kinds, one loop

The round protocol, critic contract, stall ladder and resume machinery are identical in every case. What changes is what the builder edits and how evidence is produced — settled in the interview and recorded in the loop card.

| Kind | The builder edits | Evidence is |
| --- | --- | --- |
| `web-game` | game code on the project's game platform (BabylonJS / Toolkit TypeScript by default), scene code, shaders, UI | the running game in a browser |
| `unity` | a Unity scene via the Unity CLI — terrain, light rig, reflection probes, bake settings, fog, tonemapping — with headless Blender as the tool for low-level model work (in place, so GUIDs survive) | a **Unity camera snapshot** rendered straight to PNG each round — the loop stays in Unity. The export + browser check is a deliberate checkpoint, and what you export (whole level, or one asset as a container) is your call at the time |

Each kind's prerequisite gate, part taxonomy, verify recipe and failure table live in `skills/bt-gauntlet/references/`.

### How a part is judged

- **The bar is an image, and it is locked.** No prose bars. If you have no reference media it generates one (a real in-engine screenshot, never concept art), then freezes it for the run.
- **Evidence comes from locked cameras.** Three to five named cameras with exact transforms; a frame shot from anywhere else is inadmissible.
- **A scored rubric, not a vibe.** Composition / Lighting & Atmosphere / Materials / Detail / Motion, out of 10 (models get their own axes). Default pass mark 8.0.
- **The critic returns the whole gap list**, prioritised and actionable — not one gap per round — and it sees the previous round's score and screenshot so regressions are caught.
- **Hard gates are separate from the score**: perf budget, console clean, camera lock, component authority, and the pipeline's own gate (e.g. did the change actually cross the Unity export boundary).
- **A stall ladder forces adaptation.** No full-point gain in two rounds, or the same top gap named twice → incremental tweaks are forbidden and one architectural change is required. If that fails too → it stops and asks you.

---

## 1. Start a new gauntlet (the normal way)

```
/bt-gauntlet I want you to build a first-person shooter at the level of the most
recent Call of Duty games. It should be utterly perfect, visually beautiful, with
every single thing done at AAA quality—from textures to physics to anything you
could think of.
```

What happens:

1. It derives a job name from the brief (e.g. `cod-fps`) and runs the **interview** — deliverable kind and deliverable, objective, the target image and locked cameras (attach screenshots, or let it generate the target), rubric and pass threshold, success condition, boundaries, kind-specific questions, loop mechanics.
2. It shows you the filled **loop card** and waits for your confirmation.
3. It runs up to **5 rounds** (the default session cap), then parks with a status report and the exact resume command.

Name it yourself and pick the template explicitly:

```
/bt-gauntlet --name:cod-fps --template:gauntlet I want you to build a first-person shooter ...
```

Attach reference screenshots/clips with the message — they become the locked target in `.agents/gauntlet/cod-fps/reference/`. If you attach nothing, the interview generates the target instead and shows it to you before anything is built.

## 2. Choose a template

| | `--template:gauntlet` (default) | `--template:bounded` |
| --- | --- | --- |
| Style | Full Shumer-style: decompose into parts, fan out builders, fresh harsh critic per part, scored against the locked target | Single-track loop card: one coherent improvement per round against an objective/metric/boundary checklist |
| Best for | One ambitious visual artifact chasing a reference bar ("CoD-level FPS") | Reliability- and cost-sensitive work with objective verifiers ("60 FPS, zero console errors, all checks green") |
| Cost profile | Heavier (builder + critic subagents per part) | Lighter (one improvement, one verifier per round) |

Both templates live verbatim in the SKILL.md, so you can edit their wording there.

## 3. Control how much one session does

```
/bt-gauntlet --rounds:20 --name:cod-fps <brief>     # a long night: up to 20 rounds
/bt-gauntlet --rounds:1 --resume cod-fps            # one careful round, then park
/bt-gauntlet --resume cod-fps                       # default: up to 5 rounds
```

`--rounds:N` caps THIS invocation only. State is persisted after **every** round regardless, so even a hard cutoff (usage limit, closed laptop) loses at most the round in flight.

## 4. Stop, check things out, come back later (the resume cycle)

This is the core workflow the skill was built for:

```
# Tuesday night — start, run 5 rounds, it parks itself
/bt-gauntlet --name:cod-fps I want you to build a first-person shooter ...

# (any time) — peek without running anything
/bt-gauntlet --status cod-fps

# ...daily limit resets, or a week later, brand-new session, zero memory of the chat:
/bt-gauntlet --resume cod-fps
```

`--resume` works because nothing lives in the conversation: the fresh session re-reads the Agent Reference, then `loop-card.md` → `progress.md` → the last round journals, sanity-checks them against the real project, reports "resuming from round N", and executes the recorded `NEXT ACTION`. Budgets count in **rounds/attempts (cumulative across sessions)**, never wall-clock, so a two-week gap changes nothing.

Park a job deliberately mid-session:

```
/bt-gauntlet --stop cod-fps
```

You can also just interrupt at any time — parking is only the polite version.

## 5. Run several gauntlets side by side

Each job owns its own `.agents/gauntlet/<name>/` folder — as many as you like, fully independent budgets, rounds, references, and evidence:

```
/bt-gauntlet --name:cod-fps <FPS brief>
/bt-gauntlet --name:racing-demo <racing brief>

/bt-gauntlet --status               # index of ALL jobs, one line each
/bt-gauntlet --resume racing-demo   # continue just that one
/bt-gauntlet --resume               # only ONE job exists → resumes it;
                                    # several exist → lists them and asks
```

A new gauntlet whose name collides with an existing job is an error — it will offer `--resume <name>` or a different name, never overwrite.

## 6. Read the workspace while it's parked

Everything is plain markdown/media under `.agents/gauntlet/<name>/` — inspect it in your editor between sessions:

| File | What you'll find |
| --- | --- |
| `loop-card.md` | The confirmed template: objective, benchmark, success condition, boundaries. The loop never edits it. |
| `brief.md` | Your full interview answers. |
| `progress.md` | **The resume brain**: part checklist (`- [ ]` / `- [~]` / `- [x]`), attempt counts, failed-approaches log, budgets spent, and the one-line `NEXT ACTION`. |
| `rounds/round-NN.md` | Per-round journal: what was built, the critic's verdict and the largest gap it named, evidence links. |
| `reference/` | Your benchmark screenshots/clips — what critics compare against, blind. |
| `evidence/` | Captured browser screenshots + perf numbers from our side of the A/B. |

Want to redirect the loop? Edit `progress.md`'s `NEXT ACTION` (or part priorities) before resuming — the loop trusts the files.

## 7. Skip the interview (`--card:` — non-interactive start)

Hand it a **pre-filled loop card** (either template with every slot answered, including `<NAME>`) and it starts immediately, no questions:

```
/bt-gauntlet --card:.agents/specs/racing-game/documents/racing-game_gauntlet-card.md --rounds:10
```

If any slot is unfilled or vague it STOPS and tells you which — it never guesses. This is the entry point used by the spec workflow below, and handy any time you want to author the card by hand.

## 8. Use it with the spec workflow (bt-spec / bt-plan / bt-execute)

**The gauntlet contains its own plan — never run bt-plan on gauntlet work.** Its loop card is the spec, its part checklist in `progress.md` is the plan, its rounds are the execution.

Rule of thumb:

- Acceptance criteria you can enumerate up front, each done in one pass → **bt-spec → bt-plan → bt-execute**.
- "As good as *that reference*", unknown number of iterations → **bt-gauntlet**.

Typical two-phase sequence for a real game:

```
# Phase 1 — foundation (checklist-shaped work: scaffold, controller, physics, HUD)
/bt-spec <feature brief>
/bt-plan @.agents/specs/<feature>/documents/<feature>_spec.md
/bt-execute @.agents/specs/<feature>/documents/<feature>_plan.md ALL

# Phase 2 — quality (reference-bar work on top of what now exists)
/bt-gauntlet --name:aaa-polish <polish brief + reference media>
```

Or fold the gauntlet INTO a spec run by naming it in the brief:

```
/bt-spec Build the racing game, then polish it to Gran Turismo quality using bt-gauntlet
```

In that flow, bt-spec runs the gauntlet interview at spec time and writes the pre-filled card (`.agents/specs/<feature>/documents/<feature>_gauntlet-card.md`); bt-plan makes the gauntlet the final task invoking `--card:`; bt-execute re-enters a parked job via `--resume <name>` on each `NEXT` and flips the task's checkbox only when the job genuinely reports DONE.

## 9. Which method should I use for making games? (recommendation)

**Recommendation: the two-phase hybrid — spec/plan/execute for the foundation, then a gauntlet job for the quality bar.** One-shot gauntlet looping is the demo; the hybrid is how you'd actually ship.

Here's the reasoning:

**Why not one-shot gauntlet from a cold start** (the pure Claude-of-Duty move): it makes the loop do work loops are bad at. Scaffolding, the player controller, physics wiring, input, level loading — these have *crisp, enumerable acceptance* ("Havok is initialized, capsule controller walks the test level at 60 FPS"). Running builder-vs-critic rounds on that is paying five critics to confirm a checkbox. It's also where the loop's weaknesses bite: the decomposition emerges mid-run instead of being engineered, coupled foundation systems tempt bad fan-out, and — worth remembering — even Shumer's original run *never won a single blind A/B against real CoD*. The honest lesson of that experiment is that the demanding reference kept the agent improving; not that one prompt replaces engineering.

**Why not spec/plan/execute alone:** it terminates at "acceptance met," which for visuals means "good for AI." There's no mechanism that keeps pushing after the box is checked — no reference comparison, no fresh critic naming the largest gap, no "go again." That's precisely the gap the gauntlet fills.

**So the playbook for a real game:**

```
# Phase 1 — foundation (cheap, deterministic, checkbox-resumable)
/bt-spec  <game systems brief>
/bt-plan  @.agents/specs/<feature>/documents/<feature>_spec.md
/bt-execute @.agents/specs/<feature>/documents/<feature>_plan.md ALL

# Phase 2 — quality (reference-chasing, critic-judged, round-resumable)
/bt-gauntlet --name:aaa-polish <polish brief + reference screenshots>
```

Two refinements on top:

1. **Scope each gauntlet job tightly.** Rather than one giant `aaa-polish` job, consider a couple of focused jobs — e.g. `visuals` (lighting, materials, post-processing vs reference frames) and `game-feel` (movement, weapon feedback, hit reactions). Focused jobs give critics sharper rubrics, keep parts genuinely independent for fan-out, and let you park/resume/abandon them separately.
2. **Reserve true one-shot gauntlet** (`/bt-gauntlet <ambitious brief>` on an empty folder) for what it's genuinely great at: prototypes, jams, and "show me what's possible" experiments where you *want* the decomposition to emerge and the ride is the point. That's the mode the Call-of-Duty example lives in, and it works — it's just not the cost-efficient path to a shippable game.

The interplay is already wired for this: phase 2's interview can point its reference media and priorities at exactly what phase 1 built, and if you want it fully hands-off you can fold phase 2 into the spec run itself (`/bt-spec … then polish to <reference> quality using bt-gauntlet`), which pre-fills the loop card and drives it via `--card:` — per section 8 above.

## 10. Unattended runs (optional native loop drivers)

The gauntlet needs **no** native loop tool — the round protocol is the loop, and `--resume` is the continuation. But because state persists after every round, you can safely layer a host's re-invocation driver *on top* for hands-off runs:

```
# Claude Code — keep re-invoking resume rounds while you sleep
/loop /bt-gauntlet --resume cod-fps

# Hosts with a persistent goal feature (e.g. /goal) — same idea:
# keep "/bt-gauntlet --resume cod-fps until the job reports DONE" alive across turns
```

Why this is safe: whenever the native driver dies — daily/weekly limit, session end, closed laptop — the job is simply *parked*, exactly as if you had stopped it yourself. Nothing is lost beyond the round in flight, and `/bt-gauntlet --resume cod-fps` in a fresh session continues where it left off.

Keep the layering straight:

| | The native driver (`/loop`, `/goal`) | The gauntlet |
| --- | --- | --- |
| Job | *When* to re-poke the agent | *What* a round is: build → evidence → fresh critic → record |
| Survives session end / limits | No | Yes — `.agents/gauntlet/<name>/` + `--resume` |
| Portable across hosts | Each host different; some have nothing | Identical everywhere |

This is an operator convenience you apply from the outside. The SKILL.md deliberately never references any native loop tool, so the skill stays fully portable — on a host with no such feature, you just re-invoke `--resume` yourself.

## 11. How a gauntlet ends

In order of precedence, a round's gate check ends things when:

1. **Success condition met** → one final fresh **integration critic** inspects the whole game for seams and consistency → report DONE with the evidence summary.
2. **The stall ladder reaches STALLED** — an architectural change was forced after two flat rounds (or the same top gap twice) and still did not move the score → park + escalate, rather than burn rounds guessing at another big swing.
3. **A loop-card boundary fires** (total rounds exhausted, attempts-per-part hit without a new strategy, repeated blocker, permission needed) → park + escalate to you with specifics.
4. **The `--rounds` session cap is reached** → park cleanly and print `/bt-gauntlet --resume <name>`.

Deploy, spending, credentials, deletion, and messaging are always behind your explicit approval, no matter what the brief says.

## Quick reference

| Command | Effect |
| --- | --- |
| `/bt-gauntlet <brief>` | New gauntlet: interview → confirm card → loop (≤5 rounds) → park |
| `/bt-gauntlet --name:x --template:bounded --rounds:10 <brief>` | New named job, bounded template, 10-round session |
| `/bt-gauntlet --card:<file> [--rounds:N]` | New job from a pre-filled card, zero questions |
| `/bt-gauntlet --resume [x]` | Continue a job in any (brand-new) session |
| `/bt-gauntlet --status [x]` | Read-only: one job's detail, or the index of all jobs |
| `/bt-gauntlet --stop [x]` | Park a job deliberately, print its resume command |
