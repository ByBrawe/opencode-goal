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
      lineComment = true
      index += 1
      continue
    }
    if (char === "/" && next === "*") {
      blockComment = true
      index += 1
      continue
    }
    output += char
  }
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
      if (input[lookahead] === "]" || input[lookahead] === "}") continue
    }
    output += char
  }
  return output
}

export function parseJsonc(input: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(stripTrailingCommas(stripJsonComments(input)))
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("OpenCode config root must be a JSON object")
  return parsed as Record<string, unknown>
}

