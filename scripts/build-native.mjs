import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
const root = new URL("../native/", import.meta.url);
const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
mkdirSync(new URL("bin/", root), { recursive: true });
const targets = process.argv.includes("--all")
  ? [
      ["darwin", "arm64"],
      ["darwin", "amd64"],
      ["linux", "arm64"],
      ["linux", "amd64"],
      ["windows", "arm64"],
      ["windows", "amd64"],
    ]
  : [
      [
        process.platform === "win32" ? "windows" : process.platform,
        process.arch === "x64" ? "amd64" : process.arch,
      ],
    ];
for (const [os, arch] of targets) {
  const platform = os === "windows" ? "win32" : os;
  const nodeArch = arch === "amd64" ? "x64" : arch;
  execFileSync(
    "go",
    [
      "build",
      "-trimpath",
      `-ldflags=-s -w -X github.com/router-for-me/CLIProxyAPI/v8/internal/buildinfo.Version=${version}`,
      "-o",
      fileURLToPath(new URL(`bin/${platform}-${nodeArch}${os === "windows" ? ".exe" : ""}`, root)),
      ".",
    ],
    {
      cwd: root,
      stdio: "inherit",
      env: { ...process.env, CGO_ENABLED: "0", GOOS: os, GOARCH: arch },
    },
  );
}

// The distributed helper statically links upstream dependencies. Ship their notices.
const { readdirSync, writeFileSync, existsSync } = await import("node:fs");
const { join } = await import("node:path");
const directories = execFileSync(
  "go",
  [
    "list",
    "-deps",
    "-f",
    "{{if .Module}}{{.Module.Path}}@{{.Module.Version}}|{{.Module.Dir}}{{end}}",
    ".",
  ],
  { cwd: root, encoding: "utf8" },
)
  .trim()
  .split("\n")
  .filter(Boolean);
const goroot = execFileSync("go", ["env", "GOROOT"], { encoding: "utf8" }).trim();
const notices = [
  "Statically linked native helper licenses. CLIProxyAPI attribution is also in ../NOTICE.\n",
  "Go runtime\n" +
    readFileSync([join(goroot, "LICENSE"), join(goroot, "..", "LICENSE")].find(existsSync), "utf8"),
];
for (const item of [...new Set(directories)].sort()) {
  const [label, directory] = item.split("|");
  if (directory === fileURLToPath(root).replace(/\/$/, "")) continue;
  for (const file of readdirSync(directory).filter((name) =>
    /^(?:licen[cs]e|copying|notice)(?:[.-].*)?$/i.test(name),
  )) {
    try {
      notices.push(`${label} / ${file}\n${readFileSync(join(directory, file), "utf8")}`);
    } catch (error) {
      if (error.code !== "EISDIR") throw error;
    }
  }
}
writeFileSync(
  new URL("THIRD_PARTY_NOTICES.txt", root),
  notices.join("\n\n====================\n\n"),
);
