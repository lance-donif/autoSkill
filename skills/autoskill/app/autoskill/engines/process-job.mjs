// Windows job ownership keeps native descendants tied to the supervising process.
import { assignPidToJob, closeHandle, createKillOnCloseJob, isWindows } from '../win32.mjs';

export class ProcessJob {
  constructor() {
    this.handle = isWindows ? createKillOnCloseJob() : null;
  }

  assign(pid) {
    if (!this.handle) return;
    if (!assignPidToJob(this.handle, pid)) {
      throw new Error(`无法将进程 ${pid} 绑定到 Windows Job 对象`);
    }
  }

  close() {
    if (this.handle) {
      closeHandle(this.handle);
      this.handle = null;
    }
  }
}
