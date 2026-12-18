import { useEffect, useState } from 'react';
import { ActivityIndicator, Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { usePlanPalette } from '@/components/plan/palette';
import { Body, Button, Heading, Message } from '@/components/plan/ui';
import { ApiError, listSessions, type SessionSummary } from '@/services/api';

type Props = {
  visible: boolean;
  onClose: () => void;
  onOpen: (session: SessionSummary) => void;
};

function formatDate(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? ''
    : date.toLocaleString(undefined, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
}

/** This device's sessions, newest first. */
export function SavedPlansSheet({ visible, onClose, onOpen }: Props) {
  const c = usePlanPalette();
  // Changing the key remounts the list, which loads it afresh ("Try again").
  const [attempt, setAttempt] = useState(0);

  return (
    <Modal visible={visible} animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
      <SafeAreaView style={[styles.container, { backgroundColor: c.background }]}>
        <View style={styles.header}>
          <Heading>Saved plans</Heading>
          <Pressable accessibilityRole="button" onPress={onClose} hitSlop={12}>
            <Text style={[styles.close, { color: c.text }]}>Close</Text>
          </Pressable>
        </View>
        {visible && <SessionList key={attempt} onOpen={onOpen} onRetry={() => setAttempt((n) => n + 1)} />}
      </SafeAreaView>
    </Modal>
  );
}

/** Mounted only while the sheet is open, so every opening shows a fresh list. */
function SessionList({ onOpen, onRetry }: { onOpen: (session: SessionSummary) => void; onRetry: () => void }) {
  const c = usePlanPalette();
  const [sessions, setSessions] = useState<SessionSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    listSessions()
      .then((result) => {
        if (!cancelled) setSessions(result);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof ApiError ? err.message : 'Could not load your saved plans.');
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <ScrollView contentContainerStyle={styles.list}>
      {error && (
        <>
          <Message kind="error">{error}</Message>
          <Button title="Try again" variant="secondary" onPress={onRetry} />
        </>
      )}
      {!error && sessions === null && <ActivityIndicator color={c.text} style={styles.spinner} />}
      {sessions?.length === 0 && <Body muted>No plans yet. Describe a home to create your first one.</Body>}
      {sessions?.map((session) => (
        <Pressable
          key={session.sessionId}
          accessibilityRole="button"
          onPress={() => onOpen(session)}
          style={({ pressed }) => [
            styles.item,
            { borderColor: c.border, backgroundColor: c.surface },
            pressed && styles.pressed,
          ]}>
          <View style={styles.itemText}>
            <Text style={[styles.itemTitle, { color: c.text }]}>
              {session.plot ? `${session.plot.length} × ${session.plot.breadth} ${session.plot.unit}` : 'No plot'}
              {'  ·  '}
              {session.roomCount} room{session.roomCount === 1 ? '' : 's'}
            </Text>
            <Text style={[styles.itemMeta, { color: c.textSecondary }]}>{formatDate(session.updatedAt)}</Text>
          </View>
          <Text style={[styles.itemStatus, { color: c.textSecondary }]}>
            {session.latestVersionNumber ? `v${session.latestVersionNumber}` : 'Draft'}
          </Text>
        </Pressable>
      ))}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 20,
    paddingVertical: 16,
  },
  close: {
    fontSize: 15,
    fontWeight: '600',
  },
  list: {
    gap: 10,
    paddingHorizontal: 20,
    paddingBottom: 32,
  },
  spinner: {
    marginTop: 24,
  },
  item: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    padding: 14,
    borderWidth: 1,
    borderRadius: 10,
  },
  itemText: {
    flex: 1,
    gap: 2,
  },
  itemTitle: {
    fontSize: 15,
    fontWeight: '600',
  },
  itemMeta: {
    fontSize: 12,
  },
  itemStatus: {
    fontSize: 13,
    fontWeight: '600',
  },
  pressed: {
    opacity: 0.6,
  },
});
