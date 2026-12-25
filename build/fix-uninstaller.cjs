// electron-builder calls this for every Windows program it would sign.
// On a Mac it takes the uninstaller out of the installer without correcting its checksum. Such an
// uninstaller refuses to start, and updates then fail with "locode cannot be closed".
const { readFileSync, writeFileSync } = require("node:fs");
const { crc32 } = require("node:zlib");

const MAGIC = Buffer.from("efbeadde4e756c6c736f6674496e7374", "hex");

/** Position of the NSIS checksum, and what it should be. NSIS leaves out the first 512 bytes. */
function checksum(file) {
  const header = file.indexOf(MAGIC) - 4;
  if (header < 0) throw new Error("This is not an NSIS program.");
  const at = header + file.readUInt32LE(header + 24) - 4;
  if (at + 4 !== file.length) throw new Error("The NSIS program has an unexpected size.");
  return { at, stored: file.readUInt32LE(at), right: crc32(file.subarray(512, at)) };
}

exports.checksum = checksum;
exports.default = async ({ path }) => {
  if (!path.endsWith("__uninstaller.exe")) return;
  const file = readFileSync(path);
  const { at, stored, right } = checksum(file);
  if (stored === right) return;
  file.writeUInt32LE(right, at);
  writeFileSync(path, file);
  console.log("  • corrected the checksum of the uninstaller");
};
