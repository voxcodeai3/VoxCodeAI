/**
 * Lightweight hover/focus label reveal for icon-only controls.
 * Wraps a button (or any inline element) and shows a styled tooltip.
 *
 * Props:
 *   label     - text to reveal (nothing renders if falsy)
 *   side      - 'top' | 'bottom' | 'left' | 'right' (default: 'bottom')
 *   align     - 'start' | 'center' | 'end' (for top/bottom tooltips)
 *   className - classes for the wrapper; defaults to 'relative'
 */
const SIDE_CLASSES = {
  top: "bottom-full mb-2",
  bottom: "top-full mt-2",
  left: "right-full top-1/2 mr-2 -translate-y-1/2",
  right: "left-full top-1/2 ml-2 -translate-y-1/2",
};

export default function Tooltip({
  label,
  children,
  side = "bottom",
  align = "center",
  className = "relative",
}) {
  if (!label) return children;

  const position = SIDE_CLASSES[side] || SIDE_CLASSES.bottom;
  const alignment =
    side === "left" || side === "right"
      ? ""
      : align === "start"
        ? "left-0"
        : align === "end"
          ? "right-0"
          : "left-1/2 -translate-x-1/2";

  return (
    <span className={`group/tooltip inline-flex ${className}`}>
      {children}
      <span
        role="tooltip"
        className={`pointer-events-none absolute z-[100] scale-95 whitespace-nowrap rounded-md border border-cyan-400/25 bg-[#040a14]/95 px-2 py-1 text-[10px] font-medium tracking-wide text-cyan-100/90 opacity-0 shadow-[0_8px_24px_rgba(0,0,0,0.55)] backdrop-blur-md transition-all duration-150 ease-out group-hover/tooltip:scale-100 group-hover/tooltip:opacity-100 group-focus-within/tooltip:scale-100 group-focus-within/tooltip:opacity-100 ${position} ${alignment}`}
      >
        {label}
      </span>
    </span>
  );
}
