declare module "node:http" {
  import type { Readable } from "node:stream";
  export interface IncomingMessage extends Readable {
    method?: string;
    url?: string;
    headers: Record<string, string | string[] | undefined>;
    [Symbol.asyncIterator](): AsyncIterableIterator<Uint8Array>;
  }
  export interface ServerResponse {
    statusCode: number;
    setHeader(name: string, value: string | string[]): void;
    end(chunk?: Uint8Array | string): void;
  }
  export interface Server {
    listen(port: number, host?: string, cb?: () => void): this;
    close(cb?: (err?: Error) => void): this;
    address(): { port: number; address: string } | string | null;
  }
  export function createServer(
    listener: (req: IncomingMessage, res: ServerResponse) => void,
  ): Server;
}

declare module "node:fs" {
  export function existsSync(path: string): boolean;
  export function statSync(path: string): { isFile(): boolean };
  export function readFileSync(path: string): Uint8Array;
}

declare module "node:path" {
  export function resolve(...paths: string[]): string;
  export function extname(path: string): string;
  export const sep: string;
}

declare module "node:url" {
  export function pathToFileURL(path: string): URL;
}

declare module "node:process" {
  const proc: {
    env: Record<string, string | undefined>;
    argv: string[];
    cwd(): string;
  };
  export default proc;
}

declare module "node:diagnostics_channel" {
  export interface TracingChannelSubscribers<ContextType extends object> {
    start?: (message: ContextType) => void;
    end?: (message: ContextType & { result?: unknown }) => void;
    asyncStart?: (message: ContextType & { result?: unknown; error?: unknown }) => void;
    asyncEnd?: (message: ContextType & { result?: unknown; error?: unknown }) => void;
    error?: (message: ContextType & { error: unknown }) => void;
  }
  export interface TracingChannel<ContextType extends object = Record<string, unknown>> {
    subscribe(subscribers: TracingChannelSubscribers<ContextType>): void;
    unsubscribe(subscribers: TracingChannelSubscribers<ContextType>): boolean;
    tracePromise<ResultType>(
      fn: () => Promise<ResultType>,
      context?: ContextType,
    ): Promise<ResultType>;
  }
  export function tracingChannel<ContextType extends object = Record<string, unknown>>(
    name: string,
  ): TracingChannel<ContextType>;
}
