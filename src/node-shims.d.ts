// Minimal Node.js built-in ambient typings so `tsc -p .` works without installing @types/node.
interface Buffer extends Uint8Array {
  toString(encoding?: 'utf8' | 'utf-8' | 'base64' | 'hex'): string
}

declare var Buffer: {
  from(data: string, encoding?: 'utf8' | 'utf-8' | 'base64' | 'hex'): Buffer
  from(data: ArrayLike<number>): Buffer
}

declare namespace NodeJS {
  interface ProcessEnv {
    [key: string]: string | undefined
  }
  interface Process {
    readonly platform: string
    readonly pid: number
    readonly env: ProcessEnv
    cwd(): string
  }
}

declare var process: NodeJS.Process

declare module 'node:child_process' {
  export interface ExecFileOptions {
    encoding?: 'utf8' | 'utf-8'
    timeout?: number
    maxBuffer?: number
    env?: NodeJS.ProcessEnv
    signal?: AbortSignal
  }

  export function execFile(
    file: string,
    args: readonly string[],
    options: ExecFileOptions,
    callback: (error: (Error & { code?: number | string; stderr?: string; stdout?: string }) | null, stdout: string, stderr: string) => void
  ): void
}

declare module 'node:fs' {
  export interface Stats {
    readonly size: number
    readonly mtimeMs: number
    isFile(): boolean
    isDirectory(): boolean
  }

  export function existsSync(path: string): boolean
  export function readFileSync(path: string, encoding: 'utf8' | 'utf-8'): string
  export function readFileSync(path: string): Buffer
  export function readdirSync(path: string): string[]
  export function statSync(path: string): Stats
  export function unlinkSync(path: string): void
  export function mkdtempSync(prefix: string): string
  export function mkdirSync(path: string, options?: { recursive?: boolean }): string | undefined
  export function writeFileSync(path: string, data: string | Uint8Array): void
  export function rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void
}

declare module 'node:os' {
  export function homedir(): string
  export function tmpdir(): string
}

declare module 'node:path' {
  export function join(...paths: string[]): string
  export function dirname(path: string): string
  export function resolve(...paths: string[]): string
}
