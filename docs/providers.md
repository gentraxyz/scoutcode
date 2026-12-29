# Providers

How Scout connects to each outside provider, what it installs, and how to move each one to a new version. Every
download is checked against SHA-256 hashes pinned in the source before anything runs, and everything goes in
`~/.scoutcode/runtime`.

Providers that run their own agent (Claude Code, Codex, Devin, Kiro, Antigravity, Mistral Vibe, CodeBuddy, MiniMax Code, Muse Code, OpenCode and Grok Build) are started one process per turn and spoken
to over the [Agent Client Protocol](https://agentclientprotocol.com) (`src/acp.rs`). They bring their own system
prompt; Scout sends the conversation as text, with the user's saved instructions.

## When the browser doesn't open

Most CLIs open the browser for their own sign-in, and that can fail without a word. So the sign-in's output is read for
the page it opened: the login command's stdout and stderr (Kiro, Codex, Claude Code, MiniMax Code), or the ACP
server's stderr while `authenticate` waits (`watch_pages`/`tell_page` in `src/acp.rs`; Devin's own server does the
same). The last `https://` address seen goes to the window as the sign-in's `url` (`Update::Page`, `SignIn.page`), and
`BrowserHelp` in `Accounts.tsx` offers "Open the sign-in page" and "Copy link". A CLI that prints nothing gets a hint
 after 8 seconds to look behind Scout or cancel and try again.

## Logins already on this PC

At start, `src/found.rs` looks for logins the user already has in each tool's usual place, and the UI offers them for
providers Scout isn't signed in to yet (`login.found`): a corner card (`FoundLogins.tsx`), and a "Use this PC's login"
button in `SetupSquares` and `SignInEntry`. Clicking it (`useFoundLogin`) copies the login into Scout's folder for the
provider, then runs its normal sign-in, which finds it. Scout's own login is never replaced.

- **Kept from looking like malware.** Only fixed paths are read (no searching the disk), no other program is started,
  no keychain, Credential Manager, registry or browser is touched, nothing is sent anywhere, and nothing is copied until
  the user clicks. SQLite files are opened read-only.
- **Only the provider's own login.** Codex: a ChatGPT sign-in in `~/.codex/auth.json` (its OpenAI API key is dropped).
  Claude Code: `claudeAiOauth` in `~/.claude/.credentials.json` (not its MCP sign-ins; on macOS it's in the keychain and
  isn't looked for), plus `oauthAccount` from `~/.claude.json`. Grok Build: `https://auth.x.ai::…` entries in
  `~/.grok/auth.json`. OpenCode: the `opencode` and `opencode-go` keys of `~/.local/share/opencode/auth.json` (never
  other providers' keys) and console accounts on opencode.ai in its `opencode.db`, which go into Scout's database after
  Scout's OpenCode creates it. MiniMax Code: the global login in `~/.minimax/auth/prod/en` (not China's). `CODEX_HOME`, `CLAUDE_CONFIG_DIR`,
  `GROK_HOME`, `XDG_DATA_HOME` and `MINIMAX_DATA_DIR` move those, as they do for the tools.
- Kiro (its token in `kiro-cli/data.sqlite3`), Muse Code (`~/.config/muse/auth.json`), and Mistral Vibe (a key in
  `~/.vibe/.env`) already share the PC's login, so nothing is copied: using it just turns them on.
- Copilot, Devin, CodeBuddy, Antigravity and Hermes aren't looked for: their logins belong to another app's OAuth client,
  or can't be told without running the tool.
- A copy shares the refresh token with the original. Providers that rotate refresh tokens (ChatGPT, Claude) can sign
  out whichever copy refreshes second; signing in again fixes it.
- `cargo test -- --ignored live_found --nocapture` prints what this PC has, without copying anything.

## Codex and Claude Code

Settings > Providers, the model menu or the first-run screen signs in to the user's own ChatGPT plan (Codex) or Claude Pro or
Max plan (Claude Code). Both agents only ship as npm packages, so `src/node.rs` first downloads Scout's own Node.js (about
30 MB, unpacking to about 100 MB, checked against the hashes in `src/node.rs`) to `~/.scoutcode/runtime/node`. Each agent is
then installed with `npm ci` from a lockfile Scout ships, `src/npm/codex` and `src/npm/claude`, which pins every package and
its SHA-512. npm refuses anything that doesn't match, no install scripts run, and the user's and machine's `.npmrc` and
`NODE_*`/`npm_config_*` variables are ignored. Codex comes to about 420 MB and Claude Code to about 370 MB.

- Both run through their Agent Client Protocol adapters, `@agentclientprotocol/codex-acp` (which starts `codex app-server`)
  and `@agentclientprotocol/claude-agent-acp` (which drives the Claude Code CLI bundled with the Agent SDK). They run their own
  tools, so Scout shows them and answers what they ask permission for, but their edits are outside Scout's diffs and undo.
- Sign-in runs the agent's own login, `codex login` or `claude auth login --claudeai`, which opens the browser. Scout passes on
  the page it prints in case the browser didn't open, and never sees the token.
- Scout's copies are separate from any other Codex or Claude Code on the PC: their sign-ins, settings and sessions are in
  `~/.scoutcode/runtime/codex-home` (`CODEX_HOME`) and `~/.scoutcode/runtime/claude-home` (`CLAUDE_CONFIG_DIR`). Every
  `CODEX_*`, `OPENAI_*`, `CLAUDE_*` and `ANTHROPIC_*` variable from outside is dropped, so an API key or another endpoint can't
  take over from the sign-in.
- **Modes.** Codex: Plan runs read-only (and turns on its plan collaboration mode), Accept edits and Auto run
  `workspace-write` (Scout's auto review covers commands instead of Codex's own), and Yolo runs with full access.
  Claude Code: its `default`, `acceptEdits`,
  `plan`, `auto` and `bypassPermissions` modes. A mode the session doesn't offer falls back to asking (Claude Code) or stops the
  turn (Codex), never to more access.
- **A project's own Claude Code code stays off.** Each session is made with `settingSources: []` and `strictMcpConfig`, so a
  repo's `.claude/settings.json`, hooks, plugins and `.mcp.json` don't load, and with `persistSession: false`. Codex only loads a
  project's `.codex` settings and hooks for a trusted project, and nothing is trusted in Scout's home.

**Updating:** regenerate a lockfile with `npm install --ignore-scripts --save-exact <adapter>@<version>` in an empty folder,
copy `package.json` and `package-lock.json` into `src/npm/<agent>` (keeping the `scout-<agent>` name), and change `version` in
`src/codex.rs` or `src/claude.rs`. `cargo test the_lockfiles_match_their_packages` checks every package is pinned, from npm, and
has no install script. For Node, take the version and hashes from `https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt` for
`VERSION` and `PACKAGES` in `src/node.rs`. Then run `SCOUT_HOME=<temp> cargo test -- --ignored live_node_agents --nocapture`.
Read the adapters' changelogs for changes to their config option ids (`model`, `reasoning_effort`, `effort`, `mode`,
`collaboration_mode`) and session `_meta`.

## GitHub Copilot

Settings > Providers signs in to the user's own GitHub account with Scout's OAuth App (device flow). That also downloads
GitHub's runtime (about 150 MB, checked against the hashes in `src/copilot.rs`) to `~/.scoutcode/runtime`, which needs no
Node. Scout's tools and permissions do the work; the runtime's own tools are off.

**Updating:** change the `github-copilot-sdk` version in `Cargo.toml` together with `VERSION` and `PACKAGES` in
`src/copilot.rs`. The first build also downloads the runtime to a per-user cache: the crate's build script does it, and
Scout's binary doesn't contain it.

## Devin

Settings > Providers downloads Cognition's Devin CLI (about 75 MB, unpacking to about 200 MB, checked against the hashes in
`src/devin.rs`) to `~/.scoutcode/runtime/devin` and signs in with the browser. `src/devin.rs` runs it as `devin acp`.
Devin works in the user's own account and plan.

- Scout offers ACP's file and terminal calls, so Devin's reads, writes and commands come back here and go through Scout's
  permissions, diffs and undo. Searches and any web or MCP tools run inside Devin; Scout only shows them, and asks first
  when Devin asks for permission.
- A chat's Devin session is kept between turns (`Session.cli`): the next turn loads it with `session/load` and sends only
  the new message, so Devin's context and cache carry on. While a chat is on Devin, Scout doesn't prune or compact it.
  When Scout's messages no longer match the session (undo, rewind, compaction, another provider, a failed turn, a
  switch to `auto`), the turn starts a new session with the conversation as text and deletes the old one. Deleting
  the chat deletes its session.
- Devin reads `AGENTS.md` and its own settings.
- The CLI keeps the token and Scout never sees it. On Windows nothing moves where it's kept (`XDG_*` and `APPDATA` are
  ignored, and overriding `USERPROFILE` stops the CLI), so the sign-in is shared with any other Devin CLI on the PC.

**Updating:** take the version and the archive URLs from the
[ACP registry](https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json), then change `VERSION` and hash each
archive for `ARCHIVES` in `src/devin.rs`. Read `devin acp --help`, and run `cargo test -- --ignored live_devin --nocapture`
while signed in: the CLI's ACP extensions aren't documented, so a new version can change them.

## Kiro

Settings > Providers downloads AWS's Kiro CLI (about 330 MB on Windows, unpacking to about 470 MB, checked against the hashes
in `src/kiro.rs`) to `~/.scoutcode/runtime/kiro` and signs in with the browser. On Windows the only package is an MSI, which
is unpacked with `msiexec /a` and never installed. `src/kiro.rs` runs it as `kiro-cli acp --agent-engine=v3`. Kiro works
in the user's own account and plan.

- Kiro runs its own tools and offers no file or terminal calls, so Scout shows them and answers what it asks permission
  for, but its edits are outside Scout's diffs and undo. Each session turns its `autopilot` off, so that it asks first,
  unless the mode is Yolo. Each also turns `contentCollection` off.
- The CLI keeps the token and Scout never sees it. The sign-in is shared with any other Kiro CLI on the PC.

**Updating:** take the version and the hashes from Kiro's
[release manifest](https://prod.download.cli.kiro.dev/stable/latest/manifest.json), and change `VERSION` and `PACKAGES` in
`src/kiro.rs`. Read `kiro-cli acp --help` and the [ACP migration guide](https://kiro.dev/docs/cli/v3/acp-migration/), and run
`cargo test -- --ignored live_kiro --nocapture` while signed in.

## Antigravity

Settings > Providers downloads Google's own Antigravity ACP server (about 100 MB, unpacking to about 210 MB, checked against
the hashes in `src/antigravity.rs`) from `dl.google.com` to `~/.scoutcode/runtime/antigravity`, and signs in with Google in the
browser. It works in the user's own Google account and plan.

- **Run the way T3 Code runs it.** Google's terms don't allow using an Antigravity login through other software (proxies,
  reused OAuth tokens). So the only thing Scout does is start Google's own CLI from the official ACP registry and talk ACP to
  it: the sign-in is the CLI's own `authenticate`, the CLI keeps the login, and every request to Google comes from it. Scout
  never reads the token, never calls Antigravity's backend and runs no proxy. Keep it that way: never add a direct API path.
- It runs its own tools, so Scout shows them and answers what it asks permission for, but its edits are outside Scout's diffs
  and undo. Models, modes and effort are only set where the session offers them (`acp::start_with`).
- Sign-out asks the server's own `logout` extension, where the version has one, and turns Antigravity off in Scout.

**Updating:** take the version, URLs and hashes from the registry's
[`antigravity-acp/agent.json`](https://github.com/agentclientprotocol/registry/blob/main/antigravity-acp/agent.json) and change
`VERSION` and `PACKAGES`. Run `SCOUT_HOME=<temp> cargo test -- --ignored live_antigravity --nocapture`, which prints what
`initialize` and `session/new` return, so a change to its sign-in methods or model list shows up.

## Mistral Vibe

Settings > Providers downloads Mistral's `vibe-acp` (about 95 MB, checked against the hashes in `src/vibe.rs`) from Mistral's
GitHub releases to `~/.scoutcode/runtime/vibe`, and signs in through Mistral AI Studio in the browser with ACP's `authenticate`
(`browser-auth`). It works in the user's own Mistral account.

- Vibe keeps the key it makes in the system keyring or `~/.vibe/.env`, shared with any other Vibe on the PC; `MISTRAL_API_KEY`
  works too. `_auth/status` tells if it's signed in and `_auth/signOut` removes the key. Its `~/.vibe` settings, agents and
  skills apply.
- Its modes are its agents: Accept edits runs `accept-edits`, Auto `smart-approve`, Yolo `auto-approve`, and Plan `plan`. Its
  models and thinking level are config options. Finished sessions are removed with its `_session/delete` extension.

**Updating:** take the version, URLs and hashes from the registry's
[`mistral-vibe/agent.json`](https://github.com/agentclientprotocol/registry/blob/main/mistral-vibe/agent.json), change `VERSION`
and `PACKAGES`, read `vibe/acp/agent.py` for changed auth methods or config option ids, and run
`SCOUT_HOME=<temp> cargo test -- --ignored live_vibe --nocapture`.

## CodeBuddy

Tencent's CodeBuddy Code CLI (`@tencent-ai/codebuddy-code`) comes from npm like Codex and Claude Code: pinned by
`src/npm/codebuddy/package-lock.json`, installed with scripts off to `~/.scoutcode/runtime/codebuddy` (about 300 MB) and run
on Scout's own Node with `--acp`. It works in the user's own CodeBuddy account.

- It signs in with ACP's `authenticate`, using its `external` method (CodeBuddy's own browser login, through Google or
  GitHub). Its `internal`, `iOA` and `selfhosted` methods are for Tencent staff and enterprise installs and are never picked.
  It's signed in when it can start a session.
- It keeps the login itself, shared with any other CodeBuddy on the PC. Sign-out runs its `logout`.
- Models, modes and effort are only set where the session offers them (`acp::start_with`).

**Updating:** take the version from the registry's
[`codebuddy-code/agent.json`](https://github.com/agentclientprotocol/registry/blob/main/codebuddy-code/agent.json), change
`src/npm/codebuddy/package.json` and the version in `src/codebuddy.rs`, and run `npm install --package-lock-only
--ignore-scripts` in `src/npm/codebuddy`.

## MiniMax Code

MiniMax's CLI (`@minimax-ai/code`, `mcode`) comes from npm like Codex and Claude Code: pinned by
`src/npm/minimax/package-lock.json`, installed with scripts off to `~/.scoutcode/runtime/minimax` (about 310 MB) and run on
Scout's own Node as `mcode acp`. It works in the user's own MiniMax account, on its credits or plan.

- **Not the registry's package.** The ACP registry lists `@minimax-ai/code-acp`, a launcher that installs the CLI with npm
  when it first runs, into `~/.minimax-code`, with nothing pinned. Scout installs the CLI itself, so every package is in
  the lockfile.
- **The SQLite binding is downloaded apart.** The CLI can't start a session without better-sqlite3's compiled binding,
  which npm only gets by running better-sqlite3's install script. Scout downloads it from better-sqlite3's GitHub release
  instead, checked against the hashes in `src/minimax.rs`, and puts it where better-sqlite3 looks. It's built for one
  Node ABI, so `ABI` and `BINDINGS` change with Node's major version in `src/node.rs` (a test says so).
- It signs in with its own `mcode login --region global`, which opens the browser and prints the page, as Codex's and
  Claude Code's logins do. Its ACP sign-in methods are for a terminal or an API key, so they aren't used. Mainland China
  accounts (`--region cn`) are a separate service and aren't offered.
- Scout's copy is separate from any other MiniMax Code on the PC: its sign-in, settings and sessions are in
  `~/.scoutcode/runtime/minimax-home`, through `MINIMAX_DATA_DIR`. Every `MCODE_*`, `MINIMAX_*` and `MAVIS_*` variable
  from outside is dropped, so an API key or another folder can't take over from the sign-in. A new folder gets a
  `config.yaml` that asks first (`permissionMode: default`) and turns its data contribution off.
- **How much it asks is a setting, not a mode.** Its `permissionMode` option is set for each session: `default` (it asks
  about every tool) unless Scout's mode is Auto (`auto`: it asks about what it finds risky) or Yolo (`bypassPermissions`).
  When a session doesn't offer the option, only Yolo runs. Plan and one-off answers also use its `plan` mode. The model
  and `thinkingEffort` are config options too.
- Sign-out runs its `logout`, which also opens MiniMax's sign-out page in the browser, so the browser is signed out too.
- It has no call or command to delete a session, so finished sessions stay in its own history in `minimax-home`.

**Updating:** pick the version of `@minimax-ai/code` (the registry's
[`minimax-code/agent.json`](https://github.com/agentclientprotocol/registry/blob/main/minimax-code/agent.json) names the
launcher's, which matches), change `src/npm/minimax/package.json` and the version in `src/minimax.rs`, and run
`npm install --package-lock-only --ignore-scripts` in `src/npm/minimax`. If better-sqlite3 moved, change `SQLITE` and copy
each binding's `digest` from `https://api.github.com/repos/WiseLibs/better-sqlite3/releases/tags/v<version>`. Then run
`SCOUT_HOME=<temp> cargo test -- --ignored live_minimax --nocapture`, which installs it and checks that a session gets as
far as asking for the sign-in. It can't cover signing in or a real turn, which need an account.

## Muse Code

Settings > Providers or the model menu downloads Meta's `muse` binary (about 410 MB, checked against the hashes in
`src/muse.rs`) from Meta's download server to `~/.scoutcode/runtime/muse`, and runs it as `muse acp --no-session-log`.
It's paid: it works in the user's own Meta account, on a Muse Code subscription or pay-as-you-go credit.

- It signs in with ACP's `authenticate` (`muse-login`), a device code. Scout can't show a link from the agent (ACP's URL
  elicitation), so the call fails at once with the page and the code in its message, and the login keeps running in
  that server. Scout opens the page, shows the code, and asks the same server for a session every 3 s until one opens.
- The login is in `~/.config/muse`, shared with any other Muse Code on the PC, and Scout never sees it. ACP can't sign
  out, so sign-out runs `muse logout`. A `META_API_KEY` in the environment wins over the login, as in the CLI.
- Outside `MUSE_*` variables are dropped (`MUSE_EXPERIMENTAL_SDK_ENABLED=off` would turn `muse acp` off) and
  `MUSE_EXPERIMENTAL_ACP=on` is set, as the registry does. `muse acp` is experimental and can change in any release.
- **Its modes are approval modes only:** Yolo runs `allowAll`, Auto `onRequest`, Accept edits
  `promptUnmatched` (its default), and Plan and one-off answers `denyUnmatched`, since it has no plan or read-only mode.
- It runs its own tools, so Scout shows them and answers what it asks permission for, but its edits are outside Scout's
  diffs and undo. A project's own skills and rules don't load (no `--trust-workspace`).
- ACP can't delete a session, so sessions stay in memory (`--no-session-log`) and nothing piles up in its history.
- Its usage (the plan's 5-hour and weekly allowance, in percent used) comes from `muse usage --json`, which starts no
  model turn (`muse::fetch_limits` → `quota::record_muse`). Settings > Usage asks for it, and so does the 30 s poll
  while a Muse Code model is picked, at most every two minutes. Pay-as-you-go has no allowance; its `hint` is shown.

**Updating:** take the version, build, URLs and hashes from the registry's
[`muse-code/agent.json`](https://github.com/agentclientprotocol/registry/blob/main/muse-code/agent.json) and change
`VERSION`, `BUILD` and `PACKAGES`. Read `muse acp --help` and Meta's
[Editors over ACP](https://meta-models.github.io/muse-code-sdk/next/guides/editors-acp/) guide for changed mode ids or
sign-in, and run `SCOUT_HOME=<temp> cargo test -- --ignored live_muse --nocapture`.

## Freebuff

Freebuff is CLI-only: Scout doesn't run its models or send it anything. Its terms forbid wrappers and automation, so
don't add a way for Scout to drive it.

- **Open Freebuff** (the model menu's Freebuff tab, or Settings > Providers > Freebuff) opens Codebuff's own
  `freebuff` terminal UI in a panel tab (`cli:freebuff`): `Terminal::start` with `program: "freebuff"` (`dock.rs`,
  `freebuff::cli`). The user types to it as in any terminal. It's free, paid for by ads, on the user's own Freebuff
  account, and it signs in from its own screen.
- The first open downloads the CLI (about 50 MB, 125 MB unpacked, checked against the hashes in `src/freebuff.rs`)
  from codebuff.com to `~/.scoutcode/runtime/freebuff`. Its login, settings and chats are in
  `~/.scoutcode/runtime/freebuff-home` (`FREEBUFF_CONFIG_DIR`), apart from any other Freebuff on the PC. Outside
  `CODEBUFF_*`, `FREEBUFF_*` and `NEXT_PUBLIC_*` variables are dropped, so an API key or a development server can't
  take over.
- **Hide ads in the CLI** (a switch on the same page and in Settings, off by default, localStorage
  `scout.hideFreebuffAds`) covers Freebuff's ads in that tab with a plain yellow "Ads blocked" box
  (`src/FreebuffAds.ts` in the UI, drawn over xterm's screen; clicks on it stop there). **Freebuff agreed to this in
  writing (Dec 2026) on one condition: nothing of ours in the ad's place**, so never put Scout's own promotion, links
  or anything but the label there. `findAds` finds them from the screen alone, matching
  `cli/src/components/ad-banner.tsx`: rounded boxes whose first row ends in "Ad" (0.2.38 adds its report button:
  "Ad [Report 1]", "[Sending… 1]", "[Reported 1]", "[Retry 1]") or starts "Sponsored · " / ends "Sponsored", and the
  link ad (underlined text, then a dim "Ad"). In 0.2.38 the card is the only display ad. Not covered: the model's own
  answers, which can recommend Gravity Index services (`gravity_index` tool, paid placements) and draw them as
  `render_ui` link buttons ("… ↗" in a rounded box, no "Ad" label). The 0.2.38 source commit (npm `gitHead`) isn't
  public; its minified JS is readable inside `freebuff.exe`. Check it against that file when updating the CLI.
- **Freebuff UI** (a switch next to it, off by default, localStorage `scout.freebuffUi`; `src/FreebuffUi.tsx`): in a
  Freebuff chat, Scout shows the conversation in its own look over the upper part of Freebuff's screen. It's read from
  Freebuff's saved `chat-messages.json` (`freebuff::history`, Tauri command `freebuff_history`, asked every 1.5 s;
  Freebuff saves at each step of a turn, so an answer appears step by step, not word by word). Freebuff's prompt area
  is left as it is: `promptTop` finds the lowest rounded box that starts in column 0 (the input) and keeps the ad card
  on top of it and the lines under it, so the user still types in Freebuff's own box and the ad stays on screen (or
  its "Ads blocked" box). Scout only reads and draws; it sends Freebuff nothing. Nothing is covered on the start
  screen (no messages yet) or when there's no prompt box (the login). The terminal button on the chat uncovers
  Freebuff's whole screen, for anything it shows above its box (menus, questions). `render_ui` link buttons stay, as
  links; `suggest_followups` are left out, since pressing one would send a prompt. Check `promptTop` and the block
  types in `shown_message` against the binary when updating the CLI.

**Updating:** take the version from `npm view freebuff version` and the hashes from `binaryChecksums` in that package's
`package.json`, and change `VERSION` and `PACKAGES` in `src/freebuff.rs`. Check `findAds` against
[CodebuffAI/codebuff](https://github.com/CodebuffAI/codebuff) `cli/src/components/ad-banner.tsx`.

## Command Code

**Command Code** is an additional provider like Vercel AI Gateway: the user's own API key (the same key its CLI uses,
made at https://commandcode.ai/settings/keys), sent to its OpenAI-compatible
[Provider API](https://commandcode.ai/docs/provider) at `https://api.commandcode.ai/provider/v1`. Scout doesn't run
its CLI or act as one. A saved `provider: "commandcode"` from the old CLI integration moves back to ScoutCode until a
key is linked (`config.rs`).

- **Billing** ([pricing](https://commandcode.ai/pricing)): the GOAT plan ($10 a month) and higher pay requests from
  the plan's allowance, per model; Go and accounts without a plan pay from credits.
- **The model list is public**: `GET /models` says which endpoints serve each model, and `/models?view=client` (the
  catalog) gives each one's `category`, `minimumPlan`, prices and inputs. `commandcode::listing` keeps models that
  `/chat/completions` serves and aren't `hidden` (so no Claude models: they only take Anthropic's `/messages`), free
  ones first, then those GOAT pays for, then the rest, each saying which plan's allowance covers it. A signed-out tab
  shows the list locked.
- Neither list checks the key, and linking doesn't either, as for the other additional providers: a bad key fails
  the first chat with a 401 ("Invalid 'Authorization' header or token.").
- It says its 5-hour and weekly limits only behind the user's key, so Scout doesn't show them.

**Testing:** `cargo test -- --ignored live_commandcode_catalog --nocapture` reads the real list. A real chat needs a
key.

## OpenCode

Settings > Providers or the model menu downloads OpenCode's CLI (about 80 MB, unpacking to about 200 MB, checked against the
hashes in `src/opencode.rs`) to `~/.scoutcode/runtime/opencode`. `src/opencode.rs` runs it as `opencode acp --pure`. Its free
models need no account. `opencode console login`, OpenCode's own device sign-in, adds an account's paid models.

- OpenCode runs its own tools, so Scout shows them and answers what it asks permission for, but its edits are outside
  Scout's diffs and undo. `OPENCODE_PERMISSION` makes it ask about everything that isn't only looking.
- `OPENCODE_DISABLE_PROJECT_CONFIG` has to stay on: a repo's `opencode.json` otherwise wins over `OPENCODE_PERMISSION` and
  can turn off every question.
- **A project's own OpenCode code is refused.** OpenCode runs `.opencode/plugin*/*` as each prompt starts, before anything is
  asked, whatever `--pure` and `OPENCODE_DISABLE_PROJECT_CONFIG` say (`packages/core/src/config.ts` has no check as of
  1.19.5), and agents can change what's asked. So `project_code` looks first, every turn, and Scout doesn't start OpenCode
  in a project that has any. Check this again with each new version.
- Scout's copy is separate from any other OpenCode on the PC: its sign-in, settings and history are in
  `~/.scoutcode/runtime/opencode-home`, through the `XDG_*` variables, and every `OPENCODE_*` variable from outside is dropped.
- A finished session is deleted from its history with `opencode session delete`, since ACP has no call for that.
- When a model refuses, such as past a free limit, the turn ends normally with no text and the reason only in OpenCode's log.

**Updating:** take the version and the SHA-256 digests from
[its GitHub release](https://github.com/anomalyco/opencode/releases), and change `VERSION` and `PACKAGES` in `src/opencode.rs`.
Free models need 1.18.0 or newer. Then run this, which checks all of the above against the real CLI in a throwaway home:
`SCOUT_HOME=<temp> cargo test -- --ignored live_opencode --nocapture`. It can't cover signing in, which needs an account.

## Grok Build

Settings > Providers or the model menu downloads xAI's Grok Build CLI (about 50 MB from npm, unpacking to about 150-175 MB,
checked against the hashes in `src/grok.rs`) to `~/.scoutcode/runtime/grok`. `src/grok.rs` runs it as
`grok agent --no-leader stdio`. It works on a Grok sign-in, through `grok login --device-auth`, or on an xAI key saved in
Scout, passed as `XAI_API_KEY`. With both, the CLI uses the sign-in.

- Grok Build runs its own tools, so Scout shows them and answers what it asks permission for, but its edits are outside Scout's
  diffs and undo. It doesn't ask about what it counts as read-only, including `mkdir` and `touch`.
- **A project's own Grok code stays off because the folder is never trusted.** Hooks, plugins, MCP and LSP servers, agents,
  skills, permission rules and `AGENTS.md` all wait on folder trust, which only `--trust` or a prompt can grant, and Scout does
  neither. `GROK_FOLDER_TRUST=0` would turn the check off, so every `GROK_*` variable from outside is dropped.
- **The home folder and drive roots are refused.** The CLI treats them as trusted without asking, and a repo's hooks and MCP
  servers really do run there as of 1.0.70, so `start` doesn't run it in them. Check this again with each new version.
- Scout's copy is separate from any other Grok on the PC: its sign-in, settings and history are in
  `~/.scoutcode/runtime/grok-home`, through `GROK_HOME`. `src/grok.rs` rewrites its `config.toml` before every run, which turns
  off Claude Code and Cursor compatibility, updates, telemetry and remembered approvals.
- It still loads the permission rules in `~/.claude/settings.json`, and no setting stops that. As of 1.0.70 they didn't skip
  Scout's question for a shell command, even with `Bash(*)` allowed and `defaultMode` on `bypassPermissions`.
- Refusing a tool ends Grok's turn with `cancelled`, so `acp_run` tells that apart from the user stopping it.
- A finished session is deleted from its history with `grok sessions delete`, since ACP has no call for that. It also asks
  the model for a session title on each new session, which a key pays for.
- The ACP handshake only offers `xai.api_key` once a request to `/v1/api-key` accepts the key, so a bad key shows up as
  "Authentication required".

**Updating:** use the `latest` tag of `@xai-official/grok` on npm (`alpha` is ahead of it), hash each
`@xai-official/grok-<platform>` package for `PACKAGES`, and change `VERSION` in `src/grok.rs`. A package's own `latest` tag is
out of date, so ask for the version by name. Then run this, which checks all of the above against the real CLI in a throwaway
home: `SCOUT_HOME=<temp> SCOUT_GROK_TEST_KEY=<key> cargo test -- --ignored live_grok --nocapture`. It can't cover signing in.

## Hermes

Settings > Providers or the model menu connects the user's own Nous Portal account, by device sign-in or an API key saved in Scout.
With both, the sign-in is used. Nothing is installed: `src/hermes.rs` handles the sign-in, and requests go straight to
`https://inference-api.nousresearch.com/v1` like any other OpenAI-style provider, so Scout's tools, permissions, diffs and undo
all apply. The model menu lists Nous' public catalog, models with tools only, free ones first.

- **Refresh tokens are single-use.** Using one twice makes Nous revoke the sign-in, so every refresh happens under one lock, from
  what's in `~/.scoutcode/hermes-login.json`, and the new pair is saved before its token is used. Only an explicit refusal ends a
  sign-in. An outage or Nous' firewall (`x-vercel-mitigated`) keeps it. Two running copies of Scout wouldn't share that lock.
- The sign-in uses Hermes' own client ID, `hermes-cli`. The user agent still says it's Scout.
- [hermes-agent#47950](https://github.com/NousResearch/hermes-agent/issues/47950) reports that accounts with no plan or credit never
  get an approval button, so the code expires. Scout says so when that happens and offers the key.
- **Scout doesn't use Nous' no-account free tier** (`nous/welcome` on `welcome-api.nousresearch.com`). It's a trial for Hermes'
  own desktop app, once per OS user, behind a browser check, and Nous' terms forbid creating accounts by automation (§10.1).
- Nous may train on what's sent unless Privacy Mode is on for the account (§12.3), so the tab says so.

**Testing:** `cargo test hermes` covers refreshing against a stand-in server, and
`cargo test -- --ignored live_hermes --nocapture` reads the real catalog. Neither can cover signing in or a real chat,
which need an account.

## Cohere

**Cohere** is an additional provider like Google AI Studio: the user's own key from dashboard.cohere.com (a free trial key
works, rate-limited with a monthly cap), sent to Cohere's OpenAI-compatible API at `https://api.cohere.ai/compatibility/v1`.

- **The model list comes from Cohere's own API** (`GET https://api.cohere.com/v1/models?endpoint=chat`), which the
  compatibility API doesn't document. `cohere_listing` keeps the models whose `features` include tool use.
- **No `reasoning_effort`.** Cohere takes only `none` and `high` and refuses it on models that don't reason, so Scout
  leaves it out there.

**Testing:** `cargo test cohere` covers reading the list. A real chat needs a key.

## Experiential Labs

**Experiential Labs** is an additional provider like Google AI Studio: the user's own `xpl_…` key from
platform.experientiallabs.ai, sent to its OpenAI-compatible gateway at `https://api.experientiallabs.ai/v1`.

- **The model list is two reads.** `GET /v1/models` with the key says which slugs it may call, with nothing but ids, so
  `experiential_listing` fills in names, context, vision and prices from the public catalog (`GET /api/models`, paged).
  It keeps active chat models that take tools. Retired, `-batch`, image/video and decision models are left out.
- **Prices** are the cheapest route Experiential pays for (`host_managed`), from its nano-USD fields. A route on the user's
  own provider key (BYOK) bills them at that provider's price instead.
- **Free promotions** (`promotions[].free` in the catalog) are listed again as `<slug>:free`, which Experiential stops at
  the allowance instead of billing. The plain slug of the same model is billed.

**Testing:** `cargo test experiential` covers reading the list, and
`EXPLABS_API_KEY=xpl_… cargo test -- --ignored live_experiential --nocapture` reads the real one.

## DeepSeek API

**DeepSeek API** is an additional provider like Google AI Studio: the user's own key from platform.deepseek.com, sent
straight to `https://api.deepseek.com/v1`, OpenAI-style, so Scout's tools, permissions, diffs and undo all apply.

There is no DeepSeek Web provider any more. It drove the user's chat.deepseek.com account through the website, and
DeepSeek bans accounts that do that.

## Cloudflare Workers AI

**Cloudflare Workers AI** is an additional provider like Google AI Studio, with one difference: its address names the
account, `https://api.cloudflare.com/client/v4/accounts/<account ID>/ai/v1`. So it asks for two things, the account ID
and an API token with the Workers AI permission (the dashboard's Workers AI > Use REST API shows both), and saves them
together (`LinkedProvider::account`, `AdditionalProvider::account_hint`). The account ID goes into every request's
address, so `config::account_for` only takes its 32 hex digits.

- **The model list is the account's catalog** (`GET .../ai/models/search?task=Text%20Generation`), since the
  OpenAI-compatible API only documents chat and embeddings. `cloudflare_listing` keeps the models whose
  `function_calling` property is true and reads the context size and the price per million tokens from the others.
- **Free up to 10,000 Neurons a day** on every account. Past that, requests fail unless the account is on Workers Paid.
  The prices shown are Cloudflare's, as if nothing were free.
- **No `stream_options`.** Gentra leaves it out for Cloudflare, so Scout does too.
- Its errors come as `{"errors": [{"message"}]}`, which `error_from` reads.

**Testing:** `cargo test cloudflare` covers reading the list, the account ID and the address. A real chat needs a
token: none has been run from Scout yet.

## Z.ai API

**Z.ai API** is an additional provider like Google AI Studio: the user's own key from z.ai, sent to its general API at
`https://api.z.ai/api/paas/v4`. The GLM Coding Plan has its own endpoint and isn't used.

- **The model list has only ids**, so `zai_listing` adds the prices Z.ai publishes (`ZAI_PRICES`, from
  docs.z.ai/guides/overview/pricing), which is also how the free models (GLM-4.7-Flash, GLM-4.5-Flash, GLM-4.6V-Flash)
  are told apart. A model that isn't in the table shows no price and is never called free. Image, video, speech and
  embedding models are left out.
- **With no list** (a 404 or 405, which Gentra met on some deployments), the models are the ones in `ZAI_PRICES`.

**Updating:** when Z.ai changes its prices or adds models, change `ZAI_PRICES` here and `ZAI_MODELS` in Gentra
(`gentrawebsite/src/lib/providers.ts`).

**Testing:** `cargo test zai` covers reading the list. A real chat needs a key: none has been run from Scout yet.

## Agnes AI

**Agnes AI** is an additional provider like Google AI Studio: the user's own key, sent to its OpenAI-compatible API at
`https://apihub.agnes-ai.com/v1`. Gentra has it too (`agnes` in `gentrawebsite/src/lib/providers.ts`), and Scout
sends what Gentra does.

- **The model list has only ids** (and needs the key), so `agnes_listing` adds the prices Agnes AI publishes
  (`AGNES_PRICES`): the Flash models are free on the default plan, rate limited per minute; the Pro models are billed.
  A model that isn't in the table shows no price and is never called free. Video models are left out.
- **No `parallel_tool_calls` or `reasoning_effort`** (`agnes_body`). The effort setting turns a Flash model's thinking
  on or off through `chat_template_kwargs.enable_thinking`; the Pro models always reason.

**Updating:** when Agnes AI changes its prices or adds models, change `AGNES_PRICES` here and `AGNES_MODELS` in Gentra.

**Testing:** `cargo test agnes` covers the list and the request. A real chat needs a key: none has been run from Scout yet.

## Vercel AI Gateway

**Vercel AI Gateway** is an additional provider like Google AI Studio: the user's own AI Gateway key, sent to its
OpenAI-compatible API at `https://ai-gateway.vercel.sh/v1`. Gentra has it too (`vercel` in
`gentrawebsite/src/lib/providers.ts`).

- **The model list is public** and complete (names, context, modalities, `supported_parameters`, USD-per-token
  prices as strings), so a signed-out tab shows it locked (`preview_models` in core.rs), and linking checks the key
  on `GET /credits` instead. `vercel_listing` keeps `type: "language"` models that answer only text and take tools,
  and leaves out `-batch` ones (batch API only) and ones past `deprecated_at`.
- **Billing:** list price from the team's AI Gateway Credits; each team gets a monthly free allowance for some models
  (lower rate limits). The few models priced at 0 show as Free.
- `reasoning_effort` is taken as an alias of its `reasoning.effort`, so the request is sent as is.

**Testing:** `cargo test vercel` covers the list; `cargo test -- --ignored live_vercel --nocapture` reads the real
one. A real chat needs a key: none has been run from Scout yet.

## Groq

**Groq** is an additional provider like Google AI Studio: the user's own key from console.groq.com, sent to its
OpenAI-compatible API at `https://api.groq.com/openai/v1`. Gentra has it too (`groq` in
`gentrawebsite/src/lib/providers.ts`).

- **The model list needs the key** and has ids and `context_window`, but no prices, so no model shows one and none is
  called free (the free plan's limits are per account, not per model). `groq_listing` leaves out inactive models,
  speech models and the "compound" systems, which run Groq's own tools instead of Scout's, and marks the Llama 4
  models as taking images.
- **`reasoning_effort`** is only taken by Groq's reasoning models (Qwen 3.x, GPT-OSS), and Gentra strips it for the
  rest. Scout sends none to additional providers (`efforts::levels`), so nothing is stripped here.

**Testing:** `cargo test groq` covers reading the list. A real chat needs a key: none has been run from Scout yet.

## InferencePort AI

**InferencePort AI** is an additional provider like Vercel AI Gateway: the user's own key (`ipa_live_…`, from
console.inferenceport.ai), sent to its OpenAI-compatible API at `https://api.inferenceport.ai/v1`. Gentra has it too
(`inferenceport` in `gentrawebsite/src/lib/providers.ts`).

- **The model list is public** and complete (names, descriptions, context, modalities, `supported_features`,
  USD-per-token prices as strings), so a signed-out tab shows it locked (`preview_models` in core.rs), and linking
  checks the key on `GET /me` instead. `inferenceport_listing` keeps models that answer only text, bill per output
  token (the transcription ones don't) and take tools, and leaves out ones with `is_ready: false`. Unlike Gentra, it
  keeps chat models that also take audio in.
- **Billing:** every model is billed per token from prepaid credits; nothing is free, so the provider is marked Paid
  (`providerStatus` in `ui/src/Accounts.tsx`).

**Testing:** `cargo test inferenceport` covers the list; `cargo test -- --ignored live_inferenceport --nocapture`
reads the real one. A real chat needs a key: none has been run from Scout yet.

## OVH Cloud

**OVH Cloud** (AI Endpoints) works with no account: 2 requests a minute per model, with no key sent. Logging in to
OVH Cloud for a key raises that to 400, and needs a Public Cloud project with a payment method that OVH bills. The
provider's page says so once, in a note the user can close (`AdditionalProvider::key_note`, `KeyNote` in
`ui/src/Accounts.tsx`; closing it is kept in localStorage, `scout.keyNotesClosed`). The key itself is added in
Settings > Providers.

## Browser extension (Claude and Gemini connector setup)

`src/browser_ext.rs` and `src/browser_ext/` hold the Scout browser extension (MV3, Chrome or Edge). It only serves the
Claude connector setup (claude_setup.rs): `claude.js` runs on claude.ai and Gemini, and `background.js` does the real
clicks and typing that the setup needs, through Chrome's debugger.

- Settings writes it to `~/.scoutcode/scout-extension` with `scout.json` (port and token) for Load unpacked.
- The worker talks to Scout over `POST http://127.0.0.1:47615/claude/sync` (or another free port, written to
  `scout.json`). The server answers only requests with the token in `X-Scout-Token` and no web-page `Origin`. Its token
  is kept in `~/.scoutcode/browser-extension.json`.
- On Windows the setup first runs without the extension (claude_native.rs): UI Automation finds claude.ai's buttons and
  fields by name in the browser window in front. Scout's own cursor (`setup-cursor`, a click-through window) moves to each
  one, and the real cursor hops there only for the click and straight back. Keys are typed with the real keyboard, and
  buttons below the fold are scrolled to. Low-level input hooks hold back the user's clicks, wheel and keys over the
  browser while it works (no admin needed); Esc, the `setup-bar` window's Pause, or leaving the browser pauses it and
  gives the browser back. The setup card picks the browser: the default one unless another is chosen. When no browser
  with claude.ai comes to the front within 25 seconds, the job goes to the extension.

The setup has no automated tests: check it by running it against a signed-in claude.ai account.

## Local models (llama.cpp)

`src/local.rs` runs GGUF models on the user's own PC with llama.cpp's `llama-server`, which speaks OpenAI's API, so
turns go through `api::stream_chat` like any other provider. The provider id is `local` and model ids are
`local/<id>`. Settings are in `config.json` under `local`.

- **Runtime.** Scout pins one llama.cpp build (`BUILD`, now `b12110`) with a table of each platform's archives and
  GitHub's SHA-256 for each (`ALL_BACKENDS`). The user picks the GPU API: Vulkan, CUDA (two archives: the build and
  `cudart`) or CPU on Windows x64 and Linux; Adreno OpenCL, Vulkan or CPU on Windows on ARM; Metal on macOS. The one
  offered first is the table's first for the platform, or CUDA on a PC with NVIDIA's driver (`has_nvidia`:
  `nvcuda.dll` on Windows, `/proc/driver/nvidia` on Linux). Builds go in `~/.scoutcode/runtime/llama/<build>-<backend>/`.
- **Models.** A short curated list (`CURATED`: Q4_K_M GGUFs from Unsloth, and Tesslate's own for OmniCoder, all
  Apache-2.0) downloads from Hugging Face
  into `~/.scoutcode/models/`, checked against Hugging Face's SHA-256. Downloads come in 32 MB chunks, four at a time
  (one long connection to Hugging Face's CDN gets about a quarter of the line's speed); the finished chunks are listed
  in `<file>.part.done`, so a paused download carries on, and the hash is checked once the file is whole. The user can also add any `.gguf` file, which stays where it is.
- **Quick setup.** What most users see, in onboarding and in the model menu until there's a model: one Set up
  button (`localSetup` → `local::start_setup`) that installs the best build if none is installed, downloads the model
  Scout picked and moves the chat to it (`Ev::LocalModel(m, true)`), as one bar over both. It refuses up front when
  the drive is short (`free_space`: `GetDiskFreeSpaceExW`, or `df -Pk`). Any download without llama.cpp installed goes
  through it too. The pick (`local::recommend`) is by `local::hardware()`: the GPU with the most memory of its own (on
  Windows the display adapters' `HardwareInformation.qwMemorySize` in the registry; on Linux `nvidia-smi`, or amdgpu's
  `mem_info_vram_total`; less than 2 GB counts as no GPU), or on Apple silicon 60% of its memory. `PICKS`: Qwen3.8 27B
  from 20 GB, Gemma 4 12B from 10 GB, Qwen3.5 9B from 7 GB, else Qwen3.5 4B with at least 6 GB of memory, else none.
  Each curated model's `needs_mib` gives its fit (`local::fit`: good on the GPU or, under 4 GB, with 12 GB of memory;
  slow when it only fits with two thirds of the computer's memory added; else too big), shown on every model.
- **Hugging Face.** Under Get more models, a link or `owner/name` (`local::parse_hf`) lists a repo's GGUF files
  (`local_hf_files`: `/api/models/<repo>` for `gated`, then `/tree/main?recursive=1`; `local::hf_tree` leaves out
  `mmproj` files and the later parts of split models, and the first part is shown but can't be downloaded yet). A
  file downloads like a curated model, checked against its `lfs.oid`, into `models/hf/<owner>/<name>/`, with the id
  `hf-<repo>-<file>`. Gated and private repos are refused with a pointer to Add a GGUF file.
- **Where it's shown.** `ui/src/Local.tsx`'s `LocalSetup` has three modes: `onboarding` (quick setup, Scout's other
  models folded under "Choose a different model"), `menu` (quick setup, then Get more models behind the Local tab's
  button) and `settings` (your models, Get more models, and the build, offload, context and small-model settings
  under Advanced).
- **Server.** `local::ensure` starts `llama-server` on a free port on 127.0.0.1 with `-ngl auto` (llama.cpp's `--fit`
  puts as many layers on the GPU as fit) or the user's layer count, `-c <context>`, `-np 1`, `--jinja` (tool calls
  need the model's own template), `--api-key` with a random key made up for each start (llama-server allows every
  origin, so without one any web page in the browser could use it) and `-lv 4` (the level that logs offload). It
  waits for `/health`, reads "offloaded X/Y layers to GPU" from its log for
  Settings, and starts again when the model, layers, context or build changes. With automatic offload, a model that
  runs out of GPU memory while loading starts again leaving 2 GB, then 4 GB, free (`-fitt`): Adreno's OpenCL needs
  room beyond what llama.cpp's fit counts. It stops on Unload, when its model is
  removed, and when Scout quits; one a crashed Scout left running is ended at the next start (`server.pid`).
- **Speed.** More flags: `--cache-reuse 256` (when pruning rewrites an old message, the cache of what follows
  is shifted along, not worked out again), `--ctx-checkpoints 8` and `--checkpoint-min-step` at an eighth of the
  context, no less than 512 (`local::checkpoint_step`; models whose cache can only go back to a checkpoint, such as
  Qwen3.5's recurrent layers and Gemma's sliding window, otherwise get none in a small context and read a changed
  chat again from the start), `--cache-ram` at an eighth of the PC's memory, between 1 and 8 GB (`local::cache_ram`;
  llama.cpp's own 8 GB pushes the model out on a 16 GB PC), `--spec-type ngram-mod` (text the model repeats from the
  chat, like code quoted in an edit, is drafted from the chat and only checked; no draft model) and
  `--reasoning-budget` (`local.reasoningBudget`, 1024 tokens unless changed; 0 is no thinking, -1 no limit).
  `local::preload` loads the model when it's chosen and at startup if the chat is on one, but only when nothing is
  loaded, so a model in use is never swapped out. Starts are one at a time (`ENSURE`). With the chat's system prompt
  and tools (`Agent::local_prefix`), the preload then has llama-server read them (`local::warm`: a request for a reply
  to a stand-in message, dropped as the reply begins), so a first message on a CPU doesn't wait for them; not once a
  message has been sent.
- **Drafting.** llama-server's `timings` for each reply (`StreamResult::timings`) go to `local::observe`, which adds
  up what was drafted, accepted, read and written (`Drafts`). Once 1,500 tokens were drafted and 1,000 read,
  `Drafts::pays` decides: checking a drafted token costs about a prompt token's read (with a quarter more), and an
  accepted one saves writing a token. The answer is kept in `speed.json` (`ngram`), and a server started later goes
  without `ngram-mod` when it didn't pay, which happens on CPUs that read slowly.
- **GPU or CPU.** With automatic offload on a GPU build, a model's first start times a short completion
  (`local::measure`, llama-server's own `timings`) on the GPU and, unless the GPU is clearly quick (`clearly_gpu`), on
  the CPU with `-ngl 0`. The CPU is kept only when a usual step (1,500 tokens read, 300 written) is a tenth quicker
  there, which happens with built-in GPUs such as Adreno. The answer is kept per build and model in
  `runtime/llama/speed.json`; delete the file to measure again. A layer count the user sets is never measured.
- **Expert cache.** When the GPU wins on CUDA or Vulkan, a mixture-of-experts model (`n_expert` in its log) that kept
  more than a sixth of its weights in the computer's memory (its `model buffer size` lines; `local::worth_moe_cache`)
  is started once more with `--moe-cache-mib` at a tenth of the model's size (`local::moe_cache_size`) and measured
  again (`local::try_moe_cache`). It's kept only when a usual step is a tenth quicker, and the answer goes in
  `speed.json` (`moeCache`, 0 when it wasn't worth trying or lost). A model measured before this is tried at its next
  start. Never with a layer count the user sets.
- **Small models.** Only for local models: a tool preset (`none`, `essential`, `standard`, `full`; see
  `local::tool_names`; MCP tools and `task` only in `full`), one tool call per reply (`parallel_tool_calls: false`, and
  extra calls are dropped from the reply), a short system prompt (`prompt::short_system_prompt`), compaction at ¾ and
  pruning at ½ of the context size, and tool output capped to about an eighth of it (reading it is the wait before the next step).

To move to a new llama.cpp build: change `BUILD`, then copy each asset's name, size and `digest` from
`https://api.github.com/repos/ggml-org/llama.cpp/releases/tags/<build>` into `ALL_BACKENDS`. To change a curated
model, take its `size` and `lfs.oid` from `https://huggingface.co/api/models/<repo>/tree/main`, and set `needs_mib`
to the memory it runs in; to change which model setup picks, edit `PICKS`.
