import { useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import Animated, { FadeIn } from 'react-native-reanimated';

import { FloorPlanSvg } from '@/components/FloorPlanSvg';
import { usePlanPalette } from '@/components/plan/palette';
import { Button, Card, Chip, Composer, Message, StatusPill } from '@/components/plan/ui';
import type { PlanVersion } from '@/services/api';

const trim = (n: number): string => String(Number(n.toFixed(1)));

type PlanViewProps = {
  plan: PlanVersion;
  /** Feedback on the last change, e.g. what changed or why nothing did. */
  notice: string | null;
  /** True while a request is running or the mic is recording. */
  locked: boolean;
  /** Asks for confirmation, then returns to Plot Setup. */
  onStartOver: () => void;
};

/** Step 3, scrolling part: status strip, the drawing, anything worth flagging, and Start Over. */
export function PlanView({ plan, notice, locked, onStartOver }: PlanViewProps) {
  const c = usePlanPalette();
  const { plot, rooms, validation, versionNumber } = plan;

  const issues = [
    ...validation.errors,
    ...validation.unsatisfiedConstraints.map(
      (item) => `Not met: ${item.description}.${item.reason ? ` ${item.reason}` : ''}`
    ),
    ...validation.warnings,
  ];
  const legend = [
    { label: 'Living', color: c.roomPublic },
    { label: 'Private', color: c.roomPrivate },
    { label: 'Wet & utility', color: c.roomService },
    ...(rooms.some((room) => room.type.includes('pooja')) ? [{ label: 'Pooja', color: c.roomAccent }] : []),
  ];

  return (
    <View style={styles.container}>
      <View style={styles.strip}>
        <StatusPill label={`v${versionNumber}`} tone="accent" />
        <StatusPill label={`${trim(validation.utilizationPercent)}% used`} />
        <StatusPill label={`${rooms.length} room${rooms.length === 1 ? '' : 's'}`} />
        {!validation.isValid && <StatusPill label="Needs attention" tone="danger" />}
        <Text style={[styles.plotSize, { color: c.textSecondary }]}>
          {trim(plot.input.breadth)} × {trim(plot.input.length)} {plot.input.unit}
        </Text>
      </View>

      <Card style={styles.canvas}>
        <FloorPlanSvg plan={plan} />
        <View style={styles.legend}>
          {legend.map((item) => (
            <View key={item.label} style={styles.legendItem}>
              <View style={[styles.swatch, { backgroundColor: item.color, borderColor: c.wall }]} />
              <Text style={[styles.legendLabel, { color: c.textSecondary }]}>{item.label}</Text>
            </View>
          ))}
        </View>
      </Card>

      {notice && (
        <Animated.View key={notice} entering={FadeIn.duration(220)}>
          <Message kind="notice">{notice}</Message>
        </Animated.View>
      )}
      {issues.length > 0 && (
        <Animated.View entering={FadeIn.duration(220)}>
          <Message kind={validation.errors.length > 0 ? 'error' : 'warning'}>
            {issues.map((issue, index) => (
              <Text
                key={index}
                selectable
                style={[styles.issue, { color: index < validation.errors.length ? c.danger : c.warning }]}>
                {issue}
              </Text>
            ))}
          </Message>
        </Animated.View>
      )}

      <Button title="Start Over" variant="ghost" onPress={onStartOver} disabled={locked} />
    </View>
  );
}

/** Ready-made instructions, worded for the rooms this plan actually has. */
function suggestionsFor(plan: PlanVersion): string[] {
  const kitchen = plan.rooms.find((room) => room.type.includes('kitchen'))?.label.toLowerCase();
  const bedroom = plan.rooms.find((room) => room.type.includes('bed'))?.label.toLowerCase();
  return [
    kitchen ? `Widen ${kitchen} by 2 ft` : null,
    kitchen && bedroom ? `Swap ${kitchen} & ${bedroom}` : null,
    'Fill to edge',
    bedroom ? `Make ${bedroom} bigger` : null,
  ].filter((text): text is string => text !== null);
}

type ImproveBarProps = {
  plan: PlanVersion;
  recording: boolean;
  durationMillis: number;
  busy: boolean;
  onImproveText: (instruction: string) => void;
  onToggleVoiceImprove: () => void;
};

/** Step 3, pinned part: one-tap suggestions and a pill to type or speak a change. */
export function ImproveBar({ plan, recording, durationMillis, busy, onImproveText, onToggleVoiceImprove }: ImproveBarProps) {
  const [instruction, setInstruction] = useState('');
  const locked = busy || recording;

  const send = () => {
    const text = instruction.trim();
    if (!text) return;
    setInstruction('');
    onImproveText(text);
  };

  return (
    <View style={styles.bar}>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        style={styles.suggestionScroll}
        contentContainerStyle={styles.suggestions}>
        {suggestionsFor(plan).map((text) => (
          <Chip key={text} label={text} onPress={() => onImproveText(text)} disabled={locked} />
        ))}
      </ScrollView>
      <Composer
        value={instruction}
        onChangeText={setInstruction}
        onSend={send}
        placeholder="Ask for a change…"
        recording={recording}
        durationMillis={durationMillis}
        onToggleMic={onToggleVoiceImprove}
        disabled={busy}
        accessibilityLabel="Improvement instruction"
        micLabel="Speak a change"
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    gap: 14,
  },
  strip: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 8,
  },
  plotSize: {
    marginLeft: 'auto',
    fontSize: 13,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
  },
  canvas: {
    paddingHorizontal: 14,
    paddingTop: 16,
    paddingBottom: 14,
    gap: 10,
  },
  legend: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'center',
    columnGap: 14,
    rowGap: 6,
  },
  legendItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  swatch: {
    width: 10,
    height: 10,
    borderRadius: 3,
    borderWidth: StyleSheet.hairlineWidth,
  },
  legendLabel: {
    fontSize: 12,
    fontWeight: '500',
  },
  issue: {
    fontSize: 14,
    lineHeight: 20,
  },
  bar: {
    gap: 10,
  },
  suggestionScroll: {
    flexGrow: 0,
    // Let the chips scroll to the screen edge, past the bar's side padding.
    marginHorizontal: -16,
  },
  suggestions: {
    gap: 8,
    paddingHorizontal: 16,
  },
});
