// Tests for the get_design_slices tool, which derives only the requested slices.
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { resolve as resolvePath } from 'path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as lanhuApi from '../../services/lanhu-api.ts';
import * as schemaToHtml from '../../utils/schema-to-html.ts';
import * as sliceSources from '../../utils/slice-sources.ts';
import * as urlParser from '../../utils/url-parser.ts';
import { registerGetDesignSlices } from '../get-design-slices.ts';
import type { ServerConfig } from '../../config.ts';

function makeConfig(overrides: Partial<ServerConfig> = {}): ServerConfig {
  return {
    lanhuToken: 'token',
    ddsToken: 'token',
    httpTimeout: 30_000,
    port: 5200,
    host: '127.0.0.1',
    isHttpMode: false,
    isStdioMode: true,
    tailwindcss: false,
    twVersion: 3,
    skipSlices: false,
    unitScale: 1,
    promptLang: 'en-US',
    ...overrides
  };
}

type Handler = (args: {
  url: string;
  dir: string;
  names: string[];
}) => Promise<Record<string, unknown>>;

function createToolHarness(config: Partial<ServerConfig> = {}): Handler {
  let handler: Handler | undefined;
  const server = {
    registerTool: vi.fn(
      (_name: string, _schema: Record<string, unknown>, h: Handler) => {
        handler = h;
      }
    )
  };
  registerGetDesignSlices({
    server: server as never,
    config: makeConfig(config)
  });
  return handler!;
}

function setupMocks() {
  vi.spyOn(urlParser, 'parseLanhuUrl').mockReturnValue({
    teamId: 'team-1',
    projectId: 'project-1',
    docId: 'img-1',
    versionId: undefined
  });
  vi.spyOn(lanhuApi, 'getDesignMeta').mockResolvedValue({
    id: 'img-1',
    name: 'Home Screen',
    url: 'https://example.com/preview.png',
    projectName: 'Demo Project'
  });
  vi.spyOn(lanhuApi, 'getDesignSchemaJson').mockResolvedValue({ root: true });
  vi.spyOn(schemaToHtml, 'convertLanhuToHtml').mockReturnValue(
    '<img src="https://x/a.png"><img src="https://x/b.png">'
  );
  vi.spyOn(lanhuApi, 'getSketchJson').mockResolvedValue({ sketch: true });
}

const ICON_2 = './src/assets/home-screen/icon-2.png';

describe('get_design_slices', () => {
  let tmpRoot: string;
  let designDir: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(resolvePath(tmpdir(), 'lanhu-slices-'));
    designDir = resolvePath(tmpRoot, 'login-img1234');
    await mkdir(designDir, { recursive: true });
    await writeFile(resolvePath(designDir, 'context.md'), 'body');
    setupMocks();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(tmpRoot, { recursive: true, force: true });
  });

  test('derives only the requested entry and writes it into slices/', async () => {
    const derive = vi
      .spyOn(sliceSources, 'deriveMappingSlices')
      .mockResolvedValue({
        stems: new Map([[ICON_2, 'icon-2']]),
        files: [{ fileName: 'icon-2.png', data: Buffer.from('one-x') }]
      });
    const handler = createToolHarness();

    const result = await handler({
      url: 'https://example.com',
      dir: designDir,
      names: ['icon-2.png']
    });

    expect(derive).toHaveBeenCalledTimes(1);
    expect(derive.mock.calls[0][0].entries).toEqual([
      [ICON_2, 'https://x/b.png']
    ]);
    const written = await readFile(
      resolvePath(designDir, 'slices', 'icon-2.png')
    );
    expect(written.toString()).toBe('one-x');
    await expect(
      access(resolvePath(designDir, 'slices', 'icon-1.png'))
    ).rejects.toThrow();
    expect(result.isError).toBeUndefined();
  });

  test('reports requested names that have no 4x source instead of failing', async () => {
    vi.spyOn(sliceSources, 'deriveMappingSlices').mockResolvedValue({
      stems: new Map(),
      files: []
    });
    const handler = createToolHarness();

    const result = await handler({
      url: 'https://example.com',
      dir: designDir,
      names: ['icon-1.png']
    });

    const text = (result.content as Array<{ text: string }>)[0].text;
    expect(result.isError).toBeUndefined();
    expect(text).toContain('no 4x source');
    expect(text).toContain('icon-1.png');
  });

  test('rejects unknown names and lists the available ones', async () => {
    const derive = vi.spyOn(sliceSources, 'deriveMappingSlices');
    const handler = createToolHarness();

    const result = await handler({
      url: 'https://example.com',
      dir: designDir,
      names: ['icon-9.png']
    });

    const text = (result.content as Array<{ text: string }>)[0].text;
    expect(result.isError).toBe(true);
    expect(text).toContain('icon-9.png');
    expect(text).toContain('icon-1.png, icon-2.png');
    expect(derive).not.toHaveBeenCalled();
  });

  test('rejects a directory that has no context.md', async () => {
    const emptyDir = resolvePath(tmpRoot, 'empty');
    await mkdir(emptyDir);
    const handler = createToolHarness();

    const result = await handler({
      url: 'https://example.com',
      dir: emptyDir,
      names: ['icon-1.png']
    });

    expect(result.isError).toBe(true);
    expect(lanhuApi.getDesignSchemaJson).not.toHaveBeenCalled();
  });
});
