import Link from "next/link";

/** Previous and next links for a long table. Shows nothing for a single page. */
export function Pager({
  href,
  label,
  page,
  totalPages,
}: {
  href: (page: number) => string;
  label: string;
  page: number;
  totalPages: number;
}) {
  if (totalPages <= 1) return null;
  return (
    <nav aria-label={label} className="pager">
      {page > 1 ? <Link href={href(page - 1)}>Previous</Link> : <span>Previous</span>}
      <span>
        Page {page} of {totalPages}
      </span>
      {page < totalPages ? <Link href={href(page + 1)}>Next</Link> : <span>Next</span>}
    </nav>
  );
}
