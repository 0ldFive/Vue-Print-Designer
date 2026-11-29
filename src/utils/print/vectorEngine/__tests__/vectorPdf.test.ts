import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "opentype.js";
import {
  PDFArray,
  PDFDocument,
  PDFRawStream,
  decodePDFRawStream,
} from "pdf-lib";
import {
  matrixAround,
  matrixScale,
  multiplyMatrix,
  parseColor,
  rectPath,
  scaleMatrix,
  transformPath,
  translateMatrix,
} from "../geometry";
import { fontTextToPath } from "../fontOutliner";
import { buildVectorPdf } from "../vectorPdf";
import type { VectorImageCommand, VectorPathCommand } from "../types";

const regularFontPath = fileURLToPath(
  new URL(
    "../../../../../node_modules/@expo-google-fonts/noto-sans-sc/400Regular/NotoSansSC_400Regular.ttf",
    import.meta.url,
  ),
);
const logoPath = fileURLToPath(
  new URL("../../../../assets/logo.png", import.meta.url),
);
const jpegPath = fileURLToPath(
  new URL("../../../../../docs/images/qq_group.jpg", import.meta.url),
);

const containsBytes = (haystack: Uint8Array, needle: Uint8Array) => {
  for (let start = 0; start <= haystack.length - needle.length; start++) {
    if (haystack[start] !== needle[0]) continue;
    let matched = true;
    for (let offset = 1; offset < needle.length; offset++) {
      if (haystack[start + offset] !== needle[offset]) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
  }
  return false;
};

const pathCommand = (
  data: string,
  clips: string[] = [],
): VectorPathCommand => ({
  kind: "path",
  data,
  fill: parseColor("#123456"),
  opacity: 1,
  clips,
});

describe("vector geometry", () => {
  it("parses CSS colors including alpha", () => {
    expect(parseColor("rgba(255, 128, 0, 0.5)")).toEqual({
      red: 1,
      green: 128 / 255,
      blue: 0,
      alpha: 0.5,
    });
    expect(parseColor("transparent")).toBeUndefined();
  });

  it("applies rotation around the element center to vector paths", () => {
    const rotated = transformPath(
      rectPath(10, 20, 100, 40),
      matrixAround(
        { a: 0, b: 1, c: -1, d: 0, e: 0, f: 0 },
        60,
        40,
      ),
    );
    expect(rotated).toContain("M");
    expect(rotated).not.toBe(rectPath(10, 20, 100, 40));
  });

  it("scales QR stroke widths with the SVG viewBox", () => {
    const matrix = multiplyMatrix(translateMatrix(20, 30), scaleMatrix(120 / 25));
    expect(matrixScale(matrix)).toBeCloseTo(4.8);
    expect(1 * matrixScale(matrix)).toBeCloseTo(4.8);
  });
});

describe("font outlines", () => {
  it("converts Chinese and Latin text to path data", async () => {
    const buffer = await readFile(regularFontPath);
    const font = parse(buffer.buffer.slice(
      buffer.byteOffset,
      buffer.byteOffset + buffer.byteLength,
    ) as ArrayBuffer);
    const path = fontTextToPath(font, "标签 A123", {
      x: 10,
      baseline: 40,
      fontSize: 16,
    });
    expect(path).toContain("M");
    expect(path).toMatch(/[QC]/);
    expect(path.length).toBeGreaterThan(500);
  });
});

describe("vector PDF output", () => {
  it("writes multiple pages without PDF text fonts and keeps images explicit", async () => {
    const fontBuffer = await readFile(regularFontPath);
    const font = parse(fontBuffer.buffer.slice(
      fontBuffer.byteOffset,
      fontBuffer.byteOffset + fontBuffer.byteLength,
    ) as ArrayBuffer);
    const textPath = fontTextToPath(font, "矢量标签", {
      x: 20,
      baseline: 50,
      fontSize: 18,
    });
    const logo = new Uint8Array(await readFile(logoPath));
    const imageMatrix = multiplyMatrix(
      translateMatrix(30, 130),
      scaleMatrix(80, -80),
    );
    const image: VectorImageCommand = {
      kind: "image",
      bytes: logo,
      format: "png",
      matrix: imageMatrix,
      opacity: 1,
      clips: [],
      cacheKey: "test-logo",
    };

    const pdf = await buildVectorPdf({
      pages: [
        {
          width: 300,
          height: 200,
          commands: [pathCommand(rectPath(0, 0, 300, 200)), pathCommand(textPath)],
        },
        {
          width: 300,
          height: 200,
          commands: [pathCommand(rectPath(10, 10, 100, 60)), image],
        },
      ],
    });
    const bytes = new Uint8Array(await pdf.output("blob").arrayBuffer());
    const loaded = await PDFDocument.load(bytes);
    expect(loaded.getPageCount()).toBe(2);

    const raw = new TextDecoder("latin1").decode(bytes);
    expect(raw).not.toContain("/Subtype /Type1");
    expect(raw).not.toContain("/Subtype /TrueType");
    expect(raw).not.toContain("BT\n");
    // 带透明通道的 PNG 会额外包含一个 SMask 图像对象。
    expect(raw.match(/\/Subtype \/Image/g)?.length).toBeGreaterThanOrEqual(1);

    const contents = loaded.getPage(0).node.Contents();
    const streams = contents instanceof PDFArray ? contents.asArray() : [contents];
    const decoded = streams
      .map((entry) => loaded.context.lookup(entry))
      .filter((entry): entry is PDFRawStream => entry instanceof PDFRawStream)
      .map((stream) => new TextDecoder().decode(decodePDFRawStream(stream).decode()))
      .join("\n");
    expect(decoded).toContain("0 0 m\n");
    expect(decoded).toContain("300 200 l\n");
    expect(decoded).toContain("\nf\n");
  });

  it("embeds JPEG images and applies vector clipping paths", async () => {
    const jpeg = new Uint8Array(await readFile(jpegPath));
    const clipPath = rectPath(0, 0, 120, 100);
    const image: VectorImageCommand = {
      kind: "image",
      bytes: jpeg,
      format: "jpg",
      matrix: multiplyMatrix(translateMatrix(0, 100), scaleMatrix(120, -100)),
      opacity: 1,
      clips: [clipPath],
      cacheKey: "test-jpeg",
    };
    const pdf = await buildVectorPdf({
      pages: [{
        width: 120,
        height: 100,
        commands: [{ ...pathCommand(rectPath(10, 10, 80, 60)), clips: [clipPath] }, image],
      }],
    });
    const bytes = new Uint8Array(await pdf.output("blob").arrayBuffer());
    const raw = new TextDecoder("latin1").decode(bytes);
    expect(raw).toContain("/DCTDecode");
    expect(containsBytes(bytes, jpeg)).toBe(true);

    const loaded = await PDFDocument.load(bytes);
    const contents = loaded.getPage(0).node.Contents();
    const streams = contents instanceof PDFArray ? contents.asArray() : [contents];
    const decoded = streams
      .map((entry) => loaded.context.lookup(entry))
      .filter((entry): entry is PDFRawStream => entry instanceof PDFRawStream)
      .map((stream) => new TextDecoder().decode(decodePDFRawStream(stream).decode()))
      .join("\n");
    expect(decoded).toContain("W\nn\n");
  });
});
