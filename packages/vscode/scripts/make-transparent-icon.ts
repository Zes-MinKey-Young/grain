/**
 * 把 icon.png 的白底变透明，并切一张 32×32 的文件图标。
 *
 * 仓库里没有图像库（sharp/pngjs 都没装），所以这里用 `node:zlib` 自己读写 PNG：
 *   · colorType 2（RGB）→ 6（RGBA）；
 *   · 从四条边做**泛洪**，只清掉与边缘连通的白像素 ——
 *     直接用"凡是白色都透明"会捅穿 logo 内部的白色区域；
 *   · 顺便按 16×16 块平均降到 32×32（VSCode 的文件图标本身很小）。
 *
 * 用法：`bun scripts/make-transparent-icon.ts`
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { deflateSync, inflateSync } from 'node:zlib';

const DIR = new URL('../images/', import.meta.url);

const SOURCE = new URL('icon.png', DIR);
const SAME = new URL('icon.png', DIR);
const SMALL = new URL('icon-file.png', DIR);

/** 判定"是白底"的阈值：接近纯白才算 */
const WHITE = 236;

const CRC_TABLE = (() => {
    const table = new Uint32Array(256);

    for (let n = 0; n < 256; n += 1) {
        let c = n;

        for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;

        table[n] = c >>> 0;
    }

    return table;
})();

function crc32(buffer: Uint8Array): number {
    let c = 0xffffffff;

    for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);

    return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Buffer {
    const length = Buffer.alloc(4);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), Buffer.from(data)]);
    const crc = Buffer.alloc(4);

    length.writeUInt32BE(data.length, 0);
    crc.writeUInt32BE(crc32(body), 0);

    return Buffer.concat([length, body, crc]);
}

function readChunks(file: Buffer): Map<string, Buffer[]> {
    const chunks = new Map<string, Buffer[]>();
    let offset = 8;

    while (offset < file.length) {
        const length = file.readUInt32BE(offset);
        const type = file.toString('ascii', offset + 4, offset + 8);
        const data = file.subarray(offset + 8, offset + 8 + length);

        chunks.set(type, [...(chunks.get(type) ?? []), Buffer.from(data)]);
        offset += 12 + length;
    }

    return chunks;
}

/** 解出 RGB 像素（只支持 8 位、非隔行、colorType 2/6） */
function decode(source: Buffer) {
    const chunks = readChunks(source);
    const ihdr = chunks.get('IHDR')![0];

    const width = ihdr.readUInt32BE(0);
    const height = ihdr.readUInt32BE(4);
    const colorType = ihdr[9];
    const channels = colorType === 6 ? 4 : 3;

    const raw = inflateSync(Buffer.concat(chunks.get('IDAT')!));
    const stride = width * channels;
    const pixels = new Uint8Array(width * height * channels);
    const previous = new Uint8Array(stride);
    let current = new Uint8Array(stride);
    let offset = 0;

    for (let y = 0; y < height; y += 1) {
        const filter = raw[offset];
        offset += 1;
        raw.copy(current, 0, offset, offset + stride);
        offset += stride;

        for (let x = 0; x < stride; x += 1) {
            const left = x >= channels ? current[x - channels] : 0;
            const up = previous[x];
            const upLeft = x >= channels ? previous[x - channels] : 0;

            switch (filter) {
                case 1:
                    current[x] = (current[x] + left) & 0xff;
                    break;
                case 2:
                    current[x] = (current[x] + up) & 0xff;
                    break;
                case 3:
                    current[x] = (current[x] + ((left + up) >> 1)) & 0xff;
                    break;
                case 4: {
                    const p = left + up - upLeft;
                    const pa = Math.abs(p - left);
                    const pb = Math.abs(p - up);
                    const pc = Math.abs(p - upLeft);
                    const predictor = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;

                    current[x] = (current[x] + predictor) & 0xff;
                    break;
                }
                default:
                    break;
            }
        }

        pixels.set(current, y * stride);
        previous.set(current);
    }

    return { width, height, channels, pixels };
}

/** 从边缘泛洪，把与边框连通的白像素 alpha 置 0 */
function punchBackground(width: number, height: number, rgba: Uint8Array): number {
    const stack: number[] = [];
    const seen = new Uint8Array(width * height);

    const isWhite = (index: number) =>
        rgba[index * 4] >= WHITE && rgba[index * 4 + 1] >= WHITE && rgba[index * 4 + 2] >= WHITE;

    const push = (x: number, y: number) => {
        if (x < 0 || y < 0 || x >= width || y >= height) return;

        const index = y * width + x;

        if (seen[index] || !isWhite(index)) return;

        seen[index] = 1;
        stack.push(index);
    };

    for (let x = 0; x < width; x += 1) {
        push(x, 0);
        push(x, height - 1);
    }

    for (let y = 0; y < height; y += 1) {
        push(0, y);
        push(width - 1, y);
    }

    let cleared = 0;

    while (stack.length > 0) {
        const index = stack.pop()!;
        const x = index % width;
        const y = (index - x) / width;

        rgba[index * 4 + 3] = 0;
        cleared += 1;

        push(x + 1, y);
        push(x - 1, y);
        push(x, y + 1);
        push(x, y - 1);
    }

    return cleared;
}

function encode(width: number, height: number, rgba: Uint8Array): Buffer {
    const stride = width * 4;
    const raw = Buffer.alloc((stride + 1) * height);

    for (let y = 0; y < height; y += 1) {
        raw[y * (stride + 1)] = 0;
        raw.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
    }

    const ihdr = Buffer.alloc(13);

    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8;
    ihdr[9] = 6;
    ihdr[10] = 0;
    ihdr[11] = 0;
    ihdr[12] = 0;

    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk('IHDR', ihdr),
        chunk('IDAT', deflateSync(raw, { level: 9 })),
        chunk('IEND', new Uint8Array())
    ]);
}

/** 块平均降采样（不做插值，图标这种纯色块足够） */
function downscale(width: number, height: number, rgba: Uint8Array, size: number): Uint8Array {
    const factor = width / size;
    const out = new Uint8Array(size * size * 4);

    for (let y = 0; y < size; y += 1) {
        for (let x = 0; x < size; x += 1) {
            let r = 0;
            let g = 0;
            let b = 0;
            let a = 0;
            let count = 0;

            for (let dy = 0; dy < factor; dy += 1) {
                for (let dx = 0; dx < factor; dx += 1) {
                    const index = ((y * factor + dy) * width + (x * factor + dx)) * 4;

                    r += rgba[index];
                    g += rgba[index + 1];
                    b += rgba[index + 2];
                    a += rgba[index + 3];
                    count += 1;
                }
            }

            const target = (y * size + x) * 4;

            out[target] = Math.round(r / count);
            out[target + 1] = Math.round(g / count);
            out[target + 2] = Math.round(b / count);
            out[target + 3] = Math.round(a / count);
        }
    }

    return out;
}

const source = readFileSync(SOURCE);
const { width, height, channels, pixels } = decode(source);

// RGB → RGBA（补不透明 alpha），之后统一按 RGBA 处理
const rgba = new Uint8Array(width * height * 4);

for (let i = 0; i < width * height; i += 1) {
    rgba[i * 4] = pixels[i * channels];
    rgba[i * 4 + 1] = pixels[i * channels + 1];
    rgba[i * 4 + 2] = pixels[i * channels + 2];
    rgba[i * 4 + 3] = channels === 4 ? pixels[i * channels + 3] : 255;
}

const cleared = punchBackground(width, height, rgba);

writeFileSync(SAME, encode(width, height, rgba));

const small = downscale(width, height, rgba, 32);

writeFileSync(SMALL, encode(32, 32, small));

console.log(`icon.png: ${width}x${height}，清掉 ${cleared} 个背景像素，已写回`);
console.log('icon-file.png: 32x32');
