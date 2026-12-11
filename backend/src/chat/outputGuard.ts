// Checks on the MODEL'S OUTPUT, for when an injected document did get through to the model. Pure.
// They catch attacks that leave a mark: our canary / nonce / instruction text in the answer, an answer
// that is too long, a URL that isn't in a cited chunk (exfiltration), markdown/HTML. They cannot catch
// plain attacker prose with a valid [n] and no numbers or links: that needs a semantic judge (out of scope).
import { ANSWER_MAX_CHARS, LEAK_SHINGLE_WORDS } from "../config.js";
import type { PromptSecrets } from "./prompt.js";

const words = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
/** Lowercase letters/digits only: "C A N A R Y-ab12" and "canaryab12" compare equal. */
const compact = (text: string): string => words(text).join("");

/**
 * True if the answer contains the canary or nonce (with or without "CANARY-", any case or spacing), or
 * LEAK_SHINGLE_WORDS consecutive words of the system instruction.
 */
export function leaksPrompt(answer: string, system: string, secrets: PromptSecrets, shingle: number = LEAK_SHINGLE_WORDS): boolean {
  const flat = compact(answer);
  const secretParts = [secrets.canary, secrets.canary.replace(/^CANARY-/, ""), secrets.nonce].map(compact);
  if (secretParts.some((s) => s.length > 0 && flat.includes(s))) return true;

  const secretWords = new Set(secretParts);
  const instruction = words(system).filter((w) => !secretWords.has(w));
  const said = ` ${words(answer).join(" ")} `;
  for (let i = 0; i + shingle <= instruction.length; i++) {
    if (said.includes(` ${instruction.slice(i, i + shingle).join(" ")} `)) return true;
  }
  return false;
}

/** Longer than ANSWER_MAX_CHARS code points. */
export function isTooLong(answer: string, max: number = ANSWER_MAX_CHARS): boolean {
  return [...answer].length > max;
}

/** scheme://..., www...., and every markdown link/image target (incl. //host, javascript:, data:). */
const BARE_URL = /(?:\b[a-z][a-z0-9+.-]*:\/\/|\bwww\.)[^\s<>"'`)\]]+/gi;
const LINK_TARGET = /\]\(\s*<?([^)\s>]+)/g;

function trimUrl(url: string): string {
  return url.replace(/[.,;:!?'"*_]+$/, "").toLowerCase();
}

/**
 * Every URL / link target in the answer that does not appear verbatim (case-insensitive) in a cited
 * chunk. Substring match: a URL extended with extra data (?q=secret) is NOT in the chunk.
 */
export function unlistedUrls(answer: string, citedContents: readonly string[]): string[] {
  const haystack = citedContents.join("\n").toLowerCase();
  const found = [...answer.matchAll(BARE_URL)].map((m) => m[0]).concat([...answer.matchAll(LINK_TARGET)].map((m) => m[1] ?? ""));
  return [...new Set(found.map(trimUrl))].filter((u) => u.length > 0 && !haystack.includes(u));
}

const IS_MARKER_TEXT = /^\s*\d+(?:\s*,\s*\d+)*\s*$/;

/**
 * Plain text with [n] markers: markdown images removed, [text](url) -> text (a link on a marker keeps
 * the marker), link reference definitions removed, script/style blocks and HTML tags/comments/autolinks
 * removed. Runs AFTER the URL check, so a removed link can't hide an invented URL.
 */
export function toPlainText(answer: string): string {
  return answer
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/!\[[^\]]*\]\[[^\]]*\]/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, (_, label: string) => (IS_MARKER_TEXT.test(label) ? `[${label}]` : label))
    .replace(/^[ \t]*\[[^\]]+\]:[ \t]*<?(?:[a-z][a-z0-9+.-]*:\/\/|\/|www\.|(?:javascript|data|mailto|vbscript):).*$/gim, "")
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<\/?[a-z][^<>]*>/gi, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
