// Windows does not execute the POSIX fixture on PATH. This test executable
// delegates untouched invocations to the original Git with the original argv.
import { readdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { spawnSync, stdout, write } from "bun";

const { env } = process;
const args = process.argv.slice(2);
const matches = (flag?: string) =>
  Boolean(flag && ` ${args.join(" ")} `.includes(` ${flag} `));

function take(directory?: string) {
  if (!directory) {
    return false;
  }
  for (const name of readdirSync(directory)) {
    try {
      renameSync(join(directory, name), join(`${directory}-taken`, name));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
  }
  return false;
}

function shortened(bytes: Uint8Array, loss: string) {
  const [kind, count] = loss.split(":");
  if (kind === "bytes") {
    return bytes.subarray(0, Number(count));
  }
  const limit = kind === "first-line" ? 1 : Number(count);
  let seen = 0;
  for (const [index, value] of bytes.entries()) {
    if (value === (kind === "nul" ? 0 : 10)) {
      seen += 1;
      if (seen === limit) {
        return bytes.subarray(0, index + 1);
      }
    }
  }
  return bytes;
}

const git = env.FAKE_GIT_REAL;
if (!git) {
  throw new Error("test Git executable missing");
}
if (env.FAKE_GIT_VERSION && args.at(-1) === "version") {
  console.log(env.FAKE_GIT_VERSION);
  process.exit(0);
}
const fail = matches(env.FAKE_GIT_FAIL_FLAG);
if (fail && (!env.FAKE_GIT_FAIL_TOKENS || take(env.FAKE_GIT_FAIL_TOKENS))) {
  if (env.FAKE_GIT_FAIL_STDOUT) {
    console.log(env.FAKE_GIT_FAIL_STDOUT);
  }
  console.error(env.FAKE_GIT_FAIL_STDERR || "error: simulated failure");
  process.exit(Number(env.FAKE_GIT_FAIL_EXIT || 3));
}
const lost =
  !fail &&
  matches(env.FAKE_GIT_EMPTY_FLAG) &&
  !take(env.FAKE_GIT_SKIP_TOKENS) &&
  take(env.FAKE_GIT_EMPTY_TOKENS);
const mode = env.FAKE_GIT_EMPTY_MODE || "empty";
if (lost && mode === "empty") {
  process.exit(0);
}
const override = matches("--git-common-dir") && env.FAKE_GIT_COMMON_DIR;
const child = spawnSync([git, ...args], {
  stderr: "inherit",
  stdin: "inherit",
  stdout: lost || override ? "pipe" : "inherit",
});
if (lost) {
  if (!child.stdout) {
    throw new Error("test Git did not capture the requested output");
  }
  // An empty status is a successful zero-byte pipe. Bun tries to truncate
  // the pipe on an empty write, which Windows rejects with EINVAL.
  const output = shortened(child.stdout, mode);
  if (output.byteLength > 0) {
    await write(stdout, output);
  }
} else if (override && child.exitCode === 0 && child.stdout) {
  const lines = child.stdout.toString().trimEnd().split("\n");
  const last = lines.pop() ?? "";
  const answer = override.startsWith("cut:")
    ? last.slice(0, -Number(override.slice(4)))
    : override;
  lines.push(answer === "empty" ? "" : answer);
  await write(stdout, `${lines.join("\n")}\n`);
}
process.exit(lost ? 0 : child.exitCode);
