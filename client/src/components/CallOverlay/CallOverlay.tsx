/**
 * Call overlay component
 */

import React, { useEffect, useRef } from 'react';
import { useChat } from '../../context/ChatContext';
import { useCallTimer } from '../../hooks/useCallTimer';
import { Button } from '../common/Button';
import { U2Icon } from '../common/U2Icon';
import { Avatar } from '../common/Avatar';
import { MarkMotion } from '../common/MarkMotion';
import { startIncomingRingtone, startRingback, stopCallSounds } from '../../utils/sounds';
import { useRemoteMediaNotice } from '../../calls/useRemoteMediaNotice';
import { remoteMediaNoticeCopy } from '../../calls/remoteMedia';
import { attachMediaStream } from './mediaStream';
import { contactDisplayName } from '../../content/copy';
import { hasLiveEnabledVideoTrack, localVideoPlaceholder, videoPlaceholderCopy } from '../../calls/callVideoUiState';
import { useRemoteVideoState } from '../../calls/useRemoteVideoState';
import { useConnectionHelperOffer } from '../../calls/useConnectionHelperOffer';
import './CallOverlay.css';

export const CallOverlay: React.FC = () => {
  const { callActive, callStatus, isIncomingCall, callLifecycleState, callMediaMode, localCallStream, remoteCallStream, microphoneMuted, cameraEnabled, callError, endCall, acceptCall, rejectCall, cancelCall, setMicrophoneMuted, setCameraEnabled, privacyPreferences, conversations, channelHash, activeCallRoomId, contactIdentity, savedContactVerification = {} } = useChat();
  const { duration, formatDuration, startTimer, stopTimer } = useCallTimer();
  const helper = useConnectionHelperOffer();
  const remoteAudio = useRef<HTMLAudioElement>(null);
  const localVideo = useRef<HTMLVideoElement>(null);
  const remoteVideo = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    const audio = remoteAudio.current;
    attachMediaStream(audio, remoteCallStream);
    if (remoteCallStream && audio) {
      void audio.play().catch(() => undefined);
    }
    return () => {
      if (audio?.srcObject === remoteCallStream) attachMediaStream(audio, undefined);
    };
  // The audio node is conditionally rendered with callActive. Reattach after
  // that node is mounted again even when the MediaStream object is unchanged.
  }, [callActive, remoteCallStream]);

  // The <video> nodes unmount behind the "Camera off" / "Waiting" placeholders, and turning the camera back on
  // reuses the same MediaStream object. Re-attach whenever a node mounts again, not only when the stream changes.
  const localVideoState = localVideoPlaceholder(cameraEnabled, localCallStream);
  const remoteVideoState = useRemoteVideoState(remoteCallStream, remoteVideo);
  useEffect(() => {
    attachMediaStream(localVideo.current, localCallStream);
    return () => attachMediaStream(localVideo.current, undefined);
  }, [localCallStream, localVideoState]);

  useEffect(() => {
    attachMediaStream(remoteVideo.current, remoteCallStream);
    return () => attachMediaStream(remoteVideo.current, undefined);
  }, [remoteCallStream]);

  useEffect(() => {
    if (callActive && callStatus === 'Connected') {
      startTimer();
    } else {
      stopTimer();
    }
  }, [callActive, callStatus, startTimer, stopTimer]);

  // N1: ringtone for the callee, ringback tone for the caller. Both stop the moment the call leaves those states.
  useEffect(() => {
    if (callActive && privacyPreferences.ringtoneEnabled && isIncomingCall && callLifecycleState === 'incoming') startIncomingRingtone();
    else if (callActive && privacyPreferences.ringtoneEnabled && !isIncomingCall && callLifecycleState === 'ringing') startRingback();
    else stopCallSounds();
    return stopCallSounds;
  }, [callActive, callLifecycleState, isIncomingCall, privacyPreferences.ringtoneEnabled]);
  const remoteMediaNotice = useRemoteMediaNotice(remoteCallStream, callActive && callLifecycleState === 'connected');

  if (!callActive) return null;

  const handleEndCall = async () => {
    if (callLifecycleState === 'ringing') {
      await cancelCall();
      return;
    }
    await endCall();
  };

  const handleAcceptCall = async () => {
    await acceptCall();
  };

  const handleRejectCall = async () => {
    await rejectCall();
  };

  const isVideo = callMediaMode === 'video';
  const callConversation = conversations.find((conversation) => conversation.roomId === (activeCallRoomId ?? channelHash));
  const callContact = contactDisplayName(callConversation?.label, activeCallRoomId ?? channelHash, callConversation?.remoteDisplayName, callConversation?.localNickname);
  // Shown only when the existing trust state says the contact is checked and unchanged.
  // The call may be for another room than the open chat, so use that room's own saved state.
  const callRoomId = activeCallRoomId ?? channelHash;
  const contactChecked = callRoomId === channelHash
    ? contactIdentity?.verification === 'verified' && contactIdentity.changeStatus === 'unchanged'
    : savedContactVerification[callRoomId] === 'verified';
  const mediaControlsReady = ['connecting', 'connected'].includes(callLifecycleState);

  return (
    <div className="blur-overlay">
      <div className={`call-info ${isVideo ? 'call-info--video' : ''}`}>
        <audio ref={remoteAudio} autoPlay playsInline aria-label="Remote call audio" />
        {isVideo && !isIncomingCall && <div className="call-video-stage">
          {/* The remote <video> stays mounted so frames can be watched; the placeholder covers it when there are none. */}
          <video ref={remoteVideo} className="call-video-remote" autoPlay muted playsInline aria-label="Remote video" aria-hidden={remoteVideoState !== undefined || undefined} />
          {remoteVideoState !== undefined && <div className={`call-video-placeholder call-video-placeholder--${remoteVideoState}`} role="status">{remoteVideoState === 'remote-camera-off' && <Avatar label={callContact} size="hero" />}<span>{videoPlaceholderCopy[remoteVideoState]}</span></div>}
          <div className="call-video-preview">
            {localVideoState === undefined && hasLiveEnabledVideoTrack(localCallStream) ? <video ref={localVideo} autoPlay muted playsInline aria-label="Local video preview" /> : <span role="status">{videoPlaceholderCopy[localVideoState ?? 'camera-starting']}</span>}
            <span className="call-video-indicator">{cameraEnabled ? 'Camera on' : 'Camera off'}</span>
          </div>
        </div>}
        {(!isVideo || isIncomingCall) && (callLifecycleState === 'connecting' ? <MarkMotion size={96} label="Connecting" /> : <div className="call-avatar shimmer"><Avatar label={callContact} size="hero" /></div>)}
        <span className="call-kicker">Private {isVideo ? 'video' : 'audio'} call{contactChecked ? ', checked contact' : ''}</span>
        <span className="call-contact-name">{callContact}</span>
        <div className="call-meta">
          <p id="call-duration" className="call-duration">
            {formatDuration(duration)}
          </p>
          <h3 id="call-status" className="call-status">
            {callStatus || 'Calling...'}
          </h3>
        </div>
        {remoteMediaNotice && <p className="call-remote-notice" role="status">{remoteMediaNoticeCopy[remoteMediaNotice]}</p>}
        {callError && <p className="call-error" role="alert">{callError}</p>}
        {helper.offer && <div className="call-helper-offer" role="status"><p>Still connecting. Calls between some networks need the connection helper.</p><Button variant="secondary" disabled={helper.busy} onClick={() => void helper.turnOnAndRetry().catch(() => undefined)}>Turn on connection helper</Button></div>}
        {isIncomingCall ? (
          <div className="incoming-call-actions">
            <Button variant="secondary" size="medium" onClick={handleAcceptCall} title="Accept Call" aria-label="Accept call">
              Accept
            </Button>
            <Button variant="danger" size="medium" onClick={handleRejectCall} title="Decline Call" aria-label="Decline call">
              Decline
            </Button>
          </div>
        ) : (
          <div className="call-controls">
            <div className="call-secondary">
              <div className="call-control"><Button variant="secondary" circle onClick={() => setMicrophoneMuted(!microphoneMuted)} title={microphoneMuted ? 'Unmute microphone' : 'Mute microphone'} aria-label={microphoneMuted ? 'Unmute microphone' : 'Mute microphone'} aria-pressed={microphoneMuted} disabled={!mediaControlsReady}><U2Icon name={microphoneMuted ? 'mute' : 'voice'} size={20} /><span className="call-control__inner-label" aria-hidden="true">{microphoneMuted ? 'unmute' : 'mute'}</span></Button><span className="call-control__label">{microphoneMuted ? 'Unmute' : 'Mute'}</span></div>
              {isVideo && <div className="call-control"><Button variant="secondary" circle onClick={() => void setCameraEnabled(!cameraEnabled)} title={cameraEnabled ? 'Turn camera off' : 'Turn camera on'} aria-label={cameraEnabled ? 'Turn camera off' : 'Turn camera on'} aria-pressed={cameraEnabled} disabled={!mediaControlsReady}><U2Icon name="video" size={20} /><span className="call-control__inner-label" aria-hidden="true">video</span></Button><span className="call-control__label">{cameraEnabled ? 'Camera off' : 'Camera on'}</span></div>}
            </div>
            <div className="call-control call-control--end"><Button id="end-call-btn" variant="danger" circle size="large" onClick={handleEndCall} title={callLifecycleState === 'ringing' ? 'Cancel Call' : 'End Call'} aria-label={callLifecycleState === 'ringing' ? 'Cancel call' : 'End call'}><U2Icon name="end call" size={27} /><span className="call-control__inner-label" aria-hidden="true">{callLifecycleState === 'ringing' ? 'cancel call' : 'end call'}</span></Button><span className="call-control__label">{callLifecycleState === 'ringing' ? 'Cancel' : 'End'}</span></div>
          </div>
        )}
      </div>
    </div>
  );
};
