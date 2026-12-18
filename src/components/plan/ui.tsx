import { ArrowUp, CircleAlert, Info, Mic, Sparkles, Square, TriangleAlert } from 'lucide-react-native';
import { useEffect, type ReactNode } from 'react';
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
  type PressableProps,
  type StyleProp,
  type TextInputProps,
  type ViewStyle,
} from 'react-native';
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withTiming,
} from 'react-native-reanimated';

import Svg, { Defs, LinearGradient, Rect, Stop } from 'react-native-svg';

import { usePlanPalette } from '@/components/plan/palette';

const AnimatedPressable = Animated.createAnimatedComponent(Pressable);

export function formatDuration(durationMillis: number): string {
  const totalSeconds = Math.floor(durationMillis / 1000);
  return `${Math.floor(totalSeconds / 60)}:${String(totalSeconds % 60).padStart(2, '0')}`;
}

type PressableScaleProps = Omit<PressableProps, 'style'> & {
  style?: StyleProp<ViewStyle>;
  /** Scale while the finger is down. */
  scaleTo?: number;
};

/** A Pressable that shrinks slightly while pressed, and dims when disabled. */
export function PressableScale({ style, scaleTo = 0.96, disabled, onPressIn, onPressOut, ...rest }: PressableScaleProps) {
  const pressed = useSharedValue(0);
  const animated = useAnimatedStyle(() => ({
    transform: [{ scale: 1 - pressed.get() * (1 - scaleTo) }],
  }));
  return (
    <AnimatedPressable
      {...rest}
      disabled={disabled}
      onPressIn={(event) => {
        pressed.set(withTiming(1, { duration: 90 }));
        onPressIn?.(event);
      }}
      onPressOut={(event) => {
        pressed.set(withTiming(0, { duration: 160 }));
        onPressOut?.(event);
      }}
      style={[style, animated, disabled && styles.dimmed]}
    />
  );
}

/**
 * The signature gradient, filling its parent. The parent needs `overflow: 'hidden'` and its
 * own border radius.
 */
export function Aurora() {
  const c = usePlanPalette();
  return (
    <Svg pointerEvents="none" style={StyleSheet.absoluteFill} width="100%" height="100%">
      <Defs>
        <LinearGradient id="aurora" x1="0" y1="0" x2="1" y2="1">
          <Stop offset="0" stopColor={c.aurora[0]} />
          <Stop offset="0.5" stopColor={c.aurora[1]} />
          <Stop offset="1" stopColor={c.aurora[2]} />
        </LinearGradient>
      </Defs>
      <Rect width="100%" height="100%" fill="url(#aurora)" />
    </Svg>
  );
}

/** Rounded card. `dark` is the ink-black hero card. */
export function Card({ children, style, dark }: { children: ReactNode; style?: StyleProp<ViewStyle>; dark?: boolean }) {
  const c = usePlanPalette();
  return (
    <View
      style={[
        styles.card,
        { backgroundColor: dark ? c.inkCard : c.surface, borderColor: dark ? c.inkCard : c.border, boxShadow: c.shadowCard },
        style,
      ]}>
      {children}
    </View>
  );
}

/** Two-tone screen title: a light lead-in line, then a bold italic line, as "How are you / feeling today?". */
export function ScreenTitle({ lead, title, subtitle }: { lead?: string; title: string; subtitle?: string }) {
  const c = usePlanPalette();
  return (
    <View style={styles.screenTitle}>
      {lead ? <Text style={[styles.screenLead, { color: c.textSecondary }]}>{lead}</Text> : null}
      <Text style={[styles.screenTitleText, { color: c.text }]}>{title}</Text>
      {subtitle ? <Text style={[styles.body, { color: c.textSecondary }]}>{subtitle}</Text> : null}
    </View>
  );
}

export function Heading({ children }: { children: ReactNode }) {
  const c = usePlanPalette();
  return <Text style={[styles.heading, { color: c.text }]}>{children}</Text>;
}

export function Label({ children }: { children: ReactNode }) {
  const c = usePlanPalette();
  return <Text style={[styles.label, { color: c.textTertiary }]}>{children}</Text>;
}

export function Body({ children, muted, selectable }: { children: ReactNode; muted?: boolean; selectable?: boolean }) {
  const c = usePlanPalette();
  return (
    <Text selectable={selectable} style={[styles.body, { color: muted ? c.textSecondary : c.text }]}>
      {children}
    </Text>
  );
}

type ButtonProps = {
  title: string;
  onPress: () => void;
  disabled?: boolean;
  /** Looks unavailable but still responds to a press, so the screen can say why it is. */
  inactive?: boolean;
  /** primary: the one main action. secondary: outlined. ghost: quiet text-only action. */
  variant?: 'primary' | 'secondary' | 'ghost';
  icon?: ReactNode;
  /** Icon shown in a gradient circle at the trailing end, for the main action of a screen. */
  badge?: ReactNode;
  style?: StyleProp<ViewStyle>;
};

export function Button({ title, onPress, disabled, inactive, variant = 'primary', icon, badge, style }: ButtonProps) {
  const c = usePlanPalette();
  const look =
    variant === 'primary'
      ? { backgroundColor: c.primary, borderColor: c.primary }
      : variant === 'secondary'
        ? { backgroundColor: c.surface, borderColor: c.border }
        : { backgroundColor: 'transparent', borderColor: 'transparent' };
  const foreground = variant === 'primary' ? c.onPrimary : variant === 'secondary' ? c.text : c.textSecondary;
  return (
    <PressableScale
      accessibilityRole="button"
      accessibilityState={{ disabled: !!disabled || !!inactive }}
      disabled={disabled}
      onPress={onPress}
      style={[styles.button, variant === 'ghost' && styles.buttonGhost, look, inactive && !disabled && styles.dimmed, style]}>
      {icon}
      <Text style={[styles.buttonLabel, variant === 'ghost' && styles.buttonLabelGhost, { color: foreground }]}>
        {title}
      </Text>
      {badge ? (
        <View style={[styles.center, styles.buttonBadge]}>
          <Aurora />
          {badge}
        </View>
      ) : null}
    </PressableScale>
  );
}

/** Rounded chip. Static when `onPress` is omitted. */
export function Chip({
  label,
  onPress,
  disabled,
  tone = 'neutral',
}: {
  label: string;
  onPress?: () => void;
  disabled?: boolean;
  tone?: 'neutral' | 'accent';
}) {
  const c = usePlanPalette();
  const look = [
    styles.chip,
    tone === 'accent'
      ? { backgroundColor: c.primarySoft, borderColor: c.primarySoft }
      : { backgroundColor: c.surface, borderColor: c.border },
  ];
  const text = (
    <Text numberOfLines={1} style={[styles.chipLabel, { color: c.text }]}>
      {label}
    </Text>
  );
  if (!onPress) return <View style={look}>{text}</View>;
  return (
    <PressableScale accessibilityRole="button" disabled={disabled} onPress={onPress} scaleTo={0.94} style={look}>
      {text}
    </PressableScale>
  );
}

/** Small status pill, e.g. the version or "% used". */
export function StatusPill({ label, tone = 'neutral' }: { label: string; tone?: 'accent' | 'neutral' | 'danger' }) {
  const c = usePlanPalette();
  const background = tone === 'danger' ? c.dangerSurface : c.surface;
  const foreground = tone === 'accent' ? c.onAurora : tone === 'danger' ? c.danger : c.text;
  return (
    <View style={[styles.statusPill, { backgroundColor: background, borderColor: tone === 'neutral' ? c.border : 'transparent' }]}>
      {tone === 'accent' && <Aurora />}
      <Text style={[styles.statusPillLabel, { color: foreground }]}>{label}</Text>
    </View>
  );
}

/** Round gradient mic button. While recording it turns into "stop" and pulses with a soft ring. */
export function MicButton({
  recording,
  onPress,
  disabled,
  label,
  size = 40,
}: {
  recording: boolean;
  onPress: () => void;
  disabled?: boolean;
  label: string;
  size?: number;
}) {
  const c = usePlanPalette();
  const progress = useSharedValue(0);

  useEffect(() => {
    if (recording) {
      progress.set(withRepeat(withTiming(1, { duration: 1300, easing: Easing.out(Easing.quad) }), -1, false));
    } else {
      cancelAnimation(progress);
      progress.set(0);
    }
    return () => cancelAnimation(progress);
  }, [recording, progress]);

  const ringStyle = useAnimatedStyle(() => {
    const p = progress.get();
    return { opacity: p === 0 ? 0 : 0.35 * (1 - p), transform: [{ scale: 1 + p * 0.75 }] };
  });
  const bodyStyle = useAnimatedStyle(() => ({
    transform: [{ scale: 1 + 0.06 * Math.sin(progress.get() * Math.PI) }],
  }));

  const round = { width: size, height: size, borderRadius: size / 2 };
  const iconSize = Math.round(size * 0.42);
  return (
    <View style={round}>
      <Animated.View pointerEvents="none" style={[styles.ring, round, { backgroundColor: c.recording }, ringStyle]} />
      <Animated.View style={bodyStyle}>
        <PressableScale
          accessibilityRole="button"
          accessibilityLabel={recording ? 'Stop recording' : label}
          disabled={disabled}
          onPress={onPress}
          hitSlop={6}
          scaleTo={0.92}
          style={[styles.center, styles.clip, round]}>
          <Aurora />
          {recording ? (
            <Square size={iconSize * 0.85} color={c.onAurora} fill={c.onAurora} />
          ) : (
            <Mic size={iconSize} color={c.onAurora} />
          )}
        </PressableScale>
      </Animated.View>
    </View>
  );
}

type ComposerProps = {
  value: string;
  onChangeText: (text: string) => void;
  onSend: () => void;
  placeholder: string;
  recording: boolean;
  durationMillis: number;
  onToggleMic: () => void;
  /** Blocks typing and sending (a request is running). */
  disabled?: boolean;
  /** Blocks the mic only (e.g. another mic on the screen is recording). */
  micDisabled?: boolean;
  accessibilityLabel: string;
  micLabel: string;
};

/** Pill-shaped text input with send and mic built in, and an obvious "listening" state. */
export function Composer(props: ComposerProps) {
  const c = usePlanPalette();
  const { recording, disabled } = props;
  const canSend = !disabled && !recording && props.value.trim().length > 0;
  return (
    <View
      style={[
        styles.composer,
        { backgroundColor: c.surface, borderColor: recording ? c.recording : c.border },
        recording && { backgroundColor: c.primarySoft, boxShadow: c.shadowGlow },
      ]}>
      <View style={[styles.center, styles.composerSpark, { backgroundColor: c.surfaceMuted, borderColor: c.border }]}>
        <Sparkles size={16} color={c.text} />
      </View>
      {recording ? (
        <Text accessibilityLiveRegion="polite" numberOfLines={1} style={[styles.listening, { color: c.accent }]}>
          Listening… tap to stop
          <Text style={{ color: c.textSecondary }}>{`   ${formatDuration(props.durationMillis)}`}</Text>
        </Text>
      ) : (
        <TextInput
          value={props.value}
          onChangeText={props.onChangeText}
          placeholder={props.placeholder}
          placeholderTextColor={c.textTertiary}
          editable={!disabled}
          returnKeyType="send"
          onSubmitEditing={props.onSend}
          accessibilityLabel={props.accessibilityLabel}
          style={[styles.composerInput, { color: c.text }]}
        />
      )}
      {canSend && (
        <PressableScale
          accessibilityRole="button"
          accessibilityLabel="Send"
          onPress={props.onSend}
          scaleTo={0.92}
          style={[styles.center, styles.composerSend, { backgroundColor: c.primary }]}>
          <ArrowUp size={18} color={c.onPrimary} />
        </PressableScale>
      )}
      <MicButton
        recording={recording}
        onPress={props.onToggleMic}
        disabled={disabled || props.micDisabled}
        label={props.micLabel}
        size={38}
      />
    </View>
  );
}

/** Large numeric field shown as a tile: label on top, value with its unit below. */
export function NumberTile({ label, unit, ...input }: TextInputProps & { label: string; unit: string }) {
  const c = usePlanPalette();
  return (
    <View style={[styles.tile, { backgroundColor: c.surfaceMuted, borderColor: c.border }]}>
      <Label>{label}</Label>
      <View style={styles.tileRow}>
        <TextInput
          keyboardType="decimal-pad"
          maxLength={7}
          selectTextOnFocus
          placeholderTextColor={c.textTertiary}
          {...input}
          style={[styles.tileInput, { color: c.text }]}
        />
        <Text style={[styles.tileUnit, { color: c.textSecondary }]}>{unit}</Text>
      </View>
    </View>
  );
}

export function Segmented<T extends string>({
  options,
  value,
  onChange,
  disabled,
}: {
  options: readonly T[];
  value: T;
  onChange: (value: T) => void;
  disabled?: boolean;
}) {
  const c = usePlanPalette();
  return (
    <View style={[styles.segmented, { backgroundColor: c.surfaceMuted }, disabled && styles.dimmed]}>
      {options.map((option) => {
        const selected = option === value;
        return (
          <Pressable
            key={option}
            accessibilityRole="button"
            accessibilityState={{ selected }}
            disabled={disabled}
            onPress={() => onChange(option)}
            style={[styles.segment, selected && { backgroundColor: c.primary }]}>
            <Text style={[styles.segmentLabel, { color: selected ? c.onPrimary : c.textSecondary }]}>{option}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

/** Soft inline banner: an error, a caution, or a neutral note, with an optional bold first line. */
export function Message({
  kind,
  title,
  children,
}: {
  kind: 'error' | 'warning' | 'notice';
  title?: string;
  children: ReactNode;
}) {
  const c = usePlanPalette();
  const look = {
    error: { background: c.dangerSurface, foreground: c.danger, Icon: CircleAlert },
    warning: { background: c.warningSurface, foreground: c.warning, Icon: TriangleAlert },
    notice: { background: c.noticeSurface, foreground: c.accent, Icon: Info },
  }[kind];
  return (
    <View accessibilityRole={kind === 'error' ? 'alert' : undefined} style={[styles.message, { backgroundColor: look.background }]}>
      <look.Icon size={16} color={look.foreground} style={styles.messageIcon} />
      <View style={styles.messageBody}>
        {title ? <Text style={[styles.messageTitle, { color: look.foreground }]}>{title}</Text> : null}
        {typeof children === 'string' ? (
          <Text selectable style={[styles.body, { color: kind === 'notice' ? c.text : look.foreground }]}>
            {children}
          </Text>
        ) : (
          children
        )}
      </View>
    </View>
  );
}

export function Busy({ label }: { label: string }) {
  const c = usePlanPalette();
  return (
    <View style={styles.busy}>
      <ActivityIndicator color={c.accent} />
      <Text style={[styles.body, { color: c.textSecondary }]}>{label}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  dimmed: {
    opacity: 0.45,
  },
  center: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  clip: {
    overflow: 'hidden',
  },
  card: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 30,
    padding: 20,
    gap: 14,
  },
  screenTitle: {
    flexShrink: 1,
    paddingHorizontal: 4,
  },
  screenLead: {
    fontSize: 28,
    lineHeight: 34,
    fontWeight: '300',
    letterSpacing: -0.6,
  },
  screenTitleText: {
    marginBottom: 6,
    fontSize: 34,
    lineHeight: 40,
    fontWeight: '800',
    fontStyle: 'italic',
    letterSpacing: -1,
  },
  heading: {
    fontSize: 17,
    fontWeight: '700',
    letterSpacing: -0.2,
  },
  label: {
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 0.9,
    textTransform: 'uppercase',
  },
  body: {
    flexShrink: 1,
    fontSize: 15,
    lineHeight: 22,
  },
  button: {
    minHeight: 56,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingHorizontal: 22,
    borderRadius: 28,
    borderWidth: 1,
  },
  buttonGhost: {
    minHeight: 44,
  },
  buttonBadge: {
    position: 'absolute',
    right: 7,
    width: 42,
    height: 42,
    borderRadius: 21,
    overflow: 'hidden',
  },
  buttonLabel: {
    fontSize: 16,
    fontWeight: '700',
    letterSpacing: -0.1,
  },
  buttonLabelGhost: {
    fontSize: 14,
    fontWeight: '600',
  },
  chip: {
    height: 36,
    justifyContent: 'center',
    paddingHorizontal: 14,
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
  },
  chipLabel: {
    fontSize: 14,
    fontWeight: '600',
  },
  statusPill: {
    height: 30,
    justifyContent: 'center',
    paddingHorizontal: 12,
    borderRadius: 15,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  statusPillLabel: {
    fontSize: 13,
    fontWeight: '700',
    fontVariant: ['tabular-nums'],
  },
  ring: {
    position: 'absolute',
    top: 0,
    left: 0,
  },
  composer: {
    minHeight: 56,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 8,
    borderRadius: 28,
    borderWidth: 1.5,
  },
  composerSpark: {
    width: 38,
    height: 38,
    borderRadius: 19,
    borderWidth: StyleSheet.hairlineWidth,
  },
  composerInput: {
    flex: 1,
    minHeight: 50,
    paddingVertical: 8,
    fontSize: 15,
  },
  composerSend: {
    width: 38,
    height: 38,
    borderRadius: 19,
  },
  listening: {
    flex: 1,
    fontSize: 15,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
  },
  tile: {
    flex: 1,
    gap: 6,
    paddingHorizontal: 16,
    paddingTop: 14,
    paddingBottom: 8,
    borderRadius: 22,
    borderWidth: StyleSheet.hairlineWidth,
  },
  tileRow: {
    flexDirection: 'row',
    alignItems: 'baseline',
    gap: 6,
  },
  tileInput: {
    flex: 1,
    minHeight: 44,
    padding: 0,
    fontSize: 28,
    fontWeight: '700',
    letterSpacing: -0.5,
    fontVariant: ['tabular-nums'],
  },
  tileUnit: {
    fontSize: 15,
    fontWeight: '600',
  },
  segmented: {
    flexDirection: 'row',
    padding: 3,
    borderRadius: 14,
  },
  segment: {
    minWidth: 46,
    height: 34,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 12,
    borderRadius: 11,
  },
  segmentLabel: {
    fontSize: 14,
    fontWeight: '700',
  },
  message: {
    flexDirection: 'row',
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderRadius: 16,
  },
  messageIcon: {
    marginTop: 3,
  },
  messageBody: {
    flex: 1,
    gap: 4,
  },
  messageTitle: {
    fontSize: 15,
    lineHeight: 22,
    fontWeight: '700',
  },
  busy: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
    paddingVertical: 4,
  },
});
