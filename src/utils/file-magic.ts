import { isUtf8 } from 'node:buffer';

/**
 * Text uploads are checked for UTF-8 and NUL bytes. HTML uploads supply source material.
 * The raw file route serves them as downloads, and html-view refuses hidden upload folders.
 */
export const TEXT_UPLOAD_EXTS: ReadonlySet<string> = new Set([
  '.txt',
  '.md',
  '.csv',
  '.tsv',
  '.json',
  '.log',
  '.yaml',
  '.yml',
  '.xml',
  '.html',
  '.htm',
]);

/**
 * Validate upload bytes against a declared extension. Sniffs the first ~12 bytes
 * for a known magic-number signature (a text file is instead required to be
 * UTF-8 without a NUL byte, the one check plain text allows). Defends against
 * polyglots (e.g. HTML or SVG disguised under a `Content-Type: image/png`
 * header) and against simple extension-only spoofing. Both the multipart
 * filename and the Content-Type are attacker-controlled, the raw bytes are not.
 * Fail-closed: an extension this function does not know is never a match.
 *
 * Signatures: https://en.wikipedia.org/wiki/List_of_file_signatures
 */
export function imageMagicMatchesExt(data: Buffer, ext: string): boolean {
  if (TEXT_UPLOAD_EXTS.has(ext)) return data.length > 0 && !data.includes(0) && isUtf8(data);
  if (data.length < 12) return false;
  const u32be = (off: number): number => data.readUInt32BE(off);
  switch (ext) {
    case '.pdf':
      // "%PDF-"
      return u32be(0) === 0x25504446 && data[4] === 0x2d;
    case '.docx':
    case '.pptx':
    case '.xlsx':
    case '.zip':
      // PK\x03\x04, the local-file header every non-empty zip (OOXML included) opens with
      return u32be(0) === 0x504b0304;
    case '.png':
      return u32be(0) === 0x89504e47 && u32be(4) === 0x0d0a1a0a;
    case '.jpg':
    case '.jpeg':
      return data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
    case '.gif':
      return (
        data[0] === 0x47 &&
        data[1] === 0x49 &&
        data[2] === 0x46 &&
        data[3] === 0x38 &&
        (data[4] === 0x37 || data[4] === 0x39) &&
        data[5] === 0x61
      );
    case '.webp':
      // RIFF....WEBP
      return u32be(0) === 0x52494646 && u32be(8) === 0x57454250;
    case '.bmp':
      return data[0] === 0x42 && data[1] === 0x4d;
    case '.heic':
    case '.heif': {
      // ISO Base Media File Format: size + "ftyp" + major brand. The brand
      // list matches heic-decode's own isHeic(). Accepting more brands here
      // would only route bytes into a conversion that always throws.
      if (u32be(4) !== 0x66747970) return false;
      const brand = data.subarray(8, 12).toString('ascii');
      return ['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1'].includes(brand);
    }
    case '.mp4':
    case '.m4v':
    case '.mov':
      // ISO Base Media File Format / QuickTime: size + a top-level atom type. Brands
      // vary too widely to enumerate (qt, isom, mp42, avc1, hev1, ...), and an older
      // QuickTime file can open on an atom other than ftyp.
      return ['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip'].includes(data.subarray(4, 8).toString('ascii'));
    case '.webm':
      // EBML header (Matroska's WebM subset)
      return u32be(0) === 0x1a45dfa3;
    case '.ogv':
      // Ogg container ("OggS")
      return u32be(0) === 0x4f676753;
    default:
      return false;
  }
}
