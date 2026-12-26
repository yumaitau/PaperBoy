"use client";

import { useRef } from "react";

/**
 * Now or later. Giving a time chooses "Schedule", and choosing "Send now" takes the
 * time away, so nobody mails everybody at once while a time is on the screen.
 */
export function DeliveryChoice({ timezone }: { timezone: string }) {
  const later = useRef<HTMLInputElement>(null);
  const time = useRef<HTMLInputElement>(null);
  return (
    <fieldset className="field">
      <legend>Delivery</legend>
      <label>
        <input
          defaultChecked
          name="delivery"
          // Not onChange: React misses that when it was unticked for the user below.
          onClick={() => {
            if (time.current) time.current.value = "";
          }}
          type="radio"
          value="now"
        />{" "}
        Send now
      </label>
      <label>
        <input name="delivery" ref={later} type="radio" value="scheduled" /> Schedule
      </label>
      <input
        aria-label={`Scheduled time in ${timezone}`}
        name="scheduledLocal"
        onChange={() => {
          if (later.current) later.current.checked = true;
        }}
        ref={time}
        type="datetime-local"
      />
      <p className="field-help">
        Schedule interpreted as <code>{timezone}</code>.
      </p>
    </fieldset>
  );
}
