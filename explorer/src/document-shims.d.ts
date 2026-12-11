declare module "mammoth/mammoth.browser" {
  export function extractRawText(input: { arrayBuffer: ArrayBuffer }): Promise<{ value: string; messages: unknown[] }>;
}
declare module "pdfjs-dist/build/pdf.mjs" {
  export * from "pdfjs-dist";
}
