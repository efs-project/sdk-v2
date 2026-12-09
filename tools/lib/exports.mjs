// SPDX-License-Identifier: MIT
// The files a package.json points at that a tarball lacks: every string target under `exports` (any condition, any
// depth; null hides a subpath and needs nothing) and `main`, `module`, `types`. A wildcard target ("./fixtures/*")
// needs at least one file under its prefix. Paths are package-relative, without "./". Sorted, each once.

/** @param {Record<string, unknown>} pkg @param {readonly string[]} entries @returns {string[]} */
export function missingExports(pkg, entries) {
  const targets = new Set();
  const visit = (v) => {
    if (typeof v === "string") targets.add(v.replace(/^\.\//, ""));
    else if (Array.isArray(v)) v.forEach(visit);
    else if (v && typeof v === "object") Object.values(v).forEach(visit);
  };
  visit(pkg.exports);
  for (const k of ["main", "module", "types"]) visit(pkg[k]);
  const have = new Set(entries);
  return [...targets]
    .filter((t) => {
      const star = t.indexOf("*");
      if (star < 0) return !have.has(t);
      const prefix = t.slice(0, star);
      return !entries.some((p) => p.startsWith(prefix));
    })
    .sort();
}
