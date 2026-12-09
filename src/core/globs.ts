// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// A small path-glob matcher, so the core needs no dependency to read the registry's path lists.
//   `*` matches within one path segment, `?` one character in a segment, `**/` any number of leading directories
//   (none included), a trailing `**` everything below, and `{a,b}` either literal alternative.
// Paths are repo-relative with `/` separators, as GitHub reports them.

/** Compiles `glob` to an anchored RegExp. Throws on a glob it can't read, so a bad registry fails at load. */
export function compileGlob(glob: string): RegExp {
  if (glob === "" || glob.startsWith("/")) throw new Error(`glob ${JSON.stringify(glob)} must be a non-empty repo-relative path`);
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*" && glob[i + 1] === "*") {
      if (glob[i + 2] === "/") {
        re += "(?:.*/)?";
        i += 2;
      } else if (i + 2 === glob.length) {
        re += ".*";
        i += 1;
      } else {
        throw new Error(`glob ${JSON.stringify(glob)}: \`**\` must be a whole path segment`);
      }
    } else if (c === "*") {
      re += "[^/]*";
    } else if (c === "?") {
      re += "[^/]";
    } else if (c === "{") {
      const end = glob.indexOf("}", i);
      const body = end < 0 ? "" : glob.slice(i + 1, end);
      if (end < 0 || body === "" || /[{*?]/.test(body)) throw new Error(`glob ${JSON.stringify(glob)}: \`{...}\` must list plain alternatives`);
      re += `(?:${body.split(",").map(escape).join("|")})`;
      i = end;
    } else if (c === "}") {
      throw new Error(`glob ${JSON.stringify(glob)}: unmatched \`}\``);
    } else {
      re += escape(c);
    }
  }
  return new RegExp(`^${re}$`);
}

/** Whether `path` matches any of `globs`. */
export function matchesAny(path: string, globs: readonly RegExp[]): boolean {
  return globs.some((g) => g.test(path));
}

function escape(s: string): string {
  return s.replace(/[.+^${}()|[\]\\]/g, "\\$&");
}
