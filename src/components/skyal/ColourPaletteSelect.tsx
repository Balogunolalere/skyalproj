'use client';

import { useEffect, useRef, useState } from 'react';
import { cloudinaryImage } from '@/lib/images';
import type { OptionChoice } from '@/lib/order';

/**
 * A colour dropdown that shows the material swatch WITH the colour name.
 *
 * A native <select> cannot render images, so the admin's colour swatches never
 * reached the customer. The value contract is unchanged: the parent receives
 * the plain `choice.value` string.
 */

const COLOUR_HEX: Record<string, string> = {
  black: '#171717',
  blue: '#1d4ed8',
  brown: '#7a4a2f',
  gold: '#c9a227',
  green: '#15803d',
  lilac: '#c4a7e7',
  orange: '#f97316',
  peach: '#ffcba4',
  pink: '#ec4899',
  purple: '#7e22ce',
  red: '#dc2626',
  'rose gold': '#b76e79',
  silver: '#c0c0c0',
  white: '#ffffff',
  wine: '#722f37',
  yellow: '#facc15',
  cream: '#f5f0dc',
  'cyan blue': '#22d3ee',
  'dark green': '#14532d',
  'emerald green': '#10b981',
  'fuchsia pink': '#d946ef',
  lemon: '#fde047',
  'light blue': '#93c5fd',
  'light green': '#86efac',
  'light pink': '#fbcfe8',
  'light yellow': '#fef9c3',
  'neon pink': '#ff4fa3',
  'rose pink': '#f472b6',
  'royal blue': '#1e40af',
  'teal blue': '#0f766e',
  'light orange': '#fdba74',
};

function colourFor(name: string): string {
  return COLOUR_HEX[name.trim().toLowerCase()] ?? '#d9d9d9';
}

/**
 * The palette now carries every material folder, and the colour's name ends in
 * its material ("Lemon Cardboard", "Gold Glitter"). The storefront divides the
 * picker by that word so 48 swatches stay navigable.
 */
const MATERIAL_GROUPS = ['Acrylic', 'Cardboard', 'Glitter'] as const;

function materialOf(value: string): string | null {
  const words = value.trim().toLowerCase().split(/\s+/);
  for (let i = words.length - 1; i >= 0; i -= 1) {
    const hit = MATERIAL_GROUPS.find((material) => material.toLowerCase() === words[i]);
    if (hit) return hit;
  }
  return null;
}

function groupChoices(choices: OptionChoice[]) {
  const groups: { label: string; items: OptionChoice[] }[] = [];
  for (const material of MATERIAL_GROUPS) {
    const items = choices.filter((choice) => materialOf(choice.value) === material);
    if (items.length > 0) groups.push({ label: material, items });
  }
  const other = choices.filter((choice) => materialOf(choice.value) === null);
  if (other.length > 0) groups.push({ label: 'Other', items: other });
  return groups;
}

function Swatch({ choice }: { choice: OptionChoice }) {
  if (choice.image) {
    return (
      /* eslint-disable-next-line @next/next/no-img-element -- swatches are admin-hosted Cloudinary URLs; next/image remotePatterns cannot enumerate them */
      <img
        src={cloudinaryImage(choice.image, 80)}
        alt=""
        loading="lazy"
        decoding="async"
        className="h-8 w-8 shrink-0 border border-hairline object-cover"
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      className="h-8 w-8 shrink-0 border border-hairline"
      style={{ backgroundColor: colourFor(choice.value) }}
    />
  );
}

export function ColourPaletteSelect({
  id,
  value,
  choices,
  onChange,
  placeholder = 'Select…',
  invalid = false,
  ariaLabel,
}: {
  id?: string;
  value: string;
  choices: OptionChoice[];
  onChange: (value: string) => void;
  placeholder?: string;
  invalid?: boolean;
  ariaLabel: string;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const selected = choices.find((choice) => choice.value === value) ?? null;

  useEffect(() => {
    if (!open) return;
    const closeOnOutside = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', closeOnOutside);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('mousedown', closeOnOutside);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [open]);

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        id={id}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel}
        onClick={() => setOpen((current) => !current)}
        className={`mt-2 flex w-full items-center justify-between gap-3 border bg-bone px-4 py-3 text-sm text-ink outline-none focus:border-laser ${
          invalid ? 'border-oxblood' : 'border-hairline'
        }`}
      >
        <span className="flex min-w-0 items-center gap-3">
          {selected ? (
            <Swatch choice={selected} />
          ) : (
            <span aria-hidden="true" className="h-8 w-8 shrink-0 border border-hairline bg-vellum" />
          )}
          <span className={`truncate ${selected ? 'text-ink' : 'text-thread'}`}>
            {selected?.value ?? placeholder}
          </span>
        </span>
        <svg
          aria-hidden="true"
          viewBox="0 0 20 20"
          className={`h-4 w-4 shrink-0 text-thread transition-transform ${open ? 'rotate-180' : ''}`}
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="m5 7 5 5 5-5" />
        </svg>
      </button>

      {open && (
        <div
          role="listbox"
          aria-label={ariaLabel}
          className="absolute z-40 mt-1 max-h-[70vh] w-full overflow-y-auto overscroll-contain border border-hairline bg-bone p-2 shadow-lg"
        >
          <div className="space-y-2">
            <div className="grid grid-cols-5 gap-1.5 sm:grid-cols-7 sm:gap-2">
              <button
                type="button"
                role="option"
                aria-selected={!value}
                onClick={() => {
                  onChange('');
                  setOpen(false);
                }}
                className={`flex aspect-square flex-col items-center justify-center gap-1.5 border p-1.5 text-center text-[10px] transition-colors ${
                  !value
                    ? 'border-laser bg-vellum text-ink'
                    : 'border-hairline bg-bone text-thread hover:border-ink/40'
                }`}
              >
                <span aria-hidden="true" className="h-8 w-8 shrink-0 border border-hairline bg-vellum" />
                <span className="w-full truncate leading-tight">{placeholder}</span>
              </button>
            </div>
            {groupChoices(choices).map((group) => (
              <div key={group.label}>
                <p className="px-0.5 pb-1 font-mono text-[9px] uppercase tracking-[0.15em] text-thread">
                  {group.label}
                </p>
                <div className="grid grid-cols-5 gap-1.5 sm:grid-cols-7 sm:gap-2">
                  {group.items.map((choice) => {
                    const isSelected = choice.value === value;
                    return (
                      <button
                        key={choice.value}
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        title={choice.value}
                        onClick={() => {
                          onChange(choice.value);
                          setOpen(false);
                        }}
                        className={`flex aspect-square flex-col items-center justify-center gap-1.5 border p-1.5 text-center text-[10px] transition-colors ${
                          isSelected
                            ? 'border-laser bg-vellum text-ink'
                            : 'border-hairline bg-bone text-ink/80 hover:border-ink/40'
                        }`}
                      >
                        <Swatch choice={choice} />
                        <span className="w-full truncate leading-tight">{choice.value}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
