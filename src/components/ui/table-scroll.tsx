/**
 * Horizontally scrollable wrapper for wide tables. It is focusable so keyboard
 * users can scroll to columns that do not fit, and named so that focus stop
 * announces what it contains.
 */
export function TableScroll({
  children,
  label,
}: {
  children: React.ReactNode;
  label: string;
}) {
  return (
    <div aria-label={label} className="table-scroll" role="region" tabIndex={0}>
      {children}
    </div>
  );
}
