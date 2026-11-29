export interface VectorMatrix {
  a: number;
  b: number;
  c: number;
  d: number;
  e: number;
  f: number;
}

export interface VectorColor {
  red: number;
  green: number;
  blue: number;
  alpha: number;
}

export interface VectorPathCommand {
  kind: "path";
  data: string;
  fill?: VectorColor;
  stroke?: VectorColor;
  strokeWidth?: number;
  dashArray?: number[];
  opacity: number;
  clips: string[];
}

export interface VectorImageCommand {
  kind: "image";
  bytes: Uint8Array;
  format: "png" | "jpg";
  matrix: VectorMatrix;
  opacity: number;
  clips: string[];
  cacheKey: string;
}

export type VectorCommand = VectorPathCommand | VectorImageCommand;

export interface VectorPage {
  width: number;
  height: number;
  commands: VectorCommand[];
}

export interface VectorScene {
  pages: VectorPage[];
}

export interface VectorPdfDocument {
  save(filename: string): void;
  output(type: "blob"): Blob;
}
