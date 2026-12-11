import { MAX_SOURCE_BYTES, MAX_SOURCE_TEXT, sourceType } from "./policySources";

export async function readPolicyDocument(file: File): Promise<string> {
  const type = sourceType(file.name);
  if (!file.size || file.size > MAX_SOURCE_BYTES) throw new Error("Choose a non-empty document up to 10 MB.");
  let text: string;
  if (type === "TXT" || type === "MD") {
    text = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
  } else if (type === "DOCX") {
    const mammoth = await import("mammoth/mammoth.browser");
    text = (await mammoth.extractRawText({ arrayBuffer: await file.arrayBuffer() })).value;
  } else {
    const pdfjs = await import("pdfjs-dist/build/pdf.mjs");
    const { default: workerUrl } = await import("pdfjs-dist/build/pdf.worker.mjs?url");
    pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
    const task = pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) });
    try {
      const pdf = await task.promise;
      if (pdf.numPages > 200) throw new Error("PDFs must have at most 200 pages.");
      const pages: string[] = [];
      let length = 0;
      for (let i = 1; i <= pdf.numPages; i++) {
        const page = await pdf.getPage(i);
        const content = await page.getTextContent();
        const lines = content.items.map((item) => "str" in item ? item.str + (item.hasEOL ? "\n" : " ") : "").join("");
        length += lines.length;
        if (length > MAX_SOURCE_TEXT) throw new Error("Extracted text exceeds 1 million characters.");
        pages.push(lines);
        page.cleanup();
      }
      text = pages.join("\n\f\n");
    } catch (error) {
      if (error instanceof Error && error.name === "PasswordException") throw new Error("This PDF is password-protected. Upload an unlocked copy.");
      throw error;
    } finally {
      await task.destroy();
    }
  }
  if (!text.trim()) throw new Error("No readable text found. Scanned/image-only documents need OCR first, or you can paste the text.");
  if (text.length > MAX_SOURCE_TEXT) throw new Error("Extracted text exceeds 1 million characters.");
  return text;
}
