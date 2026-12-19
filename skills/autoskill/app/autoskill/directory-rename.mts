// Bind the platform's no-replace directory rename once on POSIX systems.
import koffi from 'koffi';

let noReplaceImpl: ((source: string, target: string) => number) | null = null;

if (process.platform === 'linux') {
  try {
    const libc = koffi.load('libc.so.6');
    const renameat2 = libc.func('int renameat2(int olddirfd, const char *oldpath, int newdirfd, const char *newpath, unsigned int flags)') as (olddirfd: number, oldpath: string, newdirfd: number, newpath: string, flags: number) => number;
    const AT_FDCWD = -100;
    const RENAME_NOREPLACE = 1;
    noReplaceImpl = (source: string, target: string) => {
      const rc = renameat2(AT_FDCWD, String(source), AT_FDCWD, String(target), RENAME_NOREPLACE);
      return rc === 0 ? 0 : koffi.errno();
    };
  } catch {
    noReplaceImpl = null;
  }
} else if (process.platform === 'darwin') {
  try {
    const libsys = koffi.load('libSystem.B.dylib');
    const renamexNp = libsys.func('int renamex_np(const char *oldpath, const char *newpath, unsigned int flags)') as (oldpath: string, newpath: string, flags: number) => number;
    const RENAME_EXCL = 4;
    noReplaceImpl = (source: string, target: string) => {
      const rc = renamexNp(String(source), String(target), RENAME_EXCL);
      return rc === 0 ? 0 : koffi.errno();
    };
  } catch {
    noReplaceImpl = null;
  }
}

export const noReplace = noReplaceImpl;
