import { BlockList, isIP } from "node:net";

/** Endings that look like a domain but are nearly always file names. */
const FILE_ENDINGS = /\.(js|ts|mjs|cjs|jsx|tsx|py|rb|rs|go|sh|md|txt|json|ya?ml|toml|lock|html?|css|scss|c|h|cc|cpp|hpp|java|kt|swift|php|pl|lua|sql|db|csv|xml|log|conf|cfg|ini|env|pdf|png|jpe?g|gif|svg|webp|zip|tar|gz|tgz|bz2|xz|exe|dll|so|dylib|bin|out|test|spec|bak|tmp|map|vue|pem|key|crt|pcap|nmap|gnmap|list|example|local|d)$/i;
const DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+(?:[a-z]{2,}|xn--[a-z0-9-]+)$/i;

export type Scope = { rules: string[]; notes: string };

/** Lines that name a system are rules. Everything else is a note for the model. */
export function parseScope(text: string): Scope {
  const rules: string[] = [];
  const notes: string[] = [];
  for (const line of text.split("\n").map((l) => l.trim())) {
    if (!line) continue;
    const bare = line.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").replace(/(:\d+)?(\/(?!\d{1,3}$).*)?$/, "").toLowerCase();
    const [ip, bits] = bare.split("/");
    if (!/\s/.test(line) && ((isIP(ip) && (bits === undefined || Number(bits) <= (isIP(ip) === 4 ? 32 : 128))) || DOMAIN.test(bare.replace(/^\*\./, "")) || bare === "localhost")) rules.push(bare);
    else notes.push(line);
  }
  return { rules, notes: notes.join("\n") };
}

function allowed(host: string, rules: string[]): boolean {
  if (host === "localhost" || host === "0.0.0.0" || host === "::1" || host.startsWith("127.")) return true;
  const kind = isIP(host);
  return rules.some((rule) => {
    if (kind) {
      const [ip, bits] = rule.split("/");
      if (isIP(ip) !== kind) return false;
      const list = new BlockList();
      list.addSubnet(ip, bits === undefined ? (kind === 4 ? 32 : 128) : Number(bits), kind === 4 ? "ipv4" : "ipv6");
      return list.check(host, kind === 4 ? "ipv4" : "ipv6");
    }
    return rule.startsWith("*.") ? host.endsWith(rule.slice(1)) : host === rule;
  });
}

/** Finds the systems a command or address names. It cannot see ones a script works out for itself. */
export function targets(text: string): string[] {
  const found = new Set<string>();
  const add = (h: string) => found.add(h.replace(/^\[|\]$/g, "").toLowerCase());
  for (const m of text.matchAll(/\b[a-z][a-z0-9+.-]*:\/\/(?:[^\s/@'"]*@)?(\[[0-9a-f:.]+\]|[^\s/:'"?#\\)]+)/gi)) add(m[1]);
  for (const m of text.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, " ").matchAll(/(?<![\w./-])(?:[\w.-]+@)?([a-z0-9][a-z0-9.-]*\.[a-z0-9-]+)(\/\d{1,2})?(?![\w-])(?!\.\w)/gi)) {
    const host = m[1];
    if (isIP(host) || (DOMAIN.test(host) && !FILE_ENDINGS.test(host))) add(host);
  }
  return [...found];
}

export function outsideScope(text: string, scope: Scope): string[] {
  return scope.rules.length ? targets(text).filter((h) => !allowed(h, scope.rules)) : [];
}
