/**
 * @file tests/unit/typegen/helpers.ts
 * @description Small source-shape assertions for the typegen unit suites.
 *
 * The generated module is plain, deterministic TypeScript. Instead of chaining
 * fragile `toContain` substrings, these helpers parse an emitted `interface`
 * declaration (balanced braces, string-aware) and expose its top-level members as
 * `{ name, optional, type }` so tests assert optionality, literal unions, and
 * nested object/array shapes semantically.
 *
 * Features:
 * - `extractInterface` — full `export interface Name { ... }` text (brace-balanced).
 * - `interfaceMembers` / `extractMember` — top-level members with optionality + type.
 * - `normalizeWhitespace` — collapse runs of whitespace for stable type comparison.
 */

export interface Member {
  name: string;
  optional: boolean;
  type: string;
}

/** Collapse all runs of whitespace to a single space and trim. */
export function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function isQuote(ch: string): boolean {
  return ch === '"' || ch === "'" || ch === "`";
}

/** Index of the `}` matching the `{` at `openIndex` (assumes `openIndex` points at `{`). */
function findMatchingBrace(source: string, openIndex: number): number {
  let depth = 0;
  for (let i = openIndex; i < source.length; i++) {
    const ch = source[i];
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Extract the full `export interface Name { ... }` declaration, or `null`. */
export function extractInterface(source: string, name: string): string | null {
  const match = new RegExp(`export interface\\s+${name}\\b`).exec(source);
  if (!match || match.index === undefined) return null;
  const open = source.indexOf("{", match.index);
  if (open < 0) return null;
  const close = findMatchingBrace(source, open);
  if (close < 0) return null;
  return source.slice(match.index, close + 1);
}

/** Parse the top-level members of any brace-delimited object/interface text. */
export function interfaceMembers(iface: string): Member[] {
  const open = iface.indexOf("{");
  const close = iface.lastIndexOf("}");
  if (open < 0 || close <= open) return [];
  return parseMembers(iface.slice(open + 1, close));
}

function parseMembers(body: string): Member[] {
  const members: Member[] = [];
  const n = body.length;
  let i = 0;

  while (i < n) {
    while (i < n && /\s/.test(body[i])) i++;
    if (i >= n) break;

    // Read the member name up to the first top-level `:` (brace depth 0, outside strings).
    let depth = 0;
    let colon = -1;
    let inString = false;
    let quote = "";
    let j = i;
    while (j < n) {
      const ch = body[j];
      if (inString) {
        if (ch === "\\") {
          j += 2;
          continue;
        }
        if (ch === quote) inString = false;
      } else if (isQuote(ch)) {
        inString = true;
        quote = ch;
      } else if (ch === "{") {
        depth++;
      } else if (ch === "}") {
        if (depth === 0) return members;
        depth--;
      } else if (ch === ":" && depth === 0) {
        colon = j;
        break;
      }
      j++;
    }
    if (colon < 0) break;

    const namePart = body.slice(i, colon).trim();
    const optional = namePart.endsWith("?");
    const rawName = optional ? namePart.slice(0, -1).trim() : namePart;
    const name =
      rawName.length >= 2 && isQuote(rawName[0]) && rawName[rawName.length - 1] === rawName[0]
        ? rawName.slice(1, -1)
        : rawName;

    // Read the type up to the first top-level `;` (brace depth 0, outside strings).
    let typeDepth = 0;
    let inString2 = false;
    let quote2 = "";
    let k = colon + 1;
    while (k < n) {
      const ch = body[k];
      if (inString2) {
        if (ch === "\\") {
          k += 2;
          continue;
        }
        if (ch === quote2) inString2 = false;
      } else if (isQuote(ch)) {
        inString2 = true;
        quote2 = ch;
      } else if (ch === "{") {
        typeDepth++;
      } else if (ch === "}") {
        typeDepth--;
      } else if (ch === ";" && typeDepth === 0) {
        break;
      }
      k++;
    }
    const type = normalizeWhitespace(body.slice(colon + 1, k));

    members.push({ name, optional, type });
    i = k + 1;
  }

  return members;
}

/** Find a top-level member by name, or `null`. */
export function extractMember(iface: string, name: string): Member | null {
  return interfaceMembers(iface).find((member) => member.name === name) ?? null;
}
