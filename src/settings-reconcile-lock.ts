import path from 'node:path';
import { getUserHome } from '@teamai/shared/home';

/** Serializes pull-time writers that change fields in the same agent settings file. */
export function settingsReconcileLockPath(): string {
  return path.join(getUserHome(), '.teamai', 'settings-reconcile.lock');
}
