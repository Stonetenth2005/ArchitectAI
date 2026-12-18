import { useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { Body, Button, Card, Heading, Input, Label, MicButton } from '@/components/plan/ui';
import type { ExtractedRequirements, Plot } from '@/services/api';

type Props = {
  plot: Plot | null;
  requirements: ExtractedRequirements;
  recording: boolean;
  /** True while another mic button on the screen is recording. */
  micBusy: boolean;
  busy: boolean;
  onSendReply: (text: string) => void;
  onToggleVoiceReply: () => void;
  onGenerate: () => void;
};

/** Step 2: what was understood, the questions still open, a way to answer, and Generate. */
export function ClarifyCard({ plot, requirements, recording, micBusy, busy, onSendReply, onToggleVoiceReply, onGenerate }: Props) {
  const [reply, setReply] = useState('');
  const questions = requirements.ambiguities;
  const locked = busy || recording;

  const send = () => {
    const text = reply.trim();
    if (!text) return;
    setReply('');
    onSendReply(text);
  };

  const summary = [
    plot ? `${plot.length} × ${plot.breadth} ${plot.unit} plot` : null,
    `${requirements.floors} floor${requirements.floors === 1 ? '' : 's'}`,
    requirements.facingDirection ? `${requirements.facingDirection} facing` : null,
  ]
    .filter(Boolean)
    .join('  ·  ');

  return (
    <Card>
      <Heading>What I understood</Heading>

      <View style={styles.section}>
        <Label>You said</Label>
        <Body selectable>{requirements.transcript ? `“${requirements.transcript}”` : '—'}</Body>
      </View>

      <View style={styles.section}>
        <Label>Rooms</Label>
        {requirements.rooms.length === 0 ? (
          <Body muted>No rooms yet.</Body>
        ) : (
          requirements.rooms.map((room, index) => (
            <Body key={`${room.type}-${index}`}>
              {room.count} × {room.type}
              {room.attachedTo ? ` (attached to ${room.attachedTo})` : ''}
              {room.minAreaSqFt ? ` · min ${room.minAreaSqFt} sq ft` : ''}
            </Body>
          ))
        )}
        <Body muted>{summary}</Body>
        {requirements.generalPreferences.length > 0 && <Body muted>{requirements.generalPreferences.join(', ')}</Body>}
      </View>

      <View style={styles.section}>
        <Label>{questions.length > 0 ? 'A few questions' : 'Questions'}</Label>
        {questions.length === 0 ? (
          <Body muted>Nothing else needed. You can still add or change something below.</Body>
        ) : (
          questions.map((question, index) => <Body key={index}>• {question}</Body>)
        )}
      </View>

      <View style={styles.replyRow}>
        <Input
          value={reply}
          onChangeText={setReply}
          placeholder={questions.length > 0 ? 'Type your answer' : 'Add or change something'}
          editable={!locked}
          returnKeyType="send"
          onSubmitEditing={send}
          accessibilityLabel="Reply"
        />
        <MicButton
          recording={recording}
          onPress={onToggleVoiceReply}
          disabled={busy || micBusy}
          label="Answer by voice"
        />
      </View>
      <Button title="Send reply" variant="secondary" onPress={send} disabled={locked || !reply.trim()} />

      <Button title="Generate floor plan" onPress={onGenerate} disabled={locked || requirements.rooms.length === 0} />
    </Card>
  );
}

const styles = StyleSheet.create({
  section: {
    gap: 4,
  },
  replyRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
});
