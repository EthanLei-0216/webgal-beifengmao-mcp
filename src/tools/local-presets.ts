import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import * as z from 'zod/v4';
import type { ConfigState } from '../config/index.js';
import { createPathAuthorizer, isSafeVisibleName, resolveToolInputPath } from '../security/index.js';
import type { DiscoveryOptions } from './project-discovery.js';
import { sceneProjectContext } from './project-context.js';
import { businessError, structuredResult } from './results.js';
import { isToolError, sharedState } from './shared-assets.js';

const sources = ['character_map', 'anogo_actions', 'effect_presets', 'filter_presets', 'install_templates', 'install_engines', 'project_presets'] as const;
export const readLocalPresetsInputSchema = z.strictObject({
  source: z.enum(sources).describe('Static mapping or preset source'),
  projectId: z.string().min(1).optional().describe('Required only for project_presets'),
  query: z.string().min(1).optional().describe('Case-insensitive substring filter'),
  category: z.string().min(1).optional().describe('Category filter for effect_presets or filter_presets'),
  offset: z.number().int().min(0).default(0).describe('Zero-based offset'),
  limit: z.number().int().min(1).max(200).default(100).describe('Maximum entries to return'),
});
const itemSchema = z.object({ id: z.string().optional(), primaryName: z.string().optional(), aliases: z.array(z.string()).optional(),
  motion: z.string().optional(), expression: z.string().optional(), name: z.string().optional(), category: z.string().optional(),
  code: z.string().optional(), source: z.string().optional(), appliesTo: z.string().optional(), effectCount: z.number().optional(), effects: z.array(z.unknown()).optional(),
  directoryName: z.string().optional(), engineKey: z.string().optional(), sourceKind: z.enum(['official_template', 'derivative_engine']).optional(),
  version: z.string().optional(), type: z.string().optional(), webgalVersion: z.string().optional(), mygoVersion: z.string().optional(), fontCount: z.number().optional(), fileExists: z.boolean().optional() });
const templateSchema = z.object({ name: z.string().optional(), id: z.string().optional(), webgalVersion: z.string().optional(), mygoVersion: z.string().optional(), fontCount: z.number().optional() });
export const readLocalPresetsOutputSchema = z.object({ source: z.enum(sources), sourceAvailable: z.boolean(), projectId: z.string().optional(), total: z.number(), offset: z.number(), limit: z.number(), truncated: z.boolean(), nextOffset: z.number().optional(),
  items: z.array(itemSchema), projectTemplate: templateSchema.optional(), warnings: z.array(z.string()) });
const string = (v: unknown): string | undefined => typeof v === 'string' ? v : undefined;
const obj = (v: unknown): Record<string, unknown> => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
const safeText = (v: unknown): string | undefined => { const s = string(v); return s && !/[A-Za-z]:[\\/]|^[/\\]/.test(s) ? s : undefined; };
const aliases = (v: unknown) => (string(v) ?? '').split(';').map((s) => s.trim()).filter((s) => !!safeText(s));
function sanitize(v: unknown): unknown {
  if (typeof v === 'string') return safeText(v) ?? '[absolute path omitted]';
  if (Array.isArray(v)) return v.map(sanitize);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([key, value]) => [key, sanitize(value)]));
  return v;
}
async function readJson(file: string, maxBytes = 4 * 1024 * 1024): Promise<unknown> {
  const info = await stat(file);
  if (info.size > maxBytes) throw new Error('File too large');
  const raw = await readFile(file);
  if (raw.length > maxBytes) throw new Error('File too large');
  return JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, '')) as unknown;
}
function template(v: unknown) {
  const d = obj(v);
  const webgalVersion = safeText(d['webgal-version'] ?? d.webgalVersion);
  const mygoVersion = safeText(d['webgal-mygo-version'] ?? d.mygoVersion);
  return { ...(safeText(d.name) ? { name: safeText(d.name) } : {}), ...(safeText(d.id) ? { id: safeText(d.id) } : {}),
    ...(webgalVersion ? { webgalVersion } : {}), ...(mygoVersion ? { mygoVersion } : {}),
    ...(Array.isArray(d.fonts) ? { fontCount: d.fonts.length } : {}) };
}
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
function itemSortKey(row: Record<string, unknown>): string {
  const parts = [row.engineKey, row.id, row.directoryName, row.name, row.primaryName, row.motion, row.expression]
    .filter((v): v is string => typeof v === 'string');
  if (Array.isArray(row.aliases)) parts.push(row.aliases.filter((v): v is string => typeof v === 'string').join(';'));
  return parts.join('\0');
}
function navigationJson(text: string): unknown {
  const match = /^\uFEFF?\s*globalThis\.WebVideoNavigationMetadata\s*=\s*([\s\S]*?)\s*;\s*$/.exec(text);
  if (!match) throw new Error('Invalid navigation metadata wrapper');
  return JSON.parse(match[1]!) as unknown;
}

export async function loadStaticCharacterMap(state: ConfigState): Promise<{ available: boolean; entries: Array<{ id: string; names: string[] }>; warnings: string[] }> {
  if (state.status === 'unconfigured' || !state.config.installRoot) return { available: false, entries: [], warnings: ['Static character map is unavailable'] };
  try {
    const mapping = obj(await readJson(await createPathAuthorizer(state).installRead('WebVideoData/user-data/character-map/characters.json')));
    const rows = mapping.rows;
    if (mapping.schemaVersion !== 1 || !Array.isArray(rows)) throw new Error('Invalid mapping');
    const entries = rows.map((row) => ({ id: safeText(obj(row).id), names: aliases(obj(row).names) }))
      .filter((row): row is { id: string; names: string[] } => !!row.id && row.names.length > 0);
    return { available: true, entries, warnings: [] };
  } catch { return { available: false, entries: [], warnings: ['Static character map is missing or invalid'] }; }
}

export async function loadStaticFilterPresets(state: ConfigState): Promise<{ available: boolean; presets: Array<{ id: string; name: string; appliesTo: string; effects: Record<string, unknown>[] }>; warnings: string[] }> {
  if (state.status === 'unconfigured' || !state.config.installRoot) return { available: false, presets: [], warnings: ['Static filter presets are unavailable'] };
  try {
    const file = await createPathAuthorizer(state).installRead('video-export/browser/navigation-metadata.js');
    const size = await stat(file);
    if (size.size > 4 * 1024 * 1024) throw new Error('File too large');
    const text = await readFile(file, 'utf8');
    if (Buffer.byteLength(text) > 4 * 1024 * 1024) throw new Error('File too large');
    const rows = obj(navigationJson(text)).filterPresets;
    if (!Array.isArray(rows)) throw new Error('Invalid presets');
    const presets = rows.map((row) => {
      const entry = obj(row);
      return { id: safeText(entry.id), name: safeText(entry.name), appliesTo: safeText(entry.appliesTo),
        effects: Array.isArray(entry.effects) ? entry.effects.map((effect) => obj(sanitize(effect))) : [] };
    }).filter((row): row is { id: string; name: string; appliesTo: string; effects: Record<string, unknown>[] } => !!row.id && !!row.name && !!row.appliesTo);
    return { available: true, presets, warnings: [] };
  } catch { return { available: false, presets: [], warnings: ['Static filter presets are missing or invalid'] }; }
}

// A12 maps to running WebVideo+ APIs; this stage reads only saved static files and project metadata.
export async function readLocalPresets(input: z.output<typeof readLocalPresetsInputSchema>, options: DiscoveryOptions = {}) {
  if (input.source === 'project_presets' && !input.projectId) return businessError('INVALID_ARGUMENTS', 'projectId is required for project_presets');
  if (input.source !== 'project_presets' && input.projectId) return businessError('INVALID_ARGUMENTS', 'projectId is only supported for project_presets');
  if (input.category && !['effect_presets', 'filter_presets'].includes(input.source)) return businessError('INVALID_ARGUMENTS', 'category is only supported for effect or filter presets');
  const warnings: string[] = [];
  let items: Record<string, unknown>[] = [];
  let sourceAvailable = true;
  let projectTemplate: ReturnType<typeof template> | undefined;
  if (input.source === 'project_presets') {
    const context = await sceneProjectContext(input.projectId!, options);
    if (context.error) return context.error;
    try {
      const file = await resolveToolInputPath(context.projectDir, 'game/animation/animationTable.json', { expectedType: 'file' });
      const parsed = await readJson(file);
      if (!Array.isArray(parsed) || parsed.some((v) => typeof v !== 'string')) throw new Error('Invalid animation table');
      items = await Promise.all(parsed.map(async (name: string) => {
        let fileExists = false;
        try { await resolveToolInputPath(context.projectDir, `game/animation/${name}.json`, { expectedType: 'file' }); fileExists = true; }
        catch { warnings.push(`Animation entry is missing or unsafe`); }
        return { name: safeText(name) ?? '[unsafe name]', fileExists };
      }));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' || /does not exist/.test(String(error))) { sourceAvailable = false; warnings.push('Animation table is missing'); }
      else return businessError('PRESET_PARSE_ERROR', 'Animation table is invalid or unsafe');
    }
    try { projectTemplate = template(await readJson(await resolveToolInputPath(context.projectDir, 'game/template/template.json', { expectedType: 'file' }))); }
    catch { /* Optional project template. */ }
  } else {
    const state = await sharedState(options);
    if (isToolError(state)) return state;
    if (!state.config.installRoot) return businessError('INSTALL_ROOT_NOT_CONFIGURED', 'installRoot is required for this source');
    const auth = createPathAuthorizer(state);
    const sourceFile = input.source === 'character_map' ? 'WebVideoData/user-data/character-map/characters.json'
      : input.source === 'anogo_actions' ? 'WebVideoData/user-data/anogo-actions/actions.json' : 'video-export/browser/navigation-metadata.js';
    if (input.source === 'install_templates') {
      try {
        const dirs = await auth.installUiTemplateRootDirs();
        if (!dirs.length) { sourceAvailable = false; warnings.push('Install templates directory is missing'); }
        const seen = new Set<string>();
        for (const dir of dirs) {
          const entries = (await readdir(dir, { withFileTypes: true })).filter((entry) => isSafeVisibleName(entry.name)
            && (entry.isDirectory() || entry.isSymbolicLink())).sort((a, b) => compareText(a.name, b.name));
          for (const entry of entries) {
            const key = entry.name.toLowerCase();
            if (seen.has(key)) continue;
            seen.add(key);
            try {
              const file = await resolveToolInputPath(dir, `${entry.name}/template.json`, { expectedType: 'file', rejectSymlinkTarget: true });
              items.push({ directoryName: entry.name, ...template(await readJson(file)) });
            } catch { warnings.push(`Template ${entry.name} is missing, invalid, or unsafe`); }
          }
        }
      } catch (error) {
        return businessError('PRESET_PARSE_ERROR', 'Install templates directory cannot be read');
      }
    } else if (input.source === 'install_engines') {
      let official = false;
      try {
        const dir = await auth.installOfficialTemplateDir();
        official = true;
        const file = await resolveToolInputPath(dir, 'webgal-engine.json', { expectedType: 'file', rejectSymlinkTarget: true });
        const parsed = await readJson(file, 1024 * 1024);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid engine descriptor');
        const data = parsed as Record<string, unknown>;
        const id = safeText(data.id);
        if (!id) throw new Error('Missing engine id');
        items.push({ engineKey: 'official', sourceKind: 'official_template', directoryName: 'WebGAL_Template',
          id, name: safeText(data.name), version: safeText(data.version),
          webgalVersion: safeText(data.webgalVersion), type: safeText(data.type) });
      } catch (error) {
        if (official || !/does not exist/.test(String(error))) warnings.push('Official engine template is invalid or unsafe');
      }
      let dirs: string[] = [];
      try { dirs = await auth.installDerivativeEngineRootDirs(); }
      catch { warnings.push('Derivative engine directory is invalid or unsafe'); }
      const seen = new Set<string>();
      for (const dir of dirs) {
        let entries;
        try { entries = (await readdir(dir, { withFileTypes: true })).filter((entry) => isSafeVisibleName(entry.name)
          && (entry.isDirectory() || entry.isSymbolicLink())).sort((a, b) => compareText(a.name, b.name)); }
        catch { warnings.push('Derivative engine directory cannot be read'); continue; }
        for (const entry of entries) {
          const key = entry.name.toLowerCase();
          if (seen.has(key)) continue;
          seen.add(key);
          try {
            const file = await resolveToolInputPath(dir, `${entry.name}/webgal-engine.json`, { expectedType: 'file', rejectSymlinkTarget: true });
            const parsed = await readJson(file, 1024 * 1024);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid engine descriptor');
            const data = parsed as Record<string, unknown>;
            const id = safeText(data.id);
            if (!id) throw new Error('Missing engine id');
            items.push({ engineKey: entry.name, sourceKind: 'derivative_engine', directoryName: entry.name,
              id, name: safeText(data.name), version: safeText(data.version),
              webgalVersion: safeText(data.webgalVersion), type: safeText(data.type) });
          } catch { warnings.push(`Engine ${entry.name} is missing, invalid, or unsafe`); }
        }
      }
      if (!official && !dirs.length) { sourceAvailable = false; warnings.push('Install engine directories are missing'); }
    } else {
      try {
        const file = await auth.installRead(sourceFile);
        let parsed: unknown;
        if (input.source === 'effect_presets' || input.source === 'filter_presets') {
          const info = await stat(file);
          if (info.size > 4 * 1024 * 1024) throw new Error('File too large');
          const text = await readFile(file, 'utf8');
          if (Buffer.byteLength(text) > 4 * 1024 * 1024) throw new Error('File too large');
          parsed = navigationJson(text);
          warnings.push('Only bundled static presets are included; user presets saved in the running WebVideo+ HTTP service are not included');
          const key = input.source === 'effect_presets' ? 'effectPresets' : 'filterPresets';
          const rows = obj(parsed)[key];
          if (!Array.isArray(rows)) throw new Error('Invalid preset list');
          items = rows.map((row) => {
            const d = obj(row);
            if (input.source === 'effect_presets') return { id: safeText(d.id), name: safeText(d.name), category: safeText(d.category), code: safeText(d.code), source: safeText(d.source) };
            const effects = Array.isArray(d.effects) ? d.effects : [];
            return { id: safeText(d.id), name: safeText(d.name), category: safeText(d.category), appliesTo: safeText(d.appliesTo), effectCount: effects.length, effects: sanitize(effects) };
          });
        } else {
          parsed = await readJson(file);
          const rows = obj(parsed).rows;
          if (obj(parsed).schemaVersion !== 1 || !Array.isArray(rows)) throw new Error('Invalid mapping');
          items = rows.map((row) => {
            const d = obj(row), names = aliases(d.names);
            return input.source === 'character_map' ? { id: safeText(d.id), primaryName: names[0], aliases: names }
              : { aliases: names, motion: safeText(d.motion), expression: safeText(d.expression) };
          });
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT' || /does not exist/.test(String(error))) { sourceAvailable = false; warnings.push('Optional source file is missing'); }
        else return businessError('PRESET_PARSE_ERROR', 'Static preset source is invalid or unsafe');
      }
    }
  }
  items = items.filter((row) => (!input.category || row.category === input.category) && (!input.query || Object.values(row).flatMap((v) => Array.isArray(v) ? v : [v]).some((v) => typeof v === 'string' && v.toLowerCase().includes(input.query!.toLowerCase()))));
  items.sort((a, b) => compareText(itemSortKey(a), itemSortKey(b)));
  const total = items.length, selected = items.slice(input.offset, input.offset + input.limit), next = input.offset + selected.length;
  return structuredResult(readLocalPresetsOutputSchema, { source: input.source, sourceAvailable, ...(input.projectId ? { projectId: input.projectId } : {}), total,
    offset: input.offset, limit: input.limit, truncated: next < total, ...(next < total ? { nextOffset: next } : {}), items: selected,
    ...(projectTemplate ? { projectTemplate } : {}), warnings });
}
