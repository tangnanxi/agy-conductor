import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

function removeOwner(lock: string, owner: string): void {
  try {
    fs.unlinkSync(path.join(lock, owner));
    fs.rmdirSync(lock);
  } catch (error) {
    // Another writer may already have replaced the empty directory with its own lock.
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
}

export function withRecordLock<T>(file: string, update: () => T): T {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lock = file + ".lock";
  const owner = `${process.pid}-${randomUUID()}`;
  const staging = `${lock}.${owner}`;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + 5000;
  fs.mkdirSync(staging, { mode: 0o700 });
  try {
    // Publish an already populated directory. A live owner's directory cannot be replaced.
    fs.writeFileSync(path.join(staging, owner), "", { mode: 0o600 });
    for (;;) {
      try {
        fs.renameSync(staging, lock);
        break;
      } catch (error) {
        if (!["ENOTEMPTY", "EEXIST", "EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      }
      let markers: string[];
      try {
        markers = fs.readdirSync(lock);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      for (const marker of markers) {
        const pid = /^(\d+)-[\da-f-]{36}$/.exec(marker)?.[1];
        if (!pid) continue;
        try { process.kill(Number(pid), 0); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ESRCH") removeOwner(lock, marker);
        }
      }
      if (Date.now() >= deadline) throw new Error("记录文件繁忙，请重试");
      Atomics.wait(pause, 0, 0, 20);
    }
    try { return update(); }
    finally { removeOwner(lock, owner); }
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}
