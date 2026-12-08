import React from 'react';

export const BrandMark: React.FC<{ size?: number }> = ({ size = 24 }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 64 64"
    fill="none"
    aria-hidden="true"
    className="brand-mark-svg"
  >
    <rect x="2" y="2" width="60" height="60" rx="14" fill="#0F172A" />
    <rect x="2" y="2" width="60" height="60" rx="14" stroke="#334155" strokeWidth="2.5" />
    <polygon
      points="32,11 50,21.5 50,42.5 32,53 14,42.5 14,21.5"
      fill="#1E293B"
      stroke="#38BDF8"
      strokeWidth="2.2"
      strokeLinejoin="round"
    />
    <line x1="32" y1="32" x2="32" y2="14" stroke="#475569" strokeWidth="2" />
    <line x1="32" y1="32" x2="47" y2="41" stroke="#475569" strokeWidth="2" />
    <line x1="32" y1="32" x2="17" y2="41" stroke="#475569" strokeWidth="2" />
    <circle cx="32" cy="14" r="3.5" fill="#38BDF8" />
    <circle cx="47" cy="41" r="3.5" fill="#D97757" />
    <circle cx="17" cy="41" r="3.5" fill="#22C55E" />
    <circle cx="32" cy="32" r="5.5" fill="#22C55E" stroke="#0F172A" strokeWidth="2" />
  </svg>
);
