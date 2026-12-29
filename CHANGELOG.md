# Changelog

Each release has a `## <version>` section, newest first, matching `version` in `Cargo.toml`. The first line under the
heading is the one-line summary shown beside "Restart to update"; everything after it is the changelog shown in
Settings > Updates and in "What's new". A release can't be published without its section.

## 0.4.2
Groq and InferencePort AI, Scout inside other apps, built-in Pinyin, and a safer, faster agent.

- New providers: add a Groq or InferencePort AI key. You can also add a provider of your own (OpenAI or Anthropic style) straight from the model menu's "Add a provider".
- Use Scout as an agent in other apps that speak ACP: run `Scout acp`, and pick the model, mode and effort there.
- Built-in Pinyin typing in every message box when Scout is in Chinese.
- Freebuff can show its conversation in Scout's own chat view (turn on "Freebuff UI" next to Hide ads). You still type in Freebuff's box.
- A new game, Provider Hop: jump over your linked providers' logos.
- The agent now asks before fetching a web page, and "Always" allows that site. Searching file contents no longer looks outside the project or into files that may hold keys.
- On Linux and macOS your keys are no longer kept in config.json, but in owner-only files.
- Shell commands return sooner, and a request stuck on rate limits gives up after about two minutes so you can switch provider.
- ScoutCode models run on Low or Medium effort; a higher setting uses Medium.
- Mission Control is simpler: the actions that had a shortcut moved to the command palette and right-click menus.
- Scout checks for updates every few hours instead of every 30 seconds.
- Fixed: on Linux and macOS, stopping a background command now also stops what it started.
- Fixed: saving settings from two places at once could lose one of the changes, and an unreadable config.json was overwritten. It's now kept as config.json.bad.

## 0.4.1
Vercel AI Gateway and Command Code, one effort setting for every model, and a forecast of how long your limits last.

- New providers: add a Vercel AI Gateway or Command Code key (Command Code's GOAT plan and up). Their models list in the model menu like any other provider's.
- Pick a reasoning effort once: each model runs on its nearest level, with Minimal, Extra high and Max where a model has them.
- The usage popover forecasts how long each limit lasts this session at your pace.
- A tray above the message box shows the chat's background commands, their output, and what the agent is waiting for.
- Freebuff opens its own terminal app as a chat in the sidebar, and Scout can cover its ads with a plain "Ads blocked" box.
- The model menu's "Add a provider" has a search box.
- If the sign-in browser window doesn't open, you can open the page from Scout or copy the link.
- Scout tells you when you're offline instead of failing quietly.
- Long chats reuse the provider's prompt cache better, so they're faster and cost less.
- Scout Agents are being retired: you can't make new ones, and the ones you have keep working for now.
- Fixed: Windows Defender could flag Scout's Start menu shortcut.

## 0.4.0
Muse Code, Freebuff and Agnes AI, logins found on this PC, and a smarter model search.

- New providers: sign in with your own Meta account for Muse Code, log in to Freebuff (free, paid for by ads), or add an Agnes AI key. Agnes AI's Flash models are marked free.
- Already signed in to Codex, Claude Code, Grok Build, OpenCode, MiniMax Code, Freebuff, Kiro, Muse Code or Mistral Vibe on this PC? Scout offers to use that login, so you don't sign in twice.
- Model search ranks exact and word-start matches first, then the providers you use most. Models of providers you haven't signed in to show up locked; click one to sign in.
- On a Home model or custom agent, the usage ring and its popover show each provider of the route in its own colour.
- When a request fails or is rate limited, the chat shows a card with the countdown and the try number while Scout retries.
- Home models and custom agents get icons and a right-click menu (use, edit, change or reset the order).
- Settings > MCP servers has a search box for apps.
- The Scout Season page shows every tier in one grid, with nothing to scroll sideways.
- "Invite friends" can be hidden from the sidebar, and a card invites you to the Scout Discord.
- Removed: marking chats and Code Agents done, Scout Enterprise teams, and the primary agent's face as the app icon.

## 0.3.7
Supabase in Scout, image previews in the editor, and agents that name their own chats.

- Settings > MCP servers adds Supabase: it signs in through your browser, and you can add a project and read-only mode to its URL.
- Images open in the editor and the Files panel (PNG, JPEG, GIF, WebP, BMP, ICO and AVIF), and a folder in a link opens in the file tree.
- Devin keeps its conversation between turns, so follow-ups are faster and don't resend the whole chat.
- Chats take the title their agent gives them (Claude Code, Codex, Copilot, Devin and more) instead of a fallback.
- A signed-out provider lists its models, locked, under the setup: click one to see what to connect. OpenRouter and NVIDIA catalogs load without a key.
- Admins can send a ScoutCode model through a Home model's routing when someone picks it in the ScoutCode tab.
- Settings > MCP servers shows each app as a tile in a grid, with your own server's form at the top.
- "Connect to Apps" is shown in the Agents view of the sidebar only.
- The app wears Scout's new mark on an amber tile.

## 0.3.6
More apps and providers: Obsidian, Figma, Meshy and SFXMint in Scout, plus CodeBuddy, MiniMax Code, Cloudflare Workers AI and Z.ai.

- Settings > MCP servers > Apps adds Obsidian (read, search and edit your vault's notes), Figma (build designs in code through the desktop app's Dev Mode server), Meshy (make 3D models, textures and animations) and SFXMint (find CC0 sound effects).
- New providers: sign in with your own Tencent CodeBuddy or MiniMax Code account, or add a Cloudflare Workers AI or Z.ai API key. Z.ai's free GLM models are marked free.
- OVH Cloud works without an account, and its page explains how logging in raises the limits.
- The model menu and Settings > Providers are tidier when you use extra providers.
- Updated translations and many small fixes.

## 0.3.5
Work in Roblox Studio and Blender from Scout, free models that keep going, and a quicker setup.

- Settings > MCP servers has a new Apps section: set up Roblox Studio or Blender in a click (or follow guided steps), then let Scout read and edit scripts, explore your game, script scenes and take screenshots. Tools that only look run without asking; anything that changes your place or scene asks first.
- Free models now try OpenCode Zen first and switch between providers mid-task, so you can keep coding without paying.
- Setup is shorter: drag the providers you want from the arc into your dock, finish any that need a sign-in as cards, then pick features and import Claude Code or Codex chats.
- A new welcome screen for free AI coding. No card or account needed.

## 0.3.4
A new Home page for your agents and code, tool calls that show up as they're written, and model logos everywhere.

- Home: one box to message your agents or start coding, with a switch between Agents and Code. In Code mode your agents become a row of faces and your code chats are listed under them.
- Tool calls appear in the chat while the model is still writing them, so you can see what it's about to run.
- Every model in the menu and the message box shows its maker's logo, with new logos for more makers.
- When a linked chatbot needs your OK for a tool, it asks in the chat the call belongs to.
- The Code Agents panel shows each agent's status dot before its title, and its buttons no longer cover the title.
- Closing the window now quits Scout.
- Updated translations and many small fixes.

## 0.3.3
Agents can hand work to Tasks you watch live, chats stream faster, and the Code Agents panel is a simple list.

- Tasks: an agent can start a sub-agent for part of a job. It asks first, with the title, model and prompt for you to edit, then its card shows each step as it goes and its report at the end.
- Chats with ScoutCode's models stream through a faster relay, so long answers don't stall.
- Connect to Apps: connect the apps your agents use yourself, for all agents or just one, from the foot of the Agents sidebar.
- The Code Agents panel is a plain list sorted by what needs you first, with Open and Done in its header.
- Mission Control is now the IDE, with editor tabs that keep their edits, quick open, a command palette and a terminal.
- Updated translations and many small fixes across Settings, the model menu and onboarding.

## 0.3.2
Code Agents start as soon as you ask, and their cards in chat show at a glance what each one is doing.

- The Code agent starts a Code Agent right away, in your folder with the model and mode from the message box. There's no Approve card to press first. Other agents still ask before they start coding tasks.
- A Code Agent's card in chat shows its folder and whether it's starting, working, waiting for you, done or stopped with an error. A small pulse shows while it works.
- Messages no longer show a timestamp under each one, so chats read more cleanly.
- The app's icon is the agents' yellow hexagon, and the Classic logo uses the same yellow.

## 0.3.1
Scout Season is easier to read, and a reminder to verify your account shows until you do.

- Scout Season: each reward shows its amount and whether it's balance or ScoutPass, and the mouse wheel scrolls the tiers sideways.
- A "Verify your account" reminder in the corner until you link Discord, Google or GitHub. Until then you get less of the weekly desktop credit and free-model requests.

## 0.3.0
A home for your agents: they persist, share memory, and ask before they start coding tasks.

- Agent home: a page of persistent agents, each with its own avatar. The coding agent moves to Code.
- Agents share one memory in the cloud, so what one learns is there for the others. Messages send instantly, with live updates.
- Agents use ScoutCode's models by default, and another model only when you name it.
- Before an agent starts a coding task, it asks you for the repository and the model, and you approve each start.
- Mission Control, Delta (the issue tracker and docs) and an Agent computer for each agent.
- Code agent access is always on, so there's no switch for it.

## 0.2.2
A built-in browser beside your chats, worktrees for new chats, and Google Antigravity and Mistral Vibe as providers.

- A built-in browser in the side panel: browse the web next to your chat, with an address bar. With Settings > Browser on, the agent can use it too.
- New chats can run in their own git worktree, on a new branch, so their changes stay apart from the folder you opened.
- Google Antigravity and Mistral Vibe are providers now, each signed in with its own account.
- Web search also finds library docs (Context7) and GitHub READMEs, which web_fetch can read.
- The panel's tabs work like a browser's: a + opens a New Tab page that lists what the panel can show.
- An error in one panel no longer blanks the whole window.

## 0.2.1
Steer Codex, Claude Code and the other agents mid-task, a message rail in place of the scrollbar, terminal tabs, and a model menu you arrange yourself.

- Steering works with every agent: a message sent with Steer while Codex, Claude Code, Copilot, Devin, Kiro, OpenCode or Grok is working is read after the step it's on, instead of waiting for the whole turn to end.
- A message rail replaces the chat's scrollbar: a tick for each message down the right edge, with the one you're reading lit. Point at a tick to see how its message starts, and click to go to it.
- The terminal has tabs: open several shells side by side with the plus button. `exit` closes its tab.
- Arrange the model menu yourself: hold a provider's icon to drag it into place, add one with the plus button, and right-click to remove it.
- Setup's providers step shows your model menu as you build it: add providers from the list and set each one up right in the preview.
- Cloud chats sit among your other chats by when they were last active, show up in search, and have the same Done button and More menu, with the pull request and Stop. Esc stops Epsilon, and messages have copy buttons.
- Epsilon computers are drawn by Scout itself, with a new boot screen while one starts, saves or is wiped. A repository task keeps its computer's files for an hour after it ends, so a reply picks up where it left off.
- Pages, panels and menus fade between each other instead of snapping, and chats slide into place when the list changes.
- Dreams stay listed in the Inbox until you leave it.

## 0.2.0
Scout 0.2: Scout on Mac, Epsilon cloud computers and cloud chats, a smarter terminal, and Scout Dash.

- Scout for Mac, on Apple silicon and Intel with macOS 11 or newer: install it with `curl -fsSL https://scoutcode.dev/install.sh | sh` in Terminal. It goes in your Applications folder and keeps itself up to date, as on Windows and Linux.
- Epsilon, ScoutCode's cloud computers, is in the rail below Issues. Your account has a persistent computer and a temporary one: start either from Scout and use it right in the window.
- Cloud chats: point a chat at a GitHub repository and an agent works on it on your temporary cloud computer, ending in a pull request. Cloud chats sit with your other chats, marked "Cloud".
- "Working on …" under the message box switches between this computer's project folders and your cloud repositories, and New project asks whether it's Local or Cloud.
- The terminal panel opens to a prompt right away, suggests commands from your history and the project's scripts, and completes paths as you type. PowerShell errors print as one short line, and a Linux command typed in PowerShell (or a Windows one in bash or zsh) runs as its equivalent when Scout is sure of it.
- Scout Dash in Games: an endless three-lane run down a data highway. Dodge server racks, jump bug barriers, slide under firewalls and grab tokens. Flappy Scout is redrawn too, and every game keeps your best score.
- Chat titles are written by a separate quick request, so naming a chat never adds anything to it.

## 0.1.26
Sign in to MCP servers through your browser, see how fast each reply was, and steadier chat reordering.

- Remote MCP servers that need a sign-in now open your browser for it, so you don't have to find a token and paste it under Headers. Scout keeps the sign-in and renews it on its own; Settings > MCP servers has Sign in and Sign out buttons. A token under Headers still works as before.
- Hover over a finished reply to see how fast it was written, in tokens a second, next to the copy button.
- Dragging chats to reorder them now works for the first and last places too, and they no longer jump when you let go.
- To-do lists from OpenCode now show in the Tasks panel above the message box, like Scout's own.
- Models marked uncensored ask you to sign in and agree to their terms the first time you pick one.

## 0.1.25
ScoutMote and the chatbot link go easier on scoutcode.dev, so the site stays fast for everyone.

- ScoutMote and the chatbot link now check in with short requests instead of holding one open, and check more often while you're using them from the website or a chatbot. The website was slowing down because every open copy of Scout kept requests waiting on it.
- The status line under Settings > ScoutMote and Settings > Chatbots no longer refreshes on every check, only when it changes.

## 0.1.24
Scout on Linux, an Inbox for everything in progress, Code Review in the side panel, free Explore agents, and Dreaming.

- Scout for Linux, on x64 and ARM64: install it with `curl -fsSL https://scoutcode.dev/install.sh | sh`. It installs for your user and keeps itself up to date like on Windows. On Linux, keys stay in Scout's settings file, since Credential Manager is Windows-only.
- Inbox: chats that need an answer, are still working, or aren't marked done, plus the Issues assigned to you, across every workspace.
- A new rail down the left edge for Chats, Inbox and Issues, with your account at the bottom. It stays when the chats sidebar is hidden.
- Code Review: a separate agent reviews a chat's code from the side panel, reports each finding as it goes, and ends with a verdict. Send the findings you want fixed to the chat's agent.
- Explore agents: big tasks are researched by a read-only agent on a free model, so your paid plan isn't spent on searching and reading. Works with Claude Code and Codex too.
- Dreaming: after 20 minutes away, at most once a day, a free model tidies your user and project memory, keeping only lasting facts. See what changed in the Dream Log, with Undo.
- Local models: Scout checks your GPU's memory and free disk space, recommends the strongest model that fits, and sets up llama.cpp and a model in one step.
- A new welcome screen: Saturn in a starry sky, with a shaded wheel station drifting in front. Its ring spins and now and then the whole station turns round.
- A field of drifting letters behind the new-chat screen; click the empty space to send a ripple through it.

## 0.1.23
Run models on your own PC with llama.cpp, Experiential Labs as a provider, and your keys kept in Windows Credential Manager.

- Local models: Scout downloads llama.cpp for your GPU (Vulkan, CUDA, or CPU), offers models to download, and runs any `.gguf` file you add. Find it under Local models in the model menu.
- Experiential Labs is a new additional provider: use your own key, with free promotional models listed as `:free`.
- Keys and tokens in your settings are now kept in Windows Credential Manager instead of the plain config file.
- Keys, tokens and private keys are taken out of command output and attached files before they reach a model.
- Settings > Updates shows which build of Scout you're running.
- Skip setup from the welcome screen and start chatting right away.
- The sidebar can be resized, and permission cards deny with Enter in the "what to do instead" box.
- Logos for Experiential Labs and Local models in the model menu.
- Also in this update, from 0.1.22: Chess and Flappy Scout in Games, stop a turn and resume it later, sub-agent steps shown as they happen, Esc stops right away, and a heads-up when ScoutCode Cloud usage runs high.

## 0.1.22
Chess and Flappy Scout in Games, a stop-and-resume for turns, and a heads-up when ScoutCode Cloud usage runs high.

- Games now has Chess and Flappy Scout, alongside the existing games.
- Stop a turn and resume it later from where it left off, without anything new added to the chat.
- Sub-agent work shows its steps under the task that started it, as they happen.
- A stop no longer waits for a model that has gone quiet, so Scout responds to Esc right away.
- Once half of ScoutCode Cloud's usage is used, Scout suggests joining the Discord. Dismiss it and it stays hidden on this PC.
- Chatbots page asks once whether to connect a chatbot, and shows its models under its own page.

## 0.1.21
Scout connects itself to Gemini, chatbots always see all of Scout's tools, and a new Privacy setting.

- Scout can add itself to Gemini as a connector, as it already does for Claude: it creates the custom app, signs in and opens a new Gemini chat that's ready to use.
- Chatbots linked to Scout now list every one of Scout's tools in every chat, even before the link is first turned on, and know those tools run on your computer.
- Scout now sends usage analytics: its version, and which provider and model each message ran on, never your messages, files or keys. Turn it off in Settings > Privacy.

## 0.1.20
DeepSeek as a provider, with a refreshed model menu and Settings.

- Use DeepSeek models directly through the API, or through the DeepSeek web sign-in, from the model menu.
- Model menu, Settings, Accounts, Games and onboarding polish to match the new provider.

## 0.1.19
A built-in music player, the Agent Router that picks a model to fit each request, and clearer denied-action messages.

- Turn on the music player in Settings to play your own MP3s or SoundCloud tracks and playlists while Scout works.
- The Agent Router asks Jev how capable a model each request needs and starts at the right step, with an option to wait and retry on rate limits before moving on.
- Denied commands and edits now say what you denied ("You denied this command"), and each reply remembers the model and provider that wrote it.
- Model menu, Settings, Delta and onboarding polish, plus a smoother in-place install that no longer has to close Scout first.

## 0.1.18
Discord account linking in Rewards, terminal command title refinements, and tool execution improvements.

- Link your Discord account in Settings > Usage (or Rewards) to earn a one-time $0.25 balance reward.
- Improved ACP terminal title detection and live execution state for background commands.
- Model menu and accounts view refinements and polish across Delta issues and docs.

## 0.1.17
New onboarding walkthrough, 30 language localizations, and chat imports from Claude Code and Codex.

- A welcoming multi-step onboarding experience introduces Scout, guides setup, and configures key options.
- 30 languages supported across the interface and model response preferences.
- Automatically detects previous conversations from Claude Code and Codex and lets you import them with one click.
- Fresh installs default to a dedicated ~/Scout folder instead of opening the user home directory directly.
- Polish and styling fixes across Delta, Settings, Composer, and widget controls.

## 0.1.16
Daily login rewards and referrals, Delta docs and pictures, a built-in folder picker, and fixes for Fallbacks and large skills.

- Claim a daily login reward in Settings > Usage to add to your permanent balance, and share your referral code with up to 5 friends. New accounts have 3 days to redeem a referral code for $5 in credit.
- Delta now has Notion-style Docs with nested pages, a "/" menu, Markdown shortcuts and export, pasted or dropped pictures in docs, issues and comments, and right-click menus for issues, projects and cycles.
- Add projects with Scout's own folder picker instead of the Windows dialog, with places, drives, filter-as-you-type and keyboard navigation.
- Desktop sign-ins now get $5 of credit per week ($10 with ScoutPass) with 5-hour windows, and live provider quota meters show what's left across your providers.
- Fixed the model menu in Settings > Fallbacks going above the top of the window, and large skills on GitHub failing with "too large to install" because of extra media or assets.

## 0.1.15
Delta, an issue tracker built into Scout, with smooth animations throughout.

- Delta is in the sidebar: teams, issues, projects, cycles and a roadmap, in a list or on a board. Keep a workspace on this computer or in ScoutCode Cloud, and hand an issue to Scout to work on.
- Delta moves smoothly: menus, dialogs and the issue panel ease in and out, pages fade between views, groups fold open and shut, and cards lift as you drag them. With reduced motion on in Windows, it stays still.

## 0.1.14
An Intelligence Index in the model menu, hiding providers, and long commands that keep running.

- The model menu shows one to three bars by each model: the more bars, the smarter it is. Sort by "Smartest first" to put the strongest models on top.
- Right-click a provider in the model menu to hide it, or to sign in if it needs an account. Show hidden ones again from the "…" button under the providers.
- A command that takes longer than Scout expected keeps running in the background. Scout sees its last lines and decides whether to wait longer, change something, or get on with other work, and it hears when the command finishes.
- ScoutMote can switch the model and star models on this PC.

## 0.1.13
ScoutMote, file links in replies, glass window looks and new logos.

- ScoutMote: turn it on in Settings > ScoutMote, then use Scout on this PC from the ScoutCode website in any browser. Start chats, watch them work, answer what Scout asks and stop it.
- Files Scout mentions in its replies are links. Click one to open the file in the Files tab, at the line it points to.
- The model menu can sort by cheapest, most expensive, name or context, and show only free models. Cheapest comes first.
- OpenRouter's models no longer show as Free just because ScoutCode's copy of the same model is free, or the other way round.
- Settings > Appearance has window materials (Mica, Acrylic and Liquid Glass) and nine versions of the Scout logo, which the taskbar icon follows.
- With no chat open, the message box sits in the middle of the window.

## 0.1.12
Sign-in pages in the dark look, ScoutCode in Providers, and free models without an account.

- The page you see after signing in to Scout is dark now, like the rest of the site.
- ScoutCode is in Settings > Providers, with sign-in, free models, or an API key in one place. Settings > Providers also scrolls through a long list.
- Without signing in, ScoutCode's free models are listed in the model menu, with a suggestion to sign in for more.
- Codex has the ChatGPT logo in the model menu.

## 0.1.11
A game to play while Scout works, and a quieter gray look.

- Turn on Games in Settings > Experimental to play 2048 while Scout works. It can float over the chat, where you drag it wherever you like, or sit in a Games tab in the side panel. It can open when Scout starts and close when it finishes, and your game is kept for next time.
- The window has a calmer gray look, the attach button sits at the left of the message box, and the account menu shows your name and Scout's version.

## 0.1.10
A /plan command, experimental image generation, and file paths that work however a model writes them.

- Type / in the message box to see the commands. /plan followed by a task asks Scout to write a short plan before it starts.
- Turn on Settings > Experimental to let Scout make images (icons, illustrations, mockups) and save them in your project. It asks first, like any edit, and never replaces a file.
- On Windows, the file tools now understand Git Bash paths (/c/Users/…), paths that start with / meaning the project, ~ for your home folder, and paths whose capitals don't match the file. Models are also told which path style each tool expects.

## 0.1.9
Your own Claude Code and Codex plans, a Providers page for linking and unlinking every provider, and an optional Discord status.

- Sign in with your Claude Pro or Max plan to use Claude Code, or with your ChatGPT plan to use Codex, from the model menu or Settings > Providers. Scout installs its own copy of each, kept apart from any other on your PC.
- Settings > Providers lists every provider, linked ones first. Open one to sign in, add a key, sign out or unlink it. Settings > Account now only covers your ScoutCode account.
- Show “Using Scout” on your Discord profile, and optionally the open folder's name, from Settings > Discord. It's off unless you turn it on.

## 0.1.8
Smoother and sturdier: the app animates and feels more polished, falls back to another model when one fails, and takes pasted images.

- Menus, dialogs, messages, tool output and cards ease in, and buttons and rows ease on hover and press. With reduced motion turned on in Windows, Scout doesn't animate.
- Buttons, inputs, toggles and panels have more depth, and the message box glows gently while Scout is working.
- When a model fails, Scout can switch to another one. The first time, it asks you to set a fallback list for every model, one for just that model, or to only show the error. Edit them in Settings > Fallbacks.
- Paste an image from the clipboard into the chat with Ctrl+V.

## 0.1.7
Chatbots up top: the MCP chatbots option now sits right below Starred in the model menu, with buttons that open Claude, Gemini and Grok in your browser.

- The MCP chatbots tab moved below Starred and has a chat icon.
- Buttons in the chatbots panel open Claude, Gemini and Grok in your default browser, ready to add the connector.
- The model menu opens with the lists saved last time, and loads your chosen model's provider first.

## 0.1.6
Web search: the agent can now search the web (powered by Exa) and read the pages it finds. Clearer error messages when the server answers with an error page.
