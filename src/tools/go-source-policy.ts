const space = /\s/;
const word = /\w/;

function afterWhitespace(source: string, start: number): number {
  while (space.test(source.charAt(start))) start++;
  return start;
}

function* lineHeads(source: string, pattern = /^[^\S\r\n\u2028\u2029]*\S/gm) {
  // Never consume a line break while looking for the first non-space character.
  for (const match of source.matchAll(pattern)) yield match.index + match[0].length - 1;
}

function hasSourceRemapping(source: string): boolean {
  // Block-form directives need not start on a new line.
  if (/\/\*line\s/.test(source)) return true;
  for (const start of lineHeads(source)) {
    if (!source.startsWith("//", start)) continue;
    const comment = afterWhitespace(source, start + 2);
    if (source.startsWith("line", comment) && space.test(source.charAt(comment + 4))) return true;
  }
  return false;
}

function hasWordAt(source: string, start: number, token: string): boolean {
  return source.startsWith(token, start) && !word.test(source.charAt(start + token.length));
}

function hasUnsupportedCommentAt(source: string, start: number): boolean {
  const comment = afterWhitespace(source, start + 2);
  if (hasWordAt(source, comment, "+build")) return true;
  return source.startsWith("go:", comment) && ["build", "embed", "linkname"].some((token) => hasWordAt(source, comment + 3, token));
}

function hasTestMainAt(source: string, start: number): boolean {
  if (!source.startsWith("func", start) || !space.test(source.charAt(start + 4))) return false;
  const name = afterWhitespace(source, start + 4);
  return source.startsWith("TestMain", name) && source.charAt(afterWhitespace(source, name + 8)) === "(";
}

export function hasUnsupportedDiagnosticSource(source: string): boolean {
  if (hasSourceRemapping(source)) return true;
  for (const start of lineHeads(source)) {
    if (source.startsWith("//", start) ? hasUnsupportedCommentAt(source, start) : hasTestMainAt(source, start)) return true;
  }
  return false;
}

function hasCgoImport(source: string): boolean {
  for (const start of lineHeads(source, /^[\t ]*\S/gm)) {
    let spec = start;
    if (source.startsWith("import", spec) && space.test(source.charAt(spec + 6))) spec = afterWhitespace(source, spec + 6);
    if (source.startsWith('"C"', spec)) return true;
    let aliasEnd = spec;
    while (word.test(source.charAt(aliasEnd))) aliasEnd++;
    if (aliasEnd > spec && space.test(source.charAt(aliasEnd)) && source.startsWith('"C"', afterWhitespace(source, aliasEnd))) return true;
  }
  return false;
}

export function hasUnsupportedCandidateSource(source: string): boolean {
  return hasSourceRemapping(source) || /^func TestMain\s*\(/m.test(source) || hasCgoImport(source);
}
