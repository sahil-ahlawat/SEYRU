import {
  AdaptiveQualityController,
  buildOpusFmtp,
  buildVideoSenderParams,
  classifyNetworkSample,
  decodeQualityHint,
  encodeQualityHint,
  getQualityProfile,
  tuneSdpForStage,
} from '../src/calls/adaptiveQuality';

describe('Multi-stage adaptive call quality engine', () => {
  test('classifies network samples across all 6 stages', () => {
    expect(classifyNetworkSample({ availableKbps: 20, packetLossPct: 18, rttMs: 700 }).id).toBe('ultra_low_audio');
    expect(classifyNetworkSample({ availableKbps: 75, packetLossPct: 9, rttMs: 400 }).id).toBe('low_audio');
    expect(classifyNetworkSample({ availableKbps: 180, packetLossPct: 4, rttMs: 250 }).id).toBe('saver_video');
    expect(classifyNetworkSample({ availableKbps: 450, packetLossPct: 2, rttMs: 140 }).id).toBe('balanced_video');
    expect(classifyNetworkSample({ availableKbps: 900, packetLossPct: 1, rttMs: 100 }).id).toBe('hd_video');
    expect(classifyNetworkSample({ availableKbps: 2000, packetLossPct: 0.5, rttMs: 60 }).id).toBe('full_hd');
  });

  test('downgrades immediately on congestion and upgrades smoothly after 3 healthy samples + cooldown', () => {
    const ctrl = new AdaptiveQualityController(true, 3, 5000, 'hd_video');

    // Immediate downgrade on poor sample
    const down = ctrl.onLocalSample({ availableKbps: 65, packetLossPct: 10, rttMs: 450 }, 1000);
    expect(down.changed).toBe(true);
    expect(down.reason).toBe('downgrade_fast');
    expect(down.stage.id).toBe('low_audio');
    expect(down.videoPausedForBandwidth).toBe(true);

    // 1st & 2nd good samples hold steady
    expect(ctrl.onLocalSample({ availableKbps: 1800, packetLossPct: 0, rttMs: 50 }, 2000).changed).toBe(false);
    expect(ctrl.onLocalSample({ availableKbps: 1800, packetLossPct: 0, rttMs: 50 }, 3000).changed).toBe(false);
    // 3rd good sample after cooldown steps up ONE stage only
    const up = ctrl.onLocalSample({ availableKbps: 1800, packetLossPct: 0, rttMs: 50 }, 6000);
    expect(up.changed).toBe(true);
    expect(up.reason).toBe('upgrade_stable');
    expect(up.stage.id).toBe('saver_video');
  });

  test('jointly negotiates slower peer stage and respects manual user cap', () => {
    const ctrl = new AdaptiveQualityController(true, 3, 5000, 'hd_video');
    const hint = decodeQualityHint(
      encodeQualityHint({ availableKbps: 140, packetLossPct: 5, rttMs: 220 }, 'saver_video'),
    );
    expect(hint).not.toBeNull();
    const peerDown = ctrl.onRemoteHint(hint!, 1000);
    expect(peerDown.stage.id).toBe('saver_video');
    expect(peerDown.reason).toBe('peer_limited');

    const capped = ctrl.setUserPreset('low_audio', 2000);
    expect(capped.stage.id).toBe('low_audio');
    expect(capped.videoPausedForBandwidth).toBe(true);
  });

  test('builds glitch-free Opus fmtp (DTX off, FEC on), sender params, and rewrites SDP cleanly', () => {
    const low = getQualityProfile('ultra_low_audio');
    expect(buildOpusFmtp(low)).toContain('usedtx=0');
    expect(buildOpusFmtp(low)).toContain('useinbandfec=1');
    expect(buildOpusFmtp(low)).toContain('maxaveragebitrate=24000');
    expect(buildVideoSenderParams(low).active).toBe(false);

    const sampleSdp = [
      'm=audio 9 UDP/TLS/RTP/SAVPF 111',
      'a=fmtp:111 minptime=10;useinbandfec=1',
      'a=ptime:20',
      'm=video 9 UDP/TLS/RTP/SAVPF 96',
      'c=IN IP4 0.0.0.0',
      'b=AS:1200',
    ].join('\r\n');
    const tuned = tuneSdpForStage(sampleSdp, getQualityProfile('saver_video'));
    expect(tuned).toContain('maxaveragebitrate=32000');
    expect(tuned).toContain('a=ptime:20');
    expect(tuned).toContain('b=AS:140');
  });
});
