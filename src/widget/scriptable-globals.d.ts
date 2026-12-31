declare const args: { widgetParameter?: string };
declare const config: { widgetFamily?: string; runsInWidget?: boolean; runsInApp?: boolean };

interface ScriptableRequest {
  method: string;
  timeoutInterval: number;
  headers: Record<string, string>;
  response?: { statusCode: number };
  onRedirect?: (next: ScriptableRequest) => ScriptableRequest | null;
  loadJSON(): Promise<unknown>;
}

interface ScriptableFiles {
  documentsDirectory(): string;
  joinPath(directory: string, name: string): string;
  listContents(directory: string): string[];
  fileExists(path: string): boolean;
  isFileDownloaded(path: string): boolean;
  downloadFileFromiCloud(path: string): Promise<void>;
  readString(path: string): string | null;
  writeString(path: string, text: string): void;
  readImage(path: string): ScriptableImage | null;
}

declare const FileManager: {
  iCloud(): ScriptableFiles;
  local(): ScriptableFiles;
};

declare const Device: { isUsingDarkAppearance(): boolean };
declare class Color {
  constructor(hex: string);
  static dynamic(light: Color, dark: Color): Color;
}

declare class Font {
  static systemFont(size: number): Font;
  static mediumSystemFont(size: number): Font;
  static boldSystemFont(size: number): Font;
}

declare class Size {
  constructor(width: number, height: number);
}

declare class Point {
  constructor(x: number, y: number);
}

declare class Rect {
  constructor(x: number, y: number, width: number, height: number);
}

interface ScriptableImage {
  readonly size: Size;
}

declare class Path {
  addLines(points: Point[]): void;
}

declare class DrawContext {
  size: Size;
  opaque: boolean;
  respectScreenScale: boolean;
  setLineWidth(width: number): void;
  setStrokeColor(color: Color): void;
  strokeEllipse(rect: Rect): void;
  addPath(path: Path): void;
  strokePath(): void;
  getImage(): ScriptableImage;
}

interface WidgetText {
  font: Font;
  textColor: Color;
  lineLimit: number;
  minimumScaleFactor: number;
}

interface WidgetContainer {
  addText(text: string): WidgetText;
  addSpacer(length?: number): void;
  addStack(): WidgetStack;
  addImage(image: ScriptableImage): { imageSize: Size };
}

interface WidgetStack extends WidgetContainer {
  size: Size;
  backgroundImage: ScriptableImage;
  spacing: number;
  layoutHorizontally(): void;
  layoutVertically(): void;
  centerAlignContent(): void;
}

interface ListWidget extends WidgetContainer {
  backgroundColor: Color;
  backgroundImage: ScriptableImage;
  refreshAfterDate: Date;
  setPadding(top: number, leading: number, bottom: number, trailing: number): void;
}

declare const ListWidget: new () => ListWidget;
declare const Script: {
  setWidget(widget: ListWidget): void;
  complete(): void;
};
