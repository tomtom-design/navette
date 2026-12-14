/*
 * IPC channel names. Shared by main (handlers) and preload (bridge); no runtime deps so the
 * sandboxed preload can bundle it.
 */
import type { NavetteService } from './types.js';

type MethodPaths<T> = {
  [NS in keyof T & string]: {
    [M in keyof T[NS] & string]: `${NS}.${M}`;
  }[keyof T[NS] & string];
}[keyof T & string];

/** `'sites.list' | 'sync.plan' | ...` */
export type ServiceMethod = MethodPaths<NavetteService>;

type MethodOf<P extends ServiceMethod> = P extends `${infer NS}.${infer M}`
  ? NS extends keyof NavetteService
    ? M extends keyof NavetteService[NS]
      ? NavetteService[NS][M]
      : never
    : never
  : never;

export type MethodArgs<P extends ServiceMethod> = MethodOf<P> extends (...args: infer A) => unknown ? A : never;
export type MethodResult<P extends ServiceMethod> = MethodOf<P> extends (...args: never[]) => Promise<infer R> ? R : never;

/** Every invokable method. The `satisfies` clause keeps this list in sync with NavetteService. */
const METHOD_TABLE = {
  'app.info': true,
  'app.dismissWhatsNew': true,
  'settings.get': true,
  'settings.update': true,
  'settings.editors': true,
  'settings.terminals': true,
  'settings.browsers': true,
  'settings.hostTools': true,
  'settings.chooseSitesRoot': true,
  'settings.resetSitesRoot': true,
  'settings.setFavorite': true,
  'settings.setWpeSuggestionsDismissed': true,
  'wpengine.status': true,
  'wpengine.saveRefs': true,
  'wpengine.saveKeychain': true,
  'wpengine.setEmail': true,
  'wpengine.remove': true,
  'wpengine.test': true,
  'wpengine.listInstalls': true,
  'wpengine.suggest': true,
  'wpengine.primaryDomains': true,
  'connections.sshIdentity': true,
  'connections.chooseSshPublicKey': true,
  'connections.resetSshPublicKey': true,
  'connections.resetSshAgentSocket': true,
  'environments.testSftp': true,
  'environments.trustSftpHostKey': true,
  'environments.saveSftpPassword': true,
  'environments.testFtp': true,
  'environments.trustFtpCertificate': true,
  'environments.saveFtpPassword': true,
  'environments.bridgeLeftovers': true,
  'sites.list': true,
  'sites.get': true,
  'sites.update': true,
  'sites.hints': true,
  'sites.theme': true,
  'sites.icon': true,
  'sites.showMenu': true,
  'sites.adminUsers': true,
  'sites.newChoices': true,
  'sites.planNew': true,
  'sites.create': true,
  'sites.addSuggestedEnvironments': true,
  'sites.deletePlan': true,
  'sites.delete': true,
  'import.planLocal': true,
  'import.wpeSuggestions': true,
  'import.applyLocal': true,
  'setup.states': true,
  'setup.plan': true,
  'setup.run': true,
  'runtime.health': true,
  'runtime.statusAll': true,
  'runtime.start': true,
  'runtime.stop': true,
  'runtime.restart': true,
  'runtime.choices': true,
  'runtime.planChange': true,
  'runtime.applyChange': true,
  'runtime.revertChange': true,
  'database.export': true,
  'database.chooseImport': true,
  'database.import': true,
  'database.snapshot': true,
  'sync.plan': true,
  'sync.execute': true,
  'sync.tables': true,
  'sync.history': true,
  'sync.discard': true,
  'sync.ignoreList': true,
  'sync.ignoreAdd': true,
  'sync.ignoreRemove': true,
  'sync.cancelPlan': true,
  'sync.revealBackup': true,
  'backups.list': true,
  'backups.reveal': true,
  'backups.showFolder': true,
  'deploy.detect': true,
  'deploy.plan': true,
  'deploy.run': true,
  'deploy.runs': true,
  'jobs.list': true,
  'jobs.subscribe': true,
  'jobs.events': true,
  'jobs.cancel': true,
  'logs.list': true,
  'logs.read': true,
  'logs.reveal': true,
  'logs.copy': true,
  'templates.list': true,
  'templates.save': true,
  'templates.remove': true,
  'templates.check': true,
  'siteUpdates.cached': true,
  'siteUpdates.overview': true,
  'siteUpdates.check': true,
  'update.status': true,
  'update.check': true,
  'update.restart': true,
  'shell.open': true,
  'shell.showOpenInMenu': true,
  'shell.openTheme': true,
} as const satisfies Record<ServiceMethod, true>;

export const SERVICE_METHODS = Object.keys(METHOD_TABLE) as ServiceMethod[];

export const CHANNEL_PREFIX = 'navette:';
/** Main → renderer push channel (ServiceEvent | menu commands). */
export const EVENT_CHANNEL = 'navette:event';

export function channelFor(method: ServiceMethod): string {
  return CHANNEL_PREFIX + method;
}
