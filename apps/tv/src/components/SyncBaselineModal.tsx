/**
 * 首次登录初始化选择（TV 端，P4）。
 * 只有「本机有数据 + 云端也有数据」时出现；遥控器可直接操作，覆盖本机需按两次确认。
 */

import { useState } from 'react';
import { View, Text, StyleSheet } from 'react-native';
import { getSyncService, getSyncStore } from '@openreel/core';
import { useThemeColors, useScaledFontSize } from '@openreel/expo-ui';
import { TVButton } from './TVButton';

export function SyncBaselineModal() {
  const colors = useThemeColors();
  const scale = useScaledFontSize();
  const baseline = getSyncStore()((s) => s.baseline);
  const cloudRecords = getSyncStore()((s) => s.cloudRecords);
  const [busy, setBusy] = useState<'local' | 'cloud' | null>(null);
  const [armed, setArmed] = useState(false);

  if (baseline !== 'needed') return null;

  const choose = async (choice: 'local' | 'cloud') => {
    setBusy(choice);
    try {
      await getSyncService().chooseBaseline(choice);
    } finally {
      setBusy(null);
      setArmed(false);
    }
  };

  return (
    <View style={styles.overlay}>
      <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
        <Text style={[styles.title, { color: colors.text, fontSize: scale(24) }]}>云端已有你的数据</Text>
        <Text style={[styles.body, { color: colors.textSecondary, fontSize: scale(15) }]}>
          云端已有 {cloudRecords} 项收藏 / 观看记录，本机也有数据。请选择这次以哪边为准，之后会自动保持同步。
        </Text>
        <View style={{ gap: 12, marginTop: 8 }}>
          <TVButton
            id="sync-baseline-local"
            label="用本机数据上传（推荐）"
            onPress={() => void choose('local')}
            disabled={busy !== null}
          />
          <TVButton
            id="sync-baseline-cloud"
            label={armed ? '再按一次确认覆盖本机' : '从云端覆盖本机'}
            variant={armed ? 'danger' : 'secondary'}
            onPress={() => {
              if (!armed) {
                setArmed(true);
                return;
              }
              void choose('cloud');
            }}
            disabled={busy !== null}
          />
        </View>
        {busy && (
          <Text style={[styles.hint, { color: colors.mutedForeground, fontSize: scale(12) }]}>
            {busy === 'local' ? '正在上传本机数据…' : '正在拉取云端数据…'}
          </Text>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  overlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: 'rgba(0,0,0,0.75)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 48,
  },
  card: {
    width: '100%',
    maxWidth: 620,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 28,
  },
  title: { fontWeight: '700', textAlign: 'center', marginBottom: 12 },
  body: { lineHeight: 24, marginBottom: 8 },
  hint: { marginTop: 12, textAlign: 'center' },
});
