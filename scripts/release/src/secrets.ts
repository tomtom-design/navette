/**
 * Notary API key from 1Password. Values stay in memory and in the signed build's environment;
 * they are never put in argv, never printed (op output is captured, not relayed) and are
 * registered with the redactor before any child output is relayed.
 */
import type { Ctx } from './context.ts';

export const REF_VARS = ['NAVETTE_NOTARY_KEY_REF', 'NAVETTE_NOTARY_KEY_ID_REF', 'NAVETTE_NOTARY_ISSUER_REF'] as const;

export interface NotarySecrets {
  /** Content of the .p8 file. */
  key: string;
  keyId: string;
  issuer: string;
}

export async function readNotarySecrets(ctx: Ctx): Promise<NotarySecrets> {
  const values: string[] = [];
  for (const name of REF_VARS) {
    const ref = ctx.deps.env[name];
    if (!ref || !ref.startsWith('op://')) throw new Error(`missing ${name}`);
    const r = await ctx.run('op', ['read', ref]);
    if (r.code !== 0) throw new Error(`op read failed for ${name} (exit ${r.code}); 1Password may need approval or a sign-in`);
    values.push(r.stdout);
  }
  const key = values[0]!.replace(/\r\n/g, '\n');
  const keyId = values[1]!.trim();
  const issuer = values[2]!.trim();
  ctx.redactor.addLines(key);
  ctx.redactor.add(keyId, issuer);
  if (key.trim() === '' || keyId === '' || issuer === '') throw new Error('a notary value read from 1Password is empty');
  return { key: key.endsWith('\n') ? key : `${key}\n`, keyId, issuer };
}
