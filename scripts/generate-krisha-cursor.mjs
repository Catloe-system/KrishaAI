import { mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { deflateSync } from 'node:zlib';

const SIZE = 64;
const HOTSPOT = { x: 27, y: 27 };
const output = resolve(process.cwd(), 'public/cursors/krisha-neon.cur');
const preview = process.env.KRISHA_CURSOR_PREVIEW
  ? resolve(process.env.KRISHA_CURSOR_PREVIEW)
  : join(tmpdir(), 'krisha-neon-cursor-preview.png');

function distanceToSegment(x, y, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const lengthSquared = dx * dx + dy * dy;
  const t = lengthSquared === 0
    ? 0
    : Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / lengthSquared));
  return Math.hypot(x - (ax + t * dx), y - (ay + t * dy));
}

function lineAlpha(distance) {
  const halo = 40 * Math.exp(-(distance * distance) / 28)
    + 125 * Math.exp(-(distance * distance) / 7);
  return Math.max(distance < 0.8 ? 255 : 0, Math.min(255, halo));
}

function rgbaAt(x, y) {
  const distances = [Math.abs(Math.hypot(x - 20, y - 15) - 9.5)];
  const arrow = [[27, 27, 54, 48], [54, 48, 41, 50], [41, 50, 33, 62], [33, 62, 27, 27]];
  for (const [ax, ay, bx, by] of arrow) {
    distances.push(distanceToSegment(x, y, ax, ay, bx, by));
  }

  let alpha = 0;
  let red = 0;
  let green = 0;
  let blue = 0;
  for (const distance of distances) {
    const a = lineAlpha(distance) / 255;
    const core = distance < 0.8;
    const r = core ? 215 : 18;
    const g = core ? 250 : 142;
    const b = 255;
    const remaining = 1 - alpha;
    red = red * (1 - a) + r * a;
    green = green * (1 - a) + g * a;
    blue = blue * (1 - a) + b * a;
    alpha += remaining * a;
  }
  return [Math.round(red), Math.round(green), Math.round(blue), Math.round(alpha * 255)];
}

// Supersampling keeps the narrow neon outline smooth at cursor size.
const rgba = Buffer.alloc(SIZE * SIZE * 4);
const supersampling = 4;
for (let y = 0; y < SIZE; y++) {
  for (let x = 0; x < SIZE; x++) {
    let r = 0;
    let g = 0;
    let b = 0;
    let a = 0;
    for (let sy = 0; sy < supersampling; sy++) {
      for (let sx = 0; sx < supersampling; sx++) {
        const sample = rgbaAt(x + (sx + 0.5) / supersampling, y + (sy + 0.5) / supersampling);
        r += sample[0];
        g += sample[1];
        b += sample[2];
        a += sample[3];
      }
    }
    const offset = (y * SIZE + x) * 4;
    rgba[offset] = Math.round(r / 16);
    rgba[offset + 1] = Math.round(g / 16);
    rgba[offset + 2] = Math.round(b / 16);
    rgba[offset + 3] = Math.round(a / 16);
  }
}

function chunk(type, data) {
  const name = Buffer.from(type, 'ascii');
  const payload = Buffer.concat([name, data]);
  let crc = 0xffffffff;
  for (const byte of payload) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
  }
  const result = Buffer.alloc(12 + data.length);
  result.writeUInt32BE(data.length, 0);
  payload.copy(result, 4);
  result.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 8 + data.length);
  return result;
}

function makePreviewPng() {
  const scanlines = Buffer.alloc((SIZE * 4 + 1) * SIZE);
  for (let y = 0; y < SIZE; y++) {
    const row = y * (SIZE * 4 + 1);
    scanlines[row] = 0;
    for (let x = 0; x < SIZE; x++) {
      const source = (y * SIZE + x) * 4;
      const target = row + 1 + x * 4;
      rgba.copy(scanlines, target, source, source + 4);
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(SIZE, 0);
  header.writeUInt32BE(SIZE, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(scanlines)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function makeCursor() {
  // Windows CUR directory followed by a 32-bit BGRA DIB and transparency mask.
  const xorStride = SIZE * 4;
  const andStride = Math.ceil(SIZE / 32) * 4;
  const dib = Buffer.alloc(40 + xorStride * SIZE + andStride * SIZE);
  dib.writeUInt32LE(40, 0);
  dib.writeInt32LE(SIZE, 4);
  dib.writeInt32LE(SIZE * 2, 8);
  dib.writeUInt16LE(1, 12);
  dib.writeUInt16LE(32, 14);
  dib.writeUInt32LE(0, 16);
  dib.writeUInt32LE(xorStride * SIZE + andStride * SIZE, 20);

  for (let y = 0; y < SIZE; y++) {
    const targetRow = SIZE - 1 - y;
    for (let x = 0; x < SIZE; x++) {
      const source = (y * SIZE + x) * 4;
      const target = 40 + targetRow * xorStride + x * 4;
      dib[target] = rgba[source + 2];
      dib[target + 1] = rgba[source + 1];
      dib[target + 2] = rgba[source];
      dib[target + 3] = rgba[source + 3];
      if (rgba[source + 3] === 0) {
        const maskRow = 40 + xorStride * SIZE + targetRow * andStride;
        dib[maskRow + (x >> 3)] |= 0x80 >> (x & 7);
      }
    }
  }

  const directory = Buffer.alloc(22);
  directory.writeUInt16LE(0, 0);
  directory.writeUInt16LE(2, 2);
  directory.writeUInt16LE(1, 4);
  directory[6] = SIZE;
  directory[7] = SIZE;
  directory.writeUInt16LE(HOTSPOT.x, 10);
  directory.writeUInt16LE(HOTSPOT.y, 12);
  directory.writeUInt32LE(dib.length, 14);
  directory.writeUInt32LE(directory.length, 18);
  return Buffer.concat([directory, dib]);
}

await mkdir(dirname(output), { recursive: true });
await writeFile(output, makeCursor());
await writeFile(preview, makePreviewPng());
process.stdout.write(`Created ${output}\nPreview: ${preview}\n`);
