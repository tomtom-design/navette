import { z } from 'zod';
import { isSecretRef, SecretRefSchema } from '../secrets/refs.js';

/**
 * WP Engine API settings as stored by the desktop app: references only, never secret values.
 * `user` may be a plain API user id (not secret) or a reference; `password` must be a reference.
 */
export const WpeApiSettingsSchema = z.object({
  user: z
    .string()
    .min(1)
    .max(1024)
    .refine((v) => isSecretRef(v) || /^[^\s:]+$/.test(v), 'must be the API user id or a secret reference (op://… or keychain:…)'),
  password: SecretRefSchema,
  /** Required by WP Engine to create backup points (they email it when the backup is done). */
  notificationEmail: z.email().optional(),
});

/** `{ user: SecretRef | string; password: SecretRef; notificationEmail?: string }` (SecretRef is a string). */
export type WpeApiSettings = z.infer<typeof WpeApiSettingsSchema>;
