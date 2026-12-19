import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const work = mkdtempSync(join(tmpdir(), "t3-install-"));
const npm = process.env.npm_execpath;
assert.ok(npm, "Run through npm run test:install");
function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: work,
    encoding: "utf8",
    timeout: 180000,
    ...options,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result.stdout;
}
function npmRun(args, options) {
  return run(process.execPath, [npm, ...args], options);
}
function checkInstall(name, tarball) {
  const prefix = join(work, name);
  npmRun(["install", "--global", "--prefix", prefix, tarball]);
  const cli = join(
    prefix,
    process.platform === "win32" ? "t3-reminder.cmd" : "bin/t3-reminder",
  );
  assert.ok(existsSync(cli), "npm must install the command shim");
  const data = join(work, `${name}-data`);
  function invoke(option) {
    const options = {
      cwd: work,
      encoding: "utf8",
      timeout: 15000,
      env: { ...process.env, T3_NOTIFY_DATA_DIR: data, T3_NOTIFY_LANG: "en" },
    };
    return process.platform === "win32"
      ? spawnSync(
          process.env.ComSpec || "cmd.exe",
          ["/d", "/c", ".\\t3-reminder.cmd", option],
          { ...options, cwd: prefix },
        )
      : spawnSync(cli, [option], options);
  }
  const help = invoke("--help");
  assert.equal(help.status, 0, help.stdout + help.stderr);
  assert.match(help.stdout, /configure/);
  // The Git test can still be running against a pre-upgrade HEAD.
  if (name === "tarball") {
    const version = invoke("--version");
    assert.equal(version.status, 0, version.stdout + version.stderr);
    assert.equal(version.stdout.trim(), process.env.npm_package_version);
    assert.doesNotMatch(help.stdout, /\p{Script=Han}/u);
  }
  const status = invoke("status");
  assert.equal(status.status, 1, status.stdout + status.stderr);
  assert.match(
    status.stdout + status.stderr,
    name === "tarball" ? /Not configured/ : /Not configured|尚未配置/,
  );
  npmRun(["uninstall", "--global", "--prefix", prefix, "@yoozo/t3-reminder"]);
  assert.ok(!existsSync(cli));
  assert.ok(!existsSync(join(data, "config.json")));
}
function sources(directory, prefix = "") {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const relative = prefix + entry.name;
    return entry.isDirectory()
      ? sources(join(directory, entry.name), `${relative}/`)
      : entry.name.endsWith(".ts")
        ? [`dist/${relative.replace(/\.ts$/, ".js")}`]
        : [];
  });
}
try {
  // A reused checkout must package exactly the same files as a clean checkout.
  mkdirSync(join(root, "dist"), { recursive: true });
  const stale = join(root, "dist/review-stale.js");
  writeFileSync(stale, "throw new Error('stale build');\n");
  npmRun(["run", "build"], { cwd: root });
  assert.ok(!existsSync(stale), "build must remove old output");
  const [packed] = JSON.parse(
    npmRun(["pack", "--ignore-scripts", "--json", "--pack-destination", work], {
      cwd: root,
    }),
  );
  assert.deepEqual(
    packed.files.map((file) => file.path).sort(),
    [
      "LICENSE",
      "README.md",
      "package.json",
      "templates.example.yaml",
      ...sources(join(root, "src")),
    ].sort(),
    "tarball must contain the license and only current runtime files",
  );
  checkInstall("tarball", join(work, packed.filename));

  // Git installs intentionally exercise committed HEAD, not uncommitted edits.
  const commit = run("git", ["rev-parse", "HEAD"], { cwd: root }).trim();
  const bare = join(work, "source.git");
  run("git", ["clone", "--quiet", "--bare", root, bare]);
  const gitPackage = join(work, "git-package");
  mkdirSync(gitPackage);
  npmRun(["pack", `git+${pathToFileURL(bare).href}#${commit}`], {
    cwd: gitPackage,
  });
  const gitTarball = readdirSync(gitPackage).find((name) =>
    name.endsWith(".tgz"),
  );
  assert.ok(gitTarball);
  checkInstall("git", join(gitPackage, gitTarball));
  console.log(
    "Tarball and committed Git installs, command shims, and uninstall passed.",
  );
} finally {
  rmSync(work, { recursive: true, force: true });
}
