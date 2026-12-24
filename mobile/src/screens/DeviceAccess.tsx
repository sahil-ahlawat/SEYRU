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
const guidance = android
  ? 'Open phone Settings and search for Fingerprints. Add a fingerprint, then return here. Face unlock alone may not qualify.'
  : 'Open Settings and set up Face ID or Touch ID under Passcode, then return here.';

export function DeviceAccess({capabilities: caps, onRefresh, busy = false}: Props) {
  const [pending, setPending] = useState(false);
  const running = useRef(false);
  const [checked, setChecked] = useState(false);
  const disabled = busy || pending;
  const rows: Array<[Permission, string, boolean, string]> = [
    ['camera', 'Camera', caps.cameraPermissionGranted, 'For QR scans, video and viewer checks. Face checks stay on this phone.'],
    ['microphone', 'Microphone', caps.micPermissionGranted, 'Optional for calls and voice messages.'],
    ['notifications', 'Notifications', caps.notificationPermissionGranted, 'Optional for message and call alerts.'],
  ];

  async function enroll(securityOnly: boolean) {
    if (!android) {
      Alert.alert('Set up biometrics', guidance);
      return;
    }
    try {
      await NativeModules.SeyruDeviceSettings.openEnrollment(securityOnly);
    } catch {
      Alert.alert('Open phone settings', guidance);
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
        <Text style={styles.title}>Biometric unlock</Text>
        <Text style={caps.biometricEnrolled ? styles.ok : styles.warning}>
          {caps.biometricEnrolled ? 'Ready' : 'Required'}
        </Text>
      </View>
      {!caps.biometricEnrolled && <>
        <Text style={styles.note}>{caps.biometricAvailable ? guidance :
          'Strong biometrics are unavailable. Check your phone’s security settings and try again.'}</Text>
        <Button testID="enroll-biometrics" variant="primary" disabled={disabled}
          title={android ? 'Set up fingerprint' : 'Set up biometrics'} onPress={() => void enroll(false)}/>
        {android && <Button testID="security-settings" variant="secondary" disabled={disabled}
          title="Open security settings" onPress={() => void enroll(true)}/>}
        <Button compact variant="ghost" title="Check again" disabled={disabled} onPress={() => {
          void onRefresh().then(() => setChecked(true)).catch(() => Alert.alert('Check failed', guidance));
        }}/>
        {checked && <Text accessibilityLiveRegion="polite" style={styles.warning}>No supported biometric detected yet. Finish enrollment in phone settings.</Text>}
      </>}
      {rows.map(([kind, label, granted, help]) => (
        <View key={kind} style={[styles.row, styles.divider]}>
          <View style={styles.copy}>
            <Text style={styles.title}>{label}</Text>
            <Text style={styles.note}>{help}</Text>
          </View>
          <Switch accessibilityLabel={label} testID={'permission-' + kind}
            accessibilityHint={granted ? 'Opens app settings to turn off access' : 'Request access'}
            disabled={disabled} value={granted} onValueChange={enable => void manage(kind,enable)}
            trackColor={{false:tokens.colors.raised,true:tokens.colors.mintBorder}}
            thumbColor={granted ? tokens.colors.mint : tokens.colors.muted}/>
        </View>
      ))}
      <Text style={styles.note}>Switch off a permission in your phone settings. Seyru checks again when you return.</Text>
    </View>
  );
}

const c = tokens.colors;
const styles = StyleSheet.create({
  panel:{backgroundColor:c.surface,borderRadius:tokens.radius.panel,padding:16,gap:12},
  row:{flexDirection:'row',alignItems:'center',justifyContent:'space-between',gap:12},
  divider:{borderTopWidth:StyleSheet.hairlineWidth,borderColor:c.raised,paddingTop:12},
  copy:{flex:1,gap:3}, title:{color:c.text,fontWeight:'600',fontSize:16,flexShrink:1},
  note:{color:c.muted,fontSize:14,lineHeight:20},ok:{color:c.mint},warning:{color:c.warning},
});
