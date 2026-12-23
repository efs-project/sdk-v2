// SPDX-License-Identifier: MIT
// The languages a place's name is looked for in, and the one it is written in, from a person's locale. Pure.

const TAG = /^[A-Za-z]{2,8}(-[A-Za-z0-9]{1,8})*$/;

/**
 * The `langs` for a name read (topicName, topicNames, displayName), from the reader's locale or locales, such as a
 * browser's `navigator.languages`: each with its shorter forms (`fr-CA` → `fr-ca`, `fr`; RFC 4647's lookup, so a single
 * letter or digit never ends one), in order, each once, and English last when it isn't there already. It never throws:
 * what is no language tag is left out, and with nothing usable the answer is `["en"]`. `und`, the typed form, is never
 * in it: a name read looks for that by itself, after the languages.
 */
export function nameLanguages(locale?: string | readonly string[] | null): string[] {
  const out = new Set<string>();
  for (const given of Array.isArray(locale) ? locale : [locale]) {
    if (typeof given !== "string" || !TAG.test(given)) continue;
    const parts = given.toLowerCase().split("-"); // ASCII only by now: the lowercase is langTag's
    if (parts[0] === "und") continue;
    while (parts.length > 0) {
      out.add(parts.join("-"));
      parts.pop();
      while (parts.length > 1 && parts.at(-1)?.length === 1) parts.pop();
    }
  }
  return [...out.add("en")];
}

/**
 * The language a name somebody types is stored under, from their locale or locales: the first usable one without its
 * region (`en-US` → `en`, `fr-CA` → `fr`), with its script when it names one (`zh-Hant-TW` → `zh-hant`); `en` when
 * none is usable. It is always one of the languages nameLanguages gives for the same locale, so a person finds the
 * name they wrote. It never throws.
 */
export function nameLanguage(locale?: string | readonly string[] | null): string {
  for (const given of Array.isArray(locale) ? locale : [locale]) {
    if (typeof given !== "string" || !TAG.test(given)) continue;
    const parts = given.toLowerCase().split("-");
    if (parts[0] === "und") continue;
    // BCP 47: the script is four letters after the language and its extended languages (three letters each)
    let at = 1;
    while (/^[a-z]{3}$/.test(parts[at] ?? "")) at++;
    return /^[a-z]{4}$/.test(parts[at] ?? "")
      ? parts.slice(0, at + 1).join("-")
      : (parts[0] as string);
  }
  return "en";
}
