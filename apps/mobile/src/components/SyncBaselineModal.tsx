/**
 * 首次登录初始化选择（手机端，P4）。
 * 只有「本机有数据 + 云端也有数据」时出现，云端或本机为空时由 service 自动处理。
 */

import { useState } from 'react';
import { View, Text, StyleSheet, TouchableOpacity, ScrollView } from 'react-native';
import { getSyncService, getSyncStore } from '@openreel/core';
import { useThemeColors } from '../themes/useThemeColors';
import { radius } from '../themes/radiusTokens';

export function SyncBaselineModal() {
  const colors = useThemeColors();
  const baseline = getSyncStore()((s) => s.baseline);
  const cloudRecords = getSyncStore()((s) => s.cloudRecords);
  const [busy, setBusy] = useState<'local' | 'cloud' | null>(null);
  const [confirmCloud, setConfirmCloud] = useState(false);

  if (baseline !== 'needed') return null;

  const choose = async (choice: 'local' | 'cloud') => {
    setBusy(choice);
    try {
      await getSyncService().chooseBaseline(choice);
    } finally {
      setBusy(null);
      setConfirmCloud(false);
    }
  };

  return (
    <View style={[StyleSheet.absoluteFill, styles.overlay]}>
      <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
        <ScrollView contentContainerStyle={{ gap: 12 }}>
          <Text style={[styles.title, { color: colors.text }]}>云端已有你的数据</Text>
          <Text style={[styles.content, { color: colors.textSecondary }]}>
            云端已有 {cloudRecords} 项收藏 / 观看记录，本机也有数据。请选择这次以哪边为准，之后会自动保持同步。
          </Text>

          {!confirmCloud ? (
            <>
              <TouchableOpacity
                activeOpacity={0.75}
                disabled={busy !== null}
                onPress={() => void choose('local')}
                style={[styles.option, { borderColor: colors.border, opacity: busy ? 0.6 : 1 }]}
              >
                <Text style={[styles.optionTitle, { color: colors.text }]}>用本机数据初始化云端（推荐）</Text>
                <Text style={[styles.optionBody, { color: colors.mutedForeground }]}>
                  把本机的收藏、观看进度、隐藏分类与设置上传到云端，保留当前这台设备的状态。
                </Text>
              </TouchableOpacity>

              <TouchableOpacity
                activeOpacity={0.75}
                disabled={busy !== null}
                onPress={() => setConfirmCloud(true)}
                style={[styles.option, { borderColor: colors.border, opacity: busy ? 0.6 : 1 }]}
              >
                <Text style={[styles.optionTitle, { color: colors.text }]}>从云端拉取覆盖本机</Text>
                <Text style={[styles.optionBody, { color: colors.mutedForeground }]}>
                  适合刚换设备：用云端记录替换本机收藏与观看进度。
                </Text>
              </TouchableOpacity>
            </>
          ) : (
            <>
              <Text style={[styles.content, { color: colors.error }]}>
                这会把本机的收藏、观看进度、不喜欢与隐藏分类替换为云端版本，本机原有数据会被覆盖且无法撤销。片库与片源配置不受影响。
              </Text>
              <View style={styles.row}>
                <TouchableOpacity
                  activeOpacity={0.75}
                  disabled={busy !== null}
                  onPress={() => setConfirmCloud(false)}
                  style={[styles.btn, { borderColor: colors.border }]}
                >
                  <Text style={[styles.btnText, { color: colors.textSecondary }]}>返回</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  activeOpacity={0.75}
                  disabled={busy !== null}
                  onPress={() => void choose('cloud')}
                  style={[styles.btn, { backgroundColor: colors.buttonDestructiveBg, borderColor: colors.buttonDestructiveBg }]}
                >
                  <Text style={[styles.btnText, { color: '#fff' }]}>
                    {busy === 'cloud' ? '正在拉取…' : '确认覆盖本机'}
                  </Text>
                </TouchableOpacity>
              </View>
            </>
          )}

          {busy === 'local' && (
            <Text style={[styles.hint, { color: colors.mutedForeground }]}>正在上传本机数据…</Text>
          )}
        </ScrollView>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  overlay: {
    backgroundColor: 'rgba(0,0,0,0.7)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 20,
    zIndex: 9998,
  },
  card: {
    width: '100%',
    maxWidth: 480,
    maxHeight: '80%',
    borderRadius: radius.xl,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 20,
  },
  title: { fontSize: 18, fontWeight: '700', textAlign: 'center' },
  content: { fontSize: 13, lineHeight: 20 },
  option: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 12,
    padding: 14,
    gap: 6,
  },
  optionTitle: { fontSize: 14, fontWeight: '600' },
  optionBody: { fontSize: 12, lineHeight: 18 },
  row: { flexDirection: 'row', gap: 10 },
  btn: {
    flex: 1,
    paddingVertical: 12,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
  },
  btnText: { fontSize: 14, fontWeight: '600' },
  hint: { fontSize: 12, textAlign: 'center' },
});
