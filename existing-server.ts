import { lstat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export async function existingServerSocket(codexHome = process.env.CODEX_HOME || join(homedir(), ".codex")) {
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error("An existing Codex daemon needs a Unix host.");
  const socket = await realpath(join(codexHome, "app-server-control", "app-server-control.sock"));
  const [file, directory] = await Promise.all([lstat(socket), lstat(dirname(socket))]);
  if (!file.isSocket() || file.uid !== uid || !directory.isDirectory() || directory.uid !== uid || (directory.mode & 0o077) !== 0) {
    throw new Error("The existing Codex daemon must use a same-user socket in a private directory.");
  }
  return socket;
}
