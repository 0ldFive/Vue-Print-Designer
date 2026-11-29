import { SVGPathData } from "svg-pathdata";
import type { VectorColor, VectorMatrix } from "./types";

export const identityMatrix = (): VectorMatrix => ({
  a: 1,
  b: 0,
  c: 0,
  d: 1,
  e: 0,
  f: 0,
});

export const multiplyMatrix = (
  left: VectorMatrix,
  right: VectorMatrix,
): VectorMatrix => ({
  a: left.a * right.a + left.c * right.b,
  b: left.b * right.a + left.d * right.b,
  c: left.a * right.c + left.c * right.d,
  d: left.b * right.c + left.d * right.d,
  e: left.a * right.e + left.c * right.f + left.e,
  f: left.b * right.e + left.d * right.f + left.f,
});

export const translateMatrix = (x: number, y: number): VectorMatrix => ({
  ...identityMatrix(),
  e: x,
  f: y,
});

export const scaleMatrix = (x: number, y = x): VectorMatrix => ({
  ...identityMatrix(),
  a: x,
  d: y,
});

export const matrixAround = (
  matrix: VectorMatrix,
  x: number,
  y: number,
): VectorMatrix =>
  multiplyMatrix(
    multiplyMatrix(translateMatrix(x, y), matrix),
    translateMatrix(-x, -y),
  );

export const matrixFromDom = (matrix: DOMMatrix): VectorMatrix => ({
  a: matrix.a,
  b: matrix.b,
  c: matrix.c,
  d: matrix.d,
  e: matrix.e,
  f: matrix.f,
});

export const matrixScale = (matrix: VectorMatrix): number => {
  const scale = Math.sqrt(Math.abs(matrix.a * matrix.d - matrix.b * matrix.c));
  return Number.isFinite(scale) && scale > 0 ? scale : 1;
};

export const transformPath = (data: string, matrix: VectorMatrix): string =>
  new SVGPathData(data)
    .matrix(matrix.a, matrix.b, matrix.c, matrix.d, matrix.e, matrix.f)
    .encode();

export const normalizePath = (data: string): SVGPathData =>
  new SVGPathData(data)
    .toAbs()
    .normalizeHVZ()
    .normalizeST()
    .qtToC()
    .aToC();

const finite = (value: number, fallback = 0) =>
  Number.isFinite(value) ? value : fallback;

export const rectPath = (
  x: number,
  y: number,
  width: number,
  height: number,
  radius = 0,
): string => {
  x = finite(x);
  y = finite(y);
  width = Math.max(0, finite(width));
  height = Math.max(0, finite(height));
  const r = Math.max(0, Math.min(radius, width / 2, height / 2));
  if (r === 0) {
    return `M${x} ${y}H${x + width}V${y + height}H${x}Z`;
  }
  const k = 0.5522847498307936;
  const right = x + width;
  const bottom = y + height;
  return [
    `M${x + r} ${y}`,
    `H${right - r}`,
    `C${right - r + k * r} ${y} ${right} ${y + r - k * r} ${right} ${y + r}`,
    `V${bottom - r}`,
    `C${right} ${bottom - r + k * r} ${right - r + k * r} ${bottom} ${right - r} ${bottom}`,
    `H${x + r}`,
    `C${x + r - k * r} ${bottom} ${x} ${bottom - r + k * r} ${x} ${bottom - r}`,
    `V${y + r}`,
    `C${x} ${y + r - k * r} ${x + r - k * r} ${y} ${x + r} ${y}`,
    "Z",
  ].join("");
};

export const ellipsePath = (
  cx: number,
  cy: number,
  rx: number,
  ry: number,
): string => {
  const k = 0.5522847498307936;
  return [
    `M${cx - rx} ${cy}`,
    `C${cx - rx} ${cy - k * ry} ${cx - k * rx} ${cy - ry} ${cx} ${cy - ry}`,
    `C${cx + k * rx} ${cy - ry} ${cx + rx} ${cy - k * ry} ${cx + rx} ${cy}`,
    `C${cx + rx} ${cy + k * ry} ${cx + k * rx} ${cy + ry} ${cx} ${cy + ry}`,
    `C${cx - k * rx} ${cy + ry} ${cx - rx} ${cy + k * ry} ${cx - rx} ${cy}`,
    "Z",
  ].join("");
};

const clamp = (value: number, min = 0, max = 1) =>
  Math.max(min, Math.min(max, value));

const namedColors: Record<string, [number, number, number]> = {
  black: [0, 0, 0],
  white: [255, 255, 255],
  red: [255, 0, 0],
  green: [0, 128, 0],
  blue: [0, 0, 255],
  yellow: [255, 255, 0],
  gray: [128, 128, 128],
  grey: [128, 128, 128],
};

export const parseColor = (
  input: string | null | undefined,
): VectorColor | undefined => {
  if (!input) return undefined;
  const value = input.trim().toLowerCase();
  if (!value || value === "transparent" || value === "none") return undefined;
  let alpha = 1;
  let channels: number[] | undefined;
  const hex = value.match(/^#([\da-f]{3,8})$/i)?.[1];
  if (hex) {
    const expanded =
      hex.length <= 4
        ? hex
            .split("")
            .map((part) => part + part)
            .join("")
        : hex;
    channels = [0, 2, 4].map((offset) =>
      Number.parseInt(expanded.slice(offset, offset + 2), 16),
    );
    if (expanded.length === 8) {
      alpha = Number.parseInt(expanded.slice(6, 8), 16) / 255;
    }
  } else {
    const functional = value.match(/^rgba?\((.*)\)$/)?.[1];
    if (functional) {
      const parts = functional
        .replace(/\//g, " ")
        .split(/[\s,]+/)
        .filter(Boolean);
      channels = parts.slice(0, 3).map((part) =>
        part.endsWith("%")
          ? (Number.parseFloat(part) / 100) * 255
          : Number.parseFloat(part),
      );
      if (parts[3]) {
        alpha = parts[3].endsWith("%")
          ? Number.parseFloat(parts[3]) / 100
          : Number.parseFloat(parts[3]);
      }
    } else if (namedColors[value]) {
      channels = namedColors[value];
    }
  }
  if (!channels || channels.length < 3 || channels.some(Number.isNaN)) {
    return undefined;
  }
  return {
    red: clamp(channels[0] / 255),
    green: clamp(channels[1] / 255),
    blue: clamp(channels[2] / 255),
    alpha: clamp(Number.isFinite(alpha) ? alpha : 1),
  };
};
