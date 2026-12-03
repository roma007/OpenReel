import { useMemo } from 'react';
import { View, Text, StyleSheet, ScrollView, TouchableOpacity, Linking, Image } from 'react-native';
import { ArrowLeft, RefreshCw, Scale, FolderTree, ShieldCheck, ChevronRight, FileText, Globe } from 'lucide-react-native';
import { useThemeColors } from '../themes/useThemeColors';
import { useThemeStore } from '../themes/store';
import { useScaledFontSize } from '../themes/useScaledFontSize';
import { hexToRgba } from '../themes/colorUtils';
import { radius } from '../themes/radiusTokens';
import BlurredBackground from '../components/BlurredBackground';
import { Button } from '../components/ui/Button';

interface Props {
  navigation: any;
}

/** 官网统一入口：产品介绍、隐私政策与各端安装包都在 OpenApp 官网。 */
const SITE_URL = 'https://www.openapp.asia';
const PRODUCT_URL = 'https://www.openapp.asia/products/openreel/';

const PRINCIPLES = [
  {
    icon: FolderTree,
    title: '片源自备',
    desc: '应用不内置、不分发任何内容资源。片源由使用者自行添加和管理。',
  },
  {
    icon: ShieldCheck,
    title: '数据本地',
    desc: '片库、观看记录、收藏全部只存在你自己的设备上，不经过任何服务器。',
  },
  {
    icon: RefreshCw,
    title: '持续维护',
    desc: '功能与兼容性持续更新，问题反馈可通过官网联系我们。',
  },
];

export default function AboutScreen({ navigation }: Props) {
  const colors = useThemeColors();
  const cardOpacity = useThemeStore((st) => st.cardOpacity);
  const cardBg = hexToRgba(colors.card, cardOpacity / 100);
  const s = useScaledFontSize();

  const styles = useMemo(() => StyleSheet.create({
    container: { flex: 1 },
    header: { paddingTop: 50, paddingHorizontal: 15, paddingBottom: 15 },
    headerRow: { flexDirection: 'row', alignItems: 'center' },
    title: { flex: 1, fontSize: s(18), fontWeight: 'bold', color: colors.text, textAlign: 'center' },
    placeholder: { width: 40 },
    content: { paddingHorizontal: 15, gap: 12, paddingTop: 15, paddingBottom: 30 },
    card: { backgroundColor: cardBg, borderRadius: radius.lg, padding: 16 },
    sectionTitle: { fontSize: s(15), fontWeight: '600', color: colors.text, marginBottom: 12 },
    brandRow: { flexDirection: 'row', alignItems: 'flex-start' },
    brandLogo: {
      width: 36, height: 36, borderRadius: radius.lg,
    },
    brandInfo: { flex: 1, marginLeft: 12 },
    brandName: { fontSize: s(16), fontWeight: '600', color: colors.text },
    tagline: { fontSize: s(13), color: colors.textSecondary, marginTop: 4, lineHeight: 19 },
    intro: { fontSize: s(13), color: colors.textSecondary, lineHeight: 20, marginTop: 10 },
    principle: { flexDirection: 'row', alignItems: 'flex-start' },
    principleIcon: { width: 22, marginTop: 1 },
    principleInfo: { flex: 1, marginLeft: 10 },
    principleTitle: { fontSize: s(14), fontWeight: '600', color: colors.text },
    principleDesc: { fontSize: s(13), color: colors.textSecondary, lineHeight: 19, marginTop: 3 },
    principleSpacer: { height: 14 },
    platformRow: { flexDirection: 'row', alignItems: 'center' },
    platformText: { fontSize: s(14), fontWeight: '500', color: colors.text },
    platformDetail: { fontSize: s(13), color: colors.textSecondary, marginTop: 2 },
    note: { fontSize: s(12), color: colors.textSecondary, lineHeight: 18, marginTop: 12 },
    repoLink: { flexDirection: 'row', alignItems: 'center' },
    repoText: { fontSize: s(13), color: colors.text, marginLeft: 8, flex: 1 },
    licenseEntry: {
      flexDirection: 'row', alignItems: 'center', justifyContent: 'center',
      backgroundColor: cardBg, borderRadius: radius.lg, paddingVertical: 14,
    },
    licenseText: { fontSize: s(14), color: colors.text, marginHorizontal: 6 },
  }), [colors, cardBg, s]);

  return (
    <BlurredBackground imageUrl={null}>
    <ScrollView style={styles.container}>
      <View style={styles.header}>
        <View style={styles.headerRow}>
          <Button variant="icon" size="sm" onPress={() => navigation.goBack()}>
            <ArrowLeft size={20} color={colors.text} />
          </Button>
          <Text style={styles.title}>关于我们</Text>
          <View style={styles.placeholder} />
        </View>
      </View>

      <View style={styles.content}>
        <View style={styles.card}>
          <View style={styles.brandRow}>
            <Image source={require('../../assets/logo.png')} style={styles.brandLogo} />
            <View style={styles.brandInfo}>
              <Text style={styles.brandName}>OpenReel</Text>
              <Text style={styles.tagline}>把散落的片源，收进自己的片库。</Text>
            </View>
          </View>
          <Text style={styles.intro}>
            OpenReel 是一款本地优先的影视聚合播放客户端。数据全存本机，片源自备，不内置、不分发任何资源。
            你把自己喜欢的片源接进来，它负责采集、刮削、归类、推荐，然后把片子收进一个属于你自己的片库。
          </Text>
        </View>

        <View style={styles.card}>
          <Text style={styles.sectionTitle}>设计原则</Text>
          {PRINCIPLES.map((p, i) => (
            <View key={p.title}>
              {i > 0 && <View style={styles.principleSpacer} />}
              <View style={styles.principle}>
                <p.icon size={18} color={colors.mutedForeground} style={styles.principleIcon} />
                <View style={styles.principleInfo}>
                  <Text style={styles.principleTitle}>{p.title}</Text>
                  <Text style={styles.principleDesc}>{p.desc}</Text>
                </View>
              </View>
            </View>
          ))}
        </View>

        <View style={styles.card}>
          <Text style={styles.sectionTitle}>关于数据</Text>
          <Text style={styles.note}>
            桌面端与移动端共用同一套业务逻辑，但各自独立存储数据：
            桌面端建立的片库不会自动同步到手机，如需在手机上观看请在手机端自行采集一次。
          </Text>
        </View>

        <View style={styles.card}>
          <Text style={styles.sectionTitle}>官方网站</Text>
          <Text style={styles.note}>
            产品介绍、隐私政策与各端安装包都在 OpenApp 官网。
          </Text>
          <TouchableOpacity
            style={[styles.repoLink, { marginTop: 10 }]}
            activeOpacity={0.7}
            onPress={() => Linking.openURL(PRODUCT_URL)}
          >
            <Globe size={16} color={colors.text} />
            <Text style={styles.repoText}>{SITE_URL.replace(/^https?:\/\//, '')}</Text>
          </TouchableOpacity>
          <Text style={[styles.note, { marginTop: 6 }]}>
            {`${SITE_URL}/products/openreel/`}
          </Text>
        </View>

        <TouchableOpacity
          style={styles.licenseEntry}
          activeOpacity={0.7}
          onPress={() => navigation.navigate('PrivacyPolicy')}
        >
          <FileText size={18} color={colors.textSecondary} />
          <Text style={styles.licenseText}>隐私政策</Text>
          <ChevronRight size={18} color={colors.mutedForeground} />
        </TouchableOpacity>

        <TouchableOpacity
          style={[styles.licenseEntry, { marginTop: -2 }]}
          activeOpacity={0.7}
          onPress={() => navigation.navigate('License')}
        >
          <Scale size={18} color={colors.textSecondary} />
          <Text style={styles.licenseText}>查看版权声明</Text>
          <ChevronRight size={18} color={colors.mutedForeground} />
        </TouchableOpacity>
      </View>
    </ScrollView>
    </BlurredBackground>
  );
}