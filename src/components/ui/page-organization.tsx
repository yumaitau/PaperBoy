export const PAGE_ORGANIZATION_FIELD = "pageOrganizationId";

/** Put it in every form that makes or changes something without naming a record. */
export function PageOrganization({ id }: { id: string }) {
  return <input name={PAGE_ORGANIZATION_FIELD} type="hidden" value={id} />;
}
