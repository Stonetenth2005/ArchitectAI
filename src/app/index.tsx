import { useState, type ReactNode } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { ThemedText } from '@/components/themed-text';
import { ThemedView } from '@/components/themed-view';
import { API_BASE_URL } from '@/config/api';
import { BottomTabInset, MaxContentWidth, Spacing } from '@/constants/theme';
import { useVoiceRecorder } from '@/hooks/useVoiceRecorder';
import type { ExtractedRequirements } from '@/services/planApi';

const ACCENT = '#208AEF';
const DANGER = '#E5484D';

function formatDuration(ms: number) {
  const totalSeconds = Math.floor(ms / 1000);
  return `${Math.floor(totalSeconds / 60)}:${String(totalSeconds % 60).padStart(2, '0')}`;
}

export default function VoiceTestScreen() {
  const { isRecording, isExtracting, durationMillis, startRecording, stopAndExtract, error } =
    useVoiceRecorder();
  const [data, setData] = useState<ExtractedRequirements | null>(null);

  async function handlePress() {
    if (!isRecording) {
      await startRecording();
      return;
    }
    const result = await stopAndExtract();
    if (result) setData(result);
  }

  return (
    <ThemedView style={styles.container}>
      <SafeAreaView style={styles.safeArea} edges={['top', 'left', 'right']}>
        <ScrollView contentContainerStyle={styles.content}>
          <View style={styles.header}>
            <ThemedText type="subtitle" style={styles.title}>
              ArchitectAI — Voice Test
            </ThemedText>
            <ThemedText type="code" themeColor="textSecondary">
              {API_BASE_URL}
            </ThemedText>
          </View>

          <Pressable
            accessibilityRole="button"
            disabled={isExtracting}
            onPress={handlePress}
            style={({ pressed }) => [
              styles.button,
              { backgroundColor: isRecording ? DANGER : ACCENT },
              (pressed || isExtracting) && styles.buttonDimmed,
            ]}>
            <ThemedText style={styles.buttonLabel}>
              {isRecording ? 'Stop & Send to Gemini' : 'Start Recording'}
            </ThemedText>
          </Pressable>

          {isRecording && (
            <View style={styles.statusRow}>
              <View style={styles.recordingDot} />
              <ThemedText type="small">Recording… {formatDuration(durationMillis)}</ThemedText>
            </View>
          )}

          {isExtracting && (
            <View style={styles.statusRow}>
              <ActivityIndicator />
              <ThemedText type="small" themeColor="textSecondary">
                Sending to Gemini and extracting requirements…
              </ThemedText>
            </View>
          )}

          {error && !isExtracting && (
            <View style={styles.errorBox}>
              <ThemedText type="smallBold" style={styles.errorText}>
                Error
              </ThemedText>
              <ThemedText type="small" style={styles.errorText} selectable>
                {error}
              </ThemedText>
            </View>
          )}

          {data && (
            <>
              <ThemedView type="backgroundElement" style={styles.card}>
                <ThemedText type="smallBold">Parsed Summary</ThemedText>

                <Field label="Transcript">
                  <ThemedText type="small" selectable>
                    {data.transcript || '(nothing heard)'}
                  </ThemedText>
                </Field>

                <Field label={`Rooms (${data.rooms.length})`}>
                  {data.rooms.length === 0 && <Muted>None extracted</Muted>}
                  {data.rooms.map((room, index) => (
                    <View key={`${room.type}-${index}`} style={styles.room}>
                      <ThemedText type="smallBold">
                        {room.count} × {room.type}
                      </ThemedText>
                      {room.minAreaSqFt !== undefined && (
                        <Muted>Min area: {room.minAreaSqFt} sq ft</Muted>
                      )}
                      {room.attachedTo && <Muted>Attached to: {room.attachedTo}</Muted>}
                      {!!room.preferences?.length && (
                        <Muted>Preferences: {room.preferences.join(', ')}</Muted>
                      )}
                    </View>
                  ))}
                </Field>

                <View style={styles.twoColumns}>
                  <Field label="Floors" style={styles.column}>
                    <ThemedText type="small">{data.floors}</ThemedText>
                  </Field>
                  <Field label="Facing direction" style={styles.column}>
                    <ThemedText type="small">{data.facingDirection ?? '—'}</ThemedText>
                  </Field>
                </View>

                <Field label="General preferences">
                  <BulletList items={data.generalPreferences} />
                </Field>

                <Field label="Ambiguities">
                  <BulletList items={data.ambiguities} />
                </Field>
              </ThemedView>

              <ThemedView type="backgroundElement" style={styles.card}>
                <ThemedText type="smallBold">Raw Gemini JSON Response</ThemedText>
                <ThemedText type="code" selectable>
                  {JSON.stringify(data, null, 2)}
                </ThemedText>
              </ThemedView>
            </>
          )}
        </ScrollView>
      </SafeAreaView>
    </ThemedView>
  );
}

function Field({ label, children, style }: { label: string; children: ReactNode; style?: object }) {
  return (
    <View style={[styles.field, style]}>
      <ThemedText type="code" themeColor="textSecondary" style={styles.fieldLabel}>
        {label}
      </ThemedText>
      {children}
    </View>
  );
}

function Muted({ children }: { children: ReactNode }) {
  return (
    <ThemedText type="small" themeColor="textSecondary">
      {children}
    </ThemedText>
  );
}

function BulletList({ items }: { items: string[] }) {
  if (items.length === 0) return <Muted>None</Muted>;
  return items.map((item, index) => (
    <ThemedText key={`${item}-${index}`} type="small">
      • {item}
    </ThemedText>
  ));
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    alignItems: 'center',
  },
  safeArea: {
    flex: 1,
    width: '100%',
    maxWidth: MaxContentWidth,
  },
  content: {
    gap: Spacing.three,
    paddingHorizontal: Spacing.four,
    paddingTop: Spacing.four,
    paddingBottom: BottomTabInset + Spacing.four,
  },
  header: {
    gap: Spacing.one,
  },
  title: {
    fontSize: 26,
    lineHeight: 32,
  },
  button: {
    alignItems: 'center',
    paddingVertical: Spacing.four,
    borderRadius: Spacing.three,
  },
  buttonDimmed: {
    opacity: 0.6,
  },
  buttonLabel: {
    color: '#ffffff',
    fontSize: 18,
    fontWeight: 700,
  },
  statusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.two,
  },
  recordingDot: {
    width: 12,
    height: 12,
    borderRadius: 6,
    backgroundColor: DANGER,
  },
  errorBox: {
    gap: Spacing.one,
    padding: Spacing.three,
    borderRadius: Spacing.three,
    borderWidth: 1,
    borderColor: DANGER,
    backgroundColor: 'rgba(229, 72, 77, 0.12)',
  },
  errorText: {
    color: DANGER,
  },
  card: {
    gap: Spacing.three,
    padding: Spacing.three,
    borderRadius: Spacing.three,
  },
  field: {
    gap: Spacing.one,
  },
  fieldLabel: {
    textTransform: 'uppercase',
  },
  room: {
    paddingLeft: Spacing.two,
  },
  twoColumns: {
    flexDirection: 'row',
    gap: Spacing.three,
  },
  column: {
    flex: 1,
  },
});
