import { Check, Lock } from 'lucide-react-native';
import { StyleSheet, Text, View } from 'react-native';

import { BlueprintArt } from '@/components/plan/Art';
import { usePlanPalette } from '@/components/plan/palette';
import { Aurora, Card, formatDuration, Heading, MicButton, NumberTile, ScreenTitle, Segmented } from '@/components/plan/ui';
import type { PlotUnit } from '@/services/api';

const UNITS = ['ft', 'm'] as const;

type Props = {
  length: string;
  breadth: string;
  unit: PlotUnit;
  onChangeLength: (value: string) => void;
  onChangeBreadth: (value: string) => void;
  onChangeUnit: (value: PlotUnit) => void;
  /** Both plot dimensions are filled in with valid numbers: step 1 is complete. */
  plotReady: boolean;
  recording: boolean;
  durationMillis: number;
  busy: boolean;
  onToggleRecording: () => void;
};

/** Numbered marker for a step: a tick once done, a lock while the step before it is unfinished. */
function StepBadge({ number, state }: { number: number; state: 'current' | 'done' | 'locked' }) {
  const c = usePlanPalette();
  if (state === 'done') {
    return (
      <View style={styles.badge}>
        <Aurora />
        <Check size={14} color={c.onAurora} strokeWidth={3} />
      </View>
    );
  }
  if (state === 'locked') {
    return (
      <View style={[styles.badge, { backgroundColor: c.inkCardInset }]}>
        <Lock size={12} color={c.onInkCardMuted} />
      </View>
    );
  }
  return (
    <View style={[styles.badge, { backgroundColor: c.primary }]}>
      <Text style={[styles.badgeNumber, { color: c.onPrimary }]}>{number}</Text>
    </View>
  );
}

/**
 * Steps 1 and 2. The plot's width and depth come first; describing the home by voice stays
 * locked until both are filled in.
 */
export function PlotSetupCard(props: Props) {
  const c = usePlanPalette();
  const locked = props.recording || props.busy;
  return (
    <View style={styles.container}>
      <View style={styles.hero}>
        <ScreenTitle lead="Design your" title="dream home" subtitle="First the plot size, then tell me what you need." />
        <BlueprintArt />
      </View>

      <Card>
        <View style={styles.cardHeader}>
          <View style={styles.stepTitle}>
            <StepBadge number={1} state={props.plotReady ? 'done' : 'current'} />
            <Heading>Plot size</Heading>
          </View>
          <Segmented options={UNITS} value={props.unit} onChange={props.onChangeUnit} disabled={locked} />
        </View>
        <View style={styles.tiles}>
          <NumberTile
            label="Width · front"
            unit={props.unit}
            value={props.breadth}
            onChangeText={props.onChangeBreadth}
            placeholder="0"
            editable={!locked}
            accessibilityLabel="Plot width, along the front"
          />
          <NumberTile
            label="Depth · front to back"
            unit={props.unit}
            value={props.length}
            onChangeText={props.onChangeLength}
            placeholder="0"
            editable={!locked}
            accessibilityLabel="Plot depth, front to back"
          />
        </View>
        {!props.plotReady && (
          <Text style={[styles.stepHint, { color: c.textSecondary }]}>
            Enter both the width and the depth of your plot to continue.
          </Text>
        )}
      </Card>

      <Card
        dark
        style={[
          styles.voiceCard,
          !props.plotReady && styles.lockedCard,
          props.recording && { borderColor: c.recording, boxShadow: c.shadowGlow },
        ]}>
        <View style={styles.voiceStep}>
          <StepBadge number={2} state={props.plotReady ? 'current' : 'locked'} />
          <Text style={[styles.voiceStepLabel, { color: c.onInkCardMuted }]}>
            {props.plotReady ? 'Step 2' : 'Step 2 · locked'}
          </Text>
        </View>
        <MicButton
          recording={props.recording}
          onPress={props.onToggleRecording}
          disabled={props.busy || !props.plotReady}
          label="Describe your home by voice"
          size={84}
        />
        <View style={styles.voiceText}>
          <Text accessibilityLiveRegion="polite" style={[styles.voiceTitle, { color: c.onInkCard }]}>
            {props.recording ? `Listening…  ${formatDuration(props.durationMillis)}` : 'Describe your home'}
          </Text>
          <Text style={[styles.voiceHint, { color: c.onInkCardMuted }]}>
            {!props.plotReady
              ? 'Fill in the plot width and depth above first'
              : props.recording
                ? 'Tap to stop and continue'
                : 'Tap the mic and speak in English or Hinglish'}
          </Text>
        </View>
        {props.plotReady && !props.recording && (
          <View style={[styles.example, { backgroundColor: c.inkCardInset }]}>
            <Text style={[styles.exampleText, { color: c.onInkCardMuted }]}>
              “3BHK, east facing, attached bathroom in the master bedroom and a pooja room near the entrance.”
            </Text>
          </View>
        )}
      </Card>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    gap: 18,
  },
  hero: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  badge: {
    width: 24,
    height: 24,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 12,
    overflow: 'hidden',
  },
  badgeNumber: {
    fontSize: 13,
    fontWeight: '800',
  },
  stepTitle: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  stepHint: {
    fontSize: 13,
  },
  lockedCard: {
    opacity: 0.55,
  },
  voiceStep: {
    alignSelf: 'flex-start',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginTop: -10,
  },
  voiceStepLabel: {
    fontSize: 12,
    fontWeight: '700',
    letterSpacing: 0.8,
    textTransform: 'uppercase',
  },
  cardHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  tiles: {
    flexDirection: 'row',
    gap: 12,
  },
  voiceCard: {
    alignItems: 'center',
    gap: 18,
    paddingTop: 30,
    paddingBottom: 22,
  },
  voiceText: {
    alignItems: 'center',
    gap: 4,
  },
  voiceTitle: {
    fontSize: 20,
    fontWeight: '700',
    letterSpacing: -0.3,
    fontVariant: ['tabular-nums'],
  },
  voiceHint: {
    fontSize: 14,
    textAlign: 'center',
  },
  example: {
    alignSelf: 'stretch',
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderRadius: 18,
  },
  exampleText: {
    fontSize: 14,
    lineHeight: 21,
    fontStyle: 'italic',
  },
});
