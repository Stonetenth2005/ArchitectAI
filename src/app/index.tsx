import { Image } from 'expo-image';
import { Bookmark } from 'lucide-react-native';
import { useCallback, useEffect, useRef, useState, type ComponentRef } from 'react';
import { Alert, Keyboard, KeyboardAvoidingView, Platform, ScrollView, StyleSheet, Text, View } from 'react-native';
import Animated, { FadeInDown } from 'react-native-reanimated';
import { SafeAreaView } from 'react-native-safe-area-context';

import { Backdrop } from '@/components/plan/Art';
import { ClarifyCard } from '@/components/plan/ClarifyCard';
import { GeneratingOverlay } from '@/components/plan/GeneratingOverlay';
import { usePlanPalette } from '@/components/plan/palette';
import { ImproveBar, PlanView } from '@/components/plan/PlanView';
import { PlotSetupCard } from '@/components/plan/PlotSetupCard';
import { SavedPlansSheet } from '@/components/plan/SavedPlansSheet';
import { Busy, Message, PressableScale } from '@/components/plan/ui';
import { BottomTabInset, MaxContentWidth } from '@/constants/theme';
import { recordingToAudioInput, useVoiceRecorder, type Recording } from '@/hooks/useVoiceRecorder';
import {
  ApiError,
  clarifySession,
  describeError,
  extractPlanFromAudioAsync,
  generatePlan,
  getSession,
  improvePlan,
  type AudioInput,
  type ErrorDescription,
  type ExtractionStatus,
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

// The plot starts empty: filling it in is the first step, and nothing else unlocks until it is done.
const DEFAULT_LENGTH = '';
const DEFAULT_BREADTH = '';

/** The four steps, in the only order they can be done. Each needs the one before it to be complete. */
const STEP_NAMES = ['Plot size', 'Describe your home', 'Answer the questions', 'Your floor plan'] as const;

/** True while the on-screen keyboard is up (it then covers the tab bar). */
function useKeyboardVisible(): boolean {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const ios = Platform.OS === 'ios';
    const show = Keyboard.addListener(ios ? 'keyboardWillShow' : 'keyboardDidShow', () => setVisible(true));
    const hide = Keyboard.addListener(ios ? 'keyboardWillHide' : 'keyboardDidHide', () => setVisible(false));
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);
  return visible;
}

/** What the progress line says while the first recording is on its way to becoming requirements. */
const EXTRACTION_LABELS: Record<ExtractionStatus, string> = {
  uploading: 'Uploading audio…',
  queued: 'Queued…',
  processing: 'Analyzing floor plan brief…',
};

const START_OVER_TITLE = 'Start over?';
const START_OVER_MESSAGE =
  'This will clear the current screen and start a new plot. Your previous plan stays in Saved Plans.';

export default function HomeScreen() {
  const c = usePlanPalette();
  const mic = useVoiceRecorder();
  const keyboardVisible = useKeyboardVisible();
  const scrollRef = useRef<ComponentRef<typeof ScrollView>>(null);

  const [stage, setStage] = useState<Stage>('setup');
  const [length, setLength] = useState(DEFAULT_LENGTH);
  const [breadth, setBreadth] = useState(DEFAULT_BREADTH);
  const [unit, setUnit] = useState<PlotUnit>('ft');

  const [sessionId, setSessionId] = useState<string | null>(null);
  const [sessionPlot, setSessionPlot] = useState<Plot | null>(null);
  const [requirements, setRequirements] = useState<ExtractedRequirements | null>(null);
  const [plan, setPlan] = useState<PlanVersion | null>(null);

  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<ErrorDescription | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [micTarget, setMicTarget] = useState<MicTarget | null>(null);
  const [savedOpen, setSavedOpen] = useState(false);
  /** Answering the open questions: in progress, or just understood (until the next answer). */
  const [clarify, setClarify] = useState<'idle' | 'updating' | 'understood'>('idle');
  /** The full-screen loading screen is up: the first plan is being drawn, until it is on screen. */
  const [loading, setLoading] = useState(false);
  /** The request behind the loading screen is done and its result is on screen: fade it out. */
  const [loadingDone, setLoadingDone] = useState(false);
  /** Lets the wait for the first recording's result be abandoned (leaving the screen, starting over). */
  const extraction = useRef<AbortController | null>(null);

  useEffect(() => () => extraction.current?.abort(), []);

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

  // Each step starts at its top.
  useEffect(() => {
    scrollRef.current?.scrollTo({ y: 0, animated: false });
  }, [stage]);

  /** Runs one backend call with a busy label, turning failures into an inline message. */
  const run = useCallback(async (label: string, work: () => Promise<void>) => {
    setBusy(label);
    setError(null);
    setNotice(null);
    try {
      await work();
    } catch (err) {
      // Something the app itself abandoned is not a failure to report.
      if (!(err instanceof ApiError && err.isCancelled)) setError(describeError(err));
    } finally {
      setBusy(null);
    }
  }, []);

  /** Like `run`, behind the full-screen loading screen. Only the first drawing of a plan uses it. */
  const runWithLoadingScreen = useCallback(
    (label: string, work: () => Promise<void>) => {
      Keyboard.dismiss();
      setLoadingDone(false);
      setLoading(true);
      void run(label, work).finally(() => {
        // Hold the loading screen for two more frames, so the result (or the error) is laid out
        // and painted underneath before it starts to fade away.
        requestAnimationFrame(() => requestAnimationFrame(() => setLoadingDone(true)));
      });
    },
    [run]
  );

  const hideLoadingScreen = useCallback(() => {
    setLoading(false);
    setLoadingDone(false);
  }, []);

  /** A plan action was asked for with no session behind it. Should not happen; never fail silently. */
  const reportLostSession = () =>
    setError({
      title: 'App problem',
      text: 'The app has lost track of this plan’s session, so it cannot continue. Tap Start Over and describe the home again.',
    });

  /** Start recording for `target`, or stop and hand the recording to `onRecording`. */
  const toggleMic = async (target: MicTarget, onRecording: (recording: Recording) => void) => {
    if (mic.isRecording) {
      if (micTarget !== target) return;
      const recording = await mic.stopRecording();
      setMicTarget(null);
      if (recording) onRecording(recording);
      return;
    }
    setError(null);
    setNotice(null);
    if (await mic.startRecording()) setMicTarget(target);
  };

  /** For the routes that take the audio inline: reads the recording into memory, then hands it on. */
  const withAudio = (onAudio: (audio: AudioInput) => void) => (recording: Recording) => {
    recordingToAudioInput(recording).then(onAudio, (err: unknown) =>
      setError({
        title: 'Recording problem',
        text: err instanceof Error && err.message ? err.message : 'Could not save the recording.',
      })
    );
  };

  const parsePlot = (): Plot | null => {
    const l = Number(length.replace(',', '.'));
    const b = Number(breadth.replace(',', '.'));
    return Number.isFinite(l) && Number.isFinite(b) && l > 0 && b > 0 ? { length: l, breadth: b, unit } : null;
  };

  const describeHome = () => {
    const plot = parsePlot();
    if (!plot) {
      setError({ text: 'Enter the plot width and depth first, as numbers greater than zero.' });
      return;
    }
    void toggleMic('describe', (recording) =>
      run(EXTRACTION_LABELS.uploading, async () => {
        const controller = new AbortController();
        extraction.current = controller;
        try {
          const turn = await extractPlanFromAudioAsync(
            recording.uri,
            recording.mimeType,
            plot,
            // The progress line follows the recording: uploading, queued, being analysed.
            (status) => setBusy(EXTRACTION_LABELS[status]),
            controller.signal
          );
          setSessionId(turn.sessionId);
          setSessionPlot(plot);
          setRequirements(turn.requirements);
          setStage('review');
        } finally {
          if (extraction.current === controller) extraction.current = null;
        }
      })
    );
  };

  const reply = (input: { answerText: string } | AudioInput) => {
    if (!sessionId) {
      reportLostSession();
      return;
    }
    // Only the questions block shows this as loading; the rest of the review stays readable.
    Keyboard.dismiss();
    setClarify('updating');
    let understood = false;
    void run('Updating your requirements…', async () => {
      const turn = await clarifySession({ sessionId, ...input });
      setRequirements(turn.requirements);
      understood = true;
    }).finally(() => setClarify(understood ? 'understood' : 'idle'));
  };

  const generate = () => {
    if (!sessionId) {
      reportLostSession();
      return;
    }
    runWithLoadingScreen('Drawing your floor plan…', async () => {
      const generated = await generatePlan({ sessionId });
      setPlan(generated);
      setStage('plan');
      await savePlan(generated);
    });
  };

  const improve = (input: { instructionText: string } | AudioInput) => {
    if (!sessionId) {
      reportLostSession();
      return;
    }
    // No loading screen here: the current plan stays visible, with the progress line above the bar.
    Keyboard.dismiss();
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
    extraction.current?.abort();
    void mic.cancelRecording();
    mic.clearError();
    void clearActivePlan();
    setMicTarget(null);
    setSessionId(null);
    setSessionPlot(null);
    setRequirements(null);
    setClarify('idle');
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
    setClarify('idle');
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

  const shownError: ErrorDescription | null = mic.error ? { title: 'Recording problem', text: mic.error } : error;
  const isBusy = busy !== null;
  const plotReady = parsePlot() !== null;
  // 0: plot size, 1: describe, 2: questions (and Generate), 3: the plan.
  const stepIndex = stage === 'plan' ? 3 : stage === 'review' ? 2 : plotReady ? 1 : 0;
  const showPlan = stage === 'plan' && plan !== null;

  const progress = busy ? <Busy label={busy} /> : null;
  const failure = shownError && !isBusy ? (
    <Message kind="error" title={shownError.title}>
      {shownError.text}
    </Message>
  ) : null;
  const note = notice && !isBusy && !shownError ? <Message kind="notice">{notice}</Message> : null;

  return (
    <View style={[styles.screen, { backgroundColor: c.background }]}>
      <Backdrop />
      <SafeAreaView style={styles.safeArea} edges={['top', 'left', 'right']}>
        <View style={styles.header}>
          <View style={[styles.logo, { backgroundColor: c.surface, borderColor: c.border }]}>
            <Image
              source={require('@/assets/images/logo.png')}
              style={styles.logoMark}
              contentFit="contain"
              accessibilityLabel="ArchitectAI logo"
            />
          </View>
          <View style={styles.brand}>
            <Text numberOfLines={1} style={[styles.wordmark, { color: c.text }]}>
              ArchitectAI
            </Text>
            <Text numberOfLines={1} style={[styles.tagline, { color: c.textSecondary }]}>
              Voice to floor plan
            </Text>
          </View>
          <PressableScale
            accessibilityRole="button"
            disabled={isBusy || mic.isRecording}
            onPress={() => setSavedOpen(true)}
            hitSlop={8}
            style={[styles.savedPill, { backgroundColor: c.surface, borderColor: c.border }]}>
            <Bookmark size={15} color={c.text} />
            <Text style={[styles.savedLabel, { color: c.text }]}>Saved Plans</Text>
          </PressableScale>
        </View>

        <View
          style={styles.steps}
          accessibilityRole="progressbar"
          accessibilityLabel={`Step ${stepIndex + 1} of ${STEP_NAMES.length}: ${STEP_NAMES[stepIndex]}`}>
          {STEP_NAMES.map((name, index) => (
            <View key={name} style={[styles.step, { backgroundColor: index <= stepIndex ? c.primary : c.border }]} />
          ))}
        </View>
        <Text style={[styles.stepCaption, { color: c.textSecondary }]}>
          Step {stepIndex + 1} of {STEP_NAMES.length} · {STEP_NAMES[stepIndex]}
        </Text>

        <KeyboardAvoidingView style={styles.flex} behavior="padding">
          <ScrollView
            ref={scrollRef}
            style={styles.flex}
            contentContainerStyle={[styles.content, !showPlan && styles.contentUnderTabs]}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}>
            <Animated.View key={stage} entering={FadeInDown.duration(320)} style={styles.stage}>
              {stage === 'setup' && (
                <>
                  <PlotSetupCard
                    length={length}
                    breadth={breadth}
                    unit={unit}
                    onChangeLength={setLength}
                    onChangeBreadth={setBreadth}
                    onChangeUnit={setUnit}
                    plotReady={plotReady}
                    recording={mic.isRecording && micTarget === 'describe'}
                    durationMillis={mic.durationMillis}
                    busy={isBusy}
                    onToggleRecording={describeHome}
                  />
                  {progress}
                  {failure}
                  {note}
                </>
              )}

              {stage === 'review' && requirements && (
                <ClarifyCard
                  plot={sessionPlot}
                  requirements={requirements}
                  recording={mic.isRecording && micTarget === 'reply'}
                  durationMillis={mic.durationMillis}
                  micBusy={mic.isRecording && micTarget !== 'reply'}
                  busy={isBusy}
                  updating={clarify === 'updating'}
                  acknowledged={clarify === 'understood'}
                  status={
                    <>
                      {clarify === 'updating' ? null : progress}
                      {failure}
                      {note}
                    </>
                  }
                  onSendReply={(answerText) => reply({ answerText })}
                  onToggleVoiceReply={() => void toggleMic('reply', withAudio(reply))}
                  onGenerate={generate}
                  onStartOver={confirmStartOver}
                />
              )}

              {showPlan && (
                <PlanView
                  plan={plan}
                  notice={isBusy || shownError ? null : notice}
                  locked={isBusy || mic.isRecording}
                  onStartOver={confirmStartOver}
                />
              )}
            </Animated.View>
          </ScrollView>

          {showPlan && (
            <Animated.View
              entering={FadeInDown.duration(320).delay(120)}
              style={[
                styles.footer,
                { backgroundColor: c.surface, borderColor: c.border, boxShadow: c.shadowCard },
                // The keyboard covers the tab bar, so its inset is only needed while it is down.
                { paddingBottom: keyboardVisible ? 12 : BottomTabInset + 10 },
              ]}>
              {progress}
              {failure}
              <ImproveBar
                plan={plan}
                recording={mic.isRecording && micTarget === 'improve'}
                durationMillis={mic.durationMillis}
                busy={isBusy}
                onImproveText={(instructionText) => improve({ instructionText })}
                onToggleVoiceImprove={() => void toggleMic('improve', withAudio(improve))}
              />
            </Animated.View>
          )}
        </KeyboardAvoidingView>
      </SafeAreaView>

      {loading && <GeneratingOverlay finishing={loadingDone} onFinished={hideLoadingScreen} />}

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
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 20,
    paddingTop: 10,
    paddingBottom: 12,
  },
  logo: {
    width: 40,
    height: 40,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
  },
  logoMark: {
    width: 24,
    height: 24,
  },
  brand: {
    flex: 1,
    gap: 1,
  },
  wordmark: {
    fontSize: 19,
    fontWeight: '800',
    letterSpacing: -0.5,
  },
  tagline: {
    fontSize: 12,
    fontWeight: '500',
  },
  savedPill: {
    height: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 16,
    borderRadius: 22,
    borderWidth: StyleSheet.hairlineWidth,
  },
  savedLabel: {
    fontSize: 14,
    fontWeight: '600',
  },
  steps: {
    flexDirection: 'row',
    gap: 6,
    paddingHorizontal: 20,
    paddingBottom: 6,
  },
  stepCaption: {
    paddingHorizontal: 20,
    fontSize: 12,
    fontWeight: '600',
  },
  step: {
    flex: 1,
    height: 3,
    borderRadius: 2,
  },
  content: {
    paddingHorizontal: 20,
    paddingTop: 16,
    paddingBottom: 20,
  },
  contentUnderTabs: {
    paddingBottom: BottomTabInset + 32,
  },
  stage: {
    gap: 16,
  },
  footer: {
    gap: 10,
    paddingHorizontal: 16,
    paddingTop: 12,
    borderTopLeftRadius: 32,
    borderTopRightRadius: 32,
    borderWidth: StyleSheet.hairlineWidth,
    borderBottomWidth: 0,
  },
});
