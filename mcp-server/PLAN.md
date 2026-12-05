# ValeCreative Assistant — Implementation Plan

Plan for Claude Code. Goal: a Claude plugin ("ValeCreative Assistant") that creates and updates artworks and series in Firestore/Storage from the images in the Google Drive folder, so that David only has to review in the backoffice and press **Publish**.

This plan builds on `valecreative-tech-context.md` (architecture, Firestore model, Storage conventions). Read it first.

---

## 1. Decisions already taken (do not revisit)

| # | Decision |
|---|---|
| D1 | **Local MCP server** (stdio), run on David's Mac from Claude Code / Claude desktop. No remote/HTTP server, no OAuth. |
| D2 | The server lives **inside `valecreative-admin-backoffice`**, as a standalone package `mcp-server/` next to `functions/` (own `package.json`, own `tsconfig`). Not a separate repo. |
| D3 | The server **imports the backoffice's own rules** (slug, image file naming, types/enums). No copies. Pure modules are extracted to `src/shared/` if needed. |
| D4 | The plugin (skill + MCP config) also lives in this repo, under `plugin/`. |
| D5 | Scope: **artworks and series**, create and update. |
| D6 | The assistant **never publishes**. `publishSite` is not exposed. David presses Publish in the backoffice. |
| D7 | **No slug changes on published content** (artworks or series). Enforced **in the server**, not only in the skill. Slug is free at creation and while the item is not published. David changes published slugs manually (and adds the 301 in `valecreative-site/firebase.json`). |
| D8 | **No delete tools.** Not for artworks, series, or Storage files. |
| D9 | **Every refusal, adjustment, or choice made on David's behalf is explained** with a clear reason, before proceeding. The server returns structured reasons; the skill relays them in plain Italian. |
| D10 | Domain-specific tools only. No generic "write document" tool. |

---

## 2. Target repo layout

```
valecreative-admin-backoffice/
├── src/
│   ├── shared/                 # NEW (only if needed, see Phase 1): pure modules used by both
│   │   ├── slugify.ts
│   │   ├── imageFileName.ts
│   │   └── ...                 # validation helpers, enum constants
│   ├── types/resources.ts      # stays the schema source of truth
│   └── ...                     # backoffice imports from src/shared
├── functions/                  # unchanged
├── mcp-server/                 # NEW
│   ├── package.json            # @modelcontextprotocol/sdk, firebase-admin, googleapis, sharp, blurhash, zod
│   ├── tsconfig.json           # path alias to ../src/shared and ../src/types
│   ├── src/
│   │   ├── index.ts            # stdio server, tool registration
│   │   ├── config.ts           # env loading + validation
│   │   ├── firebase.ts         # firebase-admin init (service account)
│   │   ├── drive.ts            # Drive API client (same service account)
│   │   ├── errors.ts           # ToolRefusal type + codes (see §5)
│   │   ├── audit.ts            # local JSONL audit log
│   │   ├── driveImports.ts     # persistent Drive file → artwork map (outside the repo), see Q3
│   │   ├── reconcile.ts        # CLI: `npm run reconcile` (dry run by default)
│   │   ├── tools/
│   │   │   ├── taxonomies.ts
│   │   │   ├── drive.ts
│   │   │   ├── artworks.ts
│   │   │   ├── images.ts
│   │   │   └── series.ts
│   │   └── validation/         # zod schemas built from shared types/enums
│   ├── test/
│   └── README.md
├── plugin/                     # NEW
│   ├── .claude-plugin/plugin.json
│   ├── .mcp.json               # points to the built mcp-server (local command)
│   └── skills/valecreative-assistant/SKILL.md
└── ...
```

`mcp-server/` must not end up in the Vite bundle, and its dependencies must not be added to the root `package.json`.

---

## 3. Phases

### Phase 0 — Audit (read-only, report back before coding)

Produce a short report (in the PR description or `mcp-server/AUDIT.md`) answering:

1. **Artwork model**: full field list from `src/types/resources.ts` (required vs optional, enums, `*En` twins, position fields such as `galleryPosition`, `featuredPosition`, `imagePosition`, availability/origin fields used by `ArtworkCTA`).
2. **Artwork visibility**: what makes an artwork visible on the public site? Is there a `published` (or equivalent) field? This decides how D7 is enforced for artworks (see §6, open question Q1).
3. **What the backoffice does on create/edit** of an artwork and a series: defaults it sets, fields it computes, ordering/position values assigned to new records, timestamps, anything written besides the main document.
4. **Image upload pipeline in the backoffice**: exact `ImageObject` shape (`original`, width/height, blurhash, alt, …), how width/height and blurhash are computed, Storage path (`{resourceType}/{uuid}/{slug}.{ext}`, gallery `{artworkSlug}-{n}.{ext}`), metadata (`Cache-Control: public, max-age=31536000, immutable`, content type), how cover vs gallery images are stored (field vs subcollection).
5. **Purity check** of `slugify.ts`, `imageFileName.ts` and any validation helpers: do they import the Firebase client SDK, React, MUI, or browser globals?
6. **Series ↔ artworks**: confirm `artworks.seriesId` is a `DocumentReference`, and how the "Manage artworks" modal writes (batch size 500, only diffs).

Stop after Phase 0 and wait for David's review of the audit.

### Phase 1 — Shared modules

- If Phase 0 found impure modules, extract the pure logic to `src/shared/` and make the backoffice import from there. **No behaviour change** in the backoffice.
- Keep the Python parity tests green: if `slugify.ts` or `imageFileName.ts` move, update `tests/generate_ts_fixtures.sh` in `valecreative-firebase-set-scripts` accordingly and regenerate the fixtures.
- Backoffice must build (`npm run build`) and typecheck unchanged.

### Phase 2 — Server skeleton

- stdio MCP server with `@modelcontextprotocol/sdk`, TypeScript strict, compiled to `mcp-server/dist/`.
- **Credentials**: a dedicated service account (not the CI one), key file **outside the repo**, path via env `GOOGLE_APPLICATION_CREDENTIALS`. Least privilege:
  - Firestore: read/write on the project (`roles/datastore.user`).
  - Storage: object create/read on the bucket only (`roles/storage.objectCreator` + `roles/storage.objectViewer`, or `objectAdmin` scoped to the bucket if overwrite is needed).
  - Drive: no IAM role; the Drive folder is **shared with the service account email as Viewer**.
- **Config** (`mcp-server/.env`, gitignored, with `.env.example`): `FIREBASE_PROJECT_ID`, `FIREBASE_STORAGE_BUCKET`, `DRIVE_FOLDER_ID` (current folder: `1Lz3iICg4xX2VOLKlpOqA6YmPV4PY5SvA`), `BACKOFFICE_BASE_URL`, `AUDIT_LOG_PATH`, `DRIVE_IMPORTS_PATH` (default `~/.config/valecreative/drive-imports.jsonl`, must be outside the repo), `DRY_RUN` (default `false`). Optional with defaults: `SITE_BASE_URL`, `ASSISTANT_ADMIN_ID`.
- Config is validated at startup; a missing value stops the server with a clear message.
- **Dry run**: when `DRY_RUN=true` (or a per-call `dryRun: true`), write tools validate and return exactly what they *would* write, without writing anything.
- **Audit log**: every write appends a JSONL line (timestamp, tool, input, document ids, Storage paths, result). No personal data is involved, but never log credentials.
- **Emulator support**: if `FIRESTORE_EMULATOR_HOST` / `FIREBASE_STORAGE_EMULATOR_HOST` are set, use them (for tests).

### Phase 3 — Read tools

| Tool | Input | Output |
|---|---|---|
| `list_taxonomies` | — | categories, techniques, series (id, slug, name IT/EN, published) |
| `find_artwork` | `query` (title or slug), optional filters | matching artworks with id, slug, title IT/EN, series, visibility status, backoffice URL |
| `get_artwork` | `id` or `slug` | full document + images + backoffice URL |
| `get_series` | `id` or `slug` | series document + linked artworks (in site order: year asc, then title) + featured artwork + listable status |
| `list_drive_images` | optional `onlyNew` (default `true`) | Drive files in the folder (id, name, mimeType, size, modifiedTime, thumbnail link). With `onlyNew`, files already imported are moved to a `skipped` list with the reason (nothing hidden silently). "Imported" = (1) the local import map (`DRIVE_IMPORTS_PATH`, reliable: built by content checksum via `npm run reconcile` and appended by every import), (2) a name heuristic (slugified file name equals an artwork slug, flagged as a heuristic). See Q3. |
| `preview_drive_image` | `driveFileId` | ONE image as an MCP image block (EXIF-rotated with `sharp.rotate()`, long side 1024 px, JPEG q80) plus a text block with original/preview size. Preview only, writes nothing. Refuses files outside the configured folder, non-images, files over 80 MB, and files `sharp` cannot decode (`VALIDATION_FAILED`). One image per call, by design. |

### Phase 4 — Artwork write tools

> **Upload metadata and download URL (verified against `firebase-admin` 14.5.1, `lib/storage/index.js`).** `getDownloadURL` from `firebase-admin/storage` does **not** create a token: it reads the file's existing `firebaseStorageDownloadTokens` and throws `no-download-token` if there is none. The browser SDK adds a token on upload; the Admin SDK does not. So every upload must set, together with `Cache-Control` and the content type:
> ```ts
> await file.save(bytes, {
>   resumable: false,
>   metadata: {
>     contentType,
>     cacheControl: 'public, max-age=31536000, immutable', // IMAGE_UPLOAD_METADATA
>     metadata: { firebaseStorageDownloadTokens: crypto.randomUUID() },
>   },
> })
> const url = await getDownloadURL(file) // …/v0/b/{bucket}/o/{encoded path}?alt=media&token={uuid}
> ```
> Notes: `getDownloadURL` makes a network call to `firebasestorage.googleapis.com` and, for emulators, reads `STORAGE_EMULATOR_HOST` (not `FIREBASE_STORAGE_EMULATOR_HOST`), so tests must set both. Since the token is generated by us, the URL could also be built locally with the same format; keep `getDownloadURL` as the primary path (it confirms the token was stored) and cover the format in the parity test.

| Tool | Behaviour |
|---|---|
| `import_image_from_drive` | Input: `driveFileId`, `resourceType` (`artworks`), `slug`, `role` (`cover` / `gallery` + position), `alt`, `altEn?`. Downloads the file, computes width/height and blurhash **exactly as the backoffice does**, builds the Storage path with the shared `imageFileName.ts`, uploads with the same metadata (`Cache-Control` immutable, content type), returns the `ImageObject`. Does not touch Firestore. On success it appends a record (`driveFileId`, `artworkId` if known, `role`, `storagePath`, `source: "import"`) to the import map (`DRIVE_IMPORTS_PATH`) and to the audit log. |
| `create_artwork` | Validates with zod schemas built from shared types/enums; checks slug pattern (`^[a-z0-9]+(?:-[a-z0-9]+)*$`) and **slug uniqueness** across artworks; resolves `seriesId` to a `DocumentReference`; applies the same defaults as the backoffice create (from Phase 0). Optional fields left empty are **omitted**, never saved as `""`. Returns id + backoffice URL. |
| `update_artwork` | Partial update. Same validation. Enforces D7 (slug rule). If `seriesId` changes and the artwork was already in another series, the change is applied only with `confirmMoveFromSeries: true`; otherwise returns `NEEDS_CONFIRMATION` with the current series name. |
| `attach_artwork_image` | Adds an imported `ImageObject` as cover or gallery image on an artwork (gallery position 1-based, consistent with file naming). Replacing an existing cover returns `NEEDS_CONFIRMATION` and mentions the known orphan-folder limitation (`normalize_data.py cleanup-old-files --orphans`). |

Recommended flow (implemented by the skill): `list_drive_images` → proposal → David confirms → `create_artwork` (without images) → `import_image_from_drive` → `attach_artwork_image`. If the image step fails, the artwork stays without image and the failure is reported; no silent rollback, no delete.

### Phase 5 — Series write tools

| Tool | Behaviour |
|---|---|
| `create_series` | Fields: `name`, `nameEn`, `slug`, `description`, `descriptionEn` (short), `intro`, `introEn` (long, paragraphs separated by a blank line), `order?`. `published` defaults to **`false`**. Slug pattern + uniqueness across series. No image fields (`coverImage` no longer exists). |
| `update_series` | Partial update, D7 enforced. Setting `published: true` is allowed but returns **warnings** (not refusals) when: the series has no artworks (page would be `noindex`, out of sitemap and lists); `nameEn`/`descriptionEn`/`introEn` are missing where the Italian field exists (the `/en` page becomes `noindex` and loses the hreflang pair). |
| `set_series_artworks` | Input: `seriesId`, `add: artworkId[]`, `remove: artworkId[]`. Writes `artworks.seriesId` as `DocumentReference`, only the diffs, `writeBatch` in chunks of 500. Artworks currently in **another** series are moved only with `confirmMoveFromOtherSeries: true`; otherwise `NEEDS_CONFIRMATION` listing each artwork and its current series. Removing the artwork that is `featuredArtworkId` returns a warning (the site falls back to the first in chronological order). |
| `set_featured_artwork` | Sets `featuredArtworkId` (plain string id). Refused with `FEATURED_NOT_IN_SERIES` if the artwork is not linked to the series. |

No `delete_series`. If David wants to retire a series, the skill offers: unlink all artworks + `published: false`, both via existing tools, with confirmation.

### Phase 6 — Skill (`plugin/skills/valecreative-assistant/SKILL.md`)

Written in English (instructions), conversation with David in **Italian**. Content:

1. **When to use**: loading new artworks from Drive, editing artworks, creating/editing series.
2. **Artwork workflow**:
   1. `list_drive_images` (new only) and show the list.
   2. For each image (or a batch chosen by David), look at the image and propose: title IT/EN, slug, alt IT/EN, description IT/EN, in Valentina's tone (poetic, dreamy, symbolic — see `valecreative-social-playbook.md` and `valecreative-context.md` in the project).
   3. Ask only what can't be known: dimensions, technique, category, year, availability/origin, price if applicable, series. Pre-fill from the file name when possible and say so.
   4. Use `list_taxonomies` so only valid values are offered.
   5. Check duplicates with `find_artwork`.
   6. Show a **summary table** and wait for explicit OK.
   7. Write (dry run first if David asks), then report document ids and backoffice links.
   8. Remind: review in the backoffice, then press Publish.
3. **Series workflow**: propose composition (e.g. by technique/year/theme) → David confirms → `create_series` → `set_series_artworks` → propose featured artwork → `set_featured_artwork` → texts IT/EN (short description vs long intro, never mixed) → publish only on explicit request, relaying all warnings.
4. **Transparency rule (D9)**: whenever a tool returns a refusal, a `NEEDS_CONFIRMATION`, or a warning, or whenever the assistant makes a choice on David's behalf (slug, deduced category, featured artwork, order), state it in one clear sentence with the reason **before** proceeding. Never retry a refused action in another form.
5. **Hard limits**, explained when they come up: no publishing, no slug change on published content (explain why and what to do manually, including the 301), no deletions.
6. **Batching**: max ~10 artworks per confirmation round, to keep summaries readable.

### Phase 7 — Plugin packaging

- `plugin/.claude-plugin/plugin.json` (name `valecreative-assistant`, description, version).
- `plugin/.mcp.json` registering the server as a local stdio command (`node <abs path>/mcp-server/dist/index.js`), env from `mcp-server/.env`.
- `mcp-server/README.md`: service account setup, sharing the Drive folder with the SA email, `.env`, build, install the plugin in Claude Code / Claude desktop, dry-run first run.
- Use the `cowork-plugin` / plugin tooling to validate the package if available.

### Phase 8 — Tests

- **Unit**: validation (slug pattern, enums, omitted empty fields), D7 enforcement, every refusal code, series move confirmation, featured-not-in-series, batch chunking at 500.
- **Integration with emulators** (Firestore + Storage): create artwork → import image → attach → read back; create series → link artworks → set featured → publish warnings.
- **Parity test**: for the same input, the server produces the same Storage path, `ImageObject` fields and document shape as the backoffice (fixtures generated from the backoffice code path, same approach as the Python parity tests).
- **Site build check** (manual, documented): after importing 2–3 test records into a non-production context or emulator, `valecreative-site` builds without errors (slug uniqueness, `docToArtwork`, series rules).
- **Manual acceptance on production**: first real run with `DRY_RUN=true`, then a single artwork, checked in the backoffice before Publish.

---

## 4. Tool response format

Every tool returns JSON. Success:

```json
{ "ok": true, "data": { ... }, "warnings": [ { "code": "...", "reason": "...", "howToProceed": "..." } ] }
```

Refusal or confirmation needed:

```json
{
  "ok": false,
  "code": "SLUG_CHANGE_ON_PUBLISHED",
  "reason": "The slug is part of the public URL. Changing it breaks links already shared and indexed, and needs a 301 redirect in the site repo.",
  "howToProceed": "Change it yourself in the backoffice and add a 301 rule in valecreative-site/firebase.json → hosting.redirects."
}
```

`reason` and `howToProceed` are written for a human and must be self-explanatory; the skill translates them into Italian.

## 5. Refusal / confirmation / warning codes

| Code | Type | When |
|---|---|---|
| `SLUG_CHANGE_ON_PUBLISHED` | refusal | slug change on a published artwork or series |
| `SLUG_INVALID` | refusal | slug does not match the pattern |
| `SLUG_TAKEN` | refusal | slug already used in the same collection |
| `VALIDATION_FAILED` | refusal | field/enum errors (list each field) |
| `NOT_FOUND` | refusal | id/slug not found |
| `FEATURED_NOT_IN_SERIES` | refusal | featured artwork not linked to the series |
| `NEEDS_CONFIRMATION` | confirmation | moving an artwork from another series; replacing a cover image |
| `DRIVE_ACCESS_DENIED` | refusal | folder/file not shared with the service account |
| `UNSUPPORTED_OPERATION` | refusal | delete, publish, or anything outside scope |
| `SERIES_EMPTY_ON_PUBLISH` | warning | publishing a series with no artworks |
| `SERIES_MISSING_EN` | warning | publishing with missing English fields |
| `FEATURED_REMOVED` | warning | unlinking the featured artwork |
| `POSSIBLE_DUPLICATE` | warning | similar title/slug or Drive file already imported |

## 6. Open questions (answer before / during Phase 0)

- **Q1 — Artwork visibility.** If artworks have no clear `published` flag, D7 is enforced as: slug immutable after creation, for every artwork. Confirm with the audit.
- **Q2 — Audit trail in Firestore.** Add optional `createdBy`/`updatedBy: "assistant"` fields? This changes the schema contract (`resources.ts` ↔ site `types.ts`). Default: **no**, local JSONL log only.
- **Q3 — Tracking imported Drive files.** **Closed (see §9):** local import map + content reconciliation, no schema change.
- **Q4 — Drive file names.** Today David renames files before upload. With the server, Storage names are derived from the slug, so renaming in Drive is no longer needed. Confirm.

## 7. Phase 0 audit — findings (2026-12-05, read-only, done by Claude in chat)

Source: `valecreative-admin-backoffice` @ `102c8e9`, `valecreative-site` `fetchContent.ts`.

**F1 — Artworks have no `published` field.** The site fetches every artwork document with no visibility filter (`getArtworks` → `docToArtwork`). Consequence: anything the assistant creates goes live at the **next Publish**, even if Publish is pressed for an unrelated change. There is no draft state today. → see Q5.

**F2 — Detecting "published" for D7.** Series: `published === true`. Artworks: no flag, so the server checks whether the public page exists: `HEAD https://valentinadamiano.it/it/works/{slug}` → 200 means live, slug locked. If the request fails (offline, timeout), the server **refuses** the slug change (`SLUG_STATUS_UNKNOWN`) rather than guessing. Same check for series (`/it/series/{slug}`) in addition to the flag.

**F3 — `techniqueId` is also a `DocumentReference`** (`normalizeReferenceValue`: `techniqueId` → `techniques/{id}`, `seriesId` → `series/{id}`). `categoryIds` stays a plain string array. `resources.ts` types both as `string` (flattened on read); the server must write refs.

**F4 — Create/update semantics (dataProvider).** Create: `createdAt: new Date()`, `createdByAdmin: <email>`, `undefined` fields stripped, `addDoc` (auto id). Update: `updatedAt: new Date()`, `updatedByAdmin: <email>`, `updateDoc`. → The tracking fields already exist, so **Q2 is solved without schema changes**: the server writes `createdByAdmin` / `updatedByAdmin` = `"claude-assistant"` (configurable).

**F5 — Artwork create form.** Required: `title`, `year`, `techniqueId`, `categoryIds` (≥1), `origin`, `availability`. Defaults: `featured`, `isHero`, `isIntro`, `showOnAboutPage` = `false`; `dimensions.unit` = `"cm"`; `year` = current year. `price` only when `availability === 'for_sale'`. `slug` = `toSlug(title)` if empty, uniqueness checked against artworks (`findArtworkBySlug`). `galleryPosition` / `featuredPosition` are **not set** on create: new artworks sort last (`?? Infinity`). The server must do the same and never set `isHero`/`isIntro`/`showOnAboutPage` to `true` (single-artwork flags, out of scope).

**F6 — Image pipeline.**
- Cover: Storage path `artworks/{uuid}/{coverFileName(slug, originalName)}`, metadata `IMAGE_UPLOAD_METADATA` (`Cache-Control: public, max-age=31536000, immutable`), original bytes uploaded unchanged.
- Gallery: **subcollection** `artworks/{artworkId}/gallery`, Storage `artworks/{artworkId}/gallery/{uuid}/{galleryFileName(slug, n, name, existing)}`, `n = existing count + 1`; gallery doc `{ original, alt: title, width, height, blurHash, uploadedAt }`, no `imagePosition` (appended last).
- `ImageObject`: `{ original: downloadURL, alt (existing alt || title), width, height, blurHash, uploadedAt: ISO string }`.
- Browser metadata: `naturalWidth/Height` (EXIF orientation applied by the browser) and BlurHash of a 64-px-wide thumbnail, components 4×3. Server: `sharp(...).rotate()` before reading size and building the 64-px RGBA thumbnail, so dimensions match. BlurHash will be close but not byte-identical (different resampler): acceptable, it's a placeholder; the parity test compares it loosely.
- Download URL: Admin SDK has no `getDownloadURL` equivalent for client-style URLs; use `getDownloadURL` from `firebase-admin/storage` (available in recent firebase-admin) so the URL format matches the existing `firebasestorage.googleapis.com/v0/b/.../o/...?alt=media&token=...`. `fileNameFromUrl` and the site's `image.remotePatterns` rely on that format.

**F7 — Series.** Create: `slug = toSlug(name)` if empty. **No slug uniqueness check for series in the backoffice** (only artworks have one); a duplicate makes the site build fail (`assertUniqueSlugs`). The server must check uniqueness for series too. `SeriesArtworksModal`: batches of 500, writes `seriesId` as ref or `deleteField()`, stamps `updatedAt`/`updatedByAdmin`, and when an artwork leaves a series whose `featuredArtworkId` pointed to it, **clears that `featuredArtworkId`** (`deleteField()`). Mirror all of this.

**F8 — Shared modules are already pure.** `slugify.ts` (no imports) and `imageFileName.ts` (imports only `slugify`, uses global `crypto.randomUUID`, available in Node ≥ 19) can be imported directly. **Phase 1 extraction is not needed** for them. `resources.ts` has a type-only import of `RaRecord` from `react-admin`: fine with `import type` if `mcp-server/tsconfig` can resolve the root `node_modules` types; otherwise re-declare `BaseRecord` locally. `refUtils.ts` / `filterUtils.ts` import the client SDK: do **not** import them, re-implement ref creation with the Admin SDK.

**F9 — Misc.** `dimensions` is required in the type but optional in the form. The scripts repo holds a prod service-account key (`google-sa-key-prod.json`), correctly gitignored; the assistant must use its **own** service account, not that key.

### Plan changes after the audit
- Phase 1 reduced to: verify imports compile from `mcp-server/`; no refactor of backoffice code.
- §5 adds `SLUG_STATUS_UNKNOWN` (refusal) and `PUBLISH_INCLUDES_NEW_CONTENT` (warning, see Q5).
- Q2 closed (use `createdByAdmin`/`updatedByAdmin`). Q1 closed (F2).
- New open question:
- **Q5 — Draft state for artworks.** (a) Accept: no schema change; the skill always reminds that new artworks go live at the next Publish, and `find_artwork` can list artworks created by the assistant and not yet live (F2 check). (b) Add optional `published?: boolean` to artworks, where **missing = published** (no migration of existing data), assistant creates with `false`, site filters `published !== false`, backoffice gets a toggle. Schema-contract change in both repos (`resources.ts` ↔ site `types.ts`) + Lighthouse rule for the site change. Default: **(a)** for v1.

## 8. Acceptance criteria

- From Claude, David can import a new artwork from Drive (texts IT/EN proposed, his data asked, summary confirmed) and see it correctly in the backoffice, ready for Publish, with no manual edits needed.
- He can create a series, link artworks, set the featured artwork, and publish it, with all warnings explained.
- Slug changes on published content, deletions and publishing are impossible through the tools, and each refusal explains why and what to do.
- Records created by the assistant are indistinguishable from those created in the backoffice (parity test green), and the public site builds without errors.
- Backoffice behaviour and Python parity tests unchanged.

## 9. Changes after Phase 3 (2026-12-05)

- **Q3 closed — import map by content.** The backoffice uploads original bytes unchanged, so a Drive file's `md5Checksum` equals the `md5Hash` of the Storage object created from it. `npm run reconcile` (CLI, **not** an MCP tool, **dry run by default**; `-- --write` persists) lists Drive images and Storage objects under `artworks/` (metadata only, no downloads), keeps only objects referenced by a document (cover `coverImage.original`, gallery docs `original`; orphan folders ignored), matches by md5 and appends `{ driveFileId, artworkId, role, storagePath, md5, source: "reconcile", recordedAt }` lines to `DRIVE_IMPORTS_PATH` (JSONL, outside the repo, append-only, idempotent on `driveFileId + storagePath`). Phase 4 imports append to the same file with `source: "import"`. Files edited before upload (e.g. Lightroom exports) do not match: they stay "new" and the skill lets David choose. First dry run on production: 167 Drive images, 138 matched (140 Storage objects, two images used twice), 29 new.
- **Admin e-mails never leave the server.** `createdByAdmin` / `updatedByAdmin` are stripped from **all** tool output (read tools now, write tools and their echoed documents in Phases 4–5). Tools expose only `createdByAssistant: boolean` (`createdByAdmin === ASSISTANT_ADMIN_ID`). The values are still written to Firestore as in F4.
- **Previews.** `preview_drive_image` added to Phase 3 (see its row) so the skill can look at an image before proposing texts. `sharp` is now a dependency (native, kept external in the bundle).
- **Build.** `tsc --noEmit` type-checks, `esbuild` bundles our code (`dist/index.js`, `dist/reconcile.js`); npm dependencies stay external.
- **Phase 4 reminder.** Uploads must set `firebaseStorageDownloadTokens` (see the note in Phase 4), and the skill must always let David choose among new Drive images: with 29 of 167 unmatched, no batch is assumed.
