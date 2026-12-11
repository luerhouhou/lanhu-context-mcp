import { PNG } from 'pngjs';

export interface RgbaImage {
  width: number;
  height: number;
  /** RGBA bytes, 8 bits per channel, row-major. */
  data: Buffer;
}

export interface ResampleFilter {
  support: number;
  kernel: (x: number) => number;
  /**
   * When false, the kernel is evaluated at input pixel centres without being
   * widened by the scale factor (point-sampled), as GPU and canvas draws do.
   */
  antialias: boolean;
}

// Box averaging. Exact for integer downscale factors (4x -> 2x, 4x -> 1x).
export const BOX_FILTER: ResampleFilter = {
  support: 0.5,
  kernel: x => (x > -0.5 && x <= 0.5 ? 1 : 0),
  antialias: true
};

// Bilinear sampling without antialiasing. Matches Lanhu's own 3x export
// (4x -> 3x is a non-integer factor) exactly on the reference icons.
export const BILINEAR_FILTER: ResampleFilter = {
  support: 1,
  kernel: x => Math.max(0, 1 - Math.abs(x)),
  antialias: false
};

export function decodePng(buffer: Buffer): RgbaImage {
  const png = PNG.sync.read(buffer);
  return { width: png.width, height: png.height, data: png.data };
}

export function encodePng(image: RgbaImage): Buffer {
  const png = new PNG({ width: image.width, height: image.height });
  image.data.copy(png.data);
  return PNG.sync.write(png);
}

// Resample an RGBA image. Alpha is premultiplied first and removed afterwards,
// so transparent pixels do not bleed their colour into neighbours.
export function resampleRgba(
  image: RgbaImage,
  outWidth: number,
  outHeight: number,
  filter: ResampleFilter
): RgbaImage {
  const premultiplied = premultiply(image.data);
  const horizontal = resampleHorizontal(
    premultiplied,
    image.width,
    image.height,
    outWidth,
    filter
  );
  const vertical = resampleVertical(
    horizontal,
    outWidth,
    image.height,
    outHeight,
    filter
  );
  return {
    width: outWidth,
    height: outHeight,
    data: unpremultiply(vertical)
  };
}

interface Coefficients {
  start: number;
  weights: Float64Array;
}

// Compute per-output-pixel weights for one axis, following Pillow's
// precompute_coeffs when antialiasing is enabled.
function computeCoefficients(
  inSize: number,
  outSize: number,
  filter: ResampleFilter
): Coefficients[] {
  const scale = inSize / outSize;
  const filterScale = filter.antialias ? Math.max(scale, 1) : 1;
  const support = filter.support * filterScale;
  const coefficients: Coefficients[] = [];

  for (let out = 0; out < outSize; out++) {
    const center = (out + 0.5) * scale;
    const start = Math.max(Math.trunc(center - support + 0.5), 0);
    const end = Math.min(Math.trunc(center + support + 0.5), inSize);
    const weights = new Float64Array(end - start);
    let total = 0;
    for (let i = start; i < end; i++) {
      const w = filter.kernel((i - center + 0.5) / filterScale);
      weights[i - start] = w;
      total += w;
    }
    if (total !== 0) {
      for (let k = 0; k < weights.length; k++) weights[k] /= total;
    }
    coefficients.push({ start, weights });
  }
  return coefficients;
}

function clamp8(value: number): number {
  return Math.min(255, Math.max(0, Math.round(value)));
}

function resampleHorizontal(
  src: Buffer,
  inWidth: number,
  height: number,
  outWidth: number,
  filter: ResampleFilter
): Buffer {
  const coefficients = computeCoefficients(inWidth, outWidth, filter);
  const out = Buffer.alloc(outWidth * height * 4);
  for (let y = 0; y < height; y++) {
    const rowIn = y * inWidth * 4;
    const rowOut = y * outWidth * 4;
    for (let x = 0; x < outWidth; x++) {
      const { start, weights } = coefficients[x];
      for (let c = 0; c < 4; c++) {
        let sum = 0;
        for (let k = 0; k < weights.length; k++) {
          sum += weights[k] * src[rowIn + (start + k) * 4 + c];
        }
        out[rowOut + x * 4 + c] = clamp8(sum);
      }
    }
  }
  return out;
}

function resampleVertical(
  src: Buffer,
  width: number,
  inHeight: number,
  outHeight: number,
  filter: ResampleFilter
): Buffer {
  const coefficients = computeCoefficients(inHeight, outHeight, filter);
  const rowBytes = width * 4;
  const out = Buffer.alloc(rowBytes * outHeight);
  for (let y = 0; y < outHeight; y++) {
    const { start, weights } = coefficients[y];
    const rowOut = y * rowBytes;
    for (let i = 0; i < rowBytes; i++) {
      let sum = 0;
      for (let k = 0; k < weights.length; k++) {
        sum += weights[k] * src[(start + k) * rowBytes + i];
      }
      out[rowOut + i] = clamp8(sum);
    }
  }
  return out;
}

function premultiply(data: Buffer): Buffer {
  const out = Buffer.from(data);
  for (let i = 0; i < out.length; i += 4) {
    const alpha = out[i + 3];
    if (alpha === 255) continue;
    out[i] = Math.round((out[i] * alpha) / 255);
    out[i + 1] = Math.round((out[i + 1] * alpha) / 255);
    out[i + 2] = Math.round((out[i + 2] * alpha) / 255);
  }
  return out;
}

function unpremultiply(data: Buffer): Buffer {
  const out = Buffer.from(data);
  for (let i = 0; i < out.length; i += 4) {
    const alpha = out[i + 3];
    if (alpha === 255) continue;
    if (alpha === 0) {
      out[i] = 0;
      out[i + 1] = 0;
      out[i + 2] = 0;
      continue;
    }
    out[i] = clamp8((out[i] * 255) / alpha);
    out[i + 1] = clamp8((out[i + 1] * 255) / alpha);
    out[i + 2] = clamp8((out[i + 2] * 255) / alpha);
  }
  return out;
}
