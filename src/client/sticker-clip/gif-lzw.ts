/** The words of GIF's variable-width LZW, as chains of a previous word and
 * one more pixel. */
class Dictionary {
  /** Bits of the next code. */
  width = 0;
  private readonly clear: number;
  private readonly prefix = new Uint16Array(4096);
  private readonly suffix = new Uint8Array(4096);
  private readonly word = new Uint8Array(4097);
  private next = 0;
  private previous = -1;
  private first = 0;
  constructor(minimum: number) {
    this.clear = 1 << minimum;
    for (let code = 0; code < this.clear; code++) this.suffix[code] = code;
    this.reset();
  }
  reset(): void {
    this.width = 32 - Math.clz32(this.clear);
    this.next = this.clear + 2;
    this.previous = -1;
  }
  /** Writes the pixels of `code` at `at`; returns where the next ones go. */
  write(code: number, result: Uint8Array, at: number): number {
    if (code > this.next || (code === this.next && this.previous < 0))
      throw new Error('Invalid GIF data.');
    let depth = 0,
      walk = code;
    if (code === this.next) {
      this.word[depth++] = this.first;
      walk = this.previous;
    }
    while (walk >= this.clear) {
      this.word[depth++] = this.suffix[walk]!;
      walk = this.prefix[walk]!;
    }
    this.first = this.suffix[walk]!;
    this.word[depth++] = this.first;
    while (depth && at < result.length) result[at++] = this.word[--depth]!;
    this.learn();
    this.previous = code;
    return at;
  }
  private learn(): void {
    if (this.previous < 0 || this.next >= 4096) return;
    this.prefix[this.next] = this.previous;
    this.suffix[this.next++] = this.first;
    if (this.next === 1 << this.width && this.width < 12) this.width++;
  }
}

/** Pixels of one GIF frame. Missing ones of a cut-off frame stay 0. */
export function unpackGif(
  data: Uint8Array,
  minimum: number,
  length: number,
): Uint8Array {
  const result = new Uint8Array(length),
    dictionary = new Dictionary(minimum),
    clear = 1 << minimum;
  let written = 0,
    bits = 0,
    held = 0;
  for (const byte of data) {
    held |= byte << bits;
    bits += 8;
    while (bits >= dictionary.width) {
      const width = dictionary.width,
        code = held & ((1 << width) - 1);
      held >>>= width;
      bits -= width;
      if (code === clear + 1 || written >= length) return result;
      if (code === clear) dictionary.reset();
      else written = dictionary.write(code, result, written);
    }
  }
  return result;
}
