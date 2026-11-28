import { ProviderSession } from "../dist/index.js";
import { readFile, writeFile, rm, rename } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";

const stateFile = process.env.AUTH_STATE_FILE ?? ".provider-state.json";
const state = await readFile(stateFile, "utf8").catch((error: NodeJS.ErrnoException) => {
  if (error.code !== "ENOENT") {
    throw error;
  }
  return undefined;
});
const session = new ProviderSession({ state });
const input = createInterface({ input: stdin, output: stdout });
let storage = Promise.resolve();
let storageError: unknown;
session.onStateChange((next) => {
  storage = storage
    .then(async () => {
      if (next === null) {
        await rm(stateFile, { force: true });
      } else {
        const temporary = `${stateFile}.tmp`;
        await rm(temporary, { force: true });
        try {
          await writeFile(temporary, next, { mode: 0o600, flag: "wx" });
          await rename(temporary, stateFile);
        } finally {
          await rm(temporary, { force: true });
        }
      }
    })
    .catch((error) => {
      storageError = error;
      console.error("Could not save login state:", error);
    });
});
try {
  if (process.env.UPSTREAM_API_KEY) {
    await session.connect("openai-compatibility", {
      kind: "api-key",
      apiKey: process.env.UPSTREAM_API_KEY,
      baseURL: process.env.UPSTREAM_BASE_URL,
    });
  } else {
    const checked = await session.checkAuth();
    if (!checked.valid) {
      const login = await session.beginAuth("codex");
      console.log("Open in your browser:", login.url);
      if (login.kind === "device") {
        console.log("Code:", login.userCode);
      }
      if (login.kind === "callback") {
        await login.complete(await input.question("Paste the full redirect URL: "));
      } else {
        await login.wait();
      }
    }
  }
  const client = await session.createSDK();
  console.log((await client.models.list()).data);
  console.log(await session.getAccount(), await session.getQuota());
} finally {
  input.close();
  await session.close();
  await storage;
  if (storageError) {
    throw storageError;
  }
}
