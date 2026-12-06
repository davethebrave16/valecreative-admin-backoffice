// Colour information of an MP4 video, read in pure JS (no ffmpeg): the `colr` box of the first video track's
// sample description (moov > trak > mdia > minf > stbl > stsd > <codec entry> > colr). Only box headers and
// `moov` are read, never the media data, so a 300 MB file costs a few small reads.

/** Where bytes come from: a file handle in production, a Buffer in tests. */
export interface ByteSource {
	size: number
	read(offset: number, length: number): Promise<Buffer>
}

export const bufferSource = (buffer: Buffer): ByteSource => ({
	size: buffer.length,
	read: async (offset, length) => buffer.subarray(offset, offset + length),
})

export type ColourVerdict = 'sdr' | 'hdr' | 'unknown'

export interface VideoColour {
	verdict: ColourVerdict
	/** `nclx` (ISO) or `nclc` (QuickTime); `icc` when the box only carries an ICC profile. Absent when there is no colr box. */
	colourType?: 'nclx' | 'nclc' | 'icc'
	primaries?: number
	transfer?: number
	matrix?: number
	fullRange?: boolean
	/** Human-readable explanation of the verdict. */
	summary: string
}

// ISO/IEC 23091-2 code points (same numbers as H.273).
const PRIMARIES: Record<number, string> = { 1: 'BT.709', 4: 'BT.470M', 5: 'BT.470BG', 6: 'SMPTE 170M', 7: 'SMPTE 240M', 9: 'BT.2020', 11: 'DCI-P3', 12: 'Display P3' }
const TRANSFER: Record<number, string> = { 1: 'BT.709', 6: 'SMPTE 170M', 13: 'sRGB', 14: 'BT.2020 10-bit', 15: 'BT.2020 12-bit', 16: 'PQ (SMPTE ST 2084)', 18: 'HLG (ARIB STD-B67)' }
const MATRIX: Record<number, string> = { 0: 'identity', 1: 'BT.709', 5: 'BT.601', 6: 'SMPTE 170M', 9: 'BT.2020 non-constant', 10: 'BT.2020 constant' }
const label = (table: Record<number, string>, code: number): string => `${table[code] ?? 'unknown'} (${code})`

const BT2020_PRIMARIES = 9
const PQ = 16
const HLG = 18

export const classifyColour = (primaries: number, transfer: number): ColourVerdict => (primaries === BT2020_PRIMARIES || transfer === PQ || transfer === HLG ? 'hdr' : 'sdr')

interface Box {
	type: string
	/** First byte after the box header. */
	start: number
	end: number
}

const MAX_MOOV_BYTES = 64 * 1024 * 1024

// Reads the box header at `offset`; null when it is malformed or runs past `limit`.
const parseHeader = (head: Buffer, offset: number, limit: number): Box | null => {
	if (head.length < 8) return null
	let size = head.readUInt32BE(0)
	const type = head.toString('latin1', 4, 8)
	let headerLength = 8
	if (size === 1) {
		if (head.length < 16) return null
		size = Number(head.readBigUInt64BE(8))
		headerLength = 16
	} else if (size === 0) size = limit - offset // extends to the end of the container
	if (!Number.isSafeInteger(size) || size < headerLength || offset + size > limit) return null
	return { type, start: offset + headerLength, end: offset + size }
}

const boxesIn = (buffer: Buffer, start: number, end: number): Box[] => {
	const boxes: Box[] = []
	let offset = start
	while (offset + 8 <= end) {
		const box = parseHeader(buffer.subarray(offset, Math.min(offset + 16, end)), offset, end)
		if (!box) break
		boxes.push(box)
		offset = box.end
	}
	return boxes
}

const child = (buffer: Buffer, parent: Box, type: string): Box | undefined => boxesIn(buffer, parent.start, parent.end).find((box) => box.type === type)

// VisualSampleEntry: 78 bytes of fixed fields after the box header, then the codec's child boxes (avcC, colr, …).
const VISUAL_SAMPLE_ENTRY_FIELDS = 78

const readColr = (buffer: Buffer, colr: Box): VideoColour => {
	const colourType = buffer.toString('latin1', colr.start, colr.start + 4)
	if ((colourType === 'nclx' && colr.end - colr.start >= 11) || (colourType === 'nclc' && colr.end - colr.start >= 10)) {
		const primaries = buffer.readUInt16BE(colr.start + 4)
		const transfer = buffer.readUInt16BE(colr.start + 6)
		const matrix = buffer.readUInt16BE(colr.start + 8)
		const fullRange = colourType === 'nclx' ? (buffer[colr.start + 10] & 0x80) !== 0 : undefined
		const verdict = classifyColour(primaries, transfer)
		const described = `primaries ${label(PRIMARIES, primaries)}, transfer ${label(TRANSFER, transfer)}, matrix ${label(MATRIX, matrix)}`
		return {
			verdict,
			colourType,
			primaries,
			transfer,
			matrix,
			...(fullRange === undefined ? {} : { fullRange }),
			summary: verdict === 'hdr' ? `HDR: ${described}` : `SDR: ${described}`,
		}
	}
	if (colourType === 'prof' || colourType === 'rICC') return { verdict: 'unknown', colourType: 'icc', summary: 'The colr box only carries an ICC profile: primaries and transfer are not declared.' }
	return { verdict: 'unknown', summary: `The colr box has an unsupported type "${colourType}".` }
}

const NO_COLOUR: VideoColour = { verdict: 'unknown', summary: 'No colr box in the video track: colour primaries and transfer are not declared.' }

const colourOfMoov = (moov: Buffer): VideoColour => {
	const root: Box = { type: 'root', start: 0, end: moov.length }
	for (const trak of boxesIn(moov, root.start, root.end).filter((box) => box.type === 'trak')) {
		const mdia = child(moov, trak, 'mdia')
		const hdlr = mdia && child(moov, mdia, 'hdlr')
		// hdlr payload: version/flags (4), pre_defined (4), handler_type (4)
		if (!mdia || !hdlr || moov.toString('latin1', hdlr.start + 8, hdlr.start + 12) !== 'vide') continue
		const minf = child(moov, mdia, 'minf')
		const stbl = minf && child(moov, minf, 'stbl')
		const stsd = stbl && child(moov, stbl, 'stsd')
		if (!stsd) continue
		// stsd payload: version/flags (4), entry_count (4), then the sample entries (each a box)
		for (const entry of boxesIn(moov, stsd.start + 8, stsd.end)) {
			const colr = boxesIn(moov, entry.start + VISUAL_SAMPLE_ENTRY_FIELDS, entry.end).find((box) => box.type === 'colr')
			if (colr) return readColr(moov, colr)
		}
		return NO_COLOUR // the first video track has no colr
	}
	return { verdict: 'unknown', summary: 'No video track found in the file.' }
}

// Finds `moov` among the top-level boxes (it can come after the media data) and reads the colour of the first
// video track. Never throws on a malformed file: it answers `unknown` with the reason.
export const parseMp4Colour = async (source: ByteSource): Promise<VideoColour> => {
	let offset = 0
	while (offset + 8 <= source.size) {
		const box = parseHeader(await source.read(offset, 16), offset, source.size)
		if (!box) return { verdict: 'unknown', summary: 'The file structure could not be read (damaged or truncated MP4).' }
		if (box.type === 'moov') {
			if (box.end - box.start > MAX_MOOV_BYTES) return { verdict: 'unknown', summary: 'The moov box is unusually large: not read.' }
			return colourOfMoov(await source.read(box.start, box.end - box.start))
		}
		offset = box.end
	}
	return { verdict: 'unknown', summary: 'No moov box found: not a complete MP4.' }
}
