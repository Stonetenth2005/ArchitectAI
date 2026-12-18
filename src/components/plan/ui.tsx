import { Mic, Square } from 'lucide-react-native';
import type { ReactNode } from 'react';
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
  type StyleProp,
  type TextInputProps,
  type ViewStyle,
} from 'react-native';

import { usePlanPalette } from '@/components/plan/palette';

export function Card({ children, style }: { children: ReactNode; style?: StyleProp<ViewStyle> }) {
  const c = usePlanPalette();
  return (
    <View style={[styles.card, { backgroundColor: c.surface, borderColor: c.border }, style]}>{children}</View>
  );
}

export function Heading({ children }: { children: ReactNode }) {
  const c = usePlanPalette();
  return <Text style={[styles.heading, { color: c.text }]}>{children}</Text>;
}

export function Label({ children }: { children: ReactNode }) {
  const c = usePlanPalette();
  return <Text style={[styles.label, { color: c.textSecondary }]}>{children}</Text>;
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
  variant?: 'primary' | 'secondary' | 'recording';
  icon?: ReactNode;
  style?: StyleProp<ViewStyle>;
};

export function Button({ title, onPress, disabled, variant = 'primary', icon, style }: ButtonProps) {
  const c = usePlanPalette();
  const filled = variant !== 'secondary';
  const background = variant === 'recording' ? c.recording : variant === 'primary' ? c.primary : 'transparent';
  const foreground = variant === 'recording' ? '#FFFFFF' : variant === 'primary' ? c.onPrimary : c.text;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: !!disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        { backgroundColor: background, borderColor: filled ? background : c.border },
        (pressed || disabled) && styles.dimmed,
        style,
      ]}>
      {icon}
      <Text style={[styles.buttonLabel, { color: foreground }]}>{title}</Text>
    </Pressable>
  );
}

/** Square icon button that toggles between "start recording" and "stop". */
export function MicButton({
  recording,
  onPress,
  disabled,
  label,
}: {
  recording: boolean;
  onPress: () => void;
  disabled?: boolean;
  label: string;
}) {
  const c = usePlanPalette();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={recording ? 'Stop recording' : label}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.iconButton,
        { backgroundColor: recording ? c.recording : 'transparent', borderColor: recording ? c.recording : c.border },
        (pressed || disabled) && styles.dimmed,
      ]}>
      {recording ? <Square size={16} color="#FFFFFF" fill="#FFFFFF" /> : <Mic size={18} color={c.text} />}
    </Pressable>
  );
}

export function Input(props: TextInputProps) {
  const c = usePlanPalette();
  return (
    <TextInput
      placeholderTextColor={c.textSecondary}
      {...props}
      style={[styles.input, { color: c.text, borderColor: c.border, backgroundColor: c.background }, props.style]}
    />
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
    <View style={[styles.segmented, { borderColor: c.border }]}>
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
            <Text style={[styles.segmentLabel, { color: selected ? c.onPrimary : c.text }]}>{option}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

/** Inline status line: an error (red), or a neutral note. */
export function Message({ kind, children }: { kind: 'error' | 'notice'; children: ReactNode }) {
  const c = usePlanPalette();
  const isError = kind === 'error';
  return (
    <View
      accessibilityRole={isError ? 'alert' : undefined}
      style={[
        styles.message,
        { backgroundColor: isError ? c.dangerSurface : c.noticeSurface, borderColor: isError ? c.danger : c.border },
      ]}>
      <Text selectable style={[styles.body, { color: isError ? c.danger : c.text }]}>
        {children}
      </Text>
    </View>
  );
}

export function Busy({ label }: { label: string }) {
  const c = usePlanPalette();
  return (
    <View style={styles.busy}>
      <ActivityIndicator color={c.text} />
      <Text style={[styles.body, { color: c.textSecondary }]}>{label}</Text>
    </View>
  );
}

export function RecordingStatus({ durationMillis }: { durationMillis: number }) {
  const c = usePlanPalette();
  const totalSeconds = Math.floor(durationMillis / 1000);
  const time = `${Math.floor(totalSeconds / 60)}:${String(totalSeconds % 60).padStart(2, '0')}`;
  return (
    <View style={styles.busy}>
      <View style={[styles.dot, { backgroundColor: c.recording }]} />
      <Text style={[styles.body, { color: c.text }]}>Recording {time} — tap stop when you are done</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    borderWidth: StyleSheet.hairlineWidth * 2,
    borderRadius: 10,
    padding: 16,
    gap: 12,
  },
  heading: {
    fontSize: 17,
    fontWeight: '600',
    letterSpacing: -0.2,
  },
  label: {
    fontSize: 11,
    fontWeight: '600',
    letterSpacing: 0.8,
    textTransform: 'uppercase',
  },
  body: {
    flexShrink: 1,
    fontSize: 14,
    lineHeight: 20,
  },
  button: {
    minHeight: 46,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingHorizontal: 16,
    borderRadius: 8,
    borderWidth: 1,
  },
  buttonLabel: {
    fontSize: 15,
    fontWeight: '600',
  },
  iconButton: {
    width: 46,
    height: 46,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 8,
    borderWidth: 1,
  },
  dimmed: {
    opacity: 0.5,
  },
  input: {
    minHeight: 46,
    flexGrow: 1,
    flexShrink: 1,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 8,
    borderWidth: 1,
    fontSize: 15,
  },
  segmented: {
    flexDirection: 'row',
    borderWidth: 1,
    borderRadius: 8,
    overflow: 'hidden',
  },
  segment: {
    minWidth: 48,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 12,
  },
  segmentLabel: {
    fontSize: 15,
    fontWeight: '600',
  },
  message: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  busy: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  dot: {
    width: 10,
    height: 10,
    borderRadius: 5,
  },
});
