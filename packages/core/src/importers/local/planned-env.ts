/* Internal (not re-exported): the registry environment a planned import environment stands for. */
import type { Environment } from '../../types/site.js';
import type { PlannedEnvironment } from './plan.js';

export function environmentFromPlanned(p: PlannedEnvironment): Environment {
  return {
    id: p.envId,
    name: p.name,
    host: {
      type: 'wpengine',
      ...(p.install ? { install: p.install } : {}),
      ...(p.wpeSiteId ? { wpeSiteId: p.wpeSiteId } : {}),
      ...(p.wpeAccountId ? { wpeAccountId: p.wpeAccountId } : {}),
    },
    protected: p.name === 'production',
  };
}
