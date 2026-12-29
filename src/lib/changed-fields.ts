/** The hidden field that says what the form showed in the field `name`. */
export const shownAs = (name: string) => `${name}Was`;

/**
 * What was changed in a form (a box without a tick counts as empty), or null if nothing was. Somebody else may have changed the
 * other fields since the page was opened, and saving those as well would undo that.
 */
export function changedFields(
  formData: FormData,
  names: readonly string[],
): Record<string, FormDataEntryValue | null> | null {
  const changed = names.filter((name) => {
    const shown = formData.get(shownAs(name));
    return shown === null || (formData.get(name) ?? "") !== shown;
  });
  return changed.length > 0
    ? Object.fromEntries(changed.map((name) => [name, formData.get(name)]))
    : null;
}
