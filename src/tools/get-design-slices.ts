import { access } from 'fs/promises';
import { basename, join as joinPath, resolve as resolvePath } from 'path';
import { z } from 'zod';
import * as promptsEnUS from '../prompts/en-US.ts';
import * as promptsZhCN from '../prompts/zh-CN.ts';
import {
  downloadImage,
  getDesignMeta,
  getDesignSchemaJson,
  getSketchJson
} from '../services/lanhu-api.ts';
import { writeSlices } from '../utils/file-delivery.ts';
import {
  convertLanhuToHtml,
  localizeImageUrls
} from '../utils/schema-to-html.ts';
import { deriveMappingSlices } from '../utils/slice-sources.ts';
import { formatStopError } from '../utils/stop-instruction.ts';
import { parseLanhuUrl } from '../utils/url-parser.ts';
import type { ServerConfig } from '../types/config.ts';
import type { LanhuUrlParams } from '../types/lanhu.ts';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

// Derives only the requested slices into <dir>/slices/. The mapping is
// recomputed from the schema, so local paths match the context.md written by
// get_design_context in files mode.
export function registerGetDesignSlices({
  server,
  config
}: {
  server: McpServer;
  config: ServerConfig;
}): void {
  const p = config.promptLang === 'zh-CN' ? promptsZhCN : promptsEnUS;

  const fail = (message: string) => ({
    isError: true,
    content: [
      {
        type: 'text' as const,
        text: formatStopError(message, p.ERROR_STOP_INSTRUCTION)
      }
    ]
  });

  server.registerTool(
    'get_design_slices',
    {
      description: p.SLICES_TOOL_DESCRIPTION,
      inputSchema: {
        url: z.string().describe(p.SLICES_URL_DESCRIPTION),
        dir: z.string().describe(p.SLICES_DIR_DESCRIPTION),
        names: z.array(z.string()).min(1).describe(p.SLICES_NAMES_DESCRIPTION)
      }
    },
    async ({ url, dir, names }) => {
      if (config.skipSlices) return fail(p.ERROR_SLICES_DISABLED);

      let params: LanhuUrlParams;
      try {
        params = parseLanhuUrl(url);
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }

      const designRequest = {
        teamId: params.teamId,
        projectId: params.projectId,
        imageId: params.docId
      };

      const dirPath = resolvePath(dir);
      try {
        await access(joinPath(dirPath, 'context.md'));
      } catch {
        return fail(p.ERROR_SLICE_DIR_MISSING(dirPath));
      }

      let entries: Array<[string, string]>;
      let sketchJson: Record<string, unknown>;
      try {
        const design = await getDesignMeta(designRequest);
        const schemaJson = await getDesignSchemaJson(designRequest);
        const localized = localizeImageUrls(
          convertLanhuToHtml(schemaJson, config.unitScale),
          design.name
        );
        entries = Object.entries(localized.mapping) as Array<[string, string]>;
        sketchJson = await getSketchJson(designRequest);
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }

      const byName = new Map(
        entries.map(entry => [basename(entry[0]), entry] as const)
      );
      const wanted = [...new Set(names)];
      const unknown = wanted.filter(name => !byName.has(name));
      if (unknown.length > 0) {
        return fail(p.ERROR_SLICE_NAMES_UNKNOWN(unknown, [...byName.keys()]));
      }
      const selected = wanted.map(name => byName.get(name)!);

      let derived: Awaited<ReturnType<typeof deriveMappingSlices>>;
      try {
        derived = await deriveMappingSlices({
          sketch: sketchJson,
          entries: selected,
          download: imgUrl => downloadImage({ imgUrl })
        });
        await writeSlices(dirPath, derived.files);
      } catch (error) {
        return fail(
          p.ERROR_SLICE_SOURCE(
            error instanceof Error ? error.message : String(error)
          )
        );
      }

      const written = wanted.filter(name =>
        derived.stems.has(byName.get(name)![0])
      );
      const noSource = wanted.filter(name => !written.includes(name));

      const lines: string[] = [];
      if (written.length > 0) lines.push(p.SLICES_WRITTEN(written));
      if (noSource.length > 0) lines.push(p.SLICES_NO_SOURCE(noSource));
      return { content: [{ type: 'text' as const, text: lines.join('\n') }] };
    }
  );
}
