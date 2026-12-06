# ValeCreative Assistant

A local MCP server plus a Claude skill, packaged as one plugin. It creates and updates **artworks and series** in Firestore/Storage from images in a shared Google Drive folder, so the user only reviews in the backoffice and presses Publish. Design and decisions: [`PLAN.md`](PLAN.md).

```
mcp-server/   source, tests, build         (this folder)
plugin/       the installable plugin       skills/, .mcp.json, .claude-plugin/plugin.json
              plugin/server/               built bundle (generated, gitignored)
.claude-plugin/marketplace.json            local marketplace that points at ./plugin
```

Hard limits (enforced by the server, not only by the skill): it never publishes, never deletes, never changes the slug of live content, and every write needs a dry run plus the user's explicit approval (D11).

## 1. Prerequisites

- Node.js ≥ 22 and npm
- Claude Code (CLI) and/or the Claude desktop app
- Firebase CLI only for `npm run test:emulator`

## 2. Service account (once)

The assistant uses its **own** service account, never the CI key and never `valecreative-firebase-set-scripts/google-sa-key-prod.json`.

1. Google Cloud console → project `valecreative-prod` → IAM → create `valecreative-assistant`.
2. Roles: **Cloud Datastore User**, **Storage Object Creator**, **Storage Object Viewer**. Nothing else. It therefore cannot delete Storage objects (orphans are cleaned up separately with `normalize_data.py cleanup-old-files --orphans`).
3. Create a JSON key and save it **outside every repo**, e.g. `~/.config/valecreative/assistant-sa.json` (`chmod 600`). The server refuses a key located inside the repo or the plugin folder.

## 3. Drive sharing (once)

Share the Drive folder with the service account's email as **Viewer** (read-only). Put the folder id (the last part of the folder URL) in `DRIVE_FOLDER_ID`.

## 4. Configuration (`.env`)

```bash
cd mcp-server
cp .env.example .env     # then edit
```

| Variable | Meaning |
|---|---|
| `FIREBASE_PROJECT_ID`, `FIREBASE_STORAGE_BUCKET` | production project and bucket |
| `GOOGLE_APPLICATION_CREDENTIALS` | absolute path of the key from §2 (`~` is expanded) |
| `DRIVE_FOLDER_ID` | folder from §3 |
| `BACKOFFICE_BASE_URL`, `SITE_BASE_URL` | links in tool output; the site is also used to detect whether a page is live |
| `AUDIT_LOG_PATH` | default `~/.config/valecreative/audit-log.jsonl` |
| `DRIVE_IMPORTS_PATH` | default `~/.config/valecreative/drive-imports.jsonl` |
| `DRY_RUN` | **default `true`**. `false` allows real writes (and only after the approval gate) |
| `CONFIRMATION_TTL_SECONDS` | default 900 |

The server looks for configuration in this order (first file that exists wins for each variable; real environment variables always win):

1. the file named by `VALECREATIVE_ENV_FILE`
2. `mcp-server/.env` (works when running from the repo)
3. `~/.config/valecreative/assistant.env` — **the one that keeps working when the plugin is installed from the cache**, because the repo's `.env` is not copied into the plugin. Copy it there once: `mkdir -p ~/.config/valecreative && cp .env ~/.config/valecreative/assistant.env`.

No paths in the plugin are absolute: `plugin/.mcp.json` uses `${CLAUDE_PLUGIN_ROOT}`, and the secrets live in your home directory, so the same plugin works on another machine (including Windows, where `~/.config/...` becomes `%USERPROFILE%\.config\...`; set `VALECREATIVE_ENV_FILE` if you prefer another place).

## 5. Build

```bash
cd mcp-server
npm install
npm run build:plugin   # type-check, bundle, copy to ../plugin/server, install runtime deps in ../plugin
npm run check          # config, Firestore, Storage and Drive access, read-only
npm run reconcile      # dry run: match Drive files to existing artworks by md5
npm run reconcile -- --write   # save the Drive → artwork map (once, then imports append to it)
```

Re-run `npm run build:plugin` after every change to the server code.

## 6. Install the plugin

### Claude Code (terminal or the VS Code extension)

Try without installing (loads from the folder, nothing is copied):

```bash
claude --plugin-dir /path/to/valecreative-admin-backoffice/plugin
```

Install permanently from the local marketplace:

```bash
claude plugin marketplace add /path/to/valecreative-admin-backoffice
claude plugin install valecreative-assistant@valecreative
```

(or inside a session: `/plugin marketplace add …`, then `/plugin install valecreative-assistant@valecreative`). Installed plugins are **copied into a cache**, so after rebuilding run `claude plugin update valecreative-assistant@valecreative` (or reinstall) and restart the session. The copy needs `plugin/server/` and `plugin/node_modules/`, i.e. run `npm run build:plugin` first; and because the repo's `.env` is not copied, create `~/.config/valecreative/assistant.env` (§4).

Check it: `claude plugin validate ./plugin`, then in a session `/mcp` should list `plugin:valecreative-assistant:valecreative` as connected.

### Claude desktop app, Code tab (Mac)

The server is a local process, so it works only where the app can start it: the **Code tab** of the desktop app (not Chat/Cowork on the web).

1. Open the Code tab → **+** → **Plugins** → **Manage plugins**.
2. Add the marketplace by the local path of this repo, then install `valecreative-assistant`.
3. Open a new session in the Code tab and check that the valecreative MCP server is connected.

Honest caveat: the docs do not say whether the desktop app shares `~/.claude` (marketplaces, installed plugins) with the CLI. If the plugin is not visible after installing it with the CLI, repeat step 2 from the app. This part has **not been verified** on this machine; the Claude Code CLI path (§6 above) was.

## 6b. Claude desktop app chat: extension (.mcpb) + skill ZIP

For everyday use from the **chat** of the Claude desktop app (Mac now, Valentina's Windows PC later) there is no plugin: the server is installed as a **desktop extension** and the skill is uploaded to claude.ai as a **ZIP**. The extension uses the Node runtime bundled with Claude Desktop, so nobody installs Node.

```bash
cd mcp-server
npm run build:mcpb        # type-check + bundle, then one .mcpb per platform in dist-mcpb/
npm run build:mcpb -- darwin-arm64   # only one (darwin-arm64 | win32-x64)
npm run build:skill-zip   # dist-skill/valecreative-assistant.zip
```

**Extension.** `dist-mcpb/valecreative-assistant-<version>-darwin-arm64.mcpb` and `…-win32-x64.mcpb` (~24 MB each; built with the official `@anthropic-ai/mcpb` CLI from `mcpb/manifest.template.json`). `sharp` is native, so each bundle is installed with `npm install --os=… --cpu=…` and contains only its own platform's binaries; the build fails if a binary is missing or foreign. The manifest declares the platform (`darwin` / `win32`). Install: double-click the `.mcpb` (or Settings → Extensions → Advanced → Install extension), then fill in the settings:

| Setting | Becomes | Notes |
|---|---|---|
| Service account key (file picker, **sensitive**) | `GOOGLE_APPLICATION_CREDENTIALS` | the same key as §2, kept outside any repo |
| Firebase project id | `FIREBASE_PROJECT_ID` | e.g. `valecreative-prod` |
| Storage bucket | `FIREBASE_STORAGE_BUCKET` | |
| Drive folder id | `DRIVE_FOLDER_ID` | |
| Assistant admin id | `ASSISTANT_ADMIN_ID` | e.g. `claude-assistant:david` |
| Backoffice URL | `BACKOFFICE_BASE_URL` | required by the server (links in tool output) |
| Site URL (optional) | `SITE_BASE_URL` | empty → `https://valentinadamiano.it` |
| Dry run only | `DRY_RUN` | **default on**; turn off to allow real writes (each still needs a dry run + approval) |

The server takes these as environment variables, **in addition to** the `.env` lookup of §4 and with the same validation and refusals; a setting left empty (or an unreplaced `${user_config.…}`) is treated as not set. The audit log and the Drive → artwork map default to `~/.config/valecreative/` (on Windows `%USERPROFILE%\.config\valecreative\`), so they survive extension updates. A fresh install on a new machine starts with an empty Drive map: run the `reconcile` step once (`npm run reconcile -- --write`, from a checkout, with that machine's `~/.config/valecreative/drive-imports.jsonl`) or copy the file over, otherwise already-imported Drive files show up as new.

**Skill.** `dist-skill/valecreative-assistant.zip`: top level folder `valecreative-assistant/` with `SKILL.md` and `references/tone.md` (the folder name equals `name:`). Upload it in claude.ai → Customize → Skills → Upload. It is built from the same `plugin/skills/` files the Claude Code plugin uses, is person-neutral ("the user", conversation in Italian) and does not assume Claude Code. The build fails if the description exceeds 1024 characters or the name differs from the folder.

**Permissions.** In the desktop app keep the eight write tools on *ask every time* (never *always allow*) in the extension's per-tool permissions; the six read tools can be allowed freely. The wording of that setting in the UI is not verified here. The server's dry-run gate stays the first lock either way.

## 7. Permissions: write tools = "ask every time"

Set these to **ask every time** — **never "always allow"**. In Claude Code, `/permissions` → Ask, or in settings:

```json
{
	"permissions": {
		"ask": [
			"mcp__plugin_valecreative-assistant_valecreative__create_artwork",
			"mcp__plugin_valecreative-assistant_valecreative__update_artwork",
			"mcp__plugin_valecreative-assistant_valecreative__import_image_from_drive",
			"mcp__plugin_valecreative-assistant_valecreative__attach_artwork_image",
			"mcp__plugin_valecreative-assistant_valecreative__create_series",
			"mcp__plugin_valecreative-assistant_valecreative__update_series",
			"mcp__plugin_valecreative-assistant_valecreative__set_series_artworks",
			"mcp__plugin_valecreative-assistant_valecreative__set_featured_artwork"
		],
		"allow": [
			"mcp__plugin_valecreative-assistant_valecreative__list_taxonomies",
			"mcp__plugin_valecreative-assistant_valecreative__find_artwork",
			"mcp__plugin_valecreative-assistant_valecreative__get_artwork",
			"mcp__plugin_valecreative-assistant_valecreative__get_series",
			"mcp__plugin_valecreative-assistant_valecreative__list_drive_images",
			"mcp__plugin_valecreative-assistant_valecreative__preview_drive_image"
		]
	}
}
```

The server already refuses any write not approved through a dry run (`CONFIRMATION_REQUIRED`); the permission prompt is the second lock. Tool names carry the prefix `mcp__plugin_<plugin>_<server>__`; in the desktop app use the same names or the per-tool setting in the UI.

## 8. Safe defaults

- `DRY_RUN=true` by default: set it to `false` only when ready to write, then restart the session/server. Set it back afterwards.
- Confirmation tokens live in memory, last 15 minutes, work once, and are lost on restart: after a restart, redo the dry run.
- Admin e-mails never appear in tool output (only `createdByAssistant: true/false`).
- New artworks have no draft state: they go live at the **next Publish** in the backoffice.

## 9. First-run checklist

1. `npm run check` is green.
2. `npm run reconcile` shows the expected matched/new counts; `-- --write` once.
3. In a new session: ask for the taxonomies and for `find_artwork` on a known title (read-only).
4. Still with `DRY_RUN=true`, run the create → import → attach flow for one image and read the recap.
5. Only then `DRY_RUN=false`, and approve each write with an explicit "sì".

## Other commands

```bash
npm run test:unit      # fast tests (smoke, parity, confirmations, download check, chunking, plugin deps)
npm run test:emulator  # artwork and series flows against the Firebase emulators (Drive is read for real)
```
