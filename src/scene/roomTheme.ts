export type WallArtId =
  | 'einstein'
  | 'this_is_fine'
  | 'doge'
  | 'mona_lisa'
  | 'steve_jobs'
  | 'nyan_cat'
  | 'bauhaus';

export interface WallGallerySlots {
  meetingWall: WallArtId;
  gmBackWall: WallArtId;
  deskWallTop: WallArtId;
  deskWallBottom: WallArtId;
  loungeWall: WallArtId;
}

export interface RoomThemeConfig {
  presetId: string;
  lightPresetId: string;
  wallColor: string;
  floorColor: string;
  trimColor: string;
  backdropColor: string;
  sofaColor: string;
  ambientIntensity: number;
  sunIntensity: number;
  lightColor: string;
  sunPosition: [number, number, number];
  wallSconcesOn: boolean;
  sconceColor: string;
  sconceIntensity: number;
  gallery: WallGallerySlots;
}

export interface RoomColorPreset {
  id: string;
  label: string;
  wallColor: string;
  floorColor: string;
  trimColor: string;
  backdropColor: string;
  sofaColor: string;
}

export interface LightPreset {
  id: string;
  label: string;
  ambientIntensity: number;
  sunIntensity: number;
  lightColor: string;
  sunPosition: [number, number, number];
  wallSconcesOn: boolean;
  sconceColor: string;
  sconceIntensity: number;
}

export const ROOM_COLOR_PRESETS: RoomColorPreset[] = [
  {
    id: 'obsidian-loft',
    label: 'Obsidian Loft',
    wallColor: '#1f2636',
    floorColor: '#2d3444',
    trimColor: '#111622',
    backdropColor: '#090d16',
    sofaColor: '#2d5a5e',
  },
  {
    id: 'midnight-slate',
    label: 'Midnight Slate',
    wallColor: '#2a3142',
    floorColor: '#3c4354',
    trimColor: '#161b26',
    backdropColor: '#0b0f19',
    sofaColor: '#4c5b8a',
  },
  {
    id: 'daylight-studio',
    label: 'Warm Studio',
    wallColor: '#cfd3da',
    floorColor: '#e6dfd0',
    trimColor: '#272c36',
    backdropColor: '#0f131b',
    sofaColor: '#476b69',
  },
  {
    id: 'nordic-sage',
    label: 'Nordic Sage',
    wallColor: '#c4d1c8',
    floorColor: '#e4e0d4',
    trimColor: '#283631',
    backdropColor: '#101614',
    sofaColor: '#507268',
  },
  {
    id: 'terracotta-loft',
    label: 'Warm Loft',
    wallColor: '#dec8b8',
    floorColor: '#e9dcc9',
    trimColor: '#3b2c24',
    backdropColor: '#16110f',
    sofaColor: '#b3664d',
  },
  {
    id: 'cobalt-atelier',
    label: 'Cobalt NOC',
    wallColor: '#24304a',
    floorColor: '#313a4f',
    trimColor: '#131929',
    backdropColor: '#090d18',
    sofaColor: '#3f6e99',
  },
];

export const LIGHT_PRESETS: LightPreset[] = [
  {
    id: 'daylight',
    label: 'Daylight',
    ambientIntensity: 0.95,
    sunIntensity: 1.15,
    lightColor: '#fffaf0',
    sunPosition: [14, 24, 16],
    wallSconcesOn: true,
    sconceColor: '#fff3d6',
    sconceIntensity: 0.35,
  },
  {
    id: 'golden-sunset',
    label: 'Golden Hour',
    ambientIntensity: 0.72,
    sunIntensity: 1.35,
    lightColor: '#ffcf96',
    sunPosition: [22, 13, 18],
    wallSconcesOn: true,
    sconceColor: '#ffba73',
    sconceIntensity: 0.85,
  },
  {
    id: 'cozy-night',
    label: 'Cozy Night',
    ambientIntensity: 0.38,
    sunIntensity: 0.45,
    lightColor: '#b9ccff',
    sunPosition: [-12, 18, -10],
    wallSconcesOn: true,
    sconceColor: '#ffd28a',
    sconceIntensity: 1.45,
  },
  {
    id: 'crisp-focus',
    label: 'Crisp Focus',
    ambientIntensity: 1.05,
    sunIntensity: 1.25,
    lightColor: '#eaf3ff',
    sunPosition: [10, 26, 12],
    wallSconcesOn: true,
    sconceColor: '#bfe3ff',
    sconceIntensity: 0.55,
  },
];

export const GALLERY_PACKS: Array<{ id: string; label: string; slots: WallGallerySlots }> = [
  {
    id: 'mix',
    label: 'Memes + Icons',
    slots: {
      meetingWall: 'einstein',
      gmBackWall: 'mona_lisa',
      deskWallTop: 'this_is_fine',
      deskWallBottom: 'doge',
      loungeWall: 'nyan_cat',
    },
  },
  {
    id: 'memes',
    label: 'All Memes',
    slots: {
      meetingWall: 'this_is_fine',
      gmBackWall: 'doge',
      deskWallTop: 'nyan_cat',
      deskWallBottom: 'this_is_fine',
      loungeWall: 'doge',
    },
  },
  {
    id: 'icons',
    label: 'Famous Icons',
    slots: {
      meetingWall: 'einstein',
      gmBackWall: 'steve_jobs',
      deskWallTop: 'mona_lisa',
      deskWallBottom: 'einstein',
      loungeWall: 'steve_jobs',
    },
  },
  {
    id: 'minimal',
    label: 'Clean Studio',
    slots: {
      meetingWall: 'bauhaus',
      gmBackWall: 'steve_jobs',
      deskWallTop: 'bauhaus',
      deskWallBottom: 'einstein',
      loungeWall: 'bauhaus',
    },
  },
];

export const DEFAULT_ROOM_THEME: RoomThemeConfig = {
  presetId: 'obsidian-loft',
  lightPresetId: 'crisp-focus',
  ...ROOM_COLOR_PRESETS[0],
  ...LIGHT_PRESETS[3],
  gallery: { ...GALLERY_PACKS[3].slots },
};

const STORAGE_KEY = 'office-of-agents-theme-v1';

export function loadRoomTheme(): RoomThemeConfig {
  if (typeof window === 'undefined') return DEFAULT_ROOM_THEME;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_ROOM_THEME;
    const parsed = JSON.parse(raw) as Partial<RoomThemeConfig>;
    return {
      ...DEFAULT_ROOM_THEME,
      ...parsed,
      gallery: {
        ...DEFAULT_ROOM_THEME.gallery,
        ...(parsed.gallery || {}),
      },
    };
  } catch {
    return DEFAULT_ROOM_THEME;
  }
}

export function saveRoomTheme(theme: RoomThemeConfig): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(theme));
  } catch {
    // ignore storage errors
  }
}

/**
 * Shift a hex color's lightness slightly (delta in -1..1) so carpets, rugs, and
 * interior wall faces harmonize automatically with any custom wall/floor color.
 */
export function shadeHex(hex: string, delta: number): string {
  const clean = hex.replace('#', '');
  if (clean.length !== 6) return hex;
  const num = parseInt(clean, 16);
  const clamp = (v: number) => Math.max(0, Math.min(255, Math.round(v)));
  const r = clamp(((num >> 16) & 255) + delta * 255);
  const g = clamp(((num >> 8) & 255) + delta * 255);
  const b = clamp((num & 255) + delta * 255);
  return `#${((1 << 24) | (r << 16) | (g << 8) | b).toString(16).slice(1)}`;
}
