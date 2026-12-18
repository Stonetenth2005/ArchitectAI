import { useCallback, useEffect, useState } from 'react';
import { Alert, KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { ClarifyCard } from '@/components/plan/ClarifyCard';
import { usePlanPalette } from '@/components/plan/palette';
import { PlanView } from '@/components/plan/PlanView';
import { PlotSetupCard } from '@/components/plan/PlotSetupCard';
import { SavedPlansSheet } from '@/components/plan/SavedPlansSheet';
import { Busy, Button, Message, RecordingStatus } from '@/components/plan/ui';
import { BottomTabInset, MaxContentWidth } from '@/constants/theme';
import { useVoiceRecorder } from '@/hooks/useVoiceRecorder';
import {
  ApiError,
  clarifySession,
  extractFromAudio,
  generatePlan,
  getSession,
  improvePlan,
  type AudioInput,
  type ExtractedRequirements,
  type PlanVersion,
  type Plot,
  type PlotUnit,
  type SessionSummary,
} from '@/services/api';
import { clearActivePlan, loadActivePlan, loadPlan, savePlan } from '@/services/planCache';

/** setup: plot + first recording. review: what was understood + questions. plan: the drawing. */
type Stage = 'setup' | 'review' | 'plan';
/** Which button owns the recording in progress. */
type MicTarget = 'describe' | 'reply' | 'improve';

const DEFAULT_LENGTH = '40';
const DEFAULT_BREADTH = '30';

const START_OVER_TITLE = 'Start over?';
const START_OVER_MESSAGE =
  'This will clear the current screen and start a new plot. Your previous plan stays in Saved Plans.';

export default function HomeScreen() {
  const c = usePlanPalette();
  const mic = useVoiceRecorder();

  const [stage, setStage] = useState<Stage>('setup');
  const [length, setLength] = useState(DEFAULT_LENGTH);
  const [breadth, setBreadth] = useState(DEFAULT_BREADTH);
  const [unit, setUnit] = useState<PlotUnit>('ft');

  const [sessionId, setSessionId] = useState<string | null>(null);
  const [sessionPlot, setSessionPlot] = useState<Plot | null>(null);
  const [requirements, setRequirements] = useState<ExtractedRequirements | null>(null);
  const [plan, setPlan] = useState<PlanVersion | null>(null);

  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [micTarget, setMicTarget] = useState<MicTarget | null>(null);
  const [savedOpen, setSavedOpen] = useState(false);

  // Come back to the plan that was open when the app was last closed.
  useEffect(() => {
    let cancelled = false;
    void loadActivePlan().then((saved) => {
      if (cancelled || !saved) return;
      setPlan(saved);
      setSessionId(saved.sessionId);
      setSessionPlot(saved.plot.input);
      setStage((current) => (current === 'setup' ? 'plan' : current));
    });
    return () => {
      cancelled = true;
    };
  }, []);

  /** Runs one backend call with a busy label, turning failures into an inline message. */
  const run = useCallback(async (label: string, work: () => Promise<void>) => {
    setBusy(label);
    setError(null);
    setNotice(null);
    try {
      await work();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Something went wrong. Please try again.');
    } finally {
      setBusy(null);
    }
  }, []);

  /** Start recording for `target`, or stop and hand the audio to `onAudio`. */
  const toggleMic = async (target: MicTarget, onAudio: (audio: AudioInput) => void) => {
    if (mic.isRecording) {
      if (micTarget !== target) return;
      const audio = await mic.stopRecording();
      setMicTarget(null);
      if (audio) onAudio(audio);
      return;
    }
    setError(null);
    setNotice(null);
    if (await mic.startRecording()) setMicTarget(target);
  };

  const parsePlot = (): Plot | null => {
    const l = Number(length.replace(',', '.'));
    const b = Number(breadth.replace(',', '.'));
    return Number.isFinite(l) && Number.isFinite(b) && l > 0 && b > 0 ? { length: l, breadth: b, unit } : null;
  };

  const describeHome = () => {
    const plot = parsePlot();
    if (!plot) {
      setError('Enter the plot length and breadth as numbers greater than zero.');
      return;
    }
    void toggleMic('describe', (audio) =>
      run('Understanding your requirements…', async () => {
        const turn = await extractFromAudio({ ...audio, plot });
        setSessionId(turn.sessionId);
        setSessionPlot(plot);
        setRequirements(turn.requirements);
        setStage('review');
      })
    );
  };

  const reply = (input: { answerText: string } | AudioInput) => {
    if (!sessionId) return;
    void run('Updating your requirements…', async () => {
      const turn = await clarifySession({ sessionId, ...input });
      setRequirements(turn.requirements);
    });
  };

  const generate = () => {
    if (!sessionId) return;
    void run('Drawing your floor plan…', async () => {
      const generated = await generatePlan({ sessionId });
      setPlan(generated);
      setStage('plan');
      await savePlan(generated);
    });
  };

  const improve = (input: { instructionText: string } | AudioInput) => {
    if (!sessionId) return;
    void run('Updating the plan…', async () => {
      const result = await improvePlan({ sessionId, ...input });
      if (!result.changed) {
        setNotice(
          result.noSpeech
            ? 'No clear instruction detected in the audio. Please try again.'
            : `Nothing was changed. ${result.changeSummary}`
        );
        return;
      }
      setPlan(result);
      setNotice(result.changeSummary);
      await savePlan(result);
    });
  };

  /**
   * Back to an empty Plot Setup screen. Only this device's "active plan" pointer is cleared; the
   * session stays on the server and in Saved Plans.
   */
  const startNewPlan = () => {
    void mic.cancelRecording();
    mic.clearError();
    void clearActivePlan();
    setMicTarget(null);
    setSessionId(null);
    setSessionPlot(null);
    setRequirements(null);
    setPlan(null);
    setBusy(null);
    setError(null);
    setNotice(null);
    setLength(DEFAULT_LENGTH);
    setBreadth(DEFAULT_BREADTH);
    setUnit('ft');
    setStage('setup');
  };

  /** Asks first, because the screen being cleared may hold work the user has not finished. */
  const confirmStartOver = () => {
    if (Platform.OS === 'web') {
      // Alert.alert does nothing in a browser, so use the browser's own confirmation there.
      if (globalThis.confirm?.(`${START_OVER_TITLE}\n\n${START_OVER_MESSAGE}`)) startNewPlan();
      return;
    }
    Alert.alert(START_OVER_TITLE, START_OVER_MESSAGE, [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Start Over', style: 'destructive', onPress: startNewPlan },
    ]);
  };

  const openSaved = (session: SessionSummary) => {
    setSavedOpen(false);
    void mic.cancelRecording();
    setMicTarget(null);
    void run('Opening plan…', async () => {
      const cached = await loadPlan(session.sessionId);
      if (cached) {
        setSessionId(cached.sessionId);
        setSessionPlot(cached.plot.input);
        setPlan(cached);
        setStage('plan');
        await savePlan(cached); // marks it as the active plan
        return;
      }

      // No drawing on this device: reopen at the requirements, from where it can be generated.
      const detail = await getSession(session.sessionId);
      setSessionId(detail.sessionId);
      setSessionPlot(detail.plot);
      setRequirements({ ...detail.requirements, ambiguities: detail.ambiguities });
      setPlan(null);
      setStage('review');
      if (detail.status === 'generated') {
        setNotice(
          'The drawing for this plan is not stored on this device. Generate it again to see it; changes made after the first drawing will not be included.'
        );
      }
    });
  };

  const shownError = mic.error ?? error;
  const isBusy = busy !== null;

  return (
    <View style={[styles.screen, { backgroundColor: c.background }]}>
      <SafeAreaView style={styles.safeArea} edges={['top', 'left', 'right']}>
        <KeyboardAvoidingView style={styles.flex} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
          <ScrollView
            contentContainerStyle={styles.content}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}>
            <View style={styles.header}>
              <Text style={[styles.title, { color: c.text }]}>ArchitectAI</Text>
              <Pressable
                accessibilityRole="button"
                disabled={isBusy || mic.isRecording}
                onPress={() => setSavedOpen(true)}
                hitSlop={10}
                style={({ pressed }) => (pressed || isBusy || mic.isRecording) && styles.dimmed}>
                <Text style={[styles.link, { color: c.text }]}>Saved plans</Text>
              </Pressable>
            </View>

            {stage === 'setup' && (
              <PlotSetupCard
                length={length}
                breadth={breadth}
                unit={unit}
                onChangeLength={setLength}
                onChangeBreadth={setBreadth}
                onChangeUnit={setUnit}
                recording={mic.isRecording && micTarget === 'describe'}
                busy={isBusy}
                onToggleRecording={describeHome}
              />
            )}

            {stage === 'review' && requirements && (
              <ClarifyCard
                plot={sessionPlot}
                requirements={requirements}
                recording={mic.isRecording && micTarget === 'reply'}
                micBusy={mic.isRecording && micTarget !== 'reply'}
                busy={isBusy}
                onSendReply={(answerText) => reply({ answerText })}
                onToggleVoiceReply={() => void toggleMic('reply', reply)}
                onGenerate={generate}
              />
            )}

            {stage === 'plan' && plan && (
              <PlanView
                plan={plan}
                recording={mic.isRecording && micTarget === 'improve'}
                busy={isBusy}
                onImproveText={(instructionText) => improve({ instructionText })}
                onToggleVoiceImprove={() => void toggleMic('improve', improve)}
                onStartOver={confirmStartOver}
              />
            )}

            {mic.isRecording && <RecordingStatus durationMillis={mic.durationMillis} />}
            {busy && <Busy label={busy} />}
            {shownError && !isBusy && <Message kind="error">{shownError}</Message>}
            {notice && !isBusy && !shownError && <Message kind="notice">{notice}</Message>}

            {stage === 'review' && (
              <Button
                title="Start Over"
                variant="secondary"
                onPress={confirmStartOver}
                disabled={isBusy || mic.isRecording}
              />
            )}
          </ScrollView>
        </KeyboardAvoidingView>
      </SafeAreaView>

      <SavedPlansSheet visible={savedOpen} onClose={() => setSavedOpen(false)} onOpen={openSaved} />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    alignItems: 'center',
  },
  safeArea: {
    flex: 1,
    width: '100%',
    maxWidth: MaxContentWidth,
  },
  flex: {
    flex: 1,
  },
  content: {
    gap: 14,
    paddingHorizontal: 20,
    paddingTop: 16,
    paddingBottom: BottomTabInset + 32,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'baseline',
    justifyContent: 'space-between',
  },
  title: {
    fontSize: 24,
    fontWeight: '700',
    letterSpacing: -0.5,
  },
  link: {
    fontSize: 15,
    fontWeight: '600',
    textDecorationLine: 'underline',
  },
  dimmed: {
    opacity: 0.5,
  },
});
