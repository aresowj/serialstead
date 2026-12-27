/**
 * Scheduled dark mode: an `HH:MM`–`HH:MM` window in the device's own local
 * time. While a schedule is set it wins over the stored theme — dark inside
 * the window, light outside — so the evening reader is dark without anybody
 * having to remember to turn it on.
 *
 * Deliberately DOM-free (no `window`, no `localStorage`): the arithmetic is
 * unit-tested in `tests/worker/theme-schedule.test.js` and `prefs.js` /
 * `app.js` only wire the result into the theme.
 */

/** What the schedule starts at when a reader turns it on: dusk to dawn. */
export const DEFAULT_THEME_SCHEDULE = { start: "19:00", end: "07:00" };

const CLOCK = /^(\d{1,2}):(\d{2})$/;

/** `20:05` → minutes since midnight; anything else → null. */
function clockMinutes(value) {
  const match = CLOCK.exec(String(value ?? "").trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return null;
  return hours * 60 + minutes;
}

function pad(value) {
  return String(value).padStart(2, "0");
}

/**
 * Validates a stored schedule and canonicalizes it to `HH:MM`.
 * Anything missing or malformed is "no schedule", never a partial one.
 */
export function normalizeThemeSchedule(raw) {
  if (!raw || typeof raw !== "object") return null;
  const start = clockMinutes(raw.start);
  const end = clockMinutes(raw.end);
  if (start === null || end === null) return null;
  return {
    start: `${pad(Math.floor(start / 60))}:${pad(start % 60)}`,
    end: `${pad(Math.floor(end / 60))}:${pad(end % 60)}`,
  };
}

/**
 * Is `now` inside the window? Start is inclusive, end exclusive, and the
 * window may wrap midnight (`19:00`–`07:00`). A zero-length window
 * (`start === end`) darkens nothing: 24/7 dark is the Dark theme itself, not
 * a schedule.
 */
export function inScheduleWindow(schedule, now = new Date()) {
  const start = clockMinutes(schedule?.start);
  const end = clockMinutes(schedule?.end);
  if (start === null || end === null) return false;
  if (start === end) return false;
  const minutes = now.getHours() * 60 + now.getMinutes();
  return start < end
    ? minutes >= start && minutes < end
    : minutes >= start || minutes < end;
}

/** `dark` inside the window, `light` outside, `null` when no schedule is set. */
export function scheduledTheme(schedule, now = new Date()) {
  const normalized = normalizeThemeSchedule(schedule);
  if (!normalized) return null;
  return inScheduleWindow(normalized, now) ? "dark" : "light";
}
