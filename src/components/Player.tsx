import React, { useState } from 'react';
import CookieDialog from './dialogs/CookieDialog';
import PlayerView from './PlayerView';
import PlayerViewHls from './PlayerViewHls';
import { useRoomPlayerController } from '../hooks/useRoomPlayerController';
import { useRoomHlsController } from '../hooks/useRoomHlsController';
import { useStore } from '../store';

export default function Player({ isHost }: { isHost: boolean }) {
  const [showCookieDialog, setShowCookieDialog] = useState(false);
  const room = useStore((s) => s.room);

  // Decide which player to use based on playUrl format
  const playUrl = room?.currentSong?.playUrl || '';
  const useHls = playUrl.startsWith('/api/hls');

  if (useHls) {
    return <HlsPlayerWrapper isHost={isHost} showCookieDialog={showCookieDialog} setShowCookieDialog={setShowCookieDialog} />;
  }

  return <NativePlayerWrapper isHost={isHost} showCookieDialog={showCookieDialog} setShowCookieDialog={setShowCookieDialog} />;
}

function NativePlayerWrapper({ isHost, showCookieDialog, setShowCookieDialog }: {
  isHost: boolean;
  showCookieDialog: boolean;
  setShowCookieDialog: (v: boolean) => void;
}) {
  const controller = useRoomPlayerController();

  return (
    <>
      <PlayerView
        room={controller.room}
        isHost={isHost}
        audioUrl={controller.audioUrl}
        audioRef={controller.audioRef}
        localCurrentTime={controller.localCurrentTime}
        duration={controller.duration}
        needsAudioActivation={controller.needsAudioActivation}
        onTogglePlay={controller.togglePlay}
        onSkip={controller.handleSkip}
        onOpenCookieDialog={() => setShowCookieDialog(true)}
        onActivateAudio={controller.activateAudio}
        onTimeUpdate={controller.handleTimeUpdate}
        onLoadedMetadata={controller.handleLoadedMetadata}
        onPlayPause={controller.handlePlayPause}
        onEnded={controller.handleEnded}

        audioNextRef={controller.audioNextRef}
      />
      <CookieDialog isOpen={showCookieDialog} onClose={() => setShowCookieDialog(false)} />
    </>
  );
}

function HlsPlayerWrapper({ isHost, showCookieDialog, setShowCookieDialog }: {
  isHost: boolean;
  showCookieDialog: boolean;
  setShowCookieDialog: (v: boolean) => void;
}) {
  const controller = useRoomHlsController();

  return (
    <>
      <PlayerViewHls
        room={controller.room}
        isHost={isHost}
        audioRef={controller.audioRef}
        localCurrentTime={controller.localCurrentTime}
        duration={controller.duration}
        needsAudioActivation={controller.needsAudioActivation}
        hlsLoading={controller.hlsLoading}
        hlsError={controller.hlsError}
        hlsSupported={controller.hlsSupported}
        onTogglePlay={controller.togglePlay}
        onSkip={controller.handleSkip}
        onOpenCookieDialog={() => setShowCookieDialog(true)}
        onActivateAudio={controller.activateAudio}
        onTimeUpdate={controller.handleTimeUpdate}
        onLoadedMetadata={controller.handleLoadedMetadata}
        onPlayPause={controller.handlePlayPause}
        onEnded={controller.handleEnded}

      />
      <CookieDialog isOpen={showCookieDialog} onClose={() => setShowCookieDialog(false)} />
    </>
  );
}
