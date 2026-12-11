// Unit tests for 4x slice derivation and PNG resampling.
import { describe, expect, test } from 'vitest';
import {
  BILINEAR_FILTER,
  BOX_FILTER,
  decodePng,
  encodePng,
  resampleRgba,
  type RgbaImage
} from '../png-resample.ts';
import { deriveMappingSlices } from '../slice-sources.ts';

// Build a 4x-sized RGBA source where every pixel has the same colour.
function solidPng(width: number, height: number, rgba: number[]): Buffer {
  const data = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    data.set(rgba, i * 4);
  }
  return encodePng({ width, height, data });
}

function sketchNode(
  key: string,
  point: { x: number; y: number },
  size: { width: number; height: number }
) {
  return { imageUrl: `https://oss.example.com/${key}`, point, size };
}

describe('resampleRgba', () => {
  test('transparent pixels do not bleed their colour into opaque neighbours', () => {
    // 2x2 source: one opaque red pixel, three fully transparent black pixels.
    const source: RgbaImage = {
      width: 2,
      height: 2,
      data: Buffer.from([255, 0, 0, 255, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])
    };

    const out = resampleRgba(source, 1, 1, BOX_FILTER);

    // Premultiplied averaging keeps the colour pure red; only alpha drops to 1/4.
    expect(Array.from(out.data.subarray(0, 3))).toEqual([255, 0, 0]);
    expect(out.data[3]).toBe(64);
  });

  test('bilinear without antialiasing point-samples at input pixel centres', () => {
    // 4x1 row: black, black, red, red. Scaling to 3 pixels samples the source
    // with a 2-pixel-wide tent (not widened by the 4/3 ratio): weights are
    // (0.833, 0.167), (0.5, 0.5), (0.167, 0.833) for the red channel.
    const source: RgbaImage = {
      width: 4,
      height: 1,
      data: Buffer.from([
        0, 0, 0, 255, 0, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255
      ])
    };

    const out = resampleRgba(source, 3, 1, BILINEAR_FILTER);

    expect([out.data[0], out.data[4], out.data[8]]).toEqual([0, 128, 255]);
  });
});

describe('deriveMappingSlices', () => {
  const entry: Array<[string, string]> = [
    ['./src/assets/home/icon-1.png', 'https://oss.example.com/SketchPngLAYER1']
  ];

  test('derives 1x, 2x and 3x slices from a verified 4x sibling layer', async () => {
    const sketch = {
      layers: [
        sketchNode(
          'SketchPngLAYER1',
          { x: 10, y: 20 },
          { width: 24, height: 24 }
        ),
        sketchNode(
          'SketchPngSOURCE',
          { x: 10, y: 20 },
          { width: 24, height: 24 }
        )
      ]
    };
    const source = solidPng(96, 96, [10, 20, 30, 255]);
    const result = await deriveMappingSlices({
      sketch,
      entries: entry,
      download: () => Promise.resolve(source)
    });

    expect(result.stems.get('./src/assets/home/icon-1.png')).toBe('icon-1');
    expect(result.files.map(f => f.fileName)).toEqual([
      'icon-1.png',
      'icon-1@2x.png',
      'icon-1@3x.png'
    ]);
    const sizes = result.files.map(f => {
      const img = decodePng(f.data);
      return [img.width, img.height];
    });
    expect(sizes).toEqual([
      [24, 24],
      [48, 48],
      [72, 72]
    ]);
  });

  test('ignores a candidate at a different position and never downloads it', async () => {
    const sketch = {
      layers: [
        sketchNode(
          'SketchPngLAYER1',
          { x: 10, y: 20 },
          { width: 24, height: 24 }
        ),
        sketchNode(
          'SketchPngOTHER',
          { x: 99, y: 99 },
          { width: 24, height: 24 }
        )
      ]
    };
    const downloaded: string[] = [];
    const result = await deriveMappingSlices({
      sketch,
      entries: entry,
      download: url => {
        downloaded.push(url);
        return Promise.resolve(solidPng(96, 96, [0, 0, 0, 255]));
      }
    });

    expect(result.files).toEqual([]);
    expect(result.stems.size).toBe(0);
    expect(downloaded).toEqual([]);
  });

  test('rejects a same-position candidate whose pixels are not 4x the layer size', async () => {
    const sketch = {
      layers: [
        sketchNode(
          'SketchPngLAYER1',
          { x: 10, y: 20 },
          { width: 24, height: 24 }
        ),
        sketchNode(
          'SketchPngWRONG',
          { x: 10, y: 20 },
          { width: 24, height: 24 }
        )
      ]
    };
    const result = await deriveMappingSlices({
      sketch,
      entries: entry,
      download: () => Promise.resolve(solidPng(24, 24, [0, 0, 0, 255]))
    });

    expect(result.files).toEqual([]);
    expect(result.stems.size).toBe(0);
  });

  test('keeps the entry out of the result when no 4x source exists', async () => {
    const result = await deriveMappingSlices({
      sketch: { layers: [] },
      entries: entry,
      download: () => Promise.reject(new Error('should not download'))
    });

    expect(result.files).toEqual([]);
    expect(result.stems.size).toBe(0);
  });
});
