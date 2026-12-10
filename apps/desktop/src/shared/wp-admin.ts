/*
 * WP Admin login (T74, engine contract CONTRACTS.md#admin-login): WP Admin opens a one-time login URL that main
 * asks core for, on a running site set up in Navette (DDEV) while Settings › General › "Log in to WP Admin
 * automatically" is on. The renderer only ever sends a site id (and, for "Log In As…", a login main listed): the
 * URL, its token and the browser are main's. No runtime deps (shared with the renderer).
 */

/** An administrator of a running site, as "Log In As…" lists it. Main leaves the email out: it never reaches the renderer. */
export interface WpAdminUser {
  /** WordPress login (`user_login`). */
  login: string;
  /** WordPress display name (the login when it has none). */
  displayName: string;
}

/** Longest login a Log In As target may carry (core refuses longer ones too). */
export const WP_ADMIN_USER_MAX = 255;
