import React from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { ScreenShell } from '../components/ScreenShell';
import { en } from '../i18n/en';
import { tokens } from '../theme/tokens';

interface PolicyReaderScreenProps {
  topic: 'privacy' | 'terms' | 'safety' | 'help';
  onBack: () => void;
}

const CONTENT: Record<PolicyReaderScreenProps['topic'], { title: string; sections: Array<[string, string]> }> = {
  privacy: {
    title: en.settings.privacyPolicy,
    sections: [
      [
        'Identity and access',
        'Your device creates local cryptographic keys without asking for a phone number, email, or address book. The relay processes only pseudonymous routes, public key bundles, bounded network metadata, and optional generic notification tokens.',
      ],
      [
        'Camera and biometrics',
        'Your OS verifies enrolled biometrics locally. Optional viewer guard counts visible faces on-device and discards every frame immediately. It cannot identify who is looking.',
      ],
      [
        'Messages and calls',
        'Message bodies and media are end-to-end encrypted. Unread relay items expire within 24 hours. Read chat content clears on exit. Calls default to relay-only DTLS-SRTP.',
      ],
    ],
  },
  terms: {
    title: en.settings.termsOfUse,
    sections: [
      [
        'Eligibility & consent',
        'Use Seyru only if you meet minimum age requirements in your region and invite only people who want to communicate with you.',
      ],
      [
        'Your device & keys',
        'Losing your device or erasing keys permanently breaks access. Recipients may keep copies externally.',
      ],
      [
        'Prohibited conduct',
        'Harassment, threats, malware, spam, nonconsensual material, and child sexual abuse material are strictly prohibited and may result in route revocation.',
      ],
    ],
  },
  safety: {
    title: en.settings.safetyStandards,
    sections: [
      [
        'Child protection',
        'Seyru prohibits child sexual abuse and exploitation, grooming, and sextortion. Use contact details to block immediately or submit explicitly selected report evidence.',
      ],
      [
        'Reporting limits',
        'Reports transmit only evidence you preview and approve. Disappeared messages are never retained in secret for reporting.',
      ],
    ],
  },
  help: {
    title: en.settings.helpSupport,
    sections: [
      [
        'Pairing & unlocking',
        'Compare safety codes on both devices before confirming a QR invitation. If biometrics change and invalidate keys, erase your identity and pair again.',
      ],
      [
        'Live-only & calls',
        'Maximum mode requires both devices online. Check microphone and notification settings if calls do not ring.',
      ],
      [
        'Contact',
        'For privacy, safety, appeals, or support questions, email seyru@varjiis.com.',
      ],
    ],
  },
};

export function PolicyReaderScreen({ topic, onBack }: PolicyReaderScreenProps): React.JSX.Element {
  const doc = CONTENT[topic];

  return (
    <ScreenShell title={doc.title} onBack={onBack}>
      <ScrollView contentContainerStyle={styles.scroll}>
        {doc.sections.map(([heading, body]) => (
          <View key={heading} style={styles.card}>
            <Text style={styles.heading}>{heading}</Text>
            <Text style={styles.body}>{body}</Text>
          </View>
        ))}
      </ScrollView>
    </ScreenShell>
  );
}

const styles = StyleSheet.create({
  scroll: {
    gap: tokens.space.md,
    paddingBottom: tokens.space.xl,
  },
  card: {
    backgroundColor: tokens.colors.surface,
    borderRadius: tokens.radius.panel,
    padding: tokens.space.lg,
    gap: tokens.space.sm,
  },
  heading: {
    color: tokens.colors.text,
    fontSize: tokens.type.body,
    fontWeight: '700',
  },
  body: {
    color: tokens.colors.muted,
    fontSize: tokens.type.small,
    lineHeight: 20,
  },
});
