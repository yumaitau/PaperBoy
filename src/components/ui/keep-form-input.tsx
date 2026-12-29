"use client";

import { useSearchParams } from "next/navigation";
import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react";

/** Fired on a `data-keep-input` hidden field, whose component owns the value. */
const RESTORE_INPUT_EVENT = "paperboy:restore-input";

/** For a component that keeps its value in state and mirrors it in a hidden field. */
export function useRestoredInput(onRestore: (value: string) => void): RefObject<HTMLInputElement | null> {
  const field = useRef<HTMLInputElement>(null);
  const latest = useRef(onRestore);
  useEffect(() => {
    latest.current = onRestore;
  });
  useEffect(() => {
    const input = field.current;
    const restore = (event: Event) => latest.current((event as CustomEvent<string>).detail);
    input?.addEventListener(RESTORE_INPUT_EVENT, restore);
    return () => input?.removeEventListener(RESTORE_INPUT_EVENT, restore);
  }, []);
  return field;
}

/**
 * Names one attempt at sending a form. `value` is new with every answer of the server,
 * but a form that comes back keeps the one it was sent with. If only the answer was
 * lost, the server can tell that it has done this already.
 */
export function AttemptKey({ value }: { value: string }) {
  const [sentWith, setSentWith] = useState({ since: value, key: value });
  const field = useRestoredInput((key) => setSentWith({ key, since: value }));
  return (
    <input
      data-keep-input
      name="attempt"
      readOnly
      ref={field}
      type="hidden"
      value={sentWith.since === value ? sentWith.key : value}
    />
  );
}

type Field = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;

const NOT_KEPT = new Set(["button", "checkbox", "file", "image", "password", "reset", "submit"]);

/** Fields worth keeping. Never passwords, and never a tick that gives consent. */
export function keptFields(form: HTMLFormElement): Field[] {
  return [...form.elements].flatMap((element) =>
    (element instanceof HTMLInputElement ||
      element instanceof HTMLSelectElement ||
      element instanceof HTMLTextAreaElement) &&
    element.name !== "" &&
    !NOT_KEPT.has(element.type) &&
    (element.type !== "hidden" || element.hasAttribute("data-keep-input"))
      ? [element]
      : [],
  );
}

/** Whose forms these are. Somebody else may sign in to the same tab. */
const Owner = createContext("");
export function FormOwner({ children, id }: { children: React.ReactNode; id: string }) {
  return <Owner value={id}>{children}</Owner>;
}

/** The form with this id, of whoever is signed in. */
export function useKeptKey(id: string): string {
  return `paperboy:form:${useContext(Owner)}:${id}`;
}

/** Whether the page is back with a form that was refused, or that a sign-in came between. */
export function useFormCameBack(): boolean {
  const search = useSearchParams();
  return search.has("error") || search.has("unsent");
}

/** The form that has been sent and has had no answer yet. */
let unanswered: string | null = null;
export const isFormUnanswered = () => unanswered !== null;

const never = () => () => {};

/** Whether the form with this key was sent and has not been accepted since. */
export function hasKeptInput(key: string): boolean {
  try {
    return sessionStorage.getItem(key) !== null;
  } catch {
    return false;
  }
}

function setValue(field: Field, value: string): void {
  if (field.type === "hidden") {
    field.dispatchEvent(new CustomEvent(RESTORE_INPUT_EVENT, { detail: value }));
    return;
  }
  if (field.type === "radio") {
    if (field.value === value) field.click();
    return;
  }
  if (field.value === value) return;
  // React tracks `value` on the element itself; the prototype's setter is what a
  // keystroke uses, so controlled inputs notice the change too.
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")?.set?.call(field, value);
  field.dispatchEvent(new Event(field.type.startsWith("select") ? "change" : "input", { bubbles: true }));
}

/**
 * Keeps what was typed when the server refuses a form. Put it inside a form whose
 * action redirects back with `?error=`; the page would otherwise return an empty
 * form. The same goes for one that was sent after the session had ended, which it
 * says. `id` must be unique among the forms on the page.
 */
export function KeepFormInput({ id }: { id: string }) {
  const marker = useRef<HTMLSpanElement>(null);
  const refused = useFormCameBack();
  const unsent = useSearchParams().get("unsent");
  const key = useKeptKey(id);
  const kept = useSyncExternalStore(never, () => hasKeptInput(key), () => false);

  useEffect(() => {
    const form = marker.current?.closest("form");
    if (!form) return;
    // An answer can also come as a new page around the form.
    unanswered = null;

    const answered = () => {
      unanswered = null;
    };
    const save = () => {
      unanswered = id;
      const values = keptFields(form)
        .filter((field) => field.type !== "radio" || (field as HTMLInputElement).checked)
        .map((field) => [field.name, field.value]);
      try {
        sessionStorage.setItem(key, JSON.stringify(values));
      } catch {
        // Storage is off or full: the form still works, as it did before.
      }
    };
    const restore = () => {
      let saved: [string, string][];
      try {
        saved = JSON.parse(sessionStorage.getItem(key) ?? "[]");
      } catch {
        return;
      }
      const values = new Map(saved);
      for (const field of keptFields(form)) {
        const value = values.get(field.name);
        if (value !== undefined) setValue(field, value);
      }
    };
    // Wait for the other fields' effects, and for React, which empties a form once
    // its action ends.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const restoreSoon = () => {
      clearTimeout(timer);
      timer = setTimeout(restore);
    };

    form.addEventListener("submit", save);
    // React does this once an answer has come, whatever it is.
    form.addEventListener("reset", answered);
    if (refused) {
      restoreSoon();
      form.addEventListener("reset", restoreSoon);
    } else {
      try {
        sessionStorage.removeItem(key);
      } catch {
        // Nothing was kept.
      }
    }
    return () => {
      clearTimeout(timer);
      form.removeEventListener("submit", save);
      form.removeEventListener("reset", answered);
      form.removeEventListener("reset", restoreSoon);
    };
  }, [id, key, refused]);

  return (
    <>
      <span hidden ref={marker} />
      {unsent && kept ? (
        <p className="form-error" role="alert">
          {unsent === "maybe"
            ? "Something went wrong while this was being sent, so it may have arrived or not. Look for it first. "
            : "You were signed out before this was sent. "}
          What you had typed is back. Tick boxes and files again where there are any
          {unsent === "maybe" ? " if you send it once more." : ", and send it once more."}
        </p>
      ) : null}
    </>
  );
}
