import { ConfigError, loadLocalConfig, parseProjectId, type ConfigState } from '../config/index.js';
import { createPathAuthorizer, resolveToolInputPath } from '../security/index.js';
import { businessError } from './results.js';
import type { DiscoveryOptions } from './project-discovery.js';

type SceneProjectContext =
  | { error: ReturnType<typeof businessError>; projectDir?: never; sceneDir?: never; state?: never; identity?: never }
  | { error?: never; projectDir: string; sceneDir?: string; state: ConfigState; identity: ReturnType<typeof parseProjectId> };

export async function sceneProjectContext(projectId: string, options: DiscoveryOptions): Promise<SceneProjectContext> {
  let state: ConfigState;
  try { state = options.configState ?? await loadLocalConfig(options); }
  catch (error) {
    return { error: businessError('CONFIG_INVALID', error instanceof ConfigError ? error.message : 'Local configuration could not be loaded') } as const;
  }
  if (state.status === 'unconfigured') {
    return { error: businessError('UNCONFIGURED', 'Configure projectRoots in a local configuration file') } as const;
  }
  let identity;
  try { identity = parseProjectId(state.config, projectId); }
  catch (error) {
    const code = error instanceof ConfigError && /Unknown project root/.test(error.message) ? 'PROJECT_NOT_FOUND' : 'INVALID_PROJECT_ID';
    return { error: businessError(code, 'Project ID is invalid or unknown') } as const;
  }
  let projectDir: string;
  try {
    projectDir = await createPathAuthorizer(state).projectRead(identity.rootId, identity.relativeDir || '.', { expectedType: 'directory' });
  } catch { return { error: businessError('PROJECT_NOT_FOUND', 'Project directory does not exist or is not authorized') } as const; }
  let hasConfig = false;
  let sceneDir: string | undefined;
  try { await resolveToolInputPath(projectDir, 'game/config.txt', { expectedType: 'file' }); hasConfig = true; } catch { /* Marker absent. */ }
  try { sceneDir = await resolveToolInputPath(projectDir, 'game/scene', { expectedType: 'directory' }); } catch { /* Marker absent. */ }
  if (!hasConfig && !sceneDir) {
    return { error: businessError('PROJECT_NOT_FOUND', 'Directory is not a WebGAL project') } as const;
  }
  return { projectDir, sceneDir, state, identity } as const;
}
