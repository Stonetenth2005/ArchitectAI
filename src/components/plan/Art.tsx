import { Hammer, Map as MapIcon } from 'lucide-react-native';
import { useEffect } from 'react';
import { StyleSheet, View } from 'react-native';
import Animated, {
  cancelAnimation,
  Easing,
  interpolate,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withTiming,
} from 'react-native-reanimated';
import Svg, { Circle, Defs, G, Line, Path, RadialGradient, Rect, Stop } from 'react-native-svg';

import { usePlanPalette } from '@/components/plan/palette';

/**
 * Soft pastel glow behind the top of the screen: lavender from the left, lime from the top
 * right and peach lower on the right, each fading out into the page colour.
 */
export function Backdrop() {
  const c = usePlanPalette();
  const [lavender, peach, lime] = c.aurora;
  const glows = [
    { id: 'glow-lavender', color: lavender, cx: 8, cy: 22, r: 62 },
    { id: 'glow-lime', color: lime, cx: 96, cy: 2, r: 52 },
    { id: 'glow-peach', color: peach, cx: 102, cy: 72, r: 56 },
  ];
  return (
    <View pointerEvents="none" style={[styles.backdrop, { opacity: c.backdropOpacity }]}>
      <Svg width="100%" height="100%" viewBox="0 0 100 100" preserveAspectRatio="none">
        <Defs>
          {glows.map((glow) => (
            <RadialGradient key={glow.id} id={glow.id} cx="50%" cy="50%" r="50%">
              <Stop offset="0" stopColor={glow.color} stopOpacity={0.95} />
              <Stop offset="1" stopColor={glow.color} stopOpacity={0} />
            </RadialGradient>
          ))}
        </Defs>
        {glows.map((glow) => (
          <Circle key={glow.id} cx={glow.cx} cy={glow.cy} r={glow.r} fill={`url(#${glow.id})`} />
        ))}
      </Svg>
    </View>
  );
}

/** Small tilted floor-plan illustration in the app's pastel colours. */
export function BlueprintArt({ size = 124 }: { size?: number }) {
  const c = usePlanPalette();
  const [lavender, peach, lime] = c.aurora;
  const wall = { stroke: c.text, strokeWidth: 2, strokeLinecap: 'round' as const };
  const thin = { stroke: c.text, strokeWidth: 1, fill: 'none' };
  return (
    <View style={styles.art} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      <Svg width={size} height={size * 0.86} viewBox="0 0 140 120">
        {/* Soft shadow under the sheet */}
        <Rect x={12} y={16} width={120} height={98} rx={12} fill={c.text} opacity={0.06} />
        <G>
          {/* Rooms */}
          <Rect x={8} y={8} width={120} height={98} rx={10} fill={c.surface} />
          <Path d="M18 8 H72 V62 H8 V18 A10 10 0 0 1 18 8 Z" fill={lavender} opacity={0.75} />
          <Path d="M72 8 H118 A10 10 0 0 1 128 18 V46 H72 Z" fill={lime} opacity={0.8} />
          <Path d="M72 46 H128 V96 A10 10 0 0 1 118 106 H72 Z" fill={peach} opacity={0.75} />

          {/* Walls, with gaps for doors */}
          <Rect x={8} y={8} width={120} height={98} rx={10} fill="none" stroke={c.text} strokeWidth={2.5} />
          <Line x1={72} y1={8} x2={72} y2={30} {...wall} />
          <Line x1={72} y1={46} x2={72} y2={78} {...wall} />
          <Line x1={72} y1={94} x2={72} y2={106} {...wall} />
          <Line x1={8} y1={62} x2={40} y2={62} {...wall} />
          <Line x1={56} y1={62} x2={72} y2={62} {...wall} />
          <Line x1={72} y1={46} x2={104} y2={46} {...wall} />
          <Line x1={120} y1={46} x2={128} y2={46} {...wall} />

          {/* Door swings */}
          <Path d="M40 62 A16 16 0 0 1 56 78" {...thin} />
          <Path d="M72 30 A16 16 0 0 0 56 46" {...thin} />
          <Path d="M104 46 A16 16 0 0 0 120 62" {...thin} />

          {/* A little furniture */}
          <Rect x={18} y={18} width={26} height={18} rx={4} {...thin} />
          <Circle cx={100} cy={26} r={7} {...thin} />
          <Rect x={92} y={76} width={24} height={16} rx={3} {...thin} />
          <Line x1={20} y1={84} x2={48} y2={84} {...thin} />
          <Line x1={20} y1={92} x2={40} y2={92} {...thin} />
        </G>
      </Svg>
    </View>
  );
}

/**
 * "Working on your plan": a hammer swinging down onto a map, which dips a little at each strike.
 * The hammer turns about the end of its handle (its bottom-left corner).
 */
export function HammerOnMap() {
  const c = usePlanPalette();
  const swing = useSharedValue(0);

  useEffect(() => {
    // Down fast, back up the same way: one strike every ~0.9 s.
    swing.set(withRepeat(withTiming(1, { duration: 450, easing: Easing.in(Easing.quad) }), -1, true));
    return () => cancelAnimation(swing);
  }, [swing]);

  const hammerStyle = useAnimatedStyle(() => ({
    transform: [{ rotate: `${interpolate(swing.get(), [0, 1], [-20, 42])}deg` }],
  }));
  const mapStyle = useAnimatedStyle(() => ({
    transform: [
      { translateY: interpolate(swing.get(), [0, 0.8, 1], [0, 0, 3]) },
      { scale: interpolate(swing.get(), [0, 0.8, 1], [1, 1, 0.95]) },
    ],
  }));

  return (
    <View style={styles.hammerScene} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      <Animated.View style={[styles.hammerMap, { backgroundColor: c.primarySoft }, mapStyle]}>
        <MapIcon size={34} color={c.text} strokeWidth={1.75} />
      </Animated.View>
      <Animated.View style={[styles.hammer, hammerStyle]}>
        <Hammer size={42} color={c.accent} strokeWidth={2} />
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  hammerScene: {
    width: 118,
    height: 88,
  },
  hammerMap: {
    position: 'absolute',
    right: 0,
    bottom: 0,
    width: 60,
    height: 56,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 18,
  },
  hammer: {
    position: 'absolute',
    left: 8,
    top: 6,
    transformOrigin: 'bottom left',
  },
  backdrop: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    height: 520,
  },
  art: {
    transform: [{ rotate: '7deg' }],
  },
});
