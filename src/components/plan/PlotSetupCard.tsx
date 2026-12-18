import { Mic, Square } from 'lucide-react-native';
import { StyleSheet, View } from 'react-native';

import { usePlanPalette } from '@/components/plan/palette';
import { Body, Button, Card, Heading, Input, Label, Segmented } from '@/components/plan/ui';
import type { PlotUnit } from '@/services/api';

const UNITS = ['ft', 'm'] as const;

type Props = {
  length: string;
  breadth: string;
  unit: PlotUnit;
  onChangeLength: (value: string) => void;
  onChangeBreadth: (value: string) => void;
  onChangeUnit: (value: PlotUnit) => void;
  recording: boolean;
  busy: boolean;
  onToggleRecording: () => void;
};

/** Step 1: plot size, then a spoken description of the home. */
export function PlotSetupCard(props: Props) {
  const palette = usePlanPalette();
  const locked = props.recording || props.busy;
  return (
    <Card>
      <Heading>Your plot</Heading>
      <View style={styles.row}>
        <View style={styles.field}>
          <Label>Length (depth)</Label>
          <Input
            value={props.length}
            onChangeText={props.onChangeLength}
            keyboardType="decimal-pad"
            editable={!locked}
            maxLength={7}
            accessibilityLabel="Plot length"
          />
        </View>
        <View style={styles.field}>
          <Label>Breadth (front)</Label>
          <Input
            value={props.breadth}
            onChangeText={props.onChangeBreadth}
            keyboardType="decimal-pad"
            editable={!locked}
            maxLength={7}
            accessibilityLabel="Plot breadth"
          />
        </View>
        <View style={styles.unit}>
          <Label>Unit</Label>
          <Segmented options={UNITS} value={props.unit} onChange={props.onChangeUnit} disabled={locked} />
        </View>
      </View>

      <Heading>Describe your home</Heading>
      <Body muted>
        Say what you need, in English or Hinglish — for example “3BHK, east facing, attached bathroom in the
        master bedroom and a pooja room near the entrance”.
      </Body>
      <Button
        title={props.recording ? 'Stop & continue' : 'Start recording'}
        variant={props.recording ? 'recording' : 'primary'}
        icon={
          props.recording ? <Square size={15} color="#FFFFFF" fill="#FFFFFF" /> : <Mic size={17} color={palette.onPrimary} />
        }
        onPress={props.onToggleRecording}
        disabled={props.busy}
      />
    </Card>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: 10,
  },
  field: {
    flex: 1,
    gap: 6,
  },
  unit: {
    gap: 6,
  },
});
