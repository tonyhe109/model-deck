// Minimal Node.js built-in ambient typings so `tsc -p .` works without installing @types/node.
declare namespace NodeJS {
  interface ProcessEnv {
    [key: string]: string | undefined
  }
  interface Process {
    readonly platform: string
    readonly env: ProcessEnv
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
  export function existsSync(path: string): boolean
  export function readFileSync(path: string, encoding: 'utf8' | 'utf-8'): string
}

declare module 'node:os' {
  export function homedir(): string
}

declare module 'node:path' {
  export function join(...paths: string[]): string
}
