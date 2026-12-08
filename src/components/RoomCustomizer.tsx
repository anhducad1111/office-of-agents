import React from 'react';
import { Lightbulb, Palette, RotateCcw, Sun, X } from 'lucide-react';
import {
  DEFAULT_ROOM_THEME,
  LIGHT_PRESETS,
  ROOM_COLOR_PRESETS,
  type RoomThemeConfig,
} from '../scene/roomTheme';

interface RoomCustomizerProps {
  open: boolean;
  theme: RoomThemeConfig;
  onChange: (next: RoomThemeConfig) => void;
  onClose: () => void;
}

const LIGHT_TINT_SWATCHES = [
  { label: 'Daylight', color: '#fffaf0' },
  { label: 'Warm Amber', color: '#ffcf96' },
  { label: 'Soft Rose', color: '#ffd6e7' },
  { label: 'Cool Sky', color: '#dbeafe' },
  { label: 'Mint', color: '#ccfbf1' },
];

const SCONCE_SWATCHES = [
  { label: 'Warm Bulb', color: '#ffd28a' },
  { label: 'Soft White', color: '#fff3d6' },
  { label: 'Sunset', color: '#ff9e64' },
  { label: 'Teal', color: '#5eead4' },
  { label: 'Lavender', color: '#c4b5fd' },
];

export const RoomCustomizer: React.FC<RoomCustomizerProps> = ({
  open,
  theme,
  onChange,
  onClose,
}) => {
  if (!open) return null;

  const safeTheme: RoomThemeConfig = {
    ...DEFAULT_ROOM_THEME,
    ...theme,
    wallColor: theme?.wallColor || DEFAULT_ROOM_THEME.wallColor,
    floorColor: theme?.floorColor || DEFAULT_ROOM_THEME.floorColor,
    trimColor: theme?.trimColor || DEFAULT_ROOM_THEME.trimColor,
    sofaColor: theme?.sofaColor || DEFAULT_ROOM_THEME.sofaColor,
    backdropColor: theme?.backdropColor || DEFAULT_ROOM_THEME.backdropColor,
    lightColor: theme?.lightColor || DEFAULT_ROOM_THEME.lightColor,
    sconceColor: theme?.sconceColor || DEFAULT_ROOM_THEME.sconceColor,
    ambientIntensity: Number.isFinite(theme?.ambientIntensity)
      ? theme.ambientIntensity
      : DEFAULT_ROOM_THEME.ambientIntensity,
    sunIntensity: Number.isFinite(theme?.sunIntensity)
      ? theme.sunIntensity
      : DEFAULT_ROOM_THEME.sunIntensity,
    sconceIntensity: Number.isFinite(theme?.sconceIntensity)
      ? theme.sconceIntensity
      : DEFAULT_ROOM_THEME.sconceIntensity,
  };

  const patch = (partial: Partial<RoomThemeConfig>) => {
    onChange({ ...safeTheme, ...partial });
  };

  return (
    <aside className="customizer-drawer" aria-label="Customize Room Color and Lighting">
      <div className="customizer-head">
        <div className="customizer-title">
          <Palette size={15} />
          <strong>Room &amp; Lighting</strong>
        </div>
        <div className="customizer-head-actions">
          <button
            type="button"
            className="icon-btn"
            title="Reset room theme to default"
            aria-label="Reset room theme"
            onClick={() => onChange(DEFAULT_ROOM_THEME)}
          >
            <RotateCcw size={13} />
          </button>
          <button
            type="button"
            className="icon-btn"
            aria-label="Close customizer"
            onClick={onClose}
          >
            <X size={15} />
          </button>
        </div>
      </div>

      <div className="customizer-body scroller">
        {/* 1. Room Color Palettes */}
        <section className="customizer-section">
          <div className="customizer-sec-head">
            <Palette size={13} />
            <span>Room Color Palette</span>
          </div>
          <div className="theme-preset-grid">
            {ROOM_COLOR_PRESETS.map((p) => {
              const active = safeTheme.presetId === p.id;
              return (
                <button
                  key={p.id}
                  type="button"
                  className={`theme-preset-btn ${active ? 'is-active' : ''}`}
                  onClick={() =>
                    patch({
                      presetId: p.id,
                      wallColor: p.wallColor,
                      floorColor: p.floorColor,
                      trimColor: p.trimColor,
                      backdropColor: p.backdropColor,
                      sofaColor: p.sofaColor,
                    })
                  }
                >
                  <span className="preset-swatches">
                    <i style={{ background: p.wallColor }} />
                    <i style={{ background: p.floorColor }} />
                    <i style={{ background: p.sofaColor }} />
                  </span>
                  <span>{p.label}</span>
                </button>
              );
            })}
          </div>

          <div className="color-picker-grid">
            <label className="color-picker-item">
              <span>Walls</span>
              <input
                type="color"
                value={safeTheme.wallColor}
                onChange={(e) => patch({ presetId: 'custom', wallColor: e.target.value })}
              />
            </label>
            <label className="color-picker-item">
              <span>Floor</span>
              <input
                type="color"
                value={safeTheme.floorColor}
                onChange={(e) => patch({ presetId: 'custom', floorColor: e.target.value })}
              />
            </label>
            <label className="color-picker-item">
              <span>Trim</span>
              <input
                type="color"
                value={safeTheme.trimColor}
                onChange={(e) => patch({ presetId: 'custom', trimColor: e.target.value })}
              />
            </label>
            <label className="color-picker-item">
              <span>Sofas</span>
              <input
                type="color"
                value={safeTheme.sofaColor}
                onChange={(e) => patch({ presetId: 'custom', sofaColor: e.target.value })}
              />
            </label>
            <label className="color-picker-item">
              <span>Backdrop</span>
              <input
                type="color"
                value={safeTheme.backdropColor}
                onChange={(e) => patch({ presetId: 'custom', backdropColor: e.target.value })}
              />
            </label>
          </div>
        </section>

        {/* 2. Lighting Mood & Sliders */}
        <section className="customizer-section">
          <div className="customizer-sec-head">
            <Sun size={13} />
            <span>Lighting &amp; Atmosphere</span>
          </div>
          <div className="light-preset-row">
            {LIGHT_PRESETS.map((lp) => (
              <button
                key={lp.id}
                type="button"
                className={`chip ${safeTheme.lightPresetId === lp.id ? 'is-selected' : ''}`}
                onClick={() =>
                  patch({
                    lightPresetId: lp.id,
                    ambientIntensity: lp.ambientIntensity,
                    sunIntensity: lp.sunIntensity,
                    lightColor: lp.lightColor,
                    sunPosition: lp.sunPosition,
                    wallSconcesOn: lp.wallSconcesOn,
                    sconceColor: lp.sconceColor,
                    sconceIntensity: lp.sconceIntensity,
                  })
                }
              >
                {lp.label}
              </button>
            ))}
          </div>

          <label className="slider-field">
            <div className="slider-label-row">
              <span>Ambient Brightness</span>
              <span className="mono">{Math.round(safeTheme.ambientIntensity * 100)}%</span>
            </div>
            <input
              type="range"
              min={0.2}
              max={1.5}
              step={0.05}
              value={safeTheme.ambientIntensity}
              onChange={(e) =>
                patch({ lightPresetId: 'custom', ambientIntensity: Number(e.target.value) })
              }
            />
          </label>

          <label className="slider-field">
            <div className="slider-label-row">
              <span>Sunlight / Key Power</span>
              <span className="mono">{Math.round(safeTheme.sunIntensity * 100)}%</span>
            </div>
            <input
              type="range"
              min={0.15}
              max={2.0}
              step={0.05}
              value={safeTheme.sunIntensity}
              onChange={(e) =>
                patch({ lightPresetId: 'custom', sunIntensity: Number(e.target.value) })
              }
            />
          </label>

          <div className="swatch-row-field">
            <span>Light Tint</span>
            <div className="swatch-dot-row">
              {LIGHT_TINT_SWATCHES.map((s) => (
                <button
                  key={s.color}
                  type="button"
                  title={s.label}
                  className={`swatch-dot ${safeTheme.lightColor.toLowerCase() === s.color ? 'is-active' : ''}`}
                  style={{ background: s.color }}
                  onClick={() => patch({ lightPresetId: 'custom', lightColor: s.color })}
                />
              ))}
              <input
                type="color"
                aria-label="Custom light tint"
                value={safeTheme.lightColor}
                onChange={(e) => patch({ lightPresetId: 'custom', lightColor: e.target.value })}
              />
            </div>
          </div>

          {/* Wall Sconces & Accent Cove Lights */}
          <div className="sconce-control-box">
            <label className="checkbox-inline">
              <input
                type="checkbox"
                checked={safeTheme.wallSconcesOn}
                onChange={(e) => patch({ wallSconcesOn: e.target.checked })}
              />
              <Lightbulb size={13} />
              <span>Wall Sconces &amp; Cove Accent Lights</span>
            </label>

            {safeTheme.wallSconcesOn && (
              <>
                <div className="swatch-row-field">
                  <span>Sconce Glow</span>
                  <div className="swatch-dot-row">
                    {SCONCE_SWATCHES.map((s) => (
                      <button
                        key={s.color}
                        type="button"
                        title={s.label}
                        className={`swatch-dot ${safeTheme.sconceColor.toLowerCase() === s.color ? 'is-active' : ''}`}
                        style={{ background: s.color }}
                        onClick={() => patch({ sconceColor: s.color })}
                      />
                    ))}
                    <input
                      type="color"
                      aria-label="Custom sconce color"
                      value={safeTheme.sconceColor}
                      onChange={(e) => patch({ sconceColor: e.target.value })}
                    />
                  </div>
                </div>
                <label className="slider-field">
                  <div className="slider-label-row">
                    <span>Sconce Glow Power</span>
                    <span className="mono">{Math.round(safeTheme.sconceIntensity * 100)}%</span>
                  </div>
                  <input
                    type="range"
                    min={0.1}
                    max={2.0}
                    step={0.05}
                    value={safeTheme.sconceIntensity}
                    onChange={(e) => patch({ sconceIntensity: Number(e.target.value) })}
                  />
                </label>
              </>
            )}
          </div>
        </section>
      </div>
    </aside>
  );
};
