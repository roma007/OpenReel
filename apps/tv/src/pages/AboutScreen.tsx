import React from 'react';
import { Linking, Text, View, StyleSheet, ScrollView, Image } from 'react-native';
import Clipboard from '@react-native-clipboard/clipboard';
import { useNavigation } from '@react-navigation/native';
import { useThemeColors, useScaledFontSize, useThemeStore, hexToRgba } from '@openreel/expo-ui';

import { TVPageHeader } from '../components/TVPageHeader';
import { TVFocusable } from '../focus/TVFocusable';
import { TV_LAYOUT, tv } from '../theme/tokens';

/** 官网统一入口：产品介绍、隐私政策与各端安装包都在 OpenApp 官网。 */
const SITE_URL = 'https://www.openapp.asia';
const PRODUCT_URL = 'https://www.openapp.asia/products/openreel/';

const PRINCIPLES: Array<{ title: string; desc: string }> = [
  { title: '片源自备', desc: '应用不内置、不分发任何内容资源。片源由使用者自行添加和管理。' },
  { title: '数据本地', desc: '片库、观看记录、收藏全部只存在你自己的设备上，不经过任何服务器。' },
  { title: '持续维护', desc: '功能与兼容性持续更新，问题反馈可通过官网联系我们。' },
];

/**
 * TV 关于我们页。
 * 与手机端差异：官网链接在电视上无法直接点开浏览器，改为「显示地址 + 可复制」，
 * 版权声明入口仍是可聚焦行。
 */
export function AboutScreen() {
  const colors = useThemeColors();
  const scale = useScaledFontSize();
  const nav = useNavigation<any>();
  // 卡片/行底遵循「卡片透明度」，与移动端 AboutScreen 一致（按钮不套，移动端按钮亦未套）
  const cardOpacity = useThemeStore((s) => s.cardOpacity);
  const [siteNote, setSiteNote] = React.useState<string | null>(null);

  return (
    <View style={[styles.container, { backgroundColor: 'transparent' }]}>
      <TVPageHeader title="关于我们" backId="about-back" />
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={[styles.content, { paddingHorizontal: TV_LAYOUT.paddingX }]}
        showsVerticalScrollIndicator={false}
      >
        <View style={[styles.card, { backgroundColor: hexToRgba(colors.surface, cardOpacity / 100), borderColor: colors.border }]}>
          <View style={styles.brandRow}>
            <Image source={require('../../assets/logo.png')} style={styles.brandLogo} />
            <Text style={[styles.brand, { color: colors.foreground, fontSize: scale(24) }]}>OpenReel</Text>
          </View>
          <Text style={[styles.tagline, { color: colors.textSecondary, fontSize: scale(18) }]}>
            把散落的片源，收进自己的片库。
          </Text>
          <Text style={[styles.para, { color: colors.textSecondary, fontSize: scale(17) }]}>
            OpenReel 是一个自托管的影视聚合播放客户端。你把自己喜欢的片源接进来，它负责采集、刮削、归类、推荐，然后把片子收进一个属于你自己的片库。
          </Text>
          <Text style={[styles.para, { color: colors.mutedForeground, fontSize: scale(15) }]}>
            本页面为 Android TV 客户端版本。
          </Text>
        </View>

        <View style={[styles.card, { backgroundColor: hexToRgba(colors.surface, cardOpacity / 100), borderColor: colors.border }]}>
          <Text style={[styles.cardTitle, { color: colors.foreground, fontSize: scale(20) }]}>设计原则</Text>
          {PRINCIPLES.map((p) => (
            <View key={p.title} style={styles.pointRow}>
              <Text style={[styles.pointTitle, { color: colors.foreground, fontSize: scale(18) }]}>{p.title}</Text>
              <Text style={[styles.para, { color: colors.textSecondary, fontSize: scale(17) }]}>{p.desc}</Text>
            </View>
          ))}
        </View>

        <View style={[styles.card, { backgroundColor: hexToRgba(colors.surface, cardOpacity / 100), borderColor: colors.border }]}>
          <Text style={[styles.cardTitle, { color: colors.foreground, fontSize: scale(20) }]}>关于数据</Text>
          <Text style={[styles.para, { color: colors.textSecondary, fontSize: scale(17) }]}>
            桌面端、手机端与电视端共用同一套业务逻辑，但各自独立存储数据：任一端建立的片库不会自动同步到其它端，如需在电视端观看请在电视端自行采集一次。
          </Text>
        </View>

        <View style={[styles.card, { backgroundColor: hexToRgba(colors.surface, cardOpacity / 100), borderColor: colors.border }]}>
          <Text style={[styles.cardTitle, { color: colors.foreground, fontSize: scale(20) }]}>官方网站</Text>
          <Text style={[styles.para, { color: colors.textSecondary, fontSize: scale(17) }]}>
            产品介绍、隐私政策与各端安装包都在 OpenApp 官网。
          </Text>
          <Text style={[styles.mono, { color: colors.foreground, fontSize: scale(16) }]}>{SITE_URL}</Text>
          <View style={styles.btnRow}>
            <TVFocusable
              id="about-copy-site"
              onPress={async () => {
                try {
                  await Clipboard.setString(SITE_URL);
                  setSiteNote('官网地址已复制到剪贴板');
                } catch (e) {
                  setSiteNote(`复制失败：${e instanceof Error ? e.message : String(e)}`);
                }
              }}
              style={[styles.btn, { backgroundColor: hexToRgba(colors.surfaceElevated, cardOpacity / 100) }]}
              testID="tv-about-copy-site"
            >
              <View style={styles.btnInner}>
                <Text style={{ color: colors.foreground, fontSize: scale(16), fontWeight: '600' }}>复制官网地址</Text>
              </View>
            </TVFocusable>
            <TVFocusable
              id="about-open-site"
              onPress={() => {
                Linking.openURL(PRODUCT_URL).catch(() => setSiteNote('电视上无法打开浏览器，请复制地址到电脑查看'));
              }}
              style={[styles.btn, { backgroundColor: hexToRgba(colors.surfaceElevated, cardOpacity / 100) }]}
              testID="tv-about-open-site"
            >
              <View style={styles.btnInner}>
                <Text style={{ color: colors.foreground, fontSize: scale(16), fontWeight: '600' }}>尝试打开官网</Text>
              </View>
            </TVFocusable>
          </View>
          {siteNote ? (
            <Text style={[styles.para, { color: colors.mutedForeground, fontSize: scale(15) }]}>{siteNote}</Text>
          ) : null}
        </View>

        <TVFocusable
          id="about-to-license"
          onPress={() => nav.navigate('License')}
          style={[styles.row, { backgroundColor: hexToRgba(colors.surface, cardOpacity / 100), borderColor: colors.border }]}
          testID="tv-about-to-license"
        >
          <View style={styles.rowMain}>
            <Text style={{ color: colors.foreground, fontSize: scale(18), fontWeight: '600' }}>查看版权声明</Text>
          </View>
          <Text style={{ color: colors.mutedForeground, fontSize: scale(22) }}>›</Text>
        </TVFocusable>
        <TVFocusable
          id="about-to-privacy"
          onPress={() => nav.navigate('PrivacyPolicy')}
          style={[styles.row, { backgroundColor: hexToRgba(colors.surface, cardOpacity / 100), borderColor: colors.border }]}
          testID="tv-about-to-privacy"
        >
          <View style={styles.rowMain}>
            <Text style={{ color: colors.foreground, fontSize: scale(18), fontWeight: '600' }}>查看隐私政策</Text>
          </View>
          <Text style={{ color: colors.mutedForeground, fontSize: scale(22) }}>›</Text>
        </TVFocusable>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  scroll: { flex: 1 },
  content: { paddingTop: tv(16), paddingBottom: tv(44) },
  card: { padding: tv(20), borderRadius: tv(10), borderWidth: 1, marginBottom: tv(18) },
  cardTitle: { fontWeight: '700', marginBottom: tv(6) },
  brand: { fontWeight: '800' },
  brandRow: { flexDirection: 'row', alignItems: 'center', marginBottom: tv(8) },
  brandLogo: { width: tv(44), height: tv(44), borderRadius: tv(11), marginRight: tv(12) },
  tagline: { marginTop: tv(4) },
  para: { lineHeight: tv(27), marginTop: tv(8) },
  pointRow: { marginTop: tv(12) },
  pointTitle: { fontWeight: '700' },
  mono: { marginTop: tv(12), fontFamily: 'monospace' },
  btnRow: { flexDirection: 'row', flexWrap: 'wrap', marginTop: tv(14) },
  btn: { paddingHorizontal: tv(20), paddingVertical: tv(10), borderRadius: tv(8), marginRight: tv(12), marginBottom: tv(8) },
  btnInner: { alignItems: 'center', justifyContent: 'center' },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: tv(24),
    paddingVertical: tv(18),
    borderRadius: tv(10),
    borderWidth: 1,
  },
  rowMain: { flex: 1 },
});

export default AboutScreen;