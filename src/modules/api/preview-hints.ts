/** True when an HTML page has scripts but almost no text of its own: a single-page app whose content only
 * appears after JavaScript runs, which the sandboxed preview (scripts off) cannot show. */
export function looksScriptRendered(html: string): boolean {
  if (!/<script[\s>]/i.test(html)) return false;
  const text = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<head[\s\S]*?<\/head>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&[a-z]+;|&#\d+;/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  return text.length < 40;
}
