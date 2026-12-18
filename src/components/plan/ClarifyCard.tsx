import { ArrowUpRight, Check, Quote } from 'lucide-react-native';
import { useState, type ReactNode } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import Animated, { FadeIn } from 'react-native-reanimated';

import { HammerOnMap } from '@/components/plan/Art';
import { usePlanPalette } from '@/components/plan/palette';
import { Aurora, Body, Button, Card, Chip, Composer, Heading, Message, ScreenTitle } from '@/components/plan/ui';
import type { ExtractedRequirements, ExtractedRoom, Plot } from '@/services/api';

type Props = {
  plot: Plot | null;
  requirements: ExtractedRequirements;
  recording: boolean;
  durationMillis: number;
  /** True while another mic button on the screen is recording. */
  micBusy: boolean;
  busy: boolean;
  /** An answer is being processed: the questions block shows its own loading animation. */
  updating: boolean;
  /** The last answer was understood; say so until the next one is sent. */
  acknowledged: boolean;
  /** Progress, error or note for the last action; shown just above the main button. */
  status?: ReactNode;
  onSendReply: (text: string) => void;
  onToggleVoiceReply: () => void;
  onGenerate: () => void;
  /** Asks for confirmation, then returns to Plot Setup. */
  onStartOver: () => void;
};

/** "pooja_room" -> "Pooja Room". */
const titleCase = (text: string): string =>
  text
    .replace(/[_-]+/g, ' ')
    .trim()
    .replace(/\b\w/g, (letter) => letter.toUpperCase());

/** Extra requirements of a room that do not fit in its chip. */
function roomNote(room: ExtractedRoom): string | null {
  const parts = [
    room.attachedTo ? `attached to ${titleCase(room.attachedTo).toLowerCase()}` : null,
    room.minAreaSqFt ? `at least ${room.minAreaSqFt} sq ft` : null,
    ...(room.preferences ?? []),
  ].filter(Boolean);
  return parts.length > 0 ? `${titleCase(room.type)}: ${parts.join(', ')}` : null;
}

/** Step 2: what was understood, the questions still open, a way to answer, and Generate. */
export function ClarifyCard(props: Props) {
  const c = usePlanPalette();
  const { plot, requirements, recording, busy } = props;
  const [reply, setReply] = useState('');
  const questions = requirements.ambiguities;
  const locked = busy || recording;
  // The plan is only drawn once every open question has an answer.
  const awaitingAnswers = questions.length > 0;
  const noRooms = requirements.rooms.length === 0;
  /** Why Generate cannot run right now, if it cannot. */
  const blocked = awaitingAnswers
    ? questions.length === 1
      ? 'Answer the question above first, then I can draw your plan. If you have no preference, just say “you decide”.'
      : `Answer the ${questions.length} questions above first, then I can draw your plan. If you have no preference, just say “you decide”.`
    : noRooms
      ? 'There are no rooms yet. Tell me which rooms you need in the box above.'
      : null;
  /** Generate was pressed while it could not run: spell the reason out instead of doing nothing. */
  const [pressedWhileBlocked, setPressedWhileBlocked] = useState(false);

  const send = () => {
    const text = reply.trim();
    if (!text) return;
    setReply('');
    props.onSendReply(text);
  };

  const facts = [
    plot ? `${plot.breadth} × ${plot.length} ${plot.unit} plot` : null,
    `${requirements.floors} floor${requirements.floors === 1 ? '' : 's'}`,
    requirements.facingDirection ? `${titleCase(requirements.facingDirection)} facing` : null,
  ]
    .filter(Boolean)
    .join('  ·  ');
  const notes = requirements.rooms.map(roomNote).filter((note): note is string => note !== null);

  return (
    <View style={styles.container}>
      <ScreenTitle lead="Here’s what" title="I understood" subtitle={facts} />

      <Card style={styles.quoteCard}>
        <View style={[styles.quoteIcon, { backgroundColor: c.primarySoft }]}>
          <Quote size={15} color={c.accent} />
        </View>
        <Text selectable style={[styles.quote, { color: c.text }]}>
          {requirements.transcript || 'No transcript for this plan.'}
        </Text>
      </Card>

      <Card>
        <Heading>Rooms</Heading>
        {requirements.rooms.length === 0 ? (
          <Body muted>No rooms yet. Tell me what you need below.</Body>
        ) : (
          <View style={styles.chips}>
            {requirements.rooms.map((room, index) => (
              <Chip key={`${room.type}-${index}`} label={`${titleCase(room.type)} ×${room.count}`} tone="accent" />
            ))}
          </View>
        )}
        {[...notes, ...requirements.generalPreferences].map((note, index) => (
          <Body key={index} muted>
            {note}
          </Body>
        ))}
      </Card>

      <Card>
        {props.updating ? (
          <Animated.View key="updating" entering={FadeIn.duration(220)} style={styles.working} accessibilityRole="progressbar">
            <HammerOnMap />
            <Text style={[styles.workingTitle, { color: c.text }]}>Working on your answer</Text>
            <Body muted>Updating your requirements…</Body>
          </Animated.View>
        ) : (
          <Animated.View key="questions" entering={FadeIn.duration(220)} style={styles.cardBody}>
            {props.acknowledged && (
              <View accessibilityLiveRegion="polite" style={[styles.acknowledged, { backgroundColor: c.surfaceMuted }]}>
                <View style={styles.check}>
                  <Aurora />
                  <Check size={18} color={c.onAurora} strokeWidth={2.5} />
                </View>
                <View style={styles.acknowledgedText}>
                  <Text style={[styles.acknowledgedTitle, { color: c.text }]}>
                    {awaitingAnswers ? 'Got it, that’s noted' : 'Got it, I understand your requirements'}
                  </Text>
                  <Body muted>
                    {awaitingAnswers
                      ? `Just ${questions.length === 1 ? 'one more question' : `${questions.length} more questions`} before I can draw the plan.`
                      : 'I have everything I need. Generate your floor plan when you’re ready.'}
                  </Body>
                </View>
              </View>
            )}

            <Heading>{awaitingAnswers ? 'A few questions' : 'Anything to add?'}</Heading>
            {awaitingAnswers ? (
              <View style={styles.questions}>
                {questions.map((question, index) => (
                  <View key={index} style={styles.question}>
                    <View style={[styles.bullet, { backgroundColor: c.accent }]} />
                    <Body>{question}</Body>
                  </View>
                ))}
              </View>
            ) : (
              !props.acknowledged && <Body muted>Nothing else is needed. You can still add or change something.</Body>
            )}
            <Composer
              value={reply}
              onChangeText={setReply}
              onSend={send}
              placeholder={awaitingAnswers ? 'Type your answer' : 'Add or change something'}
              recording={recording}
              durationMillis={props.durationMillis}
              onToggleMic={props.onToggleVoiceReply}
              disabled={busy}
              micDisabled={props.micBusy}
              accessibilityLabel="Reply"
              micLabel="Answer by voice"
            />
          </Animated.View>
        )}
      </Card>

      {props.status}

      <View style={styles.actions}>
        <Button
          title="Generate Floor Plan"
          badge={<ArrowUpRight size={20} color={c.onAurora} />}
          onPress={() => {
            if (blocked) setPressedWhileBlocked(true);
            else props.onGenerate();
          }}
          disabled={locked}
          inactive={blocked !== null}
        />
        {blocked !== null &&
          (pressedWhileBlocked ? (
            <Message kind="warning">{blocked}</Message>
          ) : (
            <Text style={[styles.hint, { color: c.textSecondary }]}>
              {awaitingAnswers ? 'Answer the open questions to generate your plan.' : 'Add at least one room to generate your plan.'}
            </Text>
          ))}
        <Button title="Start Over" variant="ghost" onPress={props.onStartOver} disabled={locked} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    gap: 18,
  },
  quoteCard: {
    flexDirection: 'row',
    gap: 12,
  },
  quoteIcon: {
    width: 30,
    height: 30,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 15,
  },
  quote: {
    flex: 1,
    fontSize: 16,
    lineHeight: 24,
    fontStyle: 'italic',
  },
  chips: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  cardBody: {
    gap: 14,
  },
  working: {
    alignItems: 'center',
    gap: 6,
    paddingVertical: 18,
  },
  workingTitle: {
    marginTop: 10,
    fontSize: 17,
    fontWeight: '700',
    letterSpacing: -0.2,
  },
  acknowledged: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    padding: 14,
    borderRadius: 20,
  },
  check: {
    width: 36,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 18,
    overflow: 'hidden',
  },
  acknowledgedText: {
    flex: 1,
    gap: 2,
  },
  acknowledgedTitle: {
    fontSize: 15,
    fontWeight: '700',
  },
  questions: {
    gap: 10,
  },
  question: {
    flexDirection: 'row',
    gap: 10,
  },
  bullet: {
    width: 6,
    height: 6,
    marginTop: 8,
    borderRadius: 3,
  },
  actions: {
    gap: 4,
  },
  hint: {
    paddingTop: 4,
    fontSize: 13,
    textAlign: 'center',
  },
});
