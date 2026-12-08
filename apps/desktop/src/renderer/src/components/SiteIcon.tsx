/*
 * Site icons (T58): the site's own icon (a data: URL main resolved from its files, shown with <img>
 * only) in the site header and Quick Open, or its monogram tile when it has none, while it loads, when
 * the image fails, or when Settings › Show site icons is off.
 */
import { useEffect, useState } from 'react';
import { SITE_ICON_SOURCE_LABELS } from '../../../shared/site-icon';
import type { SiteIconView } from '../../../shared/site-icon';
import type { Site } from '../../../shared/types';
import { loadSiteIcon } from '../lib/actions';
import { siteIconsOn, useStore } from '../lib/store';
import { cx, StatusDot } from './ui';

/** The site's icon when it has one (asked for once per site), else undefined. */
function useSiteIcon(siteId: string): { icon: SiteIconView | undefined; onError: () => void } {
  const enabled = useStore(siteIconsOn);
  const icon = useStore((s) => s.siteIcons[siteId]);
  const [broken, setBroken] = useState<string>();
  useEffect(() => {
    if (enabled) void loadSiteIcon(siteId);
  }, [enabled, siteId]);
  const shown = enabled && icon && icon.url !== broken ? icon : undefined;
  return { icon: shown, onError: () => setBroken(icon?.url) };
}

/** Stable per-site hue of the monogram tile (designers recognise colours faster than names). */
function siteHue(site: Pick<Site, 'slug'>): number {
  let h = 0;
  for (const ch of site.slug) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h % 360;
}

function initialsOf(site: Pick<Site, 'name'>): string {
  const words = site.name
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);
  return ((words[0]?.[0] ?? '') + (words[1]?.[0] ?? words[0]?.[1] ?? '')).toUpperCase();
}

/** The icon in a rounded square: covers it, on white (transparent icons), with a hairline so white icons read on white. */
function IconImage({ icon, size, radius, onError }: { icon: SiteIconView; size: number; radius: number; onError: () => void }) {
  return (
    <span
      data-site-icon={icon.source}
      className="relative block shrink-0 overflow-hidden bg-white shadow-[0_1px_2px_rgb(0_0_0/0.12)]"
      style={{ width: size, height: size, borderRadius: radius }}
    >
      <img src={icon.url} alt="" draggable={false} onError={onError} className="block size-full object-cover" />
      <span className="pointer-events-none absolute inset-0 rounded-[inherit] shadow-[inset_0_0_0_0.5px_rgb(0_0_0/0.16)] dark:shadow-[inset_0_0_0_0.5px_rgb(255_255_255/0.18)]" />
    </span>
  );
}

/** Site header avatar: the site's icon, else the monogram tile. */
export function SiteAvatar({ site, size = 52 }: { site: Site; size?: number }) {
  const { icon, onError } = useSiteIcon(site.id);
  const radius = size * 0.26;
  if (icon) {
    return (
      <div aria-hidden title={`Site icon: ${SITE_ICON_SOURCE_LABELS[icon.source]}`} className="shrink-0">
        <IconImage icon={icon} size={size} radius={radius} onError={onError} />
      </div>
    );
  }
  const hue = siteHue(site);
  return (
    <div
      aria-hidden
      data-site-initials
      className="flex shrink-0 items-center justify-center font-semibold text-white shadow-[inset_0_0_0_0.5px_rgb(0_0_0/0.12),0_1px_2px_rgb(0_0_0/0.12)]"
      style={{
        width: size,
        height: size,
        borderRadius: radius,
        fontSize: size * 0.36,
        letterSpacing: '-0.02em',
        background: `linear-gradient(145deg, hsl(${hue} 72% 60%), hsl(${(hue + 28) % 360} 68% 46%))`,
      }}
    >
      {initialsOf(site)}
    </div>
  );
}

/**
 * Quick Open site row lead: the site's icon with its running/stopped dot on the corner, else the dot
 * alone (as before T58). `active`: the highlighted row (white on the selection colour).
 */
export function QuickOpenSiteIcon({ siteId, dot, active }: { siteId: string; dot: 'running' | 'stopped'; active: boolean }) {
  const { icon, onError } = useSiteIcon(siteId);
  if (!icon) {
    return (
      <span className="flex size-5 items-center justify-center">
        <StatusDot state={dot} className={cx(active && dot === 'stopped' && 'border-white/70')} />
      </span>
    );
  }
  return (
    <span className="relative flex size-5 shrink-0" aria-hidden>
      <IconImage icon={icon} size={20} radius={5} onError={onError} />
      {/* The status dot on the icon's corner, cut out of it by a ring of the row's colour. */}
      <span className={cx('absolute -right-[3px] -bottom-[3px] flex rounded-full p-[1.5px]', active ? 'bg-selection' : 'bg-bg')}>
        <span
          data-dot={dot}
          className={cx(
            'block size-[7px] rounded-full',
            dot === 'running' ? 'bg-green-dot' : cx('border-[1.5px]', active ? 'border-white/80' : 'border-fg-3', active ? 'bg-selection' : 'bg-bg'),
          )}
        />
      </span>
    </span>
  );
}
