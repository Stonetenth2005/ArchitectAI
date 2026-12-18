import { Image } from 'expo-image';
import { useEffect, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import Animated, {
  cancelAnimation,
  Easing,
  FadeIn,
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withRepeat,
  withTiming,
} from 'react-native-reanimated';

import { Backdrop } from '@/components/plan/Art';
import { usePlanPalette } from '@/components/plan/palette';
import { Aurora } from '@/components/plan/ui';

/** Which long-running request the loading screen is covering. */
export type LoadingKind = 'generate' | 'improve';

/**
 * Wording per request. `steps` are shown one after another on a timer; the last one stays until
 * the response arrives.
 */
const COPY: Record<LoadingKind, { lead: string; title: string; steps: string[] }> = {
  generate: {
    lead: 'Drawing your',
    title: 'floor plan',
    steps: ['Sizing the rooms', 'Arranging the layout', 'Placing doors', 'Checking it fits your plot', 'Finishing the drawing'],
  },
  improve: {
    lead: 'Updating your',
    title: 'floor plan',
    steps: ['Understanding your change', 'Rearranging the rooms', 'Placing doors', 'Checking it fits your plot', 'Finishing the drawing'],
  },
};
const STEP_MILLIS = 1500;
const LOGO_SIZE = 96;
const RING_MILLIS = 2400;
const FADE_OUT_MILLIS = 320;

/** A soft gradient ring that grows out from behind the logo and fades. */
function Ring({ delay }: { delay: number }) {
  const progress = useSharedValue(0);
  useEffect(() => {
    progress.set(withDelay(delay, withRepeat(withTiming(1, { duration: RING_MILLIS, easing: Easing.out(Easing.quad) }), -1, false)));
    return () => cancelAnimation(progress);
  }, [delay, progress]);
  const style = useAnimatedStyle(() => {
    const p = progress.get();
    return { opacity: p === 0 ? 0 : 0.55 * (1 - p), transform: [{ scale: 1 + p * 1.5 }] };
  });
  return (
    <Animated.View pointerEvents="none" style={[styles.ring, style]}>
      <Aurora />
    </Animated.View>
  );
}

/** The bar's highlight sliding left to right, over and over (progress is not known in advance). */
function IndeterminateBar() {
  const c = usePlanPalette();
  const [width, setWidth] = useState(0);
  const progress = useSharedValue(0);
  useEffect(() => {
    progress.set(withRepeat(withTiming(1, { duration: 1400, easing: Easing.inOut(Easing.quad) }), -1, false));
    return () => cancelAnimation(progress);
  }, [progress]);
  const style = useAnimatedStyle(() => ({
    transform: [{ translateX: -width * 0.4 + progress.get() * width * 1.4 }],
  }));
  return (
    <View
      onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
      style={[styles.track, { backgroundColor: c.border }]}>
      <Animated.View style={[styles.thumb, { backgroundColor: c.primary }, style]} />
    </View>
  );
}

type Props = {
  kind: LoadingKind;
  /** The result is on screen underneath: fade away, then call `onFinished`. */
  finishing: boolean;
  onFinished: () => void;
};

/**
 * Full-screen loading screen for a request that draws or redraws the plan. It is fully opaque
 * from the first frame it is mounted (its visibility never waits on an animation), and fades out
 * over the finished result once `finishing` is set.
 */
export function GeneratingOverlay({ kind, finishing, onFinished }: Props) {
  const c = usePlanPalette();
  const { lead, title, steps } = COPY[kind];
  const [step, setStep] = useState(0);
  const opacity = useSharedValue(1);

  useEffect(() => {
    const timer = setInterval(() => setStep((current) => Math.min(current + 1, steps.length - 1)), STEP_MILLIS);
    return () => clearInterval(timer);
  }, [steps]);

  useEffect(() => {
    if (!finishing) {
      opacity.set(1);
      return;
    }
    opacity.set(withTiming(0, { duration: FADE_OUT_MILLIS }));
    // A plain timer removes the screen, so it goes away even if the animation never runs.
    const timer = setTimeout(onFinished, FADE_OUT_MILLIS);
    return () => clearTimeout(timer);
  }, [finishing, onFinished, opacity]);

  const fade = useAnimatedStyle(() => ({ opacity: opacity.get() }));

  return (
    <Animated.View
      pointerEvents={finishing ? 'none' : 'auto'}
      accessibilityRole="progressbar"
      accessibilityLabel={`${lead} ${title}`}
      accessibilityViewIsModal
      style={[StyleSheet.absoluteFill, styles.overlay, { backgroundColor: c.background }, fade]}>
      <Backdrop />

      <View style={styles.logoArea}>
        <Ring delay={0} />
        <Ring delay={RING_MILLIS / 3} />
        <Ring delay={(RING_MILLIS * 2) / 3} />
        <View style={[styles.logo, { backgroundColor: c.surface, boxShadow: c.shadowCard }]}>
          <Image source={require('@/assets/images/logo.png')} style={styles.logoMark} contentFit="contain" />
        </View>
      </View>

      <View style={styles.text}>
        <Text style={[styles.lead, { color: c.textSecondary }]}>{lead}</Text>
        <Text style={[styles.title, { color: c.text }]}>{title}</Text>
        <Animated.Text
          key={step}
          entering={FadeIn.duration(260)}
          accessibilityLiveRegion="polite"
          style={[styles.step, { color: c.textSecondary }]}>
          {steps[step]}…
        </Animated.Text>
      </View>

      <IndeterminateBar />
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  overlay: {
    alignItems: 'center',
    justifyContent: 'center',
    gap: 36,
    padding: 32,
    zIndex: 10,
    elevation: 10,
  },
  logoArea: {
    width: LOGO_SIZE,
    height: LOGO_SIZE,
    alignItems: 'center',
    justifyContent: 'center',
  },
  ring: {
    position: 'absolute',
    width: LOGO_SIZE,
    height: LOGO_SIZE,
    borderRadius: LOGO_SIZE / 2,
    overflow: 'hidden',
  },
  logo: {
    width: LOGO_SIZE,
    height: LOGO_SIZE,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: LOGO_SIZE / 2,
  },
  logoMark: {
    width: 52,
    height: 52,
  },
  text: {
    alignItems: 'center',
  },
  lead: {
    fontSize: 26,
    lineHeight: 32,
    fontWeight: '300',
    letterSpacing: -0.5,
  },
  title: {
    fontSize: 36,
    lineHeight: 42,
    fontWeight: '800',
    fontStyle: 'italic',
    letterSpacing: -1,
  },
  step: {
    marginTop: 14,
    fontSize: 15,
    fontWeight: '500',
  },
  track: {
    width: 180,
    height: 4,
    borderRadius: 2,
    overflow: 'hidden',
  },
  thumb: {
    width: '40%',
    height: 4,
    borderRadius: 2,
  },
});
