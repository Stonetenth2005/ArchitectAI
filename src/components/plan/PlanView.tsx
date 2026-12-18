import { ArrowUp } from 'lucide-react-native';
import { useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';

import { FloorPlanSvg } from '@/components/FloorPlanSvg';
import { usePlanPalette } from '@/components/plan/palette';
import { Body, Button, Card, Heading, Input, MicButton } from '@/components/plan/ui';
import type { PlanVersion } from '@/services/api';

type Props = {
  plan: PlanVersion;
  recording: boolean;
  busy: boolean;
  onImproveText: (instruction: string) => void;
  onToggleVoiceImprove: () => void;
  /** Asks for confirmation, then returns to Plot Setup. */
  onStartOver: () => void;
};

/** Step 3: the drawing, plus a bar to change it by typing or speaking. */
export function PlanView({ plan, recording, busy, onImproveText, onToggleVoiceImprove, onStartOver }: Props) {
  const c = usePlanPalette();
  const [instruction, setInstruction] = useState('');
  const locked = busy || recording;
  const canSend = !locked && instruction.trim().length > 0;

  const send = () => {
    const text = instruction.trim();
    if (!text) return;
    setInstruction('');
    onImproveText(text);
  };

  return (
    <View style={styles.container}>
      <Card>
        <FloorPlanSvg plan={plan} />
      </Card>

      <Card>
        <Heading>Improve plan</Heading>
        <Body muted>Try “make the kitchen bigger” or “move pooja room left of bedroom 1”.</Body>
        <View style={styles.row}>
          <Input
            value={instruction}
            onChangeText={setInstruction}
            placeholder="What should change?"
            editable={!locked}
            returnKeyType="send"
            onSubmitEditing={send}
            accessibilityLabel="Improvement instruction"
          />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Send instruction"
            disabled={!canSend}
            onPress={send}
            style={({ pressed }) => [
              styles.send,
              { backgroundColor: c.primary },
              (pressed || !canSend) && styles.dimmed,
            ]}>
            <ArrowUp size={18} color={c.onPrimary} />
          </Pressable>
          <MicButton recording={recording} onPress={onToggleVoiceImprove} disabled={busy} label="Speak a change" />
        </View>
      </Card>

      <Button title="Start Over" variant="secondary" onPress={onStartOver} disabled={locked} />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    gap: 14,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  send: {
    width: 46,
    height: 46,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 8,
  },
  dimmed: {
    opacity: 0.5,
  },
});
