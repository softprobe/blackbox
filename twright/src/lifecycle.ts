import type { BrowserContext, Page } from 'playwright';

type Awaitable<T> = T | Promise<T>;

export type FlowStep<P = Page> = {
  page: P;
  flow: string;
  source: string;
  section: 'setup' | 'steps' | 'expected outcome' | 'postconditions' | 'teardown';
  index: number;
  line: number;
  text: string;
  id: string;
  parentId?: string;
  kind: 'action' | 'skill' | 'check';
};

export type FlowContext<C = BrowserContext> = {
  root: string;
  flow: string;
  baseURL: string;
  context: C;
};

export type FlowLifecycle<P = Page> = {
  beforeStep?(step: FlowStep<P>): Awaitable<void>;
  verify(input: { page: P }): Awaitable<void>;
  stop(): Awaitable<void>;
};

export type StartFlow<P = Page, C = BrowserContext> = (input: FlowContext<C>) => Awaitable<FlowLifecycle<P>>;

export async function withCleanup(run: () => Promise<void>, cleanup: () => Awaitable<void>) {
  try {
    await run();
  } catch (primary) {
    try {
      await cleanup();
    } catch (secondary) {
      const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
      throw new AggregateError([primary, secondary], `${message(primary)}. Cleanup also failed: ${message(secondary)}`);
    }
    throw primary;
  }
  await cleanup();
}

export async function withLifecycle<P, C>(
  start: StartFlow<P, C> | undefined,
  input: FlowContext<C>,
  page: () => P,
  execute: (hooks?: FlowLifecycle<P>) => Promise<void>,
) {
  if (start === undefined) return execute();
  const hooks = await start(input);
  if (typeof hooks?.stop !== 'function') throw new TypeError('A lifecycle must provide stop()');
  await withCleanup(
    async () => {
      if (typeof hooks.verify !== 'function') throw new TypeError('A lifecycle must provide verify()');
      if (hooks.beforeStep !== undefined && typeof hooks.beforeStep !== 'function')
        throw new TypeError('beforeStep must be a function');
      await execute(hooks);
      await hooks.verify({ page: page() });
    },
    () => hooks.stop(),
  );
}
