// The index file Git keeps for a checkout, read as it is stored. A listing
// Git prints of the index travels through a pipe, where an answer has been
// seen to arrive cut short with exit 0, and a listing cut at an entry's end
// still parses; the file does not travel that way, so its header's entry
// count and its entries check such a listing entry by entry. Only the forms
// read whole here are returned. Anything else is `unreadable`, which a
// caller treats as unproven: a split index (its `link` extension), whose
// entries live partly in another file; an index version other than 2, 3 or
// 4; an extension Git requires readers to understand that this does not;
// and any file that does not parse exactly.

/** One index entry as the index file stores it. */
export interface StoredIndexEntry {
  /** `update-index --assume-unchanged`: the entry's assume-valid bit. */
  assumeUnchanged: boolean;
  /**
   * `add --intent-to-add`: a path recorded before its file is added, whose
   * object ID is only a placeholder, the empty blob's.
   */
  intentToAdd: boolean;
  /** The entry's mode, as six octal digits. */
  mode: string;
  /** The entry's name, byte for byte. */
  name: Buffer;
  objectId: string;
  /** `update-index --skip-worktree`, or a path a sparse checkout leaves out. */
  skipWorktree: boolean;
  stage: number;
}

export type StoredIndex =
  /** `sparse` when the index stores sparse directory entries (`sdir`). */
  { entries: StoredIndexEntry[]; sparse: boolean } | { unreadable: string };

const SIGNATURE = Buffer.from("DIRC");
const HEADER_BYTES = 12;
// Each entry's stat data, before its object ID: two times, then device,
// inode, mode, user, group and size.
const STAT_BYTES = 40;
const MODE_OFFSET = 24;
// The 16 bits of flags after the object ID, from the top: assume-valid,
// extended, a two-bit stage and a twelve-bit name length. An extended
// entry has 16 more, from the top: reserved, skip-worktree, intent-to-add
// and thirteen unused bits, which must all be clear.
const ASSUME_VALID = 0x80_00;
const EXTENDED = 0x40_00;
const STAGE_UNIT = 0x10_00;
const NAME_LENGTH_LIMIT = 0x10_00;
const SKIP_WORKTREE = 0x40_00;
const INTENT_TO_ADD = 0x20_00;
const RESERVED = 0x80_00;
const SPLIT_INDEX = "link";
const SPARSE_DIRECTORIES = "sdir";
const OPTIONAL_EXTENSION = /^[A-Z]/u;
const NUL = 0;
const VARINT_BASE = 0x80;

// Whether `value` has the bit `bit` (a power of two) set.
const hasBit = (value: number, bit: number): boolean =>
  Math.floor(value / bit) % 2 === 1;

const unreadable = (reason: string): StoredIndex => ({ unreadable: reason });
const MALFORMED = unreadable("it does not parse as an index Git wrote");

// Git's variable-length integer (varint.c), which a version 4 name starts
// with, and how many bytes it took; null when it runs past `end` or grows
// past what any name could need.
const varint = (
  bytes: Buffer,
  start: number,
  end: number
): { length: number; value: number } | null => {
  let offset = start;
  let byte = bytes[offset];
  if (byte === undefined || offset >= end) {
    return null;
  }
  offset += 1;
  let value = byte % VARINT_BASE;
  while (byte >= VARINT_BASE) {
    byte = bytes[offset];
    if (byte === undefined || offset >= end || value >= 2 ** 24) {
      return null;
    }
    offset += 1;
    value = (value + 1) * VARINT_BASE + (byte % VARINT_BASE);
  }
  return { length: offset - start, value };
};

// The offset of the first NUL at or after `start` and before `end`, or -1.
const nulBefore = (bytes: Buffer, start: number, end: number): number => {
  const found = bytes.indexOf(NUL, start);
  return found >= 0 && found < end ? found : -1;
};

// Where an entry's name is, as the index stores it at `nameAt`.
interface NameRead {
  /** The name, byte for byte. */
  name: Buffer;
  /** The NUL that ends it. */
  nameEnd: number;
  /** Where the next entry starts. */
  next: number;
}

// An entry's name, which ends at its NUL: `length` bytes, or, when the
// length is all ones, as many as come before the NUL. Version 4 names drop
// a varint's count of bytes from the end of the previous name and add the
// rest, with no padding; versions 2 and 3 store the whole name and pad the
// entry with one to eight NULs to a multiple of eight bytes from `entryAt`.
const readName = (
  bytes: Buffer,
  version: number,
  where: { end: number; entryAt: number; nameAt: number },
  length: number,
  previous: Buffer
): NameRead | null => {
  const { end, entryAt, nameAt } = where;
  const long = length === NAME_LENGTH_LIMIT - 1;
  if (version !== 4) {
    const nameEnd = long ? nulBefore(bytes, nameAt, end) : nameAt + length;
    return nameEnd < nameAt
      ? null
      : {
          name: Buffer.from(bytes.subarray(nameAt, nameEnd)),
          nameEnd,
          next: entryAt + Math.floor((nameEnd - entryAt + 8) / 8) * 8,
        };
  }
  const strip = varint(bytes, nameAt, end);
  if (!strip || strip.value > previous.length) {
    return null;
  }
  const kept = previous.subarray(0, previous.length - strip.value);
  const suffixAt = nameAt + strip.length;
  const nameEnd = long
    ? nulBefore(bytes, suffixAt, end)
    : suffixAt + length - kept.length;
  return nameEnd < suffixAt
    ? null
    : {
        name: Buffer.concat([kept, bytes.subarray(suffixAt, nameEnd)]),
        nameEnd,
        next: nameEnd + 1,
      };
};

// The entry stored at `entryAt` and where the next one starts, or null when
// the bytes there are not one.
const readEntry = (
  bytes: Buffer,
  version: number,
  hashBytes: number,
  where: { end: number; entryAt: number },
  previous: Buffer
): { entry: StoredIndexEntry; next: number } | null => {
  const { end, entryAt } = where;
  const flagsAt = entryAt + STAT_BYTES + hashBytes;
  if (flagsAt + 2 > end) {
    return null;
  }
  const flags = bytes.readUInt16BE(flagsAt);
  const extended = hasBit(flags, EXTENDED);
  if (extended && (version < 3 || flagsAt + 4 > end)) {
    return null;
  }
  const extendedFlags = extended ? bytes.readUInt16BE(flagsAt + 2) : 0;
  // Git refuses any other extended flag as an unknown index format.
  if (extendedFlags % INTENT_TO_ADD !== 0 || extendedFlags >= RESERVED) {
    return null;
  }
  const read = readName(
    bytes,
    version,
    { end, entryAt, nameAt: flagsAt + (extended ? 4 : 2) },
    flags % NAME_LENGTH_LIMIT,
    previous
  );
  if (
    !read ||
    read.next > end ||
    bytes[read.nameEnd] !== NUL ||
    read.name.includes(NUL)
  ) {
    return null;
  }
  return {
    entry: {
      assumeUnchanged: hasBit(flags, ASSUME_VALID),
      intentToAdd: hasBit(extendedFlags, INTENT_TO_ADD),
      mode: bytes
        .readUInt32BE(entryAt + MODE_OFFSET)
        .toString(8)
        .padStart(6, "0"),
      name: read.name,
      objectId: bytes.subarray(flagsAt - hashBytes, flagsAt).toString("hex"),
      skipWorktree: hasBit(extendedFlags, SKIP_WORKTREE),
      stage: Math.floor(flags / STAGE_UNIT) % 4,
    },
    next: read.next,
  };
};

// Whether the extensions from `offset` to `end` hold sparse directory
// entries, or why they make the index unreadable. Each is a four-byte name
// and a four-byte size, then that many bytes, and together they end
// exactly at `end`.
const readExtensions = (
  bytes: Buffer,
  offset: number,
  end: number
): { sparse: boolean } | { unreadable: string } => {
  let at = offset;
  let sparse = false;
  while (at + 8 <= end) {
    const signature = bytes.subarray(at, at + 4).toString("latin1");
    at += 8 + bytes.readUInt32BE(at + 4);
    if (at > end) {
      return MALFORMED;
    }
    if (signature === SPLIT_INDEX) {
      return unreadable("it is a split index (core.splitIndex)");
    }
    if (signature === SPARSE_DIRECTORIES) {
      sparse = true;
    } else if (!OPTIONAL_EXTENSION.test(signature)) {
      // Git skips only extensions whose name starts with an uppercase letter.
      return unreadable(
        `it holds the extension ${JSON.stringify(signature)}, which readers must understand`
      );
    }
  }
  return at === end ? { sparse } : MALFORMED;
};

/**
 * The entries an index file stores, in order, and whether it is a sparse
 * index, read as Git's read-cache.c reads versions 2, 3 and 4. `hashBytes`
 * is the repository's object ID length. Anything that is not exactly such a
 * file, or uses a form this cannot read whole, is `unreadable`, with why.
 */
export const parseIndexFile = (
  bytes: Buffer,
  hashBytes: 20 | 32
): StoredIndex => {
  const end = bytes.length - hashBytes;
  if (
    end < HEADER_BYTES ||
    !bytes.subarray(0, SIGNATURE.length).equals(SIGNATURE)
  ) {
    return MALFORMED;
  }
  const version = bytes.readUInt32BE(4);
  if (version < 2 || version > 4) {
    return unreadable(`it is index version ${version}`);
  }
  const count = bytes.readUInt32BE(8);
  const entries: StoredIndexEntry[] = [];
  let offset = HEADER_BYTES;
  let previous: Buffer = Buffer.alloc(0);
  for (let index = 0; index < count; index += 1) {
    const read = readEntry(
      bytes,
      version,
      hashBytes,
      { end, entryAt: offset },
      previous
    );
    if (!read) {
      return MALFORMED;
    }
    entries.push(read.entry);
    previous = read.entry.name;
    offset = read.next;
  }
  const extensions = readExtensions(bytes, offset, end);
  if ("unreadable" in extensions) {
    return extensions;
  }
  // Only a split index, refused above, stores an entry without its name.
  return entries.some((entry) => entry.name.length === 0)
    ? MALFORMED
    : { entries, sparse: extensions.sparse };
};
