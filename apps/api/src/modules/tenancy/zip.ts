import type { FileHandle } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { crc32, createDeflateRaw } from 'node:zlib';

const LIMIT = 0xffff_ffff;
const VERSION = 20;
const UTF8_NAMES = 0x0800;
const DEFLATE = 8;
/** 1 January 1980, the earliest date a zip file can have. The data has its own dates. */
const DATE = 0x0021;

/** Writes files into a zip archive, one after another, without holding them in memory. */
export class ZipWriter {
  readonly #file: FileHandle;
  #position = 0;
  #count = 0;
  #directory: Buffer[] = [];

  constructor(file: FileHandle) {
    this.#file = file;
  }

  async #write(data: Buffer, at = this.#position): Promise<void> {
    for (let done = 0; done < data.length;) {
      done += (await this.#file.write(data, done, data.length - done, at + done)).bytesWritten;
    }
    if (at === this.#position) this.#position += data.length;
    if (this.#position > LIMIT) throw new Error('The archive is over 4 GB');
  }

  async add(name: string, content: AsyncIterable<string>): Promise<void> {
    const start = this.#position;
    const fileName = Buffer.from(name);
    let checksum = 0;
    let size = 0;
    const header = () => {
      const fields = Buffer.alloc(26);
      fields.writeUInt16LE(VERSION, 0);
      fields.writeUInt16LE(UTF8_NAMES, 2);
      fields.writeUInt16LE(DEFLATE, 4);
      fields.writeUInt16LE(DATE, 8);
      fields.writeUInt32LE(checksum, 10);
      fields.writeUInt32LE(packed, 14);
      fields.writeUInt32LE(size, 18);
      fields.writeUInt16LE(fileName.length, 22);
      return fields;
    };
    let packed = 0;
    const local = () => Buffer.concat([Buffer.from('PK\x03\x04'), header(), fileName]);
    await this.#write(local());

    const body = this.#position;
    async function* counted() {
      for await (const text of content) {
        const data = Buffer.from(text);
        checksum = crc32(data, checksum);
        size += data.length;
        yield data;
      }
    }
    const source = Readable.from(counted());
    const deflate = createDeflateRaw();
    source.on('error', (error) => deflate.destroy(error));
    for await (const chunk of source.pipe(deflate)) await this.#write(chunk as Buffer);
    packed = this.#position - body;
    if (size > LIMIT) throw new Error(`${name} is over 4 GB`);

    // The sizes are known only now.
    await this.#write(local(), start);
    const place = Buffer.alloc(14);
    place.writeUInt32LE(start, 10);
    this.#directory.push(Buffer.from('PK\x01\x02\x14\x00', 'latin1'), header(), place, fileName);
    this.#count += 1;
  }

  /** Writes the list of files. Without it, the archive cannot be opened. */
  async finish(): Promise<void> {
    const directory = Buffer.concat(this.#directory);
    const end = Buffer.alloc(18);
    end.writeUInt16LE(this.#count, 4);
    end.writeUInt16LE(this.#count, 6);
    end.writeUInt32LE(directory.length, 8);
    end.writeUInt32LE(this.#position, 12);
    await this.#write(Buffer.concat([directory, Buffer.from('PK\x05\x06'), end]));
  }
}
