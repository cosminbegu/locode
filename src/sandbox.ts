import { homedir, tmpdir } from "node:os";
import { realpathSync } from "node:fs";
import { join } from "node:path";

/** files: may write only to the project. local: the same, and no internet either. */
export type SandboxMode = "off" | "files" | "local";
export const sandboxAvailable = process.platform === "darwin";

/** Builds and package managers fail without their caches. */
const CACHES = ["Library/Caches", ".npm", ".cache", ".cargo/registry", ".cargo/git", "go/pkg", ".gradle/caches", ".m2/repository", ".bun/install/cache", "Library/pnpm/store", ".yarn/berry/cache"];
const SECRETS = [".ssh", ".aws", ".gnupg", ".netrc", ".kube", ".docker/config.json", ".config/gh", ".config/locode", ".config/gcloud", ".azure", "Library/Keychains"];

const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

export function sandboxProfile(root: string, mode: SandboxMode, secrets: string[] = []): string {
  const q = (p: string) => `(subpath ${JSON.stringify(real(p))})`;
  const home = homedir();
  const lines = [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    `(allow file-write* ${[root, tmpdir(), "/private/tmp", "/dev", ...CACHES.map((c) => join(home, c))].map(q).join(" ")})`,
    // Hooks would run later, outside the sandbox. The .locode folder holds the scope and the activity log.
    `(deny file-write* ${[join(real(root), ".git/hooks"), join(real(root), ".git/config"), join(real(root), ".locode"), ...secrets].map(q).join(" ")})`,
    `(deny file-read* ${[...SECRETS.map((s) => join(home, s)), ...secrets].map(q).join(" ")})`,
  ];
  if (mode === "local")
    lines.push(
      "(deny network*)",
      '(allow network-bind (local ip "localhost:*"))',
      '(allow network-inbound (local ip "localhost:*"))',
      '(allow network-outbound (remote ip "localhost:*") (remote unix-socket))',
      // Name lookups leave the computer through this service.
      '(deny network-outbound (literal "/private/var/run/mDNSResponder"))',
    );
  return lines.join("\n");
}

export function sandboxed(file: string, args: string[], root: string, mode: SandboxMode, secrets: string[]): [string, string[]] {
  if (mode === "off" || !sandboxAvailable) return [file, args];
  return ["/usr/bin/sandbox-exec", ["-p", sandboxProfile(root, mode, secrets), file, ...args]];
}
