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
| D11 | **Write gate.** Reads are autonomous. Every write must first show David an **exact recap** (document fields, Storage path, side effects such as series/featured changes) and **wait for his explicit approval**. Enforced **in the server**: every write tool needs a `confirmationToken` returned by the **dry run of the identical arguments** (hash of the normalized payload, expires after `CONFIRMATION_TTL_SECONDS`, default 900 s, kept in memory, **works once**). Missing, unknown, expired or mismatched token → refusal `CONFIRMATION_REQUIRED` with the reason. The real call reuses what the dry run decided (e.g. the exact Storage path). |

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

**Every write tool below is gated by D11**: dry run (`dryRun: true`, always the case when the server runs with `DRY_RUN=true`) returns the recap data, `sideEffects` and a `confirmationToken`; the real call must pass that token with the identical arguments.

> **Upload metadata and download URL (verified against `firebase-admin` 14.5.1, `lib/storage/index.js`). The `getDownloadURL` part is superseded by §12: it failed in production, the URL is now built locally.** `getDownloadURL` from `firebase-admin/storage` does **not** create a token: it reads the file's existing `firebaseStorageDownloadTokens` and throws `no-download-token` if there is none. The browser SDK adds a token on upload; the Admin SDK does not. So every upload must set, together with `Cache-Control` and the content type:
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
   3. **Always ask, never deduce**: year, origin, availability, price (when for sale), categories, dimensions and support. The title may be pre-filled from the file name (say so). The technique may be *suggested* from the image, as one of the existing techniques, but is always confirmed. Never infer the others from the image, the file name or the Drive date.
   4. **Always offer the existing options** from `list_taxonomies` (techniques, categories, series) when asking, so only valid values are chosen; resolve names to ids with it.
   5. Check duplicates with `find_artwork`.
   6. **Write gate (D11)**: run the dry run of every write, show an **exact recap in Italian** (every document field, the Storage path, side effects such as series/featured changes, and that the artwork goes live at the next Publish) and **wait for an explicit "sì"**. Only then make the real call, passing the `confirmationToken`. One approval covers only what the recap listed: create + import + attach of the *same* artwork may share one recap (later steps still need their own dry run, because their arguments contain the new artwork id and image URL; check it matches the recap), but never chain an unlisted write. If the server was restarted or the token expired, run the dry run again and, if anything differs from the recap, ask again.
   7. Report document ids and backoffice links.
   8. Remind: review in the backoffice, then press Publish.
3. **Series workflow**: propose composition (e.g. by technique/year/theme) → David confirms → `create_series` → `set_series_artworks` → propose featured artwork → `set_featured_artwork` → texts IT/EN (short description vs long intro, never mixed) → publish only on explicit request, relaying all warnings.
4. **Transparency rule (D9)**: whenever a tool returns a refusal, a `NEEDS_CONFIRMATION`, or a warning, or whenever the assistant makes a choice on David's behalf (slug, deduced category, featured artwork, order), state it in one clear sentence with the reason **before** proceeding. Never retry a refused action in another form.
5. **Hard limits**, explained when they come up: no publishing, no slug change on published content (explain why and what to do manually, including the 301), no deletions.
6. **Batching**: max ~10 artworks per confirmation round, to keep summaries readable.

### Phase 7 — Plugin packaging

- `plugin/.claude-plugin/plugin.json` (name `valecreative-assistant`, description, version).
- `plugin/.mcp.json` registering the server as a local stdio command (`node <abs path>/mcp-server/dist/index.js`), env from `mcp-server/.env`.
- `mcp-server/README.md`: **keep the write tools (`create_artwork`, `update_artwork`, `import_image_from_drive`, `attach_artwork_image`, and later the series writes) on "ask every time" in Claude's permissions, never "always allow"** (D11 is enforced by the server, this is the second lock); service account setup, sharing the Drive folder with the SA email, `.env`, build, install the plugin in Claude Code / Claude desktop, dry-run first run.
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
| `CONFIRMATION_REQUIRED` | refusal | a write without a valid `confirmationToken` from the dry run of the identical arguments (D11) |
| `UPLOAD_VERIFICATION_FAILED` | refusal | the uploaded image's public download URL does not serve it (status, content-type, size or md5) |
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

## 10. Phase 4 as built (2026-12-05)

Deviations from the Phase 4 table, all deliberate:

- **`import_image_from_drive` takes `artworkId`, not `slug`.** The gallery path needs the artwork id (`artworks/{artworkId}/gallery/{uuid}/…`), and the file name must come from the artwork's real slug. The artwork must exist (or be a dry-run placeholder, below). `alt` is optional and defaults to the artwork title, like the backoffice. **`altEn` is dropped**: `ImageObject` has a single `alt` (CLAUDE.md). Only JPEG/PNG/WebP, max 100 MB; the downloaded bytes are checked against the Drive md5 before upload.
- **Dry-run placeholder id.** A dry-run `create_artwork` returns `id: "DRYRUN:<slug>"`. `import_image_from_drive` and `attach_artwork_image` accept it only when they are dry runs too, so the whole create → import → attach flow can be previewed with nothing written. Real writes refuse it.
- **`DRY_RUN` defaults to `true`** in code and `.env.example` (writes are opt-in). The server-wide switch wins over a per-call `dryRun: false`.
- **Emulator safety:** `FIRESTORE_EMULATOR_HOST` and `FIREBASE_STORAGE_EMULATOR_HOST` must be set together or not at all (config refuses a mix).
- **`attach_artwork_image` validates the ImageObject** (alt, width/height, blurHash, ISO date), that `original` is a download URL of OUR bucket in the right place for the role/artwork, and (real writes) that the Storage object exists. Gallery docs mirror `GalleryTab` (`caption: ''`, `captionEn: ''`, ISO-string `uploadedAt`, no `imagePosition`, `createdAt`/`createdByAdmin` stamps).
- **`update_artwork`** is built as specified, plus: `null`/`""` removes an optional field; leaving a series (move or `seriesId: null`) clears that series' `featuredArtworkId` when it pointed at the artwork, in the same batch, with a `FEATURED_REMOVED` warning (mirrors `SeriesArtworksModal`); a price is refused unless availability is `for_sale`; no-op updates write nothing.
- **`CACHE_CONTROL`** is duplicated from `storageUtils.ts` (that file imports the client SDK); `npm run test:parity` fails if they diverge.
- **Tests:** `npm run test:emulator` runs the whole artwork flow (16 checks) against the Firebase emulators (config `firebase.emulators.json`; Drive is read for real, nothing reaches production), `npm run test:unit` runs the import smoke and the metadata parity check.

## 11. Write gate as built (2026-12-05)

- `src/confirmations.ts`: tokens in memory, `sha256(tool + canonical normalized payload)`; `dryRun` and `confirmationToken` are not part of the payload; `normalizePayload` ignores key order and `undefined`. `verifyConfirmation` checks without spending (a transient failure before the write does not burn the token); `spendConfirmation` is called immediately before the write.
- Dry-run results carry `confirmationToken`, `confirmationExpiresAt` and a `sideEffects` list. `import_image_from_drive` pins the Storage path in the token's context, so the real upload goes to exactly the path in the recap (tested).
- A restart invalidates all tokens. Practical consequence: after switching `DRY_RUN=false` and restarting, re-run the dry run (per-call `dryRun: true` still works with `DRY_RUN=false`) and compare it with the recap before the real call.
- A chained flow needs one dry run + one real call **per write**, because the later writes' arguments contain values that exist only after the previous real write (artwork id, image URL).
- Tests: `npm run test:confirmations` (expiry, single use, mismatch, injected clock) and the emulator flow (missing, mismatched, reused and unknown tokens, exact-path pinning).

## 12. Finding from the first production write (2026-12-06): no `getDownloadURL` (supersedes the Phase 4 note)

The first real `import_image_from_drive` uploaded the object correctly (`storage.objects.create` works) and then failed in `getDownloadURL` from `firebase-admin/storage` with "Permission denied. Please enable Firebase Storage…": that helper calls the Firebase Storage REST API, which needs a permission the least-privilege service account does not have, and the emulators never exercised that call. Decision: keep the account's roles as they are and **do not use `getDownloadURL`**. The tool sets `firebaseStorageDownloadTokens` at upload (as the Phase 4 note says), reads the object metadata back (`storage.objects.get`) to confirm the token was stored, and builds the URL locally in the identical format `https://firebasestorage.googleapis.com/v0/b/{bucket}/o/{encodedPath}?alt=media&token={token}`. A failure after the upload is written to the audit log (`result: "error"`, with the Storage path) and the tool never retries silently. The failed attempt left one orphan object in Storage (cleaned with `normalize_data.py cleanup-old-files --orphans`, which uses a key allowed to delete; the assistant's account cannot delete, by design, D8).
- **Public-URL check (added the same day, after the first successful production upload).** After the metadata read-back, `import_image_from_drive` fetches the URL it built with an anonymous GET (no credentials, `src/downloadCheck.ts`) and requires HTTP 200, the expected `content-type`, exactly the uploaded byte count and the uploaded md5. Network errors and 5xx get one retry after one second; anything else fails at once. On failure the tool refuses with `UPLOAD_VERIFICATION_FAILED`, does **not** return the image, does not touch the import map, writes an audit entry (`result: "refused"`, with the Storage path) and says the upload stays in Storage as an orphan. Tested by `npm run test:download` (fake fetch: 403, 404, wrong type, wrong size, same-size/different-bytes, retries, no credentials sent) and, for the success path, by the emulator flow. The first real check (curl, same URL) returned 200, `image/jpeg`, 603,740 bytes, md5 equal to the Drive file's.

## 13. Phases 5 and 6 as built (2026-12-06)

**Phase 5 — series write tools** (`src/tools/seriesWrites.ts`, `src/validation/series.ts`), all behind the D11 write gate:

- `create_series`: name required, slug derived from the name if empty and **checked unique** (the backoffice does not), `order` defaults to 0 (reported as an adjustment), always created **unpublished**. Passing `published` is refused (it is in the schema only so that it is refused explicitly instead of silently dropped by the SDK).
- `update_series`: partial; `null`/`""` removes an optional field. **D7 for series uses both signals**: `published === true` OR the page `/it/series/{slug}` is live → `SLUG_CHANGE_ON_PUBLISHED`; site unreachable → `SLUG_STATUS_UNKNOWN`. `published: true` warns (never refuses) with `SERIES_EMPTY_ON_PUBLISH` and `SERIES_MISSING_EN` computed on the resulting state.
- **Short vs long text** is enforced: a blank line inside `description`/`descriptionEn` is refused (`VALIDATION_FAILED`, "put long copy in intro"); over 160 characters only adds a note (the site shortens it for the meta description).
- `set_series_artworks`: only the diffs, `seriesId` as `DocumentReference` / `deleteField()`, sequential batches of at most 500 (505 links = 2 batches, tested), moves from another series need `confirmMoveFromOtherSeries` (`NEEDS_CONFIRMATION` names each artwork and its series), and, like `SeriesArtworksModal`, an artwork leaving a series that had it as featured clears that series' `featuredArtworkId` (`FEATURED_REMOVED`). Not atomic across batches (same as the modal); a failure reports how many batches were committed.
- `set_featured_artwork`: plain string id, `FEATURED_NOT_IN_SERIES` if not linked; `artworkId: null` clears it.
- **Silent-drop fix (also for artworks):** the SDK strips unknown arguments, so `isHero`, `isIntro`, `showOnAboutPage` (artworks) and `published` (create_series) are now declared and **refused explicitly** rather than ignored.
- Tests: `test/flow.series.emulator.ts` (25 checks, emulators) and `npm run test:chunks`; the artwork flow now has 24.

**Phase 6 — skill:** `plugin/skills/valecreative-assistant/SKILL.md`. English instructions, Italian conversation. Contains the hard limits, D9 transparency, the D11 write protocol (dry run → Italian recap → explicit "sì" → real call with the token → read-back), the always-ask list (year, origin, availability, price, categories, dimensions, support; technique suggested but confirmed), "always offer the existing options", the artwork and series workflows, the Italian recap template, batching (~10), and the lessons of the first production run (files edited before upload look "new", some Drive files are not artworks, `UPLOAD_VERIFICATION_FAILED`, orphans). The tone guidance points to `valecreative-social-playbook.md` / `valecreative-context.md`, which were not available to the author of the skill: review that part.

## 14. Phase 7 as built (2026-12-06)

- **Self-contained plugin:** installed plugins are copied to a cache and nothing outside the plugin root is copied, so `plugin/` holds everything: `.claude-plugin/plugin.json`, `.mcp.json` (`node ${CLAUDE_PLUGIN_ROOT}/server/index.js`, no absolute paths), `skills/`, `package.json` + lockfile (runtime deps identical to `mcp-server`, guarded by `npm run test:plugin-deps`) and the generated, gitignored `server/` bundle. `npm run build:plugin` builds, copies, and installs deps there.
- **Config lookup** (`config.ts`): `VALECREATIVE_ENV_FILE` → `mcp-server/.env` → `~/.config/valecreative/assistant.env`; audit log defaults to `~/.config/valecreative/audit-log.jsonl`; keys inside the repo or plugin folder are refused.
- **Marketplace:** `.claude-plugin/marketplace.json` at the repo root (`valecreative` → `./plugin`). `claude plugin validate` passes for both.
- **Verified (CLI, fresh headless session, `--plugin-dir ./plugin`, read tools only, write tools disallowed):** server `plugin:valecreative-assistant:valecreative` connected; 6 read tools exposed under `mcp__plugin_valecreative-assistant_valecreative__*` (write tools hidden by the deny list); `list_taxonomies` (12 categories, 15 techniques, 7 series), `find_artwork` ("galassia" → `la-galassia-in-mano`, visibility `live`), `list_drive_images` (29 new, 139 already imported). The stdio server did receive `VALECREATIVE_ENV_FILE` from the parent environment.
- **Not verified:** installing via the marketplace into the cache; the Claude desktop app (shared `~/.claude` with the CLI is undocumented); the exact `permissions.ask` syntax in the desktop UI.
- **Fixed before first real use:** `list_drive_images` now returns compact rows (id, name, sizeBytes, modifiedTime), `show: new|imported|all` (default `new`; imported rows carry a short `reason`, new-only mode just counts them), `pageSize` (default 30, max 100) and `pageToken`; `truncated`, `nextPageToken` and `truncatedNote` say explicitly when rows are left out. Thumbnail links and md5 are no longer returned. The skill was updated.

## 15. Desktop extension and skill ZIP (2026-12-06)

Goal: use the assistant mainly from the **chat** of the Claude desktop app (Mac now, Valentina's Windows PC later), not only from Claude Code. No tool behaviour changed.

- **Extension (.mcpb)** built with the official `@anthropic-ai/mcpb` CLI (devDependency): `mcpb/manifest.template.json` (manifest_version 0.3, `server.type: node`, `command: node ${__dirname}/server/index.js`, `env` filled from `user_config`), `build-mcpb.mjs`, `npm run build:mcpb [-- darwin-arm64|win32-x64]`. Per target the script stages `dist/index.js` + the runtime dependencies (same versions and lockfile as the package) with `npm install --omit=dev --os=… --cpu=…`, checks that the platform's `@img/sharp-*` binaries are present and no other platform's are, validates the manifest, and runs `mcpb pack`. Output `dist-mcpb/valecreative-assistant-<version>-<target>.mcpb` (~24 MB packed, ~102 MB unpacked; `googleapis` is most of it), gitignored.
- **Platform declaration:** the manifest's `compatibility.platforms` only knows the OS (`darwin`, `win32`), not the CPU, hence one file per target, named with the architecture. Unsupported CPUs (Intel Mac, Windows on ARM) are not built.
- **user_config:** `service_account_key` (type `file`, `sensitive`), `firebase_project_id`, `storage_bucket`, `drive_folder_id`, `assistant_admin_id`, optional `site_url`, plus two the server needs that the request did not list: **`backoffice_url`** (required: `BACKOFFICE_BASE_URL` has no default and is used for links) and **`dry_run`** (boolean, default **on**, so that a fresh install cannot write until someone turns it off; the server's own default is the same).
- **Config change (`src/config.ts`):** the extension passes settings as environment variables, which `loadConfig` already read (client variables win over files). New: a variable that is empty, whitespace, or still a literal `${…}` placeholder is dropped before validation, so an empty optional "Site URL" falls back to the default instead of failing the URL check, and an empty required one is reported as `X is missing`. Everything else (same schema, key outside the repo/extension folder, not the CI key, valid service account JSON, emulator all-or-nothing) is untouched. `npm run test:config` covers it, bundled into `dist-test/cfg/` so a developer's `.env` / `~/.config/valecreative/assistant.env` cannot mask results.
- **Skill ZIP:** `build-skill-zip.mjs` / `npm run build:skill-zip` → `dist-skill/valecreative-assistant.zip` (fflate, fixed timestamps, so it is reproducible). Top level `valecreative-assistant/` with `SKILL.md` and `references/tone.md`; the build fails if `name` ≠ folder, the description is over 1024 characters, or the text mentions "David". The sources are the plugin's (`plugin/skills/`), edited in place: "David" → "the user", internal plan ids (D9/D11) removed, a "Where the tools come from" section (extension in the desktop app, plugin in Claude Code; if the tools are missing, say so in Italian and stop) added. Still English instructions, Italian conversation.
- **Verified (2026-12-06, this Mac, arm64):** both bundles build; the darwin one unpacked in a clean folder, started over stdio exactly as Desktop does (settings as env vars, empty site URL, unreplaced key placeholder, emulators), listed all 14 tools and answered `list_taxonomies`; its `sharp` native module loads. `test:unit` (incl. the new `test:config`), `test:emulator` (24 + 25 checks) pass; `claude plugin validate ./plugin` passes.
- **Not verified:** installing either file in Claude Desktop itself (no GUI here); the Windows bundle was built and its binaries checked (`sharp-win32-x64`, libvips DLLs) but never run; whether Desktop's bundled Node satisfies `runtimes.node >=22` (if it is older the install may be refused: lower the constraint in the manifest template, the server only needs `process.loadEnvFile`, Node ≥ 20.12); how Desktop stores the picked key file (the server needs a real path outside the extension folder and refuses one inside it).
- **Leftover:** tool refusals and descriptions in `src/` still say "David" (e.g. "Ask David to confirm"); the skill tells the model to talk to "the user", but those strings reach the chat. Left alone on purpose (no behaviour change); worth a wording-only pass.

## 16. Desktop startup failure (2026-12-06): `~` in the key path

Symptom in Claude Desktop: server exits ~0.4 s after `initialize`, nothing in `mcp-server-<name>.log`, then "Version negotiation failed". **Cause:** the key was configured as `~/.config/valecreative/assistant-sa.json`; `config.ts` expanded `~` for every other path but not `GOOGLE_APPLICATION_CREDENTIALS`, so it resolved to a folder literally named `~` under the process's working directory (`/~/.config/…`) and the config check refused it. The message *was* written to stderr, but Desktop shows a built-in-Node server's stderr only in `~/Library/Logs/Claude/main.log` (`[UtilityProcess stderr]`), not in the per-server log. Found there, reproduced with the installed bundle and system Node.
- Fix: `~` is expanded in the key path (`test:config` covers it). Desktop runs the server in an Electron UtilityProcess ("Using built-in Node.js"); `ELECTRON_RUN_AS_NODE=1` does not turn the app binary into a Node (it starts the app), so the server cannot be run under that exact runtime from a shell; the failure did not need it.
- Hardening: startup failures flush stderr before exiting; `uncaughtException` / `unhandledRejection` log and exit; `sharp` loads lazily (`src/sharp.ts`), so a native-module problem only fails the two image tools, with a message naming platform and Node version. Tool behaviour unchanged. Verified: server without sharp still starts and lists tools.
- Extension version 0.1.1. Still unverified: sharp inside Desktop's UtilityProcess runtime.

## 17. Social media uploads: `upload_social_assets` (2026-12-06, version 0.2.0)

Scope extension of D5 (artworks and series): one more write tool, **`upload_social_assets`**, so the files for Metricool posts no longer go to `social/<YYYY-MM>/` by hand. D6 (no publish), D8 (no delete tool) and D11 (write gate) are unchanged; the tool is a ninth write tool and the server now exposes 15 tools. The skill's description was widened to say so and still says "only for this catalogue".

- **Code:** `src/tools/social.ts` (tool), `src/social.ts` (pure rules: name/month patterns, type table, magic bytes, symlink-safe source resolution, `runBatch`), `src/colr.ts` (MP4 `colr` parser). Small changes elsewhere: `downloadUrl` exported (token optional), `verifyPublicDownload` takes an optional timeout (videos), new codes `VIDEO_HDR`, `ALREADY_EXISTS`, `UPLOAD_FAILED` and warning `VIDEO_COLOR_UNKNOWN`, config `SOCIAL_SOURCE_DIR` (default `~/Workspace/valecreative/social`, `~` expanded, optional `.mcpb` setting of type `directory`).
- **Rules as specified:** source only `<SOCIAL_SOURCE_DIR>/<YYYY-MM>/`, destination only `social/<YYYY-MM>/<name>`; names `[a-z0-9][a-z0-9._-]*` (≤ 100, so no `..`, slashes or capitals); `.jpg/.jpeg/.png` ≤ 20 MB, `.mp4` ≤ 300 MB; no overwrite (`ALREADY_EXISTS` + existing URL, plus `ifGenerationMatch: 0`); `Cache-Control` immutable + download token; each URL verified with the existing anonymous GET check; one audit line per file; one dry run per batch, token bound to the exact list.
- **Decisions where the request was open:** (1) a dry run with any refused file is refused as a whole, with every file's verdict in `details.files` and **no token**, rather than issuing a token for the good subset (the approved recap must equal what is uploaded); the top-level code is the shared code of the problems, else `VALIDATION_FAILED`. (2) The real call re-inspects everything and refuses if a file's size or md5 differs from the dry run. (3) The month, when omitted, is fixed by the dry run (stored with the token), so a month change between dry run and real call cannot move the files. (4) Content must match the extension (magic bytes); QuickTime `.mov` renamed `.mp4` is refused. (5) HDR = BT.2020 primaries (9) **or** transfer PQ (16) / HLG (18); `nclc` (QuickTime) is read like `nclx`; only the first video track counts. (6) Maximum 20 files per call. (7) Symlinks that stay inside the month folder are accepted, ones that resolve outside are refused.
- **Reference file (added after the first version):** `plugin/skills/valecreative-assistant/references/social-assets.md` (specs, HDR fix with the exact ffmpeg command, cleanup commands; `normalize_data.py cleanup-old-files --orphans` verified by the user to list `social/` files). The skill's section, the `VIDEO_HDR` and `VIDEO_COLOR_UNKNOWN` texts in `src/errors.ts` point to it (the server cannot read the skill, so it names the file), and it ships in the skill ZIP and the plugin. The ZIP build now checks every reference file for "David".
- **Parser limits:** it trusts the container: it does not decode video, so a file that declares SDR but contains HDR data would pass; Dolby Vision profiles without HDR `colr` values are not detected. A `moov` over 64 MB is reported as unknown.
- **Tests:** `test:colr` (15 checks on synthetic MP4s: SDR, PQ, HLG, nclc, ICC-only, no colr, `moov` at the end, 64-bit box, audio track first, header-only reads, damaged input), `test:social` (13: names, types, magic bytes, symlinks, `runBatch` stops at the first failure), `test:config` (+ `SOCIAL_SOURCE_DIR`), and `test/flow.social.emulator.ts` (20 checks on the Storage emulator: batch upload with metadata/anonymous GET/md5, existing file refused with its URL, a file created after the dry run not overwritten, path traversal and symlink escape refused, wrong type/content/empty/oversize refused, PQ and HLG fixtures refused, SDR fixture accepted, no-colr warning, token bound to the batch, file changed after the recap refused, default month, audit log, nothing outside `social/` touched). The video fixtures are **synthetic** (box structure only, `test/mp4Fixture.ts`; ffmpeg is not installed here): they prove the parser and the tool, not that a real iPhone/Premiere export reports what is expected. The first real HDR/SDR file should be tried in a dry run.
- **Not verified:** the emulator was not shown to *reject* an `ifGenerationMatch: 0` overwrite (the pre-check refuses first; the precondition is the production backstop); a real 300 MB upload (the download check holds the file in memory and its timeout is 20 s + 1 s/MB, capped at 10 min); the `.mcpb` folder-picker setting in Claude Desktop (no GUI here); nothing was run against production.


## 18. Cover alt text: `update_artwork.coverAlt` (2026-12-19, version 0.3.0)

Before this, an existing cover's alt could not be fixed: `update_artwork` did not touch images and `attach_artwork_image` answers `changed: false` for the same image, so the only way was to re-import the file and orphan the old folder.

- **Code:** optional `coverAlt` on `update_artwork` only; validation in `src/validation/artwork.ts` (trimmed, not empty, ≤ 250 characters); written as the dotted path `coverImage.alt`, so the other fields of the `ImageObject` are untouched; new refusal `NO_COVER_IMAGE`; same dry run, token, `updatedAt` / `updatedByAdmin` stamps and audit line as the other `update_artwork` changes. Calls without `coverAlt` behave as before. `attach_artwork_image` is unchanged; no delete or overwrite capability; gallery images are out of scope.
- **Limit:** the token is bound to the arguments, not to the cover file: if the cover were replaced between the dry run and the real call, the approved text would be written on the new image.
- **Normalizer:** `valecreative-firebase-set-scripts/normalizer/alt_rules.py` treated any alt starting with "Foto …" / "Image …" as a camera file name, so `normalize_data.py normalize --apply` (and `cleanup_alt_text.py --apply`) would have replaced such a sentence with the title. The camera-prefix rule now also needs a digit or no spaces.
- **Tests:** `test:artwork-validation` and `test/flow.coveralt.emulator.ts` (emulators only, no Drive).
