import { createRequire } from "node:module";

// Build metadata belongs to this distribution; never hard-code a fabricated CPA release.
const require = createRequire(import.meta.url);
export const packageVersion: string = (() => {
  try {
    return require("../package.json").version;
  } catch {
    return require("../../package.json").version;
  }
})();
