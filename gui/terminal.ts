import { type IPty, spawn } from "node-pty";

export type TerminalId = "shell" | "run";
export type TerminalEvent = { type: "terminal"; id: TerminalId; data: string } | { type: "terminalExit"; id: TerminalId; code: number };

const windows = process.platform === "win32";

/** An interactive shell, and a second terminal that is started afresh for every run. */
export class Terminals {
  private open = new Map<TerminalId, IPty>();
  private size = { cols: 80, rows: 12 };
  private root: string;
  private emit: (e: TerminalEvent) => void;

  constructor(root: string, emit: (e: TerminalEvent) => void) {
    this.root = root;
    this.emit = emit;
  }

  start(id: TerminalId, command?: string) {
    if (id === "shell" && this.open.has(id)) return;
    this.stop(id);
    const shell = windows ? "powershell.exe" : process.env.SHELL || "/bin/sh";
    const args = windows ? ["-NoLogo", ...(command ? ["-Command", command] : [])] : command ? ["-c", command] : ["-l"];
    const env = Object.fromEntries(Object.entries(process.env).filter(([k, v]) => v !== undefined && !k.startsWith("ELECTRON_"))) as Record<string, string>;
    const pty = spawn(shell, args, { name: "xterm-256color", cwd: this.root, ...this.size, env: { ...env, COLORTERM: "truecolor", TERM_PROGRAM: "locode" } });
    this.open.set(id, pty);
    // A replaced terminal can still deliver its last output, which must not reach the new one.
    pty.onData((data) => this.open.get(id) === pty && this.emit({ type: "terminal", id, data }));
    pty.onExit(({ exitCode }) => {
      if (this.open.get(id) !== pty) return;
      this.open.delete(id);
      this.emit({ type: "terminalExit", id, code: exitCode });
    });
  }

  write(id: TerminalId, data: string) {
    this.open.get(id)?.write(data);
  }

  resize(cols: number, rows: number) {
    if (!(cols >= 2 && rows >= 1 && cols < 2000 && rows < 1000)) return;
    this.size = { cols: Math.floor(cols), rows: Math.floor(rows) };
    for (const pty of this.open.values()) pty.resize(this.size.cols, this.size.rows);
  }

  stop(id: TerminalId) {
    const pty = this.open.get(id);
    this.open.delete(id);
    if (!pty) return;
    try {
      pty.kill();
    } catch {}
  }

  close() {
    this.stop("shell");
    this.stop("run");
  }
}
