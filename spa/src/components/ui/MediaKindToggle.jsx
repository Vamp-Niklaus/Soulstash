const OPTIONS = [
  { id: 'movie', label: 'Movie' },
  { id: 'series', label: 'Series' },
  { id: 'all', label: 'All' }
];

export function MediaKindToggle({ value, onChange }) {
  return (
    <div className="flex shrink-0 items-center gap-1" role="group" aria-label="Movies or series">
      {OPTIONS.map((option) => {
        const active = value === option.id;
        return (
          <button
            key={option.id}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(option.id)}
            className={`rounded-full px-3 py-1 text-xs font-semibold sm:text-sm ${
              active ? 'bg-white text-black' : 'text-white/50 hover:text-white'
            }`}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}
