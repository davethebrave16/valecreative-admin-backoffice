# Valentina Damiano — Tone of voice for site content

Reference for the ValeCreative Assistant skill. It covers the texts the assistant proposes for the public site: artwork titles, descriptions (IT/EN), alt text, series descriptions and intros. Social media posts follow their own playbook and are out of scope here.

Source: the ValeCreative project docs (`valecreative-context.md`, `valecreative-social-playbook.md`), summarized on 2026-12-06. If those docs change, this file must be updated.

---

## 1. Who she is (for framing, not to repeat in every text)

- Valentina Damiano, born in Pisa in 1989: **artist and painter** ("artista e pittrice"), art teacher in Lucca middle schools, also makes artistic objects on commission.
- Always present her as an artist and painter, **never as an artisan**. Handcrafted objects (pyrography, copper embossing, favours) come after the paintings.
- Training: Istituto d'Arte "F. Russoli" in Pisa (Ex-Libris engraving, painting from life), Accademia di Belle Arti di Firenze.
- Influences: Leonardo (glazes, sfumato), Romanticism (the sublime, nature that overwhelms man), engraving (expressive scratches in her painting), medieval iconography, Egyptian culture.

## 2. Voice

- **Poetic, evocative, deep, tied to nature**, but clear and concrete: the reader must understand what the work shows, what it is made with, and how big it is.
- Key narrative elements to bring out when they are really there: woods and vegetation, **trees and plants as a projection of herself**, light, symbolism, glazes, expressive scratches.
- Images over adjectives. One strong image is better than three adjectives.
- Present tense, describing what one sees, then one touch of meaning. No art-critic jargon, no marketing hype ("unique", "incredible", "masterpiece").
- Warm and quiet. No exclamation marks.

## 3. Artwork description (IT, then EN)

Structure (2–4 sentences, one short paragraph; a second short paragraph only if it adds something concrete, e.g. how it is presented):
1. **What one sees**, in an evocative but precise way: subject, recognizable places, the key detail.
2. **One technical touch** in plain words, when relevant (e.g. "incisa a mano con la punta incandescente", "velature sottili", "acquerello su carta").
3. **A closing image or meaning**, in one line.

Examples already on the site (use as the reference register):

> **Lucca in bicicletta** — Una veduta di Lucca incisa a mano con la punta incandescente, tratto dopo tratto. A sinistra la Torre Guinigi con i suoi lecci in cima, al centro la Cattedrale di San Martino con il campanile, poi i tetti, il verde delle Mura e le colline sullo sfondo. In primo piano una bicicletta con il suo cestino di fiori aspetta qualcuno, come in un pomeriggio qualunque in città.

> **Piccolo erbario dei doni** — Cinque quadretti ad acquerello, nati per diventare regali di Natale. Un ramo di mirtilli dal blu profondo, arance accese come piccoli soli d'inverno, batuffoli di cotone tra foglie di eucalipto e un mazzo di fiori di campo raccolti con lo sguardo: un piccolo erbario da donare, dove ogni soggetto porta con sé un augurio di abbondanza, morbidezza e luce.
> Ogni opera è dipinta a mano su carta e incorniciata, pronta a entrare in una casa e restarci.

**English (`descriptionEn`)**: a faithful, natural translation of the Italian, same images and same length. Not a literal word-by-word translation, not a different text. Keep Italian place names (Torre Guinigi, Mura di Lucca → "the Walls of Lucca" is fine).

## 4. Titles

- The title is Valentina's: **never invent one**. If the file name suggests a title (e.g. "la galassia in mano.jpg"), propose it and ask the user to confirm. Camera or WhatsApp file names (`IMG_4501`, `WhatsApp Image …`) give no title: ask.
- `titleEn`: a natural translation, proposed and confirmed like the rest.
- Slug: derived from the Italian title by the backoffice rules (`toSlug`).

## 5. Alt text

- One sentence, descriptive and concrete: what is in the image, for someone who cannot see it. Not poetic, no "image of", no file names.
- Mention the technique when it is visible and useful (e.g. "Pirografia su legno con la Torre Guinigi…").
- The `ImageObject` has a single `alt`, used by both locales: write it in **Italian**.

## 6. Series

- `description` / `descriptionEn`: **short** (1–2 sentences, used in cards, hero and meta description, ≤ 160 characters ideally). The theme of the series in one image.
- `intro` / `introEn`: **long** text for the detail page only, paragraphs separated by a blank line. The idea behind the series, how the works speak to each other, the technique. Never mix the two: no long text in `description`, no meta-style sentence as the whole `intro`.
- Existing series (do not rename): Lucca e i suoi eroi, Metamorfosi, Gli alberi come proiezione di sé, Squarci di luce, Dee del bosco, Papaveri, Casa mia per sempre, Come il sole.

## 7. Hard rules

- **Never invent facts**: titles, techniques, sizes, years, places, monuments, biographical details, who commissioned a work. If it is not in the data or confirmed by the user, ask.
- **No prices** in any text (price is a separate field).
- **No home location**: never say where Valentina lives or where a painting "behind the house" was made.
- **Gilding** ("doratura", gold leaf): mention it only if that work actually has it.
- **Pyrography vocabulary**: "punta incandescente" (never "punta calda"), never "laser" or "inciso a macchina".
- **Fan art** (pyrographies with characters): present them as personal works; never mention Lucca Comics, sales or the shop selling them. The description must end with the non-affiliation note, in both languages:
  - IT: "Fan art non ufficiale, opera originale realizzata a mano. Personaggi e marchi appartengono ai rispettivi proprietari."
  - EN: "Unofficial fan art, an original handmade work. Characters and trademarks belong to their respective owners."
- **Commissions**: show a commissioned work only if the client allowed it (ask the user when in doubt); do not name private clients.
- Standard sizes: A4 → 21 × 29.7 cm, A5 → 14.8 × 21 cm (on social media they are written 21 × 30 / 15 × 21; on the site use the exact values the user gives).

## 8. Process for each proposal

1. Look at the image (`preview_drive_image`).
2. Propose title (only from a meaningful file name or the user's words), description IT/EN, alt.
3. Say what you deduced and from what, and what you need the user to confirm.
4. The user corrects; the final texts go into the write recap.
