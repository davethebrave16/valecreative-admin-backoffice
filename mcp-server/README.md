# ValeCreative Assistant — MCP server

Local stdio MCP server (see `PLAN.md`). Full setup instructions arrive with Phase 7; this page holds the rules that must not be forgotten.

## Permissions: write tools = "ask every time"

In Claude Code / Claude desktop, set these tools to **ask every time** — **never "always allow"**:

- `create_artwork`
- `update_artwork`
- `import_image_from_drive`
- `attach_artwork_image`
- `create_series`
- `update_series`
- `set_series_artworks`
- `set_featured_artwork`

The server already refuses any write that was not approved through a dry run (decision D11, `CONFIRMATION_REQUIRED`), but the permission prompt is the second lock: it is where David sees and approves each real call. Read tools (`list_taxonomies`, `find_artwork`, `get_artwork`, `get_series`, `list_drive_images`, `preview_drive_image`) can stay on "allow".

## Safe defaults

- `DRY_RUN=true` is the default: nothing is written until it is set to `false` explicitly (and the server restarted).
- Confirmation tokens live in memory and are lost on restart: after a restart, run the dry run again before the real call.
- The server never publishes, never deletes, and never changes the slug of live content.

## Commands

```bash
npm run build          # type-check + bundle to dist/
npm run check          # verify config, Firestore, Storage and Drive access
npm run reconcile      # dry run; add `-- --write` to save the Drive → artwork map
npm run test:unit      # fast tests
npm run test:emulator  # artwork flow against the Firebase emulators (Drive is read for real)
```
