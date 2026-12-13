/**
 * 云同步状态卡片（手机端，P4）。
 * 只展示 syncStore 状态；未登录时不渲染（账号页只在已登录时挂载）。
 */

import { Text, View, StyleSheet, TouchableOpacity } from 'react-native';
import { Cloud, RefreshCw } from 'lucide-react-native';
import { getSyncStore, peekSyncService } from '@openreel/core';
import { useThemeColors } from '../themes/useThemeColors';
import { radius } from '../themes/radiusTokens';

function formatTime(at: number | null): string {
  if (!at) return '尚未同步';
  const d = new Date(at);
  const now = new Date();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return d.toDateString() === now.toDateString()
    ? `今天 ${hh}:${mm}`
    : `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`;
}

export function SyncStatusCard() {
  const colors = useThemeColors();
  const enabled = getSyncStore()((s) => s.enabled);
  const pending = getSyncStore()((s) => s.pending);
  const lastSyncAt = getSyncStore()((s) => s.lastSyncAt);
  const lastError = getSyncStore()((s) => s.lastError);
  const blocked = getSyncStore()((s) => s.blocked);
  const running = getSyncStore()((s) => s.running);
  const baseline = getSyncStore()((s) => s.baseline);

  let statusText = '未开启';
  let statusColor = colors.mutedForeground;
  if (blocked === 'membership') {
    statusText = '会员已到期，同步已暂停（本地数据不受影响）';
    statusColor = colors.error;
  } else if (blocked === 'auth') {
    statusText = '设备已被移出或登录已过期，请重新登录';
    statusColor = colors.error;
  } else if (baseline === 'needed') {
    statusText = '等待选择：用本机初始化云端，或从云端覆盖本机';
    statusColor = colors.warning;
  } else if (enabled) {
    statusText = '已开启';
    statusColor = colors.success;
  }

  return (
    <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
      <View style={styles.row}>
        <View style={styles.titleRow}>
          <Cloud size={16} color={colors.mutedForeground} />
          <Text style={[styles.title, { color: colors.text }]}>云同步</Text>
        </View>
        <TouchableOpacity
          activeOpacity={0.7}
          disabled={!enabled || running}
          onPress={() => {
            const svc = peekSyncService();
            if (svc) void svc.syncNow();
          }}
          style={[
            styles.btn,
            { borderColor: colors.border, opacity: enabled && !running ? 1 : 0.5 },
          ]}
        >
          <RefreshCw size={14} color={colors.textSecondary} />
          <Text style={[styles.btnText, { color: colors.textSecondary }]}>
            {running ? '同步中…' : lastError ? '重试同步' : '立即同步'}
          </Text>
        </TouchableOpacity>
      </View>

      <View style={styles.kvRow}>
        <View style={styles.kvCell}>
          <Text style={[styles.kvLabel, { color: colors.mutedForeground }]}>状态</Text>
          <Text style={[styles.kvValue, { color: statusColor }]}>{statusText}</Text>
        </View>
        <View style={styles.kvCell}>
          <Text style={[styles.kvLabel, { color: colors.mutedForeground }]}>上次同步</Text>
          <Text style={[styles.kvValue, { color: colors.text }]}>
            {enabled ? formatTime(lastSyncAt) : '—'}
          </Text>
        </View>
      </View>

      {enabled && (
        <Text style={[styles.note, { color: colors.mutedForeground }]}>
          {pending > 0
            ? `有 ${pending} 项改动等待上传，切到后台或点「立即同步」即可推送。`
            : '收藏、观看进度与设置已与云端保持一致。'}
        </Text>
      )}
      {lastError && enabled && (
        <Text style={[styles.note, { color: colors.error }]}>
          {lastError}（自动同步会继续重试，也可以点上方「重试同步」手动同步）
        </Text>
      )}

      <Text style={[styles.footer, { color: colors.mutedForeground }]}>
        只同步收藏、观看进度、线路进度、不喜欢与隐藏分类；片库本体始终只在本机。退出登录停止同步，注销账号删除云端副本。
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 16,
    marginBottom: 12,
  },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  titleRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  title: { fontSize: 15, fontWeight: '600' },
  btn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radius.md,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  btnText: { fontSize: 12 },
  kvRow: { flexDirection: 'row', marginTop: 14, gap: 12 },
  kvCell: { flex: 1, gap: 4 },
  kvLabel: { fontSize: 11 },
  kvValue: { fontSize: 13 },
  note: { fontSize: 12, lineHeight: 18, marginTop: 10 },
  footer: { fontSize: 11, lineHeight: 17, marginTop: 12 },
});
