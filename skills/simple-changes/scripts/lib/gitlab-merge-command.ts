// Shared by the repository receipt gate and the runtime retention guard.
// Only this immediate, source-preserving form can bind a URL to a project path.
const PROJECT = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/u;
const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const IID = /^[1-9][0-9]*$/u;

export const retainedGitLabMerge = (
  argv: readonly string[],
  project: string
) => {
  const [cli, group, action, id, ...args] = argv;
  if (
    cli !== "glab" ||
    group !== "mr" ||
    action !== "merge" ||
    !PROJECT.test(project) ||
    project.split("/").some((part) => part === "." || part === "..")
  ) {
    return null;
  }
  const repo = `https://gitlab.com/${project}`;
  if (!(id && IID.test(id) && Number.isSafeInteger(Number(id)))) {
    return null;
  }
  let head = "";
  const required = new Set([
    "--auto-merge=false",
    "--remove-source-branch=false",
    "--yes",
  ]);
  let selected = false;
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i] ?? "";
    if (token === "--repo" && !selected && args[i + 1] === repo) {
      selected = true;
      i += 1;
    } else if (token === "--sha" && !head && SHA.test(args[i + 1] ?? "")) {
      head = args[i + 1] ?? "";
      i += 1;
    } else if (!required.delete(token)) {
      return null;
    }
  }
  return selected && head && required.size === 0 ? { head, id } : null;
};
