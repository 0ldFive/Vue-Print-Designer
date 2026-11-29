import { parse, type Font } from "opentype.js";
import regularFontUrl from "@expo-google-fonts/noto-sans-sc/400Regular/NotoSansSC_400Regular.ttf?url&no-inline";
import boldFontUrl from "@expo-google-fonts/noto-sans-sc/700Bold/NotoSansSC_700Bold.ttf?url&no-inline";
import { matrixAround, transformPath, translateMatrix } from "./geometry";

export interface TextOutlineOptions {
  x: number;
  baseline: number;
  fontSize: number;
  fontWeight?: string | number;
  fontStyle?: string;
  letterSpacing?: number;
}

const fontPromises = new Map<boolean, Promise<Font>>();
const outlineCache = new Map<string, string>();

export const isBoldWeight = (weight: string | number | undefined) => {
  if (typeof weight === "number") return weight >= 600;
  const normalized = String(weight || "400").toLowerCase();
  if (normalized === "bold" || normalized === "bolder") return true;
  return Number.parseInt(normalized, 10) >= 600;
};

const loadFont = async (bold: boolean): Promise<Font> => {
  const existing = fontPromises.get(bold);
  if (existing) return existing;
  const promise = fetch(bold ? boldFontUrl : regularFontUrl)
    .then((response) => {
      if (!response.ok) {
        throw new Error(`Unable to load vector export font (${response.status})`);
      }
      return response.arrayBuffer();
    })
    .then((buffer) => parse(buffer));
  fontPromises.set(bold, promise);
  try {
    return await promise;
  } catch (error) {
    fontPromises.delete(bold);
    throw error;
  }
};

export const fontTextToPath = (
  font: Font,
  text: string,
  options: TextOutlineOptions,
): string => {
  if (!text) return "";
  const path = font
    .getPath(text, options.x, options.baseline, options.fontSize, {
      kerning: true,
      letterSpacing:
        options.letterSpacing && Number.isFinite(options.letterSpacing)
          ? options.letterSpacing / options.fontSize
          : 0,
    })
    .toPathData(3);
  if (String(options.fontStyle || "").toLowerCase().includes("italic")) {
    const skew = {
      a: 1,
      b: 0,
      c: -Math.tan((12 * Math.PI) / 180),
      d: 1,
      e: 0,
      f: 0,
    };
    return transformPath(
      path,
      matrixAround(skew, options.x, options.baseline),
    );
  }
  return path;
};

export const textToPath = async (
  text: string,
  options: TextOutlineOptions,
): Promise<string> => {
  if (!text) return "";
  const key = [
    text,
    options.fontSize,
    isBoldWeight(options.fontWeight),
    options.fontStyle || "normal",
    options.letterSpacing || 0,
  ].join("|");
  let outline = outlineCache.get(key);
  if (outline === undefined) {
    const font = await loadFont(isBoldWeight(options.fontWeight));
    outline = fontTextToPath(font, text, { ...options, x: 0, baseline: 0 });
    if (outlineCache.size >= 5_000) outlineCache.clear();
    outlineCache.set(key, outline);
  }
  return transformPath(outline, translateMatrix(options.x, options.baseline));
};

export const glyphToPath = (
  glyph: string,
  options: TextOutlineOptions,
): Promise<string> => textToPath(glyph, { ...options, letterSpacing: 0 });

export const measureText = async (
  text: string,
  options: Pick<TextOutlineOptions, "fontSize" | "fontWeight" | "letterSpacing">,
): Promise<number> => {
  const font = await loadFont(isBoldWeight(options.fontWeight));
  return (
    font.getAdvanceWidth(text, options.fontSize, { kerning: true }) +
    Math.max(0, Array.from(text).length - 1) * (options.letterSpacing || 0)
  );
};

export const fontBaselineRatio = async (bold = false) => {
  const font = await loadFont(bold);
  return {
    ascender: font.ascender / font.unitsPerEm,
    descender: font.descender / font.unitsPerEm,
  };
};
