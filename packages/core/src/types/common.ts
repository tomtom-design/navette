import { z } from 'zod';

/** DNS-label-safe slug (also a valid DDEV project name). */
export const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * WP Engine install name: 3-14 chars, lowercase letters and digits, starts with a letter.
 * Used for the SSH Gateway user/host (`<install>@<install>.ssh.wpengine.net`) and `/sites/<install>`.
 */
export const WPE_INSTALL_RE = /^[a-z][a-z0-9]{2,13}$/;

/** `major.minor` version string, e.g. `8.2` (what DDEV expects for php_version / database version). */
export const MAJOR_MINOR_RE = /^\d+\.\d+$/;

export const IdSchema = z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/, 'id must be [A-Za-z0-9_-]');

export const SlugSchema = z.string().regex(SLUG_RE, 'slug must be lowercase letters, digits and dashes (DNS label)');

export const AbsolutePathSchema = z
  .string()
  .min(1)
  .refine((p) => p.startsWith('/'), 'must be an absolute path');

export const HttpUrlSchema = z
  .string()
  .refine((u) => {
    try {
      const url = new URL(u);
      return url.protocol === 'http:' || url.protocol === 'https:';
    } catch {
      return false;
    }
  }, 'must be an http(s) URL');

export const IsoDateSchema = z.string().refine((s) => !Number.isNaN(Date.parse(s)), 'must be an ISO date');

/** Path relative to the docroot: no leading slash, no `..` segments. */
export const RelativePathSchema = z
  .string()
  .refine((p) => !p.startsWith('/'), 'must be relative to the docroot')
  .refine((p) => !p.split('/').includes('..'), 'must not contain ".." segments');
