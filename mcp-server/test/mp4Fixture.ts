// Synthetic MP4 files for the tests: the box structure of a real file (ftyp, mdat, moov > trak > … > colr) with
// no decodable video. Enough for the colr parser and for the upload tool, which never decodes. No ffmpeg needed.

const u16 = (n: number) => Buffer.from([(n >> 8) & 0xff, n & 0xff])
const u32 = (n: number) => Buffer.from([(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff])

export const box = (type: string, ...payload: Buffer[]): Buffer => {
	const body = Buffer.concat(payload)
	return Buffer.concat([u32(8 + body.length), Buffer.from(type, 'latin1'), body])
}

export const colrNclx = (primaries: number, transfer: number, matrix: number, fullRange = false): Buffer =>
	box('colr', Buffer.from('nclx', 'latin1'), u16(primaries), u16(transfer), u16(matrix), Buffer.from([fullRange ? 0x80 : 0]))
export const colrNclc = (primaries: number, transfer: number, matrix: number): Buffer => box('colr', Buffer.from('nclc', 'latin1'), u16(primaries), u16(transfer), u16(matrix))
export const colrIcc = (): Buffer => box('colr', Buffer.from('prof', 'latin1'), Buffer.alloc(16))

const trak = (handler: 'vide' | 'soun', entryType: string, extraEntryBoxes: Buffer[]): Buffer => {
	const hdlr = box('hdlr', u32(0), u32(0), Buffer.from(handler, 'latin1'), Buffer.alloc(12), Buffer.from('h\0'))
	// VisualSampleEntry fixed fields (78 bytes), then the codec boxes
	const entry = box(entryType, Buffer.alloc(78), box('avcC', Buffer.alloc(8)), ...extraEntryBoxes)
	const stsd = box('stsd', u32(0), u32(1), entry)
	return box('trak', box('mdia', hdlr, box('minf', box('stbl', stsd))))
}

export interface Mp4Options {
	/** colr box of the video track; omit for a file without colour information */
	colr?: Buffer
	/** moov after the media data (the usual layout of a file that was not optimised for streaming) */
	moovAtEnd?: boolean
	/** write the media data box with a 64-bit size */
	largeMdat?: boolean
	/** add an audio track before the video one, carrying its own (irrelevant) colr */
	audioFirst?: boolean
	/** extra bytes in mdat, to make the file a given size */
	mediaBytes?: number
}

export const makeMp4 = (options: Mp4Options = {}): Buffer => {
	const ftyp = box('ftyp', Buffer.from('isom', 'latin1'), u32(512), Buffer.from('isomiso2avc1mp41', 'latin1'))
	const media = Buffer.alloc(options.mediaBytes ?? 64, 7)
	const mdat = options.largeMdat
		? Buffer.concat([u32(1), Buffer.from('mdat', 'latin1'), Buffer.from([0, 0, 0, 0, ...u32(16 + media.length)]), media])
		: box('mdat', media)
	const tracks = [
		...(options.audioFirst ? [trak('soun', 'mp4a', [colrNclx(9, 16, 9)])] : []),
		trak('vide', 'avc1', options.colr ? [options.colr] : []),
	]
	const moov = box('moov', box('mvhd', Buffer.alloc(100)), ...tracks)
	return Buffer.concat(options.moovAtEnd ? [ftyp, mdat, moov] : [ftyp, moov, mdat])
}

/** BT.709 SDR, the usual export */
export const sdrMp4 = (options: Mp4Options = {}): Buffer => makeMp4({ colr: colrNclx(1, 1, 1), ...options })
/** BT.2020 + PQ (HDR10) */
export const pqMp4 = (options: Mp4Options = {}): Buffer => makeMp4({ colr: colrNclx(9, 16, 9), ...options })
/** BT.2020 + HLG (iPhone HDR) */
export const hlgMp4 = (options: Mp4Options = {}): Buffer => makeMp4({ colr: colrNclx(9, 18, 9), ...options })
