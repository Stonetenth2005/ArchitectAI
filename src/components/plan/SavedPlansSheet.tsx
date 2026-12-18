import { ChevronRight, FolderOpen, LayoutGrid, X } from 'lucide-react-native';
import { useEffect, useState } from 'react';
import { ActivityIndicator, Modal, ScrollView, StyleSheet, Text, View } from 'react-native';
import Animated, { FadeInDown } from 'react-native-reanimated';
import { SafeAreaView } from 'react-native-safe-area-context';

import { usePlanPalette } from '@/components/plan/palette';
import { Body, Button, Message, PressableScale } from '@/components/plan/ui';
import { describeError, listSessions, type ErrorDescription, type SessionSummary } from '@/services/api';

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
          <View style={styles.headerText}>
            <Text style={[styles.title, { color: c.text }]}>Saved Plans</Text>
            <Text style={[styles.subtitle, { color: c.textSecondary }]}>Plans made on this device</Text>
          </View>
          <PressableScale
            accessibilityRole="button"
            accessibilityLabel="Close"
            onPress={onClose}
            hitSlop={10}
            style={[styles.close, { backgroundColor: c.surface, borderColor: c.border }]}>
            <X size={18} color={c.text} />
          </PressableScale>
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
  const [error, setError] = useState<ErrorDescription | null>(null);

  useEffect(() => {
    let cancelled = false;
    listSessions()
      .then((result) => {
        if (!cancelled) setSessions(result);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(describeError(err));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <ScrollView contentContainerStyle={styles.list} showsVerticalScrollIndicator={false}>
      {error && (
        <>
          <Message kind="error" title={error.title}>
            {error.text}
          </Message>
          <Button title="Try again" variant="secondary" onPress={onRetry} />
        </>
      )}
      {!error && sessions === null && <ActivityIndicator color={c.accent} style={styles.spinner} />}
      {sessions?.length === 0 && (
        <View style={styles.empty}>
          <View style={[styles.emptyIcon, { backgroundColor: c.primarySoft }]}>
            <FolderOpen size={26} color={c.accent} />
          </View>
          <Text style={[styles.itemTitle, { color: c.text }]}>No plans yet</Text>
          <Body muted>Describe a home to create your first one.</Body>
        </View>
      )}
      {sessions?.map((session, index) => {
        const drawn = !!session.latestVersionNumber;
        return (
          <Animated.View key={session.sessionId} entering={FadeInDown.duration(260).delay(Math.min(index, 8) * 40)}>
            <PressableScale
              accessibilityRole="button"
              accessibilityHint="Opens this plan"
              onPress={() => onOpen(session)}
              scaleTo={0.98}
              style={[styles.item, { borderColor: c.border, backgroundColor: c.surface, boxShadow: c.shadowCard }]}>
              <View style={[styles.itemIcon, { backgroundColor: drawn ? c.primarySoft : c.surfaceMuted }]}>
                <LayoutGrid size={20} color={drawn ? c.accent : c.textTertiary} />
              </View>
              <View style={styles.itemText}>
                <Text style={[styles.itemTitle, { color: c.text }]}>
                  {session.plot ? `${session.plot.breadth} × ${session.plot.length} ${session.plot.unit}` : 'No plot'}
                </Text>
                <Text numberOfLines={1} style={[styles.itemMeta, { color: c.textSecondary }]}>
                  {session.roomCount} room{session.roomCount === 1 ? '' : 's'}
                  {'  ·  '}
                  {formatDate(session.updatedAt)}
                </Text>
              </View>
              <View style={[styles.status, { backgroundColor: drawn ? c.primarySoft : c.surfaceMuted }]}>
                <Text style={[styles.statusLabel, { color: drawn ? c.primary : c.textSecondary }]}>
                  {drawn ? `v${session.latestVersionNumber}` : 'Draft'}
                </Text>
              </View>
              <ChevronRight size={18} color={c.textTertiary} />
            </PressableScale>
          </Animated.View>
        );
      })}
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
    gap: 12,
    paddingHorizontal: 20,
    paddingTop: 20,
    paddingBottom: 16,
  },
  headerText: {
    flex: 1,
    gap: 2,
  },
  title: {
    fontSize: 24,
    fontWeight: '700',
    letterSpacing: -0.5,
  },
  subtitle: {
    fontSize: 14,
  },
  close: {
    width: 38,
    height: 38,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 19,
    borderWidth: StyleSheet.hairlineWidth,
  },
  list: {
    gap: 12,
    paddingHorizontal: 20,
    paddingTop: 4,
    paddingBottom: 40,
  },
  spinner: {
    marginTop: 32,
  },
  empty: {
    alignItems: 'center',
    gap: 6,
    paddingTop: 56,
  },
  emptyIcon: {
    width: 64,
    height: 64,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 8,
    borderRadius: 32,
  },
  item: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    padding: 14,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 20,
  },
  itemIcon: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 14,
  },
  itemText: {
    flex: 1,
    gap: 3,
  },
  itemTitle: {
    fontSize: 16,
    fontWeight: '700',
    letterSpacing: -0.2,
    fontVariant: ['tabular-nums'],
  },
  itemMeta: {
    fontSize: 13,
  },
  status: {
    height: 26,
    justifyContent: 'center',
    paddingHorizontal: 10,
    borderRadius: 13,
  },
  statusLabel: {
    fontSize: 12,
    fontWeight: '700',
  },
});
