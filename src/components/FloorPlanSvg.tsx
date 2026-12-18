import { useState } from 'react';
import { View } from 'react-native';
import Svg, { Circle, Defs, G, Line, Path, Pattern, Rect, Text as SvgText } from 'react-native-svg';

import { usePlanPalette, type PlanPalette } from '@/components/plan/palette';
import type { Door, PlacedRoom, PlanVersion } from '@/services/api';

type Props = {
  plan: Pick<PlanVersion, 'plot' | 'rooms' | 'doors' | 'versionNumber'>;
};

// Space around the drawing for the dimension lines, in px.
const MARGIN = { top: 6, right: 6, bottom: 50, left: 30 };
/** The drawing is never taller than this multiple of its width, however deep the plot is. */
const MAX_HEIGHT_RATIO = 1.5;

const MAX_FONT = 11;
/** Preferred smallest label size; below it a more compact layout is tried first. */
const READABLE_FONT = 7.5;
/** Labels that would have to be smaller than this are left out rather than drawn illegibly. */
const MIN_FONT = 4.5;
/** The "12 × 10 ft" line is drawn this much smaller than the room name. */
const DIMS_SCALE = 0.85;
/** Average glyph width as a fraction of the font size, for fitting text into a room. */
const GLYPH_WIDTH = 0.57;
const LINE_HEIGHT = 1.25;
const DIMENSION_FONT = 10.5;

const trim = (n: number): string => String(Number(n.toFixed(1)));

const WET_TYPES = ['bath', 'toilet', 'wash', 'utility', 'laundry'];

function fillFor(room: PlacedRoom, c: PlanPalette): string {
  if (room.type.includes('pooja')) return c.roomAccent;
  if (room.zone === 'service' || WET_TYPES.some((wet) => room.type.includes(wet))) return c.roomService;
  return room.zone === 'public' ? c.roomPublic : c.roomPrivate;
}

/** Breaks a label into its two most even lines ("Pooja Room 1" -> "Pooja" / "Room 1"). */
function splitInTwo(label: string): string[] | null {
  const words = label.split(' ').filter(Boolean);
  let best: string[] | null = null;
  for (let i = 1; i < words.length; i += 1) {
    const lines = [words.slice(0, i).join(' '), words.slice(i).join(' ')];
    const longest = Math.max(lines[0]!.length, lines[1]!.length);
    if (!best || longest < Math.max(best[0]!.length, best[1]!.length)) best = lines;
  }
  return best;
}

type LabelFit = {
  name: string[];
  dims: string | null;
  fontSize: number;
  /** Drawn reading bottom-to-top, for tall narrow rooms. */
  rotated: boolean;
};

/**
 * Chooses what to write inside a room and how large, so text never touches the walls.
 * Prefers the name on one line with the size underneath, then the name on two lines, then
 * dropping the size, and finally turning the text sideways in a tall narrow room.
 */
function fitLabel(room: PlacedRoom, widthPx: number, heightPx: number): LabelFit | null {
  const dims = `${trim(room.width)} × ${trim(room.height)} ft`;
  const twoLines = splitInTwo(room.label);
  const layouts: Pick<LabelFit, 'name' | 'dims'>[] = [
    { name: [room.label], dims },
    ...(twoLines ? [{ name: twoLines, dims }] : []),
    { name: [room.label], dims: null },
    ...(twoLines ? [{ name: twoLines, dims: null }] : []),
  ];

  const fontFor = (layout: Pick<LabelFit, 'name' | 'dims'>, w: number, h: number) => {
    const widest = Math.max(...layout.name.map((line) => line.length), layout.dims ? layout.dims.length * DIMS_SCALE : 0);
    const rows = layout.name.length + (layout.dims ? DIMS_SCALE : 0);
    return Math.min(MAX_FONT, (Math.min(w * 0.9, w - 6)) / (widest * GLYPH_WIDTH), (Math.min(h * 0.86, h - 6)) / (rows * LINE_HEIGHT));
  };

  const orientations = heightPx > widthPx * 1.4 ? [false, true] : [false];
  let best: LabelFit | null = null;
  for (const rotated of orientations) {
    for (const layout of layouts) {
      const fontSize = rotated ? fontFor(layout, heightPx, widthPx) : fontFor(layout, widthPx, heightPx);
      if (fontSize >= READABLE_FONT) return { ...layout, fontSize, rotated };
      if (!best || fontSize > best.fontSize) best = { ...layout, fontSize, rotated };
    }
  }
  return best && best.fontSize >= MIN_FONT ? best : null;
}

/**
 * Architectural-style floor plan.
 *
 * Backend coordinates are feet from the plot's FRONT-LEFT corner, with y running toward the
 * back. Screen y runs downward, so y is flipped here: the front (road / entrance) sits at the
 * bottom of the drawing and "above" a room is further up the screen, as on a printed plan.
 */
export function FloorPlanSvg({ plan }: Props) {
  const c = usePlanPalette();
  const [width, setWidth] = useState(0);
  const { plot, rooms, versionNumber } = plan;
  const doors = plan.doors ?? [];

  const available = Math.max(0, width - MARGIN.left - MARGIN.right);
  const scale = plot.width > 0 && plot.height > 0
    ? Math.min(available / plot.width, (width * MAX_HEIGHT_RATIO) / plot.height)
    : 0;
  const drawWidth = plot.width * scale;
  const drawHeight = plot.height * scale;
  const left = MARGIN.left + (available - drawWidth) / 2;
  const top = MARGIN.top;
  const bottom = top + drawHeight;
  const right = left + drawWidth;

  const toX = (feet: number) => left + feet * scale;
  /** Feet measured from the front of the plot -> screen y (front at the bottom). */
  const toY = (feetFromFront: number) => bottom - feetFromFront * scale;

  /**
   * Screen geometry of a door: the opening in the wall, the leaf standing open at 90 degrees from
   * its hinge into the room, and the quarter-circle the leaf sweeps back to the other jamb.
   */
  const doorShape = (door: Door) => {
    const along = door.orientation === 'horizontal' ? { x: door.width, y: 0 } : { x: 0, y: door.width };
    const start = { x: toX(door.x), y: toY(door.y) };
    const end = { x: toX(door.x + along.x), y: toY(door.y + along.y) };
    const hinge = { x: toX(door.hinge.x), y: toY(door.hinge.y) };
    // The jamb the door closes against is whichever end of the opening is not the hinge.
    const hingeAtStart = Math.abs(door.hinge.x - door.x) + Math.abs(door.hinge.y - door.y) < door.width / 2;
    const jamb = hingeAtStart ? end : start;
    // In plan coordinates "up" is +y (toward the back); toY flips it for the screen.
    const swing = {
      up: { x: 0, y: door.width },
      down: { x: 0, y: -door.width },
      left: { x: -door.width, y: 0 },
      right: { x: door.width, y: 0 },
    }[door.swingInward];
    const leaf = { x: toX(door.hinge.x + swing.x), y: toY(door.hinge.y + swing.y) };
    const radius = door.width * scale;
    // Sweep the short way round from the open leaf to the jamb (screen y points down).
    const cross = (leaf.x - hinge.x) * (jamb.y - hinge.y) - (leaf.y - hinge.y) * (jamb.x - hinge.x);
    const arc = `M ${leaf.x} ${leaf.y} A ${radius} ${radius} 0 0 ${cross > 0 ? 1 : 0} ${jamb.x} ${jamb.y}`;
    return { start, end, hinge, leaf, arc };
  };

  // Dimension lines: frontage under the plot, depth up its left side. Each line is broken
  // around its label and closed with a short tick at both ends.
  const frontLabel = `${trim(plot.input.breadth)} ${plot.input.unit}`;
  const depthLabel = `${trim(plot.input.length)} ${plot.input.unit}`;
  const gapFor = (label: string) => (label.length * DIMENSION_FONT * GLYPH_WIDTH) / 2 + 6;
  const frontY = bottom + 16;
  const depthX = left - 16;
  const midX = left + drawWidth / 2;
  const midY = top + drawHeight / 2;
  const frontGap = Math.min(gapFor(frontLabel), drawWidth / 2);
  const depthGap = Math.min(gapFor(depthLabel), drawHeight / 2);
  const dimension = { stroke: c.textTertiary, strokeWidth: 1 };

  return (
    <View onLayout={(event) => setWidth(event.nativeEvent.layout.width)}>
      {width > 0 && scale > 0 && (
        <Svg
          width={width}
          height={bottom + MARGIN.bottom}
          viewBox={`0 0 ${width} ${bottom + MARGIN.bottom}`}
          accessibilityLabel={`Floor plan version ${versionNumber} with ${rooms.length} rooms`}>
          <Defs>
            <Pattern id="empty-plot" width={7} height={7} patternUnits="userSpaceOnUse">
              <Circle cx={1.5} cy={1.5} r={0.7} fill={c.grid} />
            </Pattern>
          </Defs>

          {/* Plot: anything not covered by a room shows as dotted empty ground */}
          <Rect x={left} y={top} width={drawWidth} height={drawHeight} fill={c.plotFill} />
          <Rect x={left} y={top} width={drawWidth} height={drawHeight} fill="url(#empty-plot)" />

          {/* Rooms */}
          {rooms.map((room) => {
            const w = room.width * scale;
            const h = room.height * scale;
            const x = toX(room.x);
            const y = toY(room.y + room.height);
            const cx = x + w / 2;
            const cy = y + h / 2;
            const label = fitLabel(room, w, h);

            const lines = label
              ? [
                  ...label.name.map((text) => ({ text, size: label.fontSize, strong: true })),
                  ...(label.dims ? [{ text: label.dims, size: label.fontSize * DIMS_SCALE, strong: false }] : []),
                ]
              : [];
            let cursor = cy - (lines.reduce((sum, line) => sum + line.size, 0) * LINE_HEIGHT) / 2;

            return (
              <G key={room.id}>
                <Rect x={x} y={y} width={w} height={h} fill={fillFor(room, c)} stroke={c.wall} strokeWidth={1.25} />
                <G transform={label?.rotated ? `rotate(-90 ${cx} ${cy})` : undefined}>
                  {lines.map((line, index) => {
                    const baseline = cursor + (line.size * LINE_HEIGHT) / 2 + line.size * 0.35;
                    cursor += line.size * LINE_HEIGHT;
                    return (
                      <SvgText
                        key={index}
                        x={cx}
                        y={baseline}
                        fontSize={line.size}
                        fontWeight={line.strong ? '600' : '400'}
                        fill={line.strong ? c.text : c.textSecondary}
                        textAnchor="middle">
                        {line.text}
                      </SvgText>
                    );
                  })}
                </G>
              </G>
            );
          })}

          {/* Plot boundary on top so room walls never hide it */}
          <Rect x={left} y={top} width={drawWidth} height={drawHeight} fill="none" stroke={c.wall} strokeWidth={1.5} />

          {/* Doors: a gap in the wall, the open leaf, and its swing */}
          {doors.map((door) => {
            const { start, end, hinge, leaf, arc } = doorShape(door);
            const main = door.kind === 'main_entrance';
            return (
              <G key={door.id}>
                <Line x1={start.x} y1={start.y} x2={end.x} y2={end.y} stroke={c.surface} strokeWidth={3.5} />
                <Path
                  d={arc}
                  fill="none"
                  stroke={main ? c.accent : c.textSecondary}
                  strokeWidth={0.8}
                  strokeDasharray="2 2"
                  opacity={main ? 0.9 : 0.7}
                />
                <Line
                  x1={hinge.x}
                  y1={hinge.y}
                  x2={leaf.x}
                  y2={leaf.y}
                  stroke={main ? c.accent : c.wall}
                  strokeWidth={main ? 2.25 : 1.25}
                  strokeLinecap="round"
                />
              </G>
            );
          })}

          {/* Frontage */}
          <Line x1={left} y1={frontY} x2={midX - frontGap} y2={frontY} {...dimension} />
          <Line x1={midX + frontGap} y1={frontY} x2={right} y2={frontY} {...dimension} />
          <Line x1={left} y1={frontY - 4} x2={left} y2={frontY + 4} {...dimension} />
          <Line x1={right} y1={frontY - 4} x2={right} y2={frontY + 4} {...dimension} />
          <SvgText x={midX} y={frontY + DIMENSION_FONT * 0.35} fontSize={DIMENSION_FONT} fontWeight="500" fill={c.textSecondary} textAnchor="middle">
            {frontLabel}
          </SvgText>

          {/* Depth */}
          <Line x1={depthX} y1={top} x2={depthX} y2={midY - depthGap} {...dimension} />
          <Line x1={depthX} y1={midY + depthGap} x2={depthX} y2={bottom} {...dimension} />
          <Line x1={depthX - 4} y1={top} x2={depthX + 4} y2={top} {...dimension} />
          <Line x1={depthX - 4} y1={bottom} x2={depthX + 4} y2={bottom} {...dimension} />
          <SvgText
            x={depthX}
            y={midY + DIMENSION_FONT * 0.35}
            fontSize={DIMENSION_FONT}
            fontWeight="500"
            fill={c.textSecondary}
            textAnchor="middle"
            transform={`rotate(-90 ${depthX} ${midY})`}>
            {depthLabel}
          </SvgText>

          {/* Road side */}
          <SvgText
            x={midX}
            y={bottom + 40}
            fontSize={8.5}
            fontWeight="600"
            letterSpacing={1.8}
            fill={c.textTertiary}
            textAnchor="middle">
            FRONT / ROAD
          </SvgText>
        </Svg>
      )}
    </View>
  );
}
