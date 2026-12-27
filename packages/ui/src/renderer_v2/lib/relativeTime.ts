const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const formatterByLocale = new Map<string, Intl.RelativeTimeFormat>();

/** How long ago something was, in the app's language: minutes, hours, days, then the date. */
export const formatRelativeTime = (
  timestamp: number,
  locale: string,
  now = Date.now(),
): string => {
  const age = Math.max(0, now - timestamp);
  if (age >= 7 * DAY) return new Date(timestamp).toLocaleDateString(locale);
  let formatter = formatterByLocale.get(locale);
  if (!formatter) {
    formatter = new Intl.RelativeTimeFormat(locale, {
      numeric: "auto",
      style: "narrow",
    });
    formatterByLocale.set(locale, formatter);
  }
  if (age < MINUTE) return formatter.format(0, "second");
  if (age < HOUR) return formatter.format(-Math.floor(age / MINUTE), "minute");
  if (age < DAY) return formatter.format(-Math.floor(age / HOUR), "hour");
  return formatter.format(-Math.floor(age / DAY), "day");
};
