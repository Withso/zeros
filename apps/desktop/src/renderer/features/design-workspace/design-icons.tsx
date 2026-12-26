// ============================================
// COMPONENT: Design icons
// PURPOSE: Every icon of the Design tab. With the staff switch for the new tab
//          on they are drawn from the Wonder set, otherwise from lucide.
// USED IN: features/design-workspace
// ============================================

import { createContext, forwardRef, useContext, type ReactNode, type Ref } from "react";
import * as W from "@wonder-design/icons-react";
import * as L from "lucide-react";

import { cn } from "../../shared/ui/cn";
import type { InspectorGlyphName } from "./design-layout-values";

export type DesignIcon = L.LucideIcon;
type IconProps = Omit<L.LucideProps, "ref">;

/** Set by DesignIconSet: whether the staff switch for the new tab is on. */
export const NewDesignIconsContext = createContext(false);

function drawWonder(
  Drawing: W.WonderIcon,
  { size: _size, strokeWidth, absoluteStrokeWidth: _absolute, className, ...props }: IconProps,
  ref: Ref<SVGSVGElement>,
) {
  // Only the large glyph of an empty state asks for a thin line.
  if (strokeWidth !== undefined && Number(strokeWidth) < 2) return <Drawing {...props} ref={ref} size={24} className={className} />;
  // The 16px drawings keep 2px of air. Without 1px of it they land on whole
  // pixels in the 14px box of a control, at the weight of a lucide glyph.
  return <Drawing {...props} ref={ref} size={16} viewBox="1 1 14 14" className={cn("overflow-visible", className)} />;
}

const wonderIcon = (Drawing: W.WonderIcon) => forwardRef<SVGSVGElement, IconProps>(function DesignIcon(props, ref) {
  return drawWonder(Drawing, props, ref);
});

const designIcon = (Lucide: DesignIcon, Drawing: W.WonderIcon): DesignIcon => forwardRef<SVGSVGElement, IconProps>(function DesignIcon(props, ref) {
  return useContext(NewDesignIconsContext) ? drawWonder(Drawing, props, ref) : <Lucide {...props} ref={ref} />;
});

/** The set has no layers and no note: both on its grid, with its 1px line. */
const lines = (d: string): W.IconNode => [["path", { stroke: "currentColor", strokeLinecap: "round", strokeLinejoin: "round", d }]];
const LayersDrawing = W.createWonderIcon("Layers", {
  16: lines("M3.12 5.04L7 2.81A2 2 0 0 1 9 2.81L12.88 5.04A1.25 1.25 0 0 1 12.88 7.21L9 9.44A2 2 0 0 1 7 9.44L3.12 7.21A1.25 1.25 0 0 1 3.12 5.04ZM4.5 8L3.12 8.79A1.25 1.25 0 0 0 3.12 10.96L7 13.19A2 2 0 0 0 9 13.19L12.88 10.96A1.25 1.25 0 0 0 12.88 8.79L11.5 8"),
});
const NoteDrawing = W.createWonderIcon("Note", {
  16: lines("M9.5 13.5H4.5A2 2 0 0 1 2.5 11.5V4.5A2 2 0 0 1 4.5 2.5H11.5A2 2 0 0 1 13.5 4.5V9.5L9.5 13.5ZM9.5 13.5V11A1.5 1.5 0 0 1 11 9.5H13.5"),
});

/** Signs that have to differ in grey too: the outline of the set's instance,
 * filled for a variant, and four of them for the main component. */
const filled = (d: string): W.IconNode => [["path", { fill: "currentColor", d }]];
const MainComponentDrawing = W.createWonderIcon("MainComponent", {
  16: filled(([[8, 4], [12, 8], [8, 12], [4, 8]] as const).map(([x, y]) =>
    `M${x - 0.7} ${y - 2.3}A.99 .99 0 0 1 ${x + 0.7} ${y - 2.3}L${x + 2.3} ${y - 0.7}A.99 .99 0 0 1 ${x + 2.3} ${y + 0.7}L${x + 0.7} ${y + 2.3}A.99 .99 0 0 1 ${x - 0.7} ${y + 2.3}L${x - 2.3} ${y + 0.7}A.99 .99 0 0 1 ${x - 2.3} ${y - 0.7}Z`).join("")),
});
const ComponentVariantDrawing = W.createWonderIcon("ComponentVariant", {
  16: filled("M6.59 2.34A2 2 0 0 1 9.41 2.34L13.66 6.59A2 2 0 0 1 13.66 9.41L9.41 13.66A2 2 0 0 1 6.59 13.66L2.34 9.41A2 2 0 0 1 2.34 6.59Z"),
});

/** The set draws its right sidebar with the panel at the left. */
const PanelDrawing: W.WonderIcon = forwardRef(function PanelDrawing({ className, ...props }, ref) {
  return <W.SidebarRight {...props} ref={ref} className={cn("-scale-x-100", className)} />;
});

// Icons of the new tab alone.
export const Adjust = wonderIcon(W.Adjust);
export const Agent = wonderIcon(W.Agent);
export const Layers = wonderIcon(LayersDrawing);

export const AlertTriangle = designIcon(L.AlertTriangle, W.Warning);
export const AlignCenter = designIcon(L.AlignCenter, W.TextAlignCenter);
export const AlignHorizontalDistributeCenter = designIcon(L.AlignHorizontalDistributeCenter, W.DistributeHorizontal);
export const AlignHorizontalJustifyCenter = designIcon(L.AlignHorizontalJustifyCenter, W.AlignHorizontalCenter);
export const AlignHorizontalJustifyEnd = designIcon(L.AlignHorizontalJustifyEnd, W.AlignRight);
export const AlignHorizontalJustifyStart = designIcon(L.AlignHorizontalJustifyStart, W.AlignLeft);
export const AlignJustify = designIcon(L.AlignJustify, W.TextAlignJustify);
export const AlignLeft = designIcon(L.AlignLeft, W.TextAlignLeft);
export const AlignRight = designIcon(L.AlignRight, W.TextAlignRight);
export const AlignVerticalDistributeCenter = designIcon(L.AlignVerticalDistributeCenter, W.DistributeVertical);
export const AlignVerticalJustifyCenter = designIcon(L.AlignVerticalJustifyCenter, W.AlignVerticalCenter);
export const AlignVerticalJustifyEnd = designIcon(L.AlignVerticalJustifyEnd, W.AlignBottom);
export const AlignVerticalJustifyStart = designIcon(L.AlignVerticalJustifyStart, W.AlignTop);
export const AppWindow = designIcon(L.AppWindow, W.AppWindow);
export const ArrowLeft = designIcon(L.ArrowLeft, W.ArrowLeft);
export const ArrowRight = designIcon(L.ArrowRight, W.ArrowRight);
export const ArrowUpRight = designIcon(L.ArrowUpRight, W.ExternalLink);
export const Blend = designIcon(L.Blend, W.Drop);
export const Bold = designIcon(L.Bold, W.Bold);
export const BookOpen = designIcon(L.BookOpen, W.Book);
export const Box = designIcon(L.Box, W.Model);
export const Braces = designIcon(L.Braces, W.CurlyBrackets);
export const Check = designIcon(L.Check, W.Check);
export const ChevronDown = designIcon(L.ChevronDown, W.ChevronDown);
export const ChevronRight = designIcon(L.ChevronRight, W.ChevronRight);
export const ChevronUp = designIcon(L.ChevronUp, W.ChevronUp);
export const CircleAlert = designIcon(L.CircleAlert, W.Warning);
export const CircleCheck = designIcon(L.CircleCheck, W.CircleCheckFilled);
export const CirclePause = designIcon(L.CirclePause, W.Pause);
export const CircleX = designIcon(L.CircleX, W.CircleCross);
export const ClipboardPaste = designIcon(L.ClipboardPaste, W.Clipboard);
export const Clock3 = designIcon(L.Clock3, W.Recent);
export const Columns3 = designIcon(L.Columns3, W.FlexRow);
export const Component = designIcon(L.Component, W.Component);
export const Copy = designIcon(L.Copy, W.Copy);
export const Diamond = designIcon(L.Diamond, W.ComponentInstance);
export const Download = designIcon(L.Download, W.Download);
export const Ellipsis = designIcon(L.Ellipsis, W.More);
export const ExternalLink = designIcon(L.ExternalLink, W.ExternalLink);
export const BringToFront = wonderIcon(W.BringToFront);
export const SendToBack = wonderIcon(W.BringToBack);
export const Duplicate = wonderIcon(W.Duplicate);
export const Italic = wonderIcon(W.Italic);
export const Eye = designIcon(L.Eye, W.Eye);
export const EyeClosed = designIcon(L.EyeClosed, W.Hidden);
export const File = designIcon(L.File, W.File);
export const FileCode = designIcon(L.FileCode, W.File);
export const FileCode2 = designIcon(L.FileCode2, W.File);
export const FileImage = designIcon(L.FileImage, W.Image);
export const FileText = designIcon(L.FileText, W.File);
export const FlipHorizontal = designIcon(L.FlipHorizontal, W.FlipHorizontal);
export const FlipVertical = designIcon(L.FlipVertical, W.FlipVertical);
export const Folder = designIcon(L.Folder, W.Folder);
export const FolderGit2 = designIcon(L.FolderGit2, W.GitBranch);
export const FolderOpen = designIcon(L.FolderOpen, W.Folder);
export const Frame = designIcon(L.Frame, W.FrameTool);
export const Grid2X2 = designIcon(L.Grid2X2, W.Grid);
export const Hand = designIcon(L.Hand, W.Hand);
export const Hash = designIcon(L.Hash, W.ShapeNumber);
export const Image = designIcon(L.Image, W.Image);
export const ListCollapse = designIcon(L.ListCollapse, W.CollapseLayer);
export const LoaderCircle = designIcon(L.LoaderCircle, W.Loader);
export const LocateFixed = designIcon(L.LocateFixed, W.Target);
export const Maximize = designIcon(L.Maximize, W.ResizeToFill);
export const MessageSquarePlus = designIcon(L.MessageSquarePlus, W.Agent);
export const Minimize = designIcon(L.Minimize, W.ResizeToFit);
export const Minus = designIcon(L.Minus, W.Minus);
export const MoreHorizontal = designIcon(L.MoreHorizontal, W.More);
export const MousePointer2 = designIcon(L.MousePointer2, W.Move);
export const MousePointerClick = designIcon(L.MousePointerClick, W.AppWindowCursor);
export const MoveHorizontal = designIcon(L.MoveHorizontal, W.SpaceBetween);
export const Palette = designIcon(L.Palette, W.ColorPalette);
export const Pause = designIcon(L.Pause, W.Pause);
export const PenTool = designIcon(L.PenTool, W.Pen);
export const Pencil = designIcon(L.Pencil, W.Pencil);
export const Percent = designIcon(L.Percent, W.Percent);
export const Pipette = designIcon(L.Pipette, W.Eyedropper);
export const Play = designIcon(L.Play, W.Play);
export const Plus = designIcon(L.Plus, W.Plus);
export const Redo2 = designIcon(L.Redo2, W.Redo);
export const RefreshCw = designIcon(L.RefreshCw, W.Retry);
export const RotateCcw = designIcon(L.RotateCcw, W.Reset);
export const RotateCw = designIcon(L.RotateCw, W.Refresh);
export const Rows3 = designIcon(L.Rows3, W.FlexColumn);
export const Ruler = designIcon(L.Ruler, W.FixedWidth);
export const Scan = designIcon(L.Scan, W.AbsolutePosition);
export const ScanSearch = designIcon(L.ScanSearch, W.Capture);
export const Search = designIcon(L.Search, W.Search);
export const Settings2 = designIcon(L.Settings2, W.Settings);
export const Shrink = designIcon(L.Shrink, W.ResizeToFit);
export const SlidersHorizontal = designIcon(L.SlidersHorizontal, W.Settings);
export const Sparkles = designIcon(L.Sparkles, W.Agent);
export const Spline = designIcon(L.Spline, W.Svg);
export const Square = designIcon(L.Square, W.Square);
export const SquareDashed = designIcon(L.SquareDashed, W.BorderNone);
export const SquarePlus = designIcon(L.SquarePlus, W.FrameTool);
export const SquareRoundCorner = designIcon(L.SquareRoundCorner, W.RadiusTopLeft);
export const StretchHorizontal = designIcon(L.StretchHorizontal, W.FlexRow);
export const StretchVertical = designIcon(L.StretchVertical, W.FlexColumn);
export const Strikethrough = designIcon(L.Strikethrough, W.StrikeThrough);
export const SwatchBook = designIcon(L.SwatchBook, W.ThemeSystem);
export const Timer = designIcon(L.Timer, W.Recent);
export const Trash2 = designIcon(L.Trash2, W.Trash);
export const TriangleAlert = designIcon(L.TriangleAlert, W.Warning);
export const TriangleRight = designIcon(L.TriangleRight, W.Rotation);
export const Type = designIcon(L.Type, W.Text);
export const Underline = designIcon(L.Underline, W.Underline);
export const Undo2 = designIcon(L.Undo2, W.Undo);
export const Unlink = designIcon(L.Unlink, W.Unlink);
export const Unplug = designIcon(L.Unplug, W.Unlink);
export const Variable = designIcon(L.Variable, W.Variable);
export const WrapText = designIcon(L.WrapText, W.AutoLayout);
export const X = designIcon(L.X, W.Close);
export const StickyNote = designIcon(L.StickyNote, NoteDrawing);

// One lucide glyph with several meanings has a drawing for each of them.
export const ActualSize = designIcon(L.Maximize, W.Maximize);
export const AlignTextBottom = designIcon(L.AlignVerticalJustifyEnd, W.TextAlignBottom);
export const AlignTextMiddle = designIcon(L.AlignVerticalJustifyCenter, W.TextAlignMiddle);
export const AlignTextTop = designIcon(L.AlignVerticalJustifyStart, W.TextAlignTop);
export const Blur = designIcon(L.Sun, W.Blur);
export const ComponentVariant = designIcon(L.Component, ComponentVariantDrawing);
export const ComponentsSection = designIcon(L.Box, W.Component);
export const ControlSizeSection = designIcon(L.RectangleHorizontal, W.FixedHeight);
export const DesignSystemGlyph = designIcon(L.SwatchBook, W.Book);
export const DropShadow = designIcon(L.Sun, W.DropShadowMid);
export const FillHeight = designIcon(L.Scan, W.HeightFill);
export const FillWidth = designIcon(L.Scan, W.WidthFill);
export const FitFrame = designIcon(L.Scan, W.ResizeToFit);
export const FitView = designIcon(L.Maximize, W.ResizeToFit);
export const FixedHeight = designIcon(L.Maximize2, W.FixedHeight);
export const FixedWidth = designIcon(L.Maximize2, W.FixedWidth);
export const FlowColumn = designIcon(L.ArrowDown, W.FlexColumn);
export const FlowNone = designIcon(L.Square, W.Freeform);
export const FlowRow = designIcon(L.ArrowRight, W.FlexRow);
export const HugHeight = designIcon(L.Minimize2, W.HeightHug);
export const HugWidth = designIcon(L.Minimize2, W.WidthHug);
export const InnerShadow = designIcon(L.Sun, W.InnerShadow);
export const MainComponent = designIcon(L.Component, MainComponentDrawing);
export const Overrides = designIcon(L.Layers, W.InfoCircle);
export const RotateQuarter = designIcon(L.RotateCw, W.Rotate);
export const SeveralLayers = designIcon(L.Layers, W.SelectSimilar);
export const ShadowSection = designIcon(L.Layers2, W.DropShadowMid);
export const SpacingSection = designIcon(L.Ruler, W.GapHorizontal);
export const Stop = designIcon(L.Square, W.StopCircleFilled);
export const StylePanel = designIcon(L.SlidersHorizontal, PanelDrawing);
export const TextShadow = designIcon(L.Sun, W.TextShadow);
export const ZIndexSection = designIcon(L.Layers, W.BringToFront);

/** Labels of the inspector. Indent, word spacing and font stretch are not in
 * the set and keep our own drawings. */
const GLYPHS: Partial<Record<InspectorGlyphName, W.WonderIcon>> = {
  opacity: W.Opacity,
  radius: W.RadiusTopLeft,
  corners: W.RadiusAll,
  "padding-x": W.PaddingHorizontal,
  "padding-y": W.PaddingVertical,
  "padding-top": W.PaddingTop,
  "padding-right": W.PaddingRight,
  "padding-bottom": W.PaddingBottom,
  "padding-left": W.PaddingLeft,
  gap: W.GapHorizontal,
  "gap-y": W.GapVertical,
  rotation: W.Rotation,
  "line-height": W.LineHeight,
  "letter-spacing": W.LetterSpacing,
  "stroke-weight": W.StrokeWeight,
  "radius-tl": W.RadiusTopLeft,
  "radius-tr": W.RadiusTopRight,
  "radius-br": W.RadiusBottomRight,
  "radius-bl": W.RadiusBottomLeft,
  "font-size": W.FontSize,
};

export function DesignGlyph({ name, className, children }: { name: InspectorGlyphName; className: string; children: ReactNode }) {
  const Drawing = useContext(NewDesignIconsContext) ? GLYPHS[name] : undefined;
  return Drawing ? drawWonder(Drawing, { className }, null) : children;
}
