function stripJsonComments(input: string): string {
  let output = ""
  let quote = ""
  let escaped = false
  let lineComment = false
  let blockComment = false
  for (let index = 0; index < input.length; index += 1) {
    const char = input[index] ?? ""
    const next = input[index + 1] ?? ""
    if (lineComment) {
      if (char === "\n" || char === "\r") {
        lineComment = false
        output += char
      }
      continue
    }
    if (blockComment) {
      if (char === "*" && next === "/") {
        blockComment = false
        index += 1
      } else if (char === "\n" || char === "\r") {
        output += char
      }
      continue
    }
    if (quote) {
      output += char
      if (escaped) escaped = false
      else if (char === "\\") escaped = true
      else if (char === quote) quote = ""
      continue
    }
    if (char === '"') {
      quote = char
      output += char
      continue
    }
    if (char === "/" && next === "/") {
      // Comments are whitespace, never glue adjacent JSON tokens.
      output += " "
      lineComment = true
      index += 1
      continue
    }
    if (char === "/" && next === "*") {
      output += " "
      blockComment = true
      index += 1
      continue
    }
    output += char
  }
  if (blockComment) throw new Error("Unterminated block comment in OpenCode config")
  return output
}

function stripTrailingCommas(input: string): string {
  let output = ""
  let quote = ""
  let escaped = false
  for (let index = 0; index < input.length; index += 1) {
    const char = input[index] ?? ""
    if (quote) {
      output += char
      if (escaped) escaped = false
      else if (char === "\\") escaped = true
      else if (char === quote) quote = ""
      continue
    }
    if (char === '"') {
      quote = char
      output += char
      continue
    }
    if (char === ",") {
      let lookahead = index + 1
      while (/\s/.test(input[lookahead] ?? "")) lookahead += 1
      let previous = index - 1
      while (previous >= 0 && /\s/.test(input[previous] ?? "")) previous -= 1
      if ((input[lookahead] === "]" || input[lookahead] === "}") && previous >= 0 &&
          !["{", "[", ",", ":"].includes(input[previous] ?? "")) continue
    }
    output += char
  }
  return output
}

// JSON.parse uses the last duplicate key, while the installer edits the first
// matching root property. Reject ambiguous roots before either can write.
// This scans only already-validated JSON, not arbitrary JSONC syntax.
function assertUniqueRootKeys(source: string): void {
  const keys = new Set<string>()
  let depth = 0
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]
    if (char === '"') {
      const start = index
      while (++index < source.length) {
        if (source[index] === "\\") { index += 1; continue }
        if (source[index] === '"') break
      }
      if (depth !== 1) continue
      let next = index + 1
      while (/\s/.test(source[next] ?? "")) next += 1
      if (source[next] !== ":") continue
      const key = JSON.parse(source.slice(start, index + 1)) as string
      if (keys.has(key)) throw new Error("Duplicate root property in OpenCode config: " + JSON.stringify(key))
      keys.add(key)
    } else if (char === "{" || char === "[") depth += 1
    else if (char === "}" || char === "]") depth -= 1
  }
}

export function parseJsonc(input: string): Record<string, unknown> {
  const normalized = stripTrailingCommas(stripJsonComments(input.replace(/^\uFEFF/, "")))
  const parsed: unknown = JSON.parse(normalized)
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("OpenCode config root must be a JSON object")
  assertUniqueRootKeys(normalized)
  return parsed as Record<string, unknown>
}

