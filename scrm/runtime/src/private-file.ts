import { execFileSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { resolve } from 'node:path';

/** Validate actual Windows ACLs rather than emulated POSIX permission bits. Fail closed. */
export function assertPrivateFile(path: string, code: string) {
  try {
    const file = lstatSync(path);
    if (!file.isFile() || file.isSymbolicLink()) throw new Error(code);
    if (process.platform !== 'win32') {
      if (file.mode & 0o077) throw new Error(code);
      return;
    }
    const script = `
$ErrorActionPreference = 'Stop'
$p = $env:SCRM_PRIVATE_FILE_CHECK
$acl = Get-Acl -LiteralPath $p
$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$rules = @($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]) | ForEach-Object {
  @{ sid = $_.IdentityReference.Value; allow = ($_.AccessControlType -eq 'Allow'); rights = [int]$_.FileSystemRights }
})
@{ user = $sid; owner = $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value; rules = $rules } | ConvertTo-Json -Depth 4 -Compress
`;
    const raw = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: { ...process.env, SCRM_PRIVATE_FILE_CHECK: resolve(path) },
      encoding: 'utf8', timeout: 10000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const acl = JSON.parse(raw.replace(/^\uFEFF/, '').trim()) as {
      user: string; owner: string; rules: { sid: string; allow: boolean; rights: number }[];
    };
    const trusted = new Set([acl.user, 'S-1-5-18', 'S-1-5-32-544']);
    if (!acl.user || !trusted.has(acl.owner) || !Array.isArray(acl.rules)) throw new Error(code);
    // Reject any permission granted to other principals, even if a deny ACE may mask it.
    if (acl.rules.some(rule => rule.allow && rule.rights !== 0 && !trusted.has(rule.sid))) throw new Error(code);
    if (!acl.rules.some(rule => rule.allow && trusted.has(rule.sid) && (rule.rights & 1))) throw new Error(code);
  } catch {
    throw new Error(code);
  }
}
