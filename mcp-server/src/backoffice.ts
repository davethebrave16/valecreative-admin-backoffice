// The only place where the server reaches into the backoffice sources (decision D3: no copies).
// Only pure modules are imported: slugify.ts has no imports, imageFileName.ts imports only slugify,
// and types/ is erased at build time. Do NOT import refUtils.ts / filterUtils.ts / storageUtils.ts
// (client SDK): references and Storage access are re-implemented with the Admin SDK.
export { toSlug, SLUG_PATTERN } from '@backoffice/utils/slugify'
export { coverFileName, galleryFileName, fileNameFromUrl, fileExtension } from '@backoffice/utils/imageFileName'
export * from '@backoffice/types'
