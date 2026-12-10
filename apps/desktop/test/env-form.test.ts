/*
 * The Add / Edit Environment form (T100): a draft is dirty only when it differs from the values the
 * sheet opened with, and a host type or FTPS switch moves a default port along but never a custom one.
 */
import { describe, expect, it } from 'vitest';
import { defaultPortOf, envFormDirty, portAfterSwitch } from '../src/shared/env-form.js';
import type { EnvFormDraft } from '../src/shared/env-form.js';

function draft(extra: Partial<EnvFormDraft> = {}): EnvFormDraft {
  return {
    name: 'staging',
    type: 'sftp',
    install: '',
    host: 'files.lighthouse.example',
    port: '',
    user: 'keeper',
    root: '/',
    wpCli: '',
    publicUrl: 'https://lighthouse.example',
    allowInsecure: false,
    security: 'ftps-explicit',
    allowPlain: false,
    secretMode: 'keychain',
    opRef: '',
    password: '',
    url: '',
    protected: false,
    codeOn: false,
    code: { repo: '', branch: '', paths: '', workflow: '' },
    ...extra,
  };
}

describe('envFormDirty', () => {
  it('is clean as the sheet opened, and again once an edit is undone', () => {
    const initial = draft();
    expect(envFormDirty(initial, draft())).toBe(false);
    expect(envFormDirty(initial, { ...initial, root: '/public_html' })).toBe(true);
    expect(envFormDirty(initial, { ...initial, root: '/' })).toBe(false);
  });

  it('every field the form edits counts, the host type and a typed password included', () => {
    const initial = draft();
    const edits: Array<Partial<EnvFormDraft>> = [
      { name: 'development' },
      { type: 'ftp' },
      { port: '21' },
      { security: 'ftps-implicit' },
      { allowPlain: true },
      { secretMode: 'op' },
      { opRef: 'op://Private/Lighthouse FTP/password' },
      { password: 'typed' },
      { identity: 'system' },
      { url: 'https://www.lighthouse.example' },
      { protected: true },
      { codeOn: true },
      { code: { repo: 'example-studio/theme', branch: '', paths: '', workflow: '' } },
      { wpeSiteId: 'site-1' },
    ];
    for (const edit of edits) expect(envFormDirty(initial, draft(edit)), JSON.stringify(edit)).toBe(true);
  });

  it('an absent optional value equals an undefined one (the WP Engine references, the identity)', () => {
    expect(envFormDirty(draft(), draft({ wpeSiteId: undefined, wpeAccountId: undefined, identity: undefined }))).toBe(false);
  });
});

describe('portAfterSwitch', () => {
  it('knows each host type’s default port', () => {
    expect(defaultPortOf('sftp')).toBe(22);
    expect(defaultPortOf('ssh')).toBe(22);
    expect(defaultPortOf('ftp', 'ftps-explicit')).toBe(21);
    expect(defaultPortOf('ftp', 'plain')).toBe(21);
    expect(defaultPortOf('ftp', 'ftps-implicit')).toBe(990);
    expect(defaultPortOf('wpengine')).toBeUndefined();
  });

  it('an empty port stays empty: the new type’s default applies', () => {
    expect(portAfterSwitch('', { type: 'sftp' }, { type: 'ftp', security: 'ftps-explicit' })).toBe('');
    expect(portAfterSwitch('', { type: 'ftp', security: 'ftps-explicit' }, { type: 'ftp', security: 'ftps-implicit' })).toBe('');
  });

  it('a port at the previous type’s default follows the new type', () => {
    expect(portAfterSwitch('22', { type: 'sftp' }, { type: 'ftp', security: 'ftps-explicit' })).toBe('21');
    expect(portAfterSwitch('21', { type: 'ftp', security: 'ftps-explicit' }, { type: 'sftp' })).toBe('22');
    expect(portAfterSwitch('990', { type: 'ftp', security: 'ftps-implicit' }, { type: 'ssh' })).toBe('22');
    expect(portAfterSwitch('21', { type: 'ftp', security: 'ftps-explicit' }, { type: 'ftp', security: 'ftps-implicit' })).toBe('990');
    expect(portAfterSwitch('22', { type: 'sftp' }, { type: 'ssh' })).toBe('22');
    // WP Engine has no port field: a default port goes, so it can't come back on another type.
    expect(portAfterSwitch('22', { type: 'ssh' }, { type: 'wpengine' })).toBe('');
  });

  it('a custom port is never overwritten', () => {
    expect(portAfterSwitch('2222', { type: 'sftp' }, { type: 'ftp', security: 'ftps-explicit' })).toBe('2222');
    // Simon's case: port 21 typed on an SFTP environment is the user's, not SFTP's default.
    expect(portAfterSwitch('21', { type: 'sftp' }, { type: 'ftp', security: 'ftps-explicit' })).toBe('21');
    expect(portAfterSwitch('2121', { type: 'ftp', security: 'ftps-explicit' }, { type: 'ftp', security: 'ftps-implicit' })).toBe('2121');
    expect(portAfterSwitch('2222', { type: 'ssh' }, { type: 'wpengine' })).toBe('2222');
    expect(portAfterSwitch('2222', { type: 'wpengine' }, { type: 'sftp' })).toBe('2222');
  });
});
