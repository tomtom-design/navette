/*
 * Minimal typings for the subset of `ssh2` (MIT, v1.x) used by sftp-client.ts. Kept local instead of
 * adding @types/ssh2; pulled in through a `/// <reference>` in sftp-client.ts so programs that compile
 * core from source (cli, desktop) see it too. Never exported through core's public types.
 */
declare module 'ssh2' {
  import { EventEmitter } from 'node:events';

  export interface Stats {
    mode: number;
    uid: number;
    gid: number;
    size: number;
    atime: number;
    mtime: number;
    isDirectory(): boolean;
    isFile(): boolean;
    isSymbolicLink(): boolean;
  }

  export interface FileEntry {
    filename: string;
    longname: string;
    attrs: Stats;
  }

  export interface InputAttributes {
    mode?: number;
    uid?: number;
    gid?: number;
    size?: number;
    atime?: number;
    mtime?: number;
  }

  /** Errors from SFTP calls carry the SFTP status code (2 = no such file, 3 = permission denied, 4 = failure). */
  export type SftpError = Error & { code?: number | string };
  type Cb = (err: SftpError | undefined | null) => void;

  export interface SFTPWrapper extends EventEmitter {
    readdir(path: string, cb: (err: SftpError | undefined | null, list: FileEntry[]) => void): void;
    lstat(path: string, cb: (err: SftpError | undefined | null, stats: Stats) => void): void;
    stat(path: string, cb: (err: SftpError | undefined | null, stats: Stats) => void): void;
    readlink(path: string, cb: (err: SftpError | undefined | null, target: string) => void): void;
    symlink(targetPath: string, linkPath: string, cb: Cb): void;
    mkdir(path: string, attrs: InputAttributes, cb: Cb): void;
    rmdir(path: string, cb: Cb): void;
    unlink(path: string, cb: Cb): void;
    rename(oldPath: string, newPath: string, cb: Cb): void;
    ext_openssh_rename(oldPath: string, newPath: string, cb: Cb): void;
    setstat(path: string, attrs: InputAttributes, cb: Cb): void;
    open(path: string, flags: string, attrs: InputAttributes, cb: (err: SftpError | undefined | null, handle: Buffer) => void): void;
    close(handle: Buffer, cb: Cb): void;
    read(
      handle: Buffer,
      buffer: Buffer,
      offset: number,
      length: number,
      position: number,
      cb: (err: SftpError | undefined | null, bytesRead: number, buffer: Buffer, position: number) => void,
    ): void;
    write(handle: Buffer, buffer: Buffer, offset: number, length: number, position: number, cb: Cb): void;
    fsetstat(handle: Buffer, attrs: InputAttributes, cb: Cb): void;
    end(): void;
    /** Internal (not part of the public typings), read to pick the rename strategy and chunk sizes. */
    _extensions?: Record<string, string>;
    _maxReadLen?: number;
    _maxWriteLen?: number;
  }

  export type KeyboardInteractiveCallback = (
    name: string,
    instructions: string,
    lang: string,
    prompts: Array<{ prompt: string; echo: boolean }>,
    finish: (responses: string[]) => void,
  ) => void;

  export interface ConnectConfig {
    host: string;
    port?: number;
    username: string;
    password?: string;
    tryKeyboard?: boolean;
    readyTimeout?: number;
    keepaliveInterval?: number;
    keepaliveCountMax?: number;
    hostVerifier?: (key: Buffer) => boolean;
    debug?: (msg: string) => void;
  }

  export class Client extends EventEmitter {
    connect(config: ConnectConfig): this;
    sftp(cb: (err: Error | undefined | null, sftp: SFTPWrapper) => void): this;
    end(): this;
    destroy(): this;
  }
}
