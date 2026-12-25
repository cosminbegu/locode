// Imported first, so that tests never touch the real settings or cache.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "locode-home-"));
process.env.LOCODE_CACHE = join(dir, "cache");
process.env.LOCODE_CONFIG = join(dir, "config", "config.json");
process.env.LOCODE_NO_SETUP = "1";
