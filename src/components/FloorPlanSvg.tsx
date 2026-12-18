import { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import Svg, { G, Line, Rect, Text as SvgText } from 'react-native-svg';

import { usePlanPalette, type PlanPalette } from '@/components/plan/palette';
import type { PlacedRoom, PlanVersion } from '@/services/api';

type Props = {
  plan: Pick<PlanVersion, 'plot' | 'rooms' | 'validation' | 'versionNumber'>;
};

// Space around the drawing for the dimension labels, in px.
const MARGIN = { top: 10, right: 10, bottom: 44, left: 30 };
/** The drawing is never taller than this multiple of its width, however deep the plot is. */
const MAX_HEIGHT_RATIO = 1.5;

const MAX_FONT = 11;
const MIN_FONT = 5;
/** Average glyph width as a fraction of the font size, for fitting text into a room. */
const GLYPH_WIDTH = 0.56;
const LINE_HEIGHT = 1.25;

const trim = (n: number): string => String(Number(n.toFixed(1)));

function fillFor(room: PlacedRoom, c: PlanPalette): string {
  if (room.type.includes('pooja') || room.type.includes('bath')) return c.roomAccent;
  if (room.zone === 'public') return c.roomPublic;
  if (room.zone === 'private') return c.roomPrivate;
  return c.roomService;
}

/**
 * Chooses what to write inside a room and how large, so text never spills over the walls.
 * Tries "label + dimensions", then the label alone, then the label one word per line.
 */
function fitLabel(room: PlacedRoom, widthPx: number, heightPx: number): { lines: string[]; fontSize: number } {
  const dims = `${trim(room.width)} × ${trim(room.height)}`;
  const fontFor = (lines: string[]) => {
    const longest = Math.max(...lines.map((line) => line.length));
    return Math.min(
      MAX_FONT,
      (widthPx * 0.9) / (longest * GLYPH_WIDTH),
      (heightPx * 0.86) / (lines.length * LINE_HEIGHT)
    );
  };

  const candidates = [[room.label, dims], [room.label], room.label.split(' ')];
  let best = { lines: candidates[0]!, fontSize: fontFor(candidates[0]!) };
  for (const lines of candidates) {
    const fontSize = fontFor(lines);
    if (fontSize >= 7.5) return { lines, fontSize };
    if (fontSize > best.fontSize) best = { lines, fontSize };
  }
  return { lines: best.lines, fontSize: Math.max(MIN_FONT, best.fontSize) };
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
  const { plot, rooms, validation, versionNumber } = plan;

  const available = Math.max(0, width - MARGIN.left - MARGIN.right);
  const scale = plot.width > 0 && plot.height > 0
    ? Math.min(available / plot.width, (width * MAX_HEIGHT_RATIO) / plot.height)
    : 0;
  const drawWidth = plot.width * scale;
  const drawHeight = plot.height * scale;
  const left = MARGIN.left + (available - drawWidth) / 2;
  const top = MARGIN.top;
  const bottom = top + drawHeight;

  const toX = (feet: number) => left + feet * scale;
  /** Feet measured from the front of the plot -> screen y (front at the bottom). */
  const toY = (feetFromFront: number) => bottom - feetFromFront * scale;

  const gridStep = Math.max(plot.width, plot.height) > 80 ? 10 : 5;
  const gridX: number[] = [];
  for (let x = gridStep; x < plot.width; x += gridStep) gridX.push(x);
  const gridY: number[] = [];
  for (let y = gridStep; y < plot.height; y += gridStep) gridY.push(y);

  const issues = [
    ...validation.errors.map((text) => ({ text, severe: true })),
    ...validation.unsatisfiedConstraints.map((item) => ({
      text: `Not met: ${item.description}.${item.reason ? ` ${item.reason}` : ''}`,
      severe: false,
    })),
    ...validation.warnings.map((text) => ({ text, severe: false })),
  ];

  return (
    <View style={styles.container}>
      <View style={styles.meta}>
        <View style={[styles.badge, { backgroundColor: c.primary }]}>
          <Text style={[styles.badgeLabel, { color: c.onPrimary }]}>v{versionNumber}</Text>
        </View>
        <Text style={[styles.metaText, { color: c.text }]}>{trim(validation.utilizationPercent)}% of plot used</Text>
        <Text style={[styles.metaText, { color: c.textSecondary }]}>
          {rooms.length} room{rooms.length === 1 ? '' : 's'}
        </Text>
        {!validation.isValid && <Text style={[styles.metaText, { color: c.danger }]}>Needs attention</Text>}
      </View>

      <View onLayout={(event) => setWidth(event.nativeEvent.layout.width)}>
        {width > 0 && scale > 0 && (
          <Svg
            width={width}
            height={bottom + MARGIN.bottom}
            viewBox={`0 0 ${width} ${bottom + MARGIN.bottom}`}
            accessibilityLabel={`Floor plan version ${versionNumber} with ${rooms.length} rooms`}>
            {/* Plot */}
            <Rect x={left} y={top} width={drawWidth} height={drawHeight} fill={c.plotFill} />
            {gridX.map((x) => (
              <Line key={`gx${x}`} x1={toX(x)} y1={top} x2={toX(x)} y2={bottom} stroke={c.grid} strokeWidth={1} />
            ))}
            {gridY.map((y) => (
              <Line key={`gy${y}`} x1={left} y1={toY(y)} x2={left + drawWidth} y2={toY(y)} stroke={c.grid} strokeWidth={1} />
            ))}

            {/* Rooms */}
            {rooms.map((room) => {
              const w = room.width * scale;
              const h = room.height * scale;
              const x = toX(room.x);
              const y = toY(room.y + room.height);
              const { lines, fontSize } = fitLabel(room, w, h);
              const lineHeight = fontSize * LINE_HEIGHT;
              const firstBaseline = y + h / 2 - ((lines.length - 1) * lineHeight) / 2 + fontSize * 0.35;
              return (
                <G key={room.id}>
                  <Rect x={x} y={y} width={w} height={h} fill={fillFor(room, c)} stroke={c.wall} strokeWidth={1.25} />
                  {lines.map((line, index) => (
                    <SvgText
                      key={index}
                      x={x + w / 2}
                      y={firstBaseline + index * lineHeight}
                      fontSize={fontSize}
                      fontWeight={index === 0 || lines.length !== 2 ? '600' : '400'}
                      fill={index === 0 || lines.length !== 2 ? c.text : c.textSecondary}
                      textAnchor="middle">
                      {line}
                    </SvgText>
                  ))}
                </G>
              );
            })}

            {/* Plot boundary on top so room walls never hide it */}
            <Rect x={left} y={top} width={drawWidth} height={drawHeight} fill="none" stroke={c.wall} strokeWidth={2} />

            {/* Dimensions: breadth along the front, length up the left side */}
            <SvgText x={left + drawWidth / 2} y={bottom + 15} fontSize={11} fill={c.textSecondary} textAnchor="middle">
              {`${trim(plot.input.breadth)} ${plot.input.unit}`}
            </SvgText>
            <SvgText
              x={left - 10}
              y={top + drawHeight / 2}
              fontSize={11}
              fill={c.textSecondary}
              textAnchor="middle"
              transform={`rotate(-90 ${left - 10} ${top + drawHeight / 2})`}>
              {`${trim(plot.input.length)} ${plot.input.unit}`}
            </SvgText>

            {/* Road side */}
            <Line x1={left} y1={bottom + 24} x2={left + drawWidth} y2={bottom + 24} stroke={c.textSecondary} strokeWidth={1} strokeDasharray="6 4" />
            <SvgText
              x={left + drawWidth / 2}
              y={bottom + 38}
              fontSize={9}
              fontWeight="600"
              letterSpacing={1.2}
              fill={c.textSecondary}
              textAnchor="middle">
              FRONT / ROAD
            </SvgText>
          </Svg>
        )}
      </View>

      <Text style={[styles.caption, { color: c.textSecondary }]}>Room sizes are in feet (width × depth).</Text>

      {issues.length > 0 && (
        <View style={[styles.issues, { borderColor: c.border }]}>
          {issues.map((issue, index) => (
            <Text key={index} style={[styles.issue, { color: issue.severe ? c.danger : c.textSecondary }]}>
              • {issue.text}
            </Text>
          ))}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    gap: 10,
  },
  meta: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 10,
  },
  badge: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 4,
  },
  badgeLabel: {
    fontSize: 12,
    fontWeight: '700',
  },
  metaText: {
    fontSize: 13,
    fontWeight: '500',
  },
  caption: {
    fontSize: 11,
  },
  issues: {
    gap: 4,
    paddingTop: 10,
    borderTopWidth: StyleSheet.hairlineWidth * 2,
  },
  issue: {
    fontSize: 12,
    lineHeight: 17,
  },
});
