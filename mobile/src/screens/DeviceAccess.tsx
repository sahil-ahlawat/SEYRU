import React, {useRef, useState} from 'react';
import {Alert, Linking, NativeModules, Platform, StyleSheet, Switch, Text, View} from 'react-native';
import {Button} from '../components/Button';
import {tokens} from '../theme/tokens';
import {seyruBridge} from '../native/SeyruSecurityBridge';
import type {DeviceCapabilities} from '../native/types';

type Permission = 'camera' | 'microphone' | 'notifications';
type Props = {
  capabilities: DeviceCapabilities;
  onRefresh: () => Promise<void>;
  busy?: boolean;
};

const android = Platform.OS === 'android';

function getLockStatus(caps: DeviceCapabilities): {label: string; ready: boolean; guidance: string} {
  const display = caps.biometricDisplayName;
  if (caps.biometricEnrolled) {
    return {
      label: display && display !== 'None set' ? `${display} ready` : 'Ready',
      ready: true,
      guidance: 'Your device will automatically choose the system authentication method you enabled.',
    };
  }
  if (caps.deviceLockEnrolled) {
    return {
      label: display && display !== 'None set' ? `${display} ready` : 'Screen lock ready',
      ready: true,
      guidance: 'Using your device screen lock. You can add a biometric anytime in system security settings.',
    };
  }
  return {
    label: 'Optional',
    ready: false,
    guidance: android
      ? 'No biometric or screen lock is enabled yet. Seyru will use your system lock automatically as soon as you set one up in Security settings.'
      : 'No biometric or passcode is enabled yet. Seyru will use your system lock automatically as soon as you set one up in Settings.',
  };
}

export function DeviceAccess({capabilities: caps, onRefresh, busy = false}: Props) {
  const [pending, setPending] = useState(false);
  const running = useRef(false);
  const [checked, setChecked] = useState(false);
  const disabled = busy || pending;
  const lockStatus = getLockStatus(caps);
  const rows: Array<[Permission, string, boolean, string]> = [
    ['camera', 'Camera', caps.cameraPermissionGranted, 'Optional for scanning contact QR codes and video calls.'],
    ['microphone', 'Microphone', caps.micPermissionGranted, 'Optional for calls and voice messages.'],
    ['notifications', 'Notifications', caps.notificationPermissionGranted, 'Optional for message and call alerts.'],
  ];

  async function enroll(securityOnly: boolean) {
    if (!android) {
      void Linking.openSettings().catch(() =>
        Alert.alert('Open Settings', lockStatus.guidance),
      );
      return;
    }
    try {
      await NativeModules.SeyruDeviceSettings.openEnrollment(securityOnly);
    } catch {
      Alert.alert('Open phone settings', lockStatus.guidance);
    }
  }

  async function manage(kind: Permission, enable: boolean) {
    if (running.current || busy) { return; }
    running.current = true;
    setPending(true);
    const settings = () => {
      void Linking.openSettings().catch(() => Alert.alert('Open settings', 'Find Seyru in your phone settings to manage permissions.'));
    };
    try {
      if (!enable || (android && kind === 'notifications' && Number(Platform.Version) < 33)) {
        settings();
        return;
      }
      const allowed = await seyruBridge.requestMediaPermission(kind);
      await onRefresh();
      if (!allowed) {
        Alert.alert('Access is off', 'You can change this in Seyru’s app settings.', [
          {text:'Later', style:'cancel'}, {text:'Open app settings', onPress:settings},
        ]);
      }
    } catch {
      Alert.alert('Could not request access', 'Check Seyru’s app settings and try again.', [
        {text:'Cancel', style:'cancel'}, {text:'Open app settings', onPress:settings},
      ]);
    } finally {
      running.current = false;
      setPending(false);
    }
  }

  return (
    <View style={styles.panel}>
      <View style={styles.row}>
        <Text style={styles.title}>Device lock</Text>
        <Text style={lockStatus.ready ? styles.ok : styles.muted}>
          {lockStatus.label}
        </Text>
      </View>
      {!lockStatus.ready && (
        <>
          <Text style={styles.note}>{lockStatus.guidance}</Text>
          <Button
            testID="enroll-biometrics"
            variant="secondary"
            disabled={disabled}
            title="Set up screen lock or biometric"
            onPress={() => void enroll(false)}
          />
          {android && (
            <Button
              testID="security-settings"
              variant="ghost"
              disabled={disabled}
              title="Open security settings"
              onPress={() => void enroll(true)}
            />
          )}
          <Button
            compact
            variant="ghost"
            title="Check again"
            disabled={disabled}
            onPress={() => {
              void onRefresh()
                .then(() => setChecked(true))
                .catch(() => Alert.alert('Check failed', lockStatus.guidance));
            }}
          />
          {checked && (
            <Text accessibilityLiveRegion="polite" style={styles.note}>
              No device lock detected yet. You can continue now and enable one anytime in system settings.
            </Text>
          )}
        </>
      )}
      {rows.map(([kind, label, granted, help]) => (
        <View key={kind} style={[styles.row, styles.divider]}>
          <View style={styles.copy}>
            <Text style={styles.title}>{label}</Text>
            <Text style={styles.note}>{help}</Text>
          </View>
          <Switch
            accessibilityLabel={label}
            testID={'permission-' + kind}
            accessibilityHint={granted ? 'Opens app settings to turn off access' : 'Request access'}
            disabled={disabled}
            value={granted}
            onValueChange={enable => void manage(kind, enable)}
            trackColor={{false: tokens.colors.raised, true: tokens.colors.mintBorder}}
            thumbColor={granted ? tokens.colors.mint : tokens.colors.muted}
          />
        </View>
      ))}
      <Text style={styles.note}>Switch off a permission in your phone settings. Seyru checks again when you return.</Text>
    </View>
  );
}

const c = tokens.colors;
const styles = StyleSheet.create({
  panel: {backgroundColor: c.surface, borderRadius: tokens.radius.panel, padding: 16, gap: 12},
  row: {flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12},
  divider: {borderTopWidth: StyleSheet.hairlineWidth, borderColor: c.raised, paddingTop: 12},
  copy: {flex: 1, gap: 3},
  title: {color: c.text, fontWeight: '600', fontSize: 16, flexShrink: 1},
  note: {color: c.muted, fontSize: 14, lineHeight: 20},
  ok: {color: c.mint},
  muted: {color: c.muted},
});
