import {
  BILINEAR_FILTER,
  BOX_FILTER,
  decodePng,
  encodePng,
  resampleRgba,
  type RgbaImage
} from './png-resample.ts';

export interface SliceFile {
  fileName: string;
  data: Buffer;
}

interface SketchImageNode {
  imageUrl: string;
  point: { x: number; y: number };
  size: { width: number; height: number };
}

export interface DerivedMapping {
  /** Local path from the mapping (e.g. ./src/assets/x/icon-1.png) to its file stem (icon-1). */
  stems: Map<string, string>;
  files: SliceFile[];
}

// Lanhu serves each sketch layer as an OSS object whose last path segment is
// the asset key. The DDS image src and the sketch imageUrl share that key.
export function assetKey(url: string): string {
  const path = url.split('?')[0];
  return path.slice(path.lastIndexOf('/') + 1);
}

function collectSketchImageNodes(node: unknown, out: SketchImageNode[]): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) collectSketchImageNodes(item, out);
    return;
  }
  const candidate = node as Partial<SketchImageNode>;
  if (
    typeof candidate.imageUrl === 'string' &&
    typeof candidate.point?.x === 'number' &&
    typeof candidate.point?.y === 'number' &&
    typeof candidate.size?.width === 'number' &&
    typeof candidate.size?.height === 'number'
  ) {
    out.push({
      imageUrl: candidate.imageUrl,
      point: candidate.point,
      size: candidate.size
    });
  }
  for (const value of Object.values(node)) {
    collectSketchImageNodes(value, out);
  }
}

// Find the 4x export of a DDS slice. Lanhu stores the 1x asset and a 4x source
// as two sketch layers at the same position and size. The candidate is only
// accepted after its decoded pixels equal 4x the layer size.
async function findFourXSource(
  nodes: SketchImageNode[],
  key: string,
  download: (url: string) => Promise<Buffer>
): Promise<{
  size: { width: number; height: number };
  image: RgbaImage;
} | null> {
  const layer = nodes.find(n => assetKey(n.imageUrl) === key);
  if (!layer) return null;

  const seen = new Set<string>([key]);
  for (const node of nodes) {
    const candidateKey = assetKey(node.imageUrl);
    if (seen.has(candidateKey)) continue;
    seen.add(candidateKey);
    if (
      node.point.x !== layer.point.x ||
      node.point.y !== layer.point.y ||
      node.size.width !== layer.size.width ||
      node.size.height !== layer.size.height
    ) {
      continue;
    }

    const bytes = await download(node.imageUrl);
    let image: RgbaImage;
    try {
      image = decodePng(bytes);
    } catch {
      continue;
    }
    if (
      image.width === layer.size.width * 4 &&
      image.height === layer.size.height * 4
    ) {
      return { size: layer.size, image };
    }
  }
  return null;
}

/**
 * Derive 1x/2x/3x slices for every mapping entry that has a 4x source in the
 * sketch. Entries without a verified 4x source are left out of `stems`, so the
 * caller keeps the original download for them.
 */
export async function deriveMappingSlices({
  sketch,
  entries,
  download
}: {
  sketch: unknown;
  entries: Array<[string, string]>;
  download: (url: string) => Promise<Buffer>;
}): Promise<DerivedMapping> {
  const nodes: SketchImageNode[] = [];
  collectSketchImageNodes(sketch, nodes);

  const cache = new Map<
    string,
    { oneX: Buffer; twoX: Buffer; threeX: Buffer } | null
  >();
  const stems = new Map<string, string>();
  const files: SliceFile[] = [];

  for (const [localPath, remoteUrl] of entries) {
    const key = assetKey(remoteUrl);
    if (!cache.has(key)) {
      const source = await findFourXSource(nodes, key, download);
      cache.set(key, source ? deriveScales(source.image, source.size) : null);
    }
    const derived = cache.get(key);
    if (!derived) continue;

    const stem =
      localPath
        .split('/')
        .pop()
        ?.replace(/\.[^.]+$/, '') ?? '';
    if (!stem || stems.has(localPath)) continue;
    stems.set(localPath, stem);
    files.push(
      { fileName: `${stem}.png`, data: derived.oneX },
      { fileName: `${stem}@2x.png`, data: derived.twoX },
      { fileName: `${stem}@3x.png`, data: derived.threeX }
    );
  }

  return { stems, files };
}

function deriveScales(
  source: RgbaImage,
  size: { width: number; height: number }
): { oneX: Buffer; twoX: Buffer; threeX: Buffer } {
  // 1x and 2x are integer ratios of the 4x source, so box averaging matches
  // the design export exactly. 3x is a fractional ratio, which Lanhu samples
  // with point-sampled bilinear (no antialiasing).
  return {
    oneX: encodePng(resampleRgba(source, size.width, size.height, BOX_FILTER)),
    twoX: encodePng(
      resampleRgba(source, size.width * 2, size.height * 2, BOX_FILTER)
    ),
    threeX: encodePng(
      resampleRgba(source, size.width * 3, size.height * 3, BILINEAR_FILTER)
    )
  };
}
