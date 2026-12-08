import React from 'react';
import { Pencil, PencilOff, Zap } from 'lucide-react';

interface EditAccessToggleProps {
  allowed: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  /** Short label variant for tight toolbars */
  compact?: boolean;
  scope?: string;
}

/** Per-session switch: lets an agent edit files without a permission prompt. */
export const EditAccessToggle: React.FC<EditAccessToggleProps> = ({
  allowed,
  onChange,
  disabled,
  compact,
  scope = 'this session',
}) => (
  <button
    type="button"
    role="switch"
    aria-checked={allowed}
    disabled={disabled}
    className={`edit-access-toggle ${allowed ? 'is-on' : 'is-off'}`}
    title={
      allowed
        ? `Edits allowed for ${scope} — click to make it read-only`
        : `Read-only for ${scope} — click to allow file edits`
    }
    onClick={() => onChange(!allowed)}
  >
    {allowed ? <Pencil size={12} /> : <PencilOff size={12} />}
    <span>{compact ? (allowed ? 'Edits' : 'Read-only') : allowed ? 'Edits allowed' : 'Read-only'}</span>
    <span className="edit-access-track" aria-hidden="true">
      <span className="edit-access-thumb" />
    </span>
  </button>
);

/** Per-session switch: Claude auto mode — also runs commands (type-check, tests) without prompts. */
export const AutoModeToggle: React.FC<Omit<EditAccessToggleProps, 'compact'>> = ({
  allowed,
  onChange,
  disabled,
  scope = 'this session',
}) => (
  <button
    type="button"
    role="switch"
    aria-checked={allowed}
    disabled={disabled}
    className={`edit-access-toggle ${allowed ? 'is-on' : 'is-off'}`}
    title={
      allowed
        ? `Auto mode on for ${scope} — commands and edits run without prompts (click to turn off)`
        : `Auto mode off for ${scope} — commands like tsc/tests need approval (click to turn on; also enables edits)`
    }
    onClick={() => onChange(!allowed)}
  >
    <Zap size={12} />
    <span>Auto</span>
    <span className="edit-access-track" aria-hidden="true">
      <span className="edit-access-thumb" />
    </span>
  </button>
);
