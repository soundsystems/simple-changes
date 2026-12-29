import { expect } from "bun:test";
import { execFileSync } from "node:child_process";
import { closeSync, lstatSync, openSync } from "node:fs";
import { join } from "node:path";

// NTFS reports synthetic POSIX permissions. Require the current owner to
// retain read/write and reject grants outside the owner, SYSTEM and administrators.
const inspectAccess = `
$ErrorActionPreference = "Stop"
$acl = [System.IO.File]::GetAccessControl($env:SC_TEST_FILE)
$sid = [System.Security.Principal.SecurityIdentifier]
$owner = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
if ($acl.GetOwner($sid).Value -ne $owner) { throw "Unexpected owner" }
$allowed = @($owner, 'S-1-5-18', 'S-1-5-32-544')
$required = [int][System.Security.AccessControl.FileSystemRights]::ReadData -bor [int][System.Security.AccessControl.FileSystemRights]::WriteData
$rights = 0
foreach ($rule in $acl.GetAccessRules($true, $true, $sid)) {
  $principal = $rule.IdentityReference.Value
  if ($rule.AccessControlType -ne 'Allow' -or $principal -notin $allowed) { throw "Unexpected file access" }
  if ($principal -eq $owner) { $rights = $rights -bor [int]$rule.FileSystemRights }
}
if (($rights -band $required) -ne $required) { throw "Missing owner access" }
'private'
`;

export function expectPrivateFile(path: string) {
  const file = lstatSync(path);
  expect(file.isFile()).toBe(true);
  if (process.platform !== "win32") {
    expect(file.mode % 0o1000).toBe(0o600);
    return;
  }
  const shell = join(
    process.env.SystemRoot ?? "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe"
  );
  const result = execFileSync(
    shell,
    ["-NoProfile", "-NonInteractive", "-Command", inspectAccess],
    {
      encoding: "utf8",
      env: { ...process.env, SC_TEST_FILE: path },
      windowsHide: true,
    }
  );
  expect(result.trim()).toBe("private");
  closeSync(openSync(path, "r+"));
}
