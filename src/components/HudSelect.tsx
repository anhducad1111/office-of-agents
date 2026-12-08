import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Check, ChevronDown } from 'lucide-react';

export interface HudSelectOption {
  value: string;
  label: string;
  title?: string;
  dividerBefore?: boolean;
  accent?: boolean;
}

interface HudSelectProps {
  value: string;
  options: HudSelectOption[];
  onChange: (value: string) => void;
  icon?: ReactNode;
  ariaLabel: string;
  title?: string;
  disabled?: boolean;
  dropUp?: boolean;
  menuAlign?: 'left' | 'right';
  className?: string;
  mono?: boolean;
}

export function HudSelect({
  value,
  options,
  onChange,
  icon,
  ariaLabel,
  title,
  disabled = false,
  dropUp = false,
  menuAlign = 'left',
  className = '',
  mono = false,
}: HudSelectProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  const selected = options.find((opt) => opt.value === value) ?? options[0];

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
      }
    };
    window.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  return (
    <div
      ref={rootRef}
      className={`hud-select ${open ? 'is-open' : ''} ${dropUp ? 'is-drop-up' : ''} ${menuAlign === 'right' ? 'is-align-right' : ''} ${className}`}
    >
      <button
        type="button"
        className={`hud-select-trigger ${mono ? 'mono' : ''}`}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        title={title ?? selected?.title ?? selected?.label}
        disabled={disabled}
        onClick={() => {
          if (!disabled) setOpen((prev) => !prev);
        }}
      >
        {icon && <span className="hud-select-icon">{icon}</span>}
        <span className="hud-select-value">{selected?.label ?? value}</span>
        <ChevronDown size={12} className="hud-select-chevron" />
      </button>

      {open && (
        <div className="hud-select-menu scroller" role="listbox" aria-label={ariaLabel}>
          {options.map((opt) => {
            const isSelected = opt.value === value;
            return (
              <div key={opt.value}>
                {opt.dividerBefore && <div className="hud-select-divider" />}
                <button
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  title={opt.title ?? opt.label}
                  className={`hud-select-option ${isSelected ? 'is-selected' : ''} ${opt.accent ? 'is-accent' : ''} ${mono ? 'mono' : ''}`}
                  onClick={() => {
                    setOpen(false);
                    onChange(opt.value);
                  }}
                >
                  <span className="hud-select-option-label">{opt.label}</span>
                  {isSelected && <Check size={12} className="hud-select-check" />}
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
