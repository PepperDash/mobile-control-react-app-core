import { useEffect, useRef, useState } from 'react';
import {
  ConnectionStage,
  isWebXPanelRequested,
  useConnectionStage,
  useError,
  useShowReconnect,
  useWebsocketContext,
  useWebXPanelCipConnected,
  useWebXPanelError,
  useWebXPanelWsConnected,
  useWsIsConnected,
} from 'src/lib';
import classes from './DisconnectedMessage.module.scss';

/**
 * Human-readable labels for each stage of the startup/connection sequence.
 */
const connectionStageLabels: Record<ConnectionStage, string> = {
  idle: 'Initializing…',
  'loading-config': 'Loading app configuration…',
  'loading-version': 'Checking server version…',
  'waiting-for-token': 'Waiting for connection token…',
  'loading-room': 'Joining room…',
  'connecting-websocket': 'Opening connection to server…',
  connected: 'Connected',
  retrying: 'Retrying connection…',
  error: 'Connection error',
};

const DisconnectedMessage = () => {
  const { reconnect } = useWebsocketContext();
  const isConnected = useWsIsConnected();
  const errorMessage = useError();
  const showReconnect = useShowReconnect();
  const connectionStage = useConnectionStage();
  const webXPanelWsConnected = useWebXPanelWsConnected();
  const webXPanelCipConnected = useWebXPanelCipConnected();
  const webXPanelError = useWebXPanelError();
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const stageStartRef = useRef(Date.now());

  // Reset the elapsed timer whenever the stage changes, so it reflects how
  // long the app has been stuck on the *current* step rather than since the
  // page first loaded.
  useEffect(() => {
    stageStartRef.current = Date.now();
    setElapsedSeconds(0);
  }, [connectionStage]);

  useEffect(() => {
    const interval = setInterval(() => {
      setElapsedSeconds(
        Math.floor((Date.now() - stageStartRef.current) / 1000)
      );
    }, 1000);

    return () => clearInterval(interval);
  }, []);

  return (
    <div className={classes.container}>
      <div className={classes.content}>
        {isConnected === undefined ? (
          <h2>Connecting...</h2>
        ) : (
          <h2>Disconnected</h2>
        )}
        <p className={classes.stage}>
          {connectionStageLabels[connectionStage]}
          {elapsedSeconds > 0 && ` (${elapsedSeconds}s)`}
        </p>
        {errorMessage && <h5 className={classes.error}>{errorMessage}</h5>}
        {isWebXPanelRequested() && (
          <div className={classes.webXPanel}>
            <p className={classes.webXPanelLine}>
              <small>
                WebXPanel WS:{' '}
                {webXPanelWsConnected ? 'connected' : 'disconnected'}
                {' · '}
                CIP: {webXPanelCipConnected ? 'connected' : 'disconnected'}
              </small>
            </p>
            {webXPanelError && (
              <p className={classes.webXPanelError}>
                <small>{webXPanelError}</small>
              </p>
            )}
          </div>
        )}
      </div>
      {showReconnect && (
        <button className={classes.reconnectButton} onPointerDown={reconnect}>
          Reconnect
        </button>
      )}
    </div>
  );
};

export default DisconnectedMessage;
