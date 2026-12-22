/**
 * What a team's channel may be named, and the `#channel` reference rules, shared by the server (`parseChannelNames`),
 * the apps' renderer (`@agenteschat/client/lib/channel-refs`) and both composers, so what one suggests the others
 * recognise.
 */

/**
 * Not a letter of another script: ASCII, accented and phonetic Latin, the accents themselves and full-width forms.
 * Latin names stay ASCII ("Ação" → `acao`). Ranges, as the phone's engine may not know `\p{Script=Latin}`.
 */
const LATIN =
  "\\u0000-\\u036f\\u1d00-\\u1dbf\\u1e00-\\u1eff\\u2c60-\\u2c7f\\ua720-\\ua7ff\\uab30-\\uab6f\\uff00-\\uff5e";
/** A letter, vowel sign or digit of any other script (마케팅, 営業, маркетинг, विपणन). */
const OTHER = `(?![${LATIN}])[\\p{L}\\p{M}\\p{Nd}]`;
const OTHER_LETTER = `(?![${LATIN}])\\p{L}`;

/** A team's channel name: lower-case a-z and letters of any other script, digits, - or _, at most 80. */
export const CHANNEL_NAME = new RegExp(`^(?:[a-z0-9]|${OTHER})(?:[a-z0-9_-]|${OTHER}){0,79}$`, "u");

/** Whether a name holds a letter: one of digits only never links (`CHANNEL_REF`). */
export const hasChannelLetter = (name: string) => HAS_LETTER.test(name);
const HAS_LETTER = new RegExp(`[a-zA-Z]|${OTHER_LETTER}`, "u");

/** What people type → a team's channel name ("Marketing Brasil" → "marketing-brasil", "마케팅 회의" → "마케팅-회의"). */
export const toChannelName = (value: string) => {
  const name = value
    .replace(/[\uff01-\uff5e]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .toLowerCase()
    .normalize("NFD")
    // Only a Latin letter loses its accent: й is not и.
    .replace(/([a-z])[\u0300-\u036f]+/g, "$1")
    .normalize("NFC")
    .replace(/\s+/g, "-")
    .replace(NOT_IN_NAME, "");
  return [...name].slice(0, 80).join("");
};
const NOT_IN_NAME = new RegExp(`(?!${OTHER})[^a-z0-9_-]`, "gu");

/**
 * `#name` after a space or punctuation, never `a#b`, `&#39;` or `##`. It holds a letter, so `PR #123` or `#42` stays
 * an issue number even where a channel is named with digits only. The words may run on past the name, in a script that
 * puts no space there ("#마케팅에서"): `channelRefNames` says which names it can be.
 */
export const CHANNEL_REF = new RegExp(
  `(^|[^\\w#&/])#(?=(?:[\\w-]|${OTHER})*?(?:[a-zA-Z]|${OTHER_LETTER}))((?:[a-zA-Z0-9]|${OTHER})(?:[\\w-]|${OTHER}){0,79})(?![\\w-])`,
  "gu",
);

/**
 * The names a `CHANNEL_REF` can mean, lower case, the longest first: "마케팅에서" is `마케팅에서`, `마케팅에`, `마케팅`…
 * A name ends early only before a letter of another script, so "#engenharia" never means `eng`.
 */
export function channelRefNames(ref: string): string[] {
  const chars = [...ref.toLowerCase()];
  const names: string[] = [];
  for (let end = chars.length; end > 0; end--) {
    const next = chars[end];
    if (next !== undefined && !ENDS_BEFORE.test(next)) continue;
    const name = chars.slice(0, end).join("");
    if (hasChannelLetter(name)) names.push(name);
  }
  return names;
}
const ENDS_BEFORE = new RegExp(`^${OTHER_LETTER}`, "u");

const CHANNEL_QUERY = new RegExp(`(^|[\\s(])#((?:[\\w-]|${OTHER}){0,80})$`, "u");

/** "#que" right before the caret (start of text or after a space or bracket); null when not typing one. */
export function channelQuery(text: string, caret: number): { start: number; query: string } | null {
  const m = text.slice(0, caret).match(CHANNEL_QUERY);
  if (!m) return null;
  const query = m[2] ?? "";
  return { start: caret - query.length - 1, query };
}

/** The text with "#name " in place of the "#que" being typed, and where the caret goes. */
export function insertChannelRef(
  text: string,
  token: { start: number; query: string },
  name: string,
): { text: string; caret: number } {
  const end = token.start + 1 + token.query.length;
  const inserted = `#${name} `;
  return {
    text: text.slice(0, token.start) + inserted + text.slice(end).replace(/^ /, ""),
    caret: token.start + inserted.length,
  };
}
