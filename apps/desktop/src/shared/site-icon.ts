/*
 * Site icons (T58): the site's own icon in the site header and Quick Open, resolved in main from the
 * site's files and cached in Navette's data dir (src/main/service/site-icon.ts). The renderer sends a
 * site id and gets a data: URL back; it never sends or receives a path. Type-only for the renderer.
 */

/** Where an icon came from, highest priority first. */
export const SITE_ICON_SOURCES = ['wp-site-icon', 'apple-touch-icon', 'favicon', 'favicon-ico'] as const;
export type SiteIconSource = (typeof SITE_ICON_SOURCES)[number];

/** Cached icon formats: PNG (downscaled to SITE_ICON_CACHE_PX at most) or SVG (kept as is, size-capped). */
export type SiteIconType = 'png' | 'svg';

/** What `sites.icon` returns for a site that has one (`null`: none found, or site icons are off). */
export interface SiteIconView {
  siteId: string;
  /** `data:image/png;base64,…` or `data:image/svg+xml;base64,…`: shown with <img> only. */
  url: string;
  type: SiteIconType;
  source: SiteIconSource;
}

/** Display name of a source (tooltip of the header avatar). */
export const SITE_ICON_SOURCE_LABELS: Record<SiteIconSource, string> = {
  'wp-site-icon': 'WordPress Site Icon',
  'apple-touch-icon': 'apple-touch-icon',
  favicon: 'favicon',
  'favicon-ico': 'favicon.ico',
};
