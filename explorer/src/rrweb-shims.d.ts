declare module "@rrweb/packer" {
  export function unpack(data: string): unknown;
  export function pack(data: unknown): string;
}

declare module "rrweb-player" {
  export type RRwebPlayerOptions = {
    target: HTMLElement;
    props: {
      events: unknown[];
      width?: number;
      height?: number;
      autoPlay?: boolean;
      showController?: boolean;
      skipInactive?: boolean;
      mouseTail?: boolean;
      triggerFocus?: boolean;
    };
  };
  export default class rrwebPlayer {
    constructor(options: RRwebPlayerOptions);
    $destroy?: () => void;
    addEventListener?: (event: string, handler: (value: number) => void) => void;
  }
}
