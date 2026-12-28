"use client";

import { useSearchParams } from "next/navigation";
import { useEffect, useRef } from "react";
import { hasKeptInput, keptFields } from "@/components/ui/keep-form-input";

const written = (form: HTMLFormElement) =>
  JSON.stringify(
    keptFields(form)
      .filter((field) => field.type !== "radio" || (field as HTMLInputElement).checked)
      .map((field) => [field.name, field.value]),
  );

/**
 * Asks before a link, another button, or a closed tab throws away what was typed. Put it inside a
 * form that takes a while to fill in, after a `KeepFormInput` with the same `id`.
 */
export function WarnUnsaved({ id }: { id: string }) {
  const marker = useRef<HTMLSpanElement>(null);
  const refused = useSearchParams().has("error");

  useEffect(() => {
    const form = marker.current?.closest("form");
    if (!form) return;
    // Looked at when somebody first touches the form, by which time editors that
    // load late have settled. What a refused form gives back is not saved yet.
    let saved: string | null;
    const start = () => {
      saved = refused && hasKeptInput(id) ? "" : null;
    };
    start();
    const begin = () => {
      saved ??= written(form);
    };
    const submitted = () => {
      saved = written(form);
    };
    const unsaved = () => saved !== null && saved !== written(form);
    const closing = (event: BeforeUnloadEvent) => {
      if (unsaved()) event.preventDefault();
    };
    const mayLeave = (event: Event) => {
      if (window.confirm("Leave without saving? What you have typed here will be lost.")) {
        saved = written(form);
      } else {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    const leaving = (event: MouseEvent) => {
      const link = event.target instanceof Element ? event.target.closest("a[href]") : null;
      if (
        !(link instanceof HTMLAnchorElement) ||
        (link.target && link.target !== "_self") ||
        event.button !== 0 ||
        event.metaKey || event.ctrlKey || event.shiftKey || event.altKey ||
        !unsaved()
      ) {
        return;
      }
      const to = new URL(link.href, location.href);
      const stays = to.pathname === location.pathname && to.search === location.search && to.hash !== "";
      // Another site unloads the page, which asks by itself.
      if (stays || to.origin !== location.origin) return;
      mayLeave(event);
    };
    const otherForm = (event: SubmitEvent) => {
      if (event.target !== form && unsaved()) mayLeave(event);
    };

    for (const type of ["pointerdown", "keydown", "focusin"]) form.addEventListener(type, begin, true);
    form.addEventListener("submit", submitted);
    // React does this once the server has answered: with what it stored, which can
    // differ from what was typed, or with a second refusal.
    form.addEventListener("reset", start);
    document.addEventListener("click", leaving, true);
    document.addEventListener("submit", otherForm, true);
    window.addEventListener("beforeunload", closing);
    return () => {
      for (const type of ["pointerdown", "keydown", "focusin"]) form.removeEventListener(type, begin, true);
      form.removeEventListener("submit", submitted);
      form.removeEventListener("reset", start);
      document.removeEventListener("click", leaving, true);
      document.removeEventListener("submit", otherForm, true);
      window.removeEventListener("beforeunload", closing);
    };
  }, [id, refused]);

  return <span hidden ref={marker} />;
}
